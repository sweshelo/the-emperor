import { expect, test } from 'bun:test';
import { tallyVotes, readFeedback, type RecordLine } from '../src/live-dataset';

const line = (raw: Record<string, unknown>): RecordLine => ({ kind: String(raw.kind), raw });

test('票は 1 人 1 票で、最後の票が有効（null は取り消し）', () => {
  const fb = readFeedback([
    line({ kind: 'feedback', t: 1, id: 'a', seq: 3, author: 'p1', authorName: 'A', vote: 'down' }),
    line({ kind: 'feedback', t: 2, id: 'b', seq: 3, author: 'p2', authorName: 'B', vote: 'up' }),
    line({ kind: 'feedback', t: 3, id: 'c', seq: 3, author: 'p2', authorName: 'B', vote: 'down' }),
    line({ kind: 'feedback', t: 4, id: 'd', seq: 5, author: 'p1', authorName: 'A', vote: 'up' }),
    line({ kind: 'feedback', t: 5, id: 'e', seq: 5, author: 'p1', authorName: 'A', vote: null }),
    line({ kind: 'feedback', t: 6, id: 'f', seq: 5, author: 'p2', authorName: 'B', comment: 'ナイス' }),
    line({ kind: 'out', t: 7 }),
  ]);
  expect(fb).toHaveLength(6);
  const tally = tallyVotes(fb);
  expect(tally.get(3)).toEqual({ up: 0, down: 2 });
  expect(tally.get(5)).toEqual({ up: 0, down: 0 });
});

test('雑談（seq なし）とコメントは票に数えない', () => {
  const fb = readFeedback([
    line({ kind: 'feedback', t: 1, id: 'a', seq: null, author: 'p1', authorName: 'A', comment: 'よろしく' }),
    line({ kind: 'feedback', t: 2, id: 'b', seq: 1, author: 'p1', authorName: 'A', comment: 'ここは攻めるべき', replyTo: 'x' }),
  ]);
  expect(fb[0]?.seq).toBeNull();
  expect(fb[1]?.replyTo).toBe('x');
  expect(tallyVotes(fb).size).toBe(0);
});
