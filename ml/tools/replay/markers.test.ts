import { test, expect } from 'bun:test';
import { Opening } from './opening';
import { Combat, combatEvents, type Signal } from './combat';
import { frames } from './vision';

test('no redraw on a repeated hand, transition flash or subsequent normal draw', () => {
  const o = new Opening();
  for (let i = 0; i < 50; i++) {
    const t = i / 60;
    const names = i === 6 ? [] : i < 40 ? ['A', 'B', 'C', 'D'] : ['E', 'F', 'G', 'H'];
    o.push(
      t,
      i < 20,
      names.map((name, j) => ({ t, name, type: 'unit', slot: 'h' + j, score: 0.9 })),
    );
  }
  expect(o.events().map((e) => e.op)).toEqual(['INITIAL', 'KEEP']);
});
test('BLOCK needs a preceding opposing attack, repeated frames produce one event', () => {
  const group = (t: number, op: string, side: string): Signal[] =>
    Array.from({ length: 8 }, (_, i) => ({
      t: t + i / 60,
      op,
      side,
      x: 200,
      y: 120,
      name: 'A',
      score: 0.95,
    }));
  expect(
    combatEvents(
      [
        ...group(1, 'BK', 'me'),
        ...group(2, 'AT', 'opp'),
        ...group(3, 'BK', 'opp'),
        ...group(4, 'BK', 'me'),
      ],
      60,
    ).map((e) => e.op),
  ).toEqual(['AT', 'BK']);
});
const clip = 'ml/movies/怒らせるな.mp4';
test.skipIf(!Bun.file(clip).size || !process.env.FFMPEG)(
  'replay excerpts cover incoming attacks and BLOCK',
  async () => {
    const actual: string[] = [];
    for (const [start, length] of [
      [73, 2],
      [103, 3],
      [215, 4],
    ] satisfies [number, number][]) {
      const c = new Combat(60);
      let i = 0;
      for await (const f of frames(clip, start, 60, length)) c.push(f, start + i++ / 60);
      actual.push(...combatEvents(c.signals, 60).map((e) => [e.side, e.op, e.name].join(' ')));
    }
    expect(actual).toEqual([
      'opp AT ブラック白虎',
      'opp AT シザードール',
      'me AT 見習い魔導士リーナ',
      'opp BK ブラック白虎',
    ]);
  },
  30000,
);
