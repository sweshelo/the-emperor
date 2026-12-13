import { test, expect } from 'bun:test';
import { join } from 'node:path';
import '../src/env';
import { ACTION_KINDS, CANDIDATE_DIM, DISCARD_IN_OBS, OBS_KINDS } from '../src/encode';

test('観測 v6 では候補の種類の末尾に discard が入る', () => {
  expect(DISCARD_IN_OBS).toBe(true);
  expect(OBS_KINDS[OBS_KINDS.length - 1]).toBe('discard');
  expect(CANDIDATE_DIM).toBe(ACTION_KINDS.length + 1 + 5);
});

test('ML_OBS_VERSION=5 では候補の次元が変わらない（古いチェックポイントが読める）', async () => {
  const script = "import { DIMS } from './src/encode'; process.stdout.write('\\n' + JSON.stringify(DIMS.candidate));";
  const proc = Bun.spawn(['bun', '-e', script], {
    cwd: join(import.meta.dir, '..'),
    env: { ...process.env, ML_OBS_VERSION: '5' },
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const lines = (await new Response(proc.stdout).text()).trim().split('\n');
  await proc.exited;
  expect(Number(lines[lines.length - 1])).toBe(ACTION_KINDS.length + 5);
});
