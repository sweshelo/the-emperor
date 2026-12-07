/**
 * カードの特徴表を書き出す（学習の入力）。
 *
 *   bun run ml/tools/export-cards.ts [出力先=ml/cards/cards.json]
 *
 * 構造化効果（LLM 出力、なければルールベース）と、テキスト埋め込み用の生テキストを語彙順に並べる。
 * テキスト埋め込みは ml/python/embed_cards.py がこのファイルから作る。
 */
import { resolveFromCwd } from '../src/env';
import { buildCardTable } from '../src/card-features';
import { VOCAB_HASH } from '../src/encode';

const outPath = resolveFromCwd(process.argv[2] ?? 'ml/cards/cards.json');
const table = buildCardTable();
const counts = { llm: 0, rule: 0, none: 0 };
for (const r of table.rows) counts[r.source]++;
await Bun.write(outPath, JSON.stringify({ vocabHash: VOCAB_HASH, ...table }));
process.stderr.write(
  `カード ${table.rows.length} 枚 → ${outPath}（構造化 ${table.structDim} 次元、LLM ${counts.llm} / ルール ${counts.rule} / テキストなし ${counts.none}）\n`
);
