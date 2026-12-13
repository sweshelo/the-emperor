# レビュー依頼: 新デッキのルーチン（純紫・進化紫・大三角・戦士）2026-12-12〜13

未コミット。ブランチ `claude/project-thread-ks51qh`。

## 見てほしい観点

1. **正しさ**: エンジンの仕様（カード効果の実装 `the-fool/src/game-data/effects/cards/<id>.ts`）と、ルールの前提が合っているか
   - 例: オベロンの「基本 BP -3000」で倒せる相手を `currentBP <= 3000` で数えている／妲己の起動で自壊した時のダメージを（紫 + 2）× 1000 と見ている／プルソンの紫の増加をトリガーゾーンの枚数と見ている
2. **判断の衝突**: `main` の中で上から順に `return` するので、先の判断が後の判断を潰していないか（`routine-purple.ts` の `main` は判断が多い）
3. **`restrict` の抜け**: `restrict` で候補を絞っても、絞ると何も残らない時は絞らない（`routine-deck.ts` `delegate`）。進化元を制限したのに、プルソンがマスティマを進化元にした回数が 200 試合で 17 回あった。原因の候補
4. **見えない情報を使っていないか**: ルーチンは `Core` を丸ごと読める。相手の伏せた手札・デッキの中身を判断に使っていないか（大三角の `sweepThreat` は `req.knowledge` で、見えたカードだけを使うつもり）
5. **型の安全**: `CLAUDE.md` の禁止事項（`as`・`!`・`as any`）に反していないか
6. **計測スクリプトの数え方**: `probe-*.ts` が過大・過小に数えていないか（例: プルソンの「進化できたのにしなかった」）

## 実装場所

| ファイル | 内容 |
| --- | --- |
| `ml/src/routine-purple.ts`（新規） | 純紫 `routine-purple`・進化紫 `routine-purple-evo` の playbook。`makePlaybook(variant)` で共通 |
| `ml/src/routine-triangle.ts`（新規） | 大三角 `routine-triangle`（`triangle` / `triangle-meigo`） |
| `ml/src/routine-warrior.ts`（新規） | 戦士 `routine-warrior` |
| `ml/src/named-decks.ts` | `ROUTINES` に 4 つを登録 |
| `ml/decks/named.jsonl` | `purple` / `purple-evo` / `triangle` / `warrior` / `triangle-meigo` を追加（セット `named`・`decks-2026-12`） |
| `ml/decks/deck-20261212.jsonl` | 改行抜け（`}{`）を修正 |
| `ml/src/probe-triangle-search.ts`（新規） | 大三角のサーチの空打ち率 |
| `ml/src/probe-oberon.ts`（新規） | オベロンのライフダメージ・プレリュード・紫ゲージ・カードごとの召喚回数 |
| `ml/src/probe-evo-heavy.ts`（新規） | 重いカード・軽減・プルソン（進化元・トリガー枚数）・イシスの空振り |
| `ml/runs/eval/deckroutines/rr-all.sh`（新規） | 12 ルーチンの総当り（100 試合 × 2 セット） |
| `ml/docs/deck-routines.md` | 4 デッキのルール表（**途中までしか更新していない**。下の「内容」が最新） |

枠は既存の `ml/src/routine-deck.ts`（`DeckRoutineAgent`・`Playbook`。-1 を返すと汎用ルーチン `routine-generic.ts` に任せる）。

## 内容

### 紫（`routine-purple.ts`）

| 判断 | 既定 | スイッチ |
| --- | --- | --- |
| マリガン（純紫: 先攻クロエ・後攻アザゼル＋軽減／進化紫: 先攻ネフティス（2 回目まではマスティマも）・後攻マスティマ） | 有効 | `PURPLE_NO_MULL` |
| ランタンの起動: 紫 3 未満、または妲己・ルシファーを持っていて紫 4 未満 | 有効 | — |
| ゲージ供給の優先: 紫 3 未満なら 破戒僧 → アザゼル → ランタン → クロエ → ネフティス、アザゼルのアタック | 有効 | `PURPLE_NO_GAUGE_FIRST` |
| イシスの前に紫を盛る（アザゼルのアタック → イシスの CP を残せる供給役）。盛る手が残っていればイシスを出させない | 有効 | `PURPLE_NO_ISIS_PREP` |
| プルソン: 紫 3 未満の時、先にインターセプトを伏せてから進化。進化元は `pursonBaseScore`（ニャザード > シャーロッテ（アタックが通らない時）> イシス・プルソン > オベロン（BP 6000 未満）> ランタン・ネフティス。BP が低いほど先。マスティマ・シュネーヴィッツェン・重いカードは使わない） | 有効 | `PURPLE_NO_PURSON` |
| マスティマのレベル +1: 自身 → 相手の、味方では止められないアタッカー（Lv2 以上で「信仰の歪み」の対象に）→ ほかの自分 | 有効 | `PURPLE_NO_MASTEMA` |
| 重いカード（エリス・ヘカトンケイル・絶望）の効果が働かない時は、ほかの一番重いユニットを出す | 有効 | `PURPLE_NO_HEAVY_SWAP` |
| オベロンは紫 3 以上の時だけ | 有効 | `PURPLE_NO_OBERON_GATE` |
| オベロンの前に軽いユニット＋ナイトガーデン（CP +2）／プレリュードの CP でオベロンが出せなくなるなら撃たない | 有効 | `PURPLE_NO_GAUGE_FIRST` に含む |
| プレリュードの対象: 手札にオベロン・紫 3 以上なら BP 4001〜7000 の相手（オベロンの圏内へ） | 有効 | `PURPLE_NO_PRELUDE_ADJ` |
| インターセプトの順: ナイトガーデン → プレリュード → 死んでくれる？ | 有効 | — |
| 蘭翔鳳集の舞: 相手 2 体以上 → 妲己（起動で自壊）、相手の場が空・味方 2 体以上 → ルシファー | 有効 | `PURPLE_NO_DAKKI`（自壊） |
| 妲己とシュネーヴィッツェンが両方出せる時は、除去できる数の多い方 | 有効 | `PURPLE_NO_PICK` |
| ルシファー: 殴れる数 ≥ 相手のライフで出す、先にアタック | 有効 | `PURPLE_NO_LUC` |
| ランタンが場にいる時、コスト 0 のインターセプトをトリガーゾーンへ退避 | 有効 | `PURPLE_NO_LANTERN` |
| クロエは紫 2 以下（壁がいない時は除く） | 有効 | `PURPLE_NO_CHLOE` |
| 破戒僧: BP が同じアタッカーをブロック | 有効 | — |
| シュネーヴィッツェン・妲己・シャーロッテの選略、明天凶殺（相手の手札 3 枚以上） | 有効 | — |
| ゲージを要求するユニットの全体の出し控え | **無効**（弱くなった） | `PURPLE_GATE=1` |
| エリス・ヘカトンケイル・絶望の出し控え | **無効**（弱くなった） | `PURPLE_HEAVY_GATE=1` |
| シャーロッテ・プルソン・マスティマを軽減に使わない | **無効**（弱くなった） | `PURPLE_KEEP_KEY=1` |
| イシスの効果が働かない時は温存 | **無効**（純紫が弱くなった） | `PURPLE_ISIS_SWAP=1` |

### 大三角（`routine-triangle.ts`）

- マリガン: 先攻デネブ、後攻は軽減で出せるベガ・アルタイル（3 回目からデネブで妥協）
- 出す順: アルタイルの場にデネブ → デネブの場にベガ → ベガの場にアルタイル
- デッキへ戻す（モルドレッド・文明崩壊）: 大三角のどれかがデッキに 0 枚で捨札にある／デッキの大三角 2 枚以下で捨札に 2 枚以上／デッキ 6 枚以下（`TRIANGLE_LATE_REFILL=1` で尽きてから）。大三角が消滅していたら文明崩壊
- 掘り出し物: 手札にもデッキにも無い大三角を拾う
- 冥護の領域: 味方 2 体以上で、相手の手札に全体破壊がある見込み ≥ 30%（`sweepThreat`。全体破壊の判定はカードテキストの構造化効果 `cardTextFeatures`。見込みは「見えた全体破壊の同名の残り枚数が、相手の見えていないカードに均等に散っている」とした確率）

### 戦士（`routine-warrior.ts`）

- ペンテシレイア: 出せる時に出す
- アトゥム: 相手からランダム 2 体のコスト（1 体 7 まで）の期待値 ≥ 自身のコスト
- ヌト: 手札に戦士がいれば先に出す。手札にも場にも戦士がいなければ出さない（`WARRIOR_NO_NUT_GATE`）
- ダルタニャン: ヌトが場にいれば出す（`WARRIOR_NO_DART`）
- ターミネートコマンド: アタックできるブッシュファイターが +2000 で勝てる相手がいる時。対象はブッシュファイター優先
- ブッシュファイター: 勝てる相手がいれば先にアタック。強制防御はアタック中の味方が勝てる、一番価値の高い相手
- テンプルアーチャー: アタック済みの戦士がいる時だけ。行動権はブッシュファイター優先
- 森の女神・戦場の誓い: 勝てる戦闘がある時だけセット
- 蘭翔鳳集の舞: ティアマト
- **未実装**: ヌトのターンにアタックを重ねる手順の探索（パズル。保留）

## 結果（上位 4 デッキ = テトラ海洋・ヒトミ・武身・KoK、各 100 試合 × 2 セット、席入れ替え、シード 32000・33000）

| デッキ | 平均勝率 | 結果 |
| --- | --- | --- |
| 純紫 | 28.1% | `runs/eval/deckroutines/guide-v12/purple-*` |
| 進化紫 | 28.4% | `runs/eval/deckroutines/guide-v12/evo-*` |
| 大三角 | 23.6% | `runs/eval/deckroutines/guide-v5/triangle-*` |
| 戦士 | 20.0% | `runs/eval/deckroutines/guide-v5/warrior-*` |

総当り（紫・大三角を直す前）: `runs/eval/deckroutines/rr-all-table.md`。2 セットの差の平均 4.3 ポイント・最大 13 ポイント。

## 参考資料

- ユーザーのデッキ指南: `ml/decks/20261212.txt`（4 デッキの考え方。ルールの根拠）
- デッキ: `ml/decks/deck-20261212.jsonl`・`ml/decks/named.jsonl`
- 枠と既存の playbook: `ml/src/routine-deck.ts`、`ml/src/routine-kok.ts`（シュネーヴィッツェン・妲己の判断の元）、`ml/src/routine-bushin.ts`
- 汎用ルーチン: `ml/src/routine-generic.ts`、`ml/src/routine-common.ts`（`prepareDrive`・`chooseBlock` など）
- カードの役割・テキスト: `ml/src/card-roles.ts`、`ml/src/card-features.ts`、`ml/src/card-text.ts`
- 見えた情報の記録: `ml/src/knowledge.ts`
- カード効果の実装（正）: `the-fool/src/game-data/effects/cards/<カードID>.ts`、ジョーカー `the-fool/src/game-data/effects/jokers/`
- 確認用の対戦: `ml/src/deck-bench.ts`（`--routine --deck --vs --vs-deck --games --seed`）
- これまでの経緯: `ml/docs/deck-routines.md`（武身・四聖獣・卑弥呼・ぶくぶブブ・KoK と、200 試合の比較で外したルール）

## 既知の問題

- `bun run lint` が 1 件失敗する: `src/routine-kok.ts:23` の `effectiveDamage` が未使用（今回の変更ではない。新しい 3 ファイルは lint・型検査とも通る）

## 確認コマンド

```sh
cd ml
bun run lint
bunx tsc --noEmit -p .
bun run src/deck-bench.ts --routine routine-purple-evo --deck purple-evo --vs routine-kok --vs-deck kok --games 100 --seed 32000
bun run src/probe-evo-heavy.ts --games 50
```
