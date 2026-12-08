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
});

const MAX_FIELD = 5;
const MAX_TRIGGER = 4;

const idOf = (c: Card | undefined): string => c?.catalog.id ?? '';
const isRed = (c: Card): boolean => c.catalog.color === 1;
const isUnitCard = (c: Card): boolean => c.catalog.type === 'unit' || c.catalog.type === 'advanced_unit';
const canBlock = (u: Unit): boolean => u.active && !u.hasKeyword('防御禁止');
const canAttackNow = (u: Unit): boolean =>
  u.active && !u.hasKeyword('攻撃禁止') && !u.hasKeyword('行動制限');
const units = (cs: Card[]): Unit[] => cs.flatMap(c => (c instanceof Unit ? [c] : []));
const PROBLEM_KEYWORDS = ['秩序の盾', '王の治癒力', '不滅'] as const;
const isProblem = (u: Unit): boolean =>
  !u.hasKeyword('加護') && (PROBLEM_KEYWORDS.some(k => u.hasKeyword(k)) || u.catalog.name.includes('ジャンヌダルク'));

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

/** ダメージ対象の選び方：倒せる中で BP 最大、倒せなければ BP 最大 */
function pickDamageTarget(targets: Unit[], dmg: number): Unit | undefined {
  const usable = targets.filter(u => !u.hasKeyword('不滅'));
  const pool = usable.length ? usable : targets;
  const killable = pool.filter(u => u.currentBP <= dmg);
  const byBP = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
  return (killable.length ? killable : pool).sort(byBP)[0];
}

/** ブロックの評価に使うユニットの要約 */
export interface BattleUnit {
  id: string;
  bp: number;
  /** 失った・倒した時の価値 */
  value: number;
}

/**
 * 連続するアタックを、ブロック側が「勝てるブロック」だけをし、ライフが尽きる時だけ受け止めるとして進める。
 * ブロックしたユニットは行動権を失わないので、勝ち残れば次のアタックもブロックできる。
 * アタックは BP の高い順に来ると仮定する。score はブロック側から見た損得（倒した価値 − 失った価値 − 受けたダメージ）。
 */
export function simulateAttacks(
  attackers: BattleUnit[],
  blockers: BattleUnit[],
  life: number
): { hp: number; score: number; alive: BattleUnit[] } {
  let score = 0;
  let hp = life;
  let alive = [...blockers];
  for (const att of [...attackers].sort((a, b) => b.bp - a.bp)) {
    if (hp <= 0) break;
    const win = alive.filter(u => u.bp > att.bp).sort((a, b) => a.bp - b.bp)[0];
    const chump = hp <= 1 ? [...alive].sort((a, b) => a.value - b.value)[0] : undefined;
    const b = win ?? chump;
    if (b) {
      if (b.bp >= att.bp) score += att.value;
      if (b.bp <= att.bp) {
        score -= b.value;
        alive = alive.filter(u => u.id !== b.id);
      }
      continue;
    }
    hp--;
    score -= hp <= 2 ? 1.5 : 1;
  }
  return { hp, score, alive };
}

/**
 * 相手ターンのブロック判断を、このターンの残りのアタックまで見て評価する（大きいほど良い）。
 * - blocker: 今のアタックをブロックするユニット（undefined はブロックしない）
 * - others: このあとアタックしてくる相手のユニット
 */
export function evaluateBlock(
  blocker: BattleUnit | undefined,
  attacker: BattleUnit,
  mine: BattleUnit[],
  others: BattleUnit[],
  life: number
): number {
  let score = 0;
  let hp = life;
  let alive = [...mine];
  if (blocker) {
    if (blocker.bp >= attacker.bp) score += attacker.value;
    if (blocker.bp <= attacker.bp) {
      score -= blocker.value;
      alive = alive.filter(u => u.id !== blocker.id);
    }
  } else {
    hp--;
    score -= hp <= 2 ? 1.5 : 1;
  }
  const rest = simulateAttacks(others, alive, hp);
  score += rest.score;
  if (rest.hp <= 0) score -= 1000;
  return score;
}

/** ブロック・反撃の評価に使うユニットの価値（コスト・進化・複製を考える） */
const unitValue = (u: Unit): number => 0.6 + 0.1 * (u.catalog.cost + (u instanceof Evolve ? 3 : 0) - (u.isCopy ? 1 : 0));
const toBattle = (u: Unit): BattleUnit => ({ id: u.id, bp: u.currentBP, value: unitValue(u) });
/** 相手の次のターンにアタックできるか（【攻撃禁止】【呪縛】・ウィルスは除く） */
const canAttackNextTurn = (u: Unit): boolean =>
  !u.hasKeyword('攻撃禁止') && !u.hasKeyword('呪縛') && !(u.catalog.species?.includes('ウィルス') ?? false);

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

    // ① キルコンボ（実行中ならその続き）
    const key = `${req.gameId}:${core.turn}`;
    if (this.comboKey !== key && this.comboReady(me, oppBlockers.length)) {
      this.comboKey = key;
      this.stats.combos++;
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

    // ④ ラー（倒せる対象がいる時。いなければ一定確率で温存）
    const raEvolve = bestEvolve(RED.ra);
    if (raEvolve >= 0 && oppField.length > 0) {
      const target = this.raTarget(me, oppField);
      // 反撃でライフが危ない時は、温存せずにアタッカーを減らす
      const danger = this.counterHp(me, new Set()) <= 2;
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
      if (i >= 0 && this.attackIsSafe(lilith, oppBlockers, 3000) && this.attackKeepsSafe(me, lilith)) return i;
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
      const kaliCount = hand.filter(c => idOf(c) === RED.kali).length;
      const spentLilith = field.some(u => idOf(u) === RED.lilith && u.lv < 3 && !u.active);
      const kali = driveOf(RED.kali);
      if (kali >= 0 && (kaliCount >= 2 || spentLilith)) return kali;
      if (cp >= 6) {
        const astaroth = driveOf(RED.astaroth);
        if (astaroth >= 0) return astaroth;
      }
    }

    // ⑩ ティンクル×リンク（手札 2 枚以下）
    const twinkle = find('joker', s => s.card?.catalog.id === RED.twinkle);
    if (twinkle >= 0 && hand.length <= 2) return twinkle;

    // ⑪ アタック（負けないアタックだけ。フェリアはコンボ用に温存）
    const keepFeria = hand.some(c => idOf(c) === RED.kali) || me.deck.some(c => idOf(c) === RED.kali);
    for (const u of field.filter(canAttackNow).sort((a, b) => b.currentBP - a.currentBP)) {
      if (idOf(u) === RED.feria && keepFeria && u.lv < 3) continue;
      const i = attackOf(u);
      if (i < 0) continue;
      const dmg = idOf(u) === RED.lilith ? 3000 : 0;
      if (this.attackIsSafe(u, oppBlockers, dmg) && this.attackKeepsSafe(me, u)) return i;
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

  /** トリガーゾーンに軽減として置く赤ユニット（今すぐ使わないもの） */
  private setMitigation(req: DecisionRequest, me: Player): number {
    const cp = me.cp.current;
    const counts = new Map<string, number>();
    for (const c of me.hand) counts.set(idOf(c), (counts.get(idOf(c)) ?? 0) + 1);
    const order: string[] = [];
    // アスモデウスはフィニッシャーなので、2 枚以上ある時だけ軽減に回す
    order.push(RED.flamey);
    if ((counts.get(RED.asmodeus) ?? 0) >= 2) order.push(RED.asmodeus);
    if ((counts.get(RED.astaroth) ?? 0) >= 2 || cp < 4) order.push(RED.astaroth);
    if ((counts.get(RED.kali) ?? 0) >= 2) order.push(RED.kali);
    if ((counts.get(RED.heatDragon) ?? 0) >= 2) order.push(RED.heatDragon);
    if ((counts.get(RED.wiener) ?? 0) >= 2) order.push(RED.wiener);
    if ((counts.get(RED.kabuto) ?? 0) >= 2) order.push(RED.kabuto);
    if ((counts.get(RED.ra) ?? 0) >= 2) order.push(RED.ra);
    for (const id of order) {
      const i = req.specs.findIndex(s => s.kind === 'triggerSet' && idOf(s.card) === id);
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
    const cands = oppField.filter(u => !u.hasKeyword('加護') && !u.hasKeyword('不滅'));
    const by = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
    const direct = cands.filter(u => u.currentBP <= base).sort(by)[0];
    if (direct) return { target: direct, killable: true };
    const withFollow = cands.filter(u => u.currentBP <= base + follow).sort(by)[0];
    if (withFollow) return { target: withFollow, killable: true };
    const top = cands.sort(by)[0];
    if (top && kali) return { target: top, killable: true };
    return { target: cands.sort((a, b) => a.currentBP - b.currentBP)[0], killable: false };
  }

  /**
   * 相手の次のターンの反撃を受けた後のライフ。exhausted はこのターンにアタックして行動権を失う自分のユニット。
   * アタック済みのユニットは相手のターンにブロックできない。
   */
  private counterHp(me: Player, exhausted: Set<string>): number {
    const attackers = units(me.opponent.field).filter(canAttackNextTurn).map(toBattle);
    const blockers = units(me.field)
      .filter(u => u.active && !u.hasKeyword('防御禁止') && !exhausted.has(u.id))
      .map(toBattle);
    return simulateAttacks(attackers, blockers, me.life.current).hp;
  }

  /** このターンのアタックで相手のライフを削り切れる見込み（ブロッカーがおらず、アタッカー数がライフ以上） */
  private lethalNow(me: Player): boolean {
    const oppBlockers = units(me.opponent.field).filter(canBlock).length;
    const attackers = units(me.field).filter(canAttackNow).length;
    return oppBlockers === 0 && attackers >= me.opponent.life.current;
  }

  /**
   * ブロッカーを残すべきか：このアタックで反撃のダメージが増え、ライフが 1 以下まで落ちるならアタックしない。
   * もともと助からない盤面（残しても 1 以下）では止めない。
   */
  private attackKeepsSafe(me: Player, unit: Unit): boolean {
    if (this.lethalNow(me)) return true;
    const spent = new Set(units(me.field).filter(u => !u.active).map(u => u.id));
    const keep = this.counterHp(me, spent);
    spent.add(unit.id);
    const go = this.counterHp(me, spent);
    return go >= 2 || go >= keep;
  }

  /** ブロックされても負けないアタックか。dmg はアタック時に相手 1 体へ与えるダメージ */
  private attackIsSafe(attacker: Unit, blockers: Unit[], dmg: number): boolean {
    const bp = attacker.currentBP;
    let threats = blockers.filter(b => b.currentBP >= bp);
    if (dmg > 0 && threats.length > 0) {
      // アタック時のダメージで一番大きい脅威を削る
      const top = [...threats].sort((a, b) => b.currentBP - a.currentBP)[0];
      if (top && top.currentBP - dmg < bp) threats = threats.filter(t => t.id !== top.id);
    }
    if (threats.length === 0) return true;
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
    const targets = units(opp.field).filter(u => !u.hasKeyword('不滅'));
    if (targets.length === 0) return undefined;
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
      const lethal = attackers >= opp.life.current;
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

  /** フェリア → 赤ユニットを並べる → カーリー → 全員アタック で、ライフを削り切れるか */
  private comboReady(me: Player, oppBlockers: number): boolean {
    if (oppBlockers > 0) return false;
    const hand = me.hand;
    const field = units(me.field);
    if (!hand.some(c => idOf(c) === RED.kali)) return false;
    const feriaOnField = field.find(u => idOf(u) === RED.feria && u.lv === 1 && canAttackNow(u));
    const feriaInHand = hand.some(c => idOf(c) === RED.feria);
    if (!feriaOnField && !feriaInHand) return false;

    let cp = me.cp.current;
    let mit = me.trigger.filter(c => isRed(c) && isUnitCard(c)).length;
    const pay = (cost: number): number => {
      const c = Math.max(cost - (mit > 0 && cost > 0 ? 1 : 0), 0);
      if (mit > 0 && cost > 0) mit--;
      return c;
    };
    let slots = MAX_FIELD - field.length;
    if (!feriaOnField) {
      cp -= pay(2);
      slots--;
    }
    // カーリーの分を残して、並べられるだけ並べる
    let extras = 0;
    const cheapIds: string[] = [RED.wiener, RED.heatDragon, RED.flamey];
    const cheap = hand.filter(c => cheapIds.includes(idOf(c))).map(c => c.catalog.cost).sort((a, b) => a - b);
    for (const cost of cheap) {
      if (slots <= 1) break;
      const saveMit = mit;
      const c = pay(cost);
      const kaliCost = Math.max(3 - (mit > 0 ? 1 : 0), 0);
      if (cp - c < kaliCost) {
        mit = saveMit;
        break;
      }
      cp -= c;
      slots--;
      extras++;
    }
    if (slots < 1) return false;
    cp -= pay(3);
    if (cp < 0) return false;
    const others = field.filter(u => idOf(u) !== RED.feria && isRed(u) && !u.hasKeyword('攻撃禁止') && (u.active || u.hasKeyword('行動制限'))).length;
    const dmg = 2 + extras + 1 + others;
    if (dmg >= me.opponent.life.current) return true;
    if (dmg < this.personality.comboMinDamage) return false;
    // 決着しないコンボは全員の行動権を使うので、反撃で負けるならしない
    return this.counterHp(me, new Set(field.map(u => u.id))) >= 2;
  }

  private comboStep(req: DecisionRequest, me: Player): number {
    const { specs } = req;
    const field = units(me.field);
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);
    const feria = field.find(u => idOf(u) === RED.feria);
    const kaliOnField = field.some(u => idOf(u) === RED.kali);
    if (!kaliOnField) {
      if (!feria) return find(s => s.kind === 'drive' && idOf(s.card) === RED.feria);
      if (feria.lv === 1 && canAttackNow(feria)) return find(s => s.kind === 'attack' && s.card?.id === feria.id);
      // カーリーの CP を残して並べる
      const kaliCard = me.hand.find(c => idOf(c) === RED.kali);
      const mit = me.trigger.filter(c => isRed(c) && isUnitCard(c)).length;
      if (field.length < MAX_FIELD - 1) {
        for (const id of [RED.wiener, RED.heatDragon, RED.flamey]) {
          const card = me.hand.find(c => idOf(c) === id);
          if (!card) continue;
          const cost = Math.max(card.catalog.cost - (mit > 0 ? 1 : 0), 0);
          const kaliCost = Math.max((kaliCard?.catalog.cost ?? 3) - (mit > 1 ? 1 : 0), 0);
          if (me.cp.current - cost < kaliCost) continue;
          const i = find(s => s.kind === 'drive' && idOf(s.card) === id);
          if (i >= 0) return i;
        }
      }
      return find(s => s.kind === 'drive' && idOf(s.card) === RED.kali);
    }
    // カーリーが出た後：全員でアタック
    return find(s => s.kind === 'attack');
  }

  // ---------------- 相手ターン・効果の選択 ----------------

  private block(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const attacker = req.prompt.source instanceof Unit ? req.prompt.source : undefined;
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    if (!attacker || cands.length === 0) return pass >= 0 ? pass : 0;
    const bu = toBattle;
    // このあとアタックしてきそうな相手（行動権があり、アタックできる）
    const others = units(me.opponent.field)
      .filter(u => u.id !== attacker.id && canAttackNow(u))
      .map(bu);
    const mine = units(me.field).filter(canBlock).map(bu);
    const life = me.life.current;
    let best = pass >= 0 ? pass : cands[0]?.i ?? 0;
    let bestScore = pass >= 0 ? evaluateBlock(undefined, bu(attacker), mine, others, life) : -Infinity;
    for (const c of cands) {
      const sc = evaluateBlock(bu(c.u), bu(attacker), mine, others, life);
      if (sc > bestScore + 1e-9) {
        bestScore = sc;
        best = c.i;
      }
    }
    return best;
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
      if (sid === RED.ra) return indexOf(this.raTarget(me, targets).target ?? pickDamageTarget(targets, oppCount * 2000));
      if (sid === RED.lilith) {
        // アタック時の 3000 ダメージ：リリスをブロックで倒せる相手がいれば、それを削って安全にする
        // （attackIsSafe と同じ考え方。ここがずれると相打ちのアタックになる）
        const lilith = source instanceof Unit ? source : undefined;
        const threats = lilith ? targets.filter(u => canBlock(u) && u.currentBP >= lilith.currentBP) : [];
        const top = threats.sort((a, b) => b.currentBP - a.currentBP)[0];
        if (lilith && top && top.currentBP - 3000 < lilith.currentBP) return indexOf(top);
        return indexOf(pickDamageTarget(targets, 3000));
      }
      if (sid === RED.kabuto) return indexOf(pickDamageTarget(targets, 1000));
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
        const feria = own.find(u => idOf(u) === RED.feria && u.lv === 1);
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
