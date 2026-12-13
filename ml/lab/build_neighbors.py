"""ビューア用に、効果の近いカードの表と距離図を作る（カードが増えた時・近さの方式を変えた時に 1 回）。

  ml/.venv-cuda/Scripts/python.exe ml/lab/build_neighbors.py

近さは similarity.py の DEFAULT_METHOD（文章の埋め込み・言い回しの一致・LLM が構造化した効果を、
カード全体と一番近い能力の組の両方で比べて足したもの）。方式の比べ方は similarity.py --eval を参照。
出力: ml/lab/data/text-neighbors.json  {カードID: [[カードID, 近さ, {指標: 0〜1}], ...]}
        近さは全カードの組の中での順位（1 に近いほど上位。0.999 なら上位 0.1%）
      ml/lab/data/map3d.json          {カードID: [x, y, z]}（距離図。t-SNE で 3 次元に縮めたもの、-1〜1）
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

LAB = Path(__file__).resolve().parent
sys.path.insert(0, str(LAB))

from similarity import DEFAULT_METHOD, all_sims, indicator_sims, load_rows  # noqa: E402

METHOD = DEFAULT_METHOD


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(LAB / "data" / "text-neighbors.json"))
    ap.add_argument("--top", type=int, default=30)
    ap.add_argument("--perplexity", type=float, default=30, help="距離図（t-SNE）の近所の広さ。小さいほど細かい塊に分かれる")
    ap.add_argument("--device", default="cpu", help="学習中の GPU を邪魔しないよう既定は CPU")
    args = ap.parse_args()

    rows = load_rows()
    sim = all_sims(rows, args.device)[METHOD].astype(np.float64)
    ind = indicator_sims(rows)
    n = len(rows)
    off = ~np.eye(n, dtype=bool)
    # 近さを全ての組の中での順位（0〜1）に直す。方式を混ぜた値はそのままでは目盛りの意味がないため
    flat = np.sort(sim[off])
    pct = np.searchsorted(flat, sim, side="right") / len(flat)

    out: dict[str, list[list[object]]] = {}
    for i, r in enumerate(rows):
        order = [j for j in np.argsort(-sim[i]) if j != i]
        picked: list[list[object]] = []
        for j in order:
            # 同名（再録）は効果が同じなので並べない
            if rows[j]["name"] == r["name"]:
                continue
            # 3 つ目は近さの内訳（指標ごとの 0〜1）
            picked.append([rows[j]["id"], round(float(pct[i, j]), 5), {k: round(float(v[i, j]), 3) for k, v in ind.items()}])
            if len(picked) >= args.top:
                break
        out[r["id"]] = picked
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print(f"{n} 枚 → {args.out}")

    # 距離図（3 次元）。同じ近さから距離を作って t-SNE に渡す（近いもの同士を近くに置く。遠いもの同士の距離はあまり意味を持たない）
    from sklearn.manifold import TSNE

    dist = sim[off].max() - sim
    np.fill_diagonal(dist, 0.0)
    dist = np.maximum(dist, 0.0)
    xyz = TSNE(n_components=3, metric="precomputed", perplexity=args.perplexity, init="random", random_state=0).fit_transform(dist)
    xyz = xyz - xyz.mean(axis=0)
    xyz = xyz / np.abs(xyz).max()
    map_path = Path(args.out).with_name("map3d.json")
    map_path.write_text(json.dumps({r["id"]: [round(float(v), 4) for v in p] for r, p in zip(rows, xyz)}), encoding="utf-8")
    print(f"距離図 → {map_path}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
