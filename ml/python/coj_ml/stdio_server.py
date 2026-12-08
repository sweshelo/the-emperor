"""Bun のスクリプトを子プロセスとして起動し、標準入出力で推論を返す（ml/src/stdio-model.ts の相手）。

対戦サーバでの対戦（play_live.py）や、評価器の対戦（eval_bench.py）で使う。
Bun 側が盤面の復元と観測・候補の作成を行い、ここではモデルで推論して選んだ手を返すだけ。
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import torch
import torch.nn.functional as F

from . import checkpoint
from .model import Dims, PolicyValueNet, collate
from .selfplay import ML_DIR, _dumps_line, _loads


def load_model(ckpt_path: str) -> tuple[PolicyValueNet, dict[str, Any]]:
    ck = checkpoint.load(ckpt_path)
    dims = Dims.from_json(ck["dims"])
    a = ck.get("args", {})
    model = PolicyValueNet(dims, d=a.get("d", 64), layers=a.get("layers", 2), text_dim=ck.get("text_dim", 0))
    model.load_state_dict(ck["model"])
    model.eval()
    return model, ck


def absolutize_paths(env: dict[str, str], rest: list[str], flags: tuple[str, ...]) -> None:
    """Bun 側は ml/ で起動するので、ここ（実行した場所）から見えるパスは絶対パスにしておく"""
    if env.get("ML_DECKS") and Path(env["ML_DECKS"]).exists():
        env["ML_DECKS"] = str(Path(env["ML_DECKS"]).resolve())
    for i, a in enumerate(rest[:-1]):
        # 入力は存在するときだけ、出力（--out）はこれから作るので常に直す
        if (a in flags and Path(rest[i + 1]).exists()) or a == "--out":
            rest[i + 1] = str(Path(rest[i + 1]).resolve())


def serve(ckpt_path: str, script: str, rest: list[str], sample: bool = False, threads: int = 2,
          path_flags: tuple[str, ...] = ("--deck", "--decks", "--potential")) -> int:
    """script（ml/ からの相対パス）を起動し、終わるまで推論を返す。子プロセスの終了コードを返す"""
    torch.set_num_threads(threads)
    model, ck = load_model(ckpt_path)
    print(
        f"[model] {ckpt_path}: iter {ck.get('iter')} / 累計 {ck.get('total_games', 0)} 試合で学習したモデル",
        file=sys.stderr,
        flush=True,
    )
    # チェックポイントの語彙でワーカーを起動する（保存されていない古いチェックポイントでは現在のカタログから作る）
    env = os.environ.copy()
    env.update(checkpoint.vocab_env(ck, Path(tempfile.mkdtemp(prefix="coj-model-"))))
    rest = list(rest)
    absolutize_paths(env, rest, path_flags)
    proc = subprocess.Popen(["bun", "run", script, *rest], cwd=ML_DIR, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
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
                        "[model] チェックポイントと現在の観測フォーマットが一致しません。"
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
                    choice = torch.multinomial(probs, 1).item() if sample else int(probs.argmax().item())
                reply({"a": int(choice), "v": float(value[0].item()), "p": [round(float(p), 4) for p in probs[:n].tolist()]})
    except KeyboardInterrupt:
        pass
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        code = proc.wait()
    return code
