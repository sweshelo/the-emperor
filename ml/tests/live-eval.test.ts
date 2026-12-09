/**
 * 対戦時の評価器と安全網：サーバの Sync だけから復元した影 Core の上で、
 * 評価器（メインの操作）と悪手の判定が動くことを確かめる（live/main.ts の --eval / --guard）。
 */
import '../src/env';
import { describe, expect, test } from 'bun:test';
import type { ServerWebSocket } from 'bun';
import { runGame } from '../src/game';
import { HeadlessRoom } from '../src/room';
import { GreedyAgent, type Agent, type DecisionRequest } from '../src/agents';
import { generateDeckPool } from '../src/decks';
import { enumerateMainActions } from '../src/actions';
import { ObservationBuilder } from '../src/encode';
import { EvaluatorAgent } from '../src/evaluator';
import { POTENTIAL_FEATURES, type Potential } from '../src/potential';
import { judgeDecision } from '../src/blunders';
import type { SyncBody } from '../src/live/shadow';
import { LiveTracker } from '../src/live/tracker';

const pool = generateDeckPool(1);

/** 送られた Sync をプレイヤーごとに捕捉する Room を作る（shadow.test.ts と同じ） */
function captureRoom(): { room: HeadlessRoom; latest: Map<string, SyncBody> } {
  const room = new HeadlessRoom('live-eval', { captureSync: true });
  const latest = new Map<string, SyncBody>();
  for (const pid of ['p0', 'p1']) {
    const socket = {
      send: (data: string) => {
        const msg: unknown = JSON.parse(data);
        if (typeof msg === 'object' && msg !== null && 'payload' in msg) {
          const payload = msg.payload;
          if (typeof payload === 'object' && payload !== null && 'type' in payload && payload.type === 'Sync' && 'body' in payload) {
            // oxlint-ignore-next-line typescript/no-unsafe-type-assertion
            latest.set(pid, payload.body as SyncBody);
          }
        }
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    room.clients.set(pid, socket as unknown as ServerWebSocket);
  }
  return { room, latest };
}

/** 係数のファイルがなくても試せるよう、ライフ差とユニット数だけの式を使う */
const potential: Potential = {
  features: [...POTENTIAL_FEATURES],
  w: POTENTIAL_FEATURES.map(f => (f === 'life' ? 1 : f === 'units' || f === 'dominant' ? 0.3 : 0)),
  b: 0,
};

describe('影 Core での評価器と安全網', () => {
  test('メインの操作を影 Core の上で再生して採点でき、悪手の判定も動く', async () => {
    const a = pool[0];
    const b = pool[3];
    if (!a || !b) throw new Error('deck pool is empty');
    const { room, latest } = captureRoom();
    const trackers = new Map([
      ['p0', new LiveTracker('p0', a.cards)],
      ['p1', new LiveTracker('p1', b.cards)],
    ]);
    const greedy = new GreedyAgent();
    const evaluator = new EvaluatorAgent(greedy, () => undefined, { potential, samples: 1 });
    let tried = 0;
    let judged = 0;
    const probe: Agent = {
      name: 'live-eval',
      record: false,
      decide: async req => {
        if (req.ctx !== 'main' || tried >= 6) return greedy.decide(req);
        room.sync(true);
        const tracker = trackers.get(req.playerId);
        const body = latest.get(req.playerId);
        if (!tracker || !body) throw new Error('sync not captured');
        tracker.update(body);
        const shadow = tracker.shadow();
        const specs = enumerateMainActions(shadow.core, shadow.me).map(x => x.spec);
        const obs = new ObservationBuilder(shadow.core, shadow.me, tracker.knowledge).build('main', specs);
        const sreq: DecisionRequest = {
          ...req,
          obs,
          specs,
          n: specs.length,
          kinds: specs.map(s => s.kind),
          core: shadow.core,
          knowledge: tracker.knowledge,
        };
        for (let i = 0; i < specs.length; i++) {
          judgeDecision(sreq, i);
          judged++;
        }
        const kinds = new Set(specs.filter(s => s.kind === 'drive' || s.kind === 'attack').map(s => s.kind));
        // 同じ種類の候補が 2 つ以上ある時だけ評価器がはたらく
        if ([...kinds].some(k => specs.filter(s => s.kind === k).length >= 2)) {
          const before = evaluator.stats.mainEvaluated;
          const res = await evaluator.decide(sreq);
          expect(res.index).toBeGreaterThanOrEqual(0);
          expect(res.index).toBeLessThan(specs.length);
          if (evaluator.stats.mainEvaluated > before) tried++;
        }
        return greedy.decide(req);
      },
    };
    await runGame([a, b], [probe, probe], { room });
    expect(judged).toBeGreaterThan(0);
    expect(tried).toBeGreaterThan(0);
    // 影 Core からのスナップショットでも再生がほとんど失敗しない
    expect(evaluator.stats.failed).toBeLessThanOrEqual(tried);
  }, 120_000);
});
