/**
 * Core 上のカード探索。
 */
import type { Core } from '@/package/core/index';
import type { Card } from '@/package/core/class/card';

/** Core 上の全カード（ジョーカー含む）から ID で探す */
export function findCard(core: Core, id: string): Card | undefined {
  for (const p of core.players) {
    const zones: Card[][] = [p.hand, p.field, p.trigger, p.deck, p.trash, p.delete, p.called, p.joker.card];
    for (const z of zones) {
      const hit = z.find(c => c.id === id);
      if (hit) return hit;
    }
  }
  return undefined;
}
