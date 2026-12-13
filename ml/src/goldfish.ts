/**
 * 1 人回し：相手は何もしない（ターン終了だけ）。自分のデッキをどれだけ回せるか（引いた枚数・上限で引けなかった回数）を測る。
 *
 *   bun run ml/src/goldfish.ts --pilot routine-chinju --games 20
 *   bun run ml/src/goldfish.ts --pilot routine-generic@decks-2/神風テトラ --search --games 20
 *
 * 自分が先攻で、自分のターン --turns 回ぶん（既定 4）を打ち、その次の自分のターンの始めで止める。
 * 相手のライフは 99 にして、途中で勝って試合が終わらないようにする。
 * --search を付けると、ドローを最大にする読み（search.ts の objective: draw）を重ねる。
 * 引いた枚数は「自分の 1 ターン目のメインの始め」から「turns+1 ターン目のメインの始め」までに引いた数（ターン始めのドローを含む）。
 */
import { ENV, log, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { appendFileSync } from 'node:fs';
import type { Player } from '@/package/core/class/Player';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { deckSource, parsePilot } from './named-decks';
import { SearchAgent } from './search';
import { drawCount, installDrawCounter } from './draw-counter';

const { values: args } = parseArgs({
  options: {
    pilot: { type: 'string', default: 'routine-chinju' },
    games: { type: 'string', default: '20' },
    turns: { type: 'string', default: '4' },
    'seed-base': { type: 'string', default: '20261212' },
    shard: { type: 'string', default: '0/1' },
    out: { type: 'string' },
    search: { type: 'boolean', default: false },
    'search-candidates': { type: 'string', default: '4' },
    'search-samples': { type: 'string', default: '4' },
    'search-prob': { type: 'string', default: '1' },
    'search-margin': { type: 'string', default: '0.5' },
    'search-min-z': { type: 'string' },
    'search-horizon': { type: 'string', default: '1' },
    'cap-penalty': { type: 'string', default: '1' },
  },
});

installDrawCounter();

/** 何もしない相手：メインはターン終了、それ以外は最初の候補 */
class PassAgent implements Agent {
  readonly name = 'pass';
  readonly record = false;
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.ctx === 'main') {
      const i = req.specs.findIndex(s => s.kind === 'turnEnd');
      if (i >= 0) return { index: i };
    }
    return { index: 0 };
  }
}

/** 自分のターンのメインの始めごとに、累計の引いた枚数と手札を記録する。最初の判断で相手のライフを 99 にする */
class Probe implements Agent {
  readonly name: string;
  readonly record = false;
  readonly wantsDiscard?: boolean | 'valuable';
  readonly starts = new Map<number, { draws: number; capped: number; hand: number }>();
  player: Player | undefined;

  constructor(private base: Agent) {
    this.name = base.name;
    this.wantsDiscard = base.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const me = req.core.players.find(p => p.id === req.playerId);
    if (me && !this.player) {
      this.player = me;
      for (const p of req.core.players) if (p.id !== me.id) p.life = { current: 99, max: 99 };
    }
    if (me && req.ctx === 'main' && req.core.getTurnPlayer().id === me.id && !this.starts.has(req.core.turn)) {
      const c = drawCount(me);
      this.starts.set(req.core.turn, { draws: c.draws, capped: c.capped, hand: me.hand.length });
    }
    return this.base.decide(req);
  }
}

async function main(): Promise<void> {
  const [shardI = 0, shardN = 1] = args.shard.split('/').map(Number);
  const p = parsePilot(args.pilot);
  if (!p) throw new Error(`unknown pilot: ${args.pilot}`);
  const deckOf = await deckSource(p.deck, []);
  const turns = Number(args.turns);
  const out = args.out ? resolveFromCwd(args.out) : undefined;
  const rows: { draws: number; capped: number; hand: number }[] = [];
  const t0 = performance.now();
  const st = { searched: 0, overridden: 0, rollouts: 0, failed: 0 };
  for (let g = 0; g < Number(args.games); g++) {
    if (g % shardN !== shardI) continue;
    const seed = `${args['seed-base']}-${g}`;
    const deck = deckOf();
    const base = p.def.make(true);
    const agent: Agent = args.search
      ? new SearchAgent(
          base,
          {
            candidates: Number(args['search-candidates']),
            samples: Number(args['search-samples']),
            prob: Number(args['search-prob']),
            margin: Number(args['search-margin']),
            minZ: args['search-min-z'] ? Number(args['search-min-z']) : undefined,
            horizon: Number(args['search-horizon']),
            objective: 'draw',
            capPenalty: Number(args['cap-penalty']),
            rollout: { self: () => p.def.make(true), opp: () => new PassAgent() },
          },
          g + 1
        )
      : base;
    const probe = new Probe(agent);
    const search = agent instanceof SearchAgent ? agent : undefined;
    await runGame([deck, deck], [probe, new PassAgent()], {
      seed,
      firstPlayer: 0,
      stopAtTurn: 2 * turns + 2,
      stallTimeoutMs: 120_000,
    });
    if (search) {
      st.searched += search.stats.searched;
      st.overridden += search.stats.overridden;
      st.rollouts += search.stats.rollouts;
      st.failed += search.stats.failed;
    }
    const first = probe.starts.get(1);
    const last = probe.starts.get(2 * turns + 1);
    if (!first || !last) {
      log(`[goldfish] ${seed}: ${turns + 1} ターン目まで届かず（記録したターン ${[...probe.starts.keys()].join(',')}）`);
      continue;
    }
    const row = { draws: last.draws - first.draws, capped: last.capped - first.capped, hand: last.hand };
    rows.push(row);
    if (out) appendFileSync(out, JSON.stringify({ pilot: args.pilot, search: args.search, seed, deck: deck.name, ...row }) + '\n');
  }
  const mean = (f: (r: (typeof rows)[number]) => number): string => (rows.reduce((s, r) => s + f(r), 0) / Math.max(1, rows.length)).toFixed(1);
  const sorted = rows.map(r => r.draws).sort((a, b) => a - b);
  log(
    `[goldfish] ${args.pilot}${args.search ? '+draw-search' : ''}: ${rows.length} 試合、自分の ${turns} ターンで引いた枚数 平均 ${mean(r => r.draws)}` +
      `（最小 ${sorted[0] ?? '-'}・中央 ${sorted[Math.floor(sorted.length / 2)] ?? '-'}・最大 ${sorted[sorted.length - 1] ?? '-'}）、` +
      `上限で引けず ${mean(r => r.capped)}、` +
      (args.search ? `読んだ判断 ${st.searched}・替えた ${st.overridden}・打ち切り試合 ${st.rollouts}（失敗 ${st.failed}）、` : '') +
      `${turns + 1} ターン目の始めの手札 ${mean(r => r.hand)}、${((performance.now() - t0) / 1000).toFixed(0)} 秒（seed ${ENV.seed}）`
  );
}

main()
  .then(() => process.exit(0))
  .catch(e => {
    log(`[goldfish] 失敗: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  });
