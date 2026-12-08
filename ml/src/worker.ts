/**
 * Python 学習プロセスから起動される自己対戦ワーカー。
 * stdin/stdout で JSON Lines をやり取りする。
 *
 * Python → Worker
 *   {"cmd":"play","games":N,"concurrency":C,"opponent":"self"|"random"|"greedy"|"routine"|"routine-strict"|"routine-green"|"routine-green-strict","greedy":false}
 *   routine は規定の赤単を規定のルーチンで回す相手（試合ごとに性格を抽選）。routine-strict は性格を固定（評価用）
 *   routine-green / routine-green-strict は同じく規定の緑単（神風テトラかぐや）
 *   {"t":"act","res":[{"a":0}, ...]}       … 直前の infer に対する応答（送信順）
 *   {"cmd":"quit"}
 *
 * Worker → Python
 *   {"t":"hello","dims":{...},"vocab":[...],"seed":S}
 *
 * 環境変数 ML_VOCAB に語彙ファイル（カードIDの JSON 配列）を渡すと、その並びで観測を作る。
 * 学習再開時に、チェックポイントの語彙とカタログの差でインデックスがずれるのを防ぐ。
 *   {"t":"infer","reqs":[{"gid":"..","seat":0,"obs":{...}}, ...]}
 *   {"t":"game","gid":"..","winner":0|1|null,"reason":"..","turns":T,"modelSeats":[0,1],...}
 *   {"t":"done","games":N,"seconds":S}
 *
 * 推論は複数試合の要求をまとめてバッチで送る（非同期設計を活かしたベクトル化環境）。
 */
import { ENV, log } from './env';
import { DIMS, VOCAB_IDS, missingFromCatalog, unknownToVocab, type Observation } from './encode';
import { runGame } from './game';
import { GreedyAgent, RandomAgent, type Agent, type DecisionRequest, type DecisionResult } from './agents';
import { generateDeckPool, loadDeckPool, type DeckList } from './decks';
import { RED_MONO_DECK, RoutineAgent, STRICT_PERSONALITY, samplePersonality } from './routine';
import {
  GREEN_MONO_DECK,
  GreenRoutineAgent,
  STRICT_GREEN_PERSONALITY,
  sampleGreenPersonality,
} from './routine-green';
import { POTENTIAL_FEATURES } from './potential';

const send = (obj: unknown): void => {
  process.stdout.write(JSON.stringify(obj) + '\n');
};

interface PendingRequest {
  gid: string;
  seat: number;
  obs: Observation;
  aux: number[] | undefined;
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
}

const OPPONENTS = ['self', 'random', 'greedy', 'routine', 'routine-strict', 'routine-green', 'routine-green-strict'] as const;
type Opponent = (typeof OPPONENTS)[number];
const isOpponent = (v: unknown): v is Opponent => OPPONENTS.some(o => o === v);

/** ベースラインの相手と、その相手が使うデッキ（undefined ならプールから） */
function makeBaseline(opponent: Opponent): { agent: Agent; deck?: DeckList } | undefined {
  switch (opponent) {
    case 'random':
      return { agent: new RandomAgent() };
    case 'greedy':
      return { agent: new GreedyAgent() };
    case 'routine':
      return { agent: new RoutineAgent(samplePersonality()), deck: RED_MONO_DECK };
    case 'routine-strict':
      return { agent: new RoutineAgent(STRICT_PERSONALITY), deck: RED_MONO_DECK };
    case 'routine-green':
      return { agent: new GreenRoutineAgent(sampleGreenPersonality()), deck: GREEN_MONO_DECK };
    case 'routine-green-strict':
      return { agent: new GreenRoutineAgent(STRICT_GREEN_PERSONALITY), deck: GREEN_MONO_DECK };
    case 'self':
      return undefined;
  }
}

function parsePlay(v: Record<string, unknown>): PlayCommand {
  const opponent: Opponent = isOpponent(v.opponent) ? v.opponent : 'self';
  return {
    games: typeof v.games === 'number' ? v.games : 16,
    concurrency: typeof v.concurrency === 'number' ? v.concurrency : 16,
    opponent,
    greedy: v.greedy === true,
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
let gameCounter = 0;

async function play(cmd: PlayCommand): Promise<void> {
  const t0 = performance.now();
  let started = 0;
  let running = 0;
  const lane = async (): Promise<void> => {
    while (started < cmd.games) {
      started++;
      const gid = `${ENV.seed}-${gameCounter++}`;
      // 対ベースライン時はモデルの席を交互にする
      const modelSeat = started % 2;
      const baseline = makeBaseline(cmd.opponent);
      const seatAgent = (seat: number): Agent =>
        baseline && seat !== modelSeat ? baseline.agent : new ModelAgent(bridge, seat, cmd.greedy);
      const seatDeck = (seat: number): DeckList =>
        baseline?.deck && seat !== modelSeat ? baseline.deck : pickDeck();
      const modelSeats = baseline ? [modelSeat] : [0, 1];
      running++;
      bridge.waitingCapacity = Math.max(1, cmd.opponent === 'self' ? running : Math.ceil(running / 2));
      const rec = await runGame([seatDeck(0), seatDeck(1)], [seatAgent(0), seatAgent(1)], { gameId: gid });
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

send({ t: 'hello', dims: DIMS, vocab: VOCAB_IDS, seed: ENV.seed, decks: pool.map(d => d.name), pfNames: POTENTIAL_FEATURES });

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
  } else if (msg.cmd === 'quit') {
    break;
  }
}
await current;
process.exit(0);
