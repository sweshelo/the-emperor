/**
 * 対戦サーバ（the-fool）に 1 プレイヤーとして接続し、1 試合を行う。
 *
 *   bun run ml/src/live/main.ts --room <ルームID> [--server ws://localhost:5000] [--deck ml/data/pool.json --deck-name user-12]
 *
 * --policy model（既定）は、Python の play_live.py から起動されたときに標準入出力で推論を受ける
 * （stdout はプロトコル専用。ログは stderr）。--policy greedy / random はモデルなしで接続を試すためのもの。
 * --room を省略すると、既定のルールでルームを作って ID を表示し、相手の参加を待つ。
 */
import { ENV, log } from '../env';
import { parseArgs } from 'node:util';
import { config } from '@/config';
import { DIMS, type Observation } from '../encode';
import { GreedyAgent, RandomAgent, type Agent, type DecisionRequest, type DecisionResult } from '../agents';
import { deckProblems, generateDeckPool, loadDeckPool, type DeckList } from '../decks';
import { LivePlayer, type OutMessage } from './player';

const { values: args } = parseArgs({
  options: {
    server: { type: 'string', default: process.env.GAME_SERVER_URL ?? 'ws://localhost:5000' },
    room: { type: 'string' },
    name: { type: 'string', default: 'ML' },
    id: { type: 'string' },
    deck: { type: 'string', default: process.env.ML_DECKS },
    'deck-name': { type: 'string' },
    policy: { type: 'string', default: 'model' },
    'think-ms': { type: 'string', default: '800' },
    'display-ms': { type: 'string', default: '1500' },
    'quiet-ms': { type: 'string', default: '300' },
  },
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

// ---- 推論（Python 親プロセスと標準入出力で通信） ----

class StdioModel implements Agent {
  readonly name = 'model';
  readonly record = false;
  private waiting: ((v: Record<string, unknown>) => void)[] = [];

  constructor() {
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

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const obs: Observation = req.obs;
    const res = await this.request({ t: 'infer', obs });
    const index = typeof res.a === 'number' ? res.a : 0;
    const value = typeof res.v === 'number' ? res.v : undefined;
    if (Array.isArray(res.p)) {
      // 上位の候補と確率（なぜその手を選んだかの手がかり）
      const top = res.p
        .map((p: unknown, i) => ({ p: typeof p === 'number' ? p : 0, i }))
        .sort((a, b) => b.p - a.p)
        .slice(0, 3)
        .map(({ p, i }) => `${req.kinds[i] ?? '?'}#${i} ${(p * 100).toFixed(0)}%`);
      log(`  候補上位: ${top.join(' / ')}`);
    }
    return { index, value };
  }
}

async function makeAgent(): Promise<Agent> {
  if (args.policy === 'greedy') return new GreedyAgent();
  if (args.policy === 'random') return new RandomAgent();
  const model = new StdioModel();
  const ready = await model.request({ t: 'hello', dims: DIMS });
  if (ready.t !== 'ready') throw new Error(`推論プロセスが応答しません: ${JSON.stringify(ready)}`);
  return model;
}

// ---- デッキ ----

async function pickDeck(): Promise<DeckList> {
  const pool = args.deck ? await loadDeckPool(args.deck) : generateDeckPool(Date.now() % 100000);
  const wanted = args['deck-name'];
  const deck = wanted ? pool.find(d => d.name === wanted) : pool[Math.floor(Math.random() * pool.length)];
  if (!deck) throw new Error(wanted ? `デッキ ${wanted} が見つかりません` : 'デッキがありません');
  const problems = deckProblems(deck);
  if (problems.length) throw new Error(`デッキ ${deck.name} は使えません: ${problems.slice(0, 3).join(' / ')}`);
  return deck;
}

// ---- 接続 ----

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error(`サーバ ${url} に接続できません`)), { once: true });
  });
}

/** ルームを作って ID を返す（--room 省略時） */
function openRoom(ws: WebSocket, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const onMessage = (ev: MessageEvent): void => {
      const msg: unknown = JSON.parse(String(ev.data));
      if (!isRecord(msg) || !isRecord(msg.payload) || msg.payload.requestId !== requestId) return;
      ws.removeEventListener('message', onMessage);
      if (typeof msg.payload.roomId === 'string') resolve(msg.payload.roomId);
      else reject(new Error(`ルームを作れませんでした: ${JSON.stringify(msg.payload)}`));
    };
    ws.addEventListener('message', onMessage);
    ws.send(
      JSON.stringify({
        action: { handler: 'server', type: 'open' },
        payload: { type: 'RoomOpenRequest', requestId, name, rule: config.game },
      })
    );
  });
}

async function main(): Promise<void> {
  const deck = await pickDeck();
  const agent = await makeAgent();
  const playerId = args.id ?? `ml-${crypto.randomUUID().slice(0, 8)}`;
  const ws = await connect(args.server);
  log(`[live] ${args.server} に接続しました（seed ${ENV.seed}）`);

  const roomId = args.room ?? (await openRoom(ws, `${args.name} の部屋`));
  if (!args.room) log(`[live] ルームを作りました: ${roomId}（ブラウザでこのルームに参加してください）`);

  const send = (msg: OutMessage): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const player = new LivePlayer(
    {
      playerId,
      deck,
      thinkMs: Number(args['think-ms']),
      displayMs: Number(args['display-ms']),
      quietMs: Number(args['quiet-ms']),
      maxActionsPerTurn: 30,
      maxMulligans: 2,
    },
    send,
    agent
  );
  ws.addEventListener('message', ev => {
    const msg: unknown = JSON.parse(String(ev.data));
    if (isRecord(msg)) player.handle(msg.payload);
  });
  let ended = false;
  ws.addEventListener('close', () => {
    if (ended) return;
    log('[live] サーバとの接続が切れました');
    process.exit(1);
  });

  send({
    action: { handler: 'room', type: 'join' },
    payload: { type: 'PlayerEntry', roomId, player: { id: playerId, name: args.name, deck: { cards: deck.cards, jokers: deck.jokers } } },
  });
  log(`[live] ルーム ${roomId} に ${args.name}（${playerId}）として参加しました。デッキ: ${deck.name}`);

  const result = await player.done;
  ended = true;
  ws.close();
  process.exit(result.winner === playerId ? 0 : 2);
}

main().catch((e: unknown) => {
  log('[live] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});

