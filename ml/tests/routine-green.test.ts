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
  GREEN,
  GREEN_MONO_DECK,
  GreenRoutineAgent,
  countDeck,
  fodderScore,
  kaguyaReach,
  planTurn,
  roleOf,
  sampleGreenPersonality,
} from '../src/routine-green';

const pool = generateDeckPool(1);
const strict = {
  riskyAttack: 0,
  kaguyaBias: 0,
  leafConserve: 0.5,
  doverConserve: 1,
};

/**
 * 実際の試合の最初のメインフェイズで盤面を借りて check を実行する（盤面は check の後に元に戻す）。
 * check の中では手札・トリガーゾーン・場・デッキを書き換えてよい。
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
        const saved = {
          hand: [...me.hand],
          trigger: [...me.trigger],
          field: [...me.field],
          deck: [...me.deck],
          trash: [...me.trash],
          oppField: [...me.opponent.field],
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
          me.trash = saved.trash;
          me.opponent.field = saved.oppField;
          me.cp.current = saved.cp;
        }
      }
      return greedy.decide(req);
    },
  };
  const opp = pool[0];
  if (!opp) throw new Error('deck pool is empty');
  await runGame([GREEN_MONO_DECK, opp], [probe, new GreedyAgent()]);
  if (!done) throw new Error('メインフェイズに入らなかった');
  if (failure) throw failure;
}

const make = (owner: Player, id: string, lv = 1): Card => {
  const c = id === GREEN.tetra ? new Trigger(owner, id) : id === GREEN.leaf ? new Intercept(owner, id) : new Unit(owner, id);
  c.lv = lv;
  return c;
};

/** 盤面を書き換えた後に、メインフェイズでルーチンが選ぶ手 */
function decideMain(agent: GreenRoutineAgent, req: DecisionRequest, me: Player): Promise<CandidateSpec | undefined> {
  const specs = enumerateMainActions(req.core, me).map(a => a.spec);
  const r: DecisionRequest = { ...req, ctx: 'main', specs, n: specs.length, kinds: specs.map(s => s.kind) };
  return agent.decide(r).then(res => specs[res.index]);
}

describe('緑単ルーチン', () => {
  test('規定のデッキがシミュレータで使える', () => {
    expect(deckProblems(GREEN_MONO_DECK)).toEqual([]);
  });

  test('ルーチン（性格抽選あり）で試合が最後まで進み、ブリギッドやかぐやを出す', async () => {
    let played = 0;
    for (let i = 0; i < 6; i++) {
      const opp = pool[i % pool.length];
      if (!opp) throw new Error('deck pool is empty');
      const agent = new GreenRoutineAgent(sampleGreenPersonality());
      const rec = await runGame([GREEN_MONO_DECK, opp], [agent, new GreedyAgent()]);
      expect(rec.error).toBeUndefined();
      played += agent.stats.brigid + agent.stats.kaguya + agent.stats.jeanne;
    }
    expect(played).toBeGreaterThan(0);
  });
});

describe('オーバーライドの候補', () => {
  test('受け皿は一番レベルの高いかぐや（Lv2 を捨てて Lv1 を上げない）', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, GREEN.kaguya, 1), make(me, GREEN.kaguya, 2)];
      const ov = enumerateMainActions(req.core, me).find(a => a.spec.kind === 'override');
      expect(ov?.spec.card?.lv).toBe(2);
      expect(ov?.spec.card2?.lv).toBe(1);
    });
  });

  test('Lv3 のカードは捨てる側にしない', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, GREEN.kaguya, 3), make(me, GREEN.kaguya, 1)];
      const ov = enumerateMainActions(req.core, me).find(a => a.spec.kind === 'override');
      expect(ov).toBeUndefined();
    });
  });
});

describe('デッキの計算と捨てるカード', () => {
  test('手札のかぐやで Lv3 に届くか', async () => {
    await withBoard((_req, me) => {
      expect(kaguyaReach([make(me, GREEN.kaguya, 2), make(me, GREEN.kaguya, 1)])).toBe(3);
      expect(kaguyaReach([make(me, GREEN.kaguya, 1), make(me, GREEN.kaguya, 1)])).toBe(2);
    });
  });

  test('Lv3 のかぐやは捨てない。デッキに 7CP が無いテトラは真っ先に捨てる', async () => {
    await withBoard((_req, me) => {
      const kaguya = make(me, GREEN.kaguya, 3);
      const tetra = make(me, GREEN.tetra);
      me.hand = [kaguya, tetra];
      me.deck = me.deck.filter(c => !(c instanceof Unit && c.catalog.cost >= 7));
      const dc = countDeck(me);
      expect(dc.big).toBe(0);
      expect(fodderScore(kaguya, me, dc)).toBeLessThan(0);
      expect(fodderScore(tetra, me, dc)).toBe(100);
    });
  });
});

describe('メインフェイズの判断', () => {
  test('ユニットを出す前にテトラをトリガーゾーンに置く', async () => {
    await withBoard(async (req, me) => {
      me.hand = [make(me, GREEN.dover), make(me, GREEN.tetra)];
      me.trigger = [];
      me.field = [];
      me.cp.current = 3;
      const spec = await decideMain(new GreenRoutineAgent(), req, me);
      expect(spec?.kind).toBe('triggerSet');
      expect(roleOf(spec?.card)).toBe('tetra');
    });
  });

  test('かぐやは軽減に置かない', async () => {
    await withBoard(async (req, me) => {
      me.hand = [make(me, GREEN.kaguya), make(me, GREEN.percival)];
      me.trigger = [];
      me.field = [];
      me.cp.current = 3;
      const spec = await decideMain(new GreenRoutineAgent(), req, me);
      expect(spec?.kind === 'triggerSet' && roleOf(spec.card) === 'kaguya').toBe(false);
    });
  });

  test('盤面が弱い時に Lv3 のかぐやがあれば、場のユニットを撤退させてからかぐやを出す', async () => {
    await withBoard(async (req, me) => {
      const knight = make(me, GREEN.knight);
      if (!(knight instanceof Unit)) throw new Error('unit expected');
      knight.active = false;
      me.hand = [make(me, GREEN.kaguya, 3)];
      me.trigger = [];
      me.field = [knight];
      me.opponent.field = [];
      me.cp.current = 7;
      const agent = new GreenRoutineAgent();
      const first = await decideMain(agent, req, me);
      expect(first?.kind).toBe('withdraw');
      me.field = [];
      const second = await decideMain(agent, req, me);
      expect(second?.kind).toBe('drive');
      expect(roleOf(second?.card)).toBe('kaguya');
      expect(agent.stats.kaguya).toBe(1);
    });
  });
});

describe('ターン内の展開の探索', () => {
  test('4CP でも、軽減と神風でドーバー → アトゥムまで届く', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, GREEN.dover), make(me, GREEN.atum), make(me, GREEN.knight)];
      me.trigger = [new Intercept(me, GREEN.kamikaze), make(me, GREEN.beetle)];
      me.trash = [...Array(10)].map(() => make(me, GREEN.proud));
      me.field = [];
      me.opponent.field = [make(me.opponent, GREEN.proud), make(me.opponent, GREEN.proud)].filter(
        (u): u is Unit => u instanceof Unit
      );
      me.cp.current = 4;
      const plan = planTurn(req.core, me, strict);
      expect(roleOf(plan.moves[0]?.card)).toBe('dover');
      expect(plan.moves.map(m => roleOf(m.card))).toContain('atum');
      expect(plan.ramp).toBeGreaterThan(0);
    });
  });

  test('相手にユニットがいる時は、ブリギッドを先に出しておしおきと連撃で倒す', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, GREEN.proud), make(me, GREEN.brigid), make(me, GREEN.dover)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [make(me.opponent, GREEN.knight), make(me.opponent, GREEN.knight)].filter(
        (u): u is Unit => u instanceof Unit
      );
      me.cp.current = 5;
      const plan = planTurn(req.core, me, strict);
      expect(roleOf(plan.moves[0]?.card)).toBe('brigid');
      expect(plan.moves.map(m => roleOf(m.card))).toContain('proud');
    });
  });
});

describe('対人戦で見つかった問題', () => {
  const opp3 = (me: Player): Unit[] =>
    [make(me.opponent, GREEN.proud), make(me.opponent, GREEN.beetle), make(me.opponent, GREEN.knight)].filter(
      (u): u is Unit => u instanceof Unit
    );

  test('ブリギッドが場にいて CP 6：2 体目のブリギッドを軽減にして Lv3 のアトゥムを先に出し、戻った CP でジャンヌ', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, GREEN.atum, 3), new Evolve(me, GREEN.jeanne), make(me, GREEN.brigid)];
      me.trigger = [];
      me.field = [make(me, GREEN.brigid), make(me, GREEN.dover)].filter((u): u is Unit => u instanceof Unit);
      me.opponent.field = opp3(me);
      me.cp.current = 6;
      const plan = planTurn(req.core, me, strict);
      expect(plan.moves.map(m => roleOf(m.card))).toEqual(['atum', 'jeanne']);
      expect(roleOf(plan.moves[0]?.spare)).toBe('brigid');
    });
  });

  test('ブリギッドが場にいれば、2 体目は出さない', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, GREEN.brigid)];
      me.trigger = [];
      me.field = [make(me, GREEN.brigid)].filter((u): u is Unit => u instanceof Unit);
      me.opponent.field = opp3(me);
      me.cp.current = 5;
      expect(planTurn(req.core, me, strict).moves).toEqual([]);
    });
  });

  test('効果元が届かない（対戦サーバ経由）パーシヴァルの選択でも、デッキにジャンヌがいれば進化を選ぶ', async () => {
    await withBoard(async (req, me) => {
      me.field = [make(me, GREEN.percival)].filter((u): u is Unit => u instanceof Unit);
      me.deck = [new Evolve(me, GREEN.jeanne), ...me.deck];
      const specs: CandidateSpec[] = [
        { kind: 'pick', optionIndex: 0 },
        { kind: 'pick', optionIndex: 1 },
      ];
      const r: DecisionRequest = { ...req, ctx: 'option', specs, n: 2, kinds: ['pick', 'pick'], prompt: {} };
      const res = await new GreenRoutineAgent().decide(r);
      expect(res.index).toBe(0);
    });
  });

  test('ターンの終わり：テトラがあれば次のターンに 4 枚引けるので、手札を 4 枚まで空ける', async () => {
    await withBoard(async (req, me) => {
      me.hand = [
        make(me, GREEN.knight),
        make(me, GREEN.dover),
        make(me, GREEN.beetle),
        make(me, GREEN.proud),
        make(me, GREEN.atum),
      ];
      me.trigger = [make(me, GREEN.tetra)];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 0;
      expect(countDeck(me).big).toBeGreaterThan(0);
      const spec = await decideMain(new GreenRoutineAgent(undefined, () => 0.99), req, me);
      expect(spec?.kind).toBe('triggerSet');
      expect(['knight', 'dover', 'beetle', 'proud']).toContain(roleOf(spec?.card) ?? '');
    });
  });
});
