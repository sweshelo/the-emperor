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
import { parseCardText, type AbilityFeatures } from './card-text';

export const MAX_FIELD = 5;
export const MAX_TRIGGER = 4;
export const MAX_HAND = 7;

export const idOf = (c: Card | undefined): string => c?.catalog.id ?? '';
export const isUnitCard = (c: Card): boolean => c.catalog.type === 'unit' || c.catalog.type === 'advanced_unit';
export const canBlock = (u: Unit): boolean => u.active && !u.hasKeyword('防御禁止');
export const canAttackNow = (u: Unit): boolean =>
  u.active && !u.hasKeyword('攻撃禁止') && !u.hasKeyword('行動制限');
export const units = (cs: Card[]): Unit[] => cs.flatMap(c => (c instanceof Unit ? [c] : []));


// ---------------- 効果の対象（ダメージが通らない相手・ウィルスを選ばない） ----------------

/**
 * ウィルス（相手の効果で場に置かれた、持ち主にとって不利なユニット）。
 * 【攻撃禁止】【防御禁止】で場の枠を埋め、置いた側に得をさせる。相手の場のウィルスを除去すると相手が得をするので、
 * 効果の対象にしない。自分の場のウィルスは、失ってよいユニットの第一候補
 */
export const isVirus = (u: Unit): boolean => u.catalog.species?.includes('ウィルス') ?? false;

/** 効果ダメージの実際の量（【オーバーヒート】は 2 倍受ける。damage.ts と同じ） */
export const effectiveDamage = (u: Unit, dmg: number): number => (u.hasKeyword('オーバーヒート') ? dmg * 2 : dmg);

/** 効果ダメージを受けず、その分 BP が上がるユニット（戦女神ジャンヌダルク。【沈黙】中は除く）。焼くと強くなるので狙わない */
export const absorbsDamage = (u: Unit): boolean =>
  !u.hasKeyword('沈黙') && u.catalog.ability.includes('効果によるダメージを受けず');

/**
 * 自分の効果ダメージ dmg が効かない相手（エンジンの damage.ts と同じ判定）。
 * 【不滅】、【秩序の盾】（相手の効果ダメージ）、【王の治癒力】（BP がダメージより大きい）、ジャンヌダルク（吸収）
 */
export const ignoresDamage = (u: Unit, dmg: number): boolean =>
  u.hasKeyword('不滅') ||
  u.hasKeyword('秩序の盾') ||
  (u.hasKeyword('王の治癒力') && u.currentBP > effectiveDamage(u, dmg)) ||
  absorbsDamage(u);

/**
 * 効果ダメージの対象候補。ウィルスと、効かない相手を除く。
 * それしかいない時（対象を選ぶのが強制の時）は、吸収して強くなる相手だけは避け、ウィルス以外を優先する
 */
export const damageTargets = (targets: Unit[], dmg: number): Unit[] => {
  const real = targets.filter(u => !isVirus(u));
  const ok = real.filter(u => !ignoresDamage(u, dmg));
  if (ok.length) return ok;
  const harmless = real.filter(u => !absorbsDamage(u));
  if (harmless.length) return harmless;
  const nonAbsorb = targets.filter(u => !absorbsDamage(u));
  return nonAbsorb.length ? nonAbsorb : targets;
};

/** 効果ダメージの対象：倒せる中で BP 最大、倒せなければ BP 最大（ウィルス・効かない相手は除く） */
export function pickDamageTarget(targets: Unit[], dmg: number): Unit | undefined {
  const pool = damageTargets(targets, dmg);
  const killable = pool.filter(u => !ignoresDamage(u, dmg) && u.currentBP <= effectiveDamage(u, dmg));
  const byBP = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
  return (killable.length ? killable : pool).sort(byBP)[0];
}

/**
 * 基本 BP を下げる効果の対象（ダメージではないので【秩序の盾】・ジャンヌの吸収は効かない）。
 * ウィルスと【不滅】（BP が 0 以下でも破壊されない）を除き、倒せる中で BP 最大、倒せなければ BP 最大
 */
export function pickReduceTarget(targets: Unit[], amount: number): Unit | undefined {
  const real = targets.filter(u => !isVirus(u));
  const usable = real.filter(u => !u.hasKeyword('不滅'));
  const pool = usable.length ? usable : real.length ? real : targets;
  const killable = pool.filter(u => u.currentBP <= amount);
  const byBP = (a: Unit, b: Unit): number => b.currentBP - a.currentBP;
  return (killable.length ? killable : pool).sort(byBP)[0];
}

/** 破壊・消滅などで相手を除去する効果の対象：ウィルス以外で、value（大きいほど先に除去）が最大 */
export function pickRemovalTarget(targets: Unit[], value: (u: Unit) => number = u => u.currentBP): Unit | undefined {
  const real = targets.filter(u => !isVirus(u));
  return [...(real.length ? real : targets)].sort((a, b) => value(b) - value(a))[0];
}

/** 相手の効果で自分のユニットを選ばされる時：ウィルス（自分にとって不利）＞ keep の小さいもの ＞ コストの低いもの */
export function pickOwnLoss(own: Unit[], keep: (u: Unit) => number = () => 0): Unit | undefined {
  const score = (u: Unit): number => (isVirus(u) ? -1e6 : keep(u) * 100 + u.catalog.cost * 10 + u.currentBP / 1000);
  return [...own].sort((a, b) => score(a) - score(b))[0];
}

/** 盤面の強さを比べる時に数える、ウィルス以外のユニット */
export const realUnits = (cs: Card[]): Unit[] => units(cs).filter(u => !isVirus(u));

// ---------------- 召喚に反応するドロー（トリガーゾーンの準備・手札の空き） ----------------

const abilityCache = new Map<string, AbilityFeatures[]>();
function abilitiesOf(c: Card): AbilityFeatures[] {
  const key = c.catalog.id;
  let a = abilityCache.get(key);
  if (!a) {
    a = parseCardText(c.catalog.ability ?? '', { type: c.catalog.type }).abilities;
    abilityCache.set(key, a);
  }
  return a;
}
const drawsOf = (a: AbilityFeatures): number =>
  a.effects.some(e => e === 'draw' || e === 'search') ? Math.max(a.count, 1) : 0;

/**
 * トリガーカードが「自分のユニットが出た時」に引く枚数（カードテキストから読む。デッキに依らない）。
 * トリガーは条件を満たせば必ず発動するので、手札が一杯だと引けずに消える。インターセプトは使うかを選べるので数えない
 */
export function driveTriggerDraws(c: Card): number {
  if (c.catalog.type !== 'trigger') return 0;
  return abilitiesOf(c)
    .filter(a => a.timings.includes('drive') && (a.subject === 'ally' || a.subject === 'any'))
    .reduce((n, a) => n + drawsOf(a), 0);
}

/** ユニット自身が出た時に引く枚数（条件付きは数えない）。カードの読み違いがあるので、ルーチン側で上書きできる */
export function selfDriveDraws(c: Card): number {
  if (!isUnitCard(c)) return 0;
  return abilitiesOf(c)
    .filter(a => a.timings.includes('drive') && a.subject === 'self' && !a.conditional)
    .reduce((n, a) => n + drawsOf(a), 0);
}

/** トリガーゾーンにあって、次に自分のユニットが出た時に必ず引く枚数。dead は発動しても何も引けないトリガー */
export const zoneDriveDraws = (me: Player, dead?: (c: Card) => boolean): number =>
  me.trigger.reduce((n, c) => n + (dead?.(c) ? 0 : driveTriggerDraws(c)), 0);

/**
 * card を出した時に、引けずに無駄になる枚数（手札の上限 7 枚を超える分）。
 * selfDraws は出したユニット自身が引く枚数、extra はこれからトリガーゾーンに置くカードの分
 */
export function handOverflow(
  me: Player,
  card: Card | undefined,
  selfDraws: number,
  extra = 0,
  dead?: (c: Card) => boolean
): number {
  const inHand = card && me.hand.some(c => c.id === card.id) ? 1 : 0;
  return Math.max(0, me.hand.length - inHand + zoneDriveDraws(me, dead) + selfDraws + extra - MAX_HAND);
}

export interface DrivePrepOptions {
  /** 出すユニット（手札のカード）。undefined はこれから何かを出す前の準備 */
  card: Card | undefined;
  /** 出したユニット自身が引く枚数 */
  selfDraws: number;
  /** 残しておくトリガーゾーンの枠（軽減など） */
  reserve: number;
  /** トリガーゾーンに置いても引けない（デッキに対象が無い等）トリガー。置かない */
  dead?: (c: Card) => boolean;
  /** 手札の空きを作るために手放してよいカードの優先度（大きいほど先。0 以下は手放さない） */
  fodder?: (c: Card) => number;
}

/**
 * ユニットを出す前の準備（デッキに依らない部分）。行動したら候補の番号、することが無ければ -1。
 * 1. 召喚に反応してカードを引くトリガーが手札にあれば、先にトリガーゾーンに置く（置けば手札も 1 枚空く）。
 *    ただし、引いた分が手札の上限を超えて無駄になるなら置かない
 * 2. それでも引く分が手札の上限を超えるなら、手放してよいカードをトリガーゾーンに置くか捨てて、手札に空きを作る
 */
export function prepareDrive(req: DecisionRequest, me: Player, opts: DrivePrepOptions): number {
  const free = MAX_TRIGGER - me.trigger.length - opts.reserve;
  const sets = req.specs.flatMap((s, i) => (s.kind === 'triggerSet' && s.card && s.card.id !== opts.card?.id ? [{ i, c: s.card }] : []));
  if (free > 0) {
    const draw = sets
      .filter(x => driveTriggerDraws(x.c) > 0 && !(opts.dead?.(x.c) ?? false))
      .filter(x => handOverflow(me, opts.card, opts.selfDraws, driveTriggerDraws(x.c) - 1, opts.dead) === 0)
      .sort((a, b) => driveTriggerDraws(b.c) - driveTriggerDraws(a.c))[0];
    if (draw) return draw.i;
  }
  if (!opts.fodder || handOverflow(me, opts.card, opts.selfDraws, 0, opts.dead) === 0) return -1;
  const fodder = opts.fodder;
  const pick = (kind: 'triggerSet' | 'discard'): number => {
    const cands = req.specs.flatMap((s, i) =>
      s.kind === kind &&
      s.card &&
      s.card.id !== opts.card?.id &&
      (driveTriggerDraws(s.card) === 0 || (opts.dead?.(s.card) ?? false)) &&
      fodder(s.card) > 0
        ? [{ i, v: fodder(s.card) }]
        : []
    );
    return cands.sort((a, b) => b.v - a.v)[0]?.i ?? -1;
  };
  if (free > 0) {
    const i = pick('triggerSet');
    if (i >= 0) return i;
  }
  return pick('discard');
}

/** ブロックの評価に使うユニットの要約 */
export interface BattleUnit {
  id: string;
  bp: number;
  immortal?: boolean;
  pierce?: boolean;
  lv?: number;
  levels?: readonly number[];
  heal?: boolean;
  /** 失った・倒した時の価値 */
  value: number;
}

// battle.ts の通常戦闘。勝者も Lv3 または相手が不滅ならダメージを持ち越す。
function battle(att: BattleUnit, b: BattleUnit, alive: BattleUnit[]) {
  const lost = !b.immortal && b.bp <= att.bp;
  const killed = !att.immortal && att.bp <= b.bp;
  const damage = lost && !killed && att.pierce ? 1 : 0;
  const score = (killed ? att.value : 0) - (lost ? b.value : 0);
  if (lost) return { damage, score, alive: alive.filter(u => u.id !== b.id) };
  if (!b.immortal && !b.heal && (b.lv === 3 || att.immortal)) {
    alive = alive.map(u => u.id === b.id ? { ...u, bp: u.bp - att.bp } : u);
  } else if (killed && b.lv !== undefined && b.lv < 3) {
    const lv = b.lv + 1;
    const gain = (b.levels?.[lv - 1] ?? 0) - (b.levels?.[lv - 2] ?? 0);
    alive = alive.map(u => u.id === b.id ? { ...u, lv, bp: u.bp + gain } : u);
  }
  return { damage, score, alive };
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
    const win = alive.filter(u => u.immortal || u.bp > att.bp).sort((a, b) => a.bp - b.bp)[0];
    const chump = hp <= 1 ? alive.filter(u => !att.pierce || (u.bp === att.bp && !att.immortal))
      .sort((a, b) => a.value - b.value)[0] : undefined;
    const b = win ?? chump;
    if (b) {
      const result = battle(att, b, alive);
      score += result.score;
      alive = result.alive;
      if (!result.damage) continue;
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
    const result = battle(attacker, blocker, alive);
    alive = result.alive;
    score += result.score;
    hp -= result.damage;
  } else hp--;
  if (hp < life) score -= hp <= 2 ? 1.5 : 1;
  const rest = simulateAttacks(others, alive, hp);
  score += rest.score;
  if (rest.hp <= 0) score -= 1000;
  return score;
}

/** ブロック・反撃の評価に使うユニットの価値（コスト・進化・複製を考える） */
export const unitValue = (u: Unit): number => 0.6 + 0.1 * (u.catalog.cost + (u instanceof Evolve ? 3 : 0) - (u.isCopy ? 1 : 0));
export const toBattle = (u: Unit): BattleUnit => ({
  id: u.id, bp: u.currentBP, value: unitValue(u), lv: u.lv, levels: u.catalog.bp,
  immortal: u.hasKeyword('不滅'), pierce: u.hasKeyword('貫通'), heal: u.hasKeyword('王の治癒力'),
});
/** 相手の次のターンにアタックできるか（【攻撃禁止】【呪縛】・ウィルスは除く） */
export const canAttackNextTurn = (u: Unit): boolean =>
  !u.hasKeyword('攻撃禁止') && !u.hasKeyword('呪縛') && !(u.catalog.species?.includes('ウィルス') ?? false);

/**
 * 相手の次のターンの反撃を受けた後のライフ。exhausted はこのターンにアタックして行動権を失う自分のユニット。
 * 不屈ならターン終了時に行動権が戻る。
 */
export function counterHp(me: Player, exhausted: Set<string>): number {
  const attackers = units(me.opponent.field).filter(canAttackNextTurn).map(toBattle);
  const blockers = units(me.field)
    .filter(u => !u.hasKeyword('防御禁止') && ((u.active && !exhausted.has(u.id)) || u.hasKeyword('不屈')))
    .map(toBattle);
  return simulateAttacks(attackers, blockers, me.life.current).hp;
}

/**
 * BP 降順で、相手がどのブロック・見送りを選んでも削り切れるか。戦闘中の追加効果は除く。
 */
export function lethalNow(me: Player): boolean {
  const attackers = units(me.field).filter(canAttackNow);
  if (attackers.length < me.opponent.life.current) return false;
  const blockers = units(me.opponent.field).filter(canBlock).map(toBattle);
  const order = attackers.map(toBattle).sort((a, b) => b.bp - a.bp);
  function wins(i: number, hp: number, walls: BattleUnit[]): boolean {
    if (hp <= 0) return true;
    const att = order[i];
    if (!att || order.length - i < hp) return false;
    if (!walls.length) return true;
    for (const wall of walls) {
      const result = battle(att, wall, walls);
      if (!wins(i + 1, hp - result.damage, result.alive)) return false;
    }
    return wins(i + 1, hp - 1, walls);
  }
  return wins(0, me.opponent.life.current, blockers);
}

/** リーサルの時に次にアタックするユニット（BP の高い順。ブロックで勝てる相手を先に使わせる） */
export function lethalAttacker(me: Player): Unit | undefined {
  if (!lethalNow(me)) return undefined;
  return units(me.field)
    .filter(canAttackNow)
    .sort((a, b) => b.currentBP - a.currentBP)[0];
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
  const immortal = blockers.filter(b => b.hasKeyword('不滅'));
  if (immortal.length) return immortal;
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
