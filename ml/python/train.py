"""自己対戦 PPO の学習ループ。

  python ml/python/train.py --iters 50 --workers 4 --games 32 --out ml/runs/exp1

出力（--out 以下）:
  config.json        学習設定と次元情報・語彙
  vocab.json         語彙（カードIDの並び。埋め込みの行と対応）
  metrics.jsonl      イテレーションごとの損失・自己対戦統計・ベースライン評価
  ckpt_XXXX.pt       チェックポイント（モデル重み＋オプティマイザ）
  latest.pt          最新チェックポイント
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml import checkpoint, evalsuite  # noqa: E402
from coj_ml.evalsuite import EvalSpec  # noqa: E402
from coj_ml.cards import DEFAULT_CARDS, DEFAULT_EMB, load_card_tables  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, act  # noqa: E402
from coj_ml.ppo import Potential, PPOConfig, update  # noqa: E402
from coj_ml.selfplay import JSON_BACKEND, Worker, play, respawn, summarize  # noqa: E402
from coj_ml import livedata  # noqa: E402


def resolve_device(name: str) -> torch.device:
    if name == "auto":
        return torch.device("cuda" if torch.cuda.is_available() else "cpu")
    dev = torch.device(name)
    if dev.type == "cuda" and not torch.cuda.is_available():
        raise SystemExit(
            f"--device {name} が指定されましたが CUDA が使えません（torch {torch.__version__}）。"
            " CUDA 版の PyTorch を入れてください（ml/README.md 参照）。"
        )
    return dev


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--iters", type=int, default=20)
    ap.add_argument("--workers", type=int, default=2, help="0 で CPU コア数-1")
    ap.add_argument("--games", type=int, default=32, help="1イテレーション・1ワーカーあたりの試合数")
    ap.add_argument("--concurrency", type=int, default=16, help="1ワーカー内の同時試合数")
    ap.add_argument("--respawn-every", type=int, default=10, help="この反復数ごとに Bun のワーカーを作り直す（長く動かすと遅くなるため）。0 で作り直さない")
    ap.add_argument(
        "--opponent",
        default="self",
        help="self / random / greedy / mix、またはルーチンの名前（ml/src/named-decks.ts）。routine は規定の赤単、routine-green は規定の緑単、routine-hitomi は規定のヒトミデメテル、routine-blue は規定の青単を規定のルーチンで回す相手（試合ごとに性格を抽選）。mix は --mix の順に回す",
    )
    ap.add_argument(
        "--mix",
        default="self,self,greedy,random",
        help="--opponent mix で、イテレーションごとに順に使う相手（カンマ区切り。例: self,self,greedy,routine）。"
        "routine-generic@mirror は、汎用ルーチンがその試合のモデルと同じデッキで戦う",
    )
    ap.add_argument(
        "--eval-opponents",
        default="random,greedy,routine",
        help="定期評価の相手（カンマ区切り）。routine の評価は性格を固定する。"
        "「相手:デッキ」でモデルのデッキを指定できる（例 routine:red は赤単どうしのミラー）。省くと --model-decks",
    )
    ap.add_argument(
        "--model-decks",
        default="",
        help="モデルの席のデッキを、この一覧から試合ごとに抽選する（例 red,green）。"
        "項目は規定のデッキ（ml/src/named-decks.ts の名前）、pool（ML_DECKS）、台帳（ml/data/decks.jsonl）のセットか ml/data/<名前>.json のプール（試合ごとにその中から抽選）、"
        "<プール>/<デッキ名> のどれでもよく、末尾の *N で重みを付けられる（例 red,green,hitomi,blue,decks-2-train*4）。"
        "自己対戦では両方の席に使う。省略時は ML_DECKS（プール）から",
    )
    ap.add_argument("--eval-every", type=int, default=5)
    ap.add_argument("--eval-games", type=int, default=50, help="評価時の1ワーカーあたり試合数")
    ap.add_argument("--out", default="runs/default")
    ap.add_argument("--resume", default=None)
    ap.add_argument("--auto-resume", action="store_true", help="--out に latest.pt があれば続きから再開する")
    ap.add_argument("--hours", type=float, default=0, help="この時間（時間）を超えたら終了する。0 は無制限")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument(
        "--d",
        type=int,
        default=None,
        help="モデルの幅。新規は 128（64 と比べた結果は docs/training-log.md）。再開時はチェックポイントの値",
    )
    ap.add_argument("--layers", type=int, default=None, help="Transformer の層数。新規は 4。再開時はチェックポイントの値")
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument(
        "--entropy-coef",
        type=float,
        default=PPOConfig.entropy_coef,
        help="エントロピー項の係数。下げると方策が決まった手に寄りやすい（再開時にもこの値を使う）",
    )
    ap.add_argument(
        "--belief",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="信念トークン（相手の残りカード全体を予測し、その期待値を判断に使う）。新規は有効、再開時はチェックポイントに合わせる。"
        " --belief で古いチェックポイントに足すと、足した直後の判断は元のまま（状態に足す層を 0 で開始）",
    )
    ap.add_argument(
        "--upgrade-obs",
        action="store_true",
        help="古い観測フォーマットのチェックポイント（例 v4 の ppo-v8）を現在のフォーマットで引き継ぐ。"
        " 新しい列の重みは 0 で開始（新しいゾーンのカードはトークンとして加わるので判断は少し変わりうる）。オプティマイザは作り直す",
    )
    ap.add_argument("--deck-coef", type=float, default=None, help="補助課題（相手の残りカード全体の構成の予測）の重み。既定 0.1")
    ap.add_argument("--cards", default=str(DEFAULT_CARDS), help="カードの特徴表（なければ自動で書き出す）")
    ap.add_argument("--card-emb", default=str(DEFAULT_EMB), help="テキスト埋め込み（embed_cards.py の出力）")
    ap.add_argument("--no-text", action="store_true", help="テキスト埋め込みを使わない")
    ap.add_argument("--require-text", action="store_true", help="テキスト埋め込みがなければ中止する")
    ap.add_argument("--id-dropout", type=float, default=0.15, help="学習中にカードIDを不明に置き換える確率")
    ap.add_argument("--device", default="auto", help="学習（PPO 更新）のデバイス。auto は CUDA があれば cuda")
    ap.add_argument(
        "--infer-device",
        default="cpu",
        help="自己対戦中の推論のデバイス。auto は --device と同じ。小さなバッチの推論は CPU の方が速いことが多い",
    )
    ap.add_argument(
        "--torch-threads",
        type=int,
        default=0,
        help="自己対戦中の推論に使う PyTorch の CPU スレッド数（Bun ワーカーと CPU を取り合わないよう絞る）。0 は既定のまま。"
        " PPO 更新では既定のスレッド数（物理コア数）に戻す",
    )
    ap.add_argument("--potential", default=None, help="有利さの式の係数（fit_potential.py の coef.json）。--shaping と使う")
    ap.add_argument(
        "--shaping",
        type=float,
        default=0.0,
        help="有利さの式による差分報酬の強さ β（0 で無効）。φ は V と同じ [-1, 1] の尺度。1 程度から始める",
    )
    ap.add_argument(
        "--shaping-decay",
        type=int,
        default=0,
        help="β をこのイテレーション数かけて 0 まで直線的に下げる（0 は一定）。開始点はチェックポイントに保存し、再開しても引き継ぐ",
    )
    ap.add_argument(
        "--live-data",
        default="",
        help="実戦の記録（カンマ区切りのファイル・ディレクトリ。対戦サーバの MATCH_RECORD_DIR やランクマッチの ml/data/ranked）。"
        " AI 側の手を PPO の軌跡に混ぜる（1 つの記録は 1 回だけ使う。使った記録はチェックポイントに残す）",
    )
    ap.add_argument("--live-every", type=int, default=1, help="このイテレーションごとに新しい記録を探す")
    ap.add_argument("--live-max", type=int, default=64, help="1 イテレーションに混ぜる実戦の軌跡の上限")
    ap.add_argument("--live-penalty", type=float, default=0.5, help="チャット欄で 👎 が多かった AI の手に足す負の報酬")
    ap.add_argument("--live-bonus", type=float, default=0.0, help="👍 が多かった AI の手に足す正の報酬（既定 0）")
    args = ap.parse_args()
    mix = [o.strip() for o in args.mix.split(",") if o.strip()]
    eval_specs = [EvalSpec.parse(o) for o in args.eval_opponents.split(",") if o.strip()]
    model_decks = [d.strip() for d in args.model_decks.split(",") if d.strip()]
    if not mix:
        raise SystemExit("--mix が空です")
    if any(s.opponent == "self" for s in eval_specs):
        raise SystemExit("--eval-opponents に self は使えません")

    torch.manual_seed(args.seed)
    train_threads = torch.get_num_threads()
    play_threads = args.torch_threads if args.torch_threads > 0 else train_threads
    train_dev = resolve_device(args.device)
    infer_dev = train_dev if args.infer_device == "auto" else resolve_device(args.infer_device)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    if args.workers <= 0:
        args.workers = max(1, (os.cpu_count() or 2) - 1)
    if args.auto_resume and not args.resume and (out / "latest.pt").exists():
        args.resume = str(out / "latest.pt")
    deadline = time.time() + args.hours * 3600 if args.hours > 0 else float("inf")
    print(
        f"workers={args.workers} resume={args.resume} device={train_dev} infer={infer_dev}"
        f" threads(play/train)={play_threads}/{train_threads} json={JSON_BACKEND}",
        flush=True,
    )

    # 再開時に同じ乱数列にならないよう、開始時刻をシードに混ぜる
    run_salt = int(time.time()) % 100000
    # 再開時はチェックポイントの語彙でワーカーを起動する（カタログ更新で埋め込みがずれないように）
    ck = checkpoint.load(args.resume) if args.resume else None
    env = checkpoint.vocab_env(ck, out)
    if args.upgrade_obs:
        # 現在の観測フォーマットでワーカーを起動し、重みを写して引き継ぐ
        env.pop("ML_OBS_VERSION", None)
    potential: Potential | None = None
    if args.shaping > 0:
        if not args.potential:
            raise SystemExit("--shaping には --potential（coef.json）が必要です")
        coef = json.loads(Path(args.potential).read_text(encoding="utf-8"))
        potential = Potential(np.asarray(coef["w"], dtype=np.float64), float(coef["b"]))
        env["ML_POTENTIAL_FEATURES"] = "1"  # 観測に有利さの式の材料（obs["pf"]）を付けさせる
    # 特徴表の書き出し（export-cards.ts）も同じ語彙で行うよう、子プロセス全体に渡す
    os.environ.update(env)
    def worker_seed(i: int, gen: int = 0) -> int:
        return args.seed * 1000 + run_salt * 100 + i + 1 + gen * 1_000_003

    workers = [Worker(seed=worker_seed(i), env=env) for i in range(args.workers)]
    if ck and ck.get("dims") != workers[0].dims and not args.upgrade_obs:
        for w in workers:
            w.close()
        raise SystemExit(
            f"チェックポイントの入力次元が現在の観測と一致しません（{ck.get('dims')} != {workers[0].dims}）。"
            " 引き継ぐなら --upgrade-obs を付けてください（別の --out を推奨）。"
        )
    vocab = workers[0].vocab
    # 相手・デッキの名前はワーカーが知っている（規定のデッキとルーチンの一覧）ので、起動後に確かめる
    try:
        evalsuite.validate(eval_specs, workers[0])
        evalsuite.validate([EvalSpec(m, None) for m in mix + [args.opponent] if m != "mix"], workers[0], allow_self=True)
        evalsuite.validate_decks(model_decks, workers[0])
    except SystemExit:
        for w in workers:
            w.close()
        raise
    if potential is not None and coef["features"] != workers[0].pf_names:
        for w in workers:
            w.close()
        raise SystemExit(f"{args.potential} の材料の並びが現在のコードと違います: {coef['features']} != {workers[0].pf_names}")
    (out / "vocab.json").write_text(json.dumps(vocab, ensure_ascii=False), encoding="utf-8")
    dims = Dims.from_json(workers[0].dims)
    struct, text, card_meta = load_card_tables(
        workers[0].dims, Path(args.cards), None if args.no_text else Path(args.card_emb)
    )
    if args.require_text and text is None:
        raise SystemExit(f"テキスト埋め込み {args.card_emb} がありません（python ml/python/embed_cards.py で作成）")
    text_dim = 0 if text is None else int(text.shape[1])
    print(f"cards: 構造化 {card_meta['struct_sources']} テキスト {card_meta['text']}", flush=True)
    # 幅・層数：指定がなければ、再開時はチェックポイントの値、新規は 128・4
    ck_args = ck.get("args", {}) if ck else {}
    if args.d is None:
        args.d = ck_args.get("d", 64) if ck else 128
    if args.layers is None:
        args.layers = ck_args.get("layers", 2) if ck else 4
    if args.belief is None:
        args.belief = checkpoint.has_belief(ck["model"]) if ck else True
    model = PolicyValueNet(dims, d=args.d, layers=args.layers, text_dim=text_dim, id_dropout=args.id_dropout, belief=args.belief)
    model.set_card_tables(struct, text)
    cfg = PPOConfig(lr=args.lr, entropy_coef=args.entropy_coef)
    if args.deck_coef is not None:
        cfg.deck_coef = args.deck_coef
    start = 0
    total_games = 0
    same_shape = True
    if ck:
        if ck.get("text_dim", 0) != text_dim:
            raise SystemExit(f"チェックポイントのテキスト埋め込み次元 {ck.get('text_dim', 0)} != 現在 {text_dim}。")
        same_shape = ck.get("dims") == workers[0].dims and checkpoint.has_belief(ck["model"]) == args.belief
        if same_shape:
            model.load_state_dict(ck["model"])
        else:
            for note in checkpoint.transfer(model, ck, workers[0].dims, workers[0].layout):
                print(f"[transfer] {note}", flush=True)
        # 表は最新の特徴表で上書き（LLM 出力の修正を反映。形が同じなら学習済みの射影はそのまま使える）
        model.set_card_tables(struct, text)
    model.to(train_dev)
    opt = torch.optim.Adam(model.parameters(), lr=cfg.lr)
    if ck:
        if same_shape:
            opt.load_state_dict(ck["opt"])
        else:
            print("[transfer] モデルの形が変わったため、オプティマイザの状態は引き継がずに作り直します", flush=True)
        # 学習率はオプティマイザの状態と一緒に読み込まれるので、--lr で上書きする（模倣学習から始める場合など）
        for group in opt.param_groups:
            if group["lr"] != args.lr:
                print(f"lr: チェックポイントの {group['lr']} を --lr {args.lr} に置き換えます", flush=True)
                group["lr"] = args.lr
        start = ck["iter"] + 1
        total_games = ck.get("total_games", 0)
    # 差分報酬の減衰の開始点（再開しても引き継ぐ。β を変えた・初めて使う場合はここから）
    shaping_start = start
    if ck and ck.get("shaping") == args.shaping and ck.get("shaping_start") is not None:
        shaping_start = ck["shaping_start"]
    # 実戦の記録: 使ったファイル（再開しても使い直さない）と、まだ混ぜていない軌跡
    live_paths = [p.strip() for p in args.live_data.split(",") if p.strip()]
    live_seen: set[str] = set(ck.get("live_seen", [])) if ck else set()
    live_queue: list = []
    live_total = 0

    def shaping_beta(it: int) -> float:
        if potential is None:
            return 0.0
        if args.shaping_decay <= 0:
            return args.shaping
        return args.shaping * max(0.0, 1.0 - (it - shaping_start) / args.shaping_decay)

    (out / "config.json").write_text(
        json.dumps(
            {"args": vars(args), "dims": workers[0].dims, "vocab": vocab, "cards": card_meta, "decks": workers[0].decks, "ppo": cfg.__dict__},
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    metrics = (out / "metrics.jsonl").open("a", encoding="utf-8")
    # 推論デバイスが学習デバイスと違うときは推論用の複製を持ち、更新のたびに重みを写す
    infer_model = model if infer_dev == train_dev else copy.deepcopy(model).to(infer_dev)

    def sync_infer_model() -> None:
        if infer_model is not model:
            infer_model.load_state_dict(model.state_dict())

    sync_infer_model()
    infer = lambda obs, greedy: act(infer_model, obs, greedy)  # noqa: E731

    def evaluate(it: int) -> dict:
        torch.set_num_threads(play_threads)
        res = {}
        for spec in eval_specs:
            # routine の評価は性格を固定して、回ごとの比較をしやすくする（evalsuite.run が -strict にする）
            res[spec.key] = evalsuite.run(workers, infer, spec, args.eval_games, args.concurrency, model_decks)
        return res

    def eval_line(ev: dict) -> str:
        return "  ".join(f"vs {s.key} {ev[s.key]['win_rate']:.3f}" for s in eval_specs)

    try:
        if start == 0 and args.eval_games > 0:
            ev = evaluate(-1)
            print(f"[eval  init] {eval_line(ev)}", flush=True)
            metrics.write(json.dumps({"iter": -1, "eval": ev}) + "\n")
            metrics.flush()

        for it in range(start, start + args.iters):
            if time.time() > deadline:
                print("time budget reached", flush=True)
                break
            if args.respawn_every > 0 and it > start and (it - start) % args.respawn_every == 0:
                gen = (it - start) // args.respawn_every
                respawn(workers, lambda i: worker_seed(i, gen), env)
                print(f"workers: 作り直しました（{gen} 回目）", flush=True)
            t0 = time.time()
            opponent = args.opponent
            if opponent == "mix":
                opponent = mix[it % len(mix)]
            torch.set_num_threads(play_threads)
            episodes, results = play(
                workers, infer, args.games, opponent=opponent, concurrency=args.concurrency, model_decks=model_decks
            )
            t_play = time.time() - t0
            torch.set_num_threads(train_threads)
            live_info: dict = {}
            if live_paths and args.live_every > 0 and (it - start) % args.live_every == 0:
                new_files = livedata.settled_files(live_paths, live_seen)
                if new_files:
                    eps, summary = livedata.convert(new_files, env, side="ai")
                    live_queue.extend(livedata.ppo_episodes(eps, args.live_penalty, args.live_bonus))
                    live_seen.update(new_files)
                    live_info["converted"] = summary.get("stats", {})
            if live_queue:
                take, live_queue = live_queue[: args.live_max], live_queue[args.live_max :]
                livedata.fill_logp_v(model, take)
                episodes = episodes + take
                live_total += len(take)
                live_info.update(
                    {
                        "episodes": len(take),
                        "wins": sum(1 for e in take if e.reward > 0),
                        "bad_steps": sum(1 for e in take for st in e.steps if st.r < 0),
                        "total": live_total,
                    }
                )
            beta = shaping_beta(it)
            stats = update(model, opt, episodes, cfg, potential, beta)
            sync_infer_model()
            total_games += len(results)
            t_train = time.time() - t0 - t_play
            sp = summarize(results)
            rec = {
                "iter": it,
                "opponent": opponent,
                "selfplay": sp,
                "train": stats,
                "time": {"play": round(t_play, 2), "train": round(t_train, 2)},
                "games_per_sec": round(len(results) / max(t_play, 1e-6), 2),
                "total_games": total_games,
            }
            if live_info:
                rec["live"] = live_info
            line = (
                f"[iter {it:4d}] {opponent:7s} games={len(results)} total={total_games} "
                f"({rec['games_per_sec']}/s) samples={stats.get('samples', 0)} "
                f"vloss={stats.get('value_loss', 0):.3f} ent={stats.get('entropy', 0):.3f} "
                f"aux_r10={stats.get('aux_recall10', 0):.3f} "
                + (f"deck_mass={stats.get('deck_mass', 0):.3f} " if args.belief else "")
                + (f"shaping={beta:.2f} " if potential is not None else "")
                + (f"live={live_info['episodes']}({live_info['wins']}勝) " if "episodes" in live_info else "")
                + f"play={t_play:.1f}s train={t_train:.1f}s"
            )
            if (it + 1) % args.eval_every == 0 and args.eval_games > 0:
                ev = evaluate(it)
                rec["eval"] = ev
                line += f" | eval {eval_line(ev)}"
            print(line, flush=True)
            metrics.write(json.dumps(rec, ensure_ascii=False) + "\n")
            metrics.flush()
            ck = {"model": model.state_dict(), "opt": opt.state_dict(), "iter": it, "total_games": total_games, "dims": workers[0].dims, "vocab": vocab, "text_dim": text_dim, "cards": card_meta, "args": vars(args), "shaping": args.shaping, "shaping_start": shaping_start, "live_seen": sorted(live_seen)}
            torch.save(ck, out / "latest.pt")
            if (it + 1) % args.eval_every == 0:
                torch.save(ck, out / f"ckpt_{it:04d}.pt")
    finally:
        for w in workers:
            w.close()
        metrics.close()


if __name__ == "__main__":
    main()
