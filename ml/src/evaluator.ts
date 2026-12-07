/**
 * 選択の評価器：選択肢が提示されたとき、各選択肢を実際に試して結果の盤面を有利さの式で採点する。
 *
 * 1. 選択肢を出した操作の直前の盤面（WindowRecorder が保存したもの）を、別の Core に復元する
 * 2. 「同じ操作 → それまでの答え → 選択肢の 1 つ」を再生し、その操作の処理が終わるまで進める
 *    （その後に出た選択肢は、インターセプト・ブロックはしない、それ以外は先頭から選ぶ）
 * 3. 結果の盤面を、選んだプレイヤーから見た有利さの式 Φ(s)（potential.ts）で採点する
 *
 * 選んだプレイヤーから見えない情報は、毎回ランダムに埋め直してから試す（カンニングしない）。
 * - 相手の手札・デッキ・伏せられたトリガーは、それらの間で中身を入れ替える
 * - 自分のデッキは並び順を入れ替える
 * - ただし操作で使われたカードと、自分に提示された選択肢のカードは、正体が分かっているのでそのまま
 * 埋め直しを samples 通り行い、選択肢ごとの点数を平均する。同じ埋め直しを全選択肢に使うので、運の差は打ち消し合う。
 */
import { mulberry32 } from './env';
import type { Choices } from '@/submodule/suit/types/game/system';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { PromptRequest } from './room';
import { potential, type Potential } from './potential';
import {
  indexAnswer,
  replay,
  restore,
  toAnswer,
  type ActionWindow,
  type Answer,
  type Snapshot,
  type WindowRecorder,
} from './sandbox';

export interface EvaluatorOptions {
  potential: Potential;
  /** 伏せ札の埋め直しの回数 */
  samples: number;
  /** 1 回の再生の打ち切り時間（ミリ秒） */
  timeoutMs?: number;
  /** 再生中にゲームが終わったときの点数（勝ちなら +、負けなら −） */
  winScore?: number;
}

/** 配列の中から、pick を満たす要素どうしの位置を入れ替える（Fisher-Yates） */
function shuffleWhere<T>(items: T[], pick: (t: T) => boolean, rng: () => number): void {
  const pos = items.flatMap((t, i) => (pick(t) ? [i] : []));
  const vals = pos.flatMap(i => {
    const v = items[i];
    return v === undefined ? [] : [v];
  });
  for (let i = vals.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const a = vals[i];
    const b = vals[j];
    if (a === undefined || b === undefined) continue;
    vals[i] = b;
    vals[j] = a;
  }
  pos.forEach((p, k) => {
    const v = vals[k];
    if (v !== undefined) items[p] = v;
  });
}

const idOf = (c: unknown): string | undefined =>
  typeof c === 'object' && c !== null && 'id' in c && typeof c.id === 'string' ? c.id : undefined;
const isRevealed = (c: unknown): boolean => typeof c === 'object' && c !== null && 'revealed' in c && c.revealed === true;

/** viewerId から見えない情報をランダムに埋め直したスナップショット */
export function determinize(snap: Snapshot, viewerId: string, rng: () => number, keep: ReadonlySet<string>): Snapshot {
  const out: Snapshot = structuredClone(snap);
  for (const [id, p] of Object.entries(out.body.players)) {
    if (!p) continue;
    const hidden = (c: unknown): boolean => {
      const cid = idOf(c);
      return cid !== undefined && !keep.has(cid);
    };
    if (id === viewerId) {
      shuffleWhere(p.deck, hidden, rng);
      continue;
    }
    // 相手の伏せ札（デッキ・手札・公開されていないトリガー）を 1 つの山として入れ替える
    type Hidden = (typeof p.deck)[number];
    const pool: Hidden[] = [...p.deck, ...p.hand, ...p.trigger.filter(c => !isRevealed(c))];
    shuffleWhere(pool, hidden, rng);
    let k = 0;
    const take = (): Hidden | undefined => pool[k++];
    p.deck = p.deck.map(c => take() ?? c);
    p.hand = p.hand.map(c => take() ?? c);
    p.trigger = p.trigger.map(c => (isRevealed(c) ? c : (take() ?? c)));
  }
  return out;
}

/** 正体を埋め直さないカード：操作で使われたカードと、viewerId に提示された選択肢のカード */
function knownIds(window: ActionWindow, viewerId: string, upTo: number): Set<string> {
  const keep = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object' && v !== null) {
      const id = idOf(v);
      if (id) keep.add(id);
      Object.values(v).forEach(walk);
    }
  };
  window.messages.forEach(m => walk(m.payload));
  window.prompts.slice(0, upTo + 1).forEach(p => {
    if (p.playerId === viewerId) p.choices.items.forEach(it => keep.add(it.id));
  });
  return keep;
}

/** 答えを使い切ったあとの選択肢への答え方：インターセプト・ブロックはしない。それ以外は先頭から必要な数だけ */
function defaultAnswer(req: PromptRequest): Answer {
  const c: Choices = req.choices;
  if (c.type === 'intercept' || c.type === 'block') return indexAnswer();
  const n = c.type === 'card' ? Math.min(c.count, c.items.length) : 1;
  return indexAnswer(...Array.from({ length: n }, (_, i) => i));
}

export interface EvaluationResult {
  /** 選択肢ごとの平均点（再生に失敗した回は除く。全部失敗したら NaN） */
  scores: number[];
  failed: number;
}

/**
 * 区間内の promptIndex 番目の選択肢について、candidates のそれぞれを試して採点する。
 * Math.random は試している間だけ差し替え、終わったら元に戻す（本物の試合の乱数の流れは変えない）。
 */
export async function evaluateCandidates(
  window: ActionWindow,
  promptIndex: number,
  playerId: string,
  candidates: readonly Answer[],
  opts: EvaluatorOptions,
  seed: number
): Promise<EvaluationResult> {
  const prior = window.prompts.slice(0, promptIndex).map(p => toAnswer(p.choices, p.answer ?? []));
  const keep = knownIds(window, playerId, promptIndex);
  const winScore = opts.winScore ?? 20;
  const sums = candidates.map(() => 0);
  const counts = candidates.map(() => 0);
  let failed = 0;
  const savedRandom = Math.random;
  try {
    for (let s = 0; s < opts.samples; s++) {
      const det = determinize(window.snap, playerId, mulberry32(seed + s * 7919), keep);
      for (let k = 0; k < candidates.length; k++) {
        const cand = candidates[k];
        if (!cand) continue;
        Math.random = mulberry32(seed + s * 7919 + 1);
        const room = restore(det);
        const r = await replay(room, window.messages, [...prior, cand], {
          timeoutMs: opts.timeoutMs ?? 3000,
          onExtraPrompt: defaultAnswer,
        });
        if (!r.ok) {
          failed++;
          continue;
        }
        const score = r.ended ? (r.winnerId === playerId ? winScore : -winScore) : potential(opts.potential, room.core, playerId);
        sums[k] = (sums[k] ?? 0) + score;
        counts[k] = (counts[k] ?? 0) + 1;
      }
    }
  } finally {
    Math.random = savedRandom;
  }
  return { scores: sums.map((x, k) => ((counts[k] ?? 0) > 0 ? x / (counts[k] ?? 1) : Number.NaN)), failed };
}

/** 評価器を使う判断の文脈（メインの操作・マリガンは元のエージェントのまま） */
const PROMPT_CONTEXTS = new Set(['unit', 'card', 'option', 'block', 'intercept']);

export interface EvaluatorStats {
  /** 評価した判断の数 */
  evaluated: number;
  /** 元のエージェントと違う選択肢を選んだ数 */
  overridden: number;
  /** 選択肢の点数に差がつかなかった数 */
  ties: number;
  /** 再生に失敗した回数 */
  failed: number;
  /** 評価にかかった合計時間（ミリ秒） */
  ms: number;
}

/**
 * 元のエージェントの判断のうち、選択肢の場面だけを評価器で選び直すエージェント。
 * 選択肢の点数に差がつかなければ、元のエージェントの選択をそのまま使う。
 */
export class EvaluatorAgent implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly stats: EvaluatorStats = { evaluated: 0, overridden: 0, ties: 0, failed: 0, ms: 0 };
  private seed = 1;

  constructor(
    private base: Agent,
    private recorder: () => WindowRecorder | undefined,
    private opts: EvaluatorOptions
  ) {
    this.name = `${base.name}+eval`;
    this.record = base.record;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const baseRes = await this.base.decide(req);
    if (!PROMPT_CONTEXTS.has(req.ctx)) return baseRes;
    const rec = this.recorder();
    const window = rec?.current;
    const pending = rec?.pendingPrompt(req.playerId);
    if (!window || !pending) return baseRes;
    const choices = pending.prompt.choices;
    // 複数枚を選ぶ選択肢は 1 枚ずつの判断に分解されているため、組み合わせとしては評価しない
    if (choices.type === 'card' && choices.count > 1) return baseRes;
    const candidates = req.specs.map(spec => candidateAnswer(choices, spec));
    if (candidates.some(c => c === undefined)) return baseRes;
    const answers = candidates.flatMap(c => (c ? [c] : []));

    const t0 = performance.now();
    const res = await evaluateCandidates(window, pending.index, req.playerId, answers, this.opts, this.seed++ * 104729);
    this.stats.ms += performance.now() - t0;
    this.stats.evaluated++;
    this.stats.failed += res.failed;

    let best = -1;
    res.scores.forEach((s, i) => {
      if (Number.isFinite(s) && (best < 0 || s > (res.scores[best] ?? -Infinity))) best = i;
    });
    const baseScore = res.scores[baseRes.index] ?? Number.NaN;
    const bestScore = res.scores[best] ?? Number.NaN;
    if (best < 0 || (Number.isFinite(baseScore) && bestScore - baseScore < 1e-9)) {
      if (best >= 0) this.stats.ties++;
      return baseRes;
    }
    if (best !== baseRes.index) this.stats.overridden++;
    return { ...baseRes, index: best };
  }
}

/** 判断の候補を、提示された選択肢への答えに直す */
function candidateAnswer(choices: Choices, spec: DecisionRequest['specs'][number]): Answer | undefined {
  if (spec.kind === 'pass') return indexAnswer();
  if (spec.optionIndex !== undefined) {
    const it = choices.items[spec.optionIndex];
    return it ? { ids: [it.id], index: [spec.optionIndex] } : undefined;
  }
  if (spec.card) return toAnswer(choices, [spec.card.id]);
  return undefined;
}

