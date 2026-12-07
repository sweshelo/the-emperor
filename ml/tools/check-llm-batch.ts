/**
 * LLM が出力した構造化 JSON Lines を検証し、不正な行を報告する。
 *
 *   bun run ml/tools/check-llm-batch.ts ml/cards/llm/batch-00.out.jsonl [ml/cards/llm/batch-00.json]
 *
 * 2つ目の引数に入力バッチを渡すと、入力にあるのに出力にないカード ID も報告する。
 */
import { cardFromJsonLine } from '../src/card-text';

const [outPath, inPath] = process.argv.slice(2);
if (!outPath) throw new Error('usage: check-llm-batch.ts <out.jsonl> [batch.json]');

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const errors: string[] = [];
const seen = new Set<string>();
const lines = (await Bun.file(outPath).text()).split('\n').filter(l => l.trim());
lines.forEach((line, i) => {
  const r = cardFromJsonLine(line);
  if (r.id) seen.add(r.id);
  errors.push(...r.errors.map(e => `line ${i + 1} (${r.id ?? '?'}): ${e}`));
});

if (inPath) {
  const raw: unknown = await Bun.file(inPath).json();
  const ids = Array.isArray(raw) ? raw.flatMap(r => (isRecord(r) && typeof r.id === 'string' ? [r.id] : [])) : [];
  const missing = ids.filter(id => !seen.has(id));
  if (missing.length) errors.push(`出力にないカード ${missing.length} 枚: ${missing.slice(0, 20).join(', ')}`);
}

console.log(errors.length ? errors.slice(0, 50).join('\n') : `OK: ${lines.length} 行`);
process.exit(errors.length ? 1 : 0);
