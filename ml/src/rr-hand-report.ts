import { strict as assert } from 'node:assert';
import { join } from 'node:path';

const names = new Map(Object.entries({
  hitomi:'ヒトミ', blue:'テトラ海洋', chinju:'珍獣', bushin:'武身', 'shiseiju-tetra':'四聖獣（テトラクテュス）',
  himiko:'卑弥呼', bukubu:'ぶくぶ', kok:'KoK', purple:'純紫', 'purple-evo':'進化紫', triangle:'大三角', warrior:'戦士',
}));
const decks = [...names.keys()];
const sets = [1,2,3,4];
const common = [1,2];
const extended = new Set(decks.slice(0,3));
const played = (a:string,b:string,s:number) => a!==b && (s<=2 || extended.has(a) || extended.has(b));
const count = (a:string,s:number) => decks.filter(b=>played(a,b,s)).length * 50;
const cells = new Map<string,number>();
const key = (a:string,b:string,s:number) => [a,b,s].join('/');
const dir = join(import.meta.dir,'../runs/eval/rr-hand-50x4');
let retries = 0, trials = 0, failed = 0, searched = 0, changed = 0;
const exceptions: string[] = [];
let index = 0;
for (const [i,a] of decks.entries()) for (const b of decks.slice(i+1)) for (const s of sets) {
  const f = Bun.file(join(dir,index++ + '.json'));
  if (!played(a,b,s)) { assert.equal(await f.exists(),false); continue; }
  if (!(await f.exists())) throw Error('未完了 '+f.name);
  const row = await f.json();
  assert.equal(row.a,a);
  assert.equal(row.b,b);
  assert.equal(row.set,s);
  assert.equal(row.games.length,50);
  let wins = 0, first = 0;
  const skipped = new Set<number>();
  for (const e of row.errors) {
    skipped.add(e.seed);
    exceptions.push('- S'+s+' '+names.get(a)+' 対 '+names.get(b)+' / seed '+e.seed+' / '+String(e.reason).slice(0,100).replaceAll('\n',' '));
    retries++;
  }
  let seed = 31000 + 1000*s;
  for (let g=0;g<50;g++) {
    if (g%2 === 0) while (skipped.has(seed)) seed++;
    const r = row.games[g];
    assert.equal(r.seed,seed);
    assert.equal(r.swap,Boolean(g%2));
    assert([a,b].includes(r.first) && [a,b].includes(r.winner));
    if (g%2) {
      assert.notEqual(row.games[g-1].first,r.first);
      seed++;
    }
    wins += Number(r.winner===a);
    first += Number(r.first===a);
    for (const n of [r.trials,r.failed,r.searched,r.changed]) assert(Number.isSafeInteger(n) && n>=0);
    trials+=r.trials; failed+=r.failed; searched+=r.searched; changed+=r.changed;
  }
  assert.equal(first,25);
  cells.set(key(a,b,s),wins);
  cells.set(key(b,a,s),50-wins);
}
assert.equal(index,264);
const sum = (xs:number[]) => xs.reduce((x,y)=>x+y,0);
function wins(a:string,b:string,s:number) {
  const v = cells.get(key(a,b,s));
  if (v===undefined) throw Error(key(a,b,s));
  return v;
}
const total = (a:string,s:number) => sum(decks.filter(b=>played(a,b,s)).map(b=>wins(a,b,s)));
const overall = (a:string) => sum(common.map(s=>total(a,s)));
const pct = (v:number,n:number) => (100*v/n).toFixed(2)+'%';
const fmt = (n:number) => n.toLocaleString('en-US');
assert.equal(cells.size,384);
for (const s of sets) assert.equal(sum(decks.map(a=>total(a,s))),s<=2?3300:1500);
const rank = decks.slice().sort((a,b)=>overall(b)-overall(a));
const lines:string[] = [];
function table(headers:string[],rows:string[][]) {
  const line = (xs:string[]) => '| '+xs.join(' | ')+' |';
  lines.push(line(headers),line(headers.map((_,i)=>i===0?'---':'---:')),...rows.map(line),'');
}
lines.push('# COJ 教師ルーチン 12デッキ総当たり','',
  '全66対面で50試合ずつ2セットを実施し、うち30対面は変更前に実施した第3・第4セットも収録した。計9,600試合。','',
  '## 総合順位（全デッキ共通の2セット）','',
  '全デッキが同じ回数ずつ対戦したS1・S2で順位を決めた。各セットは1デッキ550試合、2セットで1,100試合。平均は勝数から計算し、同率は同順位とした。','');
const place = (a:string) => String(1+rank.findIndex(b=>overall(a)===overall(b)));
table(['順位','デッキ','S1','S2','平均勝率','勝敗'],rank.map(a=>[
  place(a),names.get(a)??a,...common.map(s=>pct(total(a,s),550)),'**'+pct(overall(a),1100)+'**',
  fmt(overall(a))+'勝 '+fmt(1100-overall(a))+'敗',
]));
lines.push('## 全セットの内訳と通算勝率','',
  'S3・S4はヒトミ、テトラ海洋、珍獣のいずれかを含む対面のみ。各セットでこの3デッキは11対面、残り9デッキは3対面となる。通算勝率は各セットの試合数で重み付けした平均で、対戦相手の偏りがあるため順位付けには使っていない。','');
table(['デッキ','S1','S2','S3','S4','S3・S4 各試合数','通算勝敗','通算勝率'],rank.map(a=>{
  const n = sum(sets.map(s=>count(a,s)));
  const w = sum(sets.map(s=>total(a,s)));
  return [names.get(a)??a,...sets.map(s=>pct(total(a,s),count(a,s))),String(count(a,3)),fmt(w)+'勝 '+fmt(n-w)+'敗',pct(w,n)];
}));
lines.push('## 対戦相手別の勝率','',
  '行のデッキが列のデッキに勝った割合（%）。表の並びは共通2セットの総合順位順。「—」は同デッキ、「未」は実施対象外。平均は各対面で実施した全セットの勝率を平均した。','');
for (const s of [-1,0,...sets]) {
  const title = s < 0 ? '共通2セット平均（各対面100試合）' :
    s ? 'S'+s+'（各対面50試合）' : '対面別平均（2セット100試合または4セット200試合）';
  lines.push('### '+title,'');
  table(['行 ＼ 列',...rank.map(a=>names.get(a)??a)],rank.map(a=>[
    names.get(a)??a,...rank.map(b=>{
      if(a===b) return '—';
      const included = (s < 0 ? common : s ? [s] : sets).filter(t=>played(a,b,t));
      return included.length ? (sum(included.map(t=>wins(a,b,t)))*2/included.length).toFixed(1) : '未';
    }),
  ]));
}
lines.push('## 実施条件と検算','',
  '- 前回の rr-all.sh と同じ12デッキ。赤単、神風テトラ、別構築、同デッキ対戦は対象外。各デッキの専用ルーチンを strict で使用。',
  '- 両席で handSearch を使用。実ライフ差とみなしライフ差を等分し、手札枚数と次ターンのユニット不足リスクを加味。最大5候補、3試行、相手の返しまで、探索確率35%、各席最大6判断。試行内の両席は探索なし。詳細は[教師探索の仕様](teacher-search.md)を参照。',
  '- 開始シードは S1 が32000、S2 が33000、S3 が34000、S4 が35000。対面ごとに連続25シードで各2試合、席を入れ替えた。各対面・各セットで先攻25、後攻25を検証済み。',
  '- 66対面 × 2セットと30対面 × 追加2セットを確認。S1・S2は各3,300勝、S3・S4は各1,500勝。勝敗の決まらなかったペアの再抽選は'+retries+'組。',
  '- 探索した判断は'+fmt(searched)+'件、元の手から変更したのは'+fmt(changed)+'件。探索内部の試行は'+fmt(trials)+'件、うち失敗は'+fmt(failed)+'件。',
  '- 集計には本戦のみを使用。学習後のモデルの勝率ではない。','');
if (exceptions.length) lines.push('### 置き換えたペア','',...exceptions,'');
await Bun.write(join(import.meta.dir,'../docs/round-robin-hand.md'),lines.join('\n'));
console.log(lines.slice(0,22).join('\n'));
