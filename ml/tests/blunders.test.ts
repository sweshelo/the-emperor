/**
 * 悪手の判定（blunders.ts）・安全網（guard.ts）・評価の統計（stats.ts）・固定評価の再現性（fixed-eval.ts）
 */
import '../src/env';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Player } from '@/package/core/class/Player';
import { Unit } from '@/package/core/class/card';
import { runGame } from '../src/game';
import { GreedyAgent, type Agent, type DecisionRequest, type DecisionResult } from '../src/agents';
import { generateDeckPool } from '../src/decks';
import type { CandidateSpec, DecisionContext } from '../src/encode';
import { judgeDecision } from '../src/blunders';
import { GuardAgent } from '../src/guard';
import { paired, wilson } from '../src/stats';
import { GREEN } from '../src/routine-green';
import { RED_MONO_DECK } from '../src/routine';

const pool = generateDeckPool(1);

/** 実際の試合の最初のメインフェイズで盤面を借りて check を実行する（盤面は check の後に元に戻す） */
async function withBoard(check: (req: DecisionRequest, me: Player) => void | Promise<void>): Promise<void> {
  let done = false;
  let failure: unknown;
  const greedy = new GreedyAgent();
  const probe: Agent = {
    name: 'probe',
    record: false,
    decide: async (req: DecisionRequest): Promise<DecisionResult> => {
      const me = req.core.players.find(p => p.id === req.playerId);
      if (!done && req.ctx === 'main' && me) {
        done = true;
        const saved = {
          field: [...me.field],
          trigger: [...me.opponent.trigger],
          oppField: [...me.opponent.field],
          life: me.life.current,
          oppLife: me.opponent.life.current,
        };
        try {
          await check(req, me);
        } catch (e) {
          failure = e;
        } finally {
          me.field = saved.field;
          me.opponent.trigger = saved.trigger;
          me.opponent.field = saved.oppField;
          me.life.current = saved.life;
          me.opponent.life.current = saved.oppLife;
        }
      }
      return greedy.decide(req);
    },
  };
  const opp = pool[0];
  if (!opp) throw new Error('deck pool is empty');
  await runGame([RED_MONO_DECK, opp], [probe, new GreedyAgent()]);
  if (!done) throw new Error('メインフェイズに入らなかった');
  if (failure) throw failure;
}

const unit = (owner: Player, bp: number): Unit => {
  const u = new Unit(owner, GREEN.knight);
  u.bp = bp;
  u.active = true;
  return u;
};

const ask = (req: DecisionRequest, ctx: DecisionContext, specs: CandidateSpec[], source?: Unit): DecisionRequest => ({
  ...req,
  ctx,
  specs,
  n: specs.length,
  kinds: specs.map(s => s.kind),
  prompt: source ? { source, event: 'attack' } : {},
});

/** 決まった候補を選ぶだけのエージェント（確率つき） */
const fixed = (index: number, probs?: number[]): Agent => ({
  name: 'fixed',
  record: false,
  decide: async () => ({ index, probs }),
});

describe('悪手の判定', () => {
  test('削り切れるのにターンを終えるとリーサルの見逃し。直す手はアタック', async () => {
    await withBoard((req, me) => {
      const a = unit(me, 5000);
      const b = unit(me, 3000);
      me.field = [a, b];
      me.opponent.field = [];
      me.opponent.life.current = 2;
      const r = ask(req, 'main', [{ kind: 'attack', card: b }, { kind: 'attack', card: a }, { kind: 'turnEnd' }]);
      const bl = judgeDecision(r, 2);
      expect(bl?.kind).toBe('missedLethal');
      expect(bl?.severity).toBe('blunder');
      expect(bl?.fix).toBe(1); // BP の高い順
      expect(judgeDecision(r, 1)).toBeUndefined();
      // 相手に 6000 のブロッカーがいれば削り切れない（ブロックされない殴り忘れでもない）
      me.opponent.field = [unit(me.opponent, 6000)];
      expect(judgeDecision(r, 2)).toBeUndefined();
    });
  });

  test('止められないユニットを残してターンを終えると殴り忘れ。相手に伏せトリガーがあれば疑いに留める', async () => {
    await withBoard((req, me) => {
      const a = unit(me, 5000);
      me.field = [a];
      me.opponent.field = [];
      me.opponent.trigger = [];
      me.opponent.life.current = 8;
      const r = ask(req, 'main', [{ kind: 'attack', card: a }, { kind: 'turnEnd' }]);
      expect(judgeDecision(r, 1)).toMatchObject({ kind: 'idleAttacker', severity: 'blunder', fix: 0 });
      me.opponent.trigger = [new Unit(me.opponent, GREEN.knight)];
      expect(judgeDecision(r, 1)).toMatchObject({ kind: 'idleAttacker', severity: 'suspect' });
    });
  });

  test('アタックでブロッカーがいなくなり、次の相手のターンに負ける見込みになる', async () => {
    await withBoard((req, me) => {
      const a = unit(me, 5000);
      me.field = [a];
      me.life.current = 2;
      // 相手は 3000 が 2 体（こちらの 5000 が残っていれば両方ブロックで止められる）。相手のライフは十分
      me.opponent.field = [unit(me.opponent, 3000), unit(me.opponent, 3000)];
      me.opponent.life.current = 8;
      const r = ask(req, 'main', [{ kind: 'attack', card: a }, { kind: 'turnEnd' }]);
      expect(judgeDecision(r, 0)).toMatchObject({ kind: 'exposedLethal', severity: 'blunder' });
      expect(judgeDecision(r, 1)).toBeUndefined();
    });
  });

  test('ブロックしないとこのターンに負ける時、勝てるブロッカーがいれば負けるブロック判断', async () => {
    await withBoard((req, me) => {
      const small = unit(me, 1000);
      const big = unit(me, 5000);
      me.field = [small, big];
      me.life.current = 1;
      const attacker = unit(me.opponent, 3000);
      me.opponent.field = [attacker];
      const r = ask(req, 'block', [{ kind: 'pass' }, { kind: 'pick', card: small }, { kind: 'pick', card: big }], attacker);
      expect(judgeDecision(r, 0)).toMatchObject({ kind: 'fatalBlock', severity: 'blunder', fix: 2 });
      expect(judgeDecision(r, 2)).toBeUndefined();
    });
  });
});

describe('安全網', () => {
  test('リーサルの見逃しはアタックに、負けるアタックはモデルの次に確率の高い悪手でない手に替える', async () => {
    await withBoard(async (req, me) => {
      const a = unit(me, 5000);
      me.field = [a];
      me.opponent.field = [];
      me.opponent.life.current = 1;
      const r1 = ask(req, 'main', [{ kind: 'attack', card: a }, { kind: 'turnEnd' }]);
      const g1 = new GuardAgent(fixed(1));
      expect((await g1.decide(r1)).index).toBe(0);
      expect(g1.stats.fixed.missedLethal).toBe(1);

      me.life.current = 2;
      me.opponent.life.current = 8;
      me.opponent.field = [unit(me.opponent, 3000), unit(me.opponent, 3000)];
      const r2 = ask(req, 'main', [{ kind: 'attack', card: a }, { kind: 'withdraw', card: a }, { kind: 'turnEnd' }]);
      // モデルはアタック 60%・撤退 10%・ターン終了 30%。アタックが悪手なので、次に高いターン終了
      const g2 = new GuardAgent(fixed(0, [0.6, 0.1, 0.3]));
      expect((await g2.decide(r2)).index).toBe(2);
      // 悪手でなければそのまま
      const g3 = new GuardAgent(fixed(2, [0.1, 0.1, 0.8]));
      expect((await g3.decide(r2)).index).toBe(2);
      expect(g3.stats.fixed.exposedLethal).toBe(0);
    });
  });
});

describe('評価の統計', () => {
  test('Wilson の信頼区間は 0 勝でも幅を持つ', () => {
    const w = wilson(0, 20);
    expect(w.lo).toBe(0);
    expect(w.hi).toBeGreaterThan(0.1);
    const h = wilson(50, 100);
    expect(h.lo).toBeLessThan(0.5);
    expect(h.hi).toBeGreaterThan(0.5);
  });

  test('対の比較は、結果が分かれた条件だけで差を測る', () => {
    const a = [1, 1, 0, 0, 1, 0, 1, 0];
    const b = [1, 1, 1, 1, 1, 1, 1, 0];
    const p = paired(a, b);
    expect(p.n).toBe(8);
    expect(p.onlyB).toBe(3);
    expect(p.onlyA).toBe(0);
    expect(p.diff).toBeCloseTo(3 / 8);
  });
});

describe('固定評価', () => {
  test('同じシードなら同じ試合が再現される', async () => {
    const script = join(import.meta.dir, '..', 'src', 'fixed-eval.ts');
    const runOnce = async (out: string): Promise<string[]> => {
      const p = Bun.spawn(['bun', 'run', script, '--a', 'greedy', '--b', 'routine', '--seeds', '2', '--out', out], {
        stdout: 'ignore',
        stderr: 'ignore',
      });
      expect(await p.exited).toBe(0);
      const text = await Bun.file(out).text();
      return text
        .trim()
        .split('\n')
        .map(l => {
          const r: unknown = JSON.parse(l);
          return typeof r === 'object' && r !== null && 'key' in r && 'turns' in r && 'won' in r ? `${r.key}:${r.turns}:${r.won}` : '';
        });
    };
    const dir = mkdtempSync(join(tmpdir(), 'fixed-eval-'));
    const first = await runOnce(join(dir, 'a.jsonl'));
    const second = await runOnce(join(dir, 'b.jsonl'));
    expect(first.length).toBe(4);
    expect(second).toEqual(first);
  }, 60_000);
});
