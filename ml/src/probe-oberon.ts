/**
 * 紫デッキのオベロン（出た時、紫 3 以上なら相手全体の基本 BP -3000。破壊 1 体で 1 ライフ、2 体以上でさらに 1）の調査。
 * - 1 試合あたりのオベロンの召喚・ライフダメージ（召喚の決定から次の自分の判断までの相手のライフの減り）
 * - 同じターンに、オベロンより前にプレリュード（4000〜5000 ダメージ）が撃たれていたか、その対象を BP 3000 以下に削ったか
 *
 *   bun run ml/src/probe-oberon.ts --games 200 [--routine routine-purple] [--deck purple]
 */
import { parseArgs } from 'node:util';
import './env';
import { runGame } from './game';
import { Unit } from '@/package/core/class/card';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { findRoutine, namedDeck } from './named-decks';
import { preludeOutcome } from './routine-purple';
import { idOf } from './routine-common';
import { turnKey } from './routine-deck';

const { values: args } = parseArgs({
  options: {
    routine: { type: 'string', default: 'routine-purple' },
    deck: { type: 'string', default: 'purple' },
    vs: { type: 'string', default: 'routine-generic' },
    'vs-deck': { type: 'string' },
    games: { type: 'string', default: '200' },
    seed: { type: 'string', default: '9000' },
  },
});
const out = (m: string): void => void process.stdout.write(`${m}\n`);
const OBERON = '2-2-031';
const PRELUDE = '2-0-145';

const drives: Record<string, number> = {};
const t = {
  oberon: 0, oberonG3: 0, predicted: 0, lifeDmg: 0, kills1: 0, kills2: 0,
  preludeBlocksOberon: 0, turns: 0, lowGaugeTurns: 0, gaugeSum: 0,
  preludeFired: 0, preludeBefore: 0, preludeTargets: 0, preludeKill: 0, preludeAdjust: 0, preludeOther: 0,
};

class Probe implements Agent {
  readonly record = false;
  readonly name: string;
  private pending: { life: number } | undefined;
  private preludeTurn = -1;
  private lastTurn = -1;
  constructor(private readonly inner: Agent) {
    this.name = inner.name;
  }
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const me = req.core.players.find(p => p.id === req.playerId);
    if (me && this.pending) {
      t.lifeDmg += Math.max(0, this.pending.life - me.opponent.life.current);
      this.pending = undefined;
    }
    const r = await this.inner.decide(req);
    if (!me) return r;
    const s = req.specs[r.index];
    if (req.ctx === 'main' && turnKey(req.core) !== this.lastTurn) {
      this.lastTurn = turnKey(req.core);
      t.turns++;
      t.gaugeSum += me.purple ?? 0;
      if ((me.purple ?? 0) < 3) t.lowGaugeTurns++;
    }
    if (req.ctx === 'main' && s?.kind === 'drive' && s.card) drives[s.card.catalog.name] = (drives[s.card.catalog.name] ?? 0) + 1;
    if (req.ctx === 'intercept' && s?.kind === 'pick' && idOf(s.card) === PRELUDE) {
      t.preludeFired++;
      const ob = me.hand.find(h => idOf(h) === OBERON);
      if (ob && s.card && me.cp.current >= ob.currentCost && me.cp.current - s.card.currentCost < ob.currentCost) t.preludeBlocksOberon++;
      this.preludeTurn = turnKey(req.core);
    }
    if (req.ctx === 'unit' && idOf(req.prompt.source) === PRELUDE && s?.card instanceof Unit && s.card.owner.id !== me.id) {
      t.preludeTargets++;
      const outcome = preludeOutcome(s.card, me.purple ?? 0);
      if (outcome === 'kill') t.preludeKill++;
      else if (outcome === 'adjust') t.preludeAdjust++;
      else t.preludeOther++;
    }
    if (req.ctx === 'main' && s?.kind === 'drive' && idOf(s.card) === OBERON) {
      t.oberon++;
      if ((me.purple ?? 0) >= 3) {
        t.oberonG3++;
        const k = me.opponent.field.filter(u => u.currentBP <= 3000).length;
        t.predicted += k >= 2 ? 2 : k;
        if (k >= 1) t.kills1++;
        if (k >= 2) t.kills2++;
      }
      if (this.preludeTurn === turnKey(req.core)) t.preludeBefore++;
      this.pending = { life: me.opponent.life.current };
    }
    return r;
  }
}

const defA = findRoutine(args.routine);
const defB = findRoutine(args.vs);
if (!defA || !defB) throw new Error('unknown routine');
const deckA = namedDeck(args.deck);
const deckB = namedDeck(args['vs-deck'] ?? args.deck);
const games = Number(args.games);
let done = 0;
let wins = 0;
for (let g = 0; g < games; g++) {
  const a = new Probe(defA.make(true));
  const b = defB.make(true);
  const seat = g % 2;
  const rec = await runGame(seat === 0 ? [deckA, deckB] : [deckB, deckA], seat === 0 ? [a, b] : [b, a], {
    gameId: `probe-oberon-${g}`,
    seed: String(Number(args.seed) + Math.floor(g / 2)),
    stallTimeoutMs: 60_000,
    maxTotalActions: 3000,
  });
  if (rec.winner === null || rec.winner === undefined) continue;
  done++;
  if (rec.winner === seat) wins++;
}
const per = (n: number): string => (n / Math.max(done, 1)).toFixed(2);
out(`${args.routine}@${deckA.name} 対 ${args.vs}@${deckB.name}: ${wins}/${done} 勝（${((wins / Math.max(done, 1)) * 100).toFixed(1)}%）`);
out(`オベロン: 召喚 ${per(t.oberon)}/試合（紫 3 以上 ${per(t.oberonG3)}）・破壊 1 体以上 ${t.kills1} 回・2 体以上 ${t.kills2} 回`);
out(`  ライフダメージ: 見込み ${per(t.predicted)}/試合・実測 ${per(t.lifeDmg)}/試合`);
out(`  同じターンに先にプレリュード: ${t.preludeBefore}/${t.oberon} 回`);
out(`プレリュード: 発動 ${per(t.preludeFired)}/試合・対象 ${t.preludeTargets}（倒す: ${t.preludeKill}・オベロン圏へ削る: ${t.preludeAdjust}・その他: ${t.preludeOther}）`);
out(`  プレリュードの CP でオベロンが出せなくなった: ${t.preludeBlocksOberon} 回`);
out(`自分のターン開始時の紫ゲージ: 平均 ${(t.gaugeSum / Math.max(t.turns, 1)).toFixed(2)}・3 未満のターン ${((t.lowGaugeTurns / Math.max(t.turns, 1)) * 100).toFixed(1)}%`);
out(`召喚／試合: ${Object.entries(drives).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${per(v)}`).join('・')}`);
process.exit(0);
