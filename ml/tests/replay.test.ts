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
import { WindowRecorder, canonicalState, diffState, replay, restore, toAnswer, type ActionWindow } from '../src/sandbox';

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
      const room = new HeadlessRoom('replay');
      const core = room.core;
      const rng = mulberry32(1000 + g);
      const recorder = new WindowRecorder(room);
      const seeds = new Map<ActionWindow, number>();
      // エンジンの乱数は Core ごとなので、区間の始まりの状態を覚えて、復元した Core に写す
      const rngStates = new Map<ActionWindow, [number, number, number, number]>();

      const finish = async (w: ActionWindow): Promise<void> => {
        const expected = canonicalState(core);
        const answers = w.prompts.map(p => toAnswer(p.choices, p.answer ?? []));
        Math.random = mulberry32(seeds.get(w) ?? 0);
        const sandbox = restore(w.snap);
        const state = rngStates.get(w);
        if (state) sandbox.core.rng.state = state;
        const r = await replay(sandbox, w.messages, answers);
        const actual = canonicalState(sandbox.core);
        checked++;
        if (w.prompts.length) withPrompts++;
        const diff = diffState(expected, actual);
        if (diff || !r.ok || r.extraPrompts > 0) {
          const where = `game ${g} turn ${w.snap.body.game.turn} ${w.messages[0]?.payload.type ?? '?'} prompts=${w.prompts.length}`;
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

      // 操作ごとに区間を区切る。区間の始まりで前の区間を再生して比べ、乱数を既知のシードに揃える
      recorder.beforeWindow = async prev => {
        if (prev) await finish(prev);
      };
      recorder.onWindow = w => {
        const seed = Math.floor(rng() * 2 ** 31);
        seeds.set(w, seed);
        Math.random = mulberry32(seed);
        rngStates.set(w, core.rng.state);
      };
      const agent: Agent = {
        name: 'replay-probe',
        record: false,
        decide: async req => ({ index: Math.floor(rng() * req.n) }),
      };
      const rec = await runGame([a, b], [agent, agent], { room, stallTimeoutMs: 60_000 });
      if (recorder.current) await finish(recorder.current);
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
