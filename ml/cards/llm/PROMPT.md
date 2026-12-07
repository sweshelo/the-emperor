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
- 見出しの直後にある「（このインターセプトは5回使用すると捨札にいく）」のような注記は、直後の能力に含める（uses に回数を入れる）。

## 例外として扱うもの

- この例外は**ウィルスだけ**。type が "unit" や "advanced_unit" のカードの、■より前のキーワード（【加護】【不滅】【秩序の盾】など）は、必ず上の「召喚時に自身へ付与」（timings: ["drive"]、inherent: false）にする。
- **ウィルスユニット**（type が "virus"）の「■」より前の【攻撃禁止】【防御禁止】は、召喚時の付与ではない。ウィルスは召喚されず、場にいる限り常にその性質を持つ。
  timings: ["continuous"], subject: "none", effects: [], side: "self", selection: "self", inherent: true, keywords にキーワード名を入れる。
  ウィルスの能力の「あなた」はウィルスがいる側のプレイヤーを指す。ウィルスの効果の多くはその持ち主にとって不利なので、negative に入れる。
- **作成**（「それをあなたの手札に作成する」「カードを1枚作成し」）は effects: ["create"]。選んだユニットのコピーが同じコスト・レベルで自分の手札に生成されるだけで、元のユニットは動かない。search（デッキから手札に加える）や、相手のカードを奪う効果と混同しない。対象を選ぶ場合の side は選ぶ対象の陣営。
- **BPの倍・半減・入れ替え**は bpMode で区別し、effects には増えるなら bpUp、減るなら bpDown を入れる（入れ替えは両方）。
- **代償**（「〜する。そうした場合、〜」）は条件ではない。chained: true とし、代償側の効果（自分の CP を減らす、手札を捨てる、自分のユニットを破壊する等）を negative に入れる。conditional は状態の条件（「〜がいる場合」「〜以上ある場合」）だけに使う。
- 「戦闘によって（相手のユニットを）破壊した時」は battleWin。「戦闘によって破壊された時」は break。
- 量が［〜×N］［破壊したユニットのBP］のように盤面で決まる場合、scaling にその元を入れ、amount には ×N の N（1000 単位の BP ならその値）を入れる。

## 出力形式

1行に1カードの JSON（JSON Lines）。キーの順番は自由。

```json
{"id":"1-0-001","abilities":[{"timings":["drive"],"subject":"self","turn":"none","subjectFiltered":false,"effects":["destroy"],"negative":[],"side":"opp","selection":"choose","count":1,"upTo":false,"amount":0,"temporary":false,"conditional":false,"chained":false,"purpleGauge":0,"options":0,"targetFiltered":false,"oncePerTurn":false,"keywords":[],"zone":"field","abilityClass":"none","inherent":false,"uses":0,"scaling":"none","targetIsTrigger":false,"bpMode":"none"}]}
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
| search | デッキから・ランダムでカードを手札に加える（作成は含まない） |
| create | カードを作成する（コピーを手札に生成する） |
| recycle | 捨札から手札に加える |
| discardOpp | 対戦相手の手札を捨てさせる・破壊する |
| discardSelf | あなたが手札を捨てる |
| cpUp / cpDown | CP を増やす／減らす |
| purple | 紫ゲージを増減する |
| actionConsume / actionRecover | 行動権を消費する／回復する |
| summon | 【特殊召喚】する・フィールドに出す・【複製】する |
| deathCounter | デスカウンターを与える |
| deckReturn | デッキに戻す |
| costUp / costDown | コストを増やす／減らす |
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
| conditional | 真偽 | 「〜がいる場合」「〜ならば」「〜の時（状態）」など盤面の状態による条件付き（「そうした場合」は含まない） |
| chained | 真偽 | 「そうした場合」で、前の効果（代償）を実行できたときだけ発生する効果がある |
| purpleGauge | 数値 | ［▲3］［▼2］の数字。なければ 0 |
| options | 数値 | 「以下の効果から1つを選び」の選択肢の数。なければ 0 |
| targetFiltered | 真偽 | 対象がレベル・コスト・BP・行動済などで限定されている |
| oncePerTurn | 真偽 | 「1ターンに1度」 |
| keywords | 文字列の配列 | 能力に出てくるキーワード名（【】を外す。例: "加護", "スピードムーブ"） |
| negative | 効果の種類の配列 | effects のうち、**カードの持ち主にとって不利**なもの（代償として自分の CP を減らす・手札を捨てる・自分のユニットを破壊する、相手のユニットの BP を上げる、ウィルスが自分側に与える妨害など）。effects の部分集合。なければ [] |
| zone | 文字列 | 能力が働く場所。field（ユニットが場にいる間）/ trigger（インターセプト・トリガーカードがトリガーゾーンにある間。type が intercept・trigger のカード）/ hand（「手札にあるこのカード」）/ trash（「捨札にあるこのカード」） |
| abilityClass | 文字列 | 見出しの先頭の語によるメカニクス。none / boot（起動）/ miracle（奇跡）/ reinforce（援軍）/ generate（ジェネレイト）/ force（フォース）/ element（エレメント）/ oppChoice（選告。対戦相手が選ぶ）/ rebirth（武身転生） |
| inherent | 真偽 | ウィルス本体のキーワードのように、場にいる限り常に持つ性質。付与ではない |
| uses | 数値 | 「N回使用すると捨札にいく」の N。なければ 0 |
| scaling | 文字列 | 量が何に比例するか。none / life（ライフ・受けているライフダメージ）/ round（ラウンド数）/ purple（紫ゲージ）/ unitCount（ユニットの数）/ handCount（手札の枚数）/ trashCount（捨札の数）/ deckCount（デッキ枚数）/ cost（ユニットのコスト）/ bp（ユニットの BP）/ other |
| targetIsTrigger | 真偽 | 効果の対象が、誘発のきっかけになったユニットそのもの（「フィールドに出たユニットに」「アタックしたユニットの」「そのユニット」「それの」が誘発句の主語を指す） |
| bpMode | 文字列 | BP の変え方。none（BP を変えない）/ add（+N・-N）/ multiply（2倍・3倍）/ halve（1／2）/ swap（入れ替え）/ set（〜にする） |
