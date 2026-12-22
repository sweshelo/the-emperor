/**
 * ソリティア（ワンターンキルアーク）の先攻 1 ターン目キルを試す。相手は何もしない。先攻 1 ターン目だけ打つ。
 *
 *   bun run ml/src/solitaire.ts --games 100 --out runs/solitaire/base.jsonl
 *   bun run ml/src/solitaire.ts --games 20 --search --search-samples 4 --out runs/solitaire/search.jsonl
 *
 * 打ち方は routine-otk.ts（守ること OtkGuard を必ず被せる）。--search で、各判断を候補ごとにターンの終わりまで打ち比べる
 * （点は otkScore：勝てば 100、勝てなければアーク条件への近さ）。試合ごとに 1 行（勝ったか・終わりの盤面）を --out に書く。
 * 1 ターン目で勝った試合は、ログに「勝ち」と出す。
 */
import { ENV, log, mulberry32, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { appendFileSync } from 'node:fs';
import type { Player } from '@/package/core/class/Player';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { NAMED_DECKS } from './named-decks';
import { SearchAgent } from './search';
import { drawCount, installDrawCounter } from './draw-counter';
import { OtkGuard, OtkRoutineAgent, otkScore, parseOtkMulligan } from './routine-otk';

const { values: args } = parseArgs({
  options: {
    games: { type: 'string', default: '20' },
    deck: { type: 'string', default: 'otk-arc' },
    'seed-base': { type: 'string', default: '20261212' },
    shard: { type: 'string', default: '0/1' },
    out: { type: 'string' },
    noise: { type: 'string', default: '0' },
    search: { type: 'boolean', default: false },
    'search-candidates': { type: 'string', default: '4' },
    'search-samples': { type: 'string', default: '4' },
    'search-prob': { type: 'string', default: '1' },
    'search-margin': { type: 'string', default: '0.5' },
    'search-min-z': { type: 'string' },
    'rollout-noise': { type: 'string', default: '0.05' },
    trace: { type: 'boolean', default: false },
    // マリガンで残す手札の条件（routine-otk.ts の OtkMulligan）
    mulligan: { type: 'string', default: 'base' },
  },
});

installDrawCounter();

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

/** 自分のプレイヤーを覚え、メインの判断の数を数える */
class Probe implements Agent {
  readonly name: string;
  readonly record = false;
  player: Player | undefined;
  mains = 0;
  constructor(private base: Agent) {
    this.name = base.name;
  }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    this.player ??= req.core.players.find(p => p.id === req.playerId);
    if (req.ctx === 'main') this.mains++;
    const res = await this.base.decide(req);
    if (args.trace && this.player) {
      const p = this.player;
      const s = req.specs[res.index];
      const nm = (c: { catalog: { name: string }; lv?: number } | undefined): string => (c ? `${c.catalog.name}${c.lv && c.lv > 1 ? `Lv${c.lv}` : ''}` : '');
      log(
        `  [${req.ctx}] ${s?.kind ?? '?'} ${nm(s?.card)}${s?.optionIndex !== undefined ? `#${s.optionIndex}` : ''}` +
          ` | 命${p.life.current} CP${p.cp.current} 紫${p.purple ?? 0} ゲ${p.joker.gauge} 山${p.deck.length} 捨${p.trash.length}` +
          ` 手[${p.hand.map(c => nm(c)).join(',')}] 場[${p.field.map(c => nm(c)).join(',')}] ゾ[${p.trigger.map(c => nm(c)).join(',')}]`
      );
    }
    return res;
  }
}

async function main(): Promise<void> {
  const [shardI = 0, shardN = 1] = args.shard.split('/').map(Number);
  const deck = NAMED_DECKS[args.deck];
  if (!deck) throw new Error(`unknown deck: ${args.deck}`);
  const out = args.out ? resolveFromCwd(args.out) : undefined;
  const t0 = performance.now();
  let n = 0;
  let wins = 0;
  for (let g = 0; g < Number(args.games); g++) {
    if (g % shardN !== shardI) continue;
    const seed = `${args['seed-base']}-${g}`;
    const rng = mulberry32(g + 1);
    const base = new OtkRoutineAgent(Number(args.noise), rng, parseOtkMulligan(args.mulligan));
    const rolloutNoise = Number(args['rollout-noise']);
    const inner: Agent = args.search
      ? new SearchAgent(
          base,
          {
            candidates: Number(args['search-candidates']),
            samples: Number(args['search-samples']),
            prob: Number(args['search-prob']),
            margin: Number(args['search-margin']),
            minZ: args['search-min-z'] ? Number(args['search-min-z']) : undefined,
            scorer: otkScore,
            rollout: {
              self: () => new OtkGuard(new OtkRoutineAgent(rolloutNoise, mulberry32(Math.floor(rng() * 2 ** 31)))),
              opp: () => new PassAgent(),
            },
          },
          g + 1
        )
      : base;
    const probe = new Probe(new OtkGuard(inner));
    const t = performance.now();
    const rec = await runGame([deck, deck], [probe, new PassAgent()], {
      seed,
      firstPlayer: 0,
      stopAtTurn: 2,
      // 代償 2 枚とコスト 1 のユニットが揃う手札は 1 回あたり約 1.6%。エンジンのマリガンは無制限なので、上限を十分に上げる
      maxMulligans: 5000,
      stallTimeoutMs: 600_000,
    });
    const p = probe.player;
    const won = rec.winner === 0;
    n++;
    if (won) wins++;
    const row = {
      seed,
      won,
      reason: rec.reason,
      life: p?.life.current,
      gauge: p?.joker.gauge,
      field: p?.field.length,
      hand: p?.hand.length,
      cp: p?.cp.current,
      purple: p?.purple,
      draws: p ? drawCount(p).draws : 0,
      mains: probe.mains,
      seconds: Math.round((performance.now() - t) / 1000),
      search: inner instanceof SearchAgent ? inner.stats : undefined,
    };
    if (out) appendFileSync(out, JSON.stringify(row) + '\n');
    if (won) log(`[solitaire] 勝ち ${seed}: 引いた ${row.draws} 枚、メインの判断 ${row.mains}、${row.seconds} 秒`);
  }
  log(`[solitaire] ${args.search ? 'search' : 'routine'}: ${n} 試合中 ${wins} 勝（先攻 1 ターン目）、${((performance.now() - t0) / 1000).toFixed(0)} 秒（seed ${ENV.seed}）`);
}

main()
  .then(() => process.exit(0))
  .catch(e => {
    log(`[solitaire] 失敗: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  });
