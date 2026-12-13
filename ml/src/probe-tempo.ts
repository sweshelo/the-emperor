/**
 * テンポの計測: ターン終了時に使い残した CP、ターンごとの召喚・アタックの回数、ライフの推移。
 *   bun run src/probe-tempo.ts --a routine-purple --b routine-hitomi --games 100
 */
import { parseArgs } from 'node:util';
import { mulberry32 } from './env';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { findRoutine, namedDeck } from './named-decks';

const { values: args } = parseArgs({
  options: {
    a: { type: 'string' }, 'a-deck': { type: 'string' },
    b: { type: 'string' }, 'b-deck': { type: 'string' },
    seed: { type: 'string', default: '32000' },
    games: { type: 'string', default: '100' },
  },
});
const out = (m: string): void => void process.stdout.write(`${m}\n`);
const defA = findRoutine(args.a ?? '');
const defB = findRoutine(args.b ?? '');
if (!defA || !defB) throw new Error('unknown routine');
const deckA = namedDeck(args['a-deck'] ?? defA.deck ?? '');
const deckB = namedDeck(args['b-deck'] ?? defB.deck ?? '');

const st = { turns: 0, waste: 0, wasteWithHand: 0, idle: 0, drives: 0, attacks: 0, sets: 0, jokers: 0 };
const byTurn = new Map<number, { n: number; waste: number; field: number; oppField: number; life: number; oppLife: number }>();
const ends = new Map<string, number>();
class Probe implements Agent {
  readonly record = false;
  readonly name: string;
  private acted = false;
  constructor(private readonly inner: Agent) { this.name = inner.name; }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const r = await this.inner.decide(req);
    if (req.ctx !== 'main') return r;
    const s = req.specs[r.index];
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!s || !me) return r;
    if (s.kind === 'drive' || s.kind === 'evolve' || s.kind === 'override') { st.drives++; this.acted = true; }
    if (s.kind === 'attack') st.attacks++;
    if (s.kind === 'joker') st.jokers++;
    if (s.kind === 'turnEnd') {
      st.turns++;
      const playable = me.hand.some(h => h.catalog.type === 'unit' && h.currentCost <= me.cp.current);
      st.waste += me.cp.current;
      if (playable) st.wasteWithHand++;
      if (!this.acted) st.idle++;
      this.acted = false;
      const t = req.core.round ?? 0;
      const e = byTurn.get(t) ?? { n: 0, waste: 0, field: 0, oppField: 0, life: 0, oppLife: 0 };
      e.n++; e.waste += me.cp.current; e.field += me.field.length; e.oppField += me.opponent.field.length;
      e.life += me.life.current; e.oppLife += me.opponent.life.current;
      byTurn.set(t, e);
      const left = me.hand.filter(h => h.catalog.type === 'unit' && h.currentCost <= me.cp.current).map(h => h.catalog.name);
      for (const n of left) ends.set(n, (ends.get(n) ?? 0) + 1);
    }
    return r;
  }
}
const reasons = new Map<string, number>();
let wins = 0; let done = 0; let turnsSum = 0;
const games = Number(args.games);
for (let g = 0; g < games; g++) {
  const seed = Number(args.seed) + Math.floor(g / 2);
  Math.random = mulberry32(seed);
  const a = new Probe(defA.make(true));
  const b = defB.make(true);
  const seat = g % 2;
  Math.random = mulberry32(seed ^ 0x5bd1e995);
  const rec = await runGame(seat === 0 ? [deckA, deckB] : [deckB, deckA], seat === 0 ? [a, b] : [b, a], {
    gameId: `tempo-${g}`, seed: String(seed), stallTimeoutMs: 60_000, maxTotalActions: 3000,
  });
  if (rec.winner === null || rec.winner === undefined) continue;
  done++; turnsSum += rec.turns;
  if (rec.winner === seat) wins++;
  const k = `${rec.winner === seat ? "win" : "loss"}:${rec.reason}`;
  reasons.set(k, (reasons.get(k) ?? 0) + 1);
}
out(`${args.a} vs ${args.b}: ${wins}/${done}  平均ターン ${(turnsSum / done).toFixed(1)}`);
out(`手番 ${st.turns}: 残 CP ${(st.waste / st.turns).toFixed(2)}/手番・出せるユニットを残して終了 ${(100 * st.wasteWithHand / st.turns).toFixed(1)}%・何も出さない手番 ${(100 * st.idle / st.turns).toFixed(1)}%`);
out(`召喚 ${(st.drives / st.turns).toFixed(2)}・アタック ${(st.attacks / st.turns).toFixed(2)}・ジョーカー ${(st.jokers / done).toFixed(2)}/試合`);
for (const [t, e] of [...byTurn].sort((x, y) => x[0] - y[0]).slice(0, 8)) {
  out(`  R${t}: n ${e.n} 残CP ${(e.waste / e.n).toFixed(2)} 場 ${(e.field / e.n).toFixed(1)} 対 ${(e.oppField / e.n).toFixed(1)}  ライフ ${(e.life / e.n).toFixed(1)} 対 ${(e.oppLife / e.n).toFixed(1)}`);
}
out(`出せたのに残したユニット: ${[...ends].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(' / ')}`);
out(`終わり方: ${[...reasons].map(([k, v]) => `${k} ${v}`).join(" / ")}`);
process.exit(0);
