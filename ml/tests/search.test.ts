/**
 * 対戦時の探索（src/search.ts）：メインの合法手を試して選び直せること。
 */
import '../src/env';
import { describe, expect, test } from 'bun:test';
import { runGame } from '../src/game';
import { HeadlessRoom } from '../src/room';
import { GreedyAgent, type Agent } from '../src/agents';
import { namedDeck } from '../src/named-decks';
import { SearchAgent, fallbackPotential } from '../src/search';
import { POTENTIAL_FEATURES } from '../src/potential';
import { mulberry32 } from '../src/env';

describe('SearchAgent', () => {
  test('メインの判断を探索し、合法な候補の番号を返す', async () => {
    const search = new SearchAgent(new GreedyAgent(true), {
      potential: fallbackPotential(POTENTIAL_FEATURES),
      rollout: new GreedyAgent(true),
      samples: 1,
      maxCandidates: 4,
      rolloutSteps: 3,
    });
    let searched = 0;
    const probe: Agent = {
      name: 'probe',
      record: false,
      decide: async req => {
        if (req.ctx !== 'main' || searched >= 6 || req.n < 2) return new GreedyAgent(true).decide(req);
        searched++;
        const res = await search.decide(req);
        expect(res.index).toBeGreaterThanOrEqual(0);
        expect(res.index).toBeLessThan(req.n);
        expect(res.note).toContain('探索');
        return res;
      },
    };
    Math.random = mulberry32(3);
    const rec = await runGame([namedDeck('red'), namedDeck('green')], [probe, new GreedyAgent()], {
      room: new HeadlessRoom('search-test'),
      stallTimeoutMs: 120_000,
    });
    expect(rec.error).toBeUndefined();
    expect(searched).toBeGreaterThan(0);
    expect(search.stats.searched).toBe(searched);
    expect(search.stats.failed).toBe(0);
  }, 180_000);
});
