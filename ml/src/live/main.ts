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
 * --policy routine-chinju / routine-chinju-noise は珍獣（台帳 ml/data/decks.jsonl の chinju）を珍獣のルーチンで回す。
 *   判断の理由つきのログを ml/runs/live/ に保存する。
 * --policy routine-generic / routine-generic-noise は汎用ルーチン。デッキは --deck のプール（既定は台帳のセット decks-2、
 *   未実装カードを含むデッキは除く）から --deck-name で選ぶ（省略で抽選）。規定のデッキ（red など）の名前も可。
 *   判断ごとに理由（どの段で選んだか）をログに出し、ログを ml/runs/live/ に保存する（--log-file で変更）。
 * --room を省略すると、既定のルールでルームを作って ID を表示し、相手の参加を待つ。
 * --matching <freedom|standard|legacy|limited> を付けると、ルームの代わりにマッチング（ランクマッチ）のキューに入り、
 *   成立したルームで 1 試合を行う。--id には登録済みのアカウントのユーザー ID（Supabase の UUID）が要る
 *   （サーバがその ID のプレイ可能回数を確かめ、試合ごとに 1 回消費する）。
 * --queue-lock <file>: 同じ ID の AI を複数動かすときの、キューで待つ AI を 1 体に限るロック。
 *   サーバは同じアカウント同士でもマッチングさせ、その部屋は始まらない（同じ ID の 2 人目が「再接続」扱いになる）ため、
 *   ロックを取ってからキューに入り、マッチングが成立したら（相手は自分の AI ではない）ロックを放す。
 *   持ち主のプロセスが居なくなったロックは取り直す。
 * --start-timeout <秒>（既定 120）: マッチングが成立したのに試合が始まらなければ、あきらめて終了コード 3 で終わる。
 * --opponent-grace <秒>（既定 30）: 相手が切断してからこの時間戻らなければ、試合を打ち切って終了コード 4 で終わる
 *   （AI が抜けるとルームが空になり、サーバが片付ける）。
 * --idle-timeout <秒>（既定 600）: サーバから何も届かないままこの時間が過ぎたら（相手の放置）、打ち切って終了コード 4 で終わる。
 *   サーバの管理画面から試合を打ち切られたときも、終了コード 4 で終わる。
 *
 * --guard: 明らかな悪手（リーサルの見逃し・殴り忘れ・負ける見込みのアタックとブロック。src/blunders.ts）を別の手に替える。
 * --eval: 評価器（src/evaluator.ts）でメインの操作のどのカードで行うかを選び直す。影 Core の上で試すので不正にはならない。
 *   有利さの式の係数が要る（--potential、既定 ml/runs/potential/coef.json）。効果の選択肢の場面は、
 *   対戦では操作の直前の盤面を保存できないため評価しない。
 * どちらを付けても、試合の終わりに悪手の判定の数を表示する（付けなければ数えるだけ）。
 *
 * --record <file.jsonl>: 試合の記録（学習用）。サーバから届いたメッセージと送ったメッセージを、届いた順に 1 行ずつ保存する。
 *   1 行目は試合の情報（自分の ID・名前・デッキ・モード・ルーム）、最後の行は結果。Sync を順に影 Core へ流し直せば、
 *   自分の判断の観測と、相手（人間）の公開された操作を後から取り出せる。
 */
import { ENV, log, realSetTimeout, resolveFromCwd, setLogFile, sleep } from '../env';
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
import { CHINJU_DECK, ChinjuRoutineAgent, STRICT_CHINJU_PERSONALITY, sampleChinjuPersonality } from '../routine-chinju';
import { connectStdioModel } from '../stdio-model';
import { NAMED_DECKS, findRoutine, namedDeck } from '../named-decks';
import { deckNameMatches } from '../deck-registry';
import { deckProblems, generateDeckPool, loadDeckPool, type DeckList } from '../decks';
import { LivePlayer, UNFINISHED_REASONS, type OutMessage } from './player';
import { join } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { EvaluatorAgent } from '../evaluator';
import { loadPotential } from '../potential';
import { AuditAgent, GuardAgent } from '../guard';
import { BLUNDER_KINDS } from '../blunders';

const { values: args } = parseArgs({
  options: {
    server: { type: 'string', default: process.env.GAME_SERVER_URL ?? 'ws://localhost:5000' },
    room: { type: 'string' },
    matching: { type: 'string' },
    name: { type: 'string', default: 'ML' },
    id: { type: 'string' },
    deck: { type: 'string', default: process.env.ML_DECKS },
    'deck-name': { type: 'string' },
    policy: { type: 'string', default: 'model' },
    'think-ms': { type: 'string', default: '200' },
    // 効果表示（action.type 'pause' の DisplayEffect）は、どちらかが Continue を送った時点でエンジンが終了とみなす。
    // 人が演出を見終えるまで待ってから閉じる
    'display-ms': { type: 'string', default: '2500' },
    'quiet-ms': { type: 'string', default: '300' },
    // マリガンは制限時間内なら何度でもできる。AI には制限を設けない（暴走の歯止めだけ）
    'max-mulligans': { type: 'string', default: String(MAX_MULLIGANS) },
    guard: { type: 'boolean', default: false },
    eval: { type: 'boolean', default: false },
    potential: { type: 'string' },
    samples: { type: 'string', default: '4' },
    'log-file': { type: 'string' },
    record: { type: 'string' },
    'queue-lock': { type: 'string' },
    'start-timeout': { type: 'string', default: '120' },
    'opponent-grace': { type: 'string', default: '30' },
    'idle-timeout': { type: 'string', default: '600' },
  },
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** 決着のあと、接続を保っておく時間 */
const SESSION_LINGER_MS = 5000;

/** ROUTINES にある、上で個別に扱っていないルーチン（routine-deck.ts の playbook） */
function deckRoutine(): { def: NonNullable<ReturnType<typeof findRoutine>>; noise: boolean } | undefined {
  const policy = args.policy ?? '';
  const noise = policy.endsWith('-noise');
  const def = findRoutine(noise ? policy.slice(0, -'-noise'.length) : policy);
  if (!def?.deck || !PLAYBOOK_ROUTINES.has(def.name)) return undefined;
  return { def, noise };
}
const PLAYBOOK_ROUTINES = new Set(['routine-bushin', 'routine-shiseiju', 'routine-himiko', 'routine-bukubu', 'routine-kok']);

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
  if (args.policy === 'routine-chinju') return new ChinjuRoutineAgent(STRICT_CHINJU_PERSONALITY);
  if (args.policy === 'routine-chinju-noise') return new ChinjuRoutineAgent(sampleChinjuPersonality());
  if (args.policy === 'routine-generic') return new GenericRoutineAgent(STRICT_GENERIC_PERSONALITY);
  if (args.policy === 'routine-generic-noise') return new GenericRoutineAgent(sampleGenericPersonality());
  // デッキ専用 playbook（routine-bushin など。named-decks.ts の ROUTINES）。-noise で性格を抽選
  const def = deckRoutine();
  if (def) return def.def.make(!def.noise);
  return connectStdioModel();
}

/** 評価器・安全網を重ね、最後に悪手の判定を数える記録係を被せる */
async function makeAgent(): Promise<{ agent: AuditAgent; guard?: GuardAgent }> {
  let agent = await makeBaseAgent();
  if (args.eval) {
    const p = args.potential ? resolveFromCwd(args.potential) : join(import.meta.dir, '..', '..', 'runs', 'potential', 'coef.json');
    if (!existsSync(p)) throw new Error(`--eval には有利さの式の係数が要ります（--potential、既定 ${p}。fit_potential.py で作る）`);
    agent = new EvaluatorAgent(agent, () => undefined, { potential: loadPotential(p), samples: Number(args.samples) });
  }
  const guard = args.guard ? new GuardAgent(agent, true) : undefined;
  const audit = new AuditAgent(guard ?? agent, (req, index, b) => {
    log(`  [audit] ${b.severity === 'blunder' ? '悪手' : '疑い'} ${b.kind}: ${req.specs[index]?.kind ?? '?'}`);
  });
  return { agent: audit, guard };
}

// ---- デッキ ----

const isGeneric = args.policy?.startsWith('routine-generic') ?? false;
const isChinju = args.policy?.startsWith('routine-chinju') ?? false;
/** 汎用ルーチンの既定のデッキ: 台帳（ml/data/decks.jsonl）のセット decks-2 */
const GENERIC_POOL = 'decks-2';

async function pickDeck(): Promise<DeckList> {
  if (isGeneric) {
    const named = args['deck-name'];
    if (named && Object.hasOwn(NAMED_DECKS, named)) return namedDeck(named);
    const path = args.deck ? resolveFromCwd(args.deck) : GENERIC_POOL;
    // loadDeckPool は未実装カードを含むデッキ・枚数の足りないデッキを除く
    const pool = await loadDeckPool(path);
    const deck = named ? pool.find(d => deckNameMatches(d.name, named)) : pool[Math.floor(Math.random() * pool.length)];
    if (!deck) {
      const names = pool.map(d => d.name).join(', ');
      throw new Error(named ? `デッキ ${named} が ${path} にありません（使えるデッキ: ${names}）` : `${path} に使えるデッキがありません`);
    }
    return deck;
  }
  if (isChinju && !args.deck) return CHINJU_DECK;
  // デッキ専用 playbook：--deck-name があればそれ（バリエーション）、なければ規定のデッキ
  const playbook = deckRoutine();
  if (playbook && !args.deck) return namedDeck(args['deck-name'] ?? playbook.def.deck ?? '');
  if (args.policy?.startsWith('routine-green') && !args.deck) return GREEN_MONO_DECK;
  if (args.policy?.startsWith('routine-hitomi') && !args.deck) return HITOMI_DEMETER_DECK;
  if (args.policy?.startsWith('routine-blue') && !args.deck) return BLUE_MONO_DECK;
  if (args.policy?.startsWith('routine') && !args.deck) return RED_MONO_DECK;
  // 規定のデッキ（red / green など）は名前だけで選べる
  const named = args['deck-name'];
  if (named && Object.hasOwn(NAMED_DECKS, named)) return namedDeck(named);
  const pool = args.deck ? await loadDeckPool(args.deck) : generateDeckPool(Date.now() % 100000);
  const wanted = args['deck-name'];
  const deck = wanted ? pool.find(d => deckNameMatches(d.name, wanted)) : pool[Math.floor(Math.random() * pool.length)];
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

const MATCHING_MODES = ['freedom', 'standard', 'legacy', 'limited'] as const;
type MatchingMode = (typeof MATCHING_MODES)[number];
const isMatchingMode = (v: string): v is MatchingMode => MATCHING_MODES.some(m => m === v);

/** マッチングのキューに入り、成立したルームの ID を返す（--matching） */
function joinMatching(ws: WebSocket, mode: MatchingMode, player: { id: string; name: string; deck: DeckList }): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const onMessage = (ev: MessageEvent): void => {
      const msg: unknown = JSON.parse(String(ev.data));
      if (!isRecord(msg) || !isRecord(msg.payload)) return;
      const p = msg.payload;
      if (p.type === 'MatchingStartResponse' && p.requestId === requestId) {
        log(`[live] マッチングのキュー（${mode}）に入りました（${String(p.position)} 番目）。相手を待っています`);
      } else if (p.type === 'MatchingStatus') {
        if (isRecord(p.queues)) log(`[live] キューの人数 ${JSON.stringify(p.queues)}、対戦中 ${String(p.activeGames)}`);
      } else if (p.type === 'MatchingSuccess' && typeof p.roomId === 'string') {
        ws.removeEventListener('message', onMessage);
        log(`[live] マッチングが成立しました: 相手 ${String(p.opponentName)}、ルーム ${p.roomId}`);
        resolve(p.roomId);
      } else if (p.type === 'Error') {
        ws.removeEventListener('message', onMessage);
        reject(new Error(`マッチングに入れませんでした: ${String(p.message)} ${p.details ? JSON.stringify(p.details) : ''}`));
      }
    };
    ws.addEventListener('message', onMessage);
    ws.send(
      JSON.stringify({
        action: { handler: 'server', type: 'matching-start' },
        payload: {
          type: 'MatchingStartRequest',
          requestId,
          mode,
          player: { id: player.id, name: player.name, deck: { cards: player.deck.cards, jokers: player.deck.jokers } },
        },
      })
    );
  });
}

// ---- キューのロック（--queue-lock） ----

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return isRecord(e) && e.code === 'EPERM';
  }
};

/** ロックの持ち主の PID（読めなければ undefined） */
function lockOwner(path: string): number | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isRecord(v) && typeof v.pid === 'number' ? v.pid : undefined;
  } catch {
    return undefined;
  }
}

/** ロックを取れるまで待つ。持ち主が居なくなったロックは消して取り直す */
async function acquireQueueLock(path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  let announced = false;
  for (;;) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, since: Date.now() }), { flag: 'wx' });
      return;
    } catch (e) {
      if (!isRecord(e) || e.code !== 'EEXIST') throw e;
    }
    const owner = lockOwner(path);
    if (owner === undefined || !isAlive(owner)) {
      log(`[live] 持ち主の居ないキューのロックを消します（PID ${String(owner)}）`);
      try {
        unlinkSync(path);
      } catch {
        // 他の AI が先に消した
      }
      continue;
    }
    if (!announced) {
      log(`[live] 同じ ID の別の AI（PID ${owner}）がキューで待っているので、その試合が決まるまで待ちます`);
      announced = true;
    }
    await sleep(1000);
  }
}

/** 自分が持っているロックだけを放す */
function releaseQueueLock(path: string): void {
  if (lockOwner(path) !== process.pid) return;
  try {
    unlinkSync(path);
  } catch {
    // 既に無い
  }
}

async function main(): Promise<void> {
  const logFile = args['log-file'] ?? (isGeneric || isChinju || deckRoutine() ? defaultLogFile() : undefined);
  if (logFile) {
    setLogFile(resolveFromCwd(logFile));
    log(`[live] ログ: ${resolveFromCwd(logFile)}`);
  }
  const deck = await pickDeck();
  const { agent, guard } = await makeAgent();
  const matching = args.matching;
  if (matching !== undefined && !isMatchingMode(matching)) throw new Error(`--matching は ${MATCHING_MODES.join(' / ')} のどれか`);
  if (matching !== undefined && !args.id) throw new Error('--matching には --id（登録済みアカウントのユーザー ID）が要ります');
  if (matching !== undefined && args.room) throw new Error('--matching と --room は同時に使えません');
  const playerId = args.id ?? `ml-${crypto.randomUUID().slice(0, 8)}`;
  const ws = await connect(args.server);
  log(`[live] ${args.server} に接続しました（seed ${ENV.seed}）`);

  const recordFile = args.record ? resolveFromCwd(args.record) : undefined;
  if (recordFile) mkdirSync(dirname(recordFile), { recursive: true });
  /** 記録に 1 行足す（記録が要らなければ何もしない） */
  const record = (entry: Record<string, unknown>): void => {
    if (recordFile) appendFileSync(recordFile, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
  };

  let roomId: string;
  if (matching !== undefined) {
    const lock = args['queue-lock'] ? resolveFromCwd(args['queue-lock']) : undefined;
    if (lock) {
      process.on('exit', () => releaseQueueLock(lock));
      await acquireQueueLock(lock);
    }
    try {
      roomId = await joinMatching(ws, matching, { id: playerId, name: args.name, deck });
    } finally {
      if (lock) releaseQueueLock(lock);
    }
  } else {
    roomId = args.room ?? (await openRoom(ws, `${args.name} の部屋`));
    if (!args.room) log(`[live] ルームを作りました: ${roomId}（ブラウザでこのルームに参加してください）`);
  }

  record({
    kind: 'meta',
    playerId,
    name: args.name,
    policy: args.policy,
    deck: { name: deck.name, cards: deck.cards, jokers: deck.jokers },
    matching: matching ?? null,
    roomId,
    server: args.server,
  });
  if (recordFile) log(`[live] 試合の記録: ${recordFile}`);

  const send = (msg: OutMessage): void => {
    record({ kind: 'out', msg });
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const player = new LivePlayer(
    {
      playerId,
      deck,
      thinkMs: Number(args['think-ms']),
      displayMs: Number(args['display-ms']),
      quietMs: Number(args['quiet-ms']),
      // COJ に行動数の制限は無い（ユーザー）
      maxActionsPerTurn: Infinity,
      maxMulligans: Number(args['max-mulligans']),
      opponentGraceMs: Number(args['opponent-grace']) * 1000,
      idleMs: Number(args['idle-timeout']) * 1000,
    },
    send,
    agent
  );
  ws.addEventListener('message', ev => {
    const msg: unknown = JSON.parse(String(ev.data));
    if (!isRecord(msg)) return;
    if (isRecord(msg.payload) && msg.payload.type !== 'MatchingStatus') record({ kind: 'in', msg });
    player.handle(msg.payload);
  });
  let ended = false;
  // マッチングが成立したのに試合が始まらない（両者そろった Sync が来ない）なら、あきらめる
  let started = false;
  ws.addEventListener('message', ev => {
    if (started) return;
    const msg: unknown = JSON.parse(String(ev.data));
    if (isRecord(msg) && isRecord(msg.payload) && msg.payload.type === 'Sync' && isRecord(msg.payload.body)) {
      const players = msg.payload.body.players;
      if (isRecord(players) && Object.keys(players).length >= 2) started = true;
    }
  });
  if (matching !== undefined) {
    const timeoutSec = Number(args['start-timeout']);
    realSetTimeout(() => {
      if (started || ended) return;
      log(`[live] マッチングから ${timeoutSec} 秒たっても試合が始まらないので、あきらめます`);
      record({ kind: 'result', winner: null, reason: 'start-timeout', won: false });
      ended = true;
      ws.close();
      process.exit(3);
    }, timeoutSec * 1000);
  }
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
  record({ kind: 'result', winner: result.winner ?? null, reason: result.reason, won: result.winner === playerId });
  const count = (c: Record<string, number>): string => BLUNDER_KINDS.filter(k => (c[k] ?? 0) > 0).map(k => `${k} ${c[k]}`).join('、') || 'なし';
  log(
    `[live] 判断 ${agent.tally.decisions}、悪手 ${count(agent.tally.blunders)}、疑い ${count(agent.tally.suspects)}` +
      (guard ? `、安全網が直した ${count(guard.stats.fixed)}` : '')
  );
  if (UNFINISHED_REASONS.has(result.reason)) {
    // 決着がつかないまま終わった（相手が居ない・打ち切られた）ので、演出を待たずに抜ける
    ws.close();
    process.exit(4);
  }
  // 決着の直後に抜けると、相手の画面では決着の演出の途中で AI が切断したことになる。しばらく接続を保ってから抜ける
  await sleep(SESSION_LINGER_MS);
  ws.close();
  process.exit(result.winner === playerId ? 0 : 2);
}

main().catch((e: unknown) => {
  log('[live] 失敗:', e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});

