/**
 * 悪手の判定：人が見て「それはない」と感じる判断を、盤面からルールで見つける。
 *
 * 固定評価（fixed-eval.ts）で悪手の率を数える物差しと、対戦時の安全網（GuardAgent）で共通に使う。
 * 判定はルーチンの共通部分（routine-common.ts）と同じ見積もり（相手は勝てるブロックだけをし、ライフが尽きる時だけ受け止める）
 * を使う。伏せトリガー・インターセプト・効果は読まないので、あくまで「見込み」での判定。
 *
 * | 種類 | 重さ | 内容 |
 * | --- | --- | --- |
 * | missedLethal | blunder | このターンのアタックで削り切れる見込みなのに、ターンを終えた |
 * | exposedLethal | blunder | リーサルでないのにアタックし、ブロッカーが減って相手の次のターンに負ける見込みになった（アタックしなければ助かった） |
 * | fatalBlock | blunder | ブロックの選び方で、このターンに負ける見込みになった（別の選び方なら助かった） |
 * | idleAttacker | blunder / suspect | 相手にブロックで止められず、反撃の心配もないユニットを残してターンを終えた（殴り忘れ）。相手に伏せトリガーがあれば suspect |
 * | withdraw | suspect | 撤退した（意図がある場合もあるので数えるだけ） |
 * | mulliganRetry | suspect | マリガンで引き直した（繰り返す癖を見るため数えるだけ） |
 */
import type { Player } from '@/package/core/class/Player';
import { Unit } from '@/package/core/class/card';
import type { DecisionRequest } from './agents';
import {
  attackKeepsSafe,
  attackThreats,
  canBlock,
  canAttackNow,
  counterHp,
  evaluateBlock,
  simulateAttacks,
  toBattle,
  units,
} from './routine-common';

export const BLUNDER_KINDS = [
  'missedLethal',
  'exposedLethal',
  'fatalBlock',
  'idleAttacker',
  'withdraw',
  'mulliganRetry',
] as const;
export type BlunderKind = (typeof BLUNDER_KINDS)[number];

export interface Blunder {
  kind: BlunderKind;
  /** blunder: 明らかな悪手（安全網が直す）。suspect: 悪手かもしれない（数えるだけ） */
  severity: 'blunder' | 'suspect';
  /** 直すならこの候補（候補の番号）。分からなければ undefined */
  fix?: number;
}

const playerOf = (req: DecisionRequest): Player | undefined => req.core.players.find(p => p.id === req.playerId);

/** 候補のうちアタックのもの（候補の番号とユニット） */
function attackCandidates(req: DecisionRequest): { i: number; u: Unit }[] {
  return req.specs.flatMap((s, i) => (s.kind === 'attack' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
}

/** 候補のアタックだけで、相手のライフを削り切れる見込みなら、最初にアタックするユニットの候補番号 */
export function lethalCandidate(req: DecisionRequest, me: Player): number | undefined {
  const attacks = attackCandidates(req);
  const life = me.opponent.life.current;
  if (attacks.length === 0 || attacks.length < life) return undefined;
  const blockers = units(me.opponent.field).filter(canBlock).map(toBattle);
  if (
    simulateAttacks(
      attacks.map(a => toBattle(a.u)),
      blockers,
      life
    ).hp > 0
  )
    return undefined;
  // BP の高い順にアタックする（勝てるブロックを先に使わせる。routine-common の lethalAttacker と同じ）
  return [...attacks].sort((a, b) => b.u.currentBP - a.u.currentBP)[0]?.i;
}

/** 殴り忘れの候補：ブロックで止められず（BP で勝てる相手がいない）、アタックしても反撃で危なくならないユニット */
function idleAttackCandidate(req: DecisionRequest, me: Player): number | undefined {
  const blockers = units(me.opponent.field).filter(canBlock);
  return attackCandidates(req)
    .filter(a => attackThreats(a.u, blockers, 0).length === 0 && attackKeepsSafe(me, a.u))
    .sort((a, b) => b.u.currentBP - a.u.currentBP)[0]?.i;
}

/** このアタックで、相手の次のターンの反撃で負ける見込みになるか（アタックしなければ助かる時だけ） */
function attackExposes(me: Player, unit: Unit): boolean {
  const spent = new Set(
    units(me.field)
      .filter(u => !u.active)
      .map(u => u.id)
  );
  const keep = counterHp(me, spent);
  spent.add(unit.id);
  return keep > 0 && counterHp(me, spent) <= 0;
}

function judgeMain(req: DecisionRequest, me: Player, index: number): Blunder | undefined {
  const spec = req.specs[index];
  if (!spec) return undefined;
  const lethal = lethalCandidate(req, me);
  if (spec.kind === 'turnEnd') {
    if (lethal !== undefined) return { kind: 'missedLethal', severity: 'blunder', fix: lethal };
    const idle = idleAttackCandidate(req, me);
    if (idle !== undefined) {
      // 相手の伏せトリガー（反撃のトリガー・インターセプト）は読めないので、ある時は疑いに留める
      const hidden = me.opponent.trigger.length > 0;
      return { kind: 'idleAttacker', severity: hidden ? 'suspect' : 'blunder', fix: idle };
    }
    return undefined;
  }
  if (spec.kind === 'attack' && spec.card instanceof Unit && lethal === undefined && attackExposes(me, spec.card)) {
    return { kind: 'exposedLethal', severity: 'blunder' };
  }
  if (spec.kind === 'withdraw') return { kind: 'withdraw', severity: 'suspect' };
  return undefined;
}

/** ブロックの各候補を、このターンの残りのアタックまで進めて採点する（routine-common の chooseBlock と同じ評価） */
function blockScores(req: DecisionRequest, me: Player): number[] | undefined {
  const attacker = req.prompt.source instanceof Unit ? req.prompt.source : undefined;
  if (!attacker) return undefined;
  const others = units(me.opponent.field)
    .filter(u => u.id !== attacker.id && canAttackNow(u))
    .map(toBattle);
  const mine = units(me.field).filter(canBlock).map(toBattle);
  const life = me.life.current;
  return req.specs.map(s => {
    if (s.kind === 'pass') return evaluateBlock(undefined, toBattle(attacker), mine, others, life);
    if (s.kind === 'pick' && s.card instanceof Unit)
      return evaluateBlock(toBattle(s.card), toBattle(attacker), mine, others, life);
    return Number.NaN;
  });
}

/** evaluateBlock はこのターンに負ける見込みなら −1000 を足す */
const LOSES = -500;

function judgeBlock(req: DecisionRequest, me: Player, index: number): Blunder | undefined {
  const scores = blockScores(req, me);
  const chosen = scores?.[index];
  if (!scores || chosen === undefined || !Number.isFinite(chosen) || chosen > LOSES) return undefined;
  let best = -1;
  scores.forEach((s, i) => {
    if (Number.isFinite(s) && (best < 0 || s > (scores[best] ?? -Infinity))) best = i;
  });
  const bestScore = scores[best];
  if (best < 0 || bestScore === undefined || bestScore <= LOSES) return undefined;
  return { kind: 'fatalBlock', severity: 'blunder', fix: best };
}

/** req で index を選んだ時の悪手（なければ undefined） */
export function judgeDecision(req: DecisionRequest, index: number): Blunder | undefined {
  const me = playerOf(req);
  if (!me) return undefined;
  switch (req.ctx) {
    case 'main':
      return judgeMain(req, me, index);
    case 'block':
      return judgeBlock(req, me, index);
    case 'mulligan':
      return req.specs[index]?.kind === 'mulliganRetry' ? { kind: 'mulliganRetry', severity: 'suspect' } : undefined;
    default:
      return undefined;
  }
}

export type BlunderCounts = Record<BlunderKind, number>;

export const emptyBlunderCounts = (): BlunderCounts => ({
  missedLethal: 0,
  exposedLethal: 0,
  fatalBlock: 0,
  idleAttacker: 0,
  withdraw: 0,
  mulliganRetry: 0,
});

/** 悪手の数え上げ（判断の総数と、種類ごと・重さごとの数） */
export interface BlunderTally {
  decisions: number;
  /** 明らかな悪手（severity: blunder）の数。種類ごと */
  blunders: BlunderCounts;
  /** 疑い（severity: suspect）の数。種類ごと */
  suspects: BlunderCounts;
}

export const emptyTally = (): BlunderTally => ({ decisions: 0, blunders: emptyBlunderCounts(), suspects: emptyBlunderCounts() });

export function addBlunder(t: BlunderTally, b: Blunder | undefined): void {
  if (!b) return;
  const into = b.severity === 'blunder' ? t.blunders : t.suspects;
  into[b.kind] += 1;
}

export const totalOf = (c: BlunderCounts): number => BLUNDER_KINDS.reduce((n, k) => n + c[k], 0);
