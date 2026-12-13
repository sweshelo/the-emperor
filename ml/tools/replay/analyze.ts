import { hud, type Hud } from './hud';
import { writeResult } from './refine';
import { atlas, frames, matcher } from './vision';
import { decode, type Hit } from './events';
import { Combat, prompt, combatEvents, evolve } from './combat';
import { Opening } from './opening';
import { existsSync } from 'node:fs';

const [video, out = 'ml/data/replay', skip = '25', rate = '60', images, ref] = Bun.argv.slice(2);
const start = Number(skip),
  fps = Number(rate);
if (!video || !(fps > 0 && fps <= 60 && start >= 0))
  throw Error('video output-prefix [skip-seconds=25] [fps=60] [card-directory] [reference]');
const dir = 'the-magician/public/image/card/full';
const cards = await atlas(
  images || (existsSync('ml/data/thum') ? 'ml/data/thum' : existsSync(dir) ? dir : '../' + dir),
);
const unit = matcher(cards, [4, 6, 24, 15], ['unit', 'advanced_unit']);
const advanced = matcher(cards, [4, 6, 24, 15], ['advanced_unit']);
const center = matcher(cards, [4, 5, 24, 16], ['trigger', 'intercept']);
const zone = matcher(cards, [3, 6, 25, 11], ['intercept', 'trigger', 'unit', 'advanced_unit']);
const hand = matcher(cards, [4, 7, 24, 13], ['intercept', 'trigger', 'unit', 'advanced_unit']);

function hasLabel(frame: Uint8Array, x: number) {
  let contrast = 0;
  let light = 0,
    dark = 0;
  for (let i = x; i < x + 22; i++) {
    const sample = (y: number) => frame[(640 * y + i) * 3 + 1] ?? 0;
    if (sample(264) < 65 && sample(268) < 65) dark++;
    if (sample(266) > 45) light++;
    contrast += sample(266) - (sample(264) + sample(268)) / 2;
  }
  return contrast > 22 * 14 && dark >= 12 && light >= 3;
}
// Face on the back of an opponent's set card, between two dark margins.
function back(frame: Uint8Array, j: number) {
  const rgb = [0, 1, 2].map((channel) => {
    let s = 0;
    for (let y = 40; y <= 43; y++)
      for (const x of [6, 7, 8, 9]) {
        const p = (640 * y + 180 + 18 * j + x) * 3 + channel;
        s += (frame[p] ?? 0) - (frame[p + (x < 8 ? -15 : 15)] ?? 0);
      }
    return s / 16;
  });
  const [r = 0, g = 0, b = 0] = rgb;
  if (Math.max(r, g, b) < 85) return '';
  if (Math.max(r, g, b) - Math.min(r, g, b) < 50) return '無色';
  if (r > 85 && g > 85) return '黄';
  if (r > 85 && b > 85) return '紫';
  return r > g && r > b ? '赤' : g > b ? '緑' : '青';
}
const opening = new Opening();
const combat = new Combat(fps);
const openingCard = matcher(
  cards,
  [4, 5, 24, 14],
  ['intercept', 'trigger', 'unit', 'advanced_unit'],
);
const hits: Hit[] = [];
const readings: Hud[] = [];
const blue = matcher(
  cards.filter((c) => c.cost <= 2 && c.color === 3),
  [4, 6, 24, 15],
  ['unit'],
);
let chain = -Infinity;
let index = 0;
for await (const frame of frames(video, start, fps)) {
  const t = Number((start + index++ / fps).toFixed(3));
  combat.push(frame, t);
  const visible = prompt(frame, 268, 169) > 0.8;
  if (visible || opening.active(t)) {
    opening.push(
      t,
      visible,
      [0, 1, 2, 3].map((j) => ({
        t,
        slot: 'h' + j,
        ...openingCard(frame, [207 + Math.round(j * 33.75), 317, 26, 18]),
      })),
    );
  }
  function add(slot: string, h: ReturnType<typeof unit>) {
    if (h.score > 0.55) hits.push({ t, slot, ...h, score: Number(h.score.toFixed(3)) });
  }
  if ((index - 1) % Math.max(1, Math.round(fps / 10)) === 0) readings.push(hud(frame, t));
  const left = unit(frame, [70, 92, 107, 94]);
  add('opp', left);
  if (left.name === '創造神機ブラフマー' && left.score >= 0.94) chain = t;
  if (t - chain >= 0.6 && t - chain < 13) {
    let best = blue(frame, [70, 81, 107, 94]);
    for (let y = 84; y <= 127; y += 3) {
      const next = blue(frame, [70, y, 107, 94]);
      if (next.score > best.score) best = next;
    }
    if (best.score >= 0.745) add('chain', best);
  }
  add('me', unit(frame, [482, 89, 107, 94]));
  const banner = evolve(frame, 243, 188);
  if (banner > 0.28) {
    let green = 0;
    for (let y = 239; y <= 291; y += 2)
      for (let x = 488; x <= 542; x += 2) {
        const p = (640 * y + x) * 3;
        if ((frame[p + 1] ?? 0) > 145 && (frame[p + 1] ?? 0) - (frame[p] ?? 0) > 55) green++;
      }
    hits.push({
      t,
      slot: 'banner',
      name: green > 60 ? 'me' : 'opp',
      score: banner,
      type: 'advanced_unit',
    });
  }
  const evo = advanced(frame, [267, 95, 107, 94]);
  if (evo.score > 0.62) add('evolution', evo);
  add('center', center(frame, [272, 87, 107, 100]));
  for (let j = 0; j < 4; j++) {
    if (!hasLabel(frame, 326 + Math.round(j * 29.5))) continue;
    add('z' + j, zone(frame, [328 + Math.round(j * 29.5), 276, 18, 12]));
  }
  let backs = '';
  for (let j = 0; j < 4; j++) {
    const color = back(frame, j);
    if (!color) break;
    backs += color + ',';
  }
  hits.push({ t, slot: 'backs', name: backs, score: 1, type: 'backs' });
  if (!visible)
    for (let j = 0; j < 7; j++)
      add('h' + j, hand(frame, [207 + Math.round(j * 33.75), 317, 26, 18]));
  let life = 0;
  for (let j = 0; j < 8; j++) {
    const k = (36 * 640 + 102 + 9 * j) * 3;
    if ((frame[k + 2] ?? 0) > 150 && (frame[k + 1] ?? 0) > 90 && (frame[k] ?? 0) < 130) life++;
    else break;
  }
  hits.push({ t, slot: 'life', name: String(life), score: 1, type: 'life' });
}
if (!index) throw Error('No frames after start');
await Bun.write(out + '.hits.json', JSON.stringify(hits));
const openingEvents = opening.events();
await Bun.write(out + '.signals.json', JSON.stringify({ openingEvents, signals: combat.signals }));
const rawEvents = [
  ...openingEvents,
  ...decode(
    hits.filter((h) => !['chain', 'banner', 'evolution'].includes(h.slot)),
    fps,
  ),
  ...combatEvents(combat.signals, fps),
].sort((a, b) => a.t - b.t);
await Bun.write(out + '.hud.json', JSON.stringify({ readings, rawEvents }));
await writeResult(out, hits, rawEvents, readings, fps, ref, video);
console.log({ cards: cards.length, frames: index });
