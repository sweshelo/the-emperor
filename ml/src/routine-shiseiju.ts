/**
 * 四聖獣（shiseiju / shiseiju-tetra）の playbook。考え方は ml/docs/deck-routines.md §四聖獣。
 *
 * - ブラック四聖獣の起動（四聖の殉国：デッキから四聖獣を 1 体捨てる）は毎ターン使い、捨札の四聖獣を増やして
 *   ブラック黄龍（コスト 16 − 捨札の四聖獣、下限 4）を出せるようにする
 * - 捨てる四聖獣は、出た時の効果が薄い白虎・玄武、次に重いブラック玄武（ユーザー）
 * - 加速装置で手札を 1 枚まで減らし（捨てるのは四聖獣を優先）、雄大なる間欠泉で 7 枚まで引き直す
 * - ブラック黄龍は出せるようになったら最優先で出す（捨札の四聖獣を 4 体まで特殊召喚するので、場の空きがある方がよい）
 */
import { Unit } from '@/package/core/class/card';
import type { Card } from '@/package/core/class/card';
import type { Player } from '@/package/core/class/Player';
import { DeckRoutineAgent, hasId, picks, sourceId, species, turnKey, type Playbook } from './routine-deck';
import { MAX_FIELD, MAX_TRIGGER, canAttackNow, effectiveDamage, idOf, ignoresDamage, realUnits, units } from './routine-common';

export const SHISEIJU = {
  bSuzaku: '2-3-202',
  bByakko: '2-3-207',
  bSeiryu: '2-3-214',
  bGenbu: '2-3-219',
  bKoryu: '2-3-227',
  byakko: '1-3-016',
  genbu: '1-3-119',
  koryu: '1-3-215',
  shishio: 'PR-083',
  accel: 'PR-074',
  geyser: 'PR-090',
  rule: 'PR-233',
  tetra: 'PR-227',
  dowsing: '2-1-027',
  moon: '2-2-035',
} as const;

/** 殉国で捨ててよい順位の上限（白虎・玄武・ブラック玄武・ブラック朱雀まで） */
const BOOT_MAX_RANK = 1.5;
const BLACKS: string[] = [SHISEIJU.bSuzaku, SHISEIJU.bByakko, SHISEIJU.bSeiryu, SHISEIJU.bGenbu];
const isShiseiju = (c: Card): boolean => species(c, '四聖獣');
const off = (name: string): boolean => process.env[name] === '1';
const worth = (u: Unit): number => 1 + u.catalog.cost * 0.25 + (u.lv - 1) * 0.5;
/** 場の四聖獣の数 */
const fieldShiseiju = (me: Player): number => units(me.field).filter(isShiseiju).length;
/** ブラック朱雀のアタック時のダメージ（［四聖獣］×2000） */
const suzakuDamage = (me: Player): number => fieldShiseiju(me) * 2000;
/** ブラック朱雀のダメージで倒せる相手（価値の高い順） */
function suzakuKills(me: Player): Unit[] {
  const dmg = suzakuDamage(me);
  return realUnits(me.opponent.field)
    .filter(u => !ignoresDamage(u, dmg) && u.currentBP <= effectiveDamage(u, dmg))
    .sort((a, b) => worth(b) - worth(a));
}

/** 捨札の四聖獣の数（ブラック黄龍のコストを下げる） */
export const trashShiseiju = (me: Player): number => me.trash.filter(isShiseiju).length;

/**
 * 捨てる順（小さいほど先に捨てる）。白虎・玄武 → ブラック玄武 → 残りのブラック四聖獣 → 四聖獣以外 → ブラック黄龍・獅子王。
 * 四聖獣を捨てると黄龍のコストが下がるので、四聖獣以外のカードより先に捨てる
 */
export function discardRank(c: Card): number {
  const id = idOf(c);
  if (id === SHISEIJU.byakko || id === SHISEIJU.genbu) return 0;
  if (id === SHISEIJU.bGenbu) return 1;
  // ブラック朱雀は出た時の効果がない（スピードムーブだけ）。ブラック青龍・白虎は出た時の効果が強いので残す（ユーザー）
  if (id === SHISEIJU.bSuzaku) return 1.5;
  if (id === SHISEIJU.bSeiryu) return 3;
  if (id === SHISEIJU.bByakko) return 3;
  if (id === SHISEIJU.bKoryu) return 9;
  if (id === SHISEIJU.shishio) return 8;
  // 手札から捨てる時は、出せる四聖獣より、使い終えた・余ったトリガー類を先に（実験: SHISEIJU_KEEP_UNITS=1）
  if (process.env.SHISEIJU_KEEP_UNITS !== '0' && !isShiseiju(c) && c.catalog.type !== 'unit') return 0.5;
  if (isShiseiju(c)) return 2.5;
  // 四聖獣以外：使い道の多いもの（加速装置・間欠泉・四神の理）は残す
  if (id === SHISEIJU.accel || id === SHISEIJU.geyser || id === SHISEIJU.rule) return 6;
  return 4 + c.catalog.cost * 0.1;
}

/** サーチ・回収で欲しい順（大きいほど欲しい） */
function wantRank(me: Player, c: Card): number {
  const id = idOf(c);
  if (id === SHISEIJU.bKoryu) return hasId(me.hand, SHISEIJU.bKoryu) ? 3 : 10;
  if (id === SHISEIJU.shishio) return 7;
  if (id === SHISEIJU.bGenbu) return 6;
  if (id === SHISEIJU.bSuzaku) return 5;
  if (id === SHISEIJU.bByakko) return 4.5;
  if (id === SHISEIJU.bSeiryu) return 4;
  return 1 + c.catalog.cost * 0.1;
}

const inHand = (me: Player, c: Card): boolean => me.hand.some(h => h.id === c.id);
const inDeck = (me: Player, c: Card): boolean => me.deck.some(h => h.id === c.id);

export const shiseijuPlaybook: Playbook = {
  name: 'routine-shiseiju',
  deck: 'shiseiju-tetra',

  main(c) {
    const { me } = c;
    const theirs = realUnits(me.opponent.field);
    // リトルウォンド（CP +8）：手札の今は出せないユニットが出せるようになるなら先に使う
    const wand = c.find(s => s.kind === 'joker' && idOf(s.card) === 'リトルウォンド');
    if (wand >= 0 && !off('SHISEIJU_NO_WAND') && me.field.length < MAX_FIELD &&
      me.hand.some(h => (h.catalog.type === 'unit' || h.catalog.type === 'advanced_unit') && h.currentCost > me.cp.current && h.currentCost <= me.cp.current + 8)) {
      return c.tag(wand, `リトルウォンド（CP ${me.cp.current} → ${me.cp.current + 8}）`);
    }
    // 四神の理を召喚の前に伏せる（ユニットが出るたびに四聖獣を 1 枚加える）
    const ruleSet = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === SHISEIJU.rule);
    if (ruleSet >= 0 && !off('SHISEIJU_NO_RULE_FIRST') && me.trigger.length < MAX_TRIGGER && !hasId(me.trigger, SHISEIJU.rule) &&
      c.req.specs.some(s => (s.kind === 'drive' || s.kind === 'evolve') && s.card)) {
      return c.tag(ruleSet, '召喚の前に四神の理を伏せる');
    }
    // 黄龍（場の四聖獣の数だけ相手を消滅）：場に四聖獣がいて相手が 2 体以上なら、ブラック黄龍より先に
    const koryuN = c.find(s => s.kind === 'drive' && idOf(s.card) === SHISEIJU.koryu);
    if (koryuN >= 0 && !off('SHISEIJU_NO_KORYU_FIRST') && fieldShiseiju(me) >= 1 && theirs.length >= 2) {
      return c.tag(koryuN, `黄龍（四聖獣 ${fieldShiseiju(me)} 体・相手 ${theirs.length} 体）`);
    }
    // ① ブラック黄龍を出せるターン（ユーザー）: 場の四聖獣でアタックし切る → 場の効果を持つ玄武・ブラック玄武以外を撤退
    //    → ブラック黄龍（捨札の四聖獣を空いた枠に特殊召喚する）
    const koryu = c.find(s => s.kind === 'drive' && idOf(s.card) === SHISEIJU.bKoryu);
    if (koryu >= 0 && trashShiseiju(me) >= 3 && process.env.SHISEIJU_NO_KORYU !== '1') {
      const attacker = units(me.field)
        .filter(u => isShiseiju(u) && canAttackNow(u))
        .sort((x, y) => y.currentBP - x.currentBP)[0];
      const atk = attacker ? c.find(s => s.kind === 'attack' && s.card?.id === attacker.id) : -1;
      if (atk >= 0 && attacker && process.env.SHISEIJU_NO_ALLOUT !== '1') return c.tag(atk, `黄龍の前にアタックし切る: ${attacker.catalog.name}`);
      const keep = (u: Unit): boolean => idOf(u) === SHISEIJU.genbu || idOf(u) === SHISEIJU.bGenbu;
      const revive = Math.min(4, trashShiseiju(me));
      // 空き（黄龍の分を除く）が特殊召喚の数に足りない間だけ撤退する
      if (MAX_FIELD - me.field.length - 1 < revive) {
        const out = c.find(s => s.kind === 'withdraw' && s.card instanceof Unit && !keep(s.card) && !canAttackNow(s.card));
        if (out >= 0) return c.tag(out, `黄龍の前に撤退: ${c.req.specs[out]?.card?.catalog.name ?? ''}`);
      }
      return c.tag(koryu, `ブラック黄龍（捨札の四聖獣 ${trashShiseiju(me)}・場の空き ${MAX_FIELD - me.field.length}）`);
    }
    // ② 四聖の殉国（ユーザー）: 捨札の四聖獣でブラック黄龍をコスト 6 以下にできない間（捨札 10 未満）だけ使う。
    //    出た時の効果が強いユニットは捨てない（捨ててよいものがデッキに無ければ使わない）
    // 捨札 10 未満だけだとほぼ毎ターン使い、デッキの四聖獣が減って弱くなった（200 試合 35%）。ブラック黄龍が手札にある時に限る
    const koryuInHand = hasId(me.hand, SHISEIJU.bKoryu) || process.env.SHISEIJU_BOOT_ANYTIME === '1';
    const short = 16 - trashShiseiju(me) > 6 && koryuInHand;
    const fodder = me.deck.some(d => isShiseiju(d) && discardRank(d) <= BOOT_MAX_RANK);
    if (short && fodder && process.env.SHISEIJU_NO_BOOT !== '1') {
      const boot = c.find(s => s.kind === 'boot' && !!s.card && BLACKS.includes(idOf(s.card)));
      if (boot >= 0) return c.tag(boot, `四聖の殉国（捨札の四聖獣 ${trashShiseiju(me)}）`);
    }
    // 展開を終えたら、倒せる相手がいる時はブラック朱雀・烈・獅子王でアタック（アタック時の効果で除去）
    const developing = c.req.specs.some(s => (s.kind === 'drive' || s.kind === 'evolve') && s.card);
    if (!developing && !off('SHISEIJU_NO_SUZAKU')) {
      const suz = c.find(s => s.kind === 'attack' && idOf(s.card) === SHISEIJU.bSuzaku);
      if (suz >= 0 && suzakuKills(me).length > 0) {
        c.memo.set('suzaku', true);
        return c.tag(suz, `ブラック朱雀でアタック（${suzakuDamage(me)} で ${suzakuKills(me)[0]?.catalog.name ?? ''} を倒せる）`);
      }
      const shi = c.find(s => s.kind === 'attack' && idOf(s.card) === SHISEIJU.shishio);
      if (shi >= 0 && theirs.length > 0) return c.tag(shi, '烈・獅子王でアタック');
    }
    return -1;
  },

  /** 雄大なる間欠泉は手札が少ない時のためのもの。手札が多いうちはトリガーゾーンに置くだけで、汎用の展開を邪魔しない */
  intercept(c) {
    // デストラクションスピアは 1 ライフダメージを受ける。ライフ 1 では使わない
    const spear = picks(c).find(p => idOf(p.card) === '1-4-246');
    if (spear && c.me.life.current <= 1 && !off('SHISEIJU_NO_SPEAR_GUARD')) {
      const pass = c.find(s => s.kind === 'pass');
      const other = picks(c).find(p => p.i !== spear.i);
      if (pass >= 0) return c.tag(pass, 'デストラクションスピアは使わない（ライフ 1）');
      if (other) return c.tag(other.i, 'デストラクションスピアは使わない（ライフ 1）');
    }
    if (!c.myTurn) return -1;
    if (process.env.SHISEIJU_NO_ACCEL === '1') return -1;
    const { me } = c;
    const cands = picks(c);
    const pass = c.find(s => s.kind === 'pass');
    const accel = cands.find(p => idOf(p.card) === SHISEIJU.accel);
    const geyser = cands.find(p => idOf(p.card) === SHISEIJU.geyser);
    // 加速装置を先に（手札を減らしてから間欠泉で引き直す）。手札 1 枚は残す（ユーザー: 1 枚になるまで捨てる）
    // 間欠泉（CP 3）が控えている時だけ 1 枚まで捨てる。それ以外は、捨ててよい四聖獣がある時に 1 回だけ CP+1
    const geyserSet = hasId(me.trigger, SHISEIJU.geyser) && me.cp.current + 1 >= 3;
    const junk = me.hand.some(h => discardRank(h) <= 1);
    if (accel && me.hand.length >= 2 && geyserSet) return c.tag(accel.i, `加速装置（間欠泉の前に手札 ${me.hand.length} 枚を減らす）`);
    if (accel && me.hand.length >= 3 && junk && c.memo.get("accel") !== turnKey(c.core)) {
      c.memo.set("accel", turnKey(c.core));
      return c.tag(accel.i, `加速装置（捨ててよい四聖獣で CP+1）`);
    }
    if (accel && !geyser && pass >= 0) return c.tag(pass, '加速装置は使わない（間欠泉がない）');
    if (geyser) {
      // 手札をすべて捨てるので、出せるブラック黄龍があるなら使わない
      const koryuReady = me.hand.some(h => idOf(h) === SHISEIJU.bKoryu && (h.currentCost <= me.cp.current || process.env.SHISEIJU_GEYSER_LOOSE !== '1'));
      const few = me.hand.length <= 2 || (me.hand.length <= 3 && !hasId(me.hand, SHISEIJU.bKoryu));
      if (few && !koryuReady) return c.tag(geyser.i, `雄大なる間欠泉（手札 ${me.hand.length} 枚を 7 枚に）`);
      if (pass >= 0 && !accel) return c.tag(pass, `間欠泉は使わない（手札 ${me.hand.length} 枚）`);
    }
    const rule = cands.find(p => idOf(p.card) === SHISEIJU.rule);
    if (rule) return c.tag(rule.i, '四神の理');
    return -1;
  },

  pickCard(c) {
    if (process.env.SHISEIJU_NO_PICK === '1') return -1;
    const { me } = c;
    const cands = picks(c);
    if (cands.length === 0) return -1;
    const src = sourceId(c);
    // 四聖の殉国（デッキから捨てる）：捨てる順の通り
    // ブラック青龍の蒼天練武（出た時。3 枚から 1 枚を手札へ）は殉国と区別する
    if (src === SHISEIJU.bSeiryu && c.req.prompt.event === 'drive' && !off('SHISEIJU_NO_SEIRYU_FIX') && cands.every(p => inDeck(me, p.card))) {
      const best = [...cands].sort((a, b) => wantRank(me, b.card) - wantRank(me, a.card))[0];
      return best ? c.tag(best.i, `蒼天練武: ${best.card.catalog.name} を手札に`) : -1;
    }
    if (BLACKS.includes(src) && cands.every(p => inDeck(me, p.card))) {
      const best = [...cands].sort((a, b) => discardRank(a.card) - discardRank(b.card))[0];
      return best ? c.tag(best.i, `四聖の殉国: ${best.card.catalog.name} を捨てる`) : -1;
    }
    // 手札から捨てる（加速装置・月虹のささめき）
    if (cands.every(p => inHand(me, p.card))) {
      const best = [...cands].sort((a, b) => discardRank(a.card) - discardRank(b.card))[0];
      return best ? c.tag(best.i, `捨てる: ${best.card.catalog.name}`) : -1;
    }
    // デッキから手札へ（月虹のささめき・ブラック青龍の 3 枚から 1 枚）
    if (cands.every(p => !inHand(me, p.card))) {
      const best = [...cands].sort((a, b) => wantRank(me, b.card) - wantRank(me, a.card))[0];
      return best ? c.tag(best.i, `手札に加える: ${best.card.catalog.name}`) : -1;
    }
    return -1;
  },

  pickUnit(c) {
    // ブラック朱雀のアタック時のダメージ：倒せる中で一番価値の高い相手
    if (sourceId(c) === SHISEIJU.bSuzaku && c.memo.get('suzaku') === true) {
      c.memo.delete('suzaku');
      const kill = suzakuKills(c.me)[0];
      const p = picks(c).find(x => x.card.id === kill?.id);
      if (p) return c.tag(p.i, `ブラック朱雀: ${p.card.catalog.name} を倒す`);
    }
    // 相手の効果で自分のユニットを選ばされる時、ブラック黄龍は最後に
    const mine = picks(c).flatMap(p => (p.card instanceof Unit && p.card.owner.id === c.me.id ? [{ i: p.i, u: p.card }] : []));
    if (mine.length < 2 || c.req.prompt.source?.owner.id === c.me.id) return -1;
    const ok = mine.filter(m => idOf(m.u) !== SHISEIJU.bKoryu);
    if (ok.length === mine.length) return -1;
    const low = [...ok].sort((a, b) => a.u.catalog.cost - b.u.catalog.cost)[0];
    return low ? c.tag(low.i, 'ブラック黄龍は残す') : -1;
  },
};

export const makeShiseiju = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(shiseijuPlaybook, strict);
