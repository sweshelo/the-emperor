/**
 * 相手デッキの推定（観測 v5・補助課題・主軸）まわりのテスト
 */
import '../src/env';
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import catalog from '@/game-data/catalog';
import { runGame } from '../src/game';
import { GreedyAgent, RandomAgent, type Agent, type DecisionRequest } from '../src/agents';
import { generateDeckPool, type DeckList } from '../src/decks';
import {
  ADDED_IN,
  DIMS,
  ENTITY_COLUMNS,
  GLOBAL_COLUMNS,
  LAYOUT,
  OBS_VERSION,
  LATEST_OBS_VERSION,
  ZONES,
  jokerCandidates,
} from '../src/encode';
import { ARCHETYPES, archetypeLabel, archetypesOf, filterByArchetype, keyCardsOf } from '../src/archetypes';
import { deckCandidates } from '../src/named-decks';
import { TurnEndProbe } from '../src/threat-probe';

const pool = generateDeckPool(1);
const pair = (): [DeckList, DeckList] => {
  const [a, b] = pool;
  if (!a || !b) throw new Error('deck pool is empty');
  return [a, b];
};

describe('観測 v5 の列', () => {
  test('列の名前の数が次元と一致し、重複しない', () => {
    expect(OBS_VERSION).toBe(LATEST_OBS_VERSION);
    expect(ENTITY_COLUMNS.length).toBe(DIMS.entity);
    expect(GLOBAL_COLUMNS.length).toBe(DIMS.global);
    expect(new Set(ENTITY_COLUMNS).size).toBe(ENTITY_COLUMNS.length);
    expect(new Set(GLOBAL_COLUMNS).size).toBe(GLOBAL_COLUMNS.length);
    expect(LAYOUT.entity).toEqual(ENTITY_COLUMNS);
    // kind: は候補の種類（列ではない）
    for (const name of Object.keys(ADDED_IN).filter(n => !n.startsWith('kind:'))) expect([...ENTITY_COLUMNS, ...GLOBAL_COLUMNS]).toContain(name);
  });

  test('ML_OBS_VERSION=4 では、v5 で足した列を除いた形になる（古いチェックポイントと同じ次元）', async () => {
    // カードの読み込みのログが stdout に出るので、最後の行だけを読む
    const script =
      "import { DIMS, LAYOUT } from './src/encode'; process.stdout.write('\\n' + JSON.stringify([DIMS.obsVersion, DIMS.entity, DIMS.global, LAYOUT.entity, LAYOUT.global]));";
    const proc = Bun.spawn(['bun', '-e', script], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, ML_OBS_VERSION: '4' },
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const lines = (await new Response(proc.stdout).text()).trim().split('\n');
    await proc.exited;
    const out: unknown = JSON.parse(lines[lines.length - 1] ?? 'null');
    if (!Array.isArray(out)) throw new Error('bad output');
    const [version, entityDim, globalDim, entity, global] = out;
    const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every(v => typeof v === 'string');
    if (!isStrings(entity) || !isStrings(global)) throw new Error('bad layout');
    expect(version).toBe(4);
    const old = (cols: readonly string[]) => cols.filter(c => (ADDED_IN[c] ?? 4) <= 4);
    expect(entity).toEqual(old(ENTITY_COLUMNS));
    expect(global).toEqual(old(GLOBAL_COLUMNS));
    expect(entityDim).toBe(entity.length);
    expect(globalDim).toBe(global.length);
    // v4 のゾーンは 12
    expect(entity.filter(c => c.startsWith('zone:')).length).toBe(12);
  });
});

describe('相手のジョーカー', () => {
  test('候補は同じキャラクター・要求ゲージ量のジョーカーで、本物を含む', () => {
    const [a] = pair();
    const jokers = [...catalog.values()].filter(c => c.type === 'joker');
    expect(jokers.length).toBeGreaterThan(0);
    for (const j of jokers) {
      const cands = jokerCandidates(j.id);
      expect(cands).toContain(j.id);
      for (const id of cands) {
        const c = catalog.get(id);
        expect(c?.name).toBe(j.name);
        expect(c?.gauge).toBe(j.gauge);
      }
    }
    expect(a.jokers.length).toBe(2);
  });

  test('観測に相手のジョーカーの候補が入り、1 枚あたりの確率の合計は 1', async () => {
    const zone = ZONES.indexOf('oppJoker');
    const countCol = ENTITY_COLUMNS.indexOf('count');
    let checked = false;
    await runGame(pair(), [
      {
        name: 'probe',
        record: false,
        decide: async req => {
          const opp = req.core.players.find(p => p.id !== req.playerId);
          const rows = req.obs.ef.filter(f => f[zone] === 1);
          if (opp && opp.joker.card.length > 0 && !checked) {
            // count 特徴は count/3。候補の確率の合計はジョーカー 1 枚につき 1
            const total = rows.reduce((s, f) => s + (f[countCol] ?? 0) * 3, 0);
            expect(total).toBeCloseTo(opp.joker.card.length, 5);
            checked = true;
          }
          return { index: req.n - 1 };
        },
      },
      new RandomAgent(),
    ]);
    expect(checked).toBe(true);
  });
});

describe('補助課題: 相手の残りカード全体', () => {
  test('まだ知らない相手のカード（手札・伏せ・山札）が 1 枚ずつ並び、観測には含まれない', async () => {
    let checked = 0;
    const probe: Agent = {
      name: 'aux',
      record: false,
      wantsAux: true,
      decide: async (req: DecisionRequest) => {
        expect('aux' in req.obs).toBe(false);
        const aux = req.aux;
        if (!aux) throw new Error('aux missing');
        const opp = req.core.players.find(p => p.id !== req.playerId);
        if (opp) {
          const unknown = [...opp.hand, ...opp.trigger, ...opp.deck].filter(c => !req.knowledge.isKnown(req.playerId, c));
          // 公開済みインターセプトも除かれるので、数は「未判明」以下
          expect(aux.d.length).toBeLessThanOrEqual(unknown.length);
          expect(aux.d.length).toBeGreaterThan(0);
          // h（今の非公開カードの種類）は d に含まれる
          for (const id of aux.h) expect(aux.d).toContain(id);
          checked++;
        }
        return new GreedyAgent().decide(req);
      },
    };
    await runGame(pair(), [probe, new RandomAgent()]);
    expect(checked).toBeGreaterThan(0);
  });
});

describe('主軸', () => {
  const [base] = pair();
  const joka = ARCHETYPES.find(a => a.name === 'joka');
  if (!joka) throw new Error('joka archetype missing');
  const key = joka.keyCards[0] ?? '';
  const withJoka: DeckList = { ...base, name: 'with-joka', cards: [key, key, key, ...base.cards.slice(3)] };

  test('キーカードを含むデッキに主軸が付き、絞り込める', () => {
    expect(archetypesOf(withJoka)).toContain('joka');
    expect(archetypeLabel(base)).toBe('other');
    expect(filterByArchetype([base, withJoka], 'joka').map(d => d.name)).toEqual(['with-joka']);
    expect(keyCardsOf(key)).toEqual([key]);
    expect(() => keyCardsOf('no-such-archetype')).toThrow();
  });

  test('デッキの指定 `pool#主軸` で主軸のデッキだけになる', async () => {
    const decks = await deckCandidates('pool#joka', [base, withJoka]);
    expect(decks.map(d => d.name)).toEqual(['with-joka']);
    await expect(deckCandidates('pool#oberon', [base, withJoka])).rejects.toThrow();
  });
});

describe('ターン終了時の盤面の記録', () => {
  test('ターンを終えるたびに数える（判断はそのまま）', async () => {
    const probe = new TurnEndProbe(new GreedyAgent());
    await runGame(pair(), [probe, new RandomAgent()]);
    expect(probe.stats.turns).toBeGreaterThan(0);
    expect(probe.stats.field).toBeGreaterThanOrEqual(probe.stats.field4 * 4);
  });
});
