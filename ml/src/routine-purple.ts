/**
 * 紫のデッキ（純紫 purple / 進化紫 purple-evo）の playbook。考え方は ml/docs/deck-routines.md §純紫・§進化紫。
 *
 * - 紫ゲージは 3 本を基準に貯める（ナイトガーデン・プレリュード・死んでくれる？・オベロン・イシスが 3 本を要求）。
 *   3 本に届かない時はジャック・オー・ランタンの起動で稼ぐ
 * - ゲージを要求するユニット（イシス・オベロン・ルシファー・エリス・ヘカトンケイル・絶望・シュネーヴィッツェン・妲己）は、
 *   効果が働く時だけ出す（ほかに出せるユニットが無ければ出してよい）
 * - トリガーゾーンのインターセプトは、ゲージを消費しないもの（ナイトガーデン → プレリュード → 死んでくれる？）を先に
 * - 蘭翔鳳集の舞（純紫）: 相手が 2 体以上なら妲己を出し、起動で自壊させて全体ダメージ。相手の場が空ならルシファー
 * - 進化紫: シャーロッテ ② でジョーカーゲージを貯め、明天凶殺で相手の手札を壊す
 */
import { Unit } from '@/package/core/class/card';
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { DeckRoutineAgent, MULLIGAN_PATIENCE, hasId, isFirst, options, picks, sourceId, turnKey, type PlayContext, type Playbook } from './routine-deck';
import { MAX_TRIGGER, effectiveDamage, ignoresDamage, canAttackNow, canBlock, idOf, isUnitCard, realUnits, units } from './routine-common';

export const PURPLE = {
  nyazard: '2-0-025',
  chloe: '2-0-033',
  azazel: '2-0-040',
  lucifer: '2-0-044',
  isis: '2-1-026',
  lantern: '2-2-030',
  oberon: '2-2-031',
  hakai: '2-3-022',
  dakki: '2-3-026',
  schnee: '2-3-135',
  seal: '2-0-066',
  prelude: '2-0-145',
  garden: '2-0-148',
  die: 'PR-198',
  mastema: '2-0-041',
  eris: '2-0-132',
  hecaton: '2-0-333',
  nephthys: '2-1-125',
  charlotte: '2-1-126',
  purson: '2-2-126',
  despair: '2-3-134',
};

const gauge = (me: Player): number => me.purple ?? 0;
const worth = (u: Unit): number => 1 + u.catalog.cost * 0.25 + (u.lv - 1) * 0.5;
const opp = (me: Player): Unit[] => realUnits(me.opponent.field);

/** ゲージを要求するユニットを、今出して効果が働くか */
export function worksNow(me: Player, card: Card): boolean {
  const g = gauge(me);
  const theirs = opp(me);
  switch (idOf(card)) {
    case PURPLE.isis:
      return g >= 3 && me.field.length <= 4 && theirs.some(u => u.catalog.cost <= 2);
    case PURPLE.oberon:
      return g >= 3 && theirs.length > 0;
    case PURPLE.lucifer:
      return g >= 4 || theirs.length === 0;
    case PURPLE.schnee:
      return g > 0 && theirs.some(u => u.catalog.cost <= g);
    case PURPLE.dakki:
      return g >= 4 || (g >= 2 && theirs.length > 0);
    case PURPLE.eris:
      return g >= 4 && theirs.length >= 2;
    case PURPLE.hecaton:
      return g >= 4 && theirs.some(u => u.currentBP >= 6000);
    case PURPLE.despair:
      return g >= 3;
    case PURPLE.purson:
      return me.trigger.length >= 2 || canRefillWithPurson(me);
    default:
      return true;
  }
}

/** 紫のユニット（ルシファーが【スピードムーブ】を与える） */
const isPurple = (u: Card): boolean => u.catalog.color === 5;
/** ルシファーを出した時にこのターン殴れる数（場の紫で行動権のあるもの＋ルシファー自身） */
const lucAttackers = (me: Player): number => units(me.field).filter(u => isPurple(u) && u.active && !u.hasKeyword('攻撃禁止') && (!u.hasKeyword('行動制限') || !u.hasKeyword('沈黙'))).length + 1;
/** シュネーヴィッツェン ② で破壊できる相手の数 */
const schneeKills = (me: Player): number => (gauge(me) > 0 ? opp(me).filter(u => u.catalog.cost <= gauge(me)).length : 0);
/** 妲己 ① で消滅させられる相手の数 */
const dakkiBanish = (me: Player): number => (gauge(me) >= 4 ? Math.min(2, opp(me).length) : 0);

/** 紫を供給するユニット（出す優先順: 場に残って供給し続ける破戒僧 → アザゼル → ランタン → クロエ・ネフティス） */
const SUPPLIERS: readonly string[] = [PURPLE.hakai, PURPLE.azazel, PURPLE.lantern, PURPLE.chloe, PURPLE.nephthys];

/** イシスを出す予定か（手札にあり、相手にコスト 2 以下がいて、場が 4 体以下）。出すイシスを返す */
function isisPlan(me: Player): Card | undefined {
  if (process.env.PURPLE_NO_ISIS_PREP === '1') return undefined;
  if (me.field.length > 4 || !opp(me).some(u => u.catalog.cost <= 2)) return undefined;
  return me.hand.find(h => idOf(h) === PURPLE.isis && h.currentCost <= me.cp.current);
}

/**
 * プルソンの進化元としての点（大きいほど先に使う。undefined は使わない）。ユーザーの優先度に、BP が低いほど先（-BP/1000）を足す:
 * ニャザード（出たら用済み）> シャーロッテ（プレイヤーアタックが通りそうにない・相手のライフが少ない時）> イシス・プルソン
 * > オベロン（プルソンの BP が上回る時）> ランタン・ネフティス（破壊時の効果がある）> シャーロッテ（アタックが通りそう）
 */
export function pursonBaseScore(me: Player, base: Unit): number | undefined {
  const bp = -base.currentBP / 1000;
  switch (idOf(base)) {
    case PURPLE.nyazard:
      return 100 + bp;
    case PURPLE.charlotte: {
      const walled = units(me.opponent.field).some(u => canBlock(u) && u.currentBP >= base.currentBP);
      return (walled || me.opponent.life.current <= 2 ? 80 : 20) + bp;
    }
    case PURPLE.isis:
    case PURPLE.purson:
      return 50 + bp;
    case PURPLE.oberon:
      return base.currentBP < 6000 ? 40 + bp : undefined;
    case PURPLE.lantern:
    case PURPLE.nephthys:
      return 30 + bp;
    default:
      return undefined;
  }
}

/** 妲己の起動で自壊させた時に倒せる相手の数（破壊時、相手全体に［紫ゲージ×1000］。起動で +2 される） */
export const dakkiDamage = (purple: number): number => Math.min(5, purple + 2) * 1000;
export function preludeOutcome(u: Unit, purple: number): 'kill' | 'adjust' | 'other' {
  const damage = purple >= 5 ? 5000 : 4000;
  if (ignoresDamage(u, damage)) return 'other';
  const left = u.currentBP - effectiveDamage(u, damage);
  return left <= 0 ? 'kill' : left <= 3000 ? 'adjust' : 'other';
}

function dakkiKills(me: Player): number {
  const dmg = dakkiDamage(gauge(me));
  return opp(me).filter(u => !ignoresDamage(u, dmg) && u.currentBP <= effectiveDamage(u, dmg)).length;
}

/** 既存のプルソンの終了時効果を差し引いても、もう1枚補充できるか。 */
export function canRefillWithPurson(me: Player): boolean {
  const active = units(me.field).filter(u => idOf(u) === PURPLE.purson && !u.hasKeyword('沈黙')).length;
  return me.trigger.length + active < MAX_TRIGGER &&
    me.deck.filter(card => card.catalog.type === 'intercept').length > active;
}

/** 自分のユニットが出た時に紫 3 以上で働くインターセプト（伏せる優先順） */
const ON_DRIVE: readonly string[] = [PURPLE.garden, PURPLE.prelude, PURPLE.die];

/**
 * 召喚の前にトリガーゾーンへ伏せる手（なければ -1）。紫 3 以上で、このターンに出せるユニットがある時だけ。
 * プレリュードは相手のユニットがいる時だけ
 */
function armBeforeDrive(c: PlayContext, g: number): number {
  if (process.env.PURPLE_NO_ARM === '1' || g < 3 || c.me.trigger.length >= MAX_TRIGGER) return -1;
  const canDrive = c.req.specs.some(s => (s.kind === 'drive' || s.kind === 'evolve') && s.card);
  if (!canDrive) return -1;
  const theirs = opp(c.me).length;
  for (const id of ON_DRIVE) {
    if (id === PURPLE.prelude && theirs === 0) continue;
    if (hasId(c.me.trigger, id)) continue;
    const i = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === id);
    if (i >= 0) return c.tag(i, `召喚の前に ${c.req.specs[i]?.card?.catalog.name ?? ''} を伏せる（紫 ${g}）`);
  }
  return -1;
}

function makePlaybook(variant: 'purple' | 'purple-evo'): Playbook {
  const evo = variant === 'purple-evo';
  return {
    name: evo ? 'routine-purple-evo' : 'routine-purple',
    deck: variant,

    /** マリガン（ユーザー）: 純紫は先攻クロエ・後攻アザゼル＋軽減、進化紫は先攻ネフティス・後攻マスティマ */
    mulligan(c, tries) {
      if (tries >= MULLIGAN_PATIENCE || process.env.PURPLE_NO_MULL === '1') return undefined;
      const h = c.me.hand;
      const first = isFirst(c.core, c.me);
      // 進化紫の先攻はネフティス。できればマスティマも（次のターンに出したい。2 回目まで）
      if (evo) return first ? hasId(h, PURPLE.nephthys) && (tries >= 2 || hasId(h, PURPLE.mastema)) : hasId(h, PURPLE.mastema);
      if (first) return hasId(h, PURPLE.chloe);
      const az = h.find(x => idOf(x) === PURPLE.azazel);
      return !!az && h.some(x => x.id !== az.id && isUnitCard(x) && x.catalog.color === az.catalog.color);
    },

    main(c) {
      const { me } = c;
      const g = gauge(me);
      const theirs = opp(me);
      // ジャック・オー・ランタン：ゲージが 3 本に届かない時は起動で稼ぐ
      const lantern = c.find(s => s.kind === 'boot' && idOf(s.card) === PURPLE.lantern);
      // 中盤以降も、妲己・ルシファー（紫 4 を要求）を持っていれば 4 まで稼ぐ（ユーザー: 定期的に供給）
      const wants4 = me.hand.some(h => idOf(h) === PURPLE.dakki || idOf(h) === PURPLE.lucifer);
      if (lantern >= 0 && (g < 3 || (g < 4 && wants4))) return c.tag(lantern, `ランタンの起動（紫 ${g} → ${g + 1}）`);
      const gaugeFirst = process.env.PURPLE_NO_GAUGE_FIRST !== '1';
      // プルソン（進化）：トリガーゾーンの枚数だけ紫 +、ターン終了時にインターセプトをセットし続ける。
      // 進化できるなら最優先（ユーザー: 進化紫はプルソンを出さないと厳しい）
      // 進化元（ユーザー）: 場にいる意味が薄いユニットほど、BP が低いほど先に使う
      const refill = evo && g >= 3 && process.env.PURPLE_NO_PURSON !== '1' && canRefillWithPurson(me);
      const purson = c.req.specs
        .flatMap((s, i) => {
          if (s.kind !== 'evolve' || idOf(s.card) !== PURPLE.purson || !(s.card2 instanceof Unit)) return [];
          if (refill && idOf(s.card2) === PURPLE.purson) return [];
          const r = pursonBaseScore(me, s.card2);
          return r === undefined ? [] : [{ i, r, base: s.card2 }];
        })
        .sort((a, b) => b.r - a.r)[0];
      if (purson && refill) {
        return c.tag(purson.i, 'プルソンでターン終了時のインターセプト補充を狙う');
      }
      // 出す前にインターセプトをトリガーゾーンへ伏せ、出た時の紫 +［トリガーゾーンの枚数］を増やす（ユーザー）
      if (purson && g < 3 && process.env.PURPLE_NO_PURSON !== '1') {
        if (me.trigger.length < MAX_TRIGGER && g + me.trigger.length < 3) {
          const set = c.req.specs
            .flatMap((s, i) => (s.kind === 'triggerSet' && s.card && s.card.id !== purson.base.id && idOf(s.card) !== PURPLE.purson && s.card.catalog.type === 'intercept' ? [{ i, card: s.card }] : []))
            .sort((a, b) => a.card.currentCost - b.card.currentCost)[0];
          if (set) return c.tag(set.i, `プルソンの前に ${set.card.catalog.name} を伏せる（トリガー ${me.trigger.length} → ${me.trigger.length + 1}）`);
        }
        if (me.trigger.length >= 1) {
          return c.tag(purson.i, `プルソンへ進化（${purson.base.catalog.name} から・紫 ${g} + トリガー ${me.trigger.length}）`);
        }
      }
      // 紫 3 未満：ゲージを供給するユニットを最優先で出す（ユーザー: 紫の基本）。
      // 場に残って供給し続ける破戒僧（ターン開始時 +1）→ アザゼル（出た時 +1・アタック時 +1）→ ランタン（起動 +1）→ クロエ・ネフティス
      // シュネーヴィッツェンで今 2 体以上壊せるなら、ゲージ供給より先に（供給で CP を使い切らない）
      const wipe = c.find(s => s.kind === 'drive' && idOf(s.card) === PURPLE.schnee);
      if (wipe >= 0 && process.env.PURPLE_NO_WIPE_FIRST !== '1' && schneeKills(me) >= 2) {
        return c.tag(wipe, `シュネーヴィッツェンを先に（破壊 ${schneeKills(me)} 体）`);
      }
      if (gaugeFirst && g < 3) {
        const azAttack = c.find(s => s.kind === 'attack' && s.card instanceof Unit && idOf(s.card) === PURPLE.azazel &&
          !units(me.opponent.field).some(u => canBlock(u) && u.currentBP >= (s.card instanceof Unit ? s.card.currentBP : 0)));
        // イシスを出す予定（相手にコスト 2 以下がいる）なら、先に紫を 3 まで盛る（ユーザー）:
        // アザゼルのアタック（CP を使わない）→ イシスの CP を残せる、軽い供給役（ランタン・クロエ・ネフティス・破戒僧・アザゼル）
        const isis = isisPlan(me);
        if (isis) {
          if (azAttack >= 0) return c.tag(azAttack, `イシスの前にアザゼルでアタック（紫 ${g} → ${g + 1}）`);
          const sup = c.req.specs
            .flatMap((s, i) => (s.kind === 'drive' && s.card && SUPPLIERS.includes(idOf(s.card)) && me.cp.current - s.card.currentCost >= isis.currentCost ? [{ i, card: s.card }] : []))
            .sort((a, b) => a.card.currentCost - b.card.currentCost)[0];
          if (sup) return c.tag(sup.i, `イシスの前にゲージ供給: ${sup.card.catalog.name}（紫 ${g}）`);
        }
        for (const id of SUPPLIERS) {
          const i = c.find(s => s.kind === 'drive' && idOf(s.card) === id);
          if (i >= 0) return c.tag(i, `ゲージ供給: ${c.req.specs[i]?.card?.catalog.name ?? ''}（紫 ${g}）`);
        }
        if (azAttack >= 0) return c.tag(azAttack, `ゲージ供給: アザゼルでアタック（紫 ${g}）`);
      }
      // 召喚の前に、自分のユニットが出た時に働くインターセプト（ナイトガーデン・プレリュード・死んでくれる？）を伏せる。
      // 汎用ルーチンは召喚の後に伏せるので、そのターンの召喚で発動しない
      const armed = armBeforeDrive(c, g);
      if (armed >= 0) return armed;
      // 重いカード（エリス・ヘカトンケイル・絶望）の効果が今は働かず、ほかに出せるユニットがあれば、そちらを出す
      // （出し控えるだけだと汎用ルーチンが代わりを出さず、そのターンの展開を失う）
      if (evo && process.env.PURPLE_NO_HEAVY_SWAP !== '1') {
        const heavyIds: readonly string[] = [PURPLE.eris, PURPLE.hecaton, PURPLE.despair];
        const idle = c.req.specs.some(s => (s.kind === 'drive' || s.kind === 'evolve') && s.card && heavyIds.includes(idOf(s.card)) && !worksNow(me, s.card));
        if (idle) {
          const alt = c.req.specs
            .flatMap((s, i) => ((s.kind === 'drive' || s.kind === 'evolve') && s.card && !heavyIds.includes(idOf(s.card)) && this.restrict?.(c, s) ? [{ i, card: s.card }] : []))
            .sort((a, b) => b.card.currentCost - a.card.currentCost)[0];
          if (alt) return c.tag(alt.i, `重いカードの代わりに ${alt.card.catalog.name}（効果が働かない）`);
        }
      }
      // オベロンの前に、軽いユニット＋ナイトガーデン（紫 3 以上: CP +2・1 枚引く）で CP と手札を補う
      const oberonInHand = me.hand.find(h => idOf(h) === PURPLE.oberon);
      if (gaugeFirst && oberonInHand && g >= 3 && hasId(me.trigger, PURPLE.garden)) {
        const cheap = c.req.specs
          .flatMap((s, i) => (s.kind === 'drive' && s.card && idOf(s.card) !== PURPLE.oberon && s.card.currentCost <= 2 && this.restrict?.(c, s) ? [{ i, cost: s.card.currentCost }] : []))
          .filter(x => me.cp.current - x.cost + 2 >= oberonInHand.currentCost)
          .sort((a, b) => a.cost - b.cost)[0];
        if (cheap) return c.tag(cheap.i, 'オベロンの前に軽いユニット（ナイトガーデンで CP +2）');
      }
      // 妲己の起動で自壊（蘭翔鳳集の舞で出した時など）：相手を 1 体以上倒せる時
      const dakkiBoot = c.find(s => s.kind === 'boot' && idOf(s.card) === PURPLE.dakki);
      if (dakkiBoot >= 0 && process.env.PURPLE_NO_DAKKI !== '1' && dakkiKills(me) >= 1) {
        c.memo.set('dakkiSelf', turnKey(c.core));
        return c.tag(dakkiBoot, `妲己の起動で自壊（相手 ${dakkiKills(me)} 体を倒せる）`);
      }
      // 妲己とシュネーヴィッツェン：両方出せるなら、除去できる数の多い方（ユーザー）
      const dakkiDrive = c.find(s => s.kind === 'drive' && idOf(s.card) === PURPLE.dakki);
      const schneeDrive = c.find(s => s.kind === 'drive' && idOf(s.card) === PURPLE.schnee);
      if (dakkiDrive >= 0 && schneeDrive >= 0 && process.env.PURPLE_NO_PICK !== '1') {
        const sk = schneeKills(me);
        const dk = dakkiBanish(me);
        if (sk > dk) return c.tag(schneeDrive, `シュネーヴィッツェンを選ぶ（破壊 ${sk} 体 > 妲己の消滅 ${dk} 体）`);
        if (dk > 0) return c.tag(dakkiDrive, `妲己を選ぶ（消滅 ${dk} 体 ≥ シュネーヴィッツェンの破壊 ${sk} 体）`);
      }
      // ルシファー（フィニッシャー）：場の紫を並べてから出し、全員で殴る（【スピードムーブ】・アタック時に【貫通】と BP +紫×1000）
      const lucDrive = c.find(s => s.kind === 'drive' && idOf(s.card) === PURPLE.lucifer);
      if (lucDrive >= 0 && g >= 1 && process.env.PURPLE_NO_LUC !== '1' && lucAttackers(me) >= me.opponent.life.current) {
        return c.tag(lucDrive, `ルシファーでとどめ（殴れる ${lucAttackers(me)} 体・相手のライフ ${me.opponent.life.current}）`);
      }
      // ルシファーは先にアタック（味方全体に【貫通】と BP +紫×1000 を配ってから）
      const lucAttack = c.find(s => s.kind === 'attack' && idOf(s.card) === PURPLE.lucifer);
      if (lucAttack >= 0 && g >= 1 && units(me.field).some(u => idOf(u) !== PURPLE.lucifer && isPurple(u) && canAttackNow(u))) {
        return c.tag(lucAttack, `ルシファーから先にアタック（紫 ${g}）`);
      }
      // ランタンが破壊された時の軽減（手札のインターセプトからランダムで 1 枚 -1）を、コスト 1 以上に当てる：
      // コスト 0 のインターセプトをトリガーゾーンへ退避（ユーザー。できる範囲で）
      if (process.env.PURPLE_NO_LANTERN !== '1' && hasId(me.field, PURPLE.lantern) && me.trigger.length < MAX_TRIGGER &&
        me.hand.some(h => h.catalog.type === 'intercept' && h.currentCost >= 1)) {
        const zero = c.find(s => s.kind === 'triggerSet' && s.card?.catalog.type === 'intercept' && s.card.currentCost === 0);
        if (zero >= 0) return c.tag(zero, 'コスト 0 のインターセプトを退避（ランタンの軽減をコスト 1 以上へ）');
      }
      for (const [i, s] of c.req.specs.entries()) {
        if (s.kind !== 'joker' || !s.card) continue;
        const name = idOf(s.card);
        // 蘭翔鳳集の舞：妲己（相手 2 体以上）かルシファー（相手の場が空で、殴れる紫が 2 体以上）
        if (name === '蘭翔鳳集の舞') {
          if (theirs.length >= 2 && hasId(me.deck, PURPLE.dakki)) {
            c.memo.set('ransho', PURPLE.dakki);
            return c.tag(i, `蘭翔鳳集の舞 → 妲己（相手 ${theirs.length} 体）`);
          }
          if (theirs.length === 0 && hasId(me.deck, PURPLE.lucifer) && units(me.field).length >= 2) {
            c.memo.set('ransho', PURPLE.lucifer);
            return c.tag(i, '蘭翔鳳集の舞 → ルシファー（相手の場が空）');
          }
        }
        // 明天凶殺：相手の手札が 3 枚以上
        if (name === '明天凶殺' && me.opponent.hand.length >= 3) return c.tag(i, `明天凶殺（相手の手札 ${me.opponent.hand.length} 枚）`);
      }
      return -1;
    },

    restrict: function allowed(c, s) {
      const { me } = c;
      if (c.req.ctx === 'main') {
        // 妲己の起動は main で決める（汎用ルーチンには使わせない）
        if (s.kind === 'boot' && idOf(s.card) === PURPLE.dakki) return false;
        // エリス・ヘカトンケイル・絶望は、効果が働く時だけ（相手の傾向に合わせて使い分ける。ユーザー）
        const heavy: readonly string[] = [PURPLE.eris, PURPLE.hecaton, PURPLE.despair];
        if ((s.kind === 'drive' || s.kind === 'evolve') && heavy.includes(idOf(s.card)) && s.card && !worksNow(me, s.card) &&
          process.env.PURPLE_HEAVY_GATE === '1') {
          const others = c.req.specs.some(o => (o.kind === 'drive' || o.kind === 'evolve') && o.card && !heavy.includes(idOf(o.card)));
          if (others) return false;
        }
        // オベロンは紫 3 以上の時だけ
        if (s.kind === 'drive' && idOf(s.card) === PURPLE.oberon && gauge(me) < 3 && process.env.PURPLE_NO_OBERON_GATE !== '1') {
          return false;
        }
        // プルソンの進化元にしないユニット（マスティマ・シュネーヴィッツェン・重いカードなど）
        if (s.kind === 'evolve' && idOf(s.card) === PURPLE.purson && s.card2 instanceof Unit && process.env.PURPLE_NO_PURSON !== '1' &&
          pursonBaseScore(me, s.card2) === undefined) return false;
        // イシス：紫 3 未満で、ゲージを盛る手（ランタンの起動・アザゼルのアタック・供給役の召喚）が残っていれば、先にそちら
        if (s.kind === 'drive' && idOf(s.card) === PURPLE.isis && gauge(me) < 3 && isisPlan(me)) {
          const prep = c.req.specs.some(o =>
            (o.kind === 'boot' && idOf(o.card) === PURPLE.lantern) ||
            (o.kind === 'attack' && idOf(o.card) === PURPLE.azazel) ||
            (o.kind === 'drive' && SUPPLIERS.includes(idOf(o.card))));
          if (prep) return false;
        }
        // イシスの効果が働かない時は、汎用ルーチンにも出させない（ほかに出せるユニットがあれば）
        if (s.kind === 'drive' && idOf(s.card) === PURPLE.isis && s.card && !worksNow(me, s.card) && (process.env.PURPLE_ISIS_SWAP ?? (evo ? '1' : '0')) === '1' &&
          c.req.specs.some(o => (o.kind === 'drive' || o.kind === 'evolve') && o.card && idOf(o.card) !== PURPLE.isis && allowed(c, o))) return false;
        // 要のカード（シャーロッテ・プルソン・マスティマ）は軽減に使わない
        if (s.kind === 'triggerSet' && process.env.PURPLE_KEEP_KEY === '1' &&
          [PURPLE.charlotte, PURPLE.purson, PURPLE.mastema].some(id => id === idOf(s.card))) return false;
        // クロエは紫 2 以下の時だけ（満月の護り）。壁がいない時は除く（ユーザー）
        if (s.kind === 'drive' && idOf(s.card) === PURPLE.chloe && process.env.PURPLE_NO_CHLOE !== '1') {
          const wall = units(me.field).some(canBlock) || opp(me).length === 0;
          if (gauge(me) > 2 && wall) return false;
        }
        if (s.kind === 'joker' && s.card && (idOf(s.card) === '明天凶殺' || (idOf(s.card) === '蘭翔鳳集の舞' && process.env.PURPLE_RANSHO_STRICT === '1'))) return false;
        if (process.env.PURPLE_GATE === '1' && (s.kind === 'drive' || s.kind === 'evolve') && s.card && !worksNow(me, s.card)) {
          const others = c.req.specs.some(o => (o.kind === 'drive' || o.kind === 'evolve') && o.card && worksNow(me, o.card));
          if (others) return false;
        }
      }
      return true;
    },

    /** 破戒僧・壱：BP が同じアタッカーはブロックして消滅させる（不毛戦法。ユーザー） */
    block(c) {
      const attacker = c.req.prompt.source instanceof Unit ? c.req.prompt.source : undefined;
      if (!attacker) return -1;
      const p = picks(c).find(x => x.card instanceof Unit && idOf(x.card) === PURPLE.hakai && x.card.currentBP === attacker.currentBP);
      if (p) return c.tag(p.i, `破戒僧でブロック（BP ${attacker.currentBP} が同じ: 消滅）`);
      // 実験: 安い紫のユニット（場に出た時の効果を使い終えたもの）で、Lv1・【貫通】なしのアタッカーを止める
      const limit = Number(process.env.PURPLE_CHUMP_LIFE ?? '0');
      if (limit > 0 && c.me.life.current <= limit && attacker.lv === 1 && !attacker.hasKeyword('貫通')) {
        const junk = picks(c)
          .flatMap(x => (x.card instanceof Unit && x.card.owner.id === c.me.id && x.card.catalog.cost <= 2 ? [{ i: x.i, u: x.card }] : []))
          .sort((a, b) => worth(a.u) - worth(b.u))[0];
        if (junk) return c.tag(junk.i, `安いユニットで止める（${junk.u.catalog.name}・ライフ ${c.me.life.current}）`);
      }
      return -1;
    },

    /** ゲージを消費しないものを先に（ユーザー: 参照するだけのカードを先に発動） */
    intercept(c) {
      const { me } = c;
      // プレリュードの CP でオベロンが出せなくなるなら撃たない（このターンまだオベロンを出していない時）
      const garden = picks(c).find(p => idOf(p.card) === PURPLE.garden);
      if (garden) return c.tag(garden.i, 'ナイトガーデンで先にCPを回復');
      const prelude = picks(c).find(p => idOf(p.card) === PURPLE.prelude);
      const ob = me.hand.find(h => idOf(h) === PURPLE.oberon);
      if (prelude && ob && c.myTurn && gauge(me) >= 3 && process.env.PURPLE_NO_GAUGE_FIRST !== '1' &&
        me.cp.current >= ob.currentCost && me.cp.current - prelude.card.currentCost < ob.currentCost) {
        const pass = c.find(s => s.kind === 'pass');
        const others = picks(c).filter(p => p.i !== prelude.i);
        if (pass >= 0) return c.tag(pass, `プレリュードは撃たない（オベロンの CP ${ob.currentCost} を残す）`);
        if (others.length > 0) return c.tag(others[0]?.i ?? -1, `プレリュードは撃たない（オベロンの CP ${ob.currentCost} を残す）`);
      }
      const rank: Record<string, number> = { [PURPLE.prelude]: 2, [PURPLE.die]: 1 };
      const ps = picks(c).filter(p => (rank[idOf(p.card)] ?? 0) > 0);
      if (ps.length < 2) return -1;
      const best = [...ps].sort((a, b) => (rank[idOf(b.card)] ?? 0) - (rank[idOf(a.card)] ?? 0))[0];
      return best ? c.tag(best.i, `${best.card.catalog.name} を先に（紫 ${gauge(c.me)}）`) : -1;
    },

    option(c) {
      const { me } = c;
      const opts = options(c);
      const at = (o: number): number => opts.find(x => x.opt === o)?.i ?? -1;
      const src = sourceId(c);
      const g = gauge(me);
      if (src === PURPLE.schnee) {
        const hit = opp(me).filter(u => u.catalog.cost <= g);
        const w = hit.reduce((a, u) => a + worth(u), 0);
        if (hit.length >= 2 || w >= 2.5) return c.tag(at(1), `シュネーヴィッツェン ②: ${hit.length} 体を破壊（紫 ${g}）`);
        return c.tag(at(0), `シュネーヴィッツェン ①（破壊できる相手 ${hit.length} 体・紫 ${g}）`);
      }
      if (src === PURPLE.dakki) {
        // 自壊するつもりなら、② の強化より ① の消滅（相手がいれば）
        return opp(me).length > 0 ? c.tag(at(0), '妲己 ①: 相手 2 体を消滅') : c.tag(at(1), '妲己 ②: 味方の強化');
      }
      if (src === PURPLE.charlotte) {
        return g >= 3 ? c.tag(at(1), `シャーロッテ ②: ジョーカーゲージ +40%（紫 ${g}）`) : c.tag(at(0), 'シャーロッテ ①: 紫 +1');
      }
      return -1;
    },

    pickUnit(c) {
      const { me } = c;
      // マスティマのターン開始時のレベル +1（ユーザー）:
      // ① 自身（クロックアップで進化ユニットを引く・Lv2 で【加護】）
      // ② 相手の、アタックしてきそうで味方がブロックしても負けるユニット（Lv2 以上にすると、プレイヤーアタックを受けた時の
      //    「信仰の歪み」で破壊できる）
      // ③ ほかの自分のユニット
      if (sourceId(c) === PURPLE.mastema && process.env.PURPLE_NO_MASTEMA !== '1') {
        const all = picks(c).flatMap(p => (p.card instanceof Unit ? [{ i: p.i, u: p.card }] : []));
        const mine = all.filter(m => m.u.owner.id === me.id);
        const self = mine.find(m => idOf(m.u) === PURPLE.mastema && m.u.lv < 3);
        if (self) return c.tag(self.i, `マスティマ: 自身を Lv${self.u.lv + 1}（進化ユニットを引く）`);
        const wall = Math.max(0, ...units(me.field).filter(canBlock).map(u => u.currentBP));
        const threat = all
          .filter(m => m.u.owner.id !== me.id && !m.u.hasKeyword('攻撃禁止') && m.u.currentBP > wall && m.u.lv < 3)
          .sort((a, b) => worth(b.u) - worth(a.u))[0];
        if (threat) return c.tag(threat.i, `マスティマ: 相手の ${threat.u.catalog.name} を Lv${threat.u.lv + 1}（味方では止められない・信仰の歪みの対象に）`);
        const other = mine.filter(m => m.u.lv < 3).sort((a, b) => worth(b.u) - worth(a.u))[0];
        if (other) return c.tag(other.i, `マスティマ: ${other.u.catalog.name} を Lv+1`);
      }
      // 紫5では5000ダメージ。オベロンでライフを取れる相手を残す。
      if (sourceId(c) === PURPLE.prelude && process.env.PURPLE_NO_PRELUDE_ADJ !== '1' && hasId(me.hand, PURPLE.oberon) && gauge(me) >= 3) {
        const t = picks(c)
          .flatMap(p => (p.card instanceof Unit && p.card.owner.id !== me.id && preludeOutcome(p.card, gauge(me)) === 'adjust' ? [{ i: p.i, u: p.card }] : []))
          .sort((a, b) => worth(b.u) - worth(a.u))[0];
        if (t) return c.tag(t.i, `プレリュード: ${t.u.catalog.name}（BP ${t.u.currentBP}）をオベロンの圏内へ`);
        return -1;
      }
      if (sourceId(c) !== PURPLE.dakki) return -1;
      // 妲己の起動：自分（妲己）を破壊して全体ダメージ
      if (c.memo.get('dakkiSelf') !== turnKey(c.core)) return -1;
      const self = picks(c).find(p => p.card instanceof Unit && p.card.owner.id === me.id && idOf(p.card) === PURPLE.dakki);
      return self ? c.tag(self.i, `妲己の起動: 妲己を破壊（相手全体に ${dakkiDamage(gauge(me))}）`) : -1;
    },

    /** 蘭翔鳳集の舞（デッキから特殊召喚）：main で決めたユニット */
    pickCard(c) {
      const want = c.memo.get('ransho');
      if (typeof want !== 'string') return -1;
      const p = picks(c).find(x => c.me.deck.some(d => d.id === x.card.id) && idOf(x.card) === want);
      if (!p) return -1;
      c.memo.delete('ransho');
      return c.tag(p.i, `蘭翔鳳集の舞: ${p.card.catalog.name}`);
    },
  };
}

export const purplePlaybook = makePlaybook('purple');
export const purpleEvoPlaybook = makePlaybook('purple-evo');
export const makePurple = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(purplePlaybook, strict);
export const makePurpleEvo = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(purpleEvoPlaybook, strict);

