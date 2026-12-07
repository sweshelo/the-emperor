/**
 * 「誰が、どのカードの正体を知っているか」の記録係。
 *
 * AI の観測はその瞬間の盤面だけなので、一度公開されてから非公開ゾーン（手札など）に戻ったカードの
 * 情報が失われる。ここでカードのインスタンス単位で記録し、観測に「判明済み」として渡す。
 *
 * 記録するもの:
 * - 公開ゾーン（フィールド・捨札・除外・公開済みインターセプト）に一度でも出たカード → 両者が知る
 * - プロンプトで選択肢として提示されたカード（手札公開効果など） → 提示されたプレイヤーが知る
 */
import type { Core } from '@/package/core/index';
import type { Player } from '@/package/core/class/Player';
import { Intercept, type Card } from '@/package/core/class/card';

export class Knowledge {
  /** observerId → (カードインスタンスID → カード) */
  private known = new Map<string, Map<string, Card>>();

  private setOf(observerId: string): Map<string, Card> {
    let s = this.known.get(observerId);
    if (!s) {
      s = new Map();
      this.known.set(observerId, s);
    }
    return s;
  }

  /** 指定プレイヤーにカードの正体が判明したことを記録する */
  reveal(observerId: string, cards: Card[]): void {
    const s = this.setOf(observerId);
    for (const c of cards) s.set(c.id, c);
  }

  /** 公開ゾーンにあるカードを、全プレイヤーに判明したものとして記録する */
  observePublic(core: Core): void {
    const publicCards: Card[] = [];
    for (const p of core.players) {
      publicCards.push(...p.field, ...p.trash, ...p.delete);
      publicCards.push(...p.trigger.filter(c => c instanceof Intercept && c.revealed));
    }
    for (const p of core.players) this.reveal(p.id, publicCards);
  }

  /**
   * 記録しているカードを、別の Core 上の同じカード（ID とカタログ ID が一致するもの）に付け替える。
   * 対戦時は Sync のたびに盤面を作り直すため、ゾーンなどの状態を最新の盤面から読めるようにする。
   */
  rebind(find: (id: string) => Card | undefined): void {
    for (const s of this.known.values()) {
      for (const [id, old] of s) {
        const c = find(id);
        if (c && c.catalogId === old.catalogId) s.set(id, c);
      }
    }
  }

  isKnown(observerId: string, card: Card): boolean {
    return this.known.get(observerId)?.has(card.id) ?? false;
  }

  /** observer が知っている、owner のカード（インスタンス単位） */
  knownCardsOf(observerId: string, owner: Player): Card[] {
    const s = this.known.get(observerId);
    if (!s) return [];
    return [...s.values()].filter(c => c.owner.id === owner.id);
  }
}
