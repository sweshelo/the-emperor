/** 珍獣ルーチンの試合を、判断の理由つきで追う（ルーチンの改善用）。
 *   bun ml/tools/trace-chinju.ts <相手のルーチン> <相手のデッキ> <試合数>   例: routine red 3
 * 出力: TRACE_OUT（絶対パス。env が the-fool に chdir するため）
 */
import '../src/env';
import { runGame } from '../src/game';
import type { Agent, DecisionRequest, DecisionResult } from '../src/agents';
import { CHINJU_DECK, ChinjuRoutineAgent } from '../src/routine-chinju';
import { Unit } from '@/package/core/class/card';
import { NAMED_DECKS, findRoutine } from '../src/named-decks';
const opp = process.argv[2] ?? 'routine-generic';
const oppDeck = process.argv[3] ?? 'chinju';
const games = Number(process.argv[4] ?? 1);
import { appendFileSync, writeFileSync } from 'node:fs';
const OUT = process.env.TRACE_OUT ?? 'trace-chinju.txt';
writeFileSync(OUT, '');
const lines = { push: (l: string) => appendFileSync(OUT, l + '\n') };
const inner = new ChinjuRoutineAgent();
let lastTurnKey = '';
const wrap: Agent = {
  name: 'trace', record: false,
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return inner.decide(req);
    const key = `${req.core.round}`;
    if (key !== lastTurnKey && req.ctx === 'main') {
      lastTurnKey = key;
      lines.push(`--- R${req.core.round} life ${me.life.current}/${me.opponent.life.current} cp ${me.cp.current} purple ${me.purple ?? 0} deck ${me.deck.length} hand[${me.hand.map(c => c.catalog.name + c.lv).join(',')}] trig[${me.trigger.map(c => c.catalog.name).join(',')}] field[${me.field.map(c => c.catalog.name + c.lv).join(',')}] opp[${me.opponent.field.map(c => c.catalog.name + ':' + (c instanceof Unit ? c.currentBP : '')).join(',')}]`);
    }
    let r: DecisionResult;
    try { r = await inner.decide(req); } catch (e) { lines.push('THROW ' + req.ctx + ' ' + (e instanceof Error ? String(e.stack) : String(e))); throw e; }
    const s = req.specs[r.index];
    if (req.ctx !== 'block' || s?.kind !== 'pass')
      lines.push(`  [${req.ctx}] ${s?.kind} ${s?.card?.catalog.name ?? ''}${s?.card2 ? '/' + s.card2.catalog.name : ''}  hand ${me.hand.length} cp ${me.cp.current} deck ${me.deck.length}  // ${r.note ?? ''}`);
    return r;
  },
};
const def = findRoutine(opp);
const oppList = NAMED_DECKS[oppDeck];
if (!def || !oppList) throw new Error(`unknown routine/deck: ${opp} ${oppDeck}`);
for (let g = 0; g < games; g++) {
  const rec = await runGame([CHINJU_DECK, oppList], [wrap, def.make(true)], { gameId: 'g' + g });
  lines.push('=== ' + JSON.stringify({ winner: rec.winner, reason: rec.reason, turns: rec.turns, error: rec.error }));
}
process.exit(0);
