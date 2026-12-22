/**
 * 学習に使うデッキプール。
 * 記事と同様に「対象デッキを固定したプール」で学習させる前提。
 * デッキファイルが無い場合は、効果実装済みカードから単色デッキを自動生成する。
 */
import catalog from '@/game-data/catalog';
import type { CatalogWithHandler } from '@/game-data/factory';
import { basename } from 'node:path';
import { mulberry32, resolveFromCwd } from './env';
import { deckSet, hasDeckSet, toDeckList } from './deck-registry';

export interface DeckList {
  name: string;
  cards: string[];
  jokers: string[];
}

function isImplemented(c: CatalogWithHandler): boolean {
  const hasHandler = Object.values(c).some(v => typeof v === 'function');
  return hasHandler || c.ability.trim() === '';
}

/** デッキ本体（40枚）に入れられるカード種別。Player.initDeck が受け付けるもの */
const DECK_CARD_TYPES = new Set(['unit', 'advanced_unit', 'intercept', 'trigger']);
export const DECK_SIZE = 40;
export const JOKER_COUNT = 2;

/**
 * 学習に使えないデッキの理由を返す（空なら使える）。
 * 効果が未実装のカードはシミュレータ上で効果なしのカードとして振る舞い、
 * 「弱いカード」という誤った学習になるため、1枚でも含むデッキは使わない。
 * 枚数が足りないデッキ（ジョーカーを含む）も、本来の試合と条件が違うので使わない。
 */
export function deckProblems(d: { cards: string[]; jokers: string[] }): string[] {
  const problems: string[] = [];
  if (d.cards.length !== DECK_SIZE) problems.push(`デッキが ${d.cards.length} 枚（${DECK_SIZE} 枚必要）`);
  for (const id of new Set(d.cards)) {
    const c = catalog.get(id);
    if (!c) problems.push(`存在しないカード ${id}`);
    else if (!DECK_CARD_TYPES.has(c.type)) problems.push(`デッキに入れられない種別 ${id}（${c.type}）`);
    else if (c.species?.includes('ウィルス')) problems.push(`ウィルス ${id}`);
    else if (!isImplemented(c)) problems.push(`効果未実装 ${id}（${c.name}）`);
  }
  if (d.jokers.length !== JOKER_COUNT) problems.push(`ジョーカーが ${d.jokers.length} 枚（${JOKER_COUNT} 枚必要）`);
  if (new Set(d.jokers).size !== d.jokers.length) problems.push('ジョーカーが重複');
  for (const id of d.jokers) {
    const c = catalog.get(id);
    if (!c) problems.push(`存在しないジョーカー ${id}`);
    else if (c.type !== 'joker') problems.push(`ジョーカーでないカード ${id}（${c.type}）`);
    else if (!isImplemented(c)) problems.push(`効果未実装のジョーカー ${id}（${c.name}）`);
  }
  return problems;
}

export const isValidDeck = (d: { cards: string[]; jokers: string[] }): boolean => deckProblems(d).length === 0;

function isUsable(c: CatalogWithHandler): boolean {
  if (!DECK_CARD_TYPES.has(c.type)) return false;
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
    [...catalog.values()].filter(c => c.type === 'joker' && isImplemented(c)),
    JOKER_COUNT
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

/**
 * デッキのプールを読む。path は台帳（ml/data/decks.jsonl）のセット名（例 decks-2-holdout）か、DeckList の配列の JSON ファイル。
 * 台帳に移した古いファイル（ml/data/<セット>.json）を指していて、そのファイルが無ければ同じ名前のセットを使う
 */
export async function loadDeckPool(path: string): Promise<DeckList[]> {
  const asSet = deckSetFromPath(path);
  if (asSet !== undefined && !/[\\/]/.test(path) && !/\.jsonl?$/.test(path)) return usableDecks(deckSet(asSet).map(toDeckList));
  const file = Bun.file(resolveFromCwd(path));
  // 存在しないファイルの json() は環境によって失敗せずに止まることがあるため、先に確かめる
  if (!(await file.exists())) {
    if (asSet !== undefined) return usableDecks(deckSet(asSet).map(toDeckList));
    throw new Error(`デッキファイルが見つかりません: ${resolveFromCwd(path)}`);
  }
  const raw: unknown = await file.json();
  if (!Array.isArray(raw)) throw new Error('デッキファイルは DeckList の配列である必要があります');
  return usableDecks(raw);
}

/** path の名前（拡張子を除く）が台帳のセットなら、そのセット名 */
function deckSetFromPath(path: string): string | undefined {
  const base = basename(path).replace(/\.json$/, '');
  return hasDeckSet(base) ? base : undefined;
}

/** 未実装カード・枚数不足（ジョーカー含む）・入れられないカードを含むデッキを除く */
export function usableDecks(raw: unknown[]): DeckList[] {
  const lists = raw.filter(isDeckList);
  const decks = lists.filter(isValidDeck);
  const dropped = raw.length - decks.length;
  if (dropped > 0) {
    const reasons = new Map<string, number>();
    for (const d of lists) {
      for (const p of deckProblems(d)) {
        const kind = p.replace(/ .*$/, '');
        reasons.set(kind, (reasons.get(kind) ?? 0) + 1);
      }
    }
    const summary = [...reasons].map(([k, n]) => `${k}: ${n}`).join(', ');
    process.stderr.write(`[decks] ${decks.length}/${raw.length} decks usable, ${dropped} dropped (${summary})\n`);
  }
  if (decks.length === 0) throw new Error('有効なデッキがありません');
  return decks;
}

// ---------------------------------------------------------------------------
// 実ユーザーデッキ＋使用カードランキングからのデッキプール構築
// ---------------------------------------------------------------------------

export interface RankingEntry {
  cardId: string;
  useCount: number;
}

export interface DeckSource {
  /** 実ユーザーのデッキ（40枚・カタログに存在するもののみ採用） */
  decks: { cards: string[]; jokers: string[]; title?: string }[];
  /** 使用カードランキング（get_card_usage_ranking の結果） */
  ranking: RankingEntry[];
}

const MAX_COPIES = 3;

/** 実デッキの検証。プライバシーのためタイトル等は持たず、連番の名前を付ける */
export function sanitizeRealDecks(src: DeckSource['decks'], opts: { useTitle?: boolean } = {}): DeckList[] {
  const seen = new Set<string>();
  const names = new Set<string>();
  const out: DeckList[] = [];
  /** デッキ名（title を使う場合、重複したら「赤単 2」のように番号を付ける） */
  const nameOf = (title: string | undefined): string => {
    const base = opts.useTitle ? title?.trim() : undefined;
    if (!base) return `user-${out.length + 1}`;
    let name = base;
    for (let n = 2; names.has(name); n++) name = `${base} ${n}`;
    return name;
  };
  for (const d of src) {
    const jokers = d.jokers.filter(id => catalog.get(id)?.type === 'joker');
    if (!isValidDeck({ cards: d.cards, jokers })) continue;
    const key = [...d.cards].sort().join(',') + '|' + [...jokers].sort().join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    const name = nameOf(d.title);
    names.add(name);
    out.push({ name, cards: d.cards, jokers });
  }
  return out;
}

function weightedPick<T>(rng: () => number, items: T[], weight: (t: T) => number): T | undefined {
  const ws = items.map(t => Math.max(weight(t), 0));
  const total = ws.reduce((a, b) => a + b, 0);
  if (total <= 0) return items[Math.floor(rng() * items.length)];
  let r = rng() * total;
  for (let i = 0; i < items.length; i++) {
    r -= ws[i] ?? 0;
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

/**
 * 使用ランキングから合成デッキを作る。
 *
 * 1. 使用数で重み付けしてユニットを1枚選び、デッキの「軸」にする（主色＝軸の色）
 * 2. 30% の確率で副色を1つ足す
 * 3. 種類ごとの枠（軸を含むユニット7種・進化2種・インターセプト3種・トリガー1種）を、
 *    使用数 × 色の近さ × 種族の重なり で重み付けしたランダムで埋める
 * 4. 各3枚ずつ（13種×3＝39枚）＋ユニット1種1枚で40枚
 * 5. ジョーカーは実デッキでの採用数で重み付けして2種
 */
export function synthesizeDecks(source: DeckSource, count: number, seed: number): DeckList[] {
  const rng = mulberry32(seed);
  const usage = new Map(source.ranking.map(r => [r.cardId, r.useCount]));
  const usable = [...catalog.values()].filter(isUsable);
  const ranked = usable.filter(c => (usage.get(c.id) ?? 0) > 0);
  const pool = ranked.length >= 100 ? ranked : usable;
  const weightOf = (c: CatalogWithHandler): number => (usage.get(c.id) ?? 0) + 1;

  const jokerUse = new Map<string, number>();
  for (const d of source.decks) for (const j of d.jokers) jokerUse.set(j, (jokerUse.get(j) ?? 0) + 1);
  const jokers = [...catalog.values()].filter(c => c.type === 'joker' && isImplemented(c));

  const isUnitType = (c: CatalogWithHandler): boolean => c.type === 'unit' || c.type === 'advanced_unit';
  const decks: DeckList[] = [];

  for (let n = 0; n < count; n++) {
    const axis = weightedPick(rng, pool.filter(c => c.type === 'unit'), weightOf);
    if (!axis) break;
    const main = axis.color;
    const others = [1, 2, 3, 4, 5].filter(c => c !== main);
    const sub = rng() < 0.3 ? others[Math.floor(rng() * others.length)] : undefined;
    const species = new Map<string, number>();
    const addSpecies = (c: CatalogWithHandler): void => {
      for (const s of c.species ?? []) species.set(s, (species.get(s) ?? 0) + 1);
    };
    const chosen: CatalogWithHandler[] = [axis];
    addSpecies(axis);

    const affinity = (c: CatalogWithHandler): number => {
      const color = c.color === main ? 1 : c.color === sub ? 0.4 : c.color === 6 ? 0.3 : 0;
      const shared = (c.species ?? []).reduce((acc, s) => acc + (species.get(s) ?? 0), 0);
      return weightOf(c) * color * (1 + 0.5 * Math.min(shared, 6));
    };
    const fill = (filter: (c: CatalogWithHandler) => boolean, kinds: number): void => {
      for (let i = 0; i < kinds; i++) {
        const candidates = pool.filter(c => filter(c) && !chosen.includes(c) && affinity(c) > 0);
        const pick = weightedPick(rng, candidates, affinity);
        if (!pick) return;
        chosen.push(pick);
        addSpecies(pick);
      }
    };
    // 進化ユニットは同色のユニットが入っている場合のみ（最大2種）
    fill(c => c.type === 'unit', 6);
    fill(c => c.type === 'advanced_unit' && chosen.some(u => u.type === 'unit' && u.color === c.color), 2);
    fill(c => c.type === 'intercept', 3);
    fill(c => c.type === 'trigger', 1);
    // 枠が埋まらなかった分はユニットで補う
    fill(c => c.type === 'unit', 13 - chosen.length);
    const single = weightedPick(
      rng,
      pool.filter(c => isUnitType(c) && !chosen.includes(c) && affinity(c) > 0),
      affinity
    );
    if (chosen.length < 13 || !single) continue;

    const cards = [...chosen.flatMap(c => Array.from({ length: MAX_COPIES }, () => c.id)), single.id];
    const jokerA = weightedPick(rng, jokers, j => (jokerUse.get(j.id) ?? 0) + 1);
    const jokerB = weightedPick(
      rng,
      jokers.filter(j => j !== jokerA),
      j => (jokerUse.get(j.id) ?? 0) + 1
    );
    const deck = {
      name: `synth-${COLOR_NAMES[main] ?? main}${sub ? '+' + (COLOR_NAMES[sub] ?? sub) : ''}-${n + 1}`,
      cards,
      jokers: [jokerA, jokerB].flatMap(j => (j ? [j.id] : [])),
    };
    if (isValidDeck(deck)) decks.push(deck);
  }
  return decks;
}
