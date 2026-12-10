import '../src/env';
import { describe, expect, test } from 'bun:test';
import type { Player } from '@/package/core/class/Player';
import { Unit } from '@/package/core/class/card';
import { runGame } from '../src/game';
import { GreedyAgent, type Agent, type DecisionRequest, type DecisionResult } from '../src/agents';
import { generateDeckPool } from '../src/decks';
import { RecordingAgent } from '../src/demo';
import { NAMED_DECKS, deckSource, parsePilot } from '../src/named-decks';
import {
  GenericRoutineAgent,
  STRICT_GENERIC_PERSONALITY,
  planGenericTurn,
  sampleGenericPersonality,
} from '../src/routine-generic';
import type { CandidateSpec } from '../src/encode';
import { enumerateMainActions } from '../src/actions';
import { Joker } from '@/package/core/class/card/Joker';
import { Evolve, Intercept } from '@/package/core/class/card';
import { Delta } from '@/package/core/class/delta';
import { Stack } from '@/package/core/class/stack';
import { activeStacks } from '../src/stack-tracker';

const pool = generateDeckPool(1);
/** 効果を持たない赤のユニット（コスト 3・BP 6000 と コスト 2・BP 5000） */
const DOZER = '1-0-009';
const CLAW = '1-1-002';
/** コスト 1 の赤のユニット */
const SWORD = '1-0-002';
/** 轟戦機ヴァルドライバー（起動：このユニット以外の自分のユニットを手札に戻し、CP+1・自身の基本BP+1000） */
const VALDRIVER = '2-2-024';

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
          hand: [...me.hand],
          trigger: [...me.trigger],
          field: [...me.field],
          oppField: [...me.opponent.field],
          cp: me.cp.current,
          life: me.life.current,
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
          me.life.current = saved.life;
        }
      }
      return greedy.decide(req);
    },
  };
  const deck = pool[0];
  if (!deck) throw new Error('deck pool is empty');
  await runGame([deck, deck], [probe, new GreedyAgent()]);
  if (!done) throw new Error('メインフェイズに入らなかった');
  if (failure) throw failure;
}

describe('パイロットの指定（ルーチン × デッキ）', () => {
  test('ルーチン名・-strict・@デッキを読み分ける', () => {
    expect(parsePilot('routine')).toMatchObject({ strict: false, deck: 'red' });
    expect(parsePilot('routine-strict')).toMatchObject({ strict: true, deck: 'red' });
    expect(parsePilot('routine-generic')).toMatchObject({ strict: false, deck: 'pool' });
    expect(parsePilot('routine-generic@green')).toMatchObject({ strict: false, deck: 'green' });
    expect(parsePilot('routine-generic@decks-2/赤単-strict')).toMatchObject({ strict: true, deck: 'decks-2/赤単' });
    expect(parsePilot('routine-generic-strict@blue')).toMatchObject({ strict: true, deck: 'blue' });
    expect(parsePilot('routine-generic@red')?.def.name).toBe('routine-generic');
    expect(parsePilot('unknown')).toBeUndefined();
  });

  test('デッキの指定：規定のデッキ・ワーカーのプール・プールの 1 つ', async () => {
    expect((await deckSource('red', pool))().name).toBe(NAMED_DECKS.red?.name ?? '');
    const fromPool = (await deckSource('pool', pool))();
    expect(pool).toContain(fromPool);
    const name = pool[1]?.name ?? '';
    expect((await deckSource(`pool/${name}`, pool))().name).toBe(name);
    await expect(deckSource('pool/存在しないデッキ', pool)).rejects.toThrow();
  });
});

describe('汎用ルーチン', () => {
  test('規定の 4 デッキと自動生成のデッキで、試合が最後まで進む', async () => {
    const decks = [...Object.values(NAMED_DECKS), ...pool.slice(0, 4)];
    for (const [i, deck] of decks.entries()) {
      const opp = pool[(i + 5) % pool.length];
      if (!opp) throw new Error('deck pool is empty');
      const agent = new GenericRoutineAgent(sampleGenericPersonality());
      const seats: [Agent, Agent] = i % 2 === 0 ? [agent, new GreedyAgent()] : [new GreedyAgent(), agent];
      const rec = await runGame(i % 2 === 0 ? [deck, opp] : [opp, deck], seats);
      expect(rec.error).toBeUndefined();
    }
  }, 120_000);

  test('手本として記録できる（汎用ルーチン同士）', async () => {
    const a0 = new RecordingAgent(new GenericRoutineAgent(sampleGenericPersonality()));
    const a1 = new RecordingAgent(new GenericRoutineAgent(sampleGenericPersonality()));
    const [d0, d1] = pool;
    if (!d0 || !d1) throw new Error('deck pool is empty');
    const rec = await runGame([d0, d1], [a0, a1]);
    expect(rec.error).toBeUndefined();
    for (const a of [a0, a1]) {
      expect(a.steps.length).toBeGreaterThan(10);
      expect(a.stats.skippedDiscard).toBe(0);
    }
  }, 60_000);
});

describe('ターン内の展開', () => {
  test('CP を使い切る組み合わせで出す（CP 5 でコスト 3 と 2）', async () => {
    await withBoard((_req, me) => {
      me.hand = [new Unit(me, DOZER), new Unit(me, CLAW)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 5;
      const plan = planGenericTurn(me, STRICT_GENERIC_PERSONALITY);
      expect(plan.moves.map(m => m.card.catalog.id).sort()).toEqual([DOZER, CLAW].sort());
    });
  });

  test('CP が 1 足りない時は、同色のユニットを軽減に置いて出す', async () => {
    await withBoard((_req, me) => {
      const a = new Unit(me, DOZER);
      const b = new Unit(me, DOZER);
      me.hand = [a, b];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 2;
      const first = planGenericTurn(me, STRICT_GENERIC_PERSONALITY).moves[0];
      expect(first?.kind).toBe('drive');
      expect(first?.spare).toBeDefined();
    });
  });

  test('コスト 1 のユニットを出すためには軽減を使わない', async () => {
    await withBoard((_req, me) => {
      me.hand = [new Unit(me, DOZER), new Unit(me, SWORD), new Unit(me, DOZER)];
      me.trigger = [];
      me.field = [new Unit(me, CLAW)];
      me.opponent.field = [];
      me.cp.current = 3;
      const moves = planGenericTurn(me, STRICT_GENERIC_PERSONALITY).moves;
      expect(moves.some(m => m.card.catalog.id === SWORD && m.spare)).toBe(false);
    });
  });

  test('場が 5 体なら出さない', async () => {
    await withBoard((_req, me) => {
      me.hand = [new Unit(me, CLAW)];
      me.trigger = [];
      me.field = Array.from({ length: 5 }, () => new Unit(me, CLAW));
      me.cp.current = 7;
      expect(planGenericTurn(me, STRICT_GENERIC_PERSONALITY).moves).toEqual([]);
    });
  });
});

describe('ブロック', () => {
  const blockReq = (req: DecisionRequest, mine: Unit, attacker: Unit): DecisionRequest => {
    const specs: CandidateSpec[] = [{ kind: 'pick', card: mine }, { kind: 'pass' }];
    return { ...req, ctx: 'block', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: { source: attacker, event: 'attack' } };
  };

  test('ライフに余裕がある時は、負けるブロックをしない', async () => {
    await withBoard(async (req, me) => {
      const mine = new Unit(me, CLAW);
      const attacker = new Unit(me.opponent, DOZER);
      me.field = [mine];
      me.opponent.field = [attacker];
      me.life.current = 8;
      const res = await new GenericRoutineAgent().decide(blockReq(req, mine, attacker));
      expect(res.index).toBe(1);
    });
  });

  test('勝てるブロックはする', async () => {
    await withBoard(async (req, me) => {
      const mine = new Unit(me, DOZER);
      const attacker = new Unit(me.opponent, CLAW);
      me.field = [mine];
      me.opponent.field = [attacker];
      me.life.current = 8;
      const res = await new GenericRoutineAgent().decide(blockReq(req, mine, attacker));
      expect(res.index).toBe(0);
    });
  });

  test('受けるとライフが尽きる時は、負けるブロックでも止める', async () => {
    await withBoard(async (req, me) => {
      const mine = new Unit(me, CLAW);
      const attacker = new Unit(me.opponent, DOZER);
      me.field = [mine];
      me.opponent.field = [attacker];
      me.life.current = 1;
      const res = await new GenericRoutineAgent().decide(blockReq(req, mine, attacker));
      expect(res.index).toBe(0);
    });
  });
});

describe('効果の対象', () => {
  test('代償として自分のユニットを手札に戻す時は、失っても痛くないユニットを選ぶ', async () => {
    await withBoard(async (req, me) => {
      const source = new Unit(me, VALDRIVER);
      const strong = new Unit(me, DOZER);
      strong.lv = 2;
      const cheap = new Unit(me, SWORD);
      me.field = [source, strong, cheap];
      const specs: CandidateSpec[] = [
        { kind: 'pick', card: strong },
        { kind: 'pick', card: cheap },
      ];
      const unitReq: DecisionRequest = { ...req, ctx: 'unit', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: { source, event: 'boot' } };
      const res = await new GenericRoutineAgent().decide(unitReq);
      expect(specs[res.index]?.card?.id).toBe(cheap.id);
    });
  });
});

describe('ジョーカー', () => {
  test('1 ターンに 1 回しか使えない（使った後は候補に出ない）', async () => {
    await withBoard((req, me) => {
      const savedGauge = me.joker.gauge;
      const savedJokers = me.joker.card;
      // インサイトストライフ（THE EMPRESS）：自分のユニットが場にいれば使える
      const empress = new Joker(me, 'インサイトストライフ');
      me.joker.card = [empress];
      me.joker.gauge = 100;
      me.field = [new Unit(me, DOZER)];
      me.cp.current = 7;
      const jokers = (): number => enumerateMainActions(req.core, me).filter(a => a.spec.kind === 'joker').length;
      try {
        expect(jokers()).toBeGreaterThan(0);
        req.core.histories.push({ card: empress, action: 'joker', generation: empress.generation });
        expect(jokers()).toBe(0);
      } finally {
        req.core.histories = req.core.histories.filter(h => h.action !== 'joker');
        me.joker.gauge = savedGauge;
        me.joker.card = savedJokers;
      }
    });
  });
});

describe('ゲーム1（Claude 対 汎用ルーチン）で見つけた問題', () => {
  /** 追い風（インターセプト：自分のユニットが出た時、CP+4） */
  const TAILWIND = '1-0-097';

  test('自分のターンで、増えた CP で出せるユニットが手札にあれば、CP を増やすインターセプトを使う', async () => {
    await withBoard(async (req, me) => {
      const card = new Intercept(me, TAILWIND);
      me.hand = [new Unit(me, DOZER)];
      me.field = [new Unit(me, SWORD)];
      me.cp.current = 1;
      const specs: CandidateSpec[] = [{ kind: 'pick', card }, { kind: 'pass' }];
      const ireq: DecisionRequest = { ...req, ctx: 'intercept', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: { event: 'drive' } };
      expect((await new GenericRoutineAgent().decide(ireq)).index).toBe(0);
      // 出せるユニットがなければ使わない
      me.hand = [];
      expect((await new GenericRoutineAgent().decide(ireq)).index).toBe(1);
    });
  });

  test('「ブロックされない」を与える効果は、すでに【次元干渉】を持つユニットに重ねない', async () => {
    await withBoard(async (req, me) => {
      const source = new Joker(me, 'ミラージュ・アウローラ');
      const strong = new Unit(me, DOZER);
      strong.lv = 3;
      strong.delta.push(new Delta({ type: 'keyword', name: '次元干渉', cost: 0 }));
      const plain = new Unit(me, CLAW);
      me.field = [strong, plain];
      const specs: CandidateSpec[] = [
        { kind: 'pick', card: strong },
        { kind: 'pick', card: plain },
      ];
      const unitReq: DecisionRequest = { ...req, ctx: 'unit', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: { source, event: 'joker' } };
      const res = await new GenericRoutineAgent().decide(unitReq);
      expect(specs[res.index]?.card?.id).toBe(plain.id);
    });
  });

  test('出てきたユニットを破壊するインターセプト（デストラクションスピア）は、価値の高いユニットにだけ使う', async () => {
    await withBoard(async (req, me) => {
      const SPEAR = '1-4-246';
      const card = new Intercept(me, SPEAR);
      const specs: CandidateSpec[] = [{ kind: 'pick', card }, { kind: 'pass' }];
      const ireq: DecisionRequest = { ...req, ctx: 'intercept', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: { event: 'drive' } };
      me.hand = [new Unit(me, SWORD)];
      const decideOn = async (entering: Unit): Promise<number> => {
        me.opponent.field = [entering];
        const stacks = activeStacks(req.core);
        const st = new Stack({ type: 'drive', source: me.opponent, target: entering, core: req.core });
        stacks.push(st);
        try {
          return (await new GenericRoutineAgent().decide(ireq)).index;
        } finally {
          stacks.splice(stacks.indexOf(st), 1);
        }
      };
      expect(activeStacks(req.core)).toBe(activeStacks(req.core));
      // コスト 3・BP 6000 には使う
      expect(await decideOn(new Unit(me.opponent, DOZER))).toBe(0);
      // コスト 1 には使わない（手札 1 枚とライフ 1 点を払う価値がない）
      expect(await decideOn(new Unit(me.opponent, SWORD))).toBe(1);
    });
  });

  /** クリムゾンドルクス（起動：自分のユニットに【スピードムーブ】と【防御禁止】。出た時は自分の昆虫を破壊する代償つき） */
  const DORCUS = '2-3-004';
  /** カブト姫（【攻撃禁止】） */
  const KABUTO = '2-3-101';

  test('【スピードムーブ】を与える起動は、行動制限でアタックできないユニットがいなければ使わない（【攻撃禁止】には与えない）', async () => {
    await withBoard(async (req, me) => {
      const dorcus = new Unit(me, DORCUS);
      dorcus.active = true;
      dorcus.delta = dorcus.delta.filter(d => !(d.effect.type === 'keyword' && d.effect.name === '行動制限'));
      const kabuto = new Unit(me, KABUTO);
      me.field = [dorcus, kabuto];
      me.opponent.field = [];
      const specs: CandidateSpec[] = [{ kind: 'boot', card: dorcus }, { kind: 'turnEnd' }];
      const mainReq: DecisionRequest = { ...req, ctx: 'main', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: {} };
      expect(specs[(await new GenericRoutineAgent().decide(mainReq)).index]?.kind).toBe('turnEnd');
    });
  });

  test('ライフが減ったら、アタックできない安いユニット（【攻撃禁止】）でチャンプブロックする', async () => {
    await withBoard(async (req, me) => {
      const kabuto = new Unit(me, KABUTO);
      // 【攻撃禁止】は場に出た時に付く（ここでは手で付ける）
      kabuto.delta.push(new Delta({ type: 'keyword', name: '攻撃禁止' }));
      const attacker = new Unit(me.opponent, DOZER);
      me.field = [kabuto];
      me.opponent.field = [attacker];
      const specs: CandidateSpec[] = [{ kind: 'pick', card: kabuto }, { kind: 'pass' }];
      const breq: DecisionRequest = { ...req, ctx: 'block', specs, n: specs.length, kinds: specs.map(s => s.kind), prompt: { source: attacker, event: 'attack' } };
      me.life.current = 5;
      expect((await new GenericRoutineAgent().decide(breq)).index).toBe(0);
      me.life.current = 8;
      expect((await new GenericRoutineAgent().decide(breq)).index).toBe(1);
    });
  });

  test('重い主力（冥王ハデス）を、軽いユニット（書神トト）を出すための軽減に使わない', async () => {
    await withBoard((_req, me) => {
      me.hand = [new Unit(me, '2-1-114'), new Evolve(me, '1-0-039')];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 1;
      const moves = planGenericTurn(me, STRICT_GENERIC_PERSONALITY).moves;
      expect(moves.some(m => m.spare?.catalog.id === '1-0-039')).toBe(false);
    });
  });
});
