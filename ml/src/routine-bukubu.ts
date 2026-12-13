/**
 * ぶくぶブブ（bukubu）の playbook。考え方は ml/docs/deck-routines.md §ぶくぶブブ。
 *
 * - ぶくぶブブ襲来をトリガーゾーンに置いてから蠅魔王ベルゼブブを出す。ベルゼブブ自身と襲来で 5000×2 を 2 回撒き、
 *   手札にベルゼブブが 1 枚増える（次のターンも同じことができる）
 * - 華麗なる一族は悪魔のアタックで毎回使う（BP+2000、デッキの 5 枚から 1 枚をトリガーゾーンへ）
 * - それ以外は普通の赤（汎用ルーチン）
 */
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { DeckRoutineAgent, enteringUnit, hasId, options, picks, sourceId, type Playbook } from './routine-deck';
import { MAX_TRIGGER, idOf, realUnits, units } from './routine-common';

export const BUKUBU = {
  beelze: '1-2-010',
  lilith: '2-0-306',
  ra: '2-1-005',
  kabuto: '2-3-101',
  hydra: 'PR-075',
  wiener: 'SP-001',
  mako: 'SP-002',
  shimetsu: '2-0-111',
  gilga: '2-0-317',
  family: 'PR-210',
  raid: 'PR-217',
  journey: '2-3-027',
  paradise: 'PR-034',
  temple: 'PR-165',
} as const;

/**
 * ヒュドラ（ユーザー）: 出た時に [トリガーゾーンの枚数×1000] を相手全体・自身の基本 BP +[枚数×1500]。
 * 軽減に使ったカードはトリガーゾーンから消えるので数えない（足りない CP の分だけ消える見積もり）
 */
function hydraCount(me: Player, hydra: Card): number {
  const reduce = Math.max(0, hydra.catalog.cost - me.cp.current);
  return Math.max(0, me.trigger.length - reduce);
}
function hydraKills(me: Player, hydra: Card, extra = 0): number {
  const dmg = (hydraCount(me, hydra) + extra) * 1000;
  return realUnits(me.opponent.field).filter(u => u.currentBP <= dmg).length;
}
/** トリガーゾーンに置いてヒュドラを伸ばせる手札（インターセプト・トリガー。ユニットは置かない） */
const settable = (c: Card): boolean => c.catalog.type === 'intercept' || c.catalog.type === 'trigger';

/**
 * ベルゼブブを温存できるか（ユーザー）: 相手が 1 体で、基本 BP が低く、ラーで倒せる（[相手の数×2000]）なら 10000 は過剰。
 * 基本 BP の高い相手（5000 以上）は、多少無駄でもベルゼブブで除く
 */
function spareBeelze(me: Player): string | undefined {
  const opp = realUnits(me.opponent.field);
  const [t] = opp;
  if (opp.length !== 1 || !t || t.bp >= 5000) return undefined;
  const ra = me.hand.find(h => idOf(h) === BUKUBU.ra && h.currentCost <= me.cp.current);
  if (ra && me.field.length < 5 && t.currentBP <= me.opponent.field.length * 2000) return `ラーで ${t.catalog.name}（BP ${t.currentBP}）を倒せる`;
  return undefined;
}

const beelzeReady = (me: Player): boolean =>
  me.hand.some(h => idOf(h) === BUKUBU.beelze && h.currentCost <= me.cp.current) && me.field.length < 5;

export const bukubuPlaybook: Playbook = {
  name: 'routine-bukubu',
  deck: 'bukubu',

  main(c) {
    const { me } = c;
    const opp = realUnits(me.opponent.field).length;
    const spare = spareBeelze(me);
    if (spare) {
      const ra = c.find(s => s.kind === 'drive' && idOf(s.card) === BUKUBU.ra);
      if (ra >= 0) return c.tag(ra, `ベルゼブブを温存: ${spare}`);
    }
    // ヒュドラを出せる時は、先にインターセプト・トリガーをトリガーゾーンへ（枚数×1000 になる）
    const hydraAt = c.find(s => s.kind === 'drive' && idOf(s.card) === BUKUBU.hydra);
    const hydra = c.req.specs[hydraAt]?.card;
    if (hydra && opp >= 1 && me.trigger.length < MAX_TRIGGER) {
      const set = c.req.specs.flatMap((s, i) => (s.kind === 'triggerSet' && s.card && settable(s.card) && idOf(s.card) !== BUKUBU.raid ? [{ i, card: s.card }] : []));
      const first = set[0];
      if (first) return c.tag(first.i, `ヒュドラの前に ${first.card.catalog.name} を置く（トリガーゾーン ${me.trigger.length} → ${me.trigger.length + 1}）`);
    }
    // ① ベルゼブブを出せる時、襲来を先にトリガーゾーンへ
    if (beelzeReady(me) && !hasId(me.trigger, BUKUBU.raid) && me.trigger.length < MAX_TRIGGER) {
      const raid = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === BUKUBU.raid);
      if (raid >= 0) return c.tag(raid, 'ぶくぶブブ襲来を置いてからベルゼブブ');
    }
    // ② 襲来が置いてあり、相手がいればベルゼブブ（出た時 5000×2 ＋ 襲来 5000×2、手札にもう 1 枚）
    if (hasId(me.trigger, BUKUBU.raid) && opp >= 1 && !spare) {
      const b = c.find(s => s.kind === 'drive' && idOf(s.card) === BUKUBU.beelze);
      if (b >= 0) return c.tag(b, `ベルゼブブ＋襲来（相手 ${opp} 体）`);
    }
    return -1;
  },

  restrict(c, s) {
    // 襲来・ベルゼブブを軽減に使わない
    if (c.req.ctx === 'main' && s.kind === 'triggerSet' && idOf(s.card) === BUKUBU.beelze) return false;
    if (c.req.ctx !== 'main' || s.kind !== 'drive' || !s.card) return true;
    // ベルゼブブ: 温存できる時は出さない
    if (idOf(s.card) === BUKUBU.beelze && spareBeelze(c.me)) return false;
    // ヒュドラ: 相手がいない・トリガーゾーンが空（軽減で消える分を除く）なら効果が出ない。倒せる相手がいるか、2 枚以上で出す
    if (idOf(s.card) === BUKUBU.hydra) {
      const n = hydraCount(c.me, s.card);
      // 海底の楽園がトリガーゾーンにあれば、唯一の海洋ユニットとして 2 枚引ける（ユーザー）
      if (hasId(c.me.trigger, BUKUBU.paradise)) return true;
      return realUnits(c.me.opponent.field).length > 0 && n > 0 && (n >= 2 || hydraKills(c.me, s.card) > 0);
    }
    return true;
  },

  intercept(c) {
    const { me } = c;
    const entering = enteringUnit(c.core);
    for (const { i, card } of picks(c)) {
      const id = idOf(card);
      if (id === BUKUBU.raid && entering && entering.owner.id === me.id && idOf(entering) === BUKUBU.beelze) {
        return c.tag(i, 'ぶくぶブブ襲来（ベルゼブブが出た）');
      }
      if (id === BUKUBU.family && c.myTurn) return c.tag(i, '華麗なる一族（悪魔のアタック）');
    }
    return -1;
  },

  option(c) {
    const { me } = c;
    const opts = options(c);
    const at = (o: number): number => opts.find(x => x.opt === o)?.i ?? -1;
    const src = sourceId(c);
    if (src === BUKUBU.gilga) {
      const lv3 = realUnits(me.opponent.field).filter(u => u.lv >= 3).length;
      return lv3 >= 1 ? c.tag(at(0), `ギルガメッシュ ①: Lv3 以上 ${lv3} 体を破壊`) : c.tag(at(1), 'ギルガメッシュ ②: 全体に沈黙');
    }
    if (src === BUKUBU.mako) {
      // ②（CP−1 でスピードムーブ）はアタックが通る時だけ：相手にブロッカーがいない
      const blockers = units(me.opponent.field).filter(u => u.active).length;
      return blockers === 0 && me.cp.current >= 1 ? c.tag(at(1), 'マコ ②: ブロッカーがいないので殴る') : c.tag(at(0), 'マコ ①');
    }
    return -1;
  },

  /** 華麗なる一族の 5 枚から 1 枚（トリガーゾーンへ）：襲来（ベルゼブブがある時）→ 引くトリガー */
  pickCard(c) {
    if (sourceId(c) !== BUKUBU.family) return -1;
    const { me } = c;
    const cands = picks(c);
    const want = (id: string): number => {
      if (id === BUKUBU.raid && !hasId(me.trigger, BUKUBU.raid)) return hasId(me.hand, BUKUBU.beelze) ? 9 : 5;
      if (id === BUKUBU.journey || id === BUKUBU.temple) return 4;
      if (id === BUKUBU.paradise) return 2;
      return 1;
    };
    const best = [...cands].sort((a, b) => want(idOf(b.card)) - want(idOf(a.card)))[0];
    return best ? c.tag(best.i, `華麗なる一族: ${best.card.catalog.name}`) : -1;
  },
};

export const makeBukubu = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(bukubuPlaybook, strict);
