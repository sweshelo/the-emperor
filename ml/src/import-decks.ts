/**
 * 本番 Supabase から実ユーザーのデッキと使用カードランキングを取得し、学習用デッキプールを作る。
 *
 *   # DB に直接つなぐ（VM 上など。接続文字列は Supabase ダッシュボードの Connect から）
 *   SUPABASE_DB_URL=postgres://... bun run ml/src/import-decks.ts --out ml/data/pool.json --synth 300
 *
 *   # SQL エディタでエクスポートした JSON から作る（ml/README の SQL を参照）
 *   bun run ml/src/import-decks.ts --from export.json --out ml/data/pool.json --synth 300
 *
 * 出力にはユーザーID・デッキ名を含めない。公開リポジトリにはコミットしないこと（ml/data は .gitignore 済み）。
 */
import { log } from './env';
import { sanitizeRealDecks, synthesizeDecks, type DeckSource, type RankingEntry } from './decks';
import { SQL } from 'bun';

const args = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = arg('out') ?? new URL('../data/pool.json', import.meta.url).pathname;
const synthCount = Number(arg('synth') ?? 300);
const seed = Number(arg('seed') ?? 1);
const from = arg('from');

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const toStrings = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  // Postgres の text[] が文字列 "{a,b}" で返る場合
  if (typeof v === 'string') return v.replace(/^\{|\}$/g, '').split(',').map(s => s.replace(/^"|"$/g, '')).filter(Boolean);
  return [];
};

function parseSource(raw: unknown): DeckSource {
  // SQL エディタの結果を [{export: {...}}] のまま保存した場合にも対応
  let root: unknown = raw;
  if (Array.isArray(root) && root.length === 1 && isRecord(root[0]) && 'export' in root[0]) root = root[0].export;
  if (typeof root === 'string') root = JSON.parse(root);
  if (!isRecord(root)) throw new Error('エクスポートの形式が不正です');
  const decks = Array.isArray(root.decks) ? root.decks : [];
  const ranking = Array.isArray(root.ranking) ? root.ranking : [];
  return {
    decks: decks.filter(isRecord).map(d => ({ cards: toStrings(d.cards), jokers: toStrings(d.jokers) })),
    ranking: ranking.filter(isRecord).flatMap((r): RankingEntry[] =>
      typeof r.card_id === 'string' ? [{ cardId: r.card_id, useCount: Number(r.use_count ?? 0) }] : []
    ),
  };
}

async function fetchFromDb(url: string): Promise<DeckSource> {
  const sql = new SQL(url);
  try {
    const deckRows: unknown[] = await sql`select cards, jokers from public.decks where cardinality(cards) = 40`;
    const rankRows: unknown[] = await sql`select card_id, use_count from public.get_card_usage_ranking()`;
    return parseSource({ decks: deckRows, ranking: rankRows });
  } finally {
    await sql.close();
  }
}

let source: DeckSource;
if (from) {
  source = parseSource(await Bun.file(from).json());
} else {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) throw new Error('SUPABASE_DB_URL か --from を指定してください');
  source = await fetchFromDb(url);
}

const real = sanitizeRealDecks(source.decks);
const synth = synthesizeDecks(source, synthCount, seed);
await Bun.write(out, JSON.stringify([...real, ...synth]));
log({ rawDecks: source.decks.length, realDecks: real.length, rankedCards: source.ranking.length, synthDecks: synth.length, out });
process.exit(0);
