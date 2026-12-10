/**
 * 対戦時の探索：メインの操作の合法手をすべて実際に試し、ターンの終わりの盤面で比べて選ぶ。
 *
 * 評価器（evaluator.ts）は「元のエージェントが選んだ種類の中でどのカードで行うか」しか比べない
 * （召喚とアタックとターン終了では手番の段階が違う盤面になり、そのままでは比べられないため）。
 * ここでは段階をそろえるため、どの候補も「その手を打つ → 残りの手番を方策で進める → ターン終了を選んだ時点」の盤面で採点する。
 *
 * 1 つの候補の試し方（伏せ札を埋め直した盤面ごとに）:
 * 1. 今の盤面を別の Core に復元し、候補の操作を再生する
 *    - その操作で出た最初の追加の選択肢は全通り試す（自分の選択なら最善、相手のブロック・インターセプトなら最悪を採る）
 * 2. 続きの手番を、rollout のエージェント（既定は元のエージェント＝モデルの最善手）で最大 rolloutSteps 手まで進める
 *    - 途中の相手のブロックは簡単な判断（相打ち以上で止められるなら止める、ライフが危なければ壁にする）で答える
 *    - 途中の自分の選択肢は先頭から選ぶ
 * 3. ターン終了を選んだ時点（またはゲームが終わった時点）の盤面を有利さの式で採点する
 *
 * 候補の点数の最大が元のエージェントの手の点数を margin より上回るときだけ、その候補に替える。
 * 伏せ札の埋め直しは評価器と同じ（見えない情報は使わない）。同じ埋め直しを全候補に使うので運の差は打ち消し合う。
 * 時間の上限（budgetMs）を超えたら、そこまでに試した候補の中で選ぶ（元の手は必ず最初に試す）。
 */
import { log, mulberry32 } from './env';
import type { Core } from '@/package/core/index';
import { Unit } from '@/package/core/class/card';
import type { Message } from '@/submodule/suit/types/message/message';
import { GreedyAgent, type Agent, type DecisionRequest, type DecisionResult } from './agents';
import { enumerateMainActions, type MainAction } from './actions';
import { ObservationBuilder, type CandidateSpec } from './encode';
import { determinize } from './evaluator';
import { potential, type Potential } from './potential';
import type { PromptRequest, HeadlessRoom } from './room';
import { findCard } from './cards';
import { indexAnswer, replay, restore, snapshot, toWireMessage, type Answer, type Snapshot } from './sandbox';

export interface SearchOptions {
  potential: Potential;
  /** 伏せ札の埋め直しの回数 */
  samples: number;
  /** 試す候補の上限（方策の確率の高い順。0 なら全部） */
  maxCandidates: number;
  /** 候補のあとに方策で進める手数の上限 */
  rolloutSteps: number;
  /** 元の手より点数がこれだけ高いときだけ替える */
  margin: number;
  /** 1 回の判断にかける時間の上限（ミリ秒） */
  budgetMs: number;
  /** 1 回の再生の打ち切り時間（ミリ秒） */
  timeoutMs?: number;
  /** 再生中にゲームが終わったときの点数 */
  winScore?: number;
  /** 最初の追加の選択肢で試す選択肢の上限 */
  maxBranch?: number;
  /** 続きの手番を進めるエージェント（既定は元のエージェント） */
  rollout?: Agent;
  /** ターン終了のあと、相手の手番も opponent で進めてから採点する（既定 true） */
  opponentTurn: boolean;
  /** 相手の手番を進めるエージェント（既定は同点で先頭を選ぶ貪欲） */
  opponent?: Agent;
  /** 判断ごとに上位の候補と点数をログに出す */
  verbose?: boolean;
}

export const DEFAULT_SEARCH: Omit<SearchOptions, 'potential'> = {
  samples: 2,
  maxCandidates: 0,
  rolloutSteps: 10,
  margin: 0.05,
  budgetMs: 10_000,
  opponentTurn: true,
};

export interface SearchStats {
  /** 探索した判断の数 */
  searched: number;
  /** 元のエージェントと違う手に替えた数 */
  overridden: number;
  /** 時間切れで全候補を試せなかった数 */
  truncated: number;
  /** 再生に失敗した回数 */
  failed: number;
  /** 探索にかかった合計時間（ミリ秒） */
  ms: number;
}

const sameSpec = (a: CandidateSpec, b: CandidateSpec): boolean =>
  a.kind === b.kind && a.card?.id === b.card?.id && a.card2?.id === b.card2?.id && a.optionIndex === b.optionIndex;

const idOf = (c: unknown): string | undefined =>
  typeof c === 'object' && c !== null && 'id' in c && typeof c.id === 'string' ? c.id : undefined;

/** 操作で使われたカード（正体が分かっているので埋め直さない） */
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

/**
 * 再生中の追加の選択肢への答え方。
 * - 相手のブロック：アタッカー以上の BP で止められるなら一番小さいもので止める。ライフが 2 以下なら一番弱いユニットを壁にする
 * - インターセプト：使わない
 * - それ以外：先頭から必要な数だけ
 */
export function rolloutAnswer(core: Core, req: PromptRequest, attackerId: string | undefined): Answer {
  const c = req.choices;
  if (c.type === 'intercept') return indexAnswer();
  if (c.type === 'block') {
    const attacker = attackerId ? findCard(core, attackerId) : undefined;
    const blockers = c.items.flatMap((it, i) => {
      const u = findCard(core, it.id);
      return u instanceof Unit ? [{ u, i }] : [];
    });
    if (!(attacker instanceof Unit) || blockers.length === 0) return indexAnswer();
    const stop = blockers.filter(b => b.u.currentBP >= attacker.currentBP).sort((x, y) => x.u.currentBP - y.u.currentBP)[0];
    if (stop) return indexAnswer(stop.i);
    const life = core.players.find(p => p.id === req.playerId)?.life.current ?? 99;
    if (life <= 2) {
      const wall = [...blockers].sort((x, y) => x.u.currentBP - y.u.currentBP)[0];
      if (wall) return indexAnswer(wall.i);
    }
    return indexAnswer();
  }
  const n = c.type === 'card' ? Math.min(c.count, c.items.length) : 1;
  return indexAnswer(...Array.from({ length: n }, (_, i) => i));
}

/** 最初の追加の選択肢で試す答え（1 枚だけ選ぶもの） */
function alternatives(c: PromptRequest['choices'], maxBranch: number): Answer[] | undefined {
  if (c.type === 'card' && c.count > 1) return undefined;
  const alts = c.items.slice(0, maxBranch).map((_, i) => indexAnswer(i));
  if (c.type === 'intercept' || c.type === 'block' || ('isCancelable' in c && c.isCancelable === true)) alts.push(indexAnswer());
  return alts.length > 1 ? alts : undefined;
}

const attackerOf = (spec: CandidateSpec): string | undefined => (spec.kind === 'attack' ? spec.card?.id : undefined);

/**
 * メインの操作を、合法手の全探索で選び直すエージェント。メイン以外の判断は元のエージェントのまま。
 */
export class SearchAgent implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly wantsDiscard?: boolean;
  readonly stats: SearchStats = { searched: 0, overridden: 0, truncated: 0, failed: 0, ms: 0 };
  private seed = 1;
  private opts: SearchOptions;

  constructor(
    private base: Agent,
    opts: Partial<SearchOptions> & { potential: Potential }
  ) {
    this.name = `${base.name}+search`;
    this.record = base.record;
    this.wantsDiscard = base.wantsDiscard;
    this.opts = { ...DEFAULT_SEARCH, ...opts };
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const baseRes = await this.base.decide(req);
    if (req.ctx !== 'main' || req.specs.length < 2) return baseRes;
    const player = req.core.players.find(p => p.id === req.playerId);
    if (!player) return baseRes;
    const actions = enumerateMainActions(req.core, player, { discard: this.wantsDiscard === true });
    const matched = req.specs.map(spec => actions.find(a => sameSpec(a.spec, spec)));

    // 試す順：元の手 → 方策の確率の高い順（確率がなければ並び順）
    const order = req.specs.map((_, i) => i);
    const probs = baseRes.probs;
    if (probs) order.sort((a, b) => (probs[b] ?? 0) - (probs[a] ?? 0));
    const rest = order.filter(i => i !== baseRes.index && matched[i] !== undefined);
    const limit = this.opts.maxCandidates > 0 ? this.opts.maxCandidates - 1 : rest.length;
    const tried = [baseRes.index, ...rest.slice(0, limit)];
    if (matched[baseRes.index] === undefined) return baseRes;

    const t0 = performance.now();
    const seed = this.seed++ * 104729;
    const snap = snapshot(req.core);
    const keep = idsIn(tried.flatMap(i => {
      const m = matched[i];
      return m ? [toWireMessage(m.message)] : [];
    }));
    const sums = new Map<number, number>();
    const counts = new Map<number, number>();
    let truncated = false;
    const savedRandom = Math.random;
    try {
      outer: for (let s = 0; s < this.opts.samples; s++) {
        const det = determinize(snap, req.playerId, mulberry32(seed + s * 7919), keep);
        for (const i of tried) {
          if (performance.now() - t0 > this.opts.budgetMs && (counts.get(baseRes.index) ?? 0) > 0) {
            truncated = true;
            break outer;
          }
          const action = matched[i];
          if (!action) continue;
          const score = await this.scoreCandidate(det, action, req, seed + s * 7919 + 1);
          if (score === undefined) {
            this.stats.failed++;
            continue;
          }
          sums.set(i, (sums.get(i) ?? 0) + score);
          counts.set(i, (counts.get(i) ?? 0) + 1);
        }
      }
    } finally {
      Math.random = savedRandom;
    }
    const ms = performance.now() - t0;
    this.stats.ms += ms;
    this.stats.searched++;
    if (truncated) this.stats.truncated++;

    // 全標本で試せた候補だけを比べる（時間切れで標本数が違うものは混ぜない）
    const full = Math.max(0, ...counts.values());
    const scored = [...sums.entries()]
      .filter(([i]) => (counts.get(i) ?? 0) === full)
      .map(([i, sum]) => ({ i, score: sum / full }))
      .sort((a, b) => b.score - a.score);
    const baseScore = scored.find(x => x.i === baseRes.index)?.score;
    const best = scored[0];
    let index = baseRes.index;
    if (best && baseScore !== undefined && best.i !== baseRes.index && best.score - baseScore > this.opts.margin) {
      index = best.i;
      this.stats.overridden++;
    }
    const label = (i: number): string => {
      const s = req.specs[i];
      return s ? [s.kind, s.card ? s.card.catalog.name : ''].filter(Boolean).join(' ') : '?';
    };
    const fmt = (x: number): string => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
    const top = scored.slice(0, 3).map(x => `${label(x.i)} ${fmt(x.score)}`).join(' / ');
    const head = `探索 ${scored.length}/${req.specs.length} 手 × ${full} 標本 ${(ms / 1000).toFixed(1)}s${truncated ? '（時間切れ）' : ''}`;
    const note =
      index !== baseRes.index && baseScore !== undefined
        ? `${head}: 方策の ${label(baseRes.index)}（${fmt(baseScore)}）から変更。上位 ${top}`
        : `${head}: 方策の手のまま。上位 ${top}`;
    if (this.opts.verbose) log(`  [search] ${note}`);
    return { ...baseRes, index, note: baseRes.note ? `${baseRes.note} / ${note}` : note };
  }

  /** 候補を試して採点する。最初の追加の選択肢は全通り試す */
  private async scoreCandidate(det: Snapshot, action: MainAction, req: DecisionRequest, seed: number): Promise<number | undefined> {
    const first = await this.line(det, action, req, seed, []);
    if (!first) return undefined;
    const branch = first.prompts.find(p => p.playerId === req.playerId || p.choices.type === 'block' || p.choices.type === 'intercept');
    const alts = branch ? alternatives(branch.choices, this.opts.maxBranch ?? 6) : undefined;
    if (!branch || !alts) return first.score;
    const mine = branch.playerId === req.playerId;
    const prefix = first.prompts.slice(0, first.prompts.indexOf(branch)).map(p => p.answer);
    let best = first.score;
    for (const alt of alts) {
      if (JSON.stringify(alt.index) === JSON.stringify(branch.answer.index) && alt.ids.length === 0) continue;
      const r = await this.line(det, action, req, seed, [...prefix, alt]);
      if (!r) continue;
      best = mine ? Math.max(best, r.score) : Math.min(best, r.score);
    }
    return best;
  }

  /**
   * 復元した盤面で候補を打ち、残りの手番を rollout のエージェントで進めて、ターン終了の時点の盤面を採点する。
   * answers は候補の操作で出た選択肢への答え（足りない分は rolloutAnswer）
   */
  private async line(
    det: Snapshot,
    action: MainAction,
    req: DecisionRequest,
    seed: number,
    answers: Answer[]
  ): Promise<{ score: number; prompts: { playerId: string; choices: PromptRequest['choices']; answer: Answer }[] } | undefined> {
    Math.random = mulberry32(seed);
    const room = restore(det);
    const winScore = this.opts.winScore ?? 20;
    const pid = req.playerId;
    const scoreNow = (r: { ended: boolean; winnerId?: string }): number =>
      r.ended ? (r.winnerId === pid ? winScore : -winScore) : potential(this.opts.potential, room.core, pid);
    if (action.spec.kind === 'turnEnd' && !this.opts.opponentTurn) return { score: scoreNow({ ended: false }), prompts: [] };

    const play = (message: Message, attacker: string | undefined, given: readonly Answer[]) =>
      replay(room, [toWireMessage(message)], given, {
        timeoutMs: this.opts.timeoutMs ?? 3000,
        onExtraPrompt: (p: PromptRequest, rm: HeadlessRoom) => rolloutAnswer(rm.core, p, attacker),
      });
    if (action.spec.kind === 'turnEnd') {
      const r = await this.playTurn(room, pid, this.base, req, seed + 1, 0, true);
      if (r.ended) return { score: scoreNow(r), prompts: [] };
      const opp = req.core.players.find(p => p.id !== pid)?.id;
      if (opp) {
        const ro = await this.playTurn(room, opp, this.opts.opponent ?? new GreedyAgent(true), req, seed + 101, 30, false);
        if (ro.ended) return { score: scoreNow(ro), prompts: [] };
      }
      return { score: scoreNow({ ended: false }), prompts: [] };
    }
    const r0 = await play(action.message, attackerOf(action.spec), answers);
    if (!r0.ok) return undefined;
    const prompts = r0.prompts.map(p => ({ playerId: p.playerId, choices: p.choices, answer: p.answer }));
    if (r0.ended) return { score: scoreNow(r0), prompts };

    const mine = await this.playTurn(room, pid, this.opts.rollout ?? this.base, req, seed + 1, this.opts.rolloutSteps, true);
    if (mine.ended) return { score: scoreNow(mine), prompts };
    if (this.opts.opponentTurn && !mine.stopped) {
      const opp = req.core.players.find(p => p.id !== pid)?.id;
      if (opp) {
        const r = await this.playTurn(room, opp, this.opts.opponent ?? new GreedyAgent(true), req, seed + 101, 30, false);
        if (r.ended) return { score: scoreNow(r), prompts };
      }
    }
    return { score: scoreNow({ ended: false }), prompts };
  }

  /**
   * room の手番のプレイヤー who の手番を agent で最大 steps 手まで進める。
   * endTurn なら最後にターン終了を送る（steps を使い切った場合も）。
   * stopped は再生の失敗などで手番の途中で止まったこと（ターン終了は送っていない）
   */
  private async playTurn(
    room: HeadlessRoom,
    who: string,
    agent: Agent,
    req: DecisionRequest,
    seed: number,
    steps: number,
    endTurn: boolean
  ): Promise<{ ended: boolean; winnerId?: string; stopped: boolean }> {
    const play = (message: Message, attacker: string | undefined) =>
      replay(room, [toWireMessage(message)], [], {
        timeoutMs: this.opts.timeoutMs ?? 3000,
        onExtraPrompt: (p: PromptRequest, rm: HeadlessRoom) => rolloutAnswer(rm.core, p, attacker),
      });
    const isTurnOf = (): boolean => room.core.turn > 0 && room.core.getTurnPlayer().id === who;
    for (let step = 0; step <= steps; step++) {
      if (!isTurnOf()) return { ended: false, stopped: false };
      const core = room.core;
      const me = core.players.find(p => p.id === who);
      if (!me) return { ended: false, stopped: true };
      const acts = enumerateMainActions(core, me);
      const specs = acts.map(a => a.spec);
      let next = acts.find(a => a.spec.kind === 'turnEnd');
      if (step < steps && acts.length > 1) {
        const obs = new ObservationBuilder(core, me, who === req.playerId ? req.knowledge : undefined).build('main', specs);
        const res = await agent.decide({ ...req, playerId: who, ctx: 'main', obs, n: specs.length, kinds: specs.map(s => s.kind), specs, core, prompt: {} });
        next = acts[Math.min(Math.max(res.index, 0), acts.length - 1)];
      }
      if (process.env.SEARCH_DEBUG) log(`      [step ${who}] ${next?.spec.kind} ${next?.spec.card?.catalog.name ?? ''}`);
      if (!next) return { ended: false, stopped: true };
      if (next.spec.kind === 'turnEnd' && !endTurn) return { ended: false, stopped: false };
      Math.random = mulberry32(seed + step);
      const r = await play(next.message, attackerOf(next.spec));
      if (!r.ok) return { ended: false, stopped: true };
      if (r.ended) return { ended: true, winnerId: r.winnerId, stopped: false };
      if (next.spec.kind === 'turnEnd') return { ended: false, stopped: false };
    }
    return { ended: false, stopped: false };
  }
}

/**
 * 有利さの式の係数がないときの既定の式（ライフ差を中心に、盤面の強さ・手札を少し足す）。
 * fit_potential.py で当てはめた係数（ml/runs/potential/coef.json）があればそちらを使うこと。
 */
export function fallbackPotential(features: readonly string[]): Potential {
  const w: Record<string, number> = {
    life: 0.5,
    life_x_round: 0.3,
    units: 0.25,
    dominant: 0.3,
    dominant_lv2: 0.15,
    dominant_active: 0.1,
    hand: 0.08,
    trigger: 0.08,
    joker: 0.05,
    cpmax: 0.1,
  };
  return { features: [...features], w: features.map(f => w[f] ?? 0), b: 0 };
}
