/**
 * ランクマッチの管理役。同じアカウントの AI を --parallel 体まで並べて、本番のマッチングに続けて参加させる。
 * ml/scripts/ranked.ps1 / ranked.sh から呼ぶ（リポジトリのルートで実行する）。
 *
 *   bun run ml/src/ranked.ts --py <python> --id <UUID> [--parallel 1] [--games 0] [--mode standard] [--decks red,hitomi,green]
 *
 * - 1 試合ごとに ml/python/play_live.py（→ ml/src/live/main.ts --matching）を起動する。AI ごとの枠（slot）が、
 *   試合が終わるたびに次の試合を始める
 * - サーバは同じアカウント同士でもマッチングさせ、その部屋は始まらないので、キューで待つ AI は常に 1 体だけにする
 *   （main.ts の --queue-lock。ロックは ml/runs/live/ranked-<ID の先頭>.lock。別のターミナルで動かした分とも共有する）。
 *   試合は並行で進む
 * - デッキは --decks を全体で順に使う。試合の記録は ml/data/ranked/<日時>-<モード>-s<枠>.jsonl、判断のログは ml/runs/live/
 * - 枠ごとに失敗（キューに入れない・接続が切れる・試合が始まらない）が 3 回続いたら、その枠を止める。全部止まったら終わる
 * - Ctrl+C で全ての AI を止める
 */
import { parseArgs } from 'node:util';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { RANKED_DECKS } from './deck-registry';

const { values: args, positionals: rest } = parseArgs({
  allowPositionals: true,
  options: {
    py: { type: 'string' },
    id: { type: 'string' },
    mode: { type: 'string', default: 'standard' },
    games: { type: 'string', default: '0' },
    parallel: { type: 'string', default: '1' },
    decks: { type: 'string', default: RANKED_DECKS.join(',') },
    name: { type: 'string', default: '[AI] Emperor' },
    ckpt: { type: 'string', default: 'ml/runs/ppo/latest.pt' },
    server: { type: 'string', default: 'wss://the-fool.fly.dev/' },
    'think-ms': { type: 'string', default: '200' },
    'pause-sec': { type: 'string', default: '5' },
    'max-failures': { type: 'string', default: '3' },
    'record-dir': { type: 'string' },
  },
});

const ROOT = join(import.meta.dir, '..', '..');
const RECORD_DIR = args['record-dir'] ?? join(ROOT, 'ml', 'data', 'ranked');
const LOG_DIR = join(ROOT, 'ml', 'runs', 'live');

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const py = args.py ?? fail('--py（Python の実行ファイル）が要ります');
const id = args.id ?? fail('--id（アカウントのユーザー ID）が要ります');
const mode = args.mode ?? 'standard';
const games = Number(args.games);
const parallel = Math.max(1, Number(args.parallel));
const decks = (args.decks ?? '')
  .split(',')
  .map(d => d.trim())
  .filter(d => d.length > 0);
if (decks.length === 0) fail('--decks が空です');
const pauseMs = Number(args['pause-sec']) * 1000;
const maxFailures = Number(args['max-failures']);
const lockFile = join(LOG_DIR, `ranked-${id.slice(0, 8)}.lock`);
mkdirSync(RECORD_DIR, { recursive: true });
mkdirSync(LOG_DIR, { recursive: true });

const stamp = (): string => {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const clock = (): string => new Date().toTimeString().slice(0, 8);
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

// ---- 全体の状態 ----

let attempts = 0; // デッキの順番
let finished = 0; // 終わった試合（勝ち負けがついたもの）
let running = 0; // 試合中・キュー待ちの AI
let wins = 0;
let stopping = false;
const children = new Set<ChildProcess>();

/** まだ試合を始めてよいか（--games に達していないか） */
const wantMore = (): boolean => !stopping && (games <= 0 || finished + running < games);

/** 子プロセスを、その子（Bun の main.ts）ごと止める */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
}

/** 1 試合（キュー待ちから決着まで）。終了コード 0 なら勝ち負けがついた */
function playOne(slot: number, deck: string): Promise<{ code: number; won: boolean }> {
  const s = stamp();
  const argv = [
    'ml/python/play_live.py',
    '--ckpt', args.ckpt ?? 'ml/runs/ppo/latest.pt',
    '--server', args.server ?? 'wss://the-fool.fly.dev/',
    '--matching', mode,
    '--id', id,
    '--name', args.name ?? '[AI] Emperor',
    '--deck-name', deck,
    '--guard',
    '--think-ms', args['think-ms'] ?? '200',
    '--queue-lock', lockFile,
    '--log-file', join(LOG_DIR, `ranked-${s}-${mode}-s${slot}.log`),
    '--record', join(RECORD_DIR, `${s}-${mode}-s${slot}.jsonl`),
    ...rest,
  ];
  const child = spawn(py, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  children.add(child);
  let won = false;
  const prefix = `[s${slot}]`;
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    createInterface({ input: stream }).on('line', line => {
      if (line.includes('[game] 終了: 勝ち')) won = true;
      console.log(`${prefix} ${line}`);
    });
  }
  return new Promise(resolve => {
    child.on('exit', code => {
      children.delete(child);
      resolve({ code: code ?? 1, won });
    });
  });
}

/** AI 1 体ぶんの枠。試合が終わるたびに次の試合を始める */
async function runSlot(slot: number): Promise<void> {
  let failures = 0;
  while (wantMore()) {
    const deck = decks[attempts % decks.length] ?? 'red';
    attempts++;
    running++;
    const total = games <= 0 ? '∞' : String(games);
    console.log(`=== ${clock()} [s${slot}] 試合 ${finished + running}/${total}（${mode}、${deck}）: キューに入ります ===`);
    const { code, won } = await playOne(slot, deck);
    running--;
    if (stopping) return;
    if (code === 0) {
      finished++;
      if (won) wins++;
      failures = 0;
      console.log(`=== ${clock()} [s${slot}] ${won ? '勝ち' : '負け'}（${deck}）。通算 ${wins} 勝 ${finished - wins} 敗 ===`);
    } else if (code === 4) {
      // 相手が切断・放置した、または管理画面から打ち切られた。AI の失敗ではないので、続けて失敗した数には入れない
      failures = 0;
      console.log(`=== ${clock()} [s${slot}] 決着がつかないまま打ち切りました（相手の切断・放置、または管理画面から。${deck}） ===`);
    } else {
      failures++;
      console.log(`=== ${clock()} [s${slot}] 失敗しました（終了コード ${code}、${failures} 回続けて） ===`);
      if (failures >= maxFailures) {
        console.log(`=== [s${slot}] ${maxFailures} 回続けて失敗したので、この枠を止めます（プレイ回数・接続先・ID を確認してください） ===`);
        return;
      }
    }
    if (wantMore()) await sleep(pauseMs);
  }
}

function stopAll(): void {
  if (stopping) return;
  stopping = true;
  console.log(`=== 止めます（AI ${children.size} 体） ===`);
  for (const child of children) killTree(child);
}
process.on('SIGINT', () => {
  stopAll();
  process.exit(130);
});
process.on('SIGTERM', () => {
  stopAll();
  process.exit(143);
});

console.log(`ランクマッチ: ${mode}、AI ${parallel} 体まで並行、デッキ ${decks.join(' → ')}、${games <= 0 ? '止めるまで' : `${games} 試合`}`);
console.log(`キューのロック: ${lockFile}`);
const slots: Promise<void>[] = [];
for (let i = 1; i <= parallel; i++) {
  slots.push(runSlot(i));
  // 起動を少しずらす（モデルの読み込みが重なると遅い）
  await sleep(1500);
}
await Promise.all(slots);
console.log(`${finished} 試合を終えました（${wins} 勝 ${finished - wins} 敗）。記録は ${RECORD_DIR}`);
// 試合数に達して終わったなら成功。全ての枠が失敗で止まったなら失敗
process.exit(games > 0 && finished >= games ? 0 : 1);
