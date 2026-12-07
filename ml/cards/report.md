# カード効果コードの静的解析結果

## 概要

| 項目 | 枚数 |
| --- | --- |
| カタログ全体 | 1724 |
| テキストあり（ジョーカー除く） | 1673 |
| 効果実装ファイルあり | 947 |
| うち Effect 系の呼び出しを抽出できたもの | 887 |
| **テキストはあるが実装なし（シミュレータ上はバニラ扱い）** | 726 |
| 条件分岐が多い（if/三項が4つ以上）実装 | 147 |

実装なしの内訳: intercept 391 / unit 266 / trigger 50 / advanced_unit 19

## 発動タイミング（ハンドラ名、カード数）

| ハンドラ | 枚数 |
| --- | --- |
| onDriveSelf | 432 |
| onDrive | 219 |
| onTurnStart | 127 |
| onTurnEnd | 98 |
| onBreakSelf | 79 |
| onAttackSelf | 76 |
| fieldEffect | 72 |
| onAttack | 50 |
| onOverclockSelf | 48 |
| onPlayerAttack | 44 |
| onBreak | 39 |
| onPlayerAttackSelf | 35 |
| onBootSelf | 34 |
| onBattle | 29 |
| onClockupSelf | 23 |
| onBattleSelf | 18 |
| onIntercept | 14 |
| handEffect | 13 |
| onBlockSelf | 11 |
| onWin | 7 |

## 効果の種類（カード数）

| 効果 | 枚数 |
| --- | --- |
| Effect.keyword | 254 |
| Effect.break | 203 |
| Effect.modifyBP | 177 |
| Effect.damage | 114 |
| EffectTemplate.reinforcements | 113 |
| Effect.move | 113 |
| EffectTemplate.draw | 84 |
| Effect.clock | 75 |
| Effect.activate | 74 |
| Effect.summon | 69 |
| Effect.delete | 65 |
| Effect.modifyCP | 64 |
| Effect.modifyPurple | 61 |
| Effect.speedMove | 60 |
| Effect.modifyLife | 53 |
| Effect.bounce | 51 |
| Effect.clone | 22 |
| Effect.modifyCost | 22 |
| EffectTemplate.reincarnate | 17 |
| EffectTemplate.virusInject | 15 |
| Effect.make | 15 |
| Effect.death | 13 |
| Effect.dynamicBP | 12 |
| Effect.removeKeyword | 11 |
| Effect.dynamicCost | 10 |

## 対象の選び方（カード数）

| ヘルパー | 枚数 |
| --- | --- |
| EffectHelper.pickUnit | 266 |
| EffectHelper.isUnitSelectable | 262 |
| EffectHelper.random | 235 |
| EffectHelper.selectCard | 73 |
| EffectHelper.choice | 49 |
| EffectHelper.combine | 39 |
| EffectHelper.repeat | 17 |
| EffectHelper.isVirusInjectable | 15 |
| EffectHelper.isBreakByEffect | 12 |
| EffectHelper.exceptSelf | 11 |

## 付与・除去されるキーワード（カード数）

| キーワード | 枚数 |
| --- | --- |
| 加護 | 42 |
| 貫通 | 33 |
| 沈黙 | 28 |
| 不屈 | 27 |
| 秩序の盾 | 26 |
| 呪縛 | 22 |
| 固着 | 22 |
| 次元干渉 | 19 |
| 破壊効果耐性 | 13 |
| 防御禁止 | 13 |
| 無我の境地 | 11 |
| 消滅効果耐性 | 11 |

## 対象の陣営（カード数）

| 陣営 | 枚数 |
| --- | --- |
| opponents | 104 |
| owns | 28 |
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

