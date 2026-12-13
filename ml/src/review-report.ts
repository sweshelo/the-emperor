/**
 * プレイへの評価・コメント（チャット欄の 👍/👎・返信）を、Claude に読ませる Markdown にまとめる。
 * ルーチン（ml/src/routine-*.ts）の改善や、悪手の傾向の分析に使う。
 *
 *   bun run src/review-report.ts <記録のファイル|ディレクトリ...> [--out ml/runs/review/report.md] [--all]
 *
 * 評価・コメントの付いた操作ごとに、その時点の盤面（操作したプレイヤーの視点。サーバの記録なので手札も分かる）・
 * 操作の内容・票・コメントのやり取りを並べる。--all で評価の付いていない試合も一覧に出す。
 */
import { ENV, log } from './env';
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import master from '@/game-data/catalog';
import { listRecords, readFeedback, readRecord, tallyVotes, type Feedback, type RecordLine } from './live-dataset';

void ENV;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

function cardName(c: unknown): string {
  if (!isRecord(c) || typeof c.catalogId !== 'string') return '（伏せ）';
  const name = master.get(c.catalogId)?.name ?? c.catalogId;
  const lv = num(c.lv);
  return lv && lv > 1 ? `${name} Lv${lv}` : name;
}

function unitLabel(u: unknown): string {
  if (!isRecord(u)) return '?';
  const bp = num(u.bp);
  const active = u.active === false ? '・行動済' : '';
  return `${cardName(u)}${bp !== undefined ? `（BP${bp}${active}）` : ''}`;
}

/** Sync の body から、viewer の視点の盤面を短く書く */
function board(body: unknown, viewer: string): string[] {
  if (!isRecord(body) || !isRecord(body.players)) return ['（盤面なし）'];
  const lines: string[] = [];
  const game = isRecord(body.game) ? body.game : {};
  lines.push(`ラウンド ${String(game.round ?? '?')} / ターン ${String(game.turn ?? '?')}（手番: ${game.turnPlayer === viewer ? '操作した側' : '相手'}）`);
  for (const [id, p] of Object.entries(body.players)) {
    if (!isRecord(p)) continue;
    const who = id === viewer ? '自分' : '相手';
    const life = isRecord(p.life) ? `${String(p.life.current)}/${String(p.life.max)}` : '?';
    const cp = isRecord(p.cp) ? `${String(p.cp.current)}/${String(p.cp.max)}` : '?';
    const gauge = isRecord(p.joker) ? num(p.joker.gauge) : undefined;
    lines.push(`- ${who}（${String(p.name ?? '')}）: ライフ ${life}、CP ${cp}${gauge !== undefined ? `、ジョーカー ${Math.round(gauge)}%` : ''}、山札 ${arr(p.deck).length}`);
    lines.push(`  - フィールド: ${arr(p.field).map(unitLabel).join(' / ') || 'なし'}`);
    const hand = arr(p.hand);
    lines.push(`  - 手札 ${hand.length}: ${id === viewer ? hand.map(cardName).join(' / ') || 'なし' : '（非公開）'}`);
    const trigger = arr(p.trigger);
    lines.push(`  - トリガーゾーン ${trigger.length}${id === viewer && trigger.length ? `: ${trigger.map(cardName).join(' / ')}` : ''}`);
  }
  return lines;
}

interface LogLine {
  seq: number;
  player: string;
  playerName: string;
  round: number;
  turn: number;
  text: string;
}

function report(file: string, lines: readonly RecordLine[], all: boolean): string | undefined {
  const feedback = readFeedback(lines);
  if (feedback.length === 0 && !all) return undefined;
  const match = lines.find(l => l.kind === 'match');
  const metas = lines.filter(l => l.kind === 'meta');
  const result = lines.find(l => l.kind === 'result');
  const names = new Map(metas.map(m => [m.player ?? '', String(m.raw.name ?? '')]));
  const out: string[] = [];
  out.push(`## ${file}`);
  out.push('');
  out.push(`- ルーム: ${String(match?.raw.roomId ?? '?')}（${String(match?.raw.mode ?? match?.raw.name ?? '')}）`);
  for (const m of metas) {
    const deck = isRecord(m.raw.deck) ? arr(m.raw.deck.cards) : [];
    const counts = new Map<string, number>();
    for (const id of deck) if (typeof id === 'string') counts.set(master.get(id)?.name ?? id, (counts.get(master.get(id)?.name ?? id) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n}×${c}`);
    out.push(`- ${String(m.raw.name)}: ${top.join('、')}`);
  }
  const winner = result ? result.raw.winner : undefined;
  out.push(`- 結果: ${typeof winner === 'string' ? `${names.get(winner) ?? winner} の勝ち` : result ? '引き分け' : '決着なし'}${result?.raw.reason ? `（${String(result.raw.reason)}）` : ''}`);
  out.push('');

  const logs = new Map<number, LogLine>();
  for (const l of lines) {
    const r = l.raw;
    const seq = num(r.seq);
    if (l.kind !== 'log' || seq === undefined) continue;
    logs.set(seq, {
      seq,
      player: String(r.player ?? ''),
      playerName: String(r.playerName ?? ''),
      round: num(r.round) ?? 0,
      turn: num(r.turn) ?? 0,
      // 分析用なので、伏せた文ではなく本人向けの文を使う
      text: String(r.privateText ?? r.text ?? ''),
    });
  }
  // 操作の直前に操作したプレイヤーが受け取った Sync（その時見えていた盤面）
  const lastSync = new Map<string, unknown>();
  const boardAt = new Map<number, unknown>();
  for (const l of lines) {
    if (l.kind === 'in' && l.player && isRecord(l.msg) && isRecord(l.msg.payload) && l.msg.payload.type === 'Sync') {
      lastSync.set(l.player, l.msg.payload.body);
    } else if (l.kind === 'out' && l.player && typeof l.raw.seq === 'number') {
      boardAt.set(l.raw.seq, lastSync.get(l.player));
    }
  }

  const tally = tallyVotes(feedback);
  const bySeq = new Map<number | null, Feedback[]>();
  for (const f of feedback) bySeq.set(f.seq, [...(bySeq.get(f.seq) ?? []), f]);
  const seqs = [...bySeq.keys()].filter((s): s is number => s !== null).sort((a, b) => a - b);
  const byId = new Map(feedback.map(f => [f.id, f]));
  const thread = (fs: readonly Feedback[]): string[] =>
    fs
      .filter(f => f.comment)
      .map(f => {
        const parent = f.replyTo ? byId.get(f.replyTo) : undefined;
        return `  - ${f.authorName}${parent ? `（${parent.authorName} への返信）` : ''}: ${f.comment ?? ''}`;
      });

  for (const seq of seqs) {
    const e = logs.get(seq);
    const v = tally.get(seq) ?? { up: 0, down: 0 };
    const verdict = v.down > v.up ? '悪手' : v.up > v.down ? '善手' : '評価が割れている／票なし';
    out.push(`### #${seq} ${e ? `R${e.round}-T${e.turn} ${e.playerName}: ${e.text}` : '（行動ログなし）'}`);
    out.push('');
    out.push(`- 評価: 👍 ${v.up} / 👎 ${v.down} → **${verdict}**`);
    const voters = (bySeq.get(seq) ?? []).filter(f => f.vote !== undefined).map(f => `${f.authorName}=${f.vote ?? '取消'}`);
    if (voters.length) out.push(`- 票の内訳（時刻順）: ${voters.join('、')}`);
    const t = thread(bySeq.get(seq) ?? []);
    if (t.length) {
      out.push('- コメント:');
      out.push(...t);
    }
    if (e) {
      out.push('- 操作した時点の盤面（操作した側の視点）:');
      out.push(...board(boardAt.get(seq), e.player).map(s => `  ${s}`));
      // 前後の流れ
      const around = [seq - 3, seq - 2, seq - 1, seq + 1, seq + 2].map(s => logs.get(s)).filter((x): x is LogLine => !!x);
      if (around.length) {
        out.push('- 前後の操作:');
        for (const a of around) out.push(`  - #${a.seq} R${a.round}-T${a.turn} ${a.playerName}: ${a.text}`);
      }
    }
    out.push('');
  }
  const chat = thread(bySeq.get(null) ?? []);
  if (chat.length) {
    out.push('### 雑談');
    out.push(...chat);
    out.push('');
  }
  return out.join('\n');
}

function main(): void {
  const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, all: { type: 'boolean', default: false } },
  });
  const files = listRecords(positionals);
  const parts: string[] = [
    '# プレイの振り返り（👍/👎・コメント）',
    '',
    '対戦サーバのチャット欄で付けられた評価をまとめたもの。悪手と評価された操作は、人の手なら模倣学習から外し、AI の手なら PPO で罰する。',
    'ルーチンの改善では、悪手の理由（コメント）と盤面から、どの判断の条件が足りないかを読む。',
    '',
  ];
  let n = 0;
  for (const f of files) {
    try {
      const r = report(f, readRecord(f), args.all ?? false);
      if (r) {
        parts.push(r);
        n++;
      }
    } catch (e) {
      log(`[review-report] ${f} を読めませんでした:`, e instanceof Error ? e.message : String(e));
    }
  }
  const text = parts.join('\n');
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, text, 'utf-8');
    log(`[review-report] 試合 ${n} 件を ${args.out} に書きました`);
  } else {
    process.stdout.write(text + '\n');
  }
}

main();
// 標準出力を書き切ってから、エンジンのタイマーが残っていてもプロセスを終える
await new Promise<void>(resolve => process.stdout.write('', () => resolve()));
process.exit(0);
