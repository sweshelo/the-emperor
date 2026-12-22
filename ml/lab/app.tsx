import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import keywordsData from '../../suit/catalog/keywords.json';
import { Markdown } from './markdown';
import { MapView, type MapPoint } from './map3d';

// ---- サーバの返す形 ----

interface Card {
  id: string;
  name: string;
  type: string;
  color: number;
  cost: number;
  bp: number[];
  species: string[];
  ability: string;
  img: string;
  rarity: string;
  implemented: boolean;
}
interface Ability {
  timings: string[];
  subject: string;
  effects: string[];
  negative: string[];
  side: string;
  keywords: string[];
}
interface Link {
  from: string;
  to: string;
  reasons: string[];
  score: number;
}
interface CardDetail {
  id: string;
  abilities: Ability[];
  tags: { produces: string[]; consumes: string[] };
  text: { id: string; sim: number; parts?: Record<string, number> }[];
  enables: Link[];
  enabledBy: Link[];
}
interface DeckRow {
  key: string;
  name: string;
  sets: string[];
  routine?: string;
  ranked: boolean;
  taughtWeight: number;
  hasPlan: boolean;
  description?: string;
  unimplemented: number;
  winSpecialized?: number;
  winGeneric?: number;
  cards: string[];
}
interface DeckSummary {
  run?: string;
  evalRound?: number;
  decks: DeckRow[];
}
interface DeckDetail {
  entry: { key: string; name: string; sets: string[]; cards: string[]; jokers: string[]; description?: string; plan?: string; combo?: unknown; keycards?: unknown };
  routine?: string;
  doc?: { file: string; markdown: string };
  pairs: Link[];
  onEveryUnit: { id: string; units: number }[];
  eval?: { run: string; round: number; rows: { opponent: string; winRate: number; games: number }[] };
  runs: string[];
}

// ---- 受け取りの確認（型アサーションを使わず、形を見てから使う） ----

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const isCardList = (v: unknown): v is Card[] => Array.isArray(v) && v.every(c => isRecord(c) && typeof c.id === 'string');
const isCardDetail = (v: unknown): v is CardDetail => isRecord(v) && Array.isArray(v.enables) && Array.isArray(v.text);
const isDeckSummary = (v: unknown): v is DeckSummary => isRecord(v) && Array.isArray(v.decks);
const isDeckDetail = (v: unknown): v is DeckDetail => isRecord(v) && isRecord(v.entry) && Array.isArray(v.pairs);
const isMapPoints = (v: unknown): v is MapPoint[] =>
  Array.isArray(v) && v.every(x => isRecord(x) && typeof x.id === 'string' && Array.isArray(x.p) && x.p.length === 3);

async function getJson<T>(url: string, guard: (v: unknown) => v is T): Promise<T | undefined> {
  const v: unknown = await (await fetch(url)).json();
  return guard(v) ? v : undefined;
}

// ---- The Magician から移植（helper/image.ts・helper/color.ts・CardDetailWindow のキーワード表示） ----

function imageUrl(img: string, size: 'small' | 'normal' = 'small'): string {
  const base = `https://coj.sega.jp/player/img${img}`;
  return size === 'normal' ? base.replace('large_card/card_large_', 'card/card_') : base.replace('large_card/card_large_', 'thum/thum_');
}
/** 手元のサムネイル（ml/data/thum。サーバが配信し、無ければ公式サイトへ転送する） */
/** 近さの内訳の表示名（build_neighbors.py の指標の名前 → 短い名前） */
const PART_LABEL: Record<string, string> = { 発動タイミング: 'タイミング', 効果の種別: '種別', 効果の対象: '対象', 属性: '属性', 種族: '種族' };

/** 近さと、その内訳（指標ごとに 0〜1。濃いほど一致） */
function NearInfo({ sim, parts }: { sim: number; parts?: Record<string, number> }) {
  return (
    <span className="near-info">
      <span className="muted">{closeness(sim)}</span>
      {parts && (
        <span className="parts">
          {Object.entries(parts).map(([k, v]) => (
            <span key={k} className="part" style={{ opacity: 0.35 + 0.65 * v }} title={`${k} ${v.toFixed(2)}`}>
              {PART_LABEL[k] ?? k}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/** 近さ（全カードの組の中での順位 0〜1）を「上位 x%」で出す */
export const closeness = (pct: number): string => `近さ 上位 ${Math.max(0.01, (1 - pct) * 100).toFixed(2)}%`;
const thumbUrl = (id: string): string => `/thum/${encodeURIComponent(id)}.jpg`;
const COLOR_HEX: Record<number, string> = { 0: '#9ca3af', 1: '#dc2626', 2: '#eab308', 3: '#3b82f6', 4: '#22c55e', 5: '#9333ea' };
const COLOR_NAME: Record<number, string> = { 0: '無', 1: '赤', 2: '黄', 3: '青', 4: '緑', 5: '紫' };
const TYPE_NAME: Record<string, string> = {
  unit: 'ユニット',
  advanced_unit: '進化',
  intercept: 'インターセプト',
  trigger: 'トリガー',
  joker: 'ジョーカー',
  virus: 'ウィルス',
};
const TIMING_NAME: Record<string, string> = {
  drive: '出た時', break: '破壊時', attack: 'アタック時', turnStart: 'ターン開始時', turnEnd: 'ターン終了時', battle: '戦闘時',
  playerAttackSuccess: 'P アタック成功時', overclock: 'オーバークロック時', clockup: 'クロックアップ時', continuous: '常時',
  block: 'ブロック時', boot: '起動', battleWin: '戦闘勝利時', intercept: 'インターセプト', handes: '捨てられた時',
  playerAttackReceived: 'P アタックを受けた時', other: 'その他',
};
const EFFECT_NAME: Record<string, string> = {
  keywordGrant: 'キーワード付与', bpUp: 'BP+', damage: 'ダメージ', draw: 'ドロー', destroy: '破壊', summon: '特殊召喚', search: 'サーチ',
  purple: '紫ゲージ', bpDown: 'BP-', actionConsume: '行動権消費', banish: '消滅', levelUp: 'レベル+', cpUp: 'CP+', recycle: '回収',
  bounce: '手札に戻す', triggerDestroy: 'トリガー破壊', discardSelf: '自分の手札を捨てる', deckReturn: 'デッキに戻す',
  discardOpp: 'ハンデス', actionRecover: '行動権回復', lifeDamageOpp: 'ライフダメージ', costDown: 'コスト-', cpDown: 'CP-',
  lifeDamageSelf: '自分にライフダメージ', cantBlockOrAttack: '攻撃・防御禁止', exile: '除外', create: '生成', virus: 'ウィルス',
  levelDown: 'レベル-', jokerGauge: 'ジョーカーゲージ', deathCounter: 'デスカウンター', lifeGain: 'ライフ回復',
  keywordRemove: 'キーワード除去', costUp: 'コスト+',
};
const TAG_NAME: Record<string, string> = {
  enter: 'ユニットが出る', reenter: '出し直し', selfBreak: '自壊・破壊時', trash: '捨札', handes: '手札を捨てる', level: 'レベル',
  action: '行動権回復・アタック時', lifeSelf: '自分のライフ', purple: '紫ゲージ', tribe: '種族', keyword: 'キーワード',
};
const tagLabel = (t: string): string => {
  const [kind = t, arg] = t.split(':');
  return arg ? `${TAG_NAME[kind] ?? kind}【${arg}】` : (TAG_NAME[kind] ?? kind);
};

interface Keyword {
  title: string;
  matcher: string;
  text?: string;
  description?: string;
}
const KEYWORDS: Keyword[] = Array.isArray(keywordsData) ? keywordsData : [];

const pct = (v: number | undefined): string => (v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);

// ---- ルーティング（#/cards/ID、#/decks/KEY） ----

function useHash(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const on = () => setParts(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return parts;
}
const go = (...parts: string[]) => {
  window.location.hash = `#/${parts.map(encodeURIComponent).join('/')}`;
};

// ---- 部品 ----

function CardThumb({ card, onClick, badge }: { card: Card | undefined; onClick?: () => void; badge?: ReactNode }) {
  if (!card) return null;
  return (
    <button className={`thumb ${card.implemented ? '' : 'unimpl'}`} onClick={onClick} title={`${card.name}\n${card.ability}`}>
      <img src={imageUrl(card.img)} alt={card.name} loading="lazy" />
      {badge !== undefined && <span className="badge">{badge}</span>}
      {!card.implemented && <span className="warn">未実装</span>}
    </button>
  );
}

function AbilityText({ text }: { text: string }) {
  const found = KEYWORDS.filter(k => text.includes(k.matcher));
  return (
    <>
      <div className="ability">{text || '（効果なし）'}</div>
      {found.length > 0 && (
        <div className="chips">
          {found.map(k => (
            <span key={k.title} className="chip kw" title={[k.text, k.description].filter(Boolean).join('\n')}>
              {k.title}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

function CardLine({ card, onClick, right }: { card: Card | undefined; onClick: () => void; right: ReactNode }) {
  if (!card) return null;
  return (
    <div className="line" onClick={onClick}>
      <img src={imageUrl(card.img)} alt="" loading="lazy" />
      <div className="line-body">
        <div className="line-title">
          <span className="dot" style={{ background: COLOR_HEX[card.color] }} />
          {card.name}
          <span className="muted"> {TYPE_NAME[card.type] ?? card.type}・{card.cost}</span>
          {!card.implemented && <span className="warn-inline">未実装</span>}
        </div>
        <div className="line-sub">{right}</div>
      </div>
    </div>
  );
}

// ---- カード ----

function CardsPage({ cards, byId, selected }: { cards: Card[]; byId: Map<string, Card>; selected?: string }) {
  const [q, setQ] = useState('');
  const [color, setColor] = useState(-1);
  const [type, setType] = useState('');
  const [onlyImpl, setOnlyImpl] = useState(false);
  const [limit, setLimit] = useState(240);
  const filtered = useMemo(() => {
    const words = q.trim().split(/\s+/).filter(Boolean);
    return cards.filter(
      c =>
        c.type !== 'joker' &&
        (color < 0 || c.color === color) &&
        (!type || c.type === type) &&
        (!onlyImpl || c.implemented) &&
        words.every(w => c.name.includes(w) || c.ability.includes(w) || c.species.some(s => s.includes(w)) || c.id === w)
    );
  }, [cards, q, color, type, onlyImpl]);

  return (
    <div className="split">
      <section className="pane list-pane">
        <div className="filters">
          <input placeholder="名前・効果・種族で検索（空白で AND）" value={q} onChange={e => setQ(e.target.value)} />
          <select value={color} onChange={e => setColor(Number(e.target.value))}>
            <option value={-1}>全色</option>
            {Object.entries(COLOR_NAME).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <select value={type} onChange={e => setType(e.target.value)}>
            <option value="">全種別</option>
            {Object.entries(TYPE_NAME).filter(([k]) => k !== 'joker').map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <label><input type="checkbox" checked={onlyImpl} onChange={e => setOnlyImpl(e.target.checked)} />実装済みだけ</label>
          <span className="muted">{filtered.length} 枚</span>
        </div>
        <div className="grid">
          {filtered.slice(0, limit).map(c => (
            <CardThumb key={c.id} card={c} onClick={() => go('cards', c.id)} />
          ))}
        </div>
        {filtered.length > limit && <button className="more" onClick={() => setLimit(limit + 240)}>もっと見る</button>}
      </section>
      <section className="pane detail-pane">{selected ? <CardPanel id={selected} byId={byId} /> : <p className="muted">カードを選ぶと、テキストの近いカードと反応しそうなカードが出ます。</p>}</section>
    </div>
  );
}

function CardPanel({ id, byId }: { id: string; byId: Map<string, Card> }) {
  const card = byId.get(id);
  const [detail, setDetail] = useState<CardDetail | undefined>();
  const [tab, setTab] = useState<'enables' | 'enabledBy' | 'text'>('enables');
  const [sameColor, setSameColor] = useState(false);
  const [onlyImpl, setOnlyImpl] = useState(false);
  useEffect(() => {
    setDetail(undefined);
    getJson(`/api/cards/${encodeURIComponent(id)}`, isCardDetail).then(setDetail);
  }, [id]);
  if (!card) return <p>カード {id} が見つかりません</p>;

  const keep = (otherId: string) => {
    const o = byId.get(otherId);
    if (!o) return false;
    if (onlyImpl && !o.implemented) return false;
    if (sameColor && o.color !== card.color && o.color !== 0) return false;
    return true;
  };
  const list = (() => {
    if (!detail) return <p className="muted">読み込み中…</p>;
    if (tab === 'text') {
      const rows = detail.text.filter(t => keep(t.id));
      if (rows.length === 0) return <p className="muted">近いテキストの表がありません（ml/lab/build_neighbors.py）</p>;
      return rows.map(t => <CardLine key={t.id} card={byId.get(t.id)} onClick={() => go('cards', t.id)} right={<NearInfo sim={t.sim} parts={t.parts} />} />);
    }
    const links = (tab === 'enables' ? detail.enables : detail.enabledBy).filter(l => keep(tab === 'enables' ? l.to : l.from));
    if (links.length === 0) return <p className="muted">該当なし</p>;
    return links.map(l => {
      const other = tab === 'enables' ? l.to : l.from;
      return (
        <CardLine
          key={other}
          card={byId.get(other)}
          onClick={() => go('cards', other)}
          right={l.reasons.map((r, i) => <div key={i}>{r}</div>)}
        />
      );
    });
  })();

  return (
    <div className="card-panel">
      <div className="card-head">
        <img className="card-big" src={imageUrl(card.img, 'normal')} alt={card.name} />
        <div>
          <h2>
            <span className="dot" style={{ background: COLOR_HEX[card.color] }} />
            {card.name}
          </h2>
          <div className="muted">
            {card.id}・{TYPE_NAME[card.type] ?? card.type}・コスト {card.cost}
            {card.bp.length > 0 && `・BP ${card.bp.join(' / ')}`}
            {card.species.length > 0 && `・${card.species.map(s => `【${s}】`).join('')}`}
          </div>
          {!card.implemented && <div className="warn-inline">シミュレータ未実装（学習では効果なしとして動く）</div>}
          <AbilityText text={card.ability} />
          {detail && (
            <>
              <div className="chips">
                {detail.abilities.map((a, i) => (
                  <span key={i} className="chip">
                    {a.timings.map(t => TIMING_NAME[t] ?? t).join('・') || '—'}: {a.effects.map(e => (a.negative.includes(e) ? `自${EFFECT_NAME[e] ?? e}` : (EFFECT_NAME[e] ?? e))).join('・') || '—'}
                  </span>
                ))}
              </div>
              <div className="chips">
                {detail.tags.produces.map(t => <span key={`p${t}`} className="chip out">起こす: {tagLabel(t)}</span>)}
                {detail.tags.consumes.map(t => <span key={`c${t}`} className="chip in">反応: {tagLabel(t)}</span>)}
              </div>
            </>
          )}
        </div>
      </div>
      <div className="tabs">
        <button className={tab === 'enables' ? 'on' : ''} onClick={() => setTab('enables')}>このカードで働く {detail ? `(${detail.enables.length})` : ''}</button>
        <button className={tab === 'enabledBy' ? 'on' : ''} onClick={() => setTab('enabledBy')}>このカードを働かせる {detail ? `(${detail.enabledBy.length})` : ''}</button>
        <button className={tab === 'text' ? 'on' : ''} onClick={() => setTab('text')}>効果が近い</button>
        <label><input type="checkbox" checked={sameColor} onChange={e => setSameColor(e.target.checked)} />同じ色（＋無色）</label>
        <label><input type="checkbox" checked={onlyImpl} onChange={e => setOnlyImpl(e.target.checked)} />実装済みだけ</label>
      </div>
      <div className="lines">{list}</div>
    </div>
  );
}

// ---- デッキ ----

function DecksPage({ byId, selected }: { byId: Map<string, Card>; selected?: string }) {
  const [summary, setSummary] = useState<DeckSummary | undefined>();
  const [set, setSet] = useState('');
  useEffect(() => {
    getJson('/api/decks', isDeckSummary).then(setSummary);
  }, []);
  if (selected) return <DeckPanel deckKey={selected} byId={byId} />;
  if (!summary) return <p className="muted">読み込み中…</p>;
  const sets = [...new Set(summary.decks.flatMap(d => d.sets))];
  const rows = summary.decks.filter(d => !set || d.sets.includes(set));
  return (
    <section className="pane">
      <div className="filters">
        <select value={set} onChange={e => setSet(e.target.value)}>
          <option value="">全セット</option>
          {sets.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <span className="muted">
          {rows.length} デッキ。教師・勝率は最新の模倣学習 {summary.run ?? '—'}（{summary.evalRound ?? '—'} ラウンド目の評価、モデルが同じデッキで戦った勝率）
        </span>
      </div>
      <table className="decks">
        <thead>
          <tr>
            <th>デッキ</th>
            <th>セット</th>
            <th>ルーチン</th>
            <th>ランク</th>
            <th>教師</th>
            <th>対専用</th>
            <th>対汎用</th>
            <th>未実装</th>
            <th>プラン</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(d => (
            <tr key={d.key} onClick={() => go('decks', d.key)} className={d.routine && d.taughtWeight === 0 ? 'untaught' : ''}>
              <td>
                <strong>{d.name}</strong> <span className="muted">{d.key}</span>
              </td>
              <td className="muted">{d.sets.join(', ')}</td>
              <td>{d.routine ?? <span className="muted">—</span>}</td>
              <td>{d.ranked ? '●' : ''}</td>
              <td>{d.taughtWeight > 0 ? `×${d.taughtWeight}` : d.routine ? <span className="warn-inline">未</span> : ''}</td>
              <td>{pct(d.winSpecialized)}</td>
              <td>{pct(d.winGeneric)}</td>
              <td>{d.unimplemented > 0 ? <span className="warn-inline">{d.unimplemented} 種</span> : ''}</td>
              <td>{d.hasPlan ? '●' : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function DeckPanel({ deckKey, byId }: { deckKey: string; byId: Map<string, Card> }) {
  const [d, setD] = useState<DeckDetail | undefined>();
  const [run, setRun] = useState('');
  useEffect(() => {
    fetch(`/api/decks/${encodeURIComponent(deckKey)}${run ? `?run=${encodeURIComponent(run)}` : ''}`)
      .then(r => r.json())
      .then((x: unknown) => setD(isDeckDetail(x) ? x : undefined));
  }, [deckKey, run]);
  if (!d) return <p className="muted">読み込み中…</p>;
  const counts = new Map<string, number>();
  for (const id of d.entry.cards) counts.set(id, (counts.get(id) ?? 0) + 1);
  const unique = [...counts.keys()].sort((a, b) => (byId.get(a)?.cost ?? 0) - (byId.get(b)?.cost ?? 0));
  return (
    <div className="deck-panel">
      <p>
        <a href="#/decks">← デッキ一覧</a>
      </p>
      <h2>
        {d.entry.name} <span className="muted">{d.entry.key}・{d.entry.sets.join(', ')}・{d.entry.cards.length} 枚</span>
      </h2>
      {d.entry.description && <p>{d.entry.description}</p>}
      {d.entry.plan && <div className="plan"><strong>プラン</strong><Markdown source={d.entry.plan} /></div>}
      <div className="grid deck-grid">
        {unique.map(id => (
          <CardThumb key={id} card={byId.get(id)} badge={`×${counts.get(id)}`} onClick={() => go('cards', id)} />
        ))}
      </div>
      {d.entry.jokers.length > 0 && <p className="muted">ジョーカー: {d.entry.jokers.join(' / ')}</p>}

      <div className="two-col">
        <section>
          {d.onEveryUnit.length > 0 && (
            <>
              <h3>ユニットを出すたびに働く（デッキのユニット {d.onEveryUnit[0]?.units} 枚）</h3>
              <div className="grid">
                {d.onEveryUnit.map(h => (
                  <CardThumb key={h.id} card={byId.get(h.id)} badge={`×${counts.get(h.id)}`} onClick={() => go('cards', h.id)} />
                ))}
              </div>
            </>
          )}
          <h3>デッキ内で反応しそうな組（{d.pairs.length}）</h3>
          <div className="lines">
            {d.pairs.slice(0, 80).map((l, i) => {
              const a = byId.get(l.from);
              const b = byId.get(l.to);
              return (
                <div key={i} className="pair">
                  <CardThumb card={a} onClick={() => go('cards', l.from)} />
                  <span className="arrow">→</span>
                  <CardThumb card={b} onClick={() => go('cards', l.to)} />
                  <div className="pair-body">
                    <div>
                      <strong>{a?.name}</strong> → <strong>{b?.name}</strong>
                    </div>
                    {l.reasons.map((r, j) => <div key={j} className="muted">{r}</div>)}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
        <section>
          <h3>学習モデルの勝率（同じデッキで戦った時）</h3>
          <select value={run || d.eval?.run || ''} onChange={e => setRun(e.target.value)}>
            {d.runs.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
          {d.eval && d.eval.rows.length > 0 ? (
            <table>
              <thead>
                <tr><th>相手</th><th>勝率</th><th>試合</th></tr>
              </thead>
              <tbody>
                {d.eval.rows.map(r => (
                  <tr key={r.opponent}><td>{r.opponent}</td><td>{pct(r.winRate)}</td><td>{r.games}</td></tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">この実行の評価にこのデッキはありません</p>
          )}
          {d.eval && <p className="muted">{d.eval.run} の {d.eval.round} ラウンド目</p>}
          <h3>ルーチン {d.routine ?? '（なし：汎用ルーチン）'}</h3>
          {d.doc ? (
            <>
              <p className="muted">{d.doc.file}</p>
              <Markdown source={d.doc.markdown} />
            </>
          ) : (
            <p className="muted">指南の文書が見つかりません</p>
          )}
        </section>
      </div>
    </div>
  );
}

// ---- 距離図 ----

function MapPage({ byId }: { byId: Map<string, Card> }) {
  const [points, setPoints] = useState<MapPoint[] | undefined>();
  const [summary, setSummary] = useState<DeckSummary | undefined>();
  useEffect(() => {
    getJson('/api/map', isMapPoints).then(p => setPoints(p ?? []));
    getJson('/api/decks', isDeckSummary).then(setSummary);
  }, []);
  if (!points) return <p className="muted">読み込み中…</p>;
  if (points.length === 0) return <p className="muted">距離図の座標がありません。ml/lab/build_neighbors.py を実行してください。</p>;
  return (
    <MapView
      points={points}
      byId={byId}
      decks={summary?.decks ?? []}
      thumbUrl={thumbUrl}
      colorHex={COLOR_HEX}
      colorName={COLOR_NAME}
      typeName={TYPE_NAME}
      onOpen={id => go('cards', id)}
    />
  );
}

// ---- 全体 ----

function App() {
  const [cards, setCards] = useState<Card[]>([]);
  const parts = useHash();
  useEffect(() => {
    getJson('/api/cards', isCardList).then(c => setCards(c ?? []));
  }, []);
  const byId = useMemo(() => new Map(cards.map(c => [c.id, c])), [cards]);
  const [page = 'cards', arg] = parts;
  return (
    <>
      <header>
        <strong>COJ Lab</strong>
        <a className={page === 'cards' || page === '' ? 'on' : ''} href="#/cards">カード</a>
        <a className={page === 'map' ? 'on' : ''} href="#/map">距離図</a>
        <a className={page === 'decks' ? 'on' : ''} href="#/decks">デッキ・ルーチン</a>
      </header>
      <main>
        {cards.length === 0 ? (
          <p className="muted">読み込み中…</p>
        ) : page === 'map' ? (
          <MapPage byId={byId} />
        ) : page === 'decks' ? (
          <DecksPage byId={byId} selected={arg} />
        ) : (
          <CardsPage cards={cards} byId={byId} selected={arg} />
        )}
      </main>
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
