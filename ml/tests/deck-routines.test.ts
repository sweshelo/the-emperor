import { expect, test } from 'bun:test';
import '../src/env';
import { Unit } from '@/package/core/class/card';
import { dakkiDamage, preludeOutcome, PURPLE, purpleEvoPlaybook } from '../src/routine-purple';
import type { PlayContext } from '../src/routine-deck';

function unit(bp: number, id = '', keyword = ''): Unit {
  const u: Unit = Object.create(Unit.prototype);
  Object.defineProperties(u, {
    currentBP: { value: bp },
    catalog: { value: { id, ability: '' } },
    hasKeyword: { value: (name: string) => name === keyword },
  });
  return u;
}

test('妲己の自壊は紫5で頭打ち', () => {
  expect([0, 2, 3, 4, 5].map(dakkiDamage)).toEqual([2000, 4000, 5000, 5000, 5000]);
});

test('プレリュードでオベロン圏に残すBPは紫5で変わる', () => {
  expect(preludeOutcome(unit(5000), 4)).toBe('adjust');
  expect(preludeOutcome(unit(5000), 5)).toBe('kill');
  expect(preludeOutcome(unit(8000), 4)).toBe('other');
  expect(preludeOutcome(unit(8000), 5)).toBe('adjust');
  expect(preludeOutcome(unit(7000, '', '秩序の盾'), 4)).toBe('other');
});

test('重いカードの代替候補でもマスティマをプルソンの進化元にしない', () => {
  const specs = [
    { kind: 'drive', card: unit(6000, PURPLE.eris) },
    { kind: 'evolve', card: unit(6000, PURPLE.purson), card2: unit(5000, PURPLE.mastema) },
    { kind: 'drive', card: unit(4000, PURPLE.nephthys) },
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mock: any = {
    req: { ctx: 'main', specs },
    me: { purple: 3, deck: [], hand: [], field: [], trigger: [], opponent: { field: [] } },
    find: (pred: (s: unknown) => boolean) => specs.findIndex(pred),
    tag: (i: number) => i,
  };
  const ctx: PlayContext = mock;
  expect(purpleEvoPlaybook.main?.(ctx)).toBe(2);
});


test('進化紫は有効な代替がある時だけ空振りイシスを温存する', () => {
  const isis = { kind: 'drive', card: unit(4000, PURPLE.isis) } satisfies import('../src/encode').CandidateSpec;
  const forbidden = { kind: 'evolve', card: unit(6000, PURPLE.purson), card2: unit(5000, PURPLE.mastema) };
  const specs = [isis, forbidden];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mock: any = { req: { ctx: 'main', specs }, me: { purple: 3, field: [], opponent: { field: [] } } };
  const ctx: PlayContext = mock;
  const allowed = purpleEvoPlaybook.restrict;
  expect(allowed?.(ctx, isis)).toBe(true);
  specs.push({ kind: 'drive', card: unit(4000, PURPLE.nephthys) });
  expect(allowed?.(ctx, isis)).toBe(false);
});

test('紫3でもプルソンで追加補充できる時は進化を優先する', () => {
  const specs = [{ kind: 'evolve', card: unit(6000, PURPLE.purson), card2: unit(4000, PURPLE.nephthys) }];
  const deck = [{ catalog: { type: 'intercept' } }];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mock: any = {
    req: { ctx: 'main', specs }, memo: new Map(),
    me: { purple: 3, deck, hand: [], field: [], trigger: [], opponent: { field: [] } },
    find: () => -1, tag: (i: number) => i,
  };
  const ctx: PlayContext = mock;
  expect(purpleEvoPlaybook.main?.(ctx)).toBe(0);
  deck.pop();
  expect(purpleEvoPlaybook.main?.(ctx)).toBe(-1);
});
