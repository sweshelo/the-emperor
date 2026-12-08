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
  BLUE,
  BLUE_MONO_DECK,
  MULLIGAN_MAX,
  blueMulliganScore,
  blueMulliganThreshold,
  BlueRoutineAgent,
  blueChainDraws,
  blueCost,
  blueRoleOf,
  countBlue,
  deckGuard,
  fodderScore,
  levelReach,
  planBlueTurn,
  sampleBluePersonality,
} from '../src/routine-blue';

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
        const saved = {
          hand: [...me.hand],
          trigger: [...me.trigger],
          field: [...me.field],
          deck: [...me.deck],
          trash: [...me.trash],
          oppField: [...me.opponent.field],
          oppHand: [...me.opponent.hand],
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
          me.opponent.hand = saved.oppHand;
          me.cp.current = saved.cp;
        }
      }
      return greedy.decide(req);
    },
  };
  const opp = pool[0];
  if (!opp) throw new Error('deck pool is empty');
  await runGame([BLUE_MONO_DECK, opp], [probe, new GreedyAgent()]);
  if (!done) throw new Error('メインフェイズに入らなかった');
  if (failure) throw failure;
}

const make = (owner: Player, id: string, lv = 1): Card => {
  const c =
    id === BLUE.tetra || id === BLUE.paradise
      ? new Trigger(owner, id)
      : id === BLUE.dance
        ? new Intercept(owner, id)
        : id === BLUE.tsuku || id === BLUE.rhada
          ? new Evolve(owner, id)
          : new Unit(owner, id);
  c.lv = lv;
  return c;
};

const unit = (owner: Player, id: string, lv = 1): Unit => {
  const c = make(owner, id, lv);
  if (!(c instanceof Unit)) throw new Error('unit expected');
  return c;
};

/** 相手の場に置く BP のユニット（ヴォジャノーイ／マキガイさんを相手のものとして作る） */
const enemy = (me: Player, id: string, lv = 1): Unit => unit(me.opponent, id, lv);

/** 捨札を青のカード n 枚にする */
const blueTrash = (me: Player, n: number, extra: Card[] = []): Card[] => [
  ...Array.from({ length: n }, () => make(me, BLUE.makigai)),
  ...extra,
];

function decideMain(agent: BlueRoutineAgent, req: DecisionRequest, me: Player): Promise<CandidateSpec | undefined> {
  const specs = enumerateMainActions(req.core, me, { discard: true }).map(a => a.spec);
  const r: DecisionRequest = { ...req, ctx: 'main', specs, n: specs.length, kinds: specs.map(s => s.kind) };
  return agent.decide(r).then(res => specs[res.index]);
}

describe('青単ルーチン', () => {
  test('規定のデッキがシミュレータで使える', () => {
    expect(deckProblems(BLUE_MONO_DECK)).toEqual([]);
  });

  test('ルーチン（性格抽選あり）で試合が最後まで進み、オーディン・ラダマンティスなどを出す', async () => {
    let played = 0;
    for (let i = 0; i < 6; i++) {
      const opp = pool[i % pool.length];
      if (!opp) throw new Error('deck pool is empty');
      const agent = new BlueRoutineAgent(sampleBluePersonality());
      const rec = await runGame([BLUE_MONO_DECK, opp], [agent, new GreedyAgent()]);
      expect(rec.error).toBeUndefined();
      played += agent.stats.odinLv3 + agent.stats.odinLow + agent.stats.rhada + agent.stats.mastima;
    }
    expect(played).toBeGreaterThan(0);
  });
});

describe('カードの計算', () => {
  test('全てのカードに役割がある', async () => {
    await withBoard((_req, me) => {
      for (const id of BLUE_MONO_DECK.cards) expect(blueRoleOf(make(me, id))).toBeDefined();
    });
  });

  test('正しいコスト：オーディンは最小 4、マスティマは最小 4（テキストどおり）、アイオーンは最大 7', async () => {
    await withBoard((_req, me) => {
      const odin = make(me, BLUE.odin);
      const mastima = make(me, BLUE.mastima);
      const aion = make(me, BLUE.aion);
      expect(blueCost(odin, 10, 0, 1)).toBe(10);
      expect(blueCost(odin, 18, 0, 1)).toBe(4);
      expect(blueCost(mastima, 0, 2, 1)).toBe(6);
      expect(blueCost(mastima, 0, 5, 1)).toBe(4);
      expect(blueCost(aion, 0, 0, 3)).toBe(3);
      expect(blueCost(aion, 0, 0, 9)).toBe(7);
    });
  });

  test('手札で届く Lv', async () => {
    await withBoard((_req, me) => {
      expect(levelReach([make(me, BLUE.odin, 2), make(me, BLUE.odin)], 'odin')).toBe(3);
      expect(levelReach([make(me, BLUE.odin), make(me, BLUE.odin)], 'odin')).toBe(2);
      expect(levelReach([make(me, BLUE.mastima)], 'odin')).toBe(0);
    });
  });

  test('捨てる用：レヴィアタンが最優先。Lv3 に届くオーディンは捨てない', async () => {
    await withBoard((_req, me) => {
      const levi = make(me, BLUE.levi);
      const odin = make(me, BLUE.odin, 3);
      const paradise = make(me, BLUE.paradise);
      me.hand = [levi, odin, paradise];
      const dc = countBlue(me);
      expect(fodderScore(levi, me, dc)).toBe(100);
      expect(fodderScore(odin, me, dc)).toBeLessThan(0);
      expect(fodderScore(paradise, me, dc)).toBeLessThan(40);
    });
  });
});

describe('マリガン', () => {
  const mull = async (ids: string[]): Promise<string | undefined> => {
    let kind: string | undefined;
    await withBoard(async (req, me) => {
      me.hand = ids.map(id => make(me, id));
      const specs: CandidateSpec[] = [{ kind: 'mulliganKeep' }, { kind: 'mulliganRetry' }];
      const r: DecisionRequest = { ...req, ctx: 'mulligan', specs, n: 2, kinds: specs.map(s => s.kind) };
      const res = await new BlueRoutineAgent().decide(r);
      kind = specs[res.index]?.kind;
    });
    return kind;
  };

  test('求愛＋はにわ・トリガー＋ステラはキープ。オーディンがあれば返す', async () => {
    expect(await mull([BLUE.dance, BLUE.haniwa, BLUE.yayoi, BLUE.tsuku])).toBe('mulliganKeep');
    expect(await mull([BLUE.tetra, BLUE.stella, BLUE.levi, BLUE.rhada])).toBe('mulliganKeep');
    expect(await mull([BLUE.dance, BLUE.haniwa, BLUE.odin, BLUE.tsuku])).toBe('mulliganRetry');
    expect(await mull([BLUE.levi, BLUE.rhada, BLUE.tsuku, BLUE.aion])).toBe('mulliganRetry');
  });

  test('初回はベストを求め、引き直すごとに妥協する。オーディン入りは最後まで返す。引き直せなくなればキープ', async () => {
    await withBoard(async (req, me) => {
      const agent = new BlueRoutineAgent();
      const both: CandidateSpec[] = [{ kind: 'mulliganKeep' }, { kind: 'mulliganRetry' }];
      const ask = async (ids: string[], specs: CandidateSpec[] = both): Promise<string | undefined> => {
        me.hand = ids.map(id => make(me, id));
        const r: DecisionRequest = { ...req, ctx: 'mulligan', specs, n: specs.length, kinds: specs.map(s => s.kind) };
        return specs[(await agent.decide(r)).index]?.kind;
      };
      // 求愛 ＋ マキガイさん：初回は引き直し、1 回引き直した後はキープ
      const dance = [BLUE.dance, BLUE.makigai, BLUE.levi, BLUE.rhada];
      expect(await ask(dance)).toBe('mulliganRetry');
      expect(await ask(dance)).toBe('mulliganKeep');
      // テトラ ＋ マキガイさん（求愛なし）：5 回引き直すまでは引き直す
      const agent2 = new BlueRoutineAgent();
      const ask2 = async (ids: string[], specs: CandidateSpec[] = both): Promise<string | undefined> => {
        me.hand = ids.map(id => make(me, id));
        const r: DecisionRequest = { ...req, ctx: 'mulligan', specs, n: specs.length, kinds: specs.map(s => s.kind) };
        return specs[(await agent2.decide(r)).index]?.kind;
      };
      const weak = [BLUE.tetra, BLUE.makigai, BLUE.levi, BLUE.rhada];
      for (let i = 0; i < 5; i++) expect(await ask2(weak)).toBe('mulliganRetry');
      expect(await ask2(weak)).toBe('mulliganKeep');
      // 求愛は他より重い
      expect(blueMulliganScore(dance.map(id => make(me, id)))).toBeGreaterThan(blueMulliganScore(weak.map(id => make(me, id))));
      // オーディン入りの悪い手札は 10 回目でも返す。引き直せない時はキープ
      const odin = [BLUE.odin, BLUE.levi, BLUE.rhada, BLUE.aion];
      expect(blueMulliganScore(odin.map(id => make(me, id)))).toBeLessThan(blueMulliganThreshold(MULLIGAN_MAX));
      expect(await ask(odin, [{ kind: 'mulliganKeep' }])).toBe('mulliganKeep');
    });
  });

  test('試合では 10 回まで引き直せる（ルーチンはベストの手札が来るまで引き直す）', async () => {
    const agent = new BlueRoutineAgent();
    const opp = pool[0];
    if (!opp) throw new Error('deck pool is empty');
    let most = 0;
    for (let i = 0; i < 4; i++) {
      const before = agent.stats.mulligan;
      await runGame([BLUE_MONO_DECK, opp], [agent, new GreedyAgent()]);
      most = Math.max(most, agent.stats.mulligan - before);
    }
    expect(most).toBeLessThanOrEqual(10);
    expect(agent.stats.mulligan).toBeGreaterThan(0);
  });
});

describe('ターン内の展開の探索', () => {
  test('ツクヨミ → マスティマで相手の場を全て破壊する', async () => {
    await withBoard((req, me) => {
      const base = unit(me, BLUE.makigai);
      me.field = [base];
      me.trigger = [];
      me.deck = me.deck.filter(c => c.catalog.type !== 'trigger');
      me.opponent.field = [enemy(me, BLUE.levi, 3), enemy(me, BLUE.levi, 3), enemy(me, BLUE.levi, 2), enemy(me, BLUE.levi)];
      me.hand = [make(me, BLUE.tsuku), make(me, BLUE.mastima, 3)];
      me.cp.current = 7;
      const plan = planBlueTurn(req.core, me);
      expect(plan.moves.map(m => blueRoleOf(m.card))).toEqual(['tsuku', 'mastima']);
    });
  });

  test('ヤヨイ → ラダマンティスで、Lv1 の相手を倒す', async () => {
    await withBoard((req, me) => {
      me.field = [];
      me.trigger = [];
      me.deck = me.deck.filter(c => c.catalog.type !== 'trigger');
      me.opponent.field = [enemy(me, BLUE.levi)];
      me.hand = [make(me, BLUE.yayoi), make(me, BLUE.rhada)];
      me.cp.current = 4;
      const plan = planBlueTurn(req.core, me);
      expect(plan.moves.map(m => blueRoleOf(m.card))).toEqual(['yayoi', 'rhada']);
    });
  });

  test('捨札の青が 16 枚あれば、Lv3 のオーディン（軽減で 3CP）で BP 3000 以上を一掃する', async () => {
    // 手札効果（コスト減少）は試合の中で付くので、ここでは探索（正しいコストの事前計算）で確かめる
    await withBoard((req, me) => {
      me.field = [];
      me.trigger = [make(me, BLUE.levi)];
      me.trash = blueTrash(me, 16);
      me.opponent.field = [enemy(me, BLUE.levi, 3), enemy(me, BLUE.yayoi), enemy(me, BLUE.vody)];
      me.hand = [make(me, BLUE.odin, 3)];
      me.cp.current = 3;
      expect(planBlueTurn(req.core, me).moves.map(m => blueRoleOf(m.card))).toEqual(['odin']);
      me.trash = blueTrash(me, 15);
      expect(planBlueTurn(req.core, me).moves).toEqual([]);
    });
  });

  test('アイオーンは相手の 5 割以上を除去できる時だけ', async () => {
    await withBoard((req, me) => {
      me.field = [];
      me.trigger = [];
      me.deck = me.deck.filter(c => c.catalog.type !== 'trigger');
      me.hand = [make(me, BLUE.aion)];
      me.cp.current = 7;
      // 1 ラウンド目：BP 1000 以下はいない
      me.opponent.field = [enemy(me, BLUE.levi), enemy(me, BLUE.levi)];
      expect(planBlueTurn(req.core, me).moves.some(m => blueRoleOf(m.card) === 'aion')).toBe(false);
      me.opponent.field = [enemy(me, BLUE.makigai), enemy(me, BLUE.levi)];
      expect(planBlueTurn(req.core, me).moves.some(m => blueRoleOf(m.card) === 'aion')).toBe(true);
    });
  });
});

describe('メインフェイズの判断', () => {
  test('デッキを 1 周させないガードは、自分の場にブロックできるユニットがいない時だけ効く', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, BLUE.makigai)];
      me.trigger = [make(me, BLUE.tetra)];
      me.cp.current = 3;
      me.deck = me.deck.filter(c => blueRoleOf(c) === 'odin').slice(0, 2);
      // ブロッカーなし：残り 2 枚を引き切ると捨札が消えるので、テトラが反応する召喚は控える
      me.field = [];
      expect(deckGuard(me)).toBe(true);
      const guarded = planBlueTurn(req.core, me);
      // ブロッカーあり：引ける所で引く
      const wall = unit(me, BLUE.yayoi);
      wall.active = true;
      me.field = [wall];
      expect(deckGuard(me)).toBe(false);
      const open = planBlueTurn(req.core, me);
      expect(open.moves.some(m => blueRoleOf(m.card) === 'makigai')).toBe(true);
      expect(open.score).toBeGreaterThan(guarded.score);
    });
  });

  test('一連の効果で引く枚数：自身＋テトラ＋楽園＋求愛（デッキの残りまで）', async () => {
    await withBoard((_req, me) => {
      const stella = make(me, BLUE.stella);
      me.trigger = [make(me, BLUE.tetra), make(me, BLUE.dance)];
      const dc = countBlue(me);
      // ステラ 1 ＋ テトラ 2 ＋ 求愛 1。楽園を置けばさらに 2
      expect(blueChainDraws(me, dc, stella)).toBe(1 + Math.min(2, dc.bigDeck) + 1);
      expect(blueChainDraws(me, dc, stella, make(me, BLUE.paradise))).toBe(1 + Math.min(2, dc.bigDeck) + 1 + 2);
      expect(blueChainDraws(me, { ...dc, deck: 2 }, stella)).toBe(2);
    });
  });

  test('出す前に、一連の効果で引く分の手札の空きを作る', async () => {
    await withBoard(async (req, me) => {
      // ゾーン：テトラ・求愛。ステラを出すと 1 ＋ 2 ＋ 1 = 4 枚。手札 7 → 出して 6 → 10 枚になるので空ける
      me.trigger = [make(me, BLUE.tetra), make(me, BLUE.dance)];
      me.field = [];
      me.cp.current = 1;
      const stella = make(me, BLUE.stella);
      me.hand = [stella, make(me, BLUE.levi), make(me, BLUE.odin), make(me, BLUE.aion), make(me, BLUE.yayoi), make(me, BLUE.tsuku), make(me, BLUE.rhada)];
      expect(countBlue(me).bigDeck).toBeGreaterThan(1);
      const spec = await decideMain(new BlueRoutineAgent(), req, me);
      // ステラを出す前に、まずレヴィアタン（捨てる用）を手放す
      expect(spec?.kind === 'triggerSet' || spec?.kind === 'discard').toBe(true);
      expect(spec?.card?.catalog.name).toBe('レヴィアタン');
    });
  });

  test('CP 0 で、使える手札を軽減に置いてまで 1CP のユニットは出さない', async () => {
    await withBoard(async (req, me) => {
      me.hand = [make(me, BLUE.makigai), make(me, BLUE.yayoi), make(me, BLUE.stella), make(me, BLUE.haniwa)];
      me.trigger = [];
      me.field = [];
      me.cp.current = 0;
      expect(planBlueTurn(req.core, me).moves).toEqual([]);
      const spec = await decideMain(new BlueRoutineAgent(), req, me);
      expect(spec?.kind).not.toBe('triggerSet');
    });
  });

  test('手札で腐っているレヴィアタンなら、軽減にしてマキガイさんで引く（捨札にも行く）', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, BLUE.makigai), make(me, BLUE.levi), make(me, BLUE.yayoi)];
      me.trigger = [];
      me.field = [];
      me.cp.current = 0;
      const moves = planBlueTurn(req.core, me).moves;
      expect(moves.map(m => blueRoleOf(m.card))).toEqual(['makigai']);
      expect(moves[0]?.spare && blueRoleOf(moves[0].spare)).toBe('levi');
    });
  });

  test('デッキに楽園が残っていれば、ヴォジャノーイは軽減にも使わず温存する', async () => {
    await withBoard((req, me) => {
      const vody = make(me, BLUE.vody);
      me.hand = [make(me, BLUE.yayoi), vody];
      me.trigger = [];
      me.field = [];
      me.cp.current = 1;
      expect(me.deck.some(c => blueRoleOf(c) === 'paradise')).toBe(true);
      const moves = planBlueTurn(req.core, me).moves;
      expect(moves.some(m => m.card === vody || m.spare === vody)).toBe(false);
    });
  });

  test('楽園が無ければ、ヴォジャノーイを理由なく出さない', async () => {
    await withBoard((req, me) => {
      me.hand = [make(me, BLUE.vody)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 3;
      expect(planBlueTurn(req.core, me).moves).toEqual([]);
    });
  });

  test('青ユニットを出す前に、求愛をトリガーゾーンに置く（サーチしてからドロー）', async () => {
    await withBoard(async (req, me) => {
      me.hand = [make(me, BLUE.makigai), make(me, BLUE.dance)];
      me.trigger = [];
      me.field = [];
      me.cp.current = 2;
      const spec = await decideMain(new BlueRoutineAgent(), req, me);
      expect(spec?.kind).toBe('triggerSet');
      expect(blueRoleOf(spec?.card)).toBe('dance');
    });
  });

  test('ステラの手札交換ではレヴィアタンを捨てる', async () => {
    await withBoard(async (req, me) => {
      const stella = unit(me, BLUE.stella);
      me.field = [stella];
      me.hand = [make(me, BLUE.levi), make(me, BLUE.rhada)];
      me.cp.current = 0;
      const agent = new BlueRoutineAgent();
      const spec = await decideMain(agent, req, me);
      expect(spec?.kind).toBe('boot');
      const specs: CandidateSpec[] = me.hand.map(c => ({ kind: 'pick', card: c }));
      const r: DecisionRequest = { ...req, ctx: 'card', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: { source: stella } };
      const res = await agent.decide(r);
      expect(blueRoleOf(specs[res.index]?.card)).toBe('levi');
    });
  });

  test('ターンの終わり：オーディンが作った青でないユニットは、出せなければ捨てて手札を 5 枚にする', async () => {
    await withBoard(async (req, me) => {
      const foreign = new Unit(me, '2-0-001'); // 赤のユニット（オーディンが作る青でないカードの代わり）
      me.hand = [foreign, make(me, BLUE.rhada), make(me, BLUE.stella), make(me, BLUE.tsuku), make(me, BLUE.aion), make(me, BLUE.yayoi)];
      me.trigger = [make(me, BLUE.tetra), make(me, BLUE.tetra), make(me, BLUE.tetra), make(me, BLUE.dance)];
      me.field = [];
      me.cp.current = 0;
      const spec = await decideMain(new BlueRoutineAgent(), req, me);
      expect(spec?.kind).toBe('discard');
      expect(spec?.card?.id).toBe(foreign.id);
    });
  });

  test('ターンの終わり：レヴィアタンが湧く条件で場が埋まっていれば、行動済みのユニットを撤退させる', async () => {
    await withBoard(async (req, me) => {
      const tired = unit(me, BLUE.makigai);
      tired.active = false;
      const others = [BLUE.vody, BLUE.yayoi, BLUE.haniwa, BLUE.stella].map(id => unit(me, id));
      me.field = [tired, ...others];
      me.hand = [];
      me.trigger = [make(me, BLUE.tetra), make(me, BLUE.tetra), make(me, BLUE.tetra), make(me, BLUE.dance)];
      me.trash = blueTrash(me, 19, [make(me, BLUE.levi)]);
      me.opponent.field = [enemy(me, BLUE.levi, 3)];
      me.cp.current = 0;
      const spec = await decideMain(new BlueRoutineAgent(), req, me);
      expect(spec?.kind).toBe('withdraw');
      expect(spec?.card?.id).toBe(tired.id);
    });
  });
});

describe('求愛のダンスと選択', () => {
  test('デッキにトリガーが無ければ、召喚時には使わずプレイヤーアタック用に残す', async () => {
    await withBoard(async (req, me) => {
      const dance = make(me, BLUE.dance);
      me.trigger = [dance];
      me.hand = [];
      const specs: CandidateSpec[] = [{ kind: 'pick', card: dance }, { kind: 'pass' }];
      const ask = async (event: string): Promise<string | undefined> => {
        const r: DecisionRequest = { ...req, ctx: 'intercept', specs, n: 2, kinds: specs.map(s => s.kind), prompt: { event } };
        const res = await new BlueRoutineAgent().decide(r);
        return specs[res.index]?.kind;
      };
      expect(await ask('drive')).toBe('pick');
      me.deck = me.deck.filter(c => c.catalog.type !== 'trigger');
      expect(await ask('drive')).toBe('pass');
      me.trash = [make(me, BLUE.paradise), make(me, BLUE.levi)];
      expect(await ask('playerAttack')).toBe('pick');
    });
  });

  test('捨札からの回収は楽園。レヴィアタンは回収しない', async () => {
    await withBoard(async (req, me) => {
      const paradise = make(me, BLUE.paradise);
      const levi = make(me, BLUE.levi);
      const yayoi = make(me, BLUE.yayoi);
      me.trash = [levi, yayoi, paradise];
      me.hand = [];
      const specs: CandidateSpec[] = me.trash.map(c => ({ kind: 'pick', card: c }));
      const r: DecisionRequest = { ...req, ctx: 'card', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: {} };
      const res = await new BlueRoutineAgent().decide(r);
      expect(specs[res.index]?.card?.id).toBe(paradise.id);
    });
  });

  test('はにわ：デッキにマキガイさんが無ければ ①（相手の手札を捨てさせる）', async () => {
    await withBoard(async (req, me) => {
      const haniwa = unit(me, BLUE.haniwa);
      me.deck = me.deck.filter(c => blueRoleOf(c) !== 'makigai');
      const specs: CandidateSpec[] = [{ kind: 'pick', optionIndex: 0 }, { kind: 'pick', optionIndex: 1 }];
      const r: DecisionRequest = { ...req, ctx: 'option', specs, n: 2, kinds: specs.map(s => s.kind), prompt: { source: haniwa } };
      const res = await new BlueRoutineAgent({ riskyAttack: 0, haniwaHand: 0, odinBoot: 1, withdrawEager: 1 }).decide(r);
      expect(res.index).toBe(0);
    });
  });

  test('ラダマンティスの OC は ② インターセプトを引く', async () => {
    await withBoard(async (req, me) => {
      const rhada = unit(me, BLUE.rhada, 3);
      me.hand = [];
      const specs: CandidateSpec[] = [{ kind: 'pick', optionIndex: 0 }, { kind: 'pick', optionIndex: 1 }];
      const r: DecisionRequest = { ...req, ctx: 'option', specs, n: 2, kinds: specs.map(s => s.kind), prompt: { source: rhada } };
      const res = await new BlueRoutineAgent().decide(r);
      expect(res.index).toBe(1);
    });
  });
});
