import type { Core } from '@/package/core/index';
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import catalog from '@/game-data/catalog';
import { isUnitCard } from './routine-common';

/** 山札から非復元抽出で外れだけを引く確率。残り枚数を超える分は次の山札で計算する。 */
export function missProbability(total: number, hits: number, draws: number): number {
  let p = 1;
  for (let i = 0; i < Math.min(total, draws); i++) {
    if (total - hits <= i) return 0;
    p *= (total - hits - i) / (total - i);
  }
  return p;
}

export function reserveValue(cards: number, capacity: number, normalDraw: number): number {
  // 少ない時の1枚を重視。通常ドローを阻害する枚数を抱えても加点しない。
  const limit = Math.max(1, capacity - normalDraw);
  return 0.4 * Math.sqrt(Math.min(cards, limit) / limit);
}

/** 自分のターンを終えて相手に手番が渡った時点。自分の次のドロー順は使わない。 */
export function handOutlook(core: Core, me: Player) {
  const { system, player } = core.room.rule;
  const top = system.draw.top;
  const draws = Math.max(0, Math.min(top, player.max.hand - me.hand.length));
  const reserve = reserveValue(me.hand.length, player.max.hand, top);
  const nextRound = Math.ceil((core.turn + 1) / 2);
  const rule = system.cp;
  const cp = Math.min(rule.max, rule.ceil,
    rule.init + rule.increase * (nextRound - 1) + (rule.carryover ? me.cp.current : 0));
  const discounts = new Set(me.trigger.filter(isUnitCard).map(c => c.catalog.color));
  const bases = new Set(me.field.filter(u =>
    !u.catalog.species?.includes('ウィルス') && !u.hasKeyword('進化禁止')).map(u => u.catalog.color));
  const usable = (info: Card['catalog'], cost: number) =>
    (info.type === 'unit' || (info.type === 'advanced_unit' && bases.has(info.color))) &&
    cost <= cp + Number(discounts.has(info.color));
  const playable = (card: Card) => isUnitCard(card) && !card.delta.some(d => d.effect.type === 'banned') &&
    usable(card.catalog, card.currentCost);

  // 満面では召喚余地の不足を手札事故として扱わない。
  let risk = 0;
  if (me.field.length < player.max.field && !me.hand.some(playable)) {
    risk = missProbability(me.deck.length, me.deck.filter(playable).length, draws);
    if (risk > 0 && draws > me.deck.length) {
      const hits = me.library.filter(id => {
        const info = catalog.get(id);
        return info && usable(info, info.cost);
      }).length;
      risk *= missProbability(me.library.length, hits, draws - me.deck.length);
    }
  }
  // 最良と最悪の差を1ライフ未満に抑え、手札だけでは探索の変更閾値を超えさせない。
  return { reserve, risk, value: reserve - 0.55 * risk };
}
