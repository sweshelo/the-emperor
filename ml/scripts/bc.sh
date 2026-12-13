#!/usr/bin/env bash
# 模倣学習（ルーチン同士の試合を手本にする）。train.sh の出発点になるチェックポイントを作る。
#
#   ml/scripts/bc.sh [bc.py に渡す追加の引数...]
#
# 環境変数（すべて省略可）:
#   OUT=ml/runs/bc      出力先。ここに latest.pt があれば続きから（FRESH=1 で最初から）
#   ROUNDS=40           手本を集めて学習する回数
#   WORKERS=自動        対戦ワーカー数（既定 CPU コア数-2、最大 12）
#   GAMES=8             1 回・1 ワーカーあたりの手本の試合数
#   HOURS=0             この時間で打ち切る（0 は無制限）
# 例: ROUNDS=60 ml/scripts/bc.sh --eval-every 10
source "$(dirname "$0")/common.sh"

OUT=${OUT:-ml/runs/bc}
ROUNDS=${ROUNDS:-40}
WORKERS=${WORKERS:-$(default_workers)}
GAMES=${GAMES:-8}
HOURS=${HOURS:-0}

RESUME=()
if [ -z "${FRESH:-}" ] && [ -f "$OUT/latest.pt" ]; then
  echo "==> $OUT/latest.pt から続けます（最初からなら FRESH=1）" >&2
  RESUME=(--resume "$OUT/latest.pt")
elif [ -z "${FRESH:-}" ] && [ -n "${BC:-}" ]; then
  echo "==> 配布された $BC から続けます" >&2
  RESUME=(--resume "$BC")
fi

mkdir -p "$OUT"
run "$PY" ml/python/bc.py --out "$OUT" --rounds "$ROUNDS" --workers "$WORKERS" --games "$GAMES" \
  --hours "$HOURS" ${RESUME[@]+"${RESUME[@]}"} "$@" 2>&1 | tee -a "$OUT/console.log"
