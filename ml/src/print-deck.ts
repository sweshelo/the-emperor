/** デッキのカードとテキストを出す: bun run src/print-deck.ts purple */
import master from '@/game-data/catalog';
import { namedDeck } from './named-decks';
const d = namedDeck(process.argv[2] ?? '');
const seen = new Map<string, number>();
for (const id of d.cards) seen.set(id, (seen.get(id) ?? 0) + 1);
for (const [id, n] of seen) {
  const c = master.get(id);
  if (!c) continue;
  process.stdout.write(`${n}x ${id} ${c.name} [${c.type} cost ${c.cost}${c.bp ? ` bp ${c.bp.join('/')}` : ''}] ${String(c.ability ?? '').replace(/\n/g, ' ')}\n`);
}
process.stdout.write(`jokers: ${d.jokers.join(', ')}\n`);
