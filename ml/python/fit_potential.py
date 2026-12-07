"""自己対戦の局面と勝敗から「有利さの式」Φ(s) の係数を当てはめる。

  python ml/python/fit_potential.py --ckpt ml/runs/real-decks/latest.pt --games 400
  python ml/python/fit_potential.py --load ml/runs/potential/samples.json   # 集めたデータで当てはめ直す

学習済みモデル同士で（方策の確率に従って）対戦させ、各判断時点の基本的な盤面の材料
（ライフ・ユニット・手札などの「自分 − 相手」の差）と、その判断をした側が最終的に勝ったかを記録する。
それをロジスティック回帰（勝つ確率 = sigmoid(Σ 係数 × 材料)）で当てはめ、係数と当てはまり具合を出す。

材料はすべて観測（obs）から計算するので、Bun 側の変更はいらない。
試合単位でデータを分け、当てはめに使わなかった試合で精度を測る（同じ試合の局面は似ているため）。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys
from pathlib import Path
from typing import Any

import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml import checkpoint  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, act  # noqa: E402
from coj_ml.selfplay import Worker, play  # noqa: E402

# ml/src/encode.ts の並びに合わせる
ZONES = ["myHand", "myField", "myTrigger", "oppField", "oppTrigger", "myJoker", "other",
         "myDeck", "myTrash", "oppTrash", "oppHandKnown", "oppSeen"]
Z_MY_FIELD, Z_OPP_FIELD = ZONES.index("myField"), ZONES.index("oppField")
E_BP = len(ZONES) + 6 + 7 + 1   # zones, types, colors, cost の次
E_ACTIVE = E_BP + 2             # bp, lv の次

# (名前, 単位の説明)
FEATURES = [
    ("life", "ライフ 1 点"),
    ("life_x_round", "ライフ 1 点 × (ラウンド / 10)"),
    ("units", "ユニット 1 体"),
    ("bp", "フィールドの BP 合計 1000"),
    ("active", "行動可能なユニット 1 体"),
    ("hand", "手札 1 枚"),
    ("trigger", "トリガーゾーン 1 枚"),
    ("joker", "ジョーカーゲージ 10%"),
    ("cpmax", "CP 最大値 1"),
    ("deck", "デッキ残り 1 枚"),
    ("my_turn", "自分の手番（1/0）"),
    ("first", "自分が先攻（1/0）"),
]


def features(obs: dict[str, Any]) -> list[float]:
    """判断した側から見た材料。値は「自分 − 相手」の差（手番・先攻は 1/0）"""
    g = obs["g"]
    my_life, opp_life = g[0] * 8, g[1] * 8
    rnd = g[5] * 10
    my = {"units": 0.0, "bp": 0.0, "active": 0.0}
    opp = {"units": 0.0, "bp": 0.0, "active": 0.0}
    for e in obs["ef"]:
        side = my if e[Z_MY_FIELD] else opp if e[Z_OPP_FIELD] else None
        if side is None:
            continue
        side["units"] += 1
        side["bp"] += e[E_BP] * 10000 / 1000
        side["active"] += e[E_ACTIVE]
    return [
        my_life - opp_life,
        (my_life - opp_life) * rnd / 10,
        my["units"] - opp["units"],
        my["bp"] - opp["bp"],
        my["active"] - opp["active"],
        (g[8] - g[9]) * 7,
        (g[12] - g[13]) * 4,
        (g[14] - g[15]) * 10,
        (g[3] - g[4]) * 12,
        (g[10] - g[11]) * 40,
        g[6],
        g[7],
    ]


def collect(args: argparse.Namespace) -> list[dict[str, Any]]:
    ck = checkpoint.load(args.ckpt)
    dims = Dims.from_json(ck["dims"])
    a = ck.get("args", {})
    model = PolicyValueNet(dims, d=a.get("d", 64), layers=a.get("layers", 2), text_dim=ck.get("text_dim", 0))
    model.load_state_dict(ck["model"])
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    model.to(dev)

    env = checkpoint.vocab_env(ck, Path(args.ckpt).parent)
    if os.environ.get("ML_DECKS") and Path(os.environ["ML_DECKS"]).exists():
        env["ML_DECKS"] = str(Path(os.environ["ML_DECKS"]).resolve())
    workers = [Worker(seed=args.seed + i, env=env) for i in range(args.workers)]
    try:
        if workers[0].dims != ck["dims"]:
            raise SystemExit("チェックポイントと現在の観測フォーマットが一致しません。")
        per = math.ceil(args.games / args.workers)
        print(f"[fit] {args.ckpt}（iter {ck.get('iter')}）同士で {per * args.workers} 試合を集めます", file=sys.stderr, flush=True)
        with torch.no_grad():
            episodes, _ = play(workers, lambda o, gr: act(model, o, gr), per, opponent="self", greedy=False, concurrency=16)
    finally:
        for w in workers:
            w.close()

    samples = []
    for ep in episodes:
        if ep.reward == 0:
            continue
        for s in ep.steps:
            samples.append({"gid": ep.info["gid"], "x": features(s.obs), "y": 1 if ep.reward > 0 else 0,
                            "v": s.v, "round": s.obs["g"][5] * 10})
    return samples


def fit(x: torch.Tensor, y: torch.Tensor, l2: float) -> tuple[torch.Tensor, torch.Tensor]:
    """L2 正則化つきロジスティック回帰（標準化した材料で解き、元の単位の係数に戻す）"""
    mu, sd = x.mean(0), x.std(0).clamp_min(1e-6)
    z = (x - mu) / sd
    w = torch.zeros(x.shape[1], dtype=torch.float64, requires_grad=True)
    b = torch.zeros(1, dtype=torch.float64, requires_grad=True)
    opt = torch.optim.LBFGS([w, b], max_iter=500, line_search_fn="strong_wolfe")

    def closure() -> torch.Tensor:
        opt.zero_grad()
        loss = torch.nn.functional.binary_cross_entropy_with_logits(z @ w + b, y) + l2 * (w * w).sum()
        loss.backward()
        return loss

    opt.step(closure)
    w_raw = (w / sd).detach()
    b_raw = (b - (w * mu / sd).sum()).detach()
    return w_raw, b_raw


def metrics(logit: torch.Tensor, y: torch.Tensor) -> dict[str, float]:
    p = torch.sigmoid(logit).clamp(1e-6, 1 - 1e-6)
    ll = float(-(y * p.log() + (1 - y) * (1 - p).log()).mean())
    acc = float(((p > 0.5).double() == y).double().mean())
    return {"logloss": ll, "acc": acc}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt")
    ap.add_argument("--games", type=int, default=400)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--seed", type=int, default=777)
    ap.add_argument("--l2", type=float, default=1e-4)
    ap.add_argument("--out", default="ml/runs/potential", help="集めたデータと係数の保存先")
    ap.add_argument("--load", help="集めたデータ（samples.json）から当てはめ直す")
    args = ap.parse_args()

    out = Path(args.out)
    if args.load:
        samples = json.loads(Path(args.load).read_text(encoding="utf-8"))
    else:
        if not args.ckpt:
            raise SystemExit("--ckpt か --load を指定してください")
        samples = collect(args)
        out.mkdir(parents=True, exist_ok=True)
        (out / "samples.json").write_text(json.dumps(samples), encoding="utf-8")

    gids = sorted({s["gid"] for s in samples})
    random.Random(0).shuffle(gids)
    test_g = set(gids[: len(gids) // 5])
    tr = [s for s in samples if s["gid"] not in test_g]
    te = [s for s in samples if s["gid"] in test_g]
    to_t = lambda ss, k: torch.tensor([s[k] for s in ss], dtype=torch.float64)  # noqa: E731
    xtr, ytr, xte, yte = to_t(tr, "x"), to_t(tr, "y"), to_t(te, "x"), to_t(te, "y")
    print(f"\n局面 {len(samples)}（{len(gids)} 試合）: 当てはめ {len(tr)} / 検証 {len(te)}（{len(test_g)} 試合）")

    w, b = fit(xtr, ytr, args.l2)
    names = [n for n, _ in FEATURES]
    print("\n係数（勝つ確率の対数オッズへの寄与。正なら有利）")
    life_w = float(w[0])
    for (n, unit), wi in zip(FEATURES, w.tolist()):
        print(f"  {n:13s} {wi:+.3f}   {unit}")
    print(f"  {'bias':13s} {float(b):+.3f}")

    # 比較: 定数 / ライフ差だけ / 全材料 / 価値ヘッド
    base_p = float(ytr.mean())
    rows = [("定数（常に {:.0%}）".format(base_p), torch.full_like(yte, math.log(base_p / (1 - base_p))))]
    wl, bl = fit(xtr[:, :2], ytr, args.l2)
    rows.append(("ライフ差だけ", xte[:, :2] @ wl + bl))
    rows.append(("全材料（この式）", xte @ w + b))
    v = to_t(te, "v").clamp(-0.999, 0.999)
    rows.append(("価値ヘッド V(s)", torch.log((1 + v) / (1 - v))))  # V は勝率を [-1, 1] にしたもの
    print("\n検証用の試合での当てはまり（logloss は小さいほど良い。定数が基準）")
    for name, lg in rows:
        m = metrics(lg, yte)
        print(f"  {name:20s} logloss {m['logloss']:.3f}   正解率 {m['acc']:.1%}")

    print("\nラウンド別の正解率（全材料の式 / 価値ヘッド）")
    rte = to_t(te, "round")
    for lo, hi in [(0, 2), (3, 5), (6, 8), (9, 10)]:
        mask = (rte >= lo) & (rte <= hi)
        if mask.sum() < 50:
            continue
        a1 = metrics((xte @ w + b)[mask], yte[mask])["acc"]
        a2 = metrics(torch.log((1 + v) / (1 - v))[mask], yte[mask])["acc"]
        print(f"  ラウンド {lo}〜{hi}: {a1:.1%} / {a2:.1%}（{int(mask.sum())} 局面）")

    life5 = life_w + float(w[1]) * 0.5
    if life5:
        print("\nラウンド 5 時点のライフ 1 点に換算すると")
        for i, (n, unit) in enumerate(FEATURES[2:], start=2):
            print(f"  {unit:22s} = ライフ {float(w[i]) / life5:+.2f} 点")

    out.mkdir(parents=True, exist_ok=True)
    (out / "coef.json").write_text(json.dumps({"features": names, "w": w.tolist(), "b": float(b)}, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
