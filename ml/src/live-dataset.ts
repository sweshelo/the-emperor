/**
 * 実戦の記録から、学習用の手本・軌跡を作る。
 *
 *   bun run src/live-dataset.ts <ファイル|ディレクトリ...> [--side human|ai|all] [--ai-prefix "[AI]"] [--ai-ids id,..] [--out file.jsonl]
 *
 * 読める記録（.jsonl / .jsonl.gz。ディレクトリは中を再帰的に探す）:
 * - 対戦サーバ（the-fool）の試合の記録（MATCH_RECORD_DIR）。1 試合に両プレイヤーぶんが入っている（各行に player）
 * - AI 側の記録（ml/src/live/main.ts --record。ランクマッチの ml/data/ranked/）。AI 1 人ぶん
 *
 * 記録の各プレイヤーについて、受け取ったメッセージを対戦用の AI（live/player.ts）と同じ影 Core・記録係で追い、
 * そのプレイヤーが操作を送った時点の観測と候補を作って、送った操作を候補の番号に直す。
 * 候補が 1 つしかない判断は、対戦時にモデルへ問い合わせないので手本にしない。
 *
 * 出力（JSON Lines。1 行 = 1 試合・1 プレイヤー）:
 *   {"t":"live","file":..,"roomId":..,"player":..,"name":..,"side":"human"|"ai","deck":[..],
 *    "finished":bool,"reward":1|-1|0,"reason":..,"steps":[{"obs":..,"a":i,"ctx":"main","seq":n,"up":0,"down":1,"bad":true}],
 *    "feedback":[{seq,author,authorName,vote?,comment?,replyTo?}],"stats":{..}}
 * seq はサーバの行動ログ（チャット欄）の通し番号。up/down はその操作への 👍/👎 の数（1 人 1 票、最後の票）で、
 * bad は 👎 が 👍 より多いこと（模倣学習から外す・PPO で罰する目印）
 * 最後に {"t":"done","files":N,"episodes":M,"stats":{..}}
 *
 * 観測は ML_OBS_VERSION / ML_VOCAB に従う（Python 側 coj_ml/livedata.py がチェックポイントに合わせて渡す）。
 */
import { ENV, log } from './env';
import { parseArgs } from 'node:util';
import { createWriteStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Card } from '@/package/core/class/card';
import type { Choices } from '@/submodule/suit/types/game/system';
import { enumerateMainActions, type MainAction } from './actions';
import { DISCARD_IN_OBS, ObservationBuilder, type CandidateSpec, type DecisionContext, type Observation, type PromptContext } from './encode';
import { MAX_MULLIGANS } from './agents';
import { findCard } from './cards';
import { LiveTracker } from './live/tracker';
import { PromptTrail } from './live/prompt-trail';
import { isChoices, isSyncBody, toWire } from './live/player';

void ENV;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const idOf = (v: unknown): string | undefined => (isRecord(v) ? str(v.id) : undefined);

export type Side = 'human' | 'ai';

export interface LiveStep {
  obs: Observation;
  a: number;
  ctx: DecisionContext;
  /** 行動ログの通し番号（サーバの記録だけ） */
  seq?: number;
  up?: number;
  down?: number;
  bad?: boolean;
}

/** プレイへの評価・コメント（サーバの記録の kind:'feedback'） */
export interface Feedback {
  t: number;
  id: string;
  seq: number | null;
  author: string;
  authorName: string;
  vote?: 'up' | 'down' | null;
  comment?: string;
  replyTo?: string;
}

export interface ReplayStats {
  /** 送った操作のうち、判断として読めたもの（候補が 1 つの判断を含む） */
  decisions: number;
  /** 候補が 1 つしかなく手本にしなかった判断 */
  single: number;
  /** 候補に対応づけられなかった操作（相手の手番・状態の食い違い・候補にない捨札など） */
  unmatched: number;
  /** 対応する選択要求が見つからなかった応答 */
  orphanChoose: number;
}

export interface LiveEpisode {
  t: 'live';
  file: string;
  roomId: string | null;
  player: string;
  name: string;
  side: Side;
  deck: string[];
  finished: boolean;
  reward: number;
  reason: string | null;
  steps: LiveStep[];
  /** この試合への評価・コメント（両プレイヤーのぶん。試合全体で共通） */
  feedback: Feedback[];
  stats: ReplayStats;
  unmatchedKinds: Record<string, number>;
}

/** 記録の 1 行（形式の違いを吸収したもの） */
export interface RecordLine {
  kind: string;
  player?: string;
  msg?: unknown;
  raw: Record<string, unknown>;
}

/**
 * 1 プレイヤーの視点で記録を追い、送った操作を判断の手本にする。
 * 受け取ったメッセージは in()、送った操作は out() に、記録の順に渡す。
 */
export class ReplayObserver {
  private tracker: LiveTracker;
  private trail = new PromptTrail();
  private pending = new Map<string, Choices>();
  private mulligans = 0;
  readonly steps: LiveStep[] = [];
  readonly stats: ReplayStats = { decisions: 0, single: 0, unmatched: 0, orphanChoose: 0 };
  readonly unmatchedKinds: Record<string, number> = {};

  constructor(
    readonly playerId: string,
    deck: readonly string[]
  ) {
    this.tracker = new LiveTracker(playerId, deck);
  }

  in(payload: unknown): void {
    if (!isRecord(payload) || typeof payload.type !== 'string') return;
    this.trail.observe(payload);
    switch (payload.type) {
      case 'Sync':
        if (typeof payload.selfId === 'string' && payload.selfId !== this.playerId) return;
        if (isSyncBody(payload.body)) this.tracker.update(payload.body);
        return;
      case 'Choices':
        if (payload.player === this.playerId && typeof payload.promptId === 'string' && isChoices(payload.choices)) {
          this.pending.set(payload.promptId, payload.choices);
        }
        return;
      default:
        return;
    }
  }

  /** いま読んでいる操作の行動ログの番号（record() で手本に付ける） */
  private seq: number | undefined;

  out(payload: unknown, seq?: number): void {
    if (!isRecord(payload) || typeof payload.type !== 'string' || !this.tracker.latest) return;
    this.seq = seq;
    try {
      switch (payload.type) {
        case 'Choose':
          this.choose(payload);
          return;
        case 'Mulligan':
          this.mulligan(payload);
          return;
        case 'UnitDrive':
        case 'EvolveDrive':
        case 'Override':
        case 'TriggerSet':
        case 'Attack':
        case 'Boot':
        case 'Withdrawal':
        case 'JokerDrive':
        case 'Discard':
        case 'TurnEnd':
          this.main(payload);
          return;
        default:
          // Continue（効果表示を閉じる）・Surrender などは判断にしない
          return;
      }
    } catch (e) {
      // 影 Core を作れない局面（未対応の盤面など）は飛ばす
      this.miss(`error:${String(payload.type)}`);
      log('[live-dataset] 判断を読めませんでした:', e instanceof Error ? e.message : String(e));
    }
  }

  private miss(kind: string): void {
    this.stats.unmatched++;
    this.unmatchedKinds[kind] = (this.unmatchedKinds[kind] ?? 0) + 1;
  }

  private record(ctx: DecisionContext, specs: CandidateSpec[], index: number, prompt: PromptContext = {}): void {
    this.stats.decisions++;
    if (specs.length <= 1) {
      this.stats.single++;
      return;
    }
    const shadow = this.tracker.shadow();
    const obs = new ObservationBuilder(shadow.core, shadow.me, this.tracker.knowledge).build(ctx, specs, prompt);
    this.steps.push({ obs, a: index, ctx, ...(this.seq !== undefined ? { seq: this.seq } : {}) });
  }

  private main(payload: Record<string, unknown>): void {
    const body = this.tracker.latest;
    if (!body || body.game.turn <= 0 || body.game.turnPlayer !== this.playerId) {
      this.miss(`offturn:${String(payload.type)}`);
      return;
    }
    const shadow = this.tracker.shadow();
    const candidates = enumerateMainActions(shadow.core, shadow.me, { discard: DISCARD_IN_OBS ? 'valuable' : undefined });
    const index = matchMain(candidates, payload, id => findCard(shadow.core, id));
    if (index < 0) {
      this.miss(`main:${String(payload.type)}`);
      return;
    }
    this.record(
      'main',
      candidates.map(c => c.spec),
      index
    );
    const chosen = candidates[index];
    const card = chosen?.spec.card;
    if (chosen?.spec.kind === 'boot' && card) this.tracker.recordAction('boot', card);
    if (chosen?.spec.kind === 'joker' && card) this.tracker.recordAction('joker', card);
  }

  private mulligan(payload: Record<string, unknown>): void {
    const specs: CandidateSpec[] = [{ kind: 'mulliganKeep' }];
    if (this.mulligans < MAX_MULLIGANS) specs.push({ kind: 'mulliganRetry' });
    const retry = payload.action === 'retry';
    if (retry) this.mulligans++;
    this.record('mulligan', specs, retry ? 1 : 0);
  }

  private choose(payload: Record<string, unknown>): void {
    const promptId = str(payload.promptId);
    const choices = promptId ? this.pending.get(promptId) : undefined;
    if (!promptId || !choices) {
      this.stats.orphanChoose++;
      return;
    }
    this.pending.delete(promptId);
    const picked = Array.isArray(payload.choice) ? payload.choice.filter((x): x is string => typeof x === 'string') : [];
    if (choices.type !== 'option') this.tracker.reveal(choices.items);
    const shadow = this.tracker.shadow();
    const prompt = this.trail.context(promptId, choices, shadow.core);
    switch (choices.type) {
      case 'option': {
        const specs: CandidateSpec[] = choices.items.map((_, i) => ({ kind: 'pick', optionIndex: i }));
        const i = choices.items.findIndex(it => it.id === picked[0]);
        if (i < 0) this.miss('option');
        else this.record('option', specs, i, prompt);
        return;
      }
      case 'unit':
      case 'block':
      case 'intercept': {
        const items = choices.items.map(it => ({ id: it.id, card: findCard(shadow.core, it.id) }));
        const cancelable = choices.type === 'intercept' || choices.isCancelable === true;
        const specs: CandidateSpec[] = items.map(it => ({ kind: 'pick', card: it.card }));
        if (cancelable || specs.length === 0) specs.push({ kind: 'pass' });
        const first = picked[0];
        const i = first === undefined ? (cancelable || items.length === 0 ? items.length : -1) : items.findIndex(it => it.id === first);
        if (i < 0) this.miss(choices.type);
        else this.record(choices.type, specs, i, prompt);
        return;
      }
      case 'card': {
        // 複数枚選択は 1 枚ずつの選択に分解する（対戦時・学習時と同じ）
        const remaining: { id: string; card: Card | undefined }[] = choices.items.map(it => ({ id: it.id, card: findCard(shadow.core, it.id) }));
        const need = Math.min(choices.count, remaining.length);
        if (picked.length === 0 && choices.isCancelable === true) {
          const specs: CandidateSpec[] = remaining.map(it => ({ kind: 'pick', card: it.card }));
          specs.push({ kind: 'pass' });
          this.record('card', specs, specs.length - 1, prompt);
          return;
        }
        for (let k = 0; k < Math.min(need, picked.length); k++) {
          const specs: CandidateSpec[] = remaining.map(it => ({ kind: 'pick', card: it.card }));
          if (choices.isCancelable === true && k === 0) specs.push({ kind: 'pass' });
          const i = remaining.findIndex(it => it.id === picked[k]);
          if (i < 0) {
            this.miss('card');
            return;
          }
          this.record('card', specs, i, prompt);
          remaining.splice(i, 1);
        }
        return;
      }
      default:
        return;
    }
  }
}

/**
 * 送られた操作（メインの行動）を候補の番号に直す。見つからなければ -1。
 * オーバーライドは、どの 2 枚を重ねたかではなく、どのカード名を重ねたかで合わせる（候補は名前ごとに 1 つ）
 */
export function matchMain(candidates: readonly MainAction[], payload: Record<string, unknown>, find: (id: string) => Card | undefined): number {
  const type = payload.type;
  if (type === 'Override') {
    const parentId = idOf(payload.parent);
    const name = parentId ? find(parentId)?.catalog.name : undefined;
    return candidates.findIndex(c => c.spec.kind === 'override' && c.spec.card?.catalog.name === name);
  }
  return candidates.findIndex(c => {
    const wire = toWire(c.message.payload);
    if (wire.type !== type) return false;
    for (const key of ['target', 'source'] as const) {
      const mine = idOf(wire[key]);
      if (mine !== undefined && mine !== idOf(payload[key])) return false;
    }
    return true;
  });
}

// ---- 記録の読み込み ----

export function readRecord(path: string): RecordLine[] {
  const bytes = readFileSync(path);
  const text = path.endsWith('.gz') ? new TextDecoder().decode(gunzipSync(bytes)) : bytes.toString('utf-8');
  const lines: RecordLine[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue; // 書きかけの最後の行など
    }
    if (!isRecord(raw) || typeof raw.kind !== 'string') continue;
    lines.push({ kind: raw.kind, player: str(raw.player), msg: raw.msg, raw });
  }
  return lines;
}

export interface SideRule {
  aiPrefix: string;
  aiIds: ReadonlySet<string>;
}

/** 1 つの記録から、プレイヤーごとの軌跡を作る */
export function episodesFromRecord(file: string, lines: readonly RecordLine[], rule: SideRule): LiveEpisode[] {
  const match = lines.find(l => l.kind === 'match');
  // AI 側の記録（main.ts --record）には player が無い。meta の playerId を使う
  const single = match ? undefined : lines.find(l => l.kind === 'meta');
  const singleId = single ? str(single.raw.playerId) : undefined;
  const who = (l: RecordLine): string | undefined => l.player ?? singleId;

  const metas = new Map<string, { name: string; deck: string[] }>();
  for (const l of lines) {
    if (l.kind !== 'meta') continue;
    const id = who(l);
    const deck = isRecord(l.raw.deck) && Array.isArray(l.raw.deck.cards) ? l.raw.deck.cards.filter((x): x is string => typeof x === 'string') : [];
    if (id) metas.set(id, { name: str(l.raw.name) ?? '', deck });
  }
  const result = lines.find(l => l.kind === 'result' && l.raw.reason !== 'start-timeout');
  // 決着前に閉じた記録で、SituationCompleted だけ届いている場合も拾う
  const completed = lines.find(l => l.kind === 'in' && isRecord(l.msg) && isRecord(l.msg.payload) && l.msg.payload.type === 'SituationCompleted');
  const completedPayload = completed && isRecord(completed.msg) && isRecord(completed.msg.payload) ? completed.msg.payload : undefined;
  const finished = result !== undefined || completedPayload !== undefined;
  const winner = result ? str(result.raw.winner) : str(completedPayload?.winner);
  const reason = (result ? str(result.raw.reason) : str(completedPayload?.reason)) ?? null;

  const observers = new Map<string, ReplayObserver>();
  for (const [id, m] of metas) observers.set(id, new ReplayObserver(id, m.deck));
  for (const l of lines) {
    const id = who(l);
    const obs = id ? observers.get(id) : undefined;
    if (!obs || !isRecord(l.msg)) continue;
    if (l.kind === 'in') obs.in(l.msg.payload);
    else if (l.kind === 'out' && isRecord(l.msg.action) && l.msg.action.handler === 'core') {
      obs.out(l.msg.payload, typeof l.raw.seq === 'number' ? l.raw.seq : undefined);
    }
  }

  const feedback = readFeedback(lines);
  const tally = tallyVotes(feedback);

  const out: LiveEpisode[] = [];
  for (const [id, o] of observers) {
    const m = metas.get(id);
    const name = m?.name ?? '';
    const side: Side = !match || rule.aiIds.has(id) || (rule.aiPrefix !== '' && name.startsWith(rule.aiPrefix)) ? 'ai' : 'human';
    out.push({
      t: 'live',
      file,
      roomId: str(match?.raw.roomId) ?? str(single?.raw.roomId) ?? null,
      player: id,
      name,
      side,
      deck: m?.deck ?? [],
      finished,
      reward: !finished || winner === undefined ? 0 : winner === id ? 1 : -1,
      reason,
      steps: o.steps.map(st => {
        const v = st.seq !== undefined ? tally.get(st.seq) : undefined;
        return v ? { ...st, up: v.up, down: v.down, bad: v.down > v.up } : st;
      }),
      feedback,
      stats: o.stats,
      unmatchedKinds: o.unmatchedKinds,
    });
  }
  return out;
}

/** 記録から評価・コメントを読む */
export function readFeedback(lines: readonly RecordLine[]): Feedback[] {
  const out: Feedback[] = [];
  for (const l of lines) {
    if (l.kind !== 'feedback') continue;
    const r = l.raw;
    const id = str(r.id);
    const author = str(r.author);
    if (!id || !author) continue;
    const vote = r.vote === 'up' || r.vote === 'down' || r.vote === null ? r.vote : undefined;
    out.push({
      t: typeof r.t === 'number' ? r.t : 0,
      id,
      seq: typeof r.seq === 'number' ? r.seq : null,
      author,
      authorName: str(r.authorName) ?? '',
      ...(vote !== undefined ? { vote } : {}),
      ...(str(r.comment) ? { comment: str(r.comment) } : {}),
      ...(str(r.replyTo) ? { replyTo: str(r.replyTo) } : {}),
    });
  }
  return out;
}

/** 操作（seq）ごとの 👍/👎 の数。1 人 1 票で、最後の票が有効（null は取り消し） */
export function tallyVotes(feedback: readonly Feedback[]): Map<number, { up: number; down: number }> {
  const latest = new Map<string, { seq: number; vote: 'up' | 'down' | null }>();
  for (const f of feedback) {
    if (f.seq === null || f.vote === undefined) continue;
    latest.set(`${f.seq}:${f.author}`, { seq: f.seq, vote: f.vote });
  }
  const out = new Map<number, { up: number; down: number }>();
  for (const { seq, vote } of latest.values()) {
    const v = out.get(seq) ?? { up: 0, down: 0 };
    if (vote === 'up') v.up++;
    if (vote === 'down') v.down++;
    out.set(seq, v);
  }
  return out;
}

/** ファイル・ディレクトリの一覧から記録のファイルを集める（名前順） */
export function listRecords(paths: readonly string[]): string[] {
  const files: string[] = [];
  const walk = (p: string): void => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const e of readdirSync(p).sort()) walk(join(p, e));
    } else if (p.endsWith('.jsonl') || p.endsWith('.jsonl.gz')) {
      files.push(p);
    }
  };
  for (const p of paths) walk(p);
  return files;
}

async function main(): Promise<void> {
  const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      side: { type: 'string', default: 'all' },
      'ai-prefix': { type: 'string', default: '[AI]' },
      'ai-ids': { type: 'string', default: '' },
      out: { type: 'string' },
    },
  });
  const side = args.side;
  if (side !== 'all' && side !== 'human' && side !== 'ai') throw new Error('--side は human / ai / all');
  const rule: SideRule = {
    aiPrefix: args['ai-prefix'] ?? '[AI]',
    aiIds: new Set((args['ai-ids'] ?? '').split(',').filter(s => s.length > 0)),
  };
  const files = listRecords(positionals);
  const sink = args.out ? createWriteStream(args.out) : undefined;
  const write = (obj: unknown): void => {
    const line = JSON.stringify(obj) + '\n';
    if (sink) sink.write(line);
    else process.stdout.write(line);
  };
  const total = { steps: 0, badSteps: 0, feedback: 0, decisions: 0, single: 0, unmatched: 0, orphanChoose: 0, human: 0, ai: 0, unfinished: 0, failedFiles: 0 };
  let episodes = 0;
  for (const file of files) {
    let eps: LiveEpisode[];
    try {
      eps = episodesFromRecord(file, readRecord(file), rule);
    } catch (e) {
      total.failedFiles++;
      log(`[live-dataset] ${file} を読めませんでした:`, e instanceof Error ? e.message : String(e));
      continue;
    }
    total.feedback += eps[0]?.feedback.length ?? 0;
    for (const ep of eps) {
      if (side !== 'all' && ep.side !== side) continue;
      episodes++;
      total[ep.side]++;
      if (!ep.finished) total.unfinished++;
      total.steps += ep.steps.length;
      total.badSteps += ep.steps.filter(st => st.bad).length;
      total.decisions += ep.stats.decisions;
      total.single += ep.stats.single;
      total.unmatched += ep.stats.unmatched;
      total.orphanChoose += ep.stats.orphanChoose;
      write(ep);
    }
  }
  write({ t: 'done', files: files.length, episodes, stats: total });
  log(`[live-dataset] 記録 ${files.length}、軌跡 ${episodes}（人 ${total.human} / AI ${total.ai}）、手本 ${total.steps}、対応づけられない操作 ${total.unmatched}`);
  if (sink) await new Promise<void>(resolve => sink.end(resolve));
  else await new Promise<void>(resolve => process.stdout.write('', () => resolve()));
}

if (import.meta.main) {
  // エンジンのタイマーが残ってもプロセスを終える
  main().then(() => process.exit(0), (e: unknown) => {
    log('[live-dataset] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exit(1);
  });
}
