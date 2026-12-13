/**
 * コンボ探し・デッキ確認用のビューア（手元専用）。
 *
 *   bun run ml/lab/server.ts            → http://localhost:3939
 *   PORT=4000 bun run ml/lab/server.ts
 *
 * 効果の近いカードの表は ml/lab/build_neighbors.py で作る（無ければその欄が空になる）。
 * ml/data/decks.jsonl（実ユーザーのデッキを含む）も読むので、localhost でだけ待ち受ける。
 */
import { join } from 'node:path';
import index from './index.html';
import { InteractionIndex, type Link } from './interactions';
import { bcRuns, decks, lastEval, loadCards, loadMap3d, loadTextNeighbors, pilotDeck, rankedDecks, routineDoc, routineOf } from './data';

const cards = loadCards();
const byId = new Map(cards.map(c => [c.id, c]));
const neighbors = loadTextNeighbors();
const links = new InteractionIndex(cards);
const map3d = loadMap3d();
const THUM_DIR = join(import.meta.dir, '..', 'data', 'thum');

const json = (v: unknown, status = 200): Response => Response.json(v, { status });

const slimLink = (l: Link) => ({ from: l.from, to: l.to, reasons: l.reasons, score: l.score });

function cardList() {
  return cards.map(c => ({
    id: c.id,
    name: c.name,
    type: c.type,
    color: c.color,
    cost: c.cost,
    bp: c.bp,
    species: c.species,
    ability: c.ability,
    img: c.img,
    rarity: c.rarity,
    implemented: c.implemented,
  }));
}

function cardDetail(id: string) {
  const c = byId.get(id);
  if (!c) return undefined;
  const tags = links.tags.get(id) ?? { produces: [], consumes: [] };
  return {
    id,
    abilities: c.abilities,
    tags,
    text: neighbors.get(id) ?? [],
    enables: links.enables(id).slice(0, 60).map(slimLink),
    enabledBy: links.enabledBy(id).slice(0, 60).map(slimLink),
  };
}

function evalFor(deckKey: string, run: string | undefined) {
  const ev = run ? lastEval(run) : undefined;
  if (!ev) return undefined;
  const rows = Object.entries(ev.cells)
    .filter(([k]) => k.endsWith(`:${deckKey}`))
    .map(([k, c]) => ({ opponent: k.slice(0, -deckKey.length - 1), ...c }));
  return { run: ev.run, round: ev.round + 1, rows };
}

function deckSummary() {
  const runs = bcRuns();
  const latest = runs[0];
  const taught = new Map<string, number>();
  for (const p of latest?.pilots ?? []) {
    const { deck, weight } = pilotDeck(p);
    taught.set(deck, (taught.get(deck) ?? 0) + weight);
  }
  const ev = latest ? lastEval(latest.dir) : undefined;
  return {
    run: latest?.dir,
    evalRound: ev ? ev.round + 1 : undefined,
    decks: decks().map(e => {
      const own = ev ? Object.entries(ev.cells).filter(([k]) => k.endsWith(`:${e.key}`)) : [];
      const spec = own.find(([k]) => !k.startsWith('routine-generic'));
      const generic = own.find(([k]) => k.startsWith('routine-generic'));
      return {
        key: e.key,
        name: e.name,
        sets: e.sets,
        routine: routineOf(e),
        ranked: rankedDecks.has(e.key),
        taughtWeight: taught.get(e.key) ?? 0,
        hasPlan: e.plan !== undefined,
        description: e.description,
        unimplemented: new Set(e.cards.filter(id => byId.get(id)?.implemented === false)).size,
        winSpecialized: spec?.[1].winRate,
        winGeneric: generic?.[1].winRate,
        cards: [...new Set(e.cards)],
      };
    }),
  };
}

function deckDetail(key: string, run: string | undefined) {
  const e = decks().find(d => d.key === key);
  if (!e) return undefined;
  const routine = routineOf(e);
  const runs = bcRuns();
  return {
    entry: e,
    routine,
    doc: routine ? routineDoc(routine) : undefined,
    pairs: links.within(e.cards).map(slimLink),
    onEveryUnit: links.onEveryUnit(e.cards, id => byId.get(id)?.type),
    eval: evalFor(key, run ?? runs[0]?.dir),
    runs: runs.map(r => r.dir),
  };
}

const port = Number(process.env.PORT ?? 3939);
const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  routes: {
    '/': index,
    '/api/cards': () => json(cardList()),
    '/api/cards/:id': req => {
      const d = cardDetail(req.params.id);
      return d ? json(d) : json({ error: 'not found' }, 404);
    },
    '/api/decks': () => json(deckSummary()),
    '/api/map': () => json([...map3d].map(([id, p]) => ({ id, p }))),
    // サムネイル（ml/tools/replay/download.ts が ml/data/thum に取得済みのもの）。無ければ公式サイトへ
    '/thum/:id': async req => {
      const raw = req.params.id.replace(/\.jpg$/, '');
      const id = byId.has(raw) ? raw : decodeURIComponent(raw);
      const card = byId.get(id);
      if (!card) return json({ error: 'not found' }, 404);
      const file = Bun.file(join(THUM_DIR, `${id}.jpg`));
      if (await file.exists()) return new Response(file, { headers: { 'Cache-Control': 'max-age=86400' } });
      return Response.redirect(`https://coj.sega.jp/player/img${card.img.replace('large_card/card_large_', 'thum/thum_')}`, 302);
    },
    '/api/decks/:key': req => {
      const run = new URL(req.url).searchParams.get('run') ?? undefined;
      const d = deckDetail(req.params.key, run);
      return d ? json(d) : json({ error: 'not found' }, 404);
    },
  },
  development: { hmr: true, console: true },
});

console.log(`lab: ${server.url}（カード ${cards.length} 枚、効果の近いカード ${neighbors.size} 枚分）`);
