"""学習用のカード埋め込みを、ビューアの「効果の近さ」から作る（カーネル PCA）。

  ml/.venv-cuda/Scripts/python.exe ml/lab/kernel_emb.py [--method mix+能力] [--out ml/cards/cards-emb-v3.npy] [--eval]

近さの行列（similarity.py）を中心化して固有分解し、上位 dim 個の成分を埋め込みにする（embed_cards.py と同じく各次元を標準化）。
文章の埋め込みを PCA で縮めるより、64 次元に縮めた後も「効果の近いカードが近い」が残りやすい。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

LAB = Path(__file__).resolve().parent
ML = LAB.parent
sys.path.insert(0, str(LAB))

from similarity import all_sims, cosine_matrix, evaluate, load_rows, standardize  # noqa: E402


def kernel_pca(sim: np.ndarray, dim: int) -> np.ndarray:
    k = standardize(sim.astype(np.float64))
    k = (k + k.T) / 2
    n = len(k)
    h = np.eye(n) - np.ones((n, n)) / n
    kc = h @ k @ h
    w, v = np.linalg.eigh(kc)
    order = np.argsort(-w)[:dim]
    y = v[:, order] * np.sqrt(np.maximum(w[order], 0))
    return (y / (y.std(axis=0, keepdims=True) + 1e-6)).astype(np.float32)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--method", default="mix+能力")
    ap.add_argument("--dim", type=int, default=64)
    ap.add_argument("--out", default=str(ML / "cards" / "cards-emb-v3.npy"))
    ap.add_argument("--eval", action="store_true", help="v1・v2 と並べて評価だけする（書き出さない）")
    args = ap.parse_args()

    rows = load_rows()
    sims = all_sims(rows)
    emb = kernel_pca(sims[args.method], args.dim)
    if args.eval:
        idx = [r["index"] for r in rows]
        table = {
            "v1(今の学習)": cosine_matrix(np.load(ML / "cards" / "cards-emb.npy")[idx]),
            "v2": cosine_matrix(np.load(ML / "cards" / "cards-emb-v2.npy")[idx]),
            f"v3({args.method})": cosine_matrix(emb),
            f"元の近さ({args.method})": sims[args.method],
        }
        evaluate(rows, table)
        return
    cards = json.loads((ML / "cards" / "cards.json").read_text(encoding="utf-8"))
    out = np.zeros((len(cards["struct"]), emb.shape[1]), dtype=np.float32)
    for r, v in zip(rows, emb):
        out[r["index"]] = v
    np.save(args.out, out)
    meta = {"vocabHash": cards["vocabHash"], "backend": "kernel-pca", "model": f"similarity.py:{args.method}", "dim": int(out.shape[1]), "text": "v2"}
    Path(args.out).with_suffix(".json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    print(f"{len(rows)} 枚 → {args.out} {out.shape}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
