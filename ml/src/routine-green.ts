/**
 * 規定のデッキ（緑単：神風テトラかぐや）を、規定のルーチンで回すルール型エージェント。
 * 回し方は ml/docs/green-mono-routine.md のフローチャートに従う。
 *
 * 赤単（routine.ts）と同じく、メインフェイズは上から順に判定し、行動したら最初に戻る。
 * ユニットを出す順番は、ターン内の展開を探索して決める（planTurn）。神風 → 軽減 → アトゥムで CP がどこまで増えるか、
 * ブリギッドのおしおき・連撃・ジャンヌでどれだけ盤面を取れるかを、手札・捨札・相手の盤面から見積もる。
 * かぐや OC は、その最善の展開と「OC 後の CP と 7 枚の手札」を比べて、上回る時だけ方針にする。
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
  handOverflow,
  ignoresDamage,
  isUnitCard,
  isVirus,
  lethalAttacker,
  pickDamageTarget,
  pickOwnLoss,
  pickReduceTarget,
  pickRemovalTarget,
  prepareDrive,
  realUnits,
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
  /** かぐや OC の評価に足す値（正ならリセットを好む） */
  kaguyaBias: number;
  /** デッキが 2 枚以上ある時に、一葉を使わずに温存する確率 */
  leafConserve: number;
  /** 連撃の起点にならない時に、ドーバーデーモンを出さない確率 */
  doverConserve: number;
}

export const STRICT_GREEN_PERSONALITY: GreenPersonality = {
  riskyAttack: 0,
  kaguyaBias: 0,
  leafConserve: 0.5,
  doverConserve: 1,
};

export function sampleGreenPersonality(rng: () => number = Math.random): GreenPersonality {
  return {
    riskyAttack: 0.05 + rng() * 0.3,
    kaguyaBias: (rng() - 0.5) * 1.5,
    leafConserve: 0.3 + rng() * 0.6,
    doverConserve: 0.5 + rng() * 0.5,
  };
}

export interface GreenRoutineStats {
  games: number;
  /** Lv3 のかぐやを出した回数 */
  kaguya: number;
  /** 神風で CP を増やしてアトゥムを出す展開を選んだターン */
  rampTurns: number;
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
  /** 引く分が手札の上限を超えるので、空きを作った回数 */
  handRoom: number;
  /** リーサルで全員アタックした回数 */
  lethal: number;
}

export const emptyGreenStats = (): GreenRoutineStats => ({
  games: 0,
  kaguya: 0,
  rampTurns: 0,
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
  handRoom: 0,
  lethal: 0,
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
      // 場にいれば 2 体目は要らない
      return same >= 2 || units(me.field).some(u => roleOf(u) === 'brigid') ? 41 + green : 0;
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

// ---------------- ターン内の展開の探索（§3.1） ----------------

/** 見積もりの重み */
const W = {
  /** 場に残るユニットの BP 1000 あたり */
  body: 0.15,
  /** 1 枚引く */
  draw: 0.5,
  /** ブリギッドで 1 枚捨てる */
  discard: 0.25,
  /** 攻撃禁止 1 体 */
  attackBan: 0.25,
  /** 沈黙 1 体 */
  silence: 0.3,
  /** 基本 BP を削ったが倒せなかった時の 1000 あたり */
  chip: 0.04,
} as const;

/** 手札に残しておく価値（使うとその分を引く）。ギルガメッシュは相手が並んだ時のために温存する */
const KEEP: Partial<Record<Role, number>> = {
  gilgamesh: 1.0,
  atum: 0.3,
  jeanne: 0.3,
  percival: 0.3,
  brigid: 0.3,
  proud: 0.25,
};

interface SimOpp {
  bp: number;
  cost: number;
  lv: number;
  /** ウィルス（相手にとって不利なユニット。倒すと相手が得をする） */
  virus: boolean;
  /** 【不滅】（BP が 0 以下になっても破壊されない） */
  immortal: boolean;
  /** 効果ダメージが通らない（【秩序の盾】【不滅】【王の治癒力】・ジャンヌの吸収） */
  immune: boolean;
}

interface SimMine {
  role: Role | undefined;
  bp: number;
  evolve: boolean;
  /** ウィルス（進化元にできない） */
  virus: boolean;
}

interface SimState {
  cp: number;
  hand: Card[];
  field: SimMine[];
  opp: SimOpp[];
  /** 連撃の条件（このターンにコスト 2 以上の緑を使った） */
  combo: boolean;
  /** トリガーゾーンに軽減（緑のユニット）がある：次の緑のユニットが −1 */
  zoneMit: boolean;
  /** 使える神風（ゾーン ＋ 手札） */
  kamikaze: number;
  greenTrash: number;
  jeanneDeck: number;
  /** テトラ（ゾーン ＋ 手札）でまだ 7CP を引いていない */
  tetra: boolean;
  /** 起点にしたドーバーの後に、連撃を使うユニットが続いていない */
  doverPending: boolean;
  score: number;
  /** 神風で CP を増やした回数 */
  ramp: number;
  /** このターンに引いた枚数（手札の上限を超えて引いた分は数えない） */
  drawn: number;
}

/** n 枚引く（1 枚の価値 w）。手札の上限（7 枚）を超える分は引けずに無駄になる */
function simDraw(s: SimState, n: number, w: number = W.draw): void {
  const room = Math.max(0, MAX_HAND - s.hand.length - s.drawn);
  const k = Math.min(n, room);
  s.drawn += k;
  s.score += k * w;
}

/** spare は 1CP 足りない時に軽減としてトリガーゾーンに置くカード */
export type PlanMove = { kind: 'drive'; card: Card; spare?: Card } | { kind: 'evolve'; card: Card; base: number; spare?: Card };

export interface TurnPlan {
  score: number;
  moves: PlanMove[];
  /** 神風で CP を増やした回数 */
  ramp: number;
  cpEnd: number;
}

interface PlanCtx {
  lifeDamage: number;
  greenUnitDeck: number;
  doverPenalty: number;
  handLow: boolean;
}

const baseBP = (c: Card): number => c.catalog.bp?.[Math.min(Math.max(c.lv, 1), 3) - 1] ?? 0;
const killValue = (o: SimOpp): number => 1 + Math.min(o.cost, 7) * 0.15 + (o.lv >= 3 ? 0.3 : 0);
const bodyValue = (field: SimMine[]): number => field.reduce((a, u) => a + (Math.max(u.bp, 0) / 1000) * W.body, 0);

function cloneSim(s: SimState): SimState {
  return {
    ...s,
    hand: [...s.hand],
    field: s.field.map(u => ({ ...u })),
    opp: s.opp.map(o => ({ ...o })),
  };
}

/** 相手ユニットの基本 BP を amount 減らす。倒せる中で一番価値の高いもの、倒せなければ一番大きいもの */
function simReduce(s: SimState, amount: number): void {
  if (s.opp.length === 0 || amount <= 0) return;
  // ウィルス・【不滅】は選ばない（pickReduceTarget と同じ）
  const ok = (o: SimOpp): boolean => !o.virus && !o.immortal;
  let idx = -1;
  s.opp.forEach((o, i) => {
    const cur = s.opp[idx];
    if (ok(o) && o.bp <= amount && (!cur || cur.bp > amount || killValue(o) > killValue(cur))) idx = i;
  });
  if (idx < 0) {
    s.opp.forEach((o, i) => {
      const cur = s.opp[idx];
      if (ok(o) && (!cur || o.bp > cur.bp)) idx = i;
    });
  }
  const o = s.opp[idx];
  if (!o) return;
  if (o.bp <= amount) {
    s.score += killValue(o);
    s.opp.splice(idx, 1);
  } else {
    o.bp -= amount;
    s.score += (amount / 1000) * W.chip;
  }
}

/** ブリギッドの風のおしおき：出たユニットと相手 1 体が、お互いの BP 分のダメージを与えあう（§7.1 と同じ選び方） */
function simOshioki(s: SimState, me: SimMine): void {
  if (s.opp.length === 0) return;
  const x = me.bp;
  if (me.role === 'jeanne') {
    // ジャンヌは効果ダメージを受けず、その分 BP が上がる
    let idx = 0;
    s.opp.forEach((o, i) => {
      if (o.bp > (s.opp[idx]?.bp ?? 0)) idx = i;
    });
    const o = s.opp[idx];
    if (!o) return;
    const hit = o.bp;
    if (o.bp <= x) {
      s.score += killValue(o);
      s.opp.splice(idx, 1);
    } else o.bp -= x;
    me.bp += hit;
    return;
  }
  // ダメージが通らない相手・ウィルスは選ばない（oshiokiTarget と同じ）。それしかいなければ、受ける側の損が小さい相手
  const all = [...s.opp.keys()].sort((a, b) => (s.opp[b]?.bp ?? 0) - (s.opp[a]?.bp ?? 0));
  const hittable = all.filter(i => !s.opp[i]?.virus && !s.opp[i]?.immune);
  const byBP = hittable.length ? hittable : all.filter(i => !s.opp[i]?.virus);
  if (byBP.length === 0) return;
  const survive = hittable.find(i => (s.opp[i]?.bp ?? Infinity) < x);
  const trade = me.role === 'kaguya' ? undefined : hittable.find(i => s.opp[i]?.bp === x);
  const idx = survive ?? trade ?? byBP.at(-1);
  if (idx === undefined) return;
  const o = s.opp[idx];
  if (!o) return;
  const hit = o.bp;
  if (o.immune) {
    // 相手は傷つかず、出たユニットだけが BP 分のダメージを受ける
  } else if (o.bp <= x) {
    s.score += killValue(o);
    s.opp.splice(idx, 1);
  } else o.bp -= x;
  me.bp -= hit;
  if (me.bp <= 0) s.field = s.field.filter(u => u !== me);
}

/**
 * 軽減に回してよい手札（spareMitigation と同じ）。exclude は今から出すカード。
 * アトゥム・ジャンヌ・パーシヴァル・ブリギッドは 2 枚以上ある時（ブリギッドは場にいる時も）だけ。
 * lastResort なら、1 枚しかないそれらも最後の候補にする（探索で、温存価値を払ってでも出したい手を試すため）
 */
export function pickSpare(hand: Card[], exclude: Card | undefined, fieldRoles: (Role | undefined)[], lastResort = false): Card | undefined {
  const order: Role[] = ['knight', 'beetle', 'dover', 'proud', 'atum', 'jeanne', 'percival', 'brigid'];
  const keepOne: Role[] = ['atum', 'jeanne', 'percival', 'brigid'];
  const precious = (c: Card): boolean => {
    const r = roleOf(c);
    if (!r || !keepOne.includes(r)) return false;
    if (r === 'brigid' && fieldRoles.includes('brigid')) return false;
    return hand.filter(h => h !== exclude && roleOf(h) === r).length < 2;
  };
  const rank = (c: Card): number => {
    const r = roleOf(c);
    return (r ? order.indexOf(r) : 0) + (precious(c) ? 100 : 0);
  };
  return hand
    .filter(c => c !== exclude && isGreen(c) && isUnitCard(c) && roleOf(c) !== 'kaguya')
    .filter(c => lastResort || !precious(c))
    .sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * 1 手を進める。出せなければ undefined。
 * 解決順はエンジンと同じ：自身の効果 → ブリギッドのおしおき → テトラ → 神風（インターセプト）
 */
function simPlay(src: SimState, move: PlanMove, ctx: PlanCtx): SimState | undefined {
  const card = move.card;
  const role = roleOf(card);
  if (move.kind === 'drive' && src.field.length >= MAX_FIELD) return undefined;
  const s = cloneSim(src);
  // コストと軽減
  let cost = card.catalog.cost;
  if (isGreen(card) && s.zoneMit) {
    cost = Math.max(cost - 1, 0);
    s.zoneMit = false;
  } else if (isGreen(card) && cost > s.cp && cost - 1 <= s.cp) {
    const spare = move.spare;
    if (!spare || !s.hand.includes(spare)) return undefined;
    s.hand = s.hand.filter(c => c !== spare);
    // 軽減に回したカードの温存価値（1 枚しかない主力は、さらに重く）
    const sr = roleOf(spare);
    const precious = pickSpare(s.hand.concat(spare), card, s.field.map(u => u.role)) === undefined;
    s.score -= (sr ? (KEEP[sr] ?? 0.1) : 0.1) + (precious ? 0.4 : 0);
    cost -= 1;
  }
  if (cost > s.cp) return undefined;
  s.cp -= cost;
  s.hand = s.hand.filter(c => c !== card);
  s.score -= role ? (KEEP[role] ?? 0.1) : 0.1;

  const comboBefore = s.combo;
  const brigidOut = s.field.some(u => u.role === 'brigid');
  const heroes = (): number => s.field.filter(u => u.role === 'jeanne' || u.role === 'percival').length;
  let me: SimMine;
  if (move.kind === 'evolve') {
    const base = s.field[move.base];
    if (!base) return undefined;
    me = { role, bp: baseBP(card) + ctx.lifeDamage * 1000, evolve: true, virus: false };
    s.field[move.base] = me;
  } else {
    me = { role, bp: baseBP(card), evolve: false, virus: false };
    s.field.push(me);
  }
  // アトゥムは場のユニット数 × 500 の BP を得る（ブリギッドのおしおきで当てる BP にも乗る）
  if (role === 'atum') me.bp += s.field.length * 500;
  // ブリギッドは 1 体で足りる。2 体目は軽減か温存に回す
  if (role === 'brigid' && brigidOut) s.score -= 0.8;
  const big = card.catalog.cost >= 2;

  // 自身の効果
  switch (role) {
    case 'dover':
      s.cp += 1;
      simDraw(s, 1);
      if (!comboBefore) s.doverPending = true;
      break;
    case 'beetle':
      s.cp += 2;
      if (comboBefore) simDraw(s, 1);
      break;
    case 'knight':
      if (ctx.greenUnitDeck > 0) simDraw(s, 1);
      break;
    case 'proud':
      if (comboBefore) simReduce(s, 5000);
      break;
    case 'brigid':
      s.score += W.draw * 0.8 - W.discard;
      break;
    case 'jeanne':
      simReduce(s, me.bp);
      break;
    case 'atum': {
      const costs = s.opp.filter(o => !o.virus).map(o => Math.min(o.cost, 7));
      const n = Math.min(2, costs.length);
      const mean = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0;
      s.cp += mean * n;
      s.score += n * W.attackBan;
      break;
    }
    case 'gilgamesh': {
      const real = s.opp.filter(o => !o.virus);
      const lv3 = real.filter(o => o.lv >= 3);
      if (lv3.length > 0 && lv3.length * 2 >= real.length) {
        for (const o of lv3) s.score += killValue(o);
        s.opp = s.opp.filter(o => o.lv < 3 || o.virus);
      } else s.score += real.length * W.silence;
      break;
    }
    case 'percival':
      if (s.jeanneDeck <= 0) simReduce(s, heroes() * 2000);
      break;
    default:
      break;
  }
  if (brigidOut && big && role !== 'brigid') simOshioki(s, me);

  // パーシヴァル ① ：デッキのジャンヌに進化（もう一度「出た時」が起きる）
  if (role === 'percival' && s.jeanneDeck > 0 && s.field.includes(me)) {
    s.jeanneDeck--;
    const jeanne: SimMine = { role: 'jeanne', bp: 4000 + ctx.lifeDamage * 1000, evolve: true, virus: false };
    s.field = s.field.map(u => (u === me ? jeanne : u));
    simReduce(s, jeanne.bp);
    if (brigidOut) simOshioki(s, jeanne);
  }
  // テトラ：最初に出したユニットで、コスト 7 を 2 枚引く
  if (s.tetra) {
    s.tetra = false;
    simDraw(s, 2, W.draw * 0.8);
  }
  // 神風（3CP 払って +5）
  while (s.kamikaze > 0 && s.greenTrash >= 10 && s.cp >= 3 && s.cp <= 10) {
    s.cp = Math.min(12, s.cp + 2);
    s.kamikaze--;
    s.greenTrash++;
    s.combo = true;
    s.ramp++;
  }
  s.cp = Math.min(12, s.cp);
  if (isGreen(card) && big) {
    s.combo = true;
    if (role !== 'dover') s.doverPending = false;
  }
  return s;
}

/** ジャンヌの進化元に一番よい場のユニット（jeanneBaseScore と同じ順） */
function simJeanneBase(field: SimMine[]): number {
  const score = (u: SimMine): number => {
    if (u.evolve || u.virus) return -1;
    const order: Partial<Record<Role, number>> = { kaguya: 7, knight: 6, dover: 5, beetle: 4, percival: 3.5, proud: 3 };
    if (u.role === 'brigid' || u.role === 'atum' || u.role === 'jeanne') return -1;
    return u.role ? (order[u.role] ?? 1) : 1;
  };
  let best = -1;
  let bestScore = -1;
  field.forEach((u, i) => {
    const sc = score(u);
    if (sc >= 0 && sc > bestScore) {
      bestScore = sc;
      best = i;
    }
  });
  return best;
}

function simMoves(s: SimState): PlanMove[] {
  const seen = new Set<string>();
  const moves: PlanMove[] = [];
  // 同名は Lv の高いものを出す
  for (const c of [...s.hand].sort((a, b) => b.lv - a.lv)) {
    if (!(c instanceof Unit) || seen.has(c.catalog.name)) continue;
    const r = roleOf(c);
    if (r === 'kaguya') continue;
    seen.add(c.catalog.name);
    // 1CP 足りない時に軽減に置くカード（ふつうの候補が無ければ、1 枚しかない主力も試す）
    const cost = c.catalog.cost;
    const roles = s.field.map(u => u.role);
    const spare =
      !s.zoneMit && isGreen(c) && cost > s.cp && cost - 1 <= s.cp
        ? (pickSpare(s.hand, c, roles) ?? pickSpare(s.hand, c, roles, true))
        : undefined;
    if (c instanceof Evolve) {
      const base = simJeanneBase(s.field);
      if (base >= 0) moves.push({ kind: 'evolve', card: c, base, spare });
    } else moves.push({ kind: 'drive', card: c, spare });
  }
  return moves;
}

function simTerminal(s: SimState, start: SimState, ctx: PlanCtx): number {
  let v = s.score + bodyValue(s.field) - bodyValue(start.field);
  if (s.doverPending && !ctx.handLow) v -= ctx.doverPenalty;
  return v;
}

function simSearch(s: SimState, start: SimState, ctx: PlanCtx, depth: number): { score: number; moves: PlanMove[]; end: SimState } {
  const none: PlanMove[] = [];
  let best = { score: simTerminal(s, start, ctx), moves: none, end: s };
  if (depth <= 0) return best;
  for (const m of simMoves(s)) {
    const next = simPlay(s, m, ctx);
    if (!next) continue;
    const r = simSearch(next, start, ctx, depth - 1);
    if (r.score > best.score + 1e-9) best = { score: r.score, moves: [m, ...r.moves], end: r.end };
  }
  return best;
}

/**
 * このターンの展開を探索する（§3.1）。手札のユニットを出す順番を、最大 depth 手まで全部試し、
 * 倒せる相手・場に残る BP・引ける枚数・神風とアトゥムで増える CP を合わせた評価が一番高い順番を返す。
 * 相手の盤面と、捨札の緑の枚数（神風の条件）は実際の値を使う。デッキから引くカードは見積もりだけ
 */
export function planTurn(
  core: Core,
  me: Player,
  personality: GreenPersonality,
  depth = 5,
  hand: Card[] = me.hand
): TurnPlan {
  const dc = countDeck(me);
  const zoneOrHand = (r: Role): number => [...me.hand, ...me.trigger].filter(c => roleOf(c) === r).length;
  const start: SimState = {
    cp: me.cp.current,
    hand: [...hand],
    field: units(me.field).map(u => ({ role: roleOf(u), bp: u.currentBP, evolve: u instanceof Evolve, virus: isVirus(u) })),
    // 【加護】は効果で選べないので、効果の見積もりに入れない
    opp: units(me.opponent.field)
      .filter(u => !u.hasKeyword('加護'))
      .map(u => ({
        bp: u.currentBP,
        cost: u.catalog.cost,
        lv: u.lv,
        virus: isVirus(u),
        immortal: u.hasKeyword('不滅'),
        immune: ignoresDamage(u, u.currentBP),
      })),
    combo: comboActive(core, me),
    zoneMit: me.trigger.some(c => isGreen(c) && isUnitCard(c)),
    kamikaze: zoneOrHand('kamikaze'),
    greenTrash: dc.greenTrash,
    jeanneDeck: dc.jeanneDeck,
    tetra: zoneOrHand('tetra') > 0 && dc.big > 0 && me.hand.length < MAX_HAND,
    doverPending: false,
    score: 0,
    ramp: 0,
    drawn: 0,
  };
  const ctx: PlanCtx = {
    lifeDamage: Math.max(me.life.max - me.life.current, 0),
    greenUnitDeck: dc.greenUnitDeck,
    doverPenalty: 0.8 * personality.doverConserve,
    handLow: me.hand.length <= 2 || units(me.field).length === 0,
  };
  const r = simSearch(start, start, ctx, depth);
  return { score: r.score, moves: r.moves, ramp: r.end.ramp, cpEnd: r.end.cp };
}

/**
 * かぐや OC の見積もり（§4）。目的は 2 つ：
 *  - 大量に引いてデッキを回し、使い切ったジャンヌ・ブリギッド・パーシヴァルを引き直す
 *  - 相手のユニットが少ない時に、OC 後の CP と手札で Lv3 のユニットやプラウドドラゴンを連打して盤面を取る
 * 失うもの（自分の場・手札）を引いて、planTurn の最善と比べる
 */
export function kaguyaValue(me: Player, personality: GreenPersonality, kaguyaCost: number): number {
  const dc = countDeck(me);
  const kamikaze =
    dc.greenTrash >= 10 &&
    [...me.hand, ...me.trigger].some(c => roleOf(c) === 'kamikaze') &&
    me.cp.current - kaguyaCost >= 3;
  const cpAfter = Math.min(12, me.cp.current - kaguyaCost + (kamikaze ? 2 : 0) + 7);
  // 引く 7 枚に入る主力の見込み（デッキが 7 枚未満なら、残りは新しい 40 枚から）
  const keyRoles: Role[] = ['jeanne', 'brigid', 'percival'];
  const keyDeck = me.deck.filter(c => {
    const r = roleOf(c);
    return r !== undefined && keyRoles.includes(r);
  }).length;
  const keyDraw =
    dc.deck >= 7 ? (7 * keyDeck) / Math.max(dc.deck, 1) : keyDeck + ((7 - dc.deck) * 9) / 40;
  const draws = 7 * W.draw * 0.6 + keyDraw * 0.6;
  const handLoss = me.hand
    .filter(c => roleOf(c) !== 'kaguya')
    .reduce((a, c) => a + (fodderScore(c, me, dc) >= 40 ? 0.05 : 0.35), 0);
  // ウィルスは消えた方が得なので、失うものに数えない
  const fieldLoss = realUnits(me.field).reduce((a, u) => a + (u.currentBP / 1000) * W.body * 2 + 0.3, 0);
  const opp = realUnits(me.opponent.field).length;
  const oppFew = opp <= 1 ? 1.0 : opp === 2 ? 0.4 : 0;
  return cpAfter * 0.3 + draws - handLoss - fieldLoss + oppFew + personality.kaguyaBias;
}

type Mode = 'none' | 'kaguya';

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
    const plan = planTurn(core, me, this.personality);
    if (this.turnKey !== key || this.mode === 'none') {
      if (this.turnKey !== key && plan.ramp > 0 && plan.moves.some(m => roleOf(m.card) === 'atum')) {
        this.stats.rampTurns++;
      }
      this.turnKey = key;
      this.mode = this.chooseMode(me, plan);
    }
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);

    // ① リーサル：全員でアタック
    const lethal = lethalAttacker(me);
    if (lethal) {
      const i = find(s => s.kind === 'attack' && s.card?.id === lethal.id);
      if (i >= 0) {
        this.stats.lethal++;
        return i;
      }
    }

    // ② オーバーライド（§4.1）
    const ov = this.overrideStep(req, me, dc, plan);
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
    // 軽減が要る手は、軽減を置くまで候補に出ないので、先にトリガーゾーンを準備する
    const move = plan.moves[0];
    if (move) {
      const t = this.prepareTrigger(req, me, dc, move.card, move.spare);
      if (t >= 0) return t;
      const room = this.handRoomStep(req, me, dc, move.card, move.spare);
      if (room >= 0) return room;
      const drive = this.planIndex(specs, move);
      if (drive >= 0) {
        this.countDrive(specs[drive]);
        return drive;
      }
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

  /**
   * ターン最初の判断：かぐや OC にするか。
   * このターンの最善の展開（planTurn）と、OC 後の CP と 7 枚の手札（kaguyaValue）を比べる。デッキ枚数は条件にしない
   */
  private chooseMode(me: Player, plan: TurnPlan): Mode {
    if (kaguyaReach(me.hand) < 3 || this.boardStrong(me)) return 'none';
    const cost = this.kaguyaCost(me);
    if (me.cp.current < cost) return 'none';
    return kaguyaValue(me, this.personality, cost) > plan.score ? 'kaguya' : 'none';
  }

  /** 探索の 1 手目に当たる候補 */
  private planIndex(specs: CandidateSpec[], move: PlanMove | undefined): number {
    if (!move) return -1;
    if (move.kind === 'drive') {
      const exact = specs.findIndex(s => s.kind === 'drive' && s.card?.id === move.card.id);
      if (exact >= 0) return exact;
      return specs.findIndex(s => s.kind === 'drive' && s.card?.catalog.name === move.card.catalog.name);
    }
    let best = -1;
    let bestScore = -Infinity;
    specs.forEach((s, i) => {
      if (s.kind !== 'evolve' || s.card?.catalog.name !== move.card.catalog.name || !(s.card2 instanceof Unit)) return;
      const sc = jeanneBaseScore(s.card2);
      if (sc >= 0 && sc > bestScore) {
        bestScore = sc;
        best = i;
      }
    });
    return best;
  }

  /**
   * 自分の盤面が強いか：BP 5000 以上が 2 体以上いて、相手の場の BP の合計を上回る。
   * かぐやの OC は自分のユニットを全て消滅させるので、強い盤面を捨ててまで投げない
   */
  boardStrong(me: Player): boolean {
    // ウィルス（【攻撃禁止】【防御禁止】の BP 6000 など）は盤面の強さに数えない
    const mine = realUnits(me.field).filter(u => roleOf(u) !== 'kaguya');
    const strong = mine.filter(u => u.currentBP >= 5000).length;
    const sum = (us: Unit[]): number => us.reduce((a, u) => a + u.currentBP, 0);
    return strong >= 2 && sum(mine) > sum(realUnits(me.opponent.field));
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
    const brigidOnField = r === 'brigid' && units(me.field).some(u => roleOf(u) === 'brigid');
    if (keepOne.includes(r) && !brigidOnField && me.hand.filter(c => roleOf(c) === r).length < 2) return undefined;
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

  private overrideStep(req: DecisionRequest, me: Player, dc: DeckCount, plan: TurnPlan): number {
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
      else if (s.card instanceof Unit) {
        // 重ねると 1 枚減る。このターンの展開（2 枚目を軽減に使う等）が崩れるなら、先に展開する
        const target = s.card2;
        const without = planTurn(req.core, me, this.personality, 5, me.hand.filter(c => c.id !== target?.id));
        score = without.score >= plan.score - 0.05 ? 5 : 0;
      }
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

  // ---------------- トリガーゾーンの準備（§6） ----------------

  /** これから出すカード（next）の前に置くもの。next が無い時は、次のターンに備えて置く */
  private prepareTrigger(req: DecisionRequest, me: Player, dc: DeckCount, next: Card | undefined, planned?: Card): number {
    if (me.trigger.length >= MAX_TRIGGER) return -1;
    const find = (r: Role): number => req.specs.findIndex(s => s.kind === 'triggerSet' && roleOf(s.card) === r);
    const inZone = (r: Role): number => me.trigger.filter(c => roleOf(c) === r).length;

    // テトラは 7CP を 2 枚引く。手札の上限を超えて引けない分が出るなら、置かない（引けずに消える）
    if (dc.big > 0 && inZone('tetra') < 2 && handOverflow(me, next, this.selfDraws(me, dc, next), 1, this.deadTrigger(dc)) === 0) {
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
    // 引く枚数の見込みに合わせて手札を空ける（あふれたドローは捨てられて損をする）
    const room = this.makeRoom(req, me, dc, next, planned);
    if (room >= 0) return room;
    // 軽減：出したいユニットが、軽減があれば出せる時
    if (next && !this.hasMitigation(me) && isGreen(next)) {
      const cost = next.catalog.cost;
      if (cost > me.cp.current && cost - 1 <= me.cp.current) {
        // 探索が選んだカード（1 枚しかない主力を払ってでも出す手もある）。無ければふつうの選び方
        const spare = planned ?? this.spareMitigation(me, next);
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

  /** 出すユニット自身が引く枚数（ブリギッドは 1 枚捨ててから引くので 0） */
  private selfDraws(me: Player, dc: DeckCount, card: Card | undefined): number {
    if (dc.deck === 0) return 0;
    switch (roleOf(card)) {
      case 'dover':
        return 1;
      case 'beetle':
        return comboActive(me.core, me) ? 1 : 0;
      case 'knight':
        return dc.greenUnitDeck > 0 ? 1 : 0;
      default:
        return 0;
    }
  }

  /** 発動しても何も引けないトリガー（デッキに 7CP が無いテトラ） */
  private deadTrigger(dc: DeckCount): (c: Card) => boolean {
    return c => roleOf(c) === 'tetra' && dc.big === 0;
  }

  /**
   * 出す前に、引く分の手札の空きを作る（routine-common の prepareDrive）。
   * テトラなど必ず発動するトリガーで引く分が手札の上限を超えるなら、捨てる用のカードをトリガーゾーンに置く。
   * 軽減が要る時は、その 1 枠を残す
   */
  private handRoomStep(req: DecisionRequest, me: Player, dc: DeckCount, card: Card, planned?: Card): number {
    const needMit =
      isGreen(card) && !this.hasMitigation(me) && card.catalog.cost > me.cp.current && card.catalog.cost - 1 <= me.cp.current;
    const tetras = me.trigger.filter(c => roleOf(c) === 'tetra').length;
    const i = prepareDrive(req, me, {
      card,
      selfDraws: this.selfDraws(me, dc, card),
      reserve: needMit ? 1 : 0,
      // テトラはデッキに 7CP がある時だけ、ゾーンに 2 枚まで（§5）
      dead: c => roleOf(c) === 'tetra' && (dc.big === 0 || tetras >= 2),
      // 軽減に使う予定のカード（探索の spare）は残す
      fodder: c => (roleOf(c) === 'kaguya' || c.id === planned?.id ? 0 : Math.max(0, fodderScore(c, me, dc) - 39)),
    });
    if (i >= 0) this.stats.handRoom++;
    return i;
  }

  /**
   * ドローがあふれないように、要らないカードをトリガーゾーンに置いて手札を空ける（§6.3）。
   * - ターンの終わり：次のターンの開始時に 2 枚引く。テトラが効くなら、最初のユニットを出した時にさらに 2 枚
   *   （手札 ＋ 2 − 1 ＋ 2 ≤ 7）
   * - ユニットを出す直前：ゾーンのテトラが効くなら、出した後に 2 枚引ける空きを作る（手札 − 1 ＋ 2 ≤ 7）
   * 置くのは捨てる用のカード（fodderScore 6 以上の高い順。アトゥム・ジャンヌ等の主力は置かない）。かぐやと、今から出す・軽減に使うカードは置かない
   */
  private makeRoom(req: DecisionRequest, me: Player, dc: DeckCount, next: Card | undefined, planned?: Card): number {
    const tetraZone = dc.big > 0 && me.trigger.some(c => roleOf(c) === 'tetra');
    const tetraNext = tetraZone || (dc.big > 0 && me.hand.some(c => roleOf(c) === 'tetra'));
    let limit: number;
    if (next) {
      if (!tetraZone) return -1;
      limit = MAX_HAND - 1;
    } else {
      limit = MAX_HAND - req.core.room.rule.system.draw.top - (tetraNext ? 1 : 0);
    }
    if (me.hand.length <= limit) return -1;
    const cands = me.hand
      .filter(c => c.id !== next?.id && c.id !== planned?.id && roleOf(c) !== 'kaguya')
      .map(c => ({ c, score: fodderScore(c, me, dc) }))
      .filter(x => x.score >= 6)
      .sort((a, b) => b.score - a.score);
    for (const { c } of cands) {
      const i = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === c.id);
      if (i >= 0) return i;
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
    // 対戦サーバ経由（live）では効果元が届かないことがある。自分の場に最後に出たユニットで代用する
    const r = roleOf(req.prompt.source ?? this.enteringUnit(req.core, me));
    const opts = req.specs.flatMap((s, i) => (s.kind === 'pick' ? [{ i, opt: s.optionIndex ?? i }] : []));
    const at = (opt: number): number => opts.find(o => o.opt === opt)?.i ?? opts[0]?.i ?? 0;
    if (r === 'gilgamesh') {
      const opp = realUnits(me.opponent.field);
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
      if (r === 'brigid' && source?.owner.id === me.id) return indexOf(this.oshiokiTarget(req.core, me, targets));
      // プラウド・ジャンヌ・パーシヴァルは基本 BP を下げる効果（ダメージではない）。ウィルス・【不滅】は選ばない
      if (r === 'proud') return indexOf(pickReduceTarget(targets, 5000));
      if (r === 'jeanne' && source instanceof Unit) return indexOf(pickReduceTarget(targets, source.currentBP));
      if (r === 'percival') {
        const heroes = units(me.field).filter(u => u.catalog.species?.includes('英雄')).length;
        return indexOf(pickReduceTarget(targets, heroes * 2000));
      }
      if (source?.owner.id === me.id) return indexOf(pickRemovalTarget(targets));
      // 相手の効果で相手ユニットを選ぶ
      return indexOf(pickDamageTarget(targets, 1000));
    }
    if (mine.length > 0 && theirs.length === 0) {
      const own = mine.map(c => c.u);
      if (source && source.owner.id !== me.id) {
        // 相手の効果で自分のユニットを選ばされる：ウィルス ＞ 失って困らないもの（ブリギッド・ジャンヌは最後）
        return indexOf(pickOwnLoss(own, u => (roleOf(u) === 'brigid' || roleOf(u) === 'jeanne' ? 10 : 0)));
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
    // ウィルス（倒すと相手が得をする）と、ダメージが通らない相手（【秩序の盾】【不滅】【王の治癒力】・吸収）は選ばない。
    // 通らない相手を選ぶと、こちらだけが BP 分のダメージを受ける
    const real = targets.filter(u => !isVirus(u));
    const hittable = real.filter(u => !ignoresDamage(u, x));
    const pool = hittable.length ? hittable : real.length ? real : targets;
    // ジャンヌは効果ダメージを受けず、その分 BP が上がる：一番強い相手に
    if (roleOf(entering) === 'jeanne') return [...pool].sort(byBP)[0];
    const survive = hittable.filter(u => u.currentBP < x).sort(byBP)[0];
    if (survive) return survive;
    const trade = hittable.filter(u => u.currentBP === x).sort(byBP)[0];
    if (trade && roleOf(entering) !== 'kaguya') return trade;
    return [...pool].sort((a, b) => a.currentBP - b.currentBP)[0];
  }
}
