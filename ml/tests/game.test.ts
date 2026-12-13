import '../src/env';
import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGame } from '../src/game';
import { GreedyAgent, RandomAgent } from '../src/agents';
import { deckProblems, generateDeckPool, isValidDeck, loadDeckPool } from '../src/decks';
import catalog from '@/game-data/catalog';
import { DIMS, GLOBAL_COLUMNS, VOCAB_SIZE } from '../src/encode';
import { buildCardTable } from '../src/card-features';
import { CARD_TEXT_DIM } from '../src/card-text';

const pool = generateDeckPool(1);

describe('headless game', () => {
  test('ランダム同士の試合が最後まで進む', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const rec = await runGame([a, b], [new RandomAgent(), new RandomAgent()]);
    expect(rec.error).toBeUndefined();
    expect(['damage', 'limit']).toContain(rec.reason);
    expect(rec.decisions).toBeGreaterThan(0);
  });

  test('Greedy はランダムにほぼ勝つ', async () => {
    let wins = 0;
    for (let i = 0; i < 10; i++) {
      const [a, b] = [pool[i % pool.length], pool[(i + 1) % pool.length]];
      if (!a || !b) throw new Error('deck pool is empty');
      const rec = await runGame([a, b], [new GreedyAgent(), new RandomAgent()]);
      if (rec.winner === 0) wins++;
    }
    expect(wins).toBeGreaterThanOrEqual(8);
  });

  test('観測の次元がモデル定義と一致する', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    let checked = false;
    await runGame([a, b], [
      {
        name: 'probe',
        record: false,
        decide: async req => {
          expect(req.obs.g.length).toBe(DIMS.global);
          req.obs.ef.forEach(f => expect(f.length).toBe(DIMS.entity));
          req.obs.cf.forEach(f => expect(f.length).toBe(DIMS.candidate));
          expect(req.obs.cref.length).toBe(req.n);
          // v4: 特徴表の行（fid）は ID 埋め込み（eid）と同じ長さで、伏せ対象がなければ同じ値
          expect(req.obs.fid).toEqual(req.obs.eid);
          checked = true;
          return { index: req.n - 1 };
        },
      },
      new RandomAgent(),
    ]);
    expect(checked).toBe(true);
  });
});

describe('invalid decks', () => {
  test('デッキに入れられないカードを含む試合はエラーの試合として返る', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const joker = a.jokers[0] ?? '';
    const broken = { ...a, cards: [joker, ...a.cards.slice(1)] };
    const rec = await runGame([broken, b], [new RandomAgent(), new RandomAgent()]);
    expect(rec.error).toContain('setup');
  });

  // テキストはあるが効果の実装がないカード
  const unimplemented = [...catalog.values()].find(
    c => c.type === 'unit' && c.ability.trim() !== '' && !Object.values(c).some(v => typeof v === 'function')
  );

  test('自動生成デッキはすべて検証を通る（ジョーカー2枚を含む）', () => {
    for (const d of generateDeckPool(7, 3)) {
      expect(deckProblems(d)).toEqual([]);
      expect(d.jokers.length).toBe(2);
    }
  });

  test('効果未実装のカードを含むデッキでは試合を始めない', async () => {
    const [a, b] = pool;
    if (!a || !b || !unimplemented) throw new Error('fixture missing');
    const broken = { ...a, cards: [unimplemented.id, ...a.cards.slice(1)] };
    expect(isValidDeck(broken)).toBe(false);
    const rec = await runGame([broken, b], [new RandomAgent(), new RandomAgent()]);
    expect(rec.error).toContain('効果未実装');
    expect(rec.decisions).toBe(0);
  });

  test('枚数が足りないデッキ（ジョーカー含む）では試合を始めない', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    for (const broken of [
      { ...a, cards: a.cards.slice(1) },
      { ...a, jokers: a.jokers.slice(1) },
      { ...a, jokers: [] },
    ]) {
      const rec = await runGame([broken, b], [new RandomAgent(), new RandomAgent()]);
      expect(rec.reason).toBe('error');
      expect(rec.decisions).toBe(0);
    }
  });

  test('loadDeckPool は不正なデッキを除外する', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const broken = { ...a, name: 'broken', cards: [a.jokers[0] ?? '', ...a.cards.slice(1)] };
    const path = join(tmpdir(), `ml-pool-${Date.now()}.json`);
    const noJoker = { ...a, name: 'no-joker', jokers: [] };
    const unimpl = { ...a, name: 'unimpl', cards: [unimplemented?.id ?? '', ...a.cards.slice(1)] };
    await Bun.write(path, JSON.stringify([broken, noJoker, unimpl, b]));
    const loaded = await loadDeckPool(path);
    expect(loaded.map(d => d.name)).toEqual([b.name]);
  });
});

describe('observation v2', () => {
  test('効果の選択・ブロックでは効果元カードが観測に入る', async () => {
    const counts: Record<number, { n: number; src: number }> = {};
    const greedy = new GreedyAgent();
    const spy = {
      name: 'spy',
      record: false,
      decide: async (req: Parameters<GreedyAgent['decide']>[0]) => {
        const c = (counts[req.obs.ctx] ??= { n: 0, src: 0 });
        c.n++;
        if (req.obs.src >= 0) c.src++;
        return greedy.decide(req);
      },
    };
    for (let i = 0; i < 6; i++) {
      const a = pool[i % pool.length];
      const b = pool[(i + 1) % pool.length];
      if (!a || !b) throw new Error('deck pool is empty');
      await runGame([a, b], [spy, spy]);
    }
    // ctx: 0=main 1=unit 2=card 3=option 4=block 5=intercept 6=mulligan
    expect(counts[0]?.src ?? 0).toBe(0);
    // 効果起因のアタックによるブロックなど、まれに文脈が取れないケースがあるため 9 割以上で判定
    for (const ctx of [1, 4, 5]) {
      const c = counts[ctx];
      if (c && c.n > 0) expect(c.src / c.n).toBeGreaterThanOrEqual(0.9);
    }
  });
});

describe('knowledge and auxiliary labels (v3)', () => {
  test('補助ラベルは wantsAux のエージェントにだけ渡り、観測には含まれない', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const greedy = new GreedyAgent();
    let withAux = 0;
    let leaked = false;
    const auxAgent = {
      name: 'aux',
      record: false,
      wantsAux: true,
      decide: async (req: Parameters<GreedyAgent['decide']>[0]) => {
        if (req.aux) withAux++;
        if ('aux' in req.obs) leaked = true;
        return greedy.decide(req);
      },
    };
    let otherGotAux = false;
    const plain = {
      name: 'plain',
      record: false,
      decide: async (req: Parameters<GreedyAgent['decide']>[0]) => {
        if (req.aux) otherGotAux = true;
        return greedy.decide(req);
      },
    };
    await runGame([a, b], [auxAgent, plain]);
    expect(withAux).toBeGreaterThan(0);
    expect(leaked).toBe(false);
    expect(otherGotAux).toBe(false);
  });

  test('相手の判明済み手札は相手の手札枚数を超えない', async () => {
    const [a, b] = pool;
    if (!a || !b) throw new Error('deck pool is empty');
    const greedy = new GreedyAgent();
    // 判明済み相手手札/7（列の位置は名前から引く。v5 で末尾に列が増えた）
    const knownCol = GLOBAL_COLUMNS.indexOf('g:knownOppHand');
    const oppHandCol = GLOBAL_COLUMNS.indexOf('g:oppHand');
    let violated = false;
    const spy = {
      name: 'spy',
      record: false,
      decide: async (req: Parameters<GreedyAgent['decide']>[0]) => {
        const g = req.obs.g;
        const known = Math.round((g[knownCol] ?? 0) * 7);
        const oppHand = Math.round((g[oppHandCol] ?? 0) * 7);
        if (known > oppHand) violated = true;
        return greedy.decide(req);
      },
    };
    await runGame([a, b], [spy, spy]);
    expect(violated).toBe(false);
  });
});

describe('card table (v4)', () => {
  test('特徴表は語彙と同じ行数で、ほぼ全カードが LLM の構造化効果を持つ', () => {
    const t = buildCardTable();
    expect(t.struct.length).toBe(VOCAB_SIZE);
    t.struct.forEach(r => expect(r.length).toBe(CARD_TEXT_DIM));
    expect(DIMS.cardStruct).toBe(CARD_TEXT_DIM);
    const llm = t.rows.filter(r => r.source === 'llm').length;
    expect(llm).toBeGreaterThan(1600);
    // テキストのあるカードの構造化効果はゼロではない
    for (const r of t.rows) {
      if (r.text.trim()) expect(t.struct[r.index]?.some(v => v !== 0)).toBe(true);
    }
  });
});
