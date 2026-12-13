import { concealed } from './back';
import catalog from '../../../suit/catalog/catalog.json';
import { compare, type Hit, type Event } from './events';
import { sameClock, type Hud } from './hud';
export async function writeResult(
  out: string,
  hits: Hit[],
  raw: Event[],
  hud: Hud[],
  fps: number,
  ref?: string,
  video?: string,
) {
  const events = refine(hits, raw, hud, fps);
  if (video) events.push(...(await concealed(video, events, fps)));
  events.sort((a, b) => a.t - b.t);
  await Bun.write(
    out + '.tsv',
    [
      'seconds\tside\top\tvalue\tsimilarity\tevidence',
      ...events.map((e) =>
        [
          e.t,
          e.side,
          e.op,
          e.name,
          e.score === 0 || e.op === 'LIFE' || e.op.startsWith('SET')
            ? '-'
            : Math.min(1, e.score).toFixed(3),
          e.note ?? '',
        ].join('\t'),
      ),
    ].join('\n') + '\n',
  );
  if (ref) await Bun.write(out + '.compare.txt', compare(events, await Bun.file(ref).text()));
}
type Row = Event & { note?: string };
const meta = new Map(catalog.map((c) => [c.name, c]));
function clusters(hits: Hit[], gap: number) {
  const groups = new Map<string, Hit[][]>();
  for (const h of hits) {
    const runs = groups.get(h.name) ?? [];
    const last = runs.at(-1);
    if (last && h.t - (last.at(-1)?.t ?? 0) < gap) last.push(h);
    else runs.push([h]);
    groups.set(h.name, runs);
  }
  return [...groups.values()].flat();
}

// Multiple copies can occupy adjacent slots. A slot shift isn't a new set.
// Split at an activation, then count surviving copies before considering new ones.
function sets(hits: Hit[], raw: Row[], fps: number) {
  const rows: Row[] = [];
  const uses = raw.filter((e) => e.op === 'US' || e.op === 'TR');
  const zone = hits.filter((h) => h.slot.startsWith('z') && h.score >= 0.65);
  const byName = new Map<string, Hit[]>();
  for (const h of zone) {
    const list = byName.get(h.name) ?? [];
    list.push(h);
    byName.set(h.name, list);
  }
  for (const [name, list] of byName) {
    const activations = uses.filter((e) => e.name === name);
    let count = 0,
      from = -Infinity;
    for (const use of [...activations, undefined]) {
      const end = use?.t ?? Infinity;
      const interval = list.filter((h) => h.t > from && h.t < end);
      for (const run of clusters(interval, 3)) {
        const first = run[0];
        if (!first) continue;
        const frames = new Map<number, Hit[]>();
        for (const h of run) {
          if (h.score < 0.74) continue;
          const a = frames.get(h.t) ?? [];
          a.push(h);
          frames.set(h.t, a);
        }
        for (let copies = count + 1; copies <= 4; copies++) {
          const samples = [...frames.values()].filter((a) => a.length >= copies);
          if (!samples.length) break;
          const peak = samples.reduce((m, a) => Math.max(m, Math.min(...a.map((h) => h.score))), 0);
          const linked = use && end - (run.at(-1)?.t ?? 0) < 2;
          const familyWindow = uses.some(
            (e) => e.name === '華麗なる一族' && first.t > e.t && first.t - e.t < 2.8,
          );
          const strong =
            (peak >= 0.89 || ((familyWindow || linked) && peak >= 0.86)) &&
            samples.length >= Math.max(3, fps * 0.65);
          const short = linked && peak >= 0.8 && samples.length >= Math.max(2, fps * 0.05);
          if (!strong && !short) break;
          const t = copies === 1 ? first.t : (samples[0]?.[0]?.t ?? first.t);
          const family = uses.findLast(
            (e) => e.name === '華麗なる一族' && e.t < t && t - e.t < 2.8,
          );
          rows.push({
            t,
            side: 'me',
            op: family ? 'ST_EFFECT' : 'ST',
            name,
            score: peak,
            note: [
              family ? '華麗なる一族の解決中' : '',
              copies > 1 ? '同名' + copies + '枚目' : '',
              !strong ? '発動前の照合 ' + samples.length + 'フレーム' : '',
            ]
              .filter(Boolean)
              .join(' / '),
          });
          count++;
        }
      }
      if (use) {
        if (count > 0) {
          use.side = 'me';
          count--;
        }
        from = use.t;
      }
    }
  }

  return rows;
}

function classify(e: Row, prior: Row[], hud: Hud[]): Row | undefined {
  const card = meta.get(e.name);
  const at = (offset: number) => hud.findLast((h) => h.t <= e.t + offset);
  const now = at(card?.type === 'advanced_unit' ? 1.2 : 0.1);
  if (!now || !card) {
    e.op = 'UNIT';
    e.note = '召喚経路未確定';
    return;
  }
  // A turn change can fall inside the lookback. Prefer the earliest
  // stable CP plateau above the post-summon value.
  const window = hud.filter((h) => h.t >= e.t - 2.6 && h.t <= e.t - 0.25);
  const before =
    window.find(
      (h, i) =>
        !sameClock(h, now) &&
        h.cp > now.cp &&
        h.hand > now.hand &&
        window.slice(Math.max(0, i - 2), i + 1).filter((p) => p.cp === h.cp && p.hand === h.hand)
          .length === 3,
    ) ?? at(-2.3);
  const frozen =
    before && sameClock(before, now) && before.hand === now.hand && before.cp === now.cp;
  const source = prior.findLast((p) => {
    const dt = e.t - p.t;
    if (dt <= 0 || dt > 12) return false;
    if (
      p.name === '氷獄の麗人' &&
      p.op === 'US' &&
      p.side !== 'me' &&
      dt < 4 &&
      card.cost <= 2 &&
      card.type === 'unit'
    )
      return true;
    if (p.side !== 'opp' || !['DR', 'UNIT', 'SS'].includes(p.op)) return false;
    const start = hud.findLast((h) => h.t <= p.t + 0.2);
    if (!start || !sameClock(start, now)) return false;
    if (p.name === '創造神機ブラフマー') return card.color === 3 && card.cost <= 2;
    return (
      p.name === '空腹のハーピー' &&
      dt < 10 &&
      card.cost <= 3 &&
      card.species?.some((s) => s === '獣' || s === '不死')
    );
  });
  const details = before
    ? '手札' + before.hand + '→' + now.hand + ' CP' + before.cp + '→' + now.cp
    : '';
  if (source) {
    if (source.op === 'US') source.side = 'opp';
    e.op = 'SS';
    e.note =
      source.name +
      ' / ' +
      (source.name === '空腹のハーピー' ? '効果内で選択' : '効果による召喚') +
      ' / ' +
      details;
  } else if (
    !before ||
    frozen ||
    before.hand <= now.hand ||
    before.cp - now.cp < card.cost - 1 ||
    before.cp - now.cp > card.cost
  ) {
    e.op = 'UNIT';
    e.note = '召喚経路未確定 / ' + details;
  } else {
    e.note = '手札召喚候補 / ' + details;
    if (before.cp - now.cp !== card.cost - 1) return;
    e.note += ' / 基礎' + card.cost + '・1CP軽減候補';
    // A discount alone could come from a previously set card or another effect.
    // Suppress duplicates and ambiguous windows containing another action.
    if (
      before.hand - now.hand !== 2 ||
      prior.some(
        (p) =>
          p.side === 'opp' &&
          p.t >= before.t &&
          (p.op.startsWith('SET') || ['DR', 'UNIT', 'SS', 'US', 'TR'].includes(p.op)),
      )
    )
      return;
    const change = hud.find(
      (h) =>
        h.t > before.t &&
        h.t < e.t &&
        h.hand < before.hand &&
        h.hand >= now.hand &&
        h.cp <= before.cp,
    );
    if (!change) return;
    e.note += ' / 直前のセット札を消費したと推定';
    return {
      t: change.t,
      side: 'opp',
      op: 'ST_REDUCE',
      name: '?',
      score: 0,
      note: e.name + '用（推定） / ' + details + ' / 手札減少の検出時刻',
    };
  }
  return;
}

export function refine(hits: Hit[], raw: Event[], hud: Hud[], fps: number): Row[] {
  const rows: Row[] = raw
    .filter(
      (e) =>
        e.op !== 'ST' &&
        !(
          e.op === 'AT' &&
          raw.some((d) => d.op === 'DR' && d.side === e.side && Math.abs(d.t - e.t) < 1)
        ),
    )
    .map((e) => ({ ...e }));
  for (const e of rows) if (e.op === 'TR' || e.op === 'US') e.side = '?';
  // Weaker unit cut-ins need repeated matches. During Brahma's effect the
  // card floats vertically. Combine neighbouring height matches before voting.
  const candidates = hits.filter(
    (h) => (h.slot === 'opp' && h.score >= 0.91) || h.slot === 'chain',
  );
  for (const run of clusters(candidates, 1)) {
    const h = run[0];
    if (!h) continue;
    const peak = run.reduce((s, x) => Math.max(s, x.score), 0);
    if (run.length < Math.max(3, fps * 0.06) || peak < (h.slot === 'chain' ? 0.77 : 0.925))
      continue;
    if (
      rows.some(
        (e) => e.op === 'DR' && e.side === 'opp' && e.name === h.name && Math.abs(e.t - h.t) < 2.5,
      )
    )
      continue;
    rows.push({ t: h.t, side: 'opp', op: 'DR', name: h.name, score: peak });
  }
  const center = hits.filter((h) => h.slot === 'center' && h.score >= 0.82);
  const zones = hits.filter((h) => h.slot.startsWith('z') && h.score >= 0.81);
  for (const group of clusters(center, 0.45)) {
    const h = group[0];
    if (!h || group.length < 2) continue;
    if (rows.some((e) => e.name === h.name && Math.abs(e.t - h.t) < 1.6)) continue;
    const prior = zones.filter((z) => z.name === h.name && z.t < h.t && h.t - z.t < 4);
    if (prior.length >= Math.max(3, fps * 0.1))
      rows.push({
        t: h.t,
        side: '?',
        op: h.type === 'trigger' ? 'TR' : 'US',
        name: h.name,
        score: Math.max(...group.map((x) => x.score)),
        note: '直前のセット欄と一致',
      });
  }
  const evos = hits.filter((h) => h.slot === 'evolution');
  for (const run of clusters(
    hits.filter((h) => h.slot === 'banner'),
    1.4,
  )) {
    const start = run[0];
    if (!start || run.length < 3) continue;
    const candidates = evos.filter((h) => Math.abs(h.t - start.t) < 1);
    const best = candidates.sort((a, b) => b.score - a.score)[0];
    if (!best || best.score < 0.67 || candidates.filter((h) => h.name === best.name).length < 2)
      continue;
    rows.push({
      t: best.t,
      side: start.name,
      op: 'DR',
      name: best.name,
      score: best.score,
      note: '進化',
    });
  }
  rows.sort((a, b) => a.t - b.t);
  rows.push(...sets(hits, rows, fps));
  rows.sort((a, b) => a.t - b.t);
  const reductions: Row[] = [];
  for (const [i, e] of rows.entries()) {
    if (e.op === 'DR' && e.side === 'opp') {
      const reduction = classify(e, rows.slice(0, i), hud);
      if (reduction) reductions.push(reduction);
    }
    if (meta.get(e.name)?.type === 'advanced_unit' && ['DR', 'UNIT'].includes(e.op))
      e.note = '進化 / ' + (e.side === 'me' ? '中央表示' : (e.note ?? ''));
  }
  rows.push(...reductions);
  rows.sort((a, b) => a.t - b.t);
  // Do not attach a known name to a combatant that was never seen entering.
  let attack: Row | undefined;
  return rows.filter((e) => {
    if (e.op === 'AT' || e.op === 'BK') {
      const seen = rows.some(
        (p) =>
          p.t < e.t &&
          p.side === e.side &&
          ['DR', 'SS', 'UNIT'].includes(p.op) &&
          p.name === e.name,
      );
      if (e.op === 'AT') {
        const clock = hud.findLast((h) => h.t <= e.t);
        const ink = clock?.digits.reduce((s, v) => s + v, 0) ?? 0;
        const active = !clock || (e.side === 'opp' ? ink > 30 && ink < 230 : ink < 30);
        attack = seen && active ? e : undefined;
        return Boolean(attack);
      }
      if (!attack || e.t - attack.t > 4 || attack.side === e.side) return false;
      if (!seen) {
        e.name = '?';
        e.note = 'BLOCK 表示、名前未確定';
      }
      attack = undefined;
    }
    if (e.op === 'OR') {
      const stable = hits.filter(
        (h) =>
          h.slot.startsWith('h') &&
          h.name === e.name &&
          h.t >= e.t - 0.4 &&
          h.t < e.t &&
          h.score >= 0.7,
      );
      const duplicates = new Map<number, number>();
      for (const h of stable) duplicates.set(h.t, (duplicates.get(h.t) ?? 0) + 1);
      if ([...duplicates.values()].filter((n) => n >= 2).length < Math.max(2, fps * 0.05))
        return false;
    }
    return true;
  });
}
