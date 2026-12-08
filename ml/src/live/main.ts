/**
 * 対戦サーバ（the-fool）に 1 プレイヤーとして接続し、1 試合を行う。
 *
 *   bun run ml/src/live/main.ts --room <ルームID> [--server ws://localhost:5000] [--deck ml/data/pool.json --deck-name user-12]
 *   --deck-name red / green / hitomi は規定のデッキ（ml/src/named-decks.ts）を使う
 *
 * --policy model（既定）は、Python の play_live.py から起動されたときに標準入出力で推論を受ける
 * （stdout はプロトコル専用。ログは stderr）。--policy greedy / random はモデルなしで接続を試すためのもの。
 * --policy routine は規定の赤単を規定のルーチンで回す（--deck を省略すると規定の赤単を使う）。
 * routine-noise は試合ごとに性格（調整値）を抽選する。
 * --policy routine-green / routine-green-noise は規定の緑単（神風テトラかぐや）を規定のルーチンで回す。
 * --policy routine-hitomi / routine-hitomi-noise は規定のヒトミデメテルを規定のルーチンで回す。
 * --policy routine-blue / routine-blue-noise は規定の青単（テトラ海洋）を規定のルーチンで回す。
 * --room を省略すると、既定のルールでルームを作って ID を表示し、相手の参加を待つ。
 */
import { ENV, log } from '../env';
import { parseArgs } from 'node:util';
import { config } from '@/config';
import { GreedyAgent, RandomAgent, type Agent } from '../agents';
import { RED_MONO_DECK, RoutineAgent, STRICT_PERSONALITY, samplePersonality } from '../routine';
import {
  GREEN_MONO_DECK,
  GreenRoutineAgent,
  STRICT_GREEN_PERSONALITY,
  sampleGreenPersonality,
} from '../routine-green';
import {
  HITOMI_DEMETER_DECK,
  HitomiRoutineAgent,
  STRICT_HITOMI_PERSONALITY,
  sampleHitomiPersonality,
} from '../routine-hitomi';
import { BLUE_MONO_DECK, BlueRoutineAgent, STRICT_BLUE_PERSONALITY, sampleBluePersonality } from '../routine-blue';
import { connectStdioModel } from '../stdio-model';
import { NAMED_DECKS, namedDeck } from '../named-decks';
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

async function makeAgent(): Promise<Agent> {
  if (args.policy === 'greedy') return new GreedyAgent();
  if (args.policy === 'random') return new RandomAgent();
  if (args.policy === 'routine') return new RoutineAgent(STRICT_PERSONALITY);
  if (args.policy === 'routine-noise') return new RoutineAgent(samplePersonality());
  if (args.policy === 'routine-green') return new GreenRoutineAgent(STRICT_GREEN_PERSONALITY);
  if (args.policy === 'routine-green-noise') return new GreenRoutineAgent(sampleGreenPersonality());
  if (args.policy === 'routine-hitomi') return new HitomiRoutineAgent(STRICT_HITOMI_PERSONALITY);
  if (args.policy === 'routine-hitomi-noise') return new HitomiRoutineAgent(sampleHitomiPersonality());
  if (args.policy === 'routine-blue') return new BlueRoutineAgent(STRICT_BLUE_PERSONALITY);
  if (args.policy === 'routine-blue-noise') return new BlueRoutineAgent(sampleBluePersonality());
  return connectStdioModel();
}

// ---- デッキ ----

async function pickDeck(): Promise<DeckList> {
  if (args.policy?.startsWith('routine-green') && !args.deck) return GREEN_MONO_DECK;
  if (args.policy?.startsWith('routine-hitomi') && !args.deck) return HITOMI_DEMETER_DECK;
  if (args.policy?.startsWith('routine-blue') && !args.deck) return BLUE_MONO_DECK;
  if (args.policy?.startsWith('routine') && !args.deck) return RED_MONO_DECK;
  // 規定のデッキ（red / green など）は名前だけで選べる
  const named = args['deck-name'];
  if (named && Object.hasOwn(NAMED_DECKS, named)) return namedDeck(named);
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
      maxMulligans: 10,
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

