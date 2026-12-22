import { expect, test } from 'bun:test';
import { refine } from './refine';
import type { Hit, Event } from './events';

const reading = (t: number, hand: number, cp: number) => ({
  t,
  hand,
  cp,
  digits: Array.from({ length: 100 }, (_, i) => (i < 50 ? 1 : 0)),
});
const drive = (t: number, name: string): Event => ({ t, side: 'opp', op: 'DR', name, score: 0.97 });
const zones = (t: number, slot: string, n: number): Hit[] =>
  Array.from({ length: n }, (_, i) => ({
    t: t + i / 60,
    slot,
    type: 'intercept',
    name: '華麗なる一族',
    score: 0.94,
  }));
test('cost and hand unchanged without a cause do not establish a special summon', () => {
  expect(refine([], [drive(4, '書神トト')], [reading(1, 3, 4), reading(4, 3, 4)], 60)[0]?.op).toBe(
    'UNIT',
  );
});
test('a stopped clock and a compatible effect support a special summon', () => {
  const result = refine(
    [],
    [drive(4, '空腹のハーピー'), drive(10, '人柱のシズク')],
    [reading(1, 6, 3), reading(4, 4, 1), reading(10, 4, 1)],
    60,
  );
  expect(result.map((e) => e.op)).toEqual(['DR', 'SS']);
});
test('two brief simultaneous copies both count and a third activation can reuse the slot', () => {
  const raw = [2, 3, 5].map((t) => ({ t, side: '?', op: 'US', score: 0.99, name: '華麗なる一族' }));
  const result = refine(
    [...zones(1, 'z0', 10), ...zones(1, 'z1', 10), ...zones(4, 'z0', 10)],
    raw,
    [],
    60,
  );
  expect(result.map((e) => e.op)).toEqual(['ST', 'ST', 'US', 'US', 'ST_EFFECT', 'US']);
});
test('a single flash is not sufficient for a set', () => {
  expect(refine(zones(1, 'z0', 1), [], [], 60)).toEqual([]);
});

test('a two-card loss and one CP discount imply a separate set before drive', () => {
  for (const [name, cost] of [
    ['空腹のハーピー', 3],
    ['道化師メイ', 2],
  ] satisfies [string, number][]) {
    const result = refine(
      [],
      [drive(4, name)],
      [reading(1.7, 6, cost), reading(3, 5, cost), reading(4, 4, 1)],
      60,
    );
    expect(result.map((e) => [e.t, e.op, e.name])).toEqual([
      [3, 'ST_REDUCE', '?'],
      [4, 'DR', name],
    ]);
  }
});
test('a discount alone, full payment, extra cards or a visible set do not imply a new set', () => {
  for (const [hand, cp] of [
    [5, 1],
    [4, 0],
    [3, 1],
  ] satisfies [number, number][]) {
    expect(
      refine(
        [],
        [drive(4, '空腹のハーピー')],
        [reading(1.7, 6, 3), reading(3, hand, cp), reading(4, hand, cp)],
        60,
      ).map((e) => e.op),
    ).toEqual(['DR']);
  }
  const visible = { t: 2, side: 'opp', op: 'SET1', name: '青1枚', score: 1 };
  expect(
    refine(
      [],
      [visible, drive(4, '空腹のハーピー')],
      [reading(1.7, 6, 3), reading(3, 4, 1), reading(4, 4, 1)],
      60,
    ).map((e) => e.op),
  ).toEqual(['SET1', 'DR']);
});
