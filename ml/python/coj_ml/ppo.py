"""PPO による方策・価値の同時更新。

各選択の評価（信用割当）は GAE で行う:
  δ_t = r_t + γ V(s_{t+1}) − V(s_t)
  A_t = Σ (γλ)^k δ_{t+k}
報酬は試合終了時の ±1 のみ。V(s) が「その局面からの勝率」を学ぶことで、
個々の選択に「勝率をどれだけ動かしたか」という優位度が割り当てられる。
"""

from __future__ import annotations

import random
from dataclasses import dataclass
from typing import Any

import torch
import torch.nn.functional as F

from .model import PolicyValueNet, collate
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
    max_grad_norm: float = 1.0


def compute_gae(ep: Episode, gamma: float, lam: float) -> tuple[list[float], list[float]]:
    T = len(ep.steps)
    adv = [0.0] * T
    ret = [0.0] * T
    last = 0.0
    for t in reversed(range(T)):
        v = ep.steps[t].v
        next_v = ep.steps[t + 1].v if t + 1 < T else 0.0
        r = ep.reward if t == T - 1 else 0.0
        delta = r + gamma * next_v - v
        last = delta + gamma * lam * last
        adv[t] = last
        ret[t] = adv[t] + v
    return adv, ret


def update(
    model: PolicyValueNet,
    opt: torch.optim.Optimizer,
    episodes: list[Episode],
    cfg: PPOConfig,
) -> dict[str, Any]:
    samples = []
    for ep in episodes:
        adv, ret = compute_gae(ep, cfg.gamma, cfg.lam)
        for s, a_, r_ in zip(ep.steps, adv, ret):
            samples.append((s.obs, s.a, s.logp, a_, r_))
    if not samples:
        return {}

    advs = torch.tensor([s[3] for s in samples])
    mean, std = advs.mean(), advs.std() + 1e-8

    model.train()
    stats = {"policy_loss": 0.0, "value_loss": 0.0, "entropy": 0.0, "clipfrac": 0.0, "n": 0}
    for _ in range(cfg.epochs):
        random.shuffle(samples)
        for i in range(0, len(samples), cfg.batch_size):
            mb = samples[i : i + cfg.batch_size]
            b = collate([m[0] for m in mb])
            a = torch.tensor([m[1] for m in mb])
            old_logp = torch.tensor([m[2] for m in mb])
            adv = (torch.tensor([m[3] for m in mb]) - mean) / std
            ret = torch.tensor([m[4] for m in mb])

            logits, value = model(b)
            logp_all = F.log_softmax(logits, dim=-1)
            logp = logp_all.gather(1, a.unsqueeze(1)).squeeze(1)
            p = logp_all.exp()
            entropy = -(p * logp_all.masked_fill(b["cmask"], 0.0)).sum(-1).mean()

            ratio = (logp - old_logp).exp()
            pl = -torch.min(ratio * adv, ratio.clamp(1 - cfg.clip, 1 + cfg.clip) * adv).mean()
            vl = F.mse_loss(value, ret)
            loss = pl + cfg.value_coef * vl - cfg.entropy_coef * entropy

            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.max_grad_norm)
            opt.step()

            stats["policy_loss"] += float(pl.detach())
            stats["value_loss"] += float(vl.detach())
            stats["entropy"] += float(entropy.detach())
            stats["clipfrac"] += float(((ratio - 1).abs() > cfg.clip).float().mean())
            stats["n"] += 1
    n = max(stats.pop("n"), 1)
    out = {k: v / n for k, v in stats.items()}
    out["samples"] = len(samples)
    return out
