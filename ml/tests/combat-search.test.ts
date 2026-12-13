import '../src/env';
import { expect, test } from 'bun:test';
import type { Agent } from '../src/agents';
import { runGame } from '../src/game';
import { RoutineAgent, RED_MONO_DECK } from '../src/routine';
import { combatSearch, SearchAgent } from '../src/search';

test('BC ワーカーは赤単だけ自動探索し、無効化設定と明示の探索指定を尊重する', async () => {
  async function collect(enabled: boolean, pilots: string[]) {
    const proc = Bun.spawn(['bun', import.meta.dir + '/../src/worker.ts'], {
      env: { ...process.env, ML_SEED: '71000', ML_RED_COMBAT: enabled ? undefined : '0', ML_SEARCH_PROFILE: 'combat' },
      stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
    });
    for (const pilot of pilots) {
      proc.stdin.write(JSON.stringify({ cmd: 'demo', games: 1, concurrency: 1, pilots: [pilot], strict: true }) + '\n');
    }
    proc.stdin.end();
    const lines = (await new Response(proc.stdout).text()).split('\n').filter(line => line.includes('"searchStats"'));
    expect(await proc.exited).toBe(0);
    expect(lines.length).toBe(pilots.length);
    return lines.map(line => line.includes('"searchStats":[null,null]'));
  }
  expect(await collect(true, ['routine', 'routine-blue', 'routine-green', 'routine-hitomi'])).toEqual([false, true, true, true]);
  expect(await collect(false, ['routine', 'routine+search'])).toEqual([true, false]);
}, 30000);

test('戦闘探索は攻撃とターン終了だけを比較し、展開の判断は維持する', async () => {
  const make = () => new RoutineAgent();
  const base = make();
  let original = -1;
  const pilot: Agent = {
    name: base.name, record: false,
    async decide(req) {
      const result = await base.decide(req);
      original = result.index;
      return result;
    },
  };
  const search = new SearchAgent(pilot, { ...combatSearch, rollout: { self: make, opp: make } });
  const observer: Agent = {
    name: 'observer', record: false,
    async decide(req) {
      const before = search.stats.rollouts;
      const result = await search.decide(req);
      const kind = req.specs[original]?.kind;
      if (req.ctx !== 'main' || (kind !== 'attack' && kind !== 'turnEnd')) {
        expect(search.stats.rollouts).toBe(before);
        expect(result.index).toBe(original);
      } else if (before !== search.stats.rollouts) {
        const count = req.specs.filter(s => s.kind === 'attack' || s.kind === 'turnEnd').length;
        expect(search.stats.rollouts - before).toBe(Math.min(count, combatSearch.candidates) * combatSearch.samples);
        expect(['attack', 'turnEnd']).toContain(req.specs[result.index]?.kind ?? '');
      }
      return result;
    },
  };
  const rec = await runGame([RED_MONO_DECK, RED_MONO_DECK], [observer, make()], { seed: 'combat-test', firstPlayer: 0 });
  expect(rec.error).toBeUndefined();
  expect(search.stats.searched).toBeGreaterThan(0);
  expect(search.stats.failed).toBe(0);
});
