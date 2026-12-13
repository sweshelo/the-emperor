/**
 * 観測（Observation）のエンコード。
 * 手番プレイヤー視点で、見えている情報だけを数値ベクトルに変換する。
 * 相手の手札・伏せトリガー・デッキの中身は含めない（枚数のみ）。
 */
import { readFileSync } from 'node:fs';
import catalog from '@/game-data/catalog';
import type { Core } from '@/package/core/index';
import type { Player } from '@/package/core/class/Player';
import { Card, Intercept, Unit } from '@/package/core/class/card';
import { Joker } from '@/package/core/class/card/Joker';
import type { KeywordEffect } from '@/submodule/suit/types';
import { cardEvents, commonEvents, internalEvents } from '@/game-data/effects/schema/events';
import type { Knowledge } from './knowledge';
import { CARD_TEXT_DIM } from './card-text';

/** 現在の観測フォーマットのバージョン。入力の形を変えたら上げる（古いチェックポイントとの取り違え防止） */
export const LATEST_OBS_VERSION = 6;
/**
 * 実際に使う観測フォーマットのバージョン。
 * 環境変数 ML_OBS_VERSION で古い形（4 以上）を指定でき、古いチェックポイントでもそのまま対戦・評価・学習の再開ができる。
 * 新しい形は列を末尾に足すだけにしているので、古い形は「その版より後に足した列を除いたもの」になる（ADDED_IN）。
 */
export const OBS_VERSION = (() => {
  const raw = process.env.ML_OBS_VERSION;
  if (!raw) return LATEST_OBS_VERSION;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < 4 || v > LATEST_OBS_VERSION) throw new Error(`invalid ML_OBS_VERSION: ${raw}`);
  return v;
})();
/** 列（エンティティのゾーン・盤面特徴量）を足した版。ここに無い列は v4 からある */
export const ADDED_IN: Readonly<Record<string, number>> = {
  // v5: 消滅ゾーン（ヘブンズドラゴンのように消滅したカードを参照する効果がある）と紫ゲージ
  'zone:myDelete': 5,
  'zone:oppDelete': 5,
  'zone:oppJoker': 5,
  'g:myPurple': 5,
  'g:oppPurple': 5,
  'g:myDelete': 5,
  'g:oppDelete': 5,
  // v6: 候補の種類に「手札を捨てる」（価値のある時だけ出る。ガープの回収・至上のコレクターの種族など）
  'kind:discard': 6,
};
const inVersion = (name: string): boolean => (ADDED_IN[name] ?? 4) <= OBS_VERSION;

/**
 * カードIDの語彙。0 はパディング、1 は「不明（伏せカード・語彙にないカード）」。
 *
 * 語彙は学習済みモデルの埋め込み表と1対1に対応するため、チェックポイントに保存する。
 * 学習の再開・解析・対戦では、環境変数 ML_VOCAB に語彙ファイル（カードIDの JSON 配列）を渡して同じ並びに固定する。
 * カタログにカードが追加されても既存モデルのインデックスはずれない（追加カードは UNKNOWN_CARD として扱われる）。
 */
function loadVocab(): string[] {
  const path = process.env.ML_VOCAB;
  if (!path) return [...catalog.keys()].sort();
  const ids: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  if (!Array.isArray(ids) || !ids.every(x => typeof x === 'string')) throw new Error(`invalid vocab file: ${path}`);
  return ids;
}
export const VOCAB_IDS: readonly string[] = loadVocab();
const vocab = new Map<string, number>(VOCAB_IDS.map((id, i) => [id, i + 2]));
export const VOCAB_SIZE = VOCAB_IDS.length + 2;
export const UNKNOWN_CARD = 1;
/** 語彙の指紋。カードが増減したらチェックポイントと取り違えないよう次元情報に含める */
export const VOCAB_HASH = Bun.hash(VOCAB_IDS.join(',')).toString(16);

/** 語彙のうち、カタログに存在しないカードID（カードが削除・改名された場合） */
export function missingFromCatalog(): string[] {
  return VOCAB_IDS.filter(id => !catalog.has(id));
}

/** カタログのうち、語彙に含まれないカードID（モデルが知らないカード） */
export function unknownToVocab(): string[] {
  return [...catalog.keys()].filter(id => !vocab.has(id));
}

/**
 * v4: 「カードIDを伏せる」カード。新カードへの汎化を測るため、指定したカードはID埋め込みを使わず
 * 構造化効果とテキストだけで表す（eid は不明扱い、fid は本来の行）。
 * ML_HOLDOUT_CARDS にカンマ区切りの ID を指定する。
 */
const HOLDOUT = new Set(
  (process.env.ML_HOLDOUT_CARDS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);
export const holdoutCards = (): ReadonlySet<string> => HOLDOUT;

const ALL_ZONES = [
  'myHand',
  'myField',
  'myTrigger',
  'oppField',
  'oppTrigger',
  'myJoker',
  'other',
  // v2: 種類ごとに集約したゾーン（count 特徴量に枚数）
  'myDeck',
  'myTrash',
  'oppTrash',
  // v3: 記録係（knowledge.ts）による相手カードの判明情報
  'oppHandKnown',
  'oppSeen',
  // v5: 消滅ゾーン（種類ごとに集約）
  'myDelete',
  'oppDelete',
  // v5: 相手のジョーカー。公開されるのはキャラクターと要求ゲージ量だけなので、
  // 判明していなければ、同じキャラ・ゲージ量のジョーカー全てを候補として count = 1/候補数 で並べる
  'oppJoker',
] as const;
export type Zone = (typeof ALL_ZONES)[number];
/** 観測に使うゾーン（ML_OBS_VERSION が古ければ、その版に無いゾーンを除く） */
export const ZONES: readonly Zone[] = ALL_ZONES.filter(z => inVersion(`zone:${z}`));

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
/** 効果解決の起点になったイベント種別（選択を求めている効果の文脈） */
const EVENTS: string[] = [...cardEvents, ...commonEvents, ...internalEvents];

/** 末尾の2つは v2 で追加: 集約枚数 / 選択を求めている効果元カードか */
export const ENTITY_DIM = ZONES.length + TYPES.length + 7 + 6 + KEYWORDS.length + 2;

/**
 * 各列の名前（entityFeatures / globals と同じ並び）。
 * 観測の形が変わったチェックポイントを引き継ぐとき、同じ名前の列の重みを写すのに使う（python/coj_ml/checkpoint.py の upgrade）。
 */
export const ENTITY_COLUMNS: readonly string[] = [
  ...ZONES.map(z => `zone:${z}`),
  ...TYPES.map(t => `type:${t}`),
  ...Array.from({ length: 7 }, (_, i) => `color:${i}`),
  'cost',
  'bp',
  'lv',
  'active',
  'booted',
  'revealed',
  ...KEYWORDS.map(k => `kw:${k}`),
  'count',
  'isSource',
];
const BASE_GLOBAL_COLUMNS = [
  'myLife',
  'oppLife',
  'myCp',
  'myCpMax',
  'oppCpMax',
  'round',
  'isMyTurn',
  'isFirst',
  'myHand',
  'oppHand',
  'myDeck',
  'oppDeck',
  'myTrigger',
  'oppTrigger',
  'myJokerGauge',
  'oppJokerGauge',
  'myTrash',
  'oppTrash',
  'myField',
  'oppField',
].map(n => `g:${n}`);
/** v5 で足した盤面特徴量（末尾に並ぶ） */
const V5_GLOBAL_COLUMNS = ['g:myPurple', 'g:oppPurple', 'g:myDelete', 'g:oppDelete'].filter(inVersion);
export const GLOBAL_COLUMNS: readonly string[] = [
  ...BASE_GLOBAL_COLUMNS,
  ...EVENTS.map(e => `event:${e}`),
  'g:promptHasSource',
  'g:promptSourceMine',
  'g:knownOppHand',
  'g:hiddenOppTrigger',
  ...V5_GLOBAL_COLUMNS,
];
export const GLOBAL_DIM = GLOBAL_COLUMNS.length;
export const MAX_ENTITIES = 128;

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
/**
 * 手札を捨てる候補。v5 以前の観測には含めない（ルール型の相手だけが使う）。v6 から候補の種類の末尾に足す
 * （古い版では候補の次元が変わらないので、既存のチェックポイントがそのまま読める）
 */
export type ExtraActionKind = 'discard';
export type CandidateKind = ActionKind | ExtraActionKind;
/** 観測に discard の候補が入るか（v6 以上） */
export const DISCARD_IN_OBS = inVersion('kind:discard');
/** 観測の候補の種類（one-hot の並び） */
export const OBS_KINDS: readonly CandidateKind[] = DISCARD_IN_OBS ? [...ACTION_KINDS, 'discard'] : ACTION_KINDS;
export const MAX_OPTION_INDEX = 4;
export const CANDIDATE_DIM = OBS_KINDS.length + MAX_OPTION_INDEX + 1;

export interface Observation {
  /** 意思決定の文脈 */
  ctx: number;
  /** 盤面全体の特徴量 */
  g: number[];
  /** エンティティのカードID（語彙インデックス） */
  /** ID 埋め込み用のインデックス（伏せ対象のカードは不明扱い） */
  eid: number[];
  /** 特徴表（構造化効果・テキスト埋め込み）の行。伏せ対象でも本来のカードを指す */
  fid: number[];
  /** エンティティの特徴量 */
  ef: number[][];
  /** 候補ごとの特徴量 */
  cf: number[][];
  /** 候補が参照するエンティティのインデックス（-1 は参照なし） */
  cref: number[];
  /** 2つ目の参照（進化元・オーバーライドの重ねるカード）。-1 は参照なし */
  cref2: number[];
  /** 選択を求めている効果元カードのエンティティ（-1 はなし） */
  src: number;
  /**
   * 有利さの式の材料（potential.ts の POTENTIAL_FEATURES）。モデルの入力には使わない。
   * 環境変数 ML_POTENTIAL_FEATURES=1 のときだけ付ける（係数の当てはめ用）
   */
  pf?: number[];
}

/** 補助課題の正解ラベル（観測とは別に、学習側にだけ渡す） */
export interface AuxTargets {
  /** 相手の今の非公開カード（未判明の手札・伏せトリガー）の種類 */
  h: number[];
  /** 相手のまだ正体を知らない残りカード全体（手札・伏せ・山札）。1 枚ごと */
  d: number[];
}

/** prompt で選択を求めている効果の文脈 */
export interface PromptContext {
  /** 効果元のカード */
  source?: Card;
  /** 効果の起点になったイベント（drive, attack, turnStart ...） */
  event?: string;
  /** 選択のタイトル（選略の名前など。効果元が分からない時の手がかり。観測には入れない） */
  title?: string;
}

export interface CandidateSpec {
  kind: CandidateKind;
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
function catalogBP(card: Card, lv: number = card.lv): number {
  const bp = card.catalog.bp;
  if (!bp) return 0;
  return bp[Math.min(Math.max(lv, 1), 3) - 1] ?? 0;
}

/**
 * ゲームのルール上、カードの状態（BP の増減・行動権・キーワードなど）が意味を持つのはフィールドのユニットだけで、
 * 手札・トラッシュなどのユニットはただのカードとして扱われる。
 * エンジンの内部では、フィールドを離れたユニットの BP が 0 に戻っていたり、Delta が残っていたりするため、
 * フィールド外のカードはカタログの値だけを使う（コストは手札でのみ増減を反映する）。
 */
function cardState(card: Card, catalogOnly: boolean): { cost: number; bp: number; lv: number; unit: Unit | undefined } {
  // 種類ごとに集約したエンティティ（デッキ残り・捨札・相手が見せたカード）はカードの種類を表すので、
  // 代表に選ばれたインスタンスの状態（Lv・フィールドでの BP 増減など）は使わない。
  // 相手の伏せゾーン（手札・伏せトリガー）で正体だけが判明しているカードも、Lv やコスト増減は見えないので同じ扱い
  if (catalogOnly) return { cost: card.catalog.cost, bp: catalogBP(card, 1), lv: 1, unit: undefined };
  const owner = card.owner;
  const fieldUnit = card instanceof Unit && owner.field.some(u => u.id === card.id) ? card : undefined;
  const inHand = owner.hand.some(c => c.id === card.id);
  return {
    cost: inHand || fieldUnit ? card.currentCost : card.catalog.cost,
    bp: fieldUnit ? fieldUnit.currentBP : catalogBP(card),
    lv: card.lv,
    unit: fieldUnit,
  };
}

type CatalogEntry = Card['catalog'];

/** カタログの値だけで作る特徴量（盤面の状態を持たないカード: 集約・判明済みの伏せカード・ジョーカーの候補） */
function catalogEntityFeatures(cat: CatalogEntry, zone: Zone, count: number): number[] {
  const bp = cat.bp?.[0] ?? 0;
  return [
    ...oneHot(ZONES.length, ZONES.indexOf(zone)),
    ...oneHot(TYPES.length, TYPES.findIndex(t => t === cat.type)),
    ...oneHot(7, cat.color),
    cat.cost / 10,
    bp / 10000,
    1 / 3,
    0,
    0,
    0,
    ...KEYWORDS.map(() => 0),
    count / 3,
    0, // isSource（build で設定）
  ];
}

/** ジョーカーの公開情報（キャラクター・要求ゲージ量）→ 当てはまるジョーカーのカタログ ID */
const JOKER_CANDIDATES: ReadonlyMap<string, readonly string[]> = (() => {
  const m = new Map<string, string[]>();
  for (const [id, c] of catalog) {
    if (c.type !== 'joker') continue;
    const key = `${c.name}|${c.gauge ?? ''}`;
    const list = m.get(key);
    if (list) list.push(id);
    else m.set(key, [id]);
  }
  return m;
})();

/** 公開情報から見た、相手のジョーカーの候補（判明していないとき） */
export function jokerCandidates(catalogId: string): readonly string[] {
  const cat = catalog.get(catalogId);
  if (!cat) return [catalogId];
  return JOKER_CANDIDATES.get(`${cat.name}|${cat.gauge ?? ''}`) ?? [catalogId];
}

function entityFeatures(card: Card | undefined, zone: Zone, count: number = 1, catalogOnly: boolean = false): number[] {
  const z = oneHot(ZONES.length, ZONES.indexOf(zone));
  if (!card) {
    // 伏せカード：ゾーン以外は不明
    return [...z, ...Array.from({ length: ENTITY_DIM - ZONES.length }, () => 0)];
  }
  if (catalogOnly) return catalogEntityFeatures(card.catalog, zone, count);
  const cat = card.catalog;
  const { cost, bp, lv, unit } = cardState(card, catalogOnly);
  const intercept = !catalogOnly && card instanceof Intercept ? card : undefined;
  return [
    ...z,
    ...oneHot(TYPES.length, TYPES.findIndex(t => t === cat.type)),
    ...oneHot(7, cat.color),
    cost / 10,
    bp / 10000,
    lv / 3,
    unit?.active ? 1 : 0,
    unit?.isBooted ? 1 : 0,
    intercept?.revealed ? 1 : 0,
    ...KEYWORDS.map(k => (unit?.hasKeyword(k) ? 1 : 0)),
    count / 3,
    0, // isSource（build で設定）
  ];
}

const SOURCE_FLAG = ENTITY_DIM - 1;

export class ObservationBuilder {
  private eid: number[] = [];
  private fid: number[] = [];
  private ef: number[][] = [];
  private index = new Map<string, number>();

  private opp: Player | undefined;
  private knownOppHand = 0;
  private hiddenOppTrigger = 0;

  constructor(
    private core: Core,
    private me: Player,
    private knowledge?: Knowledge
  ) {
    const opp = core.players.find(p => p.id !== me.id);
    this.opp = opp;
    me.hand.forEach(c => this.add(c, 'myHand'));
    me.field.forEach(c => this.add(c, 'myField'));
    me.trigger.forEach(c => this.add(c, 'myTrigger'));
    me.joker.card.forEach(c => this.add(c, 'myJoker'));
    opp?.field.forEach(c => this.add(c, 'oppField'));
    opp?.trigger.forEach(c => {
      // 公開済み・判明済み以外は伏せ情報として扱う
      if (c instanceof Intercept && c.revealed) this.add(c, 'oppTrigger');
      else if (this.isKnown(c)) this.add(c, 'oppTrigger', 1, c.id, true);
      else {
        this.hiddenOppTrigger++;
        this.addHidden(c.id, 'oppTrigger');
      }
    });
    // 相手の手札のうち、正体が判明しているカード（公開効果・バウンス等）
    opp?.hand.forEach(c => {
      if (!this.isKnown(c)) return;
      this.knownOppHand++;
      this.add(c, 'oppHandKnown', 1, c.id, true);
    });
  }

  /**
   * 相手のジョーカー。判明していなければ、公開情報（キャラ・要求ゲージ量）が同じ候補を確率つきで並べる。
   * 相手がジョーカーを使った事実は対戦サーバの Sync に含まれず、対戦時に再現できないため、使われても判明扱いにはしない
   * （学習時と対戦時で観測を揃える。tests/shadow.test.ts）
   */
  private addOppJoker(card: Card): void {
    if (this.isKnown(card)) {
      this.add(card, 'oppJoker', 1, card.id, true);
      return;
    }
    const candidates = jokerCandidates(card.catalogId);
    for (const id of candidates) {
      const cat = catalog.get(id);
      if (!cat) continue;
      this.addCatalog(id, cat, 'oppJoker', 1 / candidates.length, `oppJoker:${card.id}:${id}`);
    }
  }

  /** カードのインスタンスを持たない、カタログ上のカードを登録する（ジョーカーの候補） */
  private addCatalog(catalogId: string, cat: CatalogEntry, zone: Zone, count: number, key: string): void {
    if (this.index.has(key) || this.eid.length >= MAX_ENTITIES) return;
    const row = vocab.get(catalogId) ?? UNKNOWN_CARD;
    this.index.set(key, this.eid.length);
    this.eid.push(HOLDOUT.has(catalogId) ? UNKNOWN_CARD : row);
    this.fid.push(row);
    this.ef.push(catalogEntityFeatures(cat, zone, count));
  }

  private isKnown(card: Card): boolean {
    return this.knowledge?.isKnown(this.me.id, card) ?? false;
  }

  /**
   * 補助課題の正解ラベル: 相手の非公開カード（未判明の手札・伏せトリガー）の語彙インデックス。
   * 観測（判断の入力）には絶対に含めないこと。
   */
  hiddenTargets(): number[] {
    const opp = this.opp;
    if (!opp) return [];
    const ids = new Set<number>();
    for (const c of [...opp.hand, ...opp.trigger]) {
      if (this.isKnown(c) || (c instanceof Intercept && c.revealed)) continue;
      ids.add(vocab.get(c.catalogId) ?? UNKNOWN_CARD);
    }
    return [...ids];
  }

  /**
   * 補助課題（v5）の正解ラベル: 相手の「まだ正体を知らない」残りカード全体（手札・伏せトリガー・山札）の
   * 語彙インデックスを 1 枚ごとに並べたもの（同じカードは枚数ぶん繰り返す）。
   * これを当てる課題が、相手デッキの主軸の推定になる。観測には絶対に含めないこと。
   */
  deckTargets(): number[] {
    const opp = this.opp;
    if (!opp) return [];
    const out: number[] = [];
    for (const c of [...opp.hand, ...opp.trigger, ...opp.deck]) {
      if (this.isKnown(c) || (c instanceof Intercept && c.revealed)) continue;
      out.push(vocab.get(c.catalogId) ?? UNKNOWN_CARD);
    }
    return out;
  }

  /** 補助課題の正解ラベル一式（h: 今の非公開カード、d: 残りカード全体） */
  auxTargets(): AuxTargets {
    return { h: this.hiddenTargets(), d: this.deckTargets() };
  }

  private add(card: Card, zone: Zone, count: number = 1, key: string = card.id, catalogOnly: boolean = false): number {
    const existing = this.index.get(key);
    if (existing !== undefined) return existing;
    if (this.eid.length >= MAX_ENTITIES) return -1;
    const i = this.eid.length;
    const row = vocab.get(card.catalogId) ?? UNKNOWN_CARD;
    this.eid.push(HOLDOUT.has(card.catalogId) ? UNKNOWN_CARD : row);
    this.fid.push(row);
    this.ef.push(entityFeatures(card, zone, count, catalogOnly));
    this.index.set(key, i);
    return i;
  }

  /** 同じカードを1エンティティにまとめて登録する（デッキ残り・捨札） */
  private addAggregated(cards: Card[], zone: Zone): void {
    const groups = new Map<string, { card: Card; count: number }>();
    for (const c of cards) {
      const g = groups.get(c.catalogId);
      if (g) g.count++;
      else groups.set(c.catalogId, { card: c, count: 1 });
    }
    // 集約エンティティは個々のカードとは別物として、ゾーン×カード種類をキーにする
    for (const [catalogId, { card, count }] of groups) this.add(card, zone, count, `${zone}:${catalogId}`, true);
  }

  private addHidden(id: string, zone: Zone): void {
    if (this.eid.length >= MAX_ENTITIES) return;
    this.index.set(id, this.eid.length);
    this.eid.push(UNKNOWN_CARD);
    this.fid.push(UNKNOWN_CARD);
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

  /** v5 の盤面特徴量（V5_GLOBAL_COLUMNS と同じ並び）。紫ゲージは 0〜5 */
  private v5Globals(): number[] {
    const me = this.me;
    const opp = this.opp;
    const values: Record<string, number> = {
      'g:myPurple': (me.purple ?? 0) / 5,
      'g:oppPurple': (opp?.purple ?? 0) / 5,
      'g:myDelete': me.delete.length / 20,
      'g:oppDelete': (opp?.delete.length ?? 0) / 20,
    };
    return V5_GLOBAL_COLUMNS.map(c => values[c] ?? 0);
  }

  build(ctx: DecisionContext, candidates: CandidateSpec[], prompt: PromptContext = {}): Observation {
    // 効果元カード（盤面にあれば既存エンティティ、無ければ追加）
    const src = prompt.source ? this.add(prompt.source, 'other') : -1;
    const srcFeatures = src >= 0 ? this.ef[src] : undefined;
    if (srcFeatures) srcFeatures[SOURCE_FLAG] = 1;

    const cf: number[][] = [];
    const cref: number[] = [];
    const cref2: number[] = [];
    for (const c of candidates) {
      const kind = oneHot(OBS_KINDS.length, OBS_KINDS.findIndex(k => k === c.kind));
      const opt = oneHot(MAX_OPTION_INDEX, c.optionIndex ?? -1);
      const isOpp = c.card && c.card.owner.id !== this.me.id ? 1 : 0;
      cf.push([...kind, ...opt, isOpp]);
      cref.push(c.card ? this.add(c.card, 'other') : -1);
      cref2.push(c.card2 ? this.add(c.card2, 'other') : -1);
    }

    // 盤面・候補の後に、残り枠でデッキ残り（自分は中身を知っている）と捨札（公開情報）を入れる
    const opp = this.opp;
    // 相手がこれまでに見せたカード（インスタンス単位で重複なく集計）
    // ジョーカーは oppJoker で表す（v4 の観測を変えないためにも除く）
    if (opp && this.knowledge)
      this.addAggregated(
        this.knowledge.knownCardsOf(this.me.id, opp).filter(c => !(c instanceof Joker)),
        'oppSeen'
      );
    this.addAggregated(this.me.deck, 'myDeck');
    this.addAggregated(this.me.trash, 'myTrash');
    if (opp) this.addAggregated(opp.trash, 'oppTrash');
    if (ZONES.includes('myDelete')) this.addAggregated(this.me.delete, 'myDelete');
    if (opp && ZONES.includes('oppDelete')) this.addAggregated(opp.delete, 'oppDelete');
    // 相手のジョーカーの候補（候補の参照より後に入れ、エンティティの上限で候補の参照を押し出さない）
    if (opp && ZONES.includes('oppJoker')) opp.joker.card.forEach(j => this.addOppJoker(j));

    const promptGlobals = [
      ...oneHot(EVENTS.length, prompt.event ? EVENTS.indexOf(prompt.event) : -1),
      prompt.source ? 1 : 0,
      prompt.source && prompt.source.owner.id === this.me.id ? 1 : 0,
      this.knownOppHand / 7,
      this.hiddenOppTrigger / 4,
      ...this.v5Globals(),
    ];
    return {
      ctx: CONTEXTS.indexOf(ctx),
      g: [...this.globals(), ...promptGlobals],
      src,
      eid: this.eid,
      fid: this.fid,
      ef: this.ef,
      cf,
      cref,
      cref2,
    };
  }
}

/**
 * チェックポイントの引き継ぎ用の列の名前（DIMS とは別に渡す。DIMS は一致の確認に使うため）。
 * addedIn に載っている列は、その版より前のチェックポイントには無い
 */
export const LAYOUT = {
  obsVersion: OBS_VERSION,
  latestObsVersion: LATEST_OBS_VERSION,
  entity: ENTITY_COLUMNS,
  global: GLOBAL_COLUMNS,
  /** 候補の特徴量の列（種類の one-hot・選択肢番号・相手のカードか） */
  candidate: [
    ...OBS_KINDS.map(k => `kind:${k}`),
    ...Array.from({ length: MAX_OPTION_INDEX }, (_, i) => `opt:${i}`),
    'cand:isOpp',
  ],
  addedIn: ADDED_IN,
};

export const DIMS = {
  obsVersion: OBS_VERSION,
  vocab: VOCAB_SIZE,
  vocabHash: VOCAB_HASH,
  cardStruct: CARD_TEXT_DIM,
  entity: ENTITY_DIM,
  global: GLOBAL_DIM,
  candidate: CANDIDATE_DIM,
  contexts: CONTEXTS.length,
};
