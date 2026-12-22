/**
 * 行動の物差し: ターンを終えた時点で、自分の盤面をどう残しているか。
 *
 * 相手の主軸への対応（例: ジョカ相手は 3 体以下に抑える、オベロン相手は BP3000 以下を残さない、
 * ライブオンステージ相手は並べすぎない）が身についたかを、勝率とは別に測るための記録。
 * 判断には一切関わらない（包んだエージェントの判断をそのまま返す）。
 * 相手の主軸（archetypes.ts）ごとに集計すると、主軸に応じて盤面の残し方を変えているかが分かる。
 */
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { ARCHETYPES } from './archetypes';

/** 主軸のキーカード → 主軸の名前 */
const KEY_CARD_ARCHETYPE = new Map<string, string>(
  ARCHETYPES.flatMap(a => a.keyCards.map((id): [string, string] => [id, a.name]))
);

export interface TurnEndStats {
  /** ターンを終えた回数 */
  turns: number;
  /** ターン終了時の自分のユニット数の合計 */
  field: number;
  /** ターン終了時にユニットが 4 体以上だった回数（ジョカの全破壊の条件） */
  field4: number;
  /** ターン終了時の BP3000 以下のユニット数の合計（オベロンの -3000 で破壊される） */
  lowBp: number;
  /** ターン終了時の Lv2 以上のユニット数の合計（ジョカの 3 体以下側で破壊される） */
  lv2: number;
  /**
   * 主軸のキーカードを実際に使えた回数（主軸の名前ごと）。ユニットは場に出した回数、
   * トリガー・インターセプトは伏せた後に発動して捨札・消滅へ移った回数。
   * 相手の主軸デッキと回し方が、脅威として本当に機能しているかの確認に使う
   */
  keyUsed?: Record<string, number>;
}

export const emptyTurnEndStats = (): TurnEndStats => ({ turns: 0, field: 0, field4: 0, lowBp: 0, lv2: 0, keyUsed: {} });

export function addTurnEndStats(into: TurnEndStats, from: TurnEndStats | undefined): void {
  if (!from) return;
  into.turns += from.turns;
  into.field += from.field;
  into.field4 += from.field4;
  into.lowBp += from.lowBp;
  into.lv2 += from.lv2;
  const keys = (into.keyUsed ??= {});
  for (const [k, v] of Object.entries(from.keyUsed ?? {})) keys[k] = (keys[k] ?? 0) + v;
}

export class TurnEndProbe implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly wantsAux?: boolean;
  readonly wantsDiscard?: boolean | 'valuable';
  readonly stats: TurnEndStats = emptyTurnEndStats();
  /** 数え済みのキーカード（インスタンス ID）と、伏せているキーカード */
  private counted = new Set<string>();
  private setKeyCards = new Set<string>();

  constructor(private base: Agent) {
    this.name = base.name;
    this.record = base.record;
    this.wantsAux = base.wantsAux;
    this.wantsDiscard = base.wantsDiscard;
  }

  /** 自分のキーカードの使用を数える（判断のたびに盤面と履歴を見る） */
  private countKeyCards(req: DecisionRequest): void {
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return;
    const used = (this.stats.keyUsed ??= {});
    const count = (id: string, catalogId: string): void => {
      const arch = KEY_CARD_ARCHETYPE.get(catalogId);
      if (!arch || this.counted.has(id)) return;
      this.counted.add(id);
      used[arch] = (used[arch] ?? 0) + 1;
    };
    // ユニット: このターンに場に出した（履歴はターンごとに消えるが、判断のたびに見るので取りこぼさない）
    for (const h of req.core.histories) {
      if (h.action === 'drive' && h.card.owner.id === me.id) count(h.card.id, h.card.catalogId);
    }
    // トリガー・インターセプト: 伏せていたものが捨札・消滅へ移った
    for (const c of [...me.trash, ...me.delete]) if (this.setKeyCards.has(c.id)) count(c.id, c.catalogId);
    for (const c of me.trigger) if (KEY_CARD_ARCHETYPE.has(c.catalogId)) this.setKeyCards.add(c.id);
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    this.countKeyCards(req);
    const res = await this.base.decide(req);
    const i = Math.min(Math.max(res.index, 0), req.n - 1);
    if (req.kinds[i] === 'turnEnd') {
      const me = req.core.players.find(p => p.id === req.playerId);
      if (me) {
        const s = this.stats;
        s.turns++;
        s.field += me.field.length;
        if (me.field.length >= 4) s.field4++;
        s.lowBp += me.field.filter(u => u.currentBP <= 3000).length;
        s.lv2 += me.field.filter(u => u.lv >= 2).length;
      }
    }
    return res;
  }
}
