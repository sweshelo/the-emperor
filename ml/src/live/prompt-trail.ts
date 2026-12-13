/**
 * 選択要求（Choices）の文脈を、サーバから届いたメッセージから組み立てる係。
 *
 * 対戦用の LivePlayer と、記録から手本を作る live-dataset.ts で共有する（両者で観測がずれないように）。
 * - 効果表示（DisplayEffect）のスタック ID → 効果元のユニット
 * - アタックの演出（VisualEffect）→ 宣言中のアタッカー（ブロック選択の文脈）
 */
import type { Core } from '@/package/core/index';
import type { Choices } from '@/submodule/suit/types/game/system';
import type { PromptContext } from '../encode';
import { findCard } from '../cards';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export class PromptTrail {
  /** 効果表示のスタック ID → 効果元ユニットの ID */
  private stackSource = new Map<string, string>();
  /** 宣言中のアタッカー */
  private attackerId: string | undefined;

  /** サーバから届いた payload を見る（関係のないものは無視する） */
  observe(payload: Record<string, unknown>): void {
    if (payload.type === 'DisplayEffect') {
      const { stackId, unitId } = payload;
      if (typeof stackId === 'string' && typeof unitId === 'string') this.stackSource.set(stackId, unitId);
    } else if (
      payload.type === 'VisualEffect' &&
      isRecord(payload.body) &&
      payload.body.effect === 'attack' &&
      typeof payload.body.attackerId === 'string'
    ) {
      this.attackerId = payload.body.attackerId;
    }
  }

  /** 選択要求の文脈（効果元・ブロックならアタッカー）とタイトル */
  context(promptId: string, choices: Choices, core: Core): PromptContext {
    if (choices.type === 'block') {
      const attacker = this.attackerId ? findCard(core, this.attackerId) : undefined;
      return { ...(attacker ? { source: attacker, event: 'attack' as const } : {}), title: choices.title };
    }
    // System.prompt の promptId は `${stack.id}_${Date.now()}`。効果表示（DisplayEffect）で届いた効果元を引く
    // 起点イベントの種類はサーバから届かないため渡さない
    const cut = promptId.lastIndexOf('_');
    const unitId = cut > 0 ? this.stackSource.get(promptId.slice(0, cut)) : undefined;
    const source = unitId ? findCard(core, unitId) : undefined;
    return { ...(source ? { source } : {}), title: choices.title };
  }
}
