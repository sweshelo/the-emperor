"""カードごとの固定表（構造化効果・テキスト埋め込み）の読み込み。"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import torch

ML_DIR = Path(__file__).resolve().parents[2]
DEFAULT_CARDS = ML_DIR / "cards" / "cards.json"
# 2026-12-13 から v3（ml/lab/kernel_emb.py：効果の近さをカーネル PCA で 64 次元に）。以前の v1（embed_cards.py の既定）は cards-emb-v1.npy
DEFAULT_EMB = ML_DIR / "cards" / "cards-emb.npy"


def export_cards(path: Path) -> None:
    """TypeScript 側から特徴表を書き出す（LLM 出力・カード定義の更新を反映）。"""
    subprocess.run(["bun", "run", str(ML_DIR / "tools" / "export-cards.ts"), str(path)], check=True, cwd=ML_DIR.parent)


def load_card_tables(
    dims: dict[str, Any], cards_path: Path = DEFAULT_CARDS, emb_path: Path | None = DEFAULT_EMB
) -> tuple[torch.Tensor, torch.Tensor | None, dict[str, Any]]:
    """(構造化効果の表, テキスト埋め込みの表 or None, メタ情報) を返す。

    特徴表がない・語彙が変わっている場合は書き出し直す。
    テキスト埋め込みがない・語彙が合わない場合は None（テキストなしで学習）。
    """
    want = dims.get("vocabHash")
    table: dict[str, Any] | None = json.loads(cards_path.read_text(encoding="utf-8")) if cards_path.exists() else None
    if table is None or table.get("vocabHash") != want or table.get("structDim") != dims.get("cardStruct"):
        export_cards(cards_path)
        table = json.loads(cards_path.read_text(encoding="utf-8"))
    struct = torch.tensor(table["struct"], dtype=torch.float32)
    sources: dict[str, int] = {}
    for r in table["rows"]:
        sources[r["source"]] = sources.get(r["source"], 0) + 1
    meta: dict[str, Any] = {"vocabHash": want, "struct_sources": sources, "text": None}

    text = None
    if emb_path is not None and emb_path.exists():
        emb_meta_path = emb_path.with_suffix(".json")
        emb_meta = json.loads(emb_meta_path.read_text(encoding="utf-8")) if emb_meta_path.exists() else {}
        arr = np.load(emb_path)
        if emb_meta.get("vocabHash") == want and arr.shape[0] == struct.shape[0]:
            text = torch.from_numpy(arr.astype(np.float32))
            meta["text"] = emb_meta
        else:
            print(f"警告: テキスト埋め込み {emb_path} の語彙が現在のカードと一致しません。embed_cards.py で作り直してください。", flush=True)
    return struct, text, meta
