/**
 * 読みのエージェント：元のエージェント（ルーチン）のメインの判断を、候補ごとに試合の最後まで打って選び直す。
 *
 * - 今の盤面を保存し、伏せ札（相手の手札・デッキ・伏せトリガー、自分のデッキの並び）を samples 通り埋め直す
 * - 埋め直した盤面ごとに、候補の手を 1 つ打ってから、両者ともルーチンで最後まで打つ（打ち切り試合）
 * - 同じ埋め直しと同じエンジンのシードを全候補に使う（共通の乱数）。運の差は候補どうしで打ち消し合い、手の差だけが残る
 * - 点数は勝ち 1・負け 0 に、試合終了時のライフの差を少し足したもの（負け続ける相手でも、惜しい負けを区別する）
 * - 元の手より margin 以上良い候補があるときだけ替える
 *
 * 伏せ札は埋め直すので、実際の試合の山札や相手の手札は見ない（カンニングしない）。
 * 相手の打ち方は rollout.opp のエージェントで近似する（相手のルーチンを渡せば、その相手への読みになる）。
 */
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { CandidateSpec } from './encode';
import { mulberry32 } from './env';
import { determinize, sameSpec } from './evaluator';
import { LEARNING_MAX_ACTIONS_PER_TURN, resumeGame, type GameRecord } from './game';
import type { Core } from '@/package/core/index';
import { restore, snapshot } from './sandbox';
import { drawCount, installDrawCounter } from './draw-counter';

export interface SearchOptions {
  /** 比べる候補の数（元の手を含む） */
  candidates: number;
  /** 伏せ札の埋め直しの回数（候補ごとの打ち切り試合の数） */
  samples: number;
  /** メインの判断を読む確率（読みの量の調整。1 ならすべて） */
  prob: number;
  /** 1 試合で読む判断の数の上限（長い試合が 1 つだけ遅れて、手本集めのラウンドを止めないように）。未指定なら無制限 */
  budget?: number;
  /** 元の手を替えるのに必要な点数の差 */
  margin: number;
  /**
   * 指定すると、点数の差が埋め直しのぶれに比べて十分大きいときだけ替える：埋め直しごとの「候補 − 元の手」の差
   * （共通の乱数なので対になる）の平均が、その標準誤差の minZ 倍以上あること。読みが長くてぶれが大きいときに、
   * たまたま良く見えた手に替えるのを防ぐ。未指定なら margin だけで決める
   */
  minZ?: number;
  /** 打ち切り試合の自分・相手のエージェントを作る（試合ごとに新しく作る） */
  rollout: { self: () => Agent; opp: () => Agent };
  /**
   * 打ち切り試合を何ターン先で止めるか（未指定なら試合の最後まで）。止めた盤面は、ライフの差から
   * 0.5 ± 0.06×差（0.05〜0.95）で点をつける
   */
  horizon?: number;
  /** 打ち切り試合の打ち切り時間（ミリ秒、実時間） */
  stallTimeoutMs?: number;
  /**
   * 何を最大にするか。win（既定）: 勝ち負けとライフの差。draw: 打ち切り試合の中で自分が引いた枚数から、
   * 手札の上限などで引けなかった回数 × capPenalty を引いたもの（1 人回しでドローの手順を磨く）。
   * draw では horizon の既定は 1（このターンの終わりまで）
   */
  objective?: 'win' | 'draw';
  /** objective が draw のとき、引けなかった 1 回あたりの減点（既定 1） */
  capPenalty?: number;
  /** objective が draw のとき、この手番数（両者合わせたターン数）を過ぎたら読まない（序盤だけ引く量を伸ばす） */
  drawUntilTurn?: number;
  /** objective が draw のとき、自分のライフがこれ未満なら読まない（攻められているときはテンポを優先） */
  drawMinLife?: number;
  /**
   * 打ち切り試合の点のつけ方を差し替える（objective より優先）。undefined を返すとその試合は数えない。
   * horizon の既定は 1（このターンの終わりまで）
   */
  scorer?: (core: Core, me: string, rec: GameRecord) => number | undefined;
}

export interface SearchStats {
  /** メインの判断の数 */
  decisions: number;
  /** 読んだ判断の数 */
  searched: number;
  /** 元の手から替えた数 */
  overridden: number;
  /** 打ち切り試合の数・失敗した数 */
  rollouts: number;
  failed: number;
  ms: number;
}

/** 最初のメインの判断だけ、決められた手を打つエージェント（打ち切り試合の自分の側） */
class ForcedFirst implements Agent {
  readonly name: string;
  readonly record = false;
  readonly wantsDiscard?: boolean;
  private forced: CandidateSpec | undefined;

  constructor(
    private base: Agent,
    forced: CandidateSpec
  ) {
    this.name = base.name;
    this.wantsDiscard = base.wantsDiscard;
    this.forced = forced;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const f = this.forced;
    if (f && req.ctx === 'main') {
      this.forced = undefined;
      const i = req.specs.findIndex(s => sameSpec(s, f));
      if (i < 0) throw new Error(`forced candidate not found: ${f.kind}`);
      return { index: i };
    }
    return this.base.decide(req);
  }
}

/** 元の手のほかに比べる候補を選ぶ：ターン終了を優先し、残りは種類ごとに 1 つずつ順に（乱数で） */
function pickCandidates(specs: readonly CandidateSpec[], baseIndex: number, k: number, rng: () => number): number[] {
  const out = [baseIndex];
  const rest = specs.flatMap((s, i) => (i === baseIndex || s.kind === 'discard' ? [] : [i]));
  const end = rest.find(i => specs[i]?.kind === 'turnEnd');
  if (end !== undefined && out.length < k) out.push(end);
  const byKind = new Map<string, number[]>();
  for (const i of rest) {
    if (i === end) continue;
    const kind = specs[i]?.kind ?? '';
    const list = byKind.get(kind) ?? [];
    list.push(i);
    byKind.set(kind, list);
  }
  const groups = [...byKind.values()].map(list => {
    for (let j = list.length - 1; j > 0; j--) {
      const r = Math.floor(rng() * (j + 1));
      const a = list[j];
      const b = list[r];
      if (a === undefined || b === undefined) continue;
      list[j] = b;
      list[r] = a;
    }
    return list;
  });
  while (out.length < k && groups.some(g => g.length)) {
    for (const g of groups) {
      const i = g.shift();
      if (i !== undefined && out.length < k) out.push(i);
    }
  }
  return out;
}

/** 埋め直しごとの「候補 j − 元の手（列 0）」の差の平均を、その標準誤差で割ったもの（差がすべて同じなら ±Infinity） */
function pairedZ(perSample: readonly (readonly (number | undefined)[])[], j: number): number {
  const d = perSample.flatMap(row => {
    const a = row[j];
    const b = row[0];
    return a === undefined || b === undefined ? [] : [a - b];
  });
  if (d.length < 2) return -Infinity;
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  const variance = d.reduce((s, v) => s + (v - mean) ** 2, 0) / (d.length - 1);
  if (variance === 0) return mean > 0 ? Infinity : mean < 0 ? -Infinity : 0;
  return mean / Math.sqrt(variance / d.length);
}

export class SearchAgent implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly wantsAux?: boolean;
  readonly wantsDiscard?: boolean;
  readonly stats: SearchStats = { decisions: 0, searched: 0, overridden: 0, rollouts: 0, failed: 0, ms: 0 };
  private counter = 0;
  private rng: () => number;

  constructor(
    private base: Agent,
    private opts: SearchOptions,
    seed: number = 1
  ) {
    this.name = `${base.name}+search`;
    this.record = base.record;
    this.wantsAux = base.wantsAux;
    this.wantsDiscard = base.wantsDiscard;
    this.rng = mulberry32(seed);
    if (opts.objective === 'draw') installDrawCounter();
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const baseRes = await this.base.decide(req);
    if (req.ctx !== 'main') return baseRes;
    this.stats.decisions++;
    if (req.specs.length < 2 || this.rng() >= this.opts.prob) return baseRes;
    if (this.opts.budget !== undefined && this.stats.searched >= this.opts.budget) return baseRes;
    if (this.opts.objective === 'draw') {
      if (this.opts.drawUntilTurn !== undefined && req.core.turn > this.opts.drawUntilTurn) return baseRes;
      const me = req.core.players.find(p => p.id === req.playerId);
      if (this.opts.drawMinLife !== undefined && (me?.life.current ?? 0) < this.opts.drawMinLife) return baseRes;
    }
    const t0 = performance.now();
    const cands = pickCandidates(req.specs, baseRes.index, this.opts.candidates, this.rng);
    if (cands.length < 2) return baseRes;
    const { scores, perSample } = await this.evaluate(req, cands);
    this.stats.ms += performance.now() - t0;
    this.stats.searched++;
    const baseScore = scores[0] ?? 0;
    let best = 0;
    scores.forEach((s, j) => {
      if (s > (scores[best] ?? -Infinity)) best = j;
    });
    const pick = cands[best];
    if (pick === undefined || pick === baseRes.index || (scores[best] ?? 0) - baseScore < this.opts.margin) return baseRes;
    if (this.opts.minZ !== undefined && pairedZ(perSample, best) < this.opts.minZ) return baseRes;
    this.stats.overridden++;
    const spec = req.specs[pick];
    const baseSpec = req.specs[baseRes.index];
    const note = `［読み: ${baseSpec?.kind ?? '?'}→${spec?.kind ?? '?'} ${baseScore.toFixed(2)}→${(scores[best] ?? 0).toFixed(2)}］`;
    return { index: pick, note: `${baseRes.note ?? ''}${note}` };
  }

  /** 候補ごとの平均点と、埋め直しごとの点（同じ埋め直し・同じシードを全候補に使う） */
  private async evaluate(
    req: DecisionRequest,
    cands: readonly number[]
  ): Promise<{ scores: number[]; perSample: (number | undefined)[][] }> {
    const snap = snapshot(req.core);
    const me = req.playerId;
    const sums = cands.map(() => 0);
    const counts = cands.map(() => 0);
    const id = this.counter++;
    const perSample: (number | undefined)[][] = [];
    for (let s = 0; s < this.opts.samples; s++) {
      const row: (number | undefined)[] = cands.map(() => undefined);
      perSample.push(row);
      const det = determinize(snap, me, mulberry32(Math.floor(this.rng() * 2 ** 31)), new Set());
      const seed = `search-${this.name}-${id}-${s}-${Math.floor(this.rng() * 2 ** 31)}`;
      for (let j = 0; j < cands.length; j++) {
        const spec = req.specs[cands[j] ?? -1];
        if (!spec) continue;
        const score = await this.rollout(det, seed, me, spec);
        row[j] = score;
        if (score === undefined) continue;
        sums[j] = (sums[j] ?? 0) + score;
        counts[j] = (counts[j] ?? 0) + 1;
      }
    }
    const scores = sums.map((v, j) => ((counts[j] ?? 0) > 0 ? v / (counts[j] ?? 1) : -Infinity));
    return { scores, perSample };
  }

  private async rollout(
    det: ReturnType<typeof snapshot>,
    seed: string,
    me: string,
    spec: CandidateSpec
  ): Promise<number | undefined> {
    this.stats.rollouts++;
    const room = restore(det, seed);
    const core = room.core;
    const self = new ForcedFirst(this.opts.rollout.self(), spec);
    const opp = this.opts.rollout.opp();
    const agents: [Agent, Agent] = me === 'p0' ? [self, opp] : [opp, self];
    const draw = this.opts.objective === 'draw';
    const h = this.opts.horizon ?? (draw || this.opts.scorer ? 1 : undefined);
    const rec = await resumeGame(room, agents, {
      maxActionsPerTurn: LEARNING_MAX_ACTIONS_PER_TURN,
      stallTimeoutMs: this.opts.stallTimeoutMs ?? 20_000,
      stopAtTurn: h === undefined ? undefined : core.turn + h,
      // 打ち切り試合のエージェントは観測を読まないルーチンなので、観測は読まれたときだけ作る
      observe: false,
    });
    const mine = core.players.find(p => p.id === me);
    if (this.opts.scorer) {
      const v = rec.reason === 'error' ? undefined : this.opts.scorer(core, me, rec);
      if (v === undefined) this.stats.failed++;
      return v;
    }
    if (draw) {
      if (rec.reason === 'error' || !mine) {
        this.stats.failed++;
        return undefined;
      }
      const c = drawCount(mine);
      return c.draws - (this.opts.capPenalty ?? 1) * c.capped;
    }
    const theirs = core.players.find(p => p.id !== me);
    const lifeDiff = (mine?.life.current ?? 0) - (theirs?.life.current ?? 0);
    if (rec.reason === 'horizon') return Math.min(0.95, Math.max(0.05, 0.5 + 0.06 * lifeDiff));
    if (rec.reason === 'error' || rec.winner === null) {
      this.stats.failed++;
      return undefined;
    }
    const won = rec.winner === (me === 'p0' ? 0 : 1);
    return (won ? 1 : 0) + 0.02 * lifeDiff;
  }
}
