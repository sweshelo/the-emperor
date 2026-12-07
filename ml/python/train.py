"""自己対戦 PPO の学習ループ。

  python ml/python/train.py --iters 50 --workers 4 --games 32 --out ml/runs/exp1

出力（--out 以下）:
  config.json        学習設定と次元情報
  metrics.jsonl      イテレーションごとの損失・自己対戦統計・ベースライン評価
  ckpt_XXXX.pt       チェックポイント（モデル重み＋オプティマイザ）
  latest.pt          最新チェックポイント
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml.cards import DEFAULT_CARDS, DEFAULT_EMB, load_card_tables  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, act  # noqa: E402
from coj_ml.ppo import PPOConfig, update  # noqa: E402
from coj_ml.selfplay import Worker, play, summarize  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--iters", type=int, default=20)
    ap.add_argument("--workers", type=int, default=2, help="0 で CPU コア数-1")
    ap.add_argument("--games", type=int, default=32, help="1イテレーション・1ワーカーあたりの試合数")
    ap.add_argument("--concurrency", type=int, default=16, help="1ワーカー内の同時試合数")
    ap.add_argument("--opponent", default="self", choices=["self", "random", "greedy", "mix"])
    ap.add_argument("--eval-every", type=int, default=5)
    ap.add_argument("--eval-games", type=int, default=50, help="評価時の1ワーカーあたり試合数")
    ap.add_argument("--out", default="runs/default")
    ap.add_argument("--resume", default=None)
    ap.add_argument("--auto-resume", action="store_true", help="--out に latest.pt があれば続きから再開する")
    ap.add_argument("--hours", type=float, default=0, help="この時間（時間）を超えたら終了する。0 は無制限")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--d", type=int, default=64)
    ap.add_argument("--layers", type=int, default=2)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--cards", default=str(DEFAULT_CARDS), help="カードの特徴表（なければ自動で書き出す）")
    ap.add_argument("--card-emb", default=str(DEFAULT_EMB), help="テキスト埋め込み（embed_cards.py の出力）")
    ap.add_argument("--no-text", action="store_true", help="テキスト埋め込みを使わない")
    ap.add_argument("--require-text", action="store_true", help="テキスト埋め込みがなければ中止する")
    ap.add_argument("--id-dropout", type=float, default=0.15, help="学習中にカードIDを不明に置き換える確率")
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    torch.set_num_threads(max(1, torch.get_num_threads()))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    if args.workers <= 0:
        args.workers = max(1, (os.cpu_count() or 2) - 1)
    if args.auto_resume and not args.resume and (out / "latest.pt").exists():
        args.resume = str(out / "latest.pt")
    deadline = time.time() + args.hours * 3600 if args.hours > 0 else float("inf")
    print(f"workers={args.workers} resume={args.resume}", flush=True)

    # 再開時に同じ乱数列にならないよう、開始時刻をシードに混ぜる
    run_salt = int(time.time()) % 100000
    workers = [Worker(seed=args.seed * 1000 + run_salt * 100 + i + 1) for i in range(args.workers)]
    dims = Dims.from_json(workers[0].dims)
    struct, text, card_meta = load_card_tables(
        workers[0].dims, Path(args.cards), None if args.no_text else Path(args.card_emb)
    )
    if args.require_text and text is None:
        raise SystemExit(f"テキスト埋め込み {args.card_emb} がありません（python ml/python/embed_cards.py で作成）")
    text_dim = 0 if text is None else int(text.shape[1])
    print(f"cards: 構造化 {card_meta['struct_sources']} テキスト {card_meta['text']}", flush=True)
    model = PolicyValueNet(dims, d=args.d, layers=args.layers, text_dim=text_dim, id_dropout=args.id_dropout)
    model.set_card_tables(struct, text)
    cfg = PPOConfig(lr=args.lr)
    opt = torch.optim.Adam(model.parameters(), lr=cfg.lr)
    start = 0
    total_games = 0
    if args.resume:
        ck = torch.load(args.resume, weights_only=False)
        if ck.get("dims") != workers[0].dims:
            raise SystemExit(
                f"チェックポイントの入力次元が現在の観測と一致しません（{ck.get('dims')} != {workers[0].dims}）。"
                " 観測フォーマットが変わっているため、別の --out で学習し直してください。"
            )
        if ck.get("text_dim", 0) != text_dim:
            raise SystemExit(f"チェックポイントのテキスト埋め込み次元 {ck.get('text_dim', 0)} != 現在 {text_dim}。")
        model.load_state_dict(ck["model"])
        # 表は最新の特徴表で上書き（LLM 出力の修正を反映。形が同じなら学習済みの射影はそのまま使える）
        model.set_card_tables(struct, text)
        opt.load_state_dict(ck["opt"])
        start = ck["iter"] + 1
        total_games = ck.get("total_games", 0)

    (out / "config.json").write_text(
        json.dumps({"args": vars(args), "dims": workers[0].dims, "cards": card_meta, "decks": workers[0].decks, "ppo": cfg.__dict__}, ensure_ascii=False, indent=2)
    )
    metrics = (out / "metrics.jsonl").open("a")
    infer = lambda obs, greedy: act(model, obs, greedy)  # noqa: E731

    def evaluate(it: int) -> dict:
        res = {}
        for opp in ("random", "greedy"):
            _, results = play(workers, infer, args.eval_games, opponent=opp, greedy=True, concurrency=args.concurrency)
            res[opp] = summarize(results)
        return res

    try:
        if start == 0 and args.eval_games > 0:
            ev = evaluate(-1)
            print(f"[eval  init] vs random {ev['random']['win_rate']:.3f}  vs greedy {ev['greedy']['win_rate']:.3f}", flush=True)
            metrics.write(json.dumps({"iter": -1, "eval": ev}) + "\n")
            metrics.flush()

        for it in range(start, start + args.iters):
            if time.time() > deadline:
                print("time budget reached", flush=True)
                break
            t0 = time.time()
            opponent = args.opponent
            if opponent == "mix":
                opponent = ["self", "self", "greedy", "random"][it % 4]
            episodes, results = play(workers, infer, args.games, opponent=opponent, concurrency=args.concurrency)
            t_play = time.time() - t0
            stats = update(model, opt, episodes, cfg)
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
            line = (
                f"[iter {it:4d}] {opponent:6s} games={len(results)} total={total_games} "
                f"({rec['games_per_sec']}/s) samples={stats.get('samples', 0)} "
                f"vloss={stats.get('value_loss', 0):.3f} ent={stats.get('entropy', 0):.3f} "
                f"aux_r10={stats.get('aux_recall10', 0):.3f} "
                f"play={t_play:.1f}s train={t_train:.1f}s"
            )
            if (it + 1) % args.eval_every == 0 and args.eval_games > 0:
                ev = evaluate(it)
                rec["eval"] = ev
                line += f" | eval vs random {ev['random']['win_rate']:.3f} vs greedy {ev['greedy']['win_rate']:.3f}"
            print(line, flush=True)
            metrics.write(json.dumps(rec, ensure_ascii=False) + "\n")
            metrics.flush()
            ck = {"model": model.state_dict(), "opt": opt.state_dict(), "iter": it, "total_games": total_games, "dims": workers[0].dims, "text_dim": text_dim, "cards": card_meta, "args": vars(args)}
            torch.save(ck, out / "latest.pt")
            if (it + 1) % args.eval_every == 0:
                torch.save(ck, out / f"ckpt_{it:04d}.pt")
    finally:
        for w in workers:
            w.close()
        metrics.close()


if __name__ == "__main__":
    main()
