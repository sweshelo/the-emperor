/**
 * 1試合をヘッドレスで最後まで進めるゲームドライバ。
 *
 * エンジンからの入力要求（prompt / ブロック / インターセプト / マリガン）と、
 * メインフェイズの行動選択を、すべて Agent.decide() にルーティングする。
 */
import { Player } from '@/package/core/class/Player';
import { Card } from '@/package/core/class/card';
import type { Core } from '@/package/core/index';
import { HeadlessRoom, type GameResult, type PromptRequest } from './room';
import { enumerateMainActions } from './actions';
import {
  ObservationBuilder,
  type CandidateSpec,
  type DecisionContext,
  type Observation,
  type PromptContext,
} from './encode';
import { MAX_MULLIGANS, type Agent } from './agents';
import { activeStacks, installStackTracker } from './stack-tracker';
import { Knowledge } from './knowledge';
import { deckProblems, type DeckList } from './decks';
import { findCard } from './cards';
import { potentialFeatures } from './potential';

export interface Step {
  obs: Observation;
  a: number;
  logp: number;
  v: number;
}

export interface GameRecord {
  /** 勝者の席番号（0/1）。引き分け・異常終了は null */
  winner: number | null;
  reason: string;
  turns: number;
  actions: number;
  decisions: number;
  /** 席ごとの学習用軌跡（record=true のエージェントのみ） */
  steps: [Step[], Step[]];
  error?: string;
  decks: [string, string];
  firstPlayer: number;
  /** エンジンの乱数のシード。同じデッキ・同じ判断ならこのシードで同じ試合になる */
  seed?: string;
}

/** Math.random（ML_SEED でシード済み）から試合のシードを作る */
export function drawGameSeed(): string {
  return Math.floor(Math.random() * 2 ** 52).toString(36);
}

/**
 * 学習（自己対戦）での 1 ターンの行動数の上限。1 ターンの持ち時間 60 秒・1 行動 0.1 秒とみなして 600（ユーザー）
 */
export const LEARNING_MAX_ACTIONS_PER_TURN = 600;

export interface GameOptions {
  /** 意思決定要求に付与される試合ID */
  gameId?: string;
  /**
   * 1 ターンのメインフェイズの行動数の上限。COJ に行動数の制限は無いので、既定は無制限（ユーザー）。
   * 学習で方策が同じ行動を繰り返して止まるのを防ぐ時だけ、LEARNING_MAX_ACTIONS_PER_TURN を渡す
   */
  maxActionsPerTurn?: number;
  /** 試合全体の行動数の上限。既定は無制限 */
  maxTotalActions?: number;
  /**
   * マリガンの引き直しの上限。COJ では制限時間内なら何度でも引き直せるので、AI には事実上の制限を設けない。
   * 方策が引き直しを選び続けて試合が始まらない事態だけを防ぐ値（既定 MAX_MULLIGANS）
   */
  maxMulligans?: number;
  /** 進行が無い状態がこの時間続いたら打ち切る（ミリ秒、実時間） */
  stallTimeoutMs?: number;
  /** 試合に使う Room（テストで Sync を捕捉する場合など）。未指定なら新しい HeadlessRoom */
  room?: HeadlessRoom;
  /**
   * エンジンの乱数のシード（山札・先攻・効果の乱数・カードの ID）。room を渡したときは使わない。
   * 未指定なら Math.random（プロセスのシード ML_SEED で決まる）から作る。試合の記録に残る
   */
  seed?: string;
  /** 先攻の席（0/1）。未指定ならエンジンの乱数で決める（書き起こしの再現など、先後が決まっている試合に使う） */
  firstPlayer?: 0 | 1;
  /**
   * room の盤面（sandbox の restore で作ったもの）から続きを打つ。プレイヤーの作成と core.start を飛ばし、
   * 手番のプレイヤーのメインの判断から始める。効果の解決待ちが無い盤面（メインの判断の直前）に使う。resumeGame から使う
   */
  resume?: boolean;
  /** このターンに達したら、勝敗をつけずに打ち切る（reason は 'horizon'）。読みの打ち切り試合を短くする */
  stopAtTurn?: number;
  /** 次のターンの開始処理後、最初のメイン判断の前に盤面を観測する。 */
  onTurnChange?: (core: Core) => void;
  /**
   * false なら、観測（obs）はエージェントが読んだときにだけ作る。観測を使わないルーチンどうしの
   * 打ち切り試合（読み）で、判断ごとの観測づくりの手間を省く。既定 true（判断ごとに先に作る）
   */
  observe?: boolean;
}

installStackTracker();

const WITH_POTENTIAL_FEATURES = process.env.ML_POTENTIAL_FEATURES === '1';

/**
 * prompt を出した効果の文脈を復元する。
 * System.prompt の promptId は `${stack.id}_${Date.now()}` なので、末尾を外してスタックを探す。
 * 見つからない場合（ブロック選択など）は、いま解決中の一番内側のスタックで代用する。
 */
function promptContext(core: Core, promptId: string): PromptContext {
  const stacks = activeStacks(core);
  const cut = promptId.lastIndexOf('_');
  const stackId = cut > 0 ? promptId.slice(0, cut) : '';
  const stack = stacks.find(st => st.id === stackId) ?? stacks[stacks.length - 1];
  if (!stack) return {};
  const source = stack.processing ?? (stack.source instanceof Card ? stack.source : undefined);
  return { source, event: stack.type };
}

export async function runGame(
  decks: [DeckList, DeckList],
  agents: [Agent, Agent],
  opts: GameOptions = {}
): Promise<GameRecord> {
  try {
    // 学習を歪めるデッキ（未実装カード・枚数不足）では試合を始めない
    for (const d of decks) {
      const problems = deckProblems(d);
      if (problems.length) throw new Error(`invalid deck ${d.name}: ${problems.slice(0, 3).join(' / ')}`);
    }
    return await runGameUnsafe(decks, agents, opts);
  } catch (e) {
    // 盤面初期化の失敗など、試合の外側で起きた例外も異常終了の試合として返す
    return {
      winner: null,
      reason: 'error',
      turns: 0,
      actions: 0,
      decisions: 0,
      steps: [[], []],
      error: `setup: ${String(e)}`,
      decks: [decks[0].name, decks[1].name],
      firstPlayer: 0,
    };
  }
}

/**
 * restore で作った盤面から、試合の続きを最後まで打つ（読みの打ち切り試合に使う）。
 * 席 0 は p0、席 1 は p1。盤面はメインの判断の直前（効果の解決待ちが無い）であること
 */
export async function resumeGame(
  room: HeadlessRoom,
  agents: [Agent, Agent],
  opts: Omit<GameOptions, 'room' | 'resume' | 'seed' | 'firstPlayer'> = {}
): Promise<GameRecord> {
  const names = room.core.players.map(p => p.name);
  const deck = (i: number): DeckList => ({ name: names[i] ?? `p${i}`, cards: [], jokers: [] });
  return runGameUnsafe([deck(0), deck(1)], agents, { ...opts, room, resume: true });
}

async function runGameUnsafe(
  decks: [DeckList, DeckList],
  agents: [Agent, Agent],
  opts: GameOptions
): Promise<GameRecord> {
  const maxActionsPerTurn = opts.maxActionsPerTurn ?? Infinity;
  const maxTotalActions = opts.maxTotalActions ?? Infinity;
  const maxMulligans = opts.maxMulligans ?? MAX_MULLIGANS;
  const stallTimeoutMs = opts.stallTimeoutMs ?? 20000;
  const gameId = opts.gameId ?? crypto.randomUUID();

  const room = opts.room ?? new HeadlessRoom('ml', { seed: opts.seed ?? drawGameSeed() });
  const core = room.core;
  if (!opts.resume) {
    const players = [
      new Player({ id: 'p0', name: decks[0].name, deck: { cards: decks[0].cards, jokers: decks[0].jokers } }, core),
      new Player({ id: 'p1', name: decks[1].name, deck: { cards: decks[1].cards, jokers: decks[1].jokers } }, core),
    ];
    core.players.push(...players);
    core.firstPlayerIndex = opts.firstPlayer ?? core.rng.int(2);
  }

  const steps: [Step[], Step[]] = [[], []];
  const knowledge = new Knowledge();
  const seatOf = (playerId: string): 0 | 1 => (playerId === 'p0' ? 0 : 1);
  let result: GameResult | undefined;
  let failure: string | undefined;
  let decisions = 0;
  let pending = 0;
  let progress = 0;

  let failGame: (reason: string) => void = () => {};
  const failed = new Promise<void>(resolve => {
    failGame = (reason: string) => {
      failure ??= reason;
      resolve();
    };
  });

  /** 1回の意思決定。候補が1つなら問い合わせずに即決する */
  const decide = async (
    playerId: string,
    ctx: DecisionContext,
    specs: CandidateSpec[],
    prompt: PromptContext = {}
  ): Promise<number> => {
    progress++;
    if (specs.length <= 1) return 0;
    const player = core.players.find(p => p.id === playerId);
    if (!player) throw new Error(`unknown player ${playerId}`);
    const seat = seatOf(playerId);
    const agent = agents[seat];
    knowledge.observePublic(core);
    let builder: ObservationBuilder | undefined;
    const getBuilder = (): ObservationBuilder => (builder ??= new ObservationBuilder(core, player, knowledge));
    let built: Observation | undefined;
    const buildObs = (): Observation => {
      if (built) return built;
      const o = getBuilder().build(ctx, specs, prompt);
      if (WITH_POTENTIAL_FEATURES) o.pf = potentialFeatures(core, playerId);
      built = o;
      return o;
    };
    if (opts.observe !== false) buildObs();
    // 補助課題の正解ラベル（観測とは別に渡す。判断の入力には使わない）
    const aux = agent.wantsAux ? getBuilder().auxTargets() : undefined;
    pending++;
    try {
      const res = await agent.decide({
        gameId,
        playerId,
        ctx,
        get obs() {
          return buildObs();
        },
        aux,
        n: specs.length,
        kinds: specs.map(s => s.kind),
        specs,
        core,
        prompt,
        knowledge,
      });
      decisions++;
      const index = Math.min(Math.max(res.index, 0), specs.length - 1);
      if (agent.record) steps[seat].push({ obs: buildObs(), a: index, logp: res.logp ?? 0, v: res.value ?? 0 });
      return index;
    } finally {
      pending--;
      progress++;
    }
  };

  const answerPrompt = async (req: PromptRequest): Promise<string[]> => {
    const { choices, playerId } = req;
    // 選択肢として提示されたカードは、提示されたプレイヤーに正体が判明する（手札公開効果など）
    if (choices.type !== 'option') {
      const shown = choices.items.flatMap(it => {
        const c = findCard(core, it.id);
        return c ? [c] : [];
      });
      knowledge.reveal(playerId, shown);
    }
    // ブロック選択はスタック外で行われるため、いま宣言中のアタッカーを効果元として渡す
    const prompt: PromptContext =
      choices.type === 'block' && attacker
        ? { source: attacker, event: 'attack' }
        : { ...promptContext(core, req.promptId), title: choices.title };
    switch (choices.type) {
      case 'option': {
        const specs: CandidateSpec[] = choices.items.map((_, i) => ({ kind: 'pick', optionIndex: i }));
        const i = await decide(playerId, 'option', specs, prompt);
        const item = choices.items[i];
        return item ? [item.id] : [];
      }
      case 'unit':
      case 'block':
      case 'intercept': {
        const items = choices.items.map(it => ({ id: it.id, card: findCard(core, it.id) }));
        const cancelable = choices.type === 'intercept' || choices.isCancelable === true;
        const specs: CandidateSpec[] = items.map(it => ({ kind: 'pick', card: it.card }));
        if (cancelable || specs.length === 0) specs.push({ kind: 'pass' });
        const i = await decide(playerId, choices.type, specs, prompt);
        const item = items[i];
        return item ? [item.id] : [];
      }
      case 'card': {
        // 複数枚選択は1枚ずつの自己回帰的な選択に分解する
        const remaining = choices.items.map(it => ({ id: it.id, card: findCard(core, it.id) }));
        const chosen: string[] = [];
        const need = Math.min(choices.count, remaining.length);
        while (chosen.length < need) {
          const specs: CandidateSpec[] = remaining.map(it => ({ kind: 'pick', card: it.card }));
          if (choices.isCancelable === true && chosen.length === 0) specs.push({ kind: 'pass' });
          const i = await decide(playerId, 'card', specs, prompt);
          const [item] = remaining.splice(i, 1);
          if (!item) break;
          chosen.push(item.id);
        }
        return chosen;
      }
    }
  };

  /** 宣言中のアタッカー（ブロック選択の文脈に使う） */
  let attacker: Card | undefined;
  const mulliganCount = new Map<string, number>();
  room.hooks = {
    onPrompt: req => {
      answerPrompt(req)
        .then(ids => core.handleEffectResponse(req.promptId, ids))
        .catch((e: unknown) => failGame(`prompt: ${String(e)}`));
    },
    onDisplay: promptId => {
      queueMicrotask(() => core.handleContinue(promptId));
    },
    onMulligan: playerId => {
      const count = mulliganCount.get(playerId) ?? 0;
      const specs: CandidateSpec[] = [{ kind: 'mulliganKeep' }];
      if (count < maxMulligans) specs.push({ kind: 'mulliganRetry' });
      decide(playerId, 'mulligan', specs)
        .then(i => {
          const retry = specs[i]?.kind === 'mulliganRetry';
          if (retry) mulliganCount.set(playerId, count + 1);
          const promptId = [...core.effectResponses.keys()].find(id =>
            id.startsWith(`${core.id}_mulligan_${playerId}_`)
          );
          if (!promptId) throw new Error('mulligan prompt not found');
          core.handleEffectResponse(promptId, [retry ? 'retry' : 'keep']);
        })
        .catch((e: unknown) => failGame(`mulligan: ${String(e)}`));
    },
    onComplete: r => {
      result ??= r;
    },
  };

  // 進行が止まった試合を打ち切るウォッチドッグ（setInterval は env.ts でパッチしていない）
  let lastProgress = progress;
  let lastChange = Date.now();
  const watchdog = setInterval(() => {
    if (progress !== lastProgress || pending > 0) {
      lastProgress = progress;
      lastChange = Date.now();
    } else if (Date.now() - lastChange > stallTimeoutMs) {
      failGame('stalled');
    }
  }, 1000);

  let actions = 0;
  let horizon = false;
  const mainLoop = async (): Promise<void> => {
    if (!opts.resume) await core.start();
    let lastTurn = core.turn;
    let actionsThisTurn = 0;
    let consecutiveErrors = 0;
    while (!result && !failure) {
      if (core.turn !== lastTurn) opts.onTurnChange?.(core);
      if (opts.stopAtTurn !== undefined && core.turn >= opts.stopAtTurn) {
        horizon = true;
        return;
      }
      if (actions >= maxTotalActions) {
        failGame('action limit');
        return;
      }
      if (core.turn !== lastTurn) {
        lastTurn = core.turn;
        actionsThisTurn = 0;
      }
      const player = core.getTurnPlayer();
      let candidates = enumerateMainActions(core, player, { discard: agents[seatOf(player.id)].wantsDiscard });
      if (actionsThisTurn >= maxActionsPerTurn) candidates = candidates.filter(c => c.spec.kind === 'turnEnd');
      const i = await decide(
        player.id,
        'main',
        candidates.map(c => c.spec)
      );
      const chosen = candidates[i];
      if (!chosen) throw new Error('no candidate');
      actions++;
      actionsThisTurn++;
      attacker = chosen.spec.kind === 'attack' ? chosen.spec.card : undefined;
      try {
        await core.handleMessage(chosen.message);
        consecutiveErrors = 0;
      } catch (e) {
        // エンジン側の検証で弾かれた手。続行するが、連続する場合は打ち切る
        consecutiveErrors++;
        if (consecutiveErrors > 5) throw e;
      } finally {
        attacker = undefined;
      }
    }
  };

  try {
    await Promise.race([mainLoop().catch((e: unknown) => failGame(`main: ${String(e)}`)), failed]);
  } finally {
    clearInterval(watchdog);
  }

  const winnerSeat = result?.winnerId ? seatOf(result.winnerId) : null;
  return {
    winner: failure ? null : winnerSeat,
    reason: failure ? 'error' : horizon ? 'horizon' : (result?.reason ?? 'unknown'),
    turns: core.turn,
    actions,
    decisions,
    steps,
    error: failure,
    decks: [decks[0].name, decks[1].name],
    firstPlayer: core.firstPlayerIndex,
    seed: core.seed,
  };
}
