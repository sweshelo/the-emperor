/**
 * ワンターンキルアーク（named.jsonl の otk-arc、通称ソリティア）のルーチン：先攻 1 ターン目にデッキを何周もさせ、
 * ジョーカーゲージを溜めてアブソリュート・アーク（場 5 体・手札 7 枚・CP7・ゲージ特大）で勝つ。
 *
 * 守ること（ガードレール。読みの候補からも外す: otkGuard）
 * - 強欲の代償どうしはオーバーライドしない（使える回数が減る）
 * - 強欲の代償（自分に 2 ダメージ）は合計 3 回まで。トリガーゾーンに置くのは、ゾーンの代償がすべて発動しても
 *   ライフが 2 以上残るときだけ（8 → 6 → 4 → 2）
 * - ルインリード（ゲージ 41% を使う）は使わない
 * - アブソリュート・アークが打てるならターンを終えない
 *
 * 打ち方の目安（rng で少し揺らす。読みの打ち切り試合で多様な続きを作るため）
 * - マリガン: 代償 2 枚と、最初に出すコスト 1 のユニットを持つまで引き直す
 * - オーバーライド（手札の同名 2 枚、カード名で判定なので 1-1-018 と SP-016 も重なる）は 1 枚引けるので先に
 * - トリガーゾーンを埋めてからユニットを出す（出た時に、ゾーンのカードがまとめて発動する）
 * - 代償を使い切るまで（ゲージが 0 に戻される）は、時の圧縮・シャーロッテの②（ゲージ +40%）を使わない
 * - 場が 5 体で、出せるユニットと発動待ちのカードがあれば、1 体撤退して出し直す
 */
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { CandidateSpec } from './encode';
import { GenericRoutineAgent, STRICT_GENERIC_PERSONALITY } from './routine-generic';
import type { Core } from '@/package/core/index';
import type { GameRecord } from './game';
import { drawCount } from './draw-counter';

const N = {
  happa: 'ハッパロイド',
  block: 'ブロックナイト',
  charlotte: '海賊王女シャーロッテ',
  jack: 'ジャック・オー・ランタン',
  oikaze: '追い風',
  garden: 'ナイトガーデン',
  encounter: '未知との遭遇',
  lightstep: 'ライトステップ',
  compress: '時の圧縮',
  surprise: 'サプライズボックス',
  ikitogo: '意気投合',
  komyo: '一筋の光明',
  daisho: '強欲の代償',
};
const ARC = 'アブソリュート・アーク';
const RUIN_LEAD = 'ルインリード';
const GREEN = 4;

const nameOf = (c: Card | undefined): string => c?.catalog.name ?? '';
const idOf = (c: Card | undefined): string => c?.catalogId ?? '';

/** ゾーンに置いた代償がすべて発動した後のライフ */
function lifeAfterZone(me: Player): number {
  return me.life.current - 2 * me.trigger.filter(c => nameOf(c) === N.daisho).length;
}

/** 代償をもう使わない（使い切った、またはこれ以上は危ない）か */
export function daishoDone(me: Player): boolean {
  return lifeAfterZone(me) - 2 < 2 && !me.trigger.some(c => nameOf(c) === N.daisho);
}

/** 次に出すユニット（手札の緑の 1 コスト）のコスト。軽減があれば 1 減る。出せるものが無ければ 1 */
function nextUnitCost(me: Player): number {
  const mit = me.trigger.some(c => c.catalog.type === 'unit' && c.catalog.color === GREEN);
  const units = me.hand.filter(c => c.catalog.type === 'unit' && c.catalog.color === GREEN);
  if (units.length === 0) return 1;
  return Math.max(0, Math.min(...units.map(c => c.catalog.cost)) - (mit ? 1 : 0));
}

/** ゾーンに 1 枚置いた後も、出せるユニット（CP で払える）が手札に残るか */
function hasDrivable(me: Player, reserve: number): boolean {
  const units = me.hand.filter(c => c.catalog.type === 'unit');
  return units.length >= reserve && units.some(c => c.catalog.cost <= me.cp.current + 1);
}

/** 守ること：この候補は打たない */
export function otkForbidden(spec: CandidateSpec, me: Player, specs: readonly CandidateSpec[]): boolean {
  if (spec.kind === 'triggerSet' && nameOf(spec.card) === N.daisho) return lifeAfterZone(me) - 2 < 2;
  if (spec.kind === 'joker' && idOf(spec.card) === RUIN_LEAD) return true;
  // 代償どうしのオーバーライドは、使える代償を 1 回ぶん失う（使い切った後は、手札の代償は死に札なので 1 枚引ける分だけ得）
  if (spec.kind === 'override' && nameOf(spec.card) === N.daisho) return !daishoDone(me);
  if (spec.kind === 'turnEnd') return specs.some(s => s.kind === 'joker' && idOf(s.card) === ARC);
  return false;
}

/** 守ることを、どのエージェントにも被せる（読みの候補からも外れる） */
export class OtkGuard implements Agent {
  readonly name: string;
  readonly record = false;
  readonly wantsDiscard?: boolean | 'valuable';

  constructor(private base: Agent) {
    this.name = base.name;
    this.wantsDiscard = base.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me || req.ctx !== 'main') return this.base.decide(req);
    const keep = req.specs.flatMap((s, i) => (otkForbidden(s, me, req.specs) ? [] : [i]));
    if (keep.length === req.specs.length || keep.length === 0) return this.base.decide(req);
    const specs = keep.flatMap(i => {
      const s = req.specs[i];
      return s ? [s] : [];
    });
    const res = await this.base.decide({ ...req, specs, n: specs.length, kinds: specs.map(s => s.kind) });
    return { ...res, index: keep[res.index] ?? keep[0] ?? 0 };
  }
}

/**
 * マリガンで残す手札の条件
 * - base: 代償 2 枚と、コスト 1 以下のユニット
 * - block3: ブロックナイト 1 枚と、（サプライズボックス・代償・意気投合）3 枚
 * - block2ls: ブロックナイト 1 枚と、（代償・サプライズボックス）2 枚と、ライトステップ 1 枚
 */
export type OtkMulligan = 'base' | 'block3' | 'block2ls';
export const OTK_MULLIGANS: readonly OtkMulligan[] = ['base', 'block3', 'block2ls'];

export function parseOtkMulligan(s: string): OtkMulligan {
  const m = OTK_MULLIGANS.find(x => x === s);
  if (!m) throw new Error(`unknown mulligan: ${s}（${OTK_MULLIGANS.join(' / ')}）`);
  return m;
}

/** この手札をマリガンで残すか */
export function otkKeep(hand: readonly Card[], mulligan: OtkMulligan): boolean {
  const count = (...names: string[]): number => hand.filter(c => names.includes(nameOf(c))).length;
  switch (mulligan) {
    case 'base':
      // 先攻 1 ターン目は引けないので、最初に出すユニット（コスト 1）も要る
      return count(N.daisho) >= 2 && hand.some(c => c.catalog.type === 'unit' && c.catalog.cost <= 1);
    case 'block3':
      return count(N.block) >= 1 && count(N.surprise, N.daisho, N.ikitogo) >= 3;
    case 'block2ls':
      return count(N.block) >= 1 && count(N.daisho, N.surprise) >= 2 && count(N.lightstep) >= 1;
  }
}

export class OtkRoutineAgent implements Agent {
  readonly name = 'routine-otk';
  readonly record = false;
  private generic = new GenericRoutineAgent(STRICT_GENERIC_PERSONALITY);

  /** noise: 打ち方の目安から外れて、ランダムな手（ターン終了以外）を選ぶ確率 */
  constructor(
    private noise: number = 0,
    private rng: () => number = Math.random,
    private mulligan: OtkMulligan = 'base'
  ) {}

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return { index: 0 };
    switch (req.ctx) {
      case 'mulligan': {
        const keep = req.specs.findIndex(s => s.kind === 'mulliganKeep');
        const retry = req.specs.findIndex(s => s.kind === 'mulliganRetry');
        return { index: otkKeep(me.hand, this.mulligan) || retry < 0 ? keep : retry };
      }
      case 'main':
        return { index: this.main(req, me) };
      case 'option': {
        const picks = req.specs.flatMap((s, i) => (s.kind === 'pick' ? [i] : []));
        if (nameOf(req.prompt.source) === N.charlotte) {
          // ②（ゲージ +40%、紫 -3）は代償を使い切ってから、紫ゲージ 3 以上のとき
          const second = (me.purple ?? 0) >= 3 && daishoDone(me);
          return { index: (second ? picks[1] : picks[0]) ?? 0 };
        }
        return this.generic.decide(req);
      }
      case 'intercept': {
        const pass = req.specs.findIndex(s => s.kind === 'pass');
        const picks = req.specs.flatMap((s, i) => {
          if (s.kind !== 'pick') return [];
          // 代償を使い切る前の時の圧縮は、ゲージを 0 に戻されて無駄になる
          if (nameOf(s.card) === N.compress && !daishoDone(me)) return [];
          return [i];
        });
        return { index: picks[0] ?? (pass >= 0 ? pass : 0) };
      }
      default:
        return this.generic.decide(req);
    }
  }

  private main(req: DecisionRequest, me: Player): number {
    const specs = req.specs;
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);
    const arc = find(s => s.kind === 'joker' && idOf(s.card) === ARC);
    if (arc >= 0) return arc;
    const turnEnd = find(s => s.kind === 'turnEnd');
    if (this.noise > 0 && this.rng() < this.noise) {
      const any = specs.flatMap((s, i) => (s.kind === 'turnEnd' ? [] : [i]));
      const pick = any[Math.floor(this.rng() * any.length)];
      if (pick !== undefined) return pick;
    }

    // オーバーライド：1 枚引ける
    const override = find(s => s.kind === 'override' && (nameOf(s.card) !== N.daisho || daishoDone(me)));
    if (override >= 0) return override;

    const zoneFree = me.trigger.length < 4;
    const cp = me.cp.current;
    const purple = me.purple ?? 0;
    const done = daishoDone(me);
    const greenOnField = me.field.some(u => u.catalog.color === GREEN);
    const hasMitigation = me.trigger.some(c => c.catalog.type === 'unit' && c.catalog.color === GREEN);
    if (zoneFree && hasDrivable(me, 1)) {
      const setOf = (name: string): number => find(s => s.kind === 'triggerSet' && nameOf(s.card) === name);
      const order: [string, boolean][] = [
        [N.daisho, true],
        [N.komyo, lifeAfterZone(me) <= 3],
        [N.oikaze, cp - nextUnitCost(me) >= 2],
        [N.garden, purple >= 3 && cp - nextUnitCost(me) >= 1],
        [N.surprise, true],
        [N.encounter, greenOnField],
        [N.compress, done && cp >= 1],
        [N.lightstep, me.hand.length >= 4],
        [N.ikitogo, true],
      ];
      for (const [name, ok] of order) {
        if (!ok) continue;
        const i = setOf(name);
        if (i >= 0) return i;
      }
      // 軽減：Lv3 の緑のユニットをゾーンに置くと、緑のユニットのコストが 1 減る
      if (!hasMitigation) {
        const mit = find(s => s.kind === 'triggerSet' && s.card?.catalog.type === 'unit' && s.card.catalog.color === GREEN && s.card.lv >= 3);
        if (mit >= 0) return mit;
      }
    }

    // ユニットを出す（ゾーンのカードがまとめて発動する）
    const driveOf = (name: string): number => find(s => s.kind === 'drive' && nameOf(s.card) === name);
    const fieldFull = me.field.length >= 5;
    if (!fieldFull) {
      const order = [N.happa, N.block, N.jack, ...(done && purple >= 3 ? [N.charlotte] : [])];
      for (const name of order) {
        const i = driveOf(name);
        if (i >= 0) return i;
      }
    }
    const boot = find(s => s.kind === 'boot');
    if (boot >= 0) return boot;

    // 場が 5 体：発動待ちのカードがあり、出せるユニットが手札にあれば 1 体撤退して出し直す
    const canDriveCheap = me.hand.some(c => (nameOf(c) === N.happa || nameOf(c) === N.block) && c.catalog.cost <= cp + (hasMitigation ? 1 : 0));
    if (fieldFull && me.trigger.length > 0 && canDriveCheap) {
      const prefer = [N.happa, N.block, N.jack];
      for (const name of prefer) {
        const i = find(s => s.kind === 'withdraw' && nameOf(s.card) === name);
        if (i >= 0) return i;
      }
    }
    if (!fieldFull && done && purple >= 3) {
      const i = driveOf(N.charlotte);
      if (i >= 0) return i;
    }
    return turnEnd >= 0 ? turnEnd : 0;
  }
}

/**
 * 読みの打ち切り試合（このターンの終わりまで）の点：勝てば 100。負け（代償で死ぬなど）は 0。
 * 勝てなかったときは、アブソリュート・アークの条件（ゲージ 81%・場 5 体・手札 7 枚・CP 7）への近さと、引いた枚数
 */
export function otkScore(core: Core, me: string, rec: GameRecord): number | undefined {
  const p = core.players.find(x => x.id === me);
  if (!p) return undefined;
  if (rec.winner !== null) return rec.winner === (me === 'p0' ? 0 : 1) ? 100 : 0;
  // 引いた枚数は打ち切り試合の中で数えたもの（restore した盤面では 0 から）
  return otkProgress(p) + 0.1 * drawCount(p).draws;
}

/** アーク条件への近さ（勝っていない盤面の点）。ライフが 0 なら 0 */
export function otkProgress(p: Player): number {
  if (p.life.current <= 0) return 0;
  const done = daishoDone(p);
  // アークに足りるゲージ（81% 以上）に届いたら、残りの条件（CP 7・手札 7・場 5）だけを見る。手札は引けば戻るので CP を重く。届く前のどの盤面より高い点にする
  if (done && p.joker.gauge >= 81)
    return 70 + 2 * Math.min(p.hand.length, 7) + 6 * Math.min(p.cp.current, 7) + 2 * Math.min(p.field.length, 5) + 0.3 * p.trigger.length;
  const gauge = Math.min(p.joker.gauge, 81) / 81;
  return (
    (done ? 3 : 0) +
    30 * gauge * (done ? 1 : 0.1) +
    1.5 * Math.min(p.field.length, 5) +
    0.8 * Math.min(p.hand.length, 7) +
    // CP は回すための燃料、紫ゲージ 3 はナイトガーデン・シャーロッテ②の条件、ゾーンのカードは次に出すユニットで発動する
    1.0 * Math.min(p.cp.current, 12) +
    0.5 * Math.min(p.purple ?? 0, 3) +
    0.3 * p.trigger.length
  );
}
