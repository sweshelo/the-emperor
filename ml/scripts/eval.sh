#!/usr/bin/env bash
# 規定のデッキでルーチンと戦わせた対戦表を出す（ミラーのマスが腕前の比較。目標 50%）。
#
#   ml/scripts/eval.sh [チェックポイント] [eval_suite.py に渡す追加の引数...]
#
# チェックポイントの既定は ml/runs/ppo/latest.pt（無ければ ml/runs/bc/latest.pt）。
# 環境変数: GAMES=50（1 マス・1 ワーカーあたり）, WORKERS=自動
# 結果は <チェックポイントのディレクトリ>/eval-<時刻>.json にも保存する。
source "$(dirname "$0")/common.sh"

CKPT=""
if [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; then CKPT=$1; shift; fi
if [ -z "$CKPT" ]; then
  for c in ml/runs/ppo/latest.pt ml/runs/bc/latest.pt; do
    if [ -f "$c" ]; then CKPT=$c; break; fi
  done
fi
[ -f "$CKPT" ] || { echo "チェックポイントが見つかりません: ${CKPT:-（未指定）}" >&2; exit 1; }

GAMES=${GAMES:-50}
WORKERS=${WORKERS:-$(default_workers)}
run "$PY" ml/python/eval_suite.py --ckpt "$CKPT" --games "$GAMES" --workers "$WORKERS" \
  --out "$(dirname "$CKPT")/eval-$(date +%Y%m%d-%H%M%S).json" "$@"
