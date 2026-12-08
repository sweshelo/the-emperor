/**
 * 規定のデッキ（青単：テトラ海洋）を、規定のルーチンで回すルール型エージェント。
 * 回し方は ml/docs/blue-mono-routine.md のフローチャートに従う。
 *
 * テトラクテュス・海底の楽園で積極的に 2 枚引き、Lv3 のオーディンで相手の場を一掃しつつ、
 * 捨札から相手のターンに湧くレヴィアタン（ゾンビ）で壁を作る。
 * 赤単・緑単と同じく、メインフェイズは上から順に判定し、行動したら最初に戻る。
 * ユニットを出す順番はターン内の展開を探索して決める（planBlueTurn）。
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
  lethalAttacker,
  pickOwnLoss,
  pickRemovalTarget,
  prepareDrive,
  units,
} from './routine-common';

const BLUE_COLOR = 3;
/** レヴィアタンが湧く条件（捨札の青の枚数） */
export const LEVI_TRASH = 20;
/** オーディン・マスティマ以外のオーバーライドをする、デッキの残りの下限（デッキのガードが効いている時だけ） */
const OVERRIDE_DECK_GUARD = 12;

/**
 * デッキを 1 周させないガード（デッキが 0 枚で引くと捨札が消え、レヴィアタン・オーディンの条件がリセットされる）。
 * このデッキは大量に引いて強みを出すので、ガードは自分の場にブロックできるユニットがいない時だけ効かせる
 * （その時は捨札から湧くレヴィアタンが唯一の守りになる）。それ以外は引ける所で引く（ユーザー指定）
 */
export function deckGuard(me: Player): boolean {
  return !units(me.field).some(canBlock);
}
/** マリガンの引き直しの上限（ML の試合の maxMulligans と同じ） */
export const MULLIGAN_MAX = 10;
/** 初回に求める手札の点数（ベストの組み合わせ）。引き直すごとに MULLIGAN_STEP ずつ妥協する */
const MULLIGAN_PERFECT = 5;
const MULLIGAN_STEP = 0.55;

/** カードID */
export const BLUE = {
  vody: '1-2-038', // ヴォジャノーイ
  levi: '2-0-017', // レヴィアタン
  haniwa: '2-0-315', // のろいのはにわ
  rhada: '2-0-318', // 冥裁者ラダマンティス（進化）
  stella: '2-2-014', // マリンステラガール
  yayoi: '2-2-017', // 雪解刀のヤヨイ
  makigai: '2-3-011', // マキガイさん
  odin: '2-3-015', // 神槍戦騎オーディン
  mastima: '2-3-118', // 神令のマスティマ
  aion: '2-3-218', // 時女神アイオーン
  tsuku: 'PR-055', // 闇神・ツクヨミ（進化）
  paradise: 'PR-034', // 海底の楽園
  tetra: 'PR-227', // テトラクテュス
  dance: 'PR-159', // 求愛のダンス
  ruin: 'ルインリード',
  meisatsu: '冥札再臨',
} as const;

/** 規定のデッキ（ユーザー指定のリスト） */
export const BLUE_MONO_DECK: DeckList = {
  name: 'テトラ海洋',
  cards: [
    '1-2-038', '1-2-038', '1-2-038', '2-0-017', '2-0-017', '2-0-017', '2-0-315', '2-0-315', '2-0-315', '2-0-318',
    '2-0-318', '2-0-318', '2-2-014', '2-2-014', '2-2-014', '2-2-017', '2-2-017', '2-2-017', '2-3-011', '2-3-011',
    '2-3-011', '2-3-015', '2-3-015', '2-3-015', '2-3-118', '2-3-118', '2-3-118', '2-3-218', 'PR-055', 'PR-055',
    'PR-055', 'PR-034', 'PR-034', 'PR-034', 'PR-227', 'PR-227', 'PR-227', 'PR-159', 'PR-159', 'PR-159',
  ],
  jokers: [BLUE.ruin, BLUE.meisatsu],
};

export type BlueRole =
  | 'vody'
  | 'levi'
  | 'haniwa'
  | 'rhada'
  | 'stella'
  | 'yayoi'
  | 'makigai'
  | 'odin'
  | 'mastima'
  | 'aion'
  | 'tsuku'
  | 'paradise'
  | 'tetra'
  | 'dance';

const ROLE_BY_NAME = new Map<string, BlueRole>([
  ['ヴォジャノーイ', 'vody'],
  ['レヴィアタン', 'levi'],
  ['のろいのはにわ', 'haniwa'],
  ['冥裁者ラダマンティス', 'rhada'],
  ['マリンステラガール', 'stella'],
  ['雪解刀のヤヨイ', 'yayoi'],
  ['マキガイさん', 'makigai'],
  ['神槍戦騎オーディン', 'odin'],
  ['神令のマスティマ', 'mastima'],
  ['時女神アイオーン', 'aion'],
  ['闇神・ツクヨミ', 'tsuku'],
  ['海底の楽園', 'paradise'],
  ['テトラクテュス', 'tetra'],
  ['求愛のダンス', 'dance'],
]);

export const blueRoleOf = (c: Card | undefined): BlueRole | undefined => (c ? ROLE_BY_NAME.get(c.catalog.name) : undefined);
const isBlue = (c: Card): boolean => c.catalog.color === BLUE_COLOR;
const isOcean = (c: Card): boolean => c.catalog.species?.includes('海洋') ?? false;
/** オーディンが作ったカードなど、デッキの外から来た青でないユニット */
const isForeignUnit = (c: Card): boolean => isUnitCard(c) && !isBlue(c);

/** 試合ごとに抽選する調整値 */
export interface BluePersonality {
  /** 負ける可能性のあるアタックをする確率 */
  riskyAttack: number;
  /** はにわで ①（相手の手札を捨てさせる）を選ぶ確率（両方選べる時） */
  haniwaHand: number;
  /** 条件を満たした時にオーディンを起動する確率 */
  odinBoot: number;
  /** 捨札の青をしきい値に届かせるための撤退をする確率 */
  withdrawEager: number;
}

export const STRICT_BLUE_PERSONALITY: BluePersonality = {
  riskyAttack: 0,
  haniwaHand: 0.8,
  odinBoot: 1,
  withdrawEager: 1,
};

export function sampleBluePersonality(rng: () => number = Math.random): BluePersonality {
  return {
    riskyAttack: 0.05 + rng() * 0.3,
    haniwaHand: 0.65 + rng() * 0.3,
    odinBoot: 0.5 + rng() * 0.5,
    withdrawEager: 0.5 + rng() * 0.5,
  };
}

export interface BlueRoutineStats {
  games: number;
  /** Lv3 のオーディンを出した回数 */
  odinLv3: number;
  /** Lv1・Lv2 のオーディンを出した回数 */
  odinLow: number;
  mastima: number;
  /** ツクヨミを出した同じターンにマスティマを出した回数 */
  tsukuMastima: number;
  tsuku: number;
  rhada: number;
  yayoi: number;
  aion: number;
  override: number;
  /** 求愛：召喚時（トリガーを引く） */
  danceDraw: number;
  /** 求愛：プレイヤーアタック成功時（捨札から回収） */
  danceRecover: number;
  ruin: number;
  meisatsu: number;
  stellaBoot: number;
  odinBoot: number;
  withdraw: number;
  discard: number;
  /** ターン終了時に、相手のターンにレヴィアタンが湧く条件がそろっていた回数 */
  leviReady: number;
  /** マリガンで引き直した回数 */
  mulligan: number;
}

export const emptyBlueStats = (): BlueRoutineStats => ({
  games: 0,
  odinLv3: 0,
  odinLow: 0,
  mastima: 0,
  tsukuMastima: 0,
  tsuku: 0,
  rhada: 0,
  yayoi: 0,
  aion: 0,
  override: 0,
  danceDraw: 0,
  danceRecover: 0,
  ruin: 0,
  meisatsu: 0,
  stellaBoot: 0,
  odinBoot: 0,
  withdraw: 0,
  discard: 0,
  leviReady: 0,
  mulligan: 0,
});

// ---------------- デッキ・捨札の計算（§2） ----------------

export interface BlueCount {
  deck: number;
  /** デッキのオーディン ＋ マスティマ（テトラの引く先） */
  bigDeck: number;
  /** デッキのトリガー（テトラ・楽園。求愛の引く先） */
  triggerDeck: number;
  /** デッキのインターセプト（求愛） */
  interceptDeck: number;
  /** デッキの海底の楽園 */
  paradiseDeck: number;
  makigaiDeck: number;
  oceanDeck: number;
  blueUnitDeck: number;
  /** 捨札の青 */
  blueTrash: number;
  /** 捨札のレヴィアタン */
  leviTrash: number;
}

export function countBlue(me: Player): BlueCount {
  const deck = me.deck;
  return {
    deck: deck.length,
    bigDeck: deck.filter(c => c instanceof Unit && c.catalog.cost >= 7).length,
    triggerDeck: deck.filter(c => c.catalog.type === 'trigger').length,
    interceptDeck: deck.filter(c => c.catalog.type === 'intercept').length,
    paradiseDeck: deck.filter(c => blueRoleOf(c) === 'paradise').length,
    makigaiDeck: deck.filter(c => blueRoleOf(c) === 'makigai').length,
    oceanDeck: deck.filter(c => isOcean(c) && isUnitCard(c)).length,
    blueUnitDeck: deck.filter(c => isBlue(c) && isUnitCard(c)).length,
    blueTrash: me.trash.filter(isBlue).length,
    leviTrash: me.trash.filter(c => blueRoleOf(c) === 'levi').length,
  };
}

/**
 * カードの「正しい」コスト（テキストどおりの下限・上限）。
 * マスティマはテキストが「3 以下にはならない」でエンジンの判定に一致しないため、エンジンでは下限がかからないが、
 * ルーチンの事前計算はテキストどおり（最小 4）で行う（ユーザー指定。the-fool 側を直す前提）
 */
export function blueCost(card: Card, blueTrash: number, silenced: number, round: number): number {
  switch (blueRoleOf(card)) {
    case 'odin':
      return Math.max(20 - blueTrash, 4);
    case 'mastima':
      return Math.max(8 - silenced, 4);
    case 'aion':
      return Math.min(round, 7);
    default:
      return card.catalog.cost;
  }
}

/** 手札の同名カード（オーディン・マスティマ）で届く Lv（一番高いレベル ＋ 重ねられる枚数） */
export function levelReach(hand: Card[], role: BlueRole): number {
  const cs = hand.filter(c => blueRoleOf(c) === role);
  if (cs.length === 0) return 0;
  return Math.min(3, Math.max(...cs.map(c => c.lv)) + cs.length - 1);
}

/** 捨てる時・軽減に置く時の優先度（大きいほど先に捨てる）。40 以上は「捨てる用」のカード（§4.2） */
export function fodderScore(card: Card, me: Player, dc: BlueCount): number {
  if (isForeignUnit(card)) return 90;
  const role = blueRoleOf(card);
  const same = me.hand.filter(c => c.catalog.name === card.catalog.name).length;
  switch (role) {
    case 'levi':
      // 普通に出す意味がない。捨札にあれば相手のターンに湧く
      return 100;
    case 'tetra':
      return dc.bigDeck === 0 ? 80 : same >= 3 ? 45 : 8;
    case 'paradise':
      return same >= 3 ? 42 : 4;
    case 'dance':
      return dc.triggerDeck === 0 && same >= 2 ? 44 : same >= 3 ? 43 : 5;
    case 'makigai':
      return dc.blueUnitDeck === 0 ? 70 : same >= 2 ? 48 : 20;
    case 'haniwa':
      return same >= 2 ? 47 : 18;
    case 'vody':
      // デッキに楽園が残っているなら、楽園で 2 枚引く時のために温存する
      return same >= 2 ? 46 : dc.paradiseDeck > 0 ? 9 : 16;
    case 'yayoi':
      return same >= 2 ? 41 : 12;
    case 'stella':
      return same >= 2 ? 40 : 10;
    case 'aion':
      return 6;
    case 'tsuku':
    case 'rhada':
      return same >= 3 ? 40 : 3;
    case 'odin':
    case 'mastima': {
      // 手札で Lv3 に届く、またはデッキに残りがあって届きうるなら捨てない
      const reach = levelReach(me.hand, role);
      const deckSame = me.deck.filter(c => blueRoleOf(c) === role).length;
      return reach >= 3 || reach + deckSame >= 3 ? -50 : 30;
    }
    default:
      return 10;
  }
}

// ---------------- ターン内の展開の探索（§3.1） ----------------

const W = {
  /** 場に残るユニットの BP 1000 あたり */
  body: 0.15,
  /** 1 枚引く */
  draw: 0.5,
  /** 捨札の青 1 枚（オーディン・レヴィアタンに近づく） */
  trash: 0.04,
  /** レヴィアタンの条件に届いた */
  leviReady: 1.0,
  /** 相手の手札を 1 枚捨てさせる */
  handHit: 0.6,
  /** トリガーゾーンに残った軽減 1 枚（次のターンに使える） */
  mitLeft: 0.25,
  /** 楽園が反応しないのにヴォジャノーイを出す */
  vodyIdle: 0.3,
  /** デッキに楽園が残っている時の、ヴォジャノーイを温存する価値（楽園と組めば 2 枚引ける） */
  vodyHold: 0.3,
  /** 手札を軽減に置く（手札が 1 枚減る。カード自体の価値は KEEP で別に数える） */
  spare: 0.4,
} as const;

/** 手札に残しておく価値（使うとその分を引く） */
const KEEP: Partial<Record<BlueRole, number>> = {
  odin: 0.6,
  mastima: 0.45,
  aion: 0.7,
  tsuku: 0.35,
  rhada: 0.35,
  yayoi: 0.15,
  stella: 0.15,
  // 1CP で相手の手札を削れる
  haniwa: 0.3,
  // 楽園・求愛・進化元のための札。理由なく出さない
  vody: 0.25,
  makigai: 0.2,
};

interface SimOpp {
  bp: number;
  cost: number;
  lv: number;
  /** カタログの BP（Lv ごと）。Lv が変わった時に BP を計算し直す */
  bpByLv: number[];
  silenced: boolean;
}

interface SimMine {
  role: BlueRole | undefined;
  bp: number;
  evolve: boolean;
}

interface SimState {
  cp: number;
  hand: Card[];
  /** 手札の枚数（引いたカードを含む。ドローがあふれないかに使う） */
  handN: number;
  field: SimMine[];
  opp: SimOpp[];
  /** トリガーゾーンの軽減（青のユニット）。コスト 1 以上の青を出すと自動で 1 枚使われる */
  mit: number;
  tetra: number;
  paradise: number;
  dance: number;
  deck: number;
  bigDeck: number;
  triggerDeck: number;
  interceptDeck: number;
  blueTrash: number;
  oppHand: number;
  score: number;
  /** ツクヨミを出した */
  tsuku: boolean;
}

export type BluePlanMove = { kind: 'drive'; card: Card; spare?: Card } | { kind: 'evolve'; card: Card; base: number; spare?: Card };

export interface BlueTurnPlan {
  score: number;
  moves: BluePlanMove[];
}

interface PlanCtx {
  round: number;
  leviTrash: number;
  /** Lv を上げられる（デッキが 0 枚でない）ならオーバーライド後の Lv で数える */
  canOverride: boolean;
  /** 次のターンの開始時に引く枚数（デッキに残しておきたい枚数） */
  reserve: number;
  /** デッキの楽園 */
  paradiseDeck: number;
}

/** 手札に残しておく価値 */
function keepValue(card: Card): number {
  const role = blueRoleOf(card);
  if (!role) return 0.05;
  return KEEP[role] ?? 0.08;
}

const killValue = (o: SimOpp): number => 1 + Math.min(o.cost, 7) * 0.15 + (o.lv >= 3 ? 0.3 : 0);
const bodyValue = (field: SimMine[]): number => field.reduce((a, u) => a + (Math.max(u.bp, 0) / 1000) * W.body, 0);
const catalogBP = (c: Card, lv: number): number => c.catalog.bp?.[Math.min(Math.max(lv, 1), 3) - 1] ?? 0;

function cloneSim(s: SimState): SimState {
  return { ...s, hand: [...s.hand], field: s.field.map(u => ({ ...u })), opp: s.opp.map(o => ({ ...o })) };
}

function simKill(s: SimState, pred: (o: SimOpp) => boolean): number {
  const dead = s.opp.filter(pred);
  for (const o of dead) s.score += killValue(o);
  s.opp = s.opp.filter(o => !pred(o));
  return dead.length;
}

function simLevel(o: SimOpp, lv: number): void {
  const next = Math.min(Math.max(lv, 1), 3);
  o.bp += (o.bpByLv[next - 1] ?? 0) - (o.bpByLv[o.lv - 1] ?? 0);
  o.lv = next;
}

/** 引く（ドローがあふれる分は数えない。デッキを引き切ると捨札が消えるので減点） */
function simDraw(s: SimState, n: number, ctx: PlanCtx, value: number = W.draw): void {
  const k = Math.max(Math.min(n, MAX_HAND - s.handN, s.deck), 0);
  s.handN += k;
  s.deck -= k;
  s.score += k * value;
  if (s.deck < ctx.reserve) s.score -= (ctx.reserve - s.deck) * 0.6;
}

/** 進化元に一番よい場のユニット（evolveBaseScore と同じ順） */
function simBase(field: SimMine[]): number {
  let best = -1;
  let bestScore = -1;
  field.forEach((u, i) => {
    const sc = baseScoreOf(u.role, u.evolve);
    if (sc >= 0 && sc > bestScore) {
      bestScore = sc;
      best = i;
    }
  });
  return best;
}

function baseScoreOf(role: BlueRole | undefined, evolve: boolean): number {
  if (evolve) return -1;
  switch (role) {
    case 'makigai':
      return 6;
    case 'haniwa':
      return 5.5;
    case 'yayoi':
      return 5;
    case 'vody':
      return 4.5;
    case 'aion':
      return 3;
    case 'stella':
      return 2.5;
    case 'levi':
      return 2;
    case 'odin':
    case 'mastima':
      return -1;
    default:
      return role === undefined ? -1 : 1;
  }
}

/**
 * マリガンの手札の点数（§1）。ベスト（求愛＋はにわ・トリガー＋ステラ or ヴォジャノーイ）で 5 以上。
 * 求愛はデッキのトリガーをサーチしてデッキを圧縮できるので、一番重く見る。オーディン・マスティマは返したいので大きく引く
 */
export function blueMulliganScore(hand: Card[]): number {
  const n = (r: BlueRole): number => hand.filter(c => blueRoleOf(c) === r).length;
  const dance = n('dance');
  const trigger = n('tetra') + n('paradise');
  const haniwa = n('haniwa');
  const ocean = n('stella') + n('vody');
  let v = 0;
  if (dance > 0) v += 4 + (dance - 1) * 0.3;
  if (trigger > 0) v += 2 + (trigger - 1) * 0.3;
  if (haniwa > 0) v += 1 + (dance > 0 ? 1.5 : 0);
  if (ocean > 0) v += 1 + (trigger > 0 ? 2.3 : 0);
  if (n('makigai') > 0) v += 0.8;
  if (n('yayoi') > 0) v += 0.4;
  if (n('aion') > 0) v += 0.3;
  if (n('tsuku') + n('rhada') > 0) v += 0.2;
  v -= n('levi') * 0.4;
  v -= (n('odin') + n('mastima')) * 3;
  // 序盤に出せるユニットが無い
  const early: (BlueRole | undefined)[] = ['vody', 'makigai', 'haniwa', 'yayoi', 'stella'];
  if (!hand.some(c => early.includes(blueRoleOf(c)))) v -= 1;
  return v;
}

/**
 * tries 回引き直した後にキープする点数の下限。初回は完璧（ベスト）を求め、残りの回数が減るほど妥協する。
 * 最後（上限の回数を引き直した後）は引き直せないのでキープになる
 */
export function blueMulliganThreshold(tries: number): number {
  return MULLIGAN_PERFECT - Math.min(tries, MULLIGAN_MAX) * MULLIGAN_STEP;
}

/** 出したユニット自身が引く枚数（サーチ。ラダマンティスは Lv3 で出した時の OC ②） */
function blueSelfDraws(me: Player, dc: BlueCount, card: Card): number {
  switch (blueRoleOf(card)) {
    case 'makigai':
      return dc.blueUnitDeck > 0 ? 1 : 0;
    case 'stella':
      return dc.oceanDeck > 0 ? 1 : 0;
    case 'haniwa':
      return me.opponent.hand.length === 0 && dc.makigaiDeck > 0 ? 1 : 0;
    case 'rhada':
      return card.lv >= 3 && dc.interceptDeck > 0 ? 1 : 0;
    default:
      return 0;
  }
}

/**
 * card を出して、一連の効果を解決した時に手札に入る枚数。set はこれからトリガーゾーンに置くカード。
 * - 自身の効果（マキガイさん・ステラ・はにわ②・ラダマンティス OC）
 * - テトラ（ユニットが出た時。デッキのコスト 7 以上から 1 枚につき 2 枚）
 * - 楽園（海洋が出た時。1 枚につき 2 枚）
 * - 求愛（青ユニットが出た時。デッキのトリガーから 1 枚。インターセプトだが、ルーチンは必ず使う）
 * デッキの残りを超えては引けない
 */
export function blueChainDraws(me: Player, dc: BlueCount, card: Card, set?: Card): number {
  const zone = set ? [...me.trigger, set] : me.trigger;
  const n = (r: BlueRole): number => zone.filter(c => blueRoleOf(c) === r).length;
  let deck = dc.deck;
  let total = 0;
  const take = (k: number): void => {
    const t = Math.max(0, Math.min(k, deck));
    deck -= t;
    total += t;
  };
  take(blueSelfDraws(me, dc, card));
  if (isUnitCard(card)) take(Math.min(n('tetra') * 2, dc.bigDeck));
  if (isOcean(card) && isUnitCard(card)) take(n('paradise') * 2);
  if (isBlue(card) && isUnitCard(card) && n('dance') > 0) take(Math.min(1, dc.triggerDeck));
  return total;
}

/** 軽減に回してよい手札（青のユニット。大事なカードは後回し） */
export function pickBlueSpare(hand: Card[], exclude: Card | undefined, me: Player, dc: BlueCount): Card | undefined {
  return hand
    .filter(c => c !== exclude && c.id !== exclude?.id && isBlue(c) && isUnitCard(c))
    .map(c => ({ c, sc: fodderScore(c, me, dc) }))
    .filter(x => x.sc >= 10)
    .sort((a, b) => b.sc - a.sc)[0]?.c;
}

function simPlay(src: SimState, move: BluePlanMove, ctx: PlanCtx, me: Player, dc: BlueCount): SimState | undefined {
  const card = move.card;
  const role = blueRoleOf(card);
  if (move.kind === 'drive' && src.field.length >= MAX_FIELD) return undefined;
  const s = cloneSim(src);
  const silenced = s.opp.filter(o => o.silenced).length;
  let cost = blueCost(card, s.blueTrash, silenced, ctx.round);
  if (cost > 0 && s.mit > 0) {
    cost -= 1;
    s.mit--;
    s.blueTrash++;
  } else if (cost > s.cp && cost - 1 <= s.cp) {
    // 手札から軽減を置く：手札が 1 枚減るので、出す価値がそれを上回る時だけ（理由なく軽減してまで出さない）
    const spare = move.spare;
    if (!spare || !s.hand.includes(spare)) return undefined;
    s.hand = s.hand.filter(c => c !== spare);
    s.handN--;
    s.blueTrash++;
    s.score -= W.spare + keepValue(spare);
    cost -= 1;
  }
  if (cost > s.cp) return undefined;
  s.cp -= cost;
  s.hand = s.hand.filter(c => c !== card);
  s.handN--;
  s.score -= keepValue(card);
  // 楽園がゾーンに無いまま、デッキに楽園が残っているヴォジャノーイを出す（温存した方が良い）
  if (role === 'vody' && s.paradise === 0 && ctx.paradiseDeck > 0) s.score -= W.vodyHold;

  // Lv（オーディン・マスティマは重ねた後の Lv で数える）
  let lv = card.lv;
  if ((role === 'odin' || role === 'mastima') && ctx.canOverride) {
    const same = s.hand.filter(c => blueRoleOf(c) === role);
    lv = Math.min(3, Math.max(lv, ...same.map(c => c.lv)) + same.length);
    // 重ねる分の手札が減り、1 枚ずつ引く
    s.hand = s.hand.filter(c => blueRoleOf(c) !== role);
    s.handN -= same.length;
    simDraw(s, same.length, ctx);
  }
  let me1: SimMine;
  if (move.kind === 'evolve') {
    const base = s.field[move.base];
    if (!base) return undefined;
    me1 = { role, bp: catalogBP(card, lv), evolve: true };
    s.field[move.base] = me1;
  } else {
    me1 = { role, bp: catalogBP(card, lv), evolve: false };
    s.field.push(me1);
  }

  // 自身の効果
  switch (role) {
    case 'odin':
      simKill(s, o => o.bp >= me1.bp);
      break;
    case 'tsuku':
      for (const o of s.opp) o.silenced = true;
      s.tsuku = true;
      break;
    case 'mastima':
      simKill(s, o => o.silenced);
      break;
    case 'aion': {
      const limit = ctx.round * 1000;
      const n = s.opp.filter(o => o.bp <= limit).length;
      // CP をほぼ使い切るので、相手の 5 割以上を除去できる時だけ（ユーザー指定）
      if (n === 0 || n * 2 < s.opp.length) return undefined;
      simKill(s, o => o.bp <= limit);
      me1.bp += limit;
      break;
    }
    case 'yayoi': {
      // ラダマンティスが続くなら倒したい相手、続かなければ価値の低い相手を Lv3 に
      const rhadaNext = s.hand.some(c => blueRoleOf(c) === 'rhada');
      const cands = s.opp.filter(o => o.lv < 3);
      const pick = [...cands].sort((a, b) => (rhadaNext ? killValue(b) - killValue(a) : killValue(a) - killValue(b)))[0];
      if (pick) simLevel(pick, 3);
      if (lv >= 3 && s.oppHand > 0) {
        s.oppHand--;
        s.score += W.handHit;
      }
      break;
    }
    case 'rhada': {
      const t = s.opp.filter(o => o.lv >= 2).sort((a, b) => killValue(b) - killValue(a))[0];
      if (t) simKill(s, o => o === t);
      if (lv >= 3 && s.interceptDeck > 0) {
        s.interceptDeck--;
        simDraw(s, 1, ctx);
      }
      break;
    }
    case 'vody':
      if (lv >= 3) {
        // OC：相手 2 体の Lv+1（ラダマンティスの対象を作る）→ 自壊して捨札へ
        const rhadaNext = s.hand.some(c => blueRoleOf(c) === 'rhada');
        if (rhadaNext) for (const o of [...s.opp].sort((a, b) => a.lv - b.lv).slice(0, 2)) simLevel(o, o.lv + 1);
        s.field = s.field.filter(u => u !== me1);
        s.blueTrash++;
      }
      break;
    case 'makigai':
      simDraw(s, 1, ctx);
      break;
    case 'stella':
      if (dc.oceanDeck > 0) simDraw(s, 1, ctx);
      break;
    case 'haniwa':
      if (s.oppHand > 0) {
        s.oppHand--;
        s.score += W.handHit;
      } else if (dc.makigaiDeck > 0) simDraw(s, 1, ctx);
      break;
    default:
      break;
  }

  // トリガー：テトラ（全て）・楽園（海洋なら全て）
  if (s.tetra > 0 && s.bigDeck > 0) {
    const n = Math.min(s.tetra * 2, s.bigDeck);
    s.bigDeck -= n;
    simDraw(s, n, ctx, W.draw * 0.9);
    s.tetra = 0;
  }
  if (s.paradise > 0 && isOcean(card)) {
    simDraw(s, s.paradise * 2, ctx);
    s.paradise = 0;
  } else if (role === 'vody' && lv < 3) s.score -= W.vodyIdle;
  // インターセプト：求愛（青ユニットが出た → トリガーを 1 枚）
  if (s.dance > 0 && isBlue(card) && s.triggerDeck > 0 && s.handN < MAX_HAND) {
    s.dance--;
    s.triggerDeck--;
    simDraw(s, 1, ctx, W.draw * 1.2);
  }
  return s;
}

function simMoves(s: SimState, me: Player, dc: BlueCount): BluePlanMove[] {
  const seen = new Set<string>();
  const moves: BluePlanMove[] = [];
  for (const c of [...s.hand].sort((a, b) => b.lv - a.lv)) {
    if (!(c instanceof Unit) || !isBlue(c) || seen.has(c.catalog.name)) continue;
    const r = blueRoleOf(c);
    // レヴィアタンは普通に出す意味がない
    if (r === 'levi') continue;
    seen.add(c.catalog.name);
    const spare = s.mit === 0 ? pickBlueSpare(s.hand, c, me, dc) : undefined;
    if (c instanceof Evolve) {
      const base = simBase(s.field);
      if (base >= 0) moves.push({ kind: 'evolve', card: c, base, spare });
    } else moves.push({ kind: 'drive', card: c, spare });
  }
  return moves;
}

function simTerminal(s: SimState, start: SimState, ctx: PlanCtx): number {
  let v = s.score + bodyValue(s.field) - bodyValue(start.field);
  v += (s.blueTrash - start.blueTrash) * W.trash;
  // 使わずに残った軽減は次のターンに使える（1CP のユニットで自動的に使ってしまう手を避ける）
  v += (s.mit - start.mit) * W.mitLeft;
  if (ctx.leviTrash > 0 && start.blueTrash < LEVI_TRASH && s.blueTrash >= LEVI_TRASH) v += W.leviReady;
  return v;
}

function simSearch(
  s: SimState,
  start: SimState,
  ctx: PlanCtx,
  me: Player,
  dc: BlueCount,
  depth: number
): { score: number; moves: BluePlanMove[] } {
  const none: BluePlanMove[] = [];
  let best = { score: simTerminal(s, start, ctx), moves: none };
  if (depth <= 0) return best;
  for (const m of simMoves(s, me, dc)) {
    const next = simPlay(s, m, ctx, me, dc);
    if (!next) continue;
    const r = simSearch(next, start, ctx, me, dc, depth - 1);
    if (r.score > best.score + 1e-9) best = { score: r.score, moves: [m, ...r.moves] };
  }
  return best;
}

/**
 * このターンの展開を探索する（§3.1）。手札の青ユニットを出す順番を最大 depth 手まで全部試し、
 * 倒せる相手・場に残る BP・引ける枚数・捨札の青の増え方を合わせた評価が一番高い順番を返す。
 * トリガーゾーンの空きには、手札の 求愛 → テトラ → 楽園 を置ける分だけ置くとみなす
 */
export function planBlueTurn(
  core: Core,
  me: Player,
  depth = 5,
  hand: Card[] = me.hand,
  cpDelta = 0
): BlueTurnPlan {
  const dc = countBlue(me);
  let free = MAX_TRIGGER - me.trigger.length;
  const take = (r: BlueRole, max: number): number => {
    const inHand = hand.filter(c => blueRoleOf(c) === r).length;
    const n = Math.max(Math.min(inHand, free, max), 0);
    free -= n;
    return n;
  };
  const inZone = (r: BlueRole): number => me.trigger.filter(c => blueRoleOf(c) === r).length;
  const dance = inZone('dance') + (dc.triggerDeck > 0 ? take('dance', 1) : 0);
  const guard = deckGuard(me);
  const deckOk = guard ? dc.deck > 3 : dc.deck > 0;
  const tetra = inZone('tetra') + (dc.bigDeck > 0 && deckOk ? take('tetra', 2) : 0);
  const paradise = inZone('paradise') + (deckOk && hand.some(c => isOcean(c) && isUnitCard(c)) ? take('paradise', 1) : 0);
  const start: SimState = {
    cp: me.cp.current + cpDelta,
    hand: [...hand],
    handN: hand.length - (dance - inZone('dance')) - (tetra - inZone('tetra')) - (paradise - inZone('paradise')),
    field: units(me.field).map(u => ({ role: blueRoleOf(u), bp: u.currentBP, evolve: u instanceof Evolve })),
    opp: units(me.opponent.field).map(u => ({
      bp: u.currentBP,
      cost: u.catalog.cost,
      lv: u.lv,
      bpByLv: u.catalog.bp ?? [],
      silenced: u.hasKeyword('沈黙'),
    })),
    mit: me.trigger.filter(c => isBlue(c) && isUnitCard(c)).length,
    tetra,
    paradise,
    dance,
    deck: dc.deck,
    bigDeck: dc.bigDeck,
    triggerDeck: dc.triggerDeck,
    interceptDeck: dc.interceptDeck,
    blueTrash: dc.blueTrash,
    oppHand: me.opponent.hand.length,
    score: 0,
    tsuku: false,
  };
  const ctx: PlanCtx = {
    round: core.round,
    leviTrash: dc.leviTrash,
    paradiseDeck: dc.paradiseDeck,
    canOverride: dc.deck > 0,
    reserve: guard ? core.room.rule.system.draw.top : 0,
  };
  const r = simSearch(start, start, ctx, me, dc, depth);
  return { score: r.score, moves: r.moves };
}

// ---------------- エージェント ----------------

export class BlueRoutineAgent implements Agent {
  readonly name = 'routine-blue';
  readonly record = false;
  readonly wantsDiscard = true;
  readonly stats: BlueRoutineStats = emptyBlueStats();
  private readonly personality: BluePersonality;
  private lastGame = '';
  private turnKey = '';
  /** このターンにツクヨミを出した */
  private tsukuThisTurn = false;
  /** 冥札再臨で回収すると決めたカード */
  private recoverTarget: Card | undefined;
  /** このターンのターン終了の判定で数えた（leviReady を 1 ターン 1 回にする） */
  private leviCounted = false;
  /** この試合で引き直した回数 */
  private mulligans = 0;

  constructor(
    personality: BluePersonality = STRICT_BLUE_PERSONALITY,
    private readonly rng: () => number = Math.random
  ) {
    this.personality = personality;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.gameId !== this.lastGame) {
      this.lastGame = req.gameId;
      this.stats.games++;
      this.turnKey = '';
      this.mulligans = 0;
    }
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return { index: 0 };
    const key = `${req.gameId}:${req.core.turn}`;
    if (this.turnKey !== key) {
      this.turnKey = key;
      this.tsukuThisTurn = false;
      this.leviCounted = false;
    }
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
    const tries = this.mulligans;
    this.mulligans++;
    if (blueMulliganScore(me.hand) >= blueMulliganThreshold(tries)) return keep;
    this.stats.mulligan++;
    return retry;
  }

  // ---------------- メインフェイズ（§3） ----------------

  private main(req: DecisionRequest, me: Player): number {
    const { specs, core } = req;
    const dc = countBlue(me);
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);
    const plan = planBlueTurn(core, me);

    // ① リーサル（BP の高い順にアタック）
    const lethal = lethalAttacker(me);
    if (lethal) {
      const i = find(s => s.kind === 'attack' && s.card?.id === lethal.id);
      if (i >= 0) return i;
    }

    // ② オーバーライド（§4.1）
    const ov = this.overrideStep(req, me, dc, plan);
    if (ov >= 0) {
      this.stats.override++;
      return ov;
    }

    // ③ ジョーカー（§7.4）
    const jk = this.jokerStep(req, me, dc, plan);
    if (jk >= 0) return jk;

    // ④ マリンステラガールの手札交換（§7.3）
    const sb = this.stellaBootStep(req, me, dc);
    if (sb >= 0) return sb;

    // ⑤ ユニットを出す（出す前にトリガーゾーンを準備する）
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

    // ⑥ オーディンの起動（§7.2）
    const ob = this.odinBootStep(req, me, dc);
    if (ob >= 0) return ob;

    // ⑦ アタック（負けないアタックだけ）
    const oppBlockers = units(me.opponent.field).filter(canBlock);
    for (const u of units(me.field).filter(canAttackNow).sort((a, b) => b.currentBP - a.currentBP)) {
      const i = find(s => s.kind === 'attack' && s.card?.id === u.id);
      if (i < 0) continue;
      const safe = attackThreats(u, oppBlockers, 0).length === 0 || this.rng() < this.personality.riskyAttack;
      // レヴィアタンは壁。アタックすると捨札を 2 枚消滅させるので、捨札に余裕がある時だけ
      if (blueRoleOf(u) === 'levi' && dc.blueTrash - 2 < LEVI_TRASH + 2) continue;
      if (safe && attackKeepsSafe(me, u)) return i;
    }

    // ⑧ ターン終了の準備（§6）
    const te = this.turnEndPrep(req, me, dc);
    if (te >= 0) return te;

    // ⑨ 次のターンに備えてトリガーゾーンを埋める
    const t = this.prepareTrigger(req, me, dc, undefined);
    if (t >= 0) return t;

    if (!this.leviCounted) {
      this.leviCounted = true;
      if (dc.leviTrash > 0 && dc.blueTrash >= LEVI_TRASH && me.field.length < MAX_FIELD) this.stats.leviReady++;
    }
    return find(s => s.kind === 'turnEnd');
  }

  private planIndex(specs: CandidateSpec[], move: BluePlanMove): number {
    if (move.kind === 'drive') {
      const exact = specs.findIndex(s => s.kind === 'drive' && s.card?.id === move.card.id);
      if (exact >= 0) return exact;
      return specs.findIndex(s => s.kind === 'drive' && s.card?.catalog.name === move.card.catalog.name);
    }
    let best = -1;
    let bestScore = -Infinity;
    specs.forEach((s, i) => {
      if (s.kind !== 'evolve' || s.card?.catalog.name !== move.card.catalog.name || !(s.card2 instanceof Unit)) return;
      const sc = baseScoreOf(blueRoleOf(s.card2), s.card2 instanceof Evolve) + (s.card2.active ? 0 : 0.3);
      if (sc >= 0 && sc > bestScore) {
        bestScore = sc;
        best = i;
      }
    });
    return best;
  }

  private countDrive(spec: CandidateSpec | undefined): void {
    const c = spec?.card;
    switch (blueRoleOf(c)) {
      case 'odin':
        if ((c?.lv ?? 0) >= 3) this.stats.odinLv3++;
        else this.stats.odinLow++;
        break;
      case 'mastima':
        this.stats.mastima++;
        if (this.tsukuThisTurn) this.stats.tsukuMastima++;
        break;
      case 'tsuku':
        this.stats.tsuku++;
        this.tsukuThisTurn = true;
        break;
      case 'rhada':
        this.stats.rhada++;
        break;
      case 'yayoi':
        this.stats.yayoi++;
        break;
      case 'aion':
        this.stats.aion++;
        break;
      default:
        break;
    }
  }

  // ---------------- オーバーライド（§4.1） ----------------

  private overrideStep(req: DecisionRequest, me: Player, dc: BlueCount, plan: BlueTurnPlan): number {
    // デッキが 0 枚だと、引いた時に 40 枚に戻って捨札が消える（レヴィアタン・オーディンの条件がなくなる）
    const guard = deckGuard(me);
    if (guard && dc.deck === 0) return -1;
    const free = MAX_TRIGGER - me.trigger.length;
    let best = -1;
    let bestScore = 0;
    req.specs.forEach((s, i) => {
      if (s.kind !== 'override' || !s.card) return;
      const r = blueRoleOf(s.card);
      let score = 0;
      if (r === 'odin' || r === 'mastima') score = 8;
      else if (r === 'tetra') score = dc.bigDeck === 0 ? 3 : 0;
      else if (r === 'paradise' || r === 'dance') score = free < 2 ? 2 : 0;
      else if (s.card instanceof Unit) {
        const target = s.card2;
        const without = planBlueTurn(req.core, me, 5, me.hand.filter(c => c.id !== target?.id));
        score = without.score >= plan.score - 0.05 ? 5 : 0;
        // 捨てる用のカード（レヴィアタン等）は重ねるより捨札に送る手で使う
        if (r === 'levi') score = 4;
      }
      // デッキを引き切らない（40 枚に戻ると捨札が消える）。オーディン・マスティマ以外は、デッキに余裕がある時だけ
      if (!guard) {
        // ブロックできるユニットがいる：デッキを気にせず重ねて引く
      } else if (r === 'odin' || r === 'mastima') {
        if (dc.deck <= 2) score = 0;
      } else if (dc.deck <= OVERRIDE_DECK_GUARD) score = 0;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    });
    return best;
  }

  // ---------------- ジョーカー（§7.4） ----------------

  private jokerStep(req: DecisionRequest, me: Player, dc: BlueCount, plan: BlueTurnPlan): number {
    const ruin = req.specs.findIndex(s => s.kind === 'joker' && s.card?.catalog.id === BLUE.ruin);
    if (ruin >= 0 && (!deckGuard(me) || dc.deck >= 3 + req.core.room.rule.system.draw.top)) {
      const fodder = me.hand.filter(c => fodderScore(c, me, dc) >= 40).length;
      if (fodder >= 2) {
        this.stats.ruin++;
        return ruin;
      }
    }
    const mei = req.specs.findIndex(s => s.kind === 'joker' && s.card?.catalog.id === BLUE.meisatsu);
    if (mei >= 0) {
      const target = this.meisatsuTarget(req.core, me, dc, plan);
      if (target) {
        this.recoverTarget = target;
        this.stats.meisatsu++;
        return mei;
      }
    }
    return -1;
  }

  /**
   * 冥札再臨で回収するカード（ユーザー指定：除去コンボの成立・オーディンを無理やり Lv3 に・アイオーン・楽園）。
   * 捨札の候補を 1 枚ずつ手札に足して、このターンの展開（CP −2）が一番伸びるものを選ぶ
   */
  private meisatsuTarget(core: Core, me: Player, dc: BlueCount, plan: BlueTurnPlan): Card | undefined {
    if (me.hand.length >= MAX_HAND) return undefined;
    const seen = new Set<string>();
    let best: Card | undefined;
    let bestGain = 0.6;
    for (const c of me.trash) {
      const r = blueRoleOf(c);
      if (!r || r === 'levi' || seen.has(c.catalog.name)) continue;
      if (!['odin', 'mastima', 'tsuku', 'rhada', 'yayoi', 'aion', 'paradise'].includes(r)) continue;
      seen.add(c.catalog.name);
      const p = planBlueTurn(core, me, 5, [...me.hand, c], -2);
      // 楽園は次のターン以降にも使えるので少し足す
      const gain = p.score - plan.score + (r === 'paradise' && dc.deck > 6 ? 0.3 : 0);
      if (gain > bestGain) {
        bestGain = gain;
        best = c;
      }
    }
    return best;
  }

  // ---------------- 起動（§7.2 / §7.3） ----------------

  private stellaBootStep(req: DecisionRequest, me: Player, dc: BlueCount): number {
    if (deckGuard(me) && dc.deck <= req.core.room.rule.system.draw.top + 1) return -1;
    const fodder = me.hand.some(c => fodderScore(c, me, dc) >= 40);
    if (!fodder) return -1;
    const i = req.specs.findIndex(s => s.kind === 'boot' && blueRoleOf(s.card) === 'stella');
    if (i >= 0) this.stats.stellaBoot++;
    return i;
  }

  /**
   * オーディンの起動（ユーザー指定）：ルインリード・ステラのコストが欲しい時、単純に手札が少ない時。
   * オーディンを出せている時点で捨札は潤沢なので、レヴィアタンの条件を割らない範囲なら起動してよい
   */
  private odinBootStep(req: DecisionRequest, me: Player, dc: BlueCount): number {
    const i = req.specs.findIndex(s => s.kind === 'boot' && blueRoleOf(s.card) === 'odin');
    if (i < 0) return -1;
    if (me.hand.length > MAX_HAND - 3) return -1;
    if (dc.leviTrash > 0 && dc.blueTrash - 3 < LEVI_TRASH) return -1;
    const fodder = me.hand.filter(c => fodderScore(c, me, dc) >= 40).length;
    const ruinReady =
      me.cp.current >= 1 && [...me.joker.card, ...me.hand].some(c => c.catalog.id === BLUE.ruin) && fodder < 2;
    const stellaReady = units(me.field).some(u => blueRoleOf(u) === 'stella') && fodder === 0;
    const want = me.hand.length <= 2 || ruinReady || stellaReady;
    if (!want || this.rng() >= this.personality.odinBoot) return -1;
    this.stats.odinBoot++;
    return i;
  }

  // ---------------- トリガーゾーンの準備（§5） ----------------

  private prepareTrigger(req: DecisionRequest, me: Player, dc: BlueCount, next: Card | undefined, planned?: Card): number {
    if (me.trigger.length >= MAX_TRIGGER) return -1;
    const find = (r: BlueRole): number => req.specs.findIndex(s => s.kind === 'triggerSet' && blueRoleOf(s.card) === r);
    const inZone = (r: BlueRole): number => me.trigger.filter(c => blueRoleOf(c) === r).length;
    // デッキのガードが効いている時は、次のターンに引く分を残す
    const reserve = deckGuard(me) ? req.core.room.rule.system.draw.top : 0;
    const margin = reserve > 0 ? reserve + 1 : 0;
    // 置いた後に next を出して一連の効果を解決した時、引いた分が手札に収まるか（捨てる用のカードで空きを作れる分は良い）
    const fits = (i: number): number => {
      const set = req.specs[i]?.card;
      if (!next || i < 0 || !set) return i;
      const inHand = me.hand.some(c => c.id === next.id) ? 1 : 0;
      const over = me.hand.length - inHand - 1 + blueChainDraws(me, dc, next, set) - MAX_HAND;
      if (over <= 0) return i;
      const room = me.hand.filter(
        c => c.id !== next.id && c.id !== set.id && c.id !== planned?.id && fodderScore(c, me, dc) >= 40
      ).length;
      return over <= room ? i : -1;
    };

    // 求愛：サーチしてからドローする
    if (dc.triggerDeck > 0 && dc.deck > reserve && inZone('dance') < 1 && (!next || isBlue(next))) {
      const i = find('dance');
      if (i >= 0) return i;
    }
    // テトラ：デッキにオーディン・マスティマが残っている
    if (dc.bigDeck > 0 && dc.deck > margin && inZone('tetra') < 2) {
      const i = fits(find('tetra'));
      if (i >= 0) return i;
    }
    // 楽園：海洋を出す（出す予定がある）
    const oceanSoon = next ? isOcean(next) : me.hand.some(c => isOcean(c) && isUnitCard(c) && blueRoleOf(c) !== 'levi');
    if (oceanSoon && dc.deck > margin && inZone('paradise') < 1) {
      const i = fits(find('paradise'));
      if (i >= 0) return i;
    }
    // 軽減：出したいユニットが、軽減があれば出せる時
    if (next && isBlue(next) && !me.trigger.some(c => isBlue(c) && isUnitCard(c))) {
      const cost = blueCost(next, dc.blueTrash, units(me.opponent.field).filter(u => u.hasKeyword('沈黙')).length, req.core.round);
      if (cost > me.cp.current && cost - 1 <= me.cp.current) {
        const spare = planned ?? pickBlueSpare(me.hand, next, me, dc);
        if (spare) {
          const i = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === spare.id);
          if (i >= 0) return i;
        }
      }
    }
    return -1;
  }

  /**
   * 出す前に、引く分の手札の空きを作る（routine-common の prepareDrive）。
   * テトラ・楽園は条件を満たせば必ず発動するので、引く分が手札の上限を超えるなら、捨てる用のカードを手放す。
   * 軽減が要る時は、その 1 枠を残す。デッキが少ない時はテトラ・楽園を置かない（引き切らない）
   */
  private handRoomStep(req: DecisionRequest, me: Player, dc: BlueCount, card: Card, planned?: Card): number {
    const silenced = units(me.opponent.field).filter(u => u.hasKeyword('沈黙')).length;
    const cost = blueCost(card, dc.blueTrash, silenced, req.core.round);
    const needMit =
      isBlue(card) && !me.trigger.some(c => isBlue(c) && isUnitCard(c)) && cost > me.cp.current && cost - 1 <= me.cp.current;
    const low = deckGuard(me) && dc.deck <= req.core.room.rule.system.draw.top + 1;
    const tetras = me.trigger.filter(c => blueRoleOf(c) === 'tetra').length;
    return prepareDrive(req, me, {
      card,
      selfDraws: 0,
      drawsAfter: set => blueChainDraws(me, dc, card, set),
      reserve: needMit ? 1 : 0,
      dead: c => {
        const r = blueRoleOf(c);
        if (r === 'tetra') return low || dc.bigDeck === 0 || tetras >= 2;
        if (r === 'paradise') return low || !isOcean(card);
        return false;
      },
      fodder: c => (c.id === planned?.id ? 0 : Math.max(0, fodderScore(c, me, dc) - 39)),
    });
  }

  // ---------------- ターン終了の準備（§6） ----------------

  /** 手札の上限の目安：次のターンに 2 枚引けるよう 5 枚。ラダマンティスが場にいれば、手札に戻る分を空けて 4 枚 */
  private handLimit(req: DecisionRequest, me: Player): number {
    const rhada = units(me.field).some(u => blueRoleOf(u) === 'rhada');
    return MAX_HAND - req.core.room.rule.system.draw.top - (rhada ? 1 : 0);
  }

  private turnEndPrep(req: DecisionRequest, me: Player, dc: BlueCount): number {
    const { specs } = req;
    const limit = this.handLimit(req, me);
    // 1. 青でないユニット（オーディンが作ったもの）：手札が多いなら、出せれば出し、出せなければ捨てる
    if (me.hand.length > limit) {
      const foreign = me.hand.filter(isForeignUnit);
      for (const c of foreign) {
        const d = specs.findIndex(s => s.kind === 'drive' && s.card?.id === c.id);
        if (d >= 0) return d;
      }
      const f = foreign[0];
      if (f) {
        const x = specs.findIndex(s => s.kind === 'discard' && s.card?.id === f.id);
        if (x >= 0) {
          this.stats.discard++;
          return x;
        }
      }
    }
    // 2. 手札が多い：インターセプト・楽園をゾーンに置く（テトラは不発になりうるので置かない）
    if (me.hand.length > limit && me.trigger.length < MAX_TRIGGER) {
      for (const r of ['dance', 'paradise'] as const) {
        const i = specs.findIndex(s => s.kind === 'triggerSet' && blueRoleOf(s.card) === r);
        if (i >= 0) return i;
      }
    }
    // 3. 撤退：レヴィアタンが湧く場所を空ける／捨札の青をしきい値に届かせる
    const w = this.withdrawStep(req, me, dc);
    if (w >= 0) {
      this.stats.withdraw++;
      return w;
    }
    return -1;
  }

  /** 撤退させてよいユニットの優先度（大きいほど先に撤退。負なら撤退しない） */
  private withdrawScore(u: Unit, dc: BlueCount): number {
    if (u.active && canBlock(u)) return -1; // ブロックできるユニットは残す
    switch (blueRoleOf(u)) {
      case 'makigai':
      case 'haniwa':
        return 10;
      case 'vody':
        return 9;
      case 'yayoi':
        return 8;
      case 'aion':
        return 6;
      case 'levi':
        return 5;
      case 'mastima':
        return 4;
      case 'tsuku':
        // 破壊されればインターセプトを引ける。デッキに求愛が無ければ撤退してよい
        return dc.interceptDeck > 0 ? 1.5 : 7;
      case 'rhada':
        return 2;
      case 'stella':
        return 2.5;
      case 'odin':
        return 1;
      default:
        return isForeignUnit(u) ? 11 : 3;
    }
  }

  private withdrawStep(req: DecisionRequest, me: Player, dc: BlueCount): number {
    const cands = units(me.field)
      .map(u => ({ u, sc: this.withdrawScore(u, dc) }))
      .filter(x => x.sc >= 0)
      .sort((a, b) => b.sc - a.sc);
    // 撤退できる（候補にある）中で一番優先度の高いもの
    let idx = -1;
    for (const x of cands) {
      idx = req.specs.findIndex(s => s.kind === 'withdraw' && s.card?.id === x.u.id);
      if (idx >= 0) break;
    }
    if (idx < 0) return -1;
    const free = MAX_FIELD - me.field.length;
    // 撤退したカードは捨札の青になる（青でないカードは数えない）
    const gain = (u: Unit): number => (isBlue(u) ? 1 : 0);
    const gainAll = cands.reduce((a, x) => a + gain(x.u), 0);

    // a. レヴィアタンが湧く見込みで、場の空きが足りない
    const leviReady = dc.leviTrash > 0 && dc.blueTrash >= LEVI_TRASH;
    if (leviReady && free < Math.min(dc.leviTrash, 2)) return idx;

    // b. 捨札の青をしきい値に届かせる（例：13 枚 → 撤退で 15 枚）
    if (this.rng() >= this.personality.withdrawEager) return -1;
    // レヴィアタンの条件
    if (dc.leviTrash > 0 && dc.blueTrash < LEVI_TRASH && dc.blueTrash + gainAll >= LEVI_TRASH && free <= 2) return idx;
    // 次のターンにオーディンを出せるようになる
    const odin = me.hand.find(c => blueRoleOf(c) === 'odin');
    if (odin) {
      const nextCp = Math.min(me.cp.max + req.core.room.rule.system.cp.increase, req.core.room.rule.system.cp.max);
      const mit = me.trigger.some(c => isBlue(c) && isUnitCard(c)) || pickBlueSpare(me.hand, odin, me, dc) ? 1 : 0;
      const now = Math.max(20 - dc.blueTrash, 4) - mit;
      const after = Math.max(20 - (dc.blueTrash + gainAll), 4) - mit;
      if (now > nextCp && after <= nextCp) return idx;
    }
    return -1;
  }

  // ---------------- インターセプト（§5.1） ----------------

  private enteringUnit(core: Core, me: Player): Unit | undefined {
    const stacks = [...activeStacks(core)].reverse();
    const st = stacks.find(s => s.type === 'drive' && s.target instanceof Unit && s.target.owner.id === me.id);
    if (st?.target instanceof Unit) return st.target;
    return units(me.field).at(-1);
  }

  private intercept(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const dance = req.specs.findIndex(s => s.kind === 'pick' && blueRoleOf(s.card) === 'dance');
    if (dance < 0) return pass >= 0 ? pass : 0;
    const dc = countBlue(me);
    const handRoom = me.hand.length < MAX_HAND;
    const event = req.prompt.event;
    // 召喚時：デッキにトリガーがあれば引く。無ければプレイヤーアタック用に残す
    const drawOk = handRoom && dc.triggerDeck > 0 && dc.deck > 0;
    if (event === 'drive' || (event === undefined && req.core.getTurnPlayer().id === me.id && drawOk)) {
      if (drawOk) {
        this.stats.danceDraw++;
        return dance;
      }
      return pass >= 0 ? pass : 0;
    }
    if (event === 'playerAttack' || event === undefined) {
      if (handRoom && this.recoverPick(me, me.trash) !== undefined) {
        this.stats.danceRecover++;
        return dance;
      }
    }
    return pass >= 0 ? pass : 0;
  }

  // ---------------- 効果の選択 ----------------

  /** 捨札から回収するカード：冥札再臨で決めたもの、無ければ 楽園 ＞ オーディン（Lv3 に届く）＞ ラダマンティス ＞ … */
  private recoverPick(me: Player, cands: Card[]): Card | undefined {
    const planned = this.recoverTarget;
    if (planned && cands.some(c => c.id === planned.id)) return planned;
    const dc = countBlue(me);
    const score = (c: Card): number => {
      switch (blueRoleOf(c)) {
        case 'paradise':
          return 10;
        case 'odin':
          return levelReach(me.hand, 'odin') >= 2 ? 9 : 4;
        case 'mastima':
          return levelReach(me.hand, 'mastima') >= 2 ? 7 : 3;
        case 'rhada':
          return 8;
        case 'tetra':
          return dc.bigDeck > 0 ? 7.5 : 0;
        case 'aion':
          return 6.5;
        case 'tsuku':
          return 6;
        case 'yayoi':
          return 5;
        case 'stella':
          return 4.5;
        case 'dance':
          return 4;
        case 'levi':
          return -1;
        default:
          return isForeignUnit(c) ? -1 : 1;
      }
    };
    return [...cands].filter(c => score(c) >= 0).sort((a, b) => score(b) - score(a))[0];
  }

  /** 相手の手札のカードの価値（ヤヨイの OC で破壊するもの） */
  private oppCardValue(c: Card): number {
    const t = c.catalog.type;
    const base = Math.min(c.catalog.cost, 8) + c.lv;
    if (t === 'intercept') return base + 3;
    if (t === 'trigger') return base + 2;
    if (t === 'joker') return base;
    return base + (t === 'advanced_unit' ? 1 : 0);
  }

  private pickCard(req: DecisionRequest, me: Player): number {
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card ? [{ i, c: s.card }] : []));
    if (cands.length === 0) return this.fallback(req);
    // 相手のカード（ヤヨイの OC：手札を公開して 1 枚破壊）：一番価値の高いもの
    if (cands.every(x => x.c.owner.id !== me.id)) {
      return [...cands].sort((a, b) => this.oppCardValue(b.c) - this.oppCardValue(a.c))[0]?.i ?? 0;
    }
    const mine = cands.filter(x => x.c.owner.id === me.id);
    // 捨札から回収（求愛・冥札再臨）
    if (mine.every(x => me.trash.some(t => t.id === x.c.id))) {
      const pick = this.recoverPick(me, mine.map(x => x.c));
      this.recoverTarget = undefined;
      return mine.find(x => x.c.id === pick?.id)?.i ?? mine[0]?.i ?? 0;
    }
    // 手札から捨てる（ルインリード・ステラ）
    const dc = countBlue(me);
    const best = [...mine].sort((a, b) => fodderScore(b.c, me, dc) - fodderScore(a.c, me, dc))[0];
    return best?.i ?? cands[0]?.i ?? 0;
  }

  private pickOption(req: DecisionRequest, me: Player): number {
    const r = blueRoleOf(req.prompt.source ?? this.enteringUnit(req.core, me));
    const opts = req.specs.flatMap((s, i) => (s.kind === 'pick' ? [{ i, opt: s.optionIndex ?? i }] : []));
    const at = (opt: number): number => opts.find(o => o.opt === opt)?.i ?? opts[0]?.i ?? 0;
    if (r === 'haniwa') {
      // ①相手の手札を捨てさせる（大きなアドバンテージ）。デッキにマキガイが無ければ①、相手の手札が無ければ②（自動）
      if (countBlue(me).makigaiDeck === 0 || me.hand.length >= MAX_HAND) return at(0);
      return this.rng() < this.personality.haniwaHand ? at(0) : at(1);
    }
    if (r === 'rhada') {
      // ①は相手の BP も上がる。基本は ② インターセプトを引く
      return countBlue(me).interceptDeck > 0 && me.hand.length < MAX_HAND ? at(1) : at(0);
    }
    return opts[Math.floor(this.rng() * opts.length)]?.i ?? 0;
  }

  private pickUnit(req: DecisionRequest, me: Player): number {
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    if (cands.length === 0) return this.fallback(req);
    const source = req.prompt.source ?? this.enteringUnit(req.core, me);
    const r = blueRoleOf(source);
    const mine = cands.filter(c => c.u.owner.id === me.id);
    const theirs = cands.filter(c => c.u.owner.id !== me.id);
    const indexOf = (u: Unit | undefined): number => cands.find(c => c.u.id === u?.id)?.i ?? cands[0]?.i ?? 0;
    const value = (u: Unit): number => u.catalog.cost + u.lv * 0.5 + u.currentBP / 4000;

    if (theirs.length > 0 && mine.length === 0) {
      const targets = theirs.map(c => c.u);
      const byValue = [...targets].sort((a, b) => value(b) - value(a));
      if (r === 'rhada') return indexOf(pickRemovalTarget(targets, value));
      if (r === 'yayoi') {
        // ラダマンティス・オーディンが続くなら倒したい相手、続かなければ価値の低い相手を Lv3 に
        const follow = me.hand.some(c => blueRoleOf(c) === 'rhada' || (blueRoleOf(c) === 'odin' && c.lv >= 3));
        return indexOf(follow ? byValue[0] : byValue.at(-1));
      }
      if (r === 'vody') {
        // ラダマンティスの対象を作る：Lv1 の相手を Lv2 に。手札にラダマンティスが無ければ価値の低い相手
        const rhada = me.hand.some(c => blueRoleOf(c) === 'rhada');
        const lv1 = byValue.filter(u => u.lv === 1);
        return indexOf(rhada && lv1[0] ? lv1[0] : byValue.at(-1));
      }
      if (source?.owner.id === me.id) return indexOf(byValue[0]);
      return indexOf(byValue.at(-1));
    }
    if (mine.length > 0 && theirs.length === 0) {
      const own = mine.map(c => c.u);
      if (source && source.owner.id !== me.id) {
        // 相手の効果で自分のユニットを選ばされる：失って困らないもの（ラダマンティスは手札に戻るので先に）
        const keep = (u: Unit): number => {
          const ro = blueRoleOf(u);
          if (ro === 'rhada') return -5;
          if (ro === 'levi') return -3;
          return ro === 'odin' || ro === 'mastima' ? 10 : 0;
        };
        return indexOf(pickOwnLoss(own, keep));
      }
      return indexOf([...own].sort((a, b) => b.currentBP - a.currentBP)[0]);
    }
    return cands[0]?.i ?? 0;
  }
}
