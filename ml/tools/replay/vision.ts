import { join } from 'node:path';
import catalog from '../../../suit/catalog/catalog.json';

const ff = process.env.FFMPEG || Bun.which('ffmpeg') || 'ffmpeg';
const base = ['-loglevel', 'error', '-threads', '4'];
const raw = ['-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'];
const size = 32;
const bytes = size * size * 3;

export async function atlas(dir: string) {
  const cards = catalog.filter((c) => Bun.file(join(dir, c.id + '.jpg')).size > 0);
  if (!cards.length) throw Error('No catalog JPEGs under ' + dir);
  const proc = Bun.spawn(
    [ff, ...base, '-f', 'mjpeg', '-i', 'pipe:0', '-vf', 'scale=32:32:flags=area', ...raw],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
  );
  const output = new Response(proc.stdout).arrayBuffer().then((buffer) => new Uint8Array(buffer));
  for (const card of cards) {
    proc.stdin.write(await Bun.file(join(dir, card.id + '.jpg')).bytes());
    await proc.stdin.flush();
  }
  await proc.stdin.end();
  const data = await output;
  if ((await proc.exited) || data.length !== bytes * cards.length)
    throw Error('Atlas decode mismatch: ' + data.length / bytes + '/' + cards.length);
  return cards.map((c, i) => ({ ...c, pixels: data.subarray(i * bytes, (i + 1) * bytes) }));
}

export async function* frames(path: string, start: number, fps: number, duration?: number) {
  const proc = Bun.spawn(
    [
      ff,
      ...base,
      '-ss',
      String(start),
      '-i',
      path,
      ...(duration === undefined ? [] : ['-t', String(duration)]),
      '-an',
      '-vf',
      'fps=' + fps + ',scale=640:360:flags=area',
      ...raw,
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );
  const frame = new Uint8Array(640 * 360 * 3);
  let pos = 0;
  for await (const chunk of proc.stdout) {
    let offset = 0;
    while (offset < chunk.length) {
      const count = Math.min(frame.length - pos, chunk.length - offset);
      frame.set(chunk.subarray(offset, offset + count), pos);
      pos += count;
      offset += count;
      if (pos === frame.length) {
        yield frame;
        pos = 0;
      }
    }
  }
  if ((await proc.exited) || pos) throw Error('Video decode failed');
}

export type Box = [number, number, number, number];
const n = 6;
const dims = n * n * 3;
// Compare the artwork only. Ignore printed frames, level, cost and overlaid captions.
export function feature(rgb: Uint8Array, width: number, [x, y, w, h]: Box) {
  const a = new Float32Array(dims);
  let sum = 0,
    sq = 0;
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const x0 = Math.round(x + (w * i) / n),
        x1 = Math.round(x + (w * (i + 1)) / n);
      const y0 = Math.round(y + (h * j) / n),
        y1 = Math.round(y + (h * (j + 1)) / n);
      const area = (x1 - x0) * (y1 - y0);
      let r = 0,
        g = 0,
        b = 0;
      for (let v = y0; v < y1; v++)
        for (let u = x0; u < x1; u++) {
          const p = (v * width + u) * 3;
          r += rgb[p] ?? 0;
          g += rgb[p + 1] ?? 0;
          b += rgb[p + 2] ?? 0;
        }
      const k = (j * n + i) * 3;
      a[k] = r / area;
      a[k + 1] = g / area;
      a[k + 2] = b / area;
      sum += (r + g + b) / area;
      sq += (r * r + g * g + b * b) / (area * area);
    }
  const mean = sum / dims,
    norm = Math.sqrt(Math.max(0, sq - sum * mean));
  if (norm < 90) return;
  for (let k = 0; k < dims; k++) a[k] = ((a[k] ?? 0) - mean) / norm;
  return a;
}

export function matcher(cards: Awaited<ReturnType<typeof atlas>>, box: Box, types: string[]) {
  const bank = cards
    .filter((c) => types.includes(c.type))
    .flatMap((c) => {
      const a = feature(c.pixels, size, box);
      return a ? [{ a, name: c.name, type: c.type }] : [];
    });
  return (frame: Uint8Array, rect: Box) => {
    const f = feature(frame, 640, rect);
    let score = 0,
      name = '',
      type = '';
    if (f)
      for (const c of bank) {
        let dot = 0;
        for (let i = 0; i < dims; i++) dot += (f[i] ?? 0) * (c.a[i] ?? 0);
        if (dot > score) {
          score = dot;
          name = c.name;
          type = c.type;
        }
      }
    return { name, score, type };
  };
}
