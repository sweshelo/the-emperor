# 協力者 PC で学習・対戦する（Docker）

開発者ではない協力者の PC（Windows + Docker Desktop）で学習を回し、その PC で学習中のモデルとすぐ対戦できるようにする仕組み。
協力者は共有フォルダの `.bat` をダブルクリックするだけで使う（git・ビルド不要）。協力者向けの説明は
[dist/はじめにお読みください.txt](dist/はじめにお読みください.txt)。

```
共有フォルダ COJ-AI/（Google ドライブ。協力者はミラーリングで同期）
  1_対戦する.bat / 2_学習を始める.bat / 3_学習を止める.bat / 9_更新する.bat / compose.yml
  config/train.env   開発者が書く: 何を・どれだけ学習するか
  cards/  data/      開発者が置く: カードの特徴表・埋め込み、デッキの台帳（公開イメージには入れない）
  runs/              協力者の PC が書く: 学習の出力（→ 開発者に同期で届く）
```

| サービス | イメージ | 役割 |
| --- | --- | --- |
| `server` | `ghcr.io/sweshelo/coj-ai` | 対戦サーバ（the-fool）`localhost:5000` |
| `web` | `ghcr.io/sweshelo/coj-ai-web` | ブラウザ版（the-magician）`localhost:3000` |
| `launcher` | `ghcr.io/sweshelo/coj-ai` | AI 対戦ランチャー（[src/launcher/server.ts](../src/launcher/server.ts)）`localhost:8080` |
| `trainer` | `ghcr.io/sweshelo/coj-ai` | 学習（[train-entry.sh](train-entry.sh) → `ml/scripts/train.sh` / `bc.sh`）。profile `train` |

## 初回の配布

1. イメージを作る: GitHub の Actions → **coj-ai images** → Run workflow（または `coj-ai-v*` のタグを push）。
   初回のあと、GitHub の Packages で `coj-ai` と `coj-ai-web` を **Public** にする（ユーザーのデータは入っていない）
2. Google ドライブに `COJ-AI` フォルダを作り、協力者と共有（編集者）
3. 共有フォルダに中身を並べる（`config/train.env` は既にあれば残す）:
   ```powershell
   .\ml\docker\make-share.ps1 -Dest "$HOME\My Drive\COJ-AI" -Checkpoints bc-chinju/latest.pt,ppo-chinju/best.pt
   ```
   `-Checkpoints` には、train.env の `BC=`（学習の出発点）と、対戦相手に出したいモデルを入れる
4. `config/train.env` を書く（[dist/config/train.env](dist/config/train.env) が例）。`MODE=ppo|bc` 以外は
   `ml/scripts/train.sh` / `bc.sh` の環境変数そのまま。Python に渡す追加の引数は `EXTRA_ARGS`
5. 協力者に「はじめにお読みください.txt」のとおりに進めてもらう

## 学習の内容を変える

`config/train.env` を書き換え、協力者に「3_学習を止める → 2_学習を始める」を頼む。
同じ設定で最後まで終わった学習は、コンテナが再起動してもやり直さない（`$OUT/.done` に設定の指紋を書く）。
同じ設定でもう一度回すときは `RUN_ID` を変える。`HOURS` は起動ごとの上限なので、PC の再起動で途中から再開すると延びる。

## コードを更新する

main に入れて Actions を回し、協力者に「9_更新する.bat」を頼む（学習中なら新しい版で続きから再開する）。
`cards/` を作り直したとき（`export-cards.ts`・`embed_cards.py`）は `make-share.ps1` をもう一度実行する。
カードの表と埋め込みは、学習の出発点のチェックポイントを作ったときと同じものを渡すこと。

## 手元で試す

```powershell
docker build -f ml/docker/engine.Dockerfile -t coj-ai:dev .
docker build -f ml/docker/web.Dockerfile -t coj-ai-web:dev the-magician
.\ml\docker\make-share.ps1 -Dest $env:TEMP\coj-ai-share -Checkpoints ppo-chinju/best.pt
cd $env:TEMP\coj-ai-share
$env:COJ_AI_IMAGE = 'coj-ai:dev'; $env:COJ_AI_WEB_IMAGE = 'coj-ai-web:dev'
docker compose up -d server web launcher     # http://localhost:8080
```

ローカルのビルドはサブモジュールの作業中の変更も含む。配布するイメージ（Actions）はコミット済みのサブモジュールから作る。
the-magician の作業ツリーに未コミットの変更があると `next build` の型検査で落ちることがある（2026-12-11 に確認）。
そのときはコミット済みの中身を取り出してビルドする:

```sh
D=$(mktemp -d); git -C the-magician archive HEAD | tar -x -C $D
mkdir -p $D/src/submodule/suit && git -C the-magician/src/submodule/suit archive HEAD | tar -x -C $D/src/submodule/suit
docker build -f ml/docker/web.Dockerfile -t coj-ai-web:dev $D
```

## 注意

- ブラウザ版のデッキは localStorage（オリジンごと）なので、本番サイトのデッキは引き継がれない
- Google ドライブの「ストリーミング」（仮想ドライブ）は Docker からマウントできないことがある。協力者にはミラーリングを使ってもらう
- ワーカー数はコンテナ内の CPU 数から自動（`ml/scripts/common.sh` の `default_workers`、最大 12）。Docker Desktop（WSL2）は既定で全コアを使える
