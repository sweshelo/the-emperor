# カード効果コードの静的解析結果

## 概要

| 項目 | 枚数 |
| --- | --- |
| カタログ全体 | 1724 |
| テキストあり（ジョーカー除く） | 1673 |
| 効果実装ファイルあり | 947 |
| うち Effect 系の呼び出しを抽出できたもの | 937 |
| **テキストはあるが実装なし（シミュレータ上はバニラ扱い）** | 726 |
| 条件分岐が多い（if/三項が4つ以上）実装 | 151 |

実装なしの内訳: intercept 391 / unit 266 / trigger 50 / advanced_unit 19

## 発動タイミング（ハンドラ名、カード数）

| ハンドラ | 枚数 |
| --- | --- |
| onDriveSelf | 461 |
| onDrive | 234 |
| onTurnStart | 129 |
| onTurnEnd | 101 |
| onBreakSelf | 87 |
| onAttackSelf | 80 |
| fieldEffect | 79 |
| onAttack | 53 |
| onOverclockSelf | 52 |
| onPlayerAttack | 46 |
| onBreak | 41 |
| onPlayerAttackSelf | 38 |
| onBootSelf | 35 |
| onBattle | 30 |
| onClockupSelf | 23 |
| onBattleSelf | 20 |
| onIntercept | 14 |
| handEffect | 13 |
| onBlockSelf | 11 |
| onWin | 9 |

## 効果の種類（カード数）

| 効果 | 枚数 |
| --- | --- |
| Effect.keyword | 267 |
| Effect.break | 215 |
| Effect.modifyBP | 183 |
| EffectTemplate.reinforcements | 136 |
| Effect.damage | 119 |
| Effect.move | 115 |
| EffectTemplate.draw | 87 |
| Effect.activate | 81 |
| Effect.clock | 75 |
| Effect.modifyCP | 70 |
| Effect.summon | 69 |
| Effect.delete | 67 |
| Effect.speedMove | 66 |
| Effect.modifyPurple | 63 |
| Effect.modifyLife | 54 |
| Effect.bounce | 53 |
| Effect.clone | 23 |
| Effect.modifyCost | 23 |
| EffectTemplate.reincarnate | 18 |
| Effect.make | 16 |
| EffectTemplate.virusInject | 15 |
| Effect.death | 13 |
| Effect.dynamicBP | 12 |
| Effect.removeKeyword | 11 |
| Effect.dynamicCost | 10 |

## 対象の選び方（カード数）

| ヘルパー | 枚数 |
| --- | --- |
| EffectHelper.pickUnit | 276 |
| EffectHelper.isUnitSelectable | 272 |
| EffectHelper.random | 244 |
| EffectHelper.selectCard | 76 |
| EffectHelper.choice | 52 |
| EffectHelper.combine | 42 |
| EffectHelper.repeat | 17 |
| EffectHelper.isVirusInjectable | 15 |
| EffectHelper.shuffle | 12 |
| EffectHelper.isBreakByEffect | 12 |

## 付与・除去されるキーワード（カード数）

| キーワード | 枚数 |
| --- | --- |
| 加護 | 44 |
| 貫通 | 34 |
| 沈黙 | 30 |
| 不屈 | 30 |
| 秩序の盾 | 28 |
| 呪縛 | 25 |
| 固着 | 23 |
| 次元干渉 | 19 |
| 破壊効果耐性 | 14 |
| 防御禁止 | 13 |
| 無我の境地 | 12 |
| 消滅効果耐性 | 12 |

## 対象の陣営（カード数）

| 陣営 | 枚数 |
| --- | --- |
| opponents | 110 |
| owns | 31 |
| all | 4 |

## 抽出例

**雪解刀のヤヨイ**（2-2-017, unit）

> ■霜雪の抜刀
> このユニットがフィールドに出た時、対戦相手のユニットを1体選ぶ。それのレベルを3にする。
> ■雪解けの一閃
> このユニットがオーバークロックした時、対戦相手は自分の手札を公開する。あなたはその中からカードを1枚選び、それを破壊する。

  - `onDriveSelf`: EffectHelper.isUnitSelectable[opponents], EffectHelper.pickUnit[opponents], Effect.clock(2)
  - `onOverclockSelf`: EffectHelper.selectCard, Effect.break

**＜ウィルス・縛＞**（＜ウィルス・縛＞, virus）

> ＜ウィルスユニット＞
> （進化、撤退する事ができず、フィールド以外で存在することができない）
> 【攻撃禁止】【防御禁止】
> ■＜ウィルス・縛＞
> 対戦相手のユニットがアタックするたび、このユニット以外のあなたのユニットからランダムで1体に【呪縛】を与える。

  - `onAttack`: EffectHelper.random(1), Effect.keyword「呪縛」

**大いなる世界**（1-2-098, intercept）

> ■大いなる世界
> ユニットがフィールドに出た時、お互いのプレイヤーのCPを-12する。

  - `checkDrive`（条件）: （呼び出しなし）
  - `onDrive`: Effect.modifyCP(-12), Effect.modifyCP(-12)

**シビュラの書**（1-4-067, intercept）

> ■シビュラの書
> （このインターセプトは5回使用すると捨札にいく）
> 対戦相手のターン終了時、あなたはカードを1枚引く。

  - `checkTurnEnd`（条件）: （呼び出しなし）
  - `onTurnEnd`: EffectTemplate.draw

**ハムシューター**（2-0-213, unit）

> ■抗体促進弾
> このユニットがオーバークロックした時、あなたの全てのユニットに【固着】と【秩序の盾】を与える。
> あなたのターン開始時、ラウンド数が奇数の場合、あなたのデッキにある緑属性のインターセプトカードを1枚ランダムで手札に加える。

  - `onOverclockSelf`: Effect.keyword「固着」, Effect.keyword「秩序の盾」
  - `onTurnStart`: EffectTemplate.reinforcements

**パティ・シエル**（2-2-109, unit）

> ■起動・あま～いイチゴケーキ♪
> ユニットを1体選ぶ。それのレベルを-1する。（この効果は1ターンに1度発動できる）
> ■マジカル☆スウィート
> このユニットがフィールドに出た時、このユニット以外のあなたのユニットを1体選ぶ。それを手札に戻し、コストを-1する。

  - `onDriveSelf`: EffectHelper.isUnitSelectable, EffectHelper.pickUnit(1), Effect.bounce, Effect.modifyCost(-1)
  - `isBootable`（条件）: EffectHelper.isUnitSelectable[all]
  - `onBootSelf`: EffectHelper.pickUnit(1)[all], Effect.clock(-1)

