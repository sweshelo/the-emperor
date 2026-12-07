# クラウドで長時間学習する（スマホだけで操作する手順）

Google Compute Engine の VM に起動スクリプトを貼るだけで、
セットアップ → 本番 DB からデッキ取得 → 学習 → 終了後に自動停止 まで無人で進みます。

## 1. DB の接続文字列を用意する（Supabase ダッシュボード）

1. プロジェクト → **Connect** → 「Session pooler」（IPv4 で繋がる方）の URI をコピー
2. できれば読み取り専用ロールを作ってから、そのロールの接続文字列を使う（SQL エディタで実行）:

```sql
create role coj_ml_reader login password '<十分に長いランダム文字列>';
grant usage on schema public to coj_ml_reader;
grant select on public.decks to coj_ml_reader;
grant execute on function public.get_card_usage_ranking() to coj_ml_reader;
-- decks の RLS を、このロールに限って読み取り許可する
create policy coj_ml_read on public.decks for select to coj_ml_reader using (true);
```

接続文字列のユーザー名は Session pooler の場合 `coj_ml_reader.<プロジェクトref>` になります。
学習が終わったら次で消してください。

```sql
drop policy coj_ml_read on public.decks;
revoke all on public.decks from coj_ml_reader;
revoke execute on function public.get_card_usage_ranking() from coj_ml_reader;
revoke usage on schema public from coj_ml_reader;
drop role coj_ml_reader;
```

> 接続文字列はチャットに貼らず、VM のメタデータにだけ入れてください。

## 2. VM を作る（Cloud Console → Compute Engine → インスタンスを作成）

| 項目 | 設定 |
| --- | --- |
| リージョン | asia-northeast1（東京）など |
| マシンタイプ | `c2d-highcpu-16`（16 vCPU）。予算に余裕があれば 32 vCPU |
| プロビジョニングモデル | **標準**（Spot は中断時に自動再起動しないため、無人運用では非推奨） |
| ブートディスク | Debian 12、20GB |
| 詳細オプション → 管理 → 自動化（起動スクリプト） | `ml/cloud/gce-startup.sh` の中身を貼り付け |
| 詳細オプション → 管理 → メタデータ | `supabase-db-url` = 手順1の URI、`hours` = `20`（任意で `workers`、`games`、`branch`） |

ワーカー数は既定で 12（14 vCPU 未満なら vCPU-1）です。推論を担う Python 側が 12 前後で頭打ちになるため、
32 vCPU にしても自己対戦は速くなりません（GPU のない VM では PPO 更新だけが速くなります）。

作成すると数分でセットアップが終わり、学習が始まります。
`hours` を過ぎると学習を終えて VM が自動停止します（停止後はディスク代のみ）。

### 既存の VM で新しい観測（v4）の学習に切り替える

メタデータに貼った起動スクリプトは古いままなので、リポジトリ内の最新版を直接実行します。

```sh
sudo pkill -f train.py          # 走っている学習を止める（latest.pt は残る）
cd /opt/coj/the-emperor
B=main                          # 学習に使うブランチ
sudo git fetch --depth 1 origin "$B:$B" && sudo git checkout "$B"
sudo BRANCH="$B" HOURS=1 bash ml/cloud/gce-startup.sh   # HOURS 時間学習して VM を停止
```

環境変数 `BRANCH` / `HOURS` / `WORKERS` / `GAMES` はメタデータより優先されます。
次回以降の起動（Spot の再開を含む）でも v4 を続けるには、メタデータの起動スクリプトも
`ml/cloud/gce-startup.sh` の最新の中身に貼り替えてください。

v4 は出力先が `cloud-v4` に分かれるので、v1/v2 のチェックポイントは上書きされません。

起動時に次を自動で行います（学習ログの先頭 `cards:` 行で確認できます）。

1. `ml/tools/export-cards.ts` でカードの特徴表（構造化効果。Haiku の出力、なければルールベース）を書き出す
2. `ml/python/embed_cards.py` でカードテキストの埋め込みを作る（初回のみ。多言語文章埋め込み
   `intfloat/multilingual-e5-small` をダウンロード）

メタデータ `text-backend` で埋め込みを選べます: `st`（既定）/ `hash`（ダウンロード不要の簡易版）/ `none`（使わない）。

新カードへの汎化を測りたいときは、環境変数 `ML_HOLDOUT_CARDS=1-0-001,1-0-002,...` で指定したカードの
ID 埋め込みを使わず（構造化効果とテキストだけで表す）に学習・評価できます。

## 3. 進捗を見る

- **スマホから**: インスタンス詳細 → 「ログ」→ **シリアルポート 1（コンソール）** に `[iter ...]` 行が流れます
- **SSH できるとき**: `sudo tail -f /var/log/coj-train.log`
- 出力は VM の `/opt/coj/the-emperor/ml/runs/cloud-v4/`（`latest.pt`, `metrics.jsonl`）

## 4. 結果を取り出す（PC に戻ってから）

```sh
gcloud compute scp --recurse <VM名>:/opt/coj/the-emperor/ml/runs/cloud-v4 ./runs-cloud --zone <ゾーン>
```

VM が停止済みなら一度起動してから取り出してください（起動スクリプトは学習を再開しますが、
`hours` を短く書き換えるか、取り出し後すぐ停止すれば問題ありません）。

## DB パスワードを使わない場合（Web UI から CSV で持ち込む）

1. Supabase の **Table Editor → decks → Export → Export table as CSV** でダウンロード
2. （任意）SQL エディタで `select * from public.get_card_usage_ranking();` を実行し、結果を CSV でダウンロード
3. VM の「SSH（ブラウザ）」右上の歯車 → **ファイルをアップロード** で CSV を送る（ホームディレクトリに入る）
4. 実行:

```sh
curl -fsSLO https://raw.githubusercontent.com/sweshelo/the-emperor/feat/ml-agent/ml/cloud/gce-startup.sh
sudo DECKS_FROM=$HOME/decks.csv RANKING_FROM=$HOME/ranking.csv HOURS=20 bash gce-startup.sh
```

ランキング CSV を省略すると、デッキ内の採用枚数から使用ランキングを代用します。
取り込み後は CSV を消して構いません（`ml/data/pool.json` に匿名化して保存済み）。

## SQL エディタから JSON でエクスポートする場合

SQL エディタで次を実行し、結果を JSON で保存して `--from` に渡します。

```sql
select json_build_object(
  'decks',   (select json_agg(json_build_object('cards', cards, 'jokers', jokers))
              from public.decks where cardinality(cards) = 40),
  'ranking', (select json_agg(r) from public.get_card_usage_ranking() r)
) as export;
```

```sh
bun run ml/src/import-decks.ts --from export.json --out ml/data/pool.json --synth 300
```

`ml/data/` は `.gitignore` 済みです。ユーザーのデッキデータは公開リポジトリにコミットしないでください。
