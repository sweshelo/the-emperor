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

GPU は必須ではありませんが、あれば PPO 更新が大幅に速くなります（RTX 3060 で 1.2 万サンプルの更新が CPU 約 70 秒 → 約 5 秒）。
CUDA 版の PyTorch は別の venv に入れるのが安全です（学習中に既存の torch を入れ替えると壊れます）:

```sh
python -m venv ml/.venv-cuda
ml/.venv-cuda/Scripts/python -m pip install numpy torch --index-url https://download.pytorch.org/whl/cu130   # Linux は ml/.venv-cuda/bin/python
```

`train.py` は `--device auto`（既定）で CUDA があれば学習に使います。自己対戦中の推論は 1 回あたりの局面数が少ないため
`--infer-device cpu`（既定）にしています。GPU で保存したチェックポイントも CPU 版の torch で読めます。

`bun run ml:setup` は仮想環境 `ml/.venv` に CPU 版 PyTorch を入れます（Ubuntu 23.04 以降はシステムの pip に直接入れられないため）。
以下の `python3` は `ml/.venv/bin/python`（Windows は `ml/.venv-cuda/Scripts/python` など）に読み替えてください。

協力者の PC（Windows + Docker Desktop）で学習を回し、その PC で学習中のモデルと対戦する仕組みは [docker/README.md](docker/README.md)。

人との対戦（手元のサーバを公開）から人の手（BC）と AI の勝ち筋（PPO）を学び、チャット欄の 👍/👎・コメントで悪手を除く・Claude に分析させる仕組みは [docs/live-learning.md](docs/live-learning.md)。

## よく使うコマンド（ml/scripts/）

下のスクリプトは仮想環境の Python（`ml/.venv-cuda` があればそちら、無ければ `ml/.venv`）を自動で使います。
設定は環境変数で変えられ、それ以外の引数はそのまま Python 側に渡します（詳しくは各スクリプトの冒頭）。

| スクリプト | 内容 |
| --- | --- |
| `ml/scripts/setup.sh [--cuda]` | 依存・仮想環境・カードの特徴表とテキスト埋め込みを用意する。`--cuda` で GPU 版 PyTorch を `ml/.venv-cuda` に入れる |
| `ml/scripts/bc.sh` | 模倣学習（出力 `ml/runs/bc`。続きがあれば再開） |
| `ml/scripts/train.sh` | PPO（出力 `ml/runs/ppo`。初回は `ml/runs/bc/latest.pt` から、以後は続きから） |
| `ml/scripts/eval.sh [ckpt]` | 規定のデッキでルーチンと戦わせた対戦表 |
| `ml/scripts/server.sh` | 対戦サーバ（the-fool）を `PORT=5000` で起動する |
| `ml/scripts/play.sh [model\|routine\|routine-green\|routine-hitomi\|routine-blue] [ルームID]` | ルームに AI を参加させる（ID 省略でルームを作って待つ）。`DECK=green` でモデルのデッキ |

```sh
ml/scripts/setup.sh --cuda
HOURS=3 ml/scripts/bc.sh
HOURS=12 ml/scripts/train.sh          # 追加の引数は train.py へ（例: --lr 1e-4）
ml/scripts/eval.sh
ml/scripts/server.sh                  # 別のターミナルで
ml/scripts/play.sh model <ルームID>    # ブラウザで作ったルームにモデルを参加させる
```

Windows（PowerShell）では同じ名前の `.ps1` を使います（`setup.ps1 -Cuda`, `bc.ps1`, `train.ps1`, `eval.ps1`, `server.ps1`, `play.ps1`）。
設定は `-Hours 12` のような引数（同名の環境変数も可）で、`--lr 1e-4` のような `--` で始まる引数は Python 側に渡します。
各スクリプトの説明は `Get-Help .\ml\scripts\train.ps1 -Detailed` で読めます。
初めてスクリプトを実行するときは、実行ポリシーの変更が要ることがあります（`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`）。

```powershell
.\ml\scripts\setup.ps1 -Cuda
.\ml\scripts\bc.ps1 -Hours 3
.\ml\scripts\train.ps1 -Hours 12 --lr 1e-4
.\ml\scripts\eval.ps1
.\ml\scripts\server.ps1                  # 別のウィンドウで
.\ml\scripts\play.ps1 model <ルームID> -Deck green
```

## 使い方

```sh
# エンジン単体のスループット計測（ランダム/グリーディ同士）
bun run ml:bench 200 16 greedy random      # [試合数] [同時試合数] [A] [B]

# 学習（ワーカー数 ≒ CPU コア数）
python3 ml/python/train.py --iters 100 --workers 4 --games 32 --opponent mix --out ml/runs/exp1

# ルーチン（規定の赤単を規定の回し方で使う、greedy より強い相手）を混ぜる
python3 ml/python/train.py --opponent mix --mix self,self,greedy,routine --out ml/runs/exp2
# 規定の緑単（神風テトラかぐや）のルーチンは routine-green
python3 ml/python/train.py --opponent mix --mix self,self,greedy,routine,routine-green --out ml/runs/exp3
# 定期評価の相手は --eval-opponents（既定 random,greedy,routine。routine / routine-green の評価は性格を固定）
# 「相手:デッキ」でモデルのデッキを指定できる（routine:red は赤単どうしのミラー）

# モデルのデッキを規定のデッキ（src/named-decks.ts）に絞る。自己対戦では両方の席に使う
python3 ml/python/train.py --model-decks red,green --opponent mix --mix self,self,routine,routine-green \
  --eval-opponents greedy,routine:red,routine-green:green --out ml/runs/exp4

# 模倣学習: ルーチン同士の試合を手本に学習し、train.py と同じ形式のチェックポイントを作る
python3 ml/python/bc.py --rounds 40 --workers 12 --games 8 --out ml/runs/bc-rg
# 続けて PPO（幅・層数はチェックポイントから読む。--lr と --entropy-coef（既定 0.01）は再開時にも反映される）
python3 ml/python/train.py --resume ml/runs/bc-rg/latest.pt --model-decks red,green --out ml/runs/ppo-rg ...
# 汎用ルーチンの手本も混ぜる（`ルーチン@デッキ`。規定のデッキに近いものを外して split-decks.ts で手本用・評価用に分けたプール。docs/generic-routine.md）
ML_DECKS=decks-2-holdout python3 ml/python/bc.py --pilots routine-generic@decks-2-train,routine,routine-green,routine-hitomi,routine-blue \
  --eval-opponents routine:red,routine-green:green,routine-hitomi:hitomi,routine-blue:blue,greedy,routine-generic@decks-2-holdout --out ml/runs/bc-generic-v2
# 学習デッキを規定の 4 つから広げる（--model-decks / --pilots / --matchups 共通のデッキの指定）
#   - 規定のデッキ（red など）、pool（ML_DECKS）、台帳のセットか ml/data/<名前>.json のプール（試合ごとに抽選）、<プール>/<デッキ名>
#   - 末尾の *N で重み（例 decks-2-train*4 は、規定のデッキ 1 つの 4 倍の頻度でプールから引く）
#   - 相手のデッキを mirror にすると、その試合のモデルと同じデッキ（例 routine-generic@mirror。fixed-eval.ts は decks-2-holdout:mirror）
ML_DECKS=decks-2-holdout python3 ml/python/bc.py --pilots routine-generic@decks-2-train*4,routine-generic@mirror*2,routine,routine-green,routine-hitomi,routine-blue \
  --eval-opponents routine:red,routine-green:green,routine-hitomi:hitomi,routine-blue:blue,routine-generic@mirror:decks-2-holdout --out ml/runs/bc-multi
ML_DECKS=decks-2-holdout python3 ml/python/train.py --resume ml/runs/bc-multi/latest.pt --out ml/runs/ppo-multi \
  --model-decks red,green,hitomi,blue,decks-2-train*4 --opponent mix \
  --mix self,routine-generic@mirror,routine,routine-green,routine-hitomi,routine-blue,routine-generic@mirror \
  --eval-opponents routine:red,routine-green:green,routine-hitomi:hitomi,routine-blue:blue,routine-generic@mirror:decks-2-holdout
# bc.py・train.py は 10 ラウンド/反復ごとに Bun のワーカーを作り直す（長く動かすと遅くなるため。--respawn-every 0 で無効）

# 規定のデッキでルーチンと戦わせた対戦表（ミラーのマスが腕前の比較。目標 50%）
python3 ml/python/eval_suite.py --ckpt ml/runs/ppo-rg/latest.pt --games 50 --workers 4

# ワーカー数・推論デバイス・PyTorch スレッド数の比較（学習を止めて CPU が空いている状態で）
python3 ml/python/bench.py --workers 4,8,12 --infer-device cpu,cuda --torch-threads 0,2,4 --ckpt ml/runs/exp1/latest.pt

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
| `src/routine.ts` | `RoutineAgent`：規定のデッキ（赤単ラー）を規定のルーチンで回すルール型の相手。回し方は [docs/red-mono-routine.md](docs/red-mono-routine.md) |
| `src/routine-green.ts` | `GreenRoutineAgent`：規定のデッキ（緑単・神風テトラかぐや）を規定のルーチンで回すルール型の相手。回し方は [docs/green-mono-routine.md](docs/green-mono-routine.md) |
| `src/routine-hitomi.ts` | `HitomiRoutineAgent`：規定のデッキ（ヒトミデメテル・赤緑のアグロ）を規定のルーチンで回すルール型の相手。回し方は [docs/hitomi-demeter-routine.md](docs/hitomi-demeter-routine.md) |
| `src/routine-blue.ts` | `BlueRoutineAgent`：規定のデッキ（青単・テトラ海洋）を規定のルーチンで回すルール型の相手。回し方は [docs/blue-mono-routine.md](docs/blue-mono-routine.md) |
| `src/routine-generic.ts` / `src/card-roles.ts` | `GenericRoutineAgent`：どのデッキでも回す汎用ルーチン（模倣学習の手本の出発点）。カードの役割はカードテキストの構造化効果から読む。説明は [docs/generic-routine.md](docs/generic-routine.md) |
| `src/routine-common.ts` | ルーチンのデッキに依らない部分（ブロック・アタック・リーサルの判断、ユニットを出す前のトリガーのセットと手札の空き、ダメージが通らない相手・ウィルスを対象にしない）。赤単・緑単・ヒトミデメテルから使う。説明は [docs/routine-common.md](docs/routine-common.md) |
| `src/routine-bench.ts` | ルーチンと greedy を、デッキを固定したまま席を入れ替えて対戦させ、勝率を測る |
| `src/worker.ts` | Python と JSONL で通信する自己対戦ワーカー。複数試合の推論要求をまとめてバッチ送信。`demo` コマンドでルーチン同士の手本を返す |
| `src/named-decks.ts` | 名前で指定できる規定のデッキと、それを回すルーチンの対応。**新しい色のルーチンはここに足す**（デッキの中身は台帳 `decks/named.jsonl`）。パイロットは `ルーチン名[-strict][@デッキ]` で指定でき（`routine-generic@decks-2` など）、デッキは規定のデッキ・`pool`・台帳のセット・`ml/data/<名前>.json` のプール |
| `src/demo.ts` | `RecordingAgent`：ルーチンの判断を、モデルと同じ観測・候補の並びで記録する（モデルにない discard は除く） |
| `python/bc.py` | 模倣学習。ルーチン同士の手本を集めながら方策・価値・補助課題を学習する |
| `python/eval_suite.py` / `python/coj_ml/evalsuite.py` | 規定のデッキでルーチンと戦わせた対戦表（勝率と 95% 信頼区間） |
| `python/coj_ml/model.py` | 共有 Transformer エンコーダ＋文脈トークン＋ポインタ型候補スコア＋価値ヘッド |
| `python/coj_ml/ppo.py` | GAE による信用割当と PPO 更新 |
| `python/train.py` | 学習ループ・定期評価・チェックポイント保存 |
| `python/analyze.py` | V(s) の推移から悪手候補を抽出 |
| `python/coj_ml/checkpoint.py` | チェックポイントの読み込みと語彙の固定 |
| `src/live/shadow.ts` | 対戦サーバの Sync から Core を復元する影 Core（対戦用。学習と同じ観測・合法手を使う） |
| `src/live/tracker.ts` | Sync をまたいで判明情報・履歴を積み上げる記録係（対戦用） |
| `src/live/player.ts` / `main.ts` | 対戦サーバに 1 プレイヤーとして接続し、メッセージに応じて判断・行動を送る |
| `python/play_live.py` | チェックポイントを読み込み、`main.ts` を起動して推論を返す（対戦の入口） |
| `src/live-dataset.ts` / `python/coj_ml/livedata.py` | 実戦の記録（対戦サーバの `MATCH_RECORD_DIR`・ランクマッチ）を各プレイヤーの視点で再現し、人の手を BC の手本、AI の手を PPO の軌跡にする。チャット欄の 👎 が多い手は除外・罰（[docs/live-learning.md](docs/live-learning.md)） |
| `src/review-report.ts` | チャット欄の 👍/👎・コメントを、盤面つきの Markdown にまとめる（Claude に読ませてルーチンを直す） |
| `src/live/prompt-trail.ts` | 選択要求の文脈（効果元・アタッカー）の組み立て。対戦用の AI と実戦の記録の変換で共有 |
| `src/sandbox.ts` | 盤面のスナップショットと、別の Core での再生（選択肢を全部試して比べるための土台）。`tests/replay.test.ts` で再現性を確認 |
| `python/fit_potential.py` | 自己対戦の局面と勝敗から「有利さの式」（`src/potential.ts`）の係数をロジスティック回帰で当てはめる |
| `src/evaluator.ts` | 判断の候補（選択肢、メインの操作のどのカードで行うか）を再生して有利さの式で採点し、一番良いものを選ぶ評価器。相手のブロック・インターセプトは 1 段読む（`eval-bench.ts --prompt-only` / `--shallow` で狭められる） |
| `src/eval-bench.ts` / `python/eval_bench.py` | 両側に model / greedy / random と評価器の有無を選んで対戦させ、勝率を測る |
| `src/fixed-eval.ts` / `python/fixed_eval.py` | 固定評価。デッキの組とシードを固定し、席を入れ替えて勝率と悪手の率を測る。前のモデルとは同じ条件の対で比べる（[下記](#固定評価と悪手の物差し)） |
| `src/blunders.ts` | 悪手の判定（リーサルの見逃し・殴り忘れ・負ける見込みのアタックとブロックなど）。固定評価の物差しと安全網で共通 |
| `src/guard.ts` | `GuardAgent`（明らかな悪手を別の手に替える安全網）と `AuditAgent`（悪手を数える記録係） |
| `src/stats.ts` | 勝率の信頼区間（Wilson）と、同じ条件での対の比較（McNemar） |
| `src/stdio-model.ts` / `python/coj_ml/stdio_server.py` | Bun のスクリプトに、Python のモデルが標準入出力で推論を返す仕組み（対戦・評価で共通） |

### 有利さの式による差分報酬

`train.py --shaping β --potential ml/runs/potential/coef.json` で、判断ごとに β(φ(次の局面) − φ(今の局面)) を報酬に足します。
φ は有利さの式を価値ヘッドと同じ [-1, 1] の尺度にしたもので、終局は 0 とします。割引なしなので試合全体の和は定数になり、
最善の戦い方は変わりません（価値ヘッドが未熟なうちの手がかりになります）。`--shaping-decay N` で N イテレーションかけて
β を 0 まで下げます（開始点はチェックポイントに保存し、再開しても引き継ぎます）。
価値ヘッドは「勝率 − βφ」を学ぶので、β を入れている間は `play_live.py` などに出る評価値の意味が少し変わります。

```sh
python ml/python/eval_bench.py --ckpt ml/runs/real-decks/latest.pt --a model --a-eval --b greedy --games 40 --out bench.jsonl
```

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

## デッキの台帳

デッキの中身と付帯情報（説明・狙い・コンボ・DB の ID など）は、台帳に 1 行 1 デッキ（JSONL）でまとめています（`src/deck-registry.ts`）。

| ファイル | 中身 | git |
| --- | --- | --- |
| `decks/named.jsonl` | 規定のデッキ（red / green / hitomi / blue / chinju。セット `named`） | 管理する |
| `data/decks.jsonl` | それ以外（`decks-2`・`decks-2-train`・`decks-2-holdout`・`new-decks`・`decks-claude`・`archetypes`）。実ユーザーのデッキを含む | しない（`ml/data` は .gitignore） |
| `data/pool.json` | 自動生成を含む大きなプール（`import-decks.ts`。`ML_DECKS` で使う） | しない |

- 1 行の項目: `key`（一意、英数字）・`name`・`aliases`（別名）・`sets`（所属するセット）・`order`（セットの中の並び）・`routine`・`description` / `plan` / `keycards` / `combo`・`source`（移した元）・`meta`・`cards`・`jokers`
- デッキの指定（`--model-decks`・`--pilots`・`--matchups`・`ML_DECKS`・`--deck`）のプール名は、台帳のセット名（例 `routine-generic@decks-2-train`、`ML_DECKS=decks-2-holdout`）。`<セット>/<名前>` の名前は name・aliases・key のどれでもよい（`decks-2/赤単` は red）
- 前の `ml/data/<セット>.json` を指定しても、ファイルが無ければ同じ名前のセットを読む。前のファイルは `ml/data/archive/` に置いた
- セットを作り直す道具（`split-decks.ts`・`archetype-decks.ts`）は、`--out` にセット名を渡すと台帳を書き換える
- 同じ中身のデッキは 1 行にまとめた（赤単 = red「赤単ラー」、怒珍・new-decks の chinju = chinju「珍獣」）。プールから引いたデッキの名前は台帳の name になる

## 実デッキからのデッキプール作成

本番 Supabase の `decks` と `get_card_usage_ranking()` から、学習用デッキプールを作ります。

- 実ユーザーのデッキ：40枚・カタログに存在するものを重複排除して採用（ユーザーID・デッキ名は捨てる）
- 合成デッキ：使用数で重み付けして軸ユニットを選び、**色（属性）・種族・カード種別が近いカード**を使用数×親和度で重み付けしたランダムで選び、**各3枚ずつ**（13種×3＋1枚）で40枚にする。ジョーカーは実デッキでの採用数で重み付け

```sh
SUPABASE_DB_URL=postgres://... bun run ml/src/import-decks.ts --out ml/data/pool.json --synth 300
ML_DECKS=ml/data/pool.json python3 ml/python/train.py ...
```

デッキの名前で選びたい小さなプール（対戦相手の指定など）は、`--use-title` を付けると `title` をデッキ名にします。
重複した名前には「赤単 2」のように番号を付けます。効果が未実装のカードを含むデッキは除外されます。

```sh
bun run ml/src/import-decks.ts --from ml/data/decks-2.csv --out ml/data/decks-2.json --synth 0 --use-title
bun run ml/src/live/main.ts --deck decks-2 --deck-name 赤単 --policy greedy --room <ルームID>
```

クラウドで長時間回す手順は [cloud/README.md](cloud/README.md) を参照してください。

## 観測フォーマット（v2 / v3。v5 は「相手デッキの推定」）

`encode.ts` の `OBS_VERSION`。入力の形が変わるとチェックポイントの互換が無くなるため、
`train.py` / `analyze.py` は次元が一致しない場合に停止します（別の `--out` で学習し直すか、`--upgrade-obs` で引き継ぐ）。

| 追加 | 内容 | 狙い |
| --- | --- | --- |
| 効果元カード | `System.prompt` を出したスタックの処理中カード（ブロック選択ではアタッカー）をエンティティとして参照し、状態に混ぜる。起点イベント（drive / attack / turnStart …）も one-hot で渡す | 「破壊対象を選ぶ」のか「強化対象を選ぶ」のかを区別できるようにする |
| 自分のデッキ残り | 種類ごとに集約し、枚数を特徴量に（順番は含めない） | コンボパーツが残っているかを判断できるようにする |
| 双方の捨札 | 種類ごとに集約（公開情報） | 相手のデッキタイプ（ワンショット等）を推定できるようにする |
| **v3** 相手の判明済み手札 | `knowledge.ts` の記録係が、公開ゾーンに出たカードと、プロンプトで提示されたカード（手札公開効果など）をインスタンス単位で記録。手札に戻っても「判明済み」として渡す | 公開された情報を忘れないようにする |
| **v3** 相手が見せた全カード | 上記の記録を種類ごとに集約（`oppSeen`） | 相手のデッキ構成・伏せトリガーの中身を推定する材料 |
| **v3** 補助課題 | モデルに「相手の非公開カード（未判明の手札・伏せトリガー）」を予測させる出力を追加。正解はシミュレータが知っているので答え合わせできる。ログの `aux_r10` は上位10予測の再現率 | 伏せ情報の推定能力を、勝敗より直接的な信号で育てる |

補助課題の正解ラベル（`aux`）は `wantsAux` を宣言したエージェントにだけ、観測とは別のフィールドで渡ります。
判断の入力には含めません（含めると相手の手を覗き見する AI になる）。テストでこれを確認しています。

解決中のスタックは `the-fool` の `resolveStack` が pop してから解決するため `core.stack` に残りません。
エンジンを改変せずに文脈を取るため、`src/stack-tracker.ts` で `Stack.prototype.resolve` を包んで追跡しています。

## 相手デッキの推定（観測 v5・信念トークン）

相手の公開情報から主軸を推定し、それに応じた動き（ジョカが来そうなら盤面を 3 体以下に、オベロンが来そうなら BP3000 以下を残さない、など）を
**手書きのルールではなく学習で**身につけるための仕組みです。

| 追加 | 内容 |
| --- | --- |
| 観測 v5 | 紫ゲージ（両者）、消滅ゾーン（両者、種類ごとに集約）、相手のジョーカー。ジョーカーで公開されるのはキャラクターと要求ゲージ量だけなので、使われるまでは同じキャラ・ゲージ量の候補を全て `count = 1/候補数` で並べる（相手のジョーカーの使用は対戦サーバの Sync に含まれず対戦時に再現できないので、使われても判明扱いにしない） |
| 補助課題（残りカード全体） | 相手の「まだ正体を知らない残りカード全体」（手札・伏せ・山札）の構成を当てる。これが主軸の推定そのもの。ログの `deck_mass` は実際に残っているカードに置いた確率の合計（1 に近いほど当てている） |
| 信念トークン（`--belief`） | 上の予測確率でカードの表現（ID・効果構造・テキスト）を重み付け平均し、状態に足す。方策は「全体破壊のカードが残っていそう」をカードの効果として参照できる。予測は補助課題だけで学び、方策の勾配では動かさない |
| 主軸（`src/archetypes.ts`） | 学習には使わず、相手のプールの絞り込み（`<プール>#joka`）と評価の内訳だけに使う。ジョカ・オベロン・ヘブンズドラゴン・ライブオンステージ。`#<カードID>` でも指定できる |
| 行動の物差し（`src/threat-probe.ts`） | fixed-eval で、相手の主軸ごとに A の勝率と、ターン終了時の盤面（平均ユニット数・4 体以上の割合・BP3000 以下・Lv2 以上）を集計する。B がキーカードを実際に使えた回数（ユニットは場に出した回数、トリガー・インターセプトは発動した回数。効果の条件を満たしたかは見ない）も出すので、相手のデッキと回し方が脅威として機能しているかを確かめられる |

古いチェックポイント（v4。例 ppo-v8）は、そのまま対戦・評価・再開できます（チェックポイントの版を環境変数 `ML_OBS_VERSION` でワーカーに渡し、古い形の観測を作る。
v4 の観測がこの変更の前と同じであることは、12 試合の全観測のハッシュで確かめています）。
新しい形に引き継ぐときは `--upgrade-obs`（と `--belief`）を付けます。足した列（紫ゲージ・ゾーンの印など）と信念トークンの重みは 0 で始まります。
ただし新しく加わるカード（消滅ゾーン・相手のジョーカーの候補）はトークンとして Transformer に入るので、引き継いだ直後の判断も少しは変わりえます
（盤面・手札などの既存の情報の扱いは引き継がれます）。オプティマイザの状態は作り直します。

```sh
# 1. 条件（紫ゲージ・消滅など）まで組んだデッキを台帳に登録する。合成した場合は fixed-eval のキーカード使用回数で確かめる。
bun run ml/src/archetype-decks.ts --pool decks-2-train --min 8 --out archetypes   # 台帳のセット archetypes を書き換える
# 2. ppo-v8 を v5 + 信念トークンで引き継ぎ、主軸のデッキを混ぜた相手で PPO
python3 ml/python/train.py --resume ml/runs/ppo-v8/ckpt_0119.pt --upgrade-obs --belief --out ml/runs/ppo-v9 \
  --model-decks red,green,hitomi,blue,decks-2-train*4 --opponent mix \
  --mix self,routine-generic@mirror,routine-generic@archetypes,routine-generic@decks-2-train,self,routine-generic@archetypes,routine,routine-green
# 3. 主軸ごとの勝率と盤面の残し方を、引き継ぐ前後で比べる
python3 ml/python/fixed_eval.py --ckpt ml/runs/ppo-v9/latest.pt -- --a model --b routine-generic \
  --matchups decks-2-holdout:archetypes,decks-2-holdout:decks-2-holdout --seeds 100 --out runs/eval/v9-arch.jsonl
```

## 語彙（カードID ↔ 埋め込み）の固定

`card_emb` の行はカードIDの並び（語彙）と対応します。語彙はカタログから作るため、
カタログにカードが追加・削除されると並びが変わり、学習済みモデルが別のカードを見てしまいます。
そのため語彙をチェックポイントに保存し、学習の再開・解析・対戦では保存した語彙を使います
（ワーカーには環境変数 `ML_VOCAB` で渡します）。語彙にない新しいカードは「不明なカード」として扱われます
（コスト・BP・色などの特徴量は使われます）。語彙が保存されていない古いチェックポイントでは、現在のカタログから作った語彙を使い、
入力次元が合わない場合は起動を止めます（次元情報に語彙の指紋 `vocabHash` が入っているため、カードが増減していれば検出できます）。

## 固定評価と悪手の物差し

学習の良し悪しを、運の差に埋もれずに測るための評価です（`src/fixed-eval.ts`）。

- **試合条件を固定**: デッキの組（`--matchups red:red,green:green`。省略時は B のルーチンのデッキでミラー）× シード（`--seeds`）× 席 2 つ。
  1 試合ごとに乱数をシードし直すので、同じエージェントどうしなら同じ試合が再現されます
- **対の比較**: 2 つのモデルを同じ相手・同じ条件で測り、条件ごとの勝敗の対で比べます（`--summary 新.jsonl --vs 旧.jsonl`）。
  独立に 2 回測るより誤差がずっと小さくなります（greedy と greedy＋安全網の 300 試合で、差の 95% 信頼区間が ±1.2%）
- **悪手の率**: 両側の判断を `src/blunders.ts` で判定し、100 判断あたりの数と、種類ごとの 1 試合あたりの数を出します

| 悪手の種類 | 重さ | 内容 |
| --- | --- | --- |
| `missedLethal` | 悪手 | このターンのアタックで削り切れる見込みなのに、ターンを終えた |
| `exposedLethal` | 悪手 | リーサルでないのにアタックし、ブロッカーが減って相手の次のターンに負ける見込みになった |
| `fatalBlock` | 悪手 | ブロックの選び方で、このターンに負ける見込みになった（別の選び方なら助かった） |
| `idleAttacker` | 悪手／疑い | ブロックで止められず反撃の心配もないユニットを残してターンを終えた（相手に伏せトリガーがあれば疑い） |
| `withdraw` | 疑い | 撤退（悪手とは限らないので数えるだけ） |

判定は、相手は勝てるブロックだけをし、ライフが尽きる時だけ受け止めるという見積もり（`routine-common.ts` と同じ）で、伏せトリガー・インターセプト・効果は読みません。

```sh
# モデルを使わない組み合わせ（ルーチンの名前は named-decks.ts の ROUTINES。新しいルーチンを足せばそのまま相手に使える）
bun run ml/src/fixed-eval.ts --a greedy --b routine-green --seeds 50 --out runs/eval/greedy-green.jsonl
# モデル（安全網つき）を 4 つの規定のデッキのミラーで。--jobs でプロセスを並べる（試合条件は変わらない）
python ml/python/fixed_eval.py --ckpt ml/runs/bc/latest.pt --jobs 4 --out runs/eval/bc.jsonl \
    -- --a model+guard --b routine --matchups red:red --seeds 100
# 集計と、前のモデルとの対の比較
bun run ml/src/fixed-eval.ts --summary runs/eval/bc.jsonl --vs runs/eval/old.jsonl
```

エージェントは `model` / `greedy` / `random` / ルーチンの名前に、`+eval`（評価器）・`+guard`（安全網）を付けて指定します。
モデルの安全網あり・なしを同じ条件で測ると、安全網がどれだけ勝率を変えるか（`model+guard` と `model` の対の比較）と、
モデル自身の悪手の率（`model` の `blundersPer100`）が分かります。

## 対戦サーバで学習済みモデルと対戦する

学習途中のチェックポイントでも、the-fool のサーバ上で人と対戦させられます（学習を止める必要はありません）。

1. ブラウザ（the-magician）でルームを作り、ルーム ID を控える
2. モデルをそのルームに参加させる

```sh
ML_DECKS=ml/data/pool.json ml/.venv-cuda/Scripts/python ml/python/play_live.py   --ckpt ml/runs/real-decks/latest.pt --room <ルームID>
```

PowerShell では `$env:ML_DECKS="ml/data/pool.json"` を先に実行してください。

| 引数 | 内容 |
| --- | --- |
| `--server` | 接続先（既定 `ws://localhost:5000`。環境変数 `GAME_SERVER_URL` でも可） |
| `--room` | 参加するルーム ID。省略すると既定のルールでルームを作り、ID を表示して相手を待つ |
| `--deck` / `--deck-name` | デッキ一覧（既定は `ML_DECKS`、なければ自動生成の単色デッキ）と、その中から使うデッキ名（省略時はランダム） |
| `--think-ms` | 行動を送る前に待つ時間（既定 200ms。人が盤面を追いにくければ増やす） |
| `--sample` | 最善手ではなく方策の確率に従って選ぶ |
| `--guard` | 明らかな悪手（リーサルの見逃し・殴り忘れ・負ける見込みのアタックとブロック）を、モデルの次に確率の高い悪手でない手に替える |
| `--eval` | 評価器でメインの操作のどのカードで行うかを選び直す（`--potential`、既定 `ml/runs/potential/coef.json`）。効果の選択肢の場面は対象外 |

選んだ手・評価値（V(s)、-1〜+1 の勝率見込み）・上位候補の確率がターミナルに表示されます。
モデルを使わずに接続だけ試すときは `bun run ml/src/live/main.ts --room <ID> --policy greedy` です。

### ランクマッチ（本番のマッチング）に参加させる

`ml/scripts/ranked.ps1`（`ranked.sh`）は、モデルをマッチングのキューに入れ、成立した試合を行います。
`-Games 1` で 1 試合だけ、省略（0）で止めるまで（Ctrl+C）続けます。デッキは `-Deck`（既定 `red,hitomi,green`）を試合ごとに順に使います。
アカウントのユーザー ID（Supabase の UUID）が要ります。サーバはこの ID のプレイ可能回数を確かめ、1 試合ごとに 1 回消費します。
接続先の既定は `wss://the-fool.fly.dev/`（`RANKED_SERVER_URL` で変更）。AI ごとに、キューに入れない・接続が切れる・試合が始まらないといった失敗が 3 回続くと止まります。
`-Parallel N`（sh は `PARALLEL=N`）で同じアカウントの AI を N 体まで並行させます。サーバは同じアカウント同士でもマッチングさせ、
その部屋は始まらない（同じ ID の 2 人目が「再接続」扱いになる）ため、キューで待つ AI は常に 1 体だけにしています
（`main.ts` の `--queue-lock`。ロックは `ml/runs/live/ranked-<ID の先頭>.lock`）。試合が決まると次の AI がキューに入り、試合は並行で進みます。
万一始まらない部屋に入っても、`--start-timeout`（既定 120 秒）で抜けます。中身は `ml/src/ranked.ts`。

```powershell
.\ml\scripts\ranked.ps1 -Id <UUID> -Games 1            # 1 試合だけ（standard）
.\ml\scripts\ranked.ps1 -Id <UUID>                     # 止めるまで続ける
.\ml\scripts\ranked.ps1 -Id <UUID> -Parallel 3         # 3 体まで並行
.\ml\scripts\ranked.ps1 -Id <UUID> -Mode freedom -Deck green
```

試合ごとに、サーバとのやり取り（受け取った Sync などと、送った操作）をすべて `ml/data/ranked/<日時>-<モード>-s<枠>.jsonl` に記録します
（1 行目は試合の情報、最後の行は結果）。人間の手を学ぶための材料です。`main.ts` の `--matching <mode>` と `--record <file>` を使っています。

### ルーチン（赤単ラー）と対戦する

`--policy routine` で、規定の赤単を規定のルーチン（[docs/red-mono-routine.md](docs/red-mono-routine.md)）で回す相手が参加します。
`--deck` を省略すると規定の赤単を使います（`ML_DECKS` が設定されていると、そちらのデッキになるので注意）。
`--policy routine-noise` は、試合ごとに性格（調整値）を抽選します。

```sh
bun run ml/src/live/main.ts --policy routine --name ルーチン --room <ルームID>
```

`--policy routine-green`（`routine-green-noise`）で、規定の緑単（[docs/green-mono-routine.md](docs/green-mono-routine.md)）を回す相手になります。
`--policy routine-hitomi`（`routine-hitomi-noise`）で、規定のヒトミデメテル（[docs/hitomi-demeter-routine.md](docs/hitomi-demeter-routine.md)）を回す相手になります。
`--policy routine-blue`（`routine-blue-noise`）で、規定の青単・テトラ海洋（[docs/blue-mono-routine.md](docs/blue-mono-routine.md)）を回す相手になります。
サーバからは効果の起点イベントが届かないため、インターセプト（神風・一葉・トリトリ）は「自分のターンに出たユニットへの反応」とみなして判断します。

### 汎用ルーチンと対戦する（ルーチンの改善用）

`--policy routine-generic`（`routine-generic-noise`）で、汎用ルーチン（[docs/generic-routine.md](docs/generic-routine.md)）が参加します。
デッキは台帳のセット `decks-2` から抽選します（未実装カードを含むデッキは除く）。`--deck-name 赤単` で固定、`--deck <プール>` で別のプール、`--deck-name red` で規定のデッキ。
判断ごとに理由（どの段で選んだか）を `← ④ 展開の計画: 召喚 A → 召喚 B` のように表示し、ログを `ml/runs/live/<日時>-routine-generic.log` に保存します（`--log-file` で変更）。
おかしな手があったら、このログの該当行を添えて直す場所を探します。

```sh
bun run ml/src/live/main.ts --policy routine-generic --name 汎用                 # ルームを作って待つ（デッキは抽選）
bun run ml/src/live/main.ts --policy routine-generic --deck-name バアル --room <ルームID>
.\ml\scripts\play.ps1 routine-generic -Deck バアル                                  # PowerShell（sh は DECK=バアル ml/scripts/play.sh routine-generic）
```

`--room` を省略すると、ルームを作って ID を表示し、参加を待ちます。
サーバ（the-fool）を手元で動かす場合は、`PORT=5000 bun run src/index.ts` のようにポートを指定してください（指定しないと Bun の既定の 3000 番で起動します）。

対戦時の観測は学習時と同じものを目指していますが、サーバから届く情報の都合で次の点だけ異なります。

- 効果の選択を求められたとき、効果元カードは効果表示（DisplayEffect）の `unitId` から復元します。
  効果の起点イベント（召喚時・攻撃時など）の種類はサーバから届かないため、観測では空になります
- 効果元が盤面のどこにもないカード（解決中のトリガーなど）の場合、効果元なしとして扱います

## 影 Core（対戦サーバとの接続用）

対戦サーバから届く Sync（盤面の JSON）を、the-fool の `StateLoader` で Core に復元し、
学習と同じ `ObservationBuilder` / `enumerateMainActions` で観測と合法手を作ります（`src/live/shadow.ts`）。
JSON 専用のエンコーダを別に書かないことで、学習時と対戦時の観測のずれを防ぎます。

- `tests/shadow.test.ts` が、学習用の試合の各意思決定点で「エンジンの Core から作った観測」と
  「サーバと同じ形式の Sync だけを受け取る記録係（`src/live/tracker.ts`）が復元した Core で作った観測・合法手」が
  一致することを確かめます（`PARITY_GAMES=40 bun test ml/tests/shadow.test.ts` で試合数を増やせます）
- デバッグ用の公開設定（`rule.debug.reveal`）で相手の手札などが見えていても、学習時と同じく伏せます
- 相手の判明済みカード（公開ゾーンに出た・選択肢で提示された）は、記録係が覚えた正体で復元します
- 自分のデッキは Sync では ID しか届かないため、デッキリストから他のゾーンに見えているカードを除いて中身を復元します
  （観測はデッキを種類ごとの枚数で使うので順番は不要）。効果で生成されたカードは差し引きません
- Sync に含まれない履歴（このターンに起動・ジョーカーを使ったか）は、自分の行動とフィールドへの登場から記録し、
  エンジンと同じくターンが変わったら消します

### フィールド外のカードの特徴量

ルール上、BP の増減・行動権・キーワードが意味を持つのはフィールドのユニットだけです。
エンジンの内部では、フィールドを離れたユニットの BP が 0 になっていたり（`Unit.reset()`）、
トラッシュに送られたカードに Delta が残っていたりするため、観測ではフィールド外のカードにカタログの値だけを使います
（コストは手札でのみ増減を反映します）。

次のエンティティも、インスタンスの状態（Lv・BP の増減・行動権など）を使わずカタログの値（Lv1）で表します。

- 種類ごとに集約したエンティティ（デッキ残り・捨札・相手が見せたカード）: 代表に選ばれたインスタンスの状態が混ざっていたため
- 相手の手札・伏せトリガーで正体だけが判明しているカード: 手札でのオーバーライドによる Lv 上昇など、相手から見えない情報が漏れていたため

入力次元は変わらないので、この変更より前のチェックポイントからもそのまま再開・対戦できます（特徴量が少し変わるため、数イテレーションで馴染みます）。

## 意思決定点の扱い

すべての入力要求を「文脈 + 候補リスト」に正規化しています。

| 文脈 | 発生源 | 候補 |
| --- | --- | --- |
| `main` | 手番プレイヤーのメインフェイズ | 合法手（`actions.ts`、進化は同色・ウィルス以外・進化禁止なしの進化元ごと） |
| `unit` / `card` / `option` | `System.prompt`（効果の対象選択など） | 選択肢（＋キャンセル可能ならパス）。複数枚選択は1枚ずつ自己回帰的に選ぶ |
| `block` | 相手のアタック | ブロック可能ユニット＋ブロックしない |
| `intercept` | スタック解決中の非ターンプレイヤー | 発動可能なインターセプト＋発動しない |
| `mulligan` | ゲーム開始時 | 確定 / 引き直し（事実上無制限。COJ では制限時間内なら何度でも引き直せるため。`MAX_MULLIGANS` は暴走の歯止め） |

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
