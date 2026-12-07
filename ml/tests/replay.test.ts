/**
 * スナップショットからの再生の再現性テスト。
 *
 * 試合中、メインフェイズの操作を選ぶたびに盤面を保存し、乱数を既知のシードに揃えてから本物の試合を進める。
 * 次のメインフェイズの判断（またはゲーム終了）の時点で、
 *   (a) 本物の試合の盤面
 *   (b) 保存した盤面を別の Core に復元し、同じシード・同じ操作・同じ選択で再生した盤面
 * が一致するかを確かめる。一致しない場合、スナップショットに載らない状態がある。
 *
 *   REPLAY_GAMES=20 bun test tests/replay.test.ts
 *   ML_DECKS=data/pool.json REPLAY_GAMES=20 bun test tests/replay.test.ts   # 実デッキで
 */
import { mulberry32 } from '../src/env';
import { describe, expect, test } from 'bun:test';
import { runGame } from '../src/game';
import { HeadlessRoom } from '../src/room';
import type { Agent } from '../src/agents';
import { generateDeckPool, loadDeckPool, type DeckList } from '../src/decks';
import { canonicalState, diffState, replay, restore, snapshot, toAnswer, toWireMessage, type Snapshot } from '../src/sandbox';
import type { Message } from '@/submodule/suit/types/message/message';
import type { Choices } from '@/submodule/suit/types/game/system';

/** 選択肢の提示を記録する Room */
class RecordingRoom extends HeadlessRoom {
  onChoices: ((promptId: string, choices: Choices) => void) | undefined;

  private record(message: Message): void {
    const p = message.payload;
    if (p.type === 'Choices') this.onChoices?.(p.promptId, p.choices);
  }

  override broadcastToAll(message: Message): void {
    this.record(message);
    super.broadcastToAll(message);
  }

  override broadcastToPlayer(playerId: string, message: Message): void {
    this.record(message);
    super.broadcastToPlayer(playerId, message);
  }
}

interface Window {
  snap: Snapshot;
  seed: number;
  /** 区間内のメインの操作（候補が 1 つの判断はエージェントを通らないので、複数入ることがある） */
  messages: Message[];
  /** 届いた順の選択肢と答え（同じ効果から同じミリ秒に出た選択肢は promptId が重なるので、ID ではなく順番で対応させる） */
  prompts: { promptId: string; choices: Choices; answer?: string[] }[];
  turn: number;
  kind: string;
}

async function loadPool(): Promise<DeckList[]> {
  const path = process.env.ML_DECKS;
  return path ? loadDeckPool(path) : generateDeckPool(1);
}

describe('snapshot replay', () => {
  test('保存した盤面から同じ操作・選択を再生すると、本物の試合と同じ盤面になる', async () => {
    const pool = await loadPool();
    const games = Number(process.env.REPLAY_GAMES ?? 4);
    let checked = 0;
    let withPrompts = 0;
    const mismatches: string[] = [];
    const failures = new Map<string, number>();

    const only = process.env.REPLAY_ONLY ? Number(process.env.REPLAY_ONLY) : undefined;
    for (let g = 0; g < games; g++) {
      if (only !== undefined && g !== only) continue;
      const a = pool[(g * 7) % pool.length];
      const b = pool[(g * 7 + 3) % pool.length];
      if (!a || !b) throw new Error('deck pool is empty');
      const room = new RecordingRoom('replay');
      const core = room.core;
      const rng = mulberry32(1000 + g);
      let window: Window | undefined;

      // 操作と選択の記録（本物の Core のメソッドを包む）
      const handleMessage = core.handleMessage.bind(core);
      core.handleMessage = async (m: Message) => {
        window?.messages.push(toWireMessage(m));
        return handleMessage(m);
      };
      const handleEffectResponse = core.handleEffectResponse.bind(core);
      core.handleEffectResponse = (promptId: string, ids: string[]) => {
        const p = window?.prompts.find(x => x.promptId === promptId && !x.answer);
        if (p) p.answer = ids;
        return handleEffectResponse(promptId, ids);
      };
      room.onChoices = (promptId, choices) => window?.prompts.push({ promptId, choices });

      const finish = async (w: Window): Promise<void> => {
        if (!w.messages.length) return;
        const expected = canonicalState(core);
        const answers = w.prompts.map(p => toAnswer(p.choices, p.answer ?? []));
        Math.random = mulberry32(w.seed);
        const sandbox = restore(w.snap);
        const r = await replay(sandbox, w.messages, answers);
        const actual = canonicalState(sandbox.core);
        checked++;
        if (w.prompts.length) withPrompts++;
        const diff = diffState(expected, actual);
        if (diff || !r.ok || r.extraPrompts > 0) {
          const where = `game ${g} turn ${w.turn} ${w.kind} ops=${w.messages.length} prompts=${w.prompts.length}`;
          const why = diff ?? `${r.error ?? ''} extra=${r.extraPrompts}`;
          const key = why.replace(/\[\d+\]|\.\d+/g, '[i]').slice(0, 80);
          failures.set(key, (failures.get(key) ?? 0) + 1);
          if (mismatches.length < 15) mismatches.push(`${where}: ${why}`);
          if (process.env.REPLAY_DEBUG && diff) {
            // 違いのあったカードの中身を両方出す（.players.0.field.1.delta... → .players.0.field.1 まで）
            if (/^\.players\.\d+\.\w+: 長さ/.test(diff)) {
              const zone = diff.split(':')[0]?.split('.').filter(Boolean) ?? [];
              const at = (o: unknown): unknown => zone.reduce<unknown>((x, k) => (typeof x === 'object' && x !== null ? Reflect.get(x, k) : undefined), o);
              const names = (o: unknown): unknown => (Array.isArray(o) ? o.map(c => (typeof c === 'object' && c !== null ? Reflect.get(c, 'catalogId') : c)) : o);
              process.stderr.write(`[debug] ${where}
  本物: ${JSON.stringify(names(at(expected)))}
  再生: ${JSON.stringify(names(at(actual)))}
  操作: ${JSON.stringify(w.messages.map(m => m.payload))}
  選択: ${JSON.stringify(w.prompts.map(p => ({ type: p.choices.type, items: p.choices.items.map(it => ('catalogId' in it ? it.catalogId : it.id)), answer: p.answer })))}
`);
            }
            if (diff.startsWith('.histories')) {
              process.stderr.write(`[debug] ${where}
  本物: ${JSON.stringify(Reflect.get(Object(expected), 'histories'))}
  再生: ${JSON.stringify(Reflect.get(Object(actual), 'histories'))}
  保存: ${JSON.stringify(w.snap.histories)}
`);
            }
            const m = diff.match(/^(\.players\.\d+\.\w+\.\d+)/);
            if (m?.[1]) {
              const at = (o: unknown): unknown => m[1]?.split('.').filter(Boolean).reduce<unknown>((x, k) => (typeof x === 'object' && x !== null ? Reflect.get(x, k) : undefined), o);
              process.stderr.write(`[debug] ${where}
  本物: ${JSON.stringify(at(expected))}
  再生: ${JSON.stringify(at(actual))}
`);
            }
          }
        }
      };

      const agent: Agent = {
        name: 'replay-probe',
        record: false,
        decide: async req => {
          const index = Math.floor(rng() * req.n);
          if (req.ctx === 'main') {
            if (window) await finish(window);
            const seed = Math.floor(rng() * 2 ** 31);
            window = {
              snap: snapshot(req.core),
              seed,
              messages: [],
              prompts: [],
              turn: req.core.turn,
              kind: req.kinds[index] ?? '?',
            };
            Math.random = mulberry32(seed);
          }
          return { index };
        },
      };
      const rec = await runGame([a, b], [agent, agent], { room, stallTimeoutMs: 60_000 });
      if (window) await finish(window);
      if (rec.error) throw new Error(`game ${g} failed: ${rec.error}`);
    }

    const summary = [...failures].sort((x, y) => y[1] - x[1]).map(([k, n]) => `  ${n}× ${k}`);
    process.stderr.write(
      `[replay] ${checked} 操作を確認（うち選択肢あり ${withPrompts}）。不一致 ${[...failures.values()].reduce((s, n) => s + n, 0)}\n` +
        (summary.length ? `${summary.join('\n')}\n例:\n  ${mismatches.join('\n  ')}\n` : '')
    );
    expect(checked).toBeGreaterThan(0);
    expect(mismatches).toEqual([]);
  }, Number(process.env.REPLAY_GAMES ?? 4) * 60_000);
});
