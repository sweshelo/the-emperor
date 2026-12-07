/**
 * カードテキストの構造化（ルールベースのパーサ）。
 *
 * COJ のカードテキストは定型句で書かれているため、正規表現で
 * 「発動タイミング × 効果の種類 × 対象 × 選び方 × 数値 × 条件」を取り出せる。
 * テキストだけを入力にするので、未実装カード・新カード・効果変更にもそのまま追従できる。
 *
 * 精度は ml/tools/parse-card-text.ts で、効果実装コードの静的解析結果と突き合わせて検証する。
 */

export const TIMINGS = [
  'continuous', // タイミング句のない常在効果（「あなたのユニットのBPを+1000する」等）
  'drive',
  'attack',
  'block',
  'battle',
  'battleWin',
  'break',
  'overclock',
  'clockup',
  'playerAttackSuccess',
  'playerAttackReceived',
  'turnStart',
  'turnEnd',
  'boot',
  'intercept',
  'handes',
  'other',
] as const;
export type Timing = (typeof TIMINGS)[number];

/** タイミングの主語（誰に起きた出来事か） */
export const SUBJECTS = ['self', 'ally', 'enemy', 'any', 'none'] as const;
export type Subject = (typeof SUBJECTS)[number];

export const EFFECTS = [
  'destroy',
  'bounce',
  'banish', // 消滅
  'exile', // 除外
  'damage', // ユニットへのダメージ
  'lifeDamageOpp',
  'lifeDamageSelf',
  'lifeGain',
  'bpUp',
  'bpDown',
  'levelUp',
  'levelDown',
  'keywordGrant',
  'keywordRemove',
  'draw',
  'search', // デッキ・カタログから手札に加える
  'recycle', // 捨札から手札に加える
  'discardOpp',
  'discardSelf',
  'cpUp',
  'cpDown',
  'purple',
  'actionConsume',
  'actionRecover',
  'summon',
  'triggerDestroy',
  'deathCounter',
  'deckReturn',
  'costUp',
  'costDown',
  'create', // カードを作成する（選んだユニットのコピーを同じコスト・レベルで手札に生成。奪うわけではない）
  'jokerGauge',
  'virus',
  'cantBlockOrAttack',
] as const;
export type EffectKind = (typeof EFFECTS)[number];

export const SIDES = ['self', 'own', 'opp', 'all', 'none'] as const;
export type Side = (typeof SIDES)[number];

export const SELECTIONS = ['choose', 'random', 'every', 'self', 'none'] as const;
export type Selection = (typeof SELECTIONS)[number];

/** 能力が働く場所 */
export const ZONES = ['field', 'trigger', 'hand', 'trash'] as const;
export type Zone = (typeof ZONES)[number];

/** 見出しに書かれたメカニクス */
export const ABILITY_CLASSES = [
  'none',
  'boot', // 起動
  'miracle', // 奇跡（【神託】を消費）
  'reinforce', // 援軍（種族のカードを手札に加える）
  'generate', // ジェネレイト（自分の場にウィルスを出す）
  'force', // フォース（相手の場にウィルスを出す）
  'element', // エレメント（場の属性ごとに効果）
  'oppChoice', // 選告（対戦相手が選択肢を選ぶ）
  'rebirth', // 武身転生
] as const;
export type AbilityClass = (typeof ABILITY_CLASSES)[number];

/** 量が何に比例するか（［〜×N］） */
export const SCALINGS = [
  'none',
  'life', // ライフ・受けているライフダメージ
  'round',
  'purple',
  'unitCount', // フィールドのユニット数（種族限定含む）
  'handCount',
  'trashCount',
  'deckCount',
  'cost', // ユニットのコスト
  'bp', // ユニットの BP（破壊したユニットの BP 等）
  'other',
] as const;
export type Scaling = (typeof SCALINGS)[number];

/** BP の変え方。内部的にはどれも増減だが、倍・半減・入れ替えは量が盤面で決まる */
export const BP_MODES = ['none', 'add', 'multiply', 'halve', 'swap', 'set'] as const;
export type BpMode = (typeof BP_MODES)[number];

/** 持ち主にとって不利な効果の種類（自分側に向いたとき）。ネガティブ判定のルールベース用 */
const HARMFUL: ReadonlySet<EffectKind> = new Set<EffectKind>([
  'destroy',
  'triggerDestroy',
  'bounce',
  'banish',
  'exile',
  'damage',
  'bpDown',
  'levelDown',
  'keywordRemove',
  'discardSelf',
  'lifeDamageSelf',
  'cpDown',
  'actionConsume',
  'deathCounter',
  'deckReturn',
  'costUp',
  'cantBlockOrAttack',
]);
/** 持ち主にとって有利な効果の種類（相手側に向いたときは不利） */
const BENEFICIAL: ReadonlySet<EffectKind> = new Set<EffectKind>([
  'bpUp',
  'levelUp',
  'lifeGain',
  'cpUp',
  'actionRecover',
  'draw',
  'costDown',
]);

export const KEYWORDS = [
  '特殊召喚',
  'スピードムーブ',
  '貫通',
  '不屈',
  '加護',
  '沈黙',
  '呪縛',
  '秩序の盾',
  '防御禁止',
  '攻撃禁止',
  '固着',
  '複製',
  '無我の境地',
  '強制防御',
  '不滅',
  '消滅効果耐性',
  '破壊効果耐性',
  '次元干渉',
  '神託',
  'セレクトハック',
  '狂戦士',
  '進化禁止',
  'オーバーヒート',
  '沈黙効果耐性',
  '撤退禁止',
  '王の治癒力',
] as const;

export interface AbilityFeatures {
  /** 主たるタイミング（timings[0]） */
  timing: Timing;
  /** 「フィールドに出た時、または破壊された時」のように複数ある場合はすべて */
  timings: Timing[];
  subject: Subject;
  /** ターン開始・終了の場合、誰のターンか */
  turn: 'mine' | 'opp' | 'both' | 'none';
  /** 主語が種族などで限定されている（あなたの【昆虫】ユニットが〜） */
  subjectFiltered: boolean;
  effects: EffectKind[];
  side: Side;
  selection: Selection;
  /** 対象・枚数の最大値 */
  count: number;
  /** 「N体まで」「N枚まで」 */
  upTo: boolean;
  /** BP・ダメージ等の量の最大絶対値（BP は 1000 単位に正規化しない生値） */
  amount: number;
  /** ターン終了時まで等の期限付き */
  temporary: boolean;
  /** 「〜の場合」「ならば」などの条件付き */
  conditional: boolean;
  /** 紫ゲージの［▲N］［▼N］条件 */
  purpleGauge: number;
  /** 「以下の効果から1つを選び」の選択肢数 */
  options: number;
  /** レベル・コスト・BP による対象制限 */
  targetFiltered: boolean;
  /** 1ターンに1度 */
  oncePerTurn: boolean;
  keywords: string[];
  /** 能力が働く場所 */
  zone: Zone;
  /** 見出しのメカニクス */
  abilityClass: AbilityClass;
  /** ウィルス本体のように、場にいる限り常に持っている性質（付与ではない） */
  inherent: boolean;
  /** 使用回数の制限（「5回使用すると捨札にいく」）。なければ 0 */
  uses: number;
  /** effects のうち、カードの持ち主にとって不利なもの（代償・ウィルスの妨害など） */
  negative: EffectKind[];
  /** 「そうした場合」で、前の効果を実行できたときだけ発生する効果を含む */
  chained: boolean;
  /** 量が何に比例するか */
  scaling: Scaling;
  /** 誘発したユニットそのもの（「フィールドに出たユニット」「そのユニット」）が対象 */
  targetIsTrigger: boolean;
  bpMode: BpMode;
}

export interface CardMeta {
  type?: string;
}

export interface CardTextFeatures {
  abilities: AbilityFeatures[];
}

const TIMING_PATTERNS: [Timing, RegExp][] = [
  ['turnStart', /ターン開始時/],
  ['turnEnd', /ターン終了時/],
  ['playerAttackReceived', /プレイヤーアタックを受け/],
  ['playerAttackSuccess', /プレイヤーアタックに成功/],
  ['overclock', /オーバークロック/],
  ['clockup', /クロックアップ/],
  ['battleWin', /戦闘に勝利|戦闘によって[^、]*破壊した/],
  ['break', /破壊され/],
  ['drive', /(フィールドに|が)出(た|る)/],
  ['block', /ブロック(し|する)/],
  ['attack', /アタック(し|する|か)/],
  ['battle', /戦闘(し|する)/],
  ['intercept', /インターセプト(カード)?(の効果)?(が発動|を使用)/],
  ['handes', /手札を捨て/],
];

function timingOf(head: string): { timings: Timing[]; subject: Subject; turn: AbilityFeatures['turn'] } {
  const subject: Subject = head.startsWith('このユニット')
    ? 'self'
    : /^(あなたの|あなたが)/.test(head)
      ? 'ally'
      : /^(対戦相手|相手)/.test(head)
        ? 'enemy'
        : head.startsWith('ユニット') || head.startsWith('お互い')
          ? 'any'
          : 'none';
  const turn: AbilityFeatures['turn'] = /あなたのターン/.test(head)
    ? 'mine'
    : /(対戦相手|相手)のターン/.test(head)
      ? 'opp'
      : /ターン(開始|終了)/.test(head)
        ? 'both'
        : 'none';
  // プレイヤーアタック系は単なるアタックと重複検出しない
  const found = TIMING_PATTERNS.filter(([, re]) => re.test(head)).map(([t]) => t);
  const timings = found.filter(
    t => !(t === 'attack' && (found.includes('playerAttackReceived') || found.includes('playerAttackSuccess')))
  );
  return { timings: timings.length ? timings : ['other'], subject, turn };
}

/** 文頭の「〜した時、」「〜時、または〜時、」をタイミング句として切り出す。状態条件（〜の時）は除く */
function splitTimingClause(sentence: string): { clause: string; rest: string } | undefined {
  const segs = sentence.split('、');
  const taken: string[] = [];
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i] ?? '';
    const isEvent = /(時|たび|時に)$/.test(seg) && !/(の|いる|以上|以下|場合)時$/.test(seg);
    if (!isEvent) break;
    if (i > 0 && !/^(また|または|および|かつ)/.test(seg) && !/(時|たび)$/.test(seg)) break;
    taken.push(seg);
  }
  if (!taken.length) return undefined;
  return { clause: taken.join('、'), rest: segs.slice(taken.length).join('、') };
}

const EFFECT_PATTERNS: [EffectKind, RegExp][] = [
  ['triggerDestroy', /トリガーゾーンにあるカード[^。]*破壊/],
  ['destroy', /破壊する/],
  ['bounce', /手札に戻(す|る)/],
  ['banish', /消滅させる/],
  ['exile', /除外する/],
  ['lifeDamageOpp', /対戦相手に\s*[0-9０-９]+\s*ライフダメージ/],
  ['lifeDamageSelf', /あなたは\s*[0-9０-９]+\s*ライフダメージを受ける/],
  ['lifeGain', /ライフを\s*\+|ライフを[0-9０-９]+回復/],
  ['damage', /(?<!ライフ)ダメージを与える/],
  ['bpUp', /BP(を|は)\s*[+＋]|BPを\d倍|BPを入れ替/],
  ['bpDown', /BP(を|は)\s*[-－]|BPを1／2|BPを半|BPを入れ替/],
  ['levelUp', /レベルを\s*[+＋]|レベルを3にする|クロックアップさせる/],
  ['levelDown', /レベルを\s*[-－]|クロックダウン/],
  ['keywordRemove', /を取り除く/],
  ['keywordGrant', /】を与える|】と【[^】]+】を与える|効果を与える/],
  ['draw', /まで[^。]*カードを引く|カードを\s*[0-9０-９]+\s*枚引く|トリガーカードを[0-9０-９]+枚引く|インターセプトカードを[0-9０-９]+枚引く/],
  ['recycle', /捨札[^]*?手札に加える/],
  ['search', /デッキ[^]*?手札に加える|ランダムで手札に加える/],
  ['create', /作成する|作成し/],
  ['discardOpp', /対戦相手は(自分の)?手札を|対戦相手の手札を[^。]*(捨て|破壊)/],
  ['discardSelf', /あなたは手札を[^。]*捨てる/],
  ['cpUp', /CPを\s*[+＋]/],
  ['cpDown', /CPを\s*[-－]/],
  ['purple', /紫ゲージを/],
  ['actionConsume', /行動権を消費/],
  ['actionRecover', /行動権を回復/],
  ['summon', /【特殊召喚】する|フィールドに出す|【複製】する/],
  ['deathCounter', /デスカウンター/],
  ['deckReturn', /デッキに戻す/],
  ['costUp', /コスト(を|は)[^。]*?[+＋]\s*[0-9０-９［]/],
  ['costDown', /コスト(を|は)[^。]*?[-－]\s*[0-9０-９［]/],
  ['jokerGauge', /ジョーカーゲージ/],
  ['virus', /ウィルス/],
  ['cantBlockOrAttack', /アタックできない|ブロックできない/],
];

function sideOf(s: string): Side {
  if (/お互い|全ての|すべての/.test(s) && !/(あなた|対戦相手)の全て/.test(s)) return 'all';
  if (/対戦相手の(ユニット|行動済|トリガー|手札|捨札|デッキ|全て|【)|対戦相手に|対戦相手の[^。、]*ユニット/.test(s)) return 'opp';
  if (/このユニット(に|の|を)/.test(s) && !/このユニット以外/.test(s)) return 'self';
  if (/あなたの(ユニット|全て|【|手札|捨札|デッキ|フィールド)|あなたの[^。、]*ユニット/.test(s)) return 'own';
  if (/ユニット/.test(s)) return 'all';
  return 'none';
}

function selectionOf(s: string): Selection {
  if (/ランダム/.test(s)) return 'random';
  if (/選ぶ|選んで|選び/.test(s)) return 'choose';
  if (/全て|すべて|それぞれ/.test(s)) return 'every';
  if (/このユニット/.test(s)) return 'self';
  return 'none';
}

const toHalf = (s: string): string => s.replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xfee0));

function scalingOf(s: string): Scaling {
  const m = /［([^］]*)(×|の(数|枚数))[^］]*］/.exec(s) ?? /［([^］]*BP)］/.exec(s);
  if (!m) return 'none';
  const x = m[1] ?? '';
  if (/ライフ/.test(x)) return 'life';
  if (/ラウンド/.test(x)) return 'round';
  if (/紫ゲージ/.test(x)) return 'purple';
  if (/手札/.test(x)) return 'handCount';
  if (/捨札/.test(x)) return 'trashCount';
  if (/デッキ/.test(x)) return 'deckCount';
  if (/コスト/.test(x)) return 'cost';
  if (/BP/.test(x)) return 'bp';
  if (/ユニット|【|フィールド/.test(x)) return 'unitCount';
  return 'other';
}

function bpModeOf(s: string): BpMode {
  if (/BPを入れ替/.test(s)) return 'swap';
  if (/BPを1／2|BPを半/.test(s)) return 'halve';
  if (/BPを\d倍/.test(s)) return 'multiply';
  if (/BP(を[^。]*にする|にする)/.test(s) && !/BPを\s*[+＋\-－]/.test(s)) return 'set';
  if (/BPを\s*[+＋\-－]/.test(s)) return 'add';
  return 'none';
}

function classOf(title: string): AbilityClass {
  if (title.startsWith('起動')) return 'boot';
  if (title.startsWith('奇跡')) return 'miracle';
  if (title.startsWith('援軍')) return 'reinforce';
  if (title.startsWith('ジェネレイト')) return 'generate';
  if (title.startsWith('フォース')) return 'force';
  if (title.startsWith('エレメント')) return 'element';
  if (title.startsWith('選告')) return 'oppChoice';
  if (title.startsWith('武身転生')) return 'rebirth';
  return 'none';
}

/** 文ごとに、効果の向き（自分側か相手側か）から持ち主にとって不利な効果を推定する */
function negativeOf(sentences: string[]): EffectKind[] {
  const out = new Set<EffectKind>();
  for (const s of sentences) {
    const side = sideOf(s);
    for (const [k, re] of EFFECT_PATTERNS) {
      if (!re.test(s)) continue;
      if (k === 'lifeDamageSelf' || k === 'discardSelf') out.add(k);
      else if (HARMFUL.has(k) && (side === 'own' || side === 'self')) out.add(k);
      else if (BENEFICIAL.has(k) && side === 'opp') out.add(k);
      else if (k === 'cpDown' && /あなたのCPを/.test(s)) out.add(k);
    }
  }
  return [...out];
}

function parseBlock(
  title: string,
  body: string,
  isStatic: boolean,
  inheritedCondition: boolean,
  meta: CardMeta
): AbilityFeatures {
  const text = toHalf(body);
  const sentences = text.split(/(?<=。)/).map(s => s.trim()).filter(Boolean);
  const first = sentences[0] ?? '';
  const gauge = /［[▲▼](\d+)］/.exec(text);
  const head = first.replace(/^［[▲▼]\d+］/, '');
  const split = splitTimingClause(head);
  let base: { timings: Timing[]; subject: Subject; turn: AbilityFeatures['turn'] };
  // キーワード能力だけが書かれている場合（■見出しより前の【加護】等）は、召喚時に自身へ付与される。
  // 「（この能力はこのユニットがフィールドに出た時に付与される）」と注記された能力も同じ扱い
  // ただしウィルスは「召喚」されないので、場にいる限り常に持つ性質として扱う
  const inherent = isStatic && meta.type === 'virus';
  const grantedOnDrive = !inherent && (isStatic || /フィールドに出た時に付与される/.test(text));
  if (inherent) base = { timings: ['continuous'], subject: 'none', turn: 'none' };
  else if (grantedOnDrive) base = { timings: ['drive'], subject: 'self', turn: 'none' };
  else if (classOf(title) === 'boot') base = { timings: ['boot'], subject: 'self', turn: 'none' };
  else if (split) base = timingOf(split.clause);
  else base = { timings: ['continuous'], subject: 'none', turn: 'none' };

  // 効果の対象を判定する部分（タイミング句を除いた本文）
  const effectText = split ? [split.rest, ...sentences.slice(1)].join('') : text;
  const effects = EFFECT_PATTERNS.filter(([, re]) => re.test(effectText)).map(([k]) => k);
  // トリガー破壊は一般の破壊と区別する
  const effectSet = new Set(effects);
  if (effectSet.has('triggerDestroy') && !/ユニット[^。]*破壊/.test(effectText)) effectSet.delete('destroy');

  if (grantedOnDrive) effectSet.add('keywordGrant');
  // ウィルス本体のキーワードは付与ではなく性質。効果の種類は持たせない
  if (inherent) effectSet.clear();
  const effectSentences = effectText.split(/(?<=。)/).filter(Boolean);
  const zone: Zone = /手札(にある|の)この(カード|ユニット)/.test(text)
    ? 'hand'
    : /捨札(にある|の)この(カード|ユニット)|このユニットを捨札から/.test(text)
      ? 'trash'
      : meta.type === 'intercept' || meta.type === 'trigger'
        ? 'trigger'
        : 'field';
  const uses = /(\d+)回使用すると/.exec(text);

  const counts = [...effectText.matchAll(/(\d+)\s*(体|枚|つ)/g)].map(m => Number(m[1]));
  const amounts = [
    ...[...effectText.matchAll(/BPを\s*[+\-－＋]?\s*(\d+)/g)].map(m => Number(m[1])),
    ...[...effectText.matchAll(/(\d+)\s*(?:ライフ)?ダメージ/g)].map(m => Number(m[1])),
    ...[...effectText.matchAll(/(?:CP|レベル|紫ゲージ|コスト)を\s*[+\-－＋]?\s*(\d+)/g)].map(m => Number(m[1])),
  ];
  const keywords = KEYWORDS.filter(k => text.includes(`【${k}`));

  return {
    timing: base.timings[0] ?? 'other',
    timings: base.timings,
    subject: base.subject,
    turn: base.turn,
    subjectFiltered: split ? /【[^】]+】ユニット|レベル\d|コスト\d/.test(split.clause) : false,
    effects: [...effectSet],
    side: grantedOnDrive || inherent ? 'self' : sideOf(effectText),
    selection: grantedOnDrive || inherent ? 'self' : selectionOf(effectText),
    count: counts.length ? Math.max(...counts) : 0,
    upTo: /(体|枚)まで/.test(effectText),
    amount: amounts.length ? Math.max(...amounts) : 0,
    temporary: /ターン終了時まで|次の.*ターン/.test(effectText),
    // 状態の条件だけ（「そうした場合」は代償の後に続く効果なので chained で表す）
    conditional: inheritedCondition || /(?<!そうした)場合|ならば|時点で|の時、|いる時、/.test(text),
    purpleGauge: gauge ? Number(gauge[1]) : 0,
    options: /以下の効果から/.test(text) ? Math.max(2, (text.match(/[①②③④]/g) ?? []).length) : 0,
    targetFiltered: /(レベル|コスト|BP)\d+(以上|以下)|行動済/.test(effectText),
    oncePerTurn: /1ターンに1度|ターンに1回/.test(text),
    keywords,
    zone,
    abilityClass: classOf(title),
    inherent,
    uses: uses ? Number(uses[1]) : 0,
    negative: negativeOf(effectSentences).filter(k => effectSet.has(k)),
    chained: /そうした場合/.test(text),
    scaling: scalingOf(effectText),
    targetIsTrigger: /(フィールドに出た|アタックした|ブロックした|破壊された)ユニット(に|を|の)|^そのユニット|それの基本BP/.test(effectText) && split !== undefined,
    bpMode: bpModeOf(effectText),
  };
}

/** HTML タグを除いたカードテキストを、能力（■見出し）ごとに構造化する */
export function parseCardText(raw: string, meta: CardMeta = {}): CardTextFeatures {
  const text = raw.replace(/<[^>]+>/g, '');
  const parts = text.split('■');
  const abilities: AbilityFeatures[] = [];
  const pre = parts[0]?.trim() ?? '';
  if (pre) abilities.push(parseBlock('', pre, true, false, meta));
  for (const part of parts.slice(1)) {
    const lines = part.split('\n').map(l => l.trim());
    const title = lines[0] ?? '';
    // ■見出しの中に複数の誘発句が行単位で並ぶことが多いので、行ごとに1能力として扱う。
    // 「（〜）」の注記行は直前の能力の補足なので結合する。「〜の場合、以下の効果が発動する」は後続行の条件
    let condition = false;
    const bodies: string[] = [];
    // 見出し直後の注記（「（このインターセプトは5回使用すると捨札にいく）」）は次の能力に含める
    let pending = '';
    for (const line of lines.slice(1)) {
      if (!line) continue;
      if (/^[（(]/.test(line) && !bodies.length) {
        pending += line;
        continue;
      }
      // 注記「（〜）」や、前の行の続き（「それの〜」「そうした場合」「●［黄］」「【レベル1】」）は直前の能力に結合する
      if (/^([（(]|それ|そうした|その後|●|【レベル|［)/.test(line) && bodies.length) {
        bodies[bodies.length - 1] += line;
        continue;
      }
      if (/以下の効果が発動する。?$/.test(line) && !/選び/.test(line)) {
        condition = true;
        continue;
      }
      bodies.push(pending + line);
      pending = '';
    }
    if (pending) bodies.push(pending);
    // 「以下の効果から1つを選び」の①②は1つの能力にまとめる
    const merged: string[] = [];
    for (const b of bodies) {
      if (/^[①②③④]/.test(b) && merged.length) merged[merged.length - 1] += b;
      else merged.push(b);
    }
    for (const b of merged) abilities.push(parseBlock(title, b, false, condition, meta));
  }
  return { abilities };
}

// ---------------------------------------------------------------------------
// モデル入力用のベクトル化

export const MAX_ABILITIES = 4;
const oneHot = <T extends string>(list: readonly T[], v: T): number[] => list.map(x => (x === v ? 1 : 0));

function abilityVector(a: AbilityFeatures | undefined): number[] {
  if (!a) return Array.from({ length: ABILITY_DIM }, () => 0);
  return [
    1, // 能力の存在
    ...TIMINGS.map(t => (a.timings.includes(t) ? 1 : 0)),
    ...oneHot(SUBJECTS, a.subject),
    ...oneHot(['mine', 'opp', 'both', 'none'] as const, a.turn),
    a.subjectFiltered ? 1 : 0,
    ...EFFECTS.map(e => (a.effects.includes(e) ? 1 : 0)),
    ...oneHot(SIDES, a.side),
    ...oneHot(SELECTIONS, a.selection),
    Math.min(a.count, 5) / 5,
    a.upTo ? 1 : 0,
    // BP は千単位、それ以外の小さい値はそのまま。対数で潰して 0〜1 程度に収める
    Math.log1p(a.amount >= 500 ? a.amount / 1000 : a.amount) / Math.log1p(10),
    a.temporary ? 1 : 0,
    a.conditional ? 1 : 0,
    a.purpleGauge / 5,
    a.options / 4,
    a.targetFiltered ? 1 : 0,
    a.oncePerTurn ? 1 : 0,
    ...KEYWORDS.map(k => (a.keywords.includes(k) ? 1 : 0)),
    ...oneHot(ZONES, a.zone),
    ...oneHot(ABILITY_CLASSES, a.abilityClass),
    a.inherent ? 1 : 0,
    Math.min(a.uses, 10) / 10,
    ...EFFECTS.map(e => (a.negative.includes(e) ? 1 : 0)),
    a.chained ? 1 : 0,
    ...oneHot(SCALINGS, a.scaling),
    a.targetIsTrigger ? 1 : 0,
    ...oneHot(BP_MODES, a.bpMode),
  ];
}

export const ABILITY_DIM =
  1 +
  TIMINGS.length +
  SUBJECTS.length +
  4 +
  1 +
  EFFECTS.length +
  SIDES.length +
  SELECTIONS.length +
  9 +
  KEYWORDS.length +
  ZONES.length +
  ABILITY_CLASSES.length +
  2 +
  EFFECTS.length +
  1 +
  SCALINGS.length +
  1 +
  BP_MODES.length;

/**
 * カード1枚の構造化テキストを固定長ベクトルにする。
 * 先頭 MAX_ABILITIES 個の能力を個別に並べ、最後に全能力の論理和（あふれた能力も含む）を付ける。
 */
export function cardTextVector(f: CardTextFeatures): number[] {
  const each = Array.from({ length: MAX_ABILITIES }, (_, i) => abilityVector(f.abilities[i]));
  const all = f.abilities.map(a => abilityVector(a));
  const union = Array.from({ length: ABILITY_DIM }, (_, j) => Math.max(0, ...all.map(v => v[j] ?? 0)));
  return [...each.flat(), ...union, Math.min(f.abilities.length, 8) / 8];
}

export const CARD_TEXT_DIM = (MAX_ABILITIES + 1) * ABILITY_DIM + 1;

// ---------------------------------------------------------------------------
// LLM が出力した JSON の読み込み（検証ツールと評価ツール、モデル入力で共用）

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const pick = <T extends string>(list: readonly T[], v: unknown): T | undefined => list.find(x => x === v);
const pickAll = <T extends string>(list: readonly T[], v: unknown): T[] | undefined =>
  Array.isArray(v) && v.every(x => pick(list, x) !== undefined) ? v.flatMap(x => pick(list, x) ?? []) : undefined;
const TURNS = ['mine', 'opp', 'both', 'none'] as const;

/** LLM 出力の能力1つを読む。スキーマに合わない項目があれば errors に理由を入れる */
export function abilityFromJson(a: unknown): { ability?: AbilityFeatures; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(a)) return { errors: ['オブジェクトでない'] };
  const req = <T>(name: string, v: T | undefined): T | undefined => {
    if (v === undefined) errors.push(`${name} が不正 (${JSON.stringify(a[name])})`);
    return v;
  };
  const num = (name: string): number => {
    const v = a[name];
    if (typeof v !== 'number') errors.push(`${name} は数値`);
    return typeof v === 'number' ? v : 0;
  };
  const bool = (name: string): boolean => {
    const v = a[name];
    if (typeof v !== 'boolean') errors.push(`${name} は真偽値`);
    return v === true;
  };
  const timings = req('timings', pickAll(TIMINGS, a.timings));
  const effects = req('effects', pickAll(EFFECTS, a.effects));
  const negative = req('negative', pickAll(EFFECTS, a.negative));
  const keywords =
    Array.isArray(a.keywords) && a.keywords.every(k => typeof k === 'string')
      ? a.keywords.filter((k): k is string => typeof k === 'string')
      : undefined;
  if (!keywords) errors.push('keywords は文字列配列');
  if (negative && effects && negative.some(n => !effects.includes(n))) errors.push('negative は effects の部分集合');
  const ability: AbilityFeatures = {
    timing: timings?.[0] ?? 'other',
    timings: timings?.length ? timings : ['other'],
    subject: req('subject', pick(SUBJECTS, a.subject)) ?? 'none',
    turn: req('turn', pick(TURNS, a.turn)) ?? 'none',
    subjectFiltered: bool('subjectFiltered'),
    effects: effects ?? [],
    side: req('side', pick(SIDES, a.side)) ?? 'none',
    selection: req('selection', pick(SELECTIONS, a.selection)) ?? 'none',
    count: num('count'),
    upTo: bool('upTo'),
    amount: num('amount'),
    temporary: bool('temporary'),
    conditional: bool('conditional'),
    purpleGauge: num('purpleGauge'),
    options: num('options'),
    targetFiltered: bool('targetFiltered'),
    oncePerTurn: bool('oncePerTurn'),
    keywords: keywords ?? [],
    zone: req('zone', pick(ZONES, a.zone)) ?? 'field',
    abilityClass: req('abilityClass', pick(ABILITY_CLASSES, a.abilityClass)) ?? 'none',
    inherent: bool('inherent'),
    uses: num('uses'),
    negative: negative ?? [],
    chained: bool('chained'),
    scaling: req('scaling', pick(SCALINGS, a.scaling)) ?? 'none',
    targetIsTrigger: bool('targetIsTrigger'),
    bpMode: req('bpMode', pick(BP_MODES, a.bpMode)) ?? 'none',
  };
  return errors.length ? { errors } : { ability, errors };
}

/** LLM 出力の1行（1カード）を読む */
export function cardFromJsonLine(line: string): { id?: string; features?: CardTextFeatures; errors: string[] } {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { errors: ['JSON として読めない'] };
  }
  if (!isRecord(v) || typeof v.id !== 'string' || !Array.isArray(v.abilities)) {
    return { errors: ['id（文字列）と abilities（配列）が必要'] };
  }
  const errors: string[] = [];
  const abilities: AbilityFeatures[] = [];
  v.abilities.forEach((a, j) => {
    const r = abilityFromJson(a);
    if (r.ability) abilities.push(r.ability);
    errors.push(...r.errors.map(e => `abilities[${j}]: ${e}`));
  });
  return { id: v.id, features: errors.length ? undefined : { abilities }, errors };
}
