#!/usr/bin/env bash
# trainer コンテナの入口。共有フォルダの config/train.env（compose の env_file）に従って学習する。
#   MODE=ppo  ml/scripts/train.sh（既定。出力 OUT、既定 ml/runs/ppo）
#   MODE=bc   ml/scripts/bc.sh（出力 OUT、既定 ml/runs/bc）
#   EXTRA_ARGS  Python 側に渡す追加の引数（例: --lr 5e-5）
# その他の設定（HOURS・ITERS・DECKS・MIX・EVAL など）は各スクリプトの環境変数をそのまま使う。
#
# 同じ設定の学習が一度最後まで終わっていれば、コンテナが再起動しても（PC の再起動など）やり直さずに待機する。
# 設定（train.env）を変えるか RUN_ID を変えると、次に起動したときに続きから学習する。
set -uo pipefail
cd /app

MODE=${MODE:-ppo}
case "$MODE" in
  ppo) SCRIPT=ml/scripts/train.sh; OUT=${OUT:-ml/runs/ppo} ;;
  bc) SCRIPT=ml/scripts/bc.sh; OUT=${OUT:-ml/runs/bc} ;;
  *)
    echo "[trainer] MODE は ppo か bc です（いまは $MODE）。config/train.env を直してください" >&2
    exec sleep infinity
    ;;
esac
export OUT

if [ ! -s "$OUT/latest.pt" ] && [ "${BC:-}" != none ] && [ ! -s "${BC:-}" ]; then
  echo "[trainer] 開始用モデルがありません。ZIP の seed/latest.pt と config/train.env の BC を確認してください" >&2
  exec sleep infinity
fi

# 設定の指紋（train.env で使う変数だけ）
KEY=$(env | grep -E '^(MODE|OUT|BC|ITERS|ROUNDS|HOURS|WORKERS|GAMES|DECKS|MIX|EVAL|EVAL_EVERY|EVAL_GAMES|ML_DECKS|FRESH|EXTRA_ARGS|RUN_ID)=' \
  | sort | sha1sum | cut -c1-12)
DONE="$OUT/.done"

if [ -f "$DONE" ] && [ "$(cat "$DONE")" = "$KEY" ]; then
  echo "[trainer] この設定の学習は終わっています（$OUT）。新しい学習は config/train.env の更新を待ってください" >&2
  exec sleep infinity
fi

mkdir -p "$OUT"
rm -f "$DONE"
echo "[trainer] $(date '+%F %T') 学習を始めます: MODE=$MODE OUT=$OUT" >&2
# shellcheck disable=SC2086  # EXTRA_ARGS は空白で区切って渡す
bash "$SCRIPT" ${EXTRA_ARGS:-}
status=$?
if [ "$status" -eq 0 ]; then
  echo "$KEY" > "$DONE"
  echo "[trainer] $(date '+%F %T') 学習が終わりました（$OUT）" >&2
  exec sleep infinity
fi
echo "[trainer] $(date '+%F %T') 学習が異常終了しました（終了コード $status）。1 分後にやり直します" >&2
sleep 60
exit "$status"
