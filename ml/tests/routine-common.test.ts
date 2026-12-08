/**
 * ルーチンのデッキに依らない判定（routine-common.ts）と、それを使った赤単・緑単の判断。
 * - 召喚に反応して引くトリガーを、ユニットを出す前にセットする
 * - トリガーで引く分が手札の上限を超えるなら、先に手札の空きを作る
 * - 効果ダメージが通らない相手・ウィルス（相手にとって不利なユニット）を対象に選ばない
 * - ブロッカーがいても削り切れるなら、BP の高い順にアタックする
 */
import '../src/env';
import { describe, expect, test } from 'bun:test';
import type { Player } from '@/package/core/class/Player';
import { Card, Evolve, Intercept, Trigger, Unit } from '@/package/core/class/card';
import { runGame } from '../src/game';
import { GreedyAgent, type Agent, type DecisionRequest, type DecisionResult } from '../src/agents';
import { generateDeckPool } from '../src/decks';
import { enumerateMainActions } from '../src/actions';
import type { CandidateSpec } from '../src/encode';
import {
  driveTriggerDraws,
  handOverflow,
  lethalAttacker,
  pickDamageTarget,
  pickOwnLoss,
  pickReduceTarget,
  pickRemovalTarget,
  selfDriveDraws,
} from '../src/routine-common';
import { RED, RED_MONO_DECK, RoutineAgent } from '../src/routine';
import { GREEN, GreenRoutineAgent, STRICT_GREEN_PERSONALITY } from '../src/routine-green';

const pool = generateDeckPool(1);
const VIRUS = '＜ウィルス・焔＞';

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
          deck: [...me.deck],
          trash: [...me.trash],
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
          me.deck = saved.deck;
          me.trash = saved.trash;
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

const TRIGGERS: string[] = [RED.visitor, RED.journey, RED.grimoire, GREEN.tetra];
const INTERCEPTS: string[] = [GREEN.leaf, GREEN.trick, GREEN.kamikaze, RED.sacrifice];
const make = (owner: Player, id: string, lv = 1): Card => {
  const c = TRIGGERS.includes(id) ? new Trigger(owner, id) : INTERCEPTS.includes(id) ? new Intercept(owner, id) : new Unit(owner, id);
  c.lv = lv;
  return c;
};
const unit = (owner: Player, id: string, lv = 1): Unit => {
  const u = new Unit(owner, id);
  u.lv = lv;
  return u;
};

function decideMain(agent: Agent, req: DecisionRequest, me: Player, discard = false): Promise<CandidateSpec | undefined> {
  const specs = enumerateMainActions(req.core, me, { discard }).map(a => a.spec);
  const r: DecisionRequest = { ...req, ctx: 'main', specs, n: specs.length, kinds: specs.map(s => s.kind) };
  return agent.decide(r).then(res => specs[res.index]);
}

describe('召喚に反応して引くカード（カードテキストから読む）', () => {
  test('トリガーは引く枚数を数え、インターセプト（使うかを選べる）は数えない', async () => {
    await withBoard((_req, me) => {
      expect(driveTriggerDraws(make(me, RED.visitor))).toBe(1);
      expect(driveTriggerDraws(make(me, RED.grimoire))).toBe(1);
      expect(driveTriggerDraws(make(me, RED.journey))).toBe(1);
      expect(driveTriggerDraws(make(me, GREEN.tetra))).toBe(2);
      expect(driveTriggerDraws(make(me, GREEN.leaf))).toBe(0);
      expect(driveTriggerDraws(make(me, RED.wiener))).toBe(0);
      expect(selfDriveDraws(make(me, RED.wiener))).toBe(1);
      expect(selfDriveDraws(make(me, RED.kabuto))).toBe(0);
    });
  });

  test('手札 7 枚でウィンナーを出すと、来訪者の分と合わせて 1 枚引けない', async () => {
    await withBoard((_req, me) => {
      const wiener = make(me, RED.wiener);
      me.hand = [wiener, ...Array.from({ length: 6 }, () => make(me, RED.flamey))];
      me.trigger = [make(me, RED.visitor)];
      expect(handOverflow(me, wiener, 1)).toBe(1);
      me.hand = me.hand.slice(0, 6);
      expect(handOverflow(me, wiener, 1)).toBe(0);
    });
  });
});

describe('効果の対象（ダメージが通らない相手・ウィルスを選ばない）', () => {
  test('相手の場のウィルスは、倒せる中で一番 BP が高くても選ばない', async () => {
    await withBoard((_req, me) => {
      const virus = unit(me.opponent, VIRUS);
      const knight = unit(me.opponent, GREEN.knight);
      expect(pickDamageTarget([virus, knight], 6000)?.id).toBe(knight.id);
      expect(pickReduceTarget([virus, knight], 6000)?.id).toBe(knight.id);
      expect(pickRemovalTarget([virus, knight])?.id).toBe(knight.id);
    });
  });

  test('ジャンヌダルク（効果ダメージを吸収）にはダメージを当てず、基本 BP を下げる効果なら選ぶ', async () => {
    await withBoard((_req, me) => {
      const jeanne = unit(me.opponent, GREEN.jeanne);
      const knight = unit(me.opponent, GREEN.knight);
      expect(pickDamageTarget([jeanne, knight], 5000)?.id).toBe(knight.id);
      expect(pickReduceTarget([jeanne, knight], 5000)?.id).toBe(jeanne.id);
    });
  });

  test('相手の効果で自分のユニットを選ばされる時は、自分の場のウィルスから', async () => {
    await withBoard((_req, me) => {
      const virus = unit(me, VIRUS);
      const knight = unit(me, GREEN.knight);
      expect(pickOwnLoss([knight, virus])?.id).toBe(virus.id);
    });
  });

  test('赤単のリリスの 3000 ダメージは、ウィルスではなく相手のユニットに当てる', async () => {
    await withBoard(async (req, me) => {
      const lilith = new Evolve(me, RED.lilith);
      me.field = [lilith];
      const virus = unit(me.opponent, VIRUS);
      const knight = unit(me.opponent, GREEN.knight);
      me.opponent.field = [virus, knight];
      const specs: CandidateSpec[] = [virus, knight].map(u => ({ kind: 'pick', card: u }));
      const r: DecisionRequest = {
        ...req,
        ctx: 'unit',
        specs,
        n: specs.length,
        kinds: specs.map(s => s.kind),
        prompt: { ...req.prompt, source: lilith },
      };
      const res = await new RoutineAgent().decide(r);
      expect(specs[res.index]?.card?.id).toBe(knight.id);
    });
  });
});

describe('メインフェイズ（赤単に共通の判断を入れたもの）', () => {
  test('ユニットを出す前に、召喚で引くトリガー（愛しき来訪者）をセットする', async () => {
    await withBoard(async (req, me) => {
      me.hand = [make(me, RED.kabuto), make(me, RED.visitor)];
      me.trigger = [];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 3;
      const spec = await decideMain(new RoutineAgent(), req, me, true);
      expect(spec?.kind).toBe('triggerSet');
      expect(spec?.card?.catalog.id).toBe(RED.visitor);
    });
  });

  test('引く分が手札の上限を超えるなら、要らない赤ユニットを軽減に置いて空きを作る', async () => {
    await withBoard(async (req, me) => {
      // 手札 7 枚：ウィンナー（自身で 1 枚引く）・フレイミー 2 枚ほか。ゾーンに来訪者（1 枚引く）。
      // フェリアがいるのでフレイミーは重ねない（コンボの 1 点）。どれを出しても 1 枚以上引けなくなる
      me.hand = [RED.wiener, RED.flamey, RED.flamey, RED.astaroth, RED.asmodeus, RED.kali, RED.feria].map(id =>
        make(me, id)
      );
      me.trigger = [make(me, RED.visitor)];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 1;
      const spec = await decideMain(new RoutineAgent(), req, me, true);
      expect(['triggerSet', 'discard']).toContain(spec?.kind ?? '');
      expect(spec?.card?.catalog.id).toBe(RED.flamey);
    });
  });

  test('相手のブロッカーがいても、勝てるブロックだけでは止めきれないなら BP の高い順にアタックする', async () => {
    await withBoard((_req, me) => {
      const big = unit(me, RED.flamey);
      const small = unit(me, RED.wiener);
      for (const u of [big, small]) u.active = true;
      me.field = [small, big];
      // 相手は 1000 のブロッカー 1 体、ライフ 1：5000 のアタックは負けるブロックで受けるしかなく、次の 1000 が通る
      const knight = unit(me.opponent, GREEN.knight);
      knight.active = true;
      me.opponent.field = [knight];
      me.opponent.life.current = 1;
      expect(lethalAttacker(me)?.id).toBe(big.id);
      // 相手のブロッカーが 6000 なら、5000 も 1000 も止められる
      const wall = unit(me.opponent, GREEN.beetle);
      wall.bp = 6000;
      wall.active = true;
      me.opponent.field = [wall];
      expect(lethalAttacker(me)).toBeUndefined();
    });
  });
});

describe('メインフェイズ（緑単）', () => {
  test('手札が一杯でテトラが 2 枚引けない時は、テトラを置かずに捨てる用のカードで空きを作る', async () => {
    await withBoard(async (req, me) => {
      // 手札 7 枚：ドーバー（1 枚引く）・テトラなど。ゾーンにテトラ
      me.hand = [GREEN.dover, GREEN.tetra, GREEN.knight, GREEN.beetle, GREEN.proud, GREEN.gilgamesh, GREEN.percival].map(id =>
        make(me, id)
      );
      me.trigger = [make(me, GREEN.tetra)];
      me.field = [];
      me.opponent.field = [];
      me.cp.current = 2;
      me.deck = [make(me, GREEN.atum), make(me, GREEN.kaguya), ...me.deck.slice(0, 10)];
      const agent = new GreenRoutineAgent(STRICT_GREEN_PERSONALITY);
      const spec = await decideMain(agent, req, me);
      // テトラ（2 枚目）を置くと、ドーバーで 1 枚・テトラ 2 枚で 4 枚引くので溢れる
      expect(spec?.card?.catalog.id).not.toBe(GREEN.tetra);
    });
  });
});
