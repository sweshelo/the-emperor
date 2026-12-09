/**
 * ヘッドレス実行のための実行環境セットアップ。
 *
 * - the-fool の config.ts は `./config.yaml` を cwd 相対で読むため、the-fool に chdir する
 * - 演出用の setTimeout 待ち (2000ms 等) を待たずに次の周回へ回す（Windows のタイマー精度による遅れも避ける）
 * - エンジンの console 出力を抑制する（stdout はワーカーのプロトコルに使う）
 * - Math.random をシード付き PRNG に差し替える
 *
 * このモジュールは the-fool のモジュールより先に評価される必要がある。
 * エントリポイントでは必ず最初に import すること。
 */

import { dirname, join, resolve } from 'node:path';
import { appendFileSync, mkdirSync } from 'node:fs';

// URL#pathname は Windows で `/C:/...` になるため、import.meta.dir（OS ネイティブのパス）を使う
const theFoolDir = join(import.meta.dir, '..', '..', 'the-fool');
/** chdir 前のカレントディレクトリ。CLI 引数の相対パスはこれを基準に解決する */
const originalCwd = process.cwd();
process.chdir(theFoolDir);

/** 起動時のカレントディレクトリ基準で絶対パスに変換する（絶対パスはそのまま。Windows の `C:\...` も含む） */
export function resolveFromCwd(p: string): string {
  return resolve(originalCwd, p);
}

const originalSetTimeout = globalThis.setTimeout;
/** 0ms にする前の setTimeout（対戦クライアントなど、実時間で待ちたい処理に使う） */
export const realSetTimeout = originalSetTimeout;
/** 実時間で待つ */
export const sleep = (ms: number): Promise<void> => new Promise(resolve => originalSetTimeout(resolve, ms));
// Windows ではタイマーの最小単位が約 15ms のため、0ms のタイマーでも毎回それだけ待たされる。
// そこで setImmediate で次のイベントループの周回にすぐ回す（エンジンは clearTimeout を使わないので挙動は同じ）。
// ML_FAST_TIMERS=0 で元の 0ms タイマーに戻す
const fastTimers = process.env.ML_FAST_TIMERS !== '0';
const zeroDelaySetTimeout = (handler: () => void): ReturnType<typeof originalSetTimeout> => {
  if (fastTimers) {
    setImmediate(handler);
    return originalSetTimeout(() => {}, 0);
  }
  return originalSetTimeout(handler, 0);
};
Object.defineProperty(globalThis, 'setTimeout', {
  value: zeroDelaySetTimeout,
  writable: true,
  configurable: true,
});

const verbose = process.env.ML_VERBOSE === '1';
if (!verbose) {
  const noop = (): void => {};
  console.log = noop;
  console.info = noop;
  console.warn = noop;
  console.error = noop;
  console.debug = noop;
}

/** mulberry32: 32bit シード付き PRNG */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const seed = Number(process.env.ML_SEED ?? Date.now() % 2147483647);
Math.random = mulberry32(seed);

/** stderr へのログ（console は抑制しているため） */
let logFile: string | undefined;

/** log の出力をファイルにも追記する（対戦のログを後で読むため） */
export function setLogFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  logFile = path;
}

export function log(...args: unknown[]): void {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n';
  process.stderr.write(line);
  if (logFile) appendFileSync(logFile, line);
}

export const ENV = { theFoolDir, originalCwd, seed, verbose };
