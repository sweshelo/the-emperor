# COJ カードテキスト構造化の指示

コード・オブ・ジョーカー（COJ）のカードテキストを読み、カードごとに能力を構造化した JSON を出力する。
推測で効果を足さず、テキストに書かれていることだけを構造化すること。

## 能力の区切り方

- 「■見出し」より前に**キーワード能力だけ**が書かれている場合（【加護】【スピードムーブ】など）、それは**召喚時に自身へ付与される**ことを意味する。
  まとめて1つの能力とし、timings: ["drive"], subject: "self", effects: ["keywordGrant"], side: "self", selection: "self", keywords にキーワード名を入れる。
  「（この能力はこのユニットがフィールドに出た時に付与される）」と注記された能力も同じ扱いにする。
- 「■見出し」の下にある行は、**誘発句（〜した時、〜するたび）ごとに1つの能力**にする。
  1つの見出しの下に「このユニットがフィールドに出た時、…」「このユニットが破壊された時、…」の2行があれば、能力は2つ。
- 「（〜）」の注記行、「それの〜」「そうした場合」で始まる続きの行、「①②」「●［黄］」「【レベル1】」の選択肢・分岐の行は、直前の能力に含める。
- 見出しが「起動・〜」の能力は timings: ["boot"]。

## 出力形式

1行に1カードの JSON（JSON Lines）。キーの順番は自由。

```json
{"id":"1-0-001","abilities":[{"timings":["drive"],"subject":"self","turn":"none","subjectFiltered":false,"effects":["destroy"],"side":"opp","selection":"choose","count":1,"upTo":false,"amount":0,"temporary":false,"conditional":false,"purpleGauge":0,"options":0,"targetFiltered":false,"oncePerTurn":false,"keywords":[]}]}
```

## 各項目（値は必ず下の候補から選ぶ）

### timings（配列。誘発句に複数のタイミングがあればすべて）
| 値 | 意味 |
| --- | --- |
| continuous | 誘発句のない常在効果（「あなたのユニットのBPを+1000する」「〜の時、〜を与える」のような状態条件も含む） |
| drive | フィールドに出た時／出るたび |
| attack | アタックした時／するたび（プレイヤーアタックは除く） |
| block | ブロックした時 |
| battle | 戦闘した時 |
| battleWin | 戦闘に勝利した時 |
| break | 破壊された時 |
| overclock | オーバークロックした時 |
| clockup | クロックアップした時（レベル3にクロックアップ等） |
| playerAttackSuccess | プレイヤーアタックに成功した時 |
| playerAttackReceived | プレイヤーアタックを受けた時 |
| turnStart | ターン開始時 |
| turnEnd | ターン終了時 |
| boot | 起動能力 |
| intercept | インターセプトカード（の効果）が発動した時 |
| handes | 手札を捨てた時 |
| other | 上のどれにも当てはまらない誘発 |

### subject（誘発句の主語）
self（このユニット）/ ally（あなたの・あなたが）/ enemy（対戦相手の）/ any（ユニットが・お互いの）/ none（誘発句なし）

### turn（ターン開始・終了の場合、誰のターンか）
mine / opp / both / none

### subjectFiltered
誘発句の主語が種族・レベル・コストで限定されていれば true（例:「あなたの【昆虫】ユニットがフィールドに出た時」）

### effects（配列。当てはまるものすべて）
| 値 | 意味 |
| --- | --- |
| destroy | ユニットを破壊する |
| triggerDestroy | トリガーゾーンのカードを破壊する |
| bounce | 手札に戻す |
| banish | 消滅させる |
| exile | 除外する |
| damage | ユニットにダメージを与える（ライフダメージではない） |
| lifeDamageOpp | 対戦相手にライフダメージを与える |
| lifeDamageSelf | あなたがライフダメージを受ける |
| lifeGain | ライフを回復・増やす |
| bpUp / bpDown | BP（基本BP含む）を増やす／減らす |
| levelUp / levelDown | レベルを上げる（レベルを3にする、クロックアップさせる含む）／下げる |
| keywordGrant | キーワード（【加護】等）や「ブロックされない」等の効果を与える |
| keywordRemove | キーワードを取り除く |
| draw | カードを引く（インターセプトカード・トリガーカードを引く含む） |
| search | デッキから・ランダムで・作成してカードを手札に加える |
| recycle | 捨札から手札に加える |
| discardOpp | 対戦相手の手札を捨てさせる・破壊する |
| discardSelf | あなたが手札を捨てる |
| cpUp / cpDown | CP を増やす／減らす |
| purple | 紫ゲージを増減する |
| actionConsume / actionRecover | 行動権を消費する／回復する |
| summon | 【特殊召喚】する・フィールドに出す・【複製】する |
| deathCounter | デスカウンターを与える |
| deckReturn | デッキに戻す |
| costChange | コストを増減する |
| jokerGauge | ジョーカーゲージを増減する |
| virus | ウィルスに関する効果 |
| cantBlockOrAttack | アタックできない・ブロックできないようにする |

### side（効果の対象の陣営）
self（このユニット自身）/ own（あなたの）/ opp（対戦相手の）/ all（お互い・全て）/ none（対象なし）

### selection（対象の選び方）
choose（選ぶ）/ random（ランダム）/ every（全て・それぞれ）/ self（このユニット）/ none

### その他
| 項目 | 型 | 意味 |
| --- | --- | --- |
| count | 数値 | 対象・枚数の最大値（「2体まで」なら2）。なければ 0 |
| upTo | 真偽 | 「N体まで」「N枚まで」 |
| amount | 数値 | BP・ダメージ・CP・レベル・紫ゲージ等の量の最大の絶対値（BP+3000 なら 3000）。なければ 0 |
| temporary | 真偽 | 「ターン終了時まで」など期限付き |
| conditional | 真偽 | 「〜の場合」「〜ならば」「〜につき」「〜の時（状態）」など条件付き |
| purpleGauge | 数値 | ［▲3］［▼2］の数字。なければ 0 |
| options | 数値 | 「以下の効果から1つを選び」の選択肢の数。なければ 0 |
| targetFiltered | 真偽 | 対象がレベル・コスト・BP・行動済などで限定されている |
| oncePerTurn | 真偽 | 「1ターンに1度」 |
| keywords | 文字列の配列 | 能力に出てくるキーワード名（【】を外す。例: "加護", "スピードムーブ"） |
