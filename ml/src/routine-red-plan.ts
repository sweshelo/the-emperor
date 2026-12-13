/**
 * 赤単ルーチンのターン内の展開の探索（ml/docs/red-mono-routine.md「ターン内の展開の探索」）。
 *
 * 手札の赤ユニットを出す順番（召喚・進化・軽減の置き方）と、効果を持つアタック（リリス・Lv3 未満のフェリア）を、
 * 最大 depth 手まで全部試し、評価が一番高い順番を返す。評価に入れるもの：
 *  - 効果で倒せる相手（ラー・リリスの 3000・フレイミーのウィルス・カーリーの起動）
 *  - このターンにアタックで取れるライフ（ブロックで負けないアタッカーだけ。リーサルは大きく加点）
 *  - 場に残る BP・引ける枚数・リリスでトリガーゾーンに置ける枚数
 *  - 使った手札の温存価値（コンボ用のフェリア・カーリー等）
 * 相手の盤面は実際の値を使う。デッキから引くカードは見積もりだけ。
 */
import type { Player } from '@/package/core/class/Player';
import { Card, Evolve, Unit } from '@/package/core/class/card';
import {
  MAX_FIELD,
  MAX_HAND,
  MAX_TRIGGER,
  driveTriggerDraws,
  idOf,
  isUnitCard,
  isVirus,
  simulateAttacks,
  units,
  type BattleUnit,
} from './routine-common';
import { RED, absorbsDamage, isRed } from './red-cards';

/** 見積もりの重み */
export const RW = {
  /** 場に残るユニットの BP 1000 あたり */
  body: 0.15,
  /** 1 枚引く */
  draw: 0.5,
  /** リリスでトリガーゾーンに置く 1 枚 */
  trigger: 0.3,
  /** 倒せなかったが BP を削った 1000 あたり */
  chip: 0.04,
  /** ライフを 1 点取る */
  life: 1.2,
  /** リーサル */
  lethal: 30,
  /** 相手の場にウィルスを置く */
  virus: 0.4,
  /** ジャンヌダルクに吸収させてしまう（BP が上がる） */
  absorb: 0.5,
} as const;

interface RMine {
  uid: string;
  id: string;
  bps: number[];
  lv: number;
  /** 恒久的な BP の増減（実際のユニットの currentBP − Lv の BP） */
  bonus: number;
  /** ターン終了時までの BP 増加（アスタロト） */
  tmp: number;
  active: boolean;
  /** 召喚したターンの行動制限（【スピードムーブ】で外れる） */
  restricted: boolean;
  noAttack: boolean;
  evolve: boolean;
  copy: boolean;
  booted: boolean;
}

interface ROpp {
  uid: string;
  bp: number;
  cost: number;
  lv: number;
  block: boolean;
  virus: boolean;
  /** 【加護】（効果で選べない） */
  blessed: boolean;
  immortal: boolean;
  shield: boolean;
  heal: boolean;
  absorb: boolean;
  /** BP が一時的に下がっている（カーリーの起動で破壊できる） */
  damaged: boolean;
}

interface RState {
  cp: number;
  hand: Card[];
  field: RMine[];
  opp: ROpp[];
  /** トリガーゾーンの赤ユニット（次の赤ユニットのコストが −1） */
  zoneMit: number;
  /** トリガーゾーンの枚数 */
  trig: number;
  redTrash: number;
  /** 相手のライフ */
  life: number;
  /** このターンに引いた枚数（手札の上限を超えて引いた分は数えない） */
  drawn: number;
  /** 次にユニットが出た時に発動して引くトリガー（ゾーン ＋ 手札から置くもの）の枚数と、引く枚数 */
  pendTrig: number;
  pendDraw: number;
  score: number;
  seq: number;
}

export type RedMove =
  | { kind: 'drive'; card: Card; spare?: Card }
  | { kind: 'evolve'; card: Card; base: string; spare?: Card }
  | { kind: 'attack'; unit: string };

export interface RedPlan {
  score: number;
  moves: RedMove[];
  /** 何もしない時の評価 */
  baseline: number;
}

interface RCtx {
  deck: number;
  /** 使った時に引く温存価値（カードID ごと） */
  keep: (id: string) => number;
  /** 今アタックしても反撃で危なくならない、場のユニット */
  attackOk: Set<string>;
}

const bpOf = (u: RMine): number => (u.bps[Math.min(Math.max(u.lv, 1), 3) - 1] ?? 0) + u.bonus;
const attackBP = (u: RMine): number => bpOf(u) + u.tmp;
const canAttack = (u: RMine): boolean => u.active && !u.noAttack && !u.restricted;
const killValue = (o: ROpp): number => (o.virus ? -0.3 : 1 + Math.min(o.cost, 7) * 0.15 + (o.lv >= 3 ? 0.3 : 0));
const ignores = (o: ROpp, dmg: number): boolean => o.immortal || o.shield || (o.heal && o.bp > dmg) || o.absorb;
const bodyValue = (field: RMine[]): number => field.reduce((a, u) => a + (Math.max(bpOf(u), 0) / 1000) * RW.body, 0);
/** アスタロトがいる時、BP 7000 以上の相手は【防御禁止】 */
const blockers = (s: RState): ROpp[] => {
  const astaroth = s.field.some(u => u.id === RED.astaroth);
  return s.opp.filter(o => o.block && !o.virus && !(astaroth && o.bp >= 7000));
};

/** n 枚引く。手札の上限（7 枚）を超える分は引けずに無駄になる */
function draw(s: RState, n: number, w: number): void {
  const room = Math.max(0, MAX_HAND - s.hand.length - s.drawn);
  const k = Math.min(n, room);
  s.drawn += k;
  s.score += k * w;
}

function cloneState(s: RState): RState {
  return { ...s, hand: [...s.hand], field: s.field.map(u => ({ ...u })), opp: s.opp.map(o => ({ ...o })) };
}

/** 進化元としての優先度（red-cards の baseScore と同じ順） */
function simBaseScore(u: RMine): number {
  if (u.evolve) return -1;
  const active = u.active ? 0.5 : 0;
  if (u.id === RED.kabuto) return (u.copy ? 6 : 5) + active;
  if (u.id === RED.wiener) return 4 + active;
  if (u.id === RED.heatDragon) return 3 + active;
  if (u.id === RED.flamey) return 2 + active;
  if (u.id === RED.feria) return 0.2;
  if (u.id === RED.kali || u.id === RED.astaroth || u.id === RED.asmodeus) return -1;
  return 1 + active;
}

/**
 * 効果ダメージ（ルーチンの対象の選び方と同じ）：効かない相手とウィルスを除き、倒せる中で BP 最大、倒せなければ BP 最大。
 * 当てられる相手がジャンヌダルク（吸収）しかいなければ、その BP が上がる
 */
function simDamage(s: RState, dmg: number): void {
  const pool = s.opp.filter(o => !o.blessed);
  if (pool.length === 0 || dmg <= 0) return;
  const real = pool.filter(o => !o.virus);
  const ok = real.filter(o => !ignores(o, dmg));
  if (ok.length === 0) {
    const harmless = pool.filter(o => !o.absorb);
    if (harmless.length > 0) return;
    const top = [...pool].sort((a, b) => b.bp - a.bp)[0];
    if (top) {
      top.bp += dmg;
      s.score -= RW.absorb;
    }
    return;
  }
  const kill = ok.filter(o => o.bp <= dmg).sort((a, b) => b.bp - a.bp)[0];
  const target = kill ?? [...ok].sort((a, b) => b.bp - a.bp)[0];
  if (!target) return;
  if (target.bp <= dmg) {
    s.score += killValue(target);
    s.opp = s.opp.filter(o => o !== target);
  } else {
    target.bp -= dmg;
    target.damaged = true;
    s.score += (dmg / 1000) * RW.chip;
  }
}

/** アスタロトの +3000：相手の壁を BP 7000 以上にして【防御禁止】、いなければ一番強い自分のアタッカー */
function astarothBuff(s: RState): void {
  const wall = s.opp
    .filter(o => o.block && !o.virus && o.bp < 7000 && o.bp + 3000 >= 7000)
    .sort((a, b) => b.bp - a.bp)[0];
  if (wall) {
    wall.bp += 3000;
    return;
  }
  const att = s.field.filter(canAttack).sort((a, b) => attackBP(b) - attackBP(a))[0];
  if (att) att.tmp += 3000;
}

/** フェリアのオーバークロック：自分以外の赤ユニットに【スピードムーブ】 */
function feriaOverclock(s: RState, feria: RMine): void {
  for (const u of s.field) if (u !== feria) u.restricted = false;
}

/** レベルを上げる。Lv3 になればオーバークロック（行動権が戻る） */
function levelUp(s: RState, u: RMine, n: number, ctx: RCtx): void {
  const before = u.lv;
  u.lv = Math.min(3, u.lv + n);
  if (u.lv === before) return;
  if (u.id === RED.lilith && ctx.deck > 0 && s.trig < MAX_TRIGGER) {
    s.trig++;
    s.score += RW.trigger;
  }
  if (before < 3 && u.lv >= 3) {
    u.active = true;
    if (u.id === RED.feria) feriaOverclock(s, u);
  }
}

/** 軽減に回してよい手札（要らない順）。exclude は今から出すカード */
const SPARE_PENALTY: Record<string, number> = {
  [RED.lilith]: 1,
  [RED.flamey]: 1,
  [RED.astaroth]: 2,
  [RED.asmodeus]: 3,
  [RED.heatDragon]: 3,
  [RED.wiener]: 3,
  [RED.kabuto]: 3,
  [RED.ra]: 4,
  [RED.kali]: 6,
  [RED.feria]: 7,
};
const KEEP_ONE: string[] = [RED.lilith, RED.astaroth, RED.asmodeus, RED.kali, RED.feria, RED.ra];

export function spareFor(hand: Card[], exclude: Card): Card | undefined {
  const count = (id: string): number => hand.filter(c => c !== exclude && idOf(c) === id).length;
  return hand
    .filter(c => c !== exclude && isRed(c) && isUnitCard(c))
    .filter(c => !KEEP_ONE.includes(idOf(c)) || count(idOf(c)) >= 2)
    .sort((a, b) => (SPARE_PENALTY[idOf(a)] ?? 5) - (SPARE_PENALTY[idOf(b)] ?? 5))[0];
}

/** 召喚・進化を 1 手進める。出せなければ undefined */
function playUnit(src: RState, move: Exclude<RedMove, { kind: 'attack' }>, ctx: RCtx): RState | undefined {
  const card = move.card;
  const id = idOf(card);
  if (move.kind === 'drive' && src.field.length >= MAX_FIELD) return undefined;
  const s = cloneState(src);
  // コストと軽減（トリガーゾーンの赤ユニットは、次に出す赤ユニットで自動的に使われる）
  let cost = card.catalog.cost;
  if (cost > 0 && s.zoneMit > 0) {
    cost--;
    s.zoneMit--;
    s.trig--;
    s.redTrash++;
  } else if (cost > s.cp && cost - 1 <= s.cp && cost > 0) {
    if (!move.spare || s.trig >= MAX_TRIGGER || !s.hand.includes(move.spare)) return undefined;
    s.hand = s.hand.filter(c => c !== move.spare);
    s.score -= ctx.keep(idOf(move.spare)) + 0.1;
    s.redTrash++;
    cost--;
  }
  if (cost > s.cp) return undefined;
  s.cp -= cost;
  s.hand = s.hand.filter(c => c !== card);
  s.score -= ctx.keep(id);

  const astarothBefore = s.field.some(u => u.id === RED.astaroth);
  const me: RMine = {
    uid: `p${s.seq++}`,
    id,
    bps: card.catalog.bp ?? [0, 0, 0],
    lv: Math.max(card.lv, 1),
    bonus: 0,
    tmp: 0,
    active: true,
    restricted: true,
    noAttack: false,
    evolve: false,
    copy: false,
    booted: false,
  };
  if (move.kind === 'evolve') {
    const base = s.field.find(u => u.uid === move.base);
    if (!base || simBaseScore(base) < 0) return undefined;
    // 進化は行動制限を受けず、進化元の行動権を引き継ぐ
    me.active = base.active;
    me.restricted = false;
    me.evolve = true;
    if (!base.copy) s.redTrash++;
    s.field = s.field.map(u => (u === base ? me : u));
  } else s.field.push(me);

  // 自身の効果
  switch (id) {
    case RED.feria:
      me.restricted = false;
      if (me.lv >= 3) feriaOverclock(s, me);
      break;
    case RED.kabuto:
      me.noAttack = true;
      if (s.field.length <= 4) s.field.push({ ...me, uid: `p${s.seq++}`, copy: true });
      break;
    case RED.wiener:
      if (ctx.deck > 0) draw(s, 1, RW.draw);
      break;
    case RED.heatDragon: {
      const lilith = s.field.find(u => u.id === RED.lilith && u.lv < 3);
      levelUp(s, lilith ?? me, 1, ctx);
      if (ctx.deck > 0) draw(s, 1, RW.draw * 0.8);
      break;
    }
    case RED.flamey:
      if (s.opp.length < MAX_FIELD && !s.opp.some(o => o.virus)) {
        s.opp.push({
          uid: `v${s.seq++}`, bp: 6000, cost: 0, lv: 1, block: false, virus: true,
          blessed: false, immortal: false, shield: false, heal: false, absorb: false, damaged: false,
        });
        s.score += RW.virus;
      }
      break;
    case RED.kali: {
      // ルーチンの対象の選び方（pickUnit）と同じ：Lv3 未満のリリス → Lv3 未満のフェリア → BP が一番大きいもの
      const target =
        s.field.find(u => u.id === RED.lilith && u.lv < 3) ??
        s.field.find(u => u.id === RED.feria && u.lv < 3) ??
        [...s.field].sort((a, b) => bpOf(b) - bpOf(a))[0];
      if (target) levelUp(s, target, 2, ctx);
      break;
    }
    case RED.astaroth:
      if (ctx.deck > 0) draw(s, 1, RW.draw);
      astarothBuff(s);
      break;
    case RED.lilith: {
      const n = ctx.deck > 0 ? Math.min(MAX_TRIGGER - s.trig, 4) : 0;
      s.trig += n;
      s.score += n * RW.trigger;
      break;
    }
    case RED.ra:
      simDamage(s, s.opp.length * 2000);
      break;
    default:
      break;
  }
  // 場の効果：アスタロト（自分のユニットが出るたび +3000）、相手の場のウィルス・焔（捨札の赤 5 枚以上で 1000 ダメージ）
  if (astarothBefore) astarothBuff(s);
  // 召喚に反応するトリガー（自身の効果の後）。発動したトリガーはゾーンから消える
  if (s.pendTrig > 0) {
    // 次のターンでも発動するので、今引ける分の価値は普通のドローより小さく見る
    if (ctx.deck > 0) draw(s, s.pendDraw, RW.draw * 0.6);
    s.trig = Math.max(0, s.trig - s.pendTrig);
    s.zoneMit = Math.min(s.zoneMit, s.trig);
    s.pendTrig = 0;
    s.pendDraw = 0;
  }
  if (s.redTrash >= 5 && s.opp.some(o => o.virus)) simDamage(s, 1000);
  return s;
}

/** 効果を持つアタック（リリスの 3000、カーリーで行動権が戻るフェリア）。ブロックで負けるなら出さない */
function playAttack(src: RState, uid: string): RState | undefined {
  const s = cloneState(src);
  const u = s.field.find(x => x.uid === uid);
  if (!u || !canAttack(u)) return undefined;
  if (u.id === RED.lilith) {
    simDamage(s, 3000);
    if (s.trig > 0) {
      s.trig--;
      s.zoneMit = Math.min(s.zoneMit, s.trig);
      s.score -= 0.1;
    }
  }
  const bl = blockers(s);
  if (bl.some(o => o.bp >= attackBP(u))) return undefined;
  u.active = false;
  if (s.life <= 1 && bl.length > 0) {
    const chump = [...bl].sort((a, b) => killValue(a) - killValue(b))[0];
    if (chump) {
      s.score += killValue(chump);
      s.opp = s.opp.filter(o => o !== chump);
    }
  } else if (s.life > 0) {
    s.life--;
    s.score += RW.life;
  }
  return s;
}

function simMoves(s: RState, ctx: RCtx): RedMove[] {
  const moves: RedMove[] = [];
  const seen = new Set<string>();
  const base = s.field
    .map(u => ({ u, sc: simBaseScore(u) }))
    .filter(x => x.sc >= 0)
    .sort((a, b) => b.sc - a.sc)[0]?.u;
  for (const c of [...s.hand].sort((a, b) => b.lv - a.lv)) {
    const id = idOf(c);
    if (!isRed(c) || !isUnitCard(c) || id === RED.asmodeus || seen.has(id)) continue;
    seen.add(id);
    // 軽減を置くのは、ゾーンに軽減が無く、1CP 足りない時だけ
    const cost = c.catalog.cost;
    const short = s.zoneMit === 0 && cost > s.cp && cost - 1 <= s.cp;
    const spare = short ? spareFor(s.hand, c) : undefined;
    const evolve = c instanceof Evolve || c.catalog.type === 'advanced_unit';
    if (evolve) {
      if (base) moves.push({ kind: 'evolve', card: c, base: base.uid, spare });
    } else moves.push({ kind: 'drive', card: c, spare });
  }
  for (const u of s.field) {
    if (!canAttack(u) || !ctx.attackOk.has(u.uid)) continue;
    if (u.id === RED.lilith || (u.id === RED.feria && u.lv < 3)) moves.push({ kind: 'attack', unit: u.uid });
  }
  return moves;
}

/** ターンの終わりの評価：カーリーの起動 → リリスの 3000 → 負けないアタッカーのアタック → 場に残る BP */
function terminal(src: RState, start: RState): number {
  const s = cloneState(src);
  for (const k of s.field) {
    if (k.id !== RED.kali || k.booted || s.cp < 1) continue;
    const target = s.opp.filter(o => o.damaged && !o.blessed && !o.virus).sort((a, b) => killValue(b) - killValue(a))[0];
    if (!target) break;
    s.score += killValue(target);
    s.opp = s.opp.filter(o => o !== target);
    s.cp--;
  }
  for (const u of s.field) if (u.id === RED.lilith && canAttack(u)) simDamage(s, 3000);
  const bl = blockers(s);
  const toBattle = (u: RMine): BattleUnit => ({ id: u.uid, bp: attackBP(u), value: 1 });
  const safe = s.field.filter(u => canAttack(u) && !bl.some(o => o.immortal || o.bp >= attackBP(u))).map(toBattle);
  const res = simulateAttacks(
    safe,
    bl.map(o => ({ id: o.uid, bp: o.bp, value: killValue(o) })),
    s.life
  );
  let v = s.score + (s.life - Math.max(res.hp, 0)) * RW.life;
  if (res.hp <= 0) v += RW.lethal;
  return v + bodyValue(s.field) - bodyValue(start.field);
}

function search(s: RState, start: RState, ctx: RCtx, depth: number): { score: number; moves: RedMove[] } {
  const none: RedMove[] = [];
  let best = { score: terminal(s, start), moves: none };
  if (depth <= 0 || s.life <= 0) return best;
  for (const m of simMoves(s, ctx)) {
    const next = m.kind === 'attack' ? playAttack(s, m.unit) : playUnit(s, m, ctx);
    if (!next) continue;
    const r = search(next, start, ctx, depth - 1);
    if (r.score > best.score + 1e-9) best = { score: r.score, moves: [m, ...r.moves] };
  }
  return best;
}

export interface RedPlanOptions {
  depth?: number;
  hand?: Card[];
  keep: (id: string) => number;
  /** 反撃で危なくならずにアタックできる場のユニット（attackKeepsSafe） */
  attackOk: Set<string>;
}

/** このターンの展開を探索する */
export function planRedTurn(me: Player, opts: RedPlanOptions): RedPlan {
  const field: RMine[] = units(me.field).map(u => ({
    uid: u.id,
    id: idOf(u),
    bps: u.catalog.bp ?? [0, 0, 0],
    lv: Math.max(u.lv, 1),
    bonus: u.currentBP - (u.catalog.bp?.[Math.min(Math.max(u.lv, 1), 3) - 1] ?? 0),
    tmp: 0,
    active: u.active,
    restricted: u.hasKeyword('行動制限'),
    noAttack: u.hasKeyword('攻撃禁止'),
    evolve: u instanceof Evolve,
    copy: u.isCopy,
    booted: u.isBooted,
  }));
  const opp: ROpp[] = units(me.opponent.field).map((u: Unit) => ({
    uid: u.id,
    bp: u.currentBP,
    cost: u.catalog.cost,
    lv: u.lv,
    block: u.active && !u.hasKeyword('防御禁止'),
    virus: isVirus(u),
    blessed: u.hasKeyword('加護'),
    immortal: u.hasKeyword('不滅'),
    shield: u.hasKeyword('秩序の盾'),
    heal: u.hasKeyword('王の治癒力'),
    absorb: absorbsDamage(u),
    damaged: u.bp > u.currentBP,
  }));
  // 召喚に反応して引くトリガー：ゾーンにあるもの ＋ 手札から出す前に置くもの（ルーチンは出す前に置く）
  const hand = [...(opts.hand ?? me.hand)];
  const zoneTrig = me.trigger.filter(c => driveTriggerDraws(c) > 0);
  const free = MAX_TRIGGER - me.trigger.length;
  const handTrig = hand.filter(c => driveTriggerDraws(c) > 0).slice(0, Math.max(free, 0));
  const start: RState = {
    cp: me.cp.current,
    hand: hand.filter(c => !handTrig.includes(c)),
    field,
    opp,
    zoneMit: me.trigger.filter(c => isRed(c) && isUnitCard(c)).length,
    trig: me.trigger.length + handTrig.length,
    redTrash: me.trash.filter(isRed).length,
    life: me.opponent.life.current,
    drawn: 0,
    pendTrig: zoneTrig.length + handTrig.length,
    pendDraw: [...zoneTrig, ...handTrig].reduce((n, c) => n + driveTriggerDraws(c), 0),
    score: 0,
    seq: 0,
  };
  const ctx: RCtx = { deck: me.deck.length, keep: opts.keep, attackOk: opts.attackOk };
  const baseline = terminal(start, start);
  const r = search(start, start, ctx, opts.depth ?? 5);
  return { score: r.score, moves: r.moves, baseline };
}
