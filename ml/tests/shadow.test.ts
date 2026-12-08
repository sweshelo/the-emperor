/**
 * 影 Core の一致テスト（train/serve skew の検出）。
 *
 * 学習用の試合の各意思決定点で、
 *   (a) エンジンの Core から直接作った観測
 *   (b) サーバと同じ形式の Sync だけを受け取る対戦用の記録係（live/tracker.ts）が復元した影 Core から作った観測
 * が一致することを確かめる。メインフェイズでは合法手の列挙結果（カード ID 含む）も比較する。
 *
 * 自分のデッキの中身は Sync に含まれないためデッキリストから復元しており、エンジン上の並び順とは一致しない。
 * モデルはエンティティの順番を使わない（位置埋め込みがない）ので、エンティティの集合として比較する。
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
import { ObservationBuilder, type CandidateSpec, type Observation } from '../src/encode';
import type { ICard } from '@/submodule/suit/types/game/card';
import type { IPlayer } from '@/submodule/suit/types/game/player';
import { maskHidden, type SyncBody } from '../src/live/shadow';
import { LiveTracker } from '../src/live/tracker';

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

/** エンティティの順番に依らない比較用の形（参照は参照先エンティティの中身で表す） */
function canonical(o: Observation): unknown {
  const key = (i: number): string => (i >= 0 ? JSON.stringify([o.eid[i], o.fid[i], o.ef[i]]) : '-');
  return {
    ctx: o.ctx,
    g: o.g,
    entities: o.eid.map((_, i) => key(i)).sort(),
    candidates: o.cf.map((f, i) => [f, key(o.cref[i] ?? -1), key(o.cref2[i] ?? -1)]),
    src: key(o.src),
  };
}

/** 観測の最初の差分を説明する（失敗時のデバッグ用） */
function describeDiff(a: Observation, b: Observation): string {
  const ca = canonical(a);
  const cb = canonical(b);
  if (typeof ca !== 'object' || ca === null || typeof cb !== 'object' || cb === null) return 'unknown';
  for (const k of ['ctx', 'g', 'entities', 'candidates', 'src'] as const) {
    const x = JSON.stringify(Reflect.get(ca, k));
    const y = JSON.stringify(Reflect.get(cb, k));
    if (x !== y) {
      if (k === 'entities') {
        const xs: unknown = Reflect.get(ca, k);
        const ys: unknown = Reflect.get(cb, k);
        if (Array.isArray(xs) && Array.isArray(ys)) {
          const onlyA = xs.filter(e => !ys.includes(e)).slice(0, 2);
          const onlyB = ys.filter(e => !xs.includes(e)).slice(0, 2);
          return `entities: engine only ${onlyA.join(' ')} | shadow only ${onlyB.join(' ')}`;
        }
      }
      return `${k}: ${x.slice(0, 300)} != ${y.slice(0, 300)}`;
    }
  }
  return 'unknown';
}

describe('shadow core parity', () => {
  test('Sync だけから復元した盤面の観測・合法手が、エンジンの盤面と一致する', async () => {
    let checked = 0;
    let mainChecked = 0;
    let detachedSource = 0;
    let generatedInDeck = 0;
    const mismatches: string[] = [];

    const games = Number(process.env.PARITY_GAMES ?? 6);
    for (let g = 0; g < games; g++) {
      const [a, b] = [pool[g % pool.length], pool[(g + 3) % pool.length]];
      if (!a || !b) throw new Error('deck pool is empty');
      const { room, latest } = captureRoom();
      const trackers = new Map([
        ['p0', new LiveTracker('p0', a.cards)],
        ['p1', new LiveTracker('p1', b.cards)],
      ]);
      const random = new RandomAgent();
      /** 最初の判断時点で持っていた各プレイヤーのカード ID（効果で生成されたカードの判定用） */
      const originals = new Map<string, Set<string>>();
      const probe: Agent = {
        name: 'parity',
        record: false,
        decide: async req => {
          // 判断時点の盤面をサーバと同じ形式で直列化させ、両者の記録係に渡す（学習時も両者の判断のたびに記録する）
          room.sync(true);
          for (const [pid, t] of trackers) {
            const body = latest.get(pid);
            if (!body) throw new Error('sync not captured');
            t.update(body);
          }
          const tracker = trackers.get(req.playerId);
          if (!tracker) throw new Error(`unknown player ${req.playerId}`);
          // 選択肢として提示されたカードは提示されたプレイヤーに判明する（対戦時は Choices の items から記録する）
          if (req.ctx !== 'main' && req.ctx !== 'mulligan' && req.ctx !== 'option') {
            const items: ICard[] = req.specs.flatMap(s => (s.card ? [{ id: s.card.id, catalogId: s.card.catalogId, lv: s.card.lv }] : []));
            tracker.reveal(items);
          }
          const shadow = tracker.shadow();
          const me = req.core.players.find(p => p.id === req.playerId);
          if (!me) throw new Error(`unknown player ${req.playerId}`);
          let original = originals.get(req.playerId);
          if (!original) {
            original = new Set([...me.deck, ...me.hand, ...me.field, ...me.trigger, ...me.trash, ...me.delete].map(c => c.id));
            originals.set(req.playerId, original);
          }
          // 効果で生成されてデッキに入ったカードは Sync では ID しか分からず、対戦時にも正体を復元できない（既知の制約）
          const generated = me.deck.some(c => !original.has(c.id));
          if (generated) generatedInDeck++;

          // 候補・効果元はカード ID で影 Core 上のカードに読み替える
          const specs: CandidateSpec[] = req.specs.map(s => ({
            ...s,
            card: s.card ? findCard(shadow.core, s.card.id) : undefined,
            card2: s.card2 ? findCard(shadow.core, s.card2.id) : undefined,
          }));
          const prompt = {
            event: req.prompt.event,
            source: req.prompt.source ? findCard(shadow.core, req.prompt.source.id) : undefined,
          };
          // 効果元が盤面のどこにもないカード（使用中のトリガーなど）は Sync に含まれず、対戦時にも復元できない（既知の制約）
          const detached = req.prompt.source !== undefined && prompt.source === undefined;
          if (detached) detachedSource++;
          const obs = new ObservationBuilder(shadow.core, shadow.me, tracker.knowledge).build(req.ctx, specs, prompt);
          if (!detached && !generated && JSON.stringify(canonical(obs)) !== JSON.stringify(canonical(req.obs))) {
            mismatches.push(`obs ${req.ctx} r${req.core.round}t${req.core.turn} ${describeDiff(req.obs, obs)}`);
          }

          if (req.ctx === 'main') {
            const shadowKeys = enumerateMainActions(shadow.core, shadow.me).map(m => specKey(m.spec));
            const engineKeys = req.specs.map(specKey);
            // 1ターンの行動数上限でターン終了だけに絞られた場合は比較しない
            if (engineKeys.length > 1 || shadowKeys.length === 1) {
              if (JSON.stringify(shadowKeys) !== JSON.stringify(engineKeys)) {
                const onlyEngine = engineKeys.filter(k => !shadowKeys.includes(k));
                const onlyShadow = shadowKeys.filter(k => !engineKeys.includes(k));
                const name = (k: string): string => {
                  const c = findCard(req.core, k.split(':')[1] ?? '');
                  return c ? `${k.split(':')[0]}:${c.catalog.name}` : k;
                };
                mismatches.push(
                  `main r${req.core.round}t${req.core.turn}: engine only ${onlyEngine.map(name).join(',')} | shadow only ${onlyShadow.map(name).join(',')}`
                );
              }
              mainChecked++;
            }
          }
          checked++;
          const res = await random.decide(req);
          // 起動・ジョーカーの履歴は Sync に含まれないため、対戦時と同じく自分の行動から記録する
          const chosen = req.ctx === 'main' ? req.specs[res.index] : undefined;
          const card = chosen?.card ? findCard(shadow.core, chosen.card.id) : undefined;
          if (card && (chosen?.kind === 'boot' || chosen?.kind === 'joker')) tracker.recordAction(chosen.kind, card);
          return res;
        },
      };
      const rec = await runGame([a, b], [probe, probe], { room });
      expect(rec.error).toBeUndefined();
    }

    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(checked).toBeGreaterThan(50);
    // 盤面にない効果元はまれ（多いなら対戦時の観測が学習時から大きくずれている）
    expect(detachedSource).toBeLessThan(checked * 0.05);
    expect(generatedInDeck).toBeLessThan(checked * 0.1);
    expect(mainChecked).toBeGreaterThan(20);
  }, Number(process.env.PARITY_GAMES ?? 6) * 40_000);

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
        op: player('op', { deck: [card('d2')], hand: [card('h2'), card('h3')], trigger: [card('t1'), card('t2', { revealed: true })] }),
      },
    };
    const masked = maskHidden(body, 'me', { known: new Map([['h3', { catalogId: 'y', lv: 1 }]]) });
    expect(masked.players.me?.hand).toEqual([card('h1')]);
    expect(masked.players.me?.deck).toEqual([{ id: 'd1' }]);
    // 判明済みのカードだけ正体付きで残る
    const knownCard: ICard = { id: 'h3', catalogId: 'y', lv: 1 };
    expect(masked.players.op?.hand).toEqual([{ id: 'h2' }, knownCard]);
    expect(masked.players.op?.deck).toEqual([{ id: 'd2' }]);
    expect(masked.players.op?.trigger.map(c => c.id)).toEqual(['t1', 't2']);
    expect(masked.players.op?.trigger[0]).toEqual({ id: 't1' });
    expect(masked.players.op?.trigger[1]).toHaveProperty('revealed', true);
  });

  test('自分のデッキの中身は、デッキリストから他のゾーンに見えているカードを除いて復元する', () => {
    const card = (id: string, catalogId: string): ICard => ({ id, catalogId, lv: 1 });
    const me: IPlayer = {
      id: 'me',
      name: 'me',
      deck: [{ id: 'd1' }, { id: 'd2' }],
      hand: [card('h1', 'A')],
      field: [],
      // 効果で生成されたカード（試合開始時に無かった ID）は差し引かない
      trash: [card('x1', 'B'), card('gen', 'C')],
      delete: [],
      trigger: [],
      cp: { current: 0, max: 0 },
      life: { current: 8, max: 8 },
      joker: { card: [], gauge: 0 },
      purple: undefined,
    };
    const body: SyncBody = {
      // oxlint-ignore-next-line typescript/no-unsafe-type-assertion
      rule: {} as SyncBody['rule'],
      game: { round: 1, turn: 1, turnPlayer: 'me', firstPlayer: 'me' },
      players: { me },
    };
    const masked = maskHidden(body, 'me', { deckList: ['A', 'A', 'B', 'C'], originalIds: new Set(['d1', 'd2', 'h1', 'x1']) });
    const ids = masked.players.me?.deck.map(c => ('catalogId' in c ? c.catalogId : undefined)).sort();
    expect(ids).toEqual(['A', 'C']);
  });
});
