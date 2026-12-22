import '../src/env';
import { expect, test } from 'bun:test';
import { Unit } from '@/package/core/class/card';
import { blendedLifeDiff, projectedLife } from '../src/search';

function unit(bp: number, keyword = '', active = true, cost = 3): Unit {
  const u: Unit = Object.create(Unit.prototype);
  Object.defineProperties(u, {
    currentBP: { value: bp },
    active: { value: active },
    catalog: { value: { cost } },
    hasKeyword: { value: (name: string) => name === keyword },
    delta: { value: [{ effect: { type: 'keyword', name: keyword, cost: 3 } }] },
  });
  return u;
}

const board = (current: number, ...field: Unit[]) => ({ life: { current, max: 7 }, field });

test('最大BPの壁を超えた攻撃だけを数え、同じ壁で複数回防御する', () => {
  const defense = board(5, unit(2000), unit(5000));
  const offense = board(5, unit(5000), unit(4000), unit(6000), unit(7000));
  expect(projectedLife(defense, offense)).toBe(3);
});

test('行動権と攻撃・防御の禁止を反映し、残りライフを下限0にする', () => {
  const defense = board(4, unit(9000, '防御禁止'), unit(9000, '', false));
  const offense = board(5, unit(3000), unit(4000, '攻撃禁止'), unit(5000, '行動制限'), unit(7000, '', false));
  expect(projectedLife(defense, offense)).toBe(3);
  expect(projectedLife(board(1), board(5, unit(1000), unit(2000)))).toBe(0);
});

test('次元干渉と強制防御で攻撃ごとに壁が変わる', () => {
  const offense = board(5, unit(5000, '次元干渉'), unit(5000));
  expect(projectedLife(board(5, unit(6000)), offense)).toBe(4);
  expect(projectedLife(board(5, unit(6000, '', true, 2)), offense)).toBe(5);
  expect(projectedLife(board(5, unit(6000), unit(2000, '強制防御')), offense)).toBe(3);
});

test('双方から独立に失点を見積もり、実ライフ差と半々で合成する', () => {
  const a = board(3, unit(6000), unit(4000, '防御禁止'));
  const b = board(5, unit(7000, '防御禁止'), unit(3000));
  expect(projectedLife(a, b)).toBe(2);
  expect(projectedLife(b, a)).toBe(3);
  expect(blendedLifeDiff(a, b)).toBe(-1.5);
  expect(blendedLifeDiff(b, a)).toBe(1.5);
});
