import '../src/env';
import { describe, expect, test } from 'bun:test';
import { runGame } from '../src/game';
import { GreedyAgent, RandomAgent } from '../src/agents';
import { generateDeckPool, loadDeckPool } from '../src/decks';
import { getDims } from '../src/encode';

const DIMS = getDims();

const pool = generateDeckPool(1);

describe('headless game', () => {
  test('ランダム同士の試合が最後まで進む', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const rec = await runGame([a, b], [new RandomAgent(), new RandomAgent()]);
    expect(rec.error).toBeUndefined();
    expect(['damage', 'limit']).toContain(rec.reason);
    expect(rec.decisions).toBeGreaterThan(0);
  });

  test('Greedy はランダムにほぼ勝つ', async () => {
    let wins = 0;
    for (let i = 0; i < 10; i++) {
      const [a, b] = [pool[i % pool.length], pool[(i + 1) % pool.length]];
      if (!a || !b) throw new Error('deck pool is empty');
      const rec = await runGame([a, b], [new GreedyAgent(), new RandomAgent()]);
      if (rec.winner === 0) wins++;
    }
    expect(wins).toBeGreaterThanOrEqual(8);
  });

  test('観測の次元がモデル定義と一致する', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    let checked = false;
    await runGame([a, b], [
      {
        name: 'probe',
        record: false,
        decide: async req => {
          expect(req.obs.g.length).toBe(DIMS.global);
          req.obs.ef.forEach(f => expect(f.length).toBe(DIMS.entity));
          req.obs.cf.forEach(f => expect(f.length).toBe(DIMS.candidate));
          expect(req.obs.cref.length).toBe(req.n);
          checked = true;
          return { index: req.n - 1 };
        },
      },
      new RandomAgent(),
    ]);
    expect(checked).toBe(true);
  });
});

describe('invalid decks', () => {
  test('デッキに入れられないカードを含む試合はエラーの試合として返る', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const joker = a.jokers[0] ?? '';
    const broken = { ...a, cards: [joker, ...a.cards.slice(1)] };
    const rec = await runGame([broken, b], [new RandomAgent(), new RandomAgent()]);
    expect(rec.error).toContain('setup');
  });

  test('loadDeckPool は不正なデッキを除外する', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const broken = { ...a, name: 'broken', cards: [a.jokers[0] ?? '', ...a.cards.slice(1)] };
    const path = `/tmp/ml-pool-${Date.now()}.json`;
    await Bun.write(path, JSON.stringify([broken, b]));
    const loaded = await loadDeckPool(path);
    expect(loaded.map(d => d.name)).toEqual([b.name]);
  });
});
