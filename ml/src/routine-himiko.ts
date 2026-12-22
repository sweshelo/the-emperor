/**
 * 卑弥呼（himiko）の playbook。考え方は ml/docs/deck-routines.md §卑弥呼。
 *
 * - レイナの全体破壊：卑弥呼が場にいる時、ダークテイマー（またはレイシー）で卑弥呼を破壊する
 *   → 卑弥呼の破壊時効果（相手 1 体を破壊・全ユニットの BP+2000）→ レイナ ②（BP が一時的に上がった相手を全部破壊）。
 *   手札を大きく使うので、相手が 2 体以上いる時だけ。CP はダークテイマーの方が軽い（+2 が返る）
 * - レイシーは卑弥呼・パズズを複製して破壊する（破壊時の効果を出しつつ、複製が場に残る）
 * - 選ばれし者 → 謎の来訪者の順に置く（ターン終了時に、選ばれし者が消滅させた 4 枚から来訪者が 2 枚回収する）
 * - サリエルはピン差しの切り札。相手が大きく展開した時まで温存する（少数ならアンラ・マンユなどで足りる）
 */
import { Unit } from '@/package/core/class/card';
import type { Player } from '@/package/core/class/Player';
import { DeckRoutineAgent, MULLIGAN_PATIENCE, hasId, isFirst, options, picks, sourceId, turnKey, type PlayContext, type Playbook } from './routine-deck';
import { MAX_FIELD, MAX_HAND, MAX_TRIGGER, idOf, isVirus, realUnits, units } from './routine-common';
import { activeStacks } from './stack-tracker';

export const HIMIKO = {
  vodyanoy: '1-2-038',
  sariel: '2-0-018',
  reina: '2-1-112',
  stella: '2-2-014',
  angra: '2-2-018',
  pazuzu: '2-3-215',
  lacey: 'PR-201',
  tamer: 'SP-014',
  himiko: 'SP-059',
  stone: '1-2-147',
  dance: 'PR-159',
  chosen: '1-3-123',
  visitor: '2-2-130',
  paradise: 'PR-034',
} as const;

/** 相手の要注意カード（Codex 2026-12-13）: 大三角のベガ・アルタイル、テトラ海洋のラダマンティス */
const VEGA = '2-2-010';
const ALTAIR = '2-2-016';
const RHADA = '2-0-318';

const COMBO = 'himiko-combo';
/** 切り分け用: HIMIKO_OFF=dance,visitor,tamer,stella,resist,lacey1 で個別に止める */
const OFF = new Set((process.env.HIMIKO_OFF ?? '').split(','));

/** 山札に残るトリガーカードの数（求愛のダンスが引く） */
const triggersInDeck = (me: Player): number => me.deck.filter(d => d.catalog.type === 'trigger').length;
/** 謎の来訪者が回収できる消滅カードがある（選ばれし者が置いてあれば、ターン終了時に 4 枚消滅する） */
const visitorUseful = (me: Player): boolean => me.delete.length > 0 || hasId(me.trigger, HIMIKO.chosen);

const cpFor = (me: Player, id: string): number => me.hand.find(h => idOf(h) === id)?.currentCost ?? 99;

/** レイナの全体破壊を狙えるか。狙えるなら、卑弥呼を破壊する役（ダークテイマー / レイシー） */
function comboStarter(me: Player): string | undefined {
  if (!units(me.field).some(u => idOf(u) === HIMIKO.himiko)) return undefined;
  if (!hasId(me.hand, HIMIKO.reina)) return undefined;
  if (realUnits(me.opponent.field).length < 2) return undefined;
  // 卑弥呼の破壊時効果で 1 体を破壊した後、BP が上がった相手が 2 体以上残るか、重い相手（コスト 5 以上）が残る時だけ。
  // レイナ ② は手札を捨てるので、レイナを出した後に手札が 1 枚以上残ること
  if (!OFF.has('combo2')) {
    const rest = [...realUnits(me.opponent.field)].sort((a, b) => b.catalog.cost - a.catalog.cost).slice(1);
    if (rest.length < 2 && !rest.some(u => u.catalog.cost >= 5)) return undefined;
    if (me.hand.length - 2 < 1) return undefined;
  }
  const cp = me.cp.current;
  const reina = cpFor(me, HIMIKO.reina);
  // ダークテイマー：出す時に場の空きが 1 要る（卑弥呼が消えて、レイナの枠が空く）。CP は +2 が返る
  if (hasId(me.hand, HIMIKO.tamer) && me.field.length <= MAX_FIELD - 1) {
    const t = cpFor(me, HIMIKO.tamer);
    if (t <= cp && cp - t + 2 >= reina) return HIMIKO.tamer;
  }
  // レイシー：出た後の場が 4 体以下の時だけ効果が出る（複製の枠も要る）
  if (hasId(me.hand, HIMIKO.lacey) && me.field.length <= MAX_FIELD - 2) {
    const l = cpFor(me, HIMIKO.lacey);
    if (l + reina <= cp) return HIMIKO.lacey;
  }
  return undefined;
}

const comboActive = (c: PlayContext): boolean => c.memo.get(COMBO) === turnKey(c.core);

export const himikoPlaybook: Playbook = {
  name: 'routine-himiko',
  deck: 'himiko',

  /** マリガン（ユーザー）: 先攻 レイシー＋(海底の楽園 or 選ばれし者)、後攻 (レイシー or パズズ)＋(海底の楽園 or 選ばれし者) */
  mulligan(c, tries) {
    if (tries >= MULLIGAN_PATIENCE) return undefined;
    const h = c.me.hand;
    const engine = hasId(h, HIMIKO.paradise) || hasId(h, HIMIKO.chosen);
    const starter = hasId(h, HIMIKO.lacey) || (!isFirst(c.core, c.me) && hasId(h, HIMIKO.pazuzu));
    return starter && engine;
  },

  main(c) {
    const { me } = c;
    // アンラ・マンユ（Codex 2026-12-13）: 捨札が 3 枚以上なら出してすぐ起動できる（沈黙を与えて破壊）。何より先に出す
    if (!OFF.has('angra') && realUnits(me.opponent.field).length > 0) {
      const boot = c.find(s => s.kind === 'boot' && idOf(s.card) === HIMIKO.angra);
      if (boot >= 0) return c.tag(boot, 'アンラ・マンユ: 沈黙を与えて破壊');
      if (me.trash.length >= 3) {
        const drive = c.find(s => s.kind === 'drive' && idOf(s.card) === HIMIKO.angra);
        if (drive >= 0) return c.tag(drive, 'アンラ・マンユ: すぐ起動できるので優先して出す');
        // CP が 1 足りない時は、青のカードを伏せてコストを 1 下げる
        if (!OFF.has('angraSpare') && me.hand.some(h => idOf(h) === HIMIKO.angra && h.currentCost === me.cp.current + 1)) {
          const spare = c.find(s => s.kind === 'triggerSet' && s.card?.catalog.color === 3 && idOf(s.card) !== HIMIKO.angra);
          if (spare >= 0) return c.tag(spare, 'アンラ・マンユを軽減して出すために伏せる');
        }
      }
    }
    // サリエル：トリガーゾーンに 2 枚以上あれば、アタック時に相手 2 体を破壊する。最初にアタック
    if (!OFF.has('sariel') && me.trigger.length >= 2 && realUnits(me.opponent.field).length > 0) {
      const i = c.find(s => s.kind === 'attack' && idOf(s.card) === HIMIKO.sariel);
      if (i >= 0) return c.tag(i, 'サリエルでアタック（必滅の邪眼: 相手 2 体を破壊）');
    }
    // レイシーで卑弥呼を複製して破壊（卑弥呼の破壊時効果で相手を 1 体破壊し、複製が残る）
    if (!OFF.has('laceyCopy') && me.field.length <= 4 && hasId(me.field, HIMIKO.himiko) && realUnits(me.opponent.field).length > 0) {
      const lacey = c.find(s => s.kind === 'drive' && idOf(s.card) === HIMIKO.lacey);
      if (lacey >= 0) return c.tag(lacey, 'レイシー: 卑弥呼を複製して破壊');
    }
    // ① コンボの続き：卑弥呼を破壊した後はレイナを出す（出したらコンボを終える）
    if (comboActive(c)) {
      const reina = c.find(s => s.kind === 'drive' && idOf(s.card) === HIMIKO.reina);
      if (reina >= 0) {
        if (!OFF.has('combo2')) c.memo.delete(COMBO);
        return c.tag(reina, 'コンボ: レイナ（BP が上がった相手を全体破壊）');
      }
    }
    // ② コンボの始動
    const starter = comboStarter(me);
    if (starter) {
      const i = c.find(s => s.kind === 'drive' && idOf(s.card) === starter);
      if (i >= 0) {
        c.memo.set(COMBO, turnKey(c.core));
        return c.tag(i, `コンボ始動: ${starter === HIMIKO.tamer ? 'ダークテイマー' : 'レイシー'}で卑弥呼を破壊 → レイナ（相手 ${realUnits(me.opponent.field).length} 体）`);
      }
    }
    // ② レイシーを捨札へ（ユーザー）: 場が空の最初のターンにレイシーを出すと、自身を複製して本体は捨札へ。
    // 場が 0 体のターン開始時に捨札から湧くので、卑弥呼の進化元が続く。後攻でパズズを出せるならパズズを優先
    if (!OFF.has('lacey1') && me.field.length === 0 && !me.trash.some(t => idOf(t) === HIMIKO.lacey)) {
      const second = !isFirst(c.core, me);
      const pazuzu = c.find(s => s.kind === 'drive' && idOf(s.card) === HIMIKO.pazuzu);
      if (second && pazuzu >= 0) return c.tag(pazuzu, '後攻: パズズを先に出す');
      const lacey = c.find(s => s.kind === 'drive' && idOf(s.card) === HIMIKO.lacey);
      if (lacey >= 0) return c.tag(lacey, 'レイシーを出して本体を捨札へ（複製が残る）');
    }
    // ③ 求愛のダンス（ユーザー）: 山札にトリガーが残っていて、このターンに青のユニットを出せるなら、出す前に置く
    if (!OFF.has('dance') && me.trigger.length < MAX_TRIGGER && !hasId(me.trigger, HIMIKO.dance) && triggersInDeck(me) > 0) {
      const dance = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === HIMIKO.dance);
      const blueDrive = c.req.specs.some(s => s.kind === 'drive' && s.card?.catalog.color === 3);
      if (dance >= 0 && blueDrive) return c.tag(dance, `求愛のダンスを先に置く（山札のトリガー ${triggersInDeck(me)} 枚）`);
    }
    // ④ 選ばれし者 → 謎の来訪者の順に置く
    if (me.trigger.length < MAX_TRIGGER) {
      const chosen = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === HIMIKO.chosen);
      const visitorSet = hasId(me.trigger, HIMIKO.visitor);
      if (chosen >= 0 && !hasId(me.trigger, HIMIKO.chosen) && (visitorSet || hasId(me.hand, HIMIKO.visitor))) {
        return c.tag(chosen, '選ばれし者を置く（謎の来訪者と組む）');
      }
      if (hasId(me.trigger, HIMIKO.chosen) && !visitorSet && visitorUseful(me)) {
        const visitor = c.find(s => s.kind === 'triggerSet' && idOf(s.card) === HIMIKO.visitor);
        if (visitor >= 0) return c.tag(visitor, '謎の来訪者を置く（選ばれし者の後）');
      }
    }
    return -1;
  },

  restrict(c, s) {
    if (c.req.ctx !== 'main') return true;
    const { me } = c;
    const id = idOf(s.card);
    // サリエルは温存：相手 3 体以上、または相手 2 体でトリガーゾーンに 2 枚以上（アタック時の破壊に要る）
    if ((s.kind === 'drive' || (s.kind === 'evolve' && !OFF.has('sarielevo'))) && id === HIMIKO.sariel) {
      const opp = realUnits(me.opponent.field).length;
      return opp >= 3 || (opp >= 2 && me.trigger.length >= 2);
    }
    // 謎の来訪者は選ばれし者の後に置く（選ばれし者が手札にあり、2 枚置く空きがある間は先に置かない）。
    // 消滅カードが無く、選ばれし者も置いていなければ空打ちになるので置かない（ユーザー）
    if (s.kind === 'triggerSet' && id === HIMIKO.visitor) {
      if (!OFF.has('visitor') && !visitorUseful(me)) return false;
      return !(hasId(me.hand, HIMIKO.chosen) && me.trigger.length <= MAX_TRIGGER - 2);
    }
    // 求愛のダンスは山札にトリガーが残っている時だけ
    if (!OFF.has('dance') && s.kind === 'triggerSet' && id === HIMIKO.dance && triggersInDeck(me) === 0) return false;
    // ダークテイマー（ユーザー）: 自分のユニットを破壊する。卑弥呼を破壊できる（相手がいる）か、
    // 返ってくる CP+2 で今は出せないカードが出せるようになる時だけ。無理に出して味方を壊し、CP を余らせない
    if (!OFF.has('tamer') && s.kind === 'drive' && id === HIMIKO.tamer && s.card) {
      if (comboStarter(me) === HIMIKO.tamer) return true;
      const himikoOn = units(me.field).some(u => idOf(u) === HIMIKO.himiko);
      if (himikoOn && realUnits(me.opponent.field).length > 0) return true;
      // CP の増加に見合う時だけ（ユーザー）: 今は出せない重いユニット（サリエル・アンラ・マンユなど、コスト 4 以上）が出せるようになる。
      // サリエルなら、アタック時の破壊に要るトリガーゾーン 2 枚も揃っている時
      const tamer = s.card;
      const before = OFF.has('tamerfix') ? me.cp.current - tamer.currentCost : me.cp.current;
      const after = OFF.has('tamerfix') ? before + 2 : me.cp.current - tamer.currentCost + 2;
      const unlocks = me.hand.some(
        h => h.id !== tamer.id && h.catalog.cost >= 4 && h.currentCost > before && h.currentCost <= after &&
          (idOf(h) !== HIMIKO.sariel || me.trigger.length >= 2)
      );
      return unlocks && units(me.field).some(u => idOf(u) !== HIMIKO.himiko);
    }
    // コンボの部品は、コンボのために残す（卑弥呼が場にいて、レイナと始動役が揃っている間は軽減に使わない）
    if (s.kind === 'triggerSet' && (id === HIMIKO.reina || id === HIMIKO.tamer)) {
      return !units(me.field).some(u => idOf(u) === HIMIKO.himiko);
    }
    return true;
  },

  /** 封札の死壊石：Lv3 の相手は破壊。Lv1〜2 はレベルを上げてしまうので、捨札からユニットを回収したい時（Lv1 だけ）に限る */
  intercept(c) {
    const stone = picks(c).find(p => idOf(p.card) === HIMIKO.stone);
    if (!stone || OFF.has('stone')) return -1;
    const entering = [...activeStacks(c.core)].reverse()
      .find(st => st.type === 'drive' && st.target instanceof Unit && st.target.owner.id !== c.me.id)?.target;
    if (!(entering instanceof Unit)) return -1;
    if (entering.lv >= 3) return c.tag(stone.i, `封札の死壊石: ${entering.catalog.name}（Lv3）を破壊`);
    const recover = entering.lv === 1 && c.me.hand.length < MAX_HAND && c.me.trash.some(t => t instanceof Unit);
    if (recover) return c.tag(stone.i, `封札の死壊石: 捨札から回収（${entering.catalog.name} は Lv2 に）`);
    const pass = c.find(s => s.kind === 'pass');
    return pass >= 0 ? c.tag(pass, `封札の死壊石は使わない（${entering.catalog.name} が Lv${entering.lv + 1} になる）`) : -1;
  },

  pickUnit(c) {
    const { me } = c;
    const src = sourceId(c);
    // 相手を破壊する効果の対象（ユーザー）: 【破壊効果耐性】は破壊できないので外す（アンラ・マンユは沈黙で耐性を消すので除く）
    const all = picks(c);
    const theirs = all.flatMap(p => (p.card instanceof Unit && p.card.owner.id !== me.id ? [{ i: p.i, u: p.card }] : []));
    if (theirs.length > 0 && theirs.length === all.length) {
      // ラダマンティスは普通に破壊すると手札に戻る。アンラ・マンユの沈黙破壊で取る
      const rhada = theirs.find(t => idOf(t.u) === RHADA);
      if (!OFF.has('rhada') && rhada && src === HIMIKO.angra) return c.tag(rhada.i, 'アンラ・マンユ: ラダマンティスを沈黙破壊');
      // ベガ（次元干渉）・アルタイル（沈黙）を、コストや BP より先に除く
      const star = theirs.filter(t => (idOf(t.u) === VEGA || idOf(t.u) === ALTAIR) && (src === HIMIKO.angra || !t.u.hasKeyword('破壊効果耐性')))
        .sort((a, b) => b.u.currentBP - a.u.currentBP)[0];
      if (!OFF.has('stars') && star) return c.tag(star.i, `${star.u.catalog.name} を優先して除去`);
    }
    if (!OFF.has('resist') && theirs.length > 0 && theirs.length === all.length && src !== HIMIKO.angra) {
      const breakable = theirs.filter(t => !t.u.hasKeyword('破壊効果耐性'));
      const pool = breakable.length ? breakable : theirs;
      const best = [...pool].sort((a, b) => b.u.catalog.cost - a.u.catalog.cost || b.u.currentBP - a.u.currentBP)[0];
      if (best && breakable.length < theirs.length) return c.tag(best.i, `${best.u.catalog.name} を対象に（【破壊効果耐性】を避ける）`);
    }
    if (src !== HIMIKO.tamer && src !== HIMIKO.lacey) return -1;
    const mine = picks(c).flatMap(p => (p.card instanceof Unit && p.card.owner.id === me.id ? [{ i: p.i, u: p.card }] : []));
    if (mine.length === 0) return -1;
    const himiko = mine.find(m => idOf(m.u) === HIMIKO.himiko);
    const opp = realUnits(me.opponent.field).length;
    // 卑弥呼を破壊すると相手を 1 体破壊できる（相手がいる時）
    // 卑弥呼を壊すのはコンボの時（レイシーは複製が残るので相手がいれば）。ダークテイマーで後続のコンボが無ければ、卑弥呼は壁に残して別の軽いユニット（ユーザー）
    const breakHimiko = comboActive(c) || (src === HIMIKO.lacey && opp >= 1);
    if (himiko && breakHimiko) return c.tag(himiko.i, `${src === HIMIKO.tamer ? 'ダークテイマー' : 'レイシー'}: 卑弥呼を破壊`);
    if (src === HIMIKO.tamer) {
      const light = mine.filter(m => idOf(m.u) !== HIMIKO.himiko && m.u.id !== c.req.prompt.source?.id)
        .sort((a, b) => a.u.catalog.cost - b.u.catalog.cost || a.u.currentBP - b.u.currentBP)[0];
      if (light) return c.tag(light.i, `ダークテイマー: ${light.u.catalog.name} を破壊（卑弥呼は壁に残す）`);
    }
    if (src === HIMIKO.lacey) {
      const pazuzu = mine.find(m => idOf(m.u) === HIMIKO.pazuzu);
      if (pazuzu && units(me.opponent.field).some(isVirus)) return c.tag(pazuzu.i, 'レイシー: パズズを複製して破壊（ウィルスと相手を破壊）');
    }
    // それ以外は失ってよいもの（自分自身を含む。ダークテイマーは CP+2 が返る）
    const self = mine.find(m => m.u.id === c.req.prompt.source?.id);
    const low = [...mine].sort((a, b) => a.u.catalog.cost - b.u.catalog.cost || a.u.currentBP - b.u.currentBP)[0];
    const pick = src === HIMIKO.tamer ? low : (self ?? low);
    return pick ? c.tag(pick.i, `${pick.u.catalog.name} を破壊`) : -1;
  },

  option(c) {
    if (sourceId(c) !== HIMIKO.reina) return -1;
    const { me } = c;
    const opts = options(c);
    const at = (o: number): number => opts.find(x => x.opt === o)?.i ?? -1;
    const raised = realUnits(me.opponent.field).filter(u => u.currentBP > u.bp);
    const worth = raised.reduce((a, u) => a + 1 + u.catalog.cost * 0.25, 0);
    // 手札を 2 枚捨てる。相手 2 体以上か、重い相手（コスト 5 以上）なら割に合う
    if (raised.length >= 2 || worth >= 2.5) return c.tag(at(1), `レイナ ②: ${raised.length} 体を破壊`);
    return c.tag(at(0), `レイナ ①（破壊できる相手 ${raised.length} 体）`);
  },

  /** サリエル・求愛のダンスの回収：レイナ → ダークテイマー → 卑弥呼 → 価値の高いもの。選ばれし者の 5 枚から 1 枚も同じ */
  pickCard(c) {
    const { me } = c;
    // マリンステラガールの起動で捨てる 1 枚（ユーザー）: すぐ使う時を除いてレイシー
    if (!OFF.has('stella') && sourceId(c) === HIMIKO.stella) {
      const hand = picks(c).filter(p => me.hand.some(h => h.id === p.card.id));
      const lacey = hand.find(p => idOf(p.card) === HIMIKO.lacey);
      const usingNow = comboStarter(me) === HIMIKO.lacey;
      if (lacey && !usingNow) return c.tag(lacey.i, 'ステラ: レイシーを捨てる');
      return -1;
    }
    const cands = picks(c).filter(p => !me.hand.some(h => h.id === p.card.id) && !me.trigger.some(t => t.id === p.card.id));
    if (cands.length === 0 || cands.length !== picks(c).length) return -1;
    const want = (id: string): number => {
      if (id === HIMIKO.sariel) return 9;
      if (id === HIMIKO.reina && !hasId(me.hand, HIMIKO.reina)) return 8;
      if (id === HIMIKO.himiko && !units(me.field).some(u => idOf(u) === HIMIKO.himiko)) return 7;
      if (id === HIMIKO.tamer && !hasId(me.hand, HIMIKO.tamer)) return 6;
      if (id === HIMIKO.angra) return !OFF.has('angraPick') && !hasId(me.hand, HIMIKO.angra) ? 9 : 5;
      if (id === HIMIKO.pazuzu) return 4.5;
      return 0;
    };
    const best = [...cands].sort((a, b) => want(idOf(b.card)) - want(idOf(a.card)))[0];
    if (!best || want(idOf(best.card)) <= 0) return -1;
    return c.tag(best.i, `手札に加える: ${best.card.catalog.name}`);
  },
};

export const makeHimiko = (strict: boolean): DeckRoutineAgent => new DeckRoutineAgent(himikoPlaybook, strict);
