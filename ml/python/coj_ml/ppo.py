"""PPO による方策・価値の同時更新。

各選択の評価（信用割当）は GAE で行う:
  δ_t = r_t + γ V(s_{t+1}) − V(s_t)
  A_t = Σ (γλ)^k δ_{t+k}
報酬は試合終了時の ±1。V(s) が「その局面からの勝率」を学ぶことで、
個々の選択に「勝率をどれだけ動かしたか」という優位度が割り当てられる。

有利さの式による差分報酬（ポテンシャル型シェーピング）を足すこともできる:
  r'_t = r_t + β (φ(s_{t+1}) − φ(s_t))、終局の φ は 0
φ(s) は有利さの式（ml/src/potential.ts の材料 × 係数）を V と同じ [-1, 1] の尺度にしたもの。
割引なし（γ=1）では試合全体の和が −β φ(s_0) という定数になるので、最善の戦い方は変わらない。
効果は「価値ヘッドに β φ を足した予測」で優位度を測るのと同じで、価値ヘッドが未熟なうちの手がかりになる。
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
    ep: Episode, gamma: float, lam: float, phis: list[float] | None = None, beta: float = 0.0
) -> tuple[list[float], list[float]]:
    T = len(ep.steps)
    adv = [0.0] * T
    ret = [0.0] * T
    last = 0.0
    for t in reversed(range(T)):
        v = ep.steps[t].v
        next_v = ep.steps[t + 1].v if t + 1 < T else 0.0
        r = ep.reward if t == T - 1 else 0.0
        if phis is not None and beta:
            next_phi = phis[t + 1] if t + 1 < T else 0.0
            r += beta * (gamma * next_phi - phis[t])
        delta = r + gamma * next_v - v
        last = delta + gamma * lam * last
        adv[t] = last
        ret[t] = adv[t] + v
    return adv, ret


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
) -> dict[str, Any]:
    """PPO 更新。モデルが置かれたデバイスで学習する。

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
        adv, ret = compute_gae(ep, cfg.gamma, cfg.lam, phis, beta)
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
    sums = torch.zeros(6, device=dev)  # policy, value, entropy, clipfrac, aux_loss, aux_recall10
    n_mb = 0
    for _ in range(cfg.epochs):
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
            loss = pl + cfg.value_coef * vl - cfg.entropy_coef * entropy + cfg.aux_coef * al

            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.max_grad_norm)
            opt.step()

            with torch.no_grad():
                clipfrac = ((ratio - 1).abs() > cfg.clip).float().mean()
                sums += torch.stack([pl, vl, entropy, clipfrac, al, recall]).detach()
            n_mb += 1
    keys = ("policy_loss", "value_loss", "entropy", "clipfrac", "aux_loss", "aux_recall10")
    out: dict[str, Any] = dict(zip(keys, (sums / max(n_mb, 1)).cpu().tolist()))
    out["samples"] = N
    if phi_abs:
        out["shaping_beta"] = beta
        out["phi_abs_mean"] = float(np.mean(phi_abs))
    return out
