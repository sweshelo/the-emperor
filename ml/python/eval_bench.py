"""学習済みモデルを含む組み合わせで、評価器の効果を測る（ml/src/eval-bench.ts をモデルつきで動かす）。

  # モデル＋評価器 対 greedy
  python ml/python/eval_bench.py --ckpt ml/runs/real-decks/latest.pt --a model --a-eval --b greedy --games 40
  # モデル 対 greedy＋評価器
  python ml/python/eval_bench.py --ckpt ml/runs/real-decks/latest.pt --a model --b greedy --b-eval --games 40

--ckpt 以外の引数はそのまま eval-bench.ts に渡る（--decks / --potential / --samples など）。
モデルを使わない組み合わせなら、bun run ml/src/eval-bench.ts を直接実行してよい。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml.stdio_server import serve  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt", required=True, help="チェックポイント（latest.pt など）")
    ap.add_argument("--sample", action="store_true", help="最善手ではなく、方策の確率に従って選ぶ")
    ap.add_argument("--threads", type=int, default=1, help="推論に使う PyTorch のスレッド数")
    args, rest = ap.parse_known_args()
    sys.exit(serve(args.ckpt, "src/eval-bench.ts", rest, sample=args.sample, threads=args.threads))


if __name__ == "__main__":
    main()
