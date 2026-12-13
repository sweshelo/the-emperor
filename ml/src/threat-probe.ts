/**
 * 行動の物差し: ターンを終えた時点で、自分の盤面をどう残しているか。
 *
 * 相手の主軸への対応（例: ジョカ相手は 3 体以下に抑える、オベロン相手は BP3000 以下を残さない、
 * ライブオンステージ相手は並べすぎない）が身についたかを、勝率とは別に測るための記録。
 * 判断には一切関わらない（包んだエージェントの判断をそのまま返す）。
 * 相手の主軸（archetypes.ts）ごとに集計すると、主軸に応じて盤面の残し方を変えているかが分かる。
 */
import type { Agent, DecisionRequest, DecisionResult } from './agents';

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
}

export const emptyTurnEndStats = (): TurnEndStats => ({ turns: 0, field: 0, field4: 0, lowBp: 0, lv2: 0 });

export function addTurnEndStats(into: TurnEndStats, from: TurnEndStats | undefined): void {
  if (!from) return;
  into.turns += from.turns;
  into.field += from.field;
  into.field4 += from.field4;
  into.lowBp += from.lowBp;
  into.lv2 += from.lv2;
}

export class TurnEndProbe implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly wantsAux?: boolean;
  readonly wantsDiscard?: boolean | 'valuable';
  readonly stats: TurnEndStats = emptyTurnEndStats();

  constructor(private base: Agent) {
    this.name = base.name;
    this.record = base.record;
    this.wantsAux = base.wantsAux;
    this.wantsDiscard = base.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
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
