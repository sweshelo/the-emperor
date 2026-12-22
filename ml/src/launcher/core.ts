/**
 * AI 対戦ランチャー（server.ts）の、入出力を持たない部分。テストは ml/tests/launcher.test.ts。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** ml/src/live/main.ts がルームを作ったときに出す行から ID を取り出す */
export function parseRoomId(line: string): string | undefined {
  const m = /ルームを作りました: ([^\s（(]+)/.exec(line);
  return m?.[1];
}

/** 相手が参加して試合が始まってから出る行（live/main.ts の接続・参加の [live] 行と、play.sh のコマンド表示以外） */
export function isGameLine(line: string): boolean {
  return /^\s*\[(?!live\]|model\])[a-z-]+\]/.test(line);
}

export interface Checkpoint {
  /** ml/runs からの相対パス（例 ppo-chinju/best.pt） */
  rel: string;
  /** 最終更新（ミリ秒） */
  mtime: number;
}

/** 対戦相手に出すチェックポイントの名前。ckpt_0019.pt のような途中経過は出さない */
const CHECKPOINT_NAMES = ['best.pt', 'latest.pt'];
/** モデルの置き場ではない ml/runs の直下 */
const SKIP_DIRS = new Set(['archive', 'live', 'transcripts', 'eval', 'notes', 'potential']);

/** ml/runs 直下の各フォルダの best.pt / latest.pt を、新しい順に */
export function listCheckpoints(runsDir: string): Checkpoint[] {
  if (!existsSync(runsDir)) return [];
  const found: Checkpoint[] = [];
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    for (const name of CHECKPOINT_NAMES) {
      const path = join(runsDir, entry.name, name);
      if (existsSync(path)) found.push({ rel: `${entry.name}/${name}`, mtime: statSync(path).mtimeMs });
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

export interface EvalResult {
  opponent: string;
  games: number;
  winRate: number;
}

export interface TrainingSummary {
  /** PPO の反復（iter）か、模倣学習の回（round） */
  step?: number;
  totalGames?: number;
  /** 直近の評価（評価を含む最後の行） */
  evals: EvalResult[];
  /** 直近の評価をした反復・回 */
  evalStep?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function stepOf(row: Record<string, unknown>): number | undefined {
  return num(row.iter) ?? num(row.round);
}

/** train.py / bc.py の metrics.jsonl（1 行 1 反復）から、最新の進み具合と直近の評価を読む */
export function summarizeMetrics(text: string): TrainingSummary {
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (isRecord(v)) rows.push(v);
    } catch {
      // 書きかけの最終行などは読み飛ばす
    }
  }
  const summary: TrainingSummary = { evals: [] };
  const last = rows.at(-1);
  if (last) {
    summary.step = stepOf(last);
    summary.totalGames = num(last.total_games);
  }
  const lastEval = rows.findLast(r => isRecord(r.eval));
  if (lastEval && isRecord(lastEval.eval)) {
    summary.evalStep = stepOf(lastEval);
    for (const [opponent, v] of Object.entries(lastEval.eval)) {
      if (!isRecord(v)) continue;
      const games = num(v.games);
      const winRate = num(v.win_rate);
      if (games !== undefined && winRate !== undefined) summary.evals.push({ opponent, games, winRate });
    }
  }
  return summary;
}

/** train-entry.sh と同じ規則で、学習の出力先（ml/ からの相対パス） */
export function trainingOut(env: Record<string, string | undefined>): string {
  if (env.OUT) return env.OUT.replace(/^ml\//, '');
  return env.MODE === 'bc' ? 'runs/bc' : 'runs/ppo';
}
