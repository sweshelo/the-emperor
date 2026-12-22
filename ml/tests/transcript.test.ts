import { mulberry32 } from '../src/env';
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { runGame } from '../src/game';
import { GreedyAgent } from '../src/agents';
import { HeadlessRoom } from '../src/room';
import { Player } from '@/package/core/class/Player';
import { NAMED_DECKS } from '../src/named-decks';
import { replayTranscript } from '../src/transcript';

const red = NAMED_DECKS.red;
const chinju = NAMED_DECKS.chinju;

describe('試合のシード', () => {
  test('同じシードなら山札の順とカードの ID が同じ、違うシードなら違う', () => {
    if (!chinju) throw new Error('chinju deck missing');
    const deal = (seed: string): string[] => {
      const room = new HeadlessRoom('seed', { seed });
      const p = new Player({ id: 'p0', name: 'a', deck: { cards: chinju.cards, jokers: chinju.jokers } }, room.core);
      return p.deck.map(c => `${c.id}:${c.catalogId}`);
    };
    expect(deal('a')).toEqual(deal('a'));
    expect(deal('a')).not.toEqual(deal('b'));
  });

  test('カードの ID はデッキリストの順に振られない（ID から中身が分からない）', () => {
    if (!chinju) throw new Error('chinju deck missing');
    const room = new HeadlessRoom('seed', { seed: 'order' });
    const p = new Player({ id: 'p0', name: 'a', deck: { cards: chinju.cards, jokers: chinju.jokers } }, room.core);
    const byId = [...p.deck].sort((x, y) => parseInt(x.id.split('-')[1] ?? '0', 36) - parseInt(y.id.split('-')[1] ?? '0', 36));
    expect(byId.map(c => c.catalogId)).not.toEqual(chinju.cards);
  });

  test('同じシード・同じ判断なら同じ試合になる', async () => {
    if (!red) throw new Error('red deck missing');
    // GreedyAgent は同点の手を Math.random で選ぶので、判断も揃えるために毎回シードし直す
    const play = async () => {
      Math.random = mulberry32(1);
      return runGame([red, red], [new GreedyAgent(), new GreedyAgent()], { seed: 'same', stallTimeoutMs: 60_000 });
    };
    const a = await play();
    const b = await play();
    expect(a.error).toBeUndefined();
    expect([a.winner, a.turns, a.actions, a.firstPlayer, a.seed]).toEqual([b.winner, b.turns, b.actions, b.firstPlayer, b.seed]);
  });
});

describe('書き起こしの再現', () => {
  test('okorasena の台本が最後まで再現でき、確認がすべて一致する', async () => {
    const text = await Bun.file(join(import.meta.dir, '..', 'transcripts', 'okorasena.txt')).text();
    const { driver, finished, error } = await replayTranscript(text, '1');
    expect(error).toBeUndefined();
    expect(finished).toBe(true);
    expect(driver.report.filter(r => r.kind === 'mismatch' || r.kind === 'error')).toEqual([]);
    expect(driver.report.filter(r => r.kind === 'ok').length).toBeGreaterThanOrEqual(11);
    expect(driver.demos.length).toBeGreaterThan(0);
  }, 120_000);
});
