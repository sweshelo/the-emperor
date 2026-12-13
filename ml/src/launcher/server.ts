/**
 * AI 対戦ランチャー。協力者 PC の Docker（compose の launcher）で動かす、ブラウザから使う受付ページ。
 *
 *   bun run ml/src/launcher/server.ts      # http://localhost:8080
 *
 * - 相手（学習済みモデル＋デッキ、または規定のデッキのルーチン）を選んで「部屋を作る」と、ml/scripts/play.sh で
 *   AI が対戦サーバにルームを作って待つ。ブラウザ版（WEB_URL）のそのルームへのリンクを出す
 * - 学習（trainer）の進み具合を、出力先の metrics.jsonl から読んで表示する（読むだけ）
 *
 * 環境変数:
 *   LAUNCHER_PORT=8080
 *   WEB_URL=http://localhost:3000       ブラウザ版の URL（協力者のブラウザから見た URL）
 *   GAME_SERVER_URL=ws://server:5000    対戦サーバ（AI から見た URL。play.sh → live/main.ts が読む）
 *   MODE / OUT                          学習の設定（config/train.env と同じもの。進み具合の表示に使う）
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deckSet } from '../deck-registry';
import { isGameLine, listCheckpoints, parseRoomId, summarizeMetrics, trainingOut, type TrainingSummary } from './core';

const ML_DIR = join(import.meta.dir, '..', '..');
const ROOT = join(ML_DIR, '..');
const RUNS_DIR = join(ML_DIR, 'runs');
const PORT = Number(process.env.LAUNCHER_PORT ?? 8080);
const WEB_URL = (process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '');
/** 学習の出力がこれより長く更新されなければ「止まっている」とみなす */
const STALE_MS = 20 * 60 * 1000;
const LOG_LINES = 40;

// ---- 相手の候補 ----

interface DeckOption {
  key: string;
  name: string;
}
interface RoutineOption {
  policy: string;
  label: string;
}

function deckOptions(): DeckOption[] {
  return deckSet('named').map(e => ({ key: e.key, name: e.name }));
}

function routineOptions(): RoutineOption[] {
  const out: RoutineOption[] = [];
  for (const e of deckSet('named')) {
    if (e.routine && !out.some(o => o.policy === e.routine)) out.push({ policy: e.routine, label: `${e.name}（ルーチン）` });
  }
  return out;
}

// ---- 試合（AI のプロセス） ----

type MatchStatus = 'starting' | 'waiting' | 'playing' | 'finished' | 'failed' | 'stopped';
interface Match {
  label: string;
  status: MatchStatus;
  roomId?: string;
  startedAt: number;
  log: string[];
  proc?: ChildProcess;
}
let match: Match | undefined;

function stopMatch(): void {
  const proc = match?.proc;
  if (match && proc?.pid !== undefined && proc.exitCode === null) {
    match.status = 'stopped';
    try {
      // play.sh → python → bun と子を持つので、プロセスグループごと止める
      process.kill(-proc.pid, 'SIGTERM');
    } catch {
      proc.kill('SIGTERM');
    }
  }
}

function startMatch(label: string, args: string[], env: Record<string, string>): void {
  stopMatch();
  const current: Match = { label, status: 'starting', startedAt: Date.now(), log: [] };
  match = current;
  const proc = spawn('bash', ['ml/scripts/play.sh', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  current.proc = proc;
  const onData = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      current.log.push(line);
      if (current.log.length > LOG_LINES) current.log.shift();
      const id = parseRoomId(line);
      if (id && current.status === 'starting') {
        current.roomId = id;
        current.status = 'waiting';
      } else if (current.status === 'waiting' && isGameLine(line)) {
        current.status = 'playing';
      }
    }
  };
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);
  proc.on('exit', code => {
    if (current.status === 'stopped') return;
    current.status = code === 0 ? 'finished' : 'failed';
  });
}

interface StartRequest {
  kind: 'model' | 'routine';
  ckpt?: string;
  deck?: string;
  policy?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function parseStart(body: unknown): StartRequest | undefined {
  if (!isRecord(body)) return undefined;
  if (body.kind === 'model') return { kind: 'model', ckpt: str(body.ckpt), deck: str(body.deck) };
  if (body.kind === 'routine') return { kind: 'routine', policy: str(body.policy) };
  return undefined;
}

/** 選択肢にあるものだけを受け付ける（引数はシェルを通さないが、任意のファイルは読ませない） */
function handleStart(req: StartRequest): string | undefined {
  if (req.kind === 'model') {
    const ckpt = listCheckpoints(RUNS_DIR).find(c => c.rel === req.ckpt);
    if (!ckpt) return 'モデルが見つかりません';
    const deck = deckOptions().find(d => d.key === req.deck);
    if (!deck) return 'デッキが見つかりません';
    startMatch(`モデル ${ckpt.rel}（${deck.name}）`, ['model'], {
      CKPT: join('ml', 'runs', ckpt.rel),
      DECK: deck.key,
      NAME: 'AI',
    });
    return undefined;
  }
  const routine = routineOptions().find(r => r.policy === req.policy);
  if (!routine) return 'ルーチンが見つかりません';
  startMatch(routine.label, [routine.policy], { NAME: 'ルーチン' });
  return undefined;
}

// ---- 学習の様子 ----

type TrainingState = 'none' | 'running' | 'idle' | 'done';
interface TrainingView extends TrainingSummary {
  out: string;
  mode: string;
  state: TrainingState;
  updatedAt?: number;
}

const mtime = (path: string): number => (existsSync(path) ? statSync(path).mtimeMs : 0);

async function trainingView(): Promise<TrainingView> {
  const out = trainingOut(process.env);
  const dir = join(ML_DIR, out);
  const metrics = join(dir, 'metrics.jsonl');
  const mode = process.env.MODE ?? 'ppo';
  const updatedAt = Math.max(mtime(metrics), mtime(join(dir, 'console.log')));
  if (!updatedAt) return { out, mode, state: 'none', evals: [] };
  // 長い学習でも重くならないよう、末尾だけ読む（先頭の欠けた行は summarizeMetrics が読み飛ばす）
  const text = existsSync(metrics) ? await Bun.file(metrics).slice(-512 * 1024).text() : '';
  const state: TrainingState = existsSync(join(dir, '.done'))
    ? 'done'
    : Date.now() - updatedAt < STALE_MS
      ? 'running'
      : 'idle';
  return { out, mode, state, updatedAt, ...summarizeMetrics(text) };
}

// ---- HTTP ----

async function state(): Promise<unknown> {
  return {
    webUrl: WEB_URL,
    models: listCheckpoints(RUNS_DIR),
    decks: deckOptions(),
    routines: routineOptions(),
    match: match && {
      label: match.label,
      status: match.status,
      roomId: match.roomId,
      startedAt: match.startedAt,
      log: match.log,
    },
    training: await trainingView(),
  };
}

const server = Bun.serve({
  port: PORT,
  routes: {
    '/': () => new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    '/api/state': async () => Response.json(await state()),
    '/api/start': {
      POST: async req => {
        const body: unknown = await req.json().catch(() => undefined);
        const parsed = parseStart(body);
        const error = parsed ? handleStart(parsed) : '要求の形が正しくありません';
        return error ? Response.json({ error }, { status: 400 }) : Response.json({ ok: true });
      },
    },
    '/api/stop': {
      POST: () => {
        stopMatch();
        return Response.json({ ok: true });
      },
    },
  },
});
console.log(`[launcher] http://localhost:${server.port} で待っています（ブラウザ版 ${WEB_URL}）`);

const shutdown = (): void => {
  stopMatch();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

const PAGE = /* html */ `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>COJ AI 対戦ランチャー</title>
<style>
  :root { color-scheme: light dark; --accent: #c0392b; --muted: #888; --line: #8884; }
  body { font-family: system-ui, "Hiragino Sans", "Yu Gothic UI", sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; }
  h1 { font-size: 1.4rem; margin-bottom: .2rem; }
  h2 { font-size: 1.1rem; border-bottom: 1px solid var(--line); padding-bottom: .3rem; margin-top: 2rem; }
  .muted { color: var(--muted); font-size: .9rem; }
  label.opt { display: block; padding: .5rem .7rem; border: 1px solid var(--line); border-radius: 8px; margin: .4rem 0; cursor: pointer; }
  label.opt:has(input:checked) { border-color: var(--accent); }
  select, button { font-size: 1rem; padding: .4rem .8rem; border-radius: 6px; }
  button.primary { background: var(--accent); color: #fff; border: none; padding: .6rem 1.4rem; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .box { border: 1px solid var(--line); border-radius: 8px; padding: .8rem 1rem; margin-top: 1rem; }
  .big { font-size: 1.2rem; font-weight: bold; }
  a.go { display: inline-block; margin-top: .4rem; background: var(--accent); color: #fff; padding: .5rem 1.2rem; border-radius: 6px; text-decoration: none; font-weight: bold; }
  table { border-collapse: collapse; width: 100%; } td, th { padding: .2rem .5rem; border-bottom: 1px solid var(--line); text-align: left; }
  details pre { font-size: .75rem; white-space: pre-wrap; max-height: 16rem; overflow: auto; }
</style>
</head>
<body>
<h1>COJ AI 対戦ランチャー</h1>
<div class="muted">ブラウザ版: <a id="web" target="_blank"></a>（デッキはブラウザ版の「デッキ構築」で作って、メインデッキにしてください）</div>

<h2>AI と対戦する</h2>
<div id="options"></div>
<div style="margin-top:1rem"><button class="primary" id="start">部屋を作る</button> <button id="stop">AI を止める</button></div>
<div class="box" id="match" hidden></div>

<h2>学習の様子</h2>
<div class="box" id="training"></div>

<script>
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
const fmtTime = ms => new Date(ms).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
let rendered = '';

function renderOptions(s) {
  const key = JSON.stringify([s.models.map(m => m.rel), s.decks, s.routines]);
  if (key === rendered) return;
  rendered = key;
  const prev = document.querySelector('input[name=opp]:checked')?.value;
  const box = $('options'); box.replaceChildren();
  const deckSel = el('select', { id: 'deck' }, ...s.decks.map(d => el('option', { value: d.key, textContent: d.name })));
  if (s.models.length) {
    box.append(el('div', { className: 'muted', textContent: '学習したモデル（新しい順）' }));
    s.models.forEach((m, i) => box.append(el('label', { className: 'opt' },
      el('input', { type: 'radio', name: 'opp', value: 'model:' + m.rel, checked: prev ? prev === 'model:' + m.rel : i === 0 }),
      ' ' + m.rel + ' ', el('span', { className: 'muted', textContent: '（' + fmtTime(m.mtime) + ' 更新）' }))));
    box.append(el('div', {}, 'モデルが使うデッキ: ', deckSel));
  } else {
    box.append(el('div', { className: 'muted', textContent: 'まだ学習したモデルがありません。ルーチンと対戦できます。' }));
  }
  box.append(el('div', { className: 'muted', style: 'margin-top:1rem', textContent: '決まった回し方で戦う AI（ルーチン）' }));
  s.routines.forEach((r, i) => box.append(el('label', { className: 'opt' },
    el('input', { type: 'radio', name: 'opp', value: 'routine:' + r.policy, checked: prev ? prev === 'routine:' + r.policy : !s.models.length && i === 0 }),
    ' ' + r.label)));
}

const STATUS = {
  starting: 'AI が部屋を作っています…',
  waiting: '部屋ができました。下のボタンから入ってください',
  playing: '対戦中',
  finished: '試合が終わりました。もう一度遊ぶときは「部屋を作る」を押してください',
  failed: 'AI が止まりました（エラー）。下のログを開発者に送ってください',
  stopped: 'AI を止めました',
};

function renderMatch(s) {
  const box = $('match');
  if (!s.match) { box.hidden = true; return; }
  box.hidden = false;
  const m = s.match;
  const parts = [el('div', { className: 'big', textContent: STATUS[m.status] ?? m.status }), el('div', { className: 'muted', textContent: '相手: ' + m.label })];
  if (m.roomId && (m.status === 'waiting' || m.status === 'playing')) {
    parts.push(el('a', { className: 'go', href: s.webUrl + '/room/' + encodeURIComponent(m.roomId), target: '_blank', textContent: (m.status === 'waiting' ? '対戦を始める' : '対戦画面に戻る') + '（部屋 ' + m.roomId + '）' }));
  }
  parts.push(el('details', {}, el('summary', { className: 'muted', textContent: 'ログ' }), el('pre', { textContent: m.log.join('\\n') })));
  box.replaceChildren(...parts);
}

const TRAIN_STATE = { none: 'まだ学習していません', running: '学習中', idle: '止まっています', done: '終わりました（次の指示を待っています）' };

function renderTraining(t) {
  const box = $('training');
  const parts = [el('div', { className: 'big', textContent: TRAIN_STATE[t.state] })];
  if (t.state !== 'none') {
    const step = t.mode === 'bc' ? '回' : '反復';
    parts.push(el('div', { textContent: '出力先 ' + t.out + ' ／ ' + (t.step ?? '-') + ' ' + step + ' ／ ' + (t.totalGames ?? '-') + ' 試合' }));
    if (t.updatedAt) parts.push(el('div', { className: 'muted', textContent: '最終更新 ' + fmtTime(t.updatedAt) }));
    if (t.evals.length) {
      parts.push(el('div', { style: 'margin-top:.6rem', textContent: '直近の評価（' + t.evalStep + ' ' + step + '目）' }));
      parts.push(el('table', {}, el('tr', {}, el('th', { textContent: '相手:モデルのデッキ' }), el('th', { textContent: '勝率' }), el('th', { textContent: '試合' })),
        ...t.evals.map(e => el('tr', {}, el('td', { textContent: e.opponent }), el('td', { textContent: (e.winRate * 100).toFixed(1) + '%' }), el('td', { textContent: e.games })))));
    }
  }
  box.replaceChildren(...parts);
}

async function refresh() {
  try {
    const s = await (await fetch('/api/state')).json();
    $('web').href = s.webUrl; $('web').textContent = s.webUrl;
    renderOptions(s); renderMatch(s); renderTraining(s.training);
    $('stop').disabled = !(s.match && ['starting', 'waiting', 'playing'].includes(s.match.status));
  } catch (e) { /* 再起動中など。次の更新で戻る */ }
}

$('start').onclick = async () => {
  const v = document.querySelector('input[name=opp]:checked')?.value;
  if (!v) return alert('相手を選んでください');
  const i = v.indexOf(':'); const kind = v.slice(0, i); const id = v.slice(i + 1);
  const body = kind === 'model' ? { kind, ckpt: id, deck: $('deck').value } : { kind, policy: id };
  $('start').disabled = true;
  const res = await fetch('/api/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  $('start').disabled = false;
  if (!res.ok) alert((await res.json()).error ?? '始められませんでした');
  refresh();
};
$('stop').onclick = async () => { await fetch('/api/stop', { method: 'POST' }); refresh(); };

refresh();
setInterval(refresh, 3000);
</script>
</body>
</html>
`;
