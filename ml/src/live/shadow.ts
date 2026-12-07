/**
 * 影 Core（ShadowCore）。
 *
 * 対戦サーバから届く Sync（盤面の JSON）を the-fool の Core に復元し、
 * 学習時と同じ ObservationBuilder / enumerateMainActions をそのまま使えるようにする。
 * JSON 専用のエンコーダを別に書かないことで、学習時と対戦時の観測のずれ（train/serve skew）を防ぐ。
 *
 * - カード ID はサーバと同じものが保たれる（StateLoader が ID を復元する）
 * - 学習時と同じ情報条件にするため、デバッグ用の公開設定で見えている相手の伏せ情報は伏せ直す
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

/**
 * selfId から見えない情報を伏せた Sync を返す。
 * サーバのデバッグ設定（rule.debug.reveal）で公開されていても、学習時と同じく伏せる。
 */
export function maskHidden(body: SyncBody, selfId: string): SyncBody {
  const players: { [key: string]: IPlayer } = {};
  for (const [id, p] of Object.entries(body.players)) {
    if (!p) continue;
    players[id] =
      id === selfId
        ? { ...p, deck: p.deck.map(atom) }
        : {
            ...p,
            deck: p.deck.map(atom),
            hand: p.hand.map(atom),
            trigger: p.trigger.map(c => (isRevealedIntercept(c) ? c : atom(c))),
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
export function buildShadow(body: SyncBody, selfId: string, histories: readonly HistoryRef[] = []): Shadow {
  const room = new ShadowRoom(body.rule);
  const core = room.core;
  loadState(core, maskHidden(body, selfId));
  const me = core.players.find(p => p.id === selfId);
  if (!me) throw new Error(`player ${selfId} is not in the sync`);
  for (const h of histories) {
    const card = findCard(core, h.cardId);
    if (card) core.histories.push({ card, generation: h.generation, action: h.action });
  }
  return { core, me };
}

/** Core.histories を HistoryRef に変換する（テスト・記録用） */
export function toHistoryRefs(histories: readonly History[]): HistoryRef[] {
  return histories.map(h => ({ cardId: h.card.id, generation: h.generation, action: h.action }));
}
