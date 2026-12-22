import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isGameLine, listCheckpoints, parseRoomId, summarizeMetrics, trainingOut } from '../src/launcher/core';

describe('parseRoomId', () => {
  test('live/main.ts のルーム作成の行から ID を取り出す', () => {
    expect(parseRoomId('[live] ルームを作りました: abC-12_x（ブラウザでこのルームに参加してください）')).toBe('abC-12_x');
  });
  test('ほかの行では undefined', () => {
    expect(parseRoomId('[live] ws://server:5000 に接続しました')).toBeUndefined();
  });
});

describe('isGameLine', () => {
  test('試合の行は真、接続・参加の行とコマンドの表示は偽', () => {
    expect(isGameLine('[main] attack 太陽神ラー(Lv1)（候補 16）')).toBe(true);
    expect(isGameLine('  [audit] 悪手 lethal: attack')).toBe(true);
    expect(isGameLine('[live] ルーム abc に AI として参加しました')).toBe(false);
    expect(isGameLine('[model] ml/runs/ppo/latest.pt: iter 59')).toBe(false);
    expect(isGameLine('+ /opt/venv/bin/python ml/python/play_live.py')).toBe(false);
  });
});

describe('listCheckpoints', () => {
  test('直下のフォルダの best.pt / latest.pt を新しい順に。途中経過と対象外のフォルダは出さない', () => {
    const runs = mkdtempSync(join(tmpdir(), 'launcher-'));
    const put = (rel: string, sec: number): void => {
      const path = join(runs, rel);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '');
      utimesSync(path, sec, sec);
    };
    put('ppo/latest.pt', 100);
    put('ppo/ckpt_0019.pt', 300);
    put('ppo-chinju/best.pt', 200);
    put('archive/old/latest.pt', 400);
    put('live/latest.pt', 400);
    expect(listCheckpoints(runs).map(c => c.rel)).toEqual(['ppo-chinju/best.pt', 'ppo/latest.pt']);
  });
  test('ml/runs が無ければ空', () => {
    expect(listCheckpoints(join(tmpdir(), 'no-such-runs-dir-launcher'))).toEqual([]);
  });
});

describe('summarizeMetrics', () => {
  test('最後の行の反復と、評価を含む最後の行の勝率を読む', () => {
    const text = [
      '{"iter": 18, "total_games": 100}',
      '{"iter": 19, "total_games": 200, "eval": {"routine:red": {"games": 60, "win_rate": 0.25}, "bad": 1}}',
      '{"iter": 20, "total_games": 300}',
      '{"iter": 21, "tot', // 書きかけ
    ].join('\n');
    expect(summarizeMetrics(text)).toEqual({
      step: 20,
      totalGames: 300,
      evalStep: 19,
      evals: [{ opponent: 'routine:red', games: 60, winRate: 0.25 }],
    });
  });
  test('模倣学習（round）も読む', () => {
    expect(summarizeMetrics('{"round": 3}\n').step).toBe(3);
  });
  test('空なら評価なし', () => {
    expect(summarizeMetrics('')).toEqual({ evals: [] });
  });
});

describe('trainingOut', () => {
  test('OUT があればそれ（ml/ を外す）、無ければ MODE の既定', () => {
    expect(trainingOut({ OUT: 'ml/runs/ppo-chinju' })).toBe('runs/ppo-chinju');
    expect(trainingOut({ MODE: 'bc' })).toBe('runs/bc');
    expect(trainingOut({})).toBe('runs/ppo');
  });
});
