# ml/scripts/*.sh から source する共通部分。単体では実行しない。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# Python の選び方: 環境変数 PY > CUDA 版の venv > CPU 版の venv（Linux と Windows の Git Bash の両方）
if [ -z "${PY:-}" ]; then
  for c in ml/.venv-cuda/bin/python ml/.venv-cuda/Scripts/python.exe ml/.venv/bin/python ml/.venv/Scripts/python.exe; do
    if [ -x "$c" ]; then PY="$c"; break; fi
  done
fi
if [ -z "${PY:-}" ]; then
  echo "Python の仮想環境が見つかりません。先に ml/scripts/setup.sh を実行してください" >&2
  exit 1
fi

# ワーカー数の既定: CPU コア数 - 2（推論・学習の Python に 2 コア残す）。最大 12（それ以上は頭打ち）
default_workers() {
  local n
  n=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
  n=$(( n - 2 )); [ "$n" -lt 1 ] && n=1; [ "$n" -gt 12 ] && n=12
  echo "$n"
}

# 実行するコマンドを表示してから実行する
run() {
  echo "+ $*" >&2
  "$@"
}
