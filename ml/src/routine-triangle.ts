/**
 * 大三角（triangle）の playbook。考え方は ml/docs/deck-routines.md §大三角。
 *
 * - ベガ → デネブ → アルタイル → ベガ の順に引き合う。出す時は逆順（場の相方に対して効果が出る順）が強い:
 *   アルタイルの場にデネブ（相手 3 体に沈黙・BP -1000）、デネブの場にベガ（BP +1000・秩序の盾）、
 *   ベガの場にアルタイル（BP +1000・次元干渉）
 * - デッキに大三角パーツが無くなったら、モルドレッド（捨札をデッキに戻す）・文明崩壊で戻す
 */
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { DeckRoutineAgent, MULLIGAN_PATIENCE, hasId, isFirst, picks, type PlayContext, type Playbook } from './routine-deck';
import { attackKeepsSafe, canAttackNow, canBlock, counterHp, idOf, isUnitCard, realUnits, units } from './routine-common';
import { Unit } from '@/package/core/class/card';
import { cardTextFeatures } from './card-features';

export const TRI = {
  vega: '2-2-010',
  altair: '2-2-016',
  deneb: '2-2-022',
  mordred: '2-2-119',
  collapse: '1-4-326',
  meigo: '1-3-258',
  bargain: '2-0-337',
  afra: '2-2-012',
  triforce: '2-3-032',
  moon: '2-2-035',
};

/** 次元干渉で、このブロッカーがアタッカーをブロックできないか（the-fool battle.ts と同じ判定） */
function dimBlocks(attacker: Unit, blocker: Unit): boolean {
  return attacker.delta.some(d => {
    if (d.effect.type !== 'keyword' || d.effect.name !== '次元干渉') return false;
    if (d.condition) return d.condition(attacker, blocker);
    return (d.effect.cost ?? Infinity) <= blocker.catalog.cost;
  });
}

/** アフラ・マズダの起動で差し出してよい自分のユニット（出た時の効果を使い終えた安いもの） */
const afraFodder = (me: Player): Unit[] =>
  units(me.field).filter(u => idOf(u) !== TRI.afra && u.catalog.cost <= 2).sort((a, b) => a.catalog.cost - b.catalog.cost || a.currentBP - b.currentBP);
/** アフラ・マズダで消したい相手（コスト 3 以上の一番重いもの） */
const afraTarget = (me: Player): Unit | undefined =>
  realUnits(me.opponent.field).filter(u => u.catalog.cost >= Number(process.env.TRIANGLE_AFRA_MIN ?? '3') || u.currentBP >= 6000).sort((a, b) => b.catalog.cost - a.catalog.cost || b.currentBP - a.currentBP)[0];

const STARS: readonly string[] = [TRI.vega, TRI.altair, TRI.deneb];
const isStar = (c: Card): boolean => STARS.includes(idOf(c));
const starsInDeck = (me: Player): number => me.deck.filter(isStar).length;
const starsInTrash = (me: Player): number => me.trash.filter(isStar).length;

/**
 * デッキを戻すべきか。パーツが残り少なくなった段階で早めに戻す（サーチの空打ちを減らす。ユーザー）:
 * - 大三角のどれかがデッキに 0 枚で捨札にある（その 1 つ前のパーツのサーチが空打ちになる）
 * - デッキの大三角が 2 枚以下で、捨札に 2 枚以上ある
 * - デッキが 6 枚以下
 * TRIANGLE_LATE_REFILL=1 で、尽きてから戻す元の判断に戻す
 */
/** 大三角が消滅している（捨札をデッキに戻す効果では戻らない。文明崩壊で次のデッキへ移る。ユーザー） */
const starBanished = (me: Player): boolean => me.delete.some(isStar);

function needsRefill(me: Player): boolean {
  if (me.deck.length <= 6) return true;
  if (process.env.TRIANGLE_LATE_REFILL === '1') return starsInDeck(me) === 0 && starsInTrash(me) >= 2;
  const gone = STARS.some(id => !me.deck.some(d => idOf(d) === id) && me.trash.some(t => idOf(t) === id));
  return gone || (starsInDeck(me) <= 2 && starsInTrash(me) >= 2);
}

/** 相手のユニットを全体破壊するカードか（カードテキストの構造化効果から） */
const sweepCache = new Map<string, boolean>();
function destroysAll(c: Card): boolean {
  const id = idOf(c);
  let v = sweepCache.get(id);
  if (v === undefined) {
    v = cardTextFeatures(id).abilities.some(
      a => (a.side === 'opp' || a.side === 'all') && a.selection === 'every' && a.effects.some(e => e === 'destroy' && !a.negative.includes(e))
    );
    sweepCache.set(id, v);
  }
  return v;
}

/**
 * 相手の手札に全体破壊がある見込み（0〜1）。自分に見えている情報だけを使う:
 * - 正体が判明している相手の手札に全体破壊があれば 1
 * - 公開ゾーンで見えた（オーバーライド・捨札など）相手の全体破壊は、同名 3 枚のうち見えていない残りが、
 *   相手の見えていないカード（デッキ＋未判明の手札）に均等に散っているとみて、未判明の手札に 1 枚でも入る確率
 */
export function sweepThreat(c: PlayContext): { p: number; why: string } {
  const { me } = c;
  const opp = me.opponent;
  const kn = c.req.knowledge;
  const known = (x: Card): boolean => kn.isKnown(me.id, x);
  const inHand = opp.hand.find(h => known(h) && destroysAll(h));
  if (inHand) return { p: 1, why: `相手の手札に ${inHand.catalog.name}（判明）` };
  const publicCards = [...opp.field, ...opp.trash, ...opp.delete, ...opp.hand.filter(known)];
  const seen = new Map<string, { name: string; n: number }>();
  for (const x of kn.knownCardsOf(me.id, opp)) {
    if (!destroysAll(x)) continue;
    seen.set(idOf(x), { name: x.catalog.name, n: publicCards.filter(p => idOf(p) === idOf(x)).length });
  }
  const hidden = opp.hand.filter(h => !known(h)).length;
  const pool = opp.deck.length + hidden;
  if (seen.size === 0 || hidden === 0 || pool === 0) return { p: 0, why: '相手の全体破壊は見えていない' };
  const rest = [...seen.values()].reduce((a, s) => a + Math.max(0, 3 - s.n), 0);
  const p = 1 - Math.pow(1 - Math.min(1, rest / pool), hidden);
  return { p, why: `見えた全体破壊 ${[...seen.values()].map(s => s.name).join('・')}・残り ${rest} 枚 / 未見 ${pool} 枚・手札 ${hidden} 枚` };
}

/** 冥護の領域を使う見込みの閾値 */
const MEIGO_THRESHOLD = 0.3;
const meigoWorth = (c: PlayContext): boolean => units(c.me.field).length >= 2 && sweepThreat(c).p >= MEIGO_THRESHOLD;

export const trianglePlaybook: Playbook = {
  name: 'routine-triangle',
  deck: 'triangle',

  /** マリガン（ユーザー）: 先攻はデネブ。後攻は軽減で出せるベガかアルタイル、妥協でデネブ */
  mulligan(c, tries) {
    if (tries >= MULLIGAN_PATIENCE || process.env.TRIANGLE_NO_MULL === '1') return undefined;
    const h = c.me.hand;
    if (isFirst(c.core, c.me)) return hasId(h, TRI.deneb);
    const big = h.find(x => idOf(x) === TRI.vega || idOf(x) === TRI.altair);
    if (big && h.some(x => x.id !== big.id && isUnitCard(x) && x.catalog.color === big.catalog.color)) return true;
    return tries >= 2 && hasId(h, TRI.deneb);
  },

  main(c) {
    const { me } = c;
    const onField = (id: string): boolean => hasId(me.field, id);
    // 効果を出せる相方（沈黙していない）
    const live = (id: string): boolean => units(me.field).some(u => idOf(u) === id && !u.hasKeyword('沈黙'));
    const drive = (id: string): number => c.find(s => s.kind === 'drive' && idOf(s.card) === id);
    // トライフォースが伏せてあり、場に 2 種いるなら、残りの 1 種を出して 3 種をそろえる（ターン終了時に相手 1 体を消滅）
    if (process.env.TRIANGLE_NO_TRIO !== '1' && hasId(me.trigger, TRI.triforce)) {
      const missing = STARS.filter(id => !onField(id));
      const only = missing.length === 1 ? missing[0] : undefined;
      const i = only ? c.find(s => s.kind === 'drive' && idOf(s.card) === only) : -1;
      if (i >= 0) return c.tag(i, `3 種をそろえる（${c.req.specs[i]?.card?.catalog.name ?? ''}・トライフォース）`);
    }
    // 逆順に出す（場の相方の効果を出す）
    const deneb = drive(TRI.deneb);
    if (deneb >= 0 && live(TRI.altair) && realUnits(me.opponent.field).length > 0) {
      return c.tag(deneb, 'デネブ（アルタイルの効果: 相手 3 体に沈黙）');
    }
    const vega = drive(TRI.vega);
    const altair0 = drive(TRI.altair);
    // 相手が 2 体以上なら、ベガより アルタイル → デネブ（沈黙）を先に
    const silenceFirst = process.env.TRIANGLE_NO_SILENCE_FIRST !== '1' && altair0 >= 0 && deneb >= 0 && realUnits(me.opponent.field).length >= 2 &&
      (c.req.specs[altair0]?.card?.currentCost ?? Infinity) + (c.req.specs[deneb]?.card?.currentCost ?? Infinity) <= me.cp.current && me.field.length <= 3;
    if (silenceFirst) return c.tag(altair0, 'アルタイル → デネブで沈黙（ベガより先）');
    if (vega >= 0 && live(TRI.deneb)) return c.tag(vega, 'ベガ（デネブの効果: BP +1000・秩序の盾）');
    const altair = drive(TRI.altair);
    if (altair >= 0 && live(TRI.vega)) return c.tag(altair, 'アルタイル（ベガの効果: BP +1000・次元干渉）');
    // 逆順の起点。今ターン中にデネブまで出せるなら沈黙を狙う。
    const pairCost = (c.req.specs[altair]?.card?.currentCost ?? Infinity) +
      (c.req.specs[deneb]?.card?.currentCost ?? Infinity);
    if (pairCost <= me.cp.current && me.field.length <= 3 && realUnits(me.opponent.field).length > 0) {
      return c.tag(altair, 'アルタイル → デネブで沈黙');
    }
    // ほかの逆順の組（デネブ → ベガ・ベガ → アルタイル）も、今ターン中に両方出せるなら起点を出す
    if (process.env.TRIANGLE_NO_PAIRS !== '1' && me.field.length <= 3) {
      const cost = (i: number): number => c.req.specs[i]?.card?.currentCost ?? Infinity;
      if (deneb >= 0 && vega >= 0 && cost(deneb) + cost(vega) <= me.cp.current) return c.tag(deneb, 'デネブ → ベガ（BP +1000・秩序の盾）');
      if (vega >= 0 && altair >= 0 && cost(vega) + cost(altair) <= me.cp.current) return c.tag(vega, 'ベガ → アルタイル（BP +1000・次元干渉）');
    }
    // 次の相手のアタックでライフが 4 以下になりそうなら、壁になる BP の高いユニットを先に出す（軽いドロー役で CP を使い切らない）
    if (process.env.TRIANGLE_WALL === '1' && counterHp(me, new Set()) <= 4) {
      const wall = c.req.specs
        .flatMap((s, i) => ((s.kind === 'drive' || s.kind === 'evolve') && s.card instanceof Unit ? [{ i, bp: s.card.currentBP }] : []))
        .sort((a, b) => b.bp - a.bp)[0];
      if (wall && wall.bp >= 5000) return c.tag(wall.i, `壁を先に（BP ${wall.bp}・反撃後のライフ ${counterHp(me, new Set())}）`);
    }
    // アフラ・マズダの起動: 安い自分のユニットと、相手の重いユニットを消滅させる
    const afra = c.find(s => s.kind === 'boot' && idOf(s.card) === TRI.afra);
    if (afra >= 0 && process.env.TRIANGLE_NO_AFRA !== '1' && afraFodder(me).length > 0 && afraTarget(me)) {
      c.memo.set('afra', true);
      return c.tag(afra, `アフラ・マズダ（${afraFodder(me)[0]?.catalog.name ?? ''} と ${afraTarget(me)?.catalog.name ?? ''} を消滅）`);
    }
    // 次元干渉のアタック: エンジンと同じ判定で、ブロックできる相手だけを数える（汎用ルーチンは次元干渉を見ない）
    if (process.env.TRIANGLE_NO_DIM !== '1') {
      for (const u of units(me.field).filter(x => canAttackNow(x) && x.hasKeyword('次元干渉')).sort((a, b) => b.currentBP - a.currentBP)) {
        const i = c.find(s => s.kind === 'attack' && s.card?.id === u.id);
        if (i < 0) continue;
        const legal = units(me.opponent.field).filter(b => canBlock(b) && !dimBlocks(u, b));
        if (legal.every(b => b.currentBP < u.currentBP) && attackKeepsSafe(me, u)) return c.tag(i, `次元干渉でアタック（${u.catalog.name}）`);
      }
    }
    const mordred = drive(TRI.mordred);
    if (mordred >= 0 && needsRefill(me)) return c.tag(mordred, `モルドレッド（デッキの大三角 ${starsInDeck(me)} 枚・捨札 ${me.trash.length} 枚を戻す）`);
    return -1;
  },

  restrict(c, s) {
    // 3 種がそろい、トライフォースが伏せてあれば、ターン終了時の発動のために CP を 1 残す
    if (process.env.TRIANGLE_NO_TF_CP !== '1' && c.req.ctx === 'main' && (s.kind === 'drive' || s.kind === 'evolve' || s.kind === 'boot') && s.card &&
      hasId(c.me.trigger, TRI.triforce) && STARS.every(id => hasId(c.me.field, id)) && realUnits(c.me.opponent.field).length > 0 &&
      c.me.cp.current - (s.kind === 'boot' ? 1 : s.card.currentCost) < 1) return false;
    // 大三角を重ねない（2 枚目は次のサイクルの部品）
    if (process.env.TRIANGLE_NO_STAR_OVERRIDE === '1' && c.req.ctx === 'main' && s.kind === 'override' && s.card && isStar(s.card)) return false;
    // 文明崩壊はデッキを戻したい時だけ（大三角パーツが尽きた・デッキが少ない）
    if (c.req.ctx === 'intercept' && s.kind === 'pick' && idOf(s.card) === TRI.collapse) return needsRefill(c.me) || starBanished(c.me);
    // 冥護の領域は、相手の手札に全体破壊がありそうな時だけ（味方 2 体以上）
    if (c.req.ctx === 'intercept' && s.kind === 'pick' && idOf(s.card) === TRI.meigo) return meigoWorth(c);
    return true;
  },

  intercept(c) {
    // トライフォース: ターン終了時に 3 種がそろっていれば使う（加護・相手 1 体を消滅）。
    // 大三角が出た時は、コスト -1 で今出せるようになる大三角が手札にあり、まだ 3 種がそろっていない時だけ
    const tri = picks(c).find(x => idOf(x.card) === TRI.triforce);
    if (tri && process.env.TRIANGLE_NO_TRIFORCE !== '1') {
      const trio = STARS.every(id => hasId(c.me.field, id));
      const pass = c.find(s => s.kind === 'pass');
      if (c.req.prompt.event !== 'drive') {
        if (trio) return c.tag(tri.i, 'トライフォース（3 種がそろった: 加護・相手 1 体を消滅）');
      } else if (!trio && c.me.hand.some(h => isStar(h) && h.currentCost > c.me.cp.current && h.currentCost - 1 <= c.me.cp.current)) {
        return c.tag(tri.i, 'トライフォース（大三角のコスト -1 で今出せる）');
      } else if (pass >= 0 && picks(c).length === 1) {
        return c.tag(pass, 'トライフォースは温存（ターン終了時の消滅に）');
      }
    }
    const meigo = picks(c).find(x => idOf(x.card) === TRI.meigo);
    if (meigo) {
      const t = sweepThreat(c);
      if (meigoWorth(c)) return c.tag(meigo.i, `冥護の領域（全体破壊の見込み ${(t.p * 100).toFixed(0)}%: ${t.why}）`);
      const pass = c.find(s => s.kind === 'pass');
      if (pass >= 0 && picks(c).length === 1) return c.tag(pass, `冥護の領域は温存（見込み ${(t.p * 100).toFixed(0)}%: ${t.why}）`);
    }
    const p = picks(c).find(x => idOf(x.card) === TRI.collapse);
    if (p && starBanished(c.me)) return c.tag(p.i, '文明崩壊（大三角が消滅している）');
    if (p && needsRefill(c.me)) return c.tag(p.i, `文明崩壊（デッキの大三角 ${starsInDeck(c.me)} 枚・デッキ ${c.me.deck.length} 枚）`);
    return -1;
  },

  /** 掘り出し物（捨札から 1 枚を手札に）：手札にもデッキにも無い大三角 → 手札に無い大三角 */
  /** アフラ・マズダの起動の対象 */
  pickUnit(c) {
    if (c.memo.get('afra') !== true || idOf(c.req.prompt.source) !== TRI.afra) return -1;
    const ps = picks(c);
    const fod = afraFodder(c.me)[0];
    const tgt = afraTarget(c.me);
    const own = ps.find(p => p.card.id === fod?.id);
    if (own) return c.tag(own.i, `アフラ・マズダ: ${own.card.catalog.name} を差し出す`);
    const opp = ps.find(p => p.card.id === tgt?.id);
    if (opp) { c.memo.delete('afra'); return c.tag(opp.i, `アフラ・マズダ: ${opp.card.catalog.name} を消滅`); }
    return -1;
  },

  pickCard(c) {
    const { me } = c;
    // 月虹のささめき（デッキから 2 枚）: 手札にも場にも無い大三角を先に（3 種をそろえてトライフォースへ）
    const fromDeck = picks(c).filter(p => me.deck.some(d => d.id === p.card.id));
    if (process.env.TRIANGLE_NO_MOON_PICK !== '1' && fromDeck.length > 0 && fromDeck.length === picks(c).length) {
      const want = fromDeck.find(p => isStar(p.card) && !hasId(me.hand, idOf(p.card)) && !hasId(me.field, idOf(p.card)));
      if (want) return c.tag(want.i, `月虹のささめき: ${want.card.catalog.name}（3 種をそろえる）`);
    }
    // 月虹のささめき・デネブの捨てる手札: 大三角とトライフォースは残す（ほかに捨てられるものがあれば）
    const src = idOf(c.req.prompt.source);
    const fromHand = picks(c).filter(p => me.hand.some(h => h.id === p.card.id));
    if (process.env.TRIANGLE_NO_DISCARD_GUARD !== '1' && (src === TRI.moon || src === TRI.deneb) && fromHand.length === picks(c).length && fromHand.length > 0) {
      const keep = (x: Card): number => (isStar(x) ? 3 : idOf(x) === TRI.triforce ? 2 : idOf(x) === TRI.afra ? 1 : 0);
      const cheap = [...fromHand].sort((a, b) => keep(a.card) - keep(b.card) || a.card.currentCost - b.card.currentCost)[0];
      if (cheap && keep(cheap.card) < 2) return c.tag(cheap.i, `捨てる: ${cheap.card.catalog.name}（大三角・トライフォースを残す）`);
    }
    const fromTrash = picks(c).filter(p => me.trash.some(t => t.id === p.card.id));
    if (fromTrash.length === 0 || !fromTrash.every(p => me.trash.some(t => t.id === p.card.id)) || fromTrash.length !== picks(c).length) return -1;
    const stars = fromTrash.filter(p => isStar(p.card));
    const missing = stars.find(p => !hasId(me.hand, idOf(p.card)) && !hasId(me.deck, idOf(p.card))) ?? stars.find(p => !hasId(me.hand, idOf(p.card)));
    return missing ? c.tag(missing.i, `掘り出し物: ${missing.card.catalog.name}`) : -1;
  },
};

export const makeTriangle = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(trianglePlaybook, strict);
