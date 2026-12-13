/**
 * 1 試合の流れを読むためのログ。両者の判断（候補の種類・カード・理由）と、ターンごとの盤面を出す。
 *
 *   bun run src/watch-game.ts --a routine-purple --a-deck purple --b routine-hitomi --b-deck hitomi --seed 32000 --game 0
 *
 * --game は deck-bench.ts と同じ番号の付け方（シード = seed + game/2、席 = game%2）
 */
import { parseArgs } from 'node:util';
import { mulberry32 } from './env';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { findRoutine, namedDeck } from './named-decks';
import type { Player } from '@/package/core/class/Player';

const { values: args } = parseArgs({
  options: {
    a: { type: 'string' }, 'a-deck': { type: 'string' },
    b: { type: 'string' }, 'b-deck': { type: 'string' },
    seed: { type: 'string', default: '32000' },
    game: { type: 'string', default: '0' },
    all: { type: 'boolean', default: false },
  },
});
const out = (m: string): void => void process.stdout.write(`${m}\n`);
const defA = findRoutine(args.a ?? '');
const defB = findRoutine(args.b ?? '');
if (!defA || !defB) throw new Error('unknown routine');
const deckA = namedDeck(args['a-deck'] ?? defA.deck ?? '');
const deckB = namedDeck(args['b-deck'] ?? defB.deck ?? '');

const board = (p: Player): string => {
  const f = p.field.map(u => `${u.catalog.name}(${u.currentBP}${u.lv > 1 ? ` Lv${u.lv}` : ''})`).join(', ');
  const h = p.hand.map(c => `${c.catalog.name}:${c.currentCost}`).join(" ");
  return `[${h}] life ${p.life.current} cp ${p.cp.current}/${p.cp.max} 手札 ${p.hand.length} 山 ${p.deck.length} 紫 ${p.purple ?? 0} trig ${p.trigger.length} | ${f}`;
};

class Logged implements Agent {
  readonly record = false;
  readonly name: string;
  constructor(private readonly inner: Agent, private readonly tag: string) { this.name = inner.name; }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const r = await this.inner.decide(req);
    const s = req.specs[r.index];
    if (args.all || req.n > 1) {
      const card = s?.card ? s.card.catalog.name : '';
      const c2 = s?.card2 ? ` <- ${s.card2.catalog.name}` : '';
      const opt = s?.optionIndex !== undefined ? ` #${s.optionIndex}` : '';
      const src = req.prompt.source ? ` [src ${req.prompt.source.catalog.name}]` : '';
      out(`  ${this.tag} ${req.ctx}${src}: ${s?.kind ?? '?'} ${card}${c2}${opt}${r.note ? `  // ${r.note.slice(0, 120)}` : ''}`);
    }
    return r;
  }
}

const g = Number(args.game);
const seed = Number(args.seed) + Math.floor(g / 2);
Math.random = mulberry32(seed);
const a = new Logged(defA.make(true), 'A');
const b = new Logged(defB.make(true), 'B');
const seat = g % 2;
Math.random = mulberry32(seed ^ 0x5bd1e995);
const rec = await runGame(seat === 0 ? [deckA, deckB] : [deckB, deckA], seat === 0 ? [a, b] : [b, a], {
  gameId: `watch-${g}`, seed: String(seed), stallTimeoutMs: 60_000, maxTotalActions: 3000,
  onTurnChange(core) {
    const pa = core.players[seat];
    const pb = core.players[1 - seat];
    if (!pa || !pb) return;
    out(`== turn ${core.round ?? '?'}  手番 ${core.getTurnPlayer().id === pa.id ? 'A' : 'B'}`);
    out(`   A ${board(pa)}`);
    out(`   B ${board(pb)}`);
  },
});
out(`winner: ${rec.winner === seat ? 'A' : rec.winner === null ? 'none' : 'B'} (${rec.reason}) turns ${rec.turns}`);
process.exit(0);
