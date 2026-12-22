/**
 * 評価器の効果を測る対戦：A 側と B 側のそれぞれに、元のエージェント（model / greedy / random）と
 * 評価器の有無を選んで対戦させ、A 側の勝率を出す。
 *
 *   # greedy＋評価器 対 greedy（モデルなしなら直接実行してよい）
 *   bun run ml/src/eval-bench.ts --a greedy --a-eval --b greedy --games 50 --decks ml/data/pool.json
 *   # モデルを使う組み合わせは python/eval_bench.py から起動する（推論を Python が返す）
 *   python ml/python/eval_bench.py --ckpt ml/runs/real-decks/latest.pt --a model --a-eval --b greedy
 *
 * 同じデッキの組み合わせで、A と B の席を入れ替えて 2 試合ずつ行う（デッキの強さの差を打ち消す）。
 * 1 プロセスで 1 試合ずつ進める（評価器は試している間 Math.random を差し替えるため、試合を並行させない）。
 * 試合数を増やすときは、ML_SEED を変えて複数プロセスで並べる。
 * stdout は推論のやり取りに使うことがあるので、試合ごとの結果は --out のファイルに、ログは stderr に出す。
 */
import { ENV, log, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { drawGameSeed, runGame } from './game';
import { HeadlessRoom } from './room';
import { GreedyAgent, RandomAgent, type Agent } from './agents';
import { generateDeckPool, loadDeckPool } from './decks';
import { WindowRecorder } from './sandbox';
import { EvaluatorAgent, emptyStats, type EvaluatorOptions, type EvaluatorStats } from './evaluator';
import { loadPotential } from './potential';
import { connectStdioModel, type StdioModel } from './stdio-model';

const { values: args } = parseArgs({
  options: {
    games: { type: 'string', default: '20' },
    a: { type: 'string', default: 'greedy' },
    b: { type: 'string', default: 'greedy' },
    'a-eval': { type: 'boolean', default: false },
    'b-eval': { type: 'boolean', default: false },
    potential: { type: 'string' },
    decks: { type: 'string', default: process.env.ML_DECKS },
    samples: { type: 'string', default: '4' },
    out: { type: 'string' },
    // 評価器を選択肢の場面だけに使う（メインの操作は元のエージェントのまま）
    'prompt-only': { type: 'boolean', default: false },
    // 再生中に出た追加の選択肢（相手のブロックなど）を読まない
    shallow: { type: 'boolean', default: false },
  },
});

const POLICIES = ['model', 'greedy', 'random'];
for (const side of [args.a, args.b]) {
  if (!POLICIES.includes(side)) throw new Error(`--a / --b は ${POLICIES.join(' / ')} のどれか: ${side}`);
}

/** 判断のたびに作り直さないよう、モデルは 1 つを両側で共有する（同じ推論を返すだけなので問題ない） */
let model: StdioModel | undefined;

function baseAgent(kind: string): Agent {
  if (kind === 'model') {
    if (!model) throw new Error('model not connected');
    return model;
  }
  return kind === 'random' ? new RandomAgent() : new GreedyAgent();
}

const label = (kind: string, useEval: boolean): string => `${kind}${useEval ? '＋評価器' : ''}`;

async function main(): Promise<void> {
  if (args.a === 'model' || args.b === 'model') model = await connectStdioModel(false);
  // 既定の係数は ml/runs/potential/coef.json（起動した場所に依らない）
  const potentialPath = args.potential ? resolveFromCwd(args.potential) : join(import.meta.dir, '..', 'runs', 'potential', 'coef.json');
  const opts: EvaluatorOptions = {
    potential: loadPotential(potentialPath),
    samples: Number(args.samples),
    main: !args['prompt-only'],
    lookahead: !args.shallow,
  };
  const pool = args.decks ? await loadDeckPool(resolveFromCwd(args.decks)) : generateDeckPool(ENV.seed % 100000);
  const out = args.out ? resolveFromCwd(args.out) : undefined;
  const pairs = Math.ceil(Number(args.games) / 2);
  const nameA = label(args.a, args['a-eval']);
  const nameB = label(args.b, args['b-eval']);
  log(
    `[bench] A: ${nameA} 対 B: ${nameB}（${pairs * 2} 試合。評価器: ${opts.main ? '選択肢＋メインの操作' : '選択肢のみ'}` +
      `${opts.lookahead ? '、相手の応答を読む' : ''}）`
  );

  let winsA = 0;
  let games = 0;
  let errors = 0;
  const total: EvaluatorStats = emptyStats();
  const addStats = (s: EvaluatorStats): void => {
    total.evaluated += s.evaluated;
    total.overridden += s.overridden;
    total.ties += s.ties;
    total.failed += s.failed;
    total.ms += s.ms;
    total.mainEvaluated += s.mainEvaluated;
    total.mainOverridden += s.mainOverridden;
  };

  for (let i = 0; i < pairs; i++) {
    const deck0 = pool[Math.floor(Math.random() * pool.length)];
    const deck1 = pool[Math.floor(Math.random() * pool.length)];
    if (!deck0 || !deck1) throw new Error('deck pool is empty');
    for (const seatA of [0, 1]) {
      const room = new HeadlessRoom('bench', { seed: drawGameSeed() });
      const recorder = new WindowRecorder(room);
      const make = (kind: string, useEval: boolean): Agent =>
        useEval ? new EvaluatorAgent(baseAgent(kind), () => recorder, opts) : baseAgent(kind);
      const agentA = make(args.a, args['a-eval']);
      const agentB = make(args.b, args['b-eval']);
      const agents: [Agent, Agent] = seatA === 0 ? [agentA, agentB] : [agentB, agentA];
      const rec = await runGame([deck0, deck1], agents, { room, stallTimeoutMs: 300_000 });
      for (const ag of [agentA, agentB]) if (ag instanceof EvaluatorAgent) addStats(ag.stats);
      if (rec.error || rec.winner === null) {
        errors++;
        continue;
      }
      games++;
      const won = rec.winner === seatA;
      if (won) winsA++;
      if (out) {
        appendFileSync(
          out,
          JSON.stringify({ a: nameA, b: nameB, main: opts.main, lookahead: opts.lookahead, decks: rec.decks, seatA, won, reason: rec.reason, turns: rec.turns }) + '\n'
        );
      }
    }
    log(`[bench] ${games} 試合: A（${nameA}）の勝率 ${((winsA / Math.max(games, 1)) * 100).toFixed(1)}%`);
  }
  log(
    `[bench] 結果: A（${nameA}）対 B（${nameB}）: ${games} 試合で A が ${winsA} 勝（${((winsA / Math.max(games, 1)) * 100).toFixed(1)}%）、異常終了 ${errors}` +
      `\n  評価した判断 ${total.evaluated}（うちメインの操作 ${total.mainEvaluated}）、元の選択を変えた ${total.overridden}` +
      `（うちメインの操作 ${total.mainOverridden}）、差なし ${total.ties}、再生失敗 ${total.failed}` +
      `、1 判断あたり ${(total.ms / Math.max(total.evaluated, 1)).toFixed(0)} ms`
  );
}

// 再生に使った Core が残す待ち状態でプロセスが終わらないことがあるので、明示的に終了する
main()
  .then(() => process.exit(0))
  .catch((e: unknown) => {
    log('[bench] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exit(1);
  });
