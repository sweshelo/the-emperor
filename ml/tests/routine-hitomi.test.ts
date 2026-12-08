import '../src/env';
import { describe, expect, test } from 'bun:test';
import type { Player } from '@/package/core/class/Player';
import { Card, Evolve, Intercept, Trigger, Unit } from '@/package/core/class/card';
import { runGame } from '../src/game';
import { GreedyAgent, type Agent, type DecisionRequest, type DecisionResult } from '../src/agents';
import { deckProblems, generateDeckPool } from '../src/decks';
import { enumerateMainActions } from '../src/actions';
import type { CandidateSpec } from '../src/encode';
import {
  HITOMI,
  HITOMI_DEMETER_DECK,
  HitomiRoutineAgent,
  STRICT_HITOMI_PERSONALITY,
  pickForced,
  planAttacks,
  roleOf,
  sampleHitomiPersonality,
} from '../src/routine-hitomi';

const pool = generateDeckPool(1);

/**
 * 実際の試合の最初のメインフェイズで盤面を借りて check を実行する（盤面は check の後に元に戻す）。
 */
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
        const opp = me.opponent;
        const saved = {
          hand: [...me.hand],
          trigger: [...me.trigger],
          field: [...me.field],
          deck: [...me.deck],
          oppField: [...opp.field],
          oppTrigger: [...opp.trigger],
          oppLife: opp.life.current,
          cp: me.cp.current,
        };
        try {
          await check(req, me);
        } catch (e) {
          failure = e;
        } finally {
          me.hand = saved.hand;
          me.trigger = saved.trigger;
          me.field = saved.field;
          me.deck = saved.deck;
          opp.field = saved.oppField;
          opp.trigger = saved.oppTrigger;
          opp.life.current = saved.oppLife;
          me.cp.current = saved.cp;
        }
      }
      return greedy.decide(req);
    },
  };
  const opp = pool[0];
  if (!opp) throw new Error('deck pool is empty');
  await runGame([HITOMI_DEMETER_DECK, opp], [probe, new GreedyAgent()]);
  if (!done) throw new Error('メインフェイズに入らなかった');
  if (failure) throw failure;
}

const TRIGGERS: string[] = [HITOMI.cake, HITOMI.lineage];
const INTERCEPTS: string[] = [HITOMI.breaker, HITOMI.endless];
const EVOLVES: string[] = [HITOMI.ares, HITOMI.jeanne];

const make = (owner: Player, id: string, lv = 1): Card => {
  const c = TRIGGERS.includes(id)
    ? new Trigger(owner, id)
    : INTERCEPTS.includes(id)
      ? new Intercept(owner, id)
      : EVOLVES.includes(id)
        ? new Evolve(owner, id)
        : new Unit(owner, id);
  c.lv = lv;
  return c;
};

/** 場に置くユニット（行動権あり・【行動制限】なし） */
const unit = (owner: Player, id: string, lv = 1, active = true): Unit => {
  const u = new Unit(owner, id);
  u.lv = lv;
  u.initBP();
  u.active = active;
  return u;
};

function decideMain(agent: HitomiRoutineAgent, req: DecisionRequest, me: Player): Promise<CandidateSpec | undefined> {
  const specs = enumerateMainActions(req.core, me).map(a => a.spec);
  const r: DecisionRequest = { ...req, ctx: 'main', specs, n: specs.length, kinds: specs.map(s => s.kind) };
  return agent.decide(r).then(res => specs[res.index]);
}

describe('ヒトミデメテルのルーチン', () => {
  test('規定のデッキがシミュレータで使える', () => {
    expect(deckProblems(HITOMI_DEMETER_DECK)).toEqual([]);
  });

  test('ルーチン（性格抽選あり）で試合が最後まで進み、アタックする', async () => {
    let attacks = 0;
    for (let i = 0; i < 6; i++) {
      const opp = pool[i % pool.length];
      if (!opp) throw new Error('deck pool is empty');
      const agent = new HitomiRoutineAgent(sampleHitomiPersonality());
      const rec = await runGame([HITOMI_DEMETER_DECK, opp], [agent, new GreedyAgent()]);
      expect(rec.error).toBeUndefined();
      attacks += agent.stats.attacks;
    }
    expect(attacks).toBeGreaterThan(0);
  });
});

describe('アタック列の探索', () => {
  test('Lv1 のブッシュファイター：ヒトミで Lv2 → 戦闘勝利で Lv3 → OC してもう一度アタックする', async () => {
    await withBoard((_req, me) => {
      const bush = unit(me, HITOMI.bush, 1);
      me.field = [unit(me, HITOMI.hitomi, 1, false), unit(me, HITOMI.demeter, 1, false), bush];
      me.trigger = [];
      me.opponent.field = [unit(me.opponent, HITOMI.dover, 1)];
      me.opponent.life.current = 8;
      const plan = planAttacks(me, 6);
      const bushAttacks = plan.moves.filter(m => m.kind === 'attack' && m.key === bush.id).length;
      expect(bushAttacks).toBe(2);
    });
  });

  test('Lv2 でアタックすると、アタックの時点の OC では行動権が戻らない（再アタックにならない）', async () => {
    await withBoard((_req, me) => {
      const bush = unit(me, HITOMI.bush, 2);
      me.field = [unit(me, HITOMI.hitomi, 1, false), bush];
      me.trigger = [];
      me.opponent.field = [unit(me.opponent, HITOMI.dover, 1)];
      me.opponent.life.current = 8;
      const plan = planAttacks(me, 6);
      const bushAttacks = plan.moves.filter(m => m.kind === 'attack' && m.key === bush.id).length;
      expect(bushAttacks).toBe(1);
    });
  });

  test('ワンダーケーキ：Lv1 → ヒトミで Lv2 → PA 成功でケーキ → Lv3 → OC してもう一度アタック', async () => {
    await withBoard((_req, me) => {
      const bush = unit(me, HITOMI.bush, 1);
      me.field = [unit(me, HITOMI.hitomi, 1, false), bush];
      me.trigger = [make(me, HITOMI.cake)];
      me.opponent.field = [];
      me.opponent.life.current = 8;
      const plan = planAttacks(me, 6);
      const bushAttacks = plan.moves.filter(m => m.kind === 'attack' && m.key === bush.id).length;
      expect(bushAttacks).toBe(2);
    });
  });

  test('強制防御は、倒せる中で一番価値の高いブロッカーに与える', () => {
    const opp = [
      { key: 'small', bp: 3000, value: 1.3, canBlock: true },
      { key: 'big', bp: 5000, value: 1.6, canBlock: true },
      { key: 'huge', bp: 9000, value: 2.0, canBlock: true },
    ];
    expect(pickForced(opp, 7000, false)?.key).toBe('big');
    // 武器破壊があれば、BP 1/2 で勝てる相手も候補
    expect(pickForced(opp, 7000, true)?.key).toBe('huge');
    // 誰にも勝てない時は、ブロックできない相手（害がない）に
    expect(pickForced([...opp, { key: 'tapped', bp: 9000, value: 2.0, canBlock: false }], 2000, false)?.key).toBe('tapped');
  });
});

describe('メインフェイズの判断', () => {
  test('ヒトミ・デメテルはオーバーライドしない（除去された時の補充に取っておく）', async () => {
    await withBoard(async (req, me) => {
      me.hand = [make(me, HITOMI.hitomi), make(me, HITOMI.hitomi), make(me, HITOMI.demeter), make(me, HITOMI.demeter)];
      me.field = [];
      me.trigger = [];
      me.cp.current = 0;
      const spec = await decideMain(new HitomiRoutineAgent(), req, me);
      expect(spec?.kind).not.toBe('override');
    });
  });

  test('相手のトリガーゾーンにカードがある時は、なっくるを待ってヒトミを通常召喚しない（無ければ出す）', async () => {
    for (const trig of [3, 0]) {
      await withBoard(async (req, me) => {
        me.hand = [make(me, HITOMI.hitomi), make(me, HITOMI.knuckle)];
        me.field = [];
        me.trigger = [];
        me.deck = [...me.deck.filter(c => roleOf(c) !== 'hitomi'), make(me, HITOMI.hitomi)];
        me.opponent.field = [];
        me.opponent.trigger = Array.from({ length: trig }, () => make(me.opponent, HITOMI.cake));
        me.cp.current = 3;
        const spec = await decideMain(new HitomiRoutineAgent(STRICT_HITOMI_PERSONALITY), req, me);
        const hard = spec?.kind === 'drive' && roleOf(spec.card) === 'hitomi';
        expect(hard).toBe(trig === 0);
      });
    }
  });

  test('CP 4 なら、ヒトミの通常召喚よりなっくる（① でヒトミを特殊召喚）', async () => {
    await withBoard(async (req, me) => {
      me.hand = [make(me, HITOMI.hitomi), make(me, HITOMI.knuckle)];
      me.field = [unit(me, HITOMI.bush, 1)];
      me.trigger = [];
      me.deck = [...me.deck.filter(c => roleOf(c) !== 'hitomi'), make(me, HITOMI.hitomi)];
      me.opponent.field = [];
      me.opponent.trigger = [make(me.opponent, HITOMI.cake)];
      me.cp.current = 4;
      const spec = await decideMain(new HitomiRoutineAgent(STRICT_HITOMI_PERSONALITY), req, me);
      expect(spec?.kind).toBe('drive');
      expect(roleOf(spec?.card)).toBe('knuckle');
    });
  });

  test('アタックを終えた Lv2 のユニットがいれば、ホームズを出して OC させる', async () => {
    await withBoard(async (req, me) => {
      const bush = unit(me, HITOMI.bush, 2, false);
      me.field = [unit(me, HITOMI.hitomi, 1, false), bush];
      me.hand = [make(me, HITOMI.holmes)];
      me.trigger = [];
      me.opponent.field = [];
      me.opponent.life.current = 8;
      me.cp.current = 4;
      const spec = await decideMain(new HitomiRoutineAgent(), req, me);
      expect(spec?.kind).toBe('drive');
      expect(roleOf(spec?.card)).toBe('holmes');
    });
  });
});
