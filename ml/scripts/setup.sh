#!/usr/bin/env bash
# ml/ の依存関係をセットアップする（Linux / WSL / macOS / Windows の Git Bash）。
#
#   ml/scripts/setup.sh          # CPU 版 PyTorch を ml/.venv に入れる
#   ml/scripts/setup.sh --cuda   # CUDA 版 PyTorch を ml/.venv-cuda に入れる（GPU で学習する場合）
#
# - the-fool（サブモジュール）と ml/ の依存を入れる
# - Python の仮想環境を作り、PyTorch を入れる
#   （Ubuntu 23.04 以降はシステムの pip に直接入れられないため、必ず仮想環境を使う）
# - カードの特徴表（ml/cards/cards.json）とテキスト埋め込み（ml/cards/cards-emb.npy）を作る
#
# 環境変数:
#   TORCH_INDEX_URL   PyTorch の取得元（既定 CPU 版。--cuda なら cu124）
#   TEXT_BACKEND      テキスト埋め込み: st（事前学習済みモデル、既定）/ hash（簡易版）/ none（作らない）
#                     模倣学習と PPO で同じ埋め込みを使うこと（途中で作り直さない）
# uv があれば uv を、無ければ python -m venv を使う。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

VENV="ml/.venv"
TORCH_INDEX_URL="${TORCH_INDEX_URL:-https://download.pytorch.org/whl/cpu}"
if [ "${1:-}" = "--cuda" ]; then
  VENV="ml/.venv-cuda"
  TORCH_INDEX_URL="${CUDA_INDEX_URL:-https://download.pytorch.org/whl/cu124}"
fi
TEXT_BACKEND="${TEXT_BACKEND:-st}"

echo "==> サブモジュールと Bun の依存"
git submodule update --init --recursive
bun install --ignore-scripts
(cd the-fool && bun install --ignore-scripts)

echo "==> Python 仮想環境 ($VENV)"
if command -v uv >/dev/null 2>&1; then
  [ -d "$VENV" ] || uv venv "$VENV"
else
  PY3=$(command -v python3 || command -v python)
  [ -d "$VENV" ] || "$PY3" -m venv "$VENV"
fi
PY="$VENV/bin/python"
[ -x "$PY" ] || PY="$VENV/Scripts/python.exe"
pip_install() {
  if command -v uv >/dev/null 2>&1; then uv pip install --python "$PY" "$@"; else "$PY" -m pip install "$@"; fi
}
command -v uv >/dev/null 2>&1 || "$PY" -m pip install --upgrade pip
pip_install --index-url "$TORCH_INDEX_URL" torch
pip_install -r ml/python/requirements.txt
"$PY" -c "import torch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())"

echo "==> カードの特徴表"
bun run ml/tools/export-cards.ts

if [ "$TEXT_BACKEND" != "none" ] && [ ! -f ml/cards/cards-emb.npy ]; then
  echo "==> カードテキストの埋め込み ($TEXT_BACKEND)"
  if [ "$TEXT_BACKEND" = "st" ]; then
    if pip_install -q sentence-transformers && "$PY" ml/python/embed_cards.py --backend st; then
      :
    else
      echo "st の埋め込みに失敗したので hash で作ります" >&2
      "$PY" ml/python/embed_cards.py --backend hash
    fi
  else
    "$PY" ml/python/embed_cards.py --backend hash
  fi
fi

echo "==> 完了。ml/scripts/ のスクリプトはこの venv の Python を自動で使います（PY=... で上書き可）"
