/**
 * 観測（Observation）のエンコード。
 * 手番プレイヤー視点で、見えている情報だけを数値ベクトルに変換する。
 * 相手の手札・伏せトリガー・デッキの中身は含めない（枚数のみ）。
 */
import catalog from '@/game-data/catalog';
import type { Core } from '@/package/core/index';
import type { Player } from '@/package/core/class/Player';
import { Card, Intercept, Unit } from '@/package/core/class/card';
import type { KeywordEffect } from '@/submodule/suit/types';

/**
 * カードIDの語彙。0 はパディング、1 は「不明（伏せカード・語彙にないカード）」。
 *
 * 語彙は学習済みモデルの埋め込み表と1対1に対応するため、チェックポイントに保存し、
 * 推論・学習再開時には setVocab() で同じ並びに固定する。カタログにカードが追加されても
 * 既存モデルのインデックスはずれない（追加カードは UNKNOWN_CARD として扱われる）。
 */
export const UNKNOWN_CARD = 1;
let vocabIds: string[] = [...catalog.keys()].sort();
let vocab = new Map<string, number>(vocabIds.map((id, i) => [id, i + 2]));

/** 現在の語彙（埋め込みの並び順） */
export function getVocab(): readonly string[] {
  return vocabIds;
}

/** 語彙を固定する。観測を作る前に呼ぶこと */
export function setVocab(ids: readonly string[]): void {
  vocabIds = [...ids];
  vocab = new Map<string, number>(vocabIds.map((id, i) => [id, i + 2]));
}

/** 現在の語彙のうち、カタログに存在しないカードID（カードが削除・改名された場合） */
export function missingFromCatalog(): string[] {
  return vocabIds.filter(id => !catalog.has(id));
}

/** 現在のカタログのうち、語彙に含まれないカードID（モデルが知らないカード） */
export function unknownToVocab(): string[] {
  return [...catalog.keys()].filter(id => !vocab.has(id));
}

export const ZONES = ['myHand', 'myField', 'myTrigger', 'oppField', 'oppTrigger', 'myJoker', 'other'] as const;
export type Zone = (typeof ZONES)[number];

const TYPES = ['unit', 'advanced_unit', 'intercept', 'trigger', 'joker', 'virus'] as const;
const KEYWORDS: KeywordEffect[] = [
  '行動制限',
  '不屈',
  '貫通',
  '加護',
  '次元干渉',
  '呪縛',
  '不滅',
  '秩序の盾',
  '沈黙',
  '強制防御',
  '攻撃禁止',
  '防御禁止',
  '破壊効果耐性',
  '狂戦士',
  '固着',
];

/** 1エンティティ（カード）あたりの特徴量次元 */
export const ENTITY_DIM = ZONES.length + TYPES.length + 7 + 6 + KEYWORDS.length;
export const GLOBAL_DIM = 20;
export const MAX_ENTITIES = 48;

export const CONTEXTS = ['main', 'unit', 'card', 'option', 'block', 'intercept', 'mulligan'] as const;
export type DecisionContext = (typeof CONTEXTS)[number];

export const ACTION_KINDS = [
  'drive',
  'evolve',
  'override',
  'triggerSet',
  'attack',
  'boot',
  'joker',
  'withdraw',
  'turnEnd',
  'pick',
  'pass',
  'mulliganRetry',
  'mulliganKeep',
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];
export const MAX_OPTION_INDEX = 4;
export const CANDIDATE_DIM = ACTION_KINDS.length + MAX_OPTION_INDEX + 1;

export interface Observation {
  /** 意思決定の文脈 */
  ctx: number;
  /** 盤面全体の特徴量 */
  g: number[];
  /** エンティティのカードID（語彙インデックス） */
  eid: number[];
  /** エンティティの特徴量 */
  ef: number[][];
  /** 候補ごとの特徴量 */
  cf: number[][];
  /** 候補が参照するエンティティのインデックス（-1 は参照なし） */
  cref: number[];
  /** 2つ目の参照（進化元・オーバーライドの重ねるカード）。-1 は参照なし */
  cref2: number[];
}

export interface CandidateSpec {
  kind: ActionKind;
  /** 参照するカード（エンティティとして登録されていなければ追加される） */
  card?: Card;
  /** 2つ目に参照するカード（進化元など） */
  card2?: Card;
  /** option 選択時の選択肢番号 */
  optionIndex?: number;
}

const oneHot = (n: number, i: number): number[] => {
  const v: number[] = Array.from({ length: n }, () => 0);
  if (i >= 0 && i < n) v[i] = 1;
  return v;
};

/** カタログ上の値（Lv に応じた BP） */
function catalogBP(card: Card): number {
  const bp = card.catalog.bp;
  if (!bp) return 0;
  return bp[Math.min(Math.max(card.lv, 1), 3) - 1] ?? 0;
}

/**
 * ゲームのルール上、カードの状態（BP の増減・行動権・キーワードなど）が意味を持つのはフィールドのユニットだけで、
 * 手札・トラッシュなどのユニットはただのカードとして扱われる。
 * エンジンの内部では、フィールドを離れたユニットの BP が 0 に戻っていたり、Delta が残っていたりするため、
 * フィールド外のカードはカタログの値だけを使う（コストは手札でのみ増減を反映する）。
 */
function cardState(card: Card): { cost: number; bp: number; unit: Unit | undefined } {
  const owner = card.owner;
  const fieldUnit = card instanceof Unit && owner.field.some(u => u.id === card.id) ? card : undefined;
  const inHand = owner.hand.some(c => c.id === card.id);
  return {
    cost: inHand || fieldUnit ? card.currentCost : card.catalog.cost,
    bp: fieldUnit ? fieldUnit.currentBP : catalogBP(card),
    unit: fieldUnit,
  };
}

function entityFeatures(card: Card | undefined, zone: Zone): number[] {
  const z = oneHot(ZONES.length, ZONES.indexOf(zone));
  if (!card) {
    // 伏せカード：ゾーン以外は不明
    return [...z, ...Array.from({ length: ENTITY_DIM - ZONES.length }, () => 0)];
  }
  const cat = card.catalog;
  const { cost, bp, unit } = cardState(card);
  const intercept = card instanceof Intercept ? card : undefined;
  return [
    ...z,
    ...oneHot(TYPES.length, TYPES.findIndex(t => t === cat.type)),
    ...oneHot(7, cat.color),
    cost / 10,
    bp / 10000,
    card.lv / 3,
    unit?.active ? 1 : 0,
    unit?.isBooted ? 1 : 0,
    intercept?.revealed ? 1 : 0,
    ...KEYWORDS.map(k => (unit?.hasKeyword(k) ? 1 : 0)),
  ];
}

export class ObservationBuilder {
  private eid: number[] = [];
  private ef: number[][] = [];
  private index = new Map<string, number>();

  constructor(
    private core: Core,
    private me: Player
  ) {
    const opp = core.players.find(p => p.id !== me.id);
    me.hand.forEach(c => this.add(c, 'myHand'));
    me.field.forEach(c => this.add(c, 'myField'));
    me.trigger.forEach(c => this.add(c, 'myTrigger'));
    me.joker.card.forEach(c => this.add(c, 'myJoker'));
    opp?.field.forEach(c => this.add(c, 'oppField'));
    opp?.trigger.forEach(c => {
      // 公開済みインターセプト以外は伏せ情報として扱う
      if (c instanceof Intercept && c.revealed) this.add(c, 'oppTrigger');
      else this.addHidden(c.id, 'oppTrigger');
    });
  }

  private add(card: Card, zone: Zone): number {
    const existing = this.index.get(card.id);
    if (existing !== undefined) return existing;
    if (this.eid.length >= MAX_ENTITIES) return -1;
    const i = this.eid.length;
    this.eid.push(vocab.get(card.catalogId) ?? UNKNOWN_CARD);
    this.ef.push(entityFeatures(card, zone));
    this.index.set(card.id, i);
    return i;
  }

  private addHidden(id: string, zone: Zone): void {
    if (this.eid.length >= MAX_ENTITIES) return;
    this.index.set(id, this.eid.length);
    this.eid.push(UNKNOWN_CARD);
    this.ef.push(entityFeatures(undefined, zone));
  }

  private globals(): number[] {
    const core = this.core;
    const me = this.me;
    const opp = core.players.find(p => p.id !== me.id);
    const isMyTurn = core.turn > 0 && core.getTurnPlayer().id === me.id ? 1 : 0;
    const isFirst = core.players[core.firstPlayerIndex]?.id === me.id ? 1 : 0;
    return [
      me.life.current / 8,
      (opp?.life.current ?? 0) / 8,
      me.cp.current / 12,
      me.cp.max / 12,
      (opp?.cp.max ?? 0) / 12,
      core.round / 10,
      isMyTurn,
      isFirst,
      me.hand.length / 7,
      (opp?.hand.length ?? 0) / 7,
      me.deck.length / 40,
      (opp?.deck.length ?? 0) / 40,
      me.trigger.length / 4,
      (opp?.trigger.length ?? 0) / 4,
      me.joker.gauge / 100,
      (opp?.joker.gauge ?? 0) / 100,
      me.trash.length / 40,
      (opp?.trash.length ?? 0) / 40,
      me.field.length / 5,
      (opp?.field.length ?? 0) / 5,
    ];
  }

  build(ctx: DecisionContext, candidates: CandidateSpec[]): Observation {
    const cf: number[][] = [];
    const cref: number[] = [];
    const cref2: number[] = [];
    for (const c of candidates) {
      const kind = oneHot(ACTION_KINDS.length, ACTION_KINDS.indexOf(c.kind));
      const opt = oneHot(MAX_OPTION_INDEX, c.optionIndex ?? -1);
      const isOpp = c.card && c.card.owner.id !== this.me.id ? 1 : 0;
      cf.push([...kind, ...opt, isOpp]);
      cref.push(c.card ? this.add(c.card, 'other') : -1);
      cref2.push(c.card2 ? this.add(c.card2, 'other') : -1);
    }
    return {
      ctx: CONTEXTS.indexOf(ctx),
      g: this.globals(),
      eid: this.eid,
      ef: this.ef,
      cf,
      cref,
      cref2,
    };
  }
}

export interface Dims {
  vocab: number;
  entity: number;
  global: number;
  candidate: number;
  contexts: number;
}

/** 現在の語彙に対応する入力次元 */
export function getDims(): Dims {
  return {
    vocab: vocabIds.length + 2,
    entity: ENTITY_DIM,
    global: GLOBAL_DIM,
    candidate: CANDIDATE_DIM,
    contexts: CONTEXTS.length,
  };
}
