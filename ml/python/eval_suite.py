"""学習済みモデルを、規定のデッキでルーチンと戦わせて対戦表を作る。

  python ml/python/eval_suite.py --ckpt ml/runs/exp1/latest.pt --decks red,green --games 50 --workers 4

モデルのデッキ（行）× ルーチン（列）の勝率と 95% 信頼区間を出す。
モデルとルーチンが同じデッキのマス（ミラー）が、デッキの差を除いた腕前の比較になる（目標は 50%）。
ルーチンは性格を固定（-strict）、モデルは最善手（argmax）で戦い、席は交互に入れ替える。

下限の目安（greedy が同じデッキを回したとき）は routine-bench.ts で測れる:
  bun run ml/src/routine-bench.ts --a greedy --a-deck red --b routine --b-deck red --games 400
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml import checkpoint, evalsuite  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, act  # noqa: E402
from coj_ml.selfplay import Worker  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--decks", default="", help="モデルのデッキ（カンマ区切り）。省略時は全部の規定のデッキ")
    ap.add_argument("--opponents", default="", help="相手のルーチン（カンマ区切り）。省略時は全部のルーチン")
    ap.add_argument("--games", type=int, default=50, help="1 マス・1 ワーカーあたりの試合数")
    ap.add_argument("--workers", type=int, default=2)
    ap.add_argument("--concurrency", type=int, default=16)
    ap.add_argument("--seed", type=int, default=777)
    ap.add_argument("--out", default=None, help="結果の JSON を書き出すパス")
    args = ap.parse_args()

    ck = checkpoint.load(args.ckpt)
    a = ck.get("args", {})
    model = PolicyValueNet(Dims.from_json(ck["dims"]), d=a.get("d", 64), layers=a.get("layers", 2), text_dim=ck.get("text_dim", 0))
    model.load_state_dict(ck["model"])
    env = checkpoint.vocab_env(ck, Path(args.ckpt).parent)
    workers = [Worker(seed=args.seed + i, env=env) for i in range(args.workers)]
    try:
        if workers[0].dims != ck["dims"]:
            raise SystemExit("チェックポイントと現在の観測フォーマットが一致しません。学習時と同じブランチで実行してください。")
        routines = evalsuite.routine_names(workers[0])
        decks = [d for d in args.decks.split(",") if d] or list(workers[0].named_decks)
        opps = [o for o in args.opponents.split(",") if o] or [r for r, d in routines.items() if d]
        specs = [evalsuite.EvalSpec(o, d) for d in decks for o in opps]
        evalsuite.validate(specs, workers[0])
        infer = lambda obs, greedy: act(model, obs, greedy)  # noqa: E731
        table: dict[str, dict[str, dict]] = {}
        for s in specs:
            res = evalsuite.run(workers, infer, s, args.games, args.concurrency)
            table.setdefault(s.deck or "pool", {})[s.opponent] = res
            mirror = " (mirror)" if res["opp_deck"] == s.deck else ""
            print(f"model[{s.deck}] vs {s.opponent}[{res['opp_deck']}]{mirror}: {evalsuite.fmt(res)}  n={res['games']}", flush=True)
    finally:
        for w in workers:
            w.close()

    print()
    print("model deck \\ routine | " + " | ".join(f"{o} ({evalsuite.pilot_deck(o, routines)})" for o in opps))
    for d in decks:
        print(f"{d} | " + " | ".join(evalsuite.fmt(table[d][o]) for o in opps))
    if args.out:
        Path(args.out).write_text(json.dumps({"ckpt": args.ckpt, "table": table}, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
