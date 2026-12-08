"""学習済みモデルの試合を解析し、勝率推移と悪手候補を出力する。

  python ml/python/analyze.py --ckpt ml/runs/exp1/latest.pt --games 5 --opponent greedy

価値ヘッド V(s) をモデル側から見た勝率推移として並べ、
直前の自分の決定から次の自分の決定までに V が大きく下がった箇所を「悪手候補」として列挙する。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml import checkpoint  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, act  # noqa: E402
from coj_ml.selfplay import Worker, play  # noqa: E402

# ml/src/encode.ts と同じ並び
CONTEXTS = ["main", "unit", "card", "option", "block", "intercept", "mulligan"]
ACTION_KINDS = [
    "drive", "evolve", "override", "triggerSet", "attack", "boot", "joker", "withdraw",
    "turnEnd", "pick", "pass", "mulliganRetry", "mulliganKeep",
]


def describe(obs: dict, a: int) -> str:
    cf = obs["cf"][a]
    kind = ACTION_KINDS[max(range(len(ACTION_KINDS)), key=lambda i: cf[i])]
    return f"{CONTEXTS[obs['ctx']]}:{kind}"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--games", type=int, default=4)
    ap.add_argument("--opponent", default="greedy", choices=["random", "greedy", "routine", "self"])
    ap.add_argument("--top", type=int, default=5)
    ap.add_argument("--out", default=None, help="勝率推移を JSON で保存するパス")
    args = ap.parse_args()

    ck = checkpoint.load(args.ckpt)
    dims = Dims.from_json(ck["dims"])
    # 解析に使うワーカーの観測フォーマットと一致しているかは Worker 起動後に確認する
    a = ck.get("args", {})
    model = PolicyValueNet(dims, d=a.get("d", 64), layers=a.get("layers", 2), text_dim=ck.get("text_dim", 0))
    model.load_state_dict(ck["model"])

    w = Worker(seed=12345, env=checkpoint.vocab_env(ck, Path(args.ckpt).parent))
    if w.dims != ck["dims"]:
        w.close()
        raise SystemExit("チェックポイントと現在の観測フォーマットが一致しません。学習時と同じブランチで実行してください。")
    try:
        episodes, results = play([w], lambda o, g: act(model, o, g), args.games, opponent=args.opponent, greedy=True, concurrency=args.games)
    finally:
        w.close()

    res_by_gid = {r["gid"]: r for r in results}
    dump = []
    for ep in episodes:
        r = res_by_gid[ep.info["gid"]]
        values = [round(s.v, 3) for s in ep.steps]
        drops = []
        for t in range(len(ep.steps) - 1):
            d = ep.steps[t + 1].v - ep.steps[t].v
            drops.append((d, t))
        drops.sort()
        result = "WIN" if ep.reward > 0 else "LOSE" if ep.reward < 0 else "DRAW"
        print(f"\n=== game {ep.info['gid']} seat={ep.info['seat']} {result} ({r['reason']}, turns={r['turns']}) decks={r['decks']}")
        print("V(s): " + " ".join(f"{v:+.2f}" for v in values[:: max(1, len(values) // 30)]))
        print("悪手候補（直後に V が大きく下がった決定）:")
        for d, t in drops[: args.top]:
            s = ep.steps[t]
            print(f"  step {t:3d} {describe(s.obs, s.a):24s} V {s.v:+.2f} -> {ep.steps[t + 1].v:+.2f} (Δ{d:+.2f})")
        dump.append({"gid": ep.info["gid"], "seat": ep.info["seat"], "reward": ep.reward, "values": values,
                     "actions": [describe(s.obs, s.a) for s in ep.steps]})
    if args.out:
        Path(args.out).write_text(json.dumps(dump, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
