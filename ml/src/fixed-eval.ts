/**
 * 固定評価：デッキの組とシードを固定し、席を入れ替えて戦わせ、勝率と悪手の率を測る。
 *
 *   # ルーチンどうし（モデルなし）
 *   bun run ml/src/fixed-eval.ts --a greedy --b routine --matchups red:red --seeds 50 --out runs/eval/greedy.jsonl
 *   # モデルを使う組み合わせは python/fixed_eval.py から起動する（推論を Python が返す）
 *   python ml/python/fixed_eval.py --ckpt ml/runs/bc/latest.pt --jobs 4 -- --a model+guard --b routine --out ...
 *   # 結果の集計と、同じ条件で測った 2 つの結果の対の比較
 *   bun run ml/src/fixed-eval.ts --summary runs/eval/new.jsonl --vs runs/eval/old.jsonl
 *
 * 試合条件（デッキの組 × シード × 席）は毎回同じ。1 試合ごとに Math.random をシードし直すので、
 * 同じエージェントどうしなら同じ試合が再現される（モデルは最善手を選ぶ）。
 * そのため、2 つのモデルを同じ相手・同じ条件で測った結果は、条件ごとの勝敗の対で比べられる（--vs）。
 *
 * --a / --b のエージェント: model / greedy / random / ルーチンの名前（named-decks.ts の ROUTINES。性格は固定）。
 * 後ろに +eval（評価器）・+guard（悪手の安全網）を付けられる（例 model+eval+guard）。
 * --matchups: 「A のデッキ:B のデッキ」をカンマ区切りで。デッキは named-decks.ts の名前、pool
 * （ML_DECKS か自動生成デッキ）、台帳（ml/data/decks.jsonl）のセットか ml/data/<名前>.json のプール、`<プール>/<デッキ名>` のどれか。プールからはシードで決まる 1 つを使う。
 * B のデッキを mirror にすると A と同じデッキ（例 decks-2-holdout:mirror は、手本に無いデッキどうしのミラー）。
 * 省略時は、B がルーチンならそのデッキのミラー、それ以外は pool:pool。
 * 悪手の判定は blunders.ts。両側の判断を数える（相手のルーチンの悪手率も物差しの確認になる）。
 * 相手（B）のデッキの主軸（archetypes.ts）ごとに、A の勝率とターン終了時の盤面の残し方（threat-probe.ts）も集計する。
 * 例 --matchups decks-2-holdout:decks-2#joka,decks-2-holdout:decks-2#oberon で主軸を指定して当てられる。
 *
 * stdout は推論のやり取りに使うことがあるので、試合ごとの結果は --out（JSON Lines）に、ログと集計は stderr に出す。
 */
import { ENV, log, mulberry32, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runGame } from './game';
import { HeadlessRoom } from './room';
import { GreedyAgent, RandomAgent, type Agent } from './agents';
import { deckProblems, generateDeckPool, loadDeckPool, type DeckList } from './decks';
import { MIRROR_DECK, NAMED_DECKS, ROUTINES, deckCandidates, findRoutine, namedDeck } from './named-decks';
import { WindowRecorder } from './sandbox';
import { EvaluatorAgent } from './evaluator';
import { loadPotential, type Potential } from './potential';
import { connectStdioModel, type StdioModel } from './stdio-model';
import { AuditAgent, GuardAgent } from './guard';
import { SearchAgent } from './search';
import { BLUNDER_KINDS, totalOf, type BlunderCounts, type BlunderTally } from './blunders';
import { paired, wilson } from './stats';
import { archetypeLabel } from './archetypes';
import { TurnEndProbe, addTurnEndStats, emptyTurnEndStats, type TurnEndStats } from './threat-probe';

// ---------------- エージェントの指定 ----------------

export interface AgentSpec {
  base: string;
  eval: boolean;
  guard: boolean;
  /** 読み（search.ts）。メインの判断を候補ごとに最後まで打って選び直す。打ち切り試合の相手は、相手側のエージェント */
  search: boolean;
}

export function parseAgentSpec(s: string): AgentSpec {
  const [base = '', ...mods] = s.split('+').map(x => x.trim());
  for (const m of mods)
    if (m !== 'eval' && m !== 'guard' && m !== 'search') throw new Error(`エージェントの修飾は +eval / +guard / +search だけ: ${s}`);
  const known = ['model', 'greedy', 'random', ...ROUTINES.map(r => r.name)];
  if (!known.includes(base)) throw new Error(`エージェントは ${known.join(' / ')} のどれか: ${base}`);
  const search = mods.includes('search');
  // model+search は、打ち切り試合の自分側を --search-rollout のルーチンで打つ
  if (search && !findRoutine(base) && base !== 'model')
    throw new Error(`+search はルーチンか model にだけ付けられる（打ち切り試合を自分のルーチンで打つ）: ${s}`);
  return { base, eval: mods.includes('eval'), guard: mods.includes('guard'), search };
}

export interface Matchup {
  a: string;
  b: string;
}

export function parseMatchups(s: string | undefined, b: AgentSpec): Matchup[] {
  const deckOf = (spec: AgentSpec): string => findRoutine(spec.base)?.deck ?? 'pool';
  if (!s) {
    const d = deckOf(b);
    return [{ a: d, b: d }];
  }
  return s.split(',').map(x => {
    const [a = '', bd = ''] = x.split(':').map(y => y.trim());
    if (!a || !bd) throw new Error(`組は「A のデッキ:B のデッキ」: ${x}`);
    if (a === MIRROR_DECK) throw new Error(`${MIRROR_DECK} は B のデッキにだけ使えます: ${x}`);
    // プールのファイルの有無は run で読むときに確かめる
    return { a, b: bd };
  });
}

/** 試合のシード：デッキの組と番号から決まる（同じ組・番号なら、どの実行でも同じ） */
export const gameSeed = (base: number, matchup: number, k: number): number => (base + matchup * 100_003 + k * 7_919) >>> 0;

// ---------------- 1 試合の記録 ----------------

interface SideRecord {
  agent: string;
  deck: string;
  decisions: number;
  blunders: BlunderCounts;
  suspects: BlunderCounts;
  guardFixed?: BlunderCounts;
  /** デッキの主軸（archetypes.ts。当てはまらなければ other） */
  archetype?: string;
  /** ターン終了時の盤面の残し方 */
  turnEnd?: TurnEndStats;
}

export interface FixedEvalRecord {
  /** 試合条件のキー（matchup / seed / seatA）。対の比較に使う */
  key: string;
  matchup: string;
  seed: number;
  seatA: number;
  won: boolean;
  winner: number | null;
  firstPlayer: number;
  reason: string;
  turns: number;
  error?: string;
  a: SideRecord;
  b: SideRecord;
}

// ---------------- 集計 ----------------

function readRecords(path: string): FixedEvalRecord[] {
  const out: FixedEvalRecord[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const v: unknown = JSON.parse(line);
    if (typeof v === 'object' && v !== null && 'key' in v && 'won' in v) {
      // 自分で書いた JSON Lines なので形は信頼する（壊れた行は上の検査で落とす）
      out.push(JSON.parse(line));
    }
  }
  return out;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

function addCounts(into: BlunderCounts, from: BlunderCounts | undefined): void {
  if (!from) return;
  for (const k of BLUNDER_KINDS) into[k] += from[k] ?? 0;
}

const zero = (): BlunderCounts => ({
  missedLethal: 0,
  exposedLethal: 0,
  fatalBlock: 0,
  idleAttacker: 0,
  withdraw: 0,
});

export interface Summary {
  agentA: string;
  agentB: string;
  games: number;
  errors: number;
  winRateA: number;
  ci95: [number, number];
  byMatchup: Record<string, { games: number; winRateA: number; ci95: [number, number] }>;
  /**
   * B のデッキの主軸ごとの A の勝率と、A のターン終了時の盤面（平均ユニット数・4 体以上の割合・
   * BP3000 以下 / Lv2 以上のユニットの平均数）。主軸に応じて盤面の残し方を変えているかを見る
   */
  byArchetypeB: Record<
    string,
    {
      games: number;
      winRateA: number;
      ci95: [number, number];
      field: number;
      field4: number;
      lowBp: number;
      lv2: number;
      /** B が主軸のキーカードを使えた回数（1 試合あたり、主軸ごと） */
      keyUsedB: Record<string, number>;
    }
  >;
  /** 100 判断あたりの明らかな悪手の数（A / B） */
  blundersPer100: { a: number; b: number };
  /** 1 試合あたりの悪手・疑いの数（種類ごと） */
  perGameA: { blunders: BlunderCounts; suspects: BlunderCounts; guardFixed: BlunderCounts };
  perGameB: { blunders: BlunderCounts; suspects: BlunderCounts };
}

export function summarize(records: readonly FixedEvalRecord[]): Summary {
  const ok = records.filter(r => !r.error && r.winner !== null);
  const wins = ok.filter(r => r.won).length;
  const ci = wilson(wins, ok.length);
  const byMatchup: Summary['byMatchup'] = {};
  for (const m of new Set(ok.map(r => r.matchup))) {
    const rs = ok.filter(r => r.matchup === m);
    const w = wilson(rs.filter(r => r.won).length, rs.length);
    byMatchup[m] = { games: rs.length, winRateA: w.rate, ci95: [w.lo, w.hi] };
  }
  const byArchetypeB: Summary['byArchetypeB'] = {};
  for (const arch of new Set(ok.map(r => r.b.archetype ?? 'other'))) {
    const rs = ok.filter(r => (r.b.archetype ?? 'other') === arch);
    const w = wilson(rs.filter(r => r.won).length, rs.length);
    const t = emptyTurnEndStats();
    for (const r of rs) addTurnEndStats(t, r.a.turnEnd);
    const tb = emptyTurnEndStats();
    for (const r of rs) addTurnEndStats(tb, r.b.turnEnd);
    const keyUsedB: Record<string, number> = {};
    for (const [k, v] of Object.entries(tb.keyUsed ?? {})) keyUsedB[k] = Number((v / Math.max(rs.length, 1)).toFixed(2));
    const per = (x: number): number => Number((x / Math.max(t.turns, 1)).toFixed(3));
    byArchetypeB[arch] = {
      games: rs.length,
      winRateA: w.rate,
      ci95: [w.lo, w.hi],
      field: per(t.field),
      field4: per(t.field4),
      lowBp: per(t.lowBp),
      lv2: per(t.lv2),
      keyUsedB,
    };
  }
  const side = (pick: (r: FixedEvalRecord) => SideRecord) => {
    const t: BlunderTally = { decisions: 0, blunders: zero(), suspects: zero() };
    const fixed = zero();
    for (const r of ok) {
      const s = pick(r);
      t.decisions += s.decisions;
      addCounts(t.blunders, s.blunders);
      addCounts(t.suspects, s.suspects);
      addCounts(fixed, s.guardFixed);
    }
    return { t, fixed };
  };
  const A = side(r => r.a);
  const B = side(r => r.b);
  const perGame = (c: BlunderCounts): BlunderCounts => {
    const o = zero();
    for (const k of BLUNDER_KINDS) o[k] = Number((c[k] / Math.max(ok.length, 1)).toFixed(3));
    return o;
  };
  const per100 = (t: BlunderTally): number => Number(((totalOf(t.blunders) / Math.max(t.decisions, 1)) * 100).toFixed(2));
  return {
    agentA: records[0]?.a.agent ?? '',
    agentB: records[0]?.b.agent ?? '',
    games: ok.length,
    errors: records.length - ok.length,
    winRateA: ci.rate,
    ci95: [ci.lo, ci.hi],
    byMatchup,
    byArchetypeB,
    blundersPer100: { a: per100(A.t), b: per100(B.t) },
    perGameA: { blunders: perGame(A.t.blunders), suspects: perGame(A.t.suspects), guardFixed: perGame(A.fixed) },
    perGameB: { blunders: perGame(B.t.blunders), suspects: perGame(B.t.suspects) },
  };
}

function printSummary(s: Summary): void {
  log(`[fixed-eval] A（${s.agentA}）対 B（${s.agentB}）: ${s.games} 試合（異常終了 ${s.errors}）`);
  log(`  A の勝率 ${pct(s.winRateA)}（95% 信頼区間 ${pct(s.ci95[0])}〜${pct(s.ci95[1])}）`);
  for (const [m, v] of Object.entries(s.byMatchup)) {
    log(`  ${m}: ${pct(v.winRateA)}（${pct(v.ci95[0])}〜${pct(v.ci95[1])}、${v.games} 試合）`);
  }
  if (Object.keys(s.byArchetypeB).length > 1 || !s.byArchetypeB.other) {
    log('  B の主軸ごと（A の勝率 / A のターン終了時: 平均ユニット数・4 体以上の割合・BP3000 以下・Lv2 以上）:');
    for (const [arch, v] of Object.entries(s.byArchetypeB)) {
      log(
        `    ${arch}: ${pct(v.winRateA)}（${pct(v.ci95[0])}〜${pct(v.ci95[1])}、${v.games} 試合）` +
          ` / ${v.field} 体・4 体以上 ${pct(v.field4)}・BP3000 以下 ${v.lowBp}・Lv2 以上 ${v.lv2}` +
          (Object.keys(v.keyUsedB).length
            ? ` / B のキーカード使用（1 試合あたり）${Object.entries(v.keyUsedB)
                .map(([k, n]) => `${k} ${n}`)
                .join('、')}`
            : '')
      );
    }
  }
  log(`  明らかな悪手（100 判断あたり）: A ${s.blundersPer100.a} / B ${s.blundersPer100.b}`);
  const line = (c: BlunderCounts): string =>
    BLUNDER_KINDS.filter(k => c[k] > 0)
      .map(k => `${k} ${c[k]}`)
      .join('、') || 'なし';
  log(
    `  A の 1 試合あたり: 悪手 ${line(s.perGameA.blunders)} / 疑い ${line(s.perGameA.suspects)} / 安全網が直した ${line(s.perGameA.guardFixed)}`
  );
  log(`  B の 1 試合あたり: 悪手 ${line(s.perGameB.blunders)} / 疑い ${line(s.perGameB.suspects)}`);
}

/** 同じ条件のキーで 2 つの結果を突き合わせる（base を A、other を B として、B − A の差） */
export function compareRecords(base: readonly FixedEvalRecord[], other: readonly FixedEvalRecord[]) {
  const ok = (r: FixedEvalRecord): boolean => !r.error && r.winner !== null;
  const m = new Map(base.filter(ok).map(r => [r.key, r.won ? 1 : 0]));
  const a: number[] = [];
  const b: number[] = [];
  for (const r of other.filter(ok)) {
    const v = m.get(r.key);
    if (v === undefined) continue;
    a.push(v);
    b.push(r.won ? 1 : 0);
  }
  return paired(a, b);
}

// ---------------- 実行 ----------------

const parseCli = () =>
  parseArgs({
    options: {
      a: { type: 'string', default: 'model' },
      b: { type: 'string', default: 'routine' },
      matchups: { type: 'string' },
      seeds: { type: 'string', default: '50' },
      'seed-base': { type: 'string', default: '20261209' },
      shard: { type: 'string', default: '0/1' },
      out: { type: 'string' },
      decks: { type: 'string', default: process.env.ML_DECKS },
      potential: { type: 'string' },
      samples: { type: 'string', default: '4' },
      'search-candidates': { type: 'string', default: '4' },
      'search-samples': { type: 'string', default: '4' },
      'search-prob': { type: 'string', default: '0.2' },
      'search-margin': { type: 'string', default: '0.25' },
      'search-horizon': { type: 'string' },
      // draw: 読みの点を「打ち切り試合で引いた枚数 − 上限で引けなかった回数」にする（search.ts の objective）
      'search-objective': { type: 'string', default: 'win' },
      'search-min-z': { type: 'string' },
      /** model+search の打ち切り試合で、自分の席を打つルーチン（例 routine-chinju） */
      'search-rollout': { type: 'string' },
      'search-draw-until-turn': { type: 'string' },
      'search-draw-min-life': { type: 'string' },
      summary: { type: 'string' },
      vs: { type: 'string' },
    },
  }).values;
type Cli = ReturnType<typeof parseCli>;

async function run(args: Cli): Promise<void> {
  const specA = parseAgentSpec(args.a);
  const specB = parseAgentSpec(args.b);
  const matchups = parseMatchups(args.matchups, specB);
  const seeds = Number(args.seeds);
  const seedBase = Number(args['seed-base']);
  const [shardI = 0, shardN = 1] = args.shard.split('/').map(Number);
  const out = args.out ? resolveFromCwd(args.out) : undefined;
  for (const name of Object.keys(NAMED_DECKS)) {
    const problems = deckProblems(namedDeck(name));
    if (problems.length) throw new Error(`規定のデッキ ${name} が使えない: ${problems.join(' / ')}`);
  }
  const pool = args.decks ? await loadDeckPool(resolveFromCwd(args.decks)) : generateDeckPool(1);

  let model: StdioModel | undefined;
  if (specA.base === 'model' || specB.base === 'model') model = await connectStdioModel(false);
  let potential: Potential | undefined;
  if (specA.eval || specB.eval) {
    const p = args.potential ? resolveFromCwd(args.potential) : join(import.meta.dir, '..', 'runs', 'potential', 'coef.json');
    if (!existsSync(p)) throw new Error(`+eval には有利さの式の係数が要る（--potential、既定 ${p}。fit_potential.py で作る）`);
    potential = loadPotential(p);
  }

  const baseAgent = (spec: AgentSpec): Agent => {
    if (spec.base === 'model') {
      if (!model) throw new Error('model not connected');
      return model;
    }
    if (spec.base === 'greedy') return new GreedyAgent();
    if (spec.base === 'random') return new RandomAgent();
    const r = findRoutine(spec.base);
    if (!r) throw new Error(`unknown agent: ${spec.base}`);
    return r.make(true);
  };
  const rolloutSelf = (spec: AgentSpec): Agent => {
    if (spec.base !== 'model') return baseAgent(spec);
    const r = findRoutine(args['search-rollout'] ?? '');
    if (!r) throw new Error('model+search には --search-rollout <ルーチン名> が要る');
    return r.make(true);
  };
  // デッキの指定ごとに候補を先に読んでおく（名前の誤り・ファイルが無いことをここで止める）
  const candidates = new Map<string, DeckList[]>();
  for (const name of new Set(matchups.flatMap(m => [m.a, m.b]))) {
    if (name !== MIRROR_DECK) candidates.set(name, await deckCandidates(name, pool));
  }
  const pickDeck = (name: string, seed: number): DeckList => {
    const list = candidates.get(name) ?? [];
    const d = list.length === 1 ? list[0] : list[Math.floor(mulberry32(seed ^ 0x5bd1e995)() * list.length)];
    if (!d) throw new Error(`デッキの指定 ${name} の候補が空です`);
    return d;
  };

  log(
    `[fixed-eval] A: ${args.a} 対 B: ${args.b}、組 ${matchups.map(m => `${m.a}:${m.b}`).join(',')} × シード ${seeds} × 席 2` +
      `（担当 ${shardI}/${shardN}、seed ${ENV.seed}）`
  );
  const records: FixedEvalRecord[] = [];
  const searchAgents: SearchAgent[] = [];
  for (let mi = 0; mi < matchups.length; mi++) {
    const mu = matchups[mi];
    if (!mu) continue;
    for (let k = 0; k < seeds; k++) {
      if (k % shardN !== shardI) continue;
      const seed = gameSeed(seedBase, mi, k);
      const deckA = pickDeck(mu.a, seed);
      const deckB = mu.b === MIRROR_DECK ? deckA : pickDeck(mu.b, seed + 1);
      for (const seatA of [0, 1]) {
        // エンジンの乱数は試合（Core）ごと。試合条件のシードから決める
        const room = new HeadlessRoom('fixed-eval', { seed: `fixed-${seed}` });
        const recorder = specA.eval || specB.eval ? new WindowRecorder(room) : undefined;
        const build = (spec: AgentSpec, other: AgentSpec): { audit: AuditAgent; guard?: GuardAgent; probe: TurnEndProbe } => {
          let ag = baseAgent(spec);
          if (spec.search) {
            const search = new SearchAgent(
              ag,
              {
                candidates: Number(args['search-candidates']),
                samples: Number(args['search-samples']),
                prob: Number(args['search-prob']),
                margin: Number(args['search-margin']),
                horizon: args['search-horizon'] ? Number(args['search-horizon']) : undefined,
                objective: args['search-objective'] === 'draw' ? 'draw' : 'win',
                minZ: args['search-min-z'] ? Number(args['search-min-z']) : undefined,
                drawUntilTurn: args['search-draw-until-turn'] ? Number(args['search-draw-until-turn']) : undefined,
                drawMinLife: args['search-draw-min-life'] ? Number(args['search-draw-min-life']) : undefined,
                rollout: { self: () => rolloutSelf(spec), opp: () => baseAgent(other) },
              },
              seed
            );
            searchAgents.push(search);
            ag = search;
          }
          if (spec.eval && potential) ag = new EvaluatorAgent(ag, () => recorder, { potential, samples: Number(args.samples) });
          const guard = spec.guard ? new GuardAgent(ag) : undefined;
          const audit = new AuditAgent(guard ?? ag);
          return { audit, guard, probe: new TurnEndProbe(audit) };
        };
        const A = build(specA, specB);
        const B = build(specB, specA);
        const agents: [Agent, Agent] = seatA === 0 ? [A.probe, B.probe] : [B.probe, A.probe];
        const decks: [DeckList, DeckList] = seatA === 0 ? [deckA, deckB] : [deckB, deckA];
        Math.random = mulberry32(seed);
        const rec = await runGame(decks, agents, { room, stallTimeoutMs: specA.eval || specB.eval ? 300_000 : 60_000 });
        const r: FixedEvalRecord = {
          key: `${mu.a}:${mu.b}/${seed}/${seatA}`,
          matchup: `${mu.a}:${mu.b}`,
          seed,
          seatA,
          won: rec.winner === seatA,
          winner: rec.winner,
          firstPlayer: rec.firstPlayer,
          reason: rec.reason,
          turns: rec.turns,
          error: rec.error,
          a: {
            agent: args.a,
            deck: deckA.name,
            decisions: A.audit.tally.decisions,
            blunders: A.audit.tally.blunders,
            suspects: A.audit.tally.suspects,
            guardFixed: A.guard?.stats.fixed,
            archetype: archetypeLabel(deckA),
            turnEnd: A.probe.stats,
          },
          b: {
            agent: args.b,
            deck: deckB.name,
            decisions: B.audit.tally.decisions,
            blunders: B.audit.tally.blunders,
            suspects: B.audit.tally.suspects,
            guardFixed: B.guard?.stats.fixed,
            archetype: archetypeLabel(deckB),
            turnEnd: B.probe.stats,
          },
        };
        records.push(r);
        if (out) appendFileSync(out, JSON.stringify(r) + '\n');
        if (searchAgents.length) {
          const st = searchAgents.reduce(
            (a, x) => ({
              searched: a.searched + x.stats.searched,
              overridden: a.overridden + x.stats.overridden,
              rollouts: a.rollouts + x.stats.rollouts,
              failed: a.failed + x.stats.failed,
              ms: a.ms + x.stats.ms,
            }),
            { searched: 0, overridden: 0, rollouts: 0, failed: 0, ms: 0 }
          );
          log(
            `[search] ${r.key} ${r.won ? '勝ち' : '負け'}: 読んだ判断 ${st.searched}、替えた ${st.overridden}、` +
              `打ち切り試合 ${st.rollouts}（失敗 ${st.failed}）、${(st.ms / 1000).toFixed(0)} 秒`
          );
        }
      }
      if (records.length % 20 === 0) {
        const s = summarize(records);
        log(`[fixed-eval] ${s.games} 試合: A の勝率 ${pct(s.winRateA)}、A の悪手 ${s.blundersPer100.a}/100 判断`);
      }
    }
  }
  printSummary(summarize(records));
}

async function main(): Promise<void> {
  const args = parseCli();
  if (args.summary) {
    const recs = readRecords(resolveFromCwd(args.summary));
    printSummary(summarize(recs));
    if (args.vs) {
      const base = readRecords(resolveFromCwd(args.vs));
      const c = compareRecords(base, recs);
      log(
        `[fixed-eval] 対の比較（${args.summary} − ${args.vs}）: 共通の条件 ${c.n}、勝率の差 ${c.diff >= 0 ? '+' : ''}${pct(c.diff)}` +
          `（95% 信頼区間 ${pct(c.lo)}〜${pct(c.hi)}）、結果が分かれた条件: 新だけ勝ち ${c.onlyB} / 旧だけ勝ち ${c.onlyA}、p=${c.p.toFixed(3)}`
      );
    }
    return;
  }
  await run(args);
}

if (import.meta.main) {
  // 再生に使った Core が残す待ち状態でプロセスが終わらないことがあるので、明示的に終了する
  main()
    .then(() => process.exit(0))
    .catch((e: unknown) => {
      log('[fixed-eval] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
      process.exit(1);
    });
}
