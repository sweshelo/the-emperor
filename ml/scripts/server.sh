#!/usr/bin/env bash
# 対戦サーバ（the-fool）を手元で起動する。play.sh の接続先（既定 ws://localhost:5000）になる。
#
#   ml/scripts/server.sh            # PORT=5000
#   PORT=5001 ml/scripts/server.sh
# 人が遊ぶにはブラウザのクライアント（the-magician）を別に起動し、このサーバにつなぐ。
source "$(dirname "$0")/common.sh"

export PORT=${PORT:-5000}
cd the-fool
run bun run src/index.ts
