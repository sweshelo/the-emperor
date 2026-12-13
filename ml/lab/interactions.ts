/**
 * カード同士の「反応しそうな組」を、LLM が構造化した効果（ml/cards/llm/*.out.jsonl）とテキストから見つける。
 *
 * 各カードに「起こすこと（produces）」と「反応すること（consumes）」のタグを付け、
 * A の produces と B の consumes が同じタグなら「A → B」の組にする（A を使うと B が働く）。
 * 規則は粗い当たり付け。成立するかはシミュレータ（goldfish / solitaire）で確かめる前提。
 */

export interface Ability {
  timings: string[];
  subject: string;
  effects: string[];
  negative: string[];
  side: string;
  keywords: string[];
  zone: string;
  abilityClass: string;
}

export interface CardInfo {
  id: string;
  name: string;
  type: string;
  ability: string;
  species: string[];
  abilities: Ability[];
}

export interface Rule {
  tag: string;
  /** A → B の説明 */
  label: string;
  weight: number;
}

/** タグの種類（S・K は種族名・キーワード名に置き換わる） */
export const RULES: Record<string, Rule> = {
  enter: { tag: 'enter', label: 'A でユニットが出る → B の「ユニットが出た時」が働く', weight: 3 },
  reenter: { tag: 'reenter', label: 'A で手札に戻す → B を出し直して「出た時」をもう一度', weight: 2 },
  selfBreak: { tag: 'selfBreak', label: 'A で自分のユニットを壊す → B の「破壊された時」が働く', weight: 3 },
  trash: { tag: 'trash', label: 'A で捨札が増える → B の捨札の枚数の条件に近づく', weight: 2 },
  handes: { tag: 'handes', label: 'A で手札を捨てる → B の「手札から捨てられた時」が働く', weight: 3 },
  level: { tag: 'level', label: 'A でレベルが上がる → B のクロックアップ・オーバークロック時が働く', weight: 3 },
  action: { tag: 'action', label: 'A で行動権が戻る → B のアタック時の効果をもう一度', weight: 2 },
  lifeSelf: { tag: 'lifeSelf', label: 'A で自分のライフが減る → B のライフの条件に近づく', weight: 1 },
  purple: { tag: 'purple', label: 'A で紫ゲージが増える → B が紫ゲージを使う・参照する', weight: 2 },
  tribe: { tag: 'tribe', label: 'A が【S】を指定している → B は【S】', weight: 3 },
  keyword: { tag: 'keyword', label: 'A が【K】を与える → B は【K】を持つユニットに反応する', weight: 2 },
};

const OWN_SIDES = new Set(['own', 'self', 'all']);

function ownEffect(a: Ability, effect: string): boolean {
  return a.effects.includes(effect) && (OWN_SIDES.has(a.side) || a.negative.includes(effect));
}

const any = (c: CardInfo, f: (a: Ability) => boolean): boolean => c.abilities.some(f);

/** 効果テキストに出てくる【…】のうち、種族名のもの */
function referencedTribes(c: CardInfo, tribes: Set<string>): string[] {
  const out = new Set<string>();
  for (const m of c.ability.matchAll(/【([^】]+)】/g)) {
    const name = m[1];
    if (name !== undefined && tribes.has(name) && !c.species.includes(name)) out.add(name);
  }
  // 自分の種族を指す効果（例: 武身が【武身】を呼ぶ）も組にする。自分自身との組は呼び出し側で外す
  for (const s of c.species) if (c.ability.includes(`【${s}】`)) out.add(s);
  return [...out];
}

export interface Tags {
  produces: string[];
  consumes: string[];
}

export function tagCard(c: CardInfo, tribes: Set<string>, keywordNames: Set<string>): Tags {
  const p = new Set<string>();
  const q = new Set<string>();
  const t = c.ability;

  // 起こすこと
  // 【特殊召喚】（複製・ウィルス・デッキや捨札から出す効果も含む）は「ユニットがフィールドに出た」と定義されず、
  // 出た時の効果も動かない（the-fool でも drive ではなく extraSummon という別の出来事）。なので enter は起こさない。
  // ユニットが出るのは手札から普通に出した時だけで、それはデッキの「ユニットを出すたびに働く」（onEveryUnit）で扱う
  // デッキに戻すのは引き直すまで遠いので数えない（武身転生などが全部の組に出てうるさい）
  if (any(c, a => a.negative.includes('bounce'))) p.add('reenter');
  if (any(c, a => a.negative.includes('destroy') || a.negative.includes('banish'))) p.add('selfBreak');
  if (any(c, a => a.effects.includes('discardSelf') || a.negative.includes('discardSelf'))) {
    p.add('handes');
    p.add('trash');
  }
  if (any(c, a => a.negative.includes('destroy')) || /デッキの上から.{0,12}捨札/.test(t)) p.add('trash');
  if (any(c, a => ownEffect(a, 'levelUp'))) p.add('level');
  if (any(c, a => ownEffect(a, 'actionRecover'))) p.add('action');
  if (any(c, a => a.effects.includes('lifeDamageSelf') || a.negative.includes('lifeDamageSelf'))) p.add('lifeSelf');
  if (any(c, a => a.effects.includes('purple') && !a.negative.includes('purple'))) p.add('purple');
  for (const s of referencedTribes(c, tribes)) p.add(`tribe:${s}`);
  for (const k of new Set(c.abilities.filter(a => a.effects.includes('keywordGrant')).flatMap(a => a.keywords))) {
    if (keywordNames.has(k)) p.add(`keyword:${k}`);
  }

  // 反応すること
  const unit = c.type === 'unit' || c.type === 'advanced_unit';
  if (any(c, a => a.timings.includes('drive') && (a.subject === 'ally' || a.subject === 'any'))) q.add('enter');
  if (unit && any(c, a => a.timings.includes('drive') && a.subject === 'self')) q.add('reenter');
  if (any(c, a => a.timings.includes('break') && a.subject !== 'enemy')) q.add('selfBreak');
  if (/捨札に.{0,30}\d+枚以上/.test(t) || /捨札の.{0,20}枚数/.test(t)) q.add('trash');
  if (any(c, a => a.timings.includes('handes'))) q.add('handes');
  if (any(c, a => a.timings.includes('clockup') || a.timings.includes('overclock'))) q.add('level');
  if (any(c, a => a.timings.includes('attack') && a.subject !== 'enemy')) q.add('action');
  if (/ライフが\d以下/.test(t)) q.add('lifeSelf');
  if (any(c, a => a.negative.includes('purple')) || /紫ゲージが\d以上/.test(t)) q.add('purple');
  for (const s of c.species) q.add(`tribe:${s}`);
  for (const m of t.matchAll(/【([^】]+)】(を持つ|が付与|のユニット)/g)) {
    const k = m[1];
    if (k !== undefined && keywordNames.has(k)) q.add(`keyword:${k}`);
  }
  return { produces: [...p], consumes: [...q] };
}

export interface Link {
  from: string;
  to: string;
  reasons: string[];
  score: number;
}

function describe(tag: string): { label: string; weight: number } {
  const [kind, arg] = tag.split(':');
  const rule = RULES[kind ?? ''];
  if (!rule) return { label: tag, weight: 1 };
  const label = arg === undefined ? rule.label : rule.label.replaceAll('【S】', `【${arg}】`).replaceAll('【K】', `【${arg}】`);
  return { label, weight: rule.weight };
}

export class InteractionIndex {
  readonly tags = new Map<string, Tags>();
  private readonly consumers = new Map<string, string[]>();
  private readonly producers = new Map<string, string[]>();

  constructor(cards: CardInfo[]) {
    const tribes = new Set(cards.flatMap(c => c.species));
    const keywordNames = new Set(cards.flatMap(c => c.abilities.flatMap(a => a.keywords)));
    for (const c of cards) {
      const tg = tagCard(c, tribes, keywordNames);
      this.tags.set(c.id, tg);
      for (const t of tg.consumes) this.push(this.consumers, t, c.id);
      for (const t of tg.produces) this.push(this.producers, t, c.id);
    }
  }

  private push(m: Map<string, string[]>, k: string, v: string): void {
    const list = m.get(k);
    if (list) list.push(v);
    else m.set(k, [v]);
  }

  private collect(id: string, dir: 'out' | 'in', allowed?: Set<string>): Link[] {
    const tg = this.tags.get(id);
    if (!tg) return [];
    const found = new Map<string, Link>();
    const mine = dir === 'out' ? tg.produces : tg.consumes;
    const index = dir === 'out' ? this.consumers : this.producers;
    for (const tag of mine) {
      const { label, weight } = describe(tag);
      for (const other of index.get(tag) ?? []) {
        if (other === id || (allowed && !allowed.has(other))) continue;
        const key = other;
        const link = found.get(key) ?? { from: dir === 'out' ? id : other, to: dir === 'out' ? other : id, reasons: [], score: 0 };
        link.reasons.push(label);
        link.score += weight;
        found.set(key, link);
      }
    }
    return [...found.values()].sort((a, b) => b.score - a.score);
  }

  /** このカードを使うと働くカード */
  enables(id: string, allowed?: Set<string>): Link[] {
    return this.collect(id, 'out', allowed);
  }

  /** このカードを働かせるカード */
  enabledBy(id: string, allowed?: Set<string>): Link[] {
    return this.collect(id, 'in', allowed);
  }

  /**
   * デッキの中で「ユニットを出すたびに働く」カード。手札からユニットを出すのは全ユニットができるので、
   * 組（within）には入れず、デッキのユニットの枚数と一緒に別に示す
   */
  onEveryUnit(cards: string[], typeOf: (id: string) => string | undefined): { id: string; units: number }[] {
    const units = cards.filter(id => {
      const t = typeOf(id);
      return t === 'unit' || t === 'advanced_unit';
    }).length;
    return [...new Set(cards)].filter(id => this.tags.get(id)?.consumes.includes('enter')).map(id => ({ id, units }));
  }

  /** カードの集合の中の組（デッキ内のコンボ候補） */
  within(ids: string[]): Link[] {
    const set = new Set(ids);
    const links: Link[] = [];
    for (const id of set) links.push(...this.enables(id, set));
    return links.sort((a, b) => b.score - a.score);
  }
}
