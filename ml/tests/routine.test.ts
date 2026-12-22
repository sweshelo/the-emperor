import '../src/env';
import { describe, expect, test } from 'bun:test';
import { runGame } from '../src/game';
import { GreedyAgent } from '../src/agents';
import { deckProblems, generateDeckPool } from '../src/decks';
import type { Player } from '@/package/core/class/Player';
import { Evolve, Unit } from '@/package/core/class/card';
import { enumerateMainActions } from '../src/actions';
import type { Agent, DecisionRequest, DecisionResult } from '../src/agents';
import type { CandidateSpec } from '../src/encode';
import { GREEN } from '../src/routine-green';
import {
  RED,
  RED_MONO_DECK,
  RoutineAgent,
  absorbsDamage,
  evaluateBlock,
  ignoresDamage,
  samplePersonality,
  simulateAttacks,
  type BattleUnit,
} from '../src/routine';

const pool = generateDeckPool(1);

describe('routine agent', () => {
  test('規定のデッキがシミュレータで使える', () => {
    expect(deckProblems(RED_MONO_DECK)).toEqual([]);
  });

  test('ルーチン（性格抽選あり）で試合が最後まで進み、リリスかラーを出す', async () => {
    let played = 0;
    for (let i = 0; i < 6; i++) {
      const opp = pool[i % pool.length];
      if (!opp) throw new Error('deck pool is empty');
      const agent = new RoutineAgent(samplePersonality());
      const rec = await runGame([RED_MONO_DECK, opp], [agent, new GreedyAgent()]);
      expect(rec.error).toBeUndefined();
      played += agent.stats.lilith + agent.stats.ra;
    }
    expect(played).toBeGreaterThan(0);
  });
});

describe('ブロックの評価（このターンの残りのアタックまで見る）', () => {
  const u = (id: string, bp: number, value = 1): BattleUnit => ({ id, bp, value });
  const best = (attacker: BattleUnit, mine: BattleUnit[], others: BattleUnit[], life = 8): string => {
    let pick = 'pass';
    let score = evaluateBlock(undefined, attacker, mine, others, life);
    for (const b of mine) {
      const s = evaluateBlock(b, attacker, mine, others, life);
      if (s > score) {
        score = s;
        pick = b.id;
      }
    }
    return pick;
  };

  test('自分 1000/5000、相手 5000/2000/2000：5000 同士の相打ちはしない', () => {
    expect(best(u('a5000', 5000), [u('m1000', 1000), u('m5000', 5000)], [u('a2000', 2000), u('b2000', 2000)])).toBe('pass');
  });

  test('自分 5000/5000、相手 5000/2000/2000：5000 で相打ちしてよい', () => {
    expect(best(u('a5000', 5000), [u('m5000', 5000), u('n5000', 5000)], [u('a2000', 2000), u('b2000', 2000)])).not.toBe('pass');
  });

  test('自分 1000/1000、相手 5000/2000/1000：相手の 1000 は相打ちでブロックする', () => {
    expect(best(u('a1000', 1000), [u('m1000', 1000), u('n1000', 1000)], [u('a5000', 5000), u('a2000', 2000)])).not.toBe('pass');
  });
});

describe('反撃の見込み（ブロッカーを残すか）', () => {
  const u = (id: string, bp: number): BattleUnit => ({ id, bp, value: 1 });
  test('不滅なら格上の貫通も繰り返し止められる', () => {
    const hits = ['a', 'b'].map(id => ({ ...u(id, 6000), pierce: true }));
    const wall = u('wall', 2000);
    expect(simulateAttacks(hits, [{ ...wall, immortal: true }], 1).hp).toBe(1);
    expect(simulateAttacks(hits, [wall], 1).hp).toBe(0);
    expect(evaluateBlock(wall, hits[0] ?? u('a', 6000), [wall], [], 1)).toBeLessThan(-999);
  });

  test('Lv3 は連戦で削れる。王の治癒力なら BP を維持する', () => {
    const hits = ['a', 'b', 'c'].map(id => u(id, 3000));
    const wall = { ...u('wall', 5000), lv: 3 };
    expect(simulateAttacks(hits, [wall], 1).hp).toBe(0);
    expect(simulateAttacks(hits, [{ ...wall, heal: true }], 1).hp).toBe(1);
    expect(wall.bp).toBe(5000);
  });

  test('Lv2 の戦闘勝利で増えた BP を次のブロックに使う', () => {
    const hits = ['a', 'b', 'c'].map(id => u(id, 3000));
    const wall = { ...u('wall', 5000), lv: 2, levels: [4000, 5000, 7000] };
    expect(simulateAttacks(hits, [wall], 1).alive[0]?.bp).toBe(1000);
  });
  test('ライフ 2、相手 2000 が 3 体：5000 を 1 体残せば全部止められ、残さなければ負ける', () => {
    const attackers = [u('a', 2000), u('b', 2000), u('c', 2000)];
    expect(simulateAttacks(attackers, [u('m', 5000)], 2).hp).toBe(2);
    expect(simulateAttacks(attackers, [], 2).hp).toBeLessThanOrEqual(0);
  });
});

/** 実際の試合の最初のメインフェイズで盤面を借りて check を実行する（盤面は check の後に元に戻す） */
async function withBoard(check: (req: DecisionRequest, me: Player) => Promise<void>): Promise<void> {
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
          hand: [...me.hand],
          trigger: [...me.trigger],
          field: [...me.field],
          oppField: [...me.opponent.field],
          cp: me.cp.current,
          oppLife: me.opponent.life.current,
        };
        try {
          await check(req, me);
        } catch (e) {
          failure = e;
        } finally {
          me.hand = saved.hand;
          me.trigger = saved.trigger;
          me.field = saved.field;
          me.opponent.field = saved.oppField;
          me.cp.current = saved.cp;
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

const unit = (owner: Player, id: string, lv = 1): Unit => {
  const u = new Unit(owner, id);
  u.lv = lv;
  return u;
};

function decideMain(agent: RoutineAgent, req: DecisionRequest, me: Player): Promise<CandidateSpec | undefined> {
  const specs = enumerateMainActions(req.core, me).map(a => a.spec);
  const r: DecisionRequest = { ...req, ctx: 'main', specs, n: specs.length, kinds: specs.map(s => s.kind) };
  return agent.decide(r).then(res => specs[res.index]);
}

describe('ダメージが効かない相手', () => {
  test('ジャンヌダルクは効果ダメージを吸収する。ふつうのユニットは受ける', async () => {
    await withBoard(async (_req, me) => {
      const jeanne = unit(me.opponent, GREEN.jeanne);
      const knight = unit(me.opponent, GREEN.knight);
      expect(absorbsDamage(jeanne)).toBe(true);
      expect(ignoresDamage(jeanne, 3000)).toBe(true);
      expect(ignoresDamage(knight, 3000)).toBe(false);
    });
  });
});

describe('メインフェイズの判断（赤単）', () => {
  test('同名カードが 2 枚あればオーバーライドする（CP 不要で Lv+1、1 枚引く）', async () => {
    await withBoard(async (req, me) => {
      me.hand = [unit(me, RED.astaroth), unit(me, RED.astaroth)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 0;
      const spec = await decideMain(new RoutineAgent(), req, me);
      expect(spec?.kind).toBe('override');
    });
  });

  test('カーリーが無くても、ウィンナーを並べてから Lv3 のフェリアを出せば決着する時はコンボにする', async () => {
    await withBoard(async (req, me) => {
      me.hand = [unit(me, RED.wiener), unit(me, RED.wiener), unit(me, RED.wiener), unit(me, RED.feria, 3)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.opponent.life.current = 4;
      me.cp.current = 5;
      const agent = new RoutineAgent();
      const spec = await decideMain(agent, req, me);
      expect(spec?.kind).toBe('drive');
      expect(spec?.card?.catalog.id).toBe(RED.wiener);
      expect(agent.stats.combos).toBe(1);
    });
  });

  test('場が空なら、コンボ用に温存しているカーリーでも出す（CP を残してターンを終えない）', async () => {
    await withBoard(async (req, me) => {
      me.hand = [unit(me, RED.kali), unit(me, RED.feria)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [unit(me.opponent, GREEN.beetle), unit(me.opponent, GREEN.jeanne)];
      me.cp.current = 4;
      const spec = await decideMain(new RoutineAgent(), req, me);
      expect(spec?.kind).toBe('drive');
      expect(spec?.card?.catalog.id).toBe(RED.kali);
    });
  });
});

describe('ターン内の展開の探索（赤単）', () => {
  test('進化元がいなければ、カブト姫を出してからリリスに進化する（進化は行動制限を受けず、そのターンにアタックできる）', async () => {
    await withBoard(async (_req, me) => {
      me.hand = [unit(me, RED.kabuto), new Evolve(me, RED.lilith)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 5;
      const plan = new RoutineAgent().planTurn(me);
      expect(plan.moves.map(m => (m.kind === 'attack' ? m.kind : `${m.kind}:${m.card.catalog.id}`))).toEqual([
        `drive:${RED.kabuto}`,
        `evolve:${RED.lilith}`,
      ]);
    });
  });

  test('1CP 足りないリリスは、要らない赤ユニット（フレイミー）を軽減に置いてから出す', async () => {
    await withBoard(async (req, me) => {
      me.hand = [new Evolve(me, RED.lilith), unit(me, RED.flamey)];
      me.trigger = [];
      me.field = [unit(me, RED.wiener)];
      me.opponent.field = [];
      me.cp.current = 3;
      const agent = new RoutineAgent();
      const first = agent.planTurn(me).moves[0];
      expect(first?.kind).toBe('evolve');
      expect(first?.kind !== 'attack' ? first?.spare?.catalog.id : undefined).toBe(RED.flamey);
      const spec = await decideMain(agent, req, me);
      expect(spec?.kind).toBe('triggerSet');
      expect(spec?.card?.catalog.id).toBe(RED.flamey);
    });
  });

  test('相手が 2 体なら、ラーの 4000 ダメージで倒せる相手がいるので進化する', async () => {
    await withBoard(async (_req, me) => {
      me.hand = [new Evolve(me, RED.ra)];
      me.trigger = [];
      me.field = [unit(me, RED.wiener)];
      me.opponent.field = [unit(me.opponent, GREEN.brigid), unit(me.opponent, GREEN.knight)];
      me.cp.current = 1;
      const plan = new RoutineAgent().planTurn(me);
      expect(plan.moves[0]?.kind).toBe('evolve');
    });
  });
});
