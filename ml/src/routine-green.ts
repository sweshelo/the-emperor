/**
 * 規定のデッキ（緑単：神風テトラかぐや）を、規定のルーチンで回すルール型エージェント。
 * 回し方は ml/docs/green-mono-routine.md のフローチャートに従う。
 *
 * 赤単（routine.ts）と同じく、メインフェイズは上から順に判定し、行動したら最初に戻る。
 * ターンの最初に「かぐや OC」「7CP テトラ」の方針（行動指針ブロック）を決め、その手順を優先する。
 */
import type { Player } from '@/package/core/class/Player';
import { Card, Evolve, Unit } from '@/package/core/class/card';
import type { Core } from '@/package/core/index';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { CandidateSpec } from './encode';
import type { DeckList } from './decks';
import { activeStacks } from './stack-tracker';
import {
  MAX_FIELD,
  MAX_HAND,
  MAX_TRIGGER,
  attackKeepsSafe,
  attackThreats,
  canAttackNow,
  canBlock,
  chooseBlock,
  isUnitCard,
  lethalNow,
  pickDamageTarget,
  units,
} from './routine-common';

const GREEN_COLOR = 4;

/** カードID（同名の別版があるものは、判定にカード名を使う） */
export const GREEN = {
  brigid: 'PR-194', // 聖少女ブリギッド
  dover: '2-0-019', // ドーバーデーモン
  knight: 'SP-016', // ブロックナイト
  proud: '2-0-022', // プラウドドラゴン
  beetle: 'SP-018', // グラインドビートル
  jeanne: '2-3-128', // 戦女神ジャンヌダルク（進化）
  percival: '2-3-224', // 聖剣士パーシヴァル
  gilgamesh: '2-0-317', // 英霊王ギルガメッシュ（黄）
  atum: '2-1-020', // 万物神アトゥム
  kaguya: 'PR-062', // 次元トラベラーかぐや
  tetra: 'PR-227', // テトラクテュス
  leaf: '2-1-051', // 最後の一葉
  kamikaze: '2-0-060', // 救いの神風
  trick: 'SP-064', // トリックオアトリート
  ruin: 'ルインリード',
  guilty: 'ギルティアッシュ',
} as const;

/** 規定のデッキ（ユーザー指定のリスト。カナデ → トリックオアトリート、ミューズ → パーシヴァルに置き換え済み） */
export const GREEN_MONO_DECK: DeckList = {
  name: '神風テトラ',
  cards: [
    '2-0-317', '2-0-019', '2-0-019', '2-0-019', '2-0-022', '2-0-022', '2-0-022', '2-1-020', '2-1-020', '2-1-020',
    '2-3-128', '2-3-128', '2-3-128', 'PR-062', 'PR-062', 'PR-062', 'SP-064', 'SP-064', 'SP-064', '2-3-224',
    '2-3-224', '2-3-224', 'PR-194', 'PR-194', 'PR-194', 'SP-016', 'SP-016', 'SP-016', 'SP-018', 'SP-018',
    'SP-018', '2-0-060', '2-0-060', '2-0-060', '2-1-051', '2-1-051', '2-1-051', 'PR-227', 'PR-227', 'PR-227',
  ],
  jokers: [GREEN.ruin, GREEN.guilty],
};

type Role =
  | 'brigid'
  | 'dover'
  | 'knight'
  | 'proud'
  | 'beetle'
  | 'jeanne'
  | 'percival'
  | 'gilgamesh'
  | 'atum'
  | 'kaguya'
  | 'tetra'
  | 'leaf'
  | 'kamikaze'
  | 'trick';

const ROLE_BY_NAME = new Map<string, Role>([
  ['聖少女ブリギッド', 'brigid'],
  ['ドーバーデーモン', 'dover'],
  ['ブロックナイト', 'knight'],
  ['プラウドドラゴン', 'proud'],
  ['グラインドビートル', 'beetle'],
  ['戦女神ジャンヌダルク', 'jeanne'],
  ['聖剣士パーシヴァル', 'percival'],
  ['英霊王ギルガメッシュ', 'gilgamesh'],
  ['万物神アトゥム', 'atum'],
  ['次元トラベラーかぐや', 'kaguya'],
  ['テトラクテュス', 'tetra'],
  ['最後の一葉', 'leaf'],
  ['救いの神風', 'kamikaze'],
  ['トリックオアトリート', 'trick'],
]);

export const roleOf = (c: Card | undefined): Role | undefined => (c ? ROLE_BY_NAME.get(c.catalog.name) : undefined);
const isGreen = (c: Card): boolean => c.catalog.color === GREEN_COLOR;
const isBig = (c: Card): boolean => c instanceof Unit && c.catalog.cost >= 7;

/** 試合ごとに抽選する調整値 */
export interface GreenPersonality {
  /** 負ける可能性のあるアタックをする確率 */
  riskyAttack: number;
  /** 使える手札がこの枚数以下なら「困った時」としてかぐや OC を投げる */
  kaguyaHandMax: number;
  /** デッキ残りがこの枚数以下ならかぐや OC を投げる（ボトムで詰まらないように） */
  kaguyaDeckMax: number;
  /** デッキが 2 枚以上ある時に、一葉を使わずに温存する確率 */
  leafConserve: number;
  /** 連撃の起点にならない時に、ドーバーデーモンを出さない確率 */
  doverConserve: number;
}

export const STRICT_GREEN_PERSONALITY: GreenPersonality = {
  riskyAttack: 0,
  kaguyaHandMax: 2,
  kaguyaDeckMax: 7,
  leafConserve: 0.5,
  doverConserve: 1,
};

export function sampleGreenPersonality(rng: () => number = Math.random): GreenPersonality {
  return {
    riskyAttack: 0.05 + rng() * 0.3,
    kaguyaHandMax: 1 + Math.floor(rng() * 3),
    kaguyaDeckMax: 5 + Math.floor(rng() * 6),
    leafConserve: 0.3 + rng() * 0.6,
    doverConserve: 0.5 + rng() * 0.5,
  };
}

export interface GreenRoutineStats {
  games: number;
  /** Lv3 のかぐやを出した回数 */
  kaguya: number;
  /** 7CP テトラの方針にしたターン */
  tetraTurns: number;
  override: number;
  kamikaze: number;
  leaf: number;
  /** 一葉で 2 枚引いた回数（デッキ 1 枚以下で使った） */
  leafDouble: number;
  trick: number;
  brigid: number;
  percivalEvolve: number;
  jeanne: number;
  atum: number;
  gilgamesh: number;
  ruin: number;
  guilty: number;
  withdraw: number;
}

export const emptyGreenStats = (): GreenRoutineStats => ({
  games: 0,
  kaguya: 0,
  tetraTurns: 0,
  override: 0,
  kamikaze: 0,
  leaf: 0,
  leafDouble: 0,
  trick: 0,
  brigid: 0,
  percivalEvolve: 0,
  jeanne: 0,
  atum: 0,
  gilgamesh: 0,
  ruin: 0,
  guilty: 0,
  withdraw: 0,
});

/** デッキの計算（§2）。デッキの順番は見ず、構成（何が何枚残っているか）だけを使う */
export interface DeckCount {
  deck: number;
  /** デッキのコスト 7 以上のユニット（かぐや・アトゥム） */
  big: number;
  kaguyaDeck: number;
  tetraDeck: number;
  interceptDeck: number;
  greenUnitDeck: number;
  cost3Deck: number;
  jeanneDeck: number;
  /** 捨札の緑の枚数（神風の条件） */
  greenTrash: number;
}

export function countDeck(me: Player): DeckCount {
  const deck = me.deck;
  return {
    deck: deck.length,
    big: deck.filter(isBig).length,
    kaguyaDeck: deck.filter(c => roleOf(c) === 'kaguya').length,
    tetraDeck: deck.filter(c => c.catalog.type === 'trigger').length,
    interceptDeck: deck.filter(c => c.catalog.type === 'intercept').length,
    greenUnitDeck: deck.filter(c => isGreen(c) && isUnitCard(c)).length,
    cost3Deck: deck.filter(c => c instanceof Unit && c.catalog.cost === 3).length,
    jeanneDeck: deck.filter(c => roleOf(c) === 'jeanne').length,
    greenTrash: me.trash.filter(isGreen).length,
  };
}

/** このターンに、コスト 2 以上の緑のカード（ユニット・インターセプト）を使ったか（連撃の条件） */
export function comboActive(core: Core, me: Player): boolean {
  return core.histories.some(
    h =>
      h.action === 'drive' &&
      h.card.owner.id === me.id &&
      h.card.catalog.cost >= 2 &&
      h.card.catalog.color === GREEN_COLOR &&
      ['unit', 'advanced_unit', 'intercept'].includes(h.card.catalog.type)
  );
}

/** 手札のかぐやで Lv3 にできるか（一番高いレベル ＋ 重ねられる枚数） */
export function kaguyaReach(hand: Card[]): number {
  const ks = hand.filter(c => roleOf(c) === 'kaguya');
  if (ks.length === 0) return 0;
  return Math.min(3, Math.max(...ks.map(c => c.lv)) + ks.length - 1);
}

/** 捨てる時の優先度（大きいほど先に捨てる）。40 以上は「捨てる用」のカード（§7.1） */
export function fodderScore(card: Card, me: Player, dc: DeckCount): number {
  const role = roleOf(card);
  const same = me.hand.filter(c => c.catalog.name === card.catalog.name).length;
  const green = isGreen(card) ? 1 : 0;
  switch (role) {
    case 'tetra':
      return dc.big === 0 ? 100 : same >= 3 ? 45 : 8;
    case 'kaguya': {
      // 手札のレベルと、デッキに残っている枚数を合わせて Lv3 に届くか
      const ks = me.hand.filter(c => roleOf(c) === 'kaguya');
      const reach = Math.max(...ks.map(c => c.lv)) + ks.length - 1 + dc.kaguyaDeck;
      return reach >= 3 ? -50 : 90 + green;
    }
    case 'trick':
      return dc.tetraDeck === 0 || dc.big === 0 ? 65 : 5;
    case 'knight':
      return dc.greenUnitDeck === 0 ? 70 + green : same >= 2 ? 42 + green : 12 + green;
    case 'kamikaze':
      return dc.greenTrash < 5 && same >= 2 ? 55 + green : 6 + green;
    case 'leaf':
      return same >= 2 ? 50 + green : 6 + green;
    case 'dover':
    case 'beetle':
    case 'proud':
      return same >= 2 ? 40 + green : 9 + green;
    case 'atum':
      return 4 + green;
    case 'jeanne':
    case 'percival':
      return same >= 2 ? 40 + green : 3 + green;
    case 'gilgamesh':
      return 2;
    case 'brigid':
      return same >= 2 ? 41 + green : 0;
    default:
      return 10;
  }
}

/** ジャンヌの進化元としての優先度（大きいほど先に使う）。ブリギッド・アトゥム・進化ユニットの上には重ねない */
function jeanneBaseScore(u: Unit): number {
  if (u instanceof Evolve) return -1;
  const active = u.active ? 0.5 : 0;
  switch (roleOf(u)) {
    case 'knight':
      return 6 + active;
    case 'kaguya':
      return 7;
    case 'dover':
      return 5 + active;
    case 'beetle':
      return 4 + active;
    case 'percival':
      return 3.5 + active;
    case 'proud':
      return 3 + active;
    case 'brigid':
    case 'atum':
    case 'jeanne':
      return -1;
    default:
      return 1 + active;
  }
}

type Mode = 'none' | 'kaguya' | 'tetra';

export class GreenRoutineAgent implements Agent {
  readonly name = 'routine-green';
  readonly record = false;
  readonly stats: GreenRoutineStats = emptyGreenStats();
  private readonly personality: GreenPersonality;
  private lastGame = '';
  /** このターンの方針（行動指針ブロック） */
  private turnKey = '';
  private mode: Mode = 'none';

  constructor(
    personality: GreenPersonality = STRICT_GREEN_PERSONALITY,
    private readonly rng: () => number = Math.random
  ) {
    this.personality = personality;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.gameId !== this.lastGame) {
      this.lastGame = req.gameId;
      this.stats.games++;
      this.turnKey = '';
      this.mode = 'none';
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
        return chooseBlock(req, me);
      case 'intercept':
        return this.intercept(req, me);
      case 'unit':
        return this.pickUnit(req, me);
      case 'card':
        return this.pickCard(req, me);
      case 'option':
        return this.pickOption(req, me);
      default:
        return this.fallback(req);
    }
  }

  // ---------------- マリガン（§1） ----------------

  private mulligan(req: DecisionRequest, me: Player): number {
    const keep = req.specs.findIndex(s => s.kind === 'mulliganKeep');
    const retry = req.specs.findIndex(s => s.kind === 'mulliganRetry');
    if (retry < 0) return keep;
    if (me.hand.some(isBig)) return retry;
    const starters = me.hand.filter(c => {
      const r = roleOf(c);
      return r === 'tetra' || r === 'trick' || (c instanceof Unit && c.catalog.cost <= 2);
    }).length;
    const hasBrigid = me.hand.some(c => roleOf(c) === 'brigid');
    return starters >= 2 || hasBrigid ? keep : retry;
  }

  // ---------------- メインフェイズ（§3） ----------------

  private main(req: DecisionRequest, me: Player): number {
    const { specs, core } = req;
    const dc = countDeck(me);
    const key = `${req.gameId}:${core.turn}`;
    // 方針はターンの最初に決めるが、方針なしのまま途中で条件がそろったら（オーバーライドで Lv3 になった等）切り替える
    if (this.turnKey !== key || this.mode === 'none') {
      const fresh = this.turnKey !== key;
      this.turnKey = key;
      this.mode = this.chooseMode(me, dc);
      if (this.mode === 'tetra' && fresh) this.stats.tetraTurns++;
      if (!fresh && this.mode === 'tetra') this.mode = 'none';
    }
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);

    // ① リーサル：全員でアタック
    if (lethalNow(me)) {
      const i = find(s => s.kind === 'attack');
      if (i >= 0) return i;
    }

    // ② オーバーライド（§4.1）
    const ov = this.overrideStep(req, me, dc);
    if (ov >= 0) {
      this.stats.override++;
      return ov;
    }

    // ③ かぐや OC の手順（§4）
    if (this.mode === 'kaguya') {
      const i = this.kaguyaStep(req, me, dc);
      if (i >= 0) return i;
    }

    // ④ ルインリード（捨てる用のカードが 2 枚ある）
    const ruin = this.ruinStep(req, me, dc);
    if (ruin >= 0) return ruin;

    // ⑤ ユニットを出す（出す前にトリガーゾーンを準備する）
    const drive = this.pickDrive(req, me, dc);
    if (drive >= 0) {
      const t = this.prepareTrigger(req, me, dc, specs[drive]?.card);
      if (t >= 0) return t;
      this.countDrive(specs[drive]);
      return drive;
    }

    // ⑥ アタック（負けないアタックだけ）
    const oppBlockers = units(me.opponent.field).filter(canBlock);
    for (const u of units(me.field).filter(canAttackNow).sort((a, b) => b.currentBP - a.currentBP)) {
      const i = find(s => s.kind === 'attack' && s.card?.id === u.id);
      if (i < 0) continue;
      const safe = attackThreats(u, oppBlockers, 0).length === 0 || this.rng() < this.personality.riskyAttack;
      if (safe && attackKeepsSafe(me, u)) return i;
    }

    // ⑦ 次のターンに備えてトリガーゾーンを埋める
    const t = this.prepareTrigger(req, me, dc, undefined);
    if (t >= 0) return t;

    return find(s => s.kind === 'turnEnd');
  }

  /** ターン最初の判断：かぐや OC か、7CP テトラか */
  private chooseMode(me: Player, dc: DeckCount): Mode {
    const hand = me.hand;
    // 盤面が強い時は OC で場を消さない（かぐやは「困った時」に使う）
    if (kaguyaReach(hand) >= 3 && !this.boardStrong(me)) {
      const cost = this.kaguyaCost(me);
      if (me.cp.current >= cost) {
        const useful = hand.filter(c => roleOf(c) !== 'kaguya' && fodderScore(c, me, dc) < 40).length;
        const kamikaze =
          dc.greenTrash >= 10 &&
          [...hand, ...me.trigger].some(c => roleOf(c) === 'kamikaze') &&
          me.cp.current >= cost + 3;
        if (useful <= this.personality.kaguyaHandMax || dc.deck <= this.personality.kaguyaDeckMax || kamikaze) {
          return 'kaguya';
        }
      }
    }
    const tetra = [...hand, ...me.trigger].some(c => roleOf(c) === 'tetra');
    if (tetra && dc.big > 0 && !hand.some(isBig) && me.cp.current >= 7) return 'tetra';
    return 'none';
  }

  /**
   * 自分の盤面が強いか：BP 5000 以上が 2 体以上いて、相手の場の BP の合計を上回る。
   * かぐやの OC は自分のユニットを全て消滅させるので、強い盤面を捨ててまで投げない
   */
  boardStrong(me: Player): boolean {
    const mine = units(me.field).filter(u => roleOf(u) !== 'kaguya');
    const strong = mine.filter(u => u.currentBP >= 5000).length;
    const sum = (us: Unit[]): number => us.reduce((a, u) => a + u.currentBP, 0);
    return strong >= 2 && sum(mine) > sum(units(me.opponent.field));
  }

  /** かぐやのコスト（軽減を置ける、または置いてあるなら −1） */
  private kaguyaCost(me: Player): number {
    const mit = this.hasMitigation(me) || (me.trigger.length < MAX_TRIGGER && this.spareMitigation(me) !== undefined);
    return mit ? 6 : 7;
  }

  private hasMitigation(me: Player): boolean {
    return me.trigger.some(c => isGreen(c) && isUnitCard(c));
  }

  /** 軽減に回してよい緑のユニット（§6.2）。かぐやは置かない。exclude は今から出すカード */
  private spareMitigation(me: Player, exclude?: Card): Card | undefined {
    const dc = countDeck(me);
    const order: Role[] = ['knight', 'beetle', 'dover', 'proud', 'atum', 'jeanne', 'percival', 'brigid'];
    const cands = me.hand.filter(
      c => c.id !== exclude?.id && isGreen(c) && isUnitCard(c) && roleOf(c) !== 'kaguya'
    );
    const rank = (c: Card): number => {
      const r = roleOf(c);
      const base = r ? order.indexOf(r) : 0;
      // 1 枚しかない大事なカードは後回し
      return base - (fodderScore(c, me, dc) >= 40 ? 10 : 0);
    };
    const sorted = cands.sort((a, b) => rank(a) - rank(b));
    const pick = sorted[0];
    if (!pick) return undefined;
    // アトゥム・ジャンヌ・パーシヴァル・ブリギッドは 2 枚以上ある時だけ
    const r = roleOf(pick);
    const keepOne: (Role | undefined)[] = ['atum', 'jeanne', 'percival', 'brigid'];
    if (keepOne.includes(r) && me.hand.filter(c => roleOf(c) === r).length < 2) return undefined;
    return pick;
  }

  private costFor(me: Player, card: Card): number {
    const mit = card.catalog.cost > 0 && isUnitCard(card) && me.trigger.some(
      c => c.catalog.color === card.catalog.color && isUnitCard(c)
    );
    return Math.max(card.catalog.cost - (mit ? 1 : 0), 0);
  }

  private countDrive(spec: CandidateSpec | undefined): void {
    const r = roleOf(spec?.card);
    if (r === 'brigid') this.stats.brigid++;
    if (r === 'jeanne') this.stats.jeanne++;
    if (r === 'atum') this.stats.atum++;
    if (r === 'gilgamesh') this.stats.gilgamesh++;
  }

  // ---------------- オーバーライド（§4.1） ----------------

  private overrideStep(req: DecisionRequest, me: Player, dc: DeckCount): number {
    const kamikazeLive = dc.greenTrash >= 10 && me.trigger.some(c => roleOf(c) === 'kamikaze');
    const free = MAX_TRIGGER - me.trigger.length;
    const inZone = (r: Role): number => me.trigger.filter(c => roleOf(c) === r).length;
    let best = -1;
    let bestScore = 0;
    req.specs.forEach((s, i) => {
      if (s.kind !== 'override' || !s.card) return;
      const r = roleOf(s.card);
      let score = 0;
      if (r === 'kaguya') score = 10;
      else if (r === 'atum') score = 8;
      else if (r === 'tetra') {
        const tetras = me.hand.filter(c => roleOf(c) === 'tetra').length + inZone('tetra');
        score = dc.big === 0 || tetras >= 3 ? 3 : 0;
      } else if (r === 'leaf' || r === 'kamikaze' || r === 'trick') score = free < 2 ? 2 : 0;
      else if (s.card instanceof Unit) score = 5;
      // デッキが 0 枚だと、引いた時に 40 枚に戻って捨札が消える（神風の条件がなくなる）
      if (dc.deck === 0 && kamikazeLive && r !== 'kaguya') score = 0;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    });
    return best;
  }

  // ---------------- かぐや OC の手順（§4） ----------------

  private kaguyaStep(req: DecisionRequest, me: Player, dc: DeckCount): number {
    const { specs } = req;
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);
    const hand = me.hand;
    const lv3 = hand.find(c => roleOf(c) === 'kaguya' && c.lv >= 3);
    // 1. Lv3 にする
    if (!lv3) {
      const ov = find(s => s.kind === 'override' && roleOf(s.card) === 'kaguya');
      if (ov >= 0) {
        this.stats.override++;
        return ov;
      }
      this.mode = 'none';
      return -1;
    }
    // 2. ギルティアッシュ：OC を止められないように、相手のトリガーゾーンを 1 枚破壊
    if (me.opponent.trigger.length > 0) {
      const g = find(s => s.kind === 'joker' && s.card?.catalog.id === GREEN.guilty);
      if (g >= 0) {
        this.stats.guilty++;
        return g;
      }
    }
    // かぐやに残す CP（軽減は直前にセットする）。神風を使うならその 3CP も残す
    const mitLater = this.hasMitigation(me) || this.spareMitigation(me) !== undefined;
    const kamikazeReady =
      dc.greenTrash >= 10 && [...hand, ...me.trigger].some(c => roleOf(c) === 'kamikaze');
    let reserve = (mitLater ? 6 : 7) + (kamikazeReady ? 3 : 0);
    if (me.cp.current < reserve) reserve = mitLater ? 6 : 7;
    if (me.cp.current < reserve) {
      this.mode = 'none';
      return -1;
    }

    // 3. かぐやの CP を残して手札を使い切る（どうせ OC で捨てる）。CP が増えるユニットから
    const oppCosts = units(me.opponent.field)
      .map(u => Math.min(u.catalog.cost, 7))
      .sort((a, b) => a - b);
    const refund = (r: Role | undefined): number => {
      if (r === 'dover') return 1;
      if (r === 'beetle') return 2;
      if (r === 'atum') return (oppCosts[0] ?? 0) + (oppCosts[1] ?? 0);
      return 0;
    };
    const fieldRoom = me.field.length < MAX_FIELD - 1;
    if (fieldRoom) {
      let bestDrive = -1;
      let bestNet = Infinity;
      specs.forEach((s, i) => {
        if (s.kind !== 'drive' || !s.card || roleOf(s.card) === 'kaguya') return;
        // 軽減は直前にセットする分を残したいので、ここでは軽減なしで数える
        const net = s.card.catalog.cost - refund(roleOf(s.card));
        if (me.cp.current - s.card.catalog.cost < 0) return;
        if (me.cp.current - net < reserve) return;
        if (net < bestNet) {
          bestNet = net;
          bestDrive = i;
        }
      });
      if (bestDrive >= 0 && !this.hasMitigation(me)) return bestDrive;
    }

    // 4. トリガーゾーンにセット（OC で捨てられない）。軽減の 1 枠は残す
    const spare = this.hasMitigation(me) ? undefined : this.spareMitigation(me);
    const keepSlot = spare ? 1 : 0;
    if (me.trigger.length < MAX_TRIGGER - keepSlot) {
      for (const r of ['kamikaze', 'leaf', 'trick', 'tetra'] as const) {
        const i = find(s => s.kind === 'triggerSet' && roleOf(s.card) === r);
        if (i >= 0) return i;
      }
    }

    // 5. 場のユニットでアタック（アタックが通りそうなら）
    const oppBlockers = units(me.opponent.field).filter(canBlock);
    for (const u of units(me.field).filter(canAttackNow)) {
      if (attackThreats(u, oppBlockers, 0).length > 0) continue;
      const i = find(s => s.kind === 'attack' && s.card?.id === u.id);
      if (i >= 0) return i;
    }

    // 6. 場のユニットを撤退させて捨札へ（OC で消滅すると捨札に行かない。ブリギッドのおしおきでかぐやが死ぬのも防ぐ）
    for (const u of units(me.field)) {
      const i = find(s => s.kind === 'withdraw' && s.card?.id === u.id);
      if (i >= 0) {
        this.stats.withdraw++;
        return i;
      }
    }

    // 7. 軽減をセット（かぐやは置かない）
    if (spare && me.trigger.length < MAX_TRIGGER && me.cp.current < 7 + (kamikazeReady ? 3 : 0)) {
      const i = find(s => s.kind === 'triggerSet' && s.card?.id === spare.id);
      if (i >= 0) return i;
    }

    // 8. Lv3 のかぐやを出す
    const d = find(s => s.kind === 'drive' && s.card?.id === lv3.id);
    if (d >= 0) {
      this.stats.kaguya++;
      this.mode = 'none';
      return d;
    }
    this.mode = 'none';
    return -1;
  }

  // ---------------- ユニットを出す（§3 / §7） ----------------

  private pickDrive(req: DecisionRequest, me: Player, dc: DeckCount): number {
    const { specs, core } = req;
    const oppField = units(me.opponent.field);
    const field = units(me.field);
    const cp = me.cp.current;
    const driveOf = (r: Role): number =>
      specs.findIndex(s => s.kind === 'drive' && roleOf(s.card) === r && !(roleOf(s.card) === 'kaguya'));
    const onField = (r: Role): boolean => field.some(u => roleOf(u) === r);
    const combo = comboActive(core, me);

    // 7CP テトラ：まず安いユニットでテトラを踏む（7CP を引いた後の CP を残す）
    const tetraReady = me.trigger.some(c => roleOf(c) === 'tetra') || me.hand.some(c => roleOf(c) === 'tetra');
    if (this.mode === 'tetra' && tetraReady && !me.hand.some(isBig)) {
      for (const r of ['dover', 'knight', 'brigid', 'beetle', 'proud'] as const) {
        const i = driveOf(r);
        if (i >= 0) return i;
      }
    }

    // ブリギッド（場にいなければ。以後のコスト 2 以上のユニットでおしおき）
    if (!onField('brigid')) {
      const i = driveOf('brigid');
      if (i >= 0) return i;
    }

    // パーシヴァル（デッキにジャンヌがあれば進化、なければ BP 減少）
    if (oppField.length > 0 || dc.jeanneDeck > 0) {
      const i = driveOf('percival');
      if (i >= 0) return i;
    }

    // ジャンヌ（進化元：ブロックナイト ＞ ドーバー ＞ …。ブリギッドは残す）
    let jeanne = -1;
    let jeanneScore = -Infinity;
    specs.forEach((s, i) => {
      if (s.kind !== 'evolve' || roleOf(s.card) !== 'jeanne' || !(s.card2 instanceof Unit)) return;
      const sc = jeanneBaseScore(s.card2);
      if (sc >= 0 && sc > jeanneScore) {
        jeanneScore = sc;
        jeanne = i;
      }
    });
    if (jeanne >= 0) return jeanne;

    // アトゥム（相手にユニットがいれば CP が戻る）
    if (oppField.length > 0) {
      const i = driveOf('atum');
      if (i >= 0) return i;
    }

    // ギルガメッシュ（相手が 2 体以上、または Lv3 以上がいる）
    if (oppField.length >= 2 || oppField.some(u => u.lv >= 3)) {
      const i = driveOf('gilgamesh');
      if (i >= 0) return i;
    }

    // ドーバーデーモン：連撃の起点として、後に出すコスト 3 以上のユニットがある時
    const dover = driveOf('dover');
    if (dover >= 0 && !combo) {
      const card = specs[dover]?.card;
      const after = cp - (card ? this.costFor(me, card) : 2) + 1;
      const follower = me.hand.some(c => {
        const r = roleOf(c);
        return (r === 'proud' || r === 'beetle' || r === 'percival' || r === 'jeanne') && c.catalog.cost <= after;
      });
      if (follower) return dover;
    }

    // プラウドドラゴン（連撃で BP −5000）
    if (combo && oppField.length > 0) {
      const i = driveOf('proud');
      if (i >= 0) return i;
    }

    // グラインドビートル（CP+2、連撃なら 1 枚引く）
    {
      const i = driveOf('beetle');
      if (i >= 0) return i;
    }

    // 相手の場が空でも、CP が余るならアトゥム（アタッカー）
    {
      const i = driveOf('atum');
      if (i >= 0) return i;
    }

    // ブロックナイト（デッキに緑のユニットが残っている時の置き役）
    if (dc.greenUnitDeck > 0 && me.hand.length < MAX_HAND) {
      const i = driveOf('knight');
      if (i >= 0) return i;
    }

    // ドーバーデーモン（起点にならない時は温存。ドロー源が多い・手札が少ない時は出す）
    if (
      dover >= 0 &&
      (combo || me.hand.length <= 2 || field.length === 0 || this.rng() >= this.personality.doverConserve)
    ) {
      return dover;
    }

    // CP が余った：次のターンのアタッカー・壁を出す（パーシヴァル ＞ プラウドドラゴン ＞ ギルガメッシュ）
    if (field.length < 4) {
      for (const r of ['percival', 'proud'] as const) {
        const i = driveOf(r);
        if (i >= 0) return i;
      }
      if (field.length <= 1) {
        const i = driveOf('gilgamesh');
        if (i >= 0) return i;
      }
    }
    return -1;
  }

  // ---------------- トリガーゾーンの準備（§6） ----------------

  /** これから出すカード（next）の前に置くもの。next が無い時は、次のターンに備えて置く */
  private prepareTrigger(req: DecisionRequest, me: Player, dc: DeckCount, next: Card | undefined): number {
    if (me.trigger.length >= MAX_TRIGGER) return -1;
    const find = (r: Role): number => req.specs.findIndex(s => s.kind === 'triggerSet' && roleOf(s.card) === r);
    const inZone = (r: Role): number => me.trigger.filter(c => roleOf(c) === r).length;

    if (dc.big > 0 && inZone('tetra') < 2) {
      const i = find('tetra');
      if (i >= 0) return i;
    }
    if (dc.greenTrash >= 10 && inZone('kamikaze') < 2) {
      const i = find('kamikaze');
      if (i >= 0) return i;
    }
    if (inZone('trick') < 1) {
      const i = find('trick');
      if (i >= 0) return i;
    }
    if (inZone('leaf') < (dc.deck <= 3 ? 2 : 1)) {
      const i = find('leaf');
      if (i >= 0) return i;
    }
    // 軽減：出したいユニットが、軽減があれば出せる時
    if (next && !this.hasMitigation(me) && isGreen(next)) {
      const cost = next.catalog.cost;
      if (cost > me.cp.current && cost - 1 <= me.cp.current) {
        const spare = this.spareMitigation(me, next);
        if (spare) {
          const i = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === spare.id);
          if (i >= 0) return i;
        }
      }
    }
    if (!next) {
      // 次のターンの準備：残りの一葉・神風（捨札が近い時）・軽減 1 枚
      if (dc.greenTrash >= 7) {
        const i = find('kamikaze');
        if (i >= 0) return i;
      }
      if (!this.hasMitigation(me)) {
        const spare = this.spareMitigation(me);
        if (spare && fodderScore(spare, me, dc) >= 40) {
          const i = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === spare.id);
          if (i >= 0) return i;
        }
      }
    }
    return -1;
  }

  // ---------------- ルインリード（§7.3） ----------------

  private ruinStep(req: DecisionRequest, me: Player, dc: DeckCount): number {
    const i = req.specs.findIndex(s => s.kind === 'joker' && s.card?.catalog.id === GREEN.ruin);
    if (i < 0) return -1;
    // かぐや OC の前で相手のトリガーゾーンにカードがある時は、ギルティアッシュに回す（ジョーカーは 1 ターン 1 回）
    if (this.mode === 'kaguya' && me.opponent.trigger.length > 0) return -1;
    const fodder = me.hand.filter(c => fodderScore(c, me, dc) >= 40).length;
    const stuck = me.hand.length >= 2 && me.hand.every(c => fodderScore(c, me, dc) >= 40 || roleOf(c) === 'kaguya');
    if (fodder >= 2 || stuck) {
      this.stats.ruin++;
      return i;
    }
    return -1;
  }

  // ---------------- インターセプト（§6.1 / §6.3） ----------------

  /**
   * いま解決中の「自分のユニットが出た」スタックの、出たユニット。
   * 対戦サーバ経由（live）ではスタックが見えないので、自分の場に最後に出たユニットで代用する
   */
  private enteringUnit(core: Core, me: Player): Unit | undefined {
    const stacks = [...activeStacks(core)].reverse();
    const st = stacks.find(s => s.type === 'drive' && s.target instanceof Unit && s.target.owner.id === me.id);
    if (st?.target instanceof Unit) return st.target;
    return units(me.field).at(-1);
  }

  private intercept(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const pick = (r: Role): number => req.specs.findIndex(s => s.kind === 'pick' && roleOf(s.card) === r);
    const dc = countDeck(me);
    // 対戦サーバ経由（live）では起点のイベントが届かない。自分のターンなら「自分のユニットが出た」とみなす
    const myTurn = req.core.getTurnPlayer().id === me.id;
    const event = req.prompt.event ?? (myTurn ? 'drive' : undefined);
    const handRoom = me.hand.length < MAX_HAND;

    if (event === 'drive') {
      const entering = this.enteringUnit(req.core, me);
      const kaguyaOC = roleOf(entering) === 'kaguya' && (entering?.lv ?? 0) >= 3;
      // 神風を先に使う（一葉でデッキが切れると、捨札が消えて条件がなくなる）
      const kamikaze = pick('kamikaze');
      if (kamikaze >= 0 && me.cp.current >= 3 && me.cp.current <= 10) {
        this.stats.kamikaze++;
        return kamikaze;
      }
      // Lv3 のかぐやが出た時は、引いたカードを OC で捨てるので使わない
      if (kaguyaOC) return pass >= 0 ? pass : 0;
      // トリトリ：デッキのテトラを引く（テトラから 7CP を引ける時だけ）
      const trick = pick('trick');
      if (trick >= 0 && handRoom && dc.tetraDeck > 0 && dc.big > 0) {
        this.stats.trick++;
        return trick;
      }
      // 一葉：デッキ 1 枚以下で 2 枚引くのが最大効果
      const leaf = pick('leaf');
      if (leaf >= 0 && handRoom) {
        const leaves = me.trigger.filter(c => roleOf(c) === 'leaf').length;
        // デッキが多い時は温存しても 2 枚引きに届かないので、そのまま使う
        const use =
          dc.deck > 8 ||
          dc.deck <= 1 ||
          (leaves >= 2 && dc.deck === 2) ||
          me.hand.length <= 2 ||
          this.rng() >= this.personality.leafConserve;
        if (use) {
          this.stats.leaf++;
          if (dc.deck <= 1) this.stats.leafDouble++;
          return leaf;
        }
      }
      return pass >= 0 ? pass : 0;
    }
    if (event === 'playerAttack') {
      const trick = pick('trick');
      if (trick >= 0 && handRoom) {
        this.stats.trick++;
        return trick;
      }
    }
    if (event === 'win') {
      const trick = pick('trick');
      if (trick >= 0 && handRoom && dc.interceptDeck > 0) {
        this.stats.trick++;
        return trick;
      }
    }
    return pass >= 0 ? pass : 0;
  }

  // ---------------- 効果の選択 ----------------

  /** ブリギッドの捨てるカード・ルインリードの 2 枚・ギルティアッシュの対象 */
  private pickCard(req: DecisionRequest, me: Player): number {
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card ? [{ i, c: s.card }] : []));
    if (cands.length === 0) return this.fallback(req);
    // 相手のカード（ギルティアッシュ）：インターセプト ＞ トリガー
    if (cands.every(x => x.c.owner.id !== me.id)) {
      const ic = cands.find(x => x.c.catalog.type === 'intercept');
      return (ic ?? cands[0])?.i ?? 0;
    }
    const dc = countDeck(me);
    const mine = cands.filter(x => x.c.owner.id === me.id);
    const best = mine.sort((a, b) => fodderScore(b.c, me, dc) - fodderScore(a.c, me, dc))[0];
    return best?.i ?? cands[0]?.i ?? 0;
  }

  /** 選略：ギルガメッシュ（沈黙優先、Lv3 以上が半分以上なら破壊）・パーシヴァル（ジャンヌがデッキにあれば進化） */
  private pickOption(req: DecisionRequest, me: Player): number {
    const r = roleOf(req.prompt.source);
    const opts = req.specs.flatMap((s, i) => (s.kind === 'pick' ? [{ i, opt: s.optionIndex ?? i }] : []));
    const at = (opt: number): number => opts.find(o => o.opt === opt)?.i ?? opts[0]?.i ?? 0;
    if (r === 'gilgamesh') {
      const opp = units(me.opponent.field);
      const lv3 = opp.filter(u => u.lv >= 3).length;
      return lv3 * 2 >= opp.length && lv3 > 0 ? at(0) : at(1);
    }
    if (r === 'percival') {
      if (countDeck(me).jeanneDeck > 0) {
        this.stats.percivalEvolve++;
        return at(0);
      }
      return at(1);
    }
    return opts[Math.floor(this.rng() * opts.length)]?.i ?? 0;
  }

  private pickUnit(req: DecisionRequest, me: Player): number {
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    if (cands.length === 0) return this.fallback(req);
    const source = req.prompt.source;
    const r = roleOf(source);
    const mine = cands.filter(c => c.u.owner.id === me.id);
    const theirs = cands.filter(c => c.u.owner.id !== me.id);
    const indexOf = (u: Unit | undefined): number => cands.find(c => c.u.id === u?.id)?.i ?? cands[0]?.i ?? 0;

    if (theirs.length > 0 && mine.length === 0) {
      const targets = theirs.map(c => c.u);
      const byBP = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
      if (r === 'brigid' && source?.owner.id === me.id) return indexOf(this.oshiokiTarget(req.core, me, targets));
      if (r === 'proud') return indexOf(pickDamageTarget(targets, 5000));
      if (r === 'jeanne' && source instanceof Unit) return indexOf(pickDamageTarget(targets, source.currentBP));
      if (r === 'percival') {
        const heroes = units(me.field).filter(u => u.catalog.species?.includes('英雄')).length;
        return indexOf(pickDamageTarget(targets, heroes * 2000));
      }
      if (source?.owner.id === me.id) return indexOf([...targets].sort(byBP)[0]);
      // 相手の効果で相手ユニットを選ぶ
      return indexOf(pickDamageTarget(targets, 1000));
    }
    if (mine.length > 0 && theirs.length === 0) {
      const own = mine.map(c => c.u);
      if (source && source.owner.id !== me.id) {
        // 相手の効果で自分のユニットを選ばされる：失って困らないもの（ブリギッド・ジャンヌは最後）
        const keep = (u: Unit): number => (roleOf(u) === 'brigid' || roleOf(u) === 'jeanne' ? 10 : 0);
        return indexOf([...own].sort((a, b) => keep(a) - keep(b) || a.catalog.cost - b.catalog.cost)[0]);
      }
      return indexOf([...own].sort((a, b) => b.currentBP - a.currentBP)[0]);
    }
    return cands[0]?.i ?? 0;
  }

  /** ブリギッドの風のおしおき（§7.1）：出たユニットと BP をぶつける相手 */
  private oshiokiTarget(core: Core, me: Player, targets: Unit[]): Unit | undefined {
    const entering = this.enteringUnit(core, me);
    const byBP = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
    if (!entering) return [...targets].sort((a, b) => a.currentBP - b.currentBP)[0];
    const x = entering.currentBP;
    // ジャンヌは効果ダメージを受けず、その分 BP が上がる：一番強い相手に
    if (roleOf(entering) === 'jeanne') return [...targets].sort(byBP)[0];
    const survive = targets.filter(u => u.currentBP < x).sort(byBP)[0];
    if (survive) return survive;
    const trade = targets.filter(u => u.currentBP === x).sort(byBP)[0];
    if (trade && roleOf(entering) !== 'kaguya') return trade;
    return [...targets].sort((a, b) => a.currentBP - b.currentBP)[0];
  }
}
