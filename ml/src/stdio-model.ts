/**
 * Python の親プロセス（python/coj_ml/stdio_server.py）に標準入出力で推論を頼むエージェント。
 * stdout は推論のやり取り専用になるので、ログは stderr（env.ts の log）に出すこと。
 *
 *   Bun → Python: {"t":"hello","dims":{...}} / {"t":"infer","obs":{...}}
 *   Python → Bun: {"t":"ready"} / {"a":選んだ候補,"v":評価値,"p":[候補ごとの確率]}
 */
import { log } from './env';
import { DIMS, type Observation } from './encode';
import type { Agent, DecisionRequest, DecisionResult } from './agents';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export class StdioModel implements Agent {
  readonly name = 'model';
  readonly record = false;
  private waiting: ((v: Record<string, unknown>) => void)[] = [];

  /** @param verbose 判断のたびに上位の候補と確率をログに出す */
  constructor(private verbose = true) {
    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of Bun.stdin.stream()) {
      buf += decoder.decode(chunk, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;
        const msg: unknown = JSON.parse(line);
        if (isRecord(msg)) this.waiting.shift()?.(msg);
      }
    }
    log('[model] 推論プロセスとの接続が切れました');
    process.exit(1);
  }

  request(obj: unknown): Promise<Record<string, unknown>> {
    return new Promise(resolve => {
      this.waiting.push(resolve);
      process.stdout.write(JSON.stringify(obj) + '\n');
    });
  }

  /** ログを出さずに同じモデルで推論するエージェント（探索の中で続きの手番を進めるのに使う） */
  quiet(): Agent {
    return { name: 'model', record: false, decide: req => this.infer(req, false) };
  }

  decide(req: DecisionRequest): Promise<DecisionResult> {
    return this.infer(req, this.verbose);
  }

  private async infer(req: DecisionRequest, verbose: boolean): Promise<DecisionResult> {
    const obs: Observation = req.obs;
    const res = await this.request({ t: 'infer', obs });
    const index = typeof res.a === 'number' ? res.a : 0;
    const value = typeof res.v === 'number' ? res.v : undefined;
    const probs = Array.isArray(res.p) ? res.p.map((p: unknown) => (typeof p === 'number' ? p : 0)) : undefined;
    if (verbose && Array.isArray(res.p)) {
      // 上位の候補と確率（なぜその手を選んだかの手がかり）
      const top = res.p
        .map((p: unknown, i) => ({ p: typeof p === 'number' ? p : 0, i }))
        .sort((a, b) => b.p - a.p)
        .slice(0, 3)
        .map(({ p, i }) => `${req.kinds[i] ?? '?'}#${i} ${(p * 100).toFixed(0)}%`);
      log(`  候補上位: ${top.join(' / ')}`);
    }
    return { index, value, probs };
  }
}

/** 推論プロセスと挨拶を交わし、観測の形が一致していれば使えるモデルを返す */
export async function connectStdioModel(verbose = true): Promise<StdioModel> {
  const model = new StdioModel(verbose);
  const ready = await model.request({ t: 'hello', dims: DIMS });
  if (ready.t !== 'ready') throw new Error(`推論プロセスが応答しません: ${JSON.stringify(ready)}`);
  return model;
}
