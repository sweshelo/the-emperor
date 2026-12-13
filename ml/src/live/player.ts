/**
 * 対戦サーバ上で 1 プレイヤーとして振る舞う進行役。
 *
 * サーバからのメッセージ（Sync / Operation / Choices / MulliganStart / DisplayEffect …）を受け、
 * 影 Core（shadow.ts）から学習時と同じ観測・候補を作ってエージェントに判断させ、行動をサーバに送る。
 *
 * メインフェイズの行動は「自分の手番・操作可能（defrost）・応答待ちの選択がない」状態で、
 * メッセージが一定時間届かなくなってから（盤面が落ち着いてから）決める。
 */
import { log, realSetTimeout, sleep } from '../env';
import { Card } from '@/package/core/class/card';
import type { Choices } from '@/submodule/suit/types/game/system';
import type { Payload } from '@/submodule/suit/types/message/payload';
import { enumerateMainActions } from '../actions';
import { ObservationBuilder, type CandidateSpec, type DecisionContext, type PromptContext } from '../encode';
import type { Agent } from '../agents';
import type { DeckList } from '../decks';
import { findCard } from '../cards';
import { LiveTracker } from './tracker';
import { PromptTrail } from './prompt-trail';
import type { SyncBody } from './shadow';

export interface LiveOptions {
  playerId: string;
  deck: DeckList;
  /** 行動を送る前に待つ時間（人が盤面を追えるように） */
  thinkMs: number;
  /** 効果表示（DisplayEffect）を自分から閉じるまでの時間 */
  displayMs: number;
  /** 盤面が落ち着いたとみなすまでの無通信時間 */
  quietMs: number;
  /** 1ターンの行動数の上限（学習時と同じ。超えたらターン終了） */
  maxActionsPerTurn: number;
  /** マリガンの上限回数（学習時と同じ） */
  maxMulligans: number;
  /** 相手が切断してから、戻るのを待つ時間。過ぎたら試合を打ち切って抜ける（既定 30 秒） */
  opponentGraceMs?: number;
  /** サーバから何も届かないまま、この時間が過ぎたら試合を打ち切って抜ける（相手が放置したとき。既定 10 分） */
  idleMs?: number;
}

/** 相手の切断で試合を打ち切ったときの終わり方 */
export const OPPONENT_LEFT = 'opponent-left';
/** サーバの管理画面から打ち切られたときの終わり方 */
export const ABORTED = 'aborted';
/** 何も届かなくなったので打ち切ったときの終わり方 */
export const IDLE = 'idle';
/** 決着がつかないまま抜けた終わり方（勝ち負けに数えない） */
export const UNFINISHED_REASONS: ReadonlySet<string> = new Set([OPPONENT_LEFT, ABORTED, IDLE]);

/** サーバへ送るメッセージ */
export interface OutMessage {
  action: { handler: string; type: string };
  payload: Record<string, unknown>;
}

type Pending = { kind: 'choices'; promptId: string; choices: Choices } | { kind: 'mulligan' };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Sync の body の最低限の形を確かめる（中身は StateLoader が解釈する） */
export function isSyncBody(v: unknown): v is SyncBody {
  return isRecord(v) && isRecord(v.rule) && isRecord(v.game) && typeof v.game.turn === 'number' && isRecord(v.players);
}

const CHOICE_TYPES = ['option', 'unit', 'block', 'intercept', 'card'];

/** 選択要求の最低限の形を確かめる */
export function isChoices(v: unknown): v is Choices {
  return (
    isRecord(v) &&
    typeof v.type === 'string' &&
    CHOICE_TYPES.includes(v.type) &&
    Array.isArray(v.items) &&
    v.items.every(it => isRecord(it) && typeof it.id === 'string')
  );
}

/** エンジン用のメッセージ（Card を含む）を、カード ID だけの送信用ペイロードにする */
export function toWire(payload: Payload): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) out[k] = v instanceof Card ? { id: v.id } : v;
  return out;
}

const describe = (s: CandidateSpec | undefined): string => {
  if (!s) return '?';
  const name = (c: Card | undefined): string => (c ? `${c.catalog.name}(Lv${c.lv})` : '');
  if (s.optionIndex !== undefined) return `${s.kind} #${s.optionIndex}`;
  return [s.kind, name(s.card), s.card2 ? `← ${name(s.card2)}` : ''].filter(Boolean).join(' ');
};

export class LivePlayer {
  private tracker: LiveTracker;
  private frozen = true;
  private pending: Pending[] = [];
  private busy = false;
  /** 行動を送ってから、サーバの反応（何らかのメッセージ）を待っている間の送信時刻 */
  private awaitingSince: number | undefined;
  private timer: ReturnType<typeof realSetTimeout> | undefined;
  /** 選択要求の文脈（効果元・アタッカー） */
  private trail = new PromptTrail();
  private turnKey = '';
  private actionsThisTurn = 0;
  private mulligans = 0;
  private opponentGone: ReturnType<typeof realSetTimeout> | undefined;
  private idle: ReturnType<typeof realSetTimeout> | undefined;
  private finished: (result: { winner: string | undefined; reason: string }) => void = () => {};
  readonly done: Promise<{ winner: string | undefined; reason: string }>;

  constructor(
    private opts: LiveOptions,
    private send: (msg: OutMessage) => void,
    private agent: Agent
  ) {
    this.tracker = new LiveTracker(opts.playerId, opts.deck.cards);
    this.done = new Promise(resolve => {
      this.finished = resolve;
    });
  }

  /** サーバから届いたメッセージの payload を処理する */
  handle(payload: unknown): void {
    if (!isRecord(payload) || typeof payload.type !== 'string') return;
    this.awaitingSince = undefined;
    this.resetIdle();
    this.trail.observe(payload);
    switch (payload.type) {
      case 'Sync': {
        if (typeof payload.selfId === 'string' && payload.selfId !== this.opts.playerId) return;
        if (!isSyncBody(payload.body)) return;
        this.tracker.update(payload.body);
        break;
      }
      case 'Operation':
        this.frozen = payload.action === 'freeze';
        break;
      case 'Choices':
        if (payload.player === this.opts.playerId && typeof payload.promptId === 'string' && isChoices(payload.choices)) {
          this.pending.push({ kind: 'choices', promptId: payload.promptId, choices: payload.choices });
        }
        break;
      case 'MulliganStart':
        this.pending.push({ kind: 'mulligan' });
        break;
      case 'DisplayEffect': {
        const { promptId, title } = payload;
        if (typeof title === 'string') log(`[effect] ${title}`);
        if (typeof promptId === 'string') {
          // 人のクライアントが先に閉じていればサーバ側で無視される
          realSetTimeout(() => this.sendCore({ type: 'Continue', promptId, player: this.opts.playerId }), this.opts.displayMs);
        }
        break;
      }
      case 'SituationCompleted': {
        const winner = typeof payload.winner === 'string' ? payload.winner : undefined;
        const reason = payload.aborted === true ? ABORTED : typeof payload.reason === 'string' ? payload.reason : 'unknown';
        log(`[game] 終了: ${winner === this.opts.playerId ? '勝ち' : winner ? '負け' : '引き分け'}（${reason}）`);
        this.clearOpponentGone();
        if (this.idle) clearTimeout(this.idle);
        this.finished({ winner, reason });
        return;
      }
      case 'Error':
        log(`[server error] ${String(payload.message)}`);
        break;
      case 'PlayerDisconnected': {
        if (payload.disconnectedPlayerId === this.opts.playerId) break;
        const graceMs = this.opts.opponentGraceMs ?? 30_000;
        log(`[game] 相手が切断しました。${Math.round(graceMs / 1000)} 秒待って戻らなければ抜けます`);
        this.clearOpponentGone();
        this.opponentGone = realSetTimeout(() => {
          this.opponentGone = undefined;
          if (this.idle) clearTimeout(this.idle);
          log('[game] 相手が戻らないので、試合を打ち切って抜けます');
          this.finished({ winner: undefined, reason: OPPONENT_LEFT });
        }, graceMs);
        break;
      }
      case 'PlayerReconnected':
        if (payload.reconnectedPlayerId === this.opts.playerId || this.opponentGone === undefined) break;
        log('[game] 相手が戻りました');
        this.clearOpponentGone();
        break;
      default:
        break;
    }
    this.bump();
  }

  private resetIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    const idleMs = this.opts.idleMs ?? 600_000;
    this.idle = realSetTimeout(() => {
      log(`[game] ${idleMs >= 60_000 ? `${Math.round(idleMs / 60000)} 分` : `${Math.round(idleMs / 1000)} 秒`}間なにも届かないので、試合を打ち切って抜けます`);
      this.clearOpponentGone();
      this.finished({ winner: undefined, reason: IDLE });
    }, idleMs);
  }

  private clearOpponentGone(): void {
    if (this.opponentGone) clearTimeout(this.opponentGone);
    this.opponentGone = undefined;
  }

  /**
   * 盤面が落ち着いたら次の判断をする（メッセージが届くたびに待ち直す）。
   * マリガンは待たずに最高速度で答える（サーバは引き直した手札の Sync を MulliganStart より先に送る。
   * 後に続く Sync は相手側の引きなので、待ち直さない）
   */
  private bump(delay?: number): void {
    delay ??= this.pending[0]?.kind === 'mulligan' ? 0 : this.opts.quietMs;
    if (this.timer) clearTimeout(this.timer);
    this.timer = realSetTimeout(() => {
      this.timer = undefined;
      this.step().catch((e: unknown) => log('[error]', e instanceof Error ? (e.stack ?? e.message) : String(e)));
    }, delay);
  }

  private async step(): Promise<void> {
    if (this.busy || !this.tracker.latest) return;
    this.busy = true;
    try {
      const next = this.pending.shift();
      if (next?.kind === 'choices') await this.answerChoices(next.promptId, next.choices);
      else if (next?.kind === 'mulligan') await this.answerMulligan();
      else if (this.canAct()) await this.mainAction();
    } finally {
      this.busy = false;
    }
    if (this.pending.length > 0) this.bump();
    // サーバが何も返さない行動（盤面の変わらない操作など）で止まらないよう、しばらくしたら見直す
    else if (this.awaitingSince !== undefined) this.bump(3000);
  }

  private canAct(): boolean {
    const body = this.tracker.latest;
    if (!body || this.frozen || body.game.turn <= 0 || body.game.turnPlayer !== this.opts.playerId) return false;
    return this.awaitingSince === undefined || Date.now() - this.awaitingSince > 2500;
  }

  private sendCore(payload: Record<string, unknown>): void {
    this.send({ action: { handler: 'core', type: 'game' }, payload });
  }

  /** 学習時と同じ形で観測を作り、エージェントに選ばせる。候補が1つなら問い合わせない */
  private async decide(ctx: DecisionContext, specs: CandidateSpec[], prompt: PromptContext = {}): Promise<number> {
    if (specs.length <= 1) {
      if (specs[0]) log(`[${ctx}] ${describe(specs[0])}（ほかに選べる手なし）`);
      return 0;
    }
    const shadow = this.tracker.shadow();
    const obs = new ObservationBuilder(shadow.core, shadow.me, this.tracker.knowledge).build(ctx, specs, prompt);
    const res = await this.agent.decide({
      gameId: 'live',
      playerId: this.opts.playerId,
      ctx,
      obs,
      n: specs.length,
      kinds: specs.map(s => s.kind),
      specs,
      core: shadow.core,
      prompt,
      knowledge: this.tracker.knowledge,
    });
    const index = Math.min(Math.max(res.index, 0), specs.length - 1);
    const value = res.value !== undefined ? ` 評価値 ${res.value >= 0 ? '+' : ''}${res.value.toFixed(2)}` : '';
    const note = res.note ? ` ← ${res.note}` : '';
    log(`[${ctx}] ${describe(specs[index])}${value}（候補 ${specs.length}）${note}`);
    return index;
  }

  private async mainAction(): Promise<void> {
    const body = this.tracker.latest;
    if (!body) return;
    const key = `${body.game.round}:${body.game.turn}`;
    if (key !== this.turnKey) {
      this.turnKey = key;
      this.actionsThisTurn = 0;
      log(`--- ラウンド ${body.game.round} ターン ${body.game.turn}（自分の手番）`);
    }
    const shadow = this.tracker.shadow();
    let candidates = enumerateMainActions(shadow.core, shadow.me, { discard: this.agent.wantsDiscard });
    if (this.actionsThisTurn >= this.opts.maxActionsPerTurn) candidates = candidates.filter(c => c.spec.kind === 'turnEnd');
    const i = await this.decide(
      'main',
      candidates.map(c => c.spec)
    );
    const chosen = candidates[i];
    if (!chosen) return;
    await sleep(this.opts.thinkMs);
    this.actionsThisTurn++;
    const card = chosen.spec.card;
    if (chosen.spec.kind === 'boot' && card) this.tracker.recordAction('boot', card);
    if (chosen.spec.kind === 'joker' && card) this.tracker.recordAction('joker', card);
    this.awaitingSince = Date.now();
    this.sendCore(toWire(chosen.message.payload));
  }

  private async answerChoices(promptId: string, choices: Choices): Promise<void> {
    if (choices.type !== 'option') this.tracker.reveal(choices.items);
    const shadow = this.tracker.shadow();
    const prompt = this.trail.context(promptId, choices, shadow.core);
    let ids: string[] = [];
    switch (choices.type) {
      case 'option': {
        const specs: CandidateSpec[] = choices.items.map((_, i) => ({ kind: 'pick', optionIndex: i }));
        const i = await this.decide('option', specs, prompt);
        const item = choices.items[i];
        ids = item ? [item.id] : [];
        break;
      }
      case 'unit':
      case 'block':
      case 'intercept': {
        const items = choices.items.map(it => ({ id: it.id, card: findCard(shadow.core, it.id) }));
        const cancelable = choices.type === 'intercept' || choices.isCancelable === true;
        const specs: CandidateSpec[] = items.map(it => ({ kind: 'pick', card: it.card }));
        if (cancelable || specs.length === 0) specs.push({ kind: 'pass' });
        const i = await this.decide(choices.type, specs, prompt);
        const item = items[i];
        ids = item ? [item.id] : [];
        break;
      }
      case 'card': {
        // 複数枚選択は1枚ずつの自己回帰的な選択に分解する（学習時と同じ）
        const remaining = choices.items.map(it => ({ id: it.id, card: findCard(shadow.core, it.id) }));
        const need = Math.min(choices.count, remaining.length);
        while (ids.length < need) {
          const specs: CandidateSpec[] = remaining.map(it => ({ kind: 'pick', card: it.card }));
          if (choices.isCancelable === true && ids.length === 0) specs.push({ kind: 'pass' });
          const i = await this.decide('card', specs, prompt);
          const [item] = remaining.splice(i, 1);
          if (!item) break;
          ids.push(item.id);
        }
        break;
      }
    }
    await sleep(this.opts.thinkMs);
    this.awaitingSince = Date.now();
    this.sendCore({ type: 'Choose', promptId, player: this.opts.playerId, choice: ids });
  }

  private async answerMulligan(): Promise<void> {
    const specs: CandidateSpec[] = [{ kind: 'mulliganKeep' }];
    if (this.mulligans < this.opts.maxMulligans) specs.push({ kind: 'mulliganRetry' });
    const i = await this.decide('mulligan', specs);
    const retry = specs[i]?.kind === 'mulliganRetry';
    if (retry) this.mulligans++;
    this.sendCore({ type: 'Mulligan', player: this.opts.playerId, action: retry ? 'retry' : 'done' });
  }
}
