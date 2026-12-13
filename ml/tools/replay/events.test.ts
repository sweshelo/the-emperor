import { test, expect } from 'bun:test';
import { compare, decode, type Hit } from './events';

function hit(t: number, slot: string, name: string, score = 0.99): Hit {
  return { t, slot, name, score, type: 'unit' };
}

test('slot compaction preserves a set and later replay is separate', () => {
  const hits = Array.from({ length: 16 }, (_, i) => hit(i / 10, i < 8 ? 'z1' : 'z0', 'A'));
  hits.push(hit(2, 'center', 'A'), hit(2.1, 'center', 'A'));
  hits.push(...Array.from({ length: 8 }, (_, i) => hit(6 + i / 10, 'z0', 'A')));
  expect(decode(hits, 10).map((e) => [e.side, e.op])).toEqual([
    ['me', 'ST'],
    ['me', 'US'],
    ['me', 'ST'],
  ]);
});
test('life ignores cutaways and short flashes', () => {
  const hits = ['8', '8', '8', '8', '8', '0', '0', '2', '7', '7', '7', '7', '7', '7'].map((v, i) =>
    hit(i / 10, 'life', v),
  );
  expect(decode(hits, 10).map((e) => e.name)).toEqual(['7']);
});
test('one detection cannot score twice and timestamps matter', () => {
  const events = decode([hit(5, 'opp', 'A'), hit(5.1, 'opp', 'A'), hit(9, 'me', 'B')], 10);
  expect(compare(events, '5 R1 opp DR A\n5 R1 opp DR A\n11 R1 me DR B')).toContain(
    '一致 1 / 目視 3 / 自動 2',
  );
});
test('OR requires duplicate unit and a shift', () => {
  const hits = [
    hit(1, 'h0', 'A'),
    hit(1, 'h1', 'A'),
    hit(1, 'h2', 'B'),
    hit(1.1, 'h0', 'A'),
    hit(1.1, 'h1', 'B'),
  ];
  expect(decode(hits, 10).map((e) => e.op)).toEqual(['OR']);
  expect(decode(hits.slice(1), 10)).toEqual([]);
});
