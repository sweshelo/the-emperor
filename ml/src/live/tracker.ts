/**
 * 対戦中に Sync をまたいで覚えておく情報の記録係。
 *
 * Sync はその瞬間の盤面しか持たないため、学習時の観測に必要な次の情報をここで積み上げる。
 * - 判明情報（knowledge.ts）: 公開ゾーンに出たカード・選択肢で提示されたカード
 * - 履歴（Core.histories）: 召喚（フィールドへの登場から推定）・自分の起動・ジョーカー。
 *   エンジンと同じくターンが変わったら消す（「1ターンに1度」の判定に使われる）
 */
import type { IAtom, ICard } from '@/submodule/suit/types/game/card';
import type { Card } from '@/package/core/class/card';
import { Knowledge } from '../knowledge';
import { findCard } from '../cards';
import { buildShadow, type HistoryRef, type KnownCard, type Shadow, type SyncBody } from './shadow';

const catalogIdOf = (c: IAtom | ICard): string | undefined =>
  'catalogId' in c && typeof c.catalogId === 'string' ? c.catalogId : undefined;

export class LiveTracker {
  readonly knowledge = new Knowledge();
  private histories: HistoryRef[] = [];
  /** 正体が判明しているカード（カード ID → 最後に見えたときの正体）。伏せカードの復元に使う */
  private known = new Map<string, KnownCard>();
  /** フィールドで確認済みのユニット（`${id}:${generation}`） */
  private seenOnField = new Set<string>();
  /** 最初の Sync で持っていた自分のカードの ID（効果で生成されたカードと区別する） */
  private originalIds: Set<string> | undefined;
  private body: SyncBody | undefined;
  private turn: number | undefined;
  private cached: Shadow | undefined;

  constructor(
    readonly selfId: string,
    private deckList: readonly string[]
  ) {}

  get latest(): SyncBody | undefined {
    return this.body;
  }

  /** Sync を受け取るたびに呼ぶ */
  update(body: SyncBody): void {
    this.body = body;
    this.cached = undefined;
    if (this.turn !== body.game.turn) {
      this.turn = body.game.turn;
      this.histories = [];
    }
    const me = body.players[this.selfId];
    if (!this.originalIds && me) {
      this.originalIds = new Set([...me.deck, ...me.hand, ...me.field, ...me.trigger, ...me.trash, ...me.delete].map(c => c.id));
    }
    for (const p of Object.values(body.players)) {
      if (!p) continue;
      for (const u of p.field) {
        // generation は IUnit の型にないが、Sync にはカードのプロパティがそのまま入る
        const generation = 'generation' in u && typeof u.generation === 'number' ? u.generation : 0;
        const key = `${u.id}:${generation}`;
        if (this.seenOnField.has(key)) continue;
        this.seenOnField.add(key);
        this.histories.push({ cardId: u.id, generation, action: 'drive' });
      }
    }
    // 公開ゾーンのカードは両者に判明する（学習時は意思決定のたびに記録している）
    const shadow = this.shadow();
    this.knowledge.observePublic(shadow.core);
    this.rememberKnown(shadow);
  }

  /** 選択肢として提示されたカードを、自分に判明したものとして記録する */
  reveal(items: readonly (IAtom | ICard)[]): void {
    for (const it of items) {
      const catalogId = catalogIdOf(it);
      const lv = 'lv' in it && typeof it.lv === 'number' ? it.lv : 1;
      if (catalogId) this.known.set(it.id, { catalogId, lv });
    }
    this.cached = undefined;
    const shadow = this.shadow();
    const cards = items.flatMap(it => {
      const c = findCard(shadow.core, it.id);
      return c ? [c] : [];
    });
    this.knowledge.reveal(this.selfId, cards);
  }

  /** 自分の起動・ジョーカーの使用を記録する（Sync には含まれない） */
  recordAction(action: 'boot' | 'joker', card: Card): void {
    this.histories.push({ cardId: card.id, generation: card.generation, action });
    this.cached = undefined;
  }

  /** 最新の Sync から作った影 Core（同じ Sync に対しては使い回す） */
  shadow(): Shadow {
    if (!this.body) throw new Error('no sync yet');
    if (!this.cached) {
      const shadow = buildShadow(this.body, this.selfId, this.histories, {
        known: this.known,
        deckList: this.deckList,
        originalIds: this.originalIds,
      });
      this.knowledge.rebind(id => findCard(shadow.core, id));
      this.cached = shadow;
    }
    return this.cached;
  }

  private rememberKnown(shadow: Shadow): void {
    const opp = shadow.core.players.find(p => p.id !== this.selfId);
    if (!opp) return;
    // 公開ゾーンに見えているカードは、そのときの Lv で覚え直す（伏せられたあとはその値を使う）
    const visible = new Set([...opp.field, ...opp.trash, ...opp.delete, ...opp.trigger].map(c => c.id));
    for (const c of this.knowledge.knownCardsOf(this.selfId, opp)) {
      if (visible.has(c.id) || !this.known.has(c.id)) this.known.set(c.id, { catalogId: c.catalogId, lv: c.lv });
    }
  }
}
