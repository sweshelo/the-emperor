"""方策・価値ネットワーク。

構成（会話で検討した「共有エンコーダ＋文脈トークン＋ポインタ型スコアリング＋価値ヘッド1本」）:

  エンティティ（カード） = カードID埋め込み + 構造化効果の射影 + テキスト埋め込みの射影 + 盤面特徴量の射影
  （v4）構造化効果・テキスト埋め込みはカードごとの固定表（バッファ）を fid で引く。
        学習中は一定確率で ID を「不明」に置き換え（ID ドロップアウト）、
        ID だけで丸暗記せず効果・テキストからも判断できるようにする（新カードへの汎化）。
  [状態トークン, エンティティ...] → Transformer エンコーダ
  状態トークン = 盤面特徴量 + 文脈（main / unit / block / intercept / mulligan ...）
  候補スコア = MLP([状態, 候補特徴, 候補が指すカードのトークン])
  価値 = tanh(MLP(状態))   … 手番側から見た勝率（-1〜1）
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import torch
import torch.nn as nn
import torch.nn.functional as F


UNKNOWN_CARD = 1


@dataclass
class Dims:
    vocab: int
    entity: int
    global_: int
    candidate: int
    contexts: int
    card_struct: int = 0

    @staticmethod
    def from_json(d: dict[str, Any]) -> "Dims":
        return Dims(
            vocab=d["vocab"],
            entity=d["entity"],
            global_=d["global"],
            candidate=d["candidate"],
            contexts=d["contexts"],
            card_struct=d.get("cardStruct", 0),
        )


def mlp(i: int, h: int, o: int) -> nn.Sequential:
    return nn.Sequential(nn.Linear(i, h), nn.ReLU(), nn.Linear(h, o))


class PolicyValueNet(nn.Module):
    def __init__(
        self,
        dims: Dims,
        d: int = 64,
        layers: int = 2,
        heads: int = 4,
        text_dim: int = 0,
        id_dropout: float = 0.0,
    ):
        super().__init__()
        self.dims = dims
        self.id_dropout = id_dropout
        self.card_emb = nn.Embedding(dims.vocab, d, padding_idx=0)
        # v4: カードごとの固定表（チェックポイントに含まれるので推論時も同じ表を使う）
        self.register_buffer("struct_table", torch.zeros(dims.vocab, dims.card_struct))
        self.register_buffer("text_table", torch.zeros(dims.vocab, text_dim))
        self.struct_proj = nn.Linear(dims.card_struct, d) if dims.card_struct else None
        self.text_proj = nn.Linear(text_dim, d) if text_dim else None
        self.ent_proj = nn.Linear(dims.entity, d)
        self.glob = mlp(dims.global_, d, d)
        self.ctx_emb = nn.Embedding(dims.contexts, d)
        layer = nn.TransformerEncoderLayer(d, heads, 2 * d, dropout=0.0, batch_first=True)
        self.encoder = nn.TransformerEncoder(layer, layers, enable_nested_tensor=False)
        self.cand_proj = nn.Linear(dims.candidate, d)
        self.score = mlp(4 * d, d, 1)
        self.value = mlp(d, d, 1)
        # v2: 選択を求めている効果元カードのトークンを状態に混ぜる
        self.src_mix = nn.Linear(d, d)
        # v3: 補助課題「相手の非公開カード（未判明の手札・伏せトリガー）に各カードが含まれるか」
        self.hidden_head = mlp(d, d, dims.vocab)

    def set_card_tables(self, struct: torch.Tensor | None, text: torch.Tensor | None) -> None:
        if struct is not None:
            if struct.shape != self.struct_table.shape:
                raise ValueError(f"構造化効果の表の形 {tuple(struct.shape)} != {tuple(self.struct_table.shape)}")
            self.struct_table.copy_(struct)
        if text is not None:
            if text.shape != self.text_table.shape:
                raise ValueError(f"テキスト埋め込みの表の形 {tuple(text.shape)} != {tuple(self.text_table.shape)}")
            self.text_table.copy_(text)

    def card_repr(self, eid: torch.Tensor, fid: torch.Tensor) -> torch.Tensor:
        """カードの表現 = ID 埋め込み + 構造化効果 + テキスト埋め込み"""
        if self.training and self.id_dropout > 0:
            drop = (torch.rand(eid.shape, device=eid.device) < self.id_dropout) & (eid > 0)
            eid = eid.masked_fill(drop, UNKNOWN_CARD)
        x = self.card_emb(eid)
        if self.struct_proj is not None:
            x = x + self.struct_proj(self.struct_table[fid])
        if self.text_proj is not None:
            x = x + self.text_proj(self.text_table[fid])
        return x

    def forward(self, b: dict[str, torch.Tensor]) -> tuple[torch.Tensor, torch.Tensor]:
        logits, value, _ = self.forward_all(b)
        return logits, value

    def forward_all(self, b: dict[str, torch.Tensor]) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        """方策ロジット・価値・補助課題（相手の非公開カード予測）のロジットを返す。"""
        ent = self.card_repr(b["eid"], b["fid"]) + self.ent_proj(b["ef"])  # [B,E,d]
        state_tok = (self.glob(b["g"]) + self.ctx_emb(b["ctx"])).unsqueeze(1)  # [B,1,d]
        x = torch.cat([state_tok, ent], dim=1)
        pad = torch.cat([torch.zeros_like(b["emask"][:, :1]), b["emask"]], dim=1)
        h = self.encoder(x, src_key_padding_mask=pad)
        toks = h[:, 1:]  # [B,E,d]
        src = b["src"]  # [B]
        src_tok = toks[torch.arange(toks.size(0)), src.clamp(min=0)] * (src >= 0).unsqueeze(-1).float()
        state = h[:, 0] + self.src_mix(src_tok)  # [B,d]

        def gather(cref: torch.Tensor) -> torch.Tensor:
            idx = cref.clamp(min=0).unsqueeze(-1).expand(-1, -1, toks.size(-1))
            return torch.gather(toks, 1, idx) * (cref >= 0).unsqueeze(-1).float()

        ref, ref2 = gather(b["cref"]), gather(b["cref2"])  # [B,C,d]
        cand = self.cand_proj(b["cf"])
        s = state.unsqueeze(1).expand(-1, cand.size(1), -1)
        logits = self.score(torch.cat([s, cand, ref, ref2], dim=-1)).squeeze(-1)
        logits = logits.masked_fill(b["cmask"], float("-inf"))
        value = torch.tanh(self.value(state)).squeeze(-1)
        hidden = self.hidden_head(state)
        return logits, value, hidden


def collate(obs_list: list[dict[str, Any]], device: str = "cpu") -> dict[str, torch.Tensor]:
    """可変長の観測をパディングしてバッチ化する。"""
    B = len(obs_list)
    E = max(1, max(len(o["eid"]) for o in obs_list))
    C = max(len(o["cf"]) for o in obs_list)
    fe = len(obs_list[0]["ef"][0]) if obs_list[0]["ef"] else None
    fc = len(obs_list[0]["cf"][0])
    fg = len(obs_list[0]["g"])
    if fe is None:
        fe = next((len(o["ef"][0]) for o in obs_list if o["ef"]), 1)

    eid = torch.zeros(B, E, dtype=torch.long)
    fid = torch.zeros(B, E, dtype=torch.long)
    ef = torch.zeros(B, E, fe)
    emask = torch.ones(B, E, dtype=torch.bool)
    g = torch.zeros(B, fg)
    ctx = torch.zeros(B, dtype=torch.long)
    cf = torch.zeros(B, C, fc)
    cref = torch.full((B, C), -1, dtype=torch.long)
    cref2 = torch.full((B, C), -1, dtype=torch.long)
    cmask = torch.ones(B, C, dtype=torch.bool)
    src = torch.full((B,), -1, dtype=torch.long)
    for i, o in enumerate(obs_list):
        src[i] = o.get("src", -1)
        n = len(o["eid"])
        if n:
            eid[i, :n] = torch.tensor(o["eid"])
            fid[i, :n] = torch.tensor(o.get("fid", o["eid"]))
            ef[i, :n] = torch.tensor(o["ef"])
            emask[i, :n] = False
        g[i] = torch.tensor(o["g"])
        ctx[i] = o["ctx"]
        m = len(o["cf"])
        cf[i, :m] = torch.tensor(o["cf"])
        cref[i, :m] = torch.tensor(o["cref"])
        cref2[i, :m] = torch.tensor(o.get("cref2", [-1] * m))
        cmask[i, :m] = False
    out = dict(eid=eid, fid=fid, ef=ef, emask=emask, g=g, ctx=ctx, cf=cf, cref=cref, cref2=cref2, cmask=cmask, src=src)
    return {k: v.to(device) for k, v in out.items()}


@torch.no_grad()
def act(model: PolicyValueNet, obs_list: list[dict[str, Any]], greedy: list[bool]) -> list[dict[str, float]]:
    """推論: 行動をサンプリングし、log確率と価値を返す。"""
    model.eval()
    b = collate(obs_list)
    logits, value = model(b)
    logp_all = F.log_softmax(logits, dim=-1)
    sampled = torch.distributions.Categorical(logits=logits).sample()
    best = logits.argmax(dim=-1)
    out = []
    for i in range(len(obs_list)):
        a = int(best[i] if greedy[i] else sampled[i])
        out.append({"a": a, "logp": float(logp_all[i, a]), "v": float(value[i])})
    return out
