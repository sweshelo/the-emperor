# ml/ — ローカル機械学習による COJ AI プレイヤー（プロトタイプ）

LLM で手を決める従来の the-emperor とは別に、**the-fool のエンジンをそのままシミュレータとして使い、
自己対戦の強化学習（PPO）で方策・価値ネットワークを育てる**ためのプロトタイプです。

```
┌──────────── Python (ml/python) ────────────┐        ┌────────── Bun (ml/src) ──────────┐
│ train.py   PPO 学習ループ                   │ JSONL  │ worker.ts  自己対戦ワーカー       │
│ coj_ml/model.py   方策・価値ネット          │◀──────▶│ game.ts    1試合ドライバ          │
│ coj_ml/selfplay.py ワーカー多重化・軌跡収集 │ stdio  │ room.ts    ヘッドレス Room        │
│ coj_ml/ppo.py     GAE + PPO 更新           │        │ actions.ts 合法手列挙             │
│ analyze.py  勝率推移・悪手候補の解析        │        │ encode.ts  観測エンコード         │
└────────────────────────────────────────────┘        │ the-fool (submodule) の Core を直接実行 │
                                                      └──────────────────────────────────┘
```

## セットアップ

```sh
git submodule update --init --recursive
bun install
bun run ml:setup          # the-fool の依存と、仮想環境 ml/.venv に CPU 版 PyTorch を入れる
bun run ml:test           # ヘッドレス試合と、影 Core の一致テストが通るか確認
```

GPU は不要です（モデルが小さいので CPU で回ります）。PyTorch は CPU 版で十分です。
Python は仮想環境 `ml/.venv` を使います（Ubuntu 23.04 以降はシステムの pip に直接入れられないため）。
以下の `python3` は `ml/.venv/bin/python` に読み替えてください（`bun run ml:train` / `ml:analyze` は自動で使います）。

## 使い方

```sh
# エンジン単体のスループット計測（ランダム/グリーディ同士）
bun run ml:bench 200 16 greedy random      # [試合数] [同時試合数] [A] [B]

# 学習（ワーカー数 ≒ CPU コア数）
python3 ml/python/train.py --iters 100 --workers 4 --games 32 --opponent mix --out ml/runs/exp1

# 学習済みモデルの解析（勝率推移と悪手候補）
python3 ml/python/analyze.py --ckpt ml/runs/exp1/latest.pt --games 4 --opponent greedy
```

環境変数:

| 変数 | 意味 |
| --- | --- |
| `ML_DECKS` | デッキプールの JSON（`[{name, cards, jokers}]`）。未指定なら単色デッキを自動生成 |
| `ML_DECK_SEED` | 自動生成デッキのシード（既定 1） |
| `ML_SEED` | ワーカーの乱数シード（Python 側がワーカーごとに設定） |
| `ML_VERBOSE=1` | エンジンのログを抑制しない（デバッグ用） |

## 何が作られるか（コード）

| ファイル | 役割 |
| --- | --- |
| `src/env.ts` | the-fool への chdir、演出用 `setTimeout` の 0ms 化、console 抑制、`Math.random` のシード化。**エンジン本体は改変しない** |
| `src/room.ts` | `Room` を継承したヘッドレス Room。WebSocket の代わりにプロンプト・マリガン・決着を捕捉 |
| `src/actions.ts` | メインフェイズの合法手列挙（召喚・オーバーライド・トリガーセット・アタック・起動・撤退・ジョーカー・ターン終了） |
| `src/game.ts` | 1試合を最後まで進めるドライバ。メイン行動・効果の選択・ブロック・インターセプト・マリガンをすべて `Agent.decide()` へ |
| `src/encode.ts` | 手番側から見える情報だけを特徴量化（相手の手札・伏せトリガーは枚数のみ） |
| `src/agents.ts` | `RandomAgent` と `GreedyAgent`（評価用ベースライン） |
| `src/worker.ts` | Python と JSONL で通信する自己対戦ワーカー。複数試合の推論要求をまとめてバッチ送信 |
| `python/coj_ml/model.py` | 共有 Transformer エンコーダ＋文脈トークン＋ポインタ型候補スコア＋価値ヘッド |
| `python/coj_ml/ppo.py` | GAE による信用割当と PPO 更新 |
| `python/train.py` | 学習ループ・定期評価・チェックポイント保存 |
| `python/analyze.py` | V(s) の推移から悪手候補を抽出 |
| `python/coj_ml/checkpoint.py` | チェックポイントの読み込みと語彙の固定 |
| `src/live/shadow.ts` | 対戦サーバの Sync から Core を復元する影 Core（対戦用。学習と同じ観測・合法手を使う） |

## 何が出力（学習）されるか

`--out` に指定したディレクトリに出力されます。

| 出力 | 中身 |
| --- | --- |
| `latest.pt` / `ckpt_XXXX.pt` | 学習済みネットワークの重み。中身は次の2つの関数 |
| └ 方策 π(a\|s) | 任意の意思決定点で、候補ごとの選択確率。メイン行動・効果対象・ブロック・インターセプト・マリガンを1つのモデルで扱う |
| └ 価値 V(s) | 手番側から見たその局面の勝率（-1〜+1）。悪手検出や勝率推移グラフに使える |
| └ カード埋め込み | `card_emb`。学習が進むと、似た役割のカードが近いベクトルになる |
| `metrics.jsonl` | イテレーションごとの損失・エントロピー・自己対戦統計と、ランダム/グリーディ相手の勝率 |
| `config.json` | 学習設定・入力次元・語彙・使用デッキ |
| `vocab.json` | 語彙（カードIDの並び。`card_emb` の行と対応）。チェックポイントにも同じものが入る |

## 実デッキからのデッキプール作成

本番 Supabase の `decks` と `get_card_usage_ranking()` から、学習用デッキプールを作ります。

- 実ユーザーのデッキ：40枚・カタログに存在するものを重複排除して採用（ユーザーID・デッキ名は捨てる）
- 合成デッキ：使用数で重み付けして軸ユニットを選び、**色（属性）・種族・カード種別が近いカード**を使用数×親和度で重み付けしたランダムで選び、**各3枚ずつ**（13種×3＋1枚）で40枚にする。ジョーカーは実デッキでの採用数で重み付け

```sh
SUPABASE_DB_URL=postgres://... bun run ml/src/import-decks.ts --out ml/data/pool.json --synth 300
ML_DECKS=ml/data/pool.json python3 ml/python/train.py ...
```

クラウドで長時間回す手順は [cloud/README.md](cloud/README.md) を参照してください。

## 語彙（カードID ↔ 埋め込み）の固定

`card_emb` の行はカードIDの並び（語彙）と対応します。語彙はカタログから作るため、
カタログにカードが追加・削除されると並びが変わり、学習済みモデルが別のカードを見てしまいます。
そのため語彙をチェックポイントに保存し、学習の再開・解析・対戦では保存した語彙を使います
（ワーカーには環境変数 `ML_VOCAB` で渡します）。語彙にない新しいカードは「不明なカード」として扱われます
（コスト・BP・色などの特徴量は使われます）。語彙が保存されていない古いチェックポイントでは、現在のカタログから作った語彙を使い、
入力次元が合わない場合は起動を止めます。

## 影 Core（対戦サーバとの接続用）

対戦サーバから届く Sync（盤面の JSON）を、the-fool の `StateLoader` で Core に復元し、
学習と同じ `ObservationBuilder` / `enumerateMainActions` で観測と合法手を作ります（`src/live/shadow.ts`）。
JSON 専用のエンコーダを別に書かないことで、学習時と対戦時の観測のずれを防ぎます。

- `tests/shadow.test.ts` が、学習用の試合の各意思決定点で「エンジンの Core から作った観測」と
  「サーバと同じ形式の Sync から復元した Core で作った観測・合法手」が一致することを確かめます
  （`PARITY_GAMES=40 bun test ml/tests/shadow.test.ts` で試合数を増やせます）
- デバッグ用の公開設定（`rule.debug.reveal`）で相手の手札などが見えていても、学習時と同じく伏せます
- Sync に含まれない履歴（このゲームで起動・ジョーカーを使ったか）は呼び出し側から渡します

## 意思決定点の扱い

すべての入力要求を「文脈 + 候補リスト」に正規化しています。

| 文脈 | 発生源 | 候補 |
| --- | --- | --- |
| `main` | 手番プレイヤーのメインフェイズ | 合法手（`actions.ts`、進化は同色・ウィルス以外・進化禁止なしの進化元ごと） |
| `unit` / `card` / `option` | `System.prompt`（効果の対象選択など） | 選択肢（＋キャンセル可能ならパス）。複数枚選択は1枚ずつ自己回帰的に選ぶ |
| `block` | 相手のアタック | ブロック可能ユニット＋ブロックしない |
| `intercept` | スタック解決中の非ターンプレイヤー | 発動可能なインターセプト＋発動しない |
| `mulligan` | ゲーム開始時 | 確定 / 引き直し（最大2回） |

候補が1つしかない決定はモデルに問い合わせずに即決します。

## 参考結果（2コア・GPUなしのクラウド環境）

`--iters 30 --workers 2 --games 32 --opponent mix` で約16分・約1,900試合学習した時点の評価（貪欲選択、各50試合）:

| イテレーション | vs Random | vs Greedy |
| --- | --- | --- |
| 学習前 | 0.26 | 0.00 |
| 5 | 0.58 | 0.00 |
| 10 | 0.88 | 0.18 |
| 15 | 1.00 | 0.48 |
| 30 | 1.00 | 0.64 |

`analyze.py` の「悪手候補」はモデル自身の V(s) の差分なので、`turnEnd` の直後の低下には相手ターンの展開も含まれます。
厳密に評価するには、分岐局面からのロールアウト比較（反実仮想評価）が必要です。

## 既知の制約（プロトタイプ）

- **デッキ**：既定は自動生成の単色デッキ（20種×2枚）です。実ユーザーのデッキと使用ランキングから作る場合は `src/import-decks.ts`（下記）を使います。
- **再現性**：`Math.random` はワーカー単位でシードしていますが、1プロセスで複数試合を並行して回すため、試合単位の完全な再生はできません。試合ごとの RNG はエンジン側の対応が必要です。
- **探索なし**：リーサル探索や局面の分岐（`StateLoader` を使った反実仮想ロールアウト）はまだ入っていません。
- **速度**：1スレッドで 5〜15 試合/秒程度（デッキと強さに依存）。ワーカーを増やすとほぼ線形に伸びます。
