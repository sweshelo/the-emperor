/**
 * ビューアが使うデータの読み込み（起動時に 1 回。評価・指南は要求のたびに読み直す）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import catalog from '@/game-data/catalog';
import { allDecks, RANKED_DECKS, type DeckEntry } from '../src/deck-registry';
import { ROUTINES } from '../src/named-decks';
import type { Ability, CardInfo } from './interactions';

const ML = join(import.meta.dir, '..');
const ROOT = join(ML, '..');

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const nums = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []);

export interface Card extends CardInfo {
  color: number;
  cost: number;
  bp: number[];
  img: string;
  rarity: string;
  /** シミュレータに効果が実装されているか（テキストのないバニラも true） */
  implemented: boolean;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function parseAbility(v: unknown): Ability | undefined {
  if (!isRecord(v)) return undefined;
  return {
    timings: strs(v.timings),
    subject: str(v.subject),
    effects: strs(v.effects),
    negative: strs(v.negative),
    side: str(v.side),
    keywords: strs(v.keywords),
    zone: str(v.zone),
    abilityClass: str(v.abilityClass),
  };
}

function loadAbilities(): Map<string, Ability[]> {
  const dir = join(ML, 'cards', 'llm');
  const out = new Map<string, Ability[]>();
  for (const f of readdirSync(dir).filter(n => n.endsWith('.out.jsonl'))) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const v: unknown = JSON.parse(line);
      if (!isRecord(v)) continue;
      const list = Array.isArray(v.abilities) ? v.abilities.map(parseAbility).filter((a): a is Ability => a !== undefined) : [];
      out.set(str(v.id), list);
    }
  }
  return out;
}

function isImplemented(id: string, ability: string): boolean {
  const c = catalog.get(id);
  if (!c) return false;
  return Object.values(c).some(v => typeof v === 'function') || ability.trim() === '';
}

export function loadCards(): Card[] {
  const raw = readJson(join(ROOT, 'suit', 'catalog', 'catalog.json'));
  const abilities = loadAbilities();
  const cards: Card[] = [];
  for (const v of Array.isArray(raw) ? raw : []) {
    if (!isRecord(v)) continue;
    const id = str(v.id);
    const ability = str(v.ability);
    cards.push({
      id,
      name: str(v.name),
      type: str(v.type),
      ability,
      species: strs(v.species),
      abilities: abilities.get(id) ?? [],
      color: num(v.color),
      cost: num(v.cost),
      bp: nums(v.bp),
      img: str(v.img),
      rarity: str(v.rarity),
      implemented: isImplemented(id, ability),
    });
  }
  return cards;
}

/** 近いカード 1 枚分。parts は近さの内訳（発動タイミング・効果の種別・効果の対象・属性・種族ごとの 0〜1） */
export interface Neighbor {
  id: string;
  sim: number;
  parts: Record<string, number>;
}

export function loadTextNeighbors(): Map<string, Neighbor[]> {
  const path = join(ML, 'lab', 'data', 'text-neighbors.json');
  const out = new Map<string, Neighbor[]>();
  if (!existsSync(path)) return out;
  const v = readJson(path);
  if (!isRecord(v)) return out;
  for (const [id, list] of Object.entries(v)) {
    if (!Array.isArray(list)) continue;
    const pairs: Neighbor[] = [];
    for (const p of list) {
      if (!Array.isArray(p)) continue;
      const parts: Record<string, number> = {};
      const raw: unknown = p[2];
      if (isRecord(raw)) for (const [k, x] of Object.entries(raw)) parts[k] = num(x);
      pairs.push({ id: str(p[0]), sim: num(p[1]), parts });
    }
    out.set(id, pairs);
  }
  return out;
}

/** 距離図の座標（build_neighbors.py の map3d.json） */
export function loadMap3d(): Map<string, [number, number, number]> {
  const path = join(ML, 'lab', 'data', 'map3d.json');
  const out = new Map<string, [number, number, number]>();
  if (!existsSync(path)) return out;
  const v = readJson(path);
  if (!isRecord(v)) return out;
  for (const [id, p] of Object.entries(v)) {
    const [x, y, z] = nums(p);
    if (x !== undefined && y !== undefined && z !== undefined) out.set(id, [x, y, z]);
  }
  return out;
}

// ---- デッキ ----

export function decks(): DeckEntry[] {
  return allDecks();
}

export const rankedDecks: ReadonlySet<string> = new Set(RANKED_DECKS);

/** ルーチン名 → 既定のデッキ */
export const routineDefaultDeck = new Map(ROUTINES.map(r => [r.name, r.deck]));

/** デッキ → それを回すルーチン（台帳の routine か、ROUTINES の既定のデッキ） */
export function routineOf(e: DeckEntry): string | undefined {
  if (e.routine) return e.routine;
  return ROUTINES.find(r => r.deck === e.key)?.name;
}

// ---- 指南（ml/docs） ----

const DOC_OF: Record<string, string> = {
  routine: 'red-mono-routine.md',
  'routine-green': 'green-mono-routine.md',
  'routine-blue': 'blue-mono-routine.md',
  'routine-hitomi': 'hitomi-demeter-routine.md',
  'routine-chinju': 'chinju-routine.md',
  'routine-generic': 'generic-routine.md',
};
/** deck-routines.md の中で、このルーチンの節を探す見出しの語 */
const SECTION_WORDS: Record<string, string[]> = {
  'routine-bushin': ['武身'],
  'routine-shiseiju': ['四聖獣'],
  'routine-himiko': ['卑弥呼'],
  'routine-bukubu': ['ぶくぶブブ'],
  'routine-kok': ['キングオブキングス'],
  'routine-purple': ['純紫'],
  'routine-purple-evo': ['進化紫'],
  'routine-triangle': ['大三角'],
  'routine-warrior': ['戦士'],
};

export interface RoutineDoc {
  file: string;
  markdown: string;
}

export function routineDoc(routine: string): RoutineDoc | undefined {
  const whole = DOC_OF[routine];
  if (whole) {
    const path = join(ML, 'docs', whole);
    return existsSync(path) ? { file: `ml/docs/${whole}`, markdown: readFileSync(path, 'utf8') } : undefined;
  }
  const words = SECTION_WORDS[routine];
  if (!words) return undefined;
  const path = join(ML, 'docs', 'deck-routines.md');
  const text = readFileSync(path, 'utf8');
  const sections = text.split(/^(?=## )/m).filter(s => s.startsWith('## ') && words.some(w => s.split('\n')[0]?.includes(w)));
  if (sections.length === 0) return undefined;
  return { file: 'ml/docs/deck-routines.md', markdown: sections.join('\n') };
}

// ---- 学習の評価（bc.py の metrics.jsonl） ----

export interface RunInfo {
  dir: string;
  mtime: number;
  pilots: string[];
}

function listRunDirs(): string[] {
  const base = join(ML, 'runs');
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (!statSync(p).isDirectory()) continue;
      if (existsSync(join(p, 'config.json')) && existsSync(join(p, 'metrics.jsonl'))) out.push(p);
      else if (depth > 0) walk(p, depth - 1);
    }
  };
  if (existsSync(base)) walk(base, 1);
  return out;
}

/** 模倣学習（bc.py）の実行。新しい順 */
export function bcRuns(): RunInfo[] {
  const runs: RunInfo[] = [];
  for (const dir of listRunDirs()) {
    const cfg = readJson(join(dir, 'config.json'));
    if (!isRecord(cfg) || !Array.isArray(cfg.pilots)) continue;
    runs.push({ dir: dir.slice(ROOT.length + 1).replaceAll('\\', '/'), mtime: statSync(join(dir, 'metrics.jsonl')).mtimeMs, pilots: strs(cfg.pilots) });
  }
  return runs.sort((a, b) => b.mtime - a.mtime);
}

export interface EvalCell {
  winRate: number;
  games: number;
}

export interface RunEval {
  run: string;
  round: number;
  /** 評価のキー（相手:モデルのデッキ）→ 勝率 */
  cells: Record<string, EvalCell>;
}

/** 実行の最後の評価 */
export function lastEval(run: string): RunEval | undefined {
  const path = join(ROOT, run, 'metrics.jsonl');
  if (!existsSync(path)) return undefined;
  const lines = readFileSync(path, 'utf8').split('\n').filter(l => l.includes('"eval"'));
  const last = lines.at(-1);
  if (!last) return undefined;
  const v: unknown = JSON.parse(last);
  if (!isRecord(v) || !isRecord(v.eval)) return undefined;
  const cells: Record<string, EvalCell> = {};
  for (const [k, c] of Object.entries(v.eval)) if (isRecord(c)) cells[k] = { winRate: num(c.win_rate), games: num(c.games) };
  return { run, round: num(v.round), cells };
}

/** パイロットの指定（`ルーチン@デッキ*重み`）→ デッキ */
export function pilotDeck(spec: string): { routine: string; deck: string; weight: number } {
  const m = /^(.*?)(?:\*(\d+))?$/.exec(spec);
  const body = m?.[1] ?? spec;
  const weight = Number(m?.[2] ?? 1);
  const [routine = body, deck] = body.split('@');
  const bare = routine.replace(/\+.*$/, '');
  return { routine: bare, deck: deck ?? routineDefaultDeck.get(bare) ?? '', weight };
}
