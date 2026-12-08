"""学習済みモデルを対戦サーバ（the-fool）に 1 プレイヤーとして参加させる。

  python ml/python/play_live.py --ckpt ml/runs/real-decks/latest.pt --room <ルームID>

ブラウザ（the-magician）でルームを作り、そのルーム ID を --room に渡す。--room を省略すると
既定のルールでルームを作って ID を表示するので、ブラウザからそのルームに参加する。

この後ろに書いた引数はそのまま ml/src/live/main.ts に渡る:
  --server ws://localhost:5000   接続先（既定。環境変数 GAME_SERVER_URL でも指定可）
  --deck ml/data/pool.json       デッキの一覧（既定は環境変数 ML_DECKS、なければ自動生成デッキ）
  --deck-name user-12            一覧の中から使うデッキ（省略時はランダム）
  --name ML                      表示名
  --think-ms 800                 行動の前に待つ時間（人が盤面を追えるように）

Bun 側（main.ts）が盤面の復元と観測・候補の作成を行い、標準入出力で観測を送ってくるので、
ここではモデルで推論して選んだ手を返すだけ。ログ（選んだ手・評価値・上位候補）は Bun 側が stderr に出す。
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
    ap.add_argument("--sample", action="store_true", help="最善手ではなく、方策の確率に従って選ぶ（学習時の自己対戦と同じ）")
    ap.add_argument("--threads", type=int, default=2, help="推論に使う PyTorch のスレッド数")
    args, rest = ap.parse_known_args()
    code = serve(args.ckpt, "src/live/main.ts", rest, sample=args.sample, threads=args.threads)
    sys.exit(0 if code in (0, 2) else code)


if __name__ == "__main__":
    main()
