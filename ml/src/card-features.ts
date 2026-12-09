/**
 * カードごとの静的な特徴表（語彙インデックス順）。
 *
 * モデルはカードを「カードID埋め込み + 構造化効果 + テキスト埋め込み」で表す。
 * このファイルは構造化効果の表と、テキスト埋め込みの元になる生テキストを用意する。
 *
 * 構造化効果は LLM（Haiku）の出力（ml/cards/llm/*.out.jsonl）を優先し、
 * 出力がないカード（新しく追加されたカードなど）はルールベースのパーサで補う。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import catalog from '@/game-data/catalog';
import { CARD_TEXT_DIM, cardFromJsonLine, cardTextVector, parseCardText, type CardTextFeatures } from './card-text';
import { VOCAB_IDS, VOCAB_SIZE } from './encode';

export const LLM_DIR = join(import.meta.dir, '..', 'cards', 'llm');

export interface CardRow {
  /** 語彙インデックス（0: パディング、1: 不明） */
  index: number;
  id: string;
  name: string;
  type: string;
  text: string;
  /** 構造化効果の出どころ */
  source: 'llm' | 'rule' | 'none';
}

export interface CardTable {
  vocabIds: string[];
  structDim: number;
  rows: CardRow[];
  /** [VOCAB_SIZE][structDim]。0 行目（パディング）と 1 行目（不明）はゼロ */
  struct: number[][];
}

function loadLlmFeatures(dir: string): Map<string, CardTextFeatures> {
  const out = new Map<string, CardTextFeatures>();
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter(f => f.endsWith('.out.jsonl'));
  } catch {
    return out;
  }
  for (const f of files.sort()) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const r = cardFromJsonLine(line);
      if (r.id && r.features) out.set(r.id, r.features);
    }
  }
  return out;
}

let llmCache: Map<string, CardTextFeatures> | undefined;
const ruleCache = new Map<string, CardTextFeatures>();

/**
 * 1 枚のカードの構造化効果（LLM の出力を優先し、なければルールベースのパーサ）。
 * 汎用ルーチンがカードの役割を読むのに使う。テキストのないカードは能力なし
 */
export function cardTextFeatures(id: string): CardTextFeatures {
  llmCache ??= loadLlmFeatures(LLM_DIR);
  const fromLlm = llmCache.get(id);
  if (fromLlm) return fromLlm;
  let f = ruleCache.get(id);
  if (!f) {
    const c = catalog.get(id);
    const text = c?.ability ?? '';
    f = text.trim() ? parseCardText(text, { type: c?.type }) : { abilities: [] };
    ruleCache.set(id, f);
  }
  return f;
}

let cached: CardTable | undefined;

export function buildCardTable(llmDir: string = LLM_DIR): CardTable {
  if (cached && llmDir === LLM_DIR) return cached;
  const llm = loadLlmFeatures(llmDir);
  const zero: number[] = Array.from({ length: CARD_TEXT_DIM }, () => 0);
  const struct: number[][] = [zero, zero];
  const rows: CardRow[] = [];
  VOCAB_IDS.forEach((id, i) => {
    const c = catalog.get(id);
    const text = c?.ability ?? '';
    const fromLlm = llm.get(id);
    const features = fromLlm ?? (text.trim() ? parseCardText(text, { type: c?.type }) : undefined);
    struct.push(features ? cardTextVector(features) : zero);
    rows.push({
      index: i + 2,
      id,
      name: c?.name ?? '',
      type: c?.type ?? '',
      text,
      source: fromLlm ? 'llm' : features ? 'rule' : 'none',
    });
  });
  if (struct.length !== VOCAB_SIZE) throw new Error(`特徴表の行数 ${struct.length} が語彙 ${VOCAB_SIZE} と一致しません`);
  const table = { vocabIds: [...VOCAB_IDS], structDim: CARD_TEXT_DIM, rows, struct };
  if (llmDir === LLM_DIR) cached = table;
  return table;
}
