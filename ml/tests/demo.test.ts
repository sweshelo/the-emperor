import '../src/env';
import { describe, expect, test } from 'bun:test';
import { runGame } from '../src/game';
import { RecordingAgent, filterCandidates } from '../src/demo';
import { ACTION_KINDS, type Observation } from '../src/encode';
import { ROUTINES, namedDeck } from '../src/named-decks';
import { deckProblems } from '../src/decks';

describe('named decks', () => {
  test('ルーチンのデッキがすべてシミュレータで使える', () => {
    for (const r of ROUTINES) if (r.deck) expect(deckProblems(namedDeck(r.deck))).toEqual([]);
  });
});

describe('demo recording', () => {
  test('候補の絞り込みで cf / cref / cref2 の並びがそろう', () => {
    const obs: Observation = {
      ctx: 0,
      g: [],
      src: -1,
      eid: [],
      fid: [],
      ef: [],
      cf: [[0], [1], [2]],
      cref: [10, 11, 12],
      cref2: [-1, -1, 22],
    };
    const f = filterCandidates(obs, [0, 2]);
    expect(f.cf).toEqual([[0], [2]]);
    expect(f.cref).toEqual([10, 12]);
    expect(f.cref2).toEqual([-1, 22]);
  });

  test('ルーチン同士の試合で、モデルの候補の並びに合わせた手本が記録される', async () => {
    const [red, green] = ROUTINES;
    if (!red || !green) throw new Error('routines missing');
    const pairs: [typeof red, typeof red][] = [
      [red, green],
      [green, red],
      [red, red],
    ];
    for (const [p0, p1] of pairs) {
      const a0 = new RecordingAgent(p0.make(false));
      const a1 = new RecordingAgent(p1.make(false));
      const rec = await runGame([namedDeck(p0.deck ?? 'red'), namedDeck(p1.deck ?? 'red')], [a0, a1]);
      expect(rec.error).toBeUndefined();
      for (const a of [a0, a1]) {
        expect(a.steps.length).toBeGreaterThan(10);
        for (const s of a.steps) {
          expect(s.obs.cf.length).toBeGreaterThan(1);
          expect(s.obs.cref.length).toBe(s.obs.cf.length);
          expect(s.obs.cref2.length).toBe(s.obs.cf.length);
          expect(s.a).toBeGreaterThanOrEqual(0);
          expect(s.a).toBeLessThan(s.obs.cf.length);
          // discard は候補の種類の one-hot に現れない（全部 0 の行になる）。記録には残らない
          for (const row of s.obs.cf) expect(row.slice(0, ACTION_KINDS.length).some(x => x === 1)).toBe(true);
        }
      }
    }
  }, 120_000);
});
