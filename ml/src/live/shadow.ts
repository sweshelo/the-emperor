/**
 * 影 Core（ShadowCore）。
 *
 * 対戦サーバから届く Sync（盤面の JSON）を the-fool の Core に復元し、
 * 学習時と同じ ObservationBuilder / enumerateMainActions をそのまま使えるようにする。
 * JSON 専用のエンコーダを別に書かないことで、学習時と対戦時の観測のずれ（train/serve skew）を防ぐ。
 *
 * - カード ID はサーバと同じものが保たれる（StateLoader が ID を復元する）
 * - 学習時と同じ情報条件にするため、デバッグ用の公開設定で見えている相手の伏せ情報は伏せ直す
 * - 相手のカードのうち正体が判明しているもの（公開ゾーンに出た・選択肢で提示された）は、判明した ID で復元する
 * - 自分のデッキは Sync では ID しか届かないため、デッキリストから他のゾーンに見えているカードを除いて中身を復元する
 *   （学習時の観測はデッキの中身を種類ごとの枚数で使い、順番は使わない）
 * - Sync に含まれない「このゲームで起動・ジョーカーを使ったか」の履歴は呼び出し側から渡す
 */
import { Room } from '@/package/server/room/room';
import { GameLogger } from '@/package/logging';
import { loadState } from '@/sandbox/StateLoader';
import type { Core, History } from '@/package/core/index';
import type { Player } from '@/package/core/class/Player';
import type { Rule } from '@/submodule/suit/types';
import type { IAtom, ICard } from '@/submodule/suit/types/game/card';
import type { IPlayer } from '@/submodule/suit/types/game/player';
import type { SyncPayload } from '@/submodule/suit/types/message/payload/client';
import { findCard } from '../cards';
import { Unit } from '@/package/core/class/card/Unit';
import { Delta } from '@/package/core/class/delta';
import catalog from '@/game-data/catalog';
import { isGameEvent } from '@/game-data/effects/schema/events';

export type SyncBody = SyncPayload['body'];

/** Core.histories をカード ID で表したもの */
export interface HistoryRef {
  cardId: string;
  generation: number;
  action: History['action'];
}

/** 通信も演出もしない、盤面を保持するためだけの Room */
class ShadowRoom extends Room {
  override logger = new GameLogger({ enabled: false });

  constructor(rule: Rule) {
    super('shadow', rule);
    this.sync = (): void => {};
  }

  override soundEffect(): void {}
  override visualEffect(): void {}
  override broadcastToAll(): void {}
  override broadcastToPlayer(): void {}
  override broadcastToAllExcept(): void {}
}

const atom = (c: IAtom): IAtom => ({ id: c.id });

const isRevealedIntercept = (c: IAtom | ICard): boolean => 'revealed' in c && c.revealed === true;

const catalogIdOf = (c: IAtom | ICard): string | undefined =>
  'catalogId' in c && typeof c.catalogId === 'string' ? c.catalogId : undefined;

/** 判明しているカードの正体（Lv は最後に見えたときの値） */
export interface KnownCard {
  catalogId: string;
  lv: number;
}

export interface MaskOptions {
  /** 正体が判明しているカード（カード ID → 最後に見えたときの正体）。相手の伏せカードと自分のデッキの復元に使う */
  known?: ReadonlyMap<string, KnownCard>;
  /** 自分のデッキリスト（カタログ ID。ジョーカーを除く）。指定するとデッキの中身を復元する */
  deckList?: readonly string[];
  /**
   * 試合開始時から持っていた自分のカードの ID。指定すると、それ以外（効果で生成されたカード）は
   * デッキリストから差し引かない
   */
  originalIds?: ReadonlySet<string>;
}

/** 判明済みなら正体付き、そうでなければ ID のみ */
const maskCard = (c: IAtom, known: ReadonlyMap<string, KnownCard> | undefined): IAtom | ICard => {
  const k = known?.get(c.id);
  return k ? { id: c.id, catalogId: k.catalogId, lv: k.lv } : atom(c);
};

/**
 * デッキリストから、デッキ以外のゾーンに見えている自分のカードを除いた残りを、デッキの各カードに割り当てる。
 * 正体が判明しているカード（デッキから選ぶ効果の選択肢など）はその正体を使い、残りに順不同で割り当てる。
 * 効果で生成されたカードは差し引かない。枚数が合わない分は ID のみのまま。
 */
function restoreOwnDeck(p: IPlayer, deckList: readonly string[], opts: MaskOptions): (IAtom | ICard)[] {
  const { known, originalIds } = opts;
  const remaining = new Map<string, number>();
  for (const id of deckList) remaining.set(id, (remaining.get(id) ?? 0) + 1);
  const take = (catalogId: string | undefined): void => {
    const n = catalogId ? remaining.get(catalogId) : undefined;
    if (catalogId && n) remaining.set(catalogId, n - 1);
  };
  const called: unknown = 'called' in p ? p.called : undefined;
  const others: (IAtom | ICard)[] = [...p.hand, ...p.field, ...p.trigger, ...p.trash, ...p.delete];
  if (Array.isArray(called)) others.push(...called.filter((c): c is ICard => typeof c === 'object' && c !== null && 'id' in c));
  for (const c of others) {
    if (originalIds && !originalIds.has(c.id)) continue;
    take(catalogIdOf(c));
  }
  for (const c of p.deck) take(known?.get(c.id)?.catalogId);
  const pool: string[] = [];
  for (const [id, n] of remaining) for (let i = 0; i < n; i++) pool.push(id);
  return p.deck.map(c => {
    const k = known?.get(c.id);
    if (k) return { id: c.id, catalogId: k.catalogId, lv: k.lv };
    const catalogId = pool.shift();
    return catalogId ? { id: c.id, catalogId, lv: 1 } : atom(c);
  });
}

/**
 * selfId から見えない情報を伏せた Sync を返す。
 * サーバのデバッグ設定（rule.debug.reveal）で公開されていても、学習時と同じく伏せる。
 */
export function maskHidden(body: SyncBody, selfId: string, opts: MaskOptions = {}): SyncBody {
  const players: { [key: string]: IPlayer } = {};
  for (const [id, p] of Object.entries(body.players)) {
    if (!p) continue;
    players[id] =
      id === selfId
        ? { ...p, deck: opts.deckList ? restoreOwnDeck(p, opts.deckList, opts) : p.deck.map(atom) }
        : {
            ...p,
            deck: p.deck.map(atom),
            hand: p.hand.map(c => maskCard(c, opts.known)),
            trigger: p.trigger.map(c => (isRevealedIntercept(c) ? c : maskCard(c, opts.known))),
          };
  }
  return { ...body, players };
}

export interface Shadow {
  core: Core;
  me: Player;
}

/**
 * Sync から影 Core を作る。
 * @param body サーバから届いた Sync の body
 * @param selfId 自分のプレイヤー ID
 * @param histories このゲームで記録した起動・ジョーカー・召喚の履歴
 */
export function buildShadow(
  body: SyncBody,
  selfId: string,
  histories: readonly HistoryRef[] = [],
  opts: MaskOptions = {}
): Shadow {
  const room = new ShadowRoom(body.rule);
  const core = room.core;
  loadState(core, maskHidden(body, selfId, opts));
  restoreViruses(core, body);
  const me = core.players.find(p => p.id === selfId);
  if (!me) throw new Error(`player ${selfId} is not in the sync`);
  for (const h of histories) {
    const card = findCard(core, h.cardId);
    if (card) core.histories.push({ card, generation: h.generation, action: h.action });
  }
  return { core, me };
}

/**
 * ウィルス（カタログの type が virus）を本物のユニットに直す。
 * StateLoader は unit / advanced_unit しかユニットとして復元せず、ウィルスを効果の無いダミーにして Delta（攻撃禁止・防御禁止、
 * 2 ターン後の破壊）を捨てる。そのままだと合法手の列挙が「ウィルスでアタック」を出し、サーバに無視されて同じ手を送り続ける。
 */
function restoreViruses(core: Core, body: SyncBody): void {
  for (const player of core.players) {
    const data = body.players[player.id];
    if (!data) continue;
    player.field = player.field.map((unit, i) => {
      const d = data.field[i];
      if (!d || d.id !== unit.id || catalog.get(d.catalogId)?.type !== 'virus') return unit;
      const virus = new Unit(player, d.catalogId);
      virus.id = d.id;
      if ('generation' in d && typeof d.generation === 'number') virus.generation = d.generation;
      virus.lv = d.lv;
      virus.bp = d.bp;
      virus.active = d.active;
      virus.isCopy = d.isCopy;
      virus.isBooted = d.isBooted;
      virus.delta = (d.delta ?? []).map(
        x =>
          new Delta(x.effect, {
            count: x.count,
            event: x.event && isGameEvent(x.event) ? x.event : undefined,
            onlyForOwnersTurn: 'onlyForOwnersTurn' in x && x.onlyForOwnersTurn === true,
            permanent: 'permanent' in x && x.permanent === true,
          })
      );
      return virus;
    });
  }
}

/** Core.histories を HistoryRef に変換する（テスト・記録用） */
export function toHistoryRefs(histories: readonly History[]): HistoryRef[] {
  return histories.map(h => ({ cardId: h.card.id, generation: h.generation, action: h.action }));
}
