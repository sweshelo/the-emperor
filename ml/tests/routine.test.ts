import '../src/env';
import { describe, expect, test } from 'bun:test';
import { runGame } from '../src/game';
import { GreedyAgent } from '../src/agents';
import { deckProblems, generateDeckPool } from '../src/decks';
import { RED_MONO_DECK, RoutineAgent, samplePersonality } from '../src/routine';

const pool = generateDeckPool(1);

describe('routine agent', () => {
  test('規定のデッキがシミュレータで使える', () => {
    expect(deckProblems(RED_MONO_DECK)).toEqual([]);
  });

  test('ルーチン（性格抽選あり）で試合が最後まで進み、リリスかラーを出す', async () => {
    let played = 0;
    for (let i = 0; i < 6; i++) {
      const opp = pool[i % pool.length];
      if (!opp) throw new Error('deck pool is empty');
      const agent = new RoutineAgent(samplePersonality());
      const rec = await runGame([RED_MONO_DECK, opp], [agent, new GreedyAgent()]);
      expect(rec.error).toBeUndefined();
      played += agent.stats.lilith + agent.stats.ra;
    }
    expect(played).toBeGreaterThan(0);
  });
});
