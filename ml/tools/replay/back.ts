import { frames } from './vision';
import type { Event } from './events';

// A face-down unit in the player's trigger zone has a coloured emblem.
// Read only colour, and only report an increase during effect resolution.
export function emblem(f: Uint8Array, j: number) {
  const x = 325 + Math.round(j * 29.5);
  let r = 0,
    g = 0,
    b = 0,
    edge = 0;
  for (let y = 284; y < 289; y++) {
    for (let i = 6; i < 18; i++) {
      const p = (640 * y + x + i) * 3;
      r += f[p] ?? 0;
      g += f[p + 1] ?? 0;
      b += f[p + 2] ?? 0;
    }
    for (const i of [2, 20]) {
      const p = (640 * y + x + i) * 3;
      edge += Math.max(f[p] ?? 0, f[p + 2] ?? 0);
    }
  }
  if (g > 60 * 32 || edge > 10 * 47 || Math.max(r, b) < 60 * 45 || Math.max(r, b) < edge * 9)
    return '';
  if (r > b * 2) return '赤';
  if (b > r * 1.25 && r > 60 * 16) return '紫';
  return '';
}

export async function concealed(video: string, events: Event[], fps: number) {
  const rows = [];
  for (const use of events.filter(
    (e) => e.op === 'US' && e.side === 'me' && e.name === '華麗なる一族',
  )) {
    const next = events.find((e) => e.t > use.t && e.op === 'US' && e.name === use.name);
    const length = Math.min(2.8, (next?.t ?? Infinity) - use.t);
    const counts = new Map<string, number[]>();
    let i = 0;
    for await (const f of frames(video, use.t, fps, length)) {
      const dt = i++ / fps;
      const seen = new Map<string, number>();
      for (let j = 0; j < 4; j++) {
        const color = emblem(f, j);
        if (!color) continue;
        const n = (seen.get(color) ?? 0) + 1;
        seen.set(color, n);
        const key = color + '・伏せ' + n;
        const times = counts.get(key) ?? [];
        times.push(dt);
        counts.set(key, times);
      }
    }
    for (const [name, times] of counts) {
      const first = times[0];
      if (first === undefined || first < 0.8 || times.length < Math.max(3, fps * 0.1)) continue;
      rows.push({
        t: Number((use.t + first).toFixed(3)),
        name,
        op: 'ST_EFFECT',
        side: 'me',
        score: 0,
        note: '華麗なる一族の解決中 / 裏面の色のみ・カード名不明',
      });
    }
  }
  return rows;
}
