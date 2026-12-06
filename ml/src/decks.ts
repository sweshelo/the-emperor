/**
 * 学習に使うデッキプール。
 * 記事と同様に「対象デッキを固定したプール」で学習させる前提。
 * デッキファイルが無い場合は、効果実装済みカードから単色デッキを自動生成する。
 */
import catalog from '@/game-data/catalog';
import type { CatalogWithHandler } from '@/game-data/factory';
import { mulberry32 } from './env';

export interface DeckList {
  name: string;
  cards: string[];
  jokers: string[];
}

function isImplemented(c: CatalogWithHandler): boolean {
  const hasHandler = Object.values(c).some(v => typeof v === 'function');
  return hasHandler || c.ability.trim() === '';
}

function isUsable(c: CatalogWithHandler): boolean {
  if (c.species?.includes('ウィルス')) return false;
  return isImplemented(c);
}

function sample<T>(rng: () => number, items: T[], n: number): T[] {
  const pool = [...items];
  const out: T[] = [];
  while (out.length < n && pool.length > 0) {
    const i = Math.floor(rng() * pool.length);
    const [picked] = pool.splice(i, 1);
    if (picked !== undefined) out.push(picked);
  }
  return out;
}

const COLOR_NAMES: Record<number, string> = { 1: 'red', 2: 'yellow', 3: 'blue', 4: 'green', 5: 'purple' };

/**
 * 単色デッキを生成する。20種×2枚＝40枚（ユニット13種・インターセプト5種・トリガー2種）。
 * 進化ユニットは合法手判定が未実装のため含めない。
 */
export function generateDeck(color: number, rng: () => number): DeckList {
  const all = [...catalog.values()].filter(isUsable);
  const ofColor = all.filter(c => c.color === color);
  const units = ofColor.filter(c => c.type === 'unit' && c.cost <= 6);
  const intercepts = ofColor.filter(c => c.type === 'intercept');
  const triggers = ofColor.filter(c => c.type === 'trigger');
  const neutralTriggers = all.filter(c => c.type === 'trigger' && c.color === 6);

  const picked = [
    ...sample(rng, units, 13),
    ...sample(rng, intercepts, 5),
    ...sample(rng, triggers.length >= 2 ? triggers : [...triggers, ...neutralTriggers], 2),
  ];
  // 足りない分はユニットで埋める
  const extra = sample(
    rng,
    units.filter(u => !picked.includes(u)),
    20 - picked.length
  );
  const cards = [...picked, ...extra].flatMap(c => [c.id, c.id]);

  const jokers = sample(
    rng,
    all.filter(c => c.type === 'joker'),
    2
  ).map(c => c.id);

  return { name: `${COLOR_NAMES[color] ?? color}-${Math.floor(rng() * 1e6)}`, cards, jokers };
}

export function generateDeckPool(seed: number, decksPerColor: number = 1): DeckList[] {
  const rng = mulberry32(seed);
  const decks: DeckList[] = [];
  for (let i = 0; i < decksPerColor; i++) {
    for (const color of [1, 2, 3, 4, 5]) decks.push(generateDeck(color, rng));
  }
  return decks;
}

function isDeckList(v: unknown): v is DeckList {
  if (typeof v !== 'object' || v === null) return false;
  if (!('name' in v) || !('cards' in v) || !('jokers' in v)) return false;
  return (
    typeof v.name === 'string' &&
    Array.isArray(v.cards) &&
    v.cards.every(c => typeof c === 'string') &&
    Array.isArray(v.jokers) &&
    v.jokers.every(c => typeof c === 'string')
  );
}

export async function loadDeckPool(path: string): Promise<DeckList[]> {
  const raw: unknown = await Bun.file(path).json();
  if (!Array.isArray(raw)) throw new Error('デッキファイルは DeckList の配列である必要があります');
  const decks = raw.filter(isDeckList);
  for (const d of decks) {
    for (const id of [...d.cards, ...d.jokers]) {
      if (!catalog.has(id)) throw new Error(`カタログに存在しないカード: ${id} (${d.name})`);
    }
  }
  return decks;
}
