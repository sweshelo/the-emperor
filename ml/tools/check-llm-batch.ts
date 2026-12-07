/**
 * LLM が出力した構造化 JSON Lines を検証し、不正な行を報告する。
 *
 *   bun run ml/tools/check-llm-batch.ts ml/cards/llm/batch-00.out.jsonl [ml/cards/llm/batch-00.json]
 *
 * 2つ目の引数に入力バッチを渡すと、入力にあるのに出力にないカード ID も報告する。
 */
import { TIMINGS, SUBJECTS, EFFECTS, SIDES, SELECTIONS } from '../src/card-text';

const [outPath, inPath] = process.argv.slice(2);
if (!outPath) throw new Error('usage: check-llm-batch.ts <out.jsonl> [batch.json]');

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const inList = (list: readonly string[], v: unknown): boolean => typeof v === 'string' && list.includes(v);
const TURNS = ['mine', 'opp', 'both', 'none'];

const errors: string[] = [];
const seen = new Set<string>();
const lines = (await Bun.file(outPath).text()).split('\n').filter(l => l.trim());
lines.forEach((line, i) => {
  const where = `line ${i + 1}`;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    errors.push(`${where}: JSON として読めない`);
    return;
  }
  if (!isRecord(v) || typeof v.id !== 'string' || !Array.isArray(v.abilities)) {
    errors.push(`${where}: id（文字列）と abilities（配列）が必要`);
    return;
  }
  seen.add(v.id);
  v.abilities.forEach((a, j) => {
    const w = `${where} (${v.id}) abilities[${j}]`;
    if (!isRecord(a)) return errors.push(`${w}: オブジェクトでない`);
    if (!Array.isArray(a.timings) || !a.timings.every(t => inList(TIMINGS, t))) errors.push(`${w}: timings が不正`);
    if (!inList(SUBJECTS, a.subject)) errors.push(`${w}: subject が不正 (${String(a.subject)})`);
    if (!inList(TURNS, a.turn)) errors.push(`${w}: turn が不正 (${String(a.turn)})`);
    if (!Array.isArray(a.effects) || !a.effects.every(e => inList(EFFECTS, e))) errors.push(`${w}: effects が不正`);
    if (!inList(SIDES, a.side)) errors.push(`${w}: side が不正 (${String(a.side)})`);
    if (!inList(SELECTIONS, a.selection)) errors.push(`${w}: selection が不正 (${String(a.selection)})`);
    for (const k of ['count', 'amount', 'purpleGauge', 'options']) {
      if (typeof a[k] !== 'number') errors.push(`${w}: ${k} は数値`);
    }
    for (const k of ['subjectFiltered', 'upTo', 'temporary', 'conditional', 'targetFiltered', 'oncePerTurn']) {
      if (typeof a[k] !== 'boolean') errors.push(`${w}: ${k} は真偽値`);
    }
    if (!Array.isArray(a.keywords) || !a.keywords.every(k => typeof k === 'string')) errors.push(`${w}: keywords は文字列配列`);
  });
});

if (inPath) {
  const raw: unknown = await Bun.file(inPath).json();
  const ids = Array.isArray(raw) ? raw.flatMap(r => (isRecord(r) && typeof r.id === 'string' ? [r.id] : [])) : [];
  const missing = ids.filter(id => !seen.has(id));
  if (missing.length) errors.push(`出力にないカード ${missing.length} 枚: ${missing.slice(0, 20).join(', ')}`);
}

console.log(errors.length ? errors.slice(0, 50).join('\n') : `OK: ${lines.length} 行`);
process.exit(errors.length ? 1 : 0);
