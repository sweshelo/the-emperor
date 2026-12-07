/**
 * 盤面のスナップショットと、そこからの再生（サンドボックス）。
 *
 * メインフェイズの操作を選ぶ時点（効果の処理がすべて終わっている時点）で盤面を保存しておけば、
 * その操作のあとに出た選択肢のそれぞれについて「保存した盤面 → 同じ操作 → それまでの選択 → 別の選択肢」を
 * 別の Core で再生し、結果の盤面を比べられる。
 *
 * 盤面の保存・復元には、対戦用の影 Core と同じ the-fool の StateLoader を使う。
 * スナップショットは両者の伏せ情報を含む完全な盤面なので、学習時の評価に使う場合は伏せ札を埋め直すこと。
 */
import { loadState } from '@/sandbox/StateLoader';
import type { Core } from '@/package/core/index';
import { Card } from '@/package/core/class/card';
import { Unit } from '@/package/core/class/card/Unit';
import { Intercept } from '@/package/core/class/card/Intercept';
import { Stack } from '@/package/core/class/stack';
import { Delta } from '@/package/core/class/delta';
import { DummyUnit } from '@/sandbox/DummyCard';
import catalog from '@/game-data/catalog';
import { isGameEvent } from '@/game-data/effects/schema/events';
import type { IDelta } from '@/submodule/suit/types/game/card';
import type { Message } from '@/submodule/suit/types/message/message';
import type { Choices } from '@/submodule/suit/types/game/system';
import { realSetTimeout } from './env';
import { HeadlessRoom, type PromptRequest } from './room';
import { findCard } from './cards';
import { toHistoryRefs, type HistoryRef, type SyncBody } from './live/shadow';

/** 盤面の完全なスナップショット（JSON にできる） */
export interface Snapshot {
  body: SyncBody;
  histories: HistoryRef[];
  /** Sync に含まれない、プレイヤーごとの補足情報 */
  extra: Record<string, { library: string[] }>;
  /** 履歴に残っているが、どのゾーンにもないカード（消えたトークンなど） */
  orphans: { id: string; catalogId: string; owner: string }[];
}

/** Core の盤面を保存する。伏せ情報（デッキの並び・手札・トリガー）も含む */
export function snapshot(core: Core): Snapshot {
  const players: Record<string, unknown> = {};
  const extra: Snapshot['extra'] = {};
  for (const p of core.players) {
    players[p.id] = {
      id: p.id,
      name: p.name,
      deck: p.deck,
      hand: p.hand,
      field: p.field,
      trash: p.trash,
      delete: p.delete,
      trigger: p.trigger,
      called: p.called,
      purple: p.purple,
      cp: p.cp,
      life: p.life,
      joker: { card: p.joker.card, gauge: p.joker.gauge },
    };
    extra[p.id] = { library: [...p.library] };
  }
  const game = {
    round: core.round,
    turn: core.turn,
    turnPlayer: core.turn > 0 ? core.getTurnPlayer().id : undefined,
    firstPlayer: core.players[core.firstPlayerIndex]?.id,
  };
  // カードは toJSON で直列化される。JSON を経由して元の Core と参照を共有しないようにする
  const body: SyncBody = JSON.parse(JSON.stringify({ rule: core.room.rule, game, players }));
  const orphans = core.histories
    .filter(h => !findCard(core, h.card.id))
    .map(h => ({ id: h.card.id, catalogId: h.card.catalogId, owner: h.card.owner.id }));
  return { body, histories: toHistoryRefs(core.histories), extra, orphans };
}

/** スナップショットから、別の Core を持つ Room を作る */
export function restore(snap: Snapshot): HeadlessRoom {
  const room = new HeadlessRoom('sandbox');
  const core = room.core;
  loadState(core, snap.body);
  for (const p of core.players) {
    const ex = snap.extra[p.id];
    if (ex) p.library = [...ex.library];
  }
  // どのゾーンにもないカードの履歴は、ゾーンの外に置いた代わりのカードで残す（「このターンに召喚した数」などに効く）
  const orphans = new Map<string, Card>();
  for (const o of snap.orphans) {
    const owner = core.players.find(p => p.id === o.owner);
    if (!owner) continue;
    const card = new Unit(owner, o.catalogId);
    card.id = o.id;
    orphans.set(o.id, card);
  }
  for (const h of snap.histories) {
    const card = findCard(core, h.cardId) ?? orphans.get(h.cardId);
    if (card) core.histories.push({ card, generation: h.generation, action: h.action });
  }
  restoreNonStandardUnits(core, snap.body);
  restoreExtraCardState(core, snap.body);
  remountPermanentEffects(core);
  return room;
}

/**
 * フィールド効果・手札効果で付いた一時的な効果を付け直す。
 * これらの効果は BP やコストを計算する関数（calculator / condition）を持つが、直列化では関数が失われる。
 * エンジンはスタックを処理するたびに「まだ付いていなければ付ける」形でこれらを付けるので、
 * 一度外してから同じ処理を呼べば、関数ごと元どおりになる。
 */
function remountPermanentEffects(core: Core): void {
  const field = core.players.flatMap(p => p.field);
  const handLike = core.players.flatMap(p => [...p.hand, ...p.trigger]);
  const sources = new Set<string>();
  for (const u of field) if ('fieldEffect' in u.catalog && typeof u.catalog.fieldEffect === 'function') sources.add(u.id);
  for (const c of handLike) if ('handEffect' in c.catalog && typeof c.catalog.handEffect === 'function') sources.add(c.id);
  for (const c of [...field, ...handLike]) {
    // フィールド効果で付いたもの（期限なし）だけを外す。同じユニットの効果でも「ターン終了まで」などは残す
    c.delta = c.delta.filter(d => !(d.event === undefined && d.source?.effectCode !== undefined && sources.has(d.source.unit)));
  }
  const firstPlayer = core.players[0];
  if (!firstPlayer) return;
  const stack = new Stack({ type: '_messageReceived', source: firstPlayer, core, parent: undefined });
  for (const u of field) {
    if ('fieldEffect' in u.catalog && typeof u.catalog.fieldEffect === 'function' && !u.hasKeyword('沈黙')) {
      stack.processing = u;
      u.catalog.fieldEffect(stack);
      stack.processing = undefined;
    }
  }
  for (const u of field) {
    for (const d of u.delta) if (d.effect.type === 'dynamic-bp') d.effect.diff = d.calculator?.(u) ?? 0;
  }
  for (const c of handLike) {
    if ('handEffect' in c.catalog && typeof c.catalog.handEffect === 'function') c.catalog.handEffect(core, c);
    for (const d of c.delta) if (d.effect.type === 'dynamic-cost') d.effect.diff = d.calculator?.(c) ?? 0;
  }
}

/** 直列化された一時的な効果から Delta を作り直す（StateLoader と同じ。関数は失われる） */
function toDelta(d: IDelta): Delta {
  const source = 'source' in d && typeof d.source === 'object' && d.source !== null && 'unit' in d.source && typeof d.source.unit === 'string'
    ? { unit: d.source.unit, effectCode: 'effectCode' in d.source && typeof d.source.effectCode === 'string' ? d.source.effectCode : undefined }
    : undefined;
  const flag = (k: string): boolean => k in d && Reflect.get(d, k) === true;
  const options = {
    source,
    onlyForOwnersTurn: flag('onlyForOwnersTurn'),
    permanent: flag('permanent'),
  };
  return d.event && isGameEvent(d.event)
    ? new Delta(d.effect, { ...options, event: d.event, count: d.count })
    : new Delta(d.effect, options);
}

/**
 * StateLoader が通常のユニット・進化ユニット以外（ウィルスなど）を状態なしのダミーにする分を、
 * エンジンと同じ Unit として作り直す
 */
function restoreNonStandardUnits(core: Core, body: SyncBody): void {
  for (const p of core.players) {
    const data = body.players[p.id];
    if (!data) continue;
    p.field = p.field.map((u, i) => {
      const d = data.field[i];
      if (!(u instanceof DummyUnit) || !d || d.id !== u.id || !catalog.get(d.catalogId)) return u;
      const unit = new Unit(p, d.catalogId);
      unit.id = d.id;
      if ('generation' in d && typeof d.generation === 'number') unit.generation = d.generation;
      unit.lv = d.lv;
      unit.bp = d.bp;
      unit.active = d.active;
      unit.isCopy = d.isCopy;
      unit.isBooted = d.isBooted;
      unit.hasBootAbility = d.hasBootAbility;
      unit.delta = (d.delta ?? []).map(toDelta);
      return unit;
    });
  }
}

/** StateLoader が戻さないカードの状態（オーバークロック済み・インターセプトの残り回数）を補う */
function restoreExtraCardState(core: Core, body: SyncBody): void {
  for (const data of Object.values(body.players)) {
    if (!data) continue;
    const all: unknown[] = [...data.deck, ...data.hand, ...data.field, ...data.trigger, ...data.trash, ...data.delete];
    for (const d of all) {
      if (typeof d !== 'object' || d === null || !('id' in d) || typeof d.id !== 'string') continue;
      const card = findCard(core, d.id);
      if (!card) continue;
      if (card instanceof Unit && 'overclocked' in d && typeof d.overclocked === 'boolean') card.overclocked = d.overclocked;
      if (card instanceof Intercept && 'remain' in d && typeof d.remain === 'number') card.remain = d.remain;
    }
  }
}

/** 通信と同じ形の操作（カードは ID だけにする）。別の Core に送るために使う */
export function toWireMessage(message: Message): Message {
  const payload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(message.payload)) payload[k] = v instanceof Card ? { id: v.id } : v;
  const wire: Message = JSON.parse(JSON.stringify({ action: message.action, payload }));
  return wire;
}

/** 選択肢への答え（提示された items の何番目を選んだか。空ならパス） */
export type Answer = number[];

/** 選んだカード ID を、提示された選択肢の番号に直す（再生先ではカード ID が変わることがあるため） */
export function toAnswer(choices: Choices, ids: readonly string[]): Answer {
  const items: { id: string }[] = choices.items;
  return ids.map(id => items.findIndex(it => it.id === id)).filter(i => i >= 0);
}

const fromAnswer = (choices: Choices, answer: Answer): string[] => {
  const items: { id: string }[] = choices.items;
  return answer.flatMap(i => {
    const it = items[i];
    return it ? [it.id] : [];
  });
};

export interface ReplayResult {
  /** 打ち切らずに最後まで処理されたか */
  ok: boolean;
  /** 打ち切りの理由 */
  error?: string;
  /** エンジンに弾かれた操作の数（本物の試合と同じく、弾かれても続ける） */
  rejected: number;
  /** 用意した答えを使い切ったあとに来た選択肢の数 */
  extraPrompts: number;
  /** 再生中にゲームが終わった場合の勝者 */
  winnerId?: string;
  ended: boolean;
}

export interface ReplayOptions {
  /** 用意した答えを使い切ったあとに来た選択肢への答え方（既定はパス／先頭） */
  onExtraPrompt?: (req: PromptRequest, room: HeadlessRoom) => Answer;
  /** 処理が終わらない場合に打ち切るまでの実時間（ミリ秒） */
  timeoutMs?: number;
}

/**
 * Room の Core で操作を順に処理する。途中の選択肢には answers を届いた順に使って答える。
 * 各操作の処理（それに続く効果の解決を含む）が終わるまで待ってから次の操作に進む。
 */
export async function replay(
  room: HeadlessRoom,
  messages: readonly Message[],
  answers: readonly Answer[],
  opts: ReplayOptions = {}
): Promise<ReplayResult> {
  const core = room.core;
  let next = 0;
  let extraPrompts = 0;
  let winnerId: string | undefined;
  let ended = false;
  room.hooks = {
    onPrompt: req => {
      let answer = answers[next];
      if (answer) next++;
      else {
        extraPrompts++;
        answer = opts.onExtraPrompt?.(req, room) ?? (req.choices.type === 'intercept' ? [] : [0]);
      }
      const ids = fromAnswer(req.choices, answer);
      queueMicrotask(() => core.handleEffectResponse(req.promptId, ids));
    },
    onDisplay: promptId => {
      queueMicrotask(() => core.handleContinue(promptId));
    },
    onMulligan: () => {},
    onComplete: r => {
      ended = true;
      winnerId = r.winnerId;
    },
  };
  let timer: ReturnType<typeof realSetTimeout> | undefined;
  const timeout = new Promise<string>(resolve => {
    timer = realSetTimeout(() => resolve('timeout'), opts.timeoutMs ?? 5000);
  });
  let rejected = 0;
  try {
    for (const message of messages) {
      if (ended) break;
      const outcome = await Promise.race([
        core.handleMessage(message).then(
          () => 'done',
          () => 'rejected'
        ),
        timeout,
      ]);
      if (outcome === 'timeout') return { ok: false, error: 'timeout', rejected, extraPrompts, winnerId, ended };
      if (outcome === 'rejected') rejected++;
    }
    return { ok: true, rejected, extraPrompts, winnerId, ended };
  } finally {
    clearTimeout(timer);
    room.hooks = undefined;
  }
}

function canonicalDelta(core: Core, d: unknown): unknown {
  if (typeof d !== 'object' || d === null) return d;
  const source: unknown = Reflect.get(d, 'source');
  const unit = typeof source === 'object' && source !== null ? Reflect.get(source, 'unit') : undefined;
  const sourceCard = typeof unit === 'string' ? findCard(core, unit) : undefined;
  return {
    ...d,
    id: undefined,
    source:
      typeof source === 'object' && source !== null
        ? { unit: sourceCard?.catalogId ?? 'gone', effectCode: Reflect.get(source, 'effectCode') }
        : source,
  };
}

/** 盤面を比較できる形にする。効果で生成されたカードや一時的な効果の ID は再生のたびに変わるので使わない */
export function canonicalState(core: Core): unknown {
  const card = (c: Card, onField = false): unknown => {
    const j: Record<string, unknown> = JSON.parse(JSON.stringify(c));
    if (!onField) {
      // フィールド外のユニットの状態は、フィールドに出るときに設定し直されるので比べない
      for (const k of ['bp', 'currentBP', 'active', 'isBooted', 'overclocked', 'hasBootAbility']) j[k] = undefined;
    }
    const delta: unknown = j.delta;
    return {
      ...j,
      id: undefined,
      // 付け直すと並び順が変わるので、並び順は比べない
      // 効果元は、効果で生成されたカードだと再生のたびに ID が変わるので、カードの種類で表す
      delta: Array.isArray(delta) ? delta.map(d => JSON.stringify(canonicalDelta(core, d))).sort() : delta,
      leaving: undefined,
    };
  };
  return {
    round: core.round,
    turn: core.turn,
    players: core.players.map(p => ({
      id: p.id,
      life: p.life,
      cp: p.cp,
      purple: p.purple,
      gauge: p.joker.gauge,
      jokers: p.joker.card.map(c => card(c)),
      deck: p.deck.map(c => card(c)),
      hand: p.hand.map(c => card(c)),
      field: p.field.map(c => card(c, true)),
      trigger: p.trigger.map(c => card(c)),
      trash: p.trash.map(c => card(c)),
      delete: p.delete.map(c => card(c)),
      called: p.called.map(c => card(c)),
    })),
    histories: core.histories.map(h => [h.card.catalogId, h.generation, h.action]),
  };
}

/** 2 つの盤面の最初の違いを説明する（一致すれば undefined） */
export function diffState(a: unknown, b: unknown, path = ''): string | undefined {
  if (a === b) return undefined;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return `${path}: ${JSON.stringify(a)?.slice(0, 200)} != ${JSON.stringify(b)?.slice(0, 200)}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: 型が違う`;
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return `${path}: 長さ ${a.length} != ${b.length}`;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const d = diffState(Reflect.get(a, k), Reflect.get(b, k), `${path}.${k}`);
    if (d) return d;
  }
  return undefined;
}

