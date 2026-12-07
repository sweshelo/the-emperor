/**
 * 全カードのテキストを構造化し（src/card-text.ts）、効果実装コードの静的解析結果と突き合わせて精度を測る。
 *
 *   bun run ml/tools/analyze-card-code.ts   # 先にコード解析（ml/cards/code-features.json）
 *   bun run ml/tools/parse-card-text.ts     # ml/cards/text-features.json と text-report.md を出力
 */
import '../src/env';
import catalog from '@/game-data/catalog';
import { ENV, log } from '../src/env';
import { parseCardText, TIMINGS, EFFECTS, type CardTextFeatures, type EffectKind, type Timing } from '../src/card-text';

const OUT_DIR = `${ENV.originalCwd}/ml/cards`;

interface CodeCall {
  api: string;
}
interface CodeHandler {
  handler: string;
  isCondition: boolean;
  calls: CodeCall[];
}
interface CodeCard {
  id: string;
  implemented: boolean;
  handlers: CodeHandler[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
function parseCode(raw: unknown): CodeCard[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).flatMap(c => {
    if (typeof c.id !== 'string' || !Array.isArray(c.handlers)) return [];
    const handlers = c.handlers.filter(isRecord).flatMap((h): CodeHandler[] =>
      typeof h.handler === 'string' && Array.isArray(h.calls)
        ? [
            {
              handler: h.handler,
              isCondition: h.isCondition === true,
              calls: h.calls.filter(isRecord).flatMap(k => (typeof k.api === 'string' ? [{ api: k.api }] : [])),
            },
          ]
        : []
    );
    return [{ id: c.id, implemented: c.implemented === true, handlers }];
  });
}

/** コードのハンドラ名 → テキスト側のタイミング */
const HANDLER_TIMING: Record<string, Timing[]> = {
  onDriveSelf: ['drive'],
  onDrive: ['drive'],
  onAttackSelf: ['attack'],
  onAttack: ['attack'],
  onBlockSelf: ['block'],
  onBlock: ['block'],
  onBattleSelf: ['battle', 'battleWin'],
  onBattle: ['battle', 'battleWin'],
  onWinSelf: ['battleWin'],
  onWin: ['battleWin'],
  onBreakSelf: ['break'],
  onBreak: ['break'],
  onOverclockSelf: ['overclock'],
  onOverclock: ['overclock'],
  onClockupSelf: ['clockup', 'overclock'],
  onClockup: ['clockup'],
  onPlayerAttackSelf: ['playerAttackSuccess'],
  onPlayerAttack: ['playerAttackSuccess', 'playerAttackReceived'],
  onTurnStart: ['turnStart'],
  onTurnEnd: ['turnEnd'],
  onBootSelf: ['boot'],
  onIntercept: ['intercept'],
  onHandes: ['handes'],
  fieldEffect: ['continuous'],
  handEffect: ['continuous'],
  calculator: ['continuous'],
};

/**
 * 効果のグループ。コード側の API とテキスト側の効果の種類を、同じ意味のまとまりで対応させる。
 * （例: BP は modifyBP / dynamicBP のどちらでも実装されうる。手札補充は draw / reinforcements のどちらでも）
 */
const EFFECT_GROUPS: Record<string, { apis: string[]; kinds: EffectKind[] }> = {
  // the-fool では手札破壊（ハンデス）も Effect.break で実装されている
  破壊: { apis: ['Effect.break'], kinds: ['destroy', 'triggerDestroy', 'discardOpp', 'discardSelf'] },
  // デッキに戻す効果も Effect.bounce で実装されている
  手札に戻す: { apis: ['Effect.bounce'], kinds: ['bounce', 'deckReturn'] },
  消滅: { apis: ['Effect.delete'], kinds: ['banish', 'exile'] },
  ダメージ: { apis: ['Effect.damage'], kinds: ['damage'] },
  ライフ: { apis: ['Effect.modifyLife'], kinds: ['lifeDamageOpp', 'lifeDamageSelf', 'lifeGain'] },
  BP: { apis: ['Effect.modifyBP', 'Effect.dynamicBP'], kinds: ['bpUp', 'bpDown'] },
  レベル: { apis: ['Effect.clock'], kinds: ['levelUp', 'levelDown'] },
  キーワード付与: { apis: ['Effect.keyword', 'Effect.speedMove'], kinds: ['keywordGrant', 'cantBlockOrAttack'] },
  キーワード除去: { apis: ['Effect.removeKeyword'], kinds: ['keywordRemove'] },
  // 捨札からの回収やトリガーカードのドローは Effect.move で実装されることが多い
  手札補充: {
    apis: ['EffectTemplate.draw', 'EffectTemplate.reinforcements', 'Effect.move', 'Effect.make'],
    kinds: ['draw', 'search', 'recycle'],
  },
  CP: { apis: ['Effect.modifyCP'], kinds: ['cpUp', 'cpDown'] },
  紫ゲージ: { apis: ['Effect.modifyPurple'], kinds: ['purple'] },
  行動権: { apis: ['Effect.activate'], kinds: ['actionConsume', 'actionRecover'] },
  // ウィルスの特殊召喚は EffectTemplate.virusInject で実装されている
  特殊召喚: { apis: ['Effect.summon', 'EffectTemplate.virusInject'], kinds: ['summon'] },
  デスカウンター: { apis: ['Effect.death'], kinds: ['deathCounter'] },
  コスト: { apis: ['Effect.modifyCost', 'Effect.dynamicCost'], kinds: ['costChange'] },
  ジョーカーゲージ: { apis: ['Effect.modifyJokerGauge'], kinds: ['jokerGauge'] },
  ウィルス: { apis: ['EffectTemplate.virusInject'], kinds: ['virus'] },
};
const KNOWN_APIS = new Set(Object.values(EFFECT_GROUPS).flatMap(g => g.apis));

const codeRaw: unknown = await Bun.file(`${OUT_DIR}/code-features.json`).json();
const code = new Map(parseCode(codeRaw).map(c => [c.id, c]));

const parsed = new Map<string, CardTextFeatures>();
for (const c of catalog.values()) parsed.set(c.id, parseCardText(c.ability));
await Bun.write(
  `${OUT_DIR}/text-features.json`,
  JSON.stringify(Object.fromEntries([...parsed].map(([id, f]) => [id, f])), null, 1)
);


const TIMING_SET = new Set<string>(TIMINGS);
const EFFECT_SET = new Set<string>(EFFECTS);
const isTiming = (v: unknown): v is Timing => typeof v === 'string' && TIMING_SET.has(v);
const isEffect = (v: unknown): v is EffectKind => typeof v === 'string' && EFFECT_SET.has(v);

/** LLM の出力1行を読む。評価に使うタイミング・効果以外の項目は既定値で埋める */
function parseLlmLine(line: string): { id: string; features: CardTextFeatures } | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(v) || typeof v.id !== 'string' || !Array.isArray(v.abilities)) return undefined;
  const abilities = v.abilities.filter(isRecord).map(a => {
    const timings = Array.isArray(a.timings) ? a.timings.filter(isTiming) : [];
    return {
      timing: timings[0] ?? 'other',
      timings: timings.length ? timings : ['other' as const],
      subject: 'none' as const,
      turn: 'none' as const,
      subjectFiltered: false,
      effects: Array.isArray(a.effects) ? a.effects.filter(isEffect) : [],
      side: 'none' as const,
      selection: 'none' as const,
      count: 0,
      upTo: false,
      amount: 0,
      temporary: false,
      conditional: false,
      purpleGauge: 0,
      options: 0,
      targetFiltered: false,
      oncePerTurn: false,
      keywords: Array.isArray(a.keywords) ? a.keywords.filter((k): k is string => typeof k === 'string') : [],
    };
  });
  return { id: v.id, features: { abilities } };
}

interface EvalResult {
  label: string;
  compared: number;
  timingExact: number;
  effectExact: number;
  abilityCount: number;
  otherTiming: number;
  noEffect: number;
  missing: number;
}

async function evaluate(label: string, parsed: Map<string, CardTextFeatures>, reportName: string): Promise<EvalResult> {
// ---------------------------------------------------------------------------
  // 検証: 実装済みカードについて、テキスト解析とコード解析を突き合わせる
  interface Tally {
    tp: number;
    fp: number;
    fn: number;
  }
  const newTally = (): Tally => ({ tp: 0, fp: 0, fn: 0 });
  const timingTally = new Map<string, Tally>(TIMINGS.map(t => [t, newTally()]));
  const effectTally = new Map<string, Tally>(Object.keys(EFFECT_GROUPS).map(a => [a, newTally()]));
  let compared = 0;
  let timingExact = 0;
  let effectExact = 0;
  const mismatches: string[] = [];
  
  for (const c of catalog.values()) {
    const cc = code.get(c.id);
    const tf = parsed.get(c.id);
    if (!cc?.implemented || !tf || c.type === 'joker' || !c.ability.trim()) continue;
    compared++;
  
    // タイミング: コード側で使われているハンドラが、テキスト側のどれかのタイミングで説明されているか
    const textTimings = new Set(tf.abilities.flatMap(a => a.timings));
    const codeHandlers = cc.handlers.filter(h => !h.isCondition && HANDLER_TIMING[h.handler]);
    let timingOk = true;
    const covered = new Set<Timing>();
    for (const h of codeHandlers) {
      const accepts = HANDLER_TIMING[h.handler] ?? [];
      const hit = accepts.find(t => textTimings.has(t));
      const key = accepts[0] ?? 'other';
      const tally = timingTally.get(key);
      if (hit) {
        covered.add(hit);
        if (tally) tally.tp++;
      } else {
        timingOk = false;
        if (tally) tally.fn++;
      }
    }
    for (const t of textTimings) {
      // テキスト側にあってコード側に無いタイミング
      if (t === 'other' || covered.has(t)) continue;
      const anyHandler = codeHandlers.some(h => (HANDLER_TIMING[h.handler] ?? []).includes(t));
      if (!anyHandler) {
        const tally = timingTally.get(t);
        if (tally) tally.fp++;
        timingOk = false;
      }
    }
    if (timingOk) timingExact++;
  
    // 効果: コード側で呼んでいる効果 API が、テキスト側の効果の種類と対応しているか
    const textEffects = new Set(tf.abilities.flatMap(a => a.effects));
    const codeApis = new Set(cc.handlers.flatMap(h => h.calls.map(k => k.api)).filter(a => KNOWN_APIS.has(a)));
    let effectOk = true;
    for (const [group, { apis, kinds }] of Object.entries(EFFECT_GROUPS)) {
      const inCode = apis.some(a => codeApis.has(a));
      const inText = kinds.some(k => textEffects.has(k));
      const tally = effectTally.get(group);
      if (!tally) continue;
      if (inCode && inText) tally.tp++;
      else if (inCode && !inText) {
        tally.fn++;
        effectOk = false;
      } else if (!inCode && inText) {
        tally.fp++;
        effectOk = false;
      }
    }
    if (effectOk) effectExact++;
    if ((!timingOk || !effectOk) && mismatches.length < 12 && compared % 7 === 0) {
      mismatches.push(
        `**${c.name}**（${c.id}）\n\n> ${c.ability.replace(/<[^>]+>/g, '').replace(/\n/g, '\n> ')}\n\n` +
          `- テキスト解析: タイミング ${[...textTimings].join(', ')} / 効果 ${[...textEffects].join(', ') || 'なし'}\n` +
          `- コード解析: ハンドラ ${codeHandlers.map(h => h.handler).join(', ')} / 効果 ${[...codeApis].join(', ') || 'なし'}\n`
      );
    }
  }
  
  const pct = (n: number, d: number): string => (d ? `${((n / d) * 100).toFixed(1)}%` : '-');
  const row = (k: string, t: Tally): string =>
    `| ${k} | ${t.tp + t.fn} | ${pct(t.tp, t.tp + t.fp)} | ${pct(t.tp, t.tp + t.fn)} |`;
  
  // カバレッジ: 全カードのうち、タイミングと効果が取れた割合
  const allTexted = [...catalog.values()].filter(c => c.ability.trim() && c.type !== 'joker');
  const abilityCount = allTexted.reduce((s, c) => s + (parsed.get(c.id)?.abilities.length ?? 0), 0);
  const otherTiming = allTexted.reduce(
    (s, c) => s + (parsed.get(c.id)?.abilities.filter(a => a.timing === 'other').length ?? 0),
    0
  );
  const noEffect = allTexted.reduce(
    (s, c) =>
      s +
      (parsed.get(c.id)?.abilities.filter(a => a.effects.length === 0 && a.keywords.length === 0)
        .length ?? 0),
    0
  );
  const unimplemented = allTexted.filter(c => !code.get(c.id)?.implemented).length;
  
  const report = `# カードテキスト構造化（${label}）の結果
  
  ## カバレッジ（ジョーカー除くテキストありの全 ${allTexted.length} 枚、うち未実装 ${unimplemented} 枚も含む）
  
  | 項目 | 値 |
  | --- | --- |
  | 抽出した能力（■）の数 | ${abilityCount} |
  | タイミングを特定できなかった能力 | ${otherTiming}（${pct(otherTiming, abilityCount)}） |
  | 効果の種類を1つも特定できなかった能力 | ${noEffect}（${pct(noEffect, abilityCount)}） |
  
  ## 精度（実装済み ${compared} 枚で、コード解析と突き合わせ）
  
  | 指標 | 値 |
  | --- | --- |
  | タイミングがコードと完全一致したカード | ${timingExact}（${pct(timingExact, compared)}） |
  | 効果の種類がコードと完全一致したカード | ${effectExact}（${pct(effectExact, compared)}） |
  
  適合率 = テキストで「ある」とした中で、コードにも実際にあった割合。再現率 = コードにある中で、テキストからも取れた割合。
  
  ### タイミング別
  
  | タイミング | コード上の件数 | 適合率 | 再現率 |
  | --- | --- | --- | --- |
  ${[...timingTally].filter(([, t]) => t.tp + t.fn + t.fp > 0).map(([k, t]) => row(k, t)).join('\n')}
  
  ### 効果別
  
  | 効果のグループ | コード上の件数 | 適合率 | 再現率 |
  | --- | --- | --- | --- |
  ${[...effectTally].filter(([, t]) => t.tp + t.fn + t.fp > 0).sort((a, b) => b[1].tp + b[1].fn - (a[1].tp + a[1].fn)).map(([k, t]) => row(k, t)).join('\n')}
  
  ## 不一致の例
  
  ${mismatches.join('\n')}
  `;
  // evaluate() 内のテンプレートはインデントされているため、行頭の空白を除いて出力する
    await Bun.write(`${OUT_DIR}/${reportName}`, report.replace(/^ +/gm, ''));
  
  const missing = allTexted.filter(c => !parsed.has(c.id)).length;
  return { label, compared, timingExact, effectExact, abilityCount, otherTiming, noEffect, missing };
}

const results: EvalResult[] = [await evaluate('ルールベース', parsed, 'text-report.md')];

// LLM（Haiku サブエージェント等）の出力があれば同じ基準で評価する
const llmFiles = [...new Bun.Glob('llm/batch-*.out.jsonl').scanSync(OUT_DIR)].sort();
if (llmFiles.length) {
  const llm = new Map<string, CardTextFeatures>();
  for (const f of llmFiles) {
    for (const line of (await Bun.file(`${OUT_DIR}/${f}`).text()).split('\n')) {
      if (!line.trim()) continue;
      const parsedLine = parseLlmLine(line);
      if (parsedLine) llm.set(parsedLine.id, parsedLine.features);
    }
  }
  results.push(await evaluate('LLM', llm, 'llm-report.md'));
}
log(results);
process.exit(0);
