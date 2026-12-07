/**
 * 本番 Supabase から実ユーザーのデッキと使用カードランキングを取得し、学習用デッキプールを作る。
 *
 *   # DB に直接つなぐ（VM 上など。接続文字列は Supabase ダッシュボードの Connect から）
 *   SUPABASE_DB_URL=postgres://... bun run ml/src/import-decks.ts --out ml/data/pool.json --synth 300
 *
 *   # SQL エディタでエクスポートした JSON から作る（ml/README の SQL を参照）
 *   bun run ml/src/import-decks.ts --from export.json --out ml/data/pool.json --synth 300
 *
 *   # Table Editor の「Export to CSV」で落とした decks テーブル（＋任意でランキングの CSV）から作る
 *   bun run ml/src/import-decks.ts --from decks.csv [--ranking ranking.csv] --out ml/data/pool.json
 *   ランキングを省略した場合は、デッキ内の採用枚数から使用ランキングを代用する。
 *
 * --use-title を付けると、デッキの title をデッキ名にする（重複したら「赤単 2」のように番号を付ける）。
 * 付けなければデッキ名は user-1, user-2, … で、ユーザーID・デッキ名を含めない。
 * どちらの場合も公開リポジトリにはコミットしないこと（ml/data は .gitignore 済み）。
 */
import { log, resolveFromCwd } from './env';
import { sanitizeRealDecks, synthesizeDecks, type DeckSource, type RankingEntry } from './decks';
import { SQL } from 'bun';
import { join } from 'node:path';

const args = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const outArg = arg('out');
const out = outArg ? resolveFromCwd(outArg) : join(import.meta.dir, '..', 'data', 'pool.json');
const synthCount = Number(arg('synth') ?? 300);
const seed = Number(arg('seed') ?? 1);
const fromArg = arg('from');
const from = fromArg ? resolveFromCwd(fromArg) : undefined;
const rankingArg = arg('ranking');
const rankingPath = rankingArg ? resolveFromCwd(rankingArg) : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const toStrings = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string') {
    const t = v.trim();
    // CSV に JSON 配列で出力されている場合
    if (t.startsWith('[')) {
      const parsed: unknown = JSON.parse(t);
      return toStrings(parsed);
    }
    // Postgres の text[] リテラル "{a,b}" の場合
    return t
      .replace(/^\{|\}$/g, '')
      .split(',')
      .map(s => s.trim().replace(/^"|"$/g, ''))
      .filter(Boolean);
  }
  return [];
};

/** RFC 4180 準拠の最小限の CSV パーサ（ヘッダー行あり） */
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some(c => c !== '')) rows.push(row);
  const [header, ...body] = rows;
  if (!header) return [];
  const keys = header.map(h => h.trim().replace(/^\uFEFF/, ''));
  return body.map(r => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

/** ランキングが無い場合、デッキ内の採用枚数で代用する */
function rankingFromDecks(decks: DeckSource['decks']): RankingEntry[] {
  const count = new Map<string, number>();
  for (const d of decks) for (const id of d.cards) count.set(id, (count.get(id) ?? 0) + 1);
  return [...count.entries()].map(([cardId, useCount]) => ({ cardId, useCount }));
}

async function readSource(path: string): Promise<DeckSource> {
  if (!path.toLowerCase().endsWith('.csv')) return parseSource(await Bun.file(path).json());
  const decks = parseCsv(await Bun.file(path).text());
  const ranking = rankingPath ? parseCsv(await Bun.file(rankingPath).text()) : [];
  const src = parseSource({ decks, ranking });
  if (src.ranking.length === 0) src.ranking = rankingFromDecks(src.decks);
  return src;
}

function parseSource(raw: unknown): DeckSource {
  // SQL エディタの結果を [{export: {...}}] のまま保存した場合にも対応
  let root: unknown = raw;
  if (Array.isArray(root) && root.length === 1 && isRecord(root[0]) && 'export' in root[0]) root = root[0].export;
  if (typeof root === 'string') root = JSON.parse(root);
  if (!isRecord(root)) throw new Error('エクスポートの形式が不正です');
  const decks = Array.isArray(root.decks) ? root.decks : [];
  const ranking = Array.isArray(root.ranking) ? root.ranking : [];
  return {
    decks: decks.filter(isRecord).map(d => ({
      cards: toStrings(d.cards),
      jokers: toStrings(d.jokers),
      title: typeof d.title === 'string' ? d.title : undefined,
    })),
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
  source = await readSource(from);
} else {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) throw new Error('SUPABASE_DB_URL か --from を指定してください');
  source = await fetchFromDb(url);
}

const real = sanitizeRealDecks(source.decks, { useTitle: args.includes('--use-title') });
const synth = synthesizeDecks(source, synthCount, seed);
await Bun.write(out, JSON.stringify([...real, ...synth]));
log({ rawDecks: source.decks.length, realDecks: real.length, rankedCards: source.ranking.length, synthDecks: synth.length, out });
process.exit(0);
