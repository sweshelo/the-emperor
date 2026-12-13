/**
 * 対戦動画の書き起こし（台本）をエンジンで再現し、食い違いを報告する。あわせて、自分（me）の判断を学習用の手本として書き出す。
 *
 *   bun run ml/src/transcript.ts ml/transcripts/okorasena.txt [--out ml/runs/transcripts] [--seed 1]
 *
 * 再現のしかた:
 * - 引いたカード（台本の `+カード` や `draw`）は、その操作の直前に山札の上へ積んでおく。
 *   ドローは山札の上から、援軍・学びの庭は「山札で最初に条件に合うカード」なので、これで台本どおりに引ける
 * - ランダムな効果（シザードールの手札破壊など）は思いどおりにできないので、`=hand ... fix` のような確認の行で
 *   盤面を台本に合わせて直す（直したことは報告に「補正」として出る）
 * - 相手の手札は非公開なので、台本で相手が使うカードが手札に無ければ、山札から手札に入れ替える（報告に出る）
 *
 * 台本の書き方（1 行 1 つ。# から行末はコメント）:
 *   first me|opp                      先攻
 *   deck me|opp <名前>|<ID>xN... [filler]   デッキ（名前は named-decks の名前。filler は効果のないユニットで 40 枚に埋める）
 *   alias 短縮名=カード名 ...         カード名の短縮
 *   mulligan me|opp <カード x4> retry|keep   マリガンで来た手札と、引き直したか
 *   turn <ラベル> [@時刻]             ターンの区切り（報告用）
 *   draw me|opp <カード...>           次に引くカード（ターン開始のドローなど）を山札の上に積む
 *   me|opp <操作> [カード] [付記...]  操作。DR 召喚 / OR オーバーライド / ST セット / BT 起動 / AT アタック / WD 撤退 / END ターン終了
 *     付記: +カード   この操作の間に山札から手札に来るカード（順に）
 *           !US カード  この操作の間に使うインターセプト（どちらのプレイヤーのものでもよい。順に）
 *           !BK カード|none  ブロック
 *           ?カード    効果でカードを選ぶ時の答え（順に。無ければ最初の候補）
 *     ST * は台本に出てこない手札（相手の伏せたカードなど）をセットする
 *   =hand|=field|=trigger me|opp <カード...> [fix]   その時点の手札などの確認。fix なら食い違いを台本に合わせて直す
 *   =deck|=cp|=life me|opp <数>       山札の枚数・CP・ライフの確認
 */
import { ENV, log, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import master from '@/game-data/catalog';
import type { Card } from '@/package/core/class/card';
import type { Player } from '@/package/core/class/Player';
import type { Core } from '@/package/core/index';
import { runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import { NAMED_DECKS } from './named-decks';
import { DECK_SIZE, deckProblems, type DeckList } from './decks';
import type { Observation } from './encode';

type Who = 'me' | 'opp';
const OPS = ['DR', 'OR', 'ST', 'BT', 'AT', 'WD', 'END'] as const;
type Op = (typeof OPS)[number];
const isOp = (s: string): s is Op => OPS.some(o => o === s);

interface Base {
  /** 台本の行番号（1 始まり） */
  line: number;
  /** その行が属するターンのラベル */
  turn: string;
}
interface ActionStep extends Base {
  type: 'action';
  who: Who;
  op: Op;
  /** カード ID（END と ST * では無い） */
  card?: string;
  /** ST *: 台本に出てこない手札をセットする */
  any: boolean;
  incoming: string[];
  uses: string[];
  blocks: (string | null)[];
  picks: string[];
}
interface MulliganStep extends Base {
  type: 'mulligan';
  who: Who;
  cards: string[];
  keep: boolean;
}
interface DrawStep extends Base {
  type: 'draw';
  who: Who;
  cards: string[];
}
type Zone = 'hand' | 'field' | 'trigger';
interface ListCheck extends Base {
  type: 'check';
  what: Zone;
  who: Who;
  cards: string[];
  fix: boolean;
}
interface CountCheck extends Base {
  type: 'count';
  what: 'deck' | 'cp' | 'life';
  who: Who;
  n: number;
}
interface TurnStep extends Base {
  type: 'turn';
  at?: string;
}
type Step = ActionStep | MulliganStep | DrawStep | ListCheck | CountCheck | TurnStep;

export interface Script {
  first: Who;
  decks: Record<Who, DeckList>;
  steps: Step[];
}

const SEAT: Record<Who, 0 | 1> = { me: 0, opp: 1 };
const PLAYER_ID: Record<Who, string> = { me: 'p0', opp: 'p1' };
const whoOf = (playerId: string): Who => (playerId === PLAYER_ID.me ? 'me' : 'opp');
const isWho = (s: string | undefined): s is Who => s === 'me' || s === 'opp';

/** 効果の無いユニット（相手の分からないカードの穴埋め）。ID の順で最初のもの */
function fillerId(): string {
  const ids = [...master.values()]
    .filter(c => c.type === 'unit' && c.ability.trim() === '' && !c.species?.includes('ウィルス'))
    .map(c => c.id)
    .sort();
  const id = ids[0];
  if (!id) throw new Error('穴埋めのユニットが見つからない');
  return id;
}

function parseDeck(who: Who, tokens: string[]): DeckList {
  const first = tokens[0];
  if (tokens.length === 1 && first && NAMED_DECKS[first]) {
    const d = NAMED_DECKS[first];
    if (d) return d;
  }
  const cards: string[] = [];
  let fill = false;
  for (const t of tokens) {
    if (t === 'filler') {
      fill = true;
      continue;
    }
    const m = t.match(/^(.+?)(?:x(\d+))?$/);
    const id = m?.[1];
    if (!id || !master.has(id)) throw new Error(`デッキのカード ${t} が分からない`);
    for (let i = 0; i < Number(m?.[2] ?? 1); i++) cards.push(id);
  }
  if (fill) {
    const f = fillerId();
    while (cards.length < DECK_SIZE) cards.push(f);
  }
  // ジョーカーは分からないので、規定の珍獣と同じものにする（台本では使わない）
  const jokers = NAMED_DECKS.chinju?.jokers ?? [];
  return { name: `transcript-${who}`, cards, jokers: [...jokers] };
}

export function parseScript(text: string): Script {
  const lines = text.split(/\r?\n/).map(l => l.replace(/#.*$/, '').trim());
  const aliases = new Map<string, string>();
  const decks: Partial<Record<Who, DeckList>> = {};
  let first: Who = 'me';
  // 1 周目: 先攻・デッキ・短縮名
  lines.forEach(l => {
    const [head, ...rest] = l.split(/\s+/);
    if (head === 'first' && isWho(rest[0])) first = rest[0];
    if (head === 'deck' && isWho(rest[0])) decks[rest[0]] = parseDeck(rest[0], rest.slice(1));
    if (head === 'alias')
      for (const t of rest) {
        const [k, v] = t.split('=');
        if (k && v) aliases.set(k, v);
      }
  });
  const me = decks.me;
  const opp = decks.opp;
  if (!me || !opp) throw new Error('deck me / deck opp が必要');
  const ready: Record<Who, DeckList> = { me, opp };

  /** カード名（短縮名可）を、そのプレイヤーのデッキにある ID にする */
  const resolve = (who: Who, name: string, line: number): string => {
    const full = aliases.get(name) ?? name;
    if (master.has(full)) return full;
    const inDeck = [...new Set([...ready[who].cards, ...ready[who].jokers])];
    const hit = inDeck.find(id => master.get(id)?.name === full);
    if (hit) return hit;
    throw new Error(`${line} 行: ${who} のデッキに「${name}」が無い`);
  };

  const steps: Step[] = [];
  let turn = '';
  lines.forEach((l, i) => {
    const line = i + 1;
    if (!l) return;
    const [head = '', ...rest] = l.split(/\s+/);
    if (head === 'first' || head === 'deck' || head === 'alias') return;
    const at = rest.find(t => t.startsWith('@'))?.slice(1);
    const words = rest.filter(t => !t.startsWith('@'));
    const who = words[0];
    if (head === 'turn') {
      turn = words[0] ?? '';
      steps.push({ type: 'turn', line, turn, at });
      return;
    }
    if (head === 'mulligan' && isWho(who)) {
      const last = words[words.length - 1];
      steps.push({
        type: 'mulligan',
        line,
        turn,
        who,
        cards: words.slice(1, -1).map(n => resolve(who, n, line)),
        keep: last === 'keep',
      });
      return;
    }
    if (head === 'draw' && isWho(who)) {
      steps.push({ type: 'draw', line, turn, who, cards: words.slice(1).map(n => resolve(who, n, line)) });
      return;
    }
    if (head.startsWith('=') && isWho(who)) {
      const what = head.slice(1);
      if (what === 'deck' || what === 'cp' || what === 'life') {
        steps.push({ type: 'count', line, turn, what, who, n: Number(words[1]) });
        return;
      }
      if (what === 'hand' || what === 'field' || what === 'trigger') {
        const fix = words[words.length - 1] === 'fix';
        const names = words.slice(1, fix ? -1 : undefined);
        steps.push({ type: 'check', line, turn, what, who, cards: names.map(n => resolve(who, n, line)), fix });
        return;
      }
    }
    if (isWho(head)) {
      const op = words[0];
      if (!op || !isOp(op)) throw new Error(`${line} 行: 操作「${op}」が分からない`);
      const target = words[1] && !/^[+!?]/.test(words[1]) ? words[1] : undefined;
      const tail = words.slice(target ? 2 : 1);
      const step: ActionStep = {
        type: 'action',
        line,
        turn,
        who: head,
        op,
        card: target && target !== '*' ? resolve(head, target, line) : undefined,
        any: target === '*',
        incoming: [],
        uses: [],
        blocks: [],
        picks: [],
      };
      for (let k = 0; k < tail.length; k++) {
        const t = tail[k] ?? '';
        const next = tail[k + 1];
        if (t.startsWith('+')) step.incoming.push(resolve(head, t.slice(1), line));
        else if (t.startsWith('?')) step.picks.push(t.slice(1));
        else if ((t === '!US' || t === '!BK') && next) {
          k++;
          if (t === '!US') step.uses.push(next);
          else step.blocks.push(next === 'none' ? null : next);
        } else throw new Error(`${line} 行: 付記「${t}」が分からない`);
      }
      steps.push(step);
      return;
    }
    throw new Error(`${line} 行: 「${l}」が分からない`);
  });
  return { first, decks: ready, steps };
}

export interface ReportEntry {
  line: number;
  turn: string;
  kind: 'ok' | 'mismatch' | 'fix' | 'hidden' | 'guess' | 'error';
  message: string;
}

export interface Demo {
  line: number;
  turn: string;
  ctx: string;
  a: number;
  n: number;
  obs: Observation;
}

/** 台本の終わりに着いた（試合をここで止める） */
class ScriptEnd extends Error {}

const nameOf = (id: string | undefined): string => (id ? (master.get(id)?.name ?? id) : '?');
const names = (ids: readonly string[]): string => ids.map(nameOf).join('・') || '（なし）';

function multisetDiff(actual: readonly string[], expected: readonly string[]): { missing: string[]; extra: string[] } {
  const rest = [...actual];
  const missing: string[] = [];
  for (const id of expected) {
    const i = rest.indexOf(id);
    if (i >= 0) rest.splice(i, 1);
    else missing.push(id);
  }
  return { missing, extra: rest };
}

/** 台本どおりに両方の席を動かすエージェント（1 つを両方の席で共有する） */
export class ScriptDriver {
  readonly report: ReportEntry[] = [];
  readonly demos: Demo[] = [];
  #cursor = 0;
  /** いま処理中の操作（インターセプト・ブロック・効果の選択は、この操作の付記で答える） */
  #active: ActionStep | undefined;
  #usesDone = 0;
  #blocksDone = 0;
  #picksDone = 0;
  #mentioned: Set<string>;

  constructor(readonly script: Script) {
    this.#mentioned = new Set(script.steps.flatMap(s => ('card' in s && s.card ? [s.card] : 'cards' in s ? s.cards : [])));
  }

  get finished(): boolean {
    return this.#cursor >= this.script.steps.length;
  }

  agent(who: Who): Agent {
    return {
      name: `script-${who}`,
      record: false,
      decide: req => this.#decide(req),
    };
  }

  #quiet = false;

  #note(step: Base, kind: ReportEntry['kind'], message: string): void {
    if (this.#quiet) return;
    this.report.push({ line: step.line, turn: step.turn, kind, message });
    log(`[${kind}] ${step.line}行 ${step.turn}: ${message}`);
  }

  #player(core: Core, who: Who): Player {
    const p = core.players.find(x => x.id === PLAYER_ID[who]);
    if (!p) throw new Error(`player ${who} not found`);
    return p;
  }

  /** 確認・ターンの区切り・ドローの行を、次の操作の行まで処理する */
  #flush(core: Core): void {
    for (;;) {
      const s = this.script.steps[this.#cursor];
      if (!s || s.type === 'action' || s.type === 'mulligan') return;
      this.#cursor++;
      if (s.type === 'turn') log(`--- ${s.turn}${s.at ? ` (${s.at})` : ''}`);
      else if (s.type === 'draw') this.#stackTop(core, s, s.who, s.cards);
      else if (s.type === 'count') this.#checkCount(core, s);
      else this.#checkList(core, s);
    }
  }

  /** ターン開始のドローは前の操作（ターン終了）の後に起きるので、操作を選んだ直後にドローの行まで先に処理する */
  #flushDraws(core: Core): void {
    for (;;) {
      const s = this.script.steps[this.#cursor];
      if (s?.type === 'turn') {
        log(`--- ${s.turn}${s.at ? ` (${s.at})` : ''}`);
        this.#cursor++;
      } else if (s?.type === 'draw') {
        this.#stackTop(core, s, s.who, s.cards);
        this.#cursor++;
      } else return;
    }
  }

  /** ids のカードを、この順で山札の上に積む */
  #stackTop(core: Core, step: Base, who: Who, ids: readonly string[]): void {
    const p = this.#player(core, who);
    const picked: Card[] = [];
    for (const id of ids) {
      const i = p.deck.findIndex(c => c.catalogId === id && !picked.includes(c));
      const card = p.deck[i];
      if (card) picked.push(card);
      else this.#note(step, 'mismatch', `${who} の山札に ${nameOf(id)} が無いので積めない`);
    }
    p.deck = [...picked, ...p.deck.filter(c => !picked.includes(c))];
  }

  /**
   * 次の操作に使うカードが手札に無ければ、山札から手札に入れ替える（相手の非公開の手札を台本に合わせる）。
   * エンジンは合法手を列挙してから判断を求めるので、その前の判断の時に済ませておく。
   * coming は、いま処理する操作で手札に来る予定のカード（それは入れ替えない）
   */
  #prepareNext(core: Core, coming: readonly string[] = []): void {
    const next = this.script.steps.slice(this.#cursor).find(x => x.type === 'action');
    // 自分の手札は映像で見えているので入れ替えない（無ければ、その操作の時に食い違いとして報告する）
    if (next?.type !== 'action' || !next.card || next.who !== 'opp') return;
    if (next.op !== 'DR' && next.op !== 'OR' && next.op !== 'ST') return;
    const need = next.op === 'OR' ? 2 : 1;
    const p = this.#player(core, next.who);
    const have = p.hand.filter(c => c.catalogId === next.card).length + coming.filter(id => id === next.card).length;
    for (let k = have; k < need; k++) this.#ensureInHand(core, next, next.card);
  }

  #ensureInHand(core: Core, step: ActionStep, id: string): void {
    const p = this.#player(core, step.who);
    const i = p.deck.findIndex(c => c.catalogId === id);
    const card = p.deck[i];
    if (!card) {
      this.#note(step, 'error', `${step.who} の手札にも山札にも ${nameOf(id)} が無い`);
      return;
    }
    // 台本に出てこないカードを優先して山札に戻す
    const j = Math.max(
      0,
      p.hand.findIndex(c => !this.#mentioned.has(c.catalogId) || c.catalogId !== id)
    );
    const out = p.hand[j];
    if (out && p.hand.length >= core.room.rule.player.max.hand) {
      p.hand[j] = card;
      p.deck[i] = out;
    } else {
      p.deck.splice(i, 1);
      p.hand.push(card);
    }
    this.#note(
      step,
      step.who === 'opp' ? 'hidden' : 'fix',
      `${step.who} の手札に ${nameOf(id)} が無いので山札から入れた${step.who === 'opp' ? '（相手の手札は非公開）' : ''}`
    );
  }

  #checkCount(core: Core, s: CountCheck): void {
    const p = this.#player(core, s.who);
    const actual = s.what === 'deck' ? p.deck.length : s.what === 'cp' ? p.cp.current : p.life.current;
    if (actual === s.n) this.#note(s, 'ok', `${s.who} の ${s.what} = ${actual}`);
    else this.#note(s, 'mismatch', `${s.who} の ${s.what}: 台本 ${s.n} / エンジン ${actual}`);
  }

  #checkList(core: Core, s: ListCheck): void {
    const p = this.#player(core, s.who);
    const zone: Card[] = s.what === 'hand' ? p.hand : s.what === 'field' ? p.field : p.trigger;
    const { missing, extra } = multisetDiff(
      zone.map(c => c.catalogId),
      s.cards
    );
    if (missing.length === 0 && extra.length === 0) {
      this.#note(s, 'ok', `${s.who} の ${s.what} = ${names(s.cards)}`);
      return;
    }
    const msg = `${s.who} の ${s.what}: 足りない ${names(missing)} / 余分 ${names(extra)}`;
    if (!s.fix) {
      this.#note(s, 'mismatch', msg);
      return;
    }
    // 足りないカードをほかの領域から持ってきて、余分なカードをその場所へ送る（入れ替え）
    const others: Card[][] = [p.trash, p.deck, p.trigger, p.hand, p.field].filter(z => z !== zone);
    for (const id of missing) {
      const from = others.find(z => z.some(c => c.catalogId === id));
      const i = from?.findIndex(c => c.catalogId === id) ?? -1;
      const card = from?.[i];
      if (!from || !card) {
        this.#note(s, 'error', `${nameOf(id)} がどこにも無いので直せない`);
        continue;
      }
      const exId = extra.shift();
      const k = exId === undefined ? -1 : zone.findIndex(c => c.catalogId === exId);
      const out = zone[k];
      if (out) {
        zone[k] = card;
        from[i] = out;
      } else {
        from.splice(i, 1);
        zone.push(card);
      }
    }
    for (const id of extra) {
      const k = zone.findIndex(c => c.catalogId === id);
      const [out] = zone.splice(k, 1);
      if (out) p.trash.push(out);
    }
    this.#note(s, 'fix', `${msg} → 台本に合わせて直した`);
  }

  async #decide(req: DecisionRequest): Promise<DecisionResult> {
    const who = whoOf(req.playerId);
    const core = req.core;
    const choose = (index: number, step: Base): DecisionResult => {
      if (who === 'me') this.demos.push({ line: step.line, turn: step.turn, ctx: req.ctx, a: index, n: req.n, obs: req.obs });
      return { index };
    };
    const fallback: Base = this.#active ?? { line: 0, turn: '' };

    if (req.ctx === 'mulligan') {
      const s = this.script.steps[this.#cursor];
      const keepIndex = req.specs.findIndex(x => x.kind === 'mulliganKeep');
      if (s?.type !== 'mulligan' || s.who !== who) {
        this.#prepareNext(core);
        return choose(Math.max(0, keepIndex), fallback);
      }
      this.#cursor++;
      const fake: ListCheck = { type: 'check', line: s.line, turn: 'マリガン', what: 'hand', who, cards: s.cards, fix: true };
      const p = this.#player(core, who);
      const { missing, extra } = multisetDiff(
        p.hand.map(c => c.catalogId),
        s.cards
      );
      // エンジンが配った手札を、映像の手札に入れ替える（引き直しはその後にエンジンがシャッフルする）
      if (missing.length || extra.length) this.#checkListQuiet(core, fake);
      const kind = s.keep ? 'mulliganKeep' : 'mulliganRetry';
      const i = req.specs.findIndex(x => x.kind === kind);
      if (i < 0) this.#note(s, 'error', `マリガンの ${kind} が候補に無い`);
      if (s.keep) this.#prepareNext(core);
      return choose(Math.max(0, i), s);
    }

    if (req.ctx === 'main') {
      this.#flush(core);
      const s = this.script.steps[this.#cursor];
      if (!s) throw new ScriptEnd('台本の終わり');
      if (s.type !== 'action') throw new Error(`${s.line} 行: メインの判断の時に ${s.type} の行`);
      if (s.who !== who) {
        this.#note(s, 'error', `台本では ${s.who} の操作だが、エンジンでは ${who} の番`);
        throw new Error('turn mismatch');
      }
      if (s.incoming.length) this.#stackTop(core, s, who, s.incoming);
      const i = this.#findMain(req, s);
      if (i < 0) {
        const cand = req.specs.map(x => `${x.kind}${x.card ? `:${x.card.catalog.name}` : ''}`).join(', ');
        this.#note(s, 'error', `${s.op} ${nameOf(s.card)} が合法手に無い（候補: ${cand}）`);
        throw new Error('illegal scripted action');
      }
      this.#cursor++;
      this.#active = s;
      this.#usesDone = 0;
      this.#blocksDone = 0;
      this.#picksDone = 0;
      this.#flushDraws(core);
      this.#prepareNext(core, s.incoming);
      return choose(i, s);
    }

    const s = this.#active;
    const passIndex = req.specs.findIndex(x => x.kind === 'pass');
    if (req.ctx === 'intercept') {
      const want = s?.uses[this.#usesDone];
      const i = want ? req.specs.findIndex(x => x.kind === 'pick' && this.#matches(x.card, want)) : -1;
      if (i >= 0) {
        this.#usesDone++;
        return choose(i, fallback);
      }
      return choose(Math.max(0, passIndex), fallback);
    }
    if (req.ctx === 'block') {
      const want = s?.blocks[this.#blocksDone];
      if (want !== undefined) this.#blocksDone++;
      const i = want ? req.specs.findIndex(x => x.kind === 'pick' && this.#matches(x.card, want)) : -1;
      return choose(i >= 0 ? i : Math.max(0, passIndex), fallback);
    }
    // 効果の選択（card / unit / option）
    const want = s?.picks[this.#picksDone];
    if (want !== undefined) this.#picksDone++;
    const i = want ? req.specs.findIndex(x => this.#matches(x.card, want)) : -1;
    if (i < 0) {
      const src = req.prompt.source?.catalog.name ?? '?';
      this.#note(fallback, 'guess', `${who} の ${req.ctx} の選択（${src}）を台本で決められないので最初の候補にした`);
    }
    return choose(Math.max(0, i), fallback);
  }

  /** マリガンの手札の入れ替え（報告に出さない） */
  #checkListQuiet(core: Core, s: ListCheck): void {
    this.#quiet = true;
    try {
      this.#checkList(core, s);
    } finally {
      this.#quiet = false;
    }
  }

  #matches(card: Card | undefined, name: string): boolean {
    if (!card) return false;
    const ids = this.#resolveLoose(name);
    return ids.includes(card.catalogId);
  }

  /** 付記のカード名（短縮名を含む）に当てはまる ID。台本の解析と同じ短縮名を使う */
  #resolveLoose(name: string): string[] {
    const full = this.#aliases.get(name) ?? name;
    return [...master.values()].filter(c => c.name === full || c.id === full).map(c => c.id);
  }

  #aliases = new Map<string, string>();
  setAliases(a: Map<string, string>): void {
    this.#aliases = a;
  }

  #findMain(req: DecisionRequest, s: ActionStep): number {
    const kind = {
      DR: 'drive',
      OR: 'override',
      ST: 'triggerSet',
      BT: 'boot',
      AT: 'attack',
      WD: 'withdraw',
      END: 'turnEnd',
    }[s.op];
    const cands = req.specs
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => x.kind === kind || (s.op === 'DR' && x.kind === 'evolve'));
    if (s.op === 'END') return cands[0]?.i ?? -1;
    if (s.any) return (cands.find(({ x }) => x.card && !this.#mentioned.has(x.card.catalogId)) ?? cands[0])?.i ?? -1;
    const hits = cands.filter(({ x }) => x.card?.catalogId === s.card).sort((a, b) => (b.x.card?.lv ?? 0) - (a.x.card?.lv ?? 0));
    return hits[0]?.i ?? -1;
  }
}

/** 台本の短縮名の表（ScriptDriver の付記の照合に使う） */
function parseAliases(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of text.split(/\r?\n/)) {
    const [head, ...rest] = l.replace(/#.*$/, '').trim().split(/\s+/);
    if (head !== 'alias') continue;
    for (const t of rest) {
      const [k, v] = t.split('=');
      if (k && v) m.set(k, v);
    }
  }
  return m;
}

export async function replayTranscript(
  text: string,
  seed: string
): Promise<{ driver: ScriptDriver; finished: boolean; error?: string; script: Script }> {
  const script = parseScript(text);
  for (const who of ['me', 'opp'] as const) {
    const problems = deckProblems(script.decks[who]);
    if (problems.length) throw new Error(`${who} のデッキ: ${problems.join(' / ')}`);
  }
  const driver = new ScriptDriver(script);
  driver.setAliases(parseAliases(text));
  const rec = await runGame([script.decks.me, script.decks.opp], [driver.agent('me'), driver.agent('opp')], {
    seed,
    firstPlayer: SEAT[script.first],
    stallTimeoutMs: 30_000,
  });
  const finished = driver.finished && (rec.error?.includes('台本の終わり') ?? true);
  return { driver, finished, error: finished ? undefined : rec.error, script };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', default: 'ml/runs/transcripts' },
      seed: { type: 'string', default: '1' },
    },
  });
  const path = positionals[0];
  if (!path) throw new Error('台本のパスを指定してください');
  const text = await Bun.file(resolveFromCwd(path)).text();
  const { driver, finished, error } = await replayTranscript(text, values.seed);
  const count = (k: ReportEntry['kind']): number => driver.report.filter(r => r.kind === k).length;
  log(
    `\n${finished ? '台本の終わりまで再現した' : `途中で止まった: ${error ?? '?'}`}。` +
      `確認 一致 ${count('ok')} / 不一致 ${count('mismatch')} / 補正 ${count('fix')} / 相手の手札 ${count('hidden')} / 推測 ${count('guess')} / エラー ${count('error')}。` +
      `手本 ${driver.demos.length} 件（seed ${values.seed}, ML_SEED ${ENV.seed}）`
  );
  const dir = resolveFromCwd(join(values.out, basename(path).replace(/\.[^.]+$/, '')));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ finished, error, report: driver.report }, null, 2));
  writeFileSync(join(dir, 'demos.jsonl'), driver.demos.map(d => JSON.stringify(d)).join('\n') + '\n');
  log(`出力: ${dir}`);
  process.exit(0);
}
