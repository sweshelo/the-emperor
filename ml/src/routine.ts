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
  /** 人身御供を使う基準：相手の上位 2 体の BP 合計 ÷ 自分の場の BP 合計 がこれ以上 */
  sacrificeRatio: number;
}

export const STRICT_PERSONALITY: RoutinePersonality = {
  riskyAttack: 0,
  raConserve: 0.8,
  comboMinDamage: 4,
  sacrificeRatio: 1.5,
};

export function samplePersonality(rng: () => number = Math.random): RoutinePersonality {
  return {
    riskyAttack: 0.05 + rng() * 0.3,
    raConserve: rng() * 0.6,
    comboMinDamage: 4 + Math.floor(rng() * 4),
    sacrificeRatio: 1 + rng() * 1.5,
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
}

export const emptyRoutineStats = (): RoutineStats => ({
  games: 0,
  combos: 0,
  lilith: 0,
  ra: 0,
  tower: 0,
  sacrifice: 0,
  asmodeus: 0,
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

export class RoutineAgent implements Agent {
  readonly name = 'routine';
  readonly record = false;
  readonly stats: RoutineStats = emptyRoutineStats();
  private readonly personality: RoutinePersonality;
  /** コンボ中の試合とターン（`${gameId}:${turn}`） */
  private comboKey = '';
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
      if (triggerFree >= 2) {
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
      if (target.killable || this.rng() >= this.personality.raConserve) {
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
      if (i >= 0 && this.attackIsSafe(lilith, oppBlockers, 3000)) return i;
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

    // ⑧ アスモデウス：焼いた数が得になる時
    const asmo = driveOf(RED.asmodeus);
    if (asmo >= 0) {
      const dmg = me.trash.filter(isRed).length * 500;
      const killed = oppField.filter(u => u.currentBP <= dmg).length;
      const lost = field.filter(u => u.currentBP <= dmg).length;
      if (killed >= 2 || (killed >= 1 && killed > lost) || (oppField.length === 0 && me.trash.length >= 10)) {
        this.stats.asmodeus++;
        return asmo;
      }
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
      if (this.attackIsSafe(u, oppBlockers, dmg)) return i;
    }

    // ⑫ トリガーゾーン
    // 人身御供は自分の場も消えるので、ターンの最後にセットする（発動するかは相手ターンの開始時に決める）
    if (oppField.some(isProblem) || walls.some(u => !u.hasKeyword('加護'))) {
      const sacrificeSet = find('triggerSet', s => idOf(s.card) === RED.sacrifice);
      if (sacrificeSet >= 0 && this.sacrificeWorth(me, oppField)) return sacrificeSet;
    }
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
    if (cp < 6) order.push(RED.asmodeus);
    order.push(RED.flamey);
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

  /** 人身御供（自分の場も消える）を使う価値があるか */
  private sacrificeWorth(me: Player, oppField: Unit[]): boolean {
    const mine = units(me.field).reduce((a, u) => a + u.currentBP, 0);
    const top2 = [...oppField]
      .filter(u => !u.hasKeyword('加護'))
      .sort((a, b) => b.currentBP - a.currentBP)
      .slice(0, 2)
      .reduce((a, u) => a + u.currentBP + (isProblem(u) ? 5000 : 0), 0);
    return mine === 0 || top2 >= mine * this.personality.sacrificeRatio;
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
    return dmg >= me.opponent.life.current || dmg >= this.personality.comboMinDamage;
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
    const aBP = attacker?.currentBP ?? 0;
    const value = (u: Unit): number => u.catalog.cost + (u instanceof Evolve ? 3 : 0) + (u.isCopy ? -1 : 0);
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    // 勝てるブロック：一番安いもの
    const winners = cands.filter(c => c.u.currentBP > aBP).sort((a, b) => value(a.u) - value(b.u));
    if (winners[0]) return winners[0].i;
    // 相打ち：相手の方が高価なら
    const trades = cands.filter(c => c.u.currentBP === aBP && attacker && value(c.u) < value(attacker));
    if (trades[0]) return trades[0].i;
    // ライフが危ない時は一番安いユニットで受ける
    if (me.life.current <= 2) {
      const chump = [...cands].sort((a, b) => value(a.u) - value(b.u))[0];
      if (chump) return chump.i;
    }
    return pass >= 0 ? pass : 0;
  }

  private intercept(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const sacrifice = req.specs.findIndex(s => idOf(s.card) === RED.sacrifice);
    if (sacrifice >= 0 && this.sacrificeWorth(me, units(me.opponent.field))) {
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
      if (sid === RED.lilith) return indexOf(pickDamageTarget(targets, 3000));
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
