/**
 * デッキの台帳。デッキの中身と付帯情報は、すべて台帳に 1 行 1 デッキ（JSONL）で置く。台帳は 2 つのファイルからなり、書式は同じ:
 * - ml/decks/named.jsonl  git で管理する。規定のデッキ（セット named）だけ。実ユーザーのデッキや DB の ID は入れない
 * - ml/data/decks.jsonl   手元だけ（ml/data は .gitignore）。実ユーザーのデッキ（decks-2 など）を含むそれ以外のすべて
 * 2 つを合わせて 1 つの台帳として読む（key は両方を通して一意）。手元の方が無ければ規定のデッキだけになる。
 *
 * 1 行の項目:
 * - key       一意な名前（英数字）。規定のデッキは red / green / hitomi / blue / chinju
 * - name      表示名。aliases は同じデッキの別名（元のファイルでの名前など）。`<セット>/<名前>` の指定は name・aliases・key のどれでも引ける
 * - sets      所属するまとまり。`named`（規定のデッキ）、`decks-2`、`decks-2-train`、`decks-2-holdout`、`new-decks`、
 *             `decks-claude`、`archetypes` など。デッキの指定（`routine-generic@decks-2-train` など）のプール名はこのセット名
 * - routine   このデッキを回す専用ルーチン（named-decks.ts の ROUTINES の名前）
 * - description / plan / keycards / combo  デッキの説明・狙い・キーカード・コンボ
 * - source    どのファイルから移したか。meta はデータベースの ID・作成日など
 * - cards / jokers  中身（40 枚と 2 枚）
 *
 * 規定のデッキやセットは起動時に同期で読む（NAMED_DECKS などが定数として使われているため）。
 * セットを書き換える道具（split-decks.ts・archetype-decks.ts）は writeDeckSet を使う。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeckList } from './decks';

/** git で管理する台帳（規定のデッキ） */
export const NAMED_DECKS_FILE = join(import.meta.dir, '..', 'decks', 'named.jsonl');
/** 手元だけの台帳（実ユーザーのデッキを含む。新しく足すデッキはこちらに入る） */
export const DECKS_FILE = join(import.meta.dir, '..', 'data', 'decks.jsonl');
const DECK_FILES = [NAMED_DECKS_FILE, DECKS_FILE];

/** ランクマッチ（ranked.ts）で AI が順に使うデッキ（台帳の key）。人に見せる既定のデッキ（export-default-decks.ts）もこれ */
export const RANKED_DECKS = [
  'kok', 'bukubu', 'kok-rp', 'bushin', 'red', 'kok-rp-dakki', 'bushin-crusade', 'hitomi', 'green', 'blue',
] as const;

export interface DeckEntry extends DeckList {
  key: string;
  aliases?: string[];
  sets: string[];
  routine?: string;
  description?: string;
  plan?: string;
  keycards?: unknown;
  combo?: unknown;
  source?: string[];
  meta?: Record<string, unknown>;
  /**
   * セットの中での並び（セット名 → 番号）。無いセットはファイルの順。
   * プールからシードで 1 つ選ぶ評価（fixed-eval）は並びで結果が変わるので、元のファイルの並びをここで保つ
   */
  order?: Record<string, number>;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(x => typeof x === 'string');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function optString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** 1 行を DeckEntry に直す（形が違えば理由つきで失敗） */
export function parseDeckEntry(line: string, where: string): DeckEntry {
  const v: unknown = JSON.parse(line);
  if (!isRecord(v)) throw new Error(`${where}: オブジェクトではありません`);
  const { key, name, sets, cards, jokers, aliases, source, meta } = v;
  if (typeof key !== 'string' || !key) throw new Error(`${where}: key がありません`);
  if (typeof name !== 'string') throw new Error(`${where} (${key}): name がありません`);
  // sets は省略できる（どのセットにも入らない。規定のデッキのファイルでは named に入る）
  if (sets !== undefined && !isStringArray(sets)) throw new Error(`${where} (${key}): sets は文字列の配列です`);
  if (!isStringArray(cards) || !isStringArray(jokers)) throw new Error(`${where} (${key}): cards / jokers は文字列の配列です`);
  if (aliases !== undefined && !isStringArray(aliases)) throw new Error(`${where} (${key}): aliases は文字列の配列です`);
  if (source !== undefined && !isStringArray(source)) throw new Error(`${where} (${key}): source は文字列の配列です`);
  const entry: DeckEntry = { key, name, sets: sets ?? [], cards, jokers };
  if (aliases?.length) entry.aliases = aliases;
  const routine = optString(v.routine);
  if (routine) entry.routine = routine;
  const description = optString(v.description);
  if (description) entry.description = description;
  const plan = optString(v.plan);
  if (plan) entry.plan = plan;
  if (v.keycards !== undefined) entry.keycards = v.keycards;
  if (v.combo !== undefined) entry.combo = v.combo;
  if (source?.length) entry.source = source;
  if (isRecord(meta)) entry.meta = meta;
  if (v.order !== undefined) {
    if (!isRecord(v.order)) throw new Error(`${where} (${key}): order はセット名 → 番号のオブジェクトです`);
    const order: Record<string, number> = {};
    for (const [s, n] of Object.entries(v.order)) {
      if (typeof n !== 'number') throw new Error(`${where} (${key}): order.${s} は数です`);
      order[s] = n;
    }
    entry.order = order;
  }
  return entry;
}

export function parseDeckEntries(text: string, file: string = DECKS_FILE): DeckEntry[] {
  const entries: DeckEntry[] = [];
  const keys = new Set<string>();
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const e = parseDeckEntry(line, `${file}:${i + 1}`);
    if (keys.has(e.key)) throw new Error(`${file}:${i + 1}: key ${e.key} が重複しています`);
    keys.add(e.key);
    entries.push(e);
  });
  return entries;
}

/** どのファイルから読んだか（書き戻す先） */
const origins = new WeakMap<DeckEntry, string>();

function readDeckFiles(): DeckEntry[] {
  const entries: DeckEntry[] = [];
  const keys = new Map<string, string>();
  for (const file of DECK_FILES) {
    if (!existsSync(file)) continue;
    for (const e of parseDeckEntries(readFileSync(file, 'utf8'), file)) {
      const other = keys.get(e.key);
      if (other) throw new Error(`key ${e.key} が ${other} と ${file} の両方にあります`);
      keys.set(e.key, file);
      origins.set(e, file);
      // 規定のデッキのファイルに書いたデッキは、sets に書かなくても named に入る（手で 1 行足せば使える）
      if (file === NAMED_DECKS_FILE && !e.sets.includes('named')) e.sets = [...e.sets, 'named'];
      entries.push(e);
    }
  }
  if (entries.length === 0) throw new Error(`デッキの台帳がありません: ${DECK_FILES.join(', ')}`);
  return entries;
}

let cache: DeckEntry[] | undefined;

/** 台帳の全デッキ（規定のデッキ → 手元の台帳、それぞれファイルの順） */
export function allDecks(): DeckEntry[] {
  cache ??= readDeckFiles();
  return cache;
}

/** 試合で使う形（名前・40 枚・ジョーカー）に直す */
export function toDeckList(e: DeckEntry): DeckList {
  return { name: e.name, cards: [...e.cards], jokers: [...e.jokers] };
}

export function hasDeckSet(set: string): boolean {
  return allDecks().some(e => e.sets.includes(set));
}

/** セットに属するデッキ（order があればその順、無ければファイルの順） */
export function deckSet(set: string, entries: DeckEntry[] = allDecks()): DeckEntry[] {
  return entries
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.sets.includes(set))
    .sort((a, b) => (a.e.order?.[set] ?? Infinity) - (b.e.order?.[set] ?? Infinity) || a.i - b.i)
    .map(({ e }) => e);
}

export function deckSetNames(): string[] {
  return [...new Set(allDecks().flatMap(e => e.sets))];
}

/** key・name・aliases のどれかが一致するか */
export function matchesDeck(e: DeckEntry, name: string): boolean {
  return e.key === name || e.name === name || (e.aliases?.includes(name) ?? false);
}

/**
 * プールから読んだデッキ（名前は台帳の name）が、指定の名前に当たるか。台帳の aliases・key でも当たる
 * （例 decks-2 の「赤単」は台帳では red「赤単ラー」の別名）
 */
export function deckNameMatches(deckName: string, wanted: string): boolean {
  if (deckName === wanted) return true;
  return allDecks().some(e => e.name === deckName && matchesDeck(e, wanted));
}

/**
 * key か名前でデッキを 1 つ探す。key が優先。名前が複数のデッキに当たるときは失敗する（key で指定する）
 */
export function findDeck(name: string, decks: DeckEntry[] = allDecks()): DeckEntry | undefined {
  const byKey = decks.find(e => e.key === name);
  if (byKey) return byKey;
  const hits = decks.filter(e => matchesDeck(e, name));
  if (hits.length > 1) {
    throw new Error(`デッキ名 ${name} は複数のデッキに当たります（key で指定してください: ${hits.map(e => e.key).join(', ')}）`);
  }
  return hits[0];
}

/** key でデッキを取り出す（無ければ失敗）。ルーチンの規定のデッキなどに使う */
export function registryDeck(key: string): DeckList {
  const e = allDecks().find(x => x.key === key);
  if (!e) throw new Error(`デッキ ${key} が台帳（${DECK_FILES.join(', ')}）にありません`);
  return toDeckList(e);
}

function cardSignature(d: { cards: string[]; jokers: string[] }): string {
  return `${[...d.cards].sort().join(',')}|${[...d.jokers].sort().join(',')}`;
}

export function formatDeckEntries(entries: DeckEntry[]): string {
  const order: (keyof DeckEntry)[] = [
    'key', 'name', 'aliases', 'sets', 'order', 'routine', 'description', 'plan', 'keycards', 'combo', 'source', 'meta', 'cards', 'jokers',
  ];
  return entries
    .map(e => {
      const o: Record<string, unknown> = {};
      for (const k of order) if (e[k] !== undefined) o[k] = e[k];
      return JSON.stringify(o);
    })
    .join('\n') + '\n';
}

/**
 * セットの中身を decks に置き換えて台帳に書き戻す。
 * 同じ中身（カードとジョーカーが同じ）のデッキが台帳にあればそれにセットを足し、無ければ `<セット>-<番号>` の key で足す。
 * どのセットにも属さなくなったデッキは消す
 */
export async function writeDeckSet(set: string, decks: DeckList[], source: string): Promise<void> {
  const entries = readDeckFiles();
  for (const e of entries) {
    e.sets = e.sets.filter(s => s !== set);
    if (e.order) {
      const { [set]: _dropped, ...rest } = e.order;
      e.order = Object.keys(rest).length ? rest : undefined;
    }
  }
  const bySig = new Map(entries.map(e => [cardSignature(e), e]));
  const keys = new Set(entries.map(e => e.key));
  let n = 0;
  for (const [i, d] of decks.entries()) {
    const found = bySig.get(cardSignature(d));
    if (found) {
      found.sets.push(set);
      found.order = { ...found.order, [set]: i };
      if (d.name !== found.name && !found.aliases?.includes(d.name)) found.aliases = [...(found.aliases ?? []), d.name];
      continue;
    }
    let key: string;
    do key = `${set}-${String(++n).padStart(2, '0')}`;
    while (keys.has(key));
    keys.add(key);
    const e: DeckEntry = {
      key,
      name: d.name,
      sets: [set],
      order: { [set]: i },
      source: [source],
      cards: [...d.cards],
      jokers: [...d.jokers],
    };
    entries.push(e);
    bySig.set(cardSignature(e), e);
  }
  // 新しいデッキは手元の台帳へ。規定のデッキは named から外れても消さない（コードが key で引くため）
  for (const file of DECK_FILES) {
    const mine = entries.filter(e => (origins.get(e) ?? DECKS_FILE) === file);
    const keep = mine.filter(e => e.sets.length > 0 || file === NAMED_DECKS_FILE);
    if (keep.length > 0 || existsSync(file)) await Bun.write(file, formatDeckEntries(keep));
  }
  cache = undefined;
}
