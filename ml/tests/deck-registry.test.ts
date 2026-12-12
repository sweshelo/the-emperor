import { describe, expect, test } from 'bun:test';
import {
  allDecks,
  deckNameMatches,
  deckSet,
  findDeck,
  formatDeckEntries,
  parseDeckEntries,
} from '../src/deck-registry';
import { NAMED_DECKS, deckCandidates } from '../src/named-decks';
import { deckProblems, loadDeckPool } from '../src/decks';

describe('デッキの台帳（ml/data/decks.jsonl）', () => {
  test('key は一意で、規定のデッキは 40 枚・ジョーカー 2 枚で使える', () => {
    const keys = allDecks().map(e => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    // 専用ルーチンのある 5 つが先頭（順は order.named）。その後ろに手で足したデッキが続いてよい
    expect(Object.keys(NAMED_DECKS).slice(0, 5)).toEqual(['red', 'green', 'hitomi', 'blue', 'chinju']);
    for (const d of Object.values(NAMED_DECKS)) expect(deckProblems(d)).toEqual([]);
  });

  test('セットの大きさ（手本用と評価用は decks-2 の一部）', () => {
    expect(deckSet('decks-2')).toHaveLength(33);
    expect(deckSet('decks-2-train')).toHaveLength(24);
    expect(deckSet('decks-2-holdout')).toHaveLength(6);
    for (const e of [...deckSet('decks-2-train'), ...deckSet('decks-2-holdout')]) expect(e.sets).toContain('decks-2');
  });

  test('セットの指定は元のファイルでの名前（別名）でも引ける', async () => {
    const [red] = await deckCandidates('decks-2/赤単', []);
    expect(red?.cards).toEqual(NAMED_DECKS.red?.cards ?? []);
    const [chinju] = await deckCandidates('decks-2-train/怒珍', []);
    expect(chinju?.cards).toEqual(NAMED_DECKS.chinju?.cards ?? []);
    expect((await deckCandidates('new-decks/chinju', []))[0]?.name).toBe('珍獣');
    expect(deckNameMatches('赤単ラー', '赤単')).toBe(true);
  });

  test('元のファイルのパス（ml/data/<セット>.json）を渡しても、同じ名前のセットを読む', async () => {
    const decks = await loadDeckPool('ml/data/decks-2-holdout.json');
    expect(decks.map(d => d.name)).toEqual(deckSet('decks-2-holdout').map(e => e.name));
  });

  test('名前が複数のデッキに当たるときは key での指定を求める', () => {
    expect(() => findDeck('ヒトミデメテル')).toThrow(/key/);
    expect(findDeck('hitomi')?.key).toBe('hitomi');
  });

  test('書き出しと読み込みで中身が変わらない', () => {
    const text = formatDeckEntries(allDecks());
    expect(parseDeckEntries(text)).toEqual(allDecks());
  });
});
