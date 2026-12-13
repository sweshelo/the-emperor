import { mulberry32, resolveFromCwd } from './env';
import { runGame, LEARNING_MAX_ACTIONS_PER_TURN } from './game';
import { findRoutine, namedDeck } from './named-decks';
import { SearchAgent, handSearch } from './search';
import { mkdirSync } from 'node:fs';

const decks = ['hitomi','blue','chinju','bushin','shiseiju-tetra','himiko','bukubu','kok','purple','purple-evo','triangle','warrior'];
const dir = resolveFromCwd('runs/eval/rr-hand-50x4');
mkdirSync(dir, { recursive: true });
const jobs = decks.flatMap((a,i) => decks.slice(i+1).flatMap(b => [1,2,3,4].map(set => ({a,b,set}))));
const file = (index: number) => dir + '/' + index + '.json';
const index = Number(process.argv[2]);
const job = jobs[index];
// 最初の3デッキの全対面で一旦区切り、残りはS1・S2だけを別バッチで実行する。
const remaining = process.env.RR_REMAINING === '1';
function selected(id: number) {
  return remaining ? id >= 120 && id % 4 < 2 : id < 120;
}
if (job && !selected(index)) process.exit(0);
function pilot(key: string) {
  const def = findRoutine('routine-' + key);
  if (!def) throw Error(key);
  return () => def.make(true);
}
if (job) {
  const {a,b,set} = job;
  const left = pilot(a);
  const right = pilot(b);
  const da = namedDeck(a);
  const db = namedDeck(b);
  const games = [];
  const errors = [];
  for (let pair = 0; games.length < 50; pair++) {
    if (errors.length >= 10) throw Error(JSON.stringify(errors));
    const seed = 31000 + 1000 * set + pair;
    const two = [];
    for (const swap of [false,true]) {
      Math.random = mulberry32(seed);
      const first = new SearchAgent(left(), { ...handSearch, rollout:{self:left,opp:right} },seed);
      const second = new SearchAgent(right(), { ...handSearch, rollout:{self:right,opp:left} },seed);
      Math.random = mulberry32(seed ^ 0x5bd1e995);
      const r = await runGame(swap ? [db,da] : [da,db],swap ? [second,first] : [first,second],{
        seed:String(seed),gameId:'rr-'+index+'-'+seed+'-'+swap,observe:false,
        maxActionsPerTurn:LEARNING_MAX_ACTIONS_PER_TURN,stallTimeoutMs:60000,maxTotalActions:3000,
      });
      if (r.error || r.winner === null) {
        errors.push({seed,swap,reason:r.error ?? r.reason});
        break;
      }
      two.push({seed,swap,first:r.firstPlayer === Number(swap) ? a:b,winner:r.winner === Number(swap) ? a:b,
        searched:first.stats.searched+second.stats.searched,changed:first.stats.overridden+second.stats.overridden,
        trials:first.stats.rollouts+second.stats.rollouts,failed:first.stats.failed+second.stats.failed});
    }
    if (two.length === 2) games.push(...two);
  }
  await Bun.write(file(index),JSON.stringify({...job,games,errors}));
} else {
  let next = 0;
  async function lane() {
    while (next < jobs.length) {
      const id = next++;
      if (!selected(id)) continue;
      const dest = Bun.file(file(id));
      if (await dest.exists() && (await dest.json()).games?.length === 50) continue;
      const p = Bun.spawn([process.execPath,'run',import.meta.path,String(id)],{
        cwd:resolveFromCwd('.'),stdout:'ignore',stderr:'inherit',windowsHide:true,
      });
      const exit = await p.exited;
      process.stdout.write(new Date().toISOString()+' '+id+' '+exit+'\n');
    }
  }
  await Promise.all(Array.from({length:Number(process.env.RR_LANES ?? 12)},lane));
}
process.exit(0);
