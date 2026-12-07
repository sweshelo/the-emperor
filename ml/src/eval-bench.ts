/**
 * 選択の評価器の効果を測る：「元のエージェント＋評価器」と「元のエージェント」を対戦させる。
 *
 *   bun run ml/src/eval-bench.ts --games 50 --potential ml/runs/potential/coef.json --decks ml/data/pool.json
 *
 * 同じデッキの組み合わせで、評価器を使う側を入れ替えて 2 試合ずつ行う（デッキの強さの差を打ち消す）。
 * 1 プロセスで 1 試合ずつ進める（評価器は試している間 Math.random を差し替えるため、試合を並行させない）。
 * 試合数を増やすときは、ML_SEED を変えて複数プロセスで並べる。
 */
import { ENV, log, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { runGame } from './game';
import { HeadlessRoom } from './room';
import { GreedyAgent, RandomAgent, type Agent } from './agents';
import { generateDeckPool, loadDeckPool } from './decks';
import { WindowRecorder } from './sandbox';
import { EvaluatorAgent } from './evaluator';
import { loadPotential } from './potential';

const { values: args } = parseArgs({
  options: {
    games: { type: 'string', default: '20' },
    potential: { type: 'string', default: 'ml/runs/potential/coef.json' },
    decks: { type: 'string', default: process.env.ML_DECKS },
    samples: { type: 'string', default: '4' },
    base: { type: 'string', default: 'greedy' },
  },
});

const makeBase = (): Agent => (args.base === 'random' ? new RandomAgent() : new GreedyAgent());

async function main(): Promise<void> {
  const pot = loadPotential(resolveFromCwd(args.potential));
  const pool = args.decks ? await loadDeckPool(resolveFromCwd(args.decks)) : generateDeckPool(ENV.seed % 100000);
  const pairs = Math.ceil(Number(args.games) / 2);
  const opts = { potential: pot, samples: Number(args.samples) };
  let evalWins = 0;
  let games = 0;
  let errors = 0;
  const total = { evaluated: 0, overridden: 0, ties: 0, failed: 0, ms: 0 };

  for (let i = 0; i < pairs; i++) {
    const a = pool[Math.floor(Math.random() * pool.length)];
    const b = pool[Math.floor(Math.random() * pool.length)];
    if (!a || !b) throw new Error('deck pool is empty');
    for (const evalSeat of [0, 1]) {
      const room = new HeadlessRoom('bench');
      const recorder = new WindowRecorder(room);
      const evaluator = new EvaluatorAgent(makeBase(), () => recorder, opts);
      const agents: [Agent, Agent] = evalSeat === 0 ? [evaluator, makeBase()] : [makeBase(), evaluator];
      const rec = await runGame([a, b], agents, { room, stallTimeoutMs: 120_000 });
      for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += evaluator.stats[k];
      if (rec.error || rec.winner === null) {
        errors++;
        continue;
      }
      games++;
      const won = rec.winner === evalSeat;
      if (won) evalWins++;
      process.stdout.write(
        JSON.stringify({ decks: rec.decks, evalSeat, won, reason: rec.reason, turns: rec.turns, stats: evaluator.stats }) + '\n'
      );
    }
    log(`[bench] ${games} 試合: 評価器つきの勝率 ${((evalWins / Math.max(games, 1)) * 100).toFixed(1)}%`);
  }
  log(
    `[bench] 結果: ${games} 試合で ${evalWins} 勝（${((evalWins / Math.max(games, 1)) * 100).toFixed(1)}%）、異常終了 ${errors}` +
      `\n  評価した判断 ${total.evaluated}、元の選択を変えた ${total.overridden}、差なし ${total.ties}、再生失敗 ${total.failed}` +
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
