"""チェックポイントの読み書きと語彙（カードID ↔ 埋め込み行）の固定。

モデルの card_emb はカードIDの並び（語彙）と1対1に対応する。
語彙はワーカー（encode.ts）がカタログから作るため、カタログが更新されると並びが変わり、
学習済みモデルが別のカードを見ていることになる。これを防ぐため:

- 語彙をチェックポイントと config.json に保存する
- 学習再開・解析・対戦時は、チェックポイントの語彙をファイルに書き出し、
  環境変数 ML_VOCAB でワーカーに渡して同じ並びを使わせる
- 観測フォーマットの版も同様に ML_OBS_VERSION で渡し、古いチェックポイントでは古い形の観測を作らせる
- upgrade: 古い形のチェックポイントの重みを、新しい形のモデルに引き継ぐ（同じ名前の列を写し、新しい列は 0）
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn

from .model import Dims, PolicyValueNet


def load(path: str | Path) -> dict[str, Any]:
    return torch.load(path, weights_only=False, map_location="cpu")


def vocab_env(ck: dict[str, Any] | None, out_dir: str | Path) -> dict[str, str]:
    """チェックポイントの語彙をワーカーに渡すための環境変数を返す。

    語彙を持たない旧チェックポイントの場合は空の dict を返す（ワーカーは現在のカタログから語彙を作る）。
    """
    if not ck:
        return {}
    vocab = ck.get("vocab")
    if not vocab:
        print(
            "[vocab] このチェックポイントには語彙が保存されていません。現在のカタログから作った語彙を使います"
            "（学習時からカードが増減していると、埋め込みがずれます）",
            file=sys.stderr,
            flush=True,
        )
        return {}
    path = Path(out_dir) / "vocab.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(vocab, ensure_ascii=False), encoding="utf-8")
    env = {"ML_VOCAB": str(path.resolve())}
    version = ck.get("dims", {}).get("obsVersion")
    if isinstance(version, int) and version >= 4:
        env["ML_OBS_VERSION"] = str(version)
    return env


def check_dims(ck: dict[str, Any] | None, worker_dims: dict[str, Any]) -> None:
    """チェックポイントとワーカーの入力次元が一致することを確かめる。"""
    if not ck or "dims" not in ck:
        return
    if ck["dims"] != worker_dims:
        raise RuntimeError(
            f"チェックポイントとワーカーの入力次元が一致しません: ckpt={ck['dims']} worker={worker_dims}"
        )


def has_belief(state: dict[str, Any]) -> bool:
    """重みに信念トークン（相手の残りカードの予測）が含まれるか"""
    return any(k.startswith("deck_head.") for k in state)


def build_model(ck: dict[str, Any]) -> PolicyValueNet:
    """推論用: チェックポイントと同じ構成のモデルを作って重みを読み込む"""
    a = ck.get("args", {})
    model = PolicyValueNet(
        Dims.from_json(ck["dims"]),
        d=a.get("d", 64),
        layers=a.get("layers", 2),
        text_dim=ck.get("text_dim", 0),
        belief=has_belief(ck["model"]),
    )
    model.load_state_dict(ck["model"])
    return model


def _old_columns(layout: dict[str, Any], key: str, old_version: int) -> list[str]:
    added: dict[str, int] = layout.get("addedIn", {})
    return [c for c in layout[key] if added.get(c, 4) <= old_version]


def _remap_columns(old_w: torch.Tensor, old_cols: list[str], new_cols: list[str]) -> torch.Tensor:
    index = {c: i for i, c in enumerate(new_cols)}
    new_w = torch.zeros(old_w.size(0), len(new_cols), dtype=old_w.dtype)
    for j, c in enumerate(old_cols):
        new_w[:, index[c]] = old_w[:, j]
    return new_w


def transfer(model: nn.Module, ck: dict[str, Any], worker_dims: dict[str, Any], layout: dict[str, Any]) -> list[str]:
    """チェックポイントの重みを、構成の違うモデルに引き継ぐ。引き継げなかった・新しく足した部分の説明を返す。

    - 観測の形が古い（obsVersion が小さい）: 入力の射影（ent_proj / glob の 1 層目）は同じ名前の列を写し、新しい列は 0。
      ただし新しいゾーンのカード（消滅ゾーン・相手のジョーカーの候補）はトークンとして加わるので、判断は少し変わりうる
    - 信念トークンを新しく足す: 予測ヘッドは初期値、状態に足す線形層は 0（これ自体は直後の判断を変えない）
    それ以外の重みは名前と形が同じものだけ写す。
    """
    old_dims = ck.get("dims", {})
    for k in ("vocab", "vocabHash", "cardStruct", "contexts"):
        if old_dims.get(k) != worker_dims.get(k):
            raise SystemExit(f"チェックポイントを引き継げません: {k} が違います（{old_dims.get(k)} != {worker_dims.get(k)}）")
    old_version = int(old_dims.get("obsVersion", 0))
    remap: dict[str, tuple[list[str], list[str]]] = {}
    if old_dims != worker_dims:
        if not layout:
            raise SystemExit("ワーカーが列の名前（layout）を送ってこないため、観測の形が違うチェックポイントを引き継げません")
        if old_version > int(layout["obsVersion"]):
            raise SystemExit(f"チェックポイントの観測（v{old_version}）が現在（v{layout['obsVersion']}）より新しいです")
        old_ent = _old_columns(layout, "entity", old_version)
        old_glob = _old_columns(layout, "global", old_version)
        if len(old_ent) != old_dims.get("entity") or len(old_glob) != old_dims.get("global"):
            raise SystemExit(
                f"v{old_version} の列数がチェックポイントと合いません（entity {len(old_ent)} != {old_dims.get('entity')}, "
                f"global {len(old_glob)} != {old_dims.get('global')}）。足した列は encode.ts の ADDED_IN に書いてください"
            )
        remap = {
            "ent_proj.weight": (old_ent, list(layout["entity"])),
            "glob.0.weight": (old_glob, list(layout["global"])),
        }
        # 候補の列（v6 で種類に discard を足した）。新しい種類の重みは 0 で始める
        if "candidate" in layout:
            old_cand = _old_columns(layout, "candidate", old_version)
            if len(old_cand) != old_dims.get("candidate"):
                raise SystemExit(f"v{old_version} の候補の列数がチェックポイントと合いません（{len(old_cand)} != {old_dims.get('candidate')}）")
            remap["cand_proj.weight"] = (old_cand, list(layout["candidate"]))
        elif old_dims.get("candidate") != worker_dims.get("candidate"):
            raise SystemExit("候補の次元が違うチェックポイントを引き継げません（layout に candidate が無い）")
    old_state: dict[str, torch.Tensor] = ck["model"]
    new_state = model.state_dict()
    notes: list[str] = []
    for k, v in old_state.items():
        if k not in new_state:
            notes.append(f"使わない重み {k}")
            continue
        if k in remap:
            v = _remap_columns(v, *remap[k])
        if v.shape != new_state[k].shape:
            notes.append(f"形が違うため初期値のまま {k} {tuple(v.shape)} -> {tuple(new_state[k].shape)}")
            continue
        new_state[k] = v
    added = [k for k in new_state if k not in old_state]
    model.load_state_dict(new_state)
    if isinstance(model, PolicyValueNet) and model.belief and not has_belief(old_state):
        model.zero_belief_mix()
        notes.append("信念トークンを新しく追加（状態に足す層は 0 で開始）")
    if remap:
        n_new = len(layout["entity"]) - len(remap["ent_proj.weight"][0]) + len(layout["global"]) - len(remap["glob.0.weight"][0])
        notes.append(f"観測 v{old_version} -> v{layout['obsVersion']}: 新しい列 {n_new} 個の重みを 0 で開始")
    if added:
        notes.append(f"新しい重み {len(added)} 個（{', '.join(sorted({a.split('.')[0] for a in added}))}）")
    return notes
