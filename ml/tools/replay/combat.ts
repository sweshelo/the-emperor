import labels from './labels.json';
import type { Event } from './events';

function pattern(encoded: string, w: number) {
  const p = Buffer.from(encoded, 'base64');
  const avg = p.reduce((s, v) => s + v, 0) / p.length;
  const a = Float32Array.from(p, (v) => v - avg);
  const norm = Math.hypot(...a);
  const offsets = Int32Array.from(a, (_, k) => 3 * (Math.floor(k / w) * 640 + (k % w)));
  return (frame: Uint8Array, x: number, y: number) => {
    let sum = 0,
      sq = 0,
      dot = 0;
    for (let k = 0; k < a.length; k++) {
      const v = frame[3 * (y * 640 + x) + 1 + (offsets[k] ?? 0)] ?? 0;
      sum += v;
      sq += v * v;
      dot += v * (a[k] ?? 0);
    }
    return dot / (norm * Math.sqrt(Math.max(1, sq - (sum * sum) / a.length)));
  };
}
const { BLOCK, MULLIGAN, EVOLVE, ...names } = labels;
export const evolve = pattern(EVOLVE, 152);
const block = pattern(BLOCK, 56);
export const prompt = pattern(MULLIGAN, 105);
const templates = Object.entries(names).map(([name, p]) => ({ name, test: pattern(p, 60) }));
type Plate = { x: number; y: number; name: string; side: string };
function plates(f: Uint8Array) {
  const found: Plate[] = [];
  // BP digits are red on black. The name is centred 13 pixels right and 9 up.
  for (let y = 106; y <= 244; y++) {
    if (y > 169 && y < 195) continue;
    let first = 0,
      last = 0,
      n = 0;
    for (let x = 5; x < 636; x++) {
      const k = (y * 640 + x) * 3;
      if ((f[k] ?? 0) > 65 && (f[k] ?? 0) > (f[k + 1] ?? 0) + 53) {
        if (!n) first = x;
        last = x;
        n++;
        continue;
      }
      if (!n || x - last <= 3) continue;
      const valid = n >= 10 && last - first >= 12 && last - first <= 25;
      n = 0;
      if (!valid || (f[(640 * y + first - 3) * 3 + 1] ?? 0) > 95) continue;
      const cx = Math.round((first + last) / 2) + 13;
      if (
        cx < 31 ||
        cx > 609 ||
        found.some((p) => Math.abs(cx - p.x) < 10 && Math.abs(y - 9 - p.y) < 7)
      )
        continue;
      let best = 0.54,
        plate: Plate | undefined;
      for (let v = y - 12; v <= y - 7; v++) {
        const start = (v * 640 + cx) * 3 + 1;
        if ((f[start - 84] ?? 0) > 80 || (f[start + 84] ?? 0) > 80) continue;
        for (let u = cx - 4; u <= cx + 4; u++)
          for (const c of templates) {
            const score = c.test(f, u - 30, v - 3);
            if (score > best) {
              best = score;
              plate = {
                x: u,
                y: v,
                name: c.name.split('/')[0] ?? c.name,
                side: y < 180 ? 'opp' : 'me',
              };
            }
          }
      }
      if (plate) found.push(plate);
    }
  }
  return found;
}

// Measure the newly illuminated arrow between the nameplate's unit and the other player.
function arrow(f: Uint8Array, prev: Uint8Array, p: Plate) {
  const own = p.side === 'me';
  let best = 0;
  for (const end of own ? [298, 310, 322] : [320, 350, 380, 410]) {
    let bright = 0,
      spill = 0;
    for (let j = 0; j < 24; j++) {
      const r = 0.16 + j * 0.031;
      const x = Math.round((p.x - 6) * (1 - r) + end * r);
      const y = Math.round((p.y - (own ? 48 : 25)) * (1 - r) + (own ? 66 : 266) * r);
      let total = 0;
      for (let v = -4; v <= 4; v += 2)
        for (let u = -4; u <= 4; u += 2) {
          const i = ((y + v) * 640 + x + u) * 3;
          const red = f[i] ?? 0,
            g = f[i + 1] ?? 0;
          if (red > 215 && g > 160 && red + g - (prev[i] ?? 0) - (prev[i + 1] ?? 0) > 52) total++;
        }
      bright += Math.min(1, total / 9);
      const side = Math.abs(end - p.x) > 105 ? 640 : 1;
      for (const offset of [-26, -18, 18, 26]) {
        const k = (y * 640 + x + side * offset) * 3;
        if (
          (f[k] ?? 0) > 215 &&
          (f[k + 1] ?? 0) > 160 &&
          (f[k] ?? 0) + (f[k + 1] ?? 0) - (prev[k] ?? 0) - (prev[k + 1] ?? 0) > 52
        )
          spill++;
      }
    }
    best = Math.max(best, (bright - (own ? spill * 0.42 : 0)) / 24);
  }
  return best;
}
export type Signal = Event & { x: number; y: number };
export class Combat {
  private lastArrow = -Infinity;
  private history: Uint8Array[] = [];
  readonly signals: Signal[] = [];
  constructor(private fps: number) {}
  private steady(f: Uint8Array, prev: Uint8Array) {
    let changes = 0;
    for (let y = 60; y < 258; y += 10)
      for (let x = 30; x < 615; x += 10) {
        const k = (640 * y + x) * 3 + 1;
        if (Math.abs((f[k] ?? 0) - (prev[k] ?? 0)) > 48) changes++;
      }
    return changes < 195;
  }
  push(f: Uint8Array, t: number) {
    const prev =
      this.history.length >= Math.ceil(this.fps * 0.23) ? this.history.shift() : undefined;
    const copy = prev ?? new Uint8Array(f.length);
    if (prev && this.steady(f, prev))
      for (const p of plates(f)) {
        const score = arrow(f, prev, p);
        if (score > 0.23) {
          this.lastArrow = t;
          this.signals.push({ ...p, t, op: 'AT', score });
        }
        if (t - this.lastArrow < 4) {
          let bk = 0;
          for (let y = p.y - 25; y <= p.y - 16; y++)
            for (let x = p.x - 38; x <= p.x - 26; x++) bk = Math.max(bk, block(f, x, y));
          if (bk > 0.55) this.signals.push({ ...p, t, op: 'BK', score: bk });
        }
      }
    copy.set(f);
    this.history.push(copy);
  }
}

export function combatEvents(signals: Signal[], fps: number) {
  const result: Event[] = [];
  const runs = new Map<string, Signal[][]>();
  for (const s of signals) {
    const threshold = s.op === 'BK' ? 0.64 : s.side === 'me' ? 0.57 : 0.39;
    if (s.score < threshold) continue;
    const key = [s.op, s.side, s.name].join('/');
    const groups = runs.get(key) ?? [];
    const group = groups.at(-1);
    const prev = group?.at(-1);
    if (group && prev && s.t - prev.t < Math.max(0.09, 1.2 / fps) && Math.abs(s.x - prev.x) < 12)
      group.push(s);
    else groups.push([s]);
    runs.set(key, groups);
  }
  for (const groups of runs.values())
    for (const g of groups) {
      const h = g[0];
      if (!h || g.length < Math.max(2, Math.ceil(0.066 * fps))) continue;
      const score = Math.max(...g.map((s) => s.score));
      if (h.op === 'AT' && score < (h.side === 'me' ? 0.59 : 0.5)) continue;
      result.push({ op: h.op, side: h.side, t: h.t, name: h.name, score });
    }
  const events: Event[] = [];
  let attacker: Event | undefined;
  for (const e of result.sort((a, b) => a.t - b.t)) {
    if (e.op === 'AT') {
      if (attacker && e.t - attacker.t < 0.65) continue;
      attacker = e;
    } else {
      if (!attacker || e.side === attacker.side || e.t - attacker.t > 4) continue;
      attacker = undefined;
    }
    events.push(e);
  }
  return events;
}
