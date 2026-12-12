/**
 * ソリティア（ワンターンキルアーク）の先攻 1 ターン目を、ビームサーチで解く。山札の並びは実際の試合のもの（見えている前提）。
 * 「この並びで勝ち筋があるか」と、その手順を探す道具（実戦の打ち方そのものではない：上限と手本を知るため）。
 *
 *   bun run ml/src/otk-beam.ts --games 10 --beam 30 --out runs/solitaire/beam.jsonl
 *
 * - マリガンと、メイン以外の選択（捨てるカード・インターセプトを使うか・シャーロッテの選択）は routine-otk の目安で決める
 * - メインの判断ごとに、守ること（otkForbidden）以外の全候補を 1 手ずつ打ち、次のメインの判断の盤面を保存する
 * - 盤面の点（otkProgress）の高い beam 個を残す。同じ盤面（カード名・レベル・CP・ライフ・ゲージ・紫ゲージ）はまとめる
 * - アブソリュート・アークで勝てたら、その手順を出して止める
 */
import { ENV, log, resolveFromCwd } from './env';
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { Player } from '@/package/core/class/Player';
import type { Card } from '@/package/core/class/card';
import { resumeGame, runGame } from './game';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { CandidateSpec } from './encode';
import { sameSpec } from './evaluator';
import { NAMED_DECKS } from './named-decks';
import { restore, snapshot, type Snapshot } from './sandbox';
import { daishoDone, OtkRoutineAgent, otkForbidden, otkProgress, parseOtkMulligan } from './routine-otk';

const { values: args } = parseArgs({
  options: {
    games: { type: 'string', default: '10' },
    deck: { type: 'string', default: 'otk-arc' },
    'seed-base': { type: 'string', default: '20261212' },
    shard: { type: 'string', default: '0/1' },
    beam: { type: 'string', default: '30' },
    depth: { type: 'string', default: '400' },
    'max-prompts': { type: 'string', default: '4' },
    // 子の盤面が幅のこの倍数を超えたら途中で間引く（0 で間引かない）
    'prune-at': { type: 'string', default: '3' },
    // 盤面を戻すときのエンジンの乱数（山札の再構築・ランダムな効果）を変える。同じシャッフルで別の引きを探す
    salt: { type: 'string', default: '0' },
    // マリガンで残す手札の条件（routine-otk.ts の OtkMulligan）
    mulligan: { type: 'string', default: 'base' },
    out: { type: 'string' },
  },
});

interface State {
  sig: string;
  /** 残す盤面を分ける組（代償を使い終えたか・ゲージ 20% 刻み）。点の高い行き止まりで枠が埋まらないよう、組ごとに枠を分ける */
  bucket: string;
  snap: Snapshot;
  specs: CandidateSpec[];
  score: number;
  path: string[];
}

const nm = (c: Card | undefined): string => (c ? `${c.catalog.name}${c.lv > 1 ? `Lv${c.lv}` : ''}` : '');
const describe = (s: CandidateSpec | undefined): string =>
  s
    ? `${s.kind}${s.card ? ` ${nm(s.card)}` : ''}${s.card2 ? `←${nm(s.card2)}` : ''}${s.optionIndex !== undefined ? `#${s.optionIndex}` : ''}`
    : '?';
const sortedNames = (cs: readonly Card[]): string => cs.map(nm).sort().join(',');
function signature(p: Player): string {
  return [
    sortedNames(p.hand),
    sortedNames(p.field),
    sortedNames(p.trigger),
    p.cp.current,
    p.life.current,
    p.joker.gauge,
    p.purple ?? 0,
    p.deck.length,
    p.trash.length,
  ].join('|');
}
const status = (p: Player): string =>
  `命${p.life.current} CP${p.cp.current} 紫${p.purple ?? 0} ゲ${p.joker.gauge} 山${p.deck.length} 手[${p.hand.map(nm).join(',')}] 場[${p.field.map(nm).join(',')}] ゾ[${p.trigger.map(nm).join(',')}]`;

class PassAgent implements Agent {
  readonly name = 'pass';
  readonly record = false;
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.ctx === 'main') {
      const i = req.specs.findIndex(s => s.kind === 'turnEnd');
      if (i >= 0) return { index: i };
    }
    return { index: 0 };
  }
}

/** 決めた 1 手（無ければ打たない）を打ち、次の自分のメインの判断で盤面を保存してターンを終える */
class Stepper implements Agent {
  readonly name = 'stepper';
  readonly record = false;
  private routine = new OtkRoutineAgent(0, Math.random, parseOtkMulligan(args.mulligan));
  private forced: CandidateSpec | undefined;
  /** 次のメインの判断の時点の盤面（点・同じ盤面の判定・表示もこの時点で作る。試合はこの後ターン終了まで進む） */
  captured:
    | {
        snap: Snapshot;
        specs: CandidateSpec[];
        life: number;
        score: number;
        sig: string;
        status: string;
        bucket: string;
      }
    | undefined;
  invalid = false;
  player: Player | undefined;
  /** メイン以外の選択（捨てるカード・インターセプト・シャーロッテの選択など）の記録：候補の数と選んだ番号・説明 */
  readonly prompts: { n: number; chosen: number; what: string }[] = [];

  /** script: メイン以外の選択を、先頭から順にこの番号で答える（尽きたら目安で） */
  constructor(
    forced: CandidateSpec | undefined,
    private script: readonly number[] = [],
  ) {
    this.forced = forced;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const me = req.core.players.find(p => p.id === req.playerId);
    this.player ??= me;
    if (req.ctx === 'mulligan' || !me) return this.routine.decide(req);
    if (req.ctx !== 'main') {
      const k = this.prompts.length;
      const scripted = this.script[k];
      const res =
        scripted !== undefined && scripted < req.specs.length ? { index: scripted } : await this.routine.decide(req);
      this.prompts.push({
        n: req.specs.length,
        chosen: res.index,
        what: `${req.ctx}:${describe(req.specs[res.index])}`,
      });
      return res;
    }
    const end = req.specs.findIndex(s => s.kind === 'turnEnd');
    const f = this.forced;
    if (f) {
      this.forced = undefined;
      const i = req.specs.findIndex(s => sameSpec(s, f));
      if (i >= 0) return { index: i };
      this.invalid = true;
      return { index: end >= 0 ? end : 0 };
    }
    if (!this.captured) {
      this.captured = {
        snap: snapshot(req.core),
        specs: req.specs.filter(s => !otkForbidden(s, me, req.specs)),
        life: me.life.current,
        score: otkProgress(me),
        sig: signature(me),
        status: status(me),
        bucket: `${daishoDone(me) ? 1 : 0}:${me.joker.gauge >= 81 ? 'arc' : Math.floor(me.joker.gauge / 20)}`,
      };
    }
    return { index: end >= 0 ? end : 0 };
  }
}

let restoreCounter = 0;

/** 組ごとに点の高い順に、組の数で割った枠だけ残す（余った枠は全体の点の高い順で埋める） */
function selectBeam(states: State[], width: number): State[] {
  const sorted = states.sort((a, b) => b.score - a.score);
  const groups = new Map<string, State[]>();
  for (const st of sorted) {
    const g = groups.get(st.bucket);
    if (g) g.push(st);
    else groups.set(st.bucket, [st]);
  }
  const share = Math.max(1, Math.floor(width / Math.max(1, groups.size)));
  const chosen = new Set<State>();
  // アークに足りるゲージの盤面には幅の半分を割り当てる（残りの条件を満たす手順は、いったん手札・場を減らすので点が下がりやすい）
  for (const [k, g] of groups) for (const st of g.slice(0, k.endsWith(':arc') ? Math.max(share, Math.floor(width / 2)) : share)) chosen.add(st);
  for (const st of sorted) {
    if (chosen.size >= width) break;
    chosen.add(st);
  }
  return [...chosen].sort((a, b) => b.score - a.score);
}

async function main(): Promise<void> {
  const [shardI = 0, shardN = 1] = args.shard.split('/').map(Number);
  const deck = NAMED_DECKS[args.deck];
  if (!deck) throw new Error(`unknown deck: ${args.deck}`);
  const out = args.out ? resolveFromCwd(args.out) : undefined;
  const beamWidth = Number(args.beam);
  const maxPrompts = Number(args['max-prompts']);
  const pruneAt = Number(args['prune-at']);
  let wins = 0;
  let n = 0;
  // 途中で止めた続きから：--out に書き済みの seed は飛ばす
  const done = new Set<string>();
  if (out && existsSync(out))
    for (const line of readFileSync(out, 'utf8').split('\n')) {
      const m = /"seed":"([^"]+)"/.exec(line);
      if (m?.[1]) done.add(m[1]);
    }
  for (let g = 0; g < Number(args.games); g++) {
    if (g % shardN !== shardI) continue;
    const seed = `${args['seed-base']}-${g}`;
    if (done.has(seed)) continue;
    n++;
    const t0 = performance.now();
    const first = new Stepper(undefined);
    await runGame([deck, deck], [first, new PassAgent()], {
      seed,
      firstPlayer: 0,
      stopAtTurn: 2,
      // 代償 2 枚とコスト 1 のユニットが揃う手札は 1 回あたり約 1.6%。エンジンのマリガンは無制限なので、上限を十分に上げる
      maxMulligans: 5000,
      stallTimeoutMs: 600_000,
    });
    if (!first.captured) {
      log(`[otk-beam] ${seed}: 最初のメインの判断に届かず`);
      continue;
    }
    log(`[otk-beam] ${seed}: 始め ${first.captured.status}`);
    let beam: State[] = [
      {
        sig: first.captured.sig,
        bucket: first.captured.bucket,
        snap: first.captured.snap,
        specs: first.captured.specs,
        score: first.captured.score,
        path: [],
      },
    ];
    let best: State | undefined = beam[0];
    let won: string[] | undefined;
    let expanded = 0;
    for (let d = 0; d < Number(args.depth) && beam.length && !won; d++) {
      const next = new Map<string, State>();
      for (const st of beam) {
        for (const spec of st.specs) {
          if (spec.kind === 'turnEnd') continue;
          // 同じ親・同じ手は同じエンジンのシードで打つ（メイン以外の選択だけを変えて打ち比べるため）
          const roomSeed = `otk-beam-${seed}-${args.salt}-${restoreCounter++}`;
          const scripts: number[][] = [[]];
          for (let si = 0; si < scripts.length && !won; si++) {
            const script = scripts[si] ?? [];
            expanded++;
            const room = restore(st.snap, roomSeed);
            const stepper = new Stepper(spec, script);
            const rec = await resumeGame(room, [stepper, new PassAgent()], {
              stopAtTurn: room.core.turn + 1,
              stallTimeoutMs: 120_000,
              observe: false,
            });
            if (stepper.invalid) break;
            // 目安どおりに打った回から、メイン以外の選択を 1 か所ずつ変えた打ち方を足す（先頭の maxPrompts か所まで）
            if (si === 0) {
              stepper.prompts.slice(0, maxPrompts).forEach((p, k) => {
                for (let j = 0; j < p.n; j++) {
                  if (j === p.chosen) continue;
                  scripts.push([...stepper.prompts.slice(0, k).map(q => q.chosen), j]);
                }
              });
            }
            const promptNote = stepper.prompts.length ? ` {${stepper.prompts.map(p => p.what).join(' / ')}}` : '';
            const path = [...st.path, describe(spec) + promptNote];
            if (rec.winner === 0) {
              won = path;
              break;
            }
            const c = stepper.captured;
            if (!c || c.life <= 0) continue;
            const { sig, score } = c;
            const prev = next.get(sig);
            if (!prev || prev.score < score)
              next.set(sig, {
                sig,
                bucket: c.bucket,
                snap: c.snap,
                specs: c.specs,
                score,
                path: [...path, `  → ${c.status}`],
              });
            // 子の盤面（スナップショット）を全部持つとメモリが足りない: 幅の 3 倍を超えたら幅の 1.5 倍まで間引く
            if (pruneAt > 0 && next.size > pruneAt * beamWidth) {
              const kept = selectBeam([...next.values()], Math.ceil(1.5 * beamWidth));
              next.clear();
              for (const k of kept) next.set(k.sig, k);
            }
          }
          if (won) break;
        }
        if (won) break;
      }
      beam = selectBeam([...next.values()], beamWidth);
      if (beam[0] && (!best || beam[0].score > best.score)) best = beam[0];
    }
    const sec = Math.round((performance.now() - t0) / 1000);
    if (won) {
      wins++;
      log(`[otk-beam] 勝ち ${seed}: ${won.filter(s => !s.startsWith('  →')).length} 手、${sec} 秒`);
      for (const s of won) log(`    ${s}`);
    } else {
      log(`[otk-beam] ${seed}: 勝ち筋なし（展開 ${expanded}、最良の点 ${best?.score.toFixed(1)}、${sec} 秒）`);
      for (const s of (best?.path ?? []).slice(-6)) log(`    ${s}`);
    }
    if (out)
      appendFileSync(
        out,
        JSON.stringify({
          seed,
          won: !!won,
          path: won ?? best?.path ?? [],
          expanded,
          seconds: sec,
        }) + '\n',
      );
  }
  log(`[otk-beam] ${n} 試合中 ${wins} 勝（先攻 1 ターン目、山札の並びが見えている前提）（seed ${ENV.seed}）`);
}

main()
  .then(() => process.exit(0))
  .catch(e => {
    log(`[otk-beam] 失敗: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  });
