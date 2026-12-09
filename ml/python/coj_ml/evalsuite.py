"""同じデッキ・デッキの組み合わせを指定した評価（ルーチンとの対戦表）。

評価の相手は「相手名:モデルのデッキ」で書く（例 routine:red は、モデルが赤単で赤単ルーチンと戦う）。
`:デッキ` を省くと、呼び出し側が決めた既定（学習時の --model-decks、なければプール）を使う。
ルーチンは性格を固定（-strict）して戦わせ、回ごとの比較をしやすくする。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from .selfplay import InferFn, Worker, play, summarize


@dataclass(frozen=True)
class EvalSpec:
    opponent: str
    deck: str | None  # モデルのデッキ（None は既定）

    @property
    def key(self) -> str:
        return f"{self.opponent}:{self.deck}" if self.deck else self.opponent

    @staticmethod
    def parse(text: str) -> "EvalSpec":
        name, _, deck = text.strip().partition(":")
        return EvalSpec(name.strip(), deck.strip() or None)


def wilson(wins: float, n: int, z: float = 1.96) -> tuple[float, float]:
    """勝率の 95% 信頼区間（Wilson）。n=0 なら (0, 1)"""
    if n <= 0:
        return 0.0, 1.0
    p = wins / n
    den = 1 + z * z / n
    center = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return max(0.0, center - half), min(1.0, center + half)


def routine_names(worker: Worker) -> dict[str, str]:
    """ルーチン名 → そのルーチンのデッキ名（汎用ルーチンは空）"""
    return {r["name"]: r["deck"] for r in worker.routines}


def pilot_routine(pilot: str) -> str:
    """パイロットの指定（`ルーチン名[-strict][@デッキ]`）からルーチン名を取り出す"""
    name = pilot.partition("@")[0]
    return name[: -len("-strict")] if name.endswith("-strict") else name


def pilot_deck(pilot: str, routines: dict[str, str]) -> str:
    """パイロットのデッキ（`@デッキ` があればそれ、なければルーチンの規定のデッキ、汎用ルーチンは pool）"""
    _, at, deck = pilot.partition("@")
    if at:
        return deck[: -len("-strict")] if deck.endswith("-strict") else deck
    return routines.get(pilot_routine(pilot)) or "pool"


def is_pilot(name: str, routines: dict[str, str]) -> bool:
    return pilot_routine(name) in routines


def validate(specs: list[EvalSpec], worker: Worker, allow_self: bool = False) -> None:
    routines = routine_names(worker)
    known = {"random", "greedy", *routines} | ({"self"} if allow_self else set())
    for s in specs:
        if s.opponent not in known and not is_pilot(s.opponent, routines):
            raise SystemExit(f"評価の相手 {s.opponent} は使えません（{', '.join(sorted(known))}。`ルーチン@デッキ` も可）")
        if s.deck and s.deck not in worker.named_decks:
            raise SystemExit(f"デッキ名 {s.deck} はありません（{', '.join(worker.named_decks)}）")


def run(
    workers: list[Worker],
    infer: InferFn,
    spec: EvalSpec,
    games_per_worker: int,
    concurrency: int,
    default_decks: list[str] | None = None,
) -> dict[str, Any]:
    """1 つの評価を行い、summarize の結果に信頼区間・デッキを足して返す"""
    routines = routine_names(workers[0])
    worker_opp = f"{spec.opponent}-strict" if is_pilot(spec.opponent, routines) else spec.opponent
    decks = [spec.deck] if spec.deck else (default_decks or [])
    _, results = play(workers, infer, games_per_worker, opponent=worker_opp, greedy=True, concurrency=concurrency, model_decks=decks)
    res = summarize(results)
    n = len([r for r in results if not r.get("error")])
    lo, hi = wilson(res["win_rate"] * n, n)
    res.update({"ci95": [round(lo, 4), round(hi, 4)], "model_decks": decks or ["pool"], "opp_deck": pilot_deck(spec.opponent, routines) if is_pilot(spec.opponent, routines) else "pool"})
    return res


def fmt(res: dict[str, Any]) -> str:
    lo, hi = res["ci95"]
    return f"{res['win_rate']:.3f} [{lo:.2f},{hi:.2f}]"
