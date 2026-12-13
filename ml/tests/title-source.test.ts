import { test, expect } from 'bun:test';
import '../src/env';
import { sourceId, type PlayContext } from '../src/routine-deck';

const ctx = (title: string): PlayContext => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const c: any = { req: { prompt: { title } }, me: { deck: [], hand: [], field: [], trash: [], trigger: [] } };
  return c;
};

test('選略のタイトルから効果元を引く', () => {
  expect(sourceId(ctx('選略・校則違反よ！'))).toBe('2-1-112');
  expect(sourceId(ctx('選略・ピュアホワイトスピア'))).toBe('2-3-135');
  expect(sourceId(ctx('選略・狂い狂えどお戯れを'))).toBe('2-3-026');
});
