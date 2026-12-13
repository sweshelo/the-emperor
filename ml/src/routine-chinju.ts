/**
 * 珍獣（Lv3 展開）の基本ルーチン。回し方の出典と考え方は ml/docs/chinju-routine.md（ユーザーの回答）。
 *
 * 骨格は他のルーチンと同じで、判断の文脈で分け、メインフェイズは上から順に判定して、行動したら最初に戻る。
 * このデッキの判断の中心は「この召喚で手札がどれだけ増えるか」の見積もり（サーチをドローより先に、溢れを避ける）。
 * ブロック・効果の対象（ユニット）・選択肢は汎用ルーチンに任せる。
 */
import type { Player } from '@/package/core/class/Player';
import { Card, Unit } from '@/package/core/class/card';
import type { Core } from '@/package/core/index';
import { JOKER_GAUGE_AMOUNT } from '@/submodule/suit/constant/joker';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { DeckList } from './decks';
import {
  MAX_FIELD,
  MAX_HAND,
  MAX_TRIGGER,
  attackKeepsSafe,
  attackThreats,
  canAttackNow,
  canBlock,
  counterHp,
  isUnitCard,
  lethalAttacker,
  units,
} from './routine-common';
import { GenericRoutineAgent, STRICT_GENERIC_PERSONALITY } from './routine-generic';
import { registryDeck } from './deck-registry';
import { appendFileSync } from 'node:fs';

/** 調査用: CHINJU_STATS=<path> で、ターンの最初と私怒の発動を JSONL で書き出す */
function stat(rec: Record<string, unknown>): void {
  const path = process.env.CHINJU_STATS;
  if (path) appendFileSync(path, JSON.stringify({ pid: process.pid, ...rec }) + '\n');
}

// ---------------- デッキ ----------------

/**
 * 切り分け用: CHINJU_OFF=finish,rush,charge,search,merge,swing,slot,leaf,save,mit,chain,keep,room2,kapa,pairpick,split（strict は CHINJU_ON） で個別に止める（Codex レビュー 2026-12-13）
 */
const CHINJU_OFF = new Set((process.env.CHINJU_OFF ?? '').split(','));
/** 既定では切っておく規則（CHINJU_ON=strict で入れる）。strict は測ると勝率が下がった（11.6% → 9.0%） */
const DEFAULT_OFF = new Set(['strict']);
const CHINJU_ON = new Set((process.env.CHINJU_ON ?? '').split(','));
const on = (name: string): boolean => (DEFAULT_OFF.has(name) ? CHINJU_ON.has(name) : !CHINJU_OFF.has(name));

export const CHINJU = {
  nicola: '2-0-007',
  makigai: '2-3-011',
  rina: 'SP-012',
  dover: '2-0-019',
  blockKnight: 'SP-016',
  nyazard: '2-0-025',
  kaguya: '2-0-038',
  kapa: '2-0-121',
  leaf: '2-1-051',
  garden: '2-0-148',
  encounter: '2-2-057',
  anger: '2-3-240',
  flower: '1-4-041',
  school: 'SP-025',
  ruin: 'ルインリード',
  ark: 'アブソリュート・アーク',
} as const;

/** 規定のデッキ（中身は台帳 ml/data/decks.jsonl の chinju） */
export const CHINJU_DECK: DeckList = registryDeck('chinju');

const YELLOW = 2;
const BLUE = 3;
const GREEN = 4;
const PURPLE = 5;

/** 援軍で手札に加える色 */
const REINFORCE: Record<string, number> = { [CHINJU.makigai]: BLUE, [CHINJU.blockKnight]: GREEN, [CHINJU.nyazard]: PURPLE };

const idOf = (c: Card): string => c.catalog.id;
/** OC して出す前提のユニット（Lv3 未満では出さない。ユーザー） */
const OC_PREMISE = new Set<string>([CHINJU.kapa, CHINJU.rina]);

/** card を含めて、同名のカード（手札・デッキ）で Lv3 を作れるか */
function canMakeLv3Including(me: Player, card: Card): boolean {
  const levels =
    me.hand.filter(c => sameName(c, card)).reduce((n, c) => n + Math.max(1, c.lv), 0) +
    (me.hand.some(c => c.id === card.id) ? 0 : Math.max(1, card.lv)) +
    me.deck.filter(c => sameName(c, card)).length;
  return levels >= 3;
}

/** 同名のカード（手札・デッキ）で Lv3 を作れるか。card 自身を除いて数える */
function canStillMakeLv3(me: Player, card: Card): boolean {
  const levels =
    me.hand.filter(c => c.id !== card.id && sameName(c, card)).reduce((n, c) => n + Math.max(1, c.lv), 0) +
    me.deck.filter(c => sameName(c, card)).length;
  return levels >= 3;
}

/**
 * 軽減に使うときの損（小さいほど先に使う。undefined は使わない）。ユーザー:
 * - OC 効果を発動させるのが目的のユニット（カパじい・リーナ）は、原則として軽減に使わない。
 *   ただし OC を済ませて手札に戻った時など、OC を作るペアが足りない（同名で Lv3 を作れない）なら、軽減の対象として重く見る
 * - かぐやは紫ゲージ 2 以上なら軽減行き
 */
function mitigationLoss(me: Player, card: Card): number | undefined {
  if (!isUnitCard(card)) return undefined;
  const id = idOf(card);
  if (id === CHINJU.kaguya) return (me.purple ?? 0) >= 2 ? 0 : undefined;
  // デッキに残っている同名と合わせて（このカードを含めて）OC できるなら刺さない
  if (OC_PREMISE.has(id)) return canMakeLv3Including(me, card) ? undefined : 0.2;
  // 私を怒らせるなで場のユニットが手札に戻る時、同名の手札はオーバーライドの相手になる（ユーザー）
  return chinjuKeepValue(me, card) + (angerComing(me) && units(me.field).some(u => sameName(u, card)) ? 1.5 : 0);
}
/**
 * 場から外す（撤退・ブロック）時の、色の損。フラワーアレンジメントは場の 4 色で発動する（ユーザー）。
 * 黄と青は 6 枚ずつしか無く、任意に出せるのはサーチャー各 3 枚なので、場で唯一の黄・青は残す。緑は多いので先に外す。
 * 紫はナイトガーデン・未知・私怒に要るので、唯一の紫も残す。アレンジメントがもう無い（手札・ゾーン・デッキに無い）なら色は見ない
 */
function colorLoss(me: Player, u: Unit): number {
  const flowerLeft = [...me.hand, ...me.trigger, ...me.deck].some(c => idOf(c) === CHINJU.flower);
  const color = colorOf(u);
  const only = !units(me.field).some(f => f.id !== u.id && colorOf(f) === color);
  if (color === PURPLE) return only ? 1 : 0.2;
  if (!flowerLeft) return 0;
  if (color === YELLOW || color === BLUE) return only ? 1.2 : 0.3;
  return 0; // 緑
}

/**
 * 最後の一葉を今使わずに待つか（ユーザー）。一葉はデッキ 1 枚以下なら 2 枚引けるので、デッキが少ない時は
 * 先に他のカードで引いてデッキを 1 枚以下にしてから使う（デッキ 2 枚ならドーバーデーモンなど 1 枚引くユニットを先に出す）。
 * 出たユニット自身の効果がトリガー・インターセプトより先に解決する（ユーザー）。entering（これから出すユニット）があれば、
 * その効果で引いた後のデッキで見る。インターセプトの時点では、出たユニットの効果はもう済んでいるので entering は渡さない
 */
function leafWait(me: Player, entering: Card | undefined): boolean {
  const own = entering ? estimateDrive(me, entering) : undefined;
  const deck = me.deck.length - (own ? own.ownDraws : 0);
  if (deck <= 1 || deck > 4) return false;
  const need = deck - 1; // デッキを 1 枚にするのに要る枚数
  const cp = me.cp.current - (entering ? driveCost(me, entering) : 0);
  // このあと出せる、引く・サーチするユニット（オーバーライドも 1 枚引く）
  const other = me.hand
    .filter(c => c.id !== entering?.id && isUnitCard(c) && driveCost(me, c) <= cp)
    .map(c => estimateDrive(me, c))
    .reduce((n, e) => n + e.ownDraws, 0);
  const overrides = me.hand.filter(c => c.id !== entering?.id && me.hand.some(h => h.id !== c.id && sameName(h, c))).length;
  return other + overrides >= need;
}

/** 私を怒らせるなで場が手札に戻りそうか（私怒を持っていて紫ゲージ 3 以上） */
function angerComing(me: Player): boolean {
  return (me.purple ?? 0) >= 3 && [...me.hand, ...me.trigger].some(c => idOf(c) === CHINJU.anger);
}

/** 待避（トリガーゾーンに置く）してよいか。ユニットは軽減に使ってよいものだけ（OC できるカパじい・リーナ、紫 1 以下のかぐやは置かない） */
function stashable(_me: Player, card: Card): boolean {
  // 退避のために軽減（ユニット）を置かない。退避はインターセプト、次いでトリガー（ユーザー）。
  // 私を怒らせるなは撃つ直前まで手札に残す（トリガーゾーンは破壊の対象）
  return !isUnitCard(card) && card.catalog.type !== 'joker' && idOf(card) !== CHINJU.anger;
}
/** 退避する順（小さいほど先）: インターセプト、次いでトリガー。同じ種類ならいらないもの（keepValue の低いもの）から */
function stashOrder(me: Player, card: Card): number {
  return (card.catalog.type === 'intercept' ? 0 : 100) + chinjuKeepValue(me, card);
}
const isChinju = (c: Card): boolean => c.catalog.species?.includes('珍獣') ?? false;
const colorOf = (c: Card): number => c.catalog.color;
const sameName = (a: Card, b: Card): boolean => a.catalog.name === b.catalog.name;

// ---------------- 性格（手本に幅を持たせる） ----------------

export interface ChinjuPersonality {
  /** ドローだけの召喚を、サーチできる召喚が残っている時に割り引く率（1 で割り引かない） */
  drawWhileSearch: number;
  /** 溢れて引けない 1 枚の損 */
  wastePenalty: number;
  /**
   * ユーザーの「ユニットは使い捨て」のブロック（ChinjuRoutineAgent.block）を使う。
   * false なら汎用ルーチンのブロック。測ると汎用の方が勝率が高かった（docs/chinju-routine.md）ので既定は false。実験用に残す
   */
  disposableBlock: boolean;
  /** オーバーライドできる時は、召喚より先にする（ユーザー: 上手い人の動画）。デッキが 1 枚以下で一葉がある時は待つ */
  overrideFirst: boolean;
  /** 召喚の評価で、CP の増減 1 あたりの重み（ドーバーデーモン・ナイトガーデン・未知との遭遇で CP を増やして回す） */
  cpWeight: number;
  /** 軽減を置く基準: このターンに出せる価値の増分が「これ + 0.3 × カードの価値」を超えたら置く */
  mitigateMargin: number;
}

const BASE_CHINJU_PERSONALITY: ChinjuPersonality = {
  drawWhileSearch: 0.5,
  wastePenalty: 1,
  disposableBlock: false,
  overrideFirst: false, // 測ると同デッキ −8%・緑単 −6%（有意ではない）。docs/chinju-routine.md
  cpWeight: 0.15,
  mitigateMargin: 1,
};

/** 実験用: 環境変数 CHINJU_PERSONALITY（JSON）で性格の値を上書きする */
function personalityFromEnv(base: ChinjuPersonality): ChinjuPersonality {
  const raw = process.env.CHINJU_PERSONALITY;
  if (!raw) return base;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) return base;
  const get = (k: string): unknown => Object.getOwnPropertyDescriptor(parsed, k)?.value;
  const num = (k: string, d: number): number => {
    const v = get(k);
    return typeof v === 'number' ? v : d;
  };
  const bool = (k: string, d: boolean): boolean => {
    const v = get(k);
    return typeof v === 'boolean' ? v : d;
  };
  return {
    drawWhileSearch: num('drawWhileSearch', base.drawWhileSearch),
    wastePenalty: num('wastePenalty', base.wastePenalty),
    disposableBlock: bool('disposableBlock', base.disposableBlock),
    overrideFirst: bool('overrideFirst', base.overrideFirst),
    cpWeight: num('cpWeight', base.cpWeight),
    mitigateMargin: num('mitigateMargin', base.mitigateMargin),
  };
}

export const STRICT_CHINJU_PERSONALITY: ChinjuPersonality = personalityFromEnv(BASE_CHINJU_PERSONALITY);

export function sampleChinjuPersonality(rng: () => number = Math.random): ChinjuPersonality {
  return {
    ...STRICT_CHINJU_PERSONALITY,
    drawWhileSearch: 0.35 + rng() * 0.3,
    wastePenalty: 0.8 + rng() * 0.4,
  };
}

// ---------------- 盤面の見積もり ----------------

/** 自分の場の色の集合（無色は数えない） */
function fieldColors(field: Card[], extra?: Card): Set<number> {
  const colors = new Set<number>();
  for (const u of [...field, ...(extra ? [extra] : [])]) {
    const c = colorOf(u);
    if (c >= 1 && c <= 5) colors.add(c);
  }
  return colors;
}

/** デッキに残る、援軍で引ける色のユニットの数 */
const deckUnitsOfColor = (me: Player, color: number): number =>
  me.deck.filter(c => isUnitCard(c) && colorOf(c) === color).length;
const deckChinju = (me: Player): number => me.deck.filter(c => isUnitCard(c) && isChinju(c)).length;

/** 手札のユニットを出す時のコスト（同色の軽減がトリガーゾーンにあれば 1 下がる） */
function driveCost(me: Player, card: Card): number {
  const mitigated = me.trigger.some(t => isUnitCard(t) && colorOf(t) === colorOf(card));
  return Math.max(0, card.currentCost - (mitigated ? 1 : 0));
}

/** 召喚 1 回の見積もり */
export interface DriveEstimate {
  card: Card;
  cost: number;
  /** サーチ（デッキの特定のカードを手札へ）・回収 */
  searches: number;
  /** ドロー（オーバーライドを除く） */
  draws: number;
  /** 出たユニット自身の効果（OC 効果を除く）で引く・サーチする枚数。トリガー・インターセプトより先に解決する */
  ownDraws: number;
  /** 引けた分（手札の上限まで） */
  gained: number;
  /** 手札が溢れて引けない分 */
  waste: number;
  cpGain: number;
  purpleGain: number;
  /** Lv3 で出て OC し、このターンにアタックできる */
  attacker: boolean;
  /** かぐやが手札に戻る */
  returns: boolean;
}

/**
 * card を今出したら何が起きるかを見積もる。自分の効果・トリガーゾーンのトリガー（必ず発動）・
 * インターセプト（使う前提。私怒は数えない）を数える。サーチはデッキに対象がある分だけ。
 */
export function estimateDrive(me: Player, card: Card): DriveEstimate {
  const cost = driveCost(me, card);
  const id = idOf(card);
  const lv3 = card.lv >= 3;
  const purple = me.purple ?? 0;
  const colorsAfter = fieldColors(me.field, card);
  const chinjuAfter = units(me.field).filter(isChinju).length + (isChinju(card) ? 1 : 0);
  let chinjuLeft = deckChinju(me);
  let searches = 0;
  let draws = 0;
  let cpGain = 0;
  let purpleGain = 0;
  let returns = false;

  // 出たユニット自身
  const reinforce = REINFORCE[id];
  if (reinforce !== undefined && deckUnitsOfColor(me, reinforce) > 0) {
    searches += 1;
  }
  if (id === CHINJU.dover) {
    draws += 1;
    cpGain += 1;
  }
  if (id === CHINJU.nicola) draws += 1;
  if (id === CHINJU.kaguya && purple <= 1) {
    returns = true;
    purpleGain += 2;
  }

  // 処理の順（ユーザー）: 召喚 → 出たユニット・他のユニットの効果 → 召喚に反応するトリガー → インターセプト → Lv3 なら OC → OC 効果。
  // ここまでが出たユニット自身の効果（OC 効果を除く）
  const ownDraws = searches + draws;
  // トリガー（必ず発動して捨札へ）
  for (const t of me.trigger) {
    const tid = idOf(t);
    if (tid === CHINJU.school) {
      const n = Math.min(chinjuAfter >= 4 ? 2 : 1, chinjuLeft);
      searches += n;
      chinjuLeft -= n;
    }
    if (tid === CHINJU.flower && colorsAfter.size >= 4) draws += 2;
  }
  // インターセプト（使うかは選べる。ここでは使う前提で数える）
  let interceptCp = 0;
  for (const t of me.trigger) {
    const tid = idOf(t);
    // 有色のインターセプトは、その色のユニットがフィールドにいないと使えない（一葉は緑、ナイトガーデン・未知は紫）
    // 一葉はユニット自身が引いた後のデッキで 1 枚以下なら 2 枚引く
    if (tid === CHINJU.leaf && colorsAfter.has(GREEN)) draws += me.deck.length - ownDraws <= 1 ? 2 : 1;
    if (tid === CHINJU.garden && colorsAfter.has(PURPLE) && purple + purpleGain >= 3) {
      draws += 1;
      interceptCp += 1; // CP+2、コスト 1
    }
    if (tid === CHINJU.encounter && colorsAfter.has(GREEN) && colorsAfter.has(PURPLE)) {
      interceptCp += 1;
      purpleGain += 1;
    }
  }
  cpGain += interceptCp;

  // OC 効果（トリガー・インターセプトの後）。先に引いた分で手札が埋まると、こちらが溢れる
  if (id === CHINJU.kapa && lv3) {
    const n = Math.min(2, chinjuLeft);
    searches += n;
    chinjuLeft -= n;
  }
  if (id === CHINJU.rina && lv3 && me.trash.length > 0) searches += 1;

  const handAfter = me.hand.length - 1 + (returns ? 1 : 0);
  const room = Math.max(0, MAX_HAND - handAfter);
  const gained = Math.min(room, searches + draws);
  return {
    card,
    cost,
    searches,
    draws,
    ownDraws,
    gained,
    waste: searches + draws - gained,
    cpGain,
    purpleGain,
    attacker: lv3 && card.catalog.type === 'unit',
    returns,
  };
}

/** 手札のカードを残す価値（手札を空けるためにトリガーゾーンへ置く・捨てる時は小さいものから） */
export function chinjuKeepValue(me: Player, c: Card): number {
  const id = idOf(c);
  const lv = Math.max(1, c.lv) - 1;
  const reinforce = REINFORCE[id];
  if (c.catalog.type === 'joker') return 10;
  if (id === CHINJU.anger) return 6;
  if (id === CHINJU.school) return deckChinju(me) > 0 ? 3 : 0.4;
  if (id === CHINJU.garden || id === CHINJU.encounter) return 2;
  if (id === CHINJU.leaf) return 1.5;
  if (id === CHINJU.flower) return 1.2;
  if (id === CHINJU.kapa) return 2.5 + lv;
  if (reinforce !== undefined) return (deckUnitsOfColor(me, reinforce) > 0 ? 2 : 0.6) + lv;
  if (id === CHINJU.dover) return 2 + lv;
  if (id === CHINJU.kaguya) return 0.9;
  return 1 + lv;
}

/**
 * Lv3 にできる手札の名前の数（手札に戻るカード extra を足して数える）。
 * Lv3 のカード、Lv2 と同名のもう 1 枚、同名 3 枚のどれかがあれば 1 つ
 */
export function lv3Groups(cards: Card[], lvOf: (c: Card) => number = c => Math.max(1, c.lv)): Card[] {
  const out: Card[] = [];
  const seen = new Set<string>();
  for (const c of cards) {
    if (!isUnitCard(c) || seen.has(c.catalog.name)) continue;
    seen.add(c.catalog.name);
    const same = cards.filter(x => sameName(x, c));
    const levels = same.reduce((n, x) => n + lvOf(x), 0);
    if (levels >= 3) out.push(same.sort((a, b) => b.lv - a.lv)[0] ?? c);
  }
  return out;
}

// ---------------- ターンの方針 ----------------

/**
 * ターンの方針（ユーザー）。毎ターンの最初と、メインフェイズの判断のたびに見直す。
 * - draw: 私を怒らせるなの発動まで遠い。ひたすら引く
 * - fire: このターンに発動できる（手札で不足を補える）。発動を目的に動く
 * - attack: 発動した。アタックするターン
 */
type PlanMode = 'draw' | 'fire' | 'attack';
interface TurnPlan {
  mode: PlanMode;
  why: string;
  /** fire で、発動の前に出すユニット（紫ゲージ・頭数を補う）。先頭から出す */
  steps: Card[];
}
const PLAN_LABEL: Record<PlanMode, string> = { draw: 'ドローするターン', fire: '私を怒らせるなを発動するターン', attack: 'アタックするターン' };

// ---------------- エージェント ----------------

export class ChinjuRoutineAgent implements Agent {
  readonly name = 'routine-chinju';
  readonly record = false;
  private readonly generic: GenericRoutineAgent;
  private lastGame = '';
  private mulligans = 0;
  private why = '';
  /** アブソリュート・アークを狙うターン（ターンの初めに決め、CP が減って無理と分かれば止める） */
  private arkTurn = -1;
  /** 直前に出したユニット（私怒の引き金が OC カードかを見る） */
  private lastDriven: Card | undefined;
  /** ターンの方針をログに出した時の、ターンと方針（方針が変わったらもう一度出す） */
  private planReported = '';
  /** 私を怒らせるなを撃ったターン（そのターンはアタックするターン） */
  private firedTurn = -1;
  private statTurn = -1;
  private turnSeen = -1;

  constructor(
    private readonly personality: ChinjuPersonality = STRICT_CHINJU_PERSONALITY,
    private readonly rng: () => number = Math.random
  ) {
    this.generic = new GenericRoutineAgent(STRICT_GENERIC_PERSONALITY, rng);
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.gameId !== this.lastGame) {
      this.lastGame = req.gameId;
      this.mulligans = 0;
      this.arkTurn = -1;
      this.turnSeen = -1;
      this.firedTurn = -1;
      this.statTurn = -1;
      this.planReported = '';
    }
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return { index: 0 };
    // ブロック・効果の対象・選択肢は汎用ルーチンに任せる
    if (req.ctx === 'unit' || req.ctx === 'option') return this.generic.decide(req);
    if (req.ctx === 'intercept' && req.core.getTurnPlayer().id !== me.id) return this.generic.decide(req);
    this.why = '';
    let index: number;
    switch (req.ctx) {
      case 'mulligan':
        index = this.mulligan(req, me);
        break;
      case 'main': {
        // ターンの方針（ドロー・発動・アタック）をログに残す。ターンの最初と、方針が変わった時
        const turn = this.turnOf(req.core);
        const plan = this.turnPlan(me, turn);
        if (this.statTurn !== turn) {
          this.statTurn = turn;
          stat({ g: req.gameId, t: turn, ev: 'turn', opp: me.opponent.life.current, life: me.life.current, purple: me.purple ?? 0, cp: me.cp.current, hand: me.hand.length, mode: plan.mode, anger: [...me.hand, ...me.trigger].some(c => idOf(c) === CHINJU.anger) });
        }
        const key = `${turn}:${plan.mode}`;
        const report = key !== this.planReported;
        this.planReported = key;
        index = this.main(req, me, plan);
        if (report) this.why = `${this.why ?? ''}［方針: ${PLAN_LABEL[plan.mode]}（${plan.why}）］`;
        const spec = req.specs[index];
        if (spec?.kind === 'drive') this.lastDriven = spec.card;
        if (this.firedTurn === turn) {
          const c = spec?.card;
          stat({ g: req.gameId, t: turn, ev: 'act', kind: spec?.kind, lv: c?.lv, name: c?.catalog.name, cp: me.cp.current, hand: me.hand.length, field: me.field.length,
            ready: units(me.field).filter(canAttackNow).length, blockers: units(me.opponent.field).filter(canBlock).length, lv3: lv3Groups(me.hand).length,
            lv3cost: lv3Groups(me.hand).map(u => driveCost(me, u)), opp: me.opponent.life.current, why: this.why });
        }
        break;
      }
      case 'intercept':
        index = this.intercept(req, me);
        break;
      case 'block':
        // 既定は汎用ルーチンのブロック（-1 で汎用に任せる）。personality.disposableBlock で使い捨てのブロックを試せる
        index = this.personality.disposableBlock ? this.block(req, me) : -1;
        break;
      case 'card':
        index = this.pickCard(req, me);
        break;
      default:
        index = -1;
    }
    const ok = index >= 0 && index < req.n;
    if (!ok && req.ctx === 'block') return this.blockByColor(req, me, await this.generic.decide(req));
    if (!ok) return this.generic.decide(req);
    return { index, ...(this.why ? { note: this.why } : {}) };
  }

  private tag(i: number, why: string): number {
    if (i >= 0) this.why = why;
    return i;
  }

  // ---------------- マリガン ----------------

  /** かぐや 1 択（ユーザー）。極端に引けない時のために、20 回引き直したら止める */
  private mulligan(req: DecisionRequest, me: Player): number {
    const keep = req.specs.findIndex(s => s.kind === 'mulliganKeep');
    const retry = req.specs.findIndex(s => s.kind === 'mulliganRetry');
    if (retry < 0) return keep;
    const tries = this.mulligans++;
    const has = me.hand.some(c => idOf(c) === CHINJU.kaguya);
    if (has) return this.tag(keep, `${tries + 1} 回目: かぐやがあるのでキープ`);
    if (tries >= 20) return this.tag(keep, `${tries + 1} 回目: かぐやが来ないが打ち切る`);
    return this.tag(retry, `${tries + 1} 回目: かぐやが無いので引き直す`);
  }

  // ---------------- メインフェイズ ----------------

  private turnOf(core: Core): number {
    return core.round * 2 + (core.getTurnPlayer().id === core.players[core.firstPlayerIndex]?.id ? 0 : 1);
  }

  private main(req: DecisionRequest, me: Player, plan: TurnPlan): number {
    const { specs, core } = req;
    const find = (pred: (s: (typeof specs)[number]) => boolean): number => specs.findIndex(pred);
    const turn = this.turnOf(core);
    if (turn !== this.turnSeen) {
      this.turnSeen = turn;
      // アークはロマンカード（ユーザー）。前提にした動きはしない。CP 7 でスタートし、ゲージがあり、
      // 手札 6 枚・場 4 体まで来ている時だけ、このターンは場と手札を揃える方に寄せる
      const gauge = me.joker.gauge >= JOKER_GAUGE_AMOUNT['特大'];
      const hasArk = me.joker.card.some(j => idOf(j) === CHINJU.ark);
      const close = me.hand.length >= 6 && me.field.length >= 4;
      this.arkTurn = me.cp.current >= 7 && gauge && hasArk && close ? turn : -1;
    }

    // ① アブソリュート・アーク（使えるなら勝ち）
    const ark = find(s => s.kind === 'joker' && s.card !== undefined && idOf(s.card) === CHINJU.ark);
    if (ark >= 0) return this.tag(ark, '① アブソリュート・アーク');

    // ② リーサル
    const lethal = lethalAttacker(me);
    if (lethal) {
      const i = find(s => s.kind === 'attack' && s.card?.id === lethal.id);
      if (i >= 0) return this.tag(i, '② リーサル');
    }

    const arkMode = this.arkTurn === turn && this.arkStillPossible(me);
    if (this.arkTurn === turn && !arkMode) this.arkTurn = -1;

    // ②' 手札込みのリーサル（finish）: 相手にブロッカーがいない時、場のアタッカーと出せる OC アタッカーで点数が足りるなら、
    // 私怒のための OC の温存をやめて出して殴る
    if (on('finish')) {
      const fin = this.finishStep(req, me);
      if (fin >= 0) return fin;
    }

    // ④ 召喚の候補を見積もる（私怒を後回しにするかの判断にも使う）
    const cands = this.driveCandidates(req, me, arkMode, plan);
    const best = cands[0];

    // ③ 私怒の準備（撤退・手札の待避）。撃てる時に撃つより、先に引いた方が都合が良いかを見る（ユーザー）:
    // 私怒は紫ゲージを 3 減らすので、ナイトガーデン（紫 3 以上が要る）は先に使う。CP 4 以上なら余裕があるので、
    // サーチ・ドローの召喚を先にし、その後でも私怒（引き金 + 2）を払えるうちは後回しにする
    // 方針がドロー・アタックの時は、私怒の準備をしない（撃てる条件が立てば、判断のたびに見直して発動に移る）
    const fire = plan.mode === 'fire';
    // keep: 先に引く召喚で CP を使ってから撃つと、撃った後の Lv3 を出す CP が残らない（計測: ターン開始 5.5 → 発動直前 3.7 → 後 1.7）。
    // 撃てるなら先に撃つ（ユーザー 2026-12-13: CP を残して Lv3 を次々展開する）
    const postpone = !arkMode && fire && !on('keep') && this.angerLater(me, best?.v ?? 0, best?.est);
    if (!arkMode && fire && !postpone) {
      const prep = this.angerPrep(req, me);
      if (prep >= 0) return prep;
      // 発動の前に、手札で不足（紫ゲージ・頭数）を補う
      const step = plan.steps[0];
      if (step) {
        const est = estimateDrive(me, step);
        const zone0 = this.zoneStep(req, me, est, plan);
        if (zone0 >= 0) return zone0;
        const i = find(s => s.kind === 'drive' && s.card?.id === step.id);
        if (i >= 0) return this.tag(i, `③ 私怒の準備: ${this.describe(est)}`);
      }
    }

    // アタックするターン: 私怒で戻ったユニットで Lv3 を作り、OC のアタッカーを出す（サーチより先）
    if (plan.mode === 'attack') {
      const ov = this.overrideStep(req, me);
      if (ov >= 0) return ov;
      // 戻ったら、まずリーナ（OC で捨札から回収: OC しきれていないユニットの同名か、コストが足りない OC ユニットの軽減）。ユーザー
      // kapa: 撃った後はまずカパじい（OC で珍獣を 2 枚サーチし、戻ったユニットと Lv3 の組を作る）、次にリーナ
      const firstId = on('kapa') ? CHINJU.kapa : CHINJU.rina;
      const atk =
        cands.find(c => c.est.attacker && c.v > 0 && idOf(c.est.card) === firstId) ??
        cands.find(c => c.est.attacker && c.v > 0 && idOf(c.est.card) === CHINJU.rina) ??
        cands.find(c => c.est.attacker && c.v > 0);
      if (atk) {
        const zone0 = this.zoneStep(req, me, atk.est, plan);
        if (zone0 >= 0) return zone0;
        return this.tag(atk.i, `③ 私怒の後のアタッカー: ${this.describe(atk.est)}`);
      }
    }

    // ③'' オーバーライドできる時は優先してする（ユーザー: 上手い人の動画。1 枚引いて Lv を上げる）
    if (!arkMode && this.personality.overrideFirst) {
      const ov = this.overrideStep(req, me);
      if (ov >= 0) return ov;
    }

    // ③' 動き出し: 紫ゲージ 0 なら、まずかぐやを出す（手札に戻って紫 +2。ユーザー）
    // 私怒でゲージを吐いた後（紫 1 以下で私怒がまだ使える）も、かぐやは供給要員に戻る（ユーザー）
    const angerLeft = [...me.hand, ...me.trigger, ...me.deck].some(c => idOf(c) === CHINJU.anger);
    // 私怒を撃ったターン（アタックするターン）は、CP を打点に使う（rush）
    const rushing = on('rush') && plan.mode === 'attack';
    if (!arkMode && !rushing && ((me.purple ?? 0) === 0 || ((me.purple ?? 0) <= 1 && angerLeft))) {
      const k = find(s => s.kind === 'drive' && s.card !== undefined && idOf(s.card) === CHINJU.kaguya);
      if (k >= 0) return this.tag(k, '③\' 動き出し: かぐやで紫ゲージ +2');
    }

    // ④' CP 2 の時は、ドーバーデーモン（ドロー 1・CP+1）を他のサーチャーより先に出してよい（ユーザー）
    if (me.cp.current === 2) {
      const dover = cands.find(c => idOf(c.est.card) === CHINJU.dover && c.v > 0);
      if (dover) {
        const zone0 = this.zoneStep(req, me, dover.est, plan);
        if (zone0 >= 0) return zone0;
        return this.tag(dover.i, `④' CP 2 なのでドーバーデーモンを先に: ${this.describe(dover.est)}`);
      }
    }

    // ④'' CP が 1 足りない良い召喚があれば、軽減を置いて出せるようにする
    const mit = this.mitigateStep(req, me, best?.v ?? 0, arkMode);
    if (mit >= 0) return mit;

    // ⑤ トリガーゾーンの準備（次に出すユニットに合わせる）
    const zone = this.zoneStep(req, me, best && best.v > 0 ? best.est : undefined, plan);
    if (zone >= 0) return zone;

    // ⑥⁻ 重ねれば Lv3 になるオーバーライドは、サーチより先に（merge）。1 枚引いて OC のアタッカーができる
    if (on('merge') && !arkMode) {
      const ov3 = this.overrideStep(req, me, true);
      if (ov3 >= 0) return ov3;
    }

    // ⑥ サーチできる召喚が残っている間は、オーバーライドより先に出す
    // search: 一番良い候補がドローの召喚でも、溢れずにサーチできる召喚が残っていれば先に出す
    const searchCand = on('search') ? cands.find(c => c.v > 0 && c.est.searches > 0 && c.est.waste === 0) : best && best.est.searches > 0 ? best : undefined;
    if (searchCand && searchCand.v > 0) {
      if (searchCand !== best) {
        const zone1 = this.zoneStep(req, me, searchCand.est, plan);
        if (zone1 >= 0) return zone1;
      }
      return this.tag(searchCand.i, `⑥ サーチの召喚: ${this.describe(searchCand.est)}`);
    }

    // ⑥' 後回しにした私怒（サーチの召喚が尽きた）
    if (!arkMode && postpone) {
      const prep = this.angerPrep(req, me);
      if (prep >= 0) return prep;
    }

    // ⑦ オーバーライド（Lv3 を作るものを優先。1 枚引く）
    const ov = this.overrideStep(req, me);
    if (ov >= 0) return ov;

    // ⑦'⁻ 撤退で場を空ける前に、ブロッカーのいない相手へは殴れるユニットで殴っておく（swing）
    if (on('swing') && me.field.length >= MAX_FIELD && units(me.opponent.field).filter(canBlock).length === 0) {
      const sw = this.attackStep(req, me);
      if (sw >= 0) return sw;
    }

    // ⑦' 場が埋まっていて、手札に引ける召喚があるなら、場の価値の低いユニットを撤退させて回す（珍獣の盤面は使い捨て）
    const cycle = this.cycleStep(req, me);
    if (cycle >= 0) return cycle;

    // ⑧ 一番良い召喚
    if (best && best.v > 0) return this.tag(best.i, `⑧ 召喚: ${this.describe(best.est)}（評価 ${best.v.toFixed(2)}）`);

    // ⑨ ルインリード（手札が枯渇・腐ったトリガーが多い）
    const ruin = this.ruinStep(req, me);
    if (ruin >= 0) return ruin;

    // ⑩ アタック
    const atk = this.attackStep(req, me);
    if (atk >= 0) return atk;

    // ⑪ 場が埋まっていて、Lv3 で出したいユニットが手札にあるなら、アタック済みのユニットを撤退
    const wd = this.withdrawForSpace(req, me);
    if (wd >= 0) return wd;

    // ⑫ 次のドローで溢れるなら、トリガーゾーンへ待避
    const room = this.overflowStep(req, me);
    if (room >= 0) return room;

    return this.tag(find(s => s.kind === 'turnEnd'), 'ターン終了');
  }

  /**
   * 私怒を後回しにして、先に引く召喚をするか。CP 4 以上で、サーチ・ドローの召喚（またはナイトガーデン）があり、
   * それをしても私怒（一番安い引き金 + 私怒のコスト）を払える CP が残る時
   */
  private angerLater(me: Player, bestV: number, next: DriveEstimate | undefined): boolean {
    const cp = me.cp.current;
    if (cp < 4 || !next || bestV <= 0 || next.searches + next.draws <= 0) return false;
    const angerCost = [...me.hand, ...me.trigger].find(c => idOf(c) === CHINJU.anger)?.catalog.cost ?? 0;
    const triggerCost = Math.min(
      ...me.hand.filter(c => isUnitCard(c) && c.lv <= 1 && c.id !== next.card.id).map(c => driveCost(me, c)),
    );
    if (!Number.isFinite(triggerCost)) return false;
    return cp - next.cost + next.cpGain >= triggerCost + angerCost;
  }

  /** 私を怒らせるなを持っているのに撃たない理由（ログ用）。持っていなければ undefined */
  private angerWhyNot(me: Player): string | undefined {
    const inHand = me.hand.some(c => idOf(c) === CHINJU.anger);
    const inZone = me.trigger.some(t => idOf(t) === CHINJU.anger);
    if (!inHand && !inZone) return undefined;
    const purple = me.purple ?? 0;
    if (purple < 3) return `紫ゲージ ${purple}（3 以上が要る）`;
    if (!inZone && me.trigger.length >= MAX_TRIGGER) return 'トリガーゾーンが埋まっていて置けない';
    const purpleOnField = units(me.field).some(u => colorOf(u) === PURPLE);
    const angerCost = [...me.hand, ...me.trigger].find(c => idOf(c) === CHINJU.anger)?.catalog.cost ?? 0;
    const cp = me.cp.current;
    const triggers = me.hand.filter(c => isUnitCard(c) && c.lv <= 1 && (purpleOnField || colorOf(c) === PURPLE));
    const trigger = triggers.filter(c => driveCost(me, c) + angerCost <= cp).sort((a, b) => driveCost(me, a) - driveCost(me, b))[0];
    if (!trigger) {
      if (triggers.length === 0) return purpleOnField ? '引き金にする Lv1 のユニットが手札に無い' : '紫のユニットが場におらず、引き金にする紫の Lv1 のユニットも手札に無い';
      return `CP ${cp} では引き金と私を怒らせるな（コスト ${angerCost}）を払えない`;
    }
    const opp = units(me.opponent.field).length;
    if (opp === 0) return '相手の場にユニットがいない';
    const full = me.field.length >= MAX_FIELD;
    const own = me.field.length + (full ? 0 : 1);
    if (own < opp) return `自分 ${own} 体 < 相手 ${opp} 体で一掃できない`;
    const cpAfter = cp - driveCost(me, trigger) - angerCost;
    const dmg = this.angerDamage(me, cpAfter);
    const redeploy = this.redeployCount(me, cpAfter);
    if (this.angerGo(me, full ? 0 : 1, cpAfter)) return undefined; // 撃つ条件は立っている（このターンに撃つ）
    // mit: 手札のユニットを 1 枚軽減に置けば撃てる
    const slotForMit = MAX_TRIGGER - me.trigger.length - (me.trigger.some(t => idOf(t) === CHINJU.anger) ? 0 : 1) >= 1;
    if (on('mit') && !full && slotForMit && me.hand.some(h => isUnitCard(h) && h.id !== trigger.id && idOf(h) !== CHINJU.kaguya && this.angerGo(me, 1, cpAfter, h))) return undefined;
    return `相手 ${opp} 体（3 体以上なら撃つ）。撃った後の CP ${cpAfter} で Lv3 ${dmg} 体・出し直し ${redeploy} 体（どちらか 1 体以上が要る）`;
  }

  /** card（OC のリーナ・カパじい）を出しても、手札にもう 1 組、Lv3 で出せるリーナかカパじいが残るか */
  private ocReserveLeft(me: Player, card: Card): boolean {
    const rest = me.hand.filter(c => !sameName(c, card));
    return lv3Groups(rest).some(c => OC_PREMISE.has(idOf(c)));
  }

  /**
   * ターンの方針（ユーザー）。私を怒らせるなを持っているか ＞ 今撃てるか ＞ 足りない条件（紫ゲージ 3・CP・紫のユニット・
   * 自分の数 ≧ 相手の数）を今の手札だけで補えるか、で決める。補えなければ発動まで遠いのでドローするターン
   */
  private turnPlan(me: Player, turn: number): TurnPlan {
    const draw = (why: string): TurnPlan => ({ mode: 'draw', why, steps: [] });
    if (this.firedTurn === turn) return { mode: 'attack', why: '私を怒らせるなを撃った', steps: [] };
    const anger = [...me.hand, ...me.trigger].find(c => idOf(c) === CHINJU.anger);
    if (!anger) return draw('私を怒らせるなを持っていない');
    const inZone = me.trigger.some(t => t.id === anger.id);
    if (!inZone && me.trigger.length >= MAX_TRIGGER) return draw('トリガーゾーンが埋まっていて私を怒らせるなを置けない');
    const oppUnits = units(me.opponent.field);
    if (oppUnits.length === 0) return draw('相手の場にユニットがいない');
    if (oppUnits.every(u => u.hasKeyword('固着'))) return draw('相手のユニットがすべて固着持ちで戻せない');
    const now = this.angerWhyNot(me);
    if (now === undefined) return { mode: 'fire', why: '今撃てる', steps: [] };

    // 今の手札だけで、足りない条件を補えるか（このターン中に）
    const angerCost = anger.catalog.cost;
    let cp = me.cp.current;
    let purple = me.purple ?? 0;
    let slots = MAX_TRIGGER - me.trigger.length - (inZone ? 0 : 1);
    const steps: Card[] = [];
    const notes: string[] = [];
    const onField: Card[] = [...units(me.field)];
    const pool = me.hand.filter(isUnitCard).sort((a, b) => driveCost(me, a) - driveCost(me, b));
    const free = (c: Card): boolean => !steps.some(s => s.id === c.id);
    const fromHandOrZone = (id: string): Card | undefined => [...me.trigger, ...me.hand].find(c => idOf(c) === id);
    const useSlot = (c: Card): boolean => me.trigger.some(t => t.id === c.id) || slots-- > 0;

    // 紫ゲージ: かぐや（紫 1 以下なら +2 して手札に戻る）、未知との遭遇（緑と紫のユニットがいる時の召喚で +1・CP+1）
    const kaguya = pool.find(c => idOf(c) === CHINJU.kaguya);
    if (purple <= 1 && kaguya && driveCost(me, kaguya) <= cp) {
      cp -= driveCost(me, kaguya);
      purple += 2;
      steps.push(kaguya);
      notes.push('かぐやで紫ゲージ +2');
    }
    const encounter = fromHandOrZone(CHINJU.encounter);
    if (purple < 3 && encounter && encounter.catalog.cost <= cp) {
      const carrier = pool.find(c => free(c) && idOf(c) !== CHINJU.kaguya && driveCost(me, c) <= cp && (() => {
        const colors = fieldColors(onField, c);
        return colors.has(GREEN) && colors.has(PURPLE);
      })());
      if (carrier && useSlot(encounter)) {
        cp += -driveCost(me, carrier) - encounter.catalog.cost + 1;
        purple += 1;
        steps.push(carrier);
        onField.push(carrier);
        notes.push(`${carrier.catalog.name} で未知との遭遇（紫ゲージ +1）`);
      }
    }
    if (purple < 3) return draw(`紫ゲージ ${me.purple ?? 0}。手札で 3 にできない`);

    // ナイトガーデン（紫のユニット・紫ゲージ 3 以上）: 引き金の召喚で私怒より先に使う。CP+2（コスト 1）
    const garden = fromHandOrZone(CHINJU.garden);
    const purpleOn = (): boolean => onField.some(u => colorOf(u) === PURPLE);
    const trigger = pool.find(
      c => free(c) && c.lv <= 1 && idOf(c) !== CHINJU.kaguya && (purpleOn() || colorOf(c) === PURPLE) && driveCost(me, c) + angerCost <= cp + 1
    );
    if (!trigger) return draw(`${now}。手札で補えない`);
    let gardenGain = 0;
    if (garden && garden.catalog.cost <= cp - driveCost(me, trigger) && (purpleOn() || colorOf(trigger) === PURPLE) && useSlot(garden)) {
      gardenGain = 2 - garden.catalog.cost;
    }
    if (driveCost(me, trigger) + angerCost > cp + gardenGain) return draw(`CP ${me.cp.current} では引き金と私を怒らせるなを払えない`);

    // 自分の数 ≧ 相手の数: 足りない分を、安いユニットから先に出す（場は 5 体まで）
    const fieldAfter = (): number => Math.min(MAX_FIELD, onField.length + 1);
    while (fieldAfter() < oppUnits.length) {
      const reserve = driveCost(me, trigger) + angerCost - gardenGain;
      const extra = pool.find(c => free(c) && c.id !== trigger.id && idOf(c) !== CHINJU.kaguya && driveCost(me, c) + reserve <= cp);
      if (!extra || onField.length + 1 >= MAX_FIELD) return draw(`自分 ${fieldAfter()} 体 < 相手 ${oppUnits.length} 体。手札で頭数を補えない`);
      cp -= driveCost(me, extra);
      steps.push(extra);
      onField.push(extra);
      notes.push(`${extra.catalog.name} で頭数を補う`);
    }
    const cpAfter = cp + gardenGain - driveCost(me, trigger) - angerCost;
    if (!this.angerGo(me, fieldAfter() - me.field.length, cpAfter)) return draw(`${now}。手札で補っても撃つ条件が立たない`);
    notes.push(`引き金 ${trigger.catalog.name}`);
    return { mode: 'fire', why: `${now}。手札で補える: ${notes.join(' → ')}`, steps };
  }

  private describe(e: DriveEstimate): string {
    return `${e.card.catalog.name} Lv${e.card.lv}（コスト ${e.cost}・サーチ ${e.searches}・ドロー ${e.draws}・溢れ ${e.waste}${e.attacker ? '・OC' : ''}）`;
  }

  /**
   * アークをまだ狙えるか（ユーザー: CP が 5 を下回ったら判断。軽減を使っても手札 7 / ユニット 5 を実現できないなら断念。
   * 手札 7 / ユニット 4 程度を実現できていれば続ける）
   */
  private arkStillPossible(me: Player): boolean {
    const cp = me.cp.current;
    if (cp >= 5) return true;
    if (me.hand.length >= 7 && me.field.length >= 4) return true;
    const affordable = me.hand.filter(c => isUnitCard(c) && driveCost(me, c) <= cp).length;
    return me.field.length + Math.min(affordable, 1) >= 5 && me.hand.length >= 7;
  }

  /** 出せるユニットの候補を、手札がどれだけ増えるかで並べる */
  private driveCandidates(req: DecisionRequest, me: Player, arkMode: boolean, plan: TurnPlan): { i: number; est: DriveEstimate; v: number }[] {
    const p = this.personality;
    const raw = req.specs.flatMap((s, i) => (s.kind === 'drive' && s.card ? [{ i, est: estimateDrive(me, s.card) }] : []));
    const searchPending = raw.some(r => r.est.searches > 0 && r.est.waste === 0);
    const oppEmpty = units(me.opponent.field).filter(canBlock).length === 0;
    const angerReady = me.trigger.some(t => idOf(t) === CHINJU.anger) || me.hand.some(c => idOf(c) === CHINJU.anger);
    const angerHeld = angerReady;
    const purple = me.purple ?? 0;
    // OC 前提のユニットを Lv3 未満で出してよいのは、私怒でこのターン中に手札に戻す時と、ブロックしないと負ける時だけ
    const angerCostNow = [...me.hand, ...me.trigger].find(c => idOf(c) === CHINJU.anger)?.catalog.cost ?? 0;
    const angerThisTurn = this.angerArmed(me) && this.angerGo(me, 1, me.cp.current - 1 - angerCostNow);
    const mustBlock = counterHp(me, new Set()) <= 0;
    const finishing = me.opponent.life.current <= units(me.field).filter(canAttackNow).length + 1;
    const out = raw.map(({ i, est }) => {
      const id = idOf(est.card);
      let v = 0.5; // 体が増える（CP は持ち越せない）
      const drawShare = est.searches + est.draws > 0 ? Math.min(est.draws, est.gained) : 0;
      const searchGot = est.gained - drawShare;
      v += 1.3 * searchGot + (searchPending && est.searches === 0 ? p.drawWhileSearch : 1) * drawShare;
      v -= p.wastePenalty * est.waste;
      v += p.cpWeight * (est.cpGain - est.cost);
      // あと 1 枚で Lv3 になる Lv2 は、同名がデッキに残るなら手札で待つ（OC させたい）
      if (est.card.lv === 2 && me.deck.some(c => sameName(c, est.card))) v -= 0.4;
      if (est.attacker) v += oppEmpty ? 1.5 : 0.8;
      // 紫ゲージ（私怒・ナイトガーデンの条件 3）を貯める。動き出しはまず 3 本（かぐやで 2・未知との遭遇で 1）
      if (purple < 3) v += (angerReady ? (me.cp.current >= 5 ? 1.5 : 0.8) : 0.6) * est.purpleGain;
      // かぐや: 紫 0 なら最優先（main の ③'）、紫 1 なら優先度を下げて出す。紫 2 以上なら軽減行き
      // 紫のユニットが場にいないと、ナイトガーデン・未知との遭遇（手札かトリガーゾーンにあるもの）が使えない（ユーザー）。
      // トリガーゾーンには使う直前に置くので、手札にあるものも数える。紫のユニットを出せば、それらが使えるようになる
      const purpleOnField = units(me.field).some(u => colorOf(u) === PURPLE);
      const unlock = colorOf(est.card) === PURPLE && !purpleOnField ? this.interceptUnlock(me, est.card) : 0;
      const enablesGarden = unlock > 0;
      if (id === CHINJU.kaguya) v = !arkMode && (purple <= 1 || enablesGarden) ? 0.8 + unlock : -1;
      else v += unlock;
      // カパじいは、残りの同名で OC ユニットを作れる（余剰がある）なら、ナイトガーデンのために Lv1 でも出してよい
      const gardenException = enablesGarden && id === CHINJU.kapa && canStillMakeLv3(me, est.card);
      // もう OC を作れない（同名が足りない）ものは、OC 前提として残しておく意味がない
      const noOcLeft = !canMakeLv3Including(me, est.card);
      if (OC_PREMISE.has(id) && est.card.lv < 3 && !angerThisTurn && !mustBlock && !gardenException && !noOcLeft) v = -1;
      // OC のリーナ・カパじいは出せる時に出す（カパじいは珍獣を早く引き切る）。ただし私を怒らせるなを持っている間は、
      // 撃った後に殴る要員が要るので、どちらか 1 組（手札で Lv3 になるもの）は温めておく（ユーザー）
      if (est.attacker && OC_PREMISE.has(id) && plan.mode !== 'attack' && angerHeld && !mustBlock && !this.ocReserveLeft(me, est.card)) v = -1;
      // kapa: 私怒を持っている間は、Lv3 のカパじいを撃った後まで温存する（OC のサーチ 2 で後続の OC 珍獣に繋げる。ユーザー 2026-12-13）
      if (on('kapa') && id === CHINJU.kapa && est.attacker && plan.mode !== 'attack' && angerHeld && !mustBlock && !finishing) v = -1;
      if (arkMode) {
        // アーク: 場を 5 体に、手札を 7 枚に
        if (me.field.length < 5) v += 0.8;
        if (est.returns) v -= 1;
      }
      return { i, est, v };
    });
    return out.sort((a, b) => b.v - a.v);
  }

  /**
   * トリガーゾーンの準備。次に出すユニット（next）に合わせて置く。
   * 私怒 ＞ 庭（サーチが乗る時）＞ 軽減（next の色）＞ 未知・ナイトガーデン・一葉 ＞ アレンジメント（溢れない時だけ）
   */
  private zoneStep(req: DecisionRequest, me: Player, next: DriveEstimate | undefined, plan: TurnPlan): number {
    // トリガーゾーンは相手の破壊の対象になる。置くのは使う直前（次に出すユニットで発動・使用できるものだけ）。ユーザー
    const free = MAX_TRIGGER - me.trigger.length;
    if (free <= 0 || !next) return -1;
    // slot: 私怒を手札に持っている間は 1 枠空けておく（私怒そのものを置く時は除く）
    const reserve = on('slot') && me.hand.some(c => idOf(c) === CHINJU.anger) && free <= 1;
    const sets = req.specs.flatMap((s, i) =>
      s.kind === 'triggerSet' && s.card && s.card.id !== next.card.id && (!reserve || idOf(s.card) === CHINJU.anger) ? [{ i, c: s.card }] : []
    );
    const pick = (id: string): { i: number; c: Card } | undefined => sets.find(x => idOf(x.c) === id);
    // ユニット自身の効果が先に解決し、トリガー・インターセプトはその後（ユーザー）。ユニットが引いて手札が埋まると、
    // 後から置いたもののドロー・サーチが溢れる。
    // 溢れない時だけ置く。room は、置いて召喚した後の手札の空きから、ユニット自身が引く枚数（溢れる前）を引いたもの
    const room = MAX_HAND - (me.hand.length - 2) - (next.searches + next.draws);
    // 有色のインターセプトは、その色のユニットが場にいないと使えない（出すユニットを含めて見る）
    const colorsAfter = fieldColors(me.field, next.card);
    const purple = me.purple ?? 0;

    // 私怒: 撃つ条件（一掃して点数・再展開）が立ち、紫のユニットがいる時だけ
    const anger = pick(CHINJU.anger);
    if (anger && plan.mode === 'fire' && purple >= 3 && next.card.lv <= 1 && colorsAfter.has(PURPLE) && this.angerGo(me, 1, me.cp.current - next.cost - anger.c.catalog.cost)) {
      return this.tag(anger.i, '⑤ 私を怒らせるなを置く（次の召喚で撃つ）');
    }

    const school = pick(CHINJU.school);
    const chinjuAfter = units(me.field).filter(isChinju).length + (isChinju(next.card) ? 1 : 0);
    const n = Math.min(chinjuAfter >= 4 ? 2 : 1, deckChinju(me) - next.searches);
    if (school && n > 0 && room >= n) return this.tag(school.i, `⑤ 学びの庭を置く（${n} 枚サーチ）`);

    // 未知との遭遇（エンジンの条件: 緑と紫のユニットが場にいる）。CP+1・紫+1
    const enc = pick(CHINJU.encounter);
    if (enc && colorsAfter.has(GREEN) && colorsAfter.has(PURPLE)) return this.tag(enc.i, '⑤ 未知との遭遇を置く（次の召喚で使う）');
    // ナイトガーデン（紫のユニット・紫ゲージ 3 以上）。CP+2・1 枚引く
    const garden = pick(CHINJU.garden);
    if (garden && colorsAfter.has(PURPLE) && purple >= 3 && room >= 1) return this.tag(garden.i, '⑤ ナイトガーデンを置く（次の召喚で使う）');
    // 最後の一葉（緑のユニット）。引けない時は置かない
    const leaf = pick(CHINJU.leaf);
    // デッキ 1 枚以下なら 2 枚引くので、手札の空きも 2 枚要る。デッキが少ない時は先に他で引いて 1 枚以下にしてから使う
    const leafDraws = me.deck.length - next.ownDraws <= 1 ? 2 : 1;
    if (leaf && colorsAfter.has(GREEN) && room >= leafDraws && !leafWait(me, next.card)) {
      return this.tag(leaf.i, `⑤ 最後の一葉を置く（次の召喚で使う・${leafDraws} 枚引く）`);
    }

    // アレンジメント: 次の召喚で 4 色になり、2 枚引いても溢れない時だけ
    const flower = pick(CHINJU.flower);
    if (flower && colorsAfter.size >= 4 && room >= 2) return this.tag(flower.i, '⑤ フラワーアレンジメントを置く（4 色で 2 枚引く）');
    return -1;
  }

  /**
   * 紫のユニット card を出すと使えるようになるインターセプト（手札・トリガーゾーンのナイトガーデン・未知との遭遇）の価値。
   * 未知: 緑と紫のユニット（エンジンの条件）。CP+1・紫+1。ナイトガーデン: 紫ゲージ 3 以上（未知の +1 を含む）。CP+2・1 枚引く
   */
  private interceptUnlock(me: Player, card: Card): number {
    const pool = [...me.hand, ...me.trigger].filter(c => c.id !== card.id);
    const freeSlots = MAX_TRIGGER - me.trigger.length;
    const inZone = (id: string): boolean => me.trigger.some(t => idOf(t) === id);
    const has = (id: string): boolean => pool.some(c => idOf(c) === id);
    const colors = fieldColors(me.field, card);
    let slots = freeSlots;
    let purple = me.purple ?? 0;
    let cp = me.cp.current - driveCost(me, card);
    let v = 0;
    if (has(CHINJU.encounter) && colors.has(GREEN) && (inZone(CHINJU.encounter) || slots-- > 0)) {
      purple += 1;
      cp += 1;
      v += 1;
    }
    if (has(CHINJU.garden) && purple >= 3 && cp >= 1 && (inZone(CHINJU.garden) || slots-- > 0)) v += 1.5;
    return v;
  }

  /**
   * このターンに出せるユニットの価値の合計（手札 hand・CP cp・軽減 mitigatedColors、場の空き）。
   * 価値は「引ける枚数 + 体 0.5 + OC アタッカー 1.5」。出す順は価値の高いものから（効果の連鎖は見ない）
   */
  private turnValue(me: Player, hand: Card[], cp: number, mitigatedColors: Set<number>): number {
    const cands = hand
      .filter(c => isUnitCard(c) && (idOf(c) !== CHINJU.kaguya || (me.purple ?? 0) <= 1))
      .filter(c => !OC_PREMISE.has(idOf(c)) || c.lv >= 3)
      .map(c => {
        const e = estimateDrive(me, c);
        return { c, v: 0.5 + e.gained + (e.attacker ? 1.5 : 0) };
      })
      .sort((a, b) => b.v - a.v);
    const used = new Set<number>();
    let budget = cp;
    let slots = MAX_FIELD - me.field.length;
    let total = 0;
    for (const { c, v } of cands) {
      if (slots <= 0) break;
      const color = colorOf(c);
      const off = mitigatedColors.has(color) && !used.has(color) && c.currentCost > 0 ? 1 : 0;
      const cost = Math.max(0, c.currentCost - off);
      if (cost > budget) continue;
      budget -= cost;
      if (off) used.add(color);
      slots--;
      total += v;
    }
    return total;
  }

  /**
   * 軽減（ユーザー: 軽減したことで手札の他のカードをたくさん出せるなど、良い効果が得られるか。
   * 手札が減るスピードの方が悪いと評価されれば軽減しない。アークを狙うターンは CP 7 でも軽減する）。
   * 軽減を置いた場合と置かない場合で、このターンに出せるユニットの価値を比べ、手札 1 枚の損を上回る時だけ置く
   */
  private mitigateStep(req: DecisionRequest, me: Player, _bestV: number, arkMode: boolean): number {
    if (me.trigger.length >= MAX_TRIGGER || me.field.length >= MAX_FIELD) return -1;
    // 私を怒らせるなを手札に持っている間は、置き場所を 1 つ空けておく
    if (me.hand.some(c => idOf(c) === CHINJU.anger) && me.trigger.length >= MAX_TRIGGER - 1) return -1;
    const cp = me.cp.current;
    const zoneColors = new Set(me.trigger.filter(isUnitCard).map(colorOf));
    const base = this.turnValue(me, me.hand, cp, zoneColors);
    const spares = req.specs
      .flatMap((s, i) => (s.kind === 'triggerSet' && s.card ? [{ i, c: s.card, loss: mitigationLoss(me, s.card) }] : []))
      .filter((x): x is { i: number; c: Card; loss: number } => x.loss !== undefined && !zoneColors.has(colorOf(x.c)));
    let best: { i: number; c: Card; gain: number } | undefined;
    for (const sp of spares) {
      const hand = me.hand.filter(h => h.id !== sp.c.id);
      // 同色のユニットが手札に無ければ軽減にならない
      if (!hand.some(h => isUnitCard(h) && colorOf(h) === colorOf(sp.c))) continue;
      const after = this.turnValue(me, hand, cp, new Set([...zoneColors, colorOf(sp.c)]));
      // 手札 1 枚の損（カードの価値で重み付け）を上回るか。アークを狙うターンは場と手札を揃えるため損を軽く見る
      const gain = after - base - (arkMode ? 0 : this.personality.mitigateMargin + 0.3 * sp.loss);
      if (gain > 0 && (!best || gain > best.gain)) best = { i: sp.i, c: sp.c, gain };
    }
    if (!best) return -1;
    return this.tag(best.i, `④'' 軽減を置く（${best.c.catalog.name}、このターンに出せる価値 +${(best.gain).toFixed(2)}${arkMode ? '・アーク狙い' : ''}）`);
  }

  /**
   * 手札込みのリーサル（finish）。相手にブロッカーがいなければ、場で殴れる数 + CP と場の空きで出せる OC アタッカーの数が
   * 相手のライフ以上なら、まず殴り、次に OC アタッカーを安い順に出す（私怒のための温存はしない）
   */
  private finishStep(req: DecisionRequest, me: Player): number {
    if (units(me.opponent.field).filter(canBlock).length > 0) return -1;
    const ready = units(me.field).filter(canAttackNow).length;
    const atks = req.specs
      .flatMap((s, i) => (s.kind === 'drive' && s.card ? [{ i, est: estimateDrive(me, s.card) }] : []))
      .filter(x => x.est.attacker)
      .sort((a, b) => a.est.cost - b.est.cost);
    let cp = me.cp.current;
    let slots = MAX_FIELD - me.field.length;
    let more = 0;
    for (const a of atks) {
      if (slots <= 0 || a.est.cost > cp) continue;
      cp -= a.est.cost;
      slots--;
      more++;
    }
    if (ready + more < me.opponent.life.current || (more === 0 && ready === 0)) return -1;
    const atk = this.attackStep(req, me);
    if (atk >= 0) return atk;
    const first = atks.find(a => a.est.cost <= me.cp.current && me.field.length < MAX_FIELD);
    return first ? this.tag(first.i, `②' 手札込みのリーサル: ${this.describe(first.est)}`) : -1;
  }

  /** オーバーライド。Lv3 を作るもの、次に Lv3 になるものの順。1 枚引くので手札が上限なら引けない */
  private overrideStep(req: DecisionRequest, me: Player, onlyLv3 = false): number {
    const ovs = req.specs.flatMap((s, i) =>
      s.kind === 'override' && s.card && (!onlyLv3 || (isUnitCard(s.card) && s.card.lv === 2 && me.hand.length < MAX_HAND)) ? [{ i, c: s.card }] : []
    );
    if (ovs.length === 0) return -1;
    // デッキが 1 枚以下の時に引くと 2 周目のデッキになり、一葉の 2 枚引きが 1 枚になる。一葉（手札・トリガーゾーン）を先に使う（ユーザー）
    // leaf: 一葉を使える見込み（緑のユニットが場にいるか、出せる緑のユニットが手札にある）がある時だけ待つ
    const leafUsable = (): boolean => {
      const inZone = me.trigger.some(c => idOf(c) === CHINJU.leaf);
      const inHand = me.hand.some(c => idOf(c) === CHINJU.leaf);
      if (!inZone && !(inHand && me.trigger.length < MAX_TRIGGER)) return false;
      const greenHand = me.hand.some(c => isUnitCard(c) && colorOf(c) === GREEN && driveCost(me, c) <= me.cp.current);
      return me.field.length < MAX_FIELD && (greenHand || units(me.field).some(u => colorOf(u) === GREEN));
    };
    const leafHeld = [...me.hand, ...me.trigger].some(c => idOf(c) === CHINJU.leaf);
    if (me.deck.length <= 1 && leafHeld && (!on('leaf') || leafUsable())) return -1;
    // デッキが 0 でも引けば 2 周目のデッキになる（このデッキでは早く引ききるのが良い）
    const score = (c: Card): number =>
      (isUnitCard(c) ? 2 : 0) + (c.lv === 2 ? 2 : 0) + (idOf(c) === CHINJU.kapa || idOf(c) === CHINJU.rina ? 1 : 0);
    const best = ovs.sort((a, b) => score(b.c) - score(a.c))[0];
    if (!best) return -1;
    return this.tag(best.i, `⑦ オーバーライド（${best.c.catalog.name} Lv${best.c.lv}→${best.c.lv + 1}・1 枚引く）`);
  }

  /** ルインリード: 手札が枯渇した時、または腐ったトリガー・インターセプトが手札に 2 枚以上ある時 */
  private ruinStep(req: DecisionRequest, me: Player): number {
    const i = req.specs.findIndex(s => s.kind === 'joker' && s.card !== undefined && idOf(s.card) === CHINJU.ruin);
    if (i < 0) return -1;
    const dead = me.hand.filter(c => !isUnitCard(c) && chinjuKeepValue(me, c) <= 1.5).length;
    const cp = me.cp.current;
    const playable = me.hand.some(c => isUnitCard(c) && driveCost(me, c) <= cp);
    if ((me.hand.length <= 2 && !playable) || (dead >= 2 && me.trigger.length >= MAX_TRIGGER)) {
      return this.tag(i, `⑨ ルインリード（手札 ${me.hand.length}・腐ったカード ${dead}）`);
    }
    return -1;
  }

  /** アタック: 相手にブロックできるユニットが無ければ全員、いればブロックされても負けないものだけ */
  private attackStep(req: DecisionRequest, me: Player): number {
    const blockers = units(me.opponent.field).filter(canBlock);
    for (const u of units(me.field).filter(canAttackNow).sort((a, b) => b.currentBP - a.currentBP)) {
      const i = req.specs.findIndex(s => s.kind === 'attack' && s.card?.id === u.id);
      if (i < 0) continue;
      if (blockers.length === 0) return this.tag(i, '⑩ アタック（相手にブロッカーなし）');
      if (attackThreats(u, blockers, 0).length === 0 && attackKeepsSafe(me, u)) return this.tag(i, '⑩ 安全なアタック');
    }
    return -1;
  }

  /** 場が 5 体で、手札に 1 枚以上引ける（または OC する）召喚があるなら、価値の低いユニットを撤退させる */
  private cycleStep(req: DecisionRequest, me: Player): number {
    if (me.field.length < MAX_FIELD) return -1;
    const cp = me.cp.current;
    const worth = me.hand
      .filter(c => isUnitCard(c) && idOf(c) !== CHINJU.kaguya && driveCost(me, c) <= cp)
      .filter(c => !OC_PREMISE.has(idOf(c)) || c.lv >= 3)
      .map(c => estimateDrive(me, c))
      .some(e => e.gained >= 1 || e.attacker);
    if (!worth) return -1;
    const school = me.trigger.some(t => idOf(t) === CHINJU.school);
    // 私を怒らせるなで戻る時に手札の同名とオーバーライドできるユニットは残す（ユーザー）
    const pairs = (u: Unit): boolean => angerComing(me) && me.hand.some(h => sameName(h, u));
    const value = (u: Unit): number =>
      u.currentBP / 1000 + (u.lv - 1) + (canAttackNow(u) ? 1.5 : 0) + (school && isChinju(u) ? 0.5 : 0) + (pairs(u) ? 1.5 : 0) + colorLoss(me, u);
    const cands = req.specs.flatMap((s, i) => (s.kind === 'withdraw' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    const weakest = cands.sort((a, b) => value(a.u) - value(b.u))[0];
    return weakest ? this.tag(weakest.i, `⑦' 場を空けて回す（${weakest.u.catalog.name} を撤退）`) : -1;
  }

  private withdrawForSpace(req: DecisionRequest, me: Player): number {
    if (me.field.length < MAX_FIELD) return -1;
    const cp = me.cp.current;
    const want = me.hand.some(c => isUnitCard(c) && c.lv >= 3 && driveCost(me, c) <= cp);
    if (!want) return -1;
    const cands = req.specs.flatMap((s, i) => (s.kind === 'withdraw' && s.card instanceof Unit && !s.card.active ? [{ i, u: s.card }] : []));
    const weakest = cands.sort((a, b) => colorLoss(me, a.u) - colorLoss(me, b.u) || a.u.currentBP - b.u.currentBP)[0];
    return weakest ? this.tag(weakest.i, `⑪ Lv3 を出すために撤退（${weakest.u.catalog.name}）`) : -1;
  }

  /** 次の自分のターンに 2 枚引くので、手札が 6 枚以上なら価値の低いカードをトリガーゾーンへ（アレンジメントは置かない） */
  private overflowStep(req: DecisionRequest, me: Player): number {
    // 手札が余っているわけでもないのに刺さない（ユーザー）。次のターンのドローで溢れる時（手札 6 枚以上）だけ待避する
    if (me.hand.length + 2 <= MAX_HAND || me.trigger.length >= MAX_TRIGGER) return -1;
    // 私を怒らせるなを手札に持っている間は、置き場所を 1 つ空けておく（埋まると撃てない）
    if (me.hand.some(c => idOf(c) === CHINJU.anger) && me.trigger.length >= MAX_TRIGGER - 1) return -1;
    const sets = req.specs.flatMap((s, i) =>
      s.kind === 'triggerSet' &&
      s.card &&
      stashable(me, s.card)
        ? [{ i, v: stashOrder(me, s.card) }]
        : []
    );
    const low = sets.sort((a, b) => a.v - b.v)[0];
    return low ? this.tag(low.i, '⑫ ターン終了時に手札を 5 枚以下に（インターセプト、次いでトリガーを待避）') : -1;
  }

  // ---------------- 私を怒らせるな ----------------

  /** 私怒を今撃てるか（トリガーゾーンにあり、紫 3 以上） */
  private angerArmed(me: Player): boolean {
    // 私怒は紫のインターセプト: 紫のユニットが場にいる（または出すユニットが紫）必要がある。ここでは紫ゲージと置き場所だけ見る
    const inZone = me.trigger.some(t => idOf(t) === CHINJU.anger);
    const inHand = me.hand.some(c => idOf(c) === CHINJU.anger) && me.trigger.length < MAX_TRIGGER;
    // chain: 紫 2 でも、未知との遭遇（紫 +1）を同じ召喚で先に使えば撃てる
    const enc = on('chain') && [...me.hand, ...me.trigger].some(c => idOf(c) === CHINJU.encounter);
    return ((me.purple ?? 0) >= 3 || ((me.purple ?? 0) === 2 && enc)) && (inZone || inHand);
  }

  /**
   * 私怒を撃った後に入れられる点数の見積もり。手札に戻る自分のユニット（Lv1 に戻る）と手札で Lv3 を作り、
   * 残りの CP で出してアタックする（相手の場は空になる前提）
   */
  private angerDamage(me: Player, cpAfter: number, extraMit?: Card): number {
    // 戻ったユニットは Lv1 になる（手札の同名とオーバーライドして Lv3 を作れる）
    const back = units(me.field);
    const backIds = new Set(back.map(u => u.id));
    const handAfter = [...me.hand.filter(c => c.id !== extraMit?.id), ...back].slice(0, MAX_HAND);
    const groups = lv3Groups(handAfter, c => (backIds.has(c.id) ? 1 : Math.max(1, c.lv)));
    // 軽減は色ごとに 1 回（トリガーゾーンの同色ユニット 1 枚で 1 体）
    const mit = new Set([...me.trigger.filter(isUnitCard), ...(extraMit ? [extraMit] : [])].map(colorOf));
    const sorted = groups.sort((a, b) => a.currentCost - b.currentCost);
    let cp = cpAfter;
    let n = 0;
    for (const g of sorted) {
      if (n >= MAX_FIELD) break;
      const off = mit.has(colorOf(g)) && g.currentCost > 0 ? 1 : 0;
      const c = g.currentCost - off;
      if (c > cp) continue;
      if (off) mit.delete(colorOf(g));
      cp -= c;
      n++;
    }
    return n;
  }

  /** 私怒の後に、手札（戻るユニットを含む）から出し直せるユニットの数（安い順・場 5 体まで） */
  private redeployCount(me: Player, cpAfter: number): number {
    const handAfter = [...me.hand, ...units(me.field)].slice(0, MAX_HAND);
    const costs = handAfter
      .filter(c => isUnitCard(c) && idOf(c) !== CHINJU.kaguya)
      .map(c => Math.max(0, c.currentCost - (me.trigger.some(t => isUnitCard(t) && colorOf(t) === colorOf(c)) ? 1 : 0)))
      .sort((a, b) => a - b);
    let cp = cpAfter;
    let n = 0;
    for (const c of costs) {
      if (c > cp || n >= MAX_FIELD) break;
      cp -= c;
      n++;
    }
    return n;
  }

  /** 私怒で相手の盤面を一掃でき、2 点ほど入るか、CP が大量に残って再展開できるか（ユーザーの GO 条件） */
  private angerGo(me: Player, entering: number, cpAfter: number, extraMit?: Card): boolean {
    const oppUnits = units(me.opponent.field);
    const opp = oppUnits.length;
    // 【固着】は相手の効果で手札に戻らない。私怒は相手の場からランダムに選ぶので、固着持ちも選ばれて残る（ユーザー: 固着チェック）
    const fixed = oppUnits.filter(u => u.hasKeyword('固着')).length;
    const movable = opp - fixed;
    if (movable === 0) return false;
    // 引き金と私怒のコストを払えないなら撃てない（cpAfter は払った後の CP）
    if (cpAfter < 0) return false;
    // 自分の数が相手の数以上なら全員が選ばれ、固着持ち以外は全部戻る
    const own = me.field.length + entering;
    if (own < opp) return false;
    // strict: 撃った後に Lv3 のアタッカーを出せる時だけ撃つ（計測: 撃った直後の CP 1.65・アタック 0.55 回。ユーザー 2026-12-13）
    if (on('strict')) return this.angerDamage(me, cpAfter, extraMit) - fixed >= 1;
    // 相手の場が 3 体以上（戻せる数で）なら、全部戻せるだけで撃つ（ユーザー）
    if (movable >= 3) return true;
    // それ以外は、撃った後に Lv3 を 1 体か、出し直しを 1 体以上できれば撃つ（ユーザー）。固着持ちは残ってブロックする
    // split: 相手が 2 体以下の時は守りの意味が薄い。出し直しだけでは撃たず、Lv3 を出せる時に撃つ
    if (on('split')) return this.angerDamage(me, cpAfter, extraMit) - fixed >= 1;
    return this.angerDamage(me, cpAfter, extraMit) - fixed >= 1 || this.redeployCount(me, cpAfter) >= 1;
  }

  /**
   * 私怒の準備（撃つ前提が立つ時だけ）。
   * - 相手の数より多い自分のユニットのうち、手札に戻ってもメリットのない（同名が手札に無い）ものを撤退
   * - バウンスで手札が溢れるなら、価値の低い手札をトリガーゾーンへ
   */
  private angerPrep(req: DecisionRequest, me: Player): number {
    if (!this.angerArmed(me)) return -1;
    // keep: 引き金は、払う CP から戻る CP（ドーバーデーモンの CP+1）を引いた正味の CP で選ぶ
    const netCost = (c: Card): number => driveCost(me, c) - (on('keep') ? estimateDrive(me, c).cpGain : 0);
    const cp = me.cp.current;
    // 私怒は紫のインターセプト。紫のユニットが場にいなければ、引き金は紫のユニットにする
    const purpleOnField = units(me.field).some(u => colorOf(u) === PURPLE);
    const trigger = me.hand
      .filter(c => isUnitCard(c) && driveCost(me, c) <= cp)
      .filter(c => purpleOnField || colorOf(c) === PURPLE)
      // 引き金は Lv1 だけ（Lv2 はオーバーライドで Lv3 にする大事なカード。出しても戻って Lv1 になる）
      .filter(c => c.lv <= 1)
      .sort((a, b) => netCost(a) - netCost(b) || chinjuKeepValue(me, a) - chinjuKeepValue(me, b))[0];
    if (!trigger) return -1;
    // 私怒自身のコストも引いて判定する（発動時の判定と揃える。揃っていないと、置いて引き金を出しても撃たない）
    const angerCost = [...me.hand, ...me.trigger].find(c => idOf(c) === CHINJU.anger)?.catalog.cost ?? 0;
    const full = me.field.length >= MAX_FIELD;
    // ナイトガーデン（紫ゲージ 3 以上・紫のユニット）は引き金の召喚で私怒より先に使うので、その CP+2（コスト 1）も見込む
    const gardenCard = [...me.trigger, ...me.hand].find(c => idOf(c) === CHINJU.garden);
    const angerInZone = me.trigger.some(t => idOf(t) === CHINJU.anger);
    const gardenSlot = gardenCard !== undefined && (me.trigger.some(t => t.id === gardenCard.id) || MAX_TRIGGER - me.trigger.length >= (angerInZone ? 1 : 2));
    const gardenGain =
      gardenCard && gardenSlot && (purpleOnField || colorOf(trigger) === PURPLE) && cp - driveCost(me, trigger) >= gardenCard.catalog.cost
        ? 2 - gardenCard.catalog.cost
        : 0;
    // charge: 未知との遭遇（緑と紫のユニット）も私怒より先に使う。CP+1（コスト 0 のぶん）・紫 +1 を残す
    const encCard = on('charge') || ((me.purple ?? 0) < 3 && on('chain')) ? [...me.trigger, ...me.hand].find(c => idOf(c) === CHINJU.encounter) : undefined;
    const encColors = fieldColors(me.field, trigger);
    const encInZone = encCard !== undefined && me.trigger.some(t => t.id === encCard.id);
    const encSlot = encInZone || MAX_TRIGGER - me.trigger.length >= (angerInZone ? 1 : 2) + (gardenCard && !me.trigger.some(t => t.id === gardenCard.id) && gardenGain > 0 ? 1 : 0);
    const encUsable = encCard !== undefined && encSlot && encColors.has(GREEN) && encColors.has(PURPLE);
    const encGain = encCard && encUsable ? 1 - encCard.catalog.cost : 0;
    // chain: 紫 2 の時は、未知との遭遇で 3 にできる時だけ
    if ((me.purple ?? 0) < 3 && !(on('chain') && encUsable)) return -1;
    const cpAfterAll = cp - driveCost(me, trigger) - angerCost + gardenGain + encGain;
    if (!this.angerGo(me, full ? 0 : 1, cpAfterAll)) {
      // mit: 撃った後の Lv3 と同じ色のユニットを軽減に置けば撃てる（Lv3 を出せる）なら、先に置く。私怒の枠は残す
      if (!on('mit') || full) return -1;
      const slotsLeft = MAX_TRIGGER - me.trigger.length - (angerInZone ? 0 : 1);
      if (slotsLeft < 1) return -1;
      const mitSet = req.specs
        .flatMap((s, i) => (s.kind === 'triggerSet' && s.card && isUnitCard(s.card) && s.card.id !== trigger.id && idOf(s.card) !== CHINJU.kaguya
          && !me.trigger.some(t => isUnitCard(t) && colorOf(t) === colorOf(s.card ?? t)) ? [{ i, c: s.card }] : []))
        .filter(x => this.angerGo(me, 1, cpAfterAll, x.c))
        .sort((a, b) => chinjuKeepValue(me, a.c) - chinjuKeepValue(me, b.c))[0];
      if (mitSet) stat({ g: req.gameId, ev: 'mit' });
      if (mitSet) return this.tag(mitSet.i, `③ 私怒の準備: 撃った後の Lv3 の軽減に ${mitSet.c.catalog.name} を置く`);
      return -1;
    }
    // 私怒は紫のインターセプト。引き金が紫でなければ、場で唯一の紫のユニットは撤退させない（外すと撃てなくなる）
    const lastPurple = (u: Unit): boolean =>
      colorOf(trigger) !== PURPLE && colorOf(u) === PURPLE && !units(me.field).some(f => f.id !== u.id && colorOf(f) === PURPLE);
    // 場が埋まっていて引き金を出せない時は、1 体撤退して空ける（CP を余らせて終わらない。Lv3 は残す）
    if (full) {
      const out = req.specs
        .flatMap((s, i) => (s.kind === 'withdraw' && s.card instanceof Unit && s.card.lv < 3 && !lastPurple(s.card) ? [{ i, u: s.card }] : []))
        // 戻った時にオーバーライドの相手がいる（手札か場に同名がいる）ユニットは後回し
        .map(x => ({ ...x, pair: me.hand.some(h => sameName(h, x.u)) || units(me.field).some(f => f.id !== x.u.id && sameName(f, x.u)) ? 1 : 0 }))
        .sort((a, b) => a.pair - b.pair || colorLoss(me, a.u) - colorLoss(me, b.u) || a.u.lv - b.u.lv || a.u.currentBP - b.u.currentBP)[0];
      if (out) return this.tag(out.i, `③ 私怒の準備: 引き金を出すために ${out.u.catalog.name} を撤退`);
      return -1;
    }
    // 撃つと決めてから置く（トリガーゾーンは破壊の対象。使う直前に置く）
    if (!me.trigger.some(t => idOf(t) === CHINJU.anger)) {
      const set = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card !== undefined && idOf(s.card) === CHINJU.anger);
      if (set >= 0) return this.tag(set, '③ 私怒の準備: 撃つ直前に私を怒らせるなを置く');
      return -1;
    }
    const opp = units(me.opponent.field).length;
    const excess = me.field.length + 1 - opp;
    if (excess > 0) {
      const useless = req.specs
        .flatMap((s, i) => (s.kind === 'withdraw' && s.card instanceof Unit ? [{ i, u: s.card }] : []))
        // 戻った時にオーバーライドの相手がいる（手札か場に同名がいる）ユニットは残す
        .filter(({ u }) => !me.hand.some(h => sameName(h, u)) && !units(me.field).some(f => f.id !== u.id && sameName(f, u)))
        .filter(({ u }) => !lastPurple(u))
        .sort((a, b) => colorLoss(me, a.u) - colorLoss(me, b.u) || a.u.currentBP - b.u.currentBP)[0];
      if (useless) return this.tag(useless.i, `③ 私怒の準備: 戻してもメリットのない ${useless.u.catalog.name} を撤退`);
    }
    // mit: 撃った後に Lv3 にして出すユニットと同じ色のユニットを、先に軽減としてトリガーゾーンに置く（手札の空きも作る）。
    // 私怒・ナイトガーデン・未知のための枠は残す
    if (on('mit') && !me.trigger.some(t => isUnitCard(t))) {
      const pendingSets = (me.trigger.some(t => idOf(t) === CHINJU.garden) ? 0 : gardenGain > 0 ? 1 : 0) + (encCard && !encInZone && encGain > 0 ? 1 : 0);
      if (MAX_TRIGGER - me.trigger.length > pendingSets) {
        const back = [...units(me.field), trigger];
        const backIds = new Set(back.map(u => u.id));
        const handAfter = [...me.hand.filter(c => c.id !== trigger.id), ...back];
        const groups = lv3Groups(handAfter, c => (backIds.has(c.id) ? 1 : Math.max(1, c.lv)));
        const cpAfter = cp - driveCost(me, trigger) - angerCost + gardenGain + encGain;
        const need = groups.filter(g => g.currentCost > cpAfter && g.currentCost - 1 <= cpAfter).map(colorOf);
        const spare = req.specs
          .flatMap((s, i) => (s.kind === 'triggerSet' && s.card && isUnitCard(s.card) && s.card.id !== trigger.id && need.includes(colorOf(s.card))
            && !groups.some(g => sameName(g, s.card ?? g)) && idOf(s.card) !== CHINJU.kaguya ? [{ i, c: s.card }] : []))
          .sort((a, b) => chinjuKeepValue(me, a.c) - chinjuKeepValue(me, b.c))[0];
        if (spare) return this.tag(spare.i, `③ 私怒の準備: 撃った後の Lv3 の軽減に ${spare.c.catalog.name} を置く`);
      }
    }
    const bounce = Math.min(me.field.length + 1, opp + Math.max(0, excess));
    // room2: 引き金自身のドロー・サーチ、先に使うナイトガーデンの 1 枚も数える。待避できるのは、インターセプト・トリガーに加えて、
    // 撃った後に Lv3 の組にならないユニット（同名が手札・戻るユニットに無い）。置いたユニットは軽減にもなる
    const room2 = on('room2');
    const pre = room2 ? estimateDrive(me, trigger).gained + (gardenGain > 0 ? 1 : 0) : 0;
    const over = me.hand.length - 1 + pre + bounce - MAX_HAND;
    const pending = room2 ? (me.trigger.some(t => idOf(t) === CHINJU.garden) || gardenGain <= 0 ? 0 : 1) + (encCard && !encInZone && encGain > 0 ? 1 : 0) : 0;
    if (over > 0 && MAX_TRIGGER - me.trigger.length > pending) {
      const backAll = [...units(me.field), trigger];
      const lonely = (c: Card): boolean =>
        isUnitCard(c) && idOf(c) !== CHINJU.anger && !backAll.some(u => u.id !== c.id && sameName(u, c)) && !me.hand.some(h => h.id !== c.id && sameName(h, c));
      const low = req.specs
        .flatMap((s, i) => {
          if (s.kind !== 'triggerSet' || !s.card || s.card.id === trigger.id || idOf(s.card) === CHINJU.anger) return [];
          if (stashable(me, s.card)) return [{ i, v: stashOrder(me, s.card) }];
          if (room2 && lonely(s.card)) return [{ i, v: 50 + chinjuKeepValue(me, s.card) }];
          return [];
        })
        .sort((a, b) => a.v - b.v)[0];
      if (low) {
        stat({ g: req.gameId, ev: 'room', over });
        return this.tag(low.i, `③ 私怒の準備: バウンスで ${over} 枚溢れるので手札を待避`);
      }
    }
    // charge: 未知との遭遇が手札にあれば一緒に置く（私怒より先に使う）
    if (encCard && !encInZone && encGain > 0 && me.trigger.length < MAX_TRIGGER) {
      const enc = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card !== undefined && s.card.id === encCard.id);
      if (enc >= 0) return this.tag(enc, '③ 私怒の準備: 先に使う未知との遭遇を置く');
    }
    // ナイトガーデンが手札にあれば、私怒より先に使えるように一緒に置く（私怒で紫ゲージが減ると使えなくなる）
    if (!me.trigger.some(t => idOf(t) === CHINJU.garden) && me.trigger.length < MAX_TRIGGER && me.hand.length - 1 < MAX_HAND) {
      const garden = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card !== undefined && idOf(s.card) === CHINJU.garden);
      const gardenCost = me.hand.find(c => idOf(c) === CHINJU.garden)?.catalog.cost ?? 1;
      if (garden >= 0 && cp - driveCost(me, trigger) >= gardenCost) return this.tag(garden, '③ 私怒の準備: 先に使うナイトガーデンを置く');
    }
    // 準備ができたら、引き金のユニット（Lv3 でないもの）をそのまま出す。別のユニットを先に出すと撃てなくなる
    const go = req.specs.findIndex(s => s.kind === 'drive' && s.card !== undefined && s.card.id === trigger.id);
    if (go >= 0) return this.tag(go, `③ 私怒の引き金: ${trigger.catalog.name}`);
    return -1;
  }

  // ---------------- ブロック ----------------

  /**
   * 汎用ルーチンのブロックを、フラワーアレンジメントを念頭に置いて直す（ユーザー）。
   * 同じ結果（勝つ・負ける）になるブロッカーのうち、外れても色の損が少ないもの（緑から）にする
   */
  private blockByColor(req: DecisionRequest, me: Player, r: DecisionResult): DecisionResult {
    const chosen = req.specs[r.index]?.card;
    const attacker = req.prompt.source;
    if (!(chosen instanceof Unit) || !(attacker instanceof Unit)) return r;
    const wins = (u: Unit): boolean => u.currentBP >= attacker.currentBP;
    const alt = req.specs
      .flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit && s.card.owner.id === me.id ? [{ i, u: s.card }] : []))
      .filter(x => wins(x.u) === wins(chosen) && x.u.lv <= chosen.lv)
      .sort((a, b) => colorLoss(me, a.u) - colorLoss(me, b.u) || a.u.currentBP - b.u.currentBP)[0];
    if (!alt || alt.i === r.index || colorLoss(me, alt.u) >= colorLoss(me, chosen)) return r;
    return { index: alt.i, note: `${r.note ?? 'ブロック'}（アレンジメントの色を残すため ${chosen.catalog.name} → ${alt.u.catalog.name}）` };
  }

  /**
   * ユニットは使い捨て（ユーザー）。攻撃回数を考えて、ライフの損が減るならブロックする。
   * - 勝てる（相討ち以上の）ブロックは必ずする
   * - 負けるブロックは 1 体でアタック 1 回を止める。ただし相手の Lv2 に負けると、相手が Lv3 になって OC し、もう一度アタックしてくる。
   *   そのため Lv2 のアタックを 1 点分止めるには 2 体要る
   * - 残りのブロッカーで止められる点数が最大になるように、このアタックを止めるかを決める（安いものから止める）
   */
  private block(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const picks = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit && s.card.owner.id === me.id ? [{ i, u: s.card }] : []));
    if (picks.length === 0) return pass;
    const attacker = req.prompt.source;
    if (!(attacker instanceof Unit)) return -1;
    const winners = picks.filter(p => p.u.currentBP >= attacker.currentBP).sort((a, b) => a.u.currentBP - b.u.currentBP);
    if (winners[0]) return this.tag(winners[0].i, `ブロック: 負けない（${winners[0].u.catalog.name}）`);

    // 止めるのに要るブロッカーの数（1 点あたり）
    const costOf = (u: Unit, blockerBP: number): number => (u.lv === 2 && u.currentBP > blockerBP ? 2 : 1);
    const blockers = picks.length;
    const weakestBP = Math.min(...picks.map(p => p.u.currentBP));
    const others = units(me.opponent.field).filter(u => u.id !== attacker.id && canAttackNow(u));
    const costs = [costOf(attacker, weakestBP), ...others.map(u => costOf(u, weakestBP))];
    // 安い順に止めた時、このアタック（先頭）を止める計画に入るか。同じ費用なら今のアタックを先に止める
    const order = costs.map((c, k) => ({ c, k })).sort((a, b) => a.c - b.c || a.k - b.k);
    let budget = blockers;
    let stopThis = false;
    let through = 0;
    for (const o of order) {
      if (o.c > budget) {
        through++;
        continue;
      }
      budget -= o.c;
      if (o.k === 0) stopThis = true;
    }
    const total = costs.length;
    // 計画どおりでもライフが尽きるなら、とにかく止める
    const lethal = me.life.current <= through;
    if (!stopThis && !lethal && pass >= 0) {
      return this.tag(pass, `スルー（アタック ${total} 回・ブロッカー ${blockers} 体。止めても点数の差がない）`);
    }
    const fodder = [...picks].sort((a, b) => a.u.currentBP - b.u.currentBP || a.u.lv - b.u.lv)[0];
    return fodder ? this.tag(fodder.i, `ブロック: 使い捨て（${fodder.u.catalog.name}、アタック ${total} 回・ブロッカー ${blockers} 体）`) : pass;
  }

  // ---------------- 自分のターンのインターセプト ----------------

  private intercept(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card ? [{ i, c: s.card }] : []));
    const room = MAX_HAND - me.hand.length;
    const arkMode = this.arkTurn === this.turnOf(req.core);
    for (const { i, c } of cands) {
      const id = idOf(c);
      if (id === CHINJU.anger) {
        // 私怒は紫ゲージを 3 減らすので、ナイトガーデン・未知・一葉（使うもの）を先に使う（ユーザー）
        // save: 私怒で戻る味方の分の手札の空きを、先に引くカードで潰さない（溢れたユニットは捨札に行く）
        const spare = on('save') && this.angerGo(me, 0, me.cp.current - c.catalog.cost) ? MAX_HAND - me.hand.length - me.field.length : 99;
        const others = cands.some(o => {
          const oid = idOf(o.c);
          return (
            oid === CHINJU.encounter ||
            (oid === CHINJU.garden && (room >= 1 || me.hand.some(h => isUnitCard(h))) && spare >= 1) ||
            (oid === CHINJU.leaf && room >= (me.deck.length <= 1 ? 2 : 1) && !leafWait(me, undefined) && spare >= (me.deck.length <= 1 ? 2 : 1))
          );
        });
        if (others) continue;
        // 私怒と OC カードを併用しない（ユーザー）: 引き金が Lv3 だと、貴重な打点を Lv1 に戻し、OC 効果も発動前に手札に戻ってしまう
        const ocTrigger = this.lastDriven !== undefined && this.lastDriven.lv >= 3;
        if (!arkMode && !ocTrigger && this.angerGo(me, 0, me.cp.current - c.catalog.cost)) {
          this.firedTurn = this.turnOf(req.core);
          stat({ g: req.gameId, t: this.firedTurn, ev: 'fire', opp: me.opponent.life.current, oppUnits: units(me.opponent.field).length, cp: me.cp.current });
          return this.tag(i, '私を怒らせるな: 相手の場を全部戻せる（相手 3 体以上、または撃った後に Lv3・出し直しができる）');
        }
        continue;
      }
      if (id === CHINJU.encounter) return this.tag(i, '未知との遭遇: CP+1・紫+1');
      if (id === CHINJU.garden && (room >= 1 || me.hand.some(h => isUnitCard(h)))) return this.tag(i, 'ナイトガーデン: CP+2・1 枚引く');
      if (id === CHINJU.leaf) {
        const n = me.deck.length <= 1 ? 2 : 1;
        // デッキ 1 枚以下で 2 枚引くなら、手札の空きが 2 枚ある時に使う。デッキが少なければ、先に他で引いてから
        if (room >= n && !leafWait(me, undefined)) return this.tag(i, `最後の一葉: ${n} 枚引く`);
        continue;
      }
    }
    return this.tag(pass >= 0 ? pass : 0, 'インターセプトを使わない');
  }

  // ---------------- カードを選ぶ効果（ルインリードの捨札・リーナの回収など） ----------------

  private pickCard(req: DecisionRequest, me: Player): number {
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card ? [{ i, c: s.card }] : []));
    if (cands.length === 0) return -1;
    const inHand = (c: Card): boolean => me.hand.some(h => h.id === c.id);
    if (cands.every(x => inHand(x.c))) {
      // 手札から捨てる: 価値の低いもの
      return cands.sort((a, b) => chinjuKeepValue(me, a.c) - chinjuKeepValue(me, b.c))[0]?.i ?? -1;
    }
    if (cands.some(x => x.c.owner.id !== me.id)) return -1;
    // 回収・サーチ: Lv3 を作れるもの ＞ 私怒（紫 3 以上）＞ 価値の高いもの
    const score = (c: Card): number => {
      let v = chinjuKeepValue(me, c);
      const same = me.hand.filter(h => sameName(h, c));
      if (isUnitCard(c) && same.reduce((n, h) => n + Math.max(1, h.lv), 0) + 1 >= 3) v += 3;
      // pairpick: 同名が手札にあれば（次の 1 枚で Lv3 に近づく）、組の材料として少し優先する
      else if (on('pairpick') && isUnitCard(c) && same.length > 0) v += 1.5;
      if (idOf(c) === CHINJU.anger && (me.purple ?? 0) >= 3) v += 2;
      // コストが 1 足りない OC ユニット（手札で Lv3）があるなら、その色の軽減になるユニット（ユーザー）
      if (isUnitCard(c) && !me.trigger.some(t => isUnitCard(t) && colorOf(t) === colorOf(c))) {
        const short = lv3Groups(me.hand).some(u => colorOf(u) === colorOf(c) && driveCost(me, u) === me.cp.current + 1);
        if (short) v += 2.5;
      }
      return v;
    };
    return cands.sort((a, b) => score(b.c) - score(a.c))[0]?.i ?? -1;
  }
}
