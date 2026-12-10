#!/usr/bin/env bash
# PPO 学習。初回は模倣学習のチェックポイント（BC）から始め、2 回目以降は OUT の続きから再開する。
#
#   ml/scripts/train.sh [train.py に渡す追加の引数...]
#
# 環境変数（すべて省略可）:
#   OUT=ml/runs/ppo                 出力先。ここに latest.pt があれば続きから
#   BC=ml/runs/bc/latest.pt         初回の出発点。無ければ乱数初期化から（BC=none でも同じ）
#   ITERS=1000                      イテレーション数の上限
#   HOURS=0                         この時間で打ち切る（0 は無制限）
#   WORKERS=自動 / GAMES=11         対戦ワーカー数と、1 ワーカーあたりの試合数
#   DECKS=red,green                 モデルのデッキ。規定のデッキ（ml/src/named-decks.ts の名前）、pool（ML_DECKS）、
#                                   ml/data/<名前>.json のプール、<プール>/<デッキ名>。末尾の *N で重み
#   MIX=self,self,routine,routine-green   イテレーションごとに順に使う相手
#   EVAL=greedy,routine:red,routine-green:green,routine:green,routine-green:red   定期評価の相手
#   EVAL_EVERY=20 / EVAL_GAMES=10   評価の間隔と、1 ワーカーあたりの試合数
# 例: OUT=ml/runs/ppo2 HOURS=12 ml/scripts/train.sh --lr 1e-4
# 多デッキ（規定の 4 つ＋手本用のプール。汎用ルーチンはモデルと同じデッキで戦う）:
#   ML_DECKS=ml/data/decks-2-holdout.json DECKS=red,green,hitomi,blue,decks-2-train*4 \
#   MIX=self,routine-generic@mirror,routine,routine-green,routine-hitomi,routine-blue,routine-generic@mirror \
#   EVAL=routine:red,routine-green:green,routine-hitomi:hitomi,routine-blue:blue,routine-generic@mirror:decks-2-holdout \
#   ml/scripts/train.sh
source "$(dirname "$0")/common.sh"

OUT=${OUT:-ml/runs/ppo}
BC=${BC:-ml/runs/bc/latest.pt}
ITERS=${ITERS:-1000}
HOURS=${HOURS:-0}
WORKERS=${WORKERS:-$(default_workers)}
GAMES=${GAMES:-11}
DECKS=${DECKS:-red,green}
MIX=${MIX:-self,self,routine,routine-green}
EVAL=${EVAL:-greedy,routine:red,routine-green:green,routine:green,routine-green:red}
EVAL_EVERY=${EVAL_EVERY:-20}
EVAL_GAMES=${EVAL_GAMES:-10}

START=()
if [ -f "$OUT/latest.pt" ]; then
  echo "==> $OUT/latest.pt から再開します" >&2
  START=(--auto-resume)
elif [ "$BC" != "none" ] && [ -f "$BC" ]; then
  echo "==> 模倣学習のチェックポイント $BC から始めます" >&2
  START=(--resume "$BC")
else
  echo "==> 模倣学習のチェックポイントが無いので、乱数初期化から始めます（先に ml/scripts/bc.sh を推奨）" >&2
fi

mkdir -p "$OUT"
run "$PY" ml/python/train.py --out "$OUT" --iters "$ITERS" --hours "$HOURS" \
  --workers "$WORKERS" --games "$GAMES" --model-decks "$DECKS" \
  --opponent mix --mix "$MIX" --eval-opponents "$EVAL" --eval-every "$EVAL_EVERY" --eval-games "$EVAL_GAMES" \
  ${START[@]+"${START[@]}"} "$@" 2>&1 | tee -a "$OUT/console.log"
