/**
 * ドロー（手札の増え方）と勝敗の関係を測る。ルーチンどうしを戦わせ、席ごとに引いた枚数・手札の枚数などを記録する。
 *
 *   bun run ml/src/draw-stats.ts --games 300 --shard 0/14 --out runs/draw-stats/s0.jsonl
 *
 * 引いた枚数は Player.draw（ターン始めのドローも効果のドローも通る）を数える。手札が上限で引けなかった回数も数える。
 * 自分のターンの手札の枚数は、そのターンのメインの判断のうち最初と最後の時点のもの。
 * パイロットは汎用ルーチン（decks-2 のデッキ）と、規定デッキの専用ルーチン（赤単・緑単・ヒトミ・青単・珍獣）。
 */
import { ENV, log, mulberry32, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { appendFileSync } from 'node:fs';
import type { Player } from '@/package/core/class/Player';
import { drawCount, installDrawCounter } from './draw-counter';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { DeckList } from './decks';
import { deckSource, parsePilot } from './named-decks';

const { values: args } = parseArgs({
  options: {
    games: { type: 'string', default: '300' },
    shard: { type: 'string', default: '0/1' },
    out: { type: 'string' },
    pilots: {
      type: 'string',
      default: 'routine-generic@decks-2*6,routine,routine-green,routine-hitomi,routine-blue,routine-chinju*2',
    },
  },
});

installDrawCounter();
const counts = { get: (p: Player) => drawCount(p) };

/** 自分のターンのメインの判断ごとに、ターン・手札・場・累計ドローを記録してから元のエージェントに任せる */
class Probe implements Agent {
  readonly name: string;
  readonly record = false;
  readonly wantsDiscard?: boolean | 'valuable';
  /** ターン → [最初の手札, 最後の手札, 最後の場のユニット数, そのターン最初の時点の累計ドロー, 最後の時点の累計ドロー] */
  readonly turns = new Map<number, [number, number, number, number, number]>();
  /** この席のプレイヤー（試合の後に累計のドロー・引けなかった回数を読む） */
  player: Player | undefined;

  constructor(private base: Agent) {
    this.name = base.name;
    this.wantsDiscard = base.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.ctx === 'main') {
      const me = req.core.players.find(p => p.id === req.playerId);
      if (me) this.player = me;
      if (me && req.core.getTurnPlayer().id === me.id) {
        const draws = counts.get(me)?.draws ?? 0;
        const t = req.core.turn;
        const cur = this.turns.get(t);
        if (cur) {
          cur[1] = me.hand.length;
          cur[2] = me.field.length;
          cur[4] = draws;
        } else this.turns.set(t, [me.hand.length, me.hand.length, me.field.length, draws, draws]);
      }
    }
    return this.base.decide(req);
  }
}

async function main(): Promise<void> {
  const [shardI = 0, shardN = 1] = args.shard.split('/').map(Number);
  const out = args.out ? resolveFromCwd(args.out) : undefined;
  const specs = args.pilots.split(',').flatMap(s => {
    const [name = '', times = '1'] = s.split('*');
    return Array.from({ length: Number(times) }, () => name);
  });
  const defs = await Promise.all(
    specs.map(async spec => {
      const p = parsePilot(spec);
      if (!p) throw new Error(`unknown pilot: ${spec}`);
      return { label: spec, make: () => p.def.make(false), deck: await deckSource(p.deck, []) };
    })
  );
  const rng = mulberry32(1000 + shardI);
  const pick = <T>(xs: readonly T[]): T => {
    const x = xs[Math.floor(rng() * xs.length)];
    if (x === undefined) throw new Error('empty');
    return x;
  };
  const games = Number(args.games);
  let done = 0;
  for (let g = 0; g < games; g++) {
    const p0 = pick(defs);
    const p1 = pick(defs);
    const decks: [DeckList, DeckList] = [p0.deck(), p1.deck()];
    const probes: [Probe, Probe] = [new Probe(p0.make()), new Probe(p1.make())];
    const rec = await runGame(decks, [probes[0], probes[1]], {
      seed: `draw-stats-${shardI}-${g}`,
      stallTimeoutMs: 60_000,
    });
    if (rec.winner === null) continue;
    const rows = [0, 1].map(seat => {
      const pr = probes[seat === 0 ? 0 : 1];
      const turns = [...pr.turns.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, h0: v[0], h1: v[1], f: v[2], d0: v[3], d1: v[4] }));
      return {
        game: `${shardI}-${g}`,
        seat,
        pilot: (seat === 0 ? p0 : p1).label,
        deck: decks[seat === 0 ? 0 : 1].name,
        oppDeck: decks[seat === 0 ? 1 : 0].name,
        won: rec.winner === seat,
        turns: rec.turns,
        reason: rec.reason,
        draws: pr.player ? (counts.get(pr.player)?.draws ?? 0) : 0,
        capped: pr.player ? (counts.get(pr.player)?.capped ?? 0) : 0,
        ownTurns: turns,
      };
    });
    if (out) for (const r of rows) appendFileSync(out, JSON.stringify(r) + '\n');
    done++;
  }
  log(`[draw-stats] shard ${shardI}/${shardN}: ${done}/${games} 試合（seed ${ENV.seed}）`);
}

main()
  .then(() => process.exit(0))
  .catch(e => {
  log(`[draw-stats] 失敗: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
