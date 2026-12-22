/**
 * 武身（bushin / bushin-crusade）の playbook。考え方は ml/docs/deck-routines.md §武身。
 *
 * - 武身は相手のターン終了時、自分の場が 4 体以下なら、自身のコスト〜+1 の武身に転身する（デッキに戻り、デッキから特殊召喚）。
 *   場を 5 体にすると全員の転身が止まるので、5 体目は出さない（エクスカリバーで一掃できる時を除く）
 * - 鍛冶神の業物は、デッキにコスト +1 の武身が残っている中で一番重い武身を選んで転身させる
 * - パーフェクトテリトリーは場の最高コストのユニットに与える（高コストのまま転身させる）
 * - インペリアルクルセイドは相手の盤面が育った時に一掃、ディバインシールドはアタックし終えた後に行動権を戻して追撃する
 */
import { Unit } from '@/package/core/class/card';
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { DeckRoutineAgent, MULLIGAN_PATIENCE, isFirst, picks, sourceId, species, type Playbook } from './routine-deck';
import { MAX_FIELD, canAttackNow, canBlock, idOf, isUnitCard, realUnits, units } from './routine-common';

export const BUSHIN = {
  gandiva: '2-0-110',
  aegis: '1-4-228',
  muramasa: '1-4-313',
  mjolnir: '1-4-212',
  durandal: '2-0-216',
  kusanagi: '1-4-229',
  longinus: '1-4-215',
  gaeBolg: '2-0-023',
  arondight: '1-4-231',
  excalibur: 'PR-192',
  kaji: '2-0-343',
  tachi: '2-2-046',
  collector: '1-4-238',
  territory: '2-1-130',
  stone: 'SP-031',
  isshi: '2-0-224',
  trick: 'SP-064',
} as const;

const isBushin = (c: Card): boolean => species(c, '武身');

/** デッキにコスト cost の（進化でない）武身が残っているか */
const deckHasCost = (me: Player, cost: number): boolean =>
  me.deck.some(c => isBushin(c) && isUnitCard(c) && c.catalog.type !== 'advanced_unit' && c.catalog.cost === cost);

/** エクスカリバーで消せる相手（コスト 3 以下） */
const excaliburHits = (me: Player): number => realUnits(me.opponent.field).filter(u => u.catalog.cost <= 3).length;

const oppWorth = (me: Player): number =>
  realUnits(me.opponent.field).reduce((a, u) => a + 1 + u.catalog.cost * 0.25 + (u.lv - 1) * 0.5, 0);

export const bushinPlaybook: Playbook = {
  name: 'routine-bushin',
  deck: 'bushin',

  /** マリガン（ユーザー）: 先攻はイージス、後攻はクサナギ＋もう 1 枚の緑ユニット（軽減用） */
  mulligan(c, tries) {
    if (tries >= MULLIGAN_PATIENCE) return undefined;
    const h = c.me.hand;
    if (isFirst(c.core, c.me)) return h.some(x => idOf(x) === BUSHIN.aegis);
    const kusanagi = h.find(x => idOf(x) === BUSHIN.kusanagi);
    return !!kusanagi && h.some(x => x.id !== kusanagi.id && isUnitCard(x) && x.catalog.color === kusanagi.catalog.color);
  },

  main(c) {
    const { me } = c;
    const opp = realUnits(me.opponent.field);
    // インペリアルクルセイド：相手が 3 体以上、または育った相手（コスト 5 以上・Lv2 以上）が 2 体以上
    const crusade = c.find(s => s.kind === 'joker' && s.card?.catalog.id === 'インペリアルクルセイド');
    if (crusade >= 0) {
      const big = opp.filter(u => u.catalog.cost >= 5 || u.lv >= 2).length;
      if (opp.length >= 3 || big >= 2 || oppWorth(me) >= 6) return c.tag(crusade, `インペリアルクルセイド（相手 ${opp.length} 体）`);
    }
    // ディバインシールド：アタックし終えたユニットが 2 体以上いて、相手にブロッカーがいない（追撃が通る）
    const divine = c.find(s => s.kind === 'joker' && s.card?.catalog.id === 'ディバインシールド');
    if (divine >= 0) {
      const spent = units(me.field).filter(u => !u.active && !u.hasKeyword('攻撃禁止')).length;
      const blockers = units(me.opponent.field).filter(canBlock).length;
      const ready = units(me.field).some(canAttackNow);
      if (!ready && spent >= 2 && (blockers === 0 || spent >= me.opponent.life.current + blockers)) {
        return c.tag(divine, `ディバインシールド（アタック済み ${spent} 体・相手のブロッカー ${blockers}）`);
      }
    }
    // エクスカリバーで相手のコスト 3 以下を 2 体以上消せるなら、場の枠を気にせず出す（一掃してから殴る）
    const ex = c.find(s => s.kind === 'drive' && idOf(s.card) === BUSHIN.excalibur);
    if (ex >= 0 && excaliburHits(me) >= 2) return c.tag(ex, `エクスカリバーで ${excaliburHits(me)} 体消す`);
    return -1;
  },

  /** 5 体目は出さない（相手のターン終了時に全員の転身が止まる）。進化・エクスカリバーの一掃は除く */
  restrict(c, s) {
    if (c.req.ctx !== 'main' || s.kind !== 'drive') return true;
    // 200 試合の比較で、この制限は弱くなった（武身 55.5% → 44%）。既定では使わない（BUSHIN_CAP=1 で試せる）
    if (process.env.BUSHIN_CAP !== '1') return true;
    if (c.me.field.length < MAX_FIELD - 1) return true;
    return idOf(s.card) === BUSHIN.excalibur && excaliburHits(c.me) >= 1;
  },

  intercept(c) {
    for (const { i, card } of picks(c)) {
      const id = idOf(card);
      // 鍛冶神の業物・結集セシ化身タチ・トリックオアトリート：使えば得しかない
      if (id === BUSHIN.kaji || id === BUSHIN.tachi || id === BUSHIN.trick) return c.tag(i, `${card.catalog.name}`);
      if (id === BUSHIN.isshi && units(c.me.field).some(u => u.hasKeyword('沈黙'))) return c.tag(i, '意志の継承（沈黙を外す）');
    }
    return -1;
  },

  pickUnit(c) {
    const { me } = c;
    const src = sourceId(c);
    const mine = picks(c).flatMap(p => (p.card instanceof Unit && p.card.owner.id === me.id ? [{ i: p.i, u: p.card }] : []));
    if (mine.length === 0) return -1;
    if (src === BUSHIN.kaji) {
      // デッキにコスト +1 の武身がある中で一番重いもの。なければ一番軽いもの（空振りでも損が小さい）
      const up = mine.filter(m => deckHasCost(me, m.u.catalog.cost + 1)).sort((a, b) => b.u.catalog.cost - a.u.catalog.cost)[0];
      if (up) return c.tag(up.i, `鍛冶神: ${up.u.catalog.name} をコスト ${up.u.catalog.cost + 1} へ`);
      const low = [...mine].sort((a, b) => a.u.catalog.cost - b.u.catalog.cost)[0];
      return low ? c.tag(low.i, '鍛冶神: 転身先がないので一番軽いもの') : -1;
    }
    if (src === BUSHIN.territory) {
      const top = [...mine].sort((a, b) => b.u.catalog.cost - a.u.catalog.cost || b.u.currentBP - a.u.currentBP)[0];
      return top ? c.tag(top.i, `パーフェクトテリトリー: 最高コストの ${top.u.catalog.name}`) : -1;
    }
    if (src === BUSHIN.aegis || src === BUSHIN.gandiva) {
      const kw = src === BUSHIN.aegis ? '秩序の盾' : '破壊効果耐性';
      const pool = mine.filter(m => !m.u.hasKeyword(kw));
      const top = [...(pool.length ? pool : mine)].sort((a, b) => b.u.catalog.cost - a.u.catalog.cost)[0];
      return top ? c.tag(top.i, `${kw}: ${top.u.catalog.name}`) : -1;
    }
    return -1;
  },

  /** 無限の魔法石（デッキから 1 枚）：次のターンに出せる一番重い武身。手札の捨てる 1 枚は汎用（価値の低いもの） */
  pickCard(c) {
    const { me } = c;
    const fromDeck = picks(c).filter(p => me.deck.some(d => d.id === p.card.id));
    if (fromDeck.length === 0) return -1;
    const nextCp = Math.min(7, me.cp.max + 1);
    const best = fromDeck
      .filter(p => isBushin(p.card) && p.card.catalog.cost <= nextCp)
      .sort((a, b) => b.card.catalog.cost - a.card.catalog.cost)[0];
    if (best) return c.tag(best.i, `サーチ: ${best.card.catalog.name}`);
    const kaji = fromDeck.find(p => idOf(p.card) === BUSHIN.kaji);
    return kaji ? c.tag(kaji.i, 'サーチ: 鍛冶神の業物') : -1;
  },
};

export const makeBushin = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(bushinPlaybook, strict);
