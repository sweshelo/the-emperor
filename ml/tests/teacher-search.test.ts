import '../src/env';
import { expect, test } from 'bun:test';
import type { Agent } from '../src/agents';
import { RecordingAgent } from '../src/demo';
import { runGame } from '../src/game';
import { findRoutine, namedDeck } from '../src/named-decks';
import { SearchAgent, teacherSearch } from '../src/search';

async function compare(scores: (number | undefined)[], allow = true) {
  const routine = findRoutine('routine-triangle');
  if (!routine) throw new Error('missing routine');
  const make = () => routine.make(true);
  const base = make();
  let original = -1;
  const pilot: Agent = {
    name: base.name, record: false,
    async decide(req) {
      const result = await base.decide(req);
      if (req.ctx !== 'main' || req.n < 2) return result;
      if (original >= 0) return { ...result, searchAllows: () => false };
      original = result.index;
      return { ...result, searchAllows: () => allow };
    },
  };
  const search = new SearchAgent(pilot, {
    ...teacherSearch, finishOnly: false, candidates: 2, budget: 1,
    scorer: () => scores.shift(), rollout: { self: make, opp: make },
  });
  const recorder = new RecordingAgent(search);
  const deck = namedDeck('triangle');
  let checked = false;
  const observer: Agent = {
    name: 'observer', wantsAux: true, record: false,
    async decide(req) {
      const count = recorder.steps.length;
      const result = await recorder.decide(req);
      if (original >= 0 && !checked) {
        checked = true;
        expect(recorder.steps.length).toBe(count + 1);
        expect(recorder.steps.at(-1)?.a).toBe(result.index);
        expect(result.index !== original).toBe(search.stats.overridden === 1);
      }
      return result;
    },
  };
  const rec = await runGame([deck, deck], [observer, make()], { seed: 'teacher-label', firstPlayer: 0 });
  expect(rec.error).toBeUndefined();
  expect(checked).toBe(true);
  return search.stats;
}

test('教師の元の手を差し替えてから一度だけ記録する', async () => {
  expect((await compare([0, 1, 0, 1, 0, 1])).overridden).toBe(1);
});

test('一部の配置だけで勝てる手や失敗を含む比較では変更しない', async () => {
  expect((await compare([0, 1, 0, 0, 0, 1])).overridden).toBe(0);
  expect((await compare([undefined, 1, 0, 1, 0, 1])).overridden).toBe(0);
  expect((await compare([0, 1, 0, undefined, 0, 1])).overridden).toBe(0);
});

test('禁止された候補には探索を使わない', async () => {
  expect((await compare([0, 1, 0, 1, 0, 1], false)).rollouts).toBe(0);
});
