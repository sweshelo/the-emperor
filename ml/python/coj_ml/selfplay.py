"""Bun ワーカー（ml/src/worker.ts）を起動し、推論要求に応えながら試合を集める。

ワーカーは複数起動でき、selectors で多重化する（ワーカー数 ≒ 使える CPU コア数）。
推論時に (gid, seat) ごとの軌跡を保持し、試合終了時に報酬を付けて返す。
"""

from __future__ import annotations

import json
import os
import selectors
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

ML_DIR = Path(__file__).resolve().parents[2]


@dataclass
class Step:
    obs: dict[str, Any]
    a: int
    logp: float
    v: float
    aux: list[int] = field(default_factory=list)


@dataclass
class Episode:
    """1試合・1席ぶんの軌跡。reward は +1 勝ち / -1 負け / 0 引き分け。"""

    steps: list[Step]
    reward: float
    info: dict[str, Any] = field(default_factory=dict)


class Worker:
    def __init__(self, seed: int, env: dict[str, str] | None = None):
        e = os.environ.copy()
        e["ML_SEED"] = str(seed)
        if env:
            e.update(env)
        self.proc = subprocess.Popen(
            ["bun", "run", "src/worker.ts"],
            cwd=ML_DIR,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=e,
        )
        self._buf = b""
        self._lines: list[bytes] = []
        hello = self.readline()
        if hello.get("t") != "hello":
            raise RuntimeError(f"unexpected hello: {hello}")
        self.dims: dict[str, Any] = hello["dims"]
        self.decks: list[str] = hello.get("decks", [])

    def fileno(self) -> int:
        assert self.proc.stdout is not None
        return self.proc.stdout.fileno()

    def pump(self) -> list[dict[str, Any]]:
        """パイプから読めるだけ読み、完成した行をすべて返す。

        selectors と Python のバッファ付き readline を混ぜると、
        バッファ内に行が残ったまま select が待ち続けるため、生の fd から読む。
        """
        chunk = os.read(self.fileno(), 1 << 20)
        if not chunk:
            raise RuntimeError("worker exited")
        self._buf += chunk
        *lines, self._buf = self._buf.split(b"\n")
        return [json.loads(l) for l in lines if l.strip()]

    def readline(self) -> dict[str, Any]:
        while not self._lines:
            self._lines.extend(json.dumps(m).encode() for m in self.pump())
        return json.loads(self._lines.pop(0))

    def send(self, obj: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write((json.dumps(obj) + "\n").encode())
        self.proc.stdin.flush()

    def close(self) -> None:
        try:
            self.send({"cmd": "quit"})
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()


InferFn = Callable[[list[dict[str, Any]], list[bool]], list[dict[str, float]]]


def play(
    workers: list[Worker],
    infer: InferFn,
    games_per_worker: int,
    opponent: str = "self",
    greedy: bool = False,
    concurrency: int = 16,
) -> tuple[list[Episode], list[dict[str, Any]]]:
    """全ワーカーで試合を行い、(学習用エピソード, 試合結果一覧) を返す。"""
    sel = selectors.DefaultSelector()
    for w in workers:
        w.send(
            {
                "cmd": "play",
                "games": games_per_worker,
                "concurrency": concurrency,
                "opponent": opponent,
                "greedy": greedy,
            }
        )
        sel.register(w.fileno(), selectors.EVENT_READ, w)

    traj: dict[tuple[str, int], list[Step]] = {}
    episodes: list[Episode] = []
    results: list[dict[str, Any]] = []

    def handle(w: Worker, msg: dict[str, Any]) -> None:
        t = msg.get("t")
        if t == "infer":
            reqs = msg["reqs"]
            res = infer([r["obs"] for r in reqs], [bool(r.get("greedy")) for r in reqs])
            for r, out in zip(reqs, res):
                traj.setdefault((r["gid"], r["seat"]), []).append(
                    Step(r["obs"], out["a"], out["logp"], out["v"], r.get("aux") or [])
                )
            w.send({"t": "act", "res": [{"a": o["a"]} for o in res]})
        elif t == "game":
            results.append(msg)
            gid = msg["gid"]
            for seat in (0, 1):
                steps = traj.pop((gid, seat), [])
                if msg.get("error") or seat not in msg["modelSeats"] or not steps:
                    continue
                winner = msg["winner"]
                reward = 0.0 if winner is None else (1.0 if winner == seat else -1.0)
                episodes.append(Episode(steps, reward, {"gid": gid, "seat": seat}))

    remaining = len(workers)
    while remaining > 0:
        for key, _ in sel.select():
            w: Worker = key.data
            for msg in w.pump():
                if msg.get("t") == "done":
                    sel.unregister(key.fileobj)
                    remaining -= 1
                else:
                    handle(w, msg)
    sel.close()
    return episodes, results


def summarize(results: list[dict[str, Any]]) -> dict[str, Any]:
    """モデル席から見た勝率などを集計する（対ベースライン評価用）。"""
    ok = [r for r in results if not r.get("error")]
    wins = sum(1 for r in ok if r["winner"] is not None and r["winner"] in r["modelSeats"] and len(r["modelSeats"]) == 1)
    reasons: dict[str, int] = {}
    for r in results:
        k = r.get("error") or r["reason"]
        reasons[k] = reasons.get(k, 0) + 1
    n = max(len(ok), 1)
    return {
        "games": len(results),
        "win_rate": wins / n,
        "avg_turns": sum(r["turns"] for r in ok) / n,
        "avg_decisions": sum(r["decisions"] for r in ok) / n,
        "end_reasons": reasons,
    }
