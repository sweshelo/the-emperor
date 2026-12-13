/**
 * 規定のデッキ＋規定のルーチン（RoutineAgent）が、通常の greedy より強いかを測る対戦。
 *
 *   bun run ml/src/routine-bench.ts --a routine --a-deck red --b greedy --b-deck pool --games 400
 *
 * デッキはエージェントに付いて回る（席を入れ替えてもデッキはそのエージェントのまま）。
 * 同じデッキの組み合わせで A と B の席を入れ替えて 2 試合ずつ行い、先攻・後攻の差を打ち消す。
 * --a-deck / --b-deck: red（規定の赤単）・green（規定の緑単）・hitomi（ヒトミデメテル）・blue（規定の青単）・pool（--decks / ML_DECKS か自動生成の単色デッキからランダム）
 *   ・台帳（ml/data/decks.jsonl）のセットか ml/data/<名前>.json のプール（例 decks-2 はランダム、decks-2/赤単 は 1 つに固定）
 * --a / --b: routine（赤単のルーチン）・routine-green（緑単のルーチン）・routine-hitomi（ヒトミデメテルのルーチン）・routine-blue（青単のルーチン）
 *   ・routine-generic（汎用ルーチン）・greedy・random
 * --per-deck: デッキごとの A の勝率も出す
 */
import { ENV, log, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { runGame } from './game';
import { GreedyAgent, RandomAgent, type Agent } from './agents';
import { deckProblems, generateDeckPool, loadDeckPool, type DeckList } from './decks';
import { deckSource, findRoutine } from './named-decks';
import { GenericRoutineAgent, STRICT_GENERIC_PERSONALITY, sampleGenericPersonality } from './routine-generic';
import {
  RED_MONO_DECK,
  RoutineAgent,
  STRICT_PERSONALITY,
  emptyRoutineStats,
  samplePersonality,
  type RoutineStats,
} from './routine';
import {
  GREEN_MONO_DECK,
  GreenRoutineAgent,
  STRICT_GREEN_PERSONALITY,
  emptyGreenStats,
  sampleGreenPersonality,
  type GreenRoutineStats,
} from './routine-green';
import {
  HITOMI_DEMETER_DECK,
  HitomiRoutineAgent,
  STRICT_HITOMI_PERSONALITY,
  emptyHitomiStats,
  sampleHitomiPersonality,
  type HitomiRoutineStats,
} from './routine-hitomi';
import {
  BLUE_MONO_DECK,
  BlueRoutineAgent,
  STRICT_BLUE_PERSONALITY,
  emptyBlueStats,
  sampleBluePersonality,
  type BlueRoutineStats,
} from './routine-blue';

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
    'per-deck': { type: 'boolean', default: false },
  },
});

const STAT_KEYS = Object.keys(emptyRoutineStats()).filter((k): k is keyof RoutineStats => k in emptyRoutineStats());

function makeAgent(kind: string): Agent {
  if (kind === 'routine') return new RoutineAgent(args.noise ? samplePersonality() : STRICT_PERSONALITY);
  if (kind === 'routine-green') {
    return new GreenRoutineAgent(args.noise ? sampleGreenPersonality() : STRICT_GREEN_PERSONALITY);
  }
  if (kind === 'routine-hitomi') {
    return new HitomiRoutineAgent(args.noise ? sampleHitomiPersonality() : STRICT_HITOMI_PERSONALITY);
  }
  if (kind === 'routine-blue') {
    return new BlueRoutineAgent(args.noise ? sampleBluePersonality() : STRICT_BLUE_PERSONALITY);
  }
  if (kind === 'routine-generic') {
    return new GenericRoutineAgent(args.noise ? sampleGenericPersonality() : STRICT_GENERIC_PERSONALITY);
  }
  if (kind === 'random') return new RandomAgent();
  if (kind === 'greedy') return new GreedyAgent();
  const def = findRoutine(kind);
  if (def) return def.make(!args.noise);
  throw new Error(`--a / --b は routine / routine-green / routine-hitomi / routine-blue / routine-generic / greedy / random のどれか: ${kind}`);
}

async function main(): Promise<void> {
  for (const deck of [RED_MONO_DECK, GREEN_MONO_DECK, HITOMI_DEMETER_DECK, BLUE_MONO_DECK]) {
    const problems = deckProblems(deck);
    if (problems.length) throw new Error(`規定のデッキ ${deck.name} が使えない: ${problems.join(' / ')}`);
  }
  const pool = args.decks ? await loadDeckPool(resolveFromCwd(args.decks)) : generateDeckPool(ENV.seed % 100000);
  const pickA = await deckSource(args['a-deck'], pool);
  const pickB = await deckSource(args['b-deck'], pool);
  const perDeck = new Map<string, { wins: number; games: number }>();
  const nameA = `${args.a}${args.a.startsWith('routine') && args.noise ? '（性格抽選）' : ''}／${args['a-deck']}`;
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
  const greenStats: GreenRoutineStats = emptyGreenStats();
  const greenKeys = Object.keys(greenStats).filter((k): k is keyof GreenRoutineStats => k in greenStats);
  const hitomiStats: HitomiRoutineStats = emptyHitomiStats();
  const hitomiKeys = Object.keys(hitomiStats).filter((k): k is keyof HitomiRoutineStats => k in hitomiStats);
  const blueStats: BlueRoutineStats = emptyBlueStats();
  const blueKeys = Object.keys(blueStats).filter((k): k is keyof BlueRoutineStats => k in blueStats);
  const started = Date.now();

  for (let p = 0; p < pairs; p++) {
    const deckA = pickA();
    const deckB = pickB();
    for (const seatA of [0, 1]) {
      const agentA = makeAgent(args.a);
      const agentB = makeAgent(args.b);
      const agents: [Agent, Agent] = seatA === 0 ? [agentA, agentB] : [agentB, agentA];
      const decks: [DeckList, DeckList] = seatA === 0 ? [deckA, deckB] : [deckB, deckA];
      const rec = await runGame(decks, agents, { stallTimeoutMs: 60_000 });
      for (const ag of [agentA, agentB]) {
        if (ag instanceof RoutineAgent) for (const key of STAT_KEYS) stats[key] += ag.stats[key];
        if (ag instanceof GreenRoutineAgent) for (const key of greenKeys) greenStats[key] += ag.stats[key];
        if (ag instanceof HitomiRoutineAgent) for (const key of hitomiKeys) hitomiStats[key] += ag.stats[key];
        if (ag instanceof BlueRoutineAgent) for (const key of blueKeys) blueStats[key] += ag.stats[key];
      }
      if (rec.error || rec.winner === null) {
        errors++;
        if (errors <= 3) log(`[routine-bench] 異常終了: ${rec.error ?? rec.reason}`);
        continue;
      }
      games++;
      turns += rec.turns;
      if (rec.winner === seatA) wins++;
      const pd = perDeck.get(deckA.name) ?? { wins: 0, games: 0 };
      pd.games++;
      if (rec.winner === seatA) pd.wins++;
      perDeck.set(deckA.name, pd);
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
    perDeckA: args['per-deck']
      ? Object.fromEntries([...perDeck.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [k, `${v.wins}/${v.games}`]))
      : undefined,
    routinePerGame:
      stats.games > 0
        ? Object.fromEntries(
            Object.entries(stats)
              .filter(([k]) => k !== 'games')
              .map(([k, v]) => [k, Number((v / stats.games).toFixed(2))])
          )
        : undefined,
    greenPerGame:
      greenStats.games > 0
        ? Object.fromEntries(
            Object.entries(greenStats)
              .filter(([k]) => k !== 'games')
              .map(([k, v]) => [k, Number((v / greenStats.games).toFixed(2))])
          )
        : undefined,
    hitomiPerGame:
      hitomiStats.games > 0
        ? Object.fromEntries(
            Object.entries(hitomiStats)
              .filter(([k]) => k !== 'games')
              .map(([k, v]) => [k, Number((v / hitomiStats.games).toFixed(2))])
          )
        : undefined,
    bluePerGame:
      blueStats.games > 0
        ? Object.fromEntries(
            Object.entries(blueStats)
              .filter(([k]) => k !== 'games')
              .map(([k, v]) => [k, Number((v / blueStats.games).toFixed(2))])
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
