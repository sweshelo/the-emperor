/**
 * 規定のデッキ（赤単：ラー焼き＋フェリアコンボ）を、規定のルーチンで回すルール型エージェント。
 * 回し方は ml/docs/red-mono-routine.md のフローチャートに従う。
 *
 * ML の学習相手として、greedy より強く、試合ごとに少し違う動きをする相手を作るのが目的。
 * noise を有効にすると、試合ごとに「性格」（調整値）を抽選する。
 */
import type { Player } from '@/package/core/class/Player';
import { Card, Evolve, Unit } from '@/package/core/class/card';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { CandidateSpec } from './encode';
import type { DeckList } from './decks';
import {
  MAX_FIELD,
  MAX_TRIGGER,
  attackKeepsSafe,
  attackThreats,
  canAttackNow,
  canBlock,
  chooseBlock,
  counterHp,
  idOf,
  isUnitCard,
  pickDamageTarget,
  simulateAttacks,
  toBattle,
  units,
  type BattleUnit,
} from './routine-common';

export { evaluateBlock, simulateAttacks, type BattleUnit } from './routine-common';

/** カードID */
export const RED = {
  feria: '1-2-011', // 献身のフェリア
  flamey: '1-4-103', // 火精フレイミー
  astaroth: '1-4-208', // 魔軍総帥アスタロト
  heatDragon: '2-0-001', // ヒートドラゴン
  lilith: '2-0-306', // 夜魔女王リリス（進化）
  ra: '2-1-005', // 太陽神ラー（進化）
  kabuto: '2-3-101', // カブト姫
  asmodeus: '2-3-107', // 絶魔王アスモデウス
  kali: '2-3-206', // 爆裂女神カーリー
  wiener: 'SP-001', // デビルウィンナー
  sacrifice: '1-2-068', // 人身御供
  visitor: '2-0-045', // 愛しき来訪者
  journey: '2-3-027', // ノンストップジャーニー
  grimoire: 'SP-021', // 紅蓮の魔導書
  tower: '奥義・タワーエグゼクト',
  twinkle: 'ティンクル×リンク',
} as const;

/** 規定のデッキ（ユーザー指定のリスト） */
export const RED_MONO_DECK: DeckList = {
  name: '赤単ラー',
  cards: [
    '1-2-011', '1-2-011', '1-2-011', '1-4-103', '1-4-103', '1-4-103', '1-4-208', '1-4-208', '1-4-208',
    '2-0-001', '2-0-001', '2-0-001', '2-0-306', '2-0-306', '2-0-306', '2-1-005', '2-1-005', '2-1-005',
    '2-3-101', '2-3-101', '2-3-101', '2-3-107', '2-3-107', '2-3-107', '2-3-206', '2-3-206', '2-3-206',
    'SP-001', 'SP-001', 'SP-001', '1-2-068', '2-0-045', '2-0-045', '2-0-045', '2-3-027', '2-3-027',
    '2-3-027', 'SP-021', 'SP-021', 'SP-021',
  ],
  jokers: [RED.tower, RED.twinkle],
};

/** 試合ごとに抽選する調整値 */
export interface RoutinePersonality {
  /** 負ける可能性のあるアタックをする確率 */
  riskyAttack: number;
  /** 焼いても倒せない時にラーを温存する確率 */
  raConserve: number;
  /** リーサルでなくても、この点数以上取れるならコンボを実行する */
  comboMinDamage: number;
  /** 人身御供の後、相手の次のアタックで受けてよいダメージ（ライフ許容度） */
  sacrificeMaxDamage: number;
  /** アスモデウスの火力を上げるために捨ててよい手札の枚数 */
  asmoMaxDiscards: number;
}

export const STRICT_PERSONALITY: RoutinePersonality = {
  riskyAttack: 0,
  raConserve: 0.8,
  comboMinDamage: 4,
  sacrificeMaxDamage: 2,
  asmoMaxDiscards: 4,
};

export function samplePersonality(rng: () => number = Math.random): RoutinePersonality {
  return {
    riskyAttack: 0.05 + rng() * 0.3,
    raConserve: rng() * 0.6,
    comboMinDamage: 4 + Math.floor(rng() * 4),
    sacrificeMaxDamage: rng() < 0.5 ? 1 : 2,
    asmoMaxDiscards: 2 + Math.floor(rng() * 4),
  };
}

export interface RoutineStats {
  games: number;
  combos: number;
  lilith: number;
  ra: number;
  tower: number;
  sacrifice: number;
  asmodeus: number;
  discard: number;
  withdraw: number;
  override: number;
}

export const emptyRoutineStats = (): RoutineStats => ({
  games: 0,
  combos: 0,
  lilith: 0,
  ra: 0,
  tower: 0,
  sacrifice: 0,
  asmodeus: 0,
  discard: 0,
  withdraw: 0,
  override: 0,
});

const isRed = (c: Card): boolean => c.catalog.color === 1;
const PROBLEM_KEYWORDS = ['秩序の盾', '王の治癒力', '不滅'] as const;
const isProblem = (u: Unit): boolean =>
  !u.hasKeyword('加護') && (PROBLEM_KEYWORDS.some(k => u.hasKeyword(k)) || u.catalog.name.includes('ジャンヌダルク'));

/** 効果ダメージを受けず、その分 BP が上がるユニット（戦女神ジャンヌダルク。【沈黙】中は除く）。焼くと強くなるので狙わない */
export const absorbsDamage = (u: Unit): boolean =>
  !u.hasKeyword('沈黙') && u.catalog.ability.includes('効果によるダメージを受けず');

/**
 * 自分の効果ダメージ dmg が効かない相手（エンジンの damage.ts と同じ判定）。
 * 【不滅】、【秩序の盾】（相手の効果ダメージ）、【王の治癒力】（BP がダメージより大きい）、ジャンヌダルク（吸収）
 */
export const ignoresDamage = (u: Unit, dmg: number): boolean =>
  u.hasKeyword('不滅') ||
  u.hasKeyword('秩序の盾') ||
  (u.hasKeyword('王の治癒力') && u.currentBP > dmg) ||
  absorbsDamage(u);

/** 効果ダメージの対象候補（効かない相手を除く。それしかいなければ、吸収して強くなる相手だけは避ける） */
const damageTargets = (targets: Unit[], dmg: number): Unit[] => {
  const ok = targets.filter(u => !ignoresDamage(u, dmg));
  if (ok.length) return ok;
  const harmless = targets.filter(u => !absorbsDamage(u));
  return harmless.length ? harmless : targets;
};

/** 進化元としての優先度（大きいほど先に使う）。進化ユニットの上には重ねない */
function baseScore(u: Unit): number {
  if (u instanceof Evolve) return -1;
  const id = idOf(u);
  const active = u.active ? 0.5 : 0;
  if (id === RED.kabuto) return (u.isCopy ? 6 : 5) + active;
  if (id === RED.wiener) return 4 + active;
  if (id === RED.heatDragon) return 3 + active;
  if (id === RED.flamey) return 2 + active;
  if (id === RED.feria) return 0.2;
  if (id === RED.kali || id === RED.astaroth || id === RED.asmodeus) return -1;
  return 1 + active;
}

type ComboKind = 'kali' | 'feria3';

/** 1 ターンの中で順に実行する行動（行動指針ブロック） */
interface PlanStep {
  kind: 'triggerSet' | 'drive' | 'evolve';
  /** 手札のカードのインスタンス ID */
  cardId: string;
}

export class RoutineAgent implements Agent {
  readonly name = 'routine';
  readonly record = false;
  readonly wantsDiscard = true;
  readonly stats: RoutineStats = emptyRoutineStats();
  private readonly personality: RoutinePersonality;
  /** コンボ中の試合とターン（`${gameId}:${turn}`） */
  private comboKey = '';
  /** 実行中のコンボ：カーリーでフェリアを Lv3 にする／Lv3 のフェリアを最後に出す */
  private comboKind: ComboKind = 'kali';
  /** 人身御供の準備をしているターン（`${gameId}:${turn}`） */
  private sacrificeKey = '';
  /** 人身御供を発動する予定の試合（相手ターン開始時に使う） */
  private sacrificeArmed = '';
  /** アスモデウスで焼き払うと決めたターン */
  private asmoKey = '';
  /** このターンに順に実行する行動（行動指針ブロック） */
  private plan: { key: string; steps: PlanStep[] } = { key: '', steps: [] };
  private lastGame = '';

  constructor(
    personality: RoutinePersonality = STRICT_PERSONALITY,
    private readonly rng: () => number = Math.random
  ) {
    this.personality = personality;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.gameId !== this.lastGame) {
      this.lastGame = req.gameId;
      this.stats.games++;
    }
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return { index: 0 };
    const index = this.choose(req, me);
    return { index: index >= 0 && index < req.n ? index : this.fallback(req) };
  }

  private fallback(req: DecisionRequest): number {
    const i = req.specs.findIndex(s => s.kind === 'turnEnd' || s.kind === 'pass' || s.kind === 'mulliganKeep');
    return i >= 0 ? i : 0;
  }

  private choose(req: DecisionRequest, me: Player): number {
    switch (req.ctx) {
      case 'mulligan':
        return this.mulligan(req, me);
      case 'main':
        return this.main(req, me);
      case 'block':
        return this.block(req, me);
      case 'intercept':
        return this.intercept(req, me);
      case 'unit':
        return this.pickUnit(req, me);
      default: {
        // カード・選択肢の選択は、パス以外からランダム
        const idx = req.specs.flatMap((s, i) => (s.kind === 'pass' ? [] : [i]));
        return idx[Math.floor(this.rng() * idx.length)] ?? 0;
      }
    }
  }

  // ---------------- マリガン ----------------

  private mulligan(req: DecisionRequest, me: Player): number {
    const keep = req.specs.findIndex(s => s.kind === 'mulliganKeep');
    const retry = req.specs.findIndex(s => s.kind === 'mulliganRetry');
    if (retry < 0) return keep;
    const hand = me.hand.map(idOf);
    const has = (id: string): boolean => hand.includes(id);
    const first = req.core.players[req.core.firstPlayerIndex]?.id === me.id;
    const redUnits = me.hand.filter(c => isRed(c) && isUnitCard(c)).length;
    const oneCost = has(RED.kabuto) || has(RED.wiener);
    let ok: boolean;
    if (first) ok = (has(RED.kabuto) && has(RED.lilith)) || has(RED.heatDragon);
    else ok = (oneCost && has(RED.lilith)) || (has(RED.heatDragon) && redUnits >= 3) || (has(RED.lilith) && redUnits >= 3);
    return ok ? keep : retry;
  }

  // ---------------- メインフェイズ ----------------

  private main(req: DecisionRequest, me: Player): number {
    const { specs, core } = req;
    const opp = me.opponent;
    const hand = me.hand;
    const field = units(me.field);
    const oppField = units(opp.field);
    const oppBlockers = oppField.filter(canBlock);
    const cp = me.cp.current;
    const mitigations = me.trigger.filter(c => isRed(c) && isUnitCard(c)).length;
    const triggerFree = MAX_TRIGGER - me.trigger.length;
    const inHand = (id: string): boolean => hand.some(c => idOf(c) === id);
    const onField = (id: string): Unit | undefined => field.find(u => idOf(u) === id);

    const find = (kind: CandidateSpec['kind'], pred: (s: CandidateSpec) => boolean = () => true): number =>
      specs.findIndex(s => s.kind === kind && pred(s));
    const driveOf = (id: string): number => find('drive', s => idOf(s.card) === id);
    const bestEvolve = (id: string): number => {
      let best = -1;
      let bestScore = -Infinity;
      specs.forEach((s, i) => {
        if (s.kind !== 'evolve' || idOf(s.card) !== id || !(s.card2 instanceof Unit)) return;
        const sc = baseScore(s.card2);
        if (sc > bestScore) {
          bestScore = sc;
          best = i;
        }
      });
      return bestScore >= 0 ? best : -1;
    };
    const attackOf = (u: Unit | undefined): number => (u ? find('attack', s => s.card?.id === u.id) : -1);

    const key = `${req.gameId}:${core.turn}`;
    // ①° オーバーライド（CP 不要で Lv+1 と 1 枚ドロー。重ねた 1 枚は捨札に行き、アスモデウスの火力になる）
    if (this.comboKey !== key) {
      const ov = this.overrideStep(req, me);
      if (ov >= 0) {
        this.stats.override++;
        return ov;
      }
    }

    // ① キルコンボ（実行中ならその続き）
    if (this.comboKey !== key) {
      const kind = this.comboReady(me, oppBlockers);
      if (kind) {
        this.comboKey = key;
        this.comboKind = kind;
        this.stats.combos++;
      }
    }
    if (this.comboKey === key) {
      const i = this.comboStep(req, me);
      if (i >= 0) return i;
    }

    // ①' アスモデウスで相手の場を焼き払う（必要なら手札を捨てて火力を上げる）
    const committed = this.asmoKey === key;
    const plan = this.asmoPlan(me, committed);
    if (plan) {
      if (!committed) {
        this.asmoKey = key;
        this.stats.asmodeus++;
      }
      const i = this.asmoStep(req, me, plan);
      if (i >= 0) return i;
    }

    // ①'' 人身御供の準備（1 体だけ残して撤退し、1CP 残してターンを終える）
    if (this.sacrificeKey === key || this.sacrificeReady(me)) {
      this.sacrificeKey = key;
      const i = this.sacrificeStep(req, me);
      if (i >= 0) return i;
      this.sacrificeKey = '';
    }

    // ①''' 行動指針ブロック：軽減を使ってリリスを出す手順を立て、順に実行する
    if (this.plan.key !== key && !onField(RED.lilith)) {
      const steps = this.planLilith(me);
      if (steps) this.plan = { key, steps };
    }
    if (this.plan.key === key) {
      const i = this.planStep(req);
      if (i >= 0) return i;
    }

    // ② 進化元が足りない：カブト姫（なければ安いユニット）
    const hasEvolveCard = inHand(RED.lilith) || inHand(RED.ra);
    const hasBase = field.some(u => baseScore(u) >= 0);
    if (hasEvolveCard && !hasBase && field.length < MAX_FIELD) {
      const feriaCount = hand.filter(c => idOf(c) === RED.feria).length;
      const fallback: string[] = [RED.kabuto, RED.wiener, RED.heatDragon, RED.flamey];
      // コンボに要らないフェリア（2 枚目以降、またはカーリーが無い時）も進化元にする
      if (feriaCount >= 2 || !inHand(RED.kali)) fallback.push(RED.feria);
      for (const id of fallback) {
        const i = driveOf(id);
        if (i >= 0) return i;
      }
    }

    // ③ リリス（トリガーゾーンの空きが 2 枠以上）
    const lilithEvolve = bestEvolve(RED.lilith);
    if (lilithEvolve >= 0 && !onField(RED.lilith)) {
      // 軽減に使うカードは召喚と同時にトリガーゾーンから出るので、空きに数える
      if (triggerFree + (mitigations > 0 ? 1 : 0) >= 2) {
        this.stats.lilith++;
        return lilithEvolve;
      }
      const kabuto = driveOf(RED.kabuto);
      if (mitigations > 0 && kabuto >= 0) return kabuto;
    }

    // 軽減を作る：リリスを出したいのに CP が足りない時、赤ユニットをトリガーゾーンへ
    if (inHand(RED.lilith) && lilithEvolve < 0 && !onField(RED.lilith) && triggerFree > 2) {
      const lilithCost = 4 - (mitigations > 0 ? 1 : 0);
      const baseCost = hasBase ? 0 : 1;
      if (lilithCost + baseCost > cp && mitigations < 2 && cp >= 2) {
        const i = this.setMitigation(req, me);
        if (i >= 0) return i;
      }
    }

    // ③' アスタロト：BP 7000 以上の壁、または効果ダメージを吸収するユニット（ジャンヌダルク）がいる時は、
    // 先に出して【防御禁止】を与える（ジャンヌは BP 7000 以上になりやすい）
    const bigWall = oppBlockers.some(u => u.currentBP >= 7000) || oppField.some(absorbsDamage);
    if (bigWall && !onField(RED.astaroth) && field.length < MAX_FIELD) {
      const i = driveOf(RED.astaroth);
      if (i >= 0) return i;
    }

    // ④ ラー（倒せる対象がいる時。いなければ一定確率で温存）
    const raEvolve = bestEvolve(RED.ra);
    // 相手が全員ジャンヌダルク（吸収）なら、ラーのダメージで強くするだけなので出さない
    if (raEvolve >= 0 && oppField.length > 0 && !oppField.every(absorbsDamage)) {
      const target = this.raTarget(me, oppField);
      // 反撃でライフが危ない時は、温存せずにアタッカーを減らす
      const danger = counterHp(me, new Set()) <= 2;
      if (target.killable || danger || this.rng() >= this.personality.raConserve) {
        this.stats.ra++;
        return raEvolve;
      }
    }

    // ⑤ カーリーの起動
    const boot = find('boot', s => idOf(s.card) === RED.kali);
    if (boot >= 0) return boot;

    // ⑥ リリスのアタック（3000 ダメージで焼き残しを処理）
    const lilith = field.find(u => idOf(u) === RED.lilith && canAttackNow(u));
    if (lilith) {
      const i = attackOf(lilith);
      if (i >= 0 && this.attackIsSafe(lilith, oppBlockers, 3000) && attackKeepsSafe(me, lilith)) return i;
    }

    // ⑦ 突破・除去
    const ourBest = Math.max(0, ...field.filter(canAttackNow).map(u => u.currentBP));
    const walls = oppBlockers.filter(u => u.currentBP >= Math.max(ourBest, 5000));
    // タワーエグゼクト：【加護】の壁、または相手の場が大きい時。戻した後にフェリアコンボ（4CP）を打てる CP を残す
    const tower = find('joker', s => s.card?.catalog.id === RED.tower);
    if (tower >= 0 && cp - 3 >= 4) {
      const blessedWall = walls.some(u => u.hasKeyword('加護') && !u.hasKeyword('固着'));
      const oppBig = oppField.length >= 4 && oppField.length > field.length + 1;
      if (blessedWall || oppBig) {
        this.stats.tower++;
        return tower;
      }
    }
    // アスタロト：壁を BP 7000 以上にして【防御禁止】
    if (walls.length > 0 && !onField(RED.astaroth)) {
      const i = driveOf(RED.astaroth);
      if (i >= 0) return i;
    }

    // ⑨ 安いユニットを並べる（フェリア・カーリーはコンボ用に温存）
    if (field.length < MAX_FIELD) {
      for (const id of [RED.heatDragon, RED.kabuto, RED.wiener, RED.flamey]) {
        const i = driveOf(id);
        if (i >= 0) return i;
      }
      // 2 枚目以降のフェリアはアタッカーとして出す
      if (hand.filter(c => idOf(c) === RED.feria).length >= 2) {
        const i = driveOf(RED.feria);
        if (i >= 0) return i;
      }
      // カーリーが 2 枚以上ある、またはアタック済みのリリスをオーバークロックさせられる時は出す
      // カーリーはコンボ用に温存する。ただし、2 枚以上ある・アタック済みのリリスをオーバークロックできる・
      // フェリアが手札にも場（Lv1）にも無くてコンボが組めない時は、アタッカーとして出す
      const kaliCount = hand.filter(c => idOf(c) === RED.kali).length;
      const spentLilith = field.some(u => idOf(u) === RED.lilith && u.lv < 3 && !u.active);
      const feriaReady = inHand(RED.feria) || field.some(u => idOf(u) === RED.feria && u.lv < 3);
      const kali = driveOf(RED.kali);
      if (kali >= 0 && (kaliCount >= 2 || spentLilith || !feriaReady)) return kali;
      const astaroth = driveOf(RED.astaroth);
      if (astaroth >= 0) return astaroth;
      // 1CP 足りない大型（アスタロト）は、軽減を置いて出す
      const astarothCard = hand.find(c => idOf(c) === RED.astaroth);
      if (astarothCard && mitigations === 0 && triggerFree > 0 && astarothCard.catalog.cost - 1 === cp) {
        const i = this.setMitigation(req, me, astarothCard);
        if (i >= 0) return i;
      }
    }

    // ⑨' 場が空のままターンを終えない：温存しているカード（コンボ用のカーリー等）でも、BP の一番大きいユニットを出す
    if (field.length === 0) {
      let best = -1;
      let bestBP = -1;
      specs.forEach((s, i) => {
        if (s.kind !== 'drive' || !(s.card instanceof Unit) || idOf(s.card) === RED.feria) return;
        const bp = s.card.catalog.bp?.[Math.min(Math.max(s.card.lv, 1), 3) - 1] ?? 0;
        if (bp > bestBP) {
          bestBP = bp;
          best = i;
        }
      });
      if (best >= 0) return best;
    }

    // ⑩ ティンクル×リンク（手札 2 枚以下）
    const twinkle = find('joker', s => s.card?.catalog.id === RED.twinkle);
    if (twinkle >= 0 && hand.length <= 2) return twinkle;

    // ⑪ アタック（負けないアタックだけ）。フェリアもアタックしてよい（Lv1 のまま場に残れば、次のターンのコンボの起点になる）
    for (const u of field.filter(canAttackNow).sort((a, b) => b.currentBP - a.currentBP)) {
      const i = attackOf(u);
      if (i < 0) continue;
      const dmg = idOf(u) === RED.lilith ? 3000 : 0;
      if (this.attackIsSafe(u, oppBlockers, dmg) && attackKeepsSafe(me, u)) return i;
    }

    // ⑫ トリガーゾーン
    const reserve = inHand(RED.lilith) && !onField(RED.lilith) ? 2 : 0;
    if (triggerFree > reserve) {
      for (const id of [RED.visitor, RED.grimoire, RED.journey]) {
        const i = find('triggerSet', s => idOf(s.card) === id);
        if (i >= 0) return i;
      }
      if (mitigations === 0 && triggerFree > reserve + 1) {
        const i = this.setMitigation(req, me);
        if (i >= 0) return i;
      }
    }

    return find('turnEnd');
  }

  /**
   * 重ねてよい同名カード。フェリアは重ねてよい（Lv2 はカーリーの +2 で Lv3 になり、1 回目のアタックが 3000 になる。
   * Lv3 は最後に出すだけで OC し、先に並べたユニットに【スピードムーブ】を与える）。
   * フェリアがいる時は、コンボで 1 点になる安いユニット（ウィンナー・ヒートドラゴン・フレイミー）は重ねない。
   * デッキが 0 枚の時は引くと捨札が消える（アスモデウスの火力がなくなる）ので重ねない
   */
  private overrideStep(req: DecisionRequest, me: Player): number {
    if (me.deck.length === 0) return -1;
    const count = (id: string): number => me.hand.filter(c => idOf(c) === id).length;
    const comboPieces = count(RED.feria) > 0 || units(me.field).some(u => idOf(u) === RED.feria && u.lv < 3);
    const bodies: string[] = [RED.wiener, RED.heatDragon, RED.flamey];
    return req.specs.findIndex(s => {
      if (s.kind !== 'override' || !s.card) return false;
      const id = idOf(s.card);
      if (comboPieces && bodies.includes(id)) return false;
      return true;
    });
  }

  /** トリガーゾーンに軽減として置く赤ユニット（今すぐ使わないもの） */
  private setMitigation(req: DecisionRequest, me: Player, exclude?: Card): number {
    const counts = new Map<string, number>();
    for (const c of me.hand) if (c.id !== exclude?.id) counts.set(idOf(c), (counts.get(idOf(c)) ?? 0) + 1);
    const order: string[] = [];
    // アスモデウスはフィニッシャーなので、2 枚以上ある時だけ軽減に回す
    order.push(RED.flamey);
    if ((counts.get(RED.asmodeus) ?? 0) >= 2) order.push(RED.asmodeus);
    // アスタロトは BP 7000 以上（ジャンヌダルク等）の壁への回答なので、2 枚以上ある時だけ
    if ((counts.get(RED.astaroth) ?? 0) >= 2) order.push(RED.astaroth);
    if ((counts.get(RED.kali) ?? 0) >= 2) order.push(RED.kali);
    if ((counts.get(RED.heatDragon) ?? 0) >= 2) order.push(RED.heatDragon);
    if ((counts.get(RED.wiener) ?? 0) >= 2) order.push(RED.wiener);
    if ((counts.get(RED.kabuto) ?? 0) >= 2) order.push(RED.kabuto);
    if ((counts.get(RED.ra) ?? 0) >= 2) order.push(RED.ra);
    for (const id of order) {
      const i = req.specs.findIndex(s => s.kind === 'triggerSet' && idOf(s.card) === id && s.card?.id !== exclude?.id);
      if (i >= 0) return i;
    }
    return -1;
  }

  /** 倒せるかどうかの見込み（§4） */
  private raTarget(me: Player, oppField: Unit[]): { target?: Unit; killable: boolean } {
    const base = oppField.length * 2000;
    const lilithReady = units(me.field).some(u => idOf(u) === RED.lilith && canAttackNow(u));
    const follow = lilithReady || me.hand.some(c => idOf(c) === RED.lilith) ? 3000 : 0;
    const kali =
      units(me.field).some(u => idOf(u) === RED.kali && !u.isBooted) ||
      (me.hand.some(c => idOf(c) === RED.kali) && me.cp.current >= 4);
    const cands = oppField.filter(u => !u.hasKeyword('加護') && !ignoresDamage(u, base));
    const by = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
    const direct = cands.filter(u => u.currentBP <= base).sort(by)[0];
    if (direct) return { target: direct, killable: true };
    const withFollow = cands.filter(u => u.currentBP <= base + follow).sort(by)[0];
    if (withFollow) return { target: withFollow, killable: true };
    const top = cands.sort(by)[0];
    if (top && kali) return { target: top, killable: true };
    return { target: cands.sort((a, b) => a.currentBP - b.currentBP)[0], killable: false };
  }

  /** ブロックされても負けないアタックか。dmg はアタック時に相手 1 体へ与えるダメージ */
  private attackIsSafe(attacker: Unit, blockers: Unit[], dmg: number): boolean {
    if (dmg > 0) {
      // アタック時のダメージ（リリスの 3000）は必ず誰かに当たる。当てられる相手がジャンヌダルク（吸収）しかいないと、
      // その BP が上がってブロックで負ける
      const pool = damageTargets(units(attacker.owner.opponent.field), dmg);
      if (pool.length > 0 && pool.every(absorbsDamage)) {
        const grown = blockers.some(b => b.currentBP + (pool.some(p => p.id === b.id) ? dmg : 0) >= attacker.currentBP);
        return !grown || this.rng() < this.personality.riskyAttack;
      }
    }
    // アタック時のダメージ（リリスの 3000）が一番の脅威に効かないなら、削れる前提にしない
    const top = blockers.filter(b => b.currentBP >= attacker.currentBP).sort((a, b) => b.currentBP - a.currentBP)[0];
    const effective = top && ignoresDamage(top, dmg) ? 0 : dmg;
    if (attackThreats(attacker, blockers, effective).length === 0) return true;
    return this.rng() < this.personality.riskyAttack;
  }

  // ---------------- 人身御供 ----------------

  /**
   * 人身御供を使うべきか。
   * - 人身御供でしか倒せない相手（【秩序の盾】【王の治癒力】【不滅】、ジャンヌダルク）がいて、消滅させられる
   * - 自分の場が全て消えるので、次の相手のアタックで受けるダメージがライフ許容度以下、かつライフ未満
   * - 発動の 1CP と、残す 1 体を用意できる
   */
  private sacrificeReady(me: Player): boolean {
    const inTrigger = me.trigger.find(c => idOf(c) === RED.sacrifice);
    const inHand = me.hand.find(c => idOf(c) === RED.sacrifice);
    const card = inTrigger ?? inHand;
    if (!card) return false;
    if (!inTrigger && me.trigger.length >= MAX_TRIGGER) return false;

    const oppField = units(me.opponent.field);
    const removable = (u: Unit): boolean => !u.hasKeyword('加護') && !u.hasKeyword('消滅効果耐性');
    const targets = oppField.filter(u => isProblem(u) && removable(u));
    if (targets.length === 0) return false;

    // 相手の次のターンにアタックできるユニット（【攻撃禁止】【呪縛】・ウィルスは除く）
    const canAttackNext = (u: Unit): boolean =>
      !u.hasKeyword('攻撃禁止') && !u.hasKeyword('呪縛') && !(u.catalog.species?.includes('ウィルス') ?? false);
    const slots = card.lv >= 3 ? 3 : 2;
    const rest = oppField
      .filter(u => !targets.includes(u) && removable(u) && canAttackNext(u))
      .sort((a, b) => b.currentBP - a.currentBP);
    const removed = [...targets, ...rest].slice(0, slots);
    const remaining = oppField.filter(u => !removed.includes(u) && canAttackNext(u)).length;
    if (remaining > this.personality.sacrificeMaxDamage || remaining >= me.life.current) return false;

    // 1CP を残せるか。場が空なら、残す 1 体を出す CP も要る
    const field = units(me.field);
    if (field.length > 0) return me.cp.current >= 1;
    return this.keeperDrive(me) !== undefined;
  }

  /** 場が空の時に、人身御供のために出すユニット（1CP を残して出せるもの） */
  private keeperDrive(me: Player): string | undefined {
    const mit = me.trigger.some(c => isRed(c) && isUnitCard(c)) ? 1 : 0;
    for (const id of [RED.kabuto, RED.wiener, RED.heatDragon, RED.flamey]) {
      const card = me.hand.find(c => idOf(c) === id);
      if (card && me.cp.current - Math.max(card.catalog.cost - mit, 0) >= 1) return id;
    }
    return undefined;
  }

  /**
   * 人身御供で消える 1 体。消滅したカードは捨札に行かず、アスモデウスの火力にならないので、
   * 失ってよいものを残し、他は撤退で捨札に送る。【複製】は場を離れると消えるので第一候補
   */
  private keeper(field: Unit[]): Unit | undefined {
    const score = (u: Unit): number => {
      const id = idOf(u);
      if (id === RED.kabuto && u.isCopy) return 100;
      if (u.isCopy) return 90;
      if (id === RED.astaroth) return 50;
      if (id === RED.flamey) return 40;
      if (id === RED.heatDragon) return 30;
      return 10 - u.catalog.cost;
    };
    return [...field].sort((a, b) => score(b) - score(a))[0];
  }

  private sacrificeStep(req: DecisionRequest, me: Player): number {
    const { specs } = req;
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);
    // 1. 人身御供をセット
    if (!me.trigger.some(c => idOf(c) === RED.sacrifice)) {
      return find(s => s.kind === 'triggerSet' && idOf(s.card) === RED.sacrifice);
    }
    let field = units(me.field);
    // 2. 場が空なら、残す 1 体を出す
    if (field.length === 0) {
      const id = this.keeperDrive(me);
      return id ? find(s => s.kind === 'drive' && idOf(s.card) === id) : -1;
    }
    const keep = this.keeper(field);
    field = field.filter(u => u.id !== keep?.id);
    // 3. どうせ消えるユニットでアタック
    for (const u of field.filter(canAttackNow)) {
      const i = find(s => s.kind === 'attack' && s.card?.id === u.id);
      if (i >= 0) return i;
    }
    // 4. 残す 1 体以外は撤退して捨札へ
    for (const u of field) {
      const i = find(s => s.kind === 'withdraw' && s.card?.id === u.id);
      if (i >= 0) {
        this.stats.withdraw++;
        return i;
      }
    }
    // 5. 1CP 残してターン終了
    if (me.cp.current < 1) return -1;
    this.sacrificeArmed = req.gameId;
    return find(s => s.kind === 'turnEnd');
  }

  // ---------------- アスモデウス ----------------

  /**
   * アスモデウスで相手の場を全て焼き払う計画。
   * 火力は召喚時点の捨札の赤 × 500。軽減に使ったカードは召喚と同時に捨札に行くので数に入る。
   * 足りなければ赤のカードを捨てて火力を上げる。コスト 1 のカブト姫・デビルウィンナーを先に出して
   * 焼かれるようにすると、アスモデウスが【スピードムーブ】を得てそのままアタックできる。
   * committed は、このターンにすでに計画を始めた（判断基準を満たさなくなっても続ける）こと。
   */
  private asmoPlan(me: Player, committed: boolean): { discards: Card[]; booster?: string } | undefined {
    const asmo = me.hand.find(c => idOf(c) === RED.asmodeus);
    if (!asmo) return undefined;
    const opp = me.opponent;
    const field = units(me.field);
    // 焼ける相手（【不滅】【秩序の盾】・ジャンヌダルクには効かない。【王の治癒力】は BP 以上のダメージなら効く）
    const targets = units(opp.field).filter(u => !ignoresDamage(u, u.currentBP));
    if (targets.length === 0) return undefined;
    // 焼け残ってブロックできる相手。ジャンヌダルクは吸収して BP が上がる
    const survivors = units(opp.field).filter(u => ignoresDamage(u, u.currentBP) && canBlock(u));
    const feedsAbsorber = units(opp.field).some(absorbsDamage);
    const needUnits = Math.ceil(Math.max(...targets.map(u => u.currentBP)) / 500);
    const redTrash = me.trash.filter(isRed).length;
    const mits = me.trigger.filter(c => isRed(c) && isUnitCard(c)).length;

    type Plan = { discards: Card[]; booster?: string; speed: boolean; lethal: boolean; loss: number };
    let best: Plan | undefined;
    for (const booster of [RED.kabuto, RED.wiener, undefined]) {
      const boosterCard = booster ? me.hand.find(c => idOf(c) === booster) : undefined;
      if (booster && !boosterCard) continue;
      let m = mits;
      let consumed = 0;
      let cost = 0;
      const pay = (c: number): void => {
        if (m > 0 && c > 0) {
          m--;
          consumed++;
          cost += c - 1;
        } else cost += c;
      };
      if (boosterCard) pay(boosterCard.catalog.cost);
      pay(asmo.catalog.cost);
      if (cost > me.cp.current) continue;
      const bodies = booster === RED.kabuto ? 2 : booster ? 1 : 0;
      if (field.length + Math.min(bodies, 1) + 1 > MAX_FIELD) continue;

      // 捨てる候補：赤のカードを、要らない順に（出すアスモデウスとブースターは除く）
      const order: string[] = [RED.ra, RED.flamey, RED.astaroth, RED.lilith, RED.heatDragon, RED.wiener, RED.kabuto, RED.kali, RED.feria, RED.asmodeus];
      const discardable = me.hand
        .filter(c => c.id !== asmo.id && c.id !== boosterCard?.id && isRed(c))
        .sort((a, b) => order.indexOf(idOf(a)) - order.indexOf(idOf(b)));
      const k = Math.max(0, needUnits - redTrash - consumed);
      if (k > discardable.length || (!committed && k > this.personality.asmoMaxDiscards)) continue;
      const dmg = (redTrash + consumed + k) * 500;

      // 自分の場の被害と、焼いた後のアタッカー
      const boosterBP = booster === RED.kabuto ? 3000 : booster === RED.wiener ? 1000 : Infinity;
      const dying = field.filter(u => u.currentBP <= dmg);
      const speed = boosterBP <= dmg || dying.length > 0;
      const loss = dying.filter(u => !u.isCopy).reduce((a, u) => a + u.catalog.cost + (u instanceof Evolve ? 3 : 0), 0);
      const attackers = (speed ? 1 : 0) + field.filter(u => u.currentBP > dmg && canAttackNow(u)).length;
      const lethal = survivors.length === 0 && attackers >= opp.life.current;
      const plan: Plan = { discards: discardable.slice(0, k), booster: boosterBP <= dmg ? booster : undefined, speed, lethal, loss };
      if (!best || score(plan) > score(best)) best = plan;
    }
    function score(p: Plan): number {
      return (p.lethal ? 1000 : 0) + (p.speed ? 100 : 0) - p.discards.length * 10 - p.loss;
    }
    if (!best) return undefined;
    if (committed) return best;

    // 判断基準：決着するなら実行。そうでなければ 2 体以上焼けて、被害が小さい時。
    // 手札を捨てる場合は、ティンクル×リンクで数ターン以内に手札を戻せることも条件にする
    if (best.lethal) return best;
    if (feedsAbsorber) return undefined;
    if (targets.length < 2 || best.loss > 4) return undefined;
    if (best.discards.length > 0 && !this.twinkleSoon(me)) return undefined;
    return best;
  }

  /** ティンクル×リンクを数ターン（2 ターン程度）以内に使えそうか */
  private twinkleSoon(me: Player): boolean {
    const twinkle = [...me.joker.card, ...me.hand].find(c => c.catalog.id === RED.twinkle);
    if (!twinkle) return false;
    if (me.hand.some(c => c.id === twinkle.id)) return true;
    // ゲージ「中」は 53.5。ターン終了とライフダメージで 1 ターンに 10 前後たまる
    return me.joker.gauge + 20 >= 53.5;
  }

  private asmoStep(req: DecisionRequest, me: Player, plan: { discards: Card[]; booster?: string }): number {
    const { specs } = req;
    const first = plan.discards[0];
    if (first) {
      const i = specs.findIndex(s => s.kind === 'discard' && s.card?.id === first.id);
      if (i >= 0) {
        this.stats.discard++;
        return i;
      }
    }
    if (plan.booster) {
      const i = specs.findIndex(s => s.kind === 'drive' && idOf(s.card) === plan.booster);
      if (i >= 0) return i;
    }
    return specs.findIndex(s => s.kind === 'drive' && idOf(s.card) === RED.asmodeus);
  }

  // ---------------- 行動指針ブロック（リリス） ----------------

  /**
   * 軽減を使ってこのターンにリリスを出す手順を立てる。例: [軽減をセット, 進化元を出す, 軽減をセット, 進化させる]
   * 軽減は赤ユニットを出すたびに自動で使われるので、使いたいドライブの直前にセットする。
   * リリスの登場時効果を活かすため、出した後のトリガーゾーンの空きが 2 枠以上になる手順だけを選ぶ。
   */
  private planLilith(me: Player): PlanStep[] | undefined {
    const lilith = me.hand.find(c => idOf(c) === RED.lilith);
    if (!lilith) return undefined;
    const field = units(me.field);
    const hasBase = field.some(u => baseScore(u) >= 0);
    const mits0 = me.trigger.filter(c => isRed(c) && isUnitCard(c)).length;
    const free0 = MAX_TRIGGER - me.trigger.length;

    // 軽減に回してよいカード（要らない順）
    const penalty: Record<string, number> = {
      [RED.lilith]: 1, [RED.flamey]: 1, [RED.astaroth]: 2, [RED.asmodeus]: 3, [RED.heatDragon]: 3,
      [RED.wiener]: 3, [RED.kabuto]: 3, [RED.ra]: 4, [RED.kali]: 6, [RED.feria]: 7,
    };
    const spares = (exclude: string[]): Card[] =>
      me.hand
        .filter(c => c.id !== lilith.id && !exclude.includes(c.id) && isRed(c) && isUnitCard(c))
        .sort((a, b) => (penalty[idOf(a)] ?? 5) - (penalty[idOf(b)] ?? 5));

    const baseOptions: (Card | undefined)[] = hasBase
      ? [undefined]
      : field.length < MAX_FIELD
        ? [RED.kabuto, RED.wiener, RED.heatDragon, RED.flamey].flatMap(id => {
            const c = me.hand.find(h => idOf(h) === id);
            return c ? [c] : [];
          })
        : [];
    let best: { steps: PlanStep[]; sets: number } | undefined;
    for (const base of baseOptions) {
      if (!hasBase && !base) continue;
      for (const setBeforeBase of base ? [false, true] : [false]) {
        for (const setBeforeLilith of [false, true]) {
          const pool = spares(base ? [base.id] : []);
          let m = mits0;
          let free = free0;
          let cp = me.cp.current;
          let sets = 0;
          const steps: PlanStep[] = [];
          const set = (): boolean => {
            const card = pool.shift();
            if (!card || free <= 0) return false;
            steps.push({ kind: 'triggerSet', cardId: card.id });
            m++;
            free--;
            sets++;
            return true;
          };
          const pay = (cost: number): void => {
            if (m > 0 && cost > 0) {
              m--;
              free++;
              cp -= cost - 1;
            } else cp -= cost;
          };
          if (base) {
            if (setBeforeBase && !set()) continue;
            pay(base.catalog.cost);
            steps.push({ kind: 'drive', cardId: base.id });
          }
          if (setBeforeLilith && !set()) continue;
          pay(lilith.catalog.cost);
          steps.push({ kind: 'evolve', cardId: lilith.id });
          if (cp < 0 || free < 2) continue;
          if (!best || sets < best.sets) best = { steps, sets };
        }
      }
    }
    return best?.steps;
  }

  /** 行動指針ブロックの次の一手。候補に無ければ（盤面が変わった等）手順を捨てる */
  private planStep(req: DecisionRequest): number {
    const step = this.plan.steps[0];
    if (!step) return -1;
    let index = -1;
    if (step.kind === 'evolve') {
      let bestScore = -Infinity;
      req.specs.forEach((s, i) => {
        if (s.kind !== 'evolve' || s.card?.id !== step.cardId || !(s.card2 instanceof Unit)) return;
        const sc = baseScore(s.card2);
        if (sc >= 0 && sc > bestScore) {
          bestScore = sc;
          index = i;
        }
      });
      if (index >= 0) this.stats.lilith++;
    } else {
      index = req.specs.findIndex(s => s.kind === step.kind && s.card?.id === step.cardId);
    }
    if (index < 0) {
      // このターンは立て直さない（同じ手順を繰り返して、軽減ばかりセットするのを防ぐ）
      this.plan.steps = [];
      return -1;
    }
    this.plan.steps.shift();
    return index;
  }

  // ---------------- キルコンボ ----------------

  /**
   * キルコンボ（【スピードムーブ】で並べたユニットを全員アタックさせる）。2 通りを比べて、ダメージの大きい方を選ぶ。
   * - kali: フェリア（Lv1・Lv2）を出してアタック → 安いユニットを並べる → カーリーでフェリアを Lv3 に。
   *   フィールドで OC したフェリアは行動権が戻り、もう 1 回アタックできる。カーリーも【スピードムーブ】を得る
   * - feria3: 安いユニットを並べる → Lv3 のフェリアを最後に出す（出た時に OC）。カーリーが要らない
   *   （例：ウィンナー×3 ＋ Lv3 フェリアで 4 回、5CP）
   * ダメージは simulateAttacks で、相手が勝てるブロックだけをするとして見積もる（勝ち残ったブロッカーは何度でも止める）
   */
  private comboReady(me: Player, oppBlockers: Unit[]): ComboKind | undefined {
    const kali = this.comboPlan(me, oppBlockers, 'kali');
    const feria3 = this.comboPlan(me, oppBlockers, 'feria3');
    const best = [kali, feria3]
      .filter((p): p is { kind: ComboKind; dmg: number } => p !== undefined)
      .sort((a, b) => b.dmg - a.dmg)[0];
    if (!best) return undefined;
    const field = units(me.field);
    if (best.dmg >= me.opponent.life.current) return best.kind;
    if (best.dmg < this.personality.comboMinDamage) return undefined;
    // 決着しないコンボは全員の行動権を使うので、反撃で負けるならしない
    return counterHp(me, new Set(field.map(u => u.id))) >= 2 ? best.kind : undefined;
  }

  /** コンボで出す安いユニット（カブト姫は【攻撃禁止】なので入れない） */
  private static readonly COMBO_BODIES: string[] = [RED.wiener, RED.heatDragon, RED.flamey];

  private comboPlan(me: Player, oppBlockers: Unit[], kind: ComboKind): { kind: ComboKind; dmg: number } | undefined {
    const hand = me.hand;
    const field = units(me.field);
    const bpOf = (c: Card): number => c.catalog.bp?.[Math.min(Math.max(c.lv, 1), 3) - 1] ?? 0;
    let cp = me.cp.current;
    let mit = me.trigger.filter(c => isRed(c) && isUnitCard(c)).length;
    const costOf = (cost: number): number => Math.max(cost - (mit > 0 && cost > 0 ? 1 : 0), 0);
    const pay = (cost: number): void => {
      cp -= costOf(cost);
      if (mit > 0 && cost > 0) mit--;
    };
    let slots = MAX_FIELD - field.length;
    const first: number[] = [];
    let finisher: Card | undefined;
    if (kind === 'kali') {
      const kaliCard = hand.find(c => idOf(c) === RED.kali);
      if (!kaliCard) return undefined;
      finisher = kaliCard;
      const onField = field.find(u => idOf(u) === RED.feria && u.lv < 3 && canAttackNow(u));
      const inHand = hand.filter(c => idOf(c) === RED.feria && c.lv < 3).sort((a, b) => b.lv - a.lv)[0];
      if (onField) first.push(onField.currentBP);
      else if (inHand) {
        pay(inHand.catalog.cost);
        slots--;
        first.push(bpOf(inHand));
      } else return undefined;
    } else {
      finisher = hand.find(c => idOf(c) === RED.feria && c.lv >= 3);
      if (!finisher) return undefined;
    }
    // 最後の 1 枚（カーリー／Lv3 フェリア）の分を残して、並べられるだけ並べる
    const extras: number[] = [];
    const cheap = hand.filter(c => RoutineAgent.COMBO_BODIES.includes(idOf(c))).sort((a, b) => a.catalog.cost - b.catalog.cost);
    for (const card of cheap) {
      if (slots <= 1) break;
      const saveCp = cp;
      const saveMit = mit;
      pay(card.catalog.cost);
      if (cp < costOf(finisher.catalog.cost)) {
        cp = saveCp;
        mit = saveMit;
        break;
      }
      slots--;
      extras.push(bpOf(card));
    }
    if (slots < 1) return undefined;
    pay(finisher.catalog.cost);
    if (cp < 0) return undefined;
    const others = field.filter(
      u => idOf(u) !== RED.feria && isRed(u) && !u.hasKeyword('攻撃禁止') && (u.active || u.hasKeyword('行動制限'))
    );
    let n = 0;
    const att = (bp: number): BattleUnit => ({ id: `combo${n++}`, bp, value: 1 });
    // kali：フェリアの 1 回目 ＋ OC 後の 2 回目（5000）＋ カーリー。feria3：Lv3 のフェリア（5000）
    const finishers = kind === 'kali' ? [...first, 5000, bpOf(finisher)] : [5000];
    const attackers = [...finishers, ...extras, ...others.map(u => u.currentBP)].map(att);
    const life = me.opponent.life.current;
    return { kind, dmg: life - simulateAttacks(attackers, oppBlockers.map(toBattle), life).hp };
  }

  private comboStep(req: DecisionRequest, me: Player): number {
    const { specs } = req;
    const field = units(me.field);
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);
    const mit = me.trigger.filter(c => isRed(c) && isUnitCard(c)).length;
    /** 最後の 1 枚の CP を残して、安いユニットを並べる */
    const lineUp = (finisher: Card | undefined): number => {
      if (field.length >= MAX_FIELD - 1) return -1;
      for (const id of RoutineAgent.COMBO_BODIES) {
        const card = me.hand.find(c => idOf(c) === id);
        if (!card) continue;
        const cost = Math.max(card.catalog.cost - (mit > 0 ? 1 : 0), 0);
        const finCost = Math.max((finisher?.catalog.cost ?? 3) - (mit > 1 ? 1 : 0), 0);
        if (me.cp.current - cost < finCost) continue;
        const i = find(s => s.kind === 'drive' && idOf(s.card) === id);
        if (i >= 0) return i;
      }
      return -1;
    };
    if (this.comboKind === 'feria3') {
      const feria3 = me.hand.find(c => idOf(c) === RED.feria && c.lv >= 3);
      if (feria3) {
        const i = lineUp(feria3);
        if (i >= 0) return i;
        return find(s => s.kind === 'drive' && s.card?.id === feria3.id);
      }
      return find(s => s.kind === 'attack');
    }
    const feria = field.find(u => idOf(u) === RED.feria);
    const kaliOnField = field.some(u => idOf(u) === RED.kali);
    if (!kaliOnField) {
      if (!feria) {
        const card = me.hand.filter(c => idOf(c) === RED.feria && c.lv < 3).sort((a, b) => b.lv - a.lv)[0];
        return card ? find(s => s.kind === 'drive' && s.card?.id === card.id) : -1;
      }
      if (feria.lv < 3 && canAttackNow(feria)) return find(s => s.kind === 'attack' && s.card?.id === feria.id);
      const i = lineUp(me.hand.find(c => idOf(c) === RED.kali));
      if (i >= 0) return i;
      return find(s => s.kind === 'drive' && idOf(s.card) === RED.kali);
    }
    // カーリーが出た後：全員でアタック
    return find(s => s.kind === 'attack');
  }

  // ---------------- 相手ターン・効果の選択 ----------------

  private block(req: DecisionRequest, me: Player): number {
    return chooseBlock(req, me);
  }

  private intercept(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const sacrifice = req.specs.findIndex(s => idOf(s.card) === RED.sacrifice);
    // 自分のターンに準備した時だけ発動する
    if (sacrifice >= 0 && this.sacrificeArmed === req.gameId && units(me.field).length > 0) {
      this.sacrificeArmed = '';
      this.stats.sacrifice++;
      return sacrifice;
    }
    return pass >= 0 ? pass : 0;
  }

  private pickUnit(req: DecisionRequest, me: Player): number {
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    if (cands.length === 0) return this.fallback(req);
    const source = req.prompt.source;
    const sid = idOf(source);
    const mine = cands.filter(c => c.u.owner.id === me.id);
    const theirs = cands.filter(c => c.u.owner.id !== me.id);
    const indexOf = (u: Unit | undefined): number => cands.find(c => c.u.id === u?.id)?.i ?? -1;
    const oppCount = units(me.opponent.field).length;

    // 相手ユニットを選ぶ効果
    if (theirs.length > 0 && mine.length === 0) {
      const targets = theirs.map(c => c.u);
      const dmgTargets = (dmg: number): Unit[] => damageTargets(targets, dmg);
      if (sid === RED.ra) {
        const dmg = oppCount * 2000;
        return indexOf(this.raTarget(me, targets).target ?? pickDamageTarget(dmgTargets(dmg), dmg));
      }
      if (sid === RED.lilith) {
        // アタック時の 3000 ダメージ：リリスをブロックで倒せる相手がいれば、それを削って安全にする
        // （attackIsSafe と同じ考え方。ここがずれると相打ちのアタックになる）
        const lilith = source instanceof Unit ? source : undefined;
        const threats = lilith ? dmgTargets(3000).filter(u => canBlock(u) && u.currentBP >= lilith.currentBP) : [];
        const top = threats.sort((a, b) => b.currentBP - a.currentBP)[0];
        if (lilith && top && top.currentBP - 3000 < lilith.currentBP) return indexOf(top);
        return indexOf(pickDamageTarget(dmgTargets(3000), 3000));
      }
      if (sid === RED.kabuto) return indexOf(pickDamageTarget(dmgTargets(1000), 1000));
      // カーリーの起動・人身御供など：一番強いもの
      const strongest = [...targets].sort(
        (a, b) => (isProblem(b) ? 1e5 : 0) + b.currentBP - ((isProblem(a) ? 1e5 : 0) + a.currentBP)
      )[0];
      if (source?.owner.id === me.id || sid === '') return indexOf(strongest);
      // 相手の効果で相手ユニットを選ぶ（ウィルス・焔のダメージなど）
      return indexOf(pickDamageTarget(targets, 1000));
    }

    // 自分のユニットを選ぶ効果
    if (mine.length > 0 && theirs.length === 0) {
      const own = mine.map(c => c.u);
      if (sid === RED.kali) {
        // コンボ中はフェリア。そうでなければ、アタック済みのリリス（オーバークロックで行動権回復）
        const feria = own.find(u => idOf(u) === RED.feria && u.lv < 3);
        if (feria && this.comboKey === `${req.gameId}:${req.core.turn}`) return indexOf(feria);
        const lilith = own.find(u => idOf(u) === RED.lilith && u.lv < 3);
        if (lilith) return indexOf(lilith);
        if (feria) return indexOf(feria);
      }
      if (sid === RED.heatDragon) {
        const lilith = own.find(u => idOf(u) === RED.lilith && u.lv < 3);
        if (lilith) return indexOf(lilith);
      }
      if (source && source.owner.id !== me.id) {
        // 相手の効果で自分のユニットを選ばされる：一番安いもの
        return indexOf([...own].sort((a, b) => a.catalog.cost - b.catalog.cost || a.currentBP - b.currentBP)[0]);
      }
      return indexOf([...own].sort((a, b) => b.currentBP - a.currentBP)[0]);
    }

    // 両方から選ぶ効果（アスタロトの +3000 など）
    if (sid === RED.astaroth) {
      // 相手の壁を BP 7000 以上にして【防御禁止】
      const wall = theirs
        .map(c => c.u)
        .filter(u => canBlock(u) && u.currentBP < 7000 && u.currentBP + 3000 >= 7000)
        .sort((a, b) => b.currentBP - a.currentBP)[0];
      if (wall) return indexOf(wall);
      const attacker = mine.map(c => c.u).filter(canAttackNow).sort((a, b) => b.currentBP - a.currentBP)[0];
      if (attacker) return indexOf(attacker);
    }
    const ownBest = [...mine].sort((a, b) => b.u.currentBP - a.u.currentBP)[0];
    return ownBest?.i ?? cands[0]?.i ?? 0;
  }
}
