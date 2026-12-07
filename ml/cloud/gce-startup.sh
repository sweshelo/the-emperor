#!/bin/bash
# Google Compute Engine の「起動スクリプト」にそのまま貼り付けて使う。
# 起動のたびに実行され、学習は ml/runs/cloud-v2 から自動で再開する。
# SSH から手動実行する場合: sudo SUPABASE_DB_URL='postgres://...' HOURS=20 bash gce-startup.sh
# CSV から取り込む場合:     sudo DECKS_FROM=$HOME/decks.csv [RANKING_FROM=$HOME/ranking.csv] HOURS=20 bash gce-startup.sh
#
# インスタンスのメタデータ（カスタムメタデータ）:
#   supabase-db-url   本番 DB の接続文字列（読み取り専用ロール推奨）。未指定なら自動生成デッキで学習
#   hours             学習時間の上限（既定 20）
#   branch            the-emperor のブランチ（既定 main。環境変数 BRANCH が優先）
#   workers           自己対戦ワーカー数（既定: 14 vCPU 以上なら 12、それ未満は vCPU-1）
#   games             1イテレーション・1ワーカーあたりの試合数（既定 11）
#   shutdown-after    1 なら学習終了後に VM を停止して課金を止める（既定 1）
set -u
META=http://metadata.google.internal/computeMetadata/v1/instance/attributes
meta() { curl -sf -H 'Metadata-Flavor: Google' "$META/$1"; }

DB_URL=${SUPABASE_DB_URL:-$(meta supabase-db-url || true)}
HOURS=${HOURS:-$(meta hours || echo 20)}
BRANCH=${BRANCH:-$(meta branch || echo main)}
# 自己対戦ワーカー数。推論を担う Python 側が 12 前後で頭打ちになる（16 スレッドの CPU で計測）ので、それ以上は増やさない
NPROC=$(nproc)
WORKERS=${WORKERS:-$(meta workers || echo $(( NPROC > 13 ? 12 : NPROC - 1 )))}
# 1イテレーションの試合数 = WORKERS × GAMES（12 × 11 ≒ 130 試合）
GAMES=${GAMES:-$(meta games || echo 11)}
SHUTDOWN=$(meta shutdown-after || echo 1)
# 観測フォーマットごとに出力先を分ける（v1 のチェックポイントからは再開できない）
OUT=${OUT:-ml/runs/cloud-v4}
# テキスト埋め込み: st（事前学習済みモデル）/ hash（簡易版）/ none（使わない）
TEXT_BACKEND=${TEXT_BACKEND:-$(meta text-backend || echo st)}
WORK=/opt/coj
LOG=/var/log/coj-train.log
REPO=$WORK/the-emperor

# 進捗はシリアルコンソールにも流す（Cloud Console の「シリアルポート1」からスマホで確認できる）
say() { echo "[coj] $*" | tee -a "$LOG" > /dev/ttyS0; }

if [ ! -x "$WORK/venv/bin/python" ]; then
  say "setup start"
  apt-get update -qq && apt-get install -y -qq git curl unzip python3-venv python3-pip >/dev/null
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash >/dev/null
  mkdir -p "$WORK"
  git clone --depth 1 -b "$BRANCH" https://github.com/sweshelo/the-emperor "$REPO"
  (cd "$REPO" && git submodule update --init --depth 1 suit the-fool && cd the-fool && git submodule update --init --depth 1)
  (cd "$REPO" && bun install --ignore-scripts >/dev/null && cd the-fool && bun install --ignore-scripts >/dev/null)
  python3 -m venv "$WORK/venv"
  "$WORK/venv/bin/pip" install -q --index-url https://download.pytorch.org/whl/cpu torch
  "$WORK/venv/bin/pip" install -q numpy
  say "setup done"
fi
# 既存の VM にも後から追加した依存を入れる（ワーカーとの通信の JSON を高速化。なくても動く）
"$WORK/venv/bin/pip" install -q orjson >/dev/null 2>&1 || say "orjson install failed (標準の json で続行)"

cd "$REPO"
export PATH=/usr/local/bin:$PATH
# 既にセットアップ済みの VM でも最新のブランチで学習する
if [ "$(git rev-parse --abbrev-ref HEAD)" != "$BRANCH" ]; then
  git fetch --depth 1 origin "$BRANCH:$BRANCH" && git checkout -q "$BRANCH"
fi
git pull -q --ff-only origin "$BRANCH" || say "git pull failed (続行)"
git submodule update --init --depth 1 suit the-fool >/dev/null 2>&1 || true

# カードの特徴表（構造化効果）とテキスト埋め込み
bun run ml/tools/export-cards.ts 2>&1 | tee -a "$LOG" > /dev/ttyS0
TEXT_FLAG=""
if [ "$TEXT_BACKEND" = "none" ]; then
  TEXT_FLAG="--no-text"
elif [ ! -f ml/cards/cards-emb.npy ]; then
  if [ "$TEXT_BACKEND" = "st" ]; then
    "$WORK/venv/bin/pip" install -q sentence-transformers >/dev/null 2>&1
    "$WORK/venv/bin/python" ml/python/embed_cards.py --backend st 2>&1 | tail -3 | tee -a "$LOG" > /dev/ttyS0 \
      || say "text embedding (st) failed"
  fi
  [ -f ml/cards/cards-emb.npy ] || "$WORK/venv/bin/python" ml/python/embed_cards.py --backend hash 2>&1 | tee -a "$LOG" > /dev/ttyS0
fi

DECKS_FROM=${DECKS_FROM:-}
RANKING_FROM=${RANKING_FROM:-}
if [ ! -f ml/data/pool.json ]; then
  if [ -n "$DECKS_FROM" ]; then
    bun run ml/src/import-decks.ts --from "$DECKS_FROM" ${RANKING_FROM:+--ranking "$RANKING_FROM"} \
      --out ml/data/pool.json --synth 300 2>&1 | tee -a "$LOG" > /dev/ttyS0
  elif [ -n "$DB_URL" ]; then
    SUPABASE_DB_URL="$DB_URL" bun run ml/src/import-decks.ts --out ml/data/pool.json --synth 300 2>&1 | tee -a "$LOG" > /dev/ttyS0
  fi
fi
if [ -n "$DECKS_FROM$DB_URL" ] && [ ! -f ml/data/pool.json ]; then
  say "deck import failed. see $LOG"
  exit 1
fi
[ -f ml/data/pool.json ] && export ML_DECKS="$REPO/ml/data/pool.json"

say "train start (hours=$HOURS)"
# SSH セッションやスクリプト実行元が終了しても学習が止まらないよう、別セッションで起動する
setsid nohup bash -c "$(cat <<SCRIPT

cd "$REPO"
export PATH=/usr/local/bin:\$PATH
${ML_DECKS:+export ML_DECKS="$ML_DECKS"}
"$WORK/venv/bin/python" -u ml/python/train.py \\
  --iters 100000 --workers $WORKERS --games $GAMES --concurrency 16 --torch-threads 2 \\
  --opponent mix --eval-every 20 --eval-games 10 \\
  --out $OUT --auto-resume --hours "$HOURS" $TEXT_FLAG 2>&1 | tee -a "$LOG" > /dev/ttyS0
echo "[coj] train finished" | tee -a "$LOG" > /dev/ttyS0
if [ "$SHUTDOWN" = "1" ]; then shutdown -h now; fi
SCRIPT
)" > /dev/null 2>&1 &
