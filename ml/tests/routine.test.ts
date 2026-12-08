import '../src/env';
import { describe, expect, test } from 'bun:test';
import { runGame } from '../src/game';
import { GreedyAgent } from '../src/agents';
import { deckProblems, generateDeckPool } from '../src/decks';
import { RED_MONO_DECK, RoutineAgent, evaluateBlock, samplePersonality, simulateAttacks, type BattleUnit } from '../src/routine';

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

describe('ブロックの評価（このターンの残りのアタックまで見る）', () => {
  const u = (id: string, bp: number, value = 1): BattleUnit => ({ id, bp, value });
  const best = (attacker: BattleUnit, mine: BattleUnit[], others: BattleUnit[], life = 8): string => {
    let pick = 'pass';
    let score = evaluateBlock(undefined, attacker, mine, others, life);
    for (const b of mine) {
      const s = evaluateBlock(b, attacker, mine, others, life);
      if (s > score) {
        score = s;
        pick = b.id;
      }
    }
    return pick;
  };

  test('自分 1000/5000、相手 5000/2000/2000：5000 同士の相打ちはしない', () => {
    expect(best(u('a5000', 5000), [u('m1000', 1000), u('m5000', 5000)], [u('a2000', 2000), u('b2000', 2000)])).toBe('pass');
  });

  test('自分 5000/5000、相手 5000/2000/2000：5000 で相打ちしてよい', () => {
    expect(best(u('a5000', 5000), [u('m5000', 5000), u('n5000', 5000)], [u('a2000', 2000), u('b2000', 2000)])).not.toBe('pass');
  });

  test('自分 1000/1000、相手 5000/2000/1000：相手の 1000 は相打ちでブロックする', () => {
    expect(best(u('a1000', 1000), [u('m1000', 1000), u('n1000', 1000)], [u('a5000', 5000), u('a2000', 2000)])).not.toBe('pass');
  });
});

describe('反撃の見込み（ブロッカーを残すか）', () => {
  const u = (id: string, bp: number): BattleUnit => ({ id, bp, value: 1 });
  test('ライフ 2、相手 2000 が 3 体：5000 を 1 体残せば全部止められ、残さなければ負ける', () => {
    const attackers = [u('a', 2000), u('b', 2000), u('c', 2000)];
    expect(simulateAttacks(attackers, [u('m', 5000)], 2).hp).toBe(2);
    expect(simulateAttacks(attackers, [], 2).hp).toBeLessThanOrEqual(0);
  });
});
