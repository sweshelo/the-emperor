/**
 * 有利さの式 Φ(s)（potential.ts）の係数を、ルーチンどうしの対戦から当てはめる（PyTorch もモデルも要らない）。
 *
 *   bun run ml/src/fit-potential-routines.ts --games 400 --out ml/runs/potential/coef-routines.json
 *
 * 4 つの専用ルーチン（赤・緑・ヒトミ・青）を性格の抽選つきで総当たりさせ、メインの判断の時点の材料と、
 * その判断をした側が最後に勝ったかを集めて、ロジスティック回帰（L2 正則化つき）で当てはめる。
 * 本来はモデルの自己対戦から当てはめる（python/fit_potential.py）。こちらは係数がまだないときの代わりと、
 * 探索（search.ts）をモデルなしで試すためのもの。
 */
import { log, mulberry32, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runGame } from './game';
import { HeadlessRoom } from './room';
import type { Agent } from './agents';
import { ROUTINES, namedDeck } from './named-decks';
import { POTENTIAL_FEATURES, potentialFeatures, type Potential } from './potential';

const { values: args } = parseArgs({
  options: {
    games: { type: 'string', default: '400' },
    seed: { type: 'string', default: '1' },
    out: { type: 'string', default: 'ml/runs/potential/coef-routines.json' },
    l2: { type: 'string', default: '0.001' },
  },
});

const pilots = ROUTINES.filter(r => r.deck !== undefined);
const games = Number(args.games);
const rows: { x: number[]; y: number; game: number }[] = [];
let done = 0;
for (let g = 0; g < games; g++) {
  const a = pilots[g % pilots.length];
  const b = pilots[Math.floor(g / pilots.length) % pilots.length];
  if (!a?.deck || !b?.deck) continue;
  Math.random = mulberry32(Number(args.seed) * 1_000_003 + g);
  const pending: { pid: string; x: number[] }[] = [];
  const wrap = (inner: Agent): Agent => ({
    name: inner.name,
    record: false,
    decide: req => {
      if (req.ctx === 'main') pending.push({ pid: req.playerId, x: potentialFeatures(req.core, req.playerId) });
      return inner.decide(req);
    },
  });
  const room = new HeadlessRoom('fit');
  const rec = await runGame([namedDeck(a.deck), namedDeck(b.deck)], [wrap(a.make(false)), wrap(b.make(false))], { room });
  if (rec.winner === null) continue;
  const winnerId = room.core.players[rec.winner]?.id;
  for (const p of pending) rows.push({ x: p.x, y: p.pid === winnerId ? 1 : 0, game: g });
  done++;
  if (done % 50 === 0) log(`[fit] ${done} 試合、局面 ${rows.length}`);
}

// 試合単位で 8:2 に分ける
const isTest = (g: number): boolean => g % 5 === 4;
const train = rows.filter(r => !isTest(r.game));
const test = rows.filter(r => isTest(r.game));
const d = POTENTIAL_FEATURES.length;
const w = Array.from({ length: d }, () => 0);
let b = 0;
const sig = (z: number): number => 1 / (1 + Math.exp(-z));
const dot = (x: number[]): number => x.reduce((s, xi, i) => s + xi * (w[i] ?? 0), b);
const l2 = Number(args.l2);
for (let it = 0; it < 3000; it++) {
  const gw = Array.from({ length: d }, () => 0);
  let gb = 0;
  for (const r of train) {
    const e = sig(dot(r.x)) - r.y;
    r.x.forEach((xi, i) => (gw[i] = (gw[i] ?? 0) + e * xi));
    gb += e;
  }
  const lr = 0.5;
  for (let i = 0; i < d; i++) w[i] = (w[i] ?? 0) - lr * ((gw[i] ?? 0) / train.length + l2 * (w[i] ?? 0));
  b -= (lr * gb) / train.length;
}
const metrics = (rs: typeof rows): { ll: number; acc: number } => {
  let ll = 0;
  let ok = 0;
  for (const r of rs) {
    const p = Math.min(1 - 1e-9, Math.max(1e-9, sig(dot(r.x))));
    ll += r.y ? -Math.log(p) : -Math.log(1 - p);
    if ((p > 0.5 ? 1 : 0) === r.y) ok++;
  }
  return { ll: ll / Math.max(1, rs.length), acc: ok / Math.max(1, rs.length) };
};
const m = metrics(test);
log(`[fit] ${done} 試合・局面 ${rows.length}（検証 ${test.length}）: 検証の対数損失 ${m.ll.toFixed(3)}、正解率 ${(m.acc * 100).toFixed(1)}%`);
POTENTIAL_FEATURES.forEach((f, i) => log(`  ${f.padEnd(16)} ${(w[i] ?? 0).toFixed(3)}`));
const out: Potential = { features: [...POTENTIAL_FEATURES], w, b };
const path = resolveFromCwd(args.out);
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, JSON.stringify(out, null, 2));
log(`[fit] ${path} に保存しました`);
process.exit(0);
