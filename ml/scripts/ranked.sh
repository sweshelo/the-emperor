#!/usr/bin/env bash
# 学習済みモデルを本番のランクマッチ（マッチングのキュー）に参加させる。1 試合だけ、または続けて何試合でも。複数体を並行でも。
#
#   RANKED_PLAYER_ID=<UUID> GAMES=1 ml/scripts/ranked.sh       # 1 試合だけ（standard）
#   RANKED_PLAYER_ID=<UUID> ml/scripts/ranked.sh               # 止めるまで続ける（Ctrl+C）
#   RANKED_PLAYER_ID=<UUID> PARALLEL=3 ml/scripts/ranked.sh    # 3 体まで並行
#
# PARALLEL で同じアカウントの AI を並行させる。自分の AI 同士がマッチングしないよう、キューで待つのは常に 1 体だけ（試合は並行）。
# 試合ごとに、サーバとのやり取りをすべて ml/data/ranked/<日時>-<モード>-s<枠>.jsonl に記録する（人間の手を学ぶための材料）。
# 判断のログは ml/runs/live/。AI ごとに失敗（キューに入れない・接続が切れる・試合が始まらない）が 3 回続いたらその AI を止める。
# サーバは RANKED_PLAYER_ID のプレイ可能回数を確かめ、1 試合ごとに 1 回消費する。中身は ml/src/ranked.ts。
#
# 環境変数:
#   RANKED_PLAYER_ID     アカウントのユーザー ID（Supabase の UUID。必須）
#   MODE=standard        freedom / standard / legacy / limited
#   GAMES=0              試合数（0 で止めるまで）
#   PARALLEL=1           並行させる AI の数
#   DECK=... 使うデッキ（カンマ区切りで試合ごとに順に替える。既定は学習した 10 デッキ: kok,bukubu,kok-rp,bushin,red,kok-rp-dakki,bushin-crusade,hitomi,green,blue）
#   NAME="[AI] Emperor"  表示名
#   CKPT=ml/runs/ppo/latest.pt
#   RANKED_SERVER_URL=wss://the-fool.fly.dev/
#   THINK_MS=200         行動の前に待つ時間
#   PAUSE_SEC=5          試合と試合の間に待つ秒数
# それ以外の引数は ml/src/live/main.ts にそのまま渡す。
source "$(dirname "$0")/common.sh"

: "${RANKED_PLAYER_ID:?アカウントのユーザー ID が要ります（RANKED_PLAYER_ID=...）}"
CKPT=${CKPT:-ml/runs/ppo/latest.pt}
[ -f "$CKPT" ] || { echo "チェックポイントが見つかりません: $CKPT（CKPT=... で指定）" >&2; exit 1; }

exec bun run ml/src/ranked.ts --py "$PY" --id "$RANKED_PLAYER_ID" --mode "${MODE:-standard}" --games "${GAMES:-0}" \
  --parallel "${PARALLEL:-1}" --decks "${DECK:-kok,bukubu,kok-rp,bushin,red,kok-rp-dakki,bushin-crusade,hitomi,green,blue}" --name "${NAME:-[AI] Emperor}" --ckpt "$CKPT" \
  --server "${RANKED_SERVER_URL:-wss://the-fool.fly.dev/}" --think-ms "${THINK_MS:-200}" --pause-sec "${PAUSE_SEC:-5}" -- "$@"
