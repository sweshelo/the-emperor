/**
 * 主軸（archetypes.ts）ごとに、デッキプールにそのデッキが何個あるかを数え、足りない主軸はキーカードを差し込んだデッキを作る。
 *
 *   # 数えるだけ
 *   bun run ml/src/archetype-decks.ts --pool decks-2-train
 *   # 主軸ごとに 8 個になるまで合成し、台帳（ml/data/decks.jsonl）のセット archetypes を書き換える（元のプールのデッキは含めない）
 *   bun run ml/src/archetype-decks.ts --pool decks-2-train --min 8 --out archetypes
 *   （--pool は台帳のセット名か JSON ファイル。--out にパス（/ か .json を含む）を渡すと JSON ファイルに書き出す）
 *
 * 合成: キーカードと同じ色のデッキ（無ければ全デッキ）から順に選び、プールでの採用が少ないカードから同じ種別を
 * 抜いてキーカードを 3 枚入れる。実在のデッキの形はほぼ保ったまま、相手が主軸のカードを使ってくる状況を増やすのが目的。
 * 作ったデッキは `routine-generic@archetypes` や `routine-generic@archetypes#joka*2` で対戦相手に使える。
 */
import catalog from '@/game-data/catalog';
import { parseArgs } from 'node:util';
import { mulberry32, resolveFromCwd } from './env';
import { ARCHETYPES, deckHasAny } from './archetypes';
import { isValidDeck, loadDeckPool, type DeckList } from './decks';
import { writeDeckSet } from './deck-registry';

const MAX_COPIES = 3;

const { values: args } = parseArgs({
  options: {
    pool: { type: 'string' },
    min: { type: 'string', default: '0' },
    out: { type: 'string' },
    seed: { type: 'string', default: '1' },
  },
});
if (!args.pool) throw new Error('--pool にデッキのセット名かプールの JSON を指定してください');
const pool = await loadDeckPool(resolveFromCwd(args.pool));
const min = Number(args.min);
const rng = mulberry32(Number(args.seed));

/** プール全体での採用枚数 */
const usage = new Map<string, number>();
for (const d of pool) for (const c of d.cards) usage.set(c, (usage.get(c) ?? 0) + 1);

/** デッキのキーカードと同じ色のカードの割合 */
const colorShare = (d: DeckList, color: number): number =>
  d.cards.filter(c => catalog.get(c)?.color === color).length / Math.max(d.cards.length, 1);

function withKeyCard(base: DeckList, key: string, name: string): DeckList | undefined {
  const keyType = catalog.get(key)?.type;
  const cards = [...base.cards];
  const have = cards.filter(c => c === key).length;
  // 採用の少ないカードから、同じ種別（ユニットならユニット）を抜く
  const removable = [...new Set(cards)]
    .filter(c => c !== key && catalog.get(c)?.type === keyType)
    .sort((a, b) => (usage.get(a) ?? 0) - (usage.get(b) ?? 0) || (rng() < 0.5 ? -1 : 1));
  let need = MAX_COPIES - have;
  for (const c of removable) {
    while (need > 0) {
      const i = cards.indexOf(c);
      if (i < 0) break;
      cards[i] = key;
      need--;
    }
    if (need === 0) break;
  }
  if (need > 0) return undefined;
  const d: DeckList = { name, cards, jokers: [...base.jokers] };
  return isValidDeck(d) ? d : undefined;
}

const out: DeckList[] = [];
for (const a of ARCHETYPES) {
  const existing = pool.filter(d => deckHasAny(d, a.keyCards));
  const key = a.keyCards[0];
  const keyCat = key ? catalog.get(key) : undefined;
  process.stderr.write(`[archetypes] ${a.name}: プールに ${existing.length} 個（${a.note}）\n`);
  if (!key || !keyCat || existing.length >= min) continue;
  const bases = pool
    .filter(d => !deckHasAny(d, a.keyCards))
    .map(d => ({ d, share: colorShare(d, keyCat.color) }))
    .sort((x, y) => y.share - x.share);
  let made = 0;
  for (const { d } of bases) {
    if (existing.length + made >= min) break;
    const synth = withKeyCard(d, key, `${d.name}+${a.name}`);
    if (!synth) continue;
    out.push(synth);
    made++;
  }
  process.stderr.write(`[archetypes] ${a.name}: ${made} 個を合成\n`);
}

if (args.out && !/[\\/]/.test(args.out) && !args.out.endsWith('.json')) {
  await writeDeckSet(args.out, out, 'archetype-decks.ts');
  process.stderr.write(`[archetypes] ${out.length} 個を台帳のセット ${args.out} に書き込みました\n`);
} else if (args.out) {
  await Bun.write(resolveFromCwd(args.out), JSON.stringify(out));
  process.stderr.write(`[archetypes] ${out.length} 個を ${resolveFromCwd(args.out)} に書き出しました\n`);
}
