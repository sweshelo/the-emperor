/**
 * 評価器：判断の候補を実際に試して、結果の盤面を有利さの式で採点する。
 *
 * - 選択肢の場面：選択肢を出した操作の直前の盤面（WindowRecorder が保存したもの）から
 *   「同じ操作 → それまでの答え → 選択肢の 1 つ」を再生し、その操作の処理が終わった盤面を採点する
 * - メインの操作：元のエージェントが選んだ種類（召喚・アタックなど）の中で、どのカードで行うかを比べる。
 *   今の盤面から各候補の操作を再生し、その処理が終わった盤面を採点する。
 *   種類をまたぐ比較（召喚するかターンを終えるか）は手番の段階が違う盤面の比較になるので、元のエージェントに任せる
 *
 * 再生中に出た追加の選択肢は 1 段だけ読む:
 * - 相手のブロック・インターセプトは全通り試し、こちらにとって最悪のもの（相手にとって最善）を採る
 * - 自分の追加の選択肢は全通り試し、最善のものを採る
 * それより先の選択肢は、インターセプト・ブロックはしない、それ以外は先頭から選ぶ。
 *
 * 選んだプレイヤーから見えない情報は、毎回ランダムに埋め直してから試す（カンニングしない）。
 * - 相手の手札・デッキ・伏せられたトリガーは、それらの間で中身を入れ替える
 * - 自分のデッキは並び順を入れ替える
 * - ただし操作で使われたカードと、自分に提示された選択肢のカードは、正体が分かっているのでそのまま
 * 埋め直しを samples 通り行い、候補ごとの点数を平均する。同じ埋め直しを全候補に使うので、運の差は打ち消し合う。
 */
import { mulberry32 } from './env';
import type { Choices } from '@/submodule/suit/types/game/system';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { enumerateMainActions } from './actions';
import type { CandidateSpec } from './encode';
import type { Message } from '@/submodule/suit/types/message/message';
import type { PromptRequest } from './room';
import { potential, type Potential } from './potential';
import {
  indexAnswer,
  replay,
  restore,
  snapshot,
  toAnswer,
  toWireMessage,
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
  /** メインの操作も評価する（既定 true） */
  main?: boolean;
  /** 再生中に出た追加の選択肢（相手のブロック・インターセプト、自分の選択）を読む（既定 true） */
  lookahead?: boolean;
  /** 追加の選択肢で試す選択肢の上限 */
  maxBranch?: number;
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
  const keep = idsIn(window.messages);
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
  /** 候補ごとの平均点（再生に失敗した回は除く。全部失敗したら NaN） */
  scores: number[];
  failed: number;
}

/** 1 つの候補の試し方：保存した盤面から、これらの操作を順に再生し、途中の選択肢に答えを順に使う */
interface Trial {
  messages: readonly Message[];
  answers: readonly Answer[];
}

/** 追加の選択肢で試す答え（パスを含む）。1 枚だけ選ぶものに限る */
function alternatives(c: Choices, maxBranch: number): Answer[] | undefined {
  if (c.type === 'card' && c.count > 1) return undefined;
  const alts = c.items.slice(0, maxBranch).map((it, i) => ({ ids: [it.id], index: [i] }));
  if (c.type === 'intercept' || c.type === 'block' || ('isCancelable' in c && c.isCancelable === true)) alts.push(indexAnswer());
  return alts.length > 1 ? alts : undefined;
}

/**
 * 1 つの候補を試して採点する。lookahead が残っていれば、再生中に出た最初の追加の選択肢を全通り試す
 * （相手の選択なら最小、自分の選択なら最大を採る）
 */
async function scoreTrial(
  det: Snapshot,
  trial: Trial,
  playerId: string,
  opts: EvaluatorOptions,
  seed: number,
  lookahead: boolean
): Promise<number | undefined> {
  Math.random = mulberry32(seed);
  // エンジンの乱数は試合ごと（Core ごと）なので、試すたびに同じシードで作り直す
  const room = restore(det, `eval-${seed}`);
  const r = await replay(room, trial.messages, trial.answers, { timeoutMs: opts.timeoutMs ?? 3000, onExtraPrompt: defaultAnswer });
  if (!r.ok) return undefined;
  const winScore = opts.winScore ?? 20;
  const score = r.ended ? (r.winnerId === playerId ? winScore : -winScore) : potential(opts.potential, room.core, playerId);
  if (!lookahead) return score;
  const at = r.prompts.findIndex(
    (p, i) =>
      i >= trial.answers.length &&
      (p.playerId === playerId || p.choices.type === 'block' || p.choices.type === 'intercept') &&
      alternatives(p.choices, opts.maxBranch ?? 6) !== undefined
  );
  const branch = r.prompts[at];
  if (!branch) return score;
  const alts = alternatives(branch.choices, opts.maxBranch ?? 6) ?? [];
  const prefix = r.prompts.slice(0, at).map(p => p.answer);
  const mine = branch.playerId === playerId;
  let best = score;
  for (const alt of alts) {
    if (JSON.stringify(alt.index) === JSON.stringify(branch.answer.index)) continue; // 既定の答えは試し済み
    const s = await scoreTrial(det, { messages: trial.messages, answers: [...prefix, alt] }, playerId, opts, seed, false);
    if (s === undefined) continue;
    best = mine ? Math.max(best, s) : Math.min(best, s);
  }
  return best;
}

/**
 * 候補（trials）のそれぞれを、伏せ札を埋め直した盤面で samples 回ずつ試して採点する。
 * Math.random は試している間だけ差し替え、終わったら元に戻す（本物の試合の乱数の流れは変えない）。
 */
async function evaluateTrials(
  snap: Snapshot,
  keep: ReadonlySet<string>,
  playerId: string,
  trials: readonly Trial[],
  opts: EvaluatorOptions,
  seed: number
): Promise<EvaluationResult> {
  const sums = trials.map(() => 0);
  const counts = trials.map(() => 0);
  let failed = 0;
  const savedRandom = Math.random;
  try {
    for (let s = 0; s < opts.samples; s++) {
      const det = determinize(snap, playerId, mulberry32(seed + s * 7919), keep);
      for (let k = 0; k < trials.length; k++) {
        const trial = trials[k];
        if (!trial) continue;
        const score = await scoreTrial(det, trial, playerId, opts, seed + s * 7919 + 1, opts.lookahead ?? true);
        if (score === undefined) {
          failed++;
          continue;
        }
        sums[k] = (sums[k] ?? 0) + score;
        counts[k] = (counts[k] ?? 0) + 1;
      }
    }
  } finally {
    Math.random = savedRandom;
  }
  return { scores: sums.map((x, k) => ((counts[k] ?? 0) > 0 ? x / (counts[k] ?? 1) : Number.NaN)), failed };
}

/** 区間内の promptIndex 番目の選択肢について、candidates のそれぞれを試して採点する */
export function evaluateCandidates(
  window: ActionWindow,
  promptIndex: number,
  playerId: string,
  candidates: readonly Answer[],
  opts: EvaluatorOptions,
  seed: number
): Promise<EvaluationResult> {
  const prior = window.prompts.slice(0, promptIndex).map(p => toAnswer(p.choices, p.answer ?? []));
  const keep = knownIds(window, playerId, promptIndex);
  const trials = candidates.map(c => ({ messages: window.messages, answers: [...prior, c] }));
  return evaluateTrials(window.snap, keep, playerId, trials, opts, seed);
}

/** 正体を埋め直さないカード：操作で使われたカード */
function idsIn(messages: readonly Message[]): Set<string> {
  const keep = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object' && v !== null) {
      const id = idOf(v);
      if (id) keep.add(id);
      Object.values(v).forEach(walk);
    }
  };
  messages.forEach(m => walk(m.payload));
  return keep;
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
  /** うちメインの操作で評価した数・選び直した数 */
  mainEvaluated: number;
  mainOverridden: number;
}

export const emptyStats = (): EvaluatorStats => ({
  evaluated: 0,
  overridden: 0,
  ties: 0,
  failed: 0,
  ms: 0,
  mainEvaluated: 0,
  mainOverridden: 0,
});

/** メインの操作のうち、同じ種類の中でどのカードで行うかを比べるもの（ターン終了・トリガーセットは比べない） */
const MAIN_KINDS = new Set(['drive', 'evolve', 'override', 'attack', 'boot', 'joker', 'withdraw']);

export const sameSpec = (a: CandidateSpec, b: CandidateSpec): boolean =>
  a.kind === b.kind && a.card?.id === b.card?.id && a.card2?.id === b.card2?.id && a.optionIndex === b.optionIndex;

/** 点数が最も高い候補（元の選択より良くなければ undefined。差なしは tie） */
function pickBest(scores: readonly number[], baseIndex: number): { best?: number; tie: boolean } {
  let best = -1;
  scores.forEach((s, i) => {
    if (Number.isFinite(s) && (best < 0 || s > (scores[best] ?? -Infinity))) best = i;
  });
  if (best < 0) return { tie: false };
  const baseScore = scores[baseIndex] ?? Number.NaN;
  const bestScore = scores[best] ?? Number.NaN;
  if (Number.isFinite(baseScore) && bestScore - baseScore < 1e-9) return { tie: true };
  return { best, tie: false };
}

/**
 * 元のエージェントの判断のうち、選択肢の場面だけを評価器で選び直すエージェント。
 * 選択肢の点数に差がつかなければ、元のエージェントの選択をそのまま使う。
 */
export class EvaluatorAgent implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly wantsDiscard?: boolean | 'valuable';
  readonly stats: EvaluatorStats = emptyStats();
  private seed = 1;

  constructor(
    private base: Agent,
    private recorder: () => WindowRecorder | undefined,
    private opts: EvaluatorOptions
  ) {
    this.name = `${base.name}+eval`;
    this.record = base.record;
    this.wantsDiscard = base.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const baseRes = await this.base.decide(req);
    if (req.ctx === 'main') return (this.opts.main ?? true) ? this.decideMain(req, baseRes) : baseRes;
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

    const { best, tie } = pickBest(res.scores, baseRes.index);
    if (tie) this.stats.ties++;
    if (best === undefined) return baseRes;
    if (best !== baseRes.index) this.stats.overridden++;
    return { ...baseRes, index: best };
  }

  /**
   * メインの操作：元のエージェントが選んだ種類の中で、どのカードで行うかを比べる。
   * 今の盤面（効果の解決待ちはない）から各候補の操作を再生し、処理が終わった盤面を採点する
   */
  private async decideMain(req: DecisionRequest, baseRes: DecisionResult): Promise<DecisionResult> {
    const chosen = req.specs[baseRes.index];
    if (!chosen || !MAIN_KINDS.has(chosen.kind)) return baseRes;
    const group = req.specs.flatMap((spec, i) => (spec.kind === chosen.kind ? [i] : []));
    if (group.length < 2) return baseRes;
    const player = req.core.players.find(p => p.id === req.playerId);
    if (!player) return baseRes;
    const actions = enumerateMainActions(req.core, player);
    const messages = group.map(i => {
      const spec = req.specs[i];
      return spec ? actions.find(a => sameSpec(a.spec, spec))?.message : undefined;
    });
    if (messages.some(m => m === undefined)) return baseRes;
    const trials = messages.flatMap(m => (m ? [{ messages: [toWireMessage(m)], answers: [] }] : []));
    const keep = idsIn(trials.flatMap(t => t.messages));

    const t0 = performance.now();
    const res = await evaluateTrials(snapshot(req.core), keep, req.playerId, trials, this.opts, this.seed++ * 104729);
    this.stats.ms += performance.now() - t0;
    this.stats.evaluated++;
    this.stats.mainEvaluated++;
    this.stats.failed += res.failed;

    const { best, tie } = pickBest(res.scores, group.indexOf(baseRes.index));
    if (tie) this.stats.ties++;
    const index = best === undefined ? undefined : group[best];
    if (index === undefined || index === baseRes.index) return baseRes;
    this.stats.overridden++;
    this.stats.mainOverridden++;
    return { ...baseRes, index };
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

