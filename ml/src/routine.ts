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
  isVirus,
  lethalAttacker,
  pickDamageTarget,
  pickOwnLoss,
  pickRemovalTarget,
  prepareDrive,
  realUnits,
  selfDriveDraws,
  simulateAttacks,
  toBattle,
  units,
  type BattleUnit,
} from './routine-common';

import { planRedTurn, spareFor, type RedMove, type RedPlan } from './routine-red-plan';
import { RED, absorbsDamage, baseScore, damageTargets, ignoresDamage, isProblem, isRed } from './red-cards';

export { evaluateBlock, simulateAttacks, type BattleUnit } from './routine-common';
export { RED, absorbsDamage, ignoresDamage } from './red-cards';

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
  /** ラーの温存のしやすさ（探索でラーを使った時に引く温存価値 0.1 ＋ 0.5 × raConserve） */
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
  /** ユニットを出す前にトリガーゾーンに置いた、召喚に反応して引くトリガー */
  preTrigger: number;
  /** 引く分が手札の上限を超えるので、空きを作った回数 */
  handRoom: number;
  /** リーサルで全員アタックした回数 */
  lethal: number;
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
  preTrigger: 0,
  handRoom: 0,
  lethal: 0,
});

type ComboKind = 'kali' | 'feria3';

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
    const attackOf = (u: Unit | undefined): number => (u ? find('attack', s => s.card?.id === u.id) : -1);

    const key = `${req.gameId}:${core.turn}`;
    // ①⁰ リーサル：相手が勝てるブロックだけをしても削り切れるなら、BP の高い順に全員でアタック
    const lethal = lethalAttacker(me);
    if (lethal && this.comboKey !== key) {
      const i = attackOf(lethal);
      if (i >= 0) {
        this.stats.lethal++;
        return i;
      }
    }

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

    // ② ユニットを出す：ターン内の展開を探索して、出す順番（召喚・進化・軽減・効果を持つアタック）を決める
    const move = this.planTurn(me).moves[0];
    if (move) {
      // 1CP 足りない手は、先に軽減をトリガーゾーンに置く（置くまで候補に出ない）
      if (move.kind !== 'attack' && move.spare) {
        const spare = move.spare;
        const i = find('triggerSet', s => s.card?.id === spare.id);
        if (i >= 0) return i;
      }
      // 出す前に、召喚に反応して引くトリガーを置く。引く分が手札の上限を超えるなら空きを作る
      if (move.kind !== 'attack') {
        const t = this.prepareDriveStep(req, me, move.card);
        if (t >= 0) return t;
      }
      const i = this.planIndex(specs, move);
      if (i >= 0) return i;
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
      const oppReal = realUnits(opp.field).length;
      const oppBig = oppReal >= 4 && oppReal > field.length + 1;
      if (blessedWall || oppBig) {
        this.stats.tower++;
        return tower;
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

  /**
   * ユニットを出す前の準備（routine-common の prepareDrive）。
   * 手放してよいカード：軽減に回せる赤ユニット（トリガーゾーンに置けば次の赤ユニットで使われる）。捨てる時も同じ順
   */
  private prepareDriveStep(req: DecisionRequest, me: Player, card: Card): number {
    const before = me.trigger.length;
    const spare = spareFor(me.hand, card);
    const i = prepareDrive(req, me, {
      card,
      selfDraws: me.deck.length > 0 ? selfDriveDraws(card) : 0,
      reserve: 0,
      dead: () => me.deck.length === 0,
      fodder: c => (c.id === spare?.id ? 2 : 0),
    });
    if (i < 0) return -1;
    const spec = req.specs[i];
    if (spec?.kind === 'triggerSet' && spec.card && spec.card.catalog.type === 'trigger' && before < MAX_TRIGGER) {
      this.stats.preTrigger++;
    } else this.stats.handRoom++;
    return i;
  }

  /** 倒せるかどうかの見込み（§4） */
  private raTarget(me: Player, oppField: Unit[]): { target?: Unit; killable: boolean } {
    // ラーの火力は相手の場の全ユニット数（ウィルス・選べない【加護】も数える）× 2000
    const base = Math.max(oppField.length, units(me.opponent.field).length) * 2000;
    const lilithReady = units(me.field).some(u => idOf(u) === RED.lilith && canAttackNow(u));
    const follow = lilithReady || me.hand.some(c => idOf(c) === RED.lilith) ? 3000 : 0;
    const kali =
      units(me.field).some(u => idOf(u) === RED.kali && !u.isBooted) ||
      (me.hand.some(c => idOf(c) === RED.kali) && me.cp.current >= 4);
    const cands = oppField.filter(u => !u.hasKeyword('加護') && !isVirus(u) && !ignoresDamage(u, base));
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
    const removable = (u: Unit): boolean => !u.hasKeyword('加護') && !u.hasKeyword('消滅効果耐性') && !isVirus(u);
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
    // ウィルスは焼いても相手が得をするだけなので、焼く相手に数えない
    const targets = realUnits(opp.field).filter(u => !ignoresDamage(u, u.currentBP));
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

  // ---------------- ターン内の展開の探索 ----------------

  /**
   * このターンの展開を探索する（routine-red-plan.ts）。手札に残す価値は、コンボの部品と性格から決める：
   * フェリア・カーリーはコンボ用に 1 枚は温存し、ラーは性格（raConserve）に応じて温存する
   */
  planTurn(me: Player): RedPlan {
    const count = (id: string): number => me.hand.filter(c => idOf(c) === id).length;
    const field = units(me.field);
    const feriaReady = count(RED.feria) > 0 || field.some(u => idOf(u) === RED.feria && u.lv < 3);
    const keep = (id: string): number => {
      switch (id) {
        case RED.feria:
          return count(RED.feria) >= 2 ? 0.2 : 0.9;
        case RED.kali:
          return count(RED.kali) >= 2 || !feriaReady ? 0.2 : 0.8;
        case RED.ra:
          return 0.1 + this.personality.raConserve * 0.5;
        case RED.lilith:
          return 0.3;
        case RED.astaroth:
          return 0.35;
        default:
          return 0.1;
      }
    };
    const attackOk = new Set(field.filter(u => canAttackNow(u) && attackKeepsSafe(me, u)).map(u => u.id));
    return planRedTurn(me, { keep, attackOk });
  }

  /** 探索の 1 手目に当たる候補。進化元は探索と同じ順（baseScore）で選ぶ */
  private planIndex(specs: CandidateSpec[], move: RedMove): number {
    if (move.kind === 'attack') return specs.findIndex(s => s.kind === 'attack' && s.card?.id === move.unit);
    if (move.kind === 'drive') {
      const exact = specs.findIndex(s => s.kind === 'drive' && s.card?.id === move.card.id);
      if (exact >= 0) return exact;
      return specs.findIndex(s => s.kind === 'drive' && idOf(s.card) === idOf(move.card));
    }
    let best = -1;
    let bestScore = -Infinity;
    specs.forEach((s, i) => {
      if (s.kind !== 'evolve' || idOf(s.card) !== idOf(move.card) || !(s.card2 instanceof Unit)) return;
      const sc = baseScore(s.card2);
      if (sc >= 0 && sc > bestScore) {
        bestScore = sc;
        best = i;
      }
    });
    if (best >= 0 && idOf(move.card) === RED.lilith) this.stats.lilith++;
    if (best >= 0 && idOf(move.card) === RED.ra) this.stats.ra++;
    return best;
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
        const threats = lilith
          ? dmgTargets(3000).filter(u => canBlock(u) && !ignoresDamage(u, 3000) && u.currentBP >= lilith.currentBP)
          : [];
        const top = threats.sort((a, b) => b.currentBP - a.currentBP)[0];
        if (lilith && top && top.currentBP - 3000 < lilith.currentBP) return indexOf(top);
        return indexOf(pickDamageTarget(dmgTargets(3000), 3000));
      }
      if (sid === RED.kabuto) return indexOf(pickDamageTarget(dmgTargets(1000), 1000));
      // カーリーの起動・人身御供など：一番強いもの
      const strongest = pickRemovalTarget(targets, u => (isProblem(u) ? 1e5 : 0) + u.currentBP);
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
        // 相手の効果で自分のユニットを選ばされる：ウィルス ＞ 一番安いもの
        return indexOf(pickOwnLoss(own));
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
