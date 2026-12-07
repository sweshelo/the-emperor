/**
 * the-fool のカード効果実装（src/game-data/effects/cards/*.ts）を静的解析し、
 * カードごとに「発動タイミング × 効果の種類 × 対象の選び方 × 数値」を抽出する。
 *
 *   bun run ml/tools/analyze-card-code.ts            # ml/cards/code-features.json と report.md を出力
 *   bun run ml/tools/analyze-card-code.ts --pool ml/data/pool.json
 *     # 加えて、実デッキで使われているカードのうち「テキストはあるが未実装」の割合と上位を出力
 *
 * 目的:
 * - 実装済みカードについて、コードと必ず一致する構造化ラベルを得る
 * - 将来 LLM でカードテキストから構造化する際の「正解データ」として、変換精度を検証する
 */
import '../src/env';
import ts from 'typescript';
import { readdirSync } from 'fs';
import { join } from 'node:path';
import catalog from '@/game-data/catalog';
import { ENV, log, resolveFromCwd } from '../src/env';

const CARDS_DIR = join(ENV.theFoolDir, 'src', 'game-data', 'effects', 'cards');
const OUT_DIR = join(ENV.originalCwd, 'ml', 'cards');

/** effects オブジェクトのうち、ハンドラとして扱うプロパティ */
const isHandlerName = (name: string): boolean =>
  /^(on|check|is)[A-Z]/.test(name) || ['fieldEffect', 'handEffect', 'calculator'].includes(name);

/** 対象の陣営を表す文字列リテラル（EffectHelper.pickUnit 等の引数） */
const SIDES = new Set(['owns', 'opponents', 'all']);

export interface CallRecord {
  /** Effect.break / EffectHelper.pickUnit / EffectTemplate.draw など */
  api: string;
  /** 引数中の数値リテラル（符号付き） */
  numbers: number[];
  /** 引数中の陣営指定（owns / opponents / all） */
  sides: string[];
  /** Effect.keyword 等で付与・除去するキーワード名 */
  keywords: string[];
}

export interface HandlerFeatures {
  /** ハンドラ名（onDriveSelf など） */
  handler: string;
  /** check* / is* は発動条件の判定関数 */
  isCondition: boolean;
  calls: CallRecord[];
  /** System.show に渡された能力名 */
  abilityNames: string[];
  /** if 文・三項演算子の数（条件分岐の多さの目安） */
  branches: number;
}

export interface CardCodeFeatures {
  id: string;
  name: string;
  type: string;
  text: string;
  implemented: boolean;
  handlers: HandlerFeatures[];
}

function numberOf(node: ts.Expression): number | undefined {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
    const v = Number(node.operand.text);
    if (node.operator === ts.SyntaxKind.MinusToken) return -v;
    if (node.operator === ts.SyntaxKind.PlusToken) return v;
  }
  return undefined;
}

/** Effect.xxx / EffectHelper.xxx / System.xxx / EffectTemplate.xxx の呼び出し名 */
function apiName(call: ts.CallExpression): string | undefined {
  const e = call.expression;
  if (!ts.isPropertyAccessExpression(e)) return undefined;
  const target = e.expression;
  if (ts.isIdentifier(target) && ['Effect', 'EffectHelper', 'System', 'EffectTemplate'].includes(target.text)) {
    return `${target.text}.${e.name.text}`;
  }
  return undefined;
}

/** 別カードの効果をそのまま流用しているファイル（`export { effects } from './1-1-027'` 等）の流用元 ID */
function reexportSource(sf: ts.SourceFile): string | undefined {
  const imported = new Map<string, string>();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const bindings = st.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) imported.set(el.name.text, st.moduleSpecifier.text);
      }
    }
    if (!ts.isExportDeclaration(st) || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
    if (!st.exportClause.elements.some(el => el.name.text === 'effects')) continue;
    const from = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : imported.get('effects');
    if (from?.startsWith('./')) return from.slice(2).replace(/\.ts$/, '');
  }
  return undefined;
}

function analyzeFile(path: string, source: string): HandlerFeatures[] | { reexport: string } {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const reexport = reexportSource(sf);
  if (reexport) return { reexport };

  // ファイル内で定義された補助関数（ハンドラから呼ばれていれば中身も解析に含める）
  const localFns = new Map<string, ts.Node>();
  // export const effects = { ... }
  let effectsObject: ts.ObjectLiteralExpression | undefined;

  const unwrap = (e: ts.Expression): ts.Expression =>
    ts.isSatisfiesExpression(e) || ts.isAsExpression(e) || ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e;

  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) localFns.set(st.name.text, st);
    if (!ts.isVariableStatement(st)) continue;
    for (const decl of st.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const init = unwrap(decl.initializer);
      if (decl.name.text === 'effects' && ts.isObjectLiteralExpression(init)) effectsObject = init;
      else if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) localFns.set(decl.name.text, init);
    }
  }
  if (!effectsObject) return [];

  const collect = (root: ts.Node, out: HandlerFeatures, visited: Set<string>): void => {
    const visit = (node: ts.Node): void => {
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) out.branches++;
      if (ts.isCallExpression(node)) {
        const api = apiName(node);
        if (api) {
          const numbers = node.arguments.flatMap(a => {
            const n = numberOf(a);
            return n === undefined ? [] : [n];
          });
          const sides = node.arguments.flatMap(a => (ts.isStringLiteral(a) && SIDES.has(a.text) ? [a.text] : []));
          const keywords = /keyword/i.test(api)
            ? node.arguments.flatMap(a => (ts.isStringLiteral(a) && !SIDES.has(a.text) ? [a.text] : []))
            : [];
          out.calls.push({ api, numbers, sides, keywords });
          if (api === 'System.show') {
            const title = node.arguments[1];
            if (title && ts.isStringLiteral(title)) out.abilityNames.push(title.text);
          }
        }
        // 同じファイル内の補助関数を呼んでいれば、その中身も解析する
        const callee = node.expression;
        if (ts.isIdentifier(callee) && localFns.has(callee.text) && !visited.has(callee.text)) {
          visited.add(callee.text);
          const fn = localFns.get(callee.text);
          if (fn) collect(fn, out, visited);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
  };

  const handlers: HandlerFeatures[] = [];
  for (const prop of effectsObject.properties) {
    const name = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : undefined;
    if (!name || !isHandlerName(name)) continue;
    const h: HandlerFeatures = {
      handler: name,
      isCondition: /^(check|is)[A-Z]/.test(name),
      calls: [],
      abilityNames: [],
      branches: 0,
    };
    collect(prop, h, new Set());
    handlers.push(h);
  }
  return handlers;
}

// ---------------------------------------------------------------------------

const files = readdirSync(CARDS_DIR).filter(f => f.endsWith('.ts'));
const byId = new Map<string, HandlerFeatures[]>();
const reexports = new Map<string, string>();
for (const f of files) {
  const id = f.replace(/\.ts$/, '');
  const result = analyzeFile(f, await Bun.file(`${CARDS_DIR}/${f}`).text());
  if (Array.isArray(result)) byId.set(id, result);
  else reexports.set(id, result.reexport);
}
// 流用元をたどって同じハンドラを持たせる（流用の連鎖にも対応）
for (const [id] of reexports) {
  let src = reexports.get(id);
  for (let depth = 0; src && reexports.has(src) && depth < 8; depth++) src = reexports.get(src);
  byId.set(id, (src && byId.get(src)) || []);
}
log(`効果の流用: ${reexports.size} 枚`);

const cards: CardCodeFeatures[] = [...catalog.values()].map(c => ({
  id: c.id,
  name: c.name,
  type: c.type,
  text: c.ability,
  implemented: byId.has(c.id),
  handlers: byId.get(c.id) ?? [],
}));

await Bun.write(`${OUT_DIR}/code-features.json`, JSON.stringify(cards, null, 1));

// ---------------------------------------------------------------------------
// 集計レポート
const withText = cards.filter(c => c.text.trim() !== '');
const nonJoker = withText.filter(c => c.type !== 'joker');
const implemented = nonJoker.filter(c => c.implemented);
const effectful = implemented.filter(c => c.handlers.some(h => h.calls.some(k => k.api.startsWith('Effect.') || k.api.startsWith('EffectTemplate.'))));

const tally = (keys: string[]): [string, number][] => {
  const m = new Map<string, number>();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
};
const timingTally = tally(implemented.flatMap(c => [...new Set(c.handlers.filter(h => !h.isCondition).map(h => h.handler))]));
const effectTally = tally(
  implemented.flatMap(c => [
    ...new Set(c.handlers.flatMap(h => h.calls.filter(k => /^Effect(Template)?\./.test(k.api)).map(k => k.api))),
  ])
);
const helperTally = tally(
  implemented.flatMap(c => [...new Set(c.handlers.flatMap(h => h.calls.filter(k => k.api.startsWith('EffectHelper.')).map(k => k.api)))])
);
const keywordTally = tally(
  implemented.flatMap(c => [...new Set(c.handlers.flatMap(h => h.calls.flatMap(k => k.keywords)))])
);
const sideTally = tally(implemented.flatMap(c => [...new Set(c.handlers.flatMap(h => h.calls.flatMap(k => k.sides)))]));
const unimplByType = tally(nonJoker.filter(c => !c.implemented).map(c => c.type));
const branchy = implemented.filter(c => c.handlers.reduce((s, h) => s + h.branches, 0) >= 4).length;

const fmt = (rows: [string, number][], n = 15): string => rows.slice(0, n).map(([k, v]) => `| ${k} | ${v} |`).join('\n');

const summarizeCard = (c: CardCodeFeatures): string => {
  const lines = c.handlers.map(h => {
    const calls = h.calls
      .filter(k => k.api !== 'System.show')
      .map(
        k =>
          `${k.api}${k.keywords.length ? `「${k.keywords.join('・')}」` : ''}${k.numbers.length ? `(${k.numbers.join(',')})` : ''}${k.sides.length ? `[${k.sides.join(',')}]` : ''}`
      );
    return `  - \`${h.handler}\`${h.isCondition ? '（条件）' : ''}: ${calls.join(', ') || '（呼び出しなし）'}`;
  });
  return `**${c.name}**（${c.id}, ${c.type}）\n\n> ${c.text.replace(/<[^>]+>/g, '').replace(/\n/g, '\n> ')}\n\n${lines.join('\n')}\n`;
};
const sampleIds = ['2-2-017', ...implemented.filter((_, i) => i % 157 === 3).map(c => c.id)].slice(0, 6);
const samples = sampleIds.flatMap(id => {
  const c = cards.find(x => x.id === id);
  return c ? [summarizeCard(c)] : [];
});

const report = `# カード効果コードの静的解析結果

## 概要

| 項目 | 枚数 |
| --- | --- |
| カタログ全体 | ${cards.length} |
| テキストあり（ジョーカー除く） | ${nonJoker.length} |
| 効果実装ファイルあり | ${implemented.length} |
| うち Effect 系の呼び出しを抽出できたもの | ${effectful.length} |
| **テキストはあるが実装なし（シミュレータ上はバニラ扱い）** | ${nonJoker.length - implemented.length} |
| 条件分岐が多い（if/三項が4つ以上）実装 | ${branchy} |

実装なしの内訳: ${unimplByType.map(([k, v]) => `${k} ${v}`).join(' / ')}

## 発動タイミング（ハンドラ名、カード数）

| ハンドラ | 枚数 |
| --- | --- |
${fmt(timingTally, 20)}

## 効果の種類（カード数）

| 効果 | 枚数 |
| --- | --- |
${fmt(effectTally, 25)}

## 対象の選び方（カード数）

| ヘルパー | 枚数 |
| --- | --- |
${fmt(helperTally, 10)}

## 付与・除去されるキーワード（カード数）

| キーワード | 枚数 |
| --- | --- |
${fmt(keywordTally, 12)}

## 対象の陣営（カード数）

| 陣営 | 枚数 |
| --- | --- |
${fmt(sideTally, 5)}

## 抽出例

${samples.join('\n')}
`;
// 実デッキでの未実装カードの使用状況（--pool 指定時）
const poolIdx = process.argv.indexOf('--pool');
const poolArg = poolIdx >= 0 ? process.argv[poolIdx + 1] : undefined;
let poolReport = '';
if (poolArg) {
  const raw: unknown = await Bun.file(resolveFromCwd(poolArg)).json();
  const decks = Array.isArray(raw) ? raw : [];
  const unimpl = new Set(nonJoker.filter(c => !c.implemented).map(c => c.id));
  const names = new Map(cards.map(c => [c.id, c.name]));
  let slots = 0;
  let unimplSlots = 0;
  let decksWithUnimpl = 0;
  let realDecks = 0;
  const usage = new Map<string, number>();
  for (const d of decks) {
    if (typeof d !== 'object' || d === null || !('name' in d) || !('cards' in d)) continue;
    if (typeof d.name !== 'string' || !d.name.startsWith('user-') || !Array.isArray(d.cards)) continue;
    realDecks++;
    let has = false;
    for (const id of d.cards) {
      if (typeof id !== 'string') continue;
      slots++;
      if (unimpl.has(id)) {
        unimplSlots++;
        has = true;
        usage.set(id, (usage.get(id) ?? 0) + 1);
      }
    }
    if (has) decksWithUnimpl++;
  }
  const top = [...usage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  poolReport = `
## 実デッキでの未実装カードの使用状況

| 項目 | 値 |
| --- | --- |
| 実デッキ数 | ${realDecks} |
| 未実装カードを1枚以上含むデッキ | ${decksWithUnimpl}（${((decksWithUnimpl / Math.max(realDecks, 1)) * 100).toFixed(1)}%） |
| 全カード枠のうち未実装カードの割合 | ${((unimplSlots / Math.max(slots, 1)) * 100).toFixed(1)}% |

### 使用枚数の多い未実装カード（実装の優先度の目安）

| カード | ID | 使用枚数 |
| --- | --- | --- |
${top.map(([id, n]) => `| ${names.get(id) ?? id} | ${id} | ${n} |`).join('\n')}
`;
  log({ realDecks, decksWithUnimpl, unimplSlotRate: unimplSlots / Math.max(slots, 1) });
}
await Bun.write(`${OUT_DIR}/report.md`, report + poolReport);
log({
  out: OUT_DIR,
  cards: cards.length,
  nonJokerWithText: nonJoker.length,
  implemented: implemented.length,
  effectful: effectful.length,
  unimplemented: nonJoker.length - implemented.length,
});
process.exit(0);
