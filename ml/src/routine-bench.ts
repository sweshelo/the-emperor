/**
 * 規定のデッキ＋規定のルーチン（RoutineAgent）が、通常の greedy より強いかを測る対戦。
 *
 *   bun run ml/src/routine-bench.ts --a routine --a-deck red --b greedy --b-deck pool --games 400
 *
 * デッキはエージェントに付いて回る（席を入れ替えてもデッキはそのエージェントのまま）。
 * 同じデッキの組み合わせで A と B の席を入れ替えて 2 試合ずつ行い、先攻・後攻の差を打ち消す。
 * --a-deck / --b-deck: red（規定の赤単）または pool（ML_DECKS か自動生成の単色デッキからランダム）
 */
import { ENV, log, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { runGame } from './game';
import { GreedyAgent, RandomAgent, type Agent } from './agents';
import { deckProblems, generateDeckPool, loadDeckPool, type DeckList } from './decks';
import {
  RED_MONO_DECK,
  RoutineAgent,
  STRICT_PERSONALITY,
  emptyRoutineStats,
  samplePersonality,
  type RoutineStats,
} from './routine';

const { values: args } = parseArgs({
  options: {
    games: { type: 'string', default: '200' },
    a: { type: 'string', default: 'routine' },
    b: { type: 'string', default: 'greedy' },
    'a-deck': { type: 'string', default: 'red' },
    'b-deck': { type: 'string', default: 'pool' },
    // routine の調整値を試合ごとに抽選する
    noise: { type: 'boolean', default: false },
    decks: { type: 'string', default: process.env.ML_DECKS },
  },
});

const STAT_KEYS: (keyof RoutineStats)[] = ['games', 'combos', 'lilith', 'ra', 'tower', 'sacrifice', 'asmodeus', 'discard', 'withdraw'];

function makeAgent(kind: string): Agent {
  if (kind === 'routine') return new RoutineAgent(args.noise ? samplePersonality() : STRICT_PERSONALITY);
  if (kind === 'random') return new RandomAgent();
  if (kind === 'greedy') return new GreedyAgent();
  throw new Error(`--a / --b は routine / greedy / random のどれか: ${kind}`);
}

async function main(): Promise<void> {
  const problems = deckProblems(RED_MONO_DECK);
  if (problems.length) throw new Error(`規定のデッキが使えない: ${problems.join(' / ')}`);
  const pool = args.decks ? await loadDeckPool(resolveFromCwd(args.decks)) : generateDeckPool(ENV.seed % 100000);
  const pick = (kind: string | undefined): DeckList => {
    if (kind === 'red') return RED_MONO_DECK;
    const d = pool[Math.floor(Math.random() * pool.length)];
    if (!d) throw new Error('deck pool is empty');
    return d;
  };
  const nameA = `${args.a}${args.a === 'routine' && args.noise ? '（性格抽選）' : ''}／${args['a-deck']}`;
  const nameB = `${args.b}／${args['b-deck']}`;
  const pairs = Math.ceil(Number(args.games) / 2);
  log(`[routine-bench] A: ${nameA} 対 B: ${nameB}（${pairs * 2} 試合）`);

  let wins = 0;
  let games = 0;
  let errors = 0;
  let firstWins = 0;
  let turns = 0;
  const reasons = new Map<string, number>();
  const stats: RoutineStats = emptyRoutineStats();
  const started = Date.now();

  for (let p = 0; p < pairs; p++) {
    const deckA = pick(args['a-deck']);
    const deckB = pick(args['b-deck']);
    for (const seatA of [0, 1]) {
      const agentA = makeAgent(args.a);
      const agentB = makeAgent(args.b);
      const agents: [Agent, Agent] = seatA === 0 ? [agentA, agentB] : [agentB, agentA];
      const decks: [DeckList, DeckList] = seatA === 0 ? [deckA, deckB] : [deckB, deckA];
      const rec = await runGame(decks, agents, { stallTimeoutMs: 60_000 });
      for (const ag of [agentA, agentB]) {
        if (!(ag instanceof RoutineAgent)) continue;
        for (const key of STAT_KEYS) stats[key] += ag.stats[key];
      }
      if (rec.error || rec.winner === null) {
        errors++;
        if (errors <= 3) log(`[routine-bench] 異常終了: ${rec.error ?? rec.reason}`);
        continue;
      }
      games++;
      turns += rec.turns;
      if (rec.winner === seatA) wins++;
      if (rec.winner === rec.firstPlayer) firstWins++;
      reasons.set(rec.reason, (reasons.get(rec.reason) ?? 0) + 1);
    }
    if ((p + 1) % 25 === 0) log(`[routine-bench] ${games} 試合: A の勝率 ${((wins / Math.max(games, 1)) * 100).toFixed(1)}%`);
  }

  const rate = wins / Math.max(games, 1);
  const ci = 1.96 * Math.sqrt((rate * (1 - rate)) / Math.max(games, 1));
  const result = {
    a: nameA,
    b: nameB,
    games,
    winRateA: Number(rate.toFixed(3)),
    ci95: Number(ci.toFixed(3)),
    errors,
    firstPlayerWinRate: Number((firstWins / Math.max(games, 1)).toFixed(3)),
    avgTurns: Number((turns / Math.max(games, 1)).toFixed(1)),
    reasons: Object.fromEntries(reasons),
    routinePerGame:
      stats.games > 0
        ? Object.fromEntries(
            Object.entries(stats)
              .filter(([k]) => k !== 'games')
              .map(([k, v]) => [k, Number((v / stats.games).toFixed(2))])
          )
        : undefined,
    seconds: Math.round((Date.now() - started) / 1000),
  };
  process.stdout.write(JSON.stringify(result) + '\n');
}

main()
  .then(() => process.exit(0))
  .catch((e: unknown) => {
    log('[routine-bench] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exit(1);
  });
