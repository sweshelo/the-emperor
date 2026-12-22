import { mulberry32 } from './env';
import type { Agent } from './agents';
import { RoutineAgent } from './routine';
import { BlueRoutineAgent } from './routine-blue';
import { GreenRoutineAgent } from './routine-green';
import { HitomiRoutineAgent } from './routine-hitomi';
import { runGame } from './game';
import { namedDeck } from './named-decks';
import { boardCombatSearch, combatSearch, deploymentSearch, replySearch, SearchAgent } from './search';

const names = ['blue', 'green', 'red', 'hitomi'];
function pilot(name: string, seed: number) {
  const Pilot = name === 'red' ? RoutineAgent : name === 'green' ? GreenRoutineAgent :
    name === 'blue' ? BlueRoutineAgent : HitomiRoutineAgent;
  return () => new Pilot(undefined, mulberry32(seed));
}

const rounds = Number(Bun.argv[3] ?? 4);
const profile = Bun.argv[5] === 'board' ? boardCombatSearch :
  Bun.argv[5] === 'deploy' ? deploymentSearch : Bun.argv[5] === 'reply' ? replySearch : combatSearch;
if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error('invalid rounds');
for (const name of names.filter(n => !Bun.argv[2] || n === Bun.argv[2])) {
  const stats = { name, pairs: 0, baseline: 0, combat: 0, gained: 0, lost: 0,
    searched: 0, changed: 0, rollouts: 0, failed: 0, unexplained: 0, baseMs: 0, combatMs: 0,
    replyTrials: 0, replyChanges: 0, replyWins: 0, replyFailed: 0 };
  for (let i = 0; i < rounds; i++) {
    for (const other of names.filter(n => n !== name)) {
      const seats: (0 | 1)[] = [0, 1];
      for (const firstPlayer of seats) {
        const self = pilot(name, 10000 + stats.pairs);
        const opp = pilot(other, 20000 + stats.pairs);
        const seed = ['combat', name, other, i].join('-');
        const search = new SearchAgent(self(), { ...profile, rollout: { self, opp } }, 71000 + stats.pairs);
        const play = (agent: Agent) => {
          Math.random = mulberry32(30000 + stats.pairs);
          return runGame([namedDeck(name), namedDeck(other)], [agent, opp()], { seed, firstPlayer, observe: false });
        };
        const start = performance.now();
        const control = Bun.argv[4] === 'control'
          ? new SearchAgent(self(), { ...profile, margin: Infinity, rollout: { self, opp } }, 71000 + stats.pairs)
          : self();
        const a = await play(control);
        const mid = performance.now();
        const b = await play(search);
        stats.baseMs += Math.round(mid - start);
        stats.combatMs += Math.round(performance.now() - mid);
        if (a.error || b.error || a.winner === null || b.winner === null) throw new Error(JSON.stringify([seed, a.reason, b.reason, a.error, b.error]));
        stats.pairs++;
        stats.baseline += Number(a.winner === 0);
        stats.combat += Number(b.winner === 0);
        stats.gained += Number(a.winner !== 0 && b.winner === 0);
        stats.lost += Number(a.winner === 0 && b.winner !== 0);
        stats.searched += search.stats.searched;
        stats.changed += search.stats.overridden;
        if (!search.stats.overridden && a.winner !== b.winner) stats.unexplained++;
        stats.rollouts += search.stats.rollouts;
        stats.failed += search.stats.failed;
        stats.replyTrials += search.replies.rollouts;
        stats.replyChanges += search.replies.changed;
        stats.replyWins += search.replies.won;
        stats.replyFailed += search.replies.failed;
      }
    }
    process.stdout.write(JSON.stringify(stats) + '\n');
  }
}
process.exit(0);
