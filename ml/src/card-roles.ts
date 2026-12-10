/**
 * カードの役割（デッキに依らない）。汎用ルーチン（routine-generic.ts）が使う。
 *
 * 専用ルーチンはカード名ごとの役割表（ROLE_BY_NAME など）を手で書いているが、汎用ルーチンは
 * カードテキストの構造化効果（card-features.ts の cardTextFeatures：LLM の出力、なければ規則のパーサ）から役割を読む。
 * 読み違いはあり得る（LLM の効果の種類の一致率は約 88%）ので、役割は「どの段で優先するか」の目安にだけ使い、
 * 対象の選び方はエンジンの状態（BP・キーワード）で判断する。
 */
import type { Card } from '@/package/core/class/card';
import { cardTextFeatures } from './card-features';
import type { AbilityFeatures, EffectKind, Timing } from './card-text';

/** 相手のユニットを場から除く・弱らせる効果 */
const REMOVAL: ReadonlySet<EffectKind> = new Set<EffectKind>(['destroy', 'bounce', 'banish', 'exile', 'damage', 'bpDown', 'deckReturn']);
/** 相手の出来事で働く効果のうち、出来事の主（出てきた・アタックしたユニット）を除くもの（バウンス・BP の増減は自分のカードに働くことが多いので除く） */
const EVENT_REMOVAL: ReadonlySet<EffectKind> = new Set<EffectKind>(['destroy', 'banish', 'exile', 'damage', 'deckReturn']);
/** 相手のユニットの動きを止める効果（除去より弱い） */
const DISABLE: ReadonlySet<EffectKind> = new Set<EffectKind>(['actionConsume', 'cantBlockOrAttack', 'levelDown', 'keywordRemove']);
/** 自分の手札・手数が増える効果 */
const CARD_GAIN: ReadonlySet<EffectKind> = new Set<EffectKind>(['draw', 'search', 'recycle', 'create']);
/** 自分のユニットを強くする効果 */
const BUFF: ReadonlySet<EffectKind> = new Set<EffectKind>(['bpUp', 'levelUp', 'keywordGrant', 'actionRecover']);

export interface CardRole {
  /** 相手のユニットを除去する（ダメージ・破壊・バウンス・BP 減少など） */
  removal: boolean;
  /** 除去の量（ダメージ・BP 減少の最大。破壊などは Infinity） */
  removalAmount: number;
  /** 除去が相手全体（every）に効く */
  sweep: boolean;
  /** 相手の行動権を奪う・アタックやブロックを禁じるなど */
  disable: boolean;
  /** 手札が増える枚数の目安 */
  draws: number;
  /** 自分のユニットを強くする */
  buff: boolean;
  /** 強化の量（BP） */
  buffAmount: number;
  /** 相手のライフを削る */
  burn: boolean;
  /** 自分のライフを回復する */
  lifeGain: boolean;
  /** 持ち主にとって不利な効果（代償など）を含む */
  cost: boolean;
  /** 出た時に自分のユニットも含めて場を流す（断罪のメフィストなど。不利な効果として読まれたもの） */
  wipe: boolean;
  /** 自分が受けるライフダメージ */
  selfLifeDamage: number;
  /** 代償として自分のユニットを場から離す（自分のユニットを選んで手札に戻す・破壊する等） */
  ownLoss: boolean;
  /**
   * 除去が「相手のユニットが出た・アタックした時に、そのユニットを」対象にする（デストラクションスピアなど）。
   * 構造化効果では対象の側（side）が own と読まれることがあるので、出来事の主語（subject: enemy）で判断する
   */
  removalOnEvent: boolean;
  /** 自分の CP を増やす量（追い風など） */
  cpGain: number;
  /** 自分のユニットに与えるキーワード（【スピードムーブ】など） */
  grants: ReadonlySet<string>;
  /** 効果のタイミング（どれか 1 つでも） */
  timings: ReadonlySet<Timing>;
  /** 構造化効果があるか（テキストなし・読めなかったカードは false） */
  known: boolean;
}

const roleCache = new Map<string, CardRole>();

const towardOpp = (a: AbilityFeatures): boolean => a.side === 'opp' || a.side === 'all';
const towardMe = (a: AbilityFeatures): boolean => a.side === 'own' || a.side === 'self' || a.side === 'all';

function buildRole(abilities: readonly AbilityFeatures[]): CardRole {
  const role: CardRole = {
    removal: false,
    removalAmount: 0,
    sweep: false,
    disable: false,
    draws: 0,
    buff: false,
    buffAmount: 0,
    burn: false,
    lifeGain: false,
    cost: false,
    wipe: false,
    selfLifeDamage: 0,
    ownLoss: false,
    cpGain: 0,
    removalOnEvent: false,
    grants: new Set(abilities.flatMap(a => (a.side === 'own' || a.side === 'self') && a.effects.includes('keywordGrant') ? a.keywords : [])),
    timings: new Set(abilities.flatMap(a => a.timings)),
    known: abilities.length > 0,
  };
  for (const a of abilities) {
    // 不利な効果（代償・ウィルスの妨害）は役割に数えない
    const useful = a.effects.filter(e => !a.negative.includes(e));
    if (a.negative.length > 0) role.cost = true;
    if (a.side === 'all' && a.negative.some(e => REMOVAL.has(e) && e !== 'damage' && e !== 'bpDown')) role.wipe = true;
    if (a.side === 'own' && a.negative.some(e => REMOVAL.has(e) && e !== 'damage' && e !== 'bpDown')) role.ownLoss = true;
    if (a.negative.includes('lifeDamageSelf')) role.selfLifeDamage += Math.max(a.amount, 1);
    // 相手のユニットの出来事（召喚・アタックなど）で働き、不利な効果としてでなく除去を含む：そのユニットを除去する
    const onEnemyEvent =
      a.subject === 'enemy' &&
      !towardOpp(a) &&
      (a.timings.includes('drive') || a.timings.includes('attack')) &&
      useful.some(e => EVENT_REMOVAL.has(e));
    if (onEnemyEvent) role.removalOnEvent = true;
    if ((towardOpp(a) || onEnemyEvent) && useful.some(e => REMOVAL.has(e))) {
      role.removal = true;
      const amount = useful.some(e => e === 'damage' || e === 'bpDown') && a.amount > 0 ? a.amount : Infinity;
      role.removalAmount = Math.max(role.removalAmount, amount);
      if (a.selection === 'every') role.sweep = true;
    }
    if (towardOpp(a) && useful.some(e => DISABLE.has(e))) role.disable = true;
    if (useful.some(e => CARD_GAIN.has(e))) role.draws += Math.max(a.count, 1);
    if (towardMe(a) && useful.some(e => BUFF.has(e))) {
      role.buff = true;
      if (useful.includes('bpUp')) role.buffAmount = Math.max(role.buffAmount, a.amount);
    }
    if (towardMe(a) && useful.includes('cpUp')) role.cpGain = Math.max(role.cpGain, a.amount);
    if (useful.includes('lifeDamageOpp')) role.burn = true;
    if (useful.includes('lifeGain')) role.lifeGain = true;
  }
  return role;
}

/** カードの役割（カタログ ID ごとにキャッシュ） */
export function roleOf(c: Card): CardRole {
  const id = c.catalog.id;
  let r = roleCache.get(id);
  if (!r) {
    r = buildRole(cardTextFeatures(id).abilities);
    roleCache.set(id, r);
  }
  return r;
}

const bootRoleCache = new Map<string, CardRole>();

/**
 * 起動能力だけの役割。カード全体の役割には他の能力（出た時の代償など）が混ざるので、
 * 起動を使うか・起動の対象をどう選ぶかはこちらで判断する。起動能力が読めなければカード全体の役割
 */
export function bootRoleOf(c: Card): CardRole {
  const id = c.catalog.id;
  let r = bootRoleCache.get(id);
  if (!r) {
    const boots = cardTextFeatures(id).abilities.filter(a => a.timings.includes('boot') || a.abilityClass === 'boot');
    r = boots.length > 0 ? buildRole(boots) : roleOf(c);
    bootRoleCache.set(id, r);
  }
  return r;
}

/** 役割がそのタイミングで働くか */
export const actsOn = (r: CardRole, ...ts: Timing[]): boolean => ts.some(t => r.timings.has(t));
