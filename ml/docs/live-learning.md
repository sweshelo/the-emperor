# 人との対戦から学ぶ（実戦の記録・プレイの振り返り）

手元の対戦サーバ（the-fool）をインターネットに公開して人に遊んでもらい、その試合から

- **人の手の選び方**（模倣学習 = BC。`bc.py --live-data`）
- **AI 側の勝ちにつながる手**（PPO。`train.py --live-data`）

を同時に学ぶための仕組み。あわせて、チャット欄で各プレイに 👍/👎 とコメント（返信つき）を付けられ、

- 👎 が多い**人の手**は模倣学習の手本から外す（悪手を真似しない）
- 👎 が多い **AI の手**には PPO で負の報酬を足す
- 評価とコメントを Markdown にまとめて Claude に読ませ、ルーチン（`src/routine-*.ts`）の改善に使う

```
 ブラウザ（the-magician）──┐                                   ┌─ bc.py --live-data   人の手（👎 は除外）
                           ├─ the-fool ─ MATCH_RECORD_DIR ─────┼─ train.py --live-data AI の手（👎 は罰）
 AI（ml/src/live/main.ts）─┘   試合の記録 *.jsonl.gz            └─ review-report.ts    Claude に読ませるまとめ
          ↑ チャット欄の 👍/👎・コメント（試合後もルームにいる間は付けられる）
```

## 1. 記録付きでサーバを立てる

```sh
ml/scripts/server.sh                     # 既定で ml/data/matches/ に記録する（MATCH_RECORD_DIR= で記録しない）
.\ml\scripts\server.ps1                  # Windows。-NoRecord で記録しない
```

the-fool を直接起動する場合は環境変数 `MATCH_RECORD_DIR` を設定する（未設定なら何も記録しない。本番の fly.io は従来どおり）。

| 環境変数 | 意味 |
| --- | --- |
| `MATCH_RECORD_DIR` | 記録先。`<日付>/<日付>-<時刻>-<ルームID>.jsonl.gz` に 1 試合 1 ファイル |
| `MATCH_RECORD_MAX_MB` | 1 試合の記録の上限（圧縮前、既定 200）。超えた分は書かない |

- 記録は試合中はメモリにためて 5 秒ごとに追記し（`.jsonl`）、全員が退室したら gzip にする（1 試合 約 70MB → 約 3MB。ほとんどが盤面の Sync）
- Ctrl+C / SIGTERM で止めると、対戦中の試合の記録を書き切ってから終わる
- 記録の中身（1 行 1 件）: `match`（シード・ルール）、`meta`（プレイヤーとデッキ）、`in`（サーバ → プレイヤーのメッセージ）、
  `out`（プレイヤー → サーバの操作。行動ログの番号 `seq` 付き）、`log`（チャット欄の行動ログ）、`feedback`（👍/👎・コメント）、`result`、`close`。
  AI 側の記録（`main.ts --record`、ランクマッチの `ml/data/ranked/`）も同じ形（`player` が無い）
- 記録にはプレイヤーの ID・名前・デッキ・チャットが残る。公開する前に、遊ぶ人に「学習のために記録する」ことを知らせておくこと

AI を対戦相手として待たせるには、別のターミナルで `ml/scripts/play.sh model`（ルームを作って待つ）か、ルーム ID を指定して参加させる。

### AI 戦専用にする（公開するとき）

人同士の対戦やルームを出さず、「ランダムマッチで AI と対戦する」だけにする。

| 設定する所 | 環境変数 | 意味 |
| --- | --- | --- |
| the-fool | `AI_MATCH_ONLY=true` | 人 1 人と AI 1 体でだけマッチングする。ルームの作成を断る。回数制限（クレジット）を使わない |
| the-fool | `AI_MATCH_MODE=freedom` | 受け付けるモード（1 つ。既定 freedom）。他のモードは断る |
| the-fool | `AI_PLAYER_IDS=<ID>,<ID>` | AI のプレイヤー ID（`ranked.ts --id` に渡すもの）。ここに無い ID は人として扱う |
| the-magician | `AI_MATCH_ONLY=true` | 入口のランダムマッチをモード 1 つにし、ルームの作成・参加を出さない。ログイン無し（`DISABLE_DISCORD_LOGIN=true`）でもマッチングを出す |
| the-magician | `AI_MATCH_MODE=freedom` | the-fool と同じ値にする |

AI はランクマッチ用のスクリプトでキューに並べておく（`--mode` を `AI_MATCH_MODE` と揃える）:

```sh
bun run ml/src/ranked.ts --py <python> --id <AI_PLAYER_IDS の ID> --mode freedom --parallel 2
```

AI が全員対戦中なら、人はキューで待つ（AI 同士・人同士は組まない）。

- 時間切れで自動的に進まない（ターン終了・マリガン・効果の選択）。ジョーカーゲージは従来どおり残り時間で増え方が変わる（時間を使い切ると最小）
- ログイン無しでも、AI が使うデッキを「AI のデッキ」として選べる。`bun run ml/src/export-default-decks.ts` で `ml/data/default-decks.json` に書き出し、
  the-magician の `.env` に `DEFAULT_DECKS_FILE=<そのファイルの絶対パス>` を書く（デッキを替えたら書き出し直すだけで、再起動は要らない）
- 人が切断したら、AI は 30 秒待つ。戻らなければ試合を打ち切って抜け、次の人を待つ（`--opponent-grace <秒>` で変えられる。ランクマッチのスクリプトでは失敗に数えない）
- 相手が 10 分なにもしない（放置・別のページへ移った）ときも、AI は試合を打ち切って抜ける（`--idle-timeout <秒>`）
- 管理画面: the-fool の `.env` に `ADMIN_TOKEN=<長いランダムな文字列>` を書いて起動し、このPCで http://localhost:5000/admin を開く（外からは Caddy が断る）。
  キュー・ルームの一覧（最後の動きからの時間）、マッチングの停止・再開、試合の打ち切り（引き分けとして終わらせ、AI はすぐ次の人を待つ）ができる
名前が `[AI]` で始まるプレイヤーは AI として扱う（変換の `--ai-prefix` / `--ai-ids` で変えられる）。

## 2. チャット欄（プレイの振り返り）

対戦画面の右下に「プレイログ」が出る（閉じると 💬 ボタン）。

- 両プレイヤーの操作が「R2-3 名前：〇〇 を召喚」のように 1 行ずつ並ぶ。伏せ情報（トリガーゾーンにセットしたカード、手札・山札から選んだカードなど）は、
  本人にはカード名、相手には「カードをセット」のように伏せて表示する
- 各行の 👍 / 👎 で善手・悪手を付ける（1 人 1 票。押し直すと取り消し、反対を押すと付け替え）。自分の手にも相手の手にも付けられる
- 💬 コメントでその操作にコメント、コメントの「返信」で返信。下の入力欄は操作に紐づかない雑談
- 試合が終わっても、ルームにいる間は評価・コメントできる（感想戦）。再接続するとそれまでのログと評価がまた届く

やり取りは共通型（suit）に載せない独自のメッセージで、the-fool の `src/package/review/play-review.ts`、the-magician の `src/feature/PlayReview/` にある。

## 3. 記録を学習に使う

記録は `ml/src/live-dataset.ts` が、対戦用の AI（`live/player.ts`）と同じ影 Core・観測・候補で各プレイヤーの視点を再現し、
送った操作を候補の番号に直す（候補が 1 つの判断は使わない。手番外の操作・候補にない捨札などは「対応づけられない操作」として数えて捨てる）。
観測の形はチェックポイントに合わせる（Python 側が `ML_OBS_VERSION` / `ML_VOCAB` を渡す）。

```sh
# 変換だけ試す（件数・対応づけられない操作の数を確かめる）
bun run ml/src/live-dataset.ts ml/data/matches --out ml/runs/live.jsonl

# 模倣学習に人の手を混ぜる（ルーチンの手本に加えて、人の手本を毎ラウンド --live-weight 回学習）
python ml/python/bc.py --resume ml/runs/bc/latest.pt --out ml/runs/bc-live --live-data ml/data/matches [--live-only-wins]

# PPO に AI 側の実戦の軌跡を混ぜる（記録は 1 回だけ使い、使った記録はチェックポイントに残す）
python ml/python/train.py --resume ml/runs/ppo/latest.pt --out ml/runs/ppo-live \
  --live-data ml/data/matches,ml/data/ranked --live-penalty 0.5 ...
```

| オプション | 意味 |
| --- | --- |
| `bc.py --live-data` | 記録（カンマ区切りのファイル・ディレクトリ）。人の手を手本にする。`--live-every` ラウンドごとに新しい記録を探す |
| `bc.py --live-weight N` | 人の手本を 1 ラウンドに N 回学習（既定 2。人の試合は少ないので重みを付ける） |
| `bc.py --live-only-wins` | 勝った側の手だけ使う。`--live-keep-bad` で 👎 の手も使う（比較用） |
| `train.py --live-data` | 記録。AI 側の手を PPO の軌跡に足す（`--live-every` イテレーションごとに探し、1 回に `--live-max` 試合まで） |
| `train.py --live-penalty` / `--live-bonus` | 👎 が多い AI の手に足す負の報酬（既定 0.5）/ 👍 が多い手の正の報酬（既定 0） |

- 「書き終わった記録」だけを使う（`.jsonl.gz`、または 10 分以上更新のない `.jsonl`）。サーバを動かしたまま学習を回してよい
- 人の手の BC は「人の真似」なので、人より強くなった段階では `--live-only-wins` や `--live-weight` を下げることを検討する
- PPO の軌跡は指した時点のモデルではなく**今のモデル**で log 確率と価値を付け直す（実戦は数が少なく、指したモデルも学習中のものより古い。
  最初のエポックは方策勾配と同じで、更新の幅はクリップで抑えられる）。決着していない試合（切断など）は PPO には使わない
- 補助課題（相手の非公開カードの予測）の正解は実戦の記録からは付けていない（`aux` は空。サーバの記録には両者の視点があるので、今後足せる）
- `bc.py` のログの `human acc` は「今のモデルが人の手をどれだけ当てるか」（学習前に測る）

## 4. 評価・コメントを Claude に読ませる

```sh
bun run ml/src/review-report.ts ml/data/matches --out ml/runs/review/report.md   # --all で評価のない試合も一覧に出す
```

評価・コメントの付いた操作ごとに、操作した時点の盤面（操作した側の視点。サーバの記録なので本人の手札も出る）・前後の操作・票・コメントのやり取りを並べる。
これを Claude に渡して「👎 の理由とルーチンの判断条件のずれ」を読ませ、`src/routine-*.ts` と `docs/*-routine.md` を直す。
