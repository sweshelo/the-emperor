import '../src/env';
import { expect, test } from 'bun:test';
import { Player } from '@/package/core/class/Player';
import { Evolve, Intercept, Unit } from '@/package/core/class/card';
import { handOutlook, missProbability, reserveValue } from '../src/hand-outlook';
import { HeadlessRoom } from '../src/room';
import { PURPLE } from '../src/routine-purple';

function fixture() {
  const { core } = new HeadlessRoom('reserve', { seed: 'reserve' });
  core.turn = 8;
  const me = new Player({ id: 'p0', name: 'a', deck: { cards: [], jokers: [] } }, core);
  const unit = () => new Unit(me, PURPLE.nephthys);
  const other = () => new Intercept(me, PURPLE.garden);
  return { core, me, unit, other };
}

test('手札は少ないときほど1枚の価値が高く、通常ドロー枠を潰しても加点しない', () => {
  const value = (n: number) => reserveValue(n, 7, 2);
  expect(value(1) - value(0)).toBeGreaterThan(value(5) - value(4));
  expect(value(5)).toBe(value(7));
  expect(value(7)).toBe(0.4);
});

test('山札の順序を見ず、ドロー可能な枚数だけ非復元抽出する', () => {
  const { core, me, unit, other } = fixture();
  me.deck = [unit(), other(), other(), other()];
  expect(handOutlook(core, me).risk).toBeCloseTo(0.5);
  me.deck.reverse();
  expect(handOutlook(core, me).risk).toBeCloseTo(0.5);
  me.hand = Array.from({ length: 6 }, other);
  expect(handOutlook(core, me).risk).toBeCloseTo(0.75);
  me.hand.push(other());
  expect(handOutlook(core, me).risk).toBe(1);
  expect(missProbability(10, 0, 2)).toBe(1);
  expect(missProbability(10, 9, 2)).toBe(0);
});

test('手札に召喚可能なユニットがあれば山札が薄くても安全。進化には土台が必要', () => {
  const { core, me, unit, other } = fixture();
  me.deck = [other(), other()];
  me.hand = [new Evolve(me, PURPLE.purson)];
  expect(handOutlook(core, me).risk).toBe(1);
  me.field = [unit()];
  expect(handOutlook(core, me).risk).toBe(0);
  me.field = [];
  me.hand = [unit()];
  expect(handOutlook(core, me).risk).toBe(0);
});

test('山札をまたぐドローは次の山札から補う。満面では手札事故の罰を付けない', () => {
  const { core, me, unit, other } = fixture();
  me.deck = [other()];
  me.library = [PURPLE.nephthys, PURPLE.garden];
  expect(handOutlook(core, me).risk).toBeCloseTo(0.5);
  me.deck = [];
  expect(handOutlook(core, me).risk).toBe(0);
  me.library = [PURPLE.garden, PURPLE.garden];
  expect(handOutlook(core, me).risk).toBe(1);
  me.field = Array.from({ length: core.room.rule.player.max.field }, unit);
  expect(handOutlook(core, me).risk).toBe(0);
});

test('次ターンのCPを超えるカードは安全札に数えず、手札だけの評価差は1ライフ未満', () => {
  const { core, me, unit, other } = fixture();
  core.turn = 2;
  me.deck = [other(), other()];
  me.hand = [new Unit(me, PURPLE.lucifer)];
  expect(handOutlook(core, me).risk).toBe(1);
  me.hand = [];
  const empty = handOutlook(core, me).value;
  me.hand = Array.from({ length: 5 }, unit);
  expect(handOutlook(core, me).value - empty).toBeLessThan(1);
});
