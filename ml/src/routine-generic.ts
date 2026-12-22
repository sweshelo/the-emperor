/**
 * どのデッキでも回せる汎用ルーチン。模倣学習の手本の「変な癖のない出発点」にする（強さは目的にしない）。
 * 考え方と出典は ml/docs/generic-routine.md。
 *
 * 骨格は専用ルーチンと同じで、判断の文脈で分け、メインフェイズは上から順に判定して、行動したら最初に戻る。
 * 専用ルーチンとの違い:
 * - カード名ごとの役割表を持たない。役割はカードテキストの構造化効果から読む（card-roles.ts）
 * - ターン内の展開は効果を再現しない簡易探索（CP を使い切る・場の枠・軽減）で決める
 * - 対象の選び方は、効果の役割（除去・強化・代償）と盤面（BP・キーワード・Lv）で決める
 * - 手札を捨てる手は使わない（モデルにない種類の手なので、手本として残らない）
 */
import type { Player } from '@/package/core/class/Player';
import { Card, Evolve, Unit } from '@/package/core/class/card';
import type { Core } from '@/package/core/index';
import type { Agent, DecisionRequest, DecisionResult } from './agents';
import type { CandidateSpec } from './encode';
import { actsOn, bootRoleOf, roleOf, type CardRole } from './card-roles';
import { activeStacks } from './stack-tracker';
import { cardTextFeatures } from './card-features';
import {
  MAX_FIELD,
  MAX_HAND,
  MAX_TRIGGER,
  attackKeepsSafe,
  attackThreats,
  canAttackNow,
  canBlock,
  chooseBlock,
  isUnitCard,
  isVirus,
  lethalAttacker,
  pickDamageTarget,
  pickOwnLoss,
  pickRemovalTarget,
  prepareDrive,
  realUnits,
  selfDriveDraws,
  simulateAttacks,
  toBattle,
  unitValue,
  units,
} from './routine-common';

// ---------------- 性格（手本に幅を持たせる） ----------------

export interface GenericPersonality {
  /** ブロックされると負けるアタックをあえてする確率 */
  riskyAttack: number;
  /** 手札にユニットがある時、トリガーゾーンを 1 枠空けておく（軽減用） */
  reserveSlot: boolean;
  /** 軽減のために手札を 1 枚使う時の損の重み（大きいほど軽減を使わない） */
  spareCost: number;
}

export const STRICT_GENERIC_PERSONALITY: GenericPersonality = { riskyAttack: 0, reserveSlot: true, spareCost: 1 };

export function sampleGenericPersonality(rng: () => number = Math.random): GenericPersonality {
  return { riskyAttack: rng() * 0.1, reserveSlot: rng() < 0.5, spareCost: 0.7 + rng() * 0.6 };
}

// ---------------- 盤面の見積もり ----------------

/** マリガンの引き直し回数ごとの妥協（1〜2 回目は 2 手そろうまで / 3〜4 回目は 1 手目 / それ以降は何か出せれば） */
const MULLIGAN_STRICT = 2;
const MULLIGAN_SETTLE = 4;

const baseBP = (c: Card): number => c.catalog.bp?.[Math.min(Math.max(c.lv, 1), 3) - 1] ?? 0;
const sameColor = (a: Card, b: Card): boolean => a.catalog.color === b.catalog.color;
const isFirstPlayer = (core: Core, me: Player): boolean => core.players[core.firstPlayerIndex]?.id === me.id;
const isTrap = (c: Card): boolean => c.catalog.type === 'trigger' || c.catalog.type === 'intercept';

/** 相手のユニットの脅威（除去・ブロックの対象選びに使う）。Lv2 はオーバークロック寸前なので重く見る */
const threatValue = (u: Unit): number => unitValue(u) + (u.lv === 2 ? 0.5 : 0) + u.currentBP / 10000;

/**
 * 自分のユニットを代償として場から離す時の損（小さいほど失ってよい）。
 * Lv・進化・オーバーライドで積んだものは手札に戻っても失われるので重く見る。ウィルスは損なし
 */
function lossCost(u: Unit): number {
  if (isVirus(u)) return -1;
  return u.catalog.cost * 0.5 + (u.lv - 1) * 1.5 + (u instanceof Evolve ? 1.5 : 0) + u.currentBP / 10000;
}

/** 【スピードムーブ】を与える以外に得のない効果（【防御禁止】などの不利なキーワードが一緒でもよい）。行動制限のあるユニットにだけ意味がある */
const grantsOnlySpeedMove = (r: CardRole): boolean => r.grants.has('スピードムーブ') && r.buffAmount === 0 && !r.removal && r.draws === 0;
/**
 * 効果が自分のユニットに与えるキーワード。構造化効果の keywords に加えて、テキストの【…】と
 * 「ブロックされない」（エンジンでは【次元干渉】コスト 0）も読む（構造化効果で keywords が空のことがあるため）
 */
export function grantedKeywords(c: Card, r: CardRole): string[] {
  const kws = new Set<string>(r.grants);
  const text = c.catalog.ability ?? '';
  if (text.includes('ブロックされない')) kws.add('次元干渉');
  if (r.grants.size === 0 && r.buff) {
    for (const m of text.matchAll(/【([^】／/]+)/g)) if (m[1]) kws.add(m[1]);
  }
  return [...kws];
}

/** キーワードを名前（文字列）で調べる（テキストから読んだ名前は KeywordEffect の型にならないため） */
const hasKeywordNamed = (u: Unit, k: string): boolean =>
  !u.hasKeyword('沈黙') && u.delta.some(d => d.effect.type === 'keyword' && d.effect.name === k);

/** 【スピードムーブ】でアタックできるようになるユニット */
const needsSpeedMove = (u: Unit): boolean => u.active && u.hasKeyword('行動制限') && !u.hasKeyword('攻撃禁止') && !isVirus(u);

/** 手札のカードを残す価値（捨てる・軽減に使う・相手に選ばせる時は小さいものから） */
export function keepValue(c: Card): number {
  if (c.catalog.type === 'joker') return 10;
  const r = roleOf(c);
  if (isUnitCard(c)) {
    return 0.5 + c.catalog.cost * 0.25 + baseBP(c) / 8000 + (c instanceof Evolve ? 0.5 : 0) + (r.removal ? 0.5 : 0);
  }
  return 1 + (r.removal ? 0.8 : 0) + (r.draws > 0 ? 0.3 : 0) + (r.buff ? 0.2 : 0);
}

/** 軽減に使うカードの損 = spareCost × keepValue ÷ この値（素のコスト 1 のユニットで約 1.1、重い主力の進化・除去で 3 以上） */
const SPARE_BASE_KEEP = 1;

/** 場のユニットの価値（撤退させるかの比較用。playValue と同じ尺度） */
const fieldValue = (u: Unit): number => u.catalog.cost + (u.currentBP / 1000) * 0.15 + (u instanceof Evolve ? 0.5 : 0);
const boardValue = (field: Card[]): number => realUnits(field).reduce((a, u) => a + fieldValue(u), 0);

/**
 * ユニットを出す価値。CP を盤面に変える量（コスト）を基本に、BP と出た時の効果で補正する。
 * 自分の場も流す・自分のライフを削るユニットは、その損を引く（ライフが尽きるなら出さない）
 */
function playValue(c: Card, me: Player): number {
  const r = roleOf(c);
  const opp = realUnits(me.opponent.field);
  let v = c.catalog.cost + (baseBP(c) / 1000) * 0.15;
  if (c instanceof Evolve) v += 0.5;
  if (r.removal && actsOn(r, 'drive') && opp.length > 0) v += r.sweep && opp.length >= 2 ? 2.5 : 1.5;
  if (r.draws > 0 && actsOn(r, 'drive')) v += 0.4 * Math.min(r.draws, Math.max(0, MAX_HAND - me.hand.length + 1));
  if (r.wipe && actsOn(r, 'drive')) v += boardValue(me.opponent.field) - boardValue(me.field) - 1;
  if (r.selfLifeDamage > 0) v -= r.selfLifeDamage >= me.life.current ? 100 : r.selfLifeDamage * 0.7;
  return v;
}

// ---------------- ターン内の展開の簡易探索 ----------------

export type GenericMove = { kind: 'drive' | 'evolve'; card: Card; base?: Unit; spare?: Card };

interface PlanState {
  cp: number;
  hand: Card[];
  field: number;
  trigger: number;
  /** 色ごとの、トリガーゾーンにある軽減用のユニットの数 */
  mitigation: Map<number, number>;
  /** 色ごとの、進化の土台にできる場のユニット（弱い順） */
  bases: Map<number, Unit[]>;
}

export interface GenericPlan {
  score: number;
  moves: GenericMove[];
}

/** 探索で先に試す順（同点なら先に見つけた手順を採るので、除去・ドローを先に出す） */
function movePriority(c: Card, me: Player): number {
  const r = roleOf(c);
  const opp = realUnits(me.opponent.field).length;
  return (r.removal && actsOn(r, 'drive') && opp > 0 ? 100 : 0) + (r.draws > 0 && actsOn(r, 'drive') ? 50 : 0) + c.catalog.cost;
}

/**
 * このターンに出すユニットの手順を探す。効果は再現せず、CP の使い切り・ユニットの価値・場の枠・軽減だけを見る。
 * 軽減（同色のユニットをトリガーゾーンに置くと次の同色ユニットが 1 安い）は、置いてあるものは自動で使われる
 */
export function planGenericTurn(me: Player, personality: GenericPersonality, depth = 4): GenericPlan {
  const mitigation = new Map<number, number>();
  for (const c of me.trigger) {
    if (isUnitCard(c)) mitigation.set(c.catalog.color, (mitigation.get(c.catalog.color) ?? 0) + 1);
  }
  const bases = new Map<number, Unit[]>();
  for (const u of units(me.field)) {
    if (isVirus(u) || u.hasKeyword('進化禁止')) continue;
    bases.set(u.catalog.color, [...(bases.get(u.catalog.color) ?? []), u].sort((a, b) => fieldValue(a) - fieldValue(b)));
  }
  const values = new Map<string, number>();
  const priority = new Map<string, number>();
  const hand = me.hand.filter(c => c.catalog.type !== 'joker' && !c.delta.some(d => d.effect.type === 'banned'));
  for (const c of hand) {
    values.set(c.id, playValue(c, me));
    priority.set(c.id, movePriority(c, me));
  }
  const start: PlanState = { cp: me.cp.current, hand, field: me.field.length, trigger: me.trigger.length, mitigation, bases };

  const search = (s: PlanState, d: number): GenericPlan => {
    let best: GenericPlan = { score: 0, moves: [] };
    if (d <= 0) return best;
    const seen = new Set<string>();
    const cands = s.hand
      .filter(c => c instanceof Unit)
      .sort((a, b) => (priority.get(b.id) ?? 0) - (priority.get(a.id) ?? 0));
    for (const card of cands) {
      if (seen.has(card.catalog.id)) continue;
      seen.add(card.catalog.id);
      const color = card.catalog.color;
      const evolve = card instanceof Evolve;
      const base = evolve ? s.bases.get(color)?.[0] : undefined;
      if (evolve && !base) continue;
      if (!evolve && s.field >= MAX_FIELD) continue;
      const mit = s.mitigation.get(color) ?? 0;
      const cost = card.currentCost - (mit > 0 ? 1 : 0);
      // 軽減を置いて出す（今は軽減がなく、トリガーゾーンに空きがある時）。
      // 軽減は手札を 1 枚捨てる行為なので、コスト 1 以下のユニットには使わない（壁が 1 体もいない時を除く。それでも 1 コストは壁として弱い）
      const spareWorth = card.currentCost >= 2 || (s.field === 0 && realUnits(me.opponent.field).length > 0);
      const spare =
        spareWorth && mit === 0 && s.trigger < MAX_TRIGGER
          ? s.hand
              .filter(c => c.id !== card.id && isUnitCard(c) && sameColor(c, card))
              .sort((a, b) => keepValue(a) - keepValue(b))[0]
          : undefined;
      const options: { cost: number; spare?: Card }[] = [{ cost }];
      if (spare) options.push({ cost: card.currentCost - 1, spare });
      for (const opt of options) {
        if (opt.cost > s.cp) continue;
        const next: PlanState = {
          cp: s.cp - Math.max(opt.cost, 0),
          hand: s.hand.filter(c => c.id !== card.id && c.id !== opt.spare?.id),
          field: evolve ? s.field : s.field + 1,
          trigger: s.trigger + (opt.spare ? 1 : 0) - (mit > 0 ? 1 : 0),
          mitigation: new Map(s.mitigation).set(color, Math.max(0, mit - 1)),
          bases: s.bases,
        };
        if (evolve && base) {
          next.bases = new Map(s.bases).set(color, (s.bases.get(color) ?? []).filter(u => u.id !== base.id));
        }
        let gain = values.get(card.id) ?? 0;
        if (evolve && base) gain -= fieldValue(base) * 0.5;
        // 軽減に使うカードの損は、そのカードを残す価値に比例させる（重い主力・除去を 1 CP のために捨てない）
        if (opt.spare) gain -= personality.spareCost * (keepValue(opt.spare) / SPARE_BASE_KEEP);
        const rest = search(next, d - 1);
        const score = gain + rest.score;
        if (score > best.score + 1e-9) {
          best = { score, moves: [{ kind: evolve ? 'evolve' : 'drive', card, base, spare: opt.spare }, ...rest.moves] };
        }
      }
    }
    return best;
  };
  return search(start, depth);
}

// ---------------- エージェント ----------------

/**
 * 2026-12-13 に足した判断の切り替え。GENERIC_OFF=selfdmg,dim,atkfx,evint,arm で個別に止める。
 * GENERIC_OFF_FOR=routine-blue,... を指定すると、そのルーチン（DeckRoutineAgent の名前。汎用ルーチン単体は routine-generic）だけ止める
 */
const GENERIC_OFF = new Set((process.env.GENERIC_OFF ?? '').split(',').filter(Boolean));
const GENERIC_OFF_FOR = new Set((process.env.GENERIC_OFF_FOR ?? '').split(',').filter(Boolean));

const REMOVAL_EFFECTS = new Set(['damage', 'destroy', 'banish', 'bounce', 'bpDown']);

/** 次元干渉で、このブロッカーがアタッカーをブロックできないか（the-fool battle.ts と同じ判定） */
export function dimBlocked(attacker: Unit, blocker: Unit): boolean {
  if (!attacker.hasKeyword('次元干渉')) return false;
  return attacker.delta.some(d => {
    if (d.effect.type !== 'keyword' || d.effect.name !== '次元干渉') return false;
    if (d.condition) return d.condition(attacker, blocker);
    return (d.effect.cost ?? Infinity) <= blocker.catalog.cost;
  });
}

/** アタックした時の、条件なしの除去（破壊・消滅などは Infinity、ダメージはその量。無ければ 0） */
export function attackRemoval(u: Unit): number {
  if (u.hasKeyword('沈黙')) return 0;
  let best = 0;
  for (const a of cardTextFeatures(u.catalog.id).abilities) {
    if (a.timing !== 'attack' || a.conditional || a.subject !== 'self' || a.side === 'self') continue;
    if (!a.effects.some(e => REMOVAL_EFFECTS.has(e))) continue;
    const amt = a.effects.some(e => e === 'destroy' || e === 'banish' || e === 'bounce') ? Infinity : a.amount;
    best = Math.max(best, amt);
  }
  return best;
}

export class GenericRoutineAgent implements Agent {
  readonly name = 'routine-generic';
  readonly record = false;
  private lastGame = '';
  private mulligans = 0;
  /** 直前の判断の理由（対戦のログに出す。ルーチンの改善用） */
  private why = '';
  /** 起動を選んだユニット（続く対象の選択では、起動能力だけの役割で選ぶ） */
  private bootingId = '';

  constructor(
    private readonly personality: GenericPersonality = STRICT_GENERIC_PERSONALITY,
    private readonly rng: () => number = Math.random,
    /** 判断の持ち主（デッキ専用ルーチンの名前）。GENERIC_OFF_FOR の判定に使う */
    private readonly owner = 'routine-generic'
  ) {}

  /** 2026-12-13 の判断 name を使うか */
  private on(name: string): boolean {
    if (!GENERIC_OFF.has(name)) return true;
    return GENERIC_OFF_FOR.size > 0 && !GENERIC_OFF_FOR.has(this.owner);
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (req.gameId !== this.lastGame) {
      this.lastGame = req.gameId;
      this.mulligans = 0;
    }
    const me = req.core.players.find(p => p.id === req.playerId);
    if (!me) return { index: 0 };
    this.why = '';
    const index = this.choose(req, me);
    const ok = index >= 0 && index < req.n;
    const note = ok ? this.why : '該当する段なし';
    return { index: ok ? index : this.fallback(req), ...(note ? { note } : {}) };
  }

  /** i が有効な手なら理由を記録してそのまま返す */
  private tag(i: number, why: string): number {
    if (i >= 0) this.why = why;
    return i;
  }

  private fallback(req: DecisionRequest): number {
    const i = req.specs.findIndex(s => s.kind === 'turnEnd' || s.kind === 'pass' || s.kind === 'mulliganKeep');
    return i >= 0 ? i : 0;
  }

  private choose(req: DecisionRequest, me: Player): number {
    switch (req.ctx) {
      case 'mulligan':
        return this.mulligan(req, me);
      case 'main':
        return this.main(req, me);
      case 'block':
        return this.block(req, me);
      case 'intercept':
        return this.intercept(req, me);
      case 'unit':
        return this.pickUnit(req, me);
      case 'card':
        return this.pickCard(req, me);
      case 'option': {
        // 選択肢の文面は判断に渡らないので、偏りを作らないよう一様に選ぶ
        const opts = req.specs.flatMap((s, i) => (s.kind === 'pick' ? [i] : []));
        return opts[Math.floor(this.rng() * opts.length)] ?? 0;
      }
      default:
        return this.fallback(req);
    }
  }

  // ---------------- マリガン ----------------

  /**
   * 序盤に出せるユニットを確保する。先攻の 1 手目は CP 2、後攻は CP 3（その次はそれぞれ +1）。
   * 引き直すほど妥協する: 最初は 1・2 手目がそろうまで、次は 1 手目があれば、最後は何か出せれば止める
   */
  private mulligan(req: DecisionRequest, me: Player): number {
    const keep = req.specs.findIndex(s => s.kind === 'mulliganKeep');
    const retry = req.specs.findIndex(s => s.kind === 'mulliganRetry');
    if (retry < 0) return keep;
    const tries = this.mulligans++;
    const cp1 = isFirstPlayer(req.core, me) ? 2 : 3;
    const early = me.hand
      .filter(c => isUnitCard(c) && !(c instanceof Evolve))
      .map(c => c.catalog.cost)
      .sort((a, b) => a - b);
    const first = early[0];
    const second = early[1];
    const hasFirst = first !== undefined && first <= cp1;
    const hasSecond = hasFirst && second !== undefined && second <= cp1 + 1;
    const status = `${tries + 1} 回目・序盤のユニットのコスト ${early.slice(0, 3).join('/') || 'なし'}・1 手目の CP ${cp1}`;
    if (tries < MULLIGAN_STRICT) return this.tag(hasSecond ? keep : retry, `${status}: 1・2 手目がそろう${hasSecond ? '' : 'まで引き直す'}`);
    if (tries < MULLIGAN_SETTLE) return this.tag(hasFirst ? keep : retry, `${status}: 1 手目がある${hasFirst ? '' : 'まで引き直す'}`);
    const any = first !== undefined && first <= cp1 + 1;
    return this.tag(any ? keep : retry, `${status}: 何か出せる${any ? '' : 'まで引き直す'}`);
  }

  // ---------------- メインフェイズ ----------------

  private main(req: DecisionRequest, me: Player): number {
    const { specs } = req;
    this.bootingId = '';
    const find = (pred: (s: CandidateSpec) => boolean): number => specs.findIndex(pred);

    // ① リーサル：BP の高い順に全員でアタック
    const lethal = lethalAttacker(me);
    if (lethal) {
      const i = find(s => s.kind === 'attack' && s.card?.id === lethal.id);
      if (i >= 0) return this.tag(i, '① リーサル');
    }

    // ② オーバーライド（Lv が上がり 1 枚引く。デッキが尽きそうな時はしない）
    if (me.deck.length > 5) {
      const i = find(s => s.kind === 'override');
      if (i >= 0) return this.tag(i, '② オーバーライド');
    }

    // ③ 除去・ドロー系のジョーカー（相手の場を減らしてから展開する）
    const early = this.jokerStep(req, me, 'early');
    if (early >= 0) return this.tag(early, '③ 除去・ドロー系のジョーカー');

    // ④ ユニットを出す（除去を先に。出す前にトリガーゾーンと手札の空きを準備する）
    const plan = planGenericTurn(me, this.personality);
    const move = plan.moves[0];
    if (move) {
      const i = this.playStep(req, me, move);
      const steps = plan.moves.map(m => `${m.kind === 'evolve' ? '進化' : '召喚'} ${m.card.catalog.name}${m.spare ? `（軽減 ${m.spare.catalog.name}）` : ''}`);
      if (i >= 0) return this.tag(i, `④ 展開の計画: ${steps.join(' → ')}`);
    }

    // ⑤ 強化系などのジョーカー（盤面がそろってから）
    const late = this.jokerStep(req, me, 'late');
    if (late >= 0) return this.tag(late, '⑤ 強化系などのジョーカー');

    // ⑥ 起動（代償だけの能力は使わない）
    for (const [i, s] of specs.entries()) {
      if (s.kind !== 'boot' || !s.card) continue;
      const r = bootRoleOf(s.card);
      // 【スピードムーブ】を与えるだけの起動は、行動制限でアタックできないユニットがいる時だけ
      if (grantsOnlySpeedMove(r) && !units(me.field).some(needsSpeedMove)) continue;
      if (r.ownLoss) {
        const self = s.card;
        const fodder = units(me.field).filter(u => u.id !== self.id && lossCost(u) <= 1);
        if (fodder.length === 0) continue;
        this.bootingId = self.id;
        return this.tag(i, `⑥ 起動（代償に ${pickOwnLoss(fodder, lossCost)?.catalog.name ?? ''} を場から離す）`);
      }
      if (!r.cost || r.removal || r.draws > 0 || r.buff) {
        this.bootingId = s.card.id;
        return this.tag(i, '⑥ 起動');
      }
    }

    // ⑦ アタック：ブロックされても負けず、反撃でライフが危なくならないものだけ（BP の高い順）
    const oppBlockers = units(me.opponent.field).filter(canBlock);
    for (const u of units(me.field).filter(canAttackNow).sort((a, b) => b.currentBP - a.currentBP)) {
      const i = find(s => s.kind === 'attack' && s.card?.id === u.id);
      if (i < 0) continue;
      // 次元干渉でブロックできない相手は数えない。アタック時の除去で消せる一番の脅威も数えない
      const blockers = this.on('dim') ? oppBlockers.filter(b => !dimBlocked(u, b)) : oppBlockers;
      const fx = this.on('atkfx') ? attackRemoval(u) : 0;
      const safe = attackThreats(u, blockers, fx).length === 0 || this.rng() < this.personality.riskyAttack;
      if (safe && attackKeepsSafe(me, u)) return this.tag(i, fx > 0 ? '⑦ 安全なアタック（アタック時の除去）' : '⑦ 安全なアタック');
      // アタック時の除去で、このユニットより価値の高い相手を倒せるなら、ブロックされて負けてもアタックする
      if (fx > 0 && attackKeepsSafe(me, u)) {
        const prize = realUnits(me.opponent.field).some(t => !isVirus(t) && unitValue(t) > unitValue(u) &&
          (fx === Infinity || t.currentBP <= fx));
        if (prize) return this.tag(i, '⑦ アタック時の除去で価値の高い相手を取る');
      }
    }

    // ⑧ 場が埋まっていて、出したいユニットが手札にあるなら、アタック済みの弱いユニットを撤退させる
    const withdraw = this.withdrawStep(req, me);
    if (withdraw >= 0) return this.tag(withdraw, '⑧ 場が埋まっているので撤退');

    // ⑨ トリガー・インターセプトをトリガーゾーンに置く（軽減用に 1 枠残すこともある）
    const trap = this.trapStep(req, me);
    if (trap >= 0) return this.tag(trap, '⑨ トリガー・インターセプトを置く');

    // ⑩ 次のドローで手札が溢れるなら、価値の低いカードをトリガーゾーンに置く
    const room = this.overflowStep(req, me);
    if (room >= 0) return this.tag(room, '⑩ 手札が溢れるので置く');

    return this.tag(
      find(s => s.kind === 'turnEnd'),
      'ターン終了（ほかにすることがない）'
    );
  }

  /** 計画の 1 手目を実行する：軽減を置く → 引くトリガー・手札の空き → 出す */
  private playStep(req: DecisionRequest, me: Player, move: GenericMove): number {
    const { specs } = req;
    // 「自分のユニットが出た時」に働くインターセプトを、召喚の前に伏せる（伏せるのが後だと、このターンの召喚で発動しない）
    if (this.on('arm') && me.trigger.length < MAX_TRIGGER - (move.spare ? 1 : 0)) {
      const arm = specs.findIndex(s => s.kind === 'triggerSet' && s.card && s.card.id !== move.card.id && s.card.id !== move.spare?.id &&
        s.card.catalog.type === 'intercept' && !me.trigger.some(t => t.catalog.id === s.card?.catalog.id) &&
        cardTextFeatures(s.card.catalog.id).abilities.some(a => a.timing === 'drive' && a.subject === 'ally' && a.zone === 'trigger' &&
          a.negative.length === 0 && (a.purpleGauge ?? 0) <= (me.purple ?? 0) &&
          (a.side !== 'opp' || realUnits(me.opponent.field).length > 0)));
      if (arm >= 0) return arm;
    }
    const prep = prepareDrive(req, me, {
      card: move.card,
      selfDraws: selfDriveDraws(move.card),
      reserve: move.spare ? 1 : 0,
      fodder: c => (c.id === move.spare?.id || isUnitCard(c) ? 0 : 2 - keepValue(c) * 0.5),
    });
    if (prep >= 0) return prep;
    if (move.spare) {
      const spareId = move.spare.id;
      const i = specs.findIndex(s => s.kind === 'triggerSet' && s.card?.id === spareId);
      if (i >= 0) return i;
    }
    if (move.kind === 'evolve') {
      const evolves = specs.flatMap((s, i) =>
        s.kind === 'evolve' && s.card?.id === move.card.id && s.card2 instanceof Unit ? [{ i, base: s.card2 }] : []
      );
      return evolves.sort((a, b) => fieldValue(a.base) - fieldValue(b.base))[0]?.i ?? -1;
    }
    return specs.findIndex(s => s.kind === 'drive' && s.card?.id === move.card.id);
  }

  /**
   * ジョーカー。除去系は相手に価値の高いユニットがいる時、強化系は自分の場がそろった時に使う。
   * early は除去・ダメージ・ドロー（展開の前）、late はそれ以外（展開の後）
   */
  private jokerStep(req: DecisionRequest, me: Player, phase: 'early' | 'late'): number {
    const opp = realUnits(me.opponent.field);
    const mine = realUnits(me.field);
    for (const [i, s] of req.specs.entries()) {
      if (s.kind !== 'joker' || !s.card) continue;
      const r = roleOf(s.card);
      const isEarly = r.removal || r.burn || r.draws > 0;
      if ((phase === 'early') !== isEarly) continue;
      let worth: boolean;
      if (r.removal) {
        worth = r.sweep
          ? opp.length >= 2
          : opp.some(u => u.catalog.cost >= 3 || u.lv >= 2 || u.currentBP >= 5000) || opp.length >= 3;
      } else if (r.burn) worth = true;
      else if (r.draws > 0) worth = me.hand.length <= 4;
      else if (grantsOnlySpeedMove(r)) worth = mine.some(needsSpeedMove);
      else if (r.buff) worth = mine.length >= 2;
      else if (r.lifeGain) worth = me.life.current <= 5;
      else worth = mine.length >= 1;
      if (worth) return i;
    }
    return -1;
  }

  private withdrawStep(req: DecisionRequest, me: Player): number {
    if (me.field.length < MAX_FIELD) return -1;
    const cp = me.cp.current;
    const mitigated = (c: Card): boolean => me.trigger.some(t => isUnitCard(t) && sameColor(t, c));
    const best = me.hand
      .filter(c => isUnitCard(c) && !(c instanceof Evolve) && c.currentCost - (mitigated(c) ? 1 : 0) <= cp)
      .map(c => playValue(c, me))
      .sort((a, b) => b - a)[0];
    if (best === undefined) return -1;
    const cands = req.specs.flatMap((s, i) =>
      s.kind === 'withdraw' && s.card instanceof Unit && !s.card.active ? [{ i, v: fieldValue(s.card) }] : []
    );
    const weakest = cands.sort((a, b) => a.v - b.v)[0];
    return weakest && best > weakest.v + 1.5 ? weakest.i : -1;
  }

  private trapStep(req: DecisionRequest, me: Player): number {
    const handUnits = me.hand.some(c => isUnitCard(c) && !(c instanceof Evolve));
    const reserve = this.personality.reserveSlot && handUnits ? 1 : 0;
    if (me.trigger.length >= MAX_TRIGGER - reserve) return -1;
    const traps = req.specs.flatMap((s, i) => (s.kind === 'triggerSet' && s.card && isTrap(s.card) ? [{ i, c: s.card }] : []));
    return traps.sort((a, b) => keepValue(b.c) - keepValue(a.c))[0]?.i ?? -1;
  }

  /** 次の自分のターンに 2 枚引くので、手札が 6 枚以上なら 1 枚トリガーゾーンに置く（同色の軽減になるユニットを優先） */
  private overflowStep(req: DecisionRequest, me: Player): number {
    if (me.hand.length + 2 <= MAX_HAND || me.trigger.length >= MAX_TRIGGER) return -1;
    const sets = req.specs.flatMap((s, i) =>
      s.kind === 'triggerSet' && s.card && s.card.catalog.type !== 'joker'
        ? [{ i, v: keepValue(s.card) - (isUnitCard(s.card) && me.hand.some(h => h.id !== s.card?.id && isUnitCard(h) && s.card && sameColor(h, s.card)) ? 0.5 : 0) }]
        : []
    );
    return sets.sort((a, b) => a.v - b.v)[0]?.i ?? -1;
  }

  // ---------------- 相手ターン：ブロック ----------------

  /**
   * 残りのアタックまで見たブロック判断（chooseBlock）に、COJ の基本を足す。
   * - 負けるブロック（チャンプブロック）は、受けるとこのターンの残りのアタックでライフが 2 以下になる時だけ。
   *   ライフは 8 あり、受ければジョーカーゲージも溜まるので、序盤のユニットはライフより重い
   * - 相手の Lv2 ユニットに負けるブロックはしない（相手がオーバークロックして、結局もう一度アタックされる）
   * - 【貫通】に負けるブロックはしない（ユニットを失ったうえでライフも削られる）
   * どれも、受けるとライフが尽きる時は止めない
   */
  private block(req: DecisionRequest, me: Player): number {
    const i = chooseBlock(req, me);
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const blocker = req.specs[i]?.card;
    const attacker = req.prompt.source;
    if (blocker instanceof Unit && attacker instanceof Unit && (blocker.hasKeyword('不滅') || blocker.currentBP >= attacker.currentBP)) {
      return this.tag(i, 'chooseBlock: 負けないブロック');
    }
    // アタックできない安いユニット（【攻撃禁止】・ウィルス）は守るのが仕事なので、ライフが減ってきたら負けるブロックでも止める
    // （相手が Lv2 だとオーバークロックさせ、【貫通】だと止められないので除く）
    if (pass >= 0 && attacker instanceof Unit && attacker.lv !== 2 && !attacker.hasKeyword('貫通') && me.life.current <= 5) {
      const junk = req.specs
        .flatMap((s, k) => (s.kind === 'pick' && s.card instanceof Unit && s.card.owner.id === me.id ? [{ k, u: s.card }] : []))
        .filter(({ u }) => (u.hasKeyword('攻撃禁止') || isVirus(u)) && u.catalog.cost <= 2 && u.lv === 1)
        .sort((a, b) => unitValue(a.u) - unitValue(b.u))[0];
      if (junk) return this.tag(junk.k, `アタックできないユニット（${junk.u.catalog.name}）でブロックする`);
    }
    if (pass < 0 || !(blocker instanceof Unit) || !(attacker instanceof Unit)) return this.tag(i, 'chooseBlock');
    if (me.life.current <= 1) return this.tag(i, 'chooseBlock: ライフ 1 なので受ける');
    if (attacker.lv === 2 || attacker.hasKeyword('貫通')) return this.tag(pass, '相手が Lv2・貫通なので負けるブロックはしない');
    // 受けた後、このターンの残りのアタックを勝てるブロックだけで受けたときのライフ
    const others = units(me.opponent.field)
      .filter(u => u.id !== attacker.id && canAttackNow(u))
      .map(toBattle);
    const mine = units(me.field).filter(canBlock).map(toBattle);
    const after = simulateAttacks(others, mine, me.life.current - 1).hp;
    return after >= 3
      ? this.tag(pass, `負けるブロックはしない（残りのアタック後のライフ ${after}）`)
      : this.tag(i, `チャンプブロック（受けないと残りのアタック後のライフ ${after}）`);
  }

  // ---------------- 相手ターン・自分のターンのインターセプト ----------------

  /** インターセプト：除去 ＞ 負けている戦闘の強化 ＞ 足止め ＞ ドロー ＞ 回復 の順に、効く場面なら使う */
  private intercept(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const myTurn = req.core.getTurnPlayer().id === me.id;
    const opp = realUnits(me.opponent.field);
    const battle = this.battle(req.core, me);
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card ? [{ i, r: roleOf(s.card) }] : []));
    const valuable = opp.some(u => u.catalog.cost >= 2 || u.lv >= 2 || u.currentBP >= 4000);
    const entering = this.enteringEnemy(req.core, me);
    const event = req.prompt.event;
    const scored = cands.map(({ i, r }) => {
      // 自分へのライフダメージで負けるなら使わない
      if (this.on('selfdmg') && r.selfLifeDamage > 0 && r.selfLifeDamage >= me.life.current) return { i, v: 0 };
      // いま起きた出来事（ターン終了時・召喚時）に働く効果を、その効果だけで評価する
      if (this.on('evint')) {
        const card = req.specs[i]?.card;
        const v = card ? this.eventValue(card, event, me, myTurn) : 0;
        if (v > 0) return { i, v };
      }
      if (r.removal && r.removalOnEvent) {
        // 出てきた（アタックした）相手のユニットそのものを除去する。代償（自分へのダメージ・手札）があるなら、価値の高い相手にだけ
        const u = entering;
        const worth = u !== undefined && !isVirus(u) &&
          (r.cost || r.selfLifeDamage > 0
            ? u.catalog.cost >= 3 || u.lv >= 2 || u.currentBP >= 5000
            : u.catalog.cost >= 2 || u.lv >= 2 || u.currentBP >= 4000);
        if (worth) return { i, v: 5 };
      } else if (r.removal && (r.sweep ? opp.length >= 2 : valuable)) return { i, v: 5 };
      if (r.buff && battle) {
        const { mine, theirs } = battle;
        const losing = mine.currentBP <= theirs.currentBP;
        const enough = r.buffAmount <= 0 || mine.currentBP + r.buffAmount > theirs.currentBP;
        if (losing && enough) return { i, v: 4 };
      }
      if (r.disable && !myTurn && valuable) return { i, v: 3 };
      // CP を増やす（追い風など）：自分のターンで、増えた CP で出せるようになるユニットが手札にあり、場に空きがある時
      if (r.cpGain > 0 && myTurn && this.cpUnlocks(me, r.cpGain)) return { i, v: 2.5 };
      if (r.draws > 0 && !r.removal && !r.buff && me.hand.length <= 5) return { i, v: 2 };
      if (r.lifeGain && me.life.current <= 4) return { i, v: 1 };
      return { i, v: 0 };
    });
    const best = scored.filter(s => s.v > 0).sort((a, b) => b.v - a.v)[0];
    const label: Record<number, string> = { 1: '回復', 2: 'ドロー', 2.5: 'CP の増加', 3: '足止め', 4: '負けている戦闘の強化', 5: '除去' };
    if (best) return this.tag(best.i, `インターセプト: ${label[best.v] ?? ''}`);
    return this.tag(pass >= 0 ? pass : 0, `インターセプトを使わない（候補 ${cands.length}、効く場面なし）`);
  }

  /**
   * いま発動しようとしている効果（出来事 event に合う能力）だけの価値。0 は判断しない（従来の評価に任せる）
   * - ターン終了時: 相手の除去 5・特殊召喚 3・キーワード付与 1
   * - 召喚時のコスト軽減: 軽減で今出せるようになるユニットが手札にある時 2.5
   */
  private eventValue(card: Card, event: string | undefined, me: Player, myTurn: boolean): number {
    if (!event) return 0;
    const abs = cardTextFeatures(card.catalog.id).abilities.filter(a => a.timing === event && a.zone === 'trigger');
    let v = 0;
    for (const a of abs) {
      if (event === 'turnEnd') {
        if (a.effects.some(e => e === 'banish' || e === 'destroy') && realUnits(me.opponent.field).length > 0) v = Math.max(v, 5);
        else if (a.effects.includes('summon') && me.field.length < MAX_FIELD) v = Math.max(v, 3);
        else if (a.effects.includes('keywordGrant') && units(me.field).length > 0) v = Math.max(v, 1);
      } else if (event === 'drive' && myTurn && a.effects.includes('costDown')) {
        const cp = me.cp.current - card.currentCost;
        const unlocks = me.field.length < MAX_FIELD && me.hand.some(h => h.id !== card.id && isUnitCard(h) &&
          h.currentCost > cp && h.currentCost - Math.max(1, a.amount) <= cp);
        if (unlocks) v = Math.max(v, 2.5);
      }
    }
    return v;
  }

  /** 解決中の召喚・アタックで、出来事の主になっている相手のユニット（召喚されたユニット・アタックしたユニット） */
  private enteringEnemy(core: Core, me: Player): Unit | undefined {
    const st = [...activeStacks(core)].reverse().find(s => s.type === 'drive' || s.type === 'attack');
    if (!st) return undefined;
    const u = st.type === 'drive' ? st.target : st.source;
    return u instanceof Unit && u.owner.id !== me.id ? u : undefined;
  }

  /** CP が gain 増えると、今は出せない手札のユニットが出せるようになるか（場に空きがある時だけ） */
  private cpUnlocks(me: Player, gain: number): boolean {
    if (me.field.length >= MAX_FIELD) return false;
    const cp = me.cp.current;
    return me.hand.some(c => isUnitCard(c) && c.currentCost > cp && c.currentCost <= cp + gain);
  }

  /** 解決中の戦闘（自分のユニットと相手のユニット） */
  private battle(core: Core, me: Player): { mine: Unit; theirs: Unit } | undefined {
    const st = [...activeStacks(core)].reverse().find(s => s.type === 'battle');
    if (!st || !(st.source instanceof Unit) || !(st.target instanceof Unit)) return undefined;
    const mineIsSource = st.source.owner.id === me.id;
    return { mine: mineIsSource ? st.source : st.target, theirs: mineIsSource ? st.target : st.source };
  }

  // ---------------- 効果の対象 ----------------

  /**
   * ユニットを選ぶ効果。
   * - 相手の効果で自分のユニットを選ばされる時は、失ってよいもの（ウィルス・価値の低いもの）
   * - 自分の除去・足止めは、相手の脅威の大きいもの（ダメージ量が分かれば倒せるもの）
   * - 自分の強化は、戦闘中のユニット、なければ価値の高いユニット
   * - 自分の代償（自分のユニットを破壊する等）は、失ってよいもの
   */
  private pickUnit(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card instanceof Unit ? [{ i, u: s.card }] : []));
    if (cands.length === 0) return pass >= 0 ? pass : 0;
    const index = (u: Unit | undefined): number => cands.find(c => c.u.id === u?.id)?.i ?? cands[0]?.i ?? 0;
    const mine = cands.filter(c => c.u.owner.id === me.id).map(c => c.u);
    const theirs = cands.filter(c => c.u.owner.id !== me.id).map(c => c.u);
    const src = req.prompt.source;
    const r = src ? (src.id === this.bootingId ? bootRoleOf(src) : roleOf(src)) : undefined;
    const srcMine = src ? src.owner.id === me.id : req.core.getTurnPlayer().id === me.id;
    const keep = (u: Unit): number => unitValue(u);

    if (!srcMine) {
      // 相手の効果：自分のユニットなら失ってよいもの、相手のユニットなら（強化の対象など）一番弱いもの
      if (mine.length > 0) return index(pickOwnLoss(mine, keep));
      return index([...theirs].sort((a, b) => threatValue(a) - threatValue(b))[0]);
    }
    // 代償として自分のユニットを場から離す（手札に戻す・破壊する等）：失っても痛くないものを選ぶ
    if (r?.ownLoss && theirs.length === 0 && mine.length > 0) return index(pickOwnLoss(mine, lossCost));
    const harmful = r ? r.removal || r.disable || !r.buff : true;
    if (theirs.length > 0 && (harmful || mine.length === 0)) {
      const amount = r?.removalAmount ?? Infinity;
      const target = Number.isFinite(amount) && amount > 0 ? pickDamageTarget(theirs, amount) : pickRemovalTarget(theirs, threatValue);
      return index(target);
    }
    if (mine.length === 0) return index(theirs[0]);
    if (r && grantsOnlySpeedMove(r)) {
      const sick = mine.filter(needsSpeedMove).sort((a, b) => b.currentBP - a.currentBP)[0];
      if (sick) return index(sick);
    }
    if (r?.buff) {
      const inBattle = this.battle(req.core, me)?.mine;
      const fighting = inBattle && mine.find(u => u.id === inBattle.id);
      if (fighting) return index(fighting);
      const real = mine.filter(u => !isVirus(u));
      let pool = real.length ? real : mine;
      // BP を上げずにキーワードだけ与える効果（ブロックされない・【貫通】など）は、すでに持っているユニットに重ねない。
      // アタックに使う効果が多いので、今アタックできるユニットを先にする
      const kws = src ? grantedKeywords(src, r) : [];
      if (kws.length > 0 && r.buffAmount <= 0) {
        const lacking = pool.filter(u => !kws.every(k => hasKeywordNamed(u, k)));
        if (lacking.length) pool = lacking;
        return index(
          [...pool].sort((a, b) => Number(canAttackNow(b)) - Number(canAttackNow(a)) || unitValue(b) - unitValue(a))[0]
        );
      }
      return index([...pool].sort((a, b) => Number(b.active) - Number(a.active) || unitValue(b) - unitValue(a))[0]);
    }
    if (r?.cost) return index(pickOwnLoss(mine, keep));
    const real = mine.filter(u => !isVirus(u));
    return index([...(real.length ? real : mine)].sort((a, b) => unitValue(b) - unitValue(a))[0]);
  }

  /**
   * カードを選ぶ効果。
   * - 自分の手札・トリガーゾーンから選ぶのは、捨てる・代償であることが多いので、価値の低いもの
   * - 自分のデッキ・捨札から選ぶ（サーチ・回収）のと、相手のカードを選ぶ（ハンデス・破壊）のは、価値の高いもの
   */
  private pickCard(req: DecisionRequest, me: Player): number {
    const pass = req.specs.findIndex(s => s.kind === 'pass');
    const cands = req.specs.flatMap((s, i) => (s.kind === 'pick' && s.card ? [{ i, c: s.card }] : []));
    if (cands.length === 0) return pass >= 0 ? pass : 0;
    const inMine = (c: Card): boolean => me.hand.some(h => h.id === c.id) || me.trigger.some(t => t.id === c.id);
    const score = (c: Card): number => (c.owner.id === me.id && inMine(c) ? -keepValue(c) : keepValue(c));
    return [...cands].sort((a, b) => score(b.c) - score(a.c))[0]?.i ?? 0;
  }
}
