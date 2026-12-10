/**
 * デッキの指定（重み `*N`・プール・mirror）の解釈。学習デッキを規定の 4 つから広げるときの土台。
 */
import '../src/env';
import { describe, expect, test } from 'bun:test';
import { generateDeckPool } from '../src/decks';
import { MIRROR_DECK, deckCandidates, deckSource, expandWeighted, namedDeck, parsePilot, splitWeight } from '../src/named-decks';
import { parseAgentSpec, parseMatchups } from '../src/fixed-eval';

const pool = generateDeckPool(1);

describe('重み', () => {
  test('末尾の *N を重みとして取り出す', () => {
    expect(splitWeight('decks-2-train*4')).toEqual({ spec: 'decks-2-train', weight: 4 });
    expect(splitWeight(' red ')).toEqual({ spec: 'red', weight: 1 });
    expect(splitWeight('routine-generic@decks-2/赤単*2')).toEqual({ spec: 'routine-generic@decks-2/赤単', weight: 2 });
    expect(() => splitWeight('red*0')).toThrow();
  });

  test('重みの数だけ並べる', () => {
    expect(expandWeighted(['red', 'pool*3'])).toEqual(['red', 'pool', 'pool', 'pool']);
  });
});

describe('デッキの候補', () => {
  test('規定のデッキは 1 つ、pool はワーカーのプール全部', async () => {
    expect(await deckCandidates('red', pool)).toEqual([namedDeck('red')]);
    expect(await deckCandidates('pool', pool)).toEqual(pool);
    const first = pool[0];
    if (!first) throw new Error('empty pool');
    expect(await deckCandidates(`pool/${first.name}`, pool)).toEqual([first]);
  });

  test('mirror と無いプールは止める', async () => {
    await expect(deckCandidates(MIRROR_DECK, pool)).rejects.toThrow();
    await expect(deckCandidates('no-such-pool-for-test', pool)).rejects.toThrow();
  });

  test('プールからは試合ごとに抽選する', async () => {
    let i = 0;
    const seq = [0, 0.99];
    const pick = await deckSource('pool', pool, () => seq[i++ % seq.length] ?? 0);
    const [first, last] = [pool[0], pool[pool.length - 1]];
    if (!first || !last) throw new Error('empty pool');
    expect(pick()).toBe(first);
    expect(pick()).toBe(last);
  });

  test('汎用ルーチンを mirror で指定できる', () => {
    expect(parsePilot('routine-generic@mirror')?.deck).toBe(MIRROR_DECK);
    expect(parsePilot('routine-generic@mirror-strict')?.strict).toBe(true);
  });
});

describe('固定評価の組', () => {
  const b = parseAgentSpec('routine-generic');
  test('プールのファイルと mirror を受け付ける', () => {
    expect(parseMatchups('decks-2-holdout:mirror,red:red', b)).toEqual([
      { a: 'decks-2-holdout', b: MIRROR_DECK },
      { a: 'red', b: 'red' },
    ]);
  });
  test('A の mirror は止める', () => {
    expect(() => parseMatchups('mirror:red', b)).toThrow();
  });
});
