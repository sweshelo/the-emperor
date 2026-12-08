/**
 * 規定のデッキ（ヒトミデメテル：赤緑のアグロ）を、規定のルーチンで回すルール型エージェント。
 * 回し方は ml/docs/hitomi-demeter-routine.md のフローチャートに従う。
 *
 * 赤単・緑単と同じく、メインフェイズは上から順に判定し、行動したら最初に戻る。
 * 緑単が「出す順番」を探索したのに対し、このデッキは「アタックの順番」が中心になる。
 *  - planTurn: 手札のユニットを出す順番（最大 3 手）を試し、その後のアタック列の評価まで含めて比べる
 *  - planAttacks: 場のユニットのアタックの順番を試す。ヒトミのアタック・クロック、デメテルの BP、
 *    ブッシュファイターの強制防御、戦闘勝利・ワンダーケーキでの OC（行動権が戻る）、
 *    ホームズ（アタックの後に出して OC させる）までを追う
 *
 * エンジンで確かめたこと（§1）:
 *  - OC はフィールドで Lv3 に上がった時。行動権が戻り、【行動制限】も外れる
 *  - アタックの時点（ヒトミのアタック・クロック）で Lv3 になった OC は、その後で行動権が消されるので再アタックにならない
 *  - 進化ユニットは進化元の行動権を継ぎ、【行動制限】を持たない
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
  canAttackNextTurn,
  canAttackNow,
  chooseBlock,
  isUnitCard,
  lethalNow,
  simulateAttacks,
  units,
  type BattleUnit,
} from './routine-common';

const RED_COLOR = 1;
const GREEN_COLOR = 4;

/** カードID */
export const HITOMI = {
  hitomi: '1-2-003', // 炎の魔導師ヒトミ（赤）
  ares: '1-3-208', // 狂神アレス（赤・進化）
  holmes: '2-2-105', // 未来探偵ホームズ（赤）
  wiener: 'SP-001', // デビルウィンナー（赤）
  demeter: '1-2-049', // デーメーテール
  bush: '1-3-225', // ブッシュファイター
  lion: '1-4-225', // ライオンハートガール
  dover: '2-0-019', // ドーバーデーモン
  knuckle: '2-0-323', // 魔法少女マジカルなっくる
  valdriver: '2-2-024', // 轟戦機ヴァルドライバー
  jeanne: '2-3-128', // 戦女神ジャンヌダルク（進化）
  cake: '2-3-029', // ワンダーケーキ（トリガー）
  lineage: 'PR-032', // 進化の系譜（トリガー）
  breaker: '1-3-266', // 武器破壊（インターセプト）
  endless: 'PR-213', // 終わらない戦い（インターセプト）
  insight: 'インサイトストライフ',
  soul: 'ソウルエクスキューション',
} as const;

/** 規定のデッキ（ユーザー指定のリスト） */
export const HITOMI_DEMETER_DECK: DeckList = {
  name: 'ヒトミデメテル',
  cards: [
    '1-2-003', '1-2-003', '1-2-003', '1-3-208', '1-3-208', '2-2-105', '2-2-105', '2-2-105', 'SP-001', 'SP-001',
    'SP-001', '1-2-049', '1-2-049', '1-2-049', '1-3-225', '1-3-225', '1-3-225', '1-4-225', '1-4-225', '1-4-225',
    '2-0-019', '2-0-019', '2-0-019', '2-0-323', '2-0-323', '2-0-323', '2-2-024', '2-2-024', '2-3-029', '2-3-029',
    '2-3-029', '2-3-128', '2-3-128', 'PR-032', 'PR-032', '1-3-266', '1-3-266', 'PR-213', 'PR-213', 'PR-213',
  ],
  jokers: [HITOMI.insight, HITOMI.soul],
};

export type Role = keyof typeof HITOMI;

const ROLE_BY_ID = new Map<string, Role>(
  Object.entries(HITOMI).flatMap(([role, id]) => (isRole(role) ? [[id, role]] : []))
);

function isRole(v: string): v is Role {
  return Object.hasOwn(HITOMI, v);
}

export const roleOf = (c: Card | undefined): Role | undefined => (c ? ROLE_BY_ID.get(c.catalog.id) : undefined);
const silenced = (u: Unit): boolean => u.hasKeyword('沈黙');
/** 効いているヒトミ・デメテル・ホームズの数（【沈黙】は数えない） */
const liveCount = (me: Player, role: Role): number =>
  units(me.field).filter(u => roleOf(u) === role && !silenced(u)).length;

/** 試合ごとに抽選する調整値 */
export interface HitomiPersonality {
  /** 評価が「アタックしない」より少し悪いアタックでも、する確率 */
  riskyAttack: number;
  /** 相手のトリガーゾーンのカード 1 枚あたり、ヒトミを通常召喚する時に引く値（警戒の強さ） */
  hitomiCaution: number;
  /** ワンダーケーキをセットする時の評価に足す値 */
  cakeBias: number;
  /** ホームズをアタックの前に出す時の評価から引く値（正ならアタックの後に回しやすい） */
  holmesHold: number;
}

export const STRICT_HITOMI_PERSONALITY: HitomiPersonality = {
  riskyAttack: 0,
  hitomiCaution: 0.35,
  cakeBias: 0,
  holmesHold: 0.1,
};

export function sampleHitomiPersonality(rng: () => number = Math.random): HitomiPersonality {
  return {
    riskyAttack: 0.05 + rng() * 0.25,
    hitomiCaution: 0.1 + rng() * 0.5,
    cakeBias: (rng() - 0.5) * 0.4,
    holmesHold: rng() * 0.4,
  };
}

export interface HitomiRoutineStats {
  games: number;
  attacks: number;
  /** OC で行動権が戻ったユニットの 2 回目以降のアタック */
  reattacks: number;
  /** ヒトミを通常召喚した回数 */
  hitomiHard: number;
  /** なっくる ①・ヴァルドライバーでヒトミを特殊召喚した（狙った）回数 */
  hitomiSpecial: number;
  demeter: number;
  holmes: number;
  /** アタックした後に出したホームズ */
  holmesAfter: number;
  ares: number;
  jeanne: number;
  cakeSet: number;
  endless: number;
  breaker: number;
  insight: number;
  soul: number;
  boot: number;
  override: number;
}

export const emptyHitomiStats = (): HitomiRoutineStats => ({
  games: 0,
  attacks: 0,
  reattacks: 0,
  hitomiHard: 0,
  hitomiSpecial: 0,
  demeter: 0,
  holmes: 0,
  holmesAfter: 0,
  ares: 0,
  jeanne: 0,
  cakeSet: 0,
  endless: 0,
  breaker: 0,
  insight: 0,
  soul: 0,
  boot: 0,
  override: 0,
});

/** デッキの計算（§2） */
export interface DeckCount {
  deck: number;
  /** デッキのヒトミ（なっくる ①・ヴァルドライバーで特殊召喚できるのはヒトミだけ） */
  hitomiDeck: number;
  /** デッキの進化ユニット（進化の系譜で引ける） */
  evolveDeck: number;
}

export function countDeck(me: Player): DeckCount {
  return {
    deck: me.deck.length,
    hitomiDeck: me.deck.filter(c => roleOf(c) === 'hitomi').length,
    evolveDeck: me.deck.filter(c => c.catalog.type === 'advanced_unit').length,
  };
}

// ---------------- 盤面の見積もり（§4・§5） ----------------

/** 見積もりの重み */
const W = {
  /** 相手のライフ 1 */
  life: 1.2,
  /** 相手のライフが 2 以下になる時の上乗せ */
  lifeLow: 0.4,
  /** 1 枚引く */
  draw: 0.5,
  /** 場に残るユニットの BP 1000 あたり */
  body: 0.1,
  /** 基本 BP を削ったが倒せなかった時の 1000 あたり */
  chip: 0.04,
  /** 相手のユニット 1 体に【防御禁止】 */
  noBlock: 0.15,
  /** 相手のユニット 1 体に【沈黙】 */
  silence: 0.3,
} as const;

/** 手札に残しておく価値（使うとその分を引く）。ヒトミ・デメテルは除去された時の補充に取っておく */
const KEEP: Partial<Record<Role, number>> = {
  hitomi: 0.4,
  demeter: 0.3,
  holmes: 0.25,
  ares: 0.25,
  jeanne: 0.25,
  knuckle: 0.15,
  valdriver: 0.15,
};

/** 失った時の価値の上乗せ（真っ先に除去される軸） */
const ROLE_VALUE: Partial<Record<Role, number>> = {
  hitomi: 1.0,
  demeter: 0.7,
  holmes: 0.2,
  bush: 0.3,
  ares: 0.4,
};

interface SimMine {
  key: string;
  role: Role | undefined;
  lv: number;
  bpArr: number[];
  /** Lv とデメテル以外の BP の増減（基本 BP の変化・ダメージなど） */
  mod: number;
  /** 行動権があり、アタックできる（【行動制限】【攻撃禁止】が無い） */
  ready: boolean;
  /** 【攻撃禁止】 */
  noAttack: boolean;
  /** ブロックできない（【防御禁止】） */
  noBlock: boolean;
  /** OC 済み（Lv3 のまま、もう OC しない） */
  oc: boolean;
  /** 【貫通】 */
  pierce: boolean;
  value: number;
  /** このターンに出した（【行動制限】。インサイトストライフの対象候補） */
  fresh: boolean;
  evolve: boolean;
}

interface SimOpp {
  key: string;
  bp: number;
  lv: number;
  cost: number;
  value: number;
  /** ブロックできる（行動権があり【防御禁止】が無い） */
  canBlock: boolean;
  forced: boolean;
  /** 自分の効果の対象にならない（【秩序の盾】【加護】） */
  shielded: boolean;
  /** 効果ダメージが効かない（対象にならない・【不滅】・ジャンヌ） */
  untargetable: boolean;
  immortal: boolean;
  attacksNext: boolean;
}

export type PlanMove =
  | { kind: 'drive'; card: Card; spare?: Card }
  | { kind: 'evolve'; card: Card; base: string; spare?: Card }
  | { kind: 'attack'; key: string };

interface SimState {
  cp: number;
  hand: Card[];
  /** 手札のレベルの上乗せ（ホームズ） */
  handBonus: number;
  field: SimMine[];
  opp: SimOpp[];
  oppLife: number;
  myLife: number;
  /** 効いているヒトミ・デメテル・ホームズの数 */
  hitomi: number;
  demeter: number;
  holmes: number;
  /** トリガーゾーンのワンダーケーキのレベル */
  cakes: number[];
  /** トリガーゾーンの武器破壊 */
  breakers: number;
  /** トリガーゾーンの進化の系譜（このターンまだ発動していない） */
  lineage: number;
  /** トリガーゾーンの軽減（色ごと） */
  mitRed: boolean;
  mitGreen: boolean;
  hitomiDeck: number;
  /** ライオンハートガールの強制防御（アタック列の前に、倒したい相手へ） */
  lionForced: number;
  score: number;
  lifeDmg: number;
  nextKey: number;
}

interface PlanCtx {
  lifeDamage: number;
  oppTrigger: number;
  personality: HitomiPersonality;
  /** インサイトストライフを使える */
  insight: boolean;
  /** 手札にヒトミの特殊召喚の経路（なっくる・ヴァルドライバー）があり、デッキにヒトミがいる */
  route: boolean;
}

const catalogBP = (bpArr: number[], lv: number): number => bpArr[Math.min(Math.max(lv, 1), 3) - 1] ?? 0;
export const killValue = (o: { cost: number; lv: number }): number => 1 + Math.min(o.cost, 7) * 0.15 + (o.lv >= 3 ? 0.3 : 0);
const mineValue = (role: Role | undefined, cost: number, evolve: boolean): number =>
  0.6 + 0.1 * (cost + (evolve ? 3 : 0)) + (role ? (ROLE_VALUE[role] ?? 0) : 0);

/** シミュレーション上の自分のユニットの BP（デメテルは Lv2 以上の味方を +2000） */
export const simBP = (u: SimMine, s: { demeter: number }): number =>
  catalogBP(u.bpArr, u.lv) + u.mod + (u.lv >= 2 ? 2000 * s.demeter : 0);

function cloneSim(s: SimState): SimState {
  return {
    ...s,
    hand: [...s.hand],
    field: s.field.map(u => ({ ...u })),
    opp: s.opp.map(o => ({ ...o })),
    cakes: [...s.cakes],
  };
}

function mineFromUnit(u: Unit, demeter: number): SimMine {
  const bpArr = u.catalog.bp ?? [];
  const role = roleOf(u);
  return {
    key: u.id,
    role,
    lv: u.lv,
    bpArr,
    mod: u.currentBP - catalogBP(bpArr, u.lv) - (u.lv >= 2 ? 2000 * demeter : 0),
    ready: canAttackNow(u),
    noAttack: u.hasKeyword('攻撃禁止'),
    noBlock: u.hasKeyword('防御禁止'),
    oc: u.lv >= 3 && u.overclocked === true,
    pierce: u.hasKeyword('貫通'),
    value: mineValue(role, u.catalog.cost, u instanceof Evolve),
    fresh: u.hasKeyword('行動制限'),
    evolve: u instanceof Evolve,
  };
}

function oppFromUnit(u: Unit): SimOpp {
  const shielded = u.hasKeyword('秩序の盾') || u.hasKeyword('加護');
  return {
    key: u.id,
    bp: u.currentBP,
    lv: u.lv,
    cost: u.catalog.cost,
    value: killValue({ cost: u.catalog.cost, lv: u.lv }),
    canBlock: u.active && !u.hasKeyword('防御禁止'),
    forced: u.hasKeyword('強制防御'),
    shielded,
    untargetable: shielded || u.hasKeyword('不滅') ||
      (!u.hasKeyword('沈黙') && u.catalog.ability.includes('効果によるダメージを受けず')),
    immortal: u.hasKeyword('不滅'),
    attacksNext: canAttackNextTurn(u),
  };
}

function removeMine(s: SimState, u: SimMine): void {
  s.field = s.field.filter(x => x !== u);
  s.score -= u.value;
  if (u.role === 'hitomi') s.hitomi = Math.max(0, s.hitomi - 1);
  if (u.role === 'demeter') s.demeter = Math.max(0, s.demeter - 1);
  if (u.role === 'holmes') s.holmes = Math.max(0, s.holmes - 1);
}

function killOpp(s: SimState, o: SimOpp): void {
  s.opp = s.opp.filter(x => x !== o);
  s.score += o.value;
}

/**
 * 効果ダメージ（ヒトミのオーバーフレア・ホームズ・アレス）の当て先：
 * 倒せる中で一番価値の高いもの（ブロックできる相手を優先）、倒せなければブロックできる中で一番 BP の高いもの
 */
export function pickDamage<T extends { bp: number; value: number; canBlock: boolean; untargetable: boolean }>(
  opp: T[],
  dmg: number
): T | undefined {
  const ok = opp.filter(o => !o.untargetable);
  const score = (o: T): number => o.value + (o.canBlock ? 0.5 : 0);
  const killable = ok.filter(o => o.bp <= dmg).sort((a, b) => score(b) - score(a))[0];
  if (killable) return killable;
  return [...ok].sort((a, b) => Number(b.canBlock) - Number(a.canBlock) || b.bp - a.bp)[0];
}

function simDamage(s: SimState, dmg: number): void {
  const o = pickDamage(s.opp, dmg);
  if (!o) return;
  if (o.bp <= dmg) killOpp(s, o);
  else {
    o.bp -= dmg;
    s.score += (dmg / 1000) * W.chip;
  }
}

/** 基本 BP を下げる（効果ダメージと違い【秩序の盾】でも防げない全体効果用） */
function simReduceAll(s: SimState, amount: number): void {
  for (const o of s.opp) {
    if (o.bp <= amount && !o.immortal) killOpp(s, o);
    else {
      o.bp -= amount;
      s.score += (amount / 1000) * W.chip;
    }
  }
}

/** Lv3 に上がった時（OC）。duringAttack はアタックの時点で上がった時で、行動権は戻らない（§1） */
function simOverclock(s: SimState, u: SimMine, duringAttack: boolean): void {
  if (u.oc) return;
  u.oc = true;
  if (!duringAttack && !u.noAttack) u.ready = true;
  // ヒトミのオーバーフレア（ヒトミ自身が Lv3 になった時も）
  for (let i = 0; i < s.hitomi; i++) simDamage(s, 4000);
  for (let i = 0; i < s.holmes; i++) simDamage(s, 3000);
  if (u.role === 'ares') {
    s.oppLife--;
    s.lifeDmg++;
  }
  if (u.role === 'jeanne') {
    simReduceAll(s, 3000);
    for (const o of s.opp) o.attacksNext = false;
  }
}

function simClock(s: SimState, u: SimMine, n: number, duringAttack: boolean): void {
  if (u.lv >= 3 || n <= 0) return;
  u.lv = Math.min(3, u.lv + n);
  // ヒトミのグロウバーン：ヒトミ自身のクロックアップで、相手の Lv3 以上に 5000
  if (u.role === 'hitomi') {
    for (const o of s.opp) {
      if (o.lv < 3 || o.untargetable) continue;
      if (o.bp <= 5000) killOpp(s, o);
      else o.bp -= 5000;
    }
  }
  if (u.lv >= 3) simOverclock(s, u, duringAttack);
}

/**
 * 強制防御を与える相手（ブッシュファイター・ライオンハートガール・終わらない戦い）。
 * attackerBP で倒せる中で、一番価値の高い・ブロックできる相手。いなければ、ブロックできない相手（害がない）か BP の一番低い相手
 */
export function pickForced<T extends { bp: number; value: number; canBlock: boolean }>(
  opp: T[],
  attackerBP: number,
  breaker: boolean
): T | undefined {
  const beat = (o: T): boolean => o.bp < attackerBP || (breaker && o.bp / 2 < attackerBP);
  const win = opp.filter(o => o.canBlock && beat(o)).sort((a, b) => b.value - a.value || b.bp - a.bp)[0];
  if (win) return win;
  const harmless = opp.find(o => !o.canBlock);
  if (harmless) return harmless;
  return [...opp].sort((a, b) => a.bp - b.bp)[0];
}

/** 1 回のアタックを進める（§5） */
function simAttack(src: SimState, key: string): SimState | undefined {
  const s = cloneSim(src);
  const u = s.field.find(x => x.key === key);
  if (!u || !u.ready) return undefined;
  u.ready = false;
  // ① アタックの時の効果：ヒトミのアタック・クロック（Lv3 になっても行動権は戻らない）
  if (s.hitomi > 0) simClock(s, u, 1, true);
  if (u.role === 'ares') simDamage(s, 5000);
  // ライオンの強制防御はアタック列の前に付けてある（最初のアタッカーで倒せる相手）
  while (s.lionForced > 0) {
    s.lionForced--;
    const t = pickForced(s.opp.filter(o => !o.forced), simBP(u, s), s.breakers > 0);
    if (t) t.forced = true;
  }
  if (u.role === 'bush') {
    const t = pickForced(s.opp, simBP(u, s), s.breakers > 0);
    if (t) t.forced = true;
  }
  // ② 相手のブロック：強制防御がいればそれ、いなければ勝てるブロックだけ（ライフ 1 なら受け止める）
  const att = simBP(u, s);
  const cands = s.opp.filter(o => o.canBlock);
  const forced = cands.filter(o => o.forced).sort((a, b) => b.bp - a.bp)[0];
  const win = cands.filter(o => o.bp > att).sort((a, b) => a.bp - b.bp)[0];
  const chump = s.oppLife <= 1 ? [...cands].sort((a, b) => a.value - b.value)[0] : undefined;
  const blocker = forced ?? win ?? chump;
  if (!blocker) {
    // ③ プレイヤーアタック成功：ワンダーケーキ（全部発動して消える）
    s.oppLife--;
    s.lifeDmg++;
    const cakes = s.cakes;
    s.cakes = [];
    for (const lv of cakes) simClock(s, u, lv >= 3 ? 2 : 1, false);
    return s;
  }
  // ④ 戦闘。武器破壊は負ける時だけ使う
  let bb = blocker.bp;
  if (att <= bb && s.breakers > 0 && bb / 2 < att) {
    s.breakers--;
    bb = bb / 2;
    blocker.bp = bb;
  }
  if (att > bb) {
    if (blocker.immortal) {
      u.mod -= bb;
      if (simBP(u, s) <= 0) removeMine(s, u);
      return s;
    }
    killOpp(s, blocker);
    if (u.pierce) {
      s.oppLife--;
      s.lifeDmg++;
    }
    if (u.lv >= 3) {
      // Lv3 の勝者は戦闘ダメージを受ける（デメテルの【不屈】で次のターンもブロッカーになる）
      u.mod -= bb;
      if (simBP(u, s) <= 0) removeMine(s, u);
    } else simClock(s, u, 1, false);
  } else if (att < bb) {
    removeMine(s, u);
    if (blocker.lv >= 3) {
      blocker.bp -= att;
      if (blocker.bp <= 0) killOpp(s, blocker);
    }
  } else {
    removeMine(s, u);
    if (!blocker.immortal) killOpp(s, blocker);
  }
  return s;
}

// ---------------- 出す（§4） ----------------

/** 軽減に回してよい手札。ヒトミ・デメテルは補充用に取っておくので置かない */
export function pickSpare(hand: Card[], exclude: Card | undefined, color: number): Card | undefined {
  const order: Role[] = ['wiener', 'dover', 'lion', 'bush', 'knuckle', 'valdriver', 'jeanne', 'ares', 'holmes'];
  const keepOne: Role[] = ['bush', 'knuckle', 'valdriver', 'jeanne', 'ares', 'holmes'];
  return hand
    .filter(c => c !== exclude && c.catalog.color === color && isUnitCard(c))
    .filter(c => {
      const r = roleOf(c);
      if (r === 'hitomi' || r === 'demeter') return false;
      if (r && keepOne.includes(r)) return hand.filter(h => h !== exclude && roleOf(h) === r).length >= 2;
      return true;
    })
    .sort((a, b) => {
      const ra = roleOf(a);
      const rb = roleOf(b);
      return (ra ? order.indexOf(ra) : 0) - (rb ? order.indexOf(rb) : 0);
    })[0];
}

/** 進化元の優先度（大きいほど先に使う）。ヒトミ・デメテル・ホームズ・進化ユニットの上には重ねない */
export function baseScore(role: Role | undefined, evolve: boolean, ready: boolean): number {
  if (evolve || role === 'hitomi' || role === 'demeter' || role === 'holmes') return -1;
  const active = ready ? 0.5 : 0;
  switch (role) {
    case 'wiener':
      return 6 + active;
    case 'dover':
      return 5 + active;
    case 'lion':
      return 4 + active;
    case 'knuckle':
      return 3 + active;
    case 'valdriver':
      return 2 + active;
    case 'bush':
      return 1 + active;
    default:
      return 2 + active;
  }
}

function simBase(field: SimMine[], card: Card): string | undefined {
  // アレスはアタックさせたいので、行動権のある進化元を優先する
  let best: string | undefined;
  let bestScore = -1;
  for (const u of field) {
    const sc = baseScore(u.role, u.evolve, u.ready || u.fresh) + (roleOf(card) === 'ares' && (u.ready || u.fresh) ? 2 : 0);
    if (sc >= 0 && sc > bestScore) {
      bestScore = sc;
      best = u.key;
    }
  }
  return best;
}

function newMine(s: SimState, card: Card, lv: number): SimMine {
  const role = roleOf(card);
  s.nextKey++;
  return {
    key: `sim-${s.nextKey}`,
    role,
    lv,
    bpArr: card.catalog.bp ?? [],
    mod: 0,
    ready: false,
    noAttack: false,
    noBlock: false,
    oc: false,
    pierce: role === 'knuckle',
    value: mineValue(role, card.catalog.cost, card.catalog.type === 'advanced_unit'),
    fresh: true,
    evolve: card.catalog.type === 'advanced_unit',
  };
}

/** 場に出たユニットを数える（ヒトミ・デメテル・ホームズ）。Lv3 で出たら召喚の処理の後で OC し、【行動制限】が外れる */
function simEnter(s: SimState, u: SimMine): void {
  if (u.role === 'hitomi') s.hitomi++;
  if (u.role === 'demeter') s.demeter++;
  if (u.role === 'holmes') s.holmes++;
}

function simAfterEnter(s: SimState, u: SimMine): void {
  // 進化の系譜：進化ユニットを 1 枚引く
  if (s.lineage > 0) {
    s.lineage = 0;
    s.score += W.draw;
  }
  if (u.lv >= 3 && s.field.includes(u)) {
    u.oc = false;
    simOverclock(s, u, false);
  }
}

/** ヒトミを特殊召喚する（なっくる ①・ヴァルドライバー） */
function simSummonHitomi(s: SimState): void {
  if (s.hitomiDeck <= 0 || s.field.length >= MAX_FIELD) return;
  s.hitomiDeck--;
  s.nextKey++;
  const h: SimMine = {
    key: `sim-${s.nextKey}`,
    role: 'hitomi',
    lv: 1,
    bpArr: [5000, 6000, 7000],
    mod: 0,
    ready: false,
    noAttack: false,
    noBlock: false,
    oc: false,
    pierce: false,
    value: mineValue('hitomi', 3, false),
    fresh: true,
    evolve: false,
  };
  // 2 体目のヒトミは意味が無い（欠員の補充として出す）
  if (s.hitomi > 0) s.score -= 0.8;
  s.field.push(h);
  simEnter(s, h);
}

function costOf(s: SimState, card: Card): { cost: number; useZone: boolean; needSpare: boolean } {
  const color = card.catalog.color;
  const zone = (color === RED_COLOR && s.mitRed) || (color === GREEN_COLOR && s.mitGreen);
  const base = card.catalog.cost;
  if (zone && base > 0) return { cost: base - 1, useZone: true, needSpare: false };
  if (base > s.cp && base - 1 <= s.cp) return { cost: base - 1, useZone: false, needSpare: true };
  return { cost: base, useZone: false, needSpare: false };
}

/** 1 手を出す。出せなければ undefined（§4） */
function simPlay(src: SimState, move: PlanMove, ctx: PlanCtx): SimState | undefined {
  if (move.kind === 'attack') return simAttack(src, move.key);
  const card = move.card;
  const role = roleOf(card);
  if (move.kind === 'drive' && src.field.length >= MAX_FIELD) return undefined;
  const s = cloneSim(src);
  const c = costOf(s, card);
  if (c.needSpare) {
    const spare = move.spare;
    if (!spare || !s.hand.includes(spare)) return undefined;
    s.hand = s.hand.filter(h => h !== spare);
    const sr = roleOf(spare);
    s.score -= sr ? (KEEP[sr] ?? 0.1) : 0.1;
  }
  if (c.useZone) {
    if (card.catalog.color === RED_COLOR) s.mitRed = false;
    else s.mitGreen = false;
  }
  if (c.cost > s.cp) return undefined;
  s.cp -= c.cost;
  s.hand = s.hand.filter(h => h !== card);
  s.score -= role ? (KEEP[role] ?? 0.1) : 0.1;
  const lv = Math.min(3, card.lv + s.handBonus);

  let me: SimMine;
  if (move.kind === 'evolve') {
    const base = s.field.find(u => u.key === move.base);
    if (!base) return undefined;
    me = newMine(s, card, lv);
    // 進化元の行動権を継ぎ、【行動制限】は持たない
    me.ready = base.ready || base.fresh;
    me.fresh = false;
    s.field = s.field.map(u => (u === base ? me : u));
    if (base.role === 'hitomi') s.hitomi--;
    if (base.role === 'demeter') s.demeter--;
    if (base.role === 'holmes') s.holmes--;
  } else {
    me = newMine(s, card, lv);
    s.field.push(me);
  }
  simEnter(s, me);

  // 自身の効果
  switch (role) {
    case 'hitomi':
      // 通常召喚：相手のトリガーゾーンにカードがあれば、即時破壊を警戒する。特殊召喚の経路が手札にあれば、なおさら待つ
      s.score -= ctx.oppTrigger * ctx.personality.hitomiCaution * (ctx.route ? 2 : 1);
      if (s.hitomi > 1) s.score -= 0.8;
      break;
    case 'demeter':
      if (s.demeter > 2) s.score -= 0.3;
      break;
    case 'dover':
      s.cp += 1;
      s.score += W.draw;
      break;
    case 'wiener':
      s.score += W.draw * 0.8;
      break;
    case 'lion':
      if (s.opp.length > 0) s.lionForced++;
      break;
    case 'knuckle': {
      // 選略：① デッキのヒトミを特殊召喚（ヒトミがいない時）／ ② 敵全体の基本 BP −［魔導士 × 1000］
      if (s.hitomi === 0 && s.hitomiDeck > 0 && s.field.length <= 4) simSummonHitomi(s);
      else if (s.opp.length > 0) {
        const mages = s.field.filter(u => u.role === 'knuckle' || u.role === 'hitomi').length;
        simReduceAll(s, mages * 1000);
      }
      break;
    }
    case 'valdriver':
      if (s.opp.length > 0) simReduceAll(s, 1000);
      if (s.field.length <= 4) simSummonHitomi(s);
      break;
    case 'holmes': {
      s.handBonus++;
      for (const u of s.field) {
        if (u !== me && s.field.includes(u)) simClock(s, u, 1, false);
      }
      if (s.field.includes(me)) simClock(s, me, 1, false);
      break;
    }
    case 'ares': {
      // ランダム 2 体に【防御禁止】（BP の高いブロッカーに当たったとみなす：期待値で 0.5 体ぶんずつ）
      const blockers = s.opp.filter(o => o.canBlock).sort((a, b) => b.bp - a.bp);
      const n = Math.min(2, s.opp.length);
      const p = s.opp.length > 0 ? n / s.opp.length : 0;
      if (p >= 1) for (const o of blockers) o.canBlock = false;
      else {
        const hit = blockers[0];
        if (hit && p >= 0.5) hit.canBlock = false;
      }
      s.score += n * W.noBlock;
      break;
    }
    case 'jeanne': {
      me.mod += ctx.lifeDamage * 1000;
      const amount = simBP(me, s);
      // 基本 BP を下げる効果なので、対象にできない相手（【秩序の盾】【加護】）だけを除く
      const o = pickDamage(s.opp.map(x => ({ ...x, untargetable: x.shielded })), amount);
      const target = s.opp.find(x => x.key === o?.key);
      if (target) {
        if (target.bp <= amount && !target.immortal) killOpp(s, target);
        else {
          target.bp -= amount;
          s.score += (amount / 1000) * W.chip;
        }
      }
      break;
    }
    default:
      break;
  }
  simAfterEnter(s, me);
  return s;
}

function driveMoves(s: SimState): PlanMove[] {
  const seen = new Set<string>();
  const moves: PlanMove[] = [];
  for (const c of [...s.hand].sort((a, b) => b.lv - a.lv)) {
    if (!(c instanceof Unit) || seen.has(c.catalog.name)) continue;
    seen.add(c.catalog.name);
    const cc = costOf(s, c);
    const spare = cc.needSpare ? pickSpare(s.hand, c, c.catalog.color) : undefined;
    if (c instanceof Evolve) {
      const base = simBase(s.field, c);
      if (base) moves.push({ kind: 'evolve', card: c, base, spare });
    } else moves.push({ kind: 'drive', card: c, spare });
  }
  return moves;
}

/** アタックの候補（行動権のあるユニット。同じ見た目のユニットは 1 つにまとめる） */
function attackMoves(s: SimState): PlanMove[] {
  const seen = new Set<string>();
  const moves: PlanMove[] = [];
  for (const u of s.field) {
    if (!u.ready) continue;
    const sig = `${u.role ?? '?'}:${u.lv}:${simBP(u, s)}:${u.oc ? 1 : 0}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    moves.push({ kind: 'attack', key: u.key });
  }
  return moves;
}

/** ホームズをアタックの後に出す手（アタック列の探索の中で試す） */
function holmesMoves(s: SimState): PlanMove[] {
  const h = [...s.hand].sort((a, b) => b.lv - a.lv).find(c => roleOf(c) === 'holmes');
  if (!h || s.field.length >= MAX_FIELD) return [];
  const cc = costOf(s, h);
  const spare = cc.needSpare ? pickSpare(s.hand, h, RED_COLOR) : undefined;
  return [{ kind: 'drive', card: h, spare }];
}

/** 終わった時の評価：ライフ・倒した相手・失ったユニット（score）・相手の次のターンの反撃・場の BP */
function simTerminal(s: SimState, start: SimState): number {
  let v = s.score;
  v += s.lifeDmg * W.life;
  if (s.oppLife <= 2 && start.oppLife > 2) v += W.lifeLow;
  if (s.oppLife <= 0) return v + 1000;
  // 反撃：アタック済みでも、Lv3（デメテルの【不屈】）と OC で行動権が戻ったユニットはブロッカーになる
  const blockers: BattleUnit[] = s.field
    .filter(u => !u.noBlock && (u.ready || u.fresh || (u.lv >= 3 && s.demeter > 0)))
    .map(u => ({ id: u.key, bp: simBP(u, s), value: u.value }));
  const attackers: BattleUnit[] = s.opp.filter(o => o.attacksNext).map(o => ({ id: o.key, bp: o.bp, value: o.value }));
  const r = simulateAttacks(attackers, blockers, s.myLife);
  v += r.score;
  if (r.hp <= 0) v -= 50;
  v += s.field.reduce((a, u) => a + (Math.max(simBP(u, s), 0) / 1000) * W.body, 0);
  return v;
}

function searchAttacks(
  s: SimState,
  start: SimState,
  depth: number
): { score: number; moves: PlanMove[]; end: SimState } {
  const none: PlanMove[] = [];
  let best = { score: simTerminal(s, start), moves: none, end: s };
  if (depth <= 0 || s.oppLife <= 0) return best;
  for (const m of [...attackMoves(s), ...holmesMoves(s)]) {
    const next = m.kind === 'attack' ? simAttack(s, m.key) : simPlay(s, m, PLAIN_CTX);
    if (!next) continue;
    const r = searchAttacks(next, start, depth - 1);
    if (r.score > best.score + 1e-9) best = { score: r.score, moves: [m, ...r.moves], end: r.end };
  }
  return best;
}

/** ホームズの探索用（ヒトミの警戒はホームズには関係しない） */
const PLAIN_CTX: PlanCtx = {
  lifeDamage: 0,
  oppTrigger: 0,
  personality: STRICT_HITOMI_PERSONALITY,
  insight: false,
  route: false,
};

function withInsight(s: SimState, ctx: PlanCtx, start: SimState, depth: number): { score: number; moves: PlanMove[]; key?: string } {
  const base = searchAttacks(s, start, depth);
  let best: { score: number; moves: PlanMove[]; key?: string } = base;
  if (!ctx.insight) return best;
  for (const u of s.field) {
    if (!u.fresh || u.ready || u.noAttack) continue;
    const t = cloneSim(s);
    const tu = t.field.find(x => x.key === u.key);
    if (!tu) continue;
    tu.ready = true;
    tu.fresh = false;
    const r = searchAttacks(t, start, depth);
    if (r.score - 0.3 > best.score) best = { score: r.score - 0.3, moves: r.moves, key: u.key };
  }
  return best;
}

function searchTurn(
  s: SimState,
  start: SimState,
  ctx: PlanCtx,
  depth: number,
  attackDepth: number
): { score: number; moves: PlanMove[] } {
  const atk = withInsight(s, ctx, start, attackDepth);
  let best: { score: number; moves: PlanMove[] } = { score: atk.score, moves: [] };
  if (depth <= 0) return best;
  for (const m of driveMoves(s)) {
    const next = simPlay(s, m, ctx);
    if (!next) continue;
    let r = searchTurn(next, start, ctx, depth - 1, attackDepth);
    // ホームズをアタックの前に出すのは、後に回せる時は少し割り引く（アタックの後に OC させる方が得なことが多い）
    if (m.kind !== 'attack' && roleOf(m.card) === 'holmes') r = { ...r, score: r.score - ctx.personality.holmesHold };
    if (r.score > best.score + 1e-9) best = { score: r.score, moves: [m, ...r.moves] };
  }
  return best;
}

export function buildState(me: Player, hand: Card[] = me.hand): SimState {
  const dc = countDeck(me);
  const demeter = liveCount(me, 'demeter');
  const isMit = (color: number): boolean => me.trigger.some(c => c.catalog.color === color && isUnitCard(c));
  return {
    cp: me.cp.current,
    hand: [...hand],
    handBonus: 0,
    field: units(me.field).map(u => mineFromUnit(u, demeter)),
    opp: units(me.opponent.field).map(oppFromUnit),
    oppLife: me.opponent.life.current,
    myLife: me.life.current,
    hitomi: liveCount(me, 'hitomi'),
    demeter,
    holmes: liveCount(me, 'holmes'),
    cakes: me.trigger.filter(c => roleOf(c) === 'cake').map(c => c.lv),
    breakers: me.trigger.filter(c => roleOf(c) === 'breaker').length,
    lineage: dc.evolveDeck > 0 ? me.trigger.filter(c => roleOf(c) === 'lineage').length : 0,
    mitRed: isMit(RED_COLOR),
    mitGreen: isMit(GREEN_COLOR),
    hitomiDeck: dc.hitomiDeck,
    lionForced: 0,
    score: 0,
    lifeDmg: 0,
    nextKey: 0,
  };
}

export interface TurnPlan {
  score: number;
  /** 出す手（drive / evolve）。空ならアタック列へ */
  moves: PlanMove[];
}

/**
 * このターンの展開を探索する（§4）。手札のユニットを出す順番（最大 depth 手）と、その後のアタック列（attackDepth 手）を合わせて比べる。
 */
export function planTurn(
  me: Player,
  personality: HitomiPersonality,
  opts: { depth?: number; attackDepth?: number; insight?: boolean; hand?: Card[] } = {}
): TurnPlan {
  const start = buildState(me, opts.hand);
  const ctx: PlanCtx = {
    lifeDamage: Math.max(me.life.max - me.life.current, 0),
    oppTrigger: me.opponent.trigger.length,
    personality,
    insight: opts.insight ?? false,
    route: start.hitomiDeck > 0 && start.hand.some(c => roleOf(c) === 'knuckle' || roleOf(c) === 'valdriver'),
  };
  const r = searchTurn(start, start, ctx, opts.depth ?? 3, opts.attackDepth ?? 3);
  return { score: r.score, moves: r.moves };
}

export interface AttackPlan {
  score: number;
  /** 「アタックしない」の評価 */
  stay: number;
  moves: PlanMove[];
}

/** アタック列の探索（§5）。overrides で盤面の仮定（ケーキを 1 枚足す等）を入れられる */
export function planAttacks(me: Player, depth = 6, tweak?: (s: SimState) => void): AttackPlan {
  const start = buildState(me);
  if (tweak) tweak(start);
  const r = searchAttacks(start, start, depth);
  return { score: r.score, stay: simTerminal(start, start), moves: r.moves };
}

// ---------------- エージェント ----------------

export class HitomiRoutineAgent implements Agent {
  readonly name = 'routine-hitomi';
  readonly record = false;
  readonly stats: HitomiRoutineStats = emptyHitomiStats();
  private readonly personality: HitomiPersonality;
  private lastGame = '';
  private turnKey = '';
  /** このターンにアタックしたユニット（2 回目以降は再アタック） */
  private attacked = new Set<string>();
  /** アタックを宣言した時のレベル（ヒトミのアタック・クロックの前か後かを見分ける） */
  private declaredLv = new Map<string, number>();
  /** インサイトストライフで【スピードムーブ】を与えるユニット */
  private insightTarget = '';

  constructor(
    personality: HitomiPersonality = STRICT_HITOMI_PERSONALITY,
    private readonly rng: () => number = Math.random
  ) {
    this.personality = personality;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.gameId !== this.lastGame) {
      this.lastGame = req.gameId;
      this.stats.games++;
      this.turnKey = '';
    }
    const key = `${req.gameId}:${req.core.round}:${req.core.turn}`;
    if (key !== this.turnKey) {
      this.turnKey = key;
      this.attacked = new Set();
      this.declaredLv = new Map();
      this.insightTarget = '';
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
      case 'option':
        return this.pickOption(req, me);
      default:
        return this.fallback(req);
    }
  }

  // ---------------- マリガン（§8） ----------------

  private mulligan(req: DecisionRequest, me: Player): number {
    const keep = req.specs.findIndex(s => s.kind === 'mulliganKeep');
    const retry = req.specs.findIndex(s => s.kind === 'mulliganRetry');
    if (retry < 0) return keep;
    const has = (...rs: Role[]): boolean => me.hand.some(c => {
      const r = roleOf(c);
      return r !== undefined && rs.includes(r);
    });
    const parts = [has('bush'), has('demeter'), has('hitomi', 'knuckle')].filter(Boolean).length;
    return parts >= 2 ? keep : retry;
  }

  // ---------------- メインフェイズ（§3） ----------------

  private main(req: DecisionRequest, me: Player): number {
    const { specs } = req;
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);
    const dc = countDeck(me);

    // ① リーサル：ブロッカーがおらず、アタッカー数がライフ以上
    if (lethalNow(me)) {
      const i = find(s => s.kind === 'attack');
      if (i >= 0) return this.markAttack(specs[i]?.card, i);
    }

    // ② ソウルエクスキューション：戦闘で倒せない相手（【不滅】等）への回答
    const soul = this.soulStep(req, me);
    if (soul >= 0) return soul;

    // ③ オーバーライド（ヒトミ・デメテルは重ねない）
    const ov = this.overrideStep(req, me);
    if (ov >= 0) {
      this.stats.override++;
      return ov;
    }

    // ④ 出す（その後のアタック列まで見て）
    const insightIdx = find(s => s.kind === 'joker' && s.card?.catalog.id === HITOMI.insight);
    const plan = planTurn(me, this.personality, { insight: insightIdx >= 0 });
    const move = plan.moves[0];
    if (move && move.kind !== 'attack') {
      const t = this.prepareTrigger(req, me, dc, move);
      if (t >= 0) return t;
      const i = this.planIndex(specs, move);
      if (i >= 0) {
        this.countDrive(me, move.card, false);
        return i;
      }
    }

    // ⑤ インサイトストライフ：このターンに出したユニットにアタックさせる
    if (insightIdx >= 0) {
      const target = this.insightPick(me);
      if (target) {
        this.insightTarget = target;
        this.stats.insight++;
        return insightIdx;
      }
    }

    // ⑥ アタックの前にトリガーゾーンを準備（ワンダーケーキ・武器破壊）
    const pre = this.prepareAttack(req, me);
    if (pre >= 0) return pre;

    // ⑦ アタック列（ホームズを後に出す手も含む）
    const ap = planAttacks(me, 6);
    const first = ap.moves[0];
    const go = ap.score > ap.stay + 1e-9 || (first !== undefined && ap.score > ap.stay - 0.5 && this.rng() < this.personality.riskyAttack);
    if (first && go) {
      if (first.kind === 'attack') {
        const i = find(s => s.kind === 'attack' && s.card?.id === first.key);
        if (i >= 0) return this.markAttack(specs[i]?.card, i);
      } else {
        const t = this.prepareTrigger(req, me, dc, first);
        if (t >= 0) return t;
        const i = this.planIndex(specs, first);
        if (i >= 0) {
          this.countDrive(me, first.card, this.attacked.size > 0);
          return i;
        }
      }
    }

    // ⑧ ヴァルドライバーの起動（アタックを終えたユニットを手札に戻して出し直す）
    const boot = this.bootStep(req, me);
    if (boot >= 0) return boot;

    // ⑨ 次のターンに備えてセット
    const t = this.prepareTrigger(req, me, dc, undefined);
    if (t >= 0) return t;

    return find(s => s.kind === 'turnEnd');
  }

  private markAttack(card: Card | undefined, i: number): number {
    if (card instanceof Unit) {
      this.stats.attacks++;
      if (this.attacked.has(card.id)) this.stats.reattacks++;
      this.attacked.add(card.id);
      this.declaredLv.set(card.id, card.lv);
    }
    return i;
  }

  private countDrive(me: Player, card: Card, afterAttack: boolean): void {
    const r = roleOf(card);
    if (r === 'hitomi') this.stats.hitomiHard++;
    if (r === 'demeter') this.stats.demeter++;
    if (r === 'ares') this.stats.ares++;
    if (r === 'jeanne') this.stats.jeanne++;
    if (r === 'holmes') {
      this.stats.holmes++;
      if (afterAttack) this.stats.holmesAfter++;
    }
    if ((r === 'knuckle' || r === 'valdriver') && liveCount(me, 'hitomi') === 0 && countDeck(me).hitomiDeck > 0) {
      this.stats.hitomiSpecial++;
    }
  }

  /** 探索の 1 手目に当たる候補 */
  private planIndex(specs: CandidateSpec[], move: PlanMove): number {
    if (move.kind === 'attack') return specs.findIndex(s => s.kind === 'attack' && s.card?.id === move.key);
    if (move.kind === 'drive') {
      const exact = specs.findIndex(s => s.kind === 'drive' && s.card?.id === move.card.id);
      if (exact >= 0) return exact;
      return specs.findIndex(s => s.kind === 'drive' && s.card?.catalog.name === move.card.catalog.name);
    }
    let best = -1;
    let bestScore = -Infinity;
    specs.forEach((s, i) => {
      if (s.kind !== 'evolve' || s.card?.catalog.name !== move.card.catalog.name || !(s.card2 instanceof Unit)) return;
      const base = s.card2;
      const sc =
        (base.id === move.base ? 100 : 0) +
        baseScore(roleOf(base), base instanceof Evolve, canAttackNow(base) || base.hasKeyword('行動制限'));
      if (sc >= 0 && sc > bestScore) {
        bestScore = sc;
        best = i;
      }
    });
    return best;
  }

  // ---------------- オーバーライド ----------------

  /**
   * ヒトミ・デメテルは重ねない（真っ先に除去されるので、手札を補充用に取っておく）。
   * ブッシュファイターは Lv1 のままの方が連続アタックになる（Lv2 でアタックすると OC が行動権につながらない）ので重ねない。
   * それ以外は、3 枚目か、重ねてもこのターンの展開の評価が下がらない時に重ねる（1 枚引ける）
   */
  private overrideStep(req: DecisionRequest, me: Player): number {
    const allow: Role[] = ['dover', 'wiener', 'lion', 'knuckle', 'valdriver', 'ares', 'jeanne', 'holmes', 'cake', 'lineage', 'breaker', 'endless'];
    let plan: TurnPlan | undefined;
    for (let i = 0; i < req.specs.length; i++) {
      const s = req.specs[i];
      if (!s || s.kind !== 'override' || !s.card) continue;
      const r = roleOf(s.card);
      if (!r || !allow.includes(r)) continue;
      const same = me.hand.filter(c => roleOf(c) === r).length;
      if (same >= 3 || me.hand.length >= MAX_HAND) return i;
      if (!(s.card instanceof Unit)) {
        // トリガー・インターセプトは手札にあるだけでは使わないので、空きが少ない時は重ねて引く
        if (me.trigger.length >= MAX_TRIGGER - 1) return i;
        continue;
      }
      plan ??= planTurn(me, this.personality, { depth: 2, attackDepth: 2 });
      const target = s.card2;
      const without = planTurn(me, this.personality, {
        depth: 2,
        attackDepth: 2,
        hand: me.hand.filter(c => c.id !== target?.id),
      });
      if (without.score >= plan.score - 0.05) return i;
    }
    return -1;
  }

  // ---------------- ジョーカー ----------------

  /**
   * ソウルエクスキューション（ランダム 2 体に【沈黙】）：戦闘や効果で倒せない相手（【不滅】【秩序の盾】【加護】、ジャンヌ等）がいて、
   * 2 体以下か、半分以上がそういう相手の時
   */
  private soulStep(req: DecisionRequest, me: Player): number {
    const i = req.specs.findIndex(s => s.kind === 'joker' && s.card?.catalog.id === HITOMI.soul);
    if (i < 0) return -1;
    const opp = units(me.opponent.field);
    const problem = (u: Unit): boolean =>
      !u.hasKeyword('沈黙') &&
      (u.hasKeyword('不滅') ||
        u.hasKeyword('王の治癒力') ||
        (u.hasKeyword('秩序の盾') && u.currentBP >= 7000) ||
        u.catalog.ability.includes('効果によるダメージを受けず'));
    const n = opp.filter(problem).length;
    if (n === 0) return -1;
    if (opp.length <= 2 || n * 2 >= opp.length) {
      this.stats.soul++;
      return i;
    }
    return -1;
  }

  /** インサイトストライフの対象：このターンに出したユニットのうち、アタックさせると評価が一番上がるもの */
  private insightPick(me: Player): string | undefined {
    const fresh = units(me.field).filter(u => u.hasKeyword('行動制限') && !u.hasKeyword('攻撃禁止'));
    if (fresh.length === 0) return undefined;
    const base = planAttacks(me, 5);
    let best: string | undefined;
    let bestScore = Math.max(base.score, base.stay) + 0.5;
    for (const u of fresh) {
      const r = planAttacks(me, 5, s => {
        const t = s.field.find(x => x.key === u.id);
        if (t) {
          t.ready = true;
          t.fresh = false;
        }
      });
      if (r.score > bestScore) {
        bestScore = r.score;
        best = u.id;
      }
    }
    return best;
  }

  // ---------------- トリガーゾーン ----------------

  /** これから出すカード（next）の前に置くもの。next が無い時は、次のターンに備えて置く */
  private prepareTrigger(req: DecisionRequest, me: Player, dc: DeckCount, next: PlanMove | undefined): number {
    if (me.trigger.length >= MAX_TRIGGER) return -1;
    const setOf = (r: Role): number => req.specs.findIndex(s => s.kind === 'triggerSet' && roleOf(s.card) === r);
    const inZone = (r: Role): number => me.trigger.filter(c => roleOf(c) === r).length;
    if (next && next.kind !== 'attack') {
      const card = next.card;
      // 進化の系譜：ユニットを出す前に（進化ユニットを引いて Lv+1）
      if (dc.evolveDeck > 0 && inZone('lineage') === 0 && me.hand.length < MAX_HAND) {
        const i = setOf('lineage');
        if (i >= 0) return i;
      }
      // 終わらない戦い：出した時に、要らないユニットと相手の倒したいユニットに強制防御
      if (inZone('endless') === 0 && me.trigger.length < MAX_TRIGGER - 1 && units(me.opponent.field).length > 0) {
        const i = setOf('endless');
        if (i >= 0) return i;
      }
      // 軽減：1CP 足りない時
      const zone = me.trigger.some(c => c.catalog.color === card.catalog.color && isUnitCard(c));
      if (!zone && card.catalog.cost > me.cp.current && card.catalog.cost - 1 <= me.cp.current) {
        const spare = next.spare ?? pickSpare(me.hand, card, card.catalog.color);
        if (spare) {
          const i = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === spare.id);
          if (i >= 0) return i;
        }
      }
      return -1;
    }
    // 次のターンの準備：武器破壊・終わらない戦い・進化の系譜・ワンダーケーキ（PA が通りそうな時）・軽減
    const keepSlot = me.trigger.length >= MAX_TRIGGER - 1;
    if (keepSlot) return -1;
    for (const r of ['breaker', 'endless'] as const) {
      if (inZone(r) === 0) {
        const i = setOf(r);
        if (i >= 0) return i;
      }
    }
    if (dc.evolveDeck > 0 && inZone('lineage') === 0) {
      const i = setOf('lineage');
      if (i >= 0) return i;
    }
    // 手札があふれそうなら、要らないユニットを軽減として置く
    if (me.hand.length > MAX_HAND - req.core.room.rule.system.draw.top) {
      for (const color of [GREEN_COLOR, RED_COLOR]) {
        if (me.trigger.some(c => c.catalog.color === color && isUnitCard(c))) continue;
        const spare = pickSpare(me.hand, undefined, color);
        if (!spare) continue;
        const i = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === spare.id);
        if (i >= 0) return i;
      }
    }
    return -1;
  }

  /**
   * アタックの前の準備：ワンダーケーキは、PA の時点で Lv2 以上になるユニットがいて、アタック列の評価が上がる時にセットする。
   * 武器破壊は戦闘の前に置いておく
   */
  private prepareAttack(req: DecisionRequest, me: Player): number {
    if (me.trigger.length >= MAX_TRIGGER) return -1;
    if (!units(me.field).some(canAttackNow)) return -1;
    const cake = [...me.hand].filter(c => roleOf(c) === 'cake').sort((a, b) => b.lv - a.lv)[0];
    if (cake) {
      const base = planAttacks(me, 5);
      const withCake = planAttacks(me, 5, s => {
        s.cakes.push(cake.lv);
      });
      if (withCake.score + this.personality.cakeBias > Math.max(base.score, base.stay) + 0.2) {
        const i = req.specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === cake.id);
        if (i >= 0) {
          this.stats.cakeSet++;
          return i;
        }
      }
    }
    if (!me.trigger.some(c => roleOf(c) === 'breaker') && units(me.opponent.field).some(u => u.active)) {
      const i = req.specs.findIndex(s => s.kind === 'triggerSet' && roleOf(s.card) === 'breaker');
      if (i >= 0) return i;
    }
    return -1;
  }

  // ---------------- ヴァルドライバーの起動（§7） ----------------

  /**
   * 自分のユニットを手札に戻して CP+1。戻すのは、アタックを終えたドーバー（もう一度引く）・ライオン（強制防御を出し直す）・
   * ウィンナー（もう一度サーチ）・なっくる（ヒトミがいなくてデッキにいれば、出し直して特殊召喚）
   */
  private bootStep(req: DecisionRequest, me: Player): number {
    const i = req.specs.findIndex(s => s.kind === 'boot' && roleOf(s.card) === 'valdriver');
    if (i < 0) return -1;
    return this.bootTarget(me) ? i : -1;
  }

  private bootTarget(me: Player): Unit | undefined {
    if (me.hand.length >= MAX_HAND) return undefined;
    const dc = countDeck(me);
    const score = (u: Unit): number => {
      if (u.active && !u.hasKeyword('行動制限')) return -1;
      switch (roleOf(u)) {
        case 'knuckle':
          return liveCount(me, 'hitomi') === 0 && dc.hitomiDeck > 0 ? 5 : -1;
        case 'dover':
          return 4;
        case 'lion':
          return 3;
        case 'wiener':
          return 2;
        default:
          return -1;
      }
    };
    return units(me.field)
      .filter(u => roleOf(u) !== 'valdriver' && score(u) >= 0)
      .sort((a, b) => score(b) - score(a))[0];
  }

  // ---------------- インターセプト（§7） ----------------

  private intercept(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const pick = (r: Role): number => req.specs.findIndex(s => s.kind === 'pick' && roleOf(s.card) === r);
    const myTurn = req.core.getTurnPlayer().id === me.id;
    const event = req.prompt.event ?? (myTurn ? 'drive' : undefined);

    if (event === 'drive' && myTurn) {
      const i = pick('endless');
      if (i >= 0 && this.endlessWorth(me)) {
        this.stats.endless++;
        return i;
      }
    }
    if (event === 'battle') {
      const i = pick('breaker');
      if (i >= 0 && this.breakerWorth(req.core, me)) {
        this.stats.breaker++;
        return i;
      }
    }
    return pass >= 0 ? pass : 0;
  }

  /** 終わらない戦い：要らない自分のユニットがいて、相手に倒せる（強制防御で戦わせたい）ユニットがいる */
  private endlessWorth(me: Player): boolean {
    if (!this.endlessOwn(me)) return false;
    const target = this.forcedTarget(me);
    return target !== undefined && target.active;
  }

  private endlessOwn(me: Player): Unit | undefined {
    const score = (u: Unit): number => {
      switch (roleOf(u)) {
        case 'wiener':
          return 5;
        case 'dover':
          return 4;
        case 'lion':
          return 3;
        case 'bush':
          return 1;
        default:
          return -1;
      }
    };
    return units(me.field)
      .filter(u => score(u) >= 0)
      .sort((a, b) => score(b) - score(a) || a.currentBP - b.currentBP)[0];
  }

  /** 武器破壊：自分のユニットの戦闘が負けか相打ちで、相手の BP を 1/2 にすれば勝てる */
  private breakerWorth(core: Core, me: Player): boolean {
    const st = [...activeStacks(core)].reverse().find(s => s.type === 'battle');
    if (!st || !(st.source instanceof Unit) || !(st.target instanceof Unit)) return false;
    const mine = st.source.owner.id === me.id ? st.source : st.target;
    const theirs = st.source.owner.id === me.id ? st.target : st.source;
    return mine.currentBP <= theirs.currentBP && theirs.currentBP / 2 < mine.currentBP;
  }

  // ---------------- 効果の選択 ----------------

  /** 選略：なっくる（ヒトミがいなくてデッキにいれば ① 特殊召喚、それ以外は ② BP 減少） */
  private pickOption(req: DecisionRequest, me: Player): number {
    const opts = req.specs.flatMap((s, i) => (s.kind === 'pick' ? [{ i, opt: s.optionIndex ?? i }] : []));
    const at = (opt: number): number => opts.find(o => o.opt === opt)?.i ?? opts[0]?.i ?? 0;
    const src = req.prompt.source ?? units(me.field).at(-1);
    if (roleOf(src) === 'knuckle') {
      const summon = liveCount(me, 'hitomi') === 0 && countDeck(me).hitomiDeck > 0 && me.field.length <= 4;
      if (summon) return at(0);
      return units(me.opponent.field).length > 0 ? at(1) : at(0);
    }
    return opts[Math.floor(this.rng() * opts.length)]?.i ?? 0;
  }

  /**
   * 強制防御を与える相手：倒せる中で一番価値が高く、ブロックできる相手。
   * attacker がいればそのアタッカー（アタック・クロックの後の BP）、いなければ一番強いアタッカーで見る
   */
  private forcedTarget(me: Player, attacker?: Unit, cands: Unit[] = units(me.opponent.field)): Unit | undefined {
    const demeter = liveCount(me, 'demeter');
    const hitomi = liveCount(me, 'hitomi') > 0;
    const projected = (u: Unit): number => {
      const m = mineFromUnit(u, demeter);
      const declared = this.declaredLv.get(u.id);
      // ヒトミのアタック・クロックがまだなら、1 上がった後の BP で見る
      const clockPending = hitomi && m.lv < 3 && (declared === undefined || declared === u.lv);
      if (clockPending) m.lv++;
      return simBP(m, { demeter });
    };
    const bp = attacker
      ? projected(attacker)
      : Math.max(0, ...units(me.field).filter(u => canAttackNow(u) || u === attacker).map(projected));
    const breaker = me.trigger.some(c => roleOf(c) === 'breaker');
    const opp = cands.map(u => ({ u, bp: u.currentBP, value: killValue({ cost: u.catalog.cost, lv: u.lv }), canBlock: u.active && !u.hasKeyword('防御禁止') }));
    return pickForced(opp, bp, breaker)?.u;
  }

  private pickUnit(req: DecisionRequest, me: Player): number {
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    if (cands.length === 0) return this.fallback(req);
    const source = req.prompt.source;
    const r = roleOf(source);
    const mine = cands.filter(c => c.u.owner.id === me.id);
    const theirs = cands.filter(c => c.u.owner.id !== me.id);
    const indexOf = (u: Unit | undefined): number => cands.find(c => c.u.id === u?.id)?.i ?? cands[0]?.i ?? 0;
    const ownSource = source?.owner.id === me.id;

    if (theirs.length > 0 && mine.length === 0) {
      const targets = theirs.map(c => c.u);
      if (ownSource || source === undefined) {
        if (r === 'bush' && source instanceof Unit) return indexOf(this.forcedTarget(me, source, targets));
        if (r === 'lion' || r === 'endless') return indexOf(this.forcedTarget(me, undefined, targets));
        const dmg = r === 'hitomi' ? 4000 : r === 'holmes' ? 3000 : r === 'ares' ? 5000 : undefined;
        if (dmg !== undefined) return indexOf(this.damageTarget(targets, dmg));
        if (r === 'jeanne' && source instanceof Unit) return indexOf(this.damageTarget(targets, source.currentBP));
        return indexOf([...targets].sort((a, b) => b.currentBP - a.currentBP)[0]);
      }
      return indexOf([...targets].sort((a, b) => a.currentBP - b.currentBP)[0]);
    }
    if (mine.length > 0 && theirs.length === 0) {
      const own = mine.map(c => c.u);
      if (ownSource || source === undefined) {
        if (r === 'insight') {
          const t = own.find(u => u.id === this.insightTarget);
          return indexOf(t ?? own.find(u => u.hasKeyword('行動制限')) ?? own[0]);
        }
        if (r === 'valdriver') {
          const t = this.bootTarget(me);
          if (t) this.stats.boot++;
          return indexOf(t ?? [...own].sort((a, b) => a.catalog.cost - b.catalog.cost)[0]);
        }
        if (r === 'endless') {
          return indexOf(this.endlessOwn(me) ?? [...own].sort((a, b) => a.currentBP - b.currentBP)[0]);
        }
        return indexOf([...own].sort((a, b) => b.currentBP - a.currentBP)[0]);
      }
      // 相手の効果で自分のユニットを選ばされる：失って困らないもの（ヒトミ・デメテル・ホームズは最後）
      const keep = (u: Unit): number => {
        const role = roleOf(u);
        return role === 'hitomi' ? 30 : role === 'demeter' ? 20 : role === 'holmes' || role === 'ares' ? 10 : 0;
      };
      return indexOf([...own].sort((a, b) => keep(a) - keep(b) || a.catalog.cost - b.catalog.cost)[0]);
    }
    return cands[0]?.i ?? 0;
  }

  /** 効果ダメージの当て先：倒せる中で価値の高いもの（ブロッカー優先）、倒せなければブロックできる中で BP の高いもの */
  private damageTarget(targets: Unit[], dmg: number): Unit | undefined {
    const opp = targets.map(u => ({ ...oppFromUnit(u), u }));
    return pickDamage(opp, dmg)?.u ?? targets[0];
  }
}
