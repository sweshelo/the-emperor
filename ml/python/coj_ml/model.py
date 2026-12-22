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

  （belief）相手デッキの推定と信念トークン:
    残りカード予測 = softmax(MLP(状態))  … 相手のまだ見ていない残りカード（手札・伏せ・山札）の構成。主軸の推定
    信念 = Σ_カード 予測確率 × カードの表現（ID・構造化効果・テキスト）
    状態 ← 状態 + 線形(信念)
  「全体破壊のカードが残っていそう」といった推定を、方策・価値がカードの効果の表現として直接参照できる。
  手書きの対策ルールではなく、勝敗と補助課題から何を警戒すべきかを学ぶ。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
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
        belief: bool = False,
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
        # belief: 相手の残りカード全体の構成の予測と、その期待値を状態に足す信念トークン
        self.belief = belief
        if belief:
            self.deck_head = mlp(d, d, dims.vocab)
            self.belief_mix = nn.Linear(d, d)

    def zero_belief_mix(self) -> None:
        """信念トークンの寄与を 0 にする（既存モデルを引き継いだ直後に振る舞いを変えないため）"""
        if self.belief:
            nn.init.zeros_(self.belief_mix.weight)
            nn.init.zeros_(self.belief_mix.bias)

    def card_table(self) -> torch.Tensor:
        """語彙の全カードの表現 [V,d]（ID ドロップアウトなし）"""
        x = self.card_emb.weight
        if self.struct_proj is not None:
            x = x + self.struct_proj(self.struct_table)
        if self.text_proj is not None:
            x = x + self.text_proj(self.text_table)
        return x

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
        # 射影は線形なので、表全体（vocab 行）を先に射影してから引く。
        # エンティティごとに高次元の行を引いてから射影するより計算量がずっと少なく、結果は同じ
        if self.struct_proj is not None:
            x = x + F.embedding(fid, self.struct_proj(self.struct_table))
        if self.text_proj is not None:
            x = x + F.embedding(fid, self.text_proj(self.text_table))
        return x

    def forward(self, b: dict[str, torch.Tensor]) -> tuple[torch.Tensor, torch.Tensor]:
        logits, value, _, _ = self.forward_all(b)
        return logits, value

    def forward_all(
        self, b: dict[str, torch.Tensor]
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor | None]:
        """方策ロジット・価値・補助課題のロジット（相手の今の非公開カード、残りカード全体）を返す。

        残りカード全体のロジットは belief のモデルだけ（それ以外は None）。
        """
        ent = self.card_repr(b["eid"], b["fid"]) + self.ent_proj(b["ef"])  # [B,E,d]
        state_tok = (self.glob(b["g"]) + self.ctx_emb(b["ctx"])).unsqueeze(1)  # [B,1,d]
        x = torch.cat([state_tok, ent], dim=1)
        pad = torch.cat([torch.zeros_like(b["emask"][:, :1]), b["emask"]], dim=1)
        h = self.encoder(x, src_key_padding_mask=pad)
        toks = h[:, 1:]  # [B,E,d]
        src = b["src"]  # [B]
        src_tok = toks[torch.arange(toks.size(0)), src.clamp(min=0)] * (src >= 0).unsqueeze(-1).float()
        state = h[:, 0] + self.src_mix(src_tok)  # [B,d]
        deck: torch.Tensor | None = None
        if self.belief:
            deck = self.deck_head(state)  # [B,V]
            # 予測の確率は補助課題だけで学ぶ（方策の勾配で予測を歪めない）。カードの表現には勾配を流す
            probs = F.softmax(deck.detach(), dim=-1)
            state = state + self.belief_mix(probs @ self.card_table())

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
        return logits, value, hidden, deck


def collate(obs_list: list[dict[str, Any]], device: str | torch.device = "cpu") -> dict[str, torch.Tensor]:
    """可変長の観測をパディングしてバッチ化する。

    要素ごとに torch.tensor を作ると遅いので、numpy の配列に詰めてから一度にテンソル化する。
    """
    B = len(obs_list)
    E = max(1, max(len(o["eid"]) for o in obs_list))
    C = max(1, max(len(o["cf"]) for o in obs_list))
    # len() で判定する（観測はリストでも numpy 配列でもよい。配列の真偽値は使えない）
    fe = next((len(o["ef"][0]) for o in obs_list if len(o["ef"])), 1)
    fc = next((len(o["cf"][0]) for o in obs_list if len(o["cf"])), 1)
    fg = len(obs_list[0]["g"])

    eid = np.zeros((B, E), dtype=np.int64)
    fid = np.zeros((B, E), dtype=np.int64)
    ef = np.zeros((B, E, fe), dtype=np.float32)
    emask = np.ones((B, E), dtype=np.bool_)
    g = np.zeros((B, fg), dtype=np.float32)
    ctx = np.zeros(B, dtype=np.int64)
    cf = np.zeros((B, C, fc), dtype=np.float32)
    cref = np.full((B, C), -1, dtype=np.int64)
    cref2 = np.full((B, C), -1, dtype=np.int64)
    cmask = np.ones((B, C), dtype=np.bool_)
    src = np.full(B, -1, dtype=np.int64)
    for i, o in enumerate(obs_list):
        src[i] = o.get("src", -1)
        n = len(o["eid"])
        if n:
            eid[i, :n] = o["eid"]
            fid[i, :n] = o.get("fid", o["eid"])
            ef[i, :n] = o["ef"]
            emask[i, :n] = False
        g[i] = o["g"]
        ctx[i] = o["ctx"]
        m = len(o["cf"])
        if m:
            cf[i, :m] = o["cf"]
            cref[i, :m] = o["cref"]
            if "cref2" in o:
                cref2[i, :m] = o["cref2"]
            cmask[i, :m] = False
    out = dict(eid=eid, fid=fid, ef=ef, emask=emask, g=g, ctx=ctx, cf=cf, cref=cref, cref2=cref2, cmask=cmask, src=src)
    non_blocking = torch.device(device).type == "cuda"
    return {k: torch.from_numpy(v).to(device, non_blocking=non_blocking) for k, v in out.items()}


def model_device(model: nn.Module) -> torch.device:
    return next(model.parameters()).device


@torch.no_grad()
def act(model: PolicyValueNet, obs_list: list[dict[str, Any]], greedy: list[bool]) -> list[dict[str, float]]:
    """推論: 行動をサンプリングし、log確率と価値を返す。モデルが置かれたデバイスで計算する。"""
    model.eval()
    dev = model_device(model)
    b = collate(obs_list, dev)
    logits, value = model(b)
    logp_all = F.log_softmax(logits, dim=-1)
    sampled = torch.distributions.Categorical(logits=logits).sample()
    best = logits.argmax(dim=-1)
    use_best = torch.tensor(greedy, dtype=torch.bool, device=dev)
    a = torch.where(use_best, best, sampled)
    logp = logp_all.gather(1, a.unsqueeze(1)).squeeze(1)
    # GPU からの転送は 1 回にまとめる
    packed = torch.stack([a.to(logp.dtype), logp, value]).cpu().tolist()
    return [{"a": int(ai), "logp": lp, "v": v} for ai, lp, v in zip(*packed)]
