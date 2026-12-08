/**
 * ルール型エージェント（ルーチン）のデッキに依らない部分。
 * 赤単（routine.ts）と緑単（routine-green.ts）から使う。
 *
 * - ユニットの状態の判定（ブロックできるか・アタックできるか）
 * - 相手ターンのブロック判断（このターンの残りのアタックまで進めて比べる）
 * - 反撃の見込み（アタックしてよいか・ブロッカーを残すか）
 */
import type { Player } from '@/package/core/class/Player';
import { Card, Evolve, Unit } from '@/package/core/class/card';
import type { DecisionRequest } from './agents';

export const MAX_FIELD = 5;
export const MAX_TRIGGER = 4;
export const MAX_HAND = 7;

export const idOf = (c: Card | undefined): string => c?.catalog.id ?? '';
export const isUnitCard = (c: Card): boolean => c.catalog.type === 'unit' || c.catalog.type === 'advanced_unit';
export const canBlock = (u: Unit): boolean => u.active && !u.hasKeyword('防御禁止');
export const canAttackNow = (u: Unit): boolean =>
  u.active && !u.hasKeyword('攻撃禁止') && !u.hasKeyword('行動制限');
export const units = (cs: Card[]): Unit[] => cs.flatMap(c => (c instanceof Unit ? [c] : []));


/** ダメージ対象の選び方：倒せる中で BP 最大、倒せなければ BP 最大 */
export function pickDamageTarget(targets: Unit[], dmg: number): Unit | undefined {
  const usable = targets.filter(u => !u.hasKeyword('不滅'));
  const pool = usable.length ? usable : targets;
  const killable = pool.filter(u => u.currentBP <= dmg);
  const byBP = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
  return (killable.length ? killable : pool).sort(byBP)[0];
}

/** ブロックの評価に使うユニットの要約 */
export interface BattleUnit {
  id: string;
  bp: number;
  /** 失った・倒した時の価値 */
  value: number;
}

/**
 * 連続するアタックを、ブロック側が「勝てるブロック」だけをし、ライフが尽きる時だけ受け止めるとして進める。
 * ブロックしたユニットは行動権を失わないので、勝ち残れば次のアタックもブロックできる。
 * アタックは BP の高い順に来ると仮定する。score はブロック側から見た損得（倒した価値 − 失った価値 − 受けたダメージ）。
 */
export function simulateAttacks(
  attackers: BattleUnit[],
  blockers: BattleUnit[],
  life: number
): { hp: number; score: number; alive: BattleUnit[] } {
  let score = 0;
  let hp = life;
  let alive = [...blockers];
  for (const att of [...attackers].sort((a, b) => b.bp - a.bp)) {
    if (hp <= 0) break;
    const win = alive.filter(u => u.bp > att.bp).sort((a, b) => a.bp - b.bp)[0];
    const chump = hp <= 1 ? [...alive].sort((a, b) => a.value - b.value)[0] : undefined;
    const b = win ?? chump;
    if (b) {
      if (b.bp >= att.bp) score += att.value;
      if (b.bp <= att.bp) {
        score -= b.value;
        alive = alive.filter(u => u.id !== b.id);
      }
      continue;
    }
    hp--;
    score -= hp <= 2 ? 1.5 : 1;
  }
  return { hp, score, alive };
}

/**
 * 相手ターンのブロック判断を、このターンの残りのアタックまで見て評価する（大きいほど良い）。
 * - blocker: 今のアタックをブロックするユニット（undefined はブロックしない）
 * - others: このあとアタックしてくる相手のユニット
 */
export function evaluateBlock(
  blocker: BattleUnit | undefined,
  attacker: BattleUnit,
  mine: BattleUnit[],
  others: BattleUnit[],
  life: number
): number {
  let score = 0;
  let hp = life;
  let alive = [...mine];
  if (blocker) {
    if (blocker.bp >= attacker.bp) score += attacker.value;
    if (blocker.bp <= attacker.bp) {
      score -= blocker.value;
      alive = alive.filter(u => u.id !== blocker.id);
    }
  } else {
    hp--;
    score -= hp <= 2 ? 1.5 : 1;
  }
  const rest = simulateAttacks(others, alive, hp);
  score += rest.score;
  if (rest.hp <= 0) score -= 1000;
  return score;
}

/** ブロック・反撃の評価に使うユニットの価値（コスト・進化・複製を考える） */
export const unitValue = (u: Unit): number => 0.6 + 0.1 * (u.catalog.cost + (u instanceof Evolve ? 3 : 0) - (u.isCopy ? 1 : 0));
export const toBattle = (u: Unit): BattleUnit => ({ id: u.id, bp: u.currentBP, value: unitValue(u) });
/** 相手の次のターンにアタックできるか（【攻撃禁止】【呪縛】・ウィルスは除く） */
export const canAttackNextTurn = (u: Unit): boolean =>
  !u.hasKeyword('攻撃禁止') && !u.hasKeyword('呪縛') && !(u.catalog.species?.includes('ウィルス') ?? false);

/**
 * 相手の次のターンの反撃を受けた後のライフ。exhausted はこのターンにアタックして行動権を失う自分のユニット。
 * アタック済みのユニットは相手のターンにブロックできない。
 */
export function counterHp(me: Player, exhausted: Set<string>): number {
  const attackers = units(me.opponent.field).filter(canAttackNextTurn).map(toBattle);
  const blockers = units(me.field)
    .filter(u => u.active && !u.hasKeyword('防御禁止') && !exhausted.has(u.id))
    .map(toBattle);
  return simulateAttacks(attackers, blockers, me.life.current).hp;
}

/** このターンのアタックで相手のライフを削り切れる見込み（ブロッカーがおらず、アタッカー数がライフ以上） */
export function lethalNow(me: Player): boolean {
  const oppBlockers = units(me.opponent.field).filter(canBlock).length;
  const attackers = units(me.field).filter(canAttackNow).length;
  return oppBlockers === 0 && attackers >= me.opponent.life.current;
}

/**
 * ブロッカーを残すべきか：このアタックで反撃のダメージが増え、ライフが 1 以下まで落ちるならアタックしない。
 * もともと助からない盤面（残しても 1 以下）では止めない。
 */
export function attackKeepsSafe(me: Player, unit: Unit): boolean {
  if (lethalNow(me)) return true;
  const spent = new Set(units(me.field).filter(u => !u.active).map(u => u.id));
  const keep = counterHp(me, spent);
  spent.add(unit.id);
  const go = counterHp(me, spent);
  return go >= 2 || go >= keep;
}

/**
 * アタックをブロックで止められる相手（BP が同じか上）。dmg はアタック時に相手 1 体へ与えるダメージで、
 * 一番大きい脅威を削り切れるなら、それは数えない。空ならブロックされても負けない。
 */
export function attackThreats(attacker: Unit, blockers: Unit[], dmg: number): Unit[] {
  const bp = attacker.currentBP;
  let threats = blockers.filter(b => b.currentBP >= bp);
  if (dmg > 0 && threats.length > 0) {
    const top = [...threats].sort((a, b) => b.currentBP - a.currentBP)[0];
    if (top && top.currentBP - dmg < bp) threats = threats.filter(t => t.id !== top.id);
  }
  return threats;
}

/** 相手ターンのブロック：「ブロックしない」と「各ユニットでブロックする」を、残りのアタックまで進めて比べる */
export function chooseBlock(req: DecisionRequest, me: Player): number {
  const pass = req.specs.findIndex(s => s.kind === 'pass');
  const attacker = req.prompt.source instanceof Unit ? req.prompt.source : undefined;
  const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
  if (!attacker || cands.length === 0) return pass >= 0 ? pass : 0;
  // このあとアタックしてきそうな相手（行動権があり、アタックできる）
  const others = units(me.opponent.field)
    .filter(u => u.id !== attacker.id && canAttackNow(u))
    .map(toBattle);
  const mine = units(me.field).filter(canBlock).map(toBattle);
  const life = me.life.current;
  let best = pass >= 0 ? pass : (cands[0]?.i ?? 0);
  let bestScore = pass >= 0 ? evaluateBlock(undefined, toBattle(attacker), mine, others, life) : -Infinity;
  for (const c of cands) {
    const sc = evaluateBlock(toBattle(c.u), toBattle(attacker), mine, others, life);
    if (sc > bestScore + 1e-9) {
      bestScore = sc;
      best = c.i;
    }
  }
  return best;
}
