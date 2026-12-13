/**
 * デッキ専用ルーチンの共通の枠。汎用ルーチン（routine-generic.ts）を土台にして、デッキごとの判断（playbook）だけを差し込む。
 * 考え方は ml/docs/deck-routines.md。
 *
 * - playbook の各判断（main・intercept・option・pickUnit・pickCard・block・mulligan）は、汎用ルーチンより先に呼ばれる。
 *   有効な候補の番号を返せばそれを採り、-1 なら汎用ルーチンに任せる
 * - restrict は汎用ルーチンに渡す候補を絞る（デッキの方針に反する手を、汎用ルーチンが選ばないようにする）。
 *   絞った候補で汎用ルーチンに選ばせ、番号を元に戻す
 * - 1 試合の中で覚えておくこと（コンボの途中など）は memo に置く（試合が変わると空になる）
 */
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { Unit } from '@/package/core/class/card';
import type { Core } from '@/package/core/index';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { CandidateSpec } from './encode';
import { GenericRoutineAgent, STRICT_GENERIC_PERSONALITY, sampleGenericPersonality } from './routine-generic';
import { activeStacks } from './stack-tracker';
import { idOf } from './routine-common';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface PlayContext {
  req: DecisionRequest;
  me: Player;
  core: Core;
  /** 自分のターンか */
  myTurn: boolean;
  /** 試合の中で覚えておくこと（試合が変わると空になる） */
  memo: Map<string, unknown>;
  /** 性格（0〜1 の乱数。試合ごとに抽選。strict なら 0.5） */
  temper: number;
  /** 条件に合う最初の候補の番号（なければ -1） */
  find(pred: (s: CandidateSpec) => boolean): number;
  /** 候補 i を理由つきで返す（i < 0 ならそのまま -1） */
  tag(i: number, why: string): number;
}

export interface Playbook {
  /** ワーカーの相手名（named-decks.ts の ROUTINES の名前） */
  readonly name: string;
  /** 規定のデッキ（台帳の key） */
  readonly deck: string;
  mulligan?(c: PlayContext, tries: number): boolean | undefined;
  main?(c: PlayContext): number;
  intercept?(c: PlayContext): number;
  option?(c: PlayContext): number;
  pickUnit?(c: PlayContext): number;
  pickCard?(c: PlayContext): number;
  block?(c: PlayContext): number;
  /** メインの候補に「手札を捨てる」を含める（捨札を作るデッキ用。モデルの観測には無い種類の手） */
  readonly wantsDiscard?: boolean;
  /** 汎用ルーチンに渡す候補を絞る（false の候補は汎用ルーチンが選ばない）。絞ると何も残らない時は絞らない */
  restrict?(c: PlayContext, s: CandidateSpec): boolean;
}

export class DeckRoutineAgent implements Agent {
  readonly record = false;
  readonly name: string;
  readonly wantsDiscard: boolean;
  private readonly generic: GenericRoutineAgent;
  private lastGame = '';
  private mulligans = 0;
  private memo = new Map<string, unknown>();
  private why = '';
  private temper = 0.5;

  constructor(
    private readonly book: Playbook,
    private readonly strict = true,
    private readonly rng: () => number = Math.random
  ) {
    this.name = book.name;
    this.wantsDiscard = book.wantsDiscard === true;
    this.generic = new GenericRoutineAgent(strict ? STRICT_GENERIC_PERSONALITY : sampleGenericPersonality(rng), rng, book.name);
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.gameId !== this.lastGame) {
      this.lastGame = req.gameId;
      this.mulligans = 0;
      this.memo = new Map();
      this.temper = this.strict ? 0.5 : this.rng();
    }
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return { index: 0 };
    this.why = '';
    const c: PlayContext = {
      req,
      me,
      core: req.core,
      myTurn: req.ctx !== 'mulligan' && isTurnOf(req.core, me),
      memo: this.memo,
      temper: this.temper,
      find: pred => req.specs.findIndex(pred),
      tag: (i, why) => {
        if (i >= 0) this.why = why;
        return i;
      },
    };
    const before = req.ctx === 'main' ? new Map(this.memo) : undefined;
    const index = this.ask(c);
    const result = index >= 0 && index < req.n
      ? { index, ...(this.why ? { note: `[${this.book.name}] ${this.why}` } : {}) }
      : await this.delegate(c);
    if (!before) return result;
    // 後続の対象選択を予約した手は、予約を持たない試行用エージェントでは比較できない。
    const reserved = before.size !== this.memo.size ||
      [...before].some(([key, value]) => !this.memo.has(key) || this.memo.get(key) !== value);
    return { ...result, searchAllows: s => !reserved && (this.book.restrict?.(c, s) ?? true) };
  }

  private ask(c: PlayContext): number {
    const b = this.book;
    switch (c.req.ctx) {
      case 'mulligan': {
        const keep = c.find(s => s.kind === 'mulliganKeep');
        const retry = c.find(s => s.kind === 'mulliganRetry');
        if (!b.mulligan || retry < 0) return -1;
        const tries = this.mulligans;
        const v = b.mulligan(c, tries);
        if (v === undefined) return -1;
        this.mulligans++;
        return c.tag(v ? keep : retry, `マリガン ${tries + 1} 回目: ${v ? 'キープ' : '引き直す'}`);
      }
      case 'main':
        return b.main?.(c) ?? -1;
      case 'intercept':
        return b.intercept?.(c) ?? -1;
      case 'option':
        return b.option?.(c) ?? -1;
      case 'unit':
        return b.pickUnit?.(c) ?? -1;
      case 'card':
        return b.pickCard?.(c) ?? -1;
      case 'block':
        return b.block?.(c) ?? -1;
      default:
        return -1;
    }
  }

  /** 汎用ルーチンに任せる。restrict があれば候補を絞ってから */
  private async delegate(c: PlayContext): Promise<DecisionResult> {
    const { req } = c;
    if (c.req.ctx === 'mulligan') this.mulligans++;
    const restrict = this.book.restrict;
    const hasDiscard = req.specs.some(s => s.kind === 'discard');
    if (!restrict && !hasDiscard) return this.generic.decide(req);
    // 手札を捨てる手は playbook だけが選ぶ（汎用ルーチンには渡さない）
    const keep = req.specs.flatMap((s, i) => (s.kind !== 'discard' && (!restrict || restrict(c, s)) ? [i] : []));
    if (keep.length === req.n || keep.length === 0) return this.generic.decide(req);
    const sub: DecisionRequest = {
      ...req,
      n: keep.length,
      specs: keep.flatMap(i => req.specs[i] ?? []),
      kinds: keep.flatMap(i => req.kinds[i] ?? []),
    };
    const r = await this.generic.decide(sub);
    const index = keep[r.index] ?? keep[0] ?? 0;
    return { index, ...(r.note ? { note: `${r.note}（候補を絞った）` } : {}) };
  }
}

/** 自分のターンか（マリガン中などターンプレイヤーがいない時は false） */
function isTurnOf(core: Core, me: Player): boolean {
  try {
    return core.getTurnPlayer().id === me.id;
  } catch {
    return false;
  }
}

// ---------------- playbook から使う小道具 ----------------

/** 候補のうち、カード ID が ids のどれかに当たるもの（pick の候補） */
export function picks(c: PlayContext): { i: number; card: Card }[] {
  return c.req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card ? [{ i, card: s.card }] : []));
}

/** 選略の選択肢（optionIndex は 0 始まり。エンジンの id '1' が 0） */
export function options(c: PlayContext): { i: number; opt: number }[] {
  return c.req.specs.flatMap((s, i) => (s.kind === 'pick' ? [{ i, opt: s.optionIndex ?? i }] : []));
}

/**
 * 選択のタイトル（EffectHelper.choice / System.show の名前）→ そのカードの ID 群。
 * 対戦サーバでは選略（option）の効果元が届かない（効果表示が選んだ後に来る）ので、タイトルから引く（ユーザー: 選略の内容は届いている）
 */
let titles: Map<string, string[]> | undefined;
function titleSources(): Map<string, string[]> {
  if (titles) return titles;
  titles = new Map();
  const dir = join(import.meta.dir, '..', '..', 'the-fool', 'src', 'game-data', 'effects', 'cards');
  const files = readdirSync(dir).filter(f => f.endsWith('.ts'));
  const alias = new Map<string, string[]>();
  const own = new Map<string, string[]>();
  for (const f of files) {
    const id = f.slice(0, -3);
    const src = readFileSync(join(dir, f), 'utf-8');
    const re = src.match(/export \{ effects \} from '\.\/([^']+)'/);
    if (re?.[1]) alias.set(re[1], [...(alias.get(re[1]) ?? []), id]);
    const found = [...src.matchAll(/(?:choice|show)\(\s*stack,\s*[^,]+,\s*'([^']+)'/g)].flatMap(m => (m[1] ? [m[1]] : []));
    own.set(id, found);
  }
  for (const [id, ts] of own) {
    for (const t of ts) {
      const ids = [id, ...(alias.get(id) ?? [])];
      titles.set(t, [...new Set([...(titles.get(t) ?? []), ...ids])]);
    }
  }
  return titles;
}

/** 効果元のカード ID（分からなければ選択のタイトルから。同じタイトルが複数なら自分のカードにあるもの） */
export const sourceId = (c: PlayContext): string => {
  const known = idOf(c.req.prompt.source);
  if (known || !c.req.prompt.title) return known;
  const ids = titleSources().get(c.req.prompt.title) ?? [];
  if (ids.length <= 1) return ids[0] ?? '';
  const mine = [...c.me.deck, ...c.me.hand, ...c.me.field, ...c.me.trash, ...c.me.trigger].map(idOf);
  return ids.find(id => mine.includes(id)) ?? ids[0] ?? '';
};

/** 解決中の召喚で場に出たユニット（どちらの持ち主でも） */
export function enteringUnit(core: Core): Unit | undefined {
  const st = [...activeStacks(core)].reverse().find(s => s.type === 'drive');
  const u = st?.target;
  return u instanceof Unit ? u : undefined;
}

/** 手札・場などにカード ID のカードがあるか */
export const hasId = (cards: Card[], id: string): boolean => cards.some(c => idOf(c) === id);
export const countId = (cards: Card[], id: string): number => cards.filter(c => idOf(c) === id).length;
export const species = (c: Card, s: string): boolean => (c.catalog.species ?? []).some(x => x === s);

/** ターンの通し番号（ターンが変わったかの判定に使う） */
export const turnKey = (core: Core): number =>
  core.round * 2 + (core.getTurnPlayer().id === core.players[core.firstPlayerIndex]?.id ? 0 : 1);

/** 自分が先攻か */
export const isFirst = (core: Core, me: Player): boolean => core.players[core.firstPlayerIndex]?.id === me.id;
/** マリガンでこだわる回数（これを超えたら汎用ルーチンの判断に戻す） */
export const MULLIGAN_PATIENCE = 8;
