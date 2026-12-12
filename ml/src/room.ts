/**
 * WebSocket を持たないヘッドレス Room。
 * エンジンからクライアントへ送られるメッセージを捕捉し、意思決定要求としてゲームドライバへ渡す。
 */
import { Room } from '@/package/server/room/room';
import { GameLogger } from '@/package/logging';
import type { Message } from '@/submodule/suit/types/message/message';
import type { Choices } from '@/submodule/suit/types/game/system';

export interface PromptRequest {
  promptId: string;
  playerId: string;
  choices: Choices;
}

export interface GameResult {
  winnerId: string | undefined;
  reason: string;
}

export interface RoomHooks {
  /** System.prompt / ブロック選択など、選択肢付きの入力要求 */
  onPrompt: (req: PromptRequest) => void;
  /** マリガン開始 */
  onMulligan: (playerId: string) => void;
  /** 効果表示（即座に続行させる） */
  onDisplay: (promptId: string) => void;
  /** ゲーム終了 */
  onComplete: (result: GameResult) => void;
}

export class HeadlessRoom extends Room {
  override logger = new GameLogger({ enabled: false });
  hooks: RoomHooks | undefined;

  /**
   * @param captureSync true の場合、Sync を無効化しない（clients に登録したソケットへ送られる）。
   *   学習では不要な直列化を省くため、既定では無効化する。
   * @param seed 試合の乱数のシード（カードの ID もこれで決まる）。未指定なら暗号論的乱数
   */
  constructor(name: string, opts: { captureSync?: boolean; seed?: string } = {}) {
    super(name);
    if (opts.seed !== undefined) this.core.setSeed(opts.seed);
    if (!opts.captureSync) this.sync = (): void => {};
  }

  override soundEffect(): void {}

  override visualEffect(): void {}

  override broadcastToAll(message: Message): void {
    this.dispatch(message, undefined);
  }

  override broadcastToPlayer(playerId: string, message: Message): void {
    this.dispatch(message, playerId);
  }

  override broadcastToAllExcept(): void {}

  private dispatch(message: Message, targetPlayerId: string | undefined): void {
    const hooks = this.hooks;
    if (!hooks) return;
    const payload = message.payload;
    switch (payload.type) {
      case 'Choices':
        hooks.onPrompt({ promptId: payload.promptId, playerId: payload.player, choices: payload.choices });
        return;
      case 'DisplayEffect':
        hooks.onDisplay(payload.promptId);
        return;
      case 'MulliganStart':
        if (targetPlayerId) hooks.onMulligan(targetPlayerId);
        return;
      case 'SituationCompleted':
        hooks.onComplete({ winnerId: payload.winner, reason: payload.reason });
        return;
      default:
        return;
    }
  }
}
