/**
 * スループット計測とベースライン同士の対戦。
 *
 *   bun run ml/src/bench.ts [games] [concurrency] [agentA] [agentB]
 *   例: bun run ml/src/bench.ts 200 16 greedy random
 */
import { log } from './env';
import { runGame, type GameRecord } from './game';
import { GreedyAgent, RandomAgent, type Agent } from './agents';
import { generateDeckPool, loadDeckPool, type DeckList } from './decks';

const games = Number(process.argv[2] ?? 100);
const concurrency = Number(process.argv[3] ?? 8);
const makeAgent = (name: string | undefined): Agent => (name === 'greedy' ? new GreedyAgent() : new RandomAgent());
const agentA = makeAgent(process.argv[4]);
const agentB = makeAgent(process.argv[5]);

const deckPath = process.env.ML_DECKS;
const pool: DeckList[] = deckPath ? await loadDeckPool(deckPath) : generateDeckPool(Number(process.env.ML_DECK_SEED ?? 1));
const pick = (): DeckList => {
  const d = pool[Math.floor(Math.random() * pool.length)];
  if (!d) throw new Error('empty deck pool');
  return d;
};

const records: GameRecord[] = [];
let started = 0;
const t0 = performance.now();

async function lane(): Promise<void> {
  while (started < games) {
    started++;
    // 席の偏りを消すため、A/B を交互の席に座らせる
    const swap = started % 2 === 0;
    const rec = await runGame([pick(), pick()], swap ? [agentB, agentA] : [agentA, agentB]);
    records.push(swap ? { ...rec, winner: rec.winner === null ? null : 1 - rec.winner } : rec);
  }
}

await Promise.all(Array.from({ length: concurrency }, () => lane()));
const sec = (performance.now() - t0) / 1000;

const ok = records.filter(r => !r.error);
const winsA = ok.filter(r => r.winner === 0).length;
const reasons: Record<string, number> = {};
for (const r of records) reasons[r.error ?? r.reason] = (reasons[r.error ?? r.reason] ?? 0) + 1;
const avg = (f: (r: GameRecord) => number): number => ok.reduce((s, r) => s + f(r), 0) / Math.max(ok.length, 1);

log({
  games: records.length,
  seconds: Number(sec.toFixed(2)),
  gamesPerSec: Number((records.length / sec).toFixed(2)),
  msPerGame: Number(((sec * 1000) / records.length).toFixed(1)),
  agentA: agentA.name,
  agentB: agentB.name,
  winRateA: Number((winsA / Math.max(ok.length, 1)).toFixed(3)),
  avgTurns: Number(avg(r => r.turns).toFixed(1)),
  avgActions: Number(avg(r => r.actions).toFixed(1)),
  avgDecisions: Number(avg(r => r.decisions).toFixed(1)),
  endReasons: reasons,
});
process.exit(0);
