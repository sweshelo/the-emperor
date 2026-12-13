/**
 * AI が使うデッキを、the-magician の「AI のデッキ」（ログイン無しでも選べる既定のデッキ）として書き出す。
 *
 *   bun run ml/src/export-default-decks.ts [--decks kok,red,...] [--out ml/data/default-decks.json]
 *
 * 既定のデッキはランクマッチで AI が使うもの（deck-registry.ts の RANKED_DECKS）。台帳の key・名前・別名で指定できる。
 * the-magician の .env に DEFAULT_DECKS_FILE=<書き出したファイルの絶対パス> を設定すると、入口のデッキ選択に出る
 * （サーバ側で読むので、the-magician の再起動は要らない。デッキを替えたら書き出し直すだけ）。
 *
 * 書式: [{ key, name, description?, cards: string[40], jokers: string[] }]
 */
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RANKED_DECKS, findDeck } from './deck-registry';

const { values: args } = parseArgs({
  options: {
    decks: { type: 'string', default: RANKED_DECKS.join(',') },
    out: { type: 'string', default: join(import.meta.dir, '..', 'data', 'default-decks.json') },
  },
});

const names = (args.decks ?? '')
  .split(',')
  .map(s => s.trim())
  .filter(s => s.length > 0);
const out = resolve(args.out ?? join(import.meta.dir, '..', 'data', 'default-decks.json'));

const decks = names.map(name => {
  const e = findDeck(name);
  if (!e) throw new Error(`台帳にデッキがありません: ${name}`);
  if (e.cards.length !== 40) throw new Error(`${e.key}: カードが ${e.cards.length} 枚です（40 枚が要る）`);
  return { key: e.key, name: e.name, ...(e.description ? { description: e.description } : {}), cards: e.cards, jokers: e.jokers };
});

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(decks, null, 2)}\n`);
console.log(`${decks.length} デッキを書き出しました: ${out}`);
console.log(decks.map(d => `  ${d.key}: ${d.name}`).join('\n'));
