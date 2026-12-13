/**
 * Python 学習プロセスから起動される自己対戦ワーカー。
 * stdin/stdout で JSON Lines をやり取りする。
 *
 * Python → Worker
 *   {"cmd":"play","games":N,"concurrency":C,"opponent":"self"|"random"|"greedy"|"routine"|"routine-strict"|"routine-green"|"routine-green-strict"|"routine-hitomi"|"routine-hitomi-strict"|"routine-blue"|"routine-blue-strict","greedy":false,"modelDecks":["red"]}
 *   routine は規定の赤単を規定のルーチンで回す相手（試合ごとに性格を抽選）。routine-strict は性格を固定（評価用）
 *   routine-green / routine-green-strict は同じく規定の緑単（神風テトラかぐや）
 *   routine-hitomi / routine-hitomi-strict は規定のヒトミデメテル（赤緑のアグロ）
 *   routine-blue / routine-blue-strict は同じく規定の青単（テトラ海洋）
 *   routine-generic は汎用ルーチン（デッキはプールから）。どのルーチンも `名前@デッキ` でデッキを指定できる
 *   （例 routine-generic@red、routine-generic@decks-2/赤単。named-decks.ts の parsePilot）
 *   modelDecks: モデルの席のデッキを、この一覧から試合ごとに抽選する。省略・空ならプールから。
 *   項目は規定のデッキの名前（red など）、pool、台帳（ml/data/decks.jsonl）のセットか ml/data/<名前>.json のプール（試合ごとにその中から抽選）、
 *   `<プール>/<デッキ名>` のどれでもよく、末尾の `*N` で重みを付けられる（例 ["red","green","hitomi","blue","decks-2-train*4"]）
 *   相手のパイロットのデッキを mirror にすると、その試合のモデルと同じデッキで戦う（例 routine-generic@mirror）
 *   {"cmd":"demo","games":N,"concurrency":C,"pilots":["routine","routine-green"],"strict":false}
 *   … ルーチン同士を戦わせ、両方の席の判断を模倣学習の手本として返す（席ごとに pilots から抽選。`*N` で重み）
 *   mirror のパイロットは、もう一方の席のデッキを使う（両方 mirror ならワーカーのプールから 1 つ選んで両方に）
 *   {"t":"act","res":[{"a":0}, ...]}       … 直前の infer に対する応答（送信順）
 *   {"cmd":"quit"}
 *
 * Worker → Python
 *   {"t":"hello","dims":{...},"layout":{...},"vocab":[...],"seed":S}
 *
 * 環境変数 ML_VOCAB に語彙ファイル（カードIDの JSON 配列）を渡すと、その並びで観測を作る。
 * 学習再開時に、チェックポイントの語彙とカタログの差でインデックスがずれるのを防ぐ。
 *   {"t":"infer","reqs":[{"gid":"..","seat":0,"obs":{...}}, ...]}
 *   {"t":"game","gid":"..","winner":0|1|null,"reason":"..","turns":T,"modelSeats":[0,1],...}
 *   {"t":"demo","gid":"..","winner":0|1|null,"reason":"..","turns":T,"decks":[..],"pilots":[..],"seats":[{"steps":[{"obs":..,"a":0,"aux":{"h":[..],"d":[..]}}]},..],"stats":{..}}
 *   {"t":"done","games":N,"seconds":S}
 *
 * 推論は複数試合の要求をまとめてバッチで送る（非同期設計を活かしたベクトル化環境）。
 */
import { ENV, log } from './env';
import { DIMS, DISCARD_IN_OBS, LAYOUT, VOCAB_IDS, missingFromCatalog, unknownToVocab, type AuxTargets, type Observation } from './encode';
import { LEARNING_MAX_ACTIONS_PER_TURN, runGame } from './game';
import { SearchAgent, boardCombatSearch, combatSearch, handSearch, projectedSearch, teacherSearch } from './search';
import { GreedyAgent, RandomAgent, type Agent, type DecisionRequest, type DecisionResult } from './agents';
import { generateDeckPool, loadDeckPool, type DeckList } from './decks';
import { MIRROR_DECK, NAMED_DECKS, ROUTINES, deckSource, expandWeighted, parsePilot } from './named-decks';
import { deckSetNames } from './deck-registry';
import { RecordingAgent, emptyDemoStats } from './demo';
import { POTENTIAL_FEATURES } from './potential';

const send = (obj: unknown): void => {
  process.stdout.write(JSON.stringify(obj) + '\n');
};

interface PendingRequest {
  gid: string;
  seat: number;
  obs: Observation;
  aux: AuxTargets | undefined;
  greedy: boolean;
  resolve: (r: DecisionResult) => void;
}

class Bridge {
  private queue: PendingRequest[] = [];
  private inflight: PendingRequest[][] = [];
  private scheduled = false;
  /** モデルの応答を待ちうる試合数（これだけ溜まったら即送信） */
  waitingCapacity = 1;

  request(req: Omit<PendingRequest, 'resolve'>): Promise<DecisionResult> {
    return new Promise(resolve => {
      this.queue.push({ ...req, resolve });
      if (this.queue.length >= this.waitingCapacity) this.flush();
      else this.schedule();
    });
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    // 他の試合が要求を積むまで数ティック待ってから送る
    setImmediate(() => setImmediate(() => setImmediate(() => {
      this.scheduled = false;
      this.flush();
    })));
  }

  private flush(): void {
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    this.inflight.push(batch);
    send({
      t: 'infer',
      reqs: batch.map(r => ({ gid: r.gid, seat: r.seat, obs: r.obs, aux: r.aux, greedy: r.greedy })),
    });
  }

  onAct(res: unknown[]): void {
    const batch = this.inflight.shift();
    if (!batch) return;
    batch.forEach((req, i) => {
      const r = res[i];
      req.resolve(parseResult(r));
    });
  }
}

function parseResult(r: unknown): DecisionResult {
  if (typeof r !== 'object' || r === null || !('a' in r) || typeof r.a !== 'number') return { index: 0 };
  return { index: r.a };
}

class ModelAgent implements Agent {
  readonly name = 'model';
  readonly record = false; // 軌跡は Python 側で推論時に保持する
  /** 観測 v6 以上なら、価値のある「手札を捨てる」も候補に出す */
  readonly wantsDiscard = DISCARD_IN_OBS ? ('valuable' as const) : undefined;
  readonly wantsAux = true;

  constructor(
    private bridge: Bridge,
    private seat: number,
    private greedy: boolean
  ) {}

  decide(req: DecisionRequest): Promise<DecisionResult> {
    return this.bridge.request({ gid: req.gameId, seat: this.seat, obs: req.obs, aux: req.aux, greedy: this.greedy });
  }
}

interface PlayCommand {
  games: number;
  concurrency: number;
  opponent: Opponent;
  greedy: boolean;
  /** モデルの席のデッキの指定（重み `*N` を含む）。空ならプールから */
  modelDecks: string[];
}

interface DemoCommand {
  games: number;
  concurrency: number;
  /** 手本を作るルーチン（席ごとに抽選） */
  pilots: string[];
  /** 性格を固定する（既定は試合ごとに抽選。手本の多様さのため） */
  strict: boolean;
}

/** self / random / greedy、または named-decks.ts のパイロット（`ルーチン名[-strict][@デッキ]`） */
type Opponent = string;
const isOpponent = (v: unknown): v is Opponent =>
  typeof v === 'string' && (v === 'self' || v === 'random' || v === 'greedy' || parsePilot(v) !== undefined);

/** 相手の席のデッキ: 試合ごとに返す関数、または mirror（モデルと同じデッキ） */
type SeatDeck = (() => DeckList) | typeof MIRROR_DECK;

/** ベースラインの相手の作り方と、その相手が使うデッキ（undefined ならプールから） */
async function makeBaseline(opponent: Opponent): Promise<{ agent: () => Agent; deck?: SeatDeck } | undefined> {
  switch (opponent) {
    case 'random':
      return { agent: () => new RandomAgent() };
    case 'greedy':
      return { agent: () => new GreedyAgent() };
    case 'self':
      return undefined;
    default: {
      const pilot = parsePilot(opponent);
      if (!pilot) throw new Error(`unknown opponent: ${opponent}`);
      const deck = pilot.deck === MIRROR_DECK ? MIRROR_DECK : await deckSource(pilot.deck, pool);
      return { agent: () => pilot.def.make(pilot.strict), deck };
    }
  }
}

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.flatMap(x => (typeof x === 'string' && x.trim() ? [x.trim()] : [])) : [];

function parsePlay(v: Record<string, unknown>): PlayCommand {
  const opponent: Opponent = isOpponent(v.opponent) ? v.opponent : 'self';
  return {
    games: typeof v.games === 'number' ? v.games : 16,
    concurrency: typeof v.concurrency === 'number' ? v.concurrency : 16,
    opponent,
    greedy: v.greedy === true,
    modelDecks: stringList(v.modelDecks),
  };
}

function parseDemo(v: Record<string, unknown>): DemoCommand {
  const pilots = stringList(v.pilots);
  return {
    games: typeof v.games === 'number' ? v.games : 16,
    concurrency: typeof v.concurrency === 'number' ? v.concurrency : 16,
    // 省略時はデッキの決まったルーチン全部（汎用ルーチンは `routine-generic@デッキ` で明示する）
    pilots: pilots.length > 0 ? expandWeighted(pilots) : ROUTINES.flatMap(r => (r.deck ? [r.name] : [])),
    strict: v.strict === true,
  };
}

// 語彙は encode.ts の読み込み時に ML_VOCAB から固定される
if (process.env.ML_VOCAB) {
  const unknown = unknownToVocab();
  if (unknown.length > 0) log(`[vocab] ${unknown.length} cards are not in the model vocab (treated as unknown)`);
  const missing = missingFromCatalog();
  if (missing.length > 0) log(`[vocab] ${missing.length} vocab entries are no longer in the catalog`);
}

const bridge = new Bridge();
const deckPath = process.env.ML_DECKS;
const pool: DeckList[] = deckPath ? await loadDeckPool(deckPath) : generateDeckPool(Number(process.env.ML_DECK_SEED ?? 1));
const pickDeck = (): DeckList => {
  const d = pool[Math.floor(Math.random() * pool.length)];
  if (!d) throw new Error('empty deck pool');
  return d;
};
const pickFrom = <T>(xs: T[]): T => {
  const x = xs[Math.floor(Math.random() * xs.length)];
  if (x === undefined) throw new Error('empty list');
  return x;
};
let gameCounter = 0;

async function play(cmd: PlayCommand): Promise<void> {
  // 名前の誤り・ファイルの読み込みはここで止める（重みは同じ項目を並べて表す）
  const modelSources = await Promise.all(expandWeighted(cmd.modelDecks).map(d => deckSource(d, pool)));
  const modelDeck = (): DeckList => (modelSources.length > 0 ? pickFrom(modelSources)() : pickDeck());
  const baseline = await makeBaseline(cmd.opponent);
  const t0 = performance.now();
  let started = 0;
  let running = 0;
  const lane = async (): Promise<void> => {
    while (started < cmd.games) {
      started++;
      const gid = `${ENV.seed}-${gameCounter++}`;
      // 対ベースライン時はモデルの席を交互にする
      const modelSeat = started % 2;
      const opponent = baseline?.agent();
      const seatAgent = (seat: number): Agent =>
        opponent && seat !== modelSeat ? opponent : new ModelAgent(bridge, seat, cmd.greedy);
      // 自己対戦は両方の席がモデルのデッキ。対ベースラインは相手のデッキ（mirror ならモデルと同じ）
      const mine = modelDeck();
      const other = !baseline
        ? modelDeck()
        : baseline.deck === MIRROR_DECK
          ? mine
          : (baseline.deck?.() ?? pickDeck());
      const decks: [DeckList, DeckList] = baseline && modelSeat === 1 ? [other, mine] : [mine, other];
      const modelSeats = baseline ? [modelSeat] : [0, 1];
      running++;
      bridge.waitingCapacity = Math.max(1, cmd.opponent === 'self' ? running : Math.ceil(running / 2));
      const rec = await runGame(decks, [seatAgent(0), seatAgent(1)], { gameId: gid, maxActionsPerTurn: LEARNING_MAX_ACTIONS_PER_TURN });
      running--;
      bridge.waitingCapacity = Math.max(1, running);
      send({
        t: 'game',
        gid,
        winner: rec.winner,
        reason: rec.reason,
        error: rec.error,
        turns: rec.turns,
        actions: rec.actions,
        decisions: rec.decisions,
        firstPlayer: rec.firstPlayer,
        decks: rec.decks,
        modelSeats,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(cmd.concurrency, cmd.games) }, () => lane()));
  send({ t: 'done', games: cmd.games, seconds: (performance.now() - t0) / 1000 });
}

/** 2 つの席のデッキを決める。mirror の席はもう一方の席と同じデッキ。両方 mirror ならプールから 1 つ選んで両方に使う */
function pairDecks(a: SeatDeck, b: SeatDeck): [DeckList, DeckList] {
  if (a !== MIRROR_DECK && b !== MIRROR_DECK) return [a(), b()];
  if (a !== MIRROR_DECK) {
    const d = a();
    return [d, d];
  }
  const d = b !== MIRROR_DECK ? b() : pickDeck();
  return [d, d];
}

/** ルーチン同士の試合で、両方の席の判断を手本として返す */
async function demo(cmd: DemoCommand): Promise<void> {
  // 各パイロットのデッキは先に解決する（ファイルのプールの読み込み・名前の誤りをここで止める）。
  // strict はパイロット側の -strict か、コマンドの strict
  const defs = await Promise.all(
    cmd.pilots.map(async name => {
      const p = parsePilot(name);
      if (!p) throw new Error(`unknown pilot: ${name}（${ROUTINES.map(r => r.name).join(', ')}）`);
      const deck: SeatDeck = p.deck === MIRROR_DECK ? MIRROR_DECK : await deckSource(p.deck, pool);
      // 自動適用は手本収集のみ。明示の +search と席の抽選比率は変えない。
      const autoCombat = !p.search && p.def.name === 'routine' && p.deck === 'red' && process.env.ML_RED_COMBAT !== '0';
      return { label: p.label, make: () => p.def.make(p.strict || cmd.strict), base: () => p.def.make(true), search: p.search, autoCombat, deck };
    })
  );
  /** 読みの設定（環境変数で変える）。打ち切り試合の相手は、相手の席のルーチン（性格は固定） */
  const searchOpts = process.env.ML_SEARCH_PROFILE === 'combat' ? combatSearch :
    process.env.ML_SEARCH_PROFILE === 'combat-board' ? boardCombatSearch :
    process.env.ML_SEARCH_PROFILE === 'hand' ? handSearch :
    process.env.ML_SEARCH_PROFILE === 'projected' ? projectedSearch :
    process.env.ML_SEARCH_PROFILE === 'teacher' ? teacherSearch : {
    candidates: Number(process.env.ML_SEARCH_CANDIDATES ?? 4),
    samples: Number(process.env.ML_SEARCH_SAMPLES ?? 4),
    prob: Number(process.env.ML_SEARCH_PROB ?? 0.2),
    margin: Number(process.env.ML_SEARCH_MARGIN ?? 0.25),
    budget: Number(process.env.ML_SEARCH_BUDGET ?? 15),
    horizon: process.env.ML_SEARCH_HORIZON ? Number(process.env.ML_SEARCH_HORIZON) : undefined,
  };
  const makeAgent = (me: (typeof defs)[number], other: (typeof defs)[number]): Agent =>
    me.search || me.autoCombat
      ? new SearchAgent(me.make(), { ...(me.autoCombat ? combatSearch : searchOpts), rollout: { self: me.base, opp: other.base } }, gameCounter * 7919 + ENV.seed)
      : me.make();
  const t0 = performance.now();
  let started = 0;
  const lane = async (): Promise<void> => {
    while (started < cmd.games) {
      started++;
      const gid = `${ENV.seed}-demo-${gameCounter++}`;
      const first = pickFrom(defs);
      // 明示の +search 同士は従来通り避ける。赤単の自動適用は抽選後に行う。
      const plain = defs.filter(d => !d.search);
      const pilots = [first, first.search && plain.length ? pickFrom(plain) : pickFrom(defs)];
      const [p0, p1] = pilots;
      if (!p0 || !p1) throw new Error('unreachable');
      const agents = [new RecordingAgent(makeAgent(p0, p1)), new RecordingAgent(makeAgent(p1, p0))];
      const [a0, a1] = agents;
      if (!a0 || !a1) throw new Error('unreachable');
      const rec = await runGame(pairDecks(p0.deck, p1.deck), [a0, a1], { gameId: gid, maxActionsPerTurn: LEARNING_MAX_ACTIONS_PER_TURN });
      const stats = emptyDemoStats();
      for (const a of agents) {
        stats.recorded += a.stats.recorded;
        stats.skippedDiscard += a.stats.skippedDiscard;
        stats.skippedSingle += a.stats.skippedSingle;
      }
      send({
        t: 'demo',
        gid,
        winner: rec.winner,
        reason: rec.reason,
        error: rec.error,
        turns: rec.turns,
        decks: rec.decks,
        pilots: pilots.map(p => p.label),
        searchStats: agents.map(a => a.inner instanceof SearchAgent ? a.inner.stats : null),
        firstPlayer: rec.firstPlayer,
        // 異常終了の試合は勝敗が当てにならないので手本を送らない
        seats: rec.error ? [] : agents.map(a => ({ steps: a.steps })),
        stats,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(cmd.concurrency, cmd.games) }, () => lane()));
  send({ t: 'done', games: cmd.games, seconds: (performance.now() - t0) / 1000 });
}

async function* lines(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      yield buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

send({
  t: 'hello',
  dims: DIMS,
  layout: LAYOUT,
  vocab: VOCAB_IDS,
  seed: ENV.seed,
  decks: pool.map(d => d.name),
  pfNames: POTENTIAL_FEATURES,
  namedDecks: Object.keys(NAMED_DECKS),
  // 台帳（ml/data/decks.jsonl など）のセット名。Python がデッキの指定を確かめるのに使う
  deckSets: deckSetNames(),
  routines: ROUTINES.map(r => ({ name: r.name, deck: r.deck ?? '' })),
});

let current: Promise<void> = Promise.resolve();
for await (const line of lines()) {
  if (!line.trim()) continue;
  const msg: unknown = JSON.parse(line);
  if (!isRecord(msg)) continue;
  if (msg.t === 'act' && Array.isArray(msg.res)) {
    bridge.onAct(msg.res);
  } else if (msg.cmd === 'play') {
    const cmd = parsePlay(msg);
    current = current
      .then(() => play(cmd))
      .catch((e: unknown) => {
        // 失敗しても done は必ず返す（返さないと Python 側が待ち続ける）
        log('play failed', String(e));
        send({ t: 'done', games: 0, seconds: 0, error: String(e) });
      });
  } else if (msg.cmd === 'demo') {
    const cmd = parseDemo(msg);
    current = current
      .then(() => demo(cmd))
      .catch((e: unknown) => {
        log('demo failed', String(e));
        send({ t: 'done', games: 0, seconds: 0, error: String(e) });
      });
  } else if (msg.cmd === 'quit') {
    break;
  }
}
await current;
process.exit(0);
