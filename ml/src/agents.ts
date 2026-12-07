/**
 * エージェントのインタフェースと、学習不要のベースラインエージェント。
 */
import type { Core } from '@/package/core/index';
import type { CandidateSpec, DecisionContext, Observation } from './encode';

export interface DecisionRequest {
  /** 試合ID（GameOptions.gameId） */
  gameId: string;
  playerId: string;
  ctx: DecisionContext;
  obs: Observation;
  /** 候補数（obs.cf.length と同じ） */
  n: number;
  /** 候補の種類（ヒューリスティック用） */
  kinds: string[];
  /** 候補の中身（参照するカードなど）。説明表示や LLM 連携に使う */
  specs: CandidateSpec[];
  /** 判断時点の盤面（読み取り専用として扱うこと） */
  core: Core;
}

export interface DecisionResult {
  index: number;
  logp?: number;
  value?: number;
}

export interface Agent {
  readonly name: string;
  /** true の場合、この決定は学習用の軌跡として記録される */
  readonly record: boolean;
  decide(req: DecisionRequest): Promise<DecisionResult>;
}

/** 一様ランダム */
export class RandomAgent implements Agent {
  readonly name = 'random';
  readonly record = false;

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    return { index: Math.floor(Math.random() * req.n) };
  }
}

/**
 * 少しだけ賢いベースライン。
 * 召喚・アタック・ジョーカーを優先し、撤退はしない。ターン終了は最後。
 * 学習済みモデルの評価相手として、ランダムより意味のある基準になる。
 */
export class GreedyAgent implements Agent {
  readonly name = 'greedy';
  readonly record = false;

  private static readonly PRIORITY: Record<string, number> = {
    joker: 6,
    evolve: 5,
    drive: 5,
    attack: 4,
    boot: 3,
    override: 2,
    triggerSet: 1,
    pick: 1,
    mulliganKeep: 1,
    turnEnd: 0,
    pass: 0,
    mulliganRetry: 0,
    withdraw: -1,
  };

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    let best = -Infinity;
    const bestIdx: number[] = [];
    req.kinds.forEach((k, i) => {
      const p = GreedyAgent.PRIORITY[k] ?? 0;
      if (p > best) {
        best = p;
        bestIdx.length = 0;
        bestIdx.push(i);
      } else if (p === best) bestIdx.push(i);
    });
    const index = bestIdx[Math.floor(Math.random() * bestIdx.length)] ?? 0;
    return { index };
  }
}
