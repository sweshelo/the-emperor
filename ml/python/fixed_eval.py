"""固定評価（ml/src/fixed-eval.ts）を、必要ならモデルの推論つきで、複数プロセスに分けて実行する。

  # 学習済みモデル（安全網つき）を赤単ルーチンとミラーで 100 シード × 席 2 = 200 試合
  python ml/python/fixed_eval.py --ckpt ml/runs/bc/latest.pt --jobs 4 --out runs/eval/bc.jsonl \\
      -- --a model+guard --b routine --matchups red:red --seeds 100
  # 前のモデルを同じ条件で測った結果との対の比較
  bun run ml/src/fixed-eval.ts --summary runs/eval/bc.jsonl --vs runs/eval/old.jsonl

-- の後ろはそのまま fixed-eval.ts に渡る（--a / --b / --matchups / --seeds / --seed-base / --potential など）。
試合条件はシードで決まるので、--jobs を変えても同じ試合になる（--shard で分担するだけ）。
--ckpt を省略すると、モデルを使わない組み合わせ（ルーチン・greedy どうし）を Bun だけで回す。
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

ML_DIR = Path(__file__).resolve().parents[1]
SCRIPT = "src/fixed-eval.ts"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt", default=None, help="チェックポイント（--a / --b に model を使う時）")
    ap.add_argument("--jobs", type=int, default=1, help="並べるプロセスの数")
    ap.add_argument("--out", required=True, help="試合ごとの結果（JSON Lines）。既にあれば消してから始める")
    ap.add_argument("--threads", type=int, default=1, help="1 プロセスあたりの PyTorch のスレッド数")
    ap.add_argument("--keep", action="store_true", help="--out を消さずに追記する")
    args, rest = ap.parse_known_args()
    if rest and rest[0] == "--":
        rest = rest[1:]
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists() and not args.keep:
        out.unlink()
    rest = [*rest, "--out", str(out)]
    if "ML_DECKS" in os.environ and Path(os.environ["ML_DECKS"]).exists():
        os.environ["ML_DECKS"] = str(Path(os.environ["ML_DECKS"]).resolve())

    def shard(i: int) -> int:
        part = [*rest, "--shard", f"{i}/{args.jobs}"]
        if args.ckpt:
            from coj_ml.stdio_server import serve

            return serve(args.ckpt, SCRIPT, part, threads=args.threads)
        return subprocess.call(["bun", "run", SCRIPT, *part], cwd=ML_DIR)

    with ThreadPoolExecutor(max_workers=args.jobs) as ex:
        codes = list(ex.map(shard, range(args.jobs)))
    if any(codes):
        print(f"[fixed-eval] 失敗したプロセスがあります（終了コード {codes}）", file=sys.stderr)
    # 全体の集計（各プロセスの集計は担当分だけなので、最後にまとめて出す）
    subprocess.call(["bun", "run", SCRIPT, "--summary", str(out)], cwd=ML_DIR)
    sys.exit(1 if any(codes) else 0)


if __name__ == "__main__":
    main()
