/**
 * キングオブキングス（kok / kok-rp / kok-rp-dakki）の playbook。考え方は ml/docs/deck-routines.md §キングオブキングス。
 *
 * キングオブキングス（IC・0・5 回使える）は、ユニットが出るたびに「全てのユニットからランダムで 1 体に 1000 ダメージ」を 5 回。
 * 味方も巻き込むので、使うかは盤面からの期待値で決める（kokValue）。エンジンでは破壊されたユニットも、5 回の間は場に残って
 * 対象に選ばれる（damage.ts の leaving。外れ弾になる）ので、その通りに数える。
 *
 * - 相手のユニット：倒せば +価値。ダメージが通らない相手（【不滅】【秩序の盾】など）は外れ弾
 * - 自分のユニット：倒されれば −価値。ただしフェニックス・ニケは破壊されると相手全体に 1000 ダメージを撒いて手札に戻るので得
 * - ビッグマシンはインターセプトが発動するたびに基本 BP +2000（ダメージの前に上がる）
 * - 神慌意乱がトリガーゾーンにあれば、相手にダメージが通った時に 2000 の追撃と赤のインターセプトのセット（ループの種）
 * - ガープが場にいて、キングオブキングスが Lv3 なら、発動のたびに相手を 1 体破壊する（赤紫）
 * - 1 回使うと残り回数が減る（5 回で捨札）ので、その分を引く
 *
 * ほか: 人身御供は相手の盤面が自分よりはっきり大きい時だけ。ガープの回収はキングオブキングス（Lv3 になる）を優先。
 * シュネーヴィッツェン ② は割に合う時だけ。妲己 ① は相手がいれば。
 */
import { Unit } from '@/package/core/class/card';
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { DeckRoutineAgent, MULLIGAN_PATIENCE, enteringUnit, hasId, isFirst, options, picks, sourceId, type PlayContext, type Playbook } from './routine-deck';
import { MAX_TRIGGER, canAttackNow, canBlock, lethalAttacker } from './routine-common';
import { idOf, ignoresDamage, realUnits, units } from './routine-common';

export const KOK = {
  bigMachine: '2-0-104',
  ra: '2-1-005',
  leia: '2-2-003',
  echidna: '2-2-005',
  alice: '2-3-105',
  asmo: '2-3-107',
  nike: 'PR-021',
  anemone: 'PR-199',
  wiener: 'SP-001',
  panic: 'PR-234',
  kok: 'PR-237',
  sacrifice: '1-2-068',
  spear: '1-4-246',
  collector: '2-2-038',
  dowsing: '2-1-027',
  momoka: '1-3-204',
  draco: '2-0-027',
  nephthys: '2-1-125',
  schnee: '2-3-135',
  garp: '2-3-230',
  lost: 'PR-220',
  carnage: '2-2-059',
  dakki: '2-3-026',
};

/** ユニットの価値（倒す・倒される時の重み） */
const worth = (u: Unit): number => 1 + u.catalog.cost * 0.25 + (u.lv - 1) * 0.5;

/** 1 回使う時の損（残り回数が減る） */
const USE_COST = 0.3;
const SAMPLES = 400;

/** 決まった乱数（同じ盤面なら同じ見積もりにする。ルーチンの判断が試合の乱数を消費しないように） */
function lcg(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * キングオブキングスを今使った時の期待値（相手の損 − 自分の損 − 使用回数の損）。
 * kokCard は使うかを聞かれているカード（Lv を見る）
 */
export function kokValue(
  me: Player,
  kokCard: Card | undefined,
  /** 先に撃つカーネージ（対象にオーバーヒート＋1500）。対象選びの比較に使う */
  pre?: { target: Unit; damage: number },
  /** 自分のターンか（このターンの残りで倒し切れるかの見積もりに使う） */
  myTurn = true
): { value: number; why: string } {
  const all = [...units(me.field), ...units(me.opponent.field)];
  if (all.length === 0) return { value: -USE_COST, why: '場にユニットがいない' };
  const opp = units(me.opponent.field);
  if (realUnits(opp).length === 0) return { value: -1, why: '相手のユニットがいない' };
  const panic = hasId(me.trigger, KOK.panic);
  const garp = units(me.field).some(u => idOf(u) === KOK.garp) && (kokCard?.lv ?? 1) >= 3;
  const rand = lcg(all.length * 7919 + all.reduce((a, u) => a + u.currentBP, 0));
  // ダメージはターン終了時に戻る。倒し切れなかったダメージは、このターンの残りで倒し切れる見込みの分だけ数える（ユーザー）
  const room = 5 - me.field.length;
  const drivesLeft = myTurn
    ? Math.min(room, me.hand.filter(h => (h.catalog.type === 'unit' || h.catalog.type === 'advanced_unit') && h.currentCost <= me.cp.current).length)
    : 0;
  const kokLeft = hasId(me.trigger, KOK.kok) ? drivesLeft : 0;
  const raShot = myTurn && me.hand.some(h => idOf(h) === KOK.ra && h.currentCost <= me.cp.current) && room > 0 ? opp.length * 2000 : 0;
  const attackers = myTurn ? units(me.field).filter(canAttackNow) : [];
  const blockers = myTurn ? [] : units(me.field).filter(canBlock);
  let total = 0;
  for (let n = 0; n < SAMPLES; n++) {
    const hp = new Map<string, number>();
    // ビッグマシンはインターセプトが発動するたびに +2000（カーネージを先に撃てば 2 回分）
    const grow = pre ? 4000 : 2000;
    for (const u of all) hp.set(u.id, u.currentBP + (u.owner.id === me.id && idOf(u) === KOK.bigMachine ? grow : 0));
    const hot = (u: Unit): boolean => u.hasKeyword('オーバーヒート') || u.id === pre?.target.id;
    const dmg = (u: Unit, d: number): number => (hot(u) ? d * 2 : d);
    let hitEnemy = false;
    if (pre && !ignoresDamage(pre.target, pre.damage)) {
      hp.set(pre.target.id, (hp.get(pre.target.id) ?? 0) - dmg(pre.target, pre.damage));
      hitEnemy = true;
    }
    for (let k = 0; k < 5; k++) {
      const t = all[Math.floor(rand() * all.length)];
      if (!t) continue;
      const left = hp.get(t.id) ?? 0;
      if (left <= 0 || ignoresDamage(t, 1000)) continue;
      hp.set(t.id, left - dmg(t, 1000));
      if (t.owner.id !== me.id) hitEnemy = true;
    }
    let v = 0;
    let nikes = 0;
    for (const u of all) {
      if ((hp.get(u.id) ?? 0) > 0) continue;
      if (u.owner.id === me.id) {
        if (idOf(u) === KOK.nike) nikes++;
        else v -= worth(u);
      } else v += worth(u);
    }
    // ニケ：相手全体に 1000 ずつ（生き残りで 1000 以下なら倒れる）。手札に戻るので損なし
    if (nikes > 0) {
      for (const u of opp) {
        const left = hp.get(u.id) ?? 0;
        // ダメージはターン終了時に戻るので、倒し切れないダメージは数えない
        if (left > 0 && !ignoresDamage(u, 1000) && left <= dmg(u, 1000) * nikes) {
          v += worth(u);
          hp.set(u.id, 0);
        }
      }
    }
    // 神慌意乱: 相手にダメージが通れば、2000 の追撃（倒し切れる相手がいる時だけ価値）と赤インターセプトのセット（0.4）
    if (panic && hitEnemy) {
      v += 0.4;
      const finish = opp
        .filter(u => (hp.get(u.id) ?? 0) > 0 && !ignoresDamage(u, 2000) && (hp.get(u.id) ?? 0) <= dmg(u, 2000))
        .sort((x, y) => worth(y) - worth(x))[0];
      if (finish) {
        v += worth(finish);
        hp.set(finish.id, 0);
      }
    }
    v += followUp(opp, hp, all.length, { kokLeft, raShot, attackers, blockers, dmg });
    total += v;
  }
  let value = total / SAMPLES - USE_COST;
  const parts = [`期待値 ${(value + USE_COST).toFixed(2)}`];
  if (garp) {
    const best = [...realUnits(opp)].sort((a, b) => worth(b) - worth(a))[0];
    if (best) value += worth(best);
    parts.push('ガープの破壊');
  }
  if (panic) parts.push('神慌意乱');
  return { value, why: parts.join('・') };
}

/**
 * 倒し切れずに残った相手が、このターンの残りで倒し切れる見込み（価値 × 見込み）。1 体につき一番見込みの高い手段だけ数える。
 * - 残りの召喚で KoK がもう一度動く: 1 回につき 5 発が場の全員に散る
 * - ラー（出せるなら 1 体に 相手の数 × 2000）: 1 体だけ
 * - 戦闘: ダメージで BP が下がって、自分のアタッカー（自分のターン）・ブロッカー（相手のターン）が勝てるようになった
 */
function followUp(
  opp: Unit[],
  hp: Map<string, number>,
  n: number,
  r: { kokLeft: number; raShot: number; attackers: Unit[]; blockers: Unit[]; dmg: (u: Unit, d: number) => number }
): number {
  let v = 0;
  let raUsed = false;
  const hurt = opp
    .filter(u => (hp.get(u.id) ?? 0) > 0 && (hp.get(u.id) ?? 0) < u.currentBP)
    .sort((x, y) => worth(y) - worth(x));
  for (const u of hurt) {
    const left = hp.get(u.id) ?? 0;
    let p = 0;
    if (r.kokLeft > 0 && !ignoresDamage(u, 1000)) {
      const need = Math.ceil(left / r.dmg(u, 1000));
      const hits = (r.kokLeft * 5) / Math.max(n, 1);
      p = Math.max(p, Math.min(1, hits / need));
    }
    if (!raUsed && r.raShot > 0 && !ignoresDamage(u, r.raShot) && left <= r.dmg(u, r.raShot)) p = Math.max(p, 1);
    const newly = (mine: Unit[]): boolean => mine.some(m => m.currentBP > left && m.currentBP <= u.currentBP);
    if (newly(r.attackers)) p = Math.max(p, 0.5);
    if (newly(r.blockers)) p = Math.max(p, 0.3);
    if (p >= 1 && r.raShot > 0 && left <= r.dmg(u, r.raShot)) raUsed = true;
    v += worth(u) * p;
  }
  return v;
}

/** 捨札のユニットの種族の数（至上のコレクターは 8 種族以上で発動） */
export function trashSpecies(me: Player, extra: Card[] = []): number {
  const set = new Set<string>();
  for (const c of [...me.trash, ...extra]) if (c instanceof Unit || c.catalog.type === 'unit' || c.catalog.type === 'advanced_unit') for (const sp of c.catalog.species ?? []) set.add(sp);
  return set.size;
}
const COLLECTOR_SPECIES = 8;

/** 盤面の価値の合計（人身御供の判断） */
const boardWorth = (cs: Card[]): number => realUnits(cs).reduce((a, u) => a + worth(u), 0);

const RED = 1;
/** 破壊されると得をする自分のユニット（ニケ: 相手全体 1000・手札へ / ドラコ: 捨札のインターセプト回収・紫+1 / ネフティス: 進化ユニット（ラー）を引く・紫+1） */
const FODDER: string[] = [KOK.nike, KOK.draco, KOK.nephthys];
const isRed = (card: Card | undefined): boolean => card?.catalog.color === RED;
/** 自分の場に赤のユニットがいる（キングオブキングス・神慌意乱は赤のインターセプトなので、これが無いと撃てない） */
const redOnField = (me: Player): boolean => units(me.field).some(u => isRed(u));
const isUnitCard = (card: Card): boolean => card.catalog.type === 'unit' || card.catalog.type === 'advanced_unit';

/**
 * ガープの計画（ユーザー）: 捨札のキングオブキングスをガープで Lv3 にして拾い、残りの召喚で「Lv3 KoK ×（召喚の数）＋ ガープの破壊」。
 * 捨札に無ければ手札のキングオブキングスを捨ててから。【秩序の盾】のようにダメージが通らない相手も、ガープの破壊なら除ける。
 * 返すのは次の一手（捨てる / ガープを出す）。条件: ガープを今出せる・トリガーゾーンに空き・ガープの後にもう 1 体出せる（赤がいなければ赤）
 */
function garpPlan(c: PlayContext): number {
  const { me } = c;
  if (realUnits(me.opponent.field).length === 0) return -1;
  if (me.trigger.length >= MAX_TRIGGER) return -1;
  const garpAt = c.find(s => s.kind === 'drive' && idOf(s.card) === KOK.garp);
  const garp = c.req.specs[garpAt]?.card;
  if (garpAt < 0 || !garp) return -1;
  const room = 5 - me.field.length;
  const cpAfter = me.cp.current - garp.currentCost;
  const followers = me.hand.filter(h => h.id !== garp.id && isUnitCard(h) && h.currentCost <= cpAfter);
  const follow = redOnField(me) ? followers.length > 0 : followers.some(h => isRed(h));
  if (room < 2 || !follow) return -1;
  if (me.trash.some(t => idOf(t) === KOK.kok)) return c.tag(garpAt, 'ガープ: 捨札のキングオブキングスを Lv3 でセット（このあと召喚するたびに破壊）');
  const discard = c.find(s => s.kind === 'discard' && idOf(s.card) === KOK.kok);
  if (discard >= 0) return c.tag(discard, 'ガープのためにキングオブキングスを手札から捨てる');
  return -1;
}

function kokDecision(c: PlayContext): { ok: boolean; why: string } {
  const card = picks(c).find(p => idOf(p.card) === KOK.kok)?.card;
  const { value, why } = kokValue(c.me, card, undefined, c.myTurn);
  const entering = enteringUnit(c.core);
  const who = entering ? `（出たのは${entering.owner.id === c.me.id ? '自分' : '相手'}の ${entering.catalog.name}）` : '';
  return { ok: value > 0, why: `${why}${who} → ${value.toFixed(2)}` };
}

export const kokPlaybook: Playbook = {
  name: 'routine-kok',
  deck: 'kok',
  wantsDiscard: true,

  /** マリガン（ユーザー）: (キングオブキングス or 神慌意乱) ＋ (ニケ or ビッグマシン) */
  mulligan(c, tries) {
    if (tries >= MULLIGAN_PATIENCE) return undefined;
    const h = c.me.hand;
    return (hasId(h, KOK.kok) || hasId(h, KOK.panic)) && (hasId(h, KOK.nike) || hasId(h, KOK.bigMachine));
  },

  /**
   * 序盤（ユーザー）: 初手から KoK を狙う。キングオブキングス・神慌意乱を先にトリガーゾーンへ置き、
   * 先攻ならニケ、後攻ならビッグマシンを優先して出す
   */
  main(c) {
    const { me, core } = c;
    // 至上のコレクター（ユーザー）: トリガーゾーンにあり、手札を 1 枚捨てれば捨札が 8 種族になるなら捨てる（ターン終了時に 2 枚引ける）。
    // 今の CP で出せるカード・キングオブキングス・神慌意乱は捨てない
    // 捨てるより、軽減としてトリガーゾーンに置く（ユーザー。軽減で使えば捨札に行き、種族も足せる）。置けない時だけ捨てる
    if (hasId(me.trigger, KOK.collector) && trashSpecies(me) < COLLECTOR_SPECIES && me.trigger.length >= MAX_TRIGGER) {
      const cands = c.req.specs.flatMap((s, i) =>
        s.kind === 'discard' && s.card && trashSpecies(me, [s.card]) >= COLLECTOR_SPECIES &&
        idOf(s.card) !== KOK.kok && idOf(s.card) !== KOK.panic && s.card.currentCost > me.cp.current ? [{ i, card: s.card }] : []
      );
      const pick = cands.sort((a, b) => a.card.catalog.cost - b.card.catalog.cost)[0];
      if (pick) return c.tag(pick.i, `コレクターのために捨てる: ${pick.card.catalog.name}（捨札 ${trashSpecies(me)} → ${trashSpecies(me, [pick.card])} 種族）`);
    }
    const g = garpPlan(c);
    if (g >= 0) return g;
    // キングオブキングスがトリガーゾーンにあるのに赤のユニットがいない: 赤のユニットを先に出す（それ自身の登場から撃てる）
    if (hasId(me.trigger, KOK.kok) && !redOnField(me) && realUnits(me.opponent.field).length + units(me.field).length > 0) {
      const reds = c.req.specs.flatMap((s, i) => (s.kind === 'drive' && isRed(s.card) && s.card ? [{ i, card: s.card }] : []));
      const r = reds.sort((a, b) => a.card.currentCost - b.card.currentCost)[0];
      if (r) return c.tag(r.i, `赤を先に出す（キングオブキングスを撃てるように）: ${r.card.catalog.name}`);
    }
    if (core.round > 2) return -1;
    if (me.trigger.length < MAX_TRIGGER) {
      for (const id of [KOK.kok, KOK.panic]) {
        if (hasId(me.trigger, id)) continue;
        const i = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === id);
        if (i >= 0) return c.tag(i, `序盤: ${id === KOK.kok ? 'キングオブキングス' : '神慌意乱'}を先に置く`);
      }
    }
    const order: string[] = isFirst(core, me) ? [KOK.nike, KOK.bigMachine] : [KOK.bigMachine, KOK.nike];
    if (units(me.field).some(u => order.includes(idOf(u)))) return -1;
    for (const id of order) {
      const i = c.find(s => s.kind === 'drive' && idOf(s.card) === id);
      if (i >= 0) return c.tag(i, `序盤: ${id === KOK.nike ? 'ニケ（先攻）' : 'ビッグマシン（後攻）'}`);
    }
    return -1;
  },

  intercept(c) {
    const { me } = c;
    const cands = picks(c);
    const collector = cands.find(p => idOf(p.card) === KOK.collector);
    if (collector) return c.tag(collector.i, `至上のコレクター（捨札 ${trashSpecies(me)} 種族を山札に戻して 2 枚）`);
    // カーネージ（オーバーヒート＋1500）を先に：キングオブキングスの 1000 が 2 倍になる
    const carnage = cands.find(p => idOf(p.card) === KOK.carnage);
    if (carnage && realUnits(me.opponent.field).length > 0) return c.tag(carnage.i, 'カーネージ（オーバーヒートを先に）');
    const kok = cands.find(p => idOf(p.card) === KOK.kok);
    if (kok) {
      const d = kokDecision(c);
      if (d.ok) return c.tag(kok.i, `キングオブキングス: ${d.why}`);
    }
    // 神慌意乱：効果ダメージの追撃。相手に対象がいれば使う（デッキの赤インターセプトもトリガーゾーンへ）
    const panic = cands.find(p => idOf(p.card) === KOK.panic);
    if (panic) return c.tag(panic.i, '神慌意乱');
    const sac = cands.find(p => idOf(p.card) === KOK.sacrifice);
    if (sac) {
      const theirs = boardWorth(me.opponent.field);
      const mine = boardWorth(me.field);
      if (theirs >= mine + 2.5) return c.tag(sac.i, `人身御供（相手の盤面 ${theirs.toFixed(1)} ＞ 自分 ${mine.toFixed(1)}）`);
    }
    if (kok) {
      const pass = c.find(s => s.kind === 'pass');
      // 他に使うものがなければ見送り（汎用ルーチンがキングオブキングスを選ばないよう、ここで決める）
      if (cands.length === 1 && pass >= 0) return c.tag(pass, `キングオブキングスは使わない: ${kokDecision(c).why}`);
    }
    return -1;
  },

  /** 汎用ルーチンがキングオブキングス・人身御供を勝手に使わないようにする。ビッグマシンは他に壁がいなければアタックしない */
  restrict(c, s) {
    // 紫ゲージ（ユーザー）: ゲージはタイニードラコ・ネフティスの破壊時とカーネージで稼ぐ。
    // シュネーヴィッツェンは ② で消せる相手がいる時、妲己は紫 4 以上か、起動で壊せる稼ぎ役（ニケ・ドラコ・ネフティス）がいて紫 2 以上の時
    // （ほかに出せるユニットが無ければ出してよい）
    if (c.req.ctx === 'main' && s.kind === 'drive' && s.card && (idOf(s.card) === KOK.schnee || idOf(s.card) === KOK.dakki)) {
      const purple = c.me.purple ?? 0;
      const ok = idOf(s.card) === KOK.schnee
        ? purple > 0 && realUnits(c.me.opponent.field).some(u => u.catalog.cost <= purple)
        : purple >= 4 || (purple >= 2 && units(c.me.field).some(u => FODDER.includes(idOf(u))));
      const others = c.req.specs.some(o => o.kind === 'drive' && o.card && idOf(o.card) !== KOK.schnee && idOf(o.card) !== KOK.dakki);
      if (!ok && others) return false;
    }
    if (c.req.ctx === 'main' && s.kind === 'attack' && s.card instanceof Unit && idOf(s.card) === KOK.bigMachine) {
      const self = s.card;
      const otherWalls = units(c.me.field).filter(u => u.id !== self.id && canBlock(u)).length;
      return otherWalls > 0 || lethalAttacker(c.me) !== undefined || realUnits(c.me.opponent.field).length === 0;
    }
    if (c.req.ctx !== 'intercept' || s.kind !== 'pick') return true;
    const id = idOf(s.card);
    if (id === KOK.kok) return kokDecision(c).ok;
    if (id === KOK.sacrifice) return boardWorth(c.me.opponent.field) >= boardWorth(c.me.field) + 2.5;
    return true;
  },

  /** ブロック（ユーザー）: タイニードラコ・ネフティスは破壊時に得をするので、優先して壁にする */
  block(c) {
    for (const id of [KOK.draco, KOK.nephthys]) {
      const p = picks(c).find(x => idOf(x.card) === id);
      if (p) return c.tag(p.i, `${p.card.catalog.name} でブロック（破壊時: ${id === KOK.draco ? 'インターセプト回収' : 'ラーを引く'}・紫+1）`);
    }
    return -1;
  },

  /** ガープの回収：キングオブキングス（Lv3 で発動のたびにガープが破壊）→ 神慌意乱 → カーネージ */
  pickCard(c) {
    if (sourceId(c) !== KOK.garp) return -1;
    const rank: Record<string, number> = { [KOK.kok]: 3, [KOK.panic]: 2, [KOK.carnage]: 1 };
    const best = [...picks(c)].sort((a, b) => (rank[idOf(b.card)] ?? 0) - (rank[idOf(a.card)] ?? 0))[0];
    return best ? c.tag(best.i, `ガープ: ${best.card.catalog.name} を Lv+2 でセット`) : -1;
  },

  option(c) {
    const { me } = c;
    const opts = options(c);
    const at = (o: number): number => opts.find(x => x.opt === o)?.i ?? -1;
    const src = sourceId(c);
    if (src === KOK.schnee) {
      const purple = me.purple ?? 0;
      const hit = realUnits(me.opponent.field).filter(u => u.catalog.cost <= purple);
      const w = hit.reduce((a, u) => a + worth(u), 0);
      // ゲージを全部使うので、2 体以上か、重い相手（価値 2.5 以上）を消せる時だけ
      if (hit.length >= 2 || w >= 2.5) return c.tag(at(1), `シュネーヴィッツェン ②: ${hit.length} 体を破壊（紫 ${purple}）`);
      return c.tag(at(0), `シュネーヴィッツェン ①（破壊できる相手 ${hit.length} 体・紫 ${purple}）`);
    }
    if (src === KOK.dakki) {
      return realUnits(me.opponent.field).length > 0 ? c.tag(at(0), '妲己 ①: 相手 2 体を消滅') : c.tag(at(1), '妲己 ②: 味方の強化');
    }
    return -1;
  },

  pickUnit(c) {
    const { me: owner } = c;
    // カーネージの対象（ユーザー）: オーバーヒートで 1500 が 3000 になる。倒せる中で価値最大、倒せなければ BP の高い相手
    // （オーバーヒートで、この後のキングオブキングスの 1000 が 2000 になる）
    if (sourceId(c) === KOK.carnage) {
      const theirs = picks(c).flatMap(p => (p.card instanceof Unit && p.card.owner.id !== owner.id ? [{ i: p.i, u: p.card }] : []));
      const ok = theirs.filter(t => !ignoresDamage(t.u, 1500));
      const pool = ok.length ? ok : theirs;
      if (pool.length === 0) return -1;
      // ① このあと KoK を撃てる（トリガーゾーンにあり、赤のユニットが場にいる）: 対象ごとに カーネージ → KoK を模擬して比べる
      const kokCard = owner.trigger.find(t => idOf(t) === KOK.kok);
      if (kokCard && units(owner.field).some(u => u.catalog.color === 1)) {
        const scored = pool.map(t => ({ ...t, v: kokValue(owner, kokCard, { target: t.u, damage: 1500 }, c.myTurn).value }));
        const best = scored.sort((x, y) => y.v - x.v)[0];
        if (best) return c.tag(best.i, `カーネージ: ${best.u.catalog.name}（この後の KoK まで見た期待値 ${best.v.toFixed(2)}）`);
      }
      // ② 撃てない: 手元のダメージ（神慌意乱の追撃 2000・出せるラー）が 2 倍になって倒せる相手 → 3000 で倒せる相手 → BP の高い相手
      const panic = hasId(owner.trigger, KOK.panic) ? 2000 : 0;
      const raReady = owner.hand.some(h => idOf(h) === KOK.ra && h.currentCost <= owner.cp.current);
      const ra = raReady ? units(owner.opponent.field).length * 2000 : 0;
      const reach = 3000 + Math.max(panic, ra) * 2;
      const byWorth = (x: { u: Unit }, y: { u: Unit }): number => worth(y.u) - worth(x.u);
      const combo = pool.filter(t => t.u.currentBP <= reach).sort(byWorth)[0];
      const kill = pool.filter(t => t.u.currentBP <= 3000).sort(byWorth)[0];
      const big = [...pool].sort((x, y) => y.u.currentBP - x.u.currentBP)[0];
      const t = combo ?? kill ?? big;
      const why = combo ? `追撃（${reach}）で倒す` : kill ? '3000 で倒す' : '高 BP にオーバーヒート';
      return t ? c.tag(t.i, `カーネージ: ${t.u.catalog.name}（${why}）`) : -1;
    }
    // ガープの破壊: ダメージの通らない相手（【秩序の盾】など）→ 価値の高い相手
    if (sourceId(c) === KOK.garp) {
      const theirs = picks(c).flatMap(p => (p.card instanceof Unit && p.card.owner.id !== owner.id ? [{ i: p.i, u: p.card }] : []));
      const t = theirs.sort((x, y) => Number(ignoresDamage(y.u, 1000)) - Number(ignoresDamage(x.u, 1000)) || worth(y.u) - worth(x.u))[0];
      if (t) return c.tag(t.i, `ガープ: ${t.u.catalog.name} を破壊${ignoresDamage(t.u, 1000) ? '（ダメージが通らない）' : ''}`);
    }
    // 妲己の起動（自分のユニットを破壊する）はニケ（相手全体に 1000・手札に戻る）を先に
    const { me } = c;
    if (sourceId(c) !== KOK.dakki) return -1;
    const all = picks(c);
    const mine = all.flatMap(p => (p.card instanceof Unit && p.card.owner.id === me.id ? [{ i: p.i, u: p.card }] : []));
    if (mine.length === 0 || mine.length !== all.length) return -1;
    for (const id of FODDER) {
      const f = mine.find(m => idOf(m.u) === id);
      if (f) return c.tag(f.i, `妲己の起動: ${f.u.catalog.name} を破壊（破壊時の効果）`);
    }
    return -1;
  },
};

export const makeKok = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(kokPlaybook, strict);
