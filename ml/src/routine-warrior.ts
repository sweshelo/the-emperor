/**
 * 戦士（warrior）の playbook。考え方は ml/docs/deck-routines.md §戦士。
 *
 * ヌトのターンにアタックを重ねるパズル（ターミネートコマンド＋ブッシュファイター＋テンプルアーチャー）は探索しないで、
 * 単発のルールに落とす（ユーザー）:
 * - 森の女神・戦場の誓いは、勝てる戦闘がある時にセットする
 * - ペンテシレイアは出せる時に出す
 * - アトゥムは、相手 2 体のコスト分（1 体 7 まで）の CP の期待値が自身のコスト以上なら出す
 * - ブッシュファイターは勝てる相手に強制防御を付けてアタック。ターミネートコマンドで貫通を足す
 * - テンプルアーチャーはアタック済みの戦士がいる時に出し、行動権を戻す
 * - 蘭翔鳳集の舞はティアマト
 */
import { Unit } from '@/package/core/class/card';
import { activeStacks } from './stack-tracker';
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { DeckRoutineAgent, hasId, picks, sourceId, species, turnKey, type PlayContext, type Playbook } from './routine-deck';
import { canAttackNow, idOf, isUnitCard, realUnits, units } from './routine-common';

export const WAR = {
  dart: '1-3-203',
  tiamat: '2-0-006',
  penth: '2-3-204',
  archer: '2-1-008',
  lizard: '1-3-116',
  bush: '1-3-225',
  atum: '2-1-020',
  nut: '2-1-120',
  forest: '1-4-070',
  oath: '1-3-041',
};

const isWarrior = (c: Card): boolean => species(c, '戦士');
const worth = (u: Unit): number => 1 + u.catalog.cost * 0.25 + (u.lv - 1) * 0.5;

/** アトゥムの CP の期待値（相手からランダムで 2 体、1 体 7 まで） */
function atumGain(me: Player): number {
  const costs = units(me.opponent.field).map(u => Math.min(7, u.catalog.cost));
  if (costs.length <= 2) return costs.reduce((a, b) => a + b, 0);
  return (costs.reduce((a, b) => a + b, 0) / costs.length) * 2;
}

/** u が勝てる（BP が上回る）相手のユニット。アタック時の +BP（ダルタニャン +2000）を足す */
function beatable(me: Player, u: Unit, bonus = 0): Unit[] {
  const bp = u.currentBP + bonus + (idOf(u) === WAR.dart ? 2000 : 0);
  return realUnits(me.opponent.field).filter(t => t.currentBP < bp);
}

/** このターン勝てる戦闘があるか（アタックできる味方が、強制防御で引きずり出せる相手より強い） */
function winnableBattle(me: Player): boolean {
  const forcer = units(me.field).some(u => idOf(u) === WAR.bush || idOf(u) === WAR.lizard);
  return units(me.field).some(u => canAttackNow(u) && (forcer || idOf(u) === WAR.bush) && beatable(me, u).length > 0);
}

const terminateOn = (c: PlayContext): boolean => c.memo.get('terminate') === turnKey(c.core);

export const warriorPlaybook: Playbook = {
  name: 'routine-warrior',
  deck: 'warrior',

  main(c) {
    const { me } = c;
    const drive = (id: string): number => c.find(s => s.kind === 'drive' && idOf(s.card) === id);
    const term = c.find(s => s.kind === 'joker' && s.card?.catalog.id === 'ターミネートコマンド');
    const bush = units(me.field).find(u => idOf(u) === WAR.bush && canAttackNow(u));
    if (term >= 0 && bush && beatable(me, bush, 2000).length > 0) {
      c.memo.set('terminate', turnKey(c.core));
      return c.tag(term, 'ターミネートコマンド（ブッシュファイターに貫通）');
    }
    // ブッシュファイターは勝てる相手がいれば先にアタック（強制防御で除去＋貫通）
    const bushAttack = c.find(s => s.kind === 'attack' && s.card instanceof Unit && idOf(s.card) === WAR.bush && beatable(me, s.card).length > 0);
    if (bushAttack >= 0) {
      for (const id of [WAR.oath, WAR.forest]) {
        const set = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === id);
        if (set >= 0 && !hasId(me.trigger, id)) return c.tag(set, 'ブッシュファイターの戦闘前に伏せる');
      }
    }
    if (bushAttack >= 0) return c.tag(bushAttack, 'ブッシュファイターでアタック（勝てる相手に強制防御）');
    const archer = drive(WAR.archer);
    if (archer >= 0 && units(me.field).some(u => idOf(u) === WAR.bush && !u.active && beatable(me, u).length > 0)) {
      return c.tag(archer, 'テンプルアーチャーでブッシュファイターの再攻撃を優先');
    }
    // ペンテシレイア：出せる時に出す
    const penth = drive(WAR.penth);
    if (penth >= 0) return c.tag(penth, 'ペンテシレイア');
    // アトゥム：CP の期待値が自身のコスト以上
    const atum = drive(WAR.atum);
    const atumCard = c.req.specs[atum]?.card;
    if (atum >= 0 && atumCard && atumGain(me) >= atumCard.currentCost) {
      return c.tag(atum, `アトゥム（CP の期待値 ${atumGain(me).toFixed(1)} ≥ コスト ${atumCard.currentCost}）`);
    }
    // ヌト：手札に戦士がいれば先に出す（コスト -1・スピードムーブ）
    const nut = drive(WAR.nut);
    if (nut >= 0 && me.hand.some(h => idOf(h) !== WAR.nut && isUnitCard(h) && isWarrior(h))) return c.tag(nut, 'ヌト（手札の戦士を軽く・スピードムーブ）');
    // ダルタニャン：ヌトがいれば出してすぐアタック（PA 成功でレベル +2 → 2 回攻撃。ユーザー）
    const dart = drive(WAR.dart);
    if (dart >= 0 && hasId(me.field, WAR.nut) && process.env.WARRIOR_NO_DART !== '1') return c.tag(dart, 'ダルタニャン（ヌトのスピードムーブで即アタック）');
    // テンプルアーチャー：アタック済みの戦士がいれば出して行動権を戻す
    if (archer >= 0 && units(me.field).some(u => isWarrior(u) && !u.active)) return c.tag(archer, 'テンプルアーチャー（行動権を戻す）');
    return -1;
  },

  restrict(c, s) {
    const { me } = c;
    if (c.req.ctx !== 'main') return true;
    const id = idOf(s.card);
    // 森の女神・戦場の誓い：勝てる戦闘がある時だけセット（ユーザー）
    if (s.kind === 'triggerSet' && (id === WAR.forest || id === WAR.oath)) return winnableBattle(me);
    if (s.kind === 'drive' && id === WAR.atum && s.card) return atumGain(me) >= s.card.currentCost;
    // ヌト：効果が期待できない時は見送る（手札にも場にも戦士がいない。ユーザー）
    if (s.kind === 'drive' && id === WAR.nut && process.env.WARRIOR_NO_NUT_GATE !== '1') {
      return me.hand.some(h => idOf(h) !== WAR.nut && isUnitCard(h) && isWarrior(h)) || units(me.field).filter(isWarrior).length >= 2;
    }
    if (s.kind === 'drive' && id === WAR.archer) return units(me.field).some(u => isWarrior(u) && !u.active);
    if (s.kind === 'joker' && s.card?.catalog.id === 'ターミネートコマンド') return false;
    return true;
  },

  pickUnit(c) {
    const { me } = c;
    const src = sourceId(c);
    const all = picks(c).flatMap(p => (p.card instanceof Unit ? [{ i: p.i, u: p.card }] : []));
    const mine = all.filter(p => p.u.owner.id === me.id);
    const theirs = all.filter(p => p.u.owner.id !== me.id);
    // 強制防御（ブッシュファイター・リザードナイト）：アタック中の味方が勝てる、一番価値の高い相手
    if ((src === WAR.bush || src === WAR.lizard) && theirs.length > 0) {
      const attacker = [...activeStacks(c.core)].reverse().find(s => s.type === 'attack')?.target;
      if (!(attacker instanceof Unit) || attacker.owner.id !== me.id) return -1;
      const can = theirs.filter(t => t.u.currentBP < attacker.currentBP).sort((a, b) => worth(b.u) - worth(a.u))[0];
      return can ? c.tag(can.i, `強制防御: ${can.u.catalog.name}（${attacker.catalog.name} が勝てる）`) : -1;
    }
    // テンプルアーチャー：アタック済みのブッシュファイター → 一番 BP の高いアタック済みの戦士
    if (src === WAR.archer && mine.length > 0) {
      const spent = mine.filter(m => !m.u.active);
      const t = spent.find(m => idOf(m.u) === WAR.bush) ?? [...spent].sort((a, b) => b.u.currentBP - a.u.currentBP)[0];
      return t ? c.tag(t.i, `テンプルアーチャー: ${t.u.catalog.name} の行動権を戻す`) : -1;
    }
    // ターミネートコマンド：ブッシュファイター → アタックできる一番 BP の高い味方
    if (terminateOn(c) && mine.length === all.length && mine.length > 0) {
      const t = mine.find(m => idOf(m.u) === WAR.bush && canAttackNow(m.u)) ??
        [...mine].filter(m => canAttackNow(m.u)).sort((a, b) => b.u.currentBP - a.u.currentBP)[0];
      return t ? c.tag(t.i, `ターミネートコマンド: ${t.u.catalog.name}`) : -1;
    }
    return -1;
  },

  /** 蘭翔鳳集の舞（デッキから特殊召喚）：ティアマト（ユーザー: 即破壊を避けて大型を出す） */
  pickCard(c) {
    const p = picks(c).find(x => c.me.deck.some(d => d.id === x.card.id) && idOf(x.card) === WAR.tiamat);
    return p ? c.tag(p.i, '蘭翔鳳集の舞: ティアマト') : -1;
  },
};

export const makeWarrior = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(warriorPlaybook, strict);
