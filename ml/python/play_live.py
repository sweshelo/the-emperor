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
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import torch
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml import checkpoint  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, collate  # noqa: E402
from coj_ml.selfplay import ML_DIR, _dumps_line, _loads  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt", required=True, help="チェックポイント（latest.pt など）")
    ap.add_argument("--sample", action="store_true", help="最善手ではなく、方策の確率に従って選ぶ（学習時の自己対戦と同じ）")
    ap.add_argument("--threads", type=int, default=2, help="推論に使う PyTorch のスレッド数")
    args, rest = ap.parse_known_args()

    torch.set_num_threads(args.threads)
    ck = checkpoint.load(args.ckpt)
    dims = Dims.from_json(ck["dims"])
    a = ck.get("args", {})
    model = PolicyValueNet(dims, d=a.get("d", 64), layers=a.get("layers", 2), text_dim=ck.get("text_dim", 0))
    model.load_state_dict(ck["model"])
    model.eval()
    print(
        f"[play_live] {args.ckpt}: iter {ck.get('iter')} / 累計 {ck.get('total_games', 0)} 試合で学習したモデル",
        file=sys.stderr,
        flush=True,
    )

    # チェックポイントの語彙でワーカーを起動する（保存されていない古いチェックポイントでは現在のカタログから作る）
    env = os.environ.copy()
    env.update(checkpoint.vocab_env(ck, Path(tempfile.mkdtemp(prefix="coj-live-"))))
    # Bun 側は ml/ で起動するので、ここ（実行した場所）から見えるパスは絶対パスにしておく
    if env.get("ML_DECKS") and Path(env["ML_DECKS"]).exists():
        env["ML_DECKS"] = str(Path(env["ML_DECKS"]).resolve())
    for i, a in enumerate(rest[:-1]):
        if a == "--deck" and Path(rest[i + 1]).exists():
            rest[i + 1] = str(Path(rest[i + 1]).resolve())
    proc = subprocess.Popen(
        ["bun", "run", "src/live/main.ts", *rest],
        cwd=ML_DIR,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        env=env,
    )
    assert proc.stdin is not None and proc.stdout is not None

    def reply(obj: dict[str, Any]) -> None:
        assert proc.stdin is not None
        proc.stdin.write(_dumps_line(obj))
        proc.stdin.flush()

    try:
        for line in proc.stdout:
            if not line.strip():
                continue
            msg = _loads(line)
            t = msg.get("t")
            if t == "hello":
                if msg["dims"] != ck["dims"]:
                    print(
                        "[play_live] チェックポイントと現在の観測フォーマットが一致しません。"
                        f"\n  ckpt   = {ck['dims']}\n  client = {msg['dims']}"
                        "\n学習時と同じブランチ・カタログで実行してください。",
                        file=sys.stderr,
                        flush=True,
                    )
                    reply({"t": "error"})
                    break
                reply({"t": "ready"})
            elif t == "infer":
                with torch.no_grad():
                    logits, value = model(collate([msg["obs"]]))
                    probs = F.softmax(logits[0], dim=-1)
                    n = len(msg["obs"]["cf"])
                    choice = torch.multinomial(probs, 1).item() if args.sample else int(probs.argmax().item())
                reply({"a": int(choice), "v": float(value[0].item()), "p": [round(float(p), 4) for p in probs[:n].tolist()]})
    except KeyboardInterrupt:
        pass
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        code = proc.wait()
    sys.exit(0 if code in (0, 2) else code)


if __name__ == "__main__":
    main()
