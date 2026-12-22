/**
 * 名前で指定できる規定のデッキと、そのデッキを回すルーチンの対応。
 * デッキの中身は台帳 ml/data/decks.jsonl（deck-registry.ts）にあり、規定のデッキはセット named のもの。
 *
 * モデル側のデッキ指定（ワーカーの modelDecks）、同じデッキでの評価、模倣学習のデータ作りで共通に使う。
 * 新しい色のデッキとルーチンを足すときは、台帳に sets: ["named"] の行を足し、ここの ROUTINES に 1 行足す。
 */
import type { Agent } from './agents';
import { join } from 'node:path';
import { loadDeckPool, usableDecks, type DeckList } from './decks';
import { deckSet, findDeck, hasDeckSet, toDeckList } from './deck-registry';
import { filterByArchetype } from './archetypes';
import { GenericRoutineAgent, STRICT_GENERIC_PERSONALITY, sampleGenericPersonality } from './routine-generic';
import { RoutineAgent, STRICT_PERSONALITY, samplePersonality } from './routine';
import {
  GreenRoutineAgent,
  STRICT_GREEN_PERSONALITY,
  sampleGreenPersonality,
} from './routine-green';
import {
  HitomiRoutineAgent,
  STRICT_HITOMI_PERSONALITY,
  sampleHitomiPersonality,
} from './routine-hitomi';
import {
  BlueRoutineAgent,
  STRICT_BLUE_PERSONALITY,
  sampleBluePersonality,
} from './routine-blue';
import {
  ChinjuRoutineAgent,
  STRICT_CHINJU_PERSONALITY,
  sampleChinjuPersonality,
} from './routine-chinju';
import { makeBushin } from './routine-bushin';
import { makeShiseiju } from './routine-shiseiju';
import { makeHimiko } from './routine-himiko';
import { makeBukubu } from './routine-bukubu';
import { makeKok } from './routine-kok';
import { makePurple, makePurpleEvo } from './routine-purple';
import { makeTriangle } from './routine-triangle';
import { makeWarrior } from './routine-warrior';

/** 規定のデッキ（台帳のセット named。key → デッキ） */
export const NAMED_DECKS: Record<string, DeckList> = Object.fromEntries(deckSet('named').map(e => [e.key, toDeckList(e)]));

export interface RoutineDef {
  /** ワーカーの相手名（`${name}-strict` で性格を固定） */
  name: string;
  /** このルーチンが回すデッキ（NAMED_DECKS の名前）。汎用ルーチンは持たない（`name@デッキ` で指定する） */
  deck?: string;
  /** strict: 性格を固定（評価用）。false: 試合ごとに性格を抽選 */
  make: (strict: boolean) => Agent;
}

export const ROUTINES: RoutineDef[] = [
  {
    name: 'routine',
    deck: 'red',
    make: strict => new RoutineAgent(strict ? STRICT_PERSONALITY : samplePersonality()),
  },
  {
    name: 'routine-green',
    deck: 'green',
    make: strict => new GreenRoutineAgent(strict ? STRICT_GREEN_PERSONALITY : sampleGreenPersonality()),
  },
  {
    name: 'routine-hitomi',
    deck: 'hitomi',
    make: strict => new HitomiRoutineAgent(strict ? STRICT_HITOMI_PERSONALITY : sampleHitomiPersonality()),
  },
  {
    name: 'routine-blue',
    deck: 'blue',
    make: strict => new BlueRoutineAgent(strict ? STRICT_BLUE_PERSONALITY : sampleBluePersonality()),
  },
  {
    name: 'routine-chinju',
    deck: 'chinju',
    make: strict => new ChinjuRoutineAgent(strict ? STRICT_CHINJU_PERSONALITY : sampleChinjuPersonality()),
  },
  // デッキ専用 playbook（routine-deck.ts の枠。ml/docs/deck-routines.md）。バリエーションは `routine-bushin@bushin-crusade` のように指定する
  { name: 'routine-bushin', deck: 'bushin', make: makeBushin },
  { name: 'routine-shiseiju', deck: 'shiseiju-tetra', make: makeShiseiju },
  { name: 'routine-himiko', deck: 'himiko', make: makeHimiko },
  { name: 'routine-bukubu', deck: 'bukubu', make: makeBukubu },
  { name: 'routine-kok', deck: 'kok', make: makeKok },
  { name: 'routine-purple', deck: 'purple', make: makePurple },
  { name: 'routine-purple-evo', deck: 'purple-evo', make: makePurpleEvo },
  { name: 'routine-triangle', deck: 'triangle', make: makeTriangle },
  { name: 'routine-warrior', deck: 'warrior', make: makeWarrior },
  {
    name: 'routine-generic',
    make: strict => new GenericRoutineAgent(strict ? STRICT_GENERIC_PERSONALITY : sampleGenericPersonality()),
  },
];

/**
 * 相手の席のデッキに使う特別な名前。その試合のモデル（または相手のパイロット）と同じデッキを使う（ミラー）。
 * 例 routine-generic@mirror は、モデルが何のデッキを引いても汎用ルーチンが同じデッキで戦う
 */
export const MIRROR_DECK = 'mirror';

/**
 * 末尾の `*N` を重みとして取り出す（例 decks-2-train*3 → decks-2-train, 3）。
 * デッキ・パイロットの一覧は、ここで項目を N 回並べたものとして抽選する
 */
export function splitWeight(spec: string): { spec: string; weight: number } {
  const m = /^(.*)\*(\d+)$/.exec(spec.trim());
  if (!m || m[1] === undefined || m[2] === undefined) return { spec: spec.trim(), weight: 1 };
  const weight = Number(m[2]);
  if (!Number.isInteger(weight) || weight < 1) throw new Error(`重みは 1 以上の整数です: ${spec}`);
  return { spec: m[1].trim(), weight };
}

/** 重み付きの一覧を、項目を重みの数だけ並べた一覧に直す */
export function expandWeighted(specs: string[]): string[] {
  return specs.flatMap(s => {
    const { spec, weight } = splitWeight(s);
    return Array.from({ length: weight }, () => spec);
  });
}

export function findRoutine(name: string): RoutineDef | undefined {
  return ROUTINES.find(r => r.name === name);
}

export function namedDeck(name: string): DeckList {
  const d = NAMED_DECKS[name];
  if (!d) throw new Error(`unknown deck name: ${name}（${Object.keys(NAMED_DECKS).join(', ')}）`);
  return d;
}

/**
 * パイロット（ルーチン × デッキ）の指定。`ルーチン名[-strict][@デッキ]`。
 * - デッキを省くと、ルーチンの規定のデッキ（汎用ルーチンは pool）
 * - デッキは NAMED_DECKS の名前、pool（ワーカーのデッキプール = ML_DECKS）、台帳（ml/data/decks.jsonl）のセット名、
 *   または ml/data/<名前>.json のプール。
 *   プールは `<プール>/<デッキ名>` で 1 つに固定できる（例 routine-generic@decks-2/赤単）。固定しなければ試合ごとに抽選
 * - `<プール>#<主軸>` で主軸（archetypes.ts）のキーカードを含むデッキに絞る（例 routine-generic@decks-2#joka）。
 *   主軸の代わりにカード ID も書ける（例 decks-2#1-4-224）
 * - `-strict` は `@` の前でも後でもよい（Python の評価は末尾に付ける）
 * - デッキに mirror（MIRROR_DECK）を書くと、その試合の相手（モデル）と同じデッキを使う。deckSource には渡さず、呼び出し側で扱う
 */
export interface PilotSpec {
  /** 指定の文字列（そのまま手本の記録に残す） */
  label: string;
  def: RoutineDef;
  strict: boolean;
  /** デッキの指定 */
  deck: string;
  /** 読み（search.ts）を付ける（`+search`）。メインの判断を候補ごとに最後まで打って選び直す。手本の質を上げる */
  search: boolean;
}

export function parsePilot(spec: string): PilotSpec | undefined {
  const search = spec.includes('+search');
  let rest = spec.replaceAll('+search', '').trim();
  let strict = false;
  if (rest.endsWith('-strict')) {
    strict = true;
    rest = rest.slice(0, -'-strict'.length);
  }
  const at = rest.indexOf('@');
  let name = at >= 0 ? rest.slice(0, at) : rest;
  if (name.endsWith('-strict')) {
    strict = true;
    name = name.slice(0, -'-strict'.length);
  }
  const def = findRoutine(name);
  if (!def) return undefined;
  const deck = at >= 0 ? rest.slice(at + 1) : (def.deck ?? 'pool');
  if (!deck) return undefined;
  return { label: spec.trim(), def, strict, deck, search };
}

const DATA_DIR = join(import.meta.dir, '..', 'data');
const poolFiles = new Map<string, Promise<DeckList[]>>();

/**
 * デッキの指定を、候補のデッキの一覧に直す（規定のデッキと `<プール>/<デッキ名>` は 1 つ）。pool はワーカーのデッキプール。
 * プール名は台帳のセット名を先に見て、無ければ ml/data/<名前>.json を loadDeckPool で読む（未実装カードを含むデッキなどは規定どおり除外される）。
 * `<セット>/<デッキ名>` のデッキ名は、台帳の name・aliases・key のどれでもよい
 */
export async function deckCandidates(spec: string, pool: DeckList[]): Promise<DeckList[]> {
  if (spec === MIRROR_DECK) throw new Error(`${MIRROR_DECK} は相手のパイロットのデッキにだけ使えます（モデルのデッキには使えません）`);
  const hash = spec.indexOf('#');
  if (hash >= 0) {
    const decks = filterByArchetype(await deckCandidates(spec.slice(0, hash), pool), spec.slice(hash + 1));
    if (decks.length === 0) throw new Error(`デッキの指定 ${spec}: 主軸 ${spec.slice(hash + 1)} のデッキがありません`);
    return decks;
  }
  const deck = spec;
  const named = NAMED_DECKS[deck];
  if (named) return [named];
  const slash = deck.indexOf('/');
  const poolName = slash >= 0 ? deck.slice(0, slash) : deck;
  const pick = slash >= 0 ? deck.slice(slash + 1) : undefined;
  let decks: DeckList[];
  if (poolName === 'pool') decks = pool;
  else if (hasDeckSet(poolName)) {
    const entries = deckSet(poolName);
    if (pick !== undefined) {
      const e = findDeck(pick, entries);
      if (!e) throw new Error(`デッキ ${pick} がセット ${poolName} にありません`);
      return usableDecks([toDeckList(e)]);
    }
    let p = poolFiles.get(poolName);
    if (!p) {
      p = Promise.resolve(usableDecks(entries.map(toDeckList)));
      poolFiles.set(poolName, p);
    }
    decks = await p;
  } else {
    let p = poolFiles.get(poolName);
    if (!p) {
      p = loadDeckPool(join(DATA_DIR, `${poolName}.json`));
      poolFiles.set(poolName, p);
    }
    decks = await p;
  }
  if (pick !== undefined) {
    const d = decks.find(x => x.name === pick);
    if (!d) throw new Error(`デッキ ${pick} がプール ${poolName} にありません`);
    return [d];
  }
  if (decks.length === 0) throw new Error(`デッキのプール ${poolName} が空です`);
  return decks;
}

/** デッキの指定を、試合ごとにデッキを返す関数に直す（プールなら試合ごとに抽選） */
export async function deckSource(deck: string, pool: DeckList[], rng: () => number = Math.random): Promise<() => DeckList> {
  const decks = await deckCandidates(deck, pool);
  return () => {
    const d = decks[Math.floor(rng() * decks.length)];
    if (!d) throw new Error(`デッキの指定 ${deck} の候補が空です`);
    return d;
  };
}
