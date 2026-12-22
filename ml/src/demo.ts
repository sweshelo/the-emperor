/**
 * 模倣学習の手本（デモ）を作る: ルーチンの判断を、モデルと同じ観測・候補の並びで記録する。
 *
 * ルーチンはモデルにない候補（手札を捨てる discard）も使うため、記録の際は
 * discard の候補を観測から取り除き、選んだ手の番号をモデルの候補の並びに付け替える。
 * - discard を選んだ判断は記録しない（モデルにはその手がない）
 * - discard を除くと候補が 1 つ以下になる判断も記録しない（モデルには問い合わせが来ない）
 */
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { DISCARD_IN_OBS, type AuxTargets, type Observation } from './encode';
import { valuableDiscards } from './actions';

export interface DemoStep {
  obs: Observation;
  /** モデルの候補の並びでの選択 */
  a: number;
  /** 補助課題の正解ラベル（相手の非公開カード・残りカード全体） */
  aux: AuxTargets;
}

export interface DemoStats {
  recorded: number;
  /** discard を選んだため記録しなかった判断 */
  skippedDiscard: number;
  /** discard を除くと候補が 1 つになり、記録しなかった判断 */
  skippedSingle: number;
}

export const emptyDemoStats = (): DemoStats => ({ recorded: 0, skippedDiscard: 0, skippedSingle: 0 });

/** 観測から、残す候補（keep の番号）だけを取り出した観測を作る */
export function filterCandidates(obs: Observation, keep: number[]): Observation {
  const pick = <T>(xs: T[]): T[] =>
    keep.flatMap(i => {
      const v = xs[i];
      return v === undefined ? [] : [v];
    });
  return { ...obs, cf: pick(obs.cf), cref: pick(obs.cref), cref2: pick(obs.cref2) };
}

/** 内側のエージェントの判断を、そのまま試合に返しつつ記録する */
export class RecordingAgent implements Agent {
  readonly record = false;
  readonly wantsAux = true;
  readonly steps: DemoStep[] = [];
  readonly stats: DemoStats = emptyDemoStats();

  constructor(readonly inner: Agent) {}

  get name(): string {
    return this.inner.name;
  }

  get wantsDiscard(): boolean | 'valuable' | undefined {
    return this.inner.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const res = await this.inner.decide({ ...req, aux: this.inner.wantsAux ? req.aux : undefined });
    const chosen = Math.min(Math.max(res.index, 0), req.n - 1);
    // 観測 v6 以上なら、モデルにも出る「価値のある捨てる」だけ残す（ルール型は手札の全部が候補）
    const player = req.core.players.find(p => p.id === req.playerId);
    const worth = new Set(DISCARD_IN_OBS && player ? valuableDiscards(player).map(c => c.id) : []);
    const keep: number[] = [];
    req.kinds.forEach((k, i) => {
      if (k !== 'discard' || worth.has(req.specs[i]?.card?.id ?? '')) keep.push(i);
    });
    if (!keep.includes(chosen)) {
      this.stats.skippedDiscard++;
    } else if (keep.length <= 1) {
      this.stats.skippedSingle++;
    } else {
      const obs = keep.length === req.n ? req.obs : filterCandidates(req.obs, keep);
      this.steps.push({ obs, a: keep.indexOf(chosen), aux: req.aux ?? { h: [], d: [] } });
      this.stats.recorded++;
    }
    return res;
  }
}
