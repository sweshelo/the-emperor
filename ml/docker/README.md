# 協力者 PC で bc-v3 を追加学習する

協力者には Google ドライブなどで **配布 ZIP だけ**を渡す。Git や Python は不要。Windows と Docker Desktop の Linux コンテナで CPU 学習する。操作手順は [はじめにお読みください](dist/はじめにお読みください.txt) に同梱している。

## 配布物の作成

リポジトリ直下で、使用したカード表・埋め込みが手元にあることを確認して実行する。出力先は毎回新しい名前にする。

~~~powershell
.\ml\docker\make-share.ps1 -Dest .\ml\runs\dist\COJ-AI-20261214 -Seed bc-v3/latest.pt
~~~

- 出力は指定したフォルダと同名の ZIP。作成時に表示される SHA256 を添えて渡す。学習中のコピーでハッシュが合わなければ、保存の終わった bc-v3/bc_0349.pt などを指定する。
- seed/latest.pt は配布時の固定モデル。seed/source.txt に元の相対パスと SHA256 を記録する。配布するのはこのモデルと cards.json、cards-emb.npy、cards-emb.json、起動ファイルだけ。規定デッキはイメージ内の台帳から読む。ml/data、過去の試行、ログは含めない。
- [train.env](dist/config/train.env) は bc-v3 の19デッキの教師・評価設定を固定した。台帳を増やした場合は --pilots と --eval-opponents も見直す。評価は10ラウンドごとに各条件10試合。CPU で重い場合は WORKERS=2 などを追記する。
- 配布先で ZIP をすべて展開し、2_学習を始める.bat を実行。モデルだけ別送する場合は同じカード表を使った配布物の seed/latest.pt に置く。信頼できる提供元の .pt だけを使う。
- 初回は seed/latest.pt、次回は runs/bc-v3/latest.pt から重み・Adam・ラウンド番号を引き継ぐ。サンプルバッファと乱数系列は再作成される。ROUNDS=120 は起動時点からの追加数。途中停止後の再起動でも改めて120回になる。完走後は .done が再実行を防ぐ。同設定でさらに回すときは RUN_ID を変える。
- 別のモデルに切り替えるときは新しい場所に展開する。使用中の出力があると seed を差し替えても優先されない。

## 結果の管理

開発 PC では ml/runs/bc-v3 を採用中のモデル、ml/runs/scratch/<試行名> をテスト用、ml/runs/dist を配布作業用、ml/runs/incoming/<協力者>/<日付> を返却用に分ける。テストでは --out を明示する。実行中のフォルダは移動しない。

協力者ごとに同期対象外のローカルフォルダを用意する。返却時は停止して latest.pt、config.json、metrics.jsonl をまとめて送ってもらう。複数人で同じモデルから開始した結果は独立した候補になる。固定評価で採用する1つを選んで次回の seed にする。学習回数を合算したいときは前の人の結果を次の人へ順番に渡す。

## イメージ

compose.yml は GHCR の coj-ai（エンジン）と coj-ai-web（対戦画面）の専用タグを指定する。bc-v3-* のタグを push すると同名のタグで配布し、latest は変更しない。この作業ブランチでは compose.yml またはワークフローを変更した場合も専用タグを再ビルドする。次の版では両ファイルのタグも合わせる。非公開パッケージの場合は読み取り権限と Docker ログインが必要。9_更新する.bat は指定タグを再取得する。

## 手元で試す

```powershell
docker build -f ml/docker/engine.Dockerfile -t coj-ai:dev .
docker build -f ml/docker/web.Dockerfile -t coj-ai-web:dev the-magician
.\ml\docker\make-share.ps1 -Dest $env:TEMP\coj-ai-share -Seed bc-v3/latest.pt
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
- ZIP はローカルに展開する。Google ドライブ上の仮想ドライブは Docker がマウントできない場合がある
- ワーカー数はコンテナ内の CPU 数から自動（`ml/scripts/common.sh` の `default_workers`、最大 12）。Docker Desktop（WSL2）は既定で全コアを使える
