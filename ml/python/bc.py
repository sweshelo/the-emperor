"""模倣学習（behavior cloning）: ルーチン同士の試合の判断を手本に、方策・価値・補助課題を学習する。

  python ml/python/bc.py --out ml/runs/bc-rg --rounds 40 --workers 12 --games 8

1 ラウンドの流れ:
  1. ワーカーでルーチン同士を戦わせ、両方の席の判断（観測・選んだ手）と勝敗を集める（--pilots から席ごとに抽選）
  2. 学習前に、その新しい試合で一致率・損失を測る（モデルが見ていない試合なので検証の値になる）
  3. 手本をバッファ（古いものから捨てる）に足し、バッファ全体を --epochs 周学習する
     方策: ルーチンが選んだ手の交差エントロピー / 価値: その席の勝敗（±1） / 補助課題: 相手の非公開カード
  4. --eval-every ごとに、モデル（最善手）を同じデッキのルーチンと戦わせる（evalsuite と同じ評価）
  学習（3）の間に、次のラウンドの手本（1）を別スレッドで作っておく（CPU と GPU を同時に使う。--no-prefetch で無効）。
  ログの wait= は手本を待った秒数で、0 に近ければ学習の方が律速になっている

出力は train.py と同じ形式のチェックポイント（latest.pt。iter=-1）なので、そのまま PPO を始められる:
  python ml/python/train.py --resume ml/runs/bc-rg/latest.pt --out ml/runs/ppo-rg --model-decks red,green ...
（幅・層数は train.py がチェックポイントから読む）
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import sys
import time
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml import checkpoint, evalsuite  # noqa: E402
from coj_ml.aux_labels import deck_loss, hidden_loss, pad_ids  # noqa: E402
from coj_ml.cards import DEFAULT_CARDS, DEFAULT_EMB, load_card_tables  # noqa: E402
from coj_ml.evalsuite import EvalSpec  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, act, collate, model_device  # noqa: E402
from coj_ml.selfplay import JSON_BACKEND, Episode, Worker, collect_demos, respawn  # noqa: E402
from train import resolve_device  # noqa: E402
from coj_ml import livedata  # noqa: E402


def compact(obs: dict[str, Any]) -> dict[str, Any]:
    """観測を numpy 配列にして小さくする（Python のリストのままだと 1 局面で数百 KB になる）"""
    ef = np.asarray(obs["ef"], dtype=np.float16)
    cf = np.asarray(obs["cf"], dtype=np.float16)
    return {
        "eid": np.asarray(obs["eid"], dtype=np.int32),
        "fid": np.asarray(obs.get("fid", obs["eid"]), dtype=np.int32),
        "ef": ef.reshape(len(obs["eid"]), -1) if ef.size else ef.reshape(0, 1),
        "g": np.asarray(obs["g"], dtype=np.float32),
        "ctx": int(obs["ctx"]),
        "src": int(obs.get("src", -1)),
        "cf": cf,
        "cref": np.asarray(obs["cref"], dtype=np.int32),
        "cref2": np.asarray(obs.get("cref2", [-1] * len(obs["cf"])), dtype=np.int32),
    }


class Sample:
    __slots__ = ("obs", "a", "z", "aux", "aux_deck")

    def __init__(self, obs: dict[str, Any], a: int, z: float, aux: list[int], aux_deck: np.ndarray):
        self.obs = obs
        self.a = a
        self.z = z
        self.aux = aux
        self.aux_deck = aux_deck


def to_samples(episodes: list[Episode]) -> list[Sample]:
    return [Sample(compact(s.obs), s.a, ep.reward, s.aux, np.asarray(s.aux_deck, dtype=np.int16)) for ep in episodes for s in ep.steps]


def losses(
    model: PolicyValueNet, batch: list[Sample], value_coef: float, aux_coef: float, deck_coef: float = 0.1
) -> tuple[torch.Tensor, dict[str, torch.Tensor]]:
    dev = model_device(model)
    b = collate([s.obs for s in batch], dev)
    logits, value, hidden, deck = model.forward_all(b)
    a = torch.tensor([s.a for s in batch], device=dev)
    z = torch.tensor([s.z for s in batch], device=dev, dtype=value.dtype)
    pl = F.cross_entropy(logits, a)
    vl = F.mse_loss(value, z)
    # 補助課題: 相手の非公開カードの多ラベル分類と、残りカード全体の構成（ppo.update と同じ）
    al, _ = hidden_loss(hidden, pad_ids([s.aux for s in batch], dev))
    dl, dmass = deck_loss(deck, pad_ids([s.aux_deck for s in batch], dev))
    loss = pl + value_coef * vl + aux_coef * al + deck_coef * dl
    with torch.no_grad():
        acc = (logits.argmax(-1) == a).float().mean()
        vsign = ((value > 0) == (z > 0)).float()[z != 0].mean() if bool((z != 0).any()) else torch.zeros((), device=dev)
    stats = {"policy_ce": pl.detach(), "acc": acc, "value_mse": vl.detach(), "value_sign": vsign, "aux": al.detach()}
    if deck is not None:
        stats["deck_ce"] = dl.detach()
        stats["deck_mass"] = dmass
    return loss, stats


def mean_stats(acc: list[dict[str, torch.Tensor]], weights: list[int]) -> dict[str, float]:
    if not acc:
        return {}
    tot = sum(weights)
    return {k: round(sum(float(d[k]) * w for d, w in zip(acc, weights)) / tot, 4) for k in acc[0]}


@torch.no_grad()
def validate(
    model: PolicyValueNet, samples: list[Sample], batch_size: int, value_coef: float, aux_coef: float, deck_coef: float = 0.1
) -> dict[str, float]:
    model.eval()
    acc: list[dict[str, torch.Tensor]] = []
    ws: list[int] = []
    for i in range(0, len(samples), batch_size):
        batch = samples[i : i + batch_size]
        _, st = losses(model, batch, value_coef, aux_coef, deck_coef)
        acc.append(st)
        ws.append(len(batch))
    return mean_stats(acc, ws)


def train_epochs(
    model: PolicyValueNet, opt: torch.optim.Optimizer, buffer: list[Sample], args: argparse.Namespace
) -> dict[str, float]:
    model.train()
    acc: list[dict[str, torch.Tensor]] = []
    ws: list[int] = []
    for _ in range(args.epochs):
        perm = np.random.permutation(len(buffer))
        for i in range(0, len(perm), args.batch_size):
            batch = [buffer[j] for j in perm[i : i + args.batch_size]]
            loss, st = losses(model, batch, args.value_coef, args.aux_coef, args.deck_coef)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), args.max_grad_norm)
            opt.step()
            acc.append(st)
            ws.append(len(batch))
    return mean_stats(acc, ws)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="runs/bc")
    ap.add_argument("--rounds", type=int, default=40)
    ap.add_argument("--workers", type=int, default=2, help="0 で CPU コア数-1")
    ap.add_argument("--games", type=int, default=8, help="1 ラウンド・1 ワーカーあたりのルーチン同士の試合数")
    ap.add_argument("--concurrency", type=int, default=8)
    ap.add_argument("--respawn-every", type=int, default=10, help="このラウンドごとに Bun のワーカーを作り直す（長く動かすと遅くなるため）。0 で作り直さない")
    ap.add_argument(
        "--pilots",
        default="",
        help="手本にするルーチン（カンマ区切り）。`ルーチン@デッキ` でデッキも指定できる"
        "（例 routine-generic@decks-2）。末尾の *N で重みを付けられる（例 routine-generic@decks-2-train*4）。"
        "デッキを mirror にすると、もう一方の席と同じデッキで戦う。省略時はデッキの決まったルーチン全部（汎用ルーチンは含まない）",
    )
    ap.add_argument("--strict", action="store_true", help="ルーチンの性格を固定する（既定は試合ごとに抽選して手本を多様にする）")
    ap.add_argument("--buffer", type=int, default=100_000, help="学習に使う手本の局面数の上限（古いものから捨てる）")
    ap.add_argument("--epochs", type=int, default=2, help="1 ラウンドでバッファ全体を学習する周回数")
    ap.add_argument("--batch-size", type=int, default=256)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--value-coef", type=float, default=0.5)
    ap.add_argument("--aux-coef", type=float, default=0.2)
    ap.add_argument("--deck-coef", type=float, default=0.1, help="補助課題（相手の残りカード全体の構成の予測）の重み。--belief のモデルだけ")
    ap.add_argument("--max-grad-norm", type=float, default=1.0)
    ap.add_argument("--eval-every", type=int, default=5)
    ap.add_argument("--eval-games", type=int, default=10, help="評価 1 種類・1 ワーカーあたりの試合数")
    ap.add_argument(
        "--eval-opponents",
        default="",
        help="評価（相手:モデルのデッキ）。省略時は各ルーチンとのミラー（例 routine:red,routine-green:green）",
    )
    ap.add_argument("--resume", default=None, help="模倣学習の続きから（bc.py の latest.pt）")
    ap.add_argument("--hours", type=float, default=0, help="この時間を超えたら終了する。0 は無制限")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--worker-salt", type=int, help="比較実験用に対局ワーカーの乱数系列を固定")
    ap.add_argument("--reset-optimizer", action="store_true", help="再開時に Adam の状態を初期化")
    ap.add_argument("--d", type=int, default=None, help="モデルの幅。新規は 128（train.py と同じ）。再開時はチェックポイントの値")
    ap.add_argument("--layers", type=int, default=None, help="Transformer の層数。新規は 4。再開時はチェックポイントの値")
    ap.add_argument("--id-dropout", type=float, default=0.15)
    ap.add_argument(
        "--belief",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="信念トークン（相手の残りカード全体の予測を判断に使う）。新規は有効、再開時はチェックポイントに合わせる",
    )
    ap.add_argument("--upgrade-obs", action="store_true", help="古い観測フォーマットのチェックポイントを現在のフォーマットで引き継ぐ（train.py と同じ）")
    ap.add_argument("--cards", default=str(DEFAULT_CARDS))
    ap.add_argument("--card-emb", default=str(DEFAULT_EMB))
    ap.add_argument("--no-text", action="store_true")
    ap.add_argument("--device", default="auto")
    ap.add_argument(
        "--no-prefetch",
        action="store_true",
        help="学習中に次のラウンドの手本を作らない（既定は作る。CPU の試合と GPU の学習を同時に進める）",
    )
    ap.add_argument(
        "--live-data",
        default="",
        help="実戦の記録（カンマ区切りのファイル・ディレクトリ。対戦サーバの MATCH_RECORD_DIR）。人の手を手本に混ぜる。"
        " チャット欄で 👎 が多かった手は手本にしない",
    )
    ap.add_argument("--live-weight", type=int, default=2, help="人の手本を 1 ラウンドに何回ずつ学習するか（ルーチンの手本は 1 回）")
    ap.add_argument("--live-every", type=int, default=5, help="このラウンドごとに新しい記録を探す")
    ap.add_argument("--live-only-wins", action="store_true", help="勝った側の人の手だけを手本にする")
    ap.add_argument("--live-keep-bad", action="store_true", help="👎 が多かった手も手本にする（比較用）")
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    dev = resolve_device(args.device)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    if args.workers <= 0:
        args.workers = max(1, (os.cpu_count() or 2) - 1)
    deadline = time.time() + args.hours * 3600 if args.hours > 0 else float("inf")

    ck = checkpoint.load(args.resume) if args.resume else None
    env = checkpoint.vocab_env(ck, out)
    if args.upgrade_obs:
        env.pop("ML_OBS_VERSION", None)
    os.environ.update(env)
    salt = args.worker_salt if args.worker_salt is not None else int(time.time()) % 100000
    def worker_seed(i: int, gen: int = 0) -> int:
        return args.seed * 1000 + salt * 100 + i + 1 + gen * 1_000_003

    workers = [Worker(seed=worker_seed(i), env=env) for i in range(args.workers)]
    # 手本作り（CPU のワーカー）を別スレッドで走らせ、その間に学習（GPU）を進める。
    # 手本はルーチン同士の試合でモデルに依らないので、先に作っておいても結果は変わらない。
    # ワーカーを使う評価とは重ならないよう、評価するラウンドでは先読みしない
    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="demo")
    pending: Future[tuple[list[Sample], list[dict[str, Any]], float]] | None = None
    try:
        w0 = workers[0]
        routines = evalsuite.routine_names(w0)
        pilots = [p for p in args.pilots.split(",") if p] or [r for r, d in routines.items() if d]
        for p in pilots:
            if not evalsuite.is_pilot(p, routines):
                raise SystemExit(f"--pilots に使えないルーチン: {p}（{', '.join(routines)}。`ルーチン@デッキ` も可）")
            problem = evalsuite.deck_problem(evalsuite.pilot_deck(p, routines), w0, allow_mirror=True)
            if problem:
                raise SystemExit(f"--pilots の {p}: {problem}")
        # 既定の評価: パイロットのデッキが規定のデッキならモデルも同じデッキ（ミラー）、プールならモデルもプールから
        # 重み（*N）を外し、同じパイロットは 1 回だけ評価する
        eval_pilots = list(dict.fromkeys(evalsuite.split_weight(p)[0] for p in pilots))
        specs = [EvalSpec.parse(s) for s in args.eval_opponents.split(",") if s.strip()] or [
            EvalSpec(p, d if d in w0.named_decks else None) for p in eval_pilots for d in [evalsuite.pilot_deck(p, routines)]
        ]
        evalsuite.validate(specs, w0)
        if ck and ck.get("dims") != w0.dims and not args.upgrade_obs:
            raise SystemExit(f"チェックポイントの入力次元が現在の観測と一致しません（{ck.get('dims')} != {w0.dims}）。引き継ぐなら --upgrade-obs")

        struct, text, card_meta = load_card_tables(w0.dims, Path(args.cards), None if args.no_text else Path(args.card_emb))
        text_dim = 0 if text is None else int(text.shape[1])
        ck_args = ck.get("args", {}) if ck else {}
        if args.d is None:
            args.d = ck_args.get("d", 64) if ck else 128
        if args.layers is None:
            args.layers = ck_args.get("layers", 2) if ck else 4
        if args.belief is None:
            args.belief = checkpoint.has_belief(ck["model"]) if ck else True
        model = PolicyValueNet(
            Dims.from_json(w0.dims), d=args.d, layers=args.layers, text_dim=text_dim, id_dropout=args.id_dropout, belief=args.belief
        )
        model.set_card_tables(struct, text)
        same_shape = not ck or (ck.get("dims") == w0.dims and checkpoint.has_belief(ck["model"]) == args.belief)
        if ck:
            if same_shape:
                model.load_state_dict(ck["model"])
            else:
                for note in checkpoint.transfer(model, ck, w0.dims, w0.layout):
                    print(f"[transfer] {note}", flush=True)
            model.set_card_tables(struct, text)
        model.to(dev)
        opt = torch.optim.Adam(model.parameters(), lr=args.lr)
        start = 0
        demo_games = 0
        if ck:
            if same_shape and not args.reset_optimizer:
                opt.load_state_dict(ck["opt"])
        print(f"worker salt={salt} Adam states={len(opt.state)}", flush=True)
        if ck:
            for group in opt.param_groups:
                group["lr"] = args.lr
            start = ck.get("bc_round", -1) + 1
            demo_games = ck.get("demo_games", 0)
        print(
            f"bc: workers={args.workers} pilots={pilots} d={args.d} layers={args.layers} device={dev} json={JSON_BACKEND} "
            f"params={sum(p.numel() for p in model.parameters()):,} cards: 構造化 {card_meta['struct_sources']} テキスト {card_meta['text']}",
            flush=True,
        )
        (out / "config.json").write_text(
            json.dumps({"args": vars(args), "dims": w0.dims, "vocab": w0.vocab, "cards": card_meta, "pilots": pilots}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        (out / "vocab.json").write_text(json.dumps(w0.vocab, ensure_ascii=False), encoding="utf-8")
        metrics = (out / "metrics.jsonl").open("a", encoding="utf-8")

        infer_model = model if dev.type == "cpu" else copy.deepcopy(model).to("cpu")
        infer = lambda obs, greedy: act(infer_model, obs, greedy)  # noqa: E731

        made = 0  # make_demos を呼んだ回数（ワーカーを作り直す間隔を数える）

        def make_demos() -> tuple[list[Sample], list[dict[str, Any]], float]:
            nonlocal made
            # 先読みのスレッドで呼ばれるが、評価のラウンドでは先読みしないので、評価とワーカーを取り合わない
            if args.respawn_every > 0 and made > 0 and made % args.respawn_every == 0:
                gen = made // args.respawn_every
                respawn(workers, lambda i: worker_seed(i, gen), env)
                print(f"workers: 作り直しました（{gen} 回目）", flush=True)
            made += 1
            t = time.time()
            episodes, results = collect_demos(workers, args.games, pilots, strict=args.strict, concurrency=args.concurrency)
            return to_samples(episodes), results, time.time() - t

        end = start + args.rounds
        buffer: deque[Sample] = deque(maxlen=args.buffer)
        # 人の手本（実戦の記録から。バッファとは別に持ち、捨てない）
        live_paths = [p.strip() for p in args.live_data.split(",") if p.strip()]
        live_seen: set[str] = set()
        live_samples: list[Sample] = []

        def load_live() -> dict[str, Any]:
            new_files = livedata.settled_files(live_paths, live_seen)
            if not new_files:
                return {}
            eps, summary = livedata.convert(new_files, env, side="human")
            live_seen.update(new_files)
            rows, st = livedata.bc_samples(eps, only_wins=args.live_only_wins, keep_bad=args.live_keep_bad)
            live_samples.extend(Sample(compact(o), a, z, [], np.zeros(0, dtype=np.int16)) for o, a, z in rows)
            st["files"] = len(new_files)
            st["unmatched"] = summary.get("stats", {}).get("unmatched", 0)
            print(f"live: 記録 {len(new_files)} から人の手本 {st['samples']}（👎 で除外 {st['bad_skipped']}）、合計 {len(live_samples)}", flush=True)
            return st

        for rnd in range(start, end):
            if time.time() > deadline:
                print("time budget reached", flush=True)
                break
            t0 = time.time()
            if pending is None:
                pending = pool.submit(make_demos)
            new, results, t_demo = pending.result()
            pending = None
            t_wait = time.time() - t0  # 手本ができるのを待った時間（先読みが間に合っていれば 0 に近い）
            will_eval = args.eval_games > 0 and args.eval_every > 0 and (rnd + 1) % args.eval_every == 0
            if not args.no_prefetch and not will_eval and rnd + 1 < end:
                pending = pool.submit(make_demos)
            errors = sum(1 for r in results if r.get("error"))
            skipped = {k: sum(r["stats"][k] for r in results) for k in ("recorded", "skippedDiscard", "skippedSingle")}
            demo_games += len(results) - errors
            held_out = validate(model, new, args.batch_size, args.value_coef, args.aux_coef, args.deck_coef) if new else {}
            buffer.extend(new)
            live_stats = load_live() if live_paths and args.live_every > 0 and (rnd - start) % args.live_every == 0 else {}
            held_live = validate(model, live_samples, args.batch_size, args.value_coef, args.aux_coef, args.deck_coef) if live_samples else {}
            t1 = time.time()
            train_set = list(buffer) + live_samples * max(0, args.live_weight)
            train_stats = train_epochs(model, opt, train_set, args) if train_set else {}
            t_train = time.time() - t1
            rec: dict[str, Any] = {
                "round": rnd,
                "demo_games": demo_games,
                "games": len(results),
                "errors": errors,
                "samples": len(new),
                "buffer": len(buffer),
                "record": skipped,
                "held_out": held_out,
                **({"live": {**live_stats, "total": len(live_samples), "fit": held_live}} if live_samples else {}),
                "train": train_stats,
                "time": {"demo": round(t_demo, 1), "wait": round(t_wait, 1), "train": round(t_train, 1)},
            }
            line = (
                f"[bc {rnd:4d}] games={len(results)} err={errors} samples={len(new)} buffer={len(buffer)} "
                f"held-out acc={held_out.get('acc', 0):.3f} ce={held_out.get('policy_ce', 0):.3f} "
                f"vmse={held_out.get('value_mse', 0):.3f} vsign={held_out.get('value_sign', 0):.3f} "
                + (f"deck_mass={held_out.get('deck_mass', 0):.3f} " if "deck_mass" in held_out else "")
                + (f"human acc={held_live.get('acc', 0):.3f}({len(live_samples)}) " if live_samples else "")
                + f"| train acc={train_stats.get('acc', 0):.3f} demo={t_demo:.0f}s wait={t_wait:.0f}s train={t_train:.0f}s"
            )
            if will_eval:
                if infer_model is not model:
                    infer_model.load_state_dict(model.state_dict())
                ev = {s.key: evalsuite.run(workers, infer, s, args.eval_games, args.concurrency) for s in specs}
                rec["eval"] = ev
                line += " | " + "  ".join(f"vs {k} {evalsuite.fmt(v)}" for k, v in ev.items())
            print(line, flush=True)
            metrics.write(json.dumps(rec, ensure_ascii=False) + "\n")
            metrics.flush()
            # train.py の --resume でそのまま PPO を始められる形式（iter=-1 → PPO は 0 から数える）
            save = {
                "model": model.state_dict(),
                "opt": opt.state_dict(),
                "iter": -1,
                "total_games": 0,
                "dims": w0.dims,
                "vocab": w0.vocab,
                "text_dim": text_dim,
                "cards": card_meta,
                "args": vars(args),
                "bc_round": rnd,
                "demo_games": demo_games,
                "pilots": pilots,
            }
            # コピー中や停止時に書きかけのモデルを読ませない。
            temp = out / "latest.pt.tmp"
            torch.save(save, temp)
            temp.replace(out / "latest.pt")
            if args.eval_every > 0 and (rnd + 1) % args.eval_every == 0:
                torch.save(save, out / f"bc_{rnd:04d}.pt")
        metrics.close()
    finally:
        # 先読み中の手本作りが終わってからワーカーを閉じる（途中で閉じるとスレッドが例外で終わる）
        if pending is not None:
            try:
                pending.result()
            except Exception:
                pass
        pool.shutdown(wait=True)
        for w in workers:
            w.close()


if __name__ == "__main__":
    main()
