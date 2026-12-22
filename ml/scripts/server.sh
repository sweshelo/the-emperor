#!/usr/bin/env bash
# 対戦サーバ（the-fool）を手元で起動する。play.sh の接続先（既定 ws://localhost:5000）になる。
#
#   ml/scripts/server.sh            # PORT=5000
#   PORT=5001 ml/scripts/server.sh
# 人が遊ぶにはブラウザのクライアント（the-magician）を別に起動し、このサーバにつなぐ。
# 試合の記録（学習用。ml/docs/live-learning.md）は既定で ml/data/matches/ に残す。MATCH_RECORD_DIR= （空）で記録しない。
source "$(dirname "$0")/common.sh"

export PORT=${PORT:-5000}
export MATCH_RECORD_DIR=${MATCH_RECORD_DIR-$ROOT/ml/data/matches}
[ -n "$MATCH_RECORD_DIR" ] && echo "試合の記録: $MATCH_RECORD_DIR"
cd the-fool
run bun run src/index.ts
