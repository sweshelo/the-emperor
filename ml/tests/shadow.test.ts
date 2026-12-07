/**
 * 影 Core の一致テスト（train/serve skew の検出）。
 *
 * 学習用の試合の各意思決定点で、
 *   (a) エンジンの Core から直接作った観測
 *   (b) Core → サーバと同じ Sync の JSON → StateLoader で復元した影 Core から作った観測
 * が一致することを確かめる。メインフェイズでは合法手の列挙結果（カード ID 含む）も比較する。
 */
import '../src/env';
import { describe, expect, test } from 'bun:test';
import type { ServerWebSocket } from 'bun';
import { runGame } from '../src/game';
import { HeadlessRoom } from '../src/room';
import { RandomAgent, type Agent } from '../src/agents';
import { generateDeckPool } from '../src/decks';
import { enumerateMainActions } from '../src/actions';
import { findCard } from '../src/cards';
import { ObservationBuilder, getVocab, setVocab, type CandidateSpec, type Observation } from '../src/encode';
import type { ICard } from '@/submodule/suit/types/game/card';
import type { IPlayer } from '@/submodule/suit/types/game/player';
import { buildShadow, maskHidden, toHistoryRefs, type SyncBody } from '../src/live/shadow';

const pool = generateDeckPool(1);

/** 送られた Sync をプレイヤーごとに捕捉する Room を作る */
function captureRoom(): { room: HeadlessRoom; latest: Map<string, SyncBody> } {
  const room = new HeadlessRoom('parity', { captureSync: true });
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

/** 候補を ID ベースの比較可能な形にする */
const specKey = (s: CandidateSpec): string => `${s.kind}:${s.card?.id ?? '-'}:${s.card2?.id ?? '-'}:${s.optionIndex ?? '-'}`;

/** 観測の最初の差分を説明する（失敗時のデバッグ用） */
function describeDiff(a: Observation, b: Observation): string {
  for (const k of ['ctx', 'g', 'eid', 'cref', 'cref2'] as const) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return `${k}: ${JSON.stringify(a[k])} != ${JSON.stringify(b[k])}`;
  }
  for (const k of ['ef', 'cf'] as const) {
    const n = Math.max(a[k].length, b[k].length);
    for (let i = 0; i < n; i++) {
      const x = a[k][i] ?? [];
      const y = b[k][i] ?? [];
      const j = x.findIndex((v, idx) => v !== y[idx]);
      if (j >= 0 || x.length !== y.length) return `${k}[${i}][${j}]: ${x[j]} != ${y[j]} (eid=${a.eid[i]})`;
    }
  }
  return 'unknown';
}

describe('shadow core parity', () => {
  test('Sync から復元した盤面の観測・合法手が、エンジンの盤面と一致する', async () => {
    let checked = 0;
    let mainChecked = 0;
    const mismatches: string[] = [];

    const games = Number(process.env.PARITY_GAMES ?? 6);
    for (let g = 0; g < games; g++) {
      const [a, b] = [pool[g % pool.length], pool[(g + 3) % pool.length]];
      if (!a || !b) throw new Error('deck pool is empty');
      const { room, latest } = captureRoom();
      const random = new RandomAgent();
      const probe: Agent = {
        name: 'parity',
        record: false,
        decide: async req => {
          // 判断時点の盤面をサーバと同じ形式で直列化させる
          room.sync(true);
          const body = latest.get(req.playerId);
          if (!body) throw new Error('sync not captured');
          const shadow = buildShadow(body, req.playerId, toHistoryRefs(req.core.histories));

          // 候補はカード ID で影 Core 上のカードに読み替える
          const specs: CandidateSpec[] = req.specs.map(s => ({
            ...s,
            card: s.card ? findCard(shadow.core, s.card.id) : undefined,
            card2: s.card2 ? findCard(shadow.core, s.card2.id) : undefined,
          }));
          const obs = new ObservationBuilder(shadow.core, shadow.me).build(req.ctx, specs);
          if (JSON.stringify(obs) !== JSON.stringify(req.obs)) {
            mismatches.push(`obs ${req.ctx} r${req.core.round}t${req.core.turn} ${describeDiff(req.obs, obs)}`);
          }

          if (req.ctx === 'main') {
            const shadowKeys = enumerateMainActions(shadow.core, shadow.me).map(m => specKey(m.spec));
            const engineKeys = req.specs.map(specKey);
            // 1ターンの行動数上限でターン終了だけに絞られた場合は比較しない
            if (engineKeys.length > 1 || shadowKeys.length === 1) {
              if (JSON.stringify(shadowKeys) !== JSON.stringify(engineKeys)) {
                mismatches.push(`main r${req.core.round}t${req.core.turn}: ${engineKeys.join(',')} != ${shadowKeys.join(',')}`);
              }
              mainChecked++;
            }
          }
          checked++;
          return random.decide(req);
        },
      };
      const rec = await runGame([a, b], [probe, probe], { room });
      expect(rec.error).toBeUndefined();
    }

    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(checked).toBeGreaterThan(50);
    expect(mainChecked).toBeGreaterThan(20);
  }, 120_000);

  test('デバッグ公開設定で見えている相手の手札・デッキ・伏せトリガーは伏せられる', () => {
    const card = (id: string, extra: Record<string, unknown> = {}): ICard => ({ id, catalogId: 'x', lv: 1, ...extra });
    const player = (id: string, cards: { deck: ICard[]; hand: ICard[]; trigger: ICard[] }): IPlayer => ({
      id,
      name: id,
      ...cards,
      field: [],
      trash: [],
      delete: [],
      cp: { current: 0, max: 0 },
      life: { current: 8, max: 8 },
      joker: { card: [], gauge: 0 },
      purple: undefined,
    });
    const body: SyncBody = {
      // oxlint-ignore-next-line typescript/no-unsafe-type-assertion
      rule: {} as SyncBody['rule'],
      game: { round: 1, turn: 1, turnPlayer: 'me', firstPlayer: 'me' },
      players: {
        me: player('me', { deck: [card('d1')], hand: [card('h1')], trigger: [] }),
        op: player('op', { deck: [card('d2')], hand: [card('h2')], trigger: [card('t1'), card('t2', { revealed: true })] }),
      },
    };
    const masked = maskHidden(body, 'me');
    expect(masked.players.me?.hand).toEqual([card('h1')]);
    expect(masked.players.me?.deck).toEqual([{ id: 'd1' }]);
    expect(masked.players.op?.hand).toEqual([{ id: 'h2' }]);
    expect(masked.players.op?.deck).toEqual([{ id: 'd2' }]);
    expect(masked.players.op?.trigger.map(c => c.id)).toEqual(['t1', 't2']);
    expect(masked.players.op?.trigger[0]).toEqual({ id: 't1' });
    expect(masked.players.op?.trigger[1]).toHaveProperty('revealed', true);
  });
});

describe('vocab', () => {
  test('語彙を固定すると、カタログの並びに関係なく同じインデックスになる', () => {
    const original = [...getVocab()];
    try {
      const reversed = [...original].reverse();
      setVocab(reversed);
      expect(getVocab()[0]).toBe(original[original.length - 1]);
      setVocab(original.slice(1));
      expect(getVocab().length).toBe(original.length - 1);
    } finally {
      setVocab(original);
    }
  });
});
