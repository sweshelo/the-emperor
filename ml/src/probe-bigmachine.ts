/**
 * ビッグマシンの使われ方を数える（KoK デッキの確認用）。
 *
 *   bun run ml/src/probe-bigmachine.ts --deck kok --vs routine-bushin --vs-deck bushin --games 40
 *
 * 1 体ごとに: 場にいた間の最大 BP・アタックした回数・ブロックした回数・場を離れた直前の判断が KoK の発動だったか
 */
import { parseArgs } from 'node:util';
import './env';
import { Unit } from '@/package/core/class/card';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { findRoutine, namedDeck } from './named-decks';
import { idOf, units } from './routine-common';

const out = (m: string): void => void process.stdout.write(`${m}\n`);
const { values: args } = parseArgs({
  options: {
    deck: { type: 'string', default: 'kok' },
    vs: { type: 'string', default: 'routine-generic' },
    'vs-deck': { type: 'string' },
    games: { type: 'string', default: '40' },
    seed: { type: 'string', default: '20261212' },
  },
});

const BM = '2-0-104';
interface Life {
  maxBP: number;
  attacks: number;
  blocks: number;
  blockOffers: number;
  leftAfterKok: boolean;
  left: boolean;
}
const lives = new Map<string, Life>();
const kokDrives = { total: 0, noRed: 0 };

class Probe implements Agent {
  readonly record = false;
  readonly name: string;
  readonly wantsDiscard?: boolean | 'valuable';
  private seen = new Set<string>();
  private lastWasKok = false;
  constructor(private readonly inner: Agent, private readonly game: number) {
    this.name = inner.name;
    this.wantsDiscard = inner.wantsDiscard;
  }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const me = req.core.players.find(p => p.id === req.playerId);
    if (me) {
      const now = new Set<string>();
      for (const u of units(me.field)) {
        if (idOf(u) !== BM) continue;
        const key = `${this.game}:${u.id}`;
        now.add(key);
        const l = lives.get(key) ?? { maxBP: 0, attacks: 0, blocks: 0, blockOffers: 0, leftAfterKok: false, left: false };
        l.maxBP = Math.max(l.maxBP, u.currentBP);
        lives.set(key, l);
      }
      for (const key of this.seen) {
        const l = lives.get(key);
        if (l && !now.has(key) && !l.left) {
          l.left = true;
          l.leftAfterKok = this.lastWasKok;
        }
      }
      this.seen = now;
    }
    if (req.ctx === 'block') {
      for (const sp of req.specs) {
        if (sp.card instanceof Unit && idOf(sp.card) === BM) {
          const l = lives.get(`${this.game}:${sp.card.id}`);
          if (l) l.blockOffers++;
        }
      }
    }
    const r = await this.inner.decide(req);
    const spec = req.specs[r.index];
    this.lastWasKok = req.ctx === 'intercept' && idOf(spec?.card) === 'PR-237';
    if (me && req.ctx === 'main' && spec?.kind === 'drive' && spec.card && me.trigger.some(t => idOf(t) === 'PR-237')) {
      kokDrives.total++;
      if (!units(me.field).some(u => u.catalog.color === 1) && spec.card.catalog.color !== 1) kokDrives.noRed++;
    }
    if (spec?.card instanceof Unit && idOf(spec.card) === BM) {
      const l = lives.get(`${this.game}:${spec.card.id}`);
      if (l && req.ctx === 'main' && spec.kind === 'attack') l.attacks++;
      if (l && req.ctx === 'block') l.blocks++;
    }
    return r;
  }
}

const kok = findRoutine('routine-kok');
const vs = findRoutine(args.vs);
if (!kok || !vs) throw new Error('unknown routine');
const deckA = namedDeck(args.deck);
const deckB = namedDeck(args['vs-deck'] ?? args.deck);
const games = Number(args.games);
for (let g = 0; g < games; g++) {
  const a = new Probe(kok.make(true), g);
  const b = vs.make(true);
  const seat = g % 2;
  await runGame(seat === 0 ? [deckA, deckB] : [deckB, deckA], seat === 0 ? [a, b] : [b, a], {
    gameId: `probe-${g}`,
    seed: String(Number(args.seed) + Math.floor(g / 2)),
    stallTimeoutMs: 60_000,
  });
}
const all = [...lives.values()];
const n = all.length || 1;
const avg = (f: (l: Life) => number): string => (all.reduce((x, l) => x + f(l), 0) / n).toFixed(2);
out(`ビッグマシン ${all.length} 体（${games} 試合、${args.deck} 対 ${args.vs}@${deckB.name}）`);
out(`  最大 BP の平均 ${avg(l => l.maxBP)}（8000 以上で【貫通】: ${all.filter(l => l.maxBP >= 8000).length} 体）`);
out(`  アタック ${avg(l => l.attacks)} 回/体・ブロック ${avg(l => l.blocks)} 回/体（ブロックできた場面 ${avg(l => l.blockOffers)} 回/体）`);
out(`  場を離れた ${all.filter(l => l.left).length} 体のうち、直前が KoK の発動 ${all.filter(l => l.leftAfterKok).length} 体`);
out(`KoK がトリガーゾーンにある時の自分の召喚 ${kokDrives.total} 回のうち、赤がいなくて撃てない ${kokDrives.noRed} 回`);
process.exit(0);
