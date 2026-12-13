/**
 * デッキ専用 playbook（routine-deck.ts）の確認用の対戦。同じデッキの汎用ルーチン（ミラー）と、席を入れ替えて戦わせ、
 * 勝率と、playbook の判断（理由の先頭）ごとの回数を出す。ルールが実際に働いているかを見るためのもの。
 *
 *   bun run ml/src/deck-bench.ts --routine routine-kok --deck kok-rp --vs routine-generic --vs-deck kok-rp --games 40
 *
 * --vs-deck を省くとミラー。--vs はルーチン名（ROUTINES）か greedy。--notes で判断の理由を 1 つずつ出す
 */
import { parseArgs } from 'node:util';
import { mulberry32 } from './env';

const out = (m: string): void => void process.stdout.write(`${m}\n`);
const err = (m: string): void => void process.stderr.write(`${m}\n`);
import { SearchAgent, handSearch, projectedSearch, shortSearch, teacherSearch } from './search';
import { handOutlook } from './hand-outlook';
import { WAR } from './routine-warrior';
import { runGame } from './game';
import { GreedyAgent, type Agent, type DecisionRequest, type DecisionResult } from './agents';
import { findRoutine, namedDeck } from './named-decks';

const { values: args } = parseArgs({
  options: {
    routine: { type: 'string' },
    deck: { type: 'string' },
    vs: { type: 'string', default: 'routine-generic' },
    'vs-deck': { type: 'string' },
    games: { type: 'string', default: '40' },
    seed: { type: 'string', default: '20261212' },
    'hand-search': { type: 'boolean', default: false },
    'projected-search': { type: 'boolean', default: false },
    'short-search': { type: 'boolean', default: false },
    'teacher-search': { type: 'boolean', default: false },
    'nut-search': { type: 'boolean', default: false },
    notes: { type: 'boolean', default: false },
  },
});

const routineName = args.routine ?? '';
const def = findRoutine(routineName);
if (!def) throw new Error(`unknown routine: ${routineName}`);
const deckA = namedDeck(args.deck ?? def.deck ?? '');
const deckB = namedDeck(args['vs-deck'] ?? args.deck ?? def.deck ?? '');

/** 理由（note）の先頭の判断名を数える */
class Counting implements Agent {
  readonly record = false;
  readonly name: string;
  readonly counts = new Map<string, number>();
  constructor(private readonly inner: Agent) {
    this.name = inner.name;
  }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const r = await this.inner.decide(req);
    const note = r.note ?? '';
    if (note.startsWith(`[${routineName}]`)) {
      const body = note.slice(routineName.length + 3);
      const head = body.split(/[:：（(]/)[0]?.trim() ?? body;
      this.counts.set(head, (this.counts.get(head) ?? 0) + 1);
      if (args.notes) err(`  ${req.ctx}: ${body}`);
    }
    return r;
  }
}

const makeVs = (): Agent => {
  if (args.vs === 'greedy') return new GreedyAgent();
  const d = findRoutine(args.vs);
  if (!d) throw new Error(`unknown --vs: ${args.vs}`);
  return d.make(true);
};

const games = Number(args.games);
const modes = [args['hand-search'], args['projected-search'], args['teacher-search'], args['short-search'], args['nut-search']];
if (modes.filter(Boolean).length > 1) throw new Error('choose one search mode');
const generalSearch = args['hand-search'] ? handSearch : args['projected-search'] ? projectedSearch :
  args['teacher-search'] ? teacherSearch : args['short-search'] ? shortSearch : undefined;
if (args['nut-search'] && routineName !== 'routine-warrior') throw new Error('--nut-search requires routine-warrior');
const handStats = { turns: 0, cards: 0, risk: 0, blockedDraws: 0 };
let searched = 0;
let changed = 0;
let failed = 0;
let rollouts = 0;
const started = performance.now();
let wins = 0;
let done = 0;
let errors = 0;
const total = new Map<string, number>();
for (let g = 0; g < games; g++) {
  const seed = Number(args.seed) + Math.floor(g / 2);
  // 本戦のルーチンが保持する乱数列と、試行用エージェントの乱数列を分ける。
  Math.random = mulberry32(seed);
  const base = def.make(true);
  // --nut-search だけはヌトが場にいる間に限定する。
  const search = generalSearch || args['nut-search'] ? new SearchAgent(base, {
    ...(generalSearch ?? {
    candidates: 6, samples: 2, horizon: 1, prob: 1, margin: 0.05, budget: 8 }),
    rollout: { self: () => def.make(true), opp: makeVs },
  }, g + 1) : undefined;
  const a = new Counting(search ? {
    name: base.name,
    record: false,
    decide(req) {
      if (generalSearch) return search.decide(req);
      const me = req.core.players.find(p => p.id === req.playerId);
      return req.ctx === 'main' && me?.field.some(u => u.catalog.id === WAR.nut && !u.hasKeyword('沈黙'))
        ? search.decide(req) : base.decide(req);
    },
  } : base);
  const b = makeVs();
  const seat = g % 2;
  Math.random = mulberry32(seed ^ 0x5bd1e995);
  const rec = await runGame(seat === 0 ? [deckA, deckB] : [deckB, deckA], seat === 0 ? [a, b] : [b, a], {
    gameId: `deck-bench-${g}`,
    seed: String(seed),
    stallTimeoutMs: 60_000,
    maxTotalActions: 3000,
    onTurnChange(core) {
      const me = core.players[seat];
      if (!me || core.getTurnPlayer().id === me.id) return;
      const { system, player } = core.room.rule;
      handStats.turns++;
      handStats.cards += me.hand.length;
      handStats.risk += handOutlook(core, me).risk;
      handStats.blockedDraws += Math.min(system.draw.top, Math.max(0,
        me.hand.length + system.draw.top - player.max.hand));
    },
  });
  if (search) {
    searched += search.stats.searched;
    changed += search.stats.overridden;
    failed += search.stats.failed;
    rollouts += search.stats.rollouts;
  }
  if (rec.winner === null || rec.winner === undefined) {
    errors++;
    if (rec.error) err(`  試合 ${g}: ${rec.error.slice(0, 200)}`);
    continue;
  }
  done++;
  if (rec.winner === seat) wins++;
  if (process.env.CHINJU_STATS) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.CHINJU_STATS, JSON.stringify({ pid: process.pid, g: `deck-bench-${g}`, ev: 'end', win: rec.winner === seat, vs: args.vs }) + '\n');
  }
  for (const [k, v] of a.counts) total.set(k, (total.get(k) ?? 0) + v);
}
if (generalSearch || routineName === 'routine-warrior') out(`経過 ${Math.round(performance.now() - started)}ms・探索 ${searched}・変更 ${changed}・試行 ${rollouts}・失敗 ${failed}`);
if (handStats.turns) {
  const { turns, cards, risk, blockedDraws } = handStats;
  out(`手番終了後 ${turns} 回・平均手札 ${(cards / turns).toFixed(2)}・ユニット不足リスク ${(100 * risk / turns).toFixed(1)}%・通常ドロー用の不足枠 ${(blockedDraws / turns).toFixed(3)} 枚/回`);
}
const rate = done ? (wins / done) * 100 : 0;
out(`${routineName}@${deckA.name} 対 ${args.vs}@${deckB.name}: ${wins}/${done} 勝（${rate.toFixed(1)}%、異常終了 ${errors}）`);
for (const [k, v] of [...total].sort((x, y) => y[1] - x[1])) out(`  ${(v / Math.max(done, 1)).toFixed(2)} /試合  ${k}`);
process.exit(0);
