export type Hit = { t: number; slot: string; name: string; score: number; type: string };
export type Event = { t: number; side: string; op: string; name: string; score: number };
export function decode(hits: Hit[], fps: number) {
  const events: Event[] = [];
  const groups = new Map<string, Hit[][]>();
  let backs = '',
    lastBacks = '',
    backTime = 0;
  let life = '',
    since = 0,
    stable = '';
  const hands = new Map<number, Hit[]>();
  for (const h of hits) {
    if (h.slot === 'backs') {
      if (h.name !== backs) {
        backs = h.name;
        backTime = h.t;
      }
      if (h.t - backTime >= 0.5 && backs !== lastBacks) {
        const before = lastBacks.split(',').filter(Boolean);
        const added = backs.split(',').filter(Boolean).slice(before.length);
        if (added.length) {
          const label =
            new Set(added).size === 1 ? added[0] + String(added.length) + '枚' : added.join('・');
          events.push({
            t: backTime,
            side: 'opp',
            op: 'SET' + added.length,
            name: label,
            score: 1,
          });
        }
        lastBacks = backs;
      }
      continue;
    }
    if (h.slot === 'life') {
      if (life !== h.name) {
        life = h.name;
        since = h.t;
      }
      if (life !== '0' && h.t - since >= 0.4 && life !== stable) {
        if (stable) events.push({ t: since, side: 'opp', op: 'LIFE', name: life, score: 1 });
        stable = life;
      }
      continue;
    }
    if (h.slot.startsWith('h')) {
      const hand = hands.get(h.t) ?? [];
      if (h.score >= 0.7) hand.push(h);
      hands.set(h.t, hand);
      continue;
    }
    const zone = h.slot.startsWith('z');
    const key = (zone ? 'z' : h.slot) + h.name;
    if (h.score < (zone ? 0.65 : h.slot === 'center' ? 0.86 : 0.92)) continue;
    const runs = groups.get(key) ?? [];
    const run = runs.at(-1);
    if (run && h.t - (run.at(-1)?.t ?? 0) < (zone ? 3 : 0.5)) run.push(h);
    else runs.push([h]);
    groups.set(key, runs);
  }
  for (const runs of groups.values())
    for (const run of runs) {
      const first = run[0];
      if (!first) continue;
      const { slot, name, type, t } = first;
      const score = run.reduce((s, h) => Math.max(s, h.score), 0);
      if (slot.startsWith('z')) {
        if (score >= 0.89 && run.filter((h) => h.score >= 0.74).length >= Math.max(3, fps * 0.65))
          events.push({ t, side: 'me', op: 'ST', name, score });
      } else if (slot === 'center') {
        if (score >= 0.95 || (score >= 0.88 && groups.has('z' + name)))
          events.push({ t, side: '?', op: type === 'trigger' ? 'TR' : 'US', name, score });
      } else if (score >= 0.94) events.push({ t, side: slot, op: 'DR', name, score });
    }
  // A duplicated card disappears and a later hand card moves one slot left.
  // This is an OR candidate, not proof of the level change.
  let prev: Hit[] = [];
  for (const [t, hand] of hands) {
    for (const h of prev) {
      const j = Number(h.slot.slice(1));
      const other = prev.find((p) => p.name === h.name && p.slot < h.slot);
      const next = prev.find((p) => p.slot === 'h' + (j + 1));
      if (
        h.type.endsWith('unit') &&
        other &&
        next &&
        next.name !== h.name &&
        hand.some((p) => p.slot === h.slot && p.name === next.name)
      )
        events.push({
          t,
          side: 'me',
          op: 'OR',
          name: h.name,
          score: Math.min(h.score, other.score),
        });
    }
    prev = hand;
  }
  events.sort((a, b) => a.t - b.t);
  const set = new Set<string>();
  for (const e of events) {
    if (e.op === 'ST') set.add(e.name);
    if ((e.op === 'TR' || e.op === 'US') && set.delete(e.name)) e.side = 'me';
  }
  return events.filter((e) => e.side !== '?' || e.score >= 0.95);
}

export function compare(events: Event[], reference: string, tolerance = 1.5) {
  const remaining = [...events];
  const lines = reference.split(/\r?\n/).filter((s) => /^\d/.test(s));
  const rows = lines.map((line) => {
    const [time, , side, op, name] = line.split(/\s+/);
    let best = -1,
      delta = Infinity;
    remaining.forEach((e, i) => {
      const dt = Math.abs(e.t - Number(time));
      if (e.side === side && e.op === op && e.name === name && dt <= tolerance && dt < delta) {
        best = i;
        delta = dt;
      }
    });
    const match = best >= 0 ? remaining.splice(best, 1)[0] : undefined;
    return [match ? '一致' : '未一致', match?.t ?? '-', line].join('\t');
  });
  return (
    [
      `# 一致 ${events.length - remaining.length} / 目視 ${lines.length} / 自動 ${events.length} (±${tolerance}秒)`,
      ...rows,
      ...remaining.map((e) => `追加\t${e.t}\t${e.side} ${e.op} ${e.name}`),
    ].join('\n') + '\n'
  );
}
