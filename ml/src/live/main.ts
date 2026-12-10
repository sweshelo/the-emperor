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
 * --policy routine-generic / routine-generic-noise は汎用ルーチン。デッキは --deck のプール（既定 ml/data/decks-2.json、
 *   未実装カードを含むデッキは除く）から --deck-name で選ぶ（省略で抽選）。規定のデッキ（red など）の名前も可。
 *   判断ごとに理由（どの段で選んだか）をログに出し、ログを ml/runs/live/ に保存する（--log-file で変更）。
 * --room を省略すると、既定のルールでルームを作って ID を表示し、相手の参加を待つ。
 *
 * --guard: 明らかな悪手（リーサルの見逃し・殴り忘れ・負ける見込みのアタックとブロック。src/blunders.ts）を別の手に替える。
 * --eval: 評価器（src/evaluator.ts）でメインの操作のどのカードで行うかを選び直す。影 Core の上で試すので不正にはならない。
 *   有利さの式の係数が要る（--potential、既定 ml/runs/potential/coef.json）。効果の選択肢の場面は、
 *   対戦では操作の直前の盤面を保存できないため評価しない。
 * --search: メインの操作の合法手をすべて試して選び直す（src/search.ts）。各候補を打ったあと、残りの手番をモデル（方策）で、
 *   相手の次の手番を簡単な方策で進め、その盤面を有利さの式で比べる。モデルの手より良い手が見つかったときだけ替える。
 *   --search-samples（伏せ札の埋め直し、既定 2）/ --search-steps（候補のあとに進める手数、既定 10）/
 *   --search-max（試す候補の上限、既定 0＝全部）/ --search-budget-ms（1 判断の時間の上限、既定 10000）/
 *   --search-margin（モデルの手よりこれだけ点数が高いときだけ替える）。
 *   有利さの式の係数（--potential）がなければ既定の式を使う。
 * どれを付けても、試合の終わりに悪手の判定の数を表示する（付けなければ数えるだけ）。
 */
import { ENV, log, resolveFromCwd, setLogFile } from '../env';
import { parseArgs } from 'node:util';
import { config } from '@/config';
import { GreedyAgent, MAX_MULLIGANS, RandomAgent, type Agent } from '../agents';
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
import { GenericRoutineAgent, STRICT_GENERIC_PERSONALITY, sampleGenericPersonality } from '../routine-generic';
import { connectStdioModel, StdioModel } from '../stdio-model';
import { NAMED_DECKS, namedDeck } from '../named-decks';
import { deckProblems, generateDeckPool, loadDeckPool, type DeckList } from '../decks';
import { LivePlayer, type OutMessage } from './player';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { EvaluatorAgent } from '../evaluator';
import { loadPotential, POTENTIAL_FEATURES } from '../potential';
import { DEFAULT_SEARCH, SearchAgent, fallbackPotential } from '../search';
import { AuditAgent, GuardAgent } from '../guard';
import { BLUNDER_KINDS } from '../blunders';

const { values: args } = parseArgs({
  options: {
    server: { type: 'string', default: process.env.GAME_SERVER_URL ?? 'ws://localhost:5000' },
    room: { type: 'string' },
    name: { type: 'string', default: 'ML' },
    id: { type: 'string' },
    deck: { type: 'string', default: process.env.ML_DECKS },
    'deck-name': { type: 'string' },
    policy: { type: 'string', default: 'model' },
    'think-ms': { type: 'string', default: '200' },
    'display-ms': { type: 'string', default: '1500' },
    'quiet-ms': { type: 'string', default: '300' },
    // マリガンは制限時間内なら何度でもできる。AI には制限を設けない（暴走の歯止めだけ）
    'max-mulligans': { type: 'string', default: String(MAX_MULLIGANS) },
    guard: { type: 'boolean', default: false },
    eval: { type: 'boolean', default: false },
    search: { type: 'boolean', default: false },
    'search-samples': { type: 'string', default: String(DEFAULT_SEARCH.samples) },
    'search-steps': { type: 'string', default: String(DEFAULT_SEARCH.rolloutSteps) },
    'search-max': { type: 'string', default: String(DEFAULT_SEARCH.maxCandidates) },
    'search-budget-ms': { type: 'string', default: String(DEFAULT_SEARCH.budgetMs) },
    'search-margin': { type: 'string', default: String(DEFAULT_SEARCH.margin) },
    potential: { type: 'string' },
    samples: { type: 'string', default: '4' },
    'log-file': { type: 'string' },
  },
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

async function makeBaseAgent(): Promise<Agent> {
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
  if (args.policy === 'routine-generic') return new GenericRoutineAgent(STRICT_GENERIC_PERSONALITY);
  if (args.policy === 'routine-generic-noise') return new GenericRoutineAgent(sampleGenericPersonality());
  return connectStdioModel();
}

/** 評価器・安全網を重ね、最後に悪手の判定を数える記録係を被せる */
async function makeAgent(): Promise<{ agent: AuditAgent; guard?: GuardAgent; search?: SearchAgent }> {
  let agent = await makeBaseAgent();
  const p = args.potential ? resolveFromCwd(args.potential) : join(import.meta.dir, '..', '..', 'runs', 'potential', 'coef.json');
  let search: SearchAgent | undefined;
  if (args.search) {
    let pot = existsSync(p) ? loadPotential(p) : undefined;
    if (!pot) {
      log(`[live] 有利さの式の係数 ${p} がないので、既定の式で探索します（fit_potential.py か fit-potential-routines.ts で作れます）`);
      pot = fallbackPotential(POTENTIAL_FEATURES);
    }
    // 続きの手番はログを出さない同じ方策で進める。ルーチンは状態を持つので別の実体を使う
    const base = agent;
    const rollout = base instanceof StdioModel ? base.quiet() : args.policy === 'model' ? base : await makeBaseAgent();
    search = new SearchAgent(base, {
      potential: pot,
      rollout,
      samples: Number(args['search-samples']),
      rolloutSteps: Number(args['search-steps']),
      maxCandidates: Number(args['search-max']),
      budgetMs: Number(args['search-budget-ms']),
      margin: Number(args['search-margin']),
    });
    agent = search;
  }
  if (args.eval) {
    if (!existsSync(p)) throw new Error(`--eval には有利さの式の係数が要ります（--potential、既定 ${p}。fit_potential.py で作る）`);
    agent = new EvaluatorAgent(agent, () => undefined, { potential: loadPotential(p), samples: Number(args.samples) });
  }
  const guard = args.guard ? new GuardAgent(agent, true) : undefined;
  const audit = new AuditAgent(guard ?? agent, (req, index, b) => {
    log(`  [audit] ${b.severity === 'blunder' ? '悪手' : '疑い'} ${b.kind}: ${req.specs[index]?.kind ?? '?'}`);
  });
  return { agent: audit, guard, search };
}

// ---- デッキ ----

const isGeneric = args.policy?.startsWith('routine-generic') ?? false;
const GENERIC_POOL = join(import.meta.dir, '..', '..', 'data', 'decks-2.json');

async function pickDeck(): Promise<DeckList> {
  if (isGeneric) {
    const named = args['deck-name'];
    if (named && Object.hasOwn(NAMED_DECKS, named)) return namedDeck(named);
    const path = args.deck ? resolveFromCwd(args.deck) : GENERIC_POOL;
    // loadDeckPool は未実装カードを含むデッキ・枚数の足りないデッキを除く
    const pool = await loadDeckPool(path);
    const deck = named ? pool.find(d => d.name === named) : pool[Math.floor(Math.random() * pool.length)];
    if (!deck) {
      const names = pool.map(d => d.name).join(', ');
      throw new Error(named ? `デッキ ${named} が ${path} にありません（使えるデッキ: ${names}）` : `${path} に使えるデッキがありません`);
    }
    return deck;
  }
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

/** ml/runs/live/<日時>-<方策>.log */
function defaultLogFile(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return join(import.meta.dir, '..', '..', 'runs', 'live', `${stamp}-${args.policy ?? 'model'}.log`);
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
  const logFile = args['log-file'] ?? (isGeneric ? defaultLogFile() : undefined);
  if (logFile) {
    setLogFile(resolveFromCwd(logFile));
    log(`[live] ログ: ${resolveFromCwd(logFile)}`);
  }
  const deck = await pickDeck();
  const { agent, guard, search } = await makeAgent();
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
      maxMulligans: Number(args['max-mulligans']),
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
  const count = (c: Record<string, number>): string => BLUNDER_KINDS.filter(k => (c[k] ?? 0) > 0).map(k => `${k} ${c[k]}`).join('、') || 'なし';
  log(
    `[live] 判断 ${agent.tally.decisions}、悪手 ${count(agent.tally.blunders)}、疑い ${count(agent.tally.suspects)}` +
      (guard ? `、安全網が直した ${count(guard.stats.fixed)}` : '') +
      (search
        ? `、探索 ${search.stats.searched} 回（替えた ${search.stats.overridden}、時間切れ ${search.stats.truncated}、` +
          `平均 ${(search.stats.ms / Math.max(1, search.stats.searched) / 1000).toFixed(1)}s）`
        : '')
  );
  ws.close();
  process.exit(result.winner === playerId ? 0 : 2);
}

main().catch((e: unknown) => {
  log('[live] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});

