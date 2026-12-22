"""実戦（人との対戦）の記録を学習に使う。

記録（対戦サーバの MATCH_RECORD_DIR、ランクマッチの ml/data/ranked/）を ml/src/live-dataset.ts で
モデルと同じ観測・候補に直し、次の 2 通りに使う。

- 人の手（side=human）: 模倣学習（bc.py --live-data）の手本。チャット欄で 👎 が多い手（bad）は手本にしない
- AI の手（side=ai）: PPO（train.py --live-data）の軌跡。勝敗を報酬にし、👎 が多い手には罰（負の報酬）を足す

観測の形はチェックポイントに合わせる（ML_OBS_VERSION / ML_VOCAB を変換器に渡す）ので、
変換はチェックポイントを読み込んだあと（ワーカーと同じ環境変数）で行うこと。
"""

from __future__ import annotations

import os
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

import torch
import torch.nn.functional as F

from .model import PolicyValueNet, collate, model_device
from .selfplay import ML_DIR, Episode, Step, _loads


@dataclass
class LiveEpisode:
    key: str  # 記録のファイルとプレイヤー（同じ試合を二度使わないための目印）
    side: str
    finished: bool
    reward: float
    steps: list[dict[str, Any]]
    info: dict[str, Any] = field(default_factory=dict)


def convert(paths: Iterable[str], env: dict[str, str] | None = None, side: str = "all") -> tuple[list[LiveEpisode], dict[str, Any]]:
    """記録を観測に直す（ml/src/live-dataset.ts）。(軌跡, 集計)"""
    targets = [str(Path(p).resolve()) for p in paths if p and Path(p).exists()]
    if not targets:
        return [], {}
    e = os.environ.copy()
    if env:
        e.update(env)
    episodes: list[LiveEpisode] = []
    summary: dict[str, Any] = {"files": 0, "episodes": 0, "stats": {}}
    # Windows のコマンドラインの長さに収まるよう、ファイルを小分けにして渡す
    lines: list[bytes] = []
    for i in range(0, len(targets), 40):
        proc = subprocess.run(
            ["bun", "run", "src/live-dataset.ts", "--side", side, *targets[i : i + 40]],
            cwd=ML_DIR,
            env=e,
            stdout=subprocess.PIPE,
            check=True,
        )
        lines.extend(proc.stdout.splitlines())
    for line in lines:
        if not line.strip():
            continue
        obj = _loads(line)
        if obj.get("t") == "done":
            summary["files"] += obj.get("files", 0)
            summary["episodes"] += obj.get("episodes", 0)
            for k, v in obj.get("stats", {}).items():
                summary["stats"][k] = summary["stats"].get(k, 0) + v
            continue
        if obj.get("t") != "live":
            continue
        episodes.append(
            LiveEpisode(
                key=f"{obj['file']}#{obj['player']}",
                side=obj["side"],
                finished=bool(obj["finished"]),
                reward=float(obj["reward"]),
                steps=obj["steps"],
                info={k: obj.get(k) for k in ("file", "roomId", "player", "name", "reason", "stats")},
            )
        )
    return episodes, summary


def bc_samples(episodes: list[LiveEpisode], only_wins: bool = False, keep_bad: bool = False) -> tuple[list[tuple[dict[str, Any], int, float]], dict[str, int]]:
    """人の手を模倣学習の手本 (観測, 選んだ候補, 価値の正解) にする。👎 の多い手（bad）は除く"""
    out: list[tuple[dict[str, Any], int, float]] = []
    stats = {"episodes": 0, "samples": 0, "bad_skipped": 0}
    for ep in episodes:
        if ep.side != "human" or (only_wins and ep.reward <= 0):
            continue
        stats["episodes"] += 1
        for s in ep.steps:
            if s.get("bad") and not keep_bad:
                stats["bad_skipped"] += 1
                continue
            # 価値の正解は試合の結果（決着していなければ 0）
            out.append((s["obs"], int(s["a"]), ep.reward if ep.finished else 0.0))
            stats["samples"] += 1
    return out, stats


def ppo_episodes(episodes: list[LiveEpisode], penalty: float = 0.5, bonus: float = 0.0) -> list[Episode]:
    """AI の手を PPO の軌跡にする（logp・v はあとで今のモデルで埋める）。決着していない試合は使わない。

    penalty: 👎 が多い手（bad）に足す負の報酬。bonus: 👍 が多い手に足す正の報酬（既定 0）
    """
    out: list[Episode] = []
    for ep in episodes:
        if ep.side != "ai" or not ep.finished or not ep.steps:
            continue
        steps = []
        for s in ep.steps:
            r = 0.0
            if s.get("bad"):
                r -= penalty
            elif bonus and s.get("up", 0) > s.get("down", 0):
                r += bonus
            steps.append(Step(obs=s["obs"], a=int(s["a"]), logp=0.0, v=0.0, r=r))
        out.append(Episode(steps=steps, reward=ep.reward, info={"live": True, **ep.info}))
    return out


@torch.no_grad()
def fill_logp_v(model: PolicyValueNet, episodes: list[Episode], batch_size: int = 256) -> None:
    """実戦の軌跡に、今のモデルでの log 確率と価値を埋める（PPO の比率は今のモデルから始まる）。

    実戦では学習中より古いモデルが指していることが多いので、指した時点の確率ではなく今のモデルの値を使う
    （最初のエポックは方策勾配と同じ。クリップで更新の幅は抑えられる）。
    """
    model.eval()
    dev = model_device(model)
    steps = [s for ep in episodes for s in ep.steps]
    for i in range(0, len(steps), batch_size):
        chunk = steps[i : i + batch_size]
        b = collate([s.obs for s in chunk], dev)
        logits, value = model(b)
        logp_all = F.log_softmax(logits, dim=-1)
        a = torch.tensor([s.a for s in chunk], device=dev)
        logp = logp_all.gather(1, a.unsqueeze(1)).squeeze(1)
        for s, lp, v in zip(chunk, logp.cpu().tolist(), value.cpu().tolist()):
            s.logp = lp
            s.v = v


SETTLE_SEC = 600


def settled_files(paths: Iterable[str], seen: set[str]) -> list[str]:
    """まだ使っていない、書き終わった記録のファイル（.jsonl.gz か、10 分以上更新のない .jsonl）"""
    now = time.time()
    out: list[str] = []
    for p in paths:
        root = Path(p)
        if not root.exists():
            continue
        files = [root] if root.is_file() else sorted(root.rglob("*"))
        for f in files:
            name = f.name
            if not (name.endswith(".jsonl.gz") or name.endswith(".jsonl")):
                continue
            key = str(f.resolve())
            if key in seen:
                continue
            if name.endswith(".jsonl") and now - f.stat().st_mtime < SETTLE_SEC:
                continue
            out.append(key)
    return out
