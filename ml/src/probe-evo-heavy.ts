/**
 * 進化紫の重いカード（エリス・ヘカトンケイル・絶望）を出した場面と、軽減（ユニットをトリガーゾーンに置く）の調査。
 * 「ほかに出せるユニットが無く、壁として仕方なく出している」のかを見る。
 *
 *   bun run ml/src/probe-evo-heavy.ts --games 50 [--routine routine-purple-evo] [--deck purple-evo]
 */
import { parseArgs } from 'node:util';
import './env';
import { runGame } from './game';
import { Unit } from '@/package/core/class/card';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { findRoutine, namedDeck } from './named-decks';
import { canAttackNow, canBlock, idOf, isUnitCard, realUnits, units } from './routine-common';
import { PURPLE, pursonBaseScore, worksNow } from './routine-purple';

const { values: args } = parseArgs({
  options: {
    routine: { type: 'string', default: 'routine-purple-evo' },
    deck: { type: 'string', default: 'purple-evo' },
    games: { type: 'string', default: '50' },
    seed: { type: 'string', default: '31000' },
  },
});
const out = (m: string): void => void process.stdout.write(`${m}\n`);
const HEAVY: readonly string[] = [PURPLE.eris, PURPLE.hecaton, PURPLE.despair];
const OPPS = ['routine-blue:blue', 'routine-hitomi:hitomi', 'routine-bushin:bushin', 'routine-kok:kok'];

const heavy = { total: 0, works: 0, noOther: 0, noWall: 0, noOtherNoWall: 0, notWorkingWithOther: 0 };
const heavyBy: Record<string, { n: number; works: number }> = {};
const setUnits: Record<string, number> = {};
let setTotal = 0;
let drivesTotal = 0;
let done = 0;
const bases: Record<string, number> = {};
const gains: number[] = [];
const isis = { drives: 0, works: 0, lowGauge: 0, noTarget: 0, fullField: 0, noOther: 0, targetsTotal: 0 };
const purson = { evolves: 0, gamesWith: 0, firstRoundSum: 0, legalTurns: 0, inHandTurns: 0, canEvolveTurns: 0, skipped: 0, gaugeAfter: 0, turns: 0, lowGauge: 0 };

class Probe implements Agent {
  readonly record = false;
  readonly name: string;
  first = -1;
  private seenTurn = -1;
  private legal = false;
  private turnHad = false;
  private turnEvolved = false;
  constructor(private readonly inner: Agent) {
    this.name = inner.name;
  }
  flushTurn(): void {
    if (this.turnHad && !this.turnEvolved) purson.skipped++;
    this.legal = false;
    this.turnHad = false;
    this.turnEvolved = false;
  }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const r = await this.inner.decide(req);
    const me = req.core.players.find(p => p.id === req.playerId);
    const s = req.specs[r.index];
    if (me && req.ctx === 'main') {
      const key = req.core.round * 2 + (req.core.getTurnPlayer().id === me.id ? 0 : 1);
      if (key !== this.seenTurn) {
        this.flushTurn();
        this.seenTurn = key;
        purson.turns++;
        if ((me.purple ?? 0) < 3) purson.lowGauge++;
        if (me.hand.some(h => idOf(h) === PURPLE.purson)) purson.inHandTurns++;
      }
      const options = req.specs.filter(o => o.kind === 'evolve' && idOf(o.card) === PURPLE.purson);
      if (!this.legal && options.length) {
        this.legal = true;
        purson.legalTurns++;
      }
      if (options.some(o => o.card2 instanceof Unit && pursonBaseScore(me, o.card2) !== undefined)) {
        if (!this.turnHad) purson.canEvolveTurns++;
        this.turnHad = true;
      }
      if (s?.kind === 'evolve' && idOf(s.card) === PURPLE.purson) {
        this.turnEvolved = true;
        purson.evolves++;
        gains.push(me.trigger.length);
        if (s.card2) bases[s.card2.catalog.name] = (bases[s.card2.catalog.name] ?? 0) + 1;
        if (this.first < 0) this.first = req.core.round;
      }
    }
    if (!me || req.ctx !== 'main' || !s?.card) return r;
    if (s.kind === 'drive' || s.kind === 'evolve') drivesTotal++;
    if (s.kind === 'drive' && idOf(s.card) === PURPLE.isis) {
      isis.drives++;
      const targets = realUnits(me.opponent.field).filter(u => u.catalog.cost <= 2).length;
      isis.targetsTotal += targets;
      if (worksNow(me, s.card)) isis.works++;
      if ((me.purple ?? 0) < 3) isis.lowGauge++;
      if (targets === 0) isis.noTarget++;
      if (me.field.length > 4) isis.fullField++;
      if (!req.specs.some(o => (o.kind === 'drive' || o.kind === 'evolve') && o.card && idOf(o.card) !== PURPLE.isis)) isis.noOther++;
    }
    if ((s.kind === 'drive' || s.kind === 'evolve') && HEAVY.includes(idOf(s.card))) {
      const works = worksNow(me, s.card);
      const others = req.specs.filter(o => (o.kind === 'drive' || o.kind === 'evolve') && o.card && !HEAVY.includes(idOf(o.card))).length;
      const walls = units(me.field).filter(canBlock).length;
      const theirAttackers = realUnits(me.opponent.field).filter(canAttackNow).length;
      const noWall = walls === 0 && theirAttackers + realUnits(me.opponent.field).length > 0;
      heavy.total++;
      if (works) heavy.works++;
      if (others === 0) heavy.noOther++;
      if (noWall) heavy.noWall++;
      if (others === 0 && noWall) heavy.noOtherNoWall++;
      if (!works && others > 0) heavy.notWorkingWithOther++;
      const b = (heavyBy[s.card.catalog.name] ??= { n: 0, works: 0 });
      b.n++;
      if (works) b.works++;
    }
    if (s.kind === 'triggerSet' && isUnitCard(s.card) && !(s.card instanceof Unit && me.field.includes(s.card))) {
      setTotal++;
      setUnits[s.card.catalog.name] = (setUnits[s.card.catalog.name] ?? 0) + 1;
    }
    return r;
  }
}

const def = findRoutine(args.routine);
if (!def) throw new Error('unknown routine');
const deckA = namedDeck(args.deck);
for (const o of OPPS) {
  const [rn, dk] = o.split(':');
  const vs = findRoutine(rn ?? '');
  if (!vs) continue;
  const deckB = namedDeck(dk ?? '');
  for (let g = 0; g < Number(args.games); g++) {
    const seat = g % 2;
    const a = new Probe(def.make(true));
    const b = vs.make(true);
    const rec = await runGame(seat === 0 ? [deckA, deckB] : [deckB, deckA], seat === 0 ? [a, b] : [b, a], {
      gameId: `probe-heavy-${g}`,
      seed: String(Number(args.seed) + Math.floor(g / 2)),
      stallTimeoutMs: 60_000,
      maxTotalActions: 3000,
    });
    a.flushTurn();
    if (rec.winner !== null && rec.winner !== undefined) {
      done++;
      if (a.first >= 0) {
        purson.gamesWith++;
        purson.firstRoundSum += a.first;
      }
    }
  }
}
const pct = (n: number, d: number): string => `${d ? ((n / d) * 100).toFixed(0) : 0}%`;
out(`試合 ${done}（上位 4 デッキ × ${args.games}）・召喚/進化 ${(drivesTotal / done).toFixed(2)}/試合`);
out(`重いカードの召喚 ${heavy.total} 回（${(heavy.total / done).toFixed(2)}/試合）`);
out(`  効果が働く ${heavy.works}（${pct(heavy.works, heavy.total)}）・ほかに出せるユニットが無い ${heavy.noOther}（${pct(heavy.noOther, heavy.total)}）`);
out(`  壁がいない ${heavy.noWall}（${pct(heavy.noWall, heavy.total)}）・両方 ${heavy.noOtherNoWall}（${pct(heavy.noOtherNoWall, heavy.total)}）`);
out(`  効果が働かないのに、ほかの候補があっても出した ${heavy.notWorkingWithOther}（${pct(heavy.notWorkingWithOther, heavy.total)}）`);
for (const [k, b] of Object.entries(heavyBy)) out(`  ${k}: ${b.n} 回（効果が働く ${pct(b.works, b.n)}）`);
out(`ユニットをトリガーゾーンへ（軽減など）: ${(setTotal / done).toFixed(2)}/試合`);
for (const [k, v] of Object.entries(setUnits).sort((x, y) => y[1] - x[1])) out(`  ${k}: ${(v / done).toFixed(2)}/試合`);
out(`プルソン: 進化 ${(purson.evolves / done).toFixed(2)}/試合・出した試合 ${pct(purson.gamesWith, done)}・初めて出したラウンド 平均 ${(purson.firstRoundSum / Math.max(purson.gamesWith, 1)).toFixed(1)}`);
out(`  手札にあったターン ${purson.inHandTurns}・合法手あり ${purson.legalTurns}・推奨進化元あり ${purson.canEvolveTurns}・推奨進化元ありで見送り ${purson.skipped}`);
out(`  進化元: ${Object.entries(bases).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join('・')}`);
out(`  進化時のトリガーゾーン（紫の上限適用前）: 平均 ${(gains.reduce((a, b) => a + b, 0) / Math.max(gains.length, 1)).toFixed(2)}・0 枚 ${gains.filter(x => x === 0).length} 回`);
out(`イシス: 召喚 ${(isis.drives / done).toFixed(2)}/試合・効果が働く ${pct(isis.works, isis.drives)}・紫 3 未満 ${pct(isis.lowGauge, isis.drives)}・対象（コスト 2 以下）なし ${pct(isis.noTarget, isis.drives)}・場が 5 体 ${pct(isis.fullField, isis.drives)}・ほかに出せない ${pct(isis.noOther, isis.drives)}`);
out(`自分のターン開始時に紫 3 未満: ${pct(purson.lowGauge, purson.turns)}`);
process.exit(0);
