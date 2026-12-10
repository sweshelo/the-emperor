"""自己対戦の速度と PPO 更新の速度を測り、ワーカー数・推論デバイス・学習デバイスを決める材料にする。

  python ml/python/bench.py --workers 4,8,12 --infer-device cpu,cuda --train-device cpu,cuda

ワーカーは最大数だけ一度起動し、少ない数の計測ではその先頭だけを使う。
自己対戦は毎回同じモデル（--ckpt があればその重み、なければ初期値）で行い、学習はしない。
PPO 更新の計測は最後の自己対戦で集めたデータで行う（重みは計測のたびに元に戻す）。
"""

from __future__ import annotations

import argparse
import copy
import sys
import time
from pathlib import Path

import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from coj_ml import checkpoint  # noqa: E402
from coj_ml.cards import DEFAULT_CARDS, DEFAULT_EMB, load_card_tables  # noqa: E402
from coj_ml.model import Dims, PolicyValueNet, act  # noqa: E402
from coj_ml.ppo import PPOConfig, update  # noqa: E402
from coj_ml.selfplay import Episode, Worker, play  # noqa: E402


def ints(s: str) -> list[int]:
    return [int(x) for x in s.split(",") if x]


def devices(s: str) -> list[torch.device]:
    out = []
    for x in s.split(","):
        d = torch.device(x)
        if d.type == "cuda" and not torch.cuda.is_available():
            print(f"skip {x}: CUDA が使えません（torch {torch.__version__}）", flush=True)
            continue
        out.append(d)
    return out


def sync(dev: torch.device) -> None:
    if dev.type == "cuda":
        torch.cuda.synchronize(dev)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", default="4,8,12", help="試すワーカー数（カンマ区切り）")
    ap.add_argument("--games", type=int, default=16, help="1ワーカーあたりの試合数")
    ap.add_argument("--concurrency", type=int, default=16)
    ap.add_argument("--opponent", default="self", choices=["self", "random", "greedy", "routine"])
    ap.add_argument("--infer-device", default="cpu,cuda")
    ap.add_argument("--train-device", default="cpu,cuda")
    ap.add_argument("--torch-threads", default="0", help="試す PyTorch の CPU スレッド数。0 は既定のまま")
    ap.add_argument("--ckpt", default=None, help="使う重み（latest.pt など）。なければ初期値")
    ap.add_argument("--d", type=int, default=128, help="--ckpt がない時のモデルの幅（train.py の新規の既定と同じ）")
    ap.add_argument("--layers", type=int, default=4, help="--ckpt がない時の層数")
    args = ap.parse_args()

    worker_counts = ints(args.workers)
    infer_devs = devices(args.infer_device)
    train_devs = devices(args.train_device)
    thread_counts = ints(args.torch_threads)
    default_threads = torch.get_num_threads()

    print(f"torch {torch.__version__} cuda={torch.cuda.is_available()} default_threads={default_threads}", flush=True)
    t0 = time.time()
    workers = [Worker(seed=777000 + i) for i in range(max(worker_counts))]
    print(f"started {len(workers)} workers in {time.time() - t0:.1f}s", flush=True)
    try:
        dims = Dims.from_json(workers[0].dims)
        struct, text, _ = load_card_tables(workers[0].dims, DEFAULT_CARDS, DEFAULT_EMB)
        text_dim = 0 if text is None else int(text.shape[1])
        d, layers = args.d, args.layers
        state = None
        if args.ckpt:
            ck = torch.load(args.ckpt, weights_only=False, map_location="cpu")
            a = ck.get("args", {})
            d, layers = a.get("d", d), a.get("layers", layers)
            state = ck["model"]
        base = PolicyValueNet(dims, d=d, layers=layers, text_dim=text_dim, id_dropout=0.15, belief=state is None or checkpoint.has_belief(state))
        if state is not None:
            base.load_state_dict(state)
        base.set_card_tables(struct, text)

        # 1回目は Bun の JIT・PyTorch の初期化が乗るので捨てる
        warm = copy.deepcopy(base)
        play(workers[: min(2, len(workers))], lambda o, g: act(warm, o, g), 2, opponent=args.opponent, concurrency=args.concurrency)

        print("\n== self-play", flush=True)
        print(f"{'workers':>7} {'infer':>6} {'threads':>7} {'games/s':>8} {'play_s':>7} {'infer_s':>8} {'infer%':>6} {'reqs/call':>9}", flush=True)
        last_episodes: list[Episode] = []
        for dev in infer_devs:
            model = copy.deepcopy(base).to(dev)
            for th in thread_counts:
                torch.set_num_threads(th if th > 0 else default_threads)
                for n in worker_counts:
                    spent = [0.0, 0, 0]  # 推論時間, 呼び出し回数, 局面数

                    def infer(obs, greedy):
                        t = time.perf_counter()
                        r = act(model, obs, greedy)
                        spent[0] += time.perf_counter() - t
                        spent[1] += 1
                        spent[2] += len(obs)
                        return r

                    t = time.perf_counter()
                    episodes, results = play(workers[:n], infer, args.games, opponent=args.opponent, concurrency=args.concurrency)
                    dt = time.perf_counter() - t
                    last_episodes = episodes
                    print(
                        f"{n:>7} {dev.type:>6} {torch.get_num_threads():>7} {len(results) / dt:>8.2f} {dt:>7.1f}"
                        f" {spent[0]:>8.1f} {100 * spent[0] / dt:>5.0f}% {spent[2] / max(spent[1], 1):>9.1f}",
                        flush=True,
                    )
        torch.set_num_threads(default_threads)

        if last_episodes and train_devs:
            samples = sum(len(e.steps) for e in last_episodes)
            print(f"\n== PPO update ({samples} samples, {len(last_episodes)} episodes)", flush=True)
            for dev in train_devs:
                model = copy.deepcopy(base).to(dev)
                opt = torch.optim.Adam(model.parameters(), lr=3e-4)
                update(model, opt, last_episodes[:8], PPOConfig())  # ウォームアップ
                model.load_state_dict(base.state_dict())
                sync(dev)
                t = time.perf_counter()
                stats = update(model, opt, last_episodes, PPOConfig())
                sync(dev)
                dt = time.perf_counter() - t
                print(f"{dev.type:>6} {dt:7.2f}s  vloss={stats['value_loss']:.3f} ent={stats['entropy']:.3f}", flush=True)
    finally:
        for w in workers:
            w.close()


if __name__ == "__main__":
    main()
