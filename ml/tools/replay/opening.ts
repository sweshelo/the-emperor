import type { Hit, Event } from './events';

// Only count stable four-card hands while the redraw prompt is visible.
// Confirmation is inferred from the last hand surviving the prompt.
export class Opening {
  private current = '';
  private since = 0;
  private lastPrompt = -Infinity;
  private confirmed = false;
  private hands: Event[] = [];
  push(t: number, visible: boolean, cards: Hit[]) {
    if (this.confirmed) return;
    if (visible) this.lastPrompt = t;
    if (!visible && t - this.lastPrompt > 1) return;
    const key =
      cards.length === 4 &&
      cards.every((c) => c.score >= 0.6) &&
      cards.filter((c) => c.score >= 0.72).length >= 3
        ? cards.map((c) => c.name).join('、')
        : '';
    if (this.current !== key) {
      this.current = key;
      this.since = t;
    }
    if (!key || t - this.since < 0.065) return;
    const last = this.hands.at(-1);
    if (visible && key !== last?.name)
      this.hands.push({
        t: this.since,
        op: last ? 'REDRAW' : 'INITIAL',
        name: key,
        side: 'me',
        score: Math.min(...cards.map((c) => c.score)),
      });
    if (!visible && last && t - this.lastPrompt >= 0.2) {
      if (key !== last.name)
        this.hands.push({
          ...last,
          t: this.since,
          name: key,
          op: 'REDRAW',
          score: Math.min(...cards.map((c) => c.score)),
        });
      this.hands.push({
        t: this.lastPrompt,
        side: 'me',
        op: 'KEEP',
        name: key,
        score: Math.min(...cards.map((c) => c.score)),
      });
      this.confirmed = true;
    }
  }
  active(t: number) {
    return !this.confirmed && t - this.lastPrompt <= 1;
  }
  events() {
    return this.hands;
  }
}
