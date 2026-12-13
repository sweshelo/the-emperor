#!/usr/bin/env bash
# 対戦サーバのルームに AI を参加させる。
#
#   ml/scripts/play.sh [model|routine|routine-green|routine-hitomi|routine-blue|routine-chinju|routine-generic|greedy|random] [ルームID] [追加の引数...]
#
#   model（既定）    学習済みモデル。CKPT（既定 ml/runs/ppo/latest.pt、無ければ bc）を使う
#   routine          規定の赤単ルーチン（routine-noise で性格を抽選）
#   routine-green    規定の緑単ルーチン（routine-green-noise で性格を抽選）
#   routine-hitomi   規定のヒトミデメテルのルーチン（routine-hitomi-noise で性格を抽選）
#   routine-blue     規定の青単ルーチン（routine-blue-noise で性格を抽選）
#   routine-chinju   珍獣のルーチン（routine-chinju-noise で性格を抽選。判断の理由つきのログを ml/runs/live/ に保存）
#   routine-generic  汎用ルーチン。デッキは 台帳（ml/data/decks.jsonl）のセット decks-2 から抽選（--deck-name 名前 で固定、--deck で別のプール）。
#                    判断の理由つきのログを ml/runs/live/ に保存する（routine-generic-noise で性格を抽選）
#   routine-bushin / routine-shiseiju / routine-himiko / routine-bukubu / routine-kok
#                    デッキ専用 playbook（ml/docs/deck-routines.md）。DECK でバリエーション
#                    （bushin-crusade / shiseiju（加速装置版） / kok-rp / kok-rp-dakki）
#   greedy / random  モデルなしで接続を試す
# ルーム ID を省略すると、ルームを作って ID を表示し、相手の参加を待つ。
#
# 環境変数:
#   CKPT=...             モデルのチェックポイント
#   DECK=red             モデルのデッキ（規定のデッキ red / green / hitomi / blue。ML_DECKS のプールの名前も可）
#   NAME=...             表示名（既定 model なら ML、ルーチンなら ルーチン）
#   GAME_SERVER_URL=ws://localhost:5000
#   SAMPLE=1             最善手ではなく方策の確率に従って選ぶ
#   SEARCH=1             試合中に候補を影 Core で実際に試してから選ぶ（--eval）＋明らかな悪手を直す（--guard）。
#                        --eval は ml/runs/potential/coef.json（fit_potential.py で作る）が要る。どちらか片方だけなら
#                        引数に --guard / --eval を直接書く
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
  [ -n "${SEARCH:-}" ] && EXTRA+=(--eval --guard)
  run "$PY" ml/python/play_live.py --ckpt "$CKPT" ${EXTRA[@]+"${EXTRA[@]}"} \
    --deck-name "${DECK:-red}" --name "${NAME:-ML}" ${ROOM[@]+"${ROOM[@]}"} "$@"
else
  DEFAULT_NAME=ルーチン
  case "$POLICY" in greedy | random) DEFAULT_NAME=$POLICY ;; esac
  DECK_ARGS=()
  case "$POLICY" in routine-generic* | routine-bushin* | routine-shiseiju* | routine-himiko* | routine-bukubu* | routine-kok*)
    [ -n "${DECK:-}" ] && DECK_ARGS=(--deck-name "$DECK") ;;
  esac
  run bun run ml/src/live/main.ts --policy "$POLICY" --name "${NAME:-$DEFAULT_NAME}" ${DECK_ARGS[@]+"${DECK_ARGS[@]}"} ${ROOM[@]+"${ROOM[@]}"} "$@"
fi
