/**
 * 汎用ルーチン用にデッキのプールを分ける（docs/generic-routine.md §4）。
 *
 *   bun run ml/src/split-decks.ts --from decks-2 --out decks-2 [--overlap 0.5] [--holdout 0.2] [--seed 1]
 *
 * --from は台帳（ml/data/decks.jsonl）のセット名か JSON ファイル。--out がセット名（/ も拡張子も無い名前）なら、
 * 台帳のセット <out>-train と <out>-holdout を書き換える。パスなら <out>-train.json と <out>-holdout.json に書き出す。
 *
 * 1. 規定のデッキ（named-decks.ts）とカードが overlap 以上重なるデッキを外す。
 *    規定のデッキは専用ルーチンが手本を作るので、汎用ルーチンの手本と食い違わないようにする
 * 2. 残りをシード付きで手本用（<out>-train）と評価用（<out>-holdout）に分ける。
 *    評価用のデッキは学習に入れず、知らないデッキでの回し方を測るのに使う
 *
 * 読み込みは loadDeckPool なので、未実装カードを含むデッキなどは規定どおり除かれる。
 * ml/data は .gitignore 済み（実ユーザーのデッキを含むので、出力もコミットしない）。
 */
import { log, mulberry32, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { loadDeckPool, type DeckList } from './decks';
import { NAMED_DECKS } from './named-decks';
import { writeDeckSet } from './deck-registry';

const { values: args } = parseArgs({
  options: {
    from: { type: 'string' },
    out: { type: 'string' },
    overlap: { type: 'string', default: '0.5' },
    holdout: { type: 'string', default: '0.2' },
    seed: { type: 'string', default: '1' },
  },
});

/** a のカードのうち、b にも入っている割合（同じカードは枚数まで数える） */
export function cardOverlap(a: readonly string[], b: readonly string[]): number {
  const left = new Map<string, number>();
  for (const id of b) left.set(id, (left.get(id) ?? 0) + 1);
  let n = 0;
  for (const id of a) {
    const k = left.get(id) ?? 0;
    if (k > 0) {
      n++;
      left.set(id, k - 1);
    }
  }
  return n / Math.max(a.length, 1);
}

async function main(): Promise<void> {
  if (!args.from || !args.out) throw new Error('--from と --out が必要です');
  const threshold = Number(args.overlap);
  const pool = await loadDeckPool(resolveFromCwd(args.from));
  const near: string[] = [];
  const far: DeckList[] = [];
  for (const d of pool) {
    const best = Object.entries(NAMED_DECKS)
      .map(([name, nd]) => ({ name, v: cardOverlap(d.cards, nd.cards) }))
      .sort((a, b) => b.v - a.v)[0];
    if (best && best.v >= threshold) near.push(`${d.name}（${best.name} と ${best.v.toFixed(2)}）`);
    else far.push(d);
  }
  const rng = mulberry32(Number(args.seed));
  const shuffled = [...far];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const a = shuffled[i];
    const b = shuffled[j];
    if (a === undefined || b === undefined) continue;
    shuffled[i] = b;
    shuffled[j] = a;
  }
  const nHold = Math.round(shuffled.length * Number(args.holdout));
  const holdout = shuffled.slice(0, nHold).sort((a, b) => a.name.localeCompare(b.name));
  const train = shuffled.slice(nHold).sort((a, b) => a.name.localeCompare(b.name));
  const toSet = !/[\\/]/.test(args.out) && !args.out.endsWith('.json');
  const out = toSet ? args.out : resolveFromCwd(args.out);
  if (toSet) {
    await writeDeckSet(`${out}-train`, train, 'split-decks.ts');
    await writeDeckSet(`${out}-holdout`, holdout, 'split-decks.ts');
  } else {
    await Bun.write(`${out}-train.json`, JSON.stringify(train, null, 2));
    await Bun.write(`${out}-holdout.json`, JSON.stringify(holdout, null, 2));
  }
  log(`[split-decks] 読み込み ${pool.length} 件。規定のデッキに近いので除外 ${near.length} 件: ${near.join('、')}`);
  log(`[split-decks] 手本用 ${train.length} 件 → ${out}-train${toSet ? '（台帳）' : '.json'}`);
  log(`[split-decks] 評価用 ${holdout.length} 件 → ${out}-holdout${toSet ? '（台帳）' : '.json'}: ${holdout.map(d => d.name).join('、')}`);
}

if (import.meta.main) {
  main()
    .then(() => process.exit(0))
    .catch((e: unknown) => {
      log('[split-decks] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
      process.exit(1);
    });
}
