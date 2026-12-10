"""補助課題（相手の非公開情報の予測）の正解ラベルと損失。

ワーカーは判断ごとに正解ラベルを観測とは別に送る（判断の入力には使わない）:
  {"h": [...], "d": [...]}
    h: 相手の今の非公開カード（未判明の手札・伏せトリガー）の語彙インデックス（種類ごとに 1 つ）
    d: 相手のまだ正体を知らない残りカード全体（手札・伏せ・山札）の語彙インデックス（1 枚ごと）
古いワーカー・記録は h だけのリストを送る。
"""

from __future__ import annotations

from typing import Any, Sequence

import numpy as np
import torch
import torch.nn.functional as F


def split_aux(raw: Any) -> tuple[list[int], list[int]]:
    """ワーカーの aux を (h, d) に分ける。"""
    if not raw:
        return [], []
    if isinstance(raw, dict):
        return list(raw.get("h") or []), list(raw.get("d") or [])
    return list(raw), []


def pad_ids(lists: Sequence[Sequence[int]], device: torch.device | str) -> torch.Tensor:
    """可変長の ID の並びを -1 埋めの [N,K] にする。"""
    n = len(lists)
    k = max(1, max((len(x) for x in lists), default=1))
    arr = np.full((n, k), -1, dtype=np.int64)
    for i, x in enumerate(lists):
        if len(x):
            arr[i, : len(x)] = x
    return torch.from_numpy(arr).to(device)


def _counts(ids: torch.Tensor, vocab: int, dtype: torch.dtype) -> torch.Tensor:
    valid = (ids >= 0).to(dtype)
    out = torch.zeros(ids.size(0), vocab, device=ids.device, dtype=dtype)
    out.scatter_add_(1, ids.clamp(min=0), valid)
    return out


def hidden_loss(hidden: torch.Tensor, ids: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """今の非公開カードの多ラベル分類。(損失, 上位 10 件の再現率)。ids は -1 埋め [N,K]"""
    has = ids[:, 0] >= 0
    if not bool(has.any()):
        z = torch.zeros((), device=hidden.device)
        return z, z
    h = hidden[has]
    target = _counts(ids[has], h.size(-1), h.dtype).clamp_(max=1.0)
    loss = F.binary_cross_entropy_with_logits(h, target)
    with torch.no_grad():
        top = h.topk(10, dim=-1).indices
        recall = (target.gather(1, top).sum(-1) / target.sum(-1).clamp(min=1)).mean()
    return loss, recall


def deck_loss(deck: torch.Tensor | None, ids: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """残りカード全体の構成の予測（枚数の割合への交差エントロピー）。

    (損失, 実際に残っているカードに置いた確率の合計)。後者は 1 に近いほど主軸を当てている
    （残りが 1 種類だけなら 1、デッキを知らずに全カードへ均等に置けば 0.01 前後）。
    """
    z = torch.zeros((), device=ids.device)
    if deck is None:
        return z, z
    has = ids[:, 0] >= 0
    if not bool(has.any()):
        return z, z
    d = deck[has]
    counts = _counts(ids[has], d.size(-1), d.dtype)
    target = counts / counts.sum(-1, keepdim=True).clamp(min=1)
    logp = F.log_softmax(d, dim=-1)
    loss = -(target * logp).sum(-1).mean()
    with torch.no_grad():
        mass = (logp.exp() * (counts > 0).to(d.dtype)).sum(-1).mean()
    return loss, mass
