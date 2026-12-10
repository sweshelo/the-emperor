#!/usr/bin/env bash
# 対戦サーバのルームに AI を参加させる。
#
#   ml/scripts/play.sh [model|routine|routine-green|routine-hitomi|routine-blue|routine-generic|greedy|random] [ルームID] [追加の引数...]
#
#   model（既定）    学習済みモデル。CKPT（既定 ml/runs/ppo/latest.pt、無ければ bc）を使う
#   routine          規定の赤単ルーチン（routine-noise で性格を抽選）
#   routine-green    規定の緑単ルーチン（routine-green-noise で性格を抽選）
#   routine-hitomi   規定のヒトミデメテルのルーチン（routine-hitomi-noise で性格を抽選）
#   routine-blue     規定の青単ルーチン（routine-blue-noise で性格を抽選）
#   routine-generic  汎用ルーチン。デッキは ml/data/decks-2.json から抽選（--deck-name 名前 で固定、--deck で別のプール）。
#                    判断の理由つきのログを ml/runs/live/ に保存する（routine-generic-noise で性格を抽選）
#   greedy / random  モデルなしで接続を試す
# ルーム ID を省略すると、ルームを作って ID を表示し、相手の参加を待つ。
#
# 環境変数:
#   CKPT=...             モデルのチェックポイント
#   DECK=red             モデルのデッキ（規定のデッキ red / green / hitomi / blue。ML_DECKS のプールの名前も可）
#   NAME=...             表示名（既定 model なら ML、ルーチンなら ルーチン）
#   GAME_SERVER_URL=ws://localhost:5000
#   SAMPLE=1             最善手ではなく方策の確率に従って選ぶ
#   SEARCH=1             試合中にメインの合法手をすべて影 Core で試し、相手の次の手番まで進めて比べてから選ぶ（--search）
#                        ＋明らかな悪手を直す（--guard）。有利さの式は ml/runs/potential/coef.json（無ければ既定の式）。
#                        探索の設定は引数で: --search-samples 2 --search-steps 10 --search-max 0 --search-budget-ms 10000
#                        （旧来の、同じ種類の中でカードだけ選び直す評価器は --eval）
# 例: ml/scripts/play.sh model abcd1234
#     DECK=green ml/scripts/play.sh            # 緑単のモデルがルームを作って待つ
#     ml/scripts/play.sh routine-green abcd1234 # 緑単ルーチンを参加させる
#     ml/scripts/play.sh routine-blue abcd1234  # 青単（テトラ海洋）ルーチンを参加させる
source "$(dirname "$0")/common.sh"

POLICY=model
case "${1:-}" in
  model | routine* | greedy | random) POLICY=$1; shift ;;
esac
ROOM=()
if [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; then ROOM=(--room "$1"); shift; fi

if [ "$POLICY" = "model" ]; then
  CKPT=${CKPT:-}
  if [ -z "$CKPT" ]; then
    for c in ml/runs/ppo/latest.pt ml/runs/bc/latest.pt; do
      if [ -f "$c" ]; then CKPT=$c; break; fi
    done
  fi
  [ -f "$CKPT" ] || { echo "チェックポイントが見つかりません: ${CKPT:-（未指定）}（CKPT=... で指定）" >&2; exit 1; }
  EXTRA=()
  [ -n "${SAMPLE:-}" ] && EXTRA=(--sample)
  [ -n "${SEARCH:-}" ] && EXTRA+=(--search --guard)
  run "$PY" ml/python/play_live.py --ckpt "$CKPT" ${EXTRA[@]+"${EXTRA[@]}"} \
    --deck-name "${DECK:-red}" --name "${NAME:-ML}" ${ROOM[@]+"${ROOM[@]}"} "$@"
else
  DEFAULT_NAME=ルーチン
  case "$POLICY" in greedy | random) DEFAULT_NAME=$POLICY ;; esac
  DECK_ARGS=()
  case "$POLICY" in routine-generic*) [ -n "${DECK:-}" ] && DECK_ARGS=(--deck-name "$DECK") ;; esac
  run bun run ml/src/live/main.ts --policy "$POLICY" --name "${NAME:-$DEFAULT_NAME}" ${DECK_ARGS[@]+"${DECK_ARGS[@]}"} ${ROOM[@]+"${ROOM[@]}"} "$@"
fi
