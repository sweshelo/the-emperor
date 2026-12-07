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
  'costChange',
  'jokerGauge',
  'virus',
  'cantBlockOrAttack',
] as const;
export type EffectKind = (typeof EFFECTS)[number];

export const SIDES = ['self', 'own', 'opp', 'all', 'none'] as const;
export type Side = (typeof SIDES)[number];

export const SELECTIONS = ['choose', 'random', 'every', 'self', 'none'] as const;
export type Selection = (typeof SELECTIONS)[number];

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
  ['battleWin', /戦闘に勝利/],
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
  ['bpUp', /BPを\s*[+＋]/],
  ['bpDown', /BPを\s*[-－]/],
  ['levelUp', /レベルを\s*[+＋]|レベルを3にする|クロックアップさせる/],
  ['levelDown', /レベルを\s*[-－]|クロックダウン/],
  ['keywordRemove', /を取り除く/],
  ['keywordGrant', /】を与える|】と【[^】]+】を与える|効果を与える/],
  ['draw', /カードを\s*[0-9０-９]+\s*枚引く|トリガーカードを[0-9０-９]+枚引く|インターセプトカードを[0-9０-９]+枚引く/],
  ['recycle', /捨札[^]*?手札に加える/],
  ['search', /デッキ[^]*?手札に加える|ランダムで手札に加える|カードを[0-9０-９]+枚作成し/],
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
  ['costChange', /コスト(を|は)[^。]*?[+＋\-－]\s*[0-9０-９]/],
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

function parseBlock(title: string, body: string, isStatic: boolean, inheritedCondition: boolean): AbilityFeatures {
  const text = toHalf(body);
  const sentences = text.split(/(?<=。)/).map(s => s.trim()).filter(Boolean);
  const first = sentences[0] ?? '';
  const gauge = /［[▲▼](\d+)］/.exec(text);
  const head = first.replace(/^［[▲▼]\d+］/, '');
  const split = splitTimingClause(head);
  let base: { timings: Timing[]; subject: Subject; turn: AbilityFeatures['turn'] };
  // キーワード能力だけが書かれている場合（■見出しより前の【加護】等）は、召喚時に自身へ付与される。
  // 「（この能力はこのユニットがフィールドに出た時に付与される）」と注記された能力も同じ扱い
  const grantedOnDrive = isStatic || /フィールドに出た時に付与される/.test(text);
  if (grantedOnDrive) base = { timings: ['drive'], subject: 'self', turn: 'none' };
  else if (title.startsWith('起動')) base = { timings: ['boot'], subject: 'self', turn: 'none' };
  else if (split) base = timingOf(split.clause);
  else base = { timings: ['continuous'], subject: 'none', turn: 'none' };

  // 効果の対象を判定する部分（タイミング句を除いた本文）
  const effectText = split ? [split.rest, ...sentences.slice(1)].join('') : text;
  const effects = EFFECT_PATTERNS.filter(([, re]) => re.test(effectText)).map(([k]) => k);
  // トリガー破壊は一般の破壊と区別する
  const effectSet = new Set(effects);
  if (effectSet.has('triggerDestroy') && !/ユニット[^。]*破壊/.test(effectText)) effectSet.delete('destroy');

  if (grantedOnDrive) effectSet.add('keywordGrant');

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
    side: grantedOnDrive ? 'self' : sideOf(effectText),
    selection: grantedOnDrive ? 'self' : selectionOf(effectText),
    count: counts.length ? Math.max(...counts) : 0,
    upTo: /(体|枚)まで/.test(effectText),
    amount: amounts.length ? Math.max(...amounts) : 0,
    temporary: /ターン終了時まで|次の.*ターン/.test(effectText),
    conditional: inheritedCondition || /場合|ならば|時点で|につき|の時、|いる時、/.test(text),
    purpleGauge: gauge ? Number(gauge[1]) : 0,
    options: /以下の効果から/.test(text) ? Math.max(2, (text.match(/[①②③④]/g) ?? []).length) : 0,
    targetFiltered: /(レベル|コスト|BP)\d+(以上|以下)|行動済/.test(effectText),
    oncePerTurn: /1ターンに1度|ターンに1回/.test(text),
    keywords,
  };
}

/** HTML タグを除いたカードテキストを、能力（■見出し）ごとに構造化する */
export function parseCardText(raw: string): CardTextFeatures {
  const text = raw.replace(/<[^>]+>/g, '');
  const parts = text.split('■');
  const abilities: AbilityFeatures[] = [];
  const pre = parts[0]?.trim() ?? '';
  if (pre) abilities.push(parseBlock('', pre, true, false));
  for (const part of parts.slice(1)) {
    const lines = part.split('\n').map(l => l.trim());
    const title = lines[0] ?? '';
    // ■見出しの中に複数の誘発句が行単位で並ぶことが多いので、行ごとに1能力として扱う。
    // 「（〜）」の注記行は直前の能力の補足なので結合する。「〜の場合、以下の効果が発動する」は後続行の条件
    let condition = false;
    const bodies: string[] = [];
    for (const line of lines.slice(1)) {
      if (!line) continue;
      // 注記「（〜）」や、前の行の続き（「それの〜」「そうした場合」「●［黄］」「【レベル1】」）は直前の能力に結合する
      if (/^([（(]|それ|そうした|その後|●|【レベル|［)/.test(line) && bodies.length) {
        bodies[bodies.length - 1] += line;
        continue;
      }
      if (/以下の効果が発動する。?$/.test(line) && !/選び/.test(line)) {
        condition = true;
        continue;
      }
      bodies.push(line);
    }
    // 「以下の効果から1つを選び」の①②は1つの能力にまとめる
    const merged: string[] = [];
    for (const b of bodies) {
      if (/^[①②③④]/.test(b) && merged.length) merged[merged.length - 1] += b;
      else merged.push(b);
    }
    for (const b of merged) abilities.push(parseBlock(title, b, false, condition));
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
  ];
}

export const ABILITY_DIM =
  1 + TIMINGS.length + SUBJECTS.length + 4 + 1 + EFFECTS.length + SIDES.length + SELECTIONS.length + 9 + KEYWORDS.length;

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
