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
import { handOutlook } from './hand-outlook';
import { mulberry32 } from './env';
import { determinize, sameSpec } from './evaluator';
import { LEARNING_MAX_ACTIONS_PER_TURN, resumeGame, type GameRecord } from './game';
import type { Unit } from '@/package/core/class/card';
import type { Player } from '@/package/core/class/Player';
import { canAttackNow, canBlock } from './routine-common';
import type { Core } from '@/package/core/index';
import { restore, snapshot } from './sandbox';
import { drawCount, installDrawCounter } from './draw-counter';

export interface SearchOptions {
  deployment?: boolean;
  probeReply?: boolean;
  lethalProbe?: boolean;
  combatOnly?: boolean;
  /** 決着が見える局面に予算を残す。 */
  finishOnly?: boolean;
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
  /** 打ち切り時の評価にみなしライフ差を半分含める。 */
  projectedLife?: boolean;
  handSafety?: boolean;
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

/** 教師用の短い読み。相手の返しまで見て、差が安定した時だけ変更する。 */
export const shortSearch = {
  candidates: 5, samples: 3, horizon: 2, prob: 0.35, margin: 0.06, minZ: 1, budget: 6,
};

export const projectedSearch = { ...shortSearch, projectedLife: true };
export const handSearch = { ...projectedSearch, handSafety: true };

// 攻撃順と攻撃の見送りを、相手の返しまで同じ配置で比較する。
export const combatSearch = {
  combatOnly: true, candidates: 6, samples: 2, horizon: 2, prob: 1, margin: 0.05, budget: 6,
};

export const deploymentSearch = {
  ...combatSearch, combatOnly: false, deployment: true, candidates: 5, budget: 8,
};
export const replySearch = { ...deploymentSearch, probeReply: true };

function deploymentMove(s: CandidateSpec): boolean {
  return s.kind === 'drive' || s.kind === 'evolve' || s.kind === 'boot' ||
    s.kind === 'joker' || s.kind === 'override' || s.kind === 'triggerSet';
}

// 相手の返しを受けた後、次に通せる打点と場に残った戦力を加味する実験用評価。
export const boardCombatSearch = {
  ...combatSearch,
  scorer(core: Core, me: string, rec: GameRecord) {
    if (rec.reason !== 'horizon') {
      return rec.winner === null ? undefined : Number(rec.winner === (me === 'p0' ? 0 : 1));
    }
    const mine = core.players.find(p => p.id === me);
    if (!mine) return undefined;
    const opp = mine.opponent;
    const strength = (p: Player) => p.field.reduce((sum, u) =>
      sum + (u.hasKeyword('攻撃禁止') && u.hasKeyword('防御禁止') ? 0 : 0.25 + Math.min(10000, u.currentBP) / 20000), 0);
    const hits = opp.life.current - projectedLife(opp, mine);
    const diff = mine.life.current - opp.life.current + 0.5 * hits + strength(mine) - strength(opp);
    return Math.min(0.95, Math.max(0.05, 0.5 + 0.06 * diff));
  },
};

/** battle.ts と同じ防御候補を攻撃ごとに求める。勝てる壁は何度でも防御可能。 */
function canStop(attacker: Unit, walls: Unit[]): boolean {
  const eligible = attacker.hasKeyword('次元干渉') ? walls.filter(wall =>
    !attacker.delta.some(({ effect, condition }) =>
      effect.type === 'keyword' && effect.name === '次元干渉' &&
      (condition ? condition(attacker, wall) : effect.cost <= wall.catalog.cost))) : walls;
  const forced = eligible.filter(wall => wall.hasKeyword('強制防御'));
  return (forced.length ? forced : eligible).some(wall => wall.currentBP >= attacker.currentBP);
}

type LifeBoard = Pick<Player, 'field' | 'life'>;

/** 現在の行動権で双方が独立に攻撃すると仮定し、通る攻撃1回につき1点を差し引く。 */
export function projectedLife(defender: LifeBoard, attacker: LifeBoard): number {
  const walls = defender.field.filter(canBlock);
  const hits = attacker.field.filter(u => canAttackNow(u) && !canStop(u, walls)).length;
  return Math.max(0, defender.life.current - hits);
}

export function blendedLifeDiff(mine: LifeBoard, theirs: LifeBoard): number {
  const actual = mine.life.current - theirs.life.current;
  return (actual + projectedLife(mine, theirs) - projectedLife(theirs, mine)) / 2;
}

/** 試行した全配置でこのターンの勝ちを拾えた場合だけ、元の手から変更する。 */
export const teacherSearch = {
  candidates: 7, samples: 3, horizon: 1, prob: 1, margin: 1, budget: 12,
  finishOnly: true,
  scorer: (_core: Core, me: string, rec: GameRecord) =>
    rec.reason === 'horizon' ? 0 : rec.winner === null ? undefined : Number(rec.winner === (me === 'p0' ? 0 : 1)),
};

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
  readonly wantsDiscard?: boolean | 'valuable';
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
function pickCandidates(specs: readonly CandidateSpec[], baseIndex: number, k: number, rng: () => number, allows?: DecisionResult['searchAllows']): number[] {
  const out = [baseIndex];
  const rest = specs.flatMap((s, i) => (i === baseIndex || s.kind === 'discard' || (allows && !allows(s)) ? [] : [i]));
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
  readonly wantsDiscard?: boolean | 'valuable';
  readonly stats: SearchStats = { decisions: 0, searched: 0, overridden: 0, rollouts: 0, failed: 0, ms: 0 };
  readonly replies = { searched: 0, rollouts: 0, changed: 0, failed: 0, won: 0 };
  private deployments = 0;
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
    if (this.opts.finishOnly) {
      const me = req.core.players.find(p => p.id === req.playerId);
      if (!me || me.opponent.life.current > Math.max(3, me.field.length + 1)) return baseRes;
    }
    if (this.opts.objective === 'draw') {
      if (this.opts.drawUntilTurn !== undefined && req.core.turn > this.opts.drawUntilTurn) return baseRes;
      const me = req.core.players.find(p => p.id === req.playerId);
      if (this.opts.drawMinLife !== undefined && (me?.life.current ?? 0) < this.opts.drawMinLife) return baseRes;
    }
    const t0 = performance.now();
    const combat = (s: CandidateSpec) => s.kind === 'attack' || s.kind === 'turnEnd';
    const base = req.specs[baseRes.index];
    if (!base) return baseRes;
    const deploying = this.opts.deployment && !combat(base);
    if (this.opts.deployment) {
      const me = req.core.players.find(p => p.id === req.playerId);
      if (!me || (!me.field.length && !me.opponent.field.length)) return baseRes;
      if (this.stats.searched >= 5 && me.life.current > Math.max(3, me.opponent.field.length + 1)) return baseRes;
      // 序盤のセットだけで予算を使い切らない。通常の展開と戦闘の両方に枠を残す。
      if (deploying && (!deploymentMove(base) || this.deployments >= 4)) return baseRes;
      if (!deploying && this.stats.searched - this.deployments >= 4) return baseRes;
    }
    if (this.opts.combatOnly && (!base || !combat(base))) return baseRes;
    const allows = (s: CandidateSpec) => {
      if (baseRes.searchAllows && !baseRes.searchAllows(s)) return false;
      if (this.opts.combatOnly) return combat(s);
      if (this.opts.lethalProbe) return s.kind === 'attack' || deploymentMove(s) || s.kind === 'withdraw';
      if (this.opts.deployment) return combat(s) || deploymentMove(s);
      return true;
    };
    const cands = pickCandidates(req.specs, baseRes.index, this.opts.candidates, this.rng, allows);
    if (cands.length < 2) return baseRes;
    const { scores, perSample } = await this.evaluate(req, cands);
    this.stats.ms += performance.now() - t0;
    this.stats.searched++;
    if (deploying) this.deployments++;
    const baseScore = scores[0] ?? 0;
    if (!Number.isFinite(baseScore)) return baseRes;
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
    return { index: pick, note };
  }

  /** 候補ごとの平均点と、埋め直しごとの点（同じ埋め直し・同じシードを全候補に使う） */
  private async evaluate(
    req: DecisionRequest,
    cands: readonly number[]
  ): Promise<{ scores: number[]; perSample: (number | undefined)[][] }> {
    const snap = snapshot(req.core);
    const me = req.playerId;
    // 判明した手札・伏せ札を保持する。山札の並びは既知のカードも含めて混ぜる。
    const opponent = req.core.players.find(p => p.id !== me);
    const keep = new Set(opponent ? [...opponent.hand, ...opponent.trigger]
      .filter(card => req.knowledge.isKnown(me, card)).map(card => card.id) : []);
    const sums = cands.map(() => 0);
    const counts = cands.map(() => 0);
    const id = this.counter++;
    const perSample: (number | undefined)[][] = [];
    const finish = this.opts.scorer === teacherSearch.scorer && this.opts.margin === 1;
    for (let s = 0; s < this.opts.samples; s++) {
      const row: (number | undefined)[] = cands.map(() => undefined);
      perSample.push(row);
      const det = determinize(snap, me, mulberry32(Math.floor(this.rng() * 2 ** 31)), keep);
      const seed = `search-${this.name}-${id}-${s}-${Math.floor(this.rng() * 2 ** 31)}`;
      for (let j = 0; j < cands.length; j++) {
        // 勝ち切れなかった代替手は以後の配置で勝っても全勝にはならない。
        if (finish && j > 0 && sums[j] !== s) continue;
        const spec = req.specs[cands[j] ?? -1];
        if (!spec) continue;
        const score = await this.rollout(det, seed, me, spec);
        row[j] = score;
        if (finish && j === 0 && score !== 0) break;
        if (score === undefined) continue;
        sums[j] = (sums[j] ?? 0) + score;
        counts[j] = (counts[j] ?? 0) + 1;
      }
      if (finish && (row[0] !== 0 || !row.slice(1).includes(1))) break;
    }
    const scores = sums.map((v, j) => (counts[j] === this.opts.samples && this.opts.samples > 0 ? v / this.opts.samples : -Infinity));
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
    const opponent = this.opts.rollout.opp();
    // 返す側から見える情報で再サンプルする。内側は通常ルーチンで打ち切り、再帰させない。
    const probe = this.opts.probeReply ? new SearchAgent(opponent, {
      ...teacherSearch, lethalProbe: true, candidates: 5, samples: 1, budget: 2,
      rollout: { self: this.opts.rollout.opp, opp: this.opts.rollout.self },
    }, Bun.hash.crc32(seed)) : undefined;
    const opp = probe ?? opponent;
    const agents: [Agent, Agent] = me === 'p0' ? [self, opp] : [opp, self];
    const draw = this.opts.objective === 'draw';
    const h = this.opts.horizon ?? (draw || this.opts.scorer ? 1 : undefined);
    const handoff = core.turn + 1;
    let handValue = 0;
    const rec = await resumeGame(room, agents, {
      onTurnChange: this.opts.handSafety ? state => {
        if (state.turn !== handoff) return;
        const player = state.players.find(p => p.id === me);
        if (player) handValue = handOutlook(state, player).value;
      } : undefined,
      maxActionsPerTurn: LEARNING_MAX_ACTIONS_PER_TURN,
      stallTimeoutMs: this.opts.stallTimeoutMs ?? 20_000,
      stopAtTurn: h === undefined ? undefined : core.turn + h,
      // 打ち切り試合のエージェントは観測を読まないルーチンなので、観測は読まれたときだけ作る
      observe: false,
    });
    const mine = core.players.find(p => p.id === me);
    if (probe) {
      this.replies.searched += probe.stats.searched;
      this.replies.rollouts += probe.stats.rollouts;
      this.replies.changed += probe.stats.overridden;
      this.replies.failed += probe.stats.failed;
      if (probe.stats.overridden && rec.winner === (me === 'p0' ? 1 : 0)) this.replies.won++;
    }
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
    if (rec.reason === 'horizon') {
      const diff = this.opts.projectedLife && mine && theirs ? blendedLifeDiff(mine, theirs) : lifeDiff;
      return Math.min(0.95, Math.max(0.05, 0.5 + 0.06 * (diff + handValue)));
    }
    if (rec.reason === 'error' || rec.winner === null) {
      this.stats.failed++;
      return undefined;
    }
    const won = rec.winner === (me === 'p0' ? 0 : 1);
    return (won ? 1 : 0) + 0.02 * lifeDiff;
  }
}
