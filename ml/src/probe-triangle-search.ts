/**
 * 大三角のサーチ（ベガ → デネブ、デネブ → アルタイル、アルタイル → ベガ を「デッキから 1 枚引く」）の空打ち率を測る。
 * 大三角のユニットを召喚すると決めた時点で、引く相方がデッキに残っているかを見る（特殊召喚は数えない）。
 *
 *   bun run ml/src/probe-triangle-search.ts --games 200 [--routine routine-triangle] [--vs routine-generic] [--vs-deck triangle]
 */
import { parseArgs } from 'node:util';
import './env';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { findRoutine, namedDeck } from './named-decks';
import { idOf } from './routine-common';

const { values: args } = parseArgs({
  options: {
    routine: { type: 'string', default: 'routine-triangle' },
    deck: { type: 'string', default: 'triangle' },
    vs: { type: 'string', default: 'routine-generic' },
    'vs-deck': { type: 'string' },
    games: { type: 'string', default: '200' },
    seed: { type: 'string', default: '9000' },
  },
});
const out = (m: string): void => void process.stdout.write(`${m}\n`);

const TARGET: Record<string, string> = { '2-2-010': '2-2-022', '2-2-022': '2-2-016', '2-2-016': '2-2-010' };
const NAME: Record<string, string> = { '2-2-010': 'ベガ', '2-2-022': 'デネブ', '2-2-016': 'アルタイル' };

interface Tally { casts: number; misses: number; by: Record<string, { casts: number; misses: number }> }
const newTally = (): Tally => ({ casts: 0, misses: 0, by: {} });

class Probe implements Agent {
  readonly record = false;
  readonly name: string;
  constructor(private readonly inner: Agent, readonly tally: Tally) {
    this.name = inner.name;
  }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const r = await this.inner.decide(req);
    const s = req.specs[r.index];
    const id = idOf(s?.card);
    const want = TARGET[id];
    if (req.ctx === 'main' && s?.kind === 'drive' && want) {
      const me = req.core.players.find(p => p.id === req.playerId);
      if (me) {
        const miss = !me.deck.some(d => idOf(d) === want);
        const b = (this.tally.by[id] ??= { casts: 0, misses: 0 });
        b.casts++;
        this.tally.casts++;
        if (miss) {
          b.misses++;
          this.tally.misses++;
        }
      }
    }
    return r;
  }
}

const defA = findRoutine(args.routine);
const defB = findRoutine(args.vs);
if (!defA || !defB) throw new Error('unknown routine');
const deckA = namedDeck(args.deck);
const deckB = namedDeck(args['vs-deck'] ?? args.deck);
const games = Number(args.games);
const tA = newTally();
const tB = newTally();
let done = 0;
const perGame: number[] = [];
for (let g = 0; g < games; g++) {
  const before = { c: tA.casts, m: tA.misses };
  const a = new Probe(defA.make(true), tA);
  const b = new Probe(defB.make(true), tB);
  const seat = g % 2;
  const rec = await runGame(seat === 0 ? [deckA, deckB] : [deckB, deckA], seat === 0 ? [a, b] : [b, a], {
    gameId: `probe-tri-${g}`,
    seed: String(Number(args.seed) + Math.floor(g / 2)),
    stallTimeoutMs: 60_000,
    maxTotalActions: 3000,
  });
  if (rec.winner === null || rec.winner === undefined) continue;
  done++;
  const c = tA.casts - before.c;
  if (c > 0) perGame.push((tA.misses - before.m) / c);
}
const pct = (m: number, c: number): string => (c ? `${((m / c) * 100).toFixed(1)}%` : '-');
const show = (label: string, t: Tally): void => {
  out(`${label}: 召喚 ${(t.casts / done).toFixed(2)} 回/試合・空打ち ${(t.misses / done).toFixed(2)} 回/試合・空打ち率 ${pct(t.misses, t.casts)}`);
  for (const [id, b] of Object.entries(t.by)) out(`  ${NAME[id]}（→${NAME[TARGET[id] ?? ''] ?? ''}）: 召喚 ${b.casts}・空打ち ${b.misses}（${pct(b.misses, b.casts)}）`);
};
out(`試合 ${done}/${games}`);
show(`${args.routine}@${deckA.name}`, tA);
if (deckB.name === deckA.name) show(`${args.vs}@${deckB.name}`, tB);
const avg = perGame.length ? perGame.reduce((x, y) => x + y, 0) / perGame.length : 0;
out(`1 試合ごとの空打ち率の平均（召喚した ${perGame.length} 試合）: ${(avg * 100).toFixed(1)}%`);
process.exit(0);
