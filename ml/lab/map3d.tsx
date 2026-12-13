/**
 * 距離図：効果の近さ（ml/lab/similarity.py）を t-SNE で 3 次元に縮めた点群（ml/lab/build_neighbors.py の map3d.json）。
 * 近い点ほど効果が似ている。遠い点同士の距離はあまり意味を持たない（t-SNE の性質）。
 * canvas に自前で透視投影して描く（ドラッグで回転・ホイールで拡大）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

export interface MapCard {
  id: string;
  name: string;
  type: string;
  color: number;
  cost: number;
  img: string;
  ability: string;
  species: string[];
  rarity: string;
  implemented: boolean;
}
export interface MapPoint {
  id: string;
  p: [number, number, number];
}
export interface MapDeck {
  key: string;
  name: string;
  cards: string[];
}

type ColorMode = 'color' | 'type' | 'impl';
/** 点の代わりに何を描くか */
type Display = 'dot' | 'circle' | 'card';

/** サムネイル（120×169）からイラストを正方形に切り出す位置（幅に対する割合）。左右の枠を落とし、顔の来やすい上寄り */
const ART_CROP = { x: 0.08, y: 0.1, size: 0.84 };
/** 画像を同時に読み込む数（手元の ml/data/thum から配信するので多めでよい） */
const IMAGE_CONCURRENCY = 16;
/** 丸く切り抜いたスプライトの直径（px）。これを縮小・拡大して描く */
const CIRCLE_PX = 64;
/** 点・画像の基本の大きさ（拡大率 1・大きさ 1 の時の半径 px）。拡大率に比例させる */
const BASE_RADIUS = 2.6;
const BASE_IMAGE = 14;

/** 発光させるレアリティと色（SR 金・VR 銀・R 銅） */
const GLOW: Record<string, string> = { sr: '#fbbf24', vr: '#e2e8f0', r: '#d97706' };
/** 強調に使えるレアリティ（表示順） */
const RARITIES = ['sr', 'vr', 'r', 'uc', 'c', 'pr', 'sp'];

/**
 * イラストを丸く切り抜いたスプライト（画像を読み込んだ時に 1 回だけ作る）。
 * 毎フレームのクリップは重いので、切り抜いたものを drawImage するだけにする
 */
function makeCircle(img: HTMLImageElement): HTMLCanvasElement {
  const D = CIRCLE_PX;
  const out = document.createElement('canvas');
  out.width = D;
  out.height = D;
  const ctx = out.getContext('2d');
  if (!ctx) return out;
  const iw = img.naturalWidth;
  const ih = img.naturalHeight;
  const side = Math.min(iw * ART_CROP.size, ih);
  ctx.beginPath();
  ctx.arc(D / 2, D / 2, D / 2, 0, Math.PI * 2);
  ctx.clip();
  ctx.drawImage(img, iw * ART_CROP.x, ih * ART_CROP.y, side, side, 0, 0, D, D);
  return out;
}

/**
 * レアリティの発光（後光）のスプライト。色ごとに 1 枚だけ作り、カードの後ろに重ねて描く。
 * shadowBlur を毎フレーム使うと重いので、ぼかしは放射状のグラデーションで作っておく
 */
function makeGlow(color: string): HTMLCanvasElement {
  const D = CIRCLE_PX;
  const out = document.createElement('canvas');
  out.width = D;
  out.height = D;
  const ctx = out.getContext('2d');
  if (!ctx) return out;
  const g = ctx.createRadialGradient(D / 2, D / 2, 0, D / 2, D / 2, D / 2);
  g.addColorStop(0, color);
  g.addColorStop(0.45, color);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, D, D);
  return out;
}

const TYPE_HEX: Record<string, string> = {
  unit: '#60a5fa',
  advanced_unit: '#f472b6',
  intercept: '#f59e0b',
  trigger: '#34d399',
  virus: '#a3a3a3',
  joker: '#e5e7eb',
};

interface Props {
  points: MapPoint[];
  byId: Map<string, MapCard>;
  decks: MapDeck[];
  /** 距離図で描く画像（手元のサムネイル） */
  thumbUrl: (id: string) => string;
  colorHex: Record<number, string>;
  typeName: Record<string, string>;
  colorName: Record<number, string>;
  onOpen: (id: string) => void;
}

interface Projected {
  id: string;
  sx: number;
  sy: number;
  depth: number;
  scale: number;
  /** クリック・ホバーで拾う半径（px） */
  hit: number;
}

const DIST = 3.2;

export function MapView({ points, byId, decks, thumbUrl, colorHex, typeName, colorName, onOpen }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const view = useRef({ yaw: 0.6, pitch: 0.35, zoom: 1, dirty: true });
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const projected = useRef<Projected[]>([]);

  const [q, setQ] = useState('');
  const [deckKey, setDeckKey] = useState('');
  const [mode, setMode] = useState<ColorMode>('color');
  const [spin, setSpin] = useState(false);
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [near, setNear] = useState<{ id: string; sim: number }[]>([]);
  const [display, setDisplay] = useState<Display>('dot');
  const [size, setSize] = useState(1);
  const [loaded, setLoaded] = useState(0);
  /** レアリティで発光させる（SR 金・VR 銀・R 銅） */
  const [glow, setGlow] = useState(false);
  /** 強調するレアリティ（空なら絞らない） */
  const [rarities, setRarities] = useState<ReadonlySet<string>>(new Set());
  // 読み込み数の表示は間引いて更新する（1 枚ごとに描き直すと重い）
  const loadedCount = useRef(0);
  const loadedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 画像の読み込み（表示を点以外にした時だけ）。優先度の高いものから順に、同時に IMAGE_CONCURRENCY 枚まで
  const images = useRef(new Map<string, HTMLImageElement>());
  /** 丸く切り抜いたスプライト（画像を読み込んだ時に 1 回だけ作る） */
  const circles = useRef(new Map<string, HTMLCanvasElement>());
  const queue = useRef<string[]>([]);
  const active = useRef(0);
  const requested = useRef(new Set<string>());

  // 強調するカード（検索・デッキ・レアリティの AND）。どれも指定がなければ全部を普通に描く
  const highlight = useMemo(() => {
    const words = q.trim().split(/\s+/).filter(Boolean);
    const deck = decks.find(d => d.key === deckKey);
    if (words.length === 0 && !deck && rarities.size === 0) return null;
    const set = new Set<string>();
    for (const pt of points) {
      const c = byId.get(pt.id);
      if (!c) continue;
      const hitWords = words.every(w => c.name.includes(w) || c.ability.includes(w) || c.species.some(s => s.includes(w)));
      const hitDeck = !deck || deck.cards.includes(pt.id);
      const hitRarity = rarities.size === 0 || rarities.has(c.rarity);
      if (hitWords && hitDeck && hitRarity) set.add(pt.id);
    }
    return set;
  }, [q, deckKey, rarities, points, byId, decks]);

  useEffect(() => {
    if (!selected) {
      setNear([]);
      return;
    }
    fetch(`/api/cards/${encodeURIComponent(selected)}`)
      .then(r => r.json())
      .then((v: unknown) => {
        const text = typeof v === 'object' && v !== null && 'text' in v && Array.isArray(v.text) ? v.text : [];
        const rows: { id: string; sim: number }[] = [];
        for (const t of text) {
          if (typeof t === 'object' && t !== null && 'id' in t && 'sim' in t && typeof t.id === 'string' && typeof t.sim === 'number') rows.push({ id: t.id, sim: t.sim });
        }
        setNear(rows.slice(0, 10));
      });
  }, [selected]);

  const colorOf = (c: MapCard | undefined): string => {
    if (!c) return '#888';
    if (mode === 'type') return TYPE_HEX[c.type] ?? '#888';
    if (mode === 'impl') return c.implemented ? '#22c55e' : '#f97316';
    return colorHex[c.color] ?? '#888';
  };

  useEffect(() => {
    if (display === 'dot') return;
    // 選んだカード → 近いカード → 強調中のカード → 残り、の順に並べ直す（読み込み済み・読み込み中は除く）
    const first = [selected, ...near.map(n => n.id), ...(highlight ? [...highlight] : [])].filter((x): x is string => !!x);
    const firstSet = new Set(first);
    const rest = points.map(p => p.id).filter(id => !firstSet.has(id));
    queue.current = [...new Set([...first, ...rest])].filter(id => !requested.current.has(id));
    const pump = () => {
      while (active.current < IMAGE_CONCURRENCY && queue.current.length > 0) {
        const id = queue.current.shift();
        if (!id || requested.current.has(id)) continue;
        const c = byId.get(id);
        if (!c) continue;
        requested.current.add(id);
        active.current++;
        const img = new Image();
        const done = (ok: boolean) => {
          active.current--;
          if (ok) {
            images.current.set(id, img);
            circles.current.set(id, makeCircle(img));
            view.current.dirty = true;
            loadedCount.current++;
            loadedTimer.current ??= setTimeout(() => {
              loadedTimer.current = null;
              setLoaded(loadedCount.current);
            }, 300);
          }
          pump();
        };
        img.onload = () => done(true);
        img.onerror = () => done(false);
        img.src = thumbUrl(c.id);
      }
    };
    pump();
  }, [display, selected, near, highlight, points, byId, thumbUrl]);

  const spinRef = useRef(spin);
  spinRef.current = spin;

  // 描画のたびに参照する値（useEffect の中の描画関数から見る）
  const latest = useRef({ highlight, selected, near, colorOf, display, size, glow });
  latest.current = { highlight, selected, near, colorOf, display, size, glow };
  useEffect(() => {
    view.current.dirty = true;
  }, [highlight, selected, near, mode, display, size, glow]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let raf = 0;
    const glowSprites = new Map(Object.entries(GLOW).map(([rarity, color]) => [rarity, makeGlow(color)]));

    const project = (w: number, h: number): Projected[] => {
      const { yaw, pitch, zoom } = view.current;
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      const radius = Math.min(w, h) * 0.42 * zoom;
      const out: Projected[] = [];
      for (const pt of points) {
        const [x, y, z] = pt.p;
        const x1 = x * cy - z * sy;
        const z1 = x * sy + z * cy;
        const y1 = y * cp - z1 * sp;
        const z2 = y * sp + z1 * cp;
        const f = DIST / (DIST - z2);
        out.push({ id: pt.id, sx: w / 2 + x1 * radius * f, sy: h / 2 - y1 * radius * f, depth: z2, scale: f, hit: 8 });
      }
      return out.sort((a, b) => a.depth - b.depth);
    };

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const { highlight: hl, selected: sel, near: nb, colorOf: col, display: disp, size: sz, glow: gl } = latest.current;
      // 大きさは拡大率に比例（大きさの設定はそれに掛ける倍率）
      const zoomSize = view.current.zoom * sz;
      const pr = project(w, h);
      projected.current = pr;
      const at = new Map(pr.map(p => [p.id, p]));

      // 選んだカードと近いカードを線で結ぶ
      const from = sel ? at.get(sel) : undefined;
      if (from) {
        ctx.lineWidth = 1;
        for (const n of nb) {
          const to = at.get(n.id);
          if (!to) continue;
          ctx.strokeStyle = `rgba(56,189,248,${0.25 + 0.6 * Math.max(0, 1 - (1 - n.sim) / 0.003)})`;
          ctx.beginPath();
          ctx.moveTo(from.sx, from.sy);
          ctx.lineTo(to.sx, to.sy);
          ctx.stroke();
        }
      }
      const nearSet = new Set(nb.map(n => n.id));
      for (const p of pr) {
        const c = byId.get(p.id);
        const on = !hl || hl.has(p.id);
        const focus = p.id === sel || nearSet.has(p.id);
        // 強調の度合い（選んだ・近いカード > 検索やデッキで強調 > ふつう）
        const emph = focus ? 1.8 : on && hl ? 1.35 : 1;
        // 奥ほど少し暗く（-1〜1 の奥行きを 0.55〜1 に）
        const fog = 0.55 + 0.45 * Math.min(1, Math.max(0, (p.depth + 1) / 2));
        const circle = disp === 'circle' ? circles.current.get(p.id) : undefined;
        const img = disp === 'card' ? images.current.get(p.id) : undefined;
        // レアリティの後光（後ろに重ねる）。半径は描くものの大きさに合わせる
        const halo = gl && c && (on || focus) ? glowSprites.get(c.rarity) : undefined;
        const drawHalo = (radius: number) => {
          if (!halo) return;
          ctx.globalAlpha = 0.85 * fog;
          ctx.drawImage(halo, p.sx - radius, p.sy - radius, radius * 2, radius * 2);
        };
        if (circle && c) {
          // 丸く切り抜いたイラスト。色分けは細い輪で示す（小さすぎる時は省く）
          const r = (BASE_IMAGE / 2) * zoomSize * p.scale * emph;
          drawHalo(r * 1.9);
          ctx.globalAlpha = on || focus ? fog : 0.08;
          ctx.drawImage(circle, p.sx - r, p.sy - r, r * 2, r * 2);
          if (focus || r >= 4) {
            ctx.globalAlpha = on || focus ? 0.9 : 0.08;
            ctx.strokeStyle = focus ? (p.id === sel ? '#fff' : '#38bdf8') : col(c);
            ctx.lineWidth = focus ? Math.max(1.5, r * 0.12) : Math.max(1, r * 0.07);
            ctx.beginPath();
            ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2);
            ctx.stroke();
          }
          p.hit = Math.max(8, r);
          continue;
        }
        if (img && c) {
          // カード全体。枠の色は色分けの設定に従う
          const w2 = BASE_IMAGE * zoomSize * p.scale * emph;
          const h2 = w2 * (img.naturalHeight / Math.max(1, img.naturalWidth));
          drawHalo(h2 * 0.95);
          ctx.globalAlpha = on || focus ? fog : 0.08;
          ctx.drawImage(img, p.sx - w2 / 2, p.sy - h2 / 2, w2, h2);
          ctx.globalAlpha = on || focus ? 1 : 0.08;
          ctx.strokeStyle = focus ? (p.id === sel ? '#fff' : '#38bdf8') : col(c);
          ctx.lineWidth = focus ? 2 : 1.2;
          ctx.strokeRect(p.sx - w2 / 2, p.sy - h2 / 2, w2, h2);
          p.hit = Math.max(8, w2 / 2);
          continue;
        }
        const r = BASE_RADIUS * zoomSize * p.scale * emph;
        p.hit = Math.max(8, r);
        drawHalo(Math.max(r * 3.2, 5));
        ctx.globalAlpha = on || focus ? (c?.implemented === false ? 0.55 : 0.95) : 0.08;
        ctx.fillStyle = col(c);
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2);
        ctx.fill();
        if (focus) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = p.id === sel ? '#fff' : '#38bdf8';
          ctx.lineWidth = p.id === sel ? 2 : 1.2;
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
      // 強調が少ない時は名前も出す
      if (hl && hl.size <= 40) {
        ctx.font = '11px system-ui, sans-serif';
        ctx.fillStyle = '#e2e8f0';
        for (const p of pr) if (hl.has(p.id)) ctx.fillText(byId.get(p.id)?.name ?? '', p.sx + p.hit + 2, p.sy - 4);
      }
    };

    const tick = () => {
      if (spinRef.current) {
        view.current.yaw += 0.003;
        view.current.dirty = true;
      }
      if (view.current.dirty) {
        view.current.dirty = false;
        draw();
      }
      raf = requestAnimationFrame(tick);
    };
    const onResize = () => {
      view.current.dirty = true;
    };
    window.addEventListener('resize', onResize);
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
    };
  }, [points, byId]);

  const pick = (x: number, y: number): string | null => {
    // 手前（配列の後ろ）から見て、拾える範囲に入った最初のもの（画像は重なるので手前を優先）
    for (let i = projected.current.length - 1; i >= 0; i--) {
      const p = projected.current[i];
      if (!p) continue;
      if (Math.abs(p.sx - x) <= p.hit && Math.abs(p.sy - y) <= p.hit) return p.id;
    }
    return null;
  };

  const local = (e: { clientX: number; clientY: number }) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  };

  const sel = selected ? byId.get(selected) : undefined;
  const hov = hover ? byId.get(hover.id) : undefined;

  return (
    <div className="map-wrap">
      <aside className="pane map-side">
        <div className="filters col">
          <input placeholder="名前・効果・種族で強調" value={q} onChange={e => setQ(e.currentTarget.value)} />
          <select value={deckKey} onChange={e => setDeckKey(e.currentTarget.value)}>
            <option value="">デッキで強調しない</option>
            {decks.map(d => (
              <option key={d.key} value={d.key}>
                {d.name}（{d.key}）
              </option>
            ))}
          </select>
          <select value={mode} onChange={e => setMode(e.currentTarget.value === 'type' ? 'type' : e.currentTarget.value === 'impl' ? 'impl' : 'color')}>
            <option value="color">色分け：カードの色</option>
            <option value="type">色分け：種別</option>
            <option value="impl">色分け：実装済み／未実装</option>
          </select>
          <div className="rarity-filter">
            <span className="muted">レアリティで強調</span>
            {RARITIES.map(r => (
              <label key={r}>
                <input
                  type="checkbox"
                  checked={rarities.has(r)}
                  onChange={e => {
                    const next = new Set(rarities);
                    if (e.currentTarget.checked) next.add(r);
                    else next.delete(r);
                    setRarities(next);
                  }}
                />
                {r.toUpperCase()}
              </label>
            ))}
          </div>
          <select value={display} onChange={e => setDisplay(e.currentTarget.value === 'circle' ? 'circle' : e.currentTarget.value === 'card' ? 'card' : 'dot')}>
            <option value="dot">表示：点</option>
            <option value="circle">表示：イラスト（丸）</option>
            <option value="card">表示：カード全体</option>
          </select>
          <label title="拡大率に比例した大きさに、さらに掛ける倍率">
            大きさ ×{size.toFixed(1)}
            <input type="range" min={0.5} max={3} step={0.1} value={size} onChange={e => setSize(Number(e.currentTarget.value))} />
          </label>
          {display !== 'dot' && loaded < points.length && (
            <span className="muted">
              画像 {loaded} / {points.length} 枚（選んだ・強調したカードから先に読み込む。読み込むまでは点）
            </span>
          )}
          <label title="SR は金・VR は銀・R は銅の後光">
            <input type="checkbox" checked={glow} onChange={e => setGlow(e.currentTarget.checked)} />
            レアリティで発光（SR 金・VR 銀・R 銅）
          </label>
          <label>
            <input type="checkbox" checked={spin} onChange={e => setSpin(e.currentTarget.checked)} />
            自動で回す
          </label>
          <div className="legend">
            {mode === 'color' &&
              Object.entries(colorName).map(([k, v]) => (
                <span key={k}>
                  <i style={{ background: colorHex[Number(k)] }} />
                  {v}
                </span>
              ))}
            {mode === 'type' &&
              Object.entries(TYPE_HEX)
                .filter(([k]) => k !== 'joker')
                .map(([k, v]) => (
                  <span key={k}>
                    <i style={{ background: v }} />
                    {typeName[k] ?? k}
                  </span>
                ))}
            {mode === 'impl' && (
              <>
                <span><i style={{ background: '#22c55e' }} />実装済み</span>
                <span><i style={{ background: '#f97316' }} />未実装</span>
              </>
            )}
          </div>
          <span className="muted">
            {highlight ? `${highlight.size} 枚を強調` : `${points.length} 枚`}。ドラッグで回転・ホイールで拡大。点は近いほど効果が似ている（遠い点同士の距離は目安にならない）
          </span>
        </div>
        {sel ? (
          <div className="map-sel">
            <img src={thumbUrl(sel.id)} alt="" />
            <div>
              <strong>{sel.name}</strong>
              <div className="muted">
                {typeName[sel.type] ?? sel.type}・{sel.cost}
                {!sel.implemented && <span className="warn-inline">未実装</span>}
              </div>
              <button onClick={() => onOpen(sel.id)}>カード画面で開く</button>
            </div>
            <div className="ability small">{sel.ability}</div>
            <div className="muted">効果が近い 10 枚（線で結んでいる）</div>
            <div className="lines">
              {near.map(n => {
                const c = byId.get(n.id);
                return (
                  <div key={n.id} className="line" onClick={() => setSelected(n.id)}>
                    {c && <img src={thumbUrl(c.id)} alt="" loading="lazy" />}
                    <div className="line-body">
                      <div className="line-title">{c?.name}</div>
                      <div className="line-sub">近さ 上位 {Math.max(0.01, (1 - n.sim) * 100).toFixed(2)}%</div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="muted">点をクリックすると、そのカードと効果の近いカードを結びます。</p>
        )}
      </aside>
      <div className="map-stage">
        <canvas
          ref={canvasRef}
          className="map-canvas"
          onMouseDown={e => {
            drag.current = { ...local(e), moved: false };
          }}
          onMouseMove={e => {
            const p = local(e);
            const d = drag.current;
            if (d) {
              const dx = p.x - d.x;
              const dy = p.y - d.y;
              if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
              // 手前（+z）の点がドラッグと同じ向きに動くように（yaw を増やすと手前の点は左へ動く）
              view.current.yaw -= dx * 0.008;
              view.current.pitch = Math.max(-1.5, Math.min(1.5, view.current.pitch + dy * 0.008));
              view.current.dirty = true;
              d.x = p.x;
              d.y = p.y;
              setHover(null);
              return;
            }
            const id = pick(p.x, p.y);
            setHover(id ? { id, x: p.x, y: p.y } : null);
          }}
          onMouseUp={e => {
            const d = drag.current;
            drag.current = null;
            if (d && !d.moved) {
              const p = local(e);
              setSelected(pick(p.x, p.y));
            }
          }}
          onMouseLeave={() => {
            drag.current = null;
            setHover(null);
          }}
          onWheel={e => {
            view.current.zoom = Math.max(0.3, Math.min(8, view.current.zoom * Math.exp(-e.deltaY * 0.0012)));
            view.current.dirty = true;
          }}
          onDoubleClick={e => {
            const p = local(e);
            const id = pick(p.x, p.y);
            if (id) onOpen(id);
          }}
        />
        {hover && hov && (
          <div className="map-tip" style={{ left: hover.x + 14, top: hover.y + 10 }}>
            <img src={thumbUrl(hov.id)} alt="" />
            <div>
              <strong>{hov.name}</strong>
              <div className="muted">
                {typeName[hov.type] ?? hov.type}・{hov.cost}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}