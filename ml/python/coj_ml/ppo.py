"""PPO による方策・価値の同時更新。

各選択の評価（信用割当）は GAE で行う:
  δ_t = r_t + γ V(s_{t+1}) − V(s_t)
  A_t = Σ (γλ)^k δ_{t+k}
報酬は試合終了時の ±1。V(s) が「その局面からの勝率」を学ぶことで、
個々の選択に「勝率をどれだけ動かしたか」という優位度が割り当てられる。

有利さの式による差分報酬（ポテンシャル型シェーピング）を足すこともできる:
  r'_t = r_t + β (φ(s_{t+1}) − φ(s_t))、終局の φ は 0
φ(s) は有利さの式（ml/src/potential.ts の材料 × 係数）を V と同じ [-1, 1] の尺度にしたもの。
割引なし（γ=1）では試合全体の和が −β φ(s_0) という定数になるので、最善の戦い方は変わらない
（どの手を選んでも差分の合計は変えられないので、式の「抜け穴」を突いても得をしない）。

差分報酬は優位度（方策の学習）にだけ使い、価値ヘッドの学習目標には入れない:
  優位度  δ_t = r_t + γ U(s_{t+1}) − U(s_t)、U = V + β φ（「価値ヘッドに β φ を足した予測」を基準にする）
  価値の目標 = 差分報酬なしの GAE の戻り値（価値ヘッドは勝率だけを学ぶ）
こうすると価値ヘッドが「勝率 − β φ」に汚れず、β を減らしていっても価値の目標が動かない。
探索・評価器・ドローの価値の判断に価値ヘッドを使うときも、そのまま勝率として読める。
PPOConfig.shaping_in_value=True で、以前の挙動（価値ヘッドも差分報酬込みの戻り値を学ぶ）に戻せる。

手本の方策（模倣学習のチェックポイント）を anchor として渡すと、KL(手本 || 現在) を罰則に足す。
PPO が手本から離れすぎて崩れる（エントロピーが上がり続けて勝率が下がる）のを抑えるため。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

from .model import PolicyValueNet, collate, model_device
from .selfplay import Episode


@dataclass
class PPOConfig:
    gamma: float = 1.0
    lam: float = 0.95
    clip: float = 0.2
    epochs: int = 3
    batch_size: int = 512
    lr: float = 3e-4
    value_coef: float = 0.5
    entropy_coef: float = 0.01
    aux_coef: float = 0.2
    max_grad_norm: float = 1.0
    # 差分報酬を価値ヘッドの学習目標にも入れる（以前の挙動。比較用）
    shaping_in_value: bool = False
    # 1 エポックの平均の近似 KL（更新前 → 更新後）がこれを超えたら、残りのエポックを打ち切る（0 で無効）
    target_kl: float = 0.0
    # 手本の方策への KL(手本 || 現在) の係数（anchor を渡したときだけ効く）
    anchor_kl: float = 0.0


@dataclass
class Potential:
    """有利さの式の係数（fit_potential.py の coef.json）"""

    w: np.ndarray
    b: float

    def phi(self, obs: dict[str, Any]) -> float:
        """局面の φ（[-1, 1]。勝つ確率 p を 2p-1 にしたもの = tanh(対数オッズ/2)）。材料がなければ 0"""
        pf = obs.get("pf")
        if not pf:
            return 0.0
        return float(np.tanh((float(np.dot(self.w, pf)) + self.b) / 2))


def compute_gae(
    ep: Episode,
    gamma: float,
    lam: float,
    phis: list[float] | None = None,
    beta: float = 0.0,
    shaping_in_value: bool = False,
) -> tuple[list[float], list[float]]:
    """優位度と価値の目標を返す。

    phis と beta を渡すと、優位度には差分報酬 β(γφ(s') − φ(s)) を足す。
    価値の目標は shaping_in_value=False（既定）なら差分報酬なしで計算する（価値ヘッドは勝率だけを学ぶ）。
    """
    shaped = phis is not None and beta != 0.0
    adv = _gae(ep, gamma, lam, phis if shaped else None, beta)
    if not shaped or shaping_in_value:
        ret = [a + s.v for a, s in zip(adv, ep.steps)]
    else:
        raw = _gae(ep, gamma, lam, None, 0.0)
        ret = [a + s.v for a, s in zip(raw, ep.steps)]
    return adv, ret


def _gae(ep: Episode, gamma: float, lam: float, phis: list[float] | None, beta: float) -> list[float]:
    T = len(ep.steps)
    adv = [0.0] * T
    last = 0.0
    for t in reversed(range(T)):
        v = ep.steps[t].v
        next_v = ep.steps[t + 1].v if t + 1 < T else 0.0
        r = ep.reward if t == T - 1 else 0.0
        if phis is not None:
            next_phi = phis[t + 1] if t + 1 < T else 0.0
            r += beta * (gamma * next_phi - phis[t])
        delta = r + gamma * next_v - v
        last = delta + gamma * lam * last
        adv[t] = last
    return adv


def _binned_fit(preds: list[float], outcomes: list[float], phases: list[int], prefix: str) -> dict[str, float]:
    """予測（[-1, 1]）と勝敗（±1）の当てはまり。phases は 0/1/2（試合の序盤・中盤・終盤）"""
    out: dict[str, float] = {}
    p = np.asarray(preds, dtype=np.float64)
    z = np.asarray(outcomes, dtype=np.float64)
    ph = np.asarray(phases)
    keep = z != 0  # 引き分けは符号の正解を決められないので除く
    if not keep.any():
        return out
    p, z, ph = p[keep], z[keep], ph[keep]
    out[f"{prefix}_mse"] = float(np.mean((p - z) ** 2))  # 常に 0 と予測すると 1.0
    out[f"{prefix}_sign_acc"] = float(np.mean(np.sign(p) == z))
    for i, name in enumerate(("early", "mid", "late")):
        m = ph == i
        if m.any():
            out[f"{prefix}_sign_acc_{name}"] = float(np.mean(np.sign(p[m]) == z[m]))
    return out


def rollout_diagnostics(
    episodes: list[Episode], potential: Potential | None = None, beta: float = 0.0
) -> dict[str, float]:
    """自己対戦の軌跡から、価値ヘッド（と有利さの式）が勝敗をどれだけ当てているかを測る。

    v は行動を選んだときの価値ヘッドの出力（更新前）。試合の進み具合で序盤・中盤・終盤に分ける。
    有利さの式の材料（obs["pf"]）があれば、φ の当てはまりも並べて出す（価値ヘッドが式に勝っているかの物差し）。
    差分報酬を使っているときは、1 試合ぶんの差分報酬の合計（= −βφ(s_0)、定数のはず）と、
    優位度のばらつきのうち差分報酬が占める大きさも出す（式の「抜け穴」を突く動きの見張り）。
    """
    vs: list[float] = []
    phis: list[float] = []
    zs: list[float] = []
    phases: list[int] = []
    phi_zs: list[float] = []
    phi_phases: list[int] = []
    shaping_sums: list[float] = []
    shaping_terms: list[float] = []
    for ep in episodes:
        T = len(ep.steps)
        ep_phis: list[float] = []
        for t, s in enumerate(ep.steps):
            phase = min(2, 3 * t // max(T, 1))
            vs.append(s.v)
            zs.append(ep.reward)
            phases.append(phase)
            if potential is not None and s.obs.get("pf"):
                ph = potential.phi(s.obs)
                ep_phis.append(ph)
                phis.append(ph)
                phi_zs.append(ep.reward)
                phi_phases.append(phase)
        if potential is not None and beta and len(ep_phis) == T and T > 0:
            terms = [beta * ((ep_phis[t + 1] if t + 1 < T else 0.0) - ep_phis[t]) for t in range(T)]
            shaping_terms.extend(terms)
            shaping_sums.append(sum(terms))
    out = _binned_fit(vs, zs, phases, "value")
    if phis:
        out.update(_binned_fit(phis, phi_zs, phi_phases, "phi"))
    if shaping_sums:
        out["shaping_sum_mean"] = float(np.mean(shaping_sums))
        out["shaping_term_std"] = float(np.std(shaping_terms))
    return out


# collate の出力のうち、エンティティ軸・候補軸を持つもの（ミニバッチごとに必要な長さまで切り詰める）
_ENTITY_KEYS = ("eid", "fid", "ef", "emask")
_CAND_KEYS = ("cf", "cref", "cref2", "cmask")


def update(
    model: PolicyValueNet,
    opt: torch.optim.Optimizer,
    episodes: list[Episode],
    cfg: PPOConfig,
    potential: Potential | None = None,
    beta: float = 0.0,
    anchor: PolicyValueNet | None = None,
) -> dict[str, Any]:
    """PPO 更新。モデルが置かれたデバイスで学習する。

    anchor（手本の方策）を渡すと KL(手本 || 現在) × cfg.anchor_kl を損失に足す。

    観測は最初に一度だけまとめてテンソル化してデバイスに置き、
    エポック・ミニバッチはインデックスで切り出す（同じ観測を何度もテンソル化しない）。
    """
    dev = model_device(model)
    obs: list[dict[str, Any]] = []
    acts: list[int] = []
    old_logps: list[float] = []
    advs_l: list[float] = []
    rets_l: list[float] = []
    auxs: list[list[int]] = []
    phi_abs: list[float] = []
    for ep in episodes:
        phis = [potential.phi(s.obs) for s in ep.steps] if potential is not None and beta else None
        if phis:
            phi_abs.extend(abs(p) for p in phis)
        adv, ret = compute_gae(ep, cfg.gamma, cfg.lam, phis, beta, cfg.shaping_in_value)
        for s, a_, r_ in zip(ep.steps, adv, ret):
            obs.append(s.obs)
            acts.append(s.a)
            old_logps.append(s.logp)
            advs_l.append(a_)
            rets_l.append(r_)
            auxs.append(s.aux)
    N = len(obs)
    if N == 0:
        return {}

    data = collate(obs, dev)
    elen = torch.tensor([max(1, len(o["eid"])) for o in obs], device=dev)
    clen = torch.tensor([max(1, len(o["cf"])) for o in obs], device=dev)
    a_all = torch.tensor(acts, device=dev)
    old_logp_all = torch.tensor(old_logps, device=dev)
    adv_all = torch.tensor(advs_l, device=dev)
    adv_all = (adv_all - adv_all.mean()) / (adv_all.std() + 1e-8)
    ret_all = torch.tensor(rets_l, device=dev)
    # 補助課題の正解（相手の非公開カードの ID 一覧）を -1 埋めの表にしておく
    K = max(1, max(len(x) for x in auxs))
    aux_np = np.full((N, K), -1, dtype=np.int64)
    for i, x in enumerate(auxs):
        if x:
            aux_np[i, : len(x)] = x
    aux_idx = torch.from_numpy(aux_np).to(dev)
    has_aux_all = aux_idx[:, 0] >= 0
    vocab = model.dims.vocab

    model.train()
    if anchor is not None:
        anchor.eval()
    # policy, value, entropy, clipfrac, aux_loss, aux_recall10, approx_kl, anchor_kl
    sums = torch.zeros(8, device=dev)
    n_mb = 0
    epochs_run = 0
    for _ in range(cfg.epochs):
        epochs_run += 1
        epoch_kl = torch.zeros((), device=dev)
        epoch_mb = 0
        perm = torch.randperm(N, device=dev)
        for i in range(0, N, cfg.batch_size):
            idx = perm[i : i + cfg.batch_size]
            E = int(elen[idx].max())
            C = int(clen[idx].max())
            b = {}
            for k, v in data.items():
                v = v[idx]
                if k in _ENTITY_KEYS:
                    v = v[:, :E]
                elif k in _CAND_KEYS:
                    v = v[:, :C]
                b[k] = v
            a = a_all[idx]
            old_logp = old_logp_all[idx]
            adv = adv_all[idx]
            ret = ret_all[idx]

            logits, value, hidden = model.forward_all(b)
            logp_all = F.log_softmax(logits, dim=-1)
            logp = logp_all.gather(1, a.unsqueeze(1)).squeeze(1)
            p = logp_all.exp()
            entropy = -(p * logp_all.masked_fill(b["cmask"], 0.0)).sum(-1).mean()

            ratio = (logp - old_logp).exp()
            pl = -torch.min(ratio * adv, ratio.clamp(1 - cfg.clip, 1 + cfg.clip) * adv).mean()
            vl = F.mse_loss(value, ret)
            # 補助課題: 相手の非公開カードの多ラベル分類（正解はシミュレータが知っている）
            has_aux = has_aux_all[idx]
            if bool(has_aux.any()):
                ai = aux_idx[idx][has_aux]
                valid = (ai >= 0).to(hidden.dtype)
                h = hidden[has_aux]
                target = torch.zeros(h.size(0), vocab, device=dev, dtype=hidden.dtype)
                target.scatter_add_(1, ai.clamp(min=0), valid).clamp_(max=1.0)
                al = F.binary_cross_entropy_with_logits(h, target)
                with torch.no_grad():
                    top = h.topk(10, dim=-1).indices
                    hit = target.gather(1, top).sum(-1)
                    recall = (hit / target.sum(-1).clamp(min=1)).mean()
            else:
                al = torch.zeros((), device=dev)
                recall = torch.zeros((), device=dev)
            if anchor is not None and cfg.anchor_kl > 0:
                with torch.no_grad():
                    a_logits, _, _ = anchor.forward_all(b)
                    a_logp = F.log_softmax(a_logits, dim=-1).masked_fill(b["cmask"], 0.0)
                    a_p = a_logp.exp().masked_fill(b["cmask"], 0.0)
                cur_logp = logp_all.masked_fill(b["cmask"], 0.0)
                akl = (a_p * (a_logp - cur_logp)).sum(-1).mean()
            else:
                akl = torch.zeros((), device=dev)
            loss = (
                pl
                + cfg.value_coef * vl
                - cfg.entropy_coef * entropy
                + cfg.aux_coef * al
                + cfg.anchor_kl * akl
            )

            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.max_grad_norm)
            opt.step()

            with torch.no_grad():
                clipfrac = ((ratio - 1).abs() > cfg.clip).float().mean()
                # 更新前 → 更新後の近似 KL（(r − 1) − log r。常に 0 以上）
                log_ratio = logp - old_logp
                approx_kl = ((log_ratio.exp() - 1) - log_ratio).mean()
                sums += torch.stack([pl, vl, entropy, clipfrac, al, recall, approx_kl, akl]).detach()
                epoch_kl += approx_kl
            n_mb += 1
            epoch_mb += 1
        if cfg.target_kl > 0 and float(epoch_kl) / max(epoch_mb, 1) > cfg.target_kl:
            break
    keys = ("policy_loss", "value_loss", "entropy", "clipfrac", "aux_loss", "aux_recall10", "approx_kl", "anchor_kl")
    out: dict[str, Any] = dict(zip(keys, (sums / max(n_mb, 1)).cpu().tolist()))
    out["samples"] = N
    out["epochs_run"] = epochs_run
    if phi_abs:
        out["shaping_beta"] = beta
        out["phi_abs_mean"] = float(np.mean(phi_abs))
    return out
