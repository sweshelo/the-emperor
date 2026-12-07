"""チェックポイントの読み書きと語彙（カードID ↔ 埋め込み行）の固定。

モデルの card_emb はカードIDの並び（語彙）と1対1に対応する。
語彙はワーカー（encode.ts）がカタログから作るため、カタログが更新されると並びが変わり、
学習済みモデルが別のカードを見ていることになる。これを防ぐため:

- 語彙をチェックポイントと config.json に保存する
- 学習再開・解析・対戦時は、チェックポイントの語彙をファイルに書き出し、
  環境変数 ML_VOCAB でワーカーに渡して同じ並びを使わせる
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import torch


def load(path: str | Path) -> dict[str, Any]:
    return torch.load(path, weights_only=False, map_location="cpu")


def vocab_env(ck: dict[str, Any] | None, out_dir: str | Path) -> dict[str, str]:
    """チェックポイントの語彙をワーカーに渡すための環境変数を返す。

    語彙を持たない旧チェックポイントの場合は空の dict を返す（ワーカーは現在のカタログから語彙を作る）。
    """
    if not ck:
        return {}
    vocab = ck.get("vocab")
    if not vocab:
        print(
            "[vocab] このチェックポイントには語彙が保存されていません。現在のカタログから作った語彙を使います"
            "（学習時からカードが増減していると、埋め込みがずれます）",
            file=sys.stderr,
            flush=True,
        )
        return {}
    path = Path(out_dir) / "vocab.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(vocab, ensure_ascii=False), encoding="utf-8")
    return {"ML_VOCAB": str(path.resolve())}


def check_dims(ck: dict[str, Any] | None, worker_dims: dict[str, Any]) -> None:
    """チェックポイントとワーカーの入力次元が一致することを確かめる。"""
    if not ck or "dims" not in ck:
        return
    if ck["dims"] != worker_dims:
        raise RuntimeError(
            f"チェックポイントとワーカーの入力次元が一致しません: ckpt={ck['dims']} worker={worker_dims}"
        )
