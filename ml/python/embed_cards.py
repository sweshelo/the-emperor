"""カードテキストの埋め込みを作る（学習前に1回だけ）。

  python ml/python/embed_cards.py [--cards ml/cards/cards.json] [--out ml/cards/cards-emb.npy]

  --backend st    事前学習済みの多言語文章埋め込み（sentence-transformers）。既定。
                  初回はモデルをダウンロードするのでネットワークが必要（GCE では可）。
  --backend hash  文字 n-gram のハッシュ埋め込み。ネットワーク不要の簡易版（動作確認・比較用）。

出力は語彙順の float32 行列 [語彙数, dim]。0 行目（パディング）・1 行目（不明）とテキストのないカードはゼロ。
--dim を指定すると PCA で次元を落とす（既定 64）。

注意: 2026-12-13 から学習で使う ml/cards/cards-emb.npy は v3（ml/lab/kernel_emb.py で作る）。
このスクリプトの既定（--text v1）で上書きすると以前の埋め込みに戻る。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path

import numpy as np

from card_text import embed_text


def clean(text: str) -> str:
    # 「■」「【】」などはそのままにして、改行だけ空白に
    return re.sub(r"\s+", " ", text).strip()


def hash_embed(texts: list[str], dim: int = 512) -> np.ndarray:
    out = np.zeros((len(texts), dim), dtype=np.float32)
    for i, t in enumerate(texts):
        for n in (1, 2, 3):
            for j in range(len(t) - n + 1):
                h = int.from_bytes(hashlib.blake2b(t[j : j + n].encode(), digest_size=8).digest(), "little")
                out[i, h % dim] += 1.0 if (h >> 63) & 1 else -1.0
    norm = np.linalg.norm(out, axis=1, keepdims=True)
    return out / np.maximum(norm, 1e-6)


def st_embed(texts: list[str], model_name: str, batch: int) -> np.ndarray:
    from sentence_transformers import SentenceTransformer

    model = SentenceTransformer(model_name)
    prefix = "passage: " if "e5" in model_name else ""
    emb = model.encode([prefix + t for t in texts], batch_size=batch, normalize_embeddings=True, show_progress_bar=True)
    return np.asarray(emb, dtype=np.float32)


def pca(x: np.ndarray, dim: int) -> np.ndarray:
    if dim <= 0 or dim >= x.shape[1]:
        return x
    mu = x.mean(axis=0, keepdims=True)
    _, _, vt = np.linalg.svd(x - mu, full_matrices=False)
    y = (x - mu) @ vt[:dim].T
    return (y / (y.std(axis=0, keepdims=True) + 1e-6)).astype(np.float32)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cards", default="ml/cards/cards.json")
    ap.add_argument("--out", default="ml/cards/cards-emb.npy")
    ap.add_argument("--backend", default="st", choices=["st", "hash"])
    ap.add_argument("--model", default="intfloat/multilingual-e5-small")
    ap.add_argument("--dim", type=int, default=64, help="PCA 後の次元。0 で落とさない")
    ap.add_argument("--batch", type=int, default=64)
    ap.add_argument(
        "--text",
        default="v1",
        choices=["v1", "v2"],
        help="v1: カード名＋本文そのまま（cards-emb.npy）。v2: 能力名・カード名を除き、括弧書きを card_text.py の決まりで整えた本文",
    )
    args = ap.parse_args()

    table = json.loads(Path(args.cards).read_text(encoding="utf-8"))
    rows = table["rows"]
    vocab = len(table["struct"])
    has = [r for r in rows if r["text"].strip()]
    texts = [f"{r['name']}。{clean(r['text'])}" if args.text == "v1" else (embed_text(r["text"], r["name"]) or clean(r["text"])) for r in has]
    raw = hash_embed(texts) if args.backend == "hash" else st_embed(texts, args.model, args.batch)
    red = pca(raw, args.dim)
    emb = np.zeros((vocab, red.shape[1]), dtype=np.float32)
    for r, v in zip(has, red):
        emb[r["index"]] = v
    np.save(args.out, emb)
    meta = {"vocabHash": table["vocabHash"], "backend": args.backend, "model": args.model if args.backend == "st" else None, "dim": int(emb.shape[1]), "text": args.text}
    Path(args.out).with_suffix(".json").write_text(json.dumps(meta), encoding="utf-8")
    print(f"{len(has)} 枚のテキストを埋め込み → {args.out} {emb.shape}（{args.backend}）")


if __name__ == "__main__":
    main()
