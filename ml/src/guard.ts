/**
 * 悪手の安全網と記録係（blunders.ts の判定を使う）。
 *
 * - GuardAgent: 元のエージェントの選択が明らかな悪手（severity: blunder）なら、別の候補に替える。
 *   リーサルの見逃し・殴り忘れ・負けるブロックは判定が示す手（fix）に、それ以外は元のエージェントの確率が
 *   次に高く、悪手でない候補に替える（確率がなければ、ターン終了・パスを先に、元の並びで探す）
 * - AuditAgent: 判断を変えずに、悪手の数を数える（固定評価の物差し）
 *
 * 重ねる順は Audit(Guard(Evaluator(元のエージェント)))。Audit は最終的に選ばれた手を数える。
 */
import { log } from './env';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import {
  addBlunder,
  emptyBlunderCounts,
  emptyTally,
  judgeDecision,
  type Blunder,
  type BlunderCounts,
  type BlunderTally,
} from './blunders';

/** 替わりの候補を探す順番：元のエージェントの確率の高い順。確率がなければターン終了・パスを先に */
function fallbackOrder(req: DecisionRequest, res: DecisionResult): number[] {
  const idx = req.specs.map((_, i) => i).filter(i => i !== res.index);
  const probs = res.probs;
  if (probs && probs.length >= req.specs.length) return idx.sort((a, b) => (probs[b] ?? 0) - (probs[a] ?? 0));
  const safeFirst = (i: number): number => (req.specs[i]?.kind === 'turnEnd' || req.specs[i]?.kind === 'pass' ? 0 : 1);
  return idx.sort((a, b) => safeFirst(a) - safeFirst(b) || a - b);
}

/** 悪手を直した替わりの候補（直せなければ undefined） */
export function guardFix(req: DecisionRequest, res: DecisionResult, b: Blunder): number | undefined {
  if (b.fix !== undefined && b.fix !== res.index && judgeDecision(req, b.fix)?.severity !== 'blunder') return b.fix;
  return fallbackOrder(req, res).find(i => judgeDecision(req, i)?.severity !== 'blunder');
}

export interface GuardStats {
  /** 安全網が手を替えた数（悪手の種類ごと） */
  fixed: BlunderCounts;
  /** 悪手と判定したが、替わりの候補がなかった数 */
  unfixable: number;
}

export class GuardAgent implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly wantsAux?: boolean;
  readonly wantsDiscard?: boolean | 'valuable';
  readonly stats: GuardStats = { fixed: emptyBlunderCounts(), unfixable: 0 };

  /** @param verbose 手を替えたことをログに出す（対戦用） */
  constructor(
    private base: Agent,
    private verbose = false
  ) {
    this.name = `${base.name}+guard`;
    this.record = base.record;
    this.wantsAux = base.wantsAux;
    this.wantsDiscard = base.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const res = await this.base.decide(req);
    const b = judgeDecision(req, res.index);
    if (!b || b.severity !== 'blunder') return res;
    const fix = guardFix(req, res, b);
    if (fix === undefined) {
      this.stats.unfixable++;
      return res;
    }
    this.stats.fixed[b.kind]++;
    if (this.verbose)
      log(`  [guard] ${b.kind}: 候補 #${res.index}（${req.specs[res.index]?.kind}）→ #${fix}（${req.specs[fix]?.kind}）`);
    return { ...res, index: fix };
  }
}

export class AuditAgent implements Agent {
  readonly name: string;
  readonly record: boolean;
  readonly wantsAux?: boolean;
  readonly wantsDiscard?: boolean | 'valuable';
  readonly tally: BlunderTally = emptyTally();

  constructor(
    private base: Agent,
    private onBlunder?: (req: DecisionRequest, index: number, b: Blunder) => void
  ) {
    this.name = base.name;
    this.record = base.record;
    this.wantsAux = base.wantsAux;
    this.wantsDiscard = base.wantsDiscard;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const res = await this.base.decide(req);
    this.tally.decisions++;
    const b = judgeDecision(req, res.index);
    addBlunder(this.tally, b);
    if (b) this.onBlunder?.(req, res.index, b);
    return res;
  }
}
