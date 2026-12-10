/**
 * エージェントのインタフェースと、学習不要のベースラインエージェント。
 */
import type { Core } from '@/package/core/index';
import type { CandidateSpec, DecisionContext, Observation, PromptContext } from './encode';
import type { Knowledge } from './knowledge';

/**
 * マリガンの引き直しの上限。COJ では制限時間内なら何度でも引き直せるので、AI には事実上の制限を設けない
 * （人は判断があるので 6 回ほどが限度だが、AI へのハンデとして制限しない）。方策が引き直しを選び続ける暴走の歯止めだけ
 */
export const MAX_MULLIGANS = 100;

export interface DecisionRequest {
  /** 試合ID（GameOptions.gameId） */
  gameId: string;
  playerId: string;
  ctx: DecisionContext;
  obs: Observation;
  /**
   * 補助課題の正解ラベル（相手の非公開カードの語彙インデックス）。
   * 学習時の答え合わせ専用で、判断に使ってはならない。wantsAux のエージェントにだけ渡される。
   */
  aux?: number[];
  /** 候補数（obs.cf.length と同じ） */
  n: number;
  /** 候補の種類（ヒューリスティック用） */
  kinds: string[];
  /** 候補の中身（参照するカードなど）。説明表示や LLM 連携に使う */
  specs: CandidateSpec[];
  /** 判断時点の盤面（読み取り専用として扱うこと） */
  core: Core;
  /** 選択を求めている効果の文脈 */
  prompt: PromptContext;
  /** 判断時点の判明情報の記録（読み取り専用として扱うこと） */
  knowledge: Knowledge;
}

export interface DecisionResult {
  index: number;
  logp?: number;
  value?: number;
  /** 候補ごとの選択確率（モデルのみ）。安全網が別の手に替える時、次に良い手を選ぶのに使う */
  probs?: number[];
  /** 判断の理由（ルーチンのみ。対戦のログに出す） */
  note?: string;
}

export interface Agent {
  readonly name: string;
  /** true の場合、この決定は学習用の軌跡として記録される */
  readonly record: boolean;
  /** true の場合、補助課題の正解ラベル（aux）を受け取る */
  readonly wantsAux?: boolean;
  /** true の場合、メインの候補に「手札を捨てる」を含める（観測には含まれない種類なので、モデルには使わない） */
  readonly wantsDiscard?: boolean;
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

  /** @param firstOfTies 同点の候補から先頭を選ぶ（乱数を使わない。探索の中で続きの手番を進めるのに使う） */
  constructor(private firstOfTies = false) {}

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
    const index = (this.firstOfTies ? bestIdx[0] : bestIdx[Math.floor(Math.random() * bestIdx.length)]) ?? 0;
    return { index };
  }
}
