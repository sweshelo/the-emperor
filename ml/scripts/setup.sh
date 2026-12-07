#!/usr/bin/env bash
# ml/ の依存関係をセットアップする（Linux / WSL / macOS）。
#
# - the-fool（サブモジュール）の依存を入れる
# - Python の仮想環境 ml/.venv を作り、CPU 版 PyTorch を入れる
#   （Ubuntu 23.04 以降はシステムの pip に直接入れられないため、必ず仮想環境を使う）
#
# uv があれば uv を、無ければ python3 -m venv を使う。
# GPU 版 PyTorch を使いたい場合は TORCH_INDEX_URL を上書きする（例: https://download.pytorch.org/whl/cu124）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VENV="$ROOT/ml/.venv"
TORCH_INDEX_URL="${TORCH_INDEX_URL:-https://download.pytorch.org/whl/cpu}"

echo "==> the-fool の依存をインストール"
(cd "$ROOT" && git submodule update --init --recursive)
(cd "$ROOT/the-fool" && bun install --ignore-scripts)

echo "==> Python 仮想環境 ($VENV)"
if command -v uv >/dev/null 2>&1; then
  [ -d "$VENV" ] || uv venv "$VENV"
  uv pip install --python "$VENV/bin/python" --index-url "$TORCH_INDEX_URL" torch
  uv pip install --python "$VENV/bin/python" -r "$ROOT/ml/python/requirements.txt"
else
  [ -d "$VENV" ] || python3 -m venv "$VENV"
  "$VENV/bin/pip" install --upgrade pip
  "$VENV/bin/pip" install --index-url "$TORCH_INDEX_URL" torch
  "$VENV/bin/pip" install -r "$ROOT/ml/python/requirements.txt"
fi

"$VENV/bin/python" -c "import torch; print('torch', torch.__version__)"
echo "==> 完了。学習・対戦では $VENV/bin/python を使います（bun run ml:train などのスクリプトは自動で使います）"
