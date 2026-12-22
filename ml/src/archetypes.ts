/**
 * デッキの「主軸」（アーキタイプ）。
 *
 * 学習そのものには使わない（モデルに「このデッキは○○」と教えることはしない）。使い道は 2 つだけ:
 * - 対戦相手のプールの重み付け: `<プール>#<主軸>` で、主軸のキーカードを含むデッキだけを引く（例 routine-generic@decks-2#joka*3）
 * - 評価の内訳: 相手の主軸ごとの勝率（fixed-eval の --by-archetype）
 *
 * 相手がキーカードを実際に使ってこないと、それへの対応は学べない。ここに無いカードも `#<カードID>` で指定できる。
 * 新しい主軸は ARCHETYPES に 1 行足す（キーカードのどれか 1 枚を含めばその主軸）。
 */
import catalog from '@/game-data/catalog';
import type { DeckList } from './decks';

export interface Archetype {
  name: string;
  /** どれか 1 枚を含めばこの主軸 */
  keyCards: string[];
  /** 説明（ログ・README 用） */
  note: string;
}

export const ARCHETYPES: Archetype[] = [
  { name: 'joka', keyCards: ['1-4-224'], note: '始世姫ジョカ: 相手の盤面が 4 体以上なら全破壊、3 体以下なら Lv2 以上を破壊' },
  { name: 'oberon', keyCards: ['2-2-031'], note: '妖精王オベロン: 紫ゲージ 3 以上で相手全体の基本 BP -3000' },
  { name: 'heavens', keyCards: ['2-3-010'], note: '天竜ヘブンズドラゴン: ドラゴン以外の全ユニットを消滅' },
  {
    name: 'liveonstage',
    keyCards: ['1-3-126'],
    note: 'ライブオンステージ: 相手の盤面 3 体以上・自分 2 体以下でドローと CP+2',
  },
];

export function findArchetype(name: string): Archetype | undefined {
  return ARCHETYPES.find(a => a.name === name);
}

/** `#` の後ろの指定（主軸の名前かカード ID）をキーカードの一覧に直す */
export function keyCardsOf(filter: string): string[] {
  const a = findArchetype(filter);
  if (a) return a.keyCards;
  if (catalog.has(filter)) return [filter];
  throw new Error(`主軸 ${filter} はありません（${ARCHETYPES.map(x => x.name).join(', ')}、またはカード ID）`);
}

export function deckHasAny(deck: DeckList, cards: readonly string[]): boolean {
  return deck.cards.some(c => cards.includes(c));
}

/** デッキの主軸の一覧（複数に当てはまることも、どれにも当てはまらないこともある） */
export function archetypesOf(deck: DeckList): string[] {
  return ARCHETYPES.filter(a => deckHasAny(deck, a.keyCards)).map(a => a.name);
}

/** 評価の内訳に使う 1 つのラベル（当てはまらなければ other、複数なら + でつなぐ） */
export function archetypeLabel(deck: DeckList): string {
  const tags = archetypesOf(deck);
  return tags.length ? tags.join('+') : 'other';
}

/** プールを主軸で絞る */
export function filterByArchetype(decks: DeckList[], filter: string): DeckList[] {
  const keys = keyCardsOf(filter);
  return decks.filter(d => deckHasAny(d, keys));
}
