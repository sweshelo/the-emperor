"""自己対戦の局面と勝敗から「有利さの式」Φ(s)（ml/src/potential.ts）の係数を当てはめる。

  python ml/python/fit_potential.py --ckpt ml/runs/real-decks/latest.pt --games 400
  python ml/python/fit_potential.py --load ml/runs/potential/samples.json   # 集めたデータで当てはめ直す
  # 学習と同じデッキで集める（--model-decks は train.py と同じ指定。自己対戦なので両方の席に使う）
  python ml/python/fit_potential.py --ckpt ml/runs/ppo/latest.pt --model-decks red,green,hitomi,blue,new-decks*3 --out ml/runs/potential-v3

学習済みモデル同士で（方策の確率に従って）対戦させ、各判断時点の基本的な盤面の材料
（ライフ・ユニット・手札などの「自分 − 相手」の差）と、その判断をした側が最終的に勝ったかを記録する。
それをロジスティック回帰（勝つ確率 = sigmoid(Σ 係数 × 材料)）で当てはめ、係数と当てはまり具合を出す。

材料は Bun 側（potential.ts）で計算し、観測の obs["pf"] として受け取る。評価器も同じ計算を使う。
係数は coef.json に保存し、評価器（ML_POTENTIAL）から読み込む。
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
from coj_ml.model import act  # noqa: E402
from coj_ml.selfplay import Worker, play  # noqa: E402

# 材料の説明（並びは ml/src/potential.ts の POTENTIAL_FEATURES。ワーカーの hello から受け取る）
UNITS = {
    "life": "ライフ 1 点",
    "life_x_round": "ライフ 1 点 × (ラウンド / 10)",
    "units": "ユニット 1 体",
    "dominant": "相手のどのユニットより BP が高いユニット 1 体",
    "dominant_lv2": "　そのうちレベル 2 以上",
    "dominant_active": "　そのうち行動可能",
    "hand": "手札 1 枚",
    "trigger": "トリガーゾーン 1 枚",
    "joker": "ジョーカーゲージ 10%",
    "cpmax": "CP 最大値 1",
    "my_turn": "自分の手番（1/0）",
    "first": "自分が先攻（1/0）",
}


def collect(args: argparse.Namespace) -> tuple[list[str], list[dict[str, Any]]]:
    ck = checkpoint.load(args.ckpt)
    model = checkpoint.build_model(ck)
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    model.to(dev)

    env = checkpoint.vocab_env(ck, Path(args.ckpt).parent)
    env["ML_POTENTIAL_FEATURES"] = "1"  # 観測に有利さの式の材料（obs["pf"]）を付けさせる
    if os.environ.get("ML_DECKS") and Path(os.environ["ML_DECKS"]).exists():
        env["ML_DECKS"] = str(Path(os.environ["ML_DECKS"]).resolve())
    workers = [Worker(seed=args.seed + i, env=env) for i in range(args.workers)]
    try:
        if workers[0].dims != ck["dims"]:
            raise SystemExit("チェックポイントと現在の観測フォーマットが一致しません。")
        names = workers[0].pf_names
        model_decks = [d.strip() for d in (args.model_decks or "").split(",") if d.strip()]
        per = math.ceil(args.games / args.workers)
        print(f"[fit] {args.ckpt}（iter {ck.get('iter')}）同士で {per * args.workers} 試合を集めます", file=sys.stderr, flush=True)
        with torch.no_grad():
            episodes, _ = play(
                workers, lambda o, gr: act(model, o, gr), per, opponent="self", greedy=False, concurrency=16, model_decks=model_decks
            )
    finally:
        for w in workers:
            w.close()

    samples = []
    for ep in episodes:
        if ep.reward == 0:
            continue
        for s in ep.steps:
            samples.append({"gid": ep.info["gid"], "x": s.obs["pf"], "y": 1 if ep.reward > 0 else 0,
                            "v": s.v, "round": s.obs["g"][5] * 10, "deck": ep.info.get("deck", "")})
    return names, samples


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
    ap.add_argument("--model-decks", default=None, help="局面を集めるデッキ（train.py の --model-decks と同じ指定）。省くとプールから")
    ap.add_argument("--out", default="ml/runs/potential", help="集めたデータと係数の保存先")
    ap.add_argument("--load", help="集めたデータ（samples.json）から当てはめ直す")
    args = ap.parse_args()

    out = Path(args.out)
    if args.load:
        data = json.loads(Path(args.load).read_text(encoding="utf-8"))
        names, samples = data["features"], data["samples"]
    else:
        if not args.ckpt:
            raise SystemExit("--ckpt か --load を指定してください")
        names, samples = collect(args)
        out.mkdir(parents=True, exist_ok=True)
        (out / "samples.json").write_text(json.dumps({"features": names, "samples": samples}), encoding="utf-8")

    gids = sorted({s["gid"] for s in samples})
    random.Random(0).shuffle(gids)
    test_g = set(gids[: len(gids) // 5])
    tr = [s for s in samples if s["gid"] not in test_g]
    te = [s for s in samples if s["gid"] in test_g]
    to_t = lambda ss, k: torch.tensor([s[k] for s in ss], dtype=torch.float64)  # noqa: E731
    xtr, ytr, xte, yte = to_t(tr, "x"), to_t(tr, "y"), to_t(te, "x"), to_t(te, "y")
    print(f"\n局面 {len(samples)}（{len(gids)} 試合）: 当てはめ {len(tr)} / 検証 {len(te)}（{len(test_g)} 試合）")

    w, b = fit(xtr, ytr, args.l2)
    print("\n係数（勝つ確率の対数オッズへの寄与。正なら有利）")
    life_w = float(w[0])
    for n, wi in zip(names, w.tolist()):
        print(f"  {n:16s} {wi:+.3f}   {UNITS.get(n, '')}")
    print(f"  {'bias':16s} {float(b):+.3f}")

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

    # デッキ別（デッキの記録がある時だけ。式がデッキの勝ち筋を外していないかを見る）
    dte = [s.get("deck", "") for s in te]
    decks = sorted({d for d in dte if d}, key=lambda d: -dte.count(d))
    if decks:
        print("\nデッキ別の当てはまり（検証用の試合。logloss: 全材料の式 / 価値ヘッド、正解率: 同）")
        lg_f, lg_v = xte @ w + b, torch.log((1 + v) / (1 - v))
        for d in decks[:20]:
            mask = torch.tensor([x == d for x in dte])
            if mask.sum() < 50:
                continue
            mf, mv = metrics(lg_f[mask], yte[mask]), metrics(lg_v[mask], yte[mask])
            print(f"  {d[:24]:24s} {mf['logloss']:.3f} / {mv['logloss']:.3f}   {mf['acc']:.1%} / {mv['acc']:.1%}（{int(mask.sum())} 局面）")

    life5 = life_w + float(w[1]) * 0.5
    if life5:
        print("\nラウンド 5 時点のライフ 1 点に換算すると")
        for i, n in enumerate(names[2:], start=2):
            print(f"  {UNITS.get(n, n):24s} = ライフ {float(w[i]) / life5:+.2f} 点")

    out.mkdir(parents=True, exist_ok=True)
    (out / "coef.json").write_text(json.dumps({"features": names, "w": w.tolist(), "b": float(b)}, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
