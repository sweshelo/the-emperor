"""Bun ワーカー（ml/src/worker.ts）を起動し、推論要求に応えながら試合を集める。

ワーカーは複数起動でき、ワーカーごとの読み取りスレッドが共通のキューに流して多重化する
（ワーカー数 ≒ 使える CPU コア数）。Windows の select はパイプを扱えないため selectors は使わない。
推論時に (gid, seat) ごとの軌跡を保持し、試合終了時に報酬を付けて返す。
"""

from __future__ import annotations

import os
import queue
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .aux_labels import split_aux

try:
    # 観測の JSON は大きく、読み込みが Python 側の処理時間の多くを占めるので、あれば高速な orjson を使う
    import orjson

    def _loads(b: bytes) -> Any:
        return orjson.loads(b)

    def _dumps_line(obj: Any) -> bytes:
        return orjson.dumps(obj) + b"\n"

    JSON_BACKEND = "orjson"
except ImportError:
    import json

    def _loads(b: bytes) -> Any:
        return json.loads(b)

    def _dumps_line(obj: Any) -> bytes:
        return (json.dumps(obj) + "\n").encode()

    JSON_BACKEND = "json"

ML_DIR = Path(__file__).resolve().parents[2]


@dataclass
class Step:
    obs: dict[str, Any]
    a: int
    logp: float
    v: float
    aux: list[int] = field(default_factory=list)
    # 補助課題（belief）: 相手のまだ見ていない残りカード全体（1 枚ごとの語彙インデックス）
    aux_deck: list[int] = field(default_factory=list)
    # その手に付く途中の報酬（実戦でチャット欄の 👎 が多かった手の罰など。自己対戦では 0）
    r: float = 0.0


@dataclass
class Episode:
    """1試合・1席ぶんの軌跡。reward は +1 勝ち / -1 負け / 0 引き分け。"""

    steps: list[Step]
    reward: float
    info: dict[str, Any] = field(default_factory=dict)


# 読み取りスレッドからの通知。msg は受信したメッセージ、None はワーカーの終了、例外は解釈できなかった行
Inbox = queue.Queue[tuple["Worker", dict[str, Any] | Exception | None]]


def _unwrap(item: dict[str, Any] | Exception | None) -> dict[str, Any]:
    if item is None:
        raise RuntimeError("worker exited")
    if isinstance(item, Exception):
        raise item
    return item


class Worker:
    def __init__(self, seed: int, env: dict[str, str] | None = None):
        e = os.environ.copy()
        e["ML_SEED"] = str(seed)
        if env:
            e.update(env)
        # ワーカーは ml/ で起動するので、実行した場所から見える相対パスは絶対パスにしておく
        if e.get("ML_DECKS") and not Path(e["ML_DECKS"]).is_absolute() and Path(e["ML_DECKS"]).exists():
            e["ML_DECKS"] = str(Path(e["ML_DECKS"]).resolve())
        self.proc = subprocess.Popen(
            ["bun", "run", "src/worker.ts"],
            cwd=ML_DIR,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=e,
        )
        # 受信は専用スレッドで行い、通常は自分のキュー、play() 中は共通のキューに流す
        self._lock = threading.Lock()
        self._own: Inbox = queue.Queue()
        self._sink: Inbox = self._own
        self._reader = threading.Thread(target=self._read_loop, name=f"worker-reader-{seed}", daemon=True)
        self._reader.start()
        hello = self.readline()
        if hello.get("t") != "hello":
            raise RuntimeError(f"unexpected hello: {hello}")
        self.dims: dict[str, Any] = hello["dims"]
        # 列の名前（観測の形が変わったチェックポイントの引き継ぎ用。古いワーカーは送らない）
        self.layout: dict[str, Any] = hello.get("layout") or {}
        self.vocab: list[str] = hello.get("vocab", [])
        self.decks: list[str] = hello.get("decks", [])
        self.pf_names: list[str] = hello.get("pfNames", [])
        # 名前で指定できる規定のデッキと、ルーチン（{name, deck}）の一覧
        self.named_decks: list[str] = hello.get("namedDecks", [])
        self.deck_sets: list[str] = hello.get("deckSets", [])
        self.routines: list[dict[str, str]] = hello.get("routines", [])

    def _read_loop(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            if not line.strip():
                continue
            item: dict[str, Any] | Exception
            try:
                item = _loads(line)
            except ValueError as e:
                item = RuntimeError(f"invalid worker output: {line[:200]!r} ({e})")
            with self._lock:
                self._sink.put((self, item))
        with self._lock:
            self._sink.put((self, None))

    def route_to(self, sink: Inbox | None) -> None:
        """受信先を切り替える。None で自分のキューに戻す。自分のキューに溜まっていた分は移す"""
        target = self._own if sink is None else sink
        with self._lock:
            if self._sink is self._own and target is not self._own:
                while True:
                    try:
                        target.put(self._own.get_nowait())
                    except queue.Empty:
                        break
            self._sink = target

    def readline(self) -> dict[str, Any]:
        _, item = self._own.get()
        return _unwrap(item)

    def send(self, obj: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(_dumps_line(obj))
        self.proc.stdin.flush()

    def close(self) -> None:
        try:
            self.send({"cmd": "quit"})
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()


def respawn(workers: list[Worker], seed_of: Callable[[int], int], env: dict[str, str] | None = None) -> None:
    """全ワーカーを閉じて作り直し、同じリストの中身を入れ替える（リストを持っている側はそのまま使える）。

    長く動かした Bun のワーカーは、1 判断あたりの CPU 時間とメモリが増えていく
    （調査は ml/runs/archive/overnight-1209/notes.md）。作り直すと元の速さに戻る。
    seed_of(i) は i 番目のワーカーの新しいシード。前と同じシードにすると同じ乱数列の試合を繰り返すので変えること。
    """
    for w in workers:
        w.close()
    with ThreadPoolExecutor(max_workers=max(1, len(workers))) as ex:
        workers[:] = list(ex.map(lambda i: Worker(seed=seed_of(i), env=env), range(len(workers))))


InferFn = Callable[[list[dict[str, Any]], list[bool]], list[dict[str, float]]]


def play(
    workers: list[Worker],
    infer: InferFn,
    games_per_worker: int,
    opponent: str = "self",
    greedy: bool = False,
    concurrency: int = 16,
    model_decks: list[str] | None = None,
) -> tuple[list[Episode], list[dict[str, Any]]]:
    """全ワーカーで試合を行い、(学習用エピソード, 試合結果一覧) を返す。

    model_decks: モデルの席のデッキ（規定のデッキの名前）。試合ごとに抽選する。None・空ならプールから
    """
    inbox: Inbox = queue.Queue()
    for w in workers:
        w.route_to(inbox)
        w.send(
            {
                "cmd": "play",
                "games": games_per_worker,
                "concurrency": concurrency,
                "opponent": opponent,
                "greedy": greedy,
                "modelDecks": model_decks or [],
            }
        )

    traj: dict[tuple[str, int], list[Step]] = {}
    episodes: list[Episode] = []
    results: list[dict[str, Any]] = []

    def run_infer(msgs: list[tuple[Worker, dict[str, Any]]]) -> None:
        """溜まっている推論要求を（ワーカーをまたいで）1 回の推論にまとめ、ワーカーごとに送信順で返す。"""
        reqs = [r for _, m in msgs for r in m["reqs"]]
        res = infer([r["obs"] for r in reqs], [bool(r.get("greedy")) for r in reqs])
        for r, out in zip(reqs, res):
            traj.setdefault((r["gid"], r["seat"]), []).append(
                Step(r["obs"], out["a"], out["logp"], out["v"], *split_aux(r.get("aux")))
            )
        i = 0
        for w, m in msgs:
            n = len(m["reqs"])
            w.send({"t": "act", "res": [{"a": o["a"]} for o in res[i : i + n]]})
            i += n

    def on_game(msg: dict[str, Any]) -> None:
        results.append(msg)
        gid = msg["gid"]
        for seat in (0, 1):
            steps = traj.pop((gid, seat), [])
            if msg.get("error") or seat not in msg["modelSeats"] or not steps:
                continue
            winner = msg["winner"]
            reward = 0.0 if winner is None else (1.0 if winner == seat else -1.0)
            decks = msg.get("decks") or []
            episodes.append(Episode(steps, reward, {"gid": gid, "seat": seat, "deck": decks[seat] if seat < len(decks) else ""}))

    try:
        remaining = len(workers)
        while remaining > 0:
            # 1 件届くまで待ち、その時点で溜まっている分もまとめて取り出す
            batch = [inbox.get()]
            while True:
                try:
                    batch.append(inbox.get_nowait())
                except queue.Empty:
                    break
            pending: list[tuple[Worker, dict[str, Any]]] = []
            for w, item in batch:
                msg = _unwrap(item)
                t = msg.get("t")
                if t == "done":
                    remaining -= 1
                elif t == "infer":
                    pending.append((w, msg))
                elif t == "game":
                    # 試合の終了は、その試合の推論要求がすべて応答済みになってから届くので先に処理してよい
                    on_game(msg)
            if pending:
                run_infer(pending)
    finally:
        for w in workers:
            w.route_to(None)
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


def collect_demos(
    workers: list[Worker],
    games_per_worker: int,
    pilots: list[str],
    strict: bool = False,
    concurrency: int = 16,
) -> tuple[list[Episode], list[dict[str, Any]]]:
    """ルーチン同士を戦わせ、両方の席の判断を模倣学習の手本として集める。

    返す Episode は 1 試合・1 席ぶん（logp・v は使わないので 0）。info に pilot・deck・試合 ID を入れる。
    試合結果の一覧には、手本を除いた試合の情報と記録の統計（stats）が入る。
    """
    inbox: Inbox = queue.Queue()
    for w in workers:
        w.route_to(inbox)
        w.send({"cmd": "demo", "games": games_per_worker, "concurrency": concurrency, "pilots": pilots, "strict": strict})
    episodes: list[Episode] = []
    results: list[dict[str, Any]] = []
    try:
        remaining = len(workers)
        while remaining > 0:
            w, item = inbox.get()
            msg = _unwrap(item)
            t = msg.get("t")
            if t == "done":
                if msg.get("error"):
                    raise RuntimeError(f"demo failed in worker: {msg['error']}")
                remaining -= 1
            elif t == "demo":
                winner = msg.get("winner")
                for seat, rec in enumerate(msg.pop("seats", [])):
                    steps = [Step(st["obs"], int(st["a"]), 0.0, 0.0, *split_aux(st.get("aux"))) for st in rec["steps"]]
                    if not steps:
                        continue
                    reward = 0.0 if winner is None else (1.0 if winner == seat else -1.0)
                    info = {"gid": msg["gid"], "seat": seat, "pilot": msg["pilots"][seat], "deck": msg["decks"][seat]}
                    episodes.append(Episode(steps, reward, info))
                results.append(msg)
    finally:
        for w in workers:
            w.route_to(None)
    return episodes, results
