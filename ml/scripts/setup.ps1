<#
.SYNOPSIS
  ml/ の依存関係をセットアップする（Windows）。

.DESCRIPTION
  - サブモジュールと Bun の依存を入れる
  - Python の仮想環境を作り、PyTorch を入れる（-Cuda なら CUDA 版を ml\.venv-cuda に）
  - カードの特徴表（ml/cards/cards.json）とテキスト埋め込み（ml/cards/cards-emb.npy）を作る
  テキスト埋め込みは模倣学習と PPO で同じものを使うこと（途中で作り直さない）。
  uv があれば uv を、無ければ py -3（無ければ python）の venv を使う。

.EXAMPLE
  .\ml\scripts\setup.ps1 -Cuda
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [switch]$Cuda,                 # CUDA 版 PyTorch を ml\.venv-cuda に入れる
  [string]$TorchIndexUrl = '',   # PyTorch の取得元（既定 CPU 版。-Cuda なら cu124）
  [ValidateSet('st', 'hash', 'none')][string]$TextBackend = 'st'  # テキスト埋め込み: st（事前学習済みモデル）/ hash（簡易版）/ none
)
. (Join-Path $PSScriptRoot 'common.ps1')

Enter-Repo
try {
  function Run([string]$Exe, [string[]]$ArgList) {
    Write-Host ('+ ' + $Exe + ' ' + ($ArgList -join ' ')) -ForegroundColor DarkGray
    & $Exe @ArgList
    if ($LASTEXITCODE -ne 0) { throw "$Exe が終了コード $LASTEXITCODE で終わりました" }
  }

  $venv = 'ml\.venv'
  if (-not $TorchIndexUrl) { $TorchIndexUrl = 'https://download.pytorch.org/whl/cpu' }
  if ($Cuda) {
    $venv = 'ml\.venv-cuda'
    if ($TorchIndexUrl -like '*whl/cpu') { $TorchIndexUrl = 'https://download.pytorch.org/whl/cu124' }
  }
  $hasUv = [bool](Get-Command uv -ErrorAction SilentlyContinue)

  Write-Host '==> サブモジュールと Bun の依存'
  Run 'git' @('submodule', 'update', '--init', '--recursive')
  Run 'bun' @('install', '--ignore-scripts')
  Push-Location 'the-fool'
  try { Run 'bun' @('install', '--ignore-scripts') } finally { Pop-Location }

  Write-Host "==> Python 仮想環境 ($venv)"
  if (-not (Test-Path -LiteralPath $venv)) {
    if ($hasUv) {
      Run 'uv' @('venv', $venv)
    } elseif (Get-Command py -ErrorAction SilentlyContinue) {
      Run 'py' @('-3', '-m', 'venv', $venv)
    } else {
      Run 'python' @('-m', 'venv', $venv)
    }
  }
  $py = (Resolve-Path -LiteralPath (Join-Path $venv 'Scripts\python.exe')).Path

  function PipInstall([string[]]$PkgArgs) {
    if ($hasUv) { Run 'uv' (@('pip', 'install', '--python', $py) + $PkgArgs) }
    else { Run $py (@('-m', 'pip', 'install') + $PkgArgs) }
  }
  if (-not $hasUv) { Run $py @('-m', 'pip', 'install', '--upgrade', 'pip') }
  PipInstall @('--index-url', $TorchIndexUrl, 'torch')
  PipInstall @('-r', 'ml/python/requirements.txt')
  Run $py @('-c', "import torch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())")

  Write-Host '==> カードの特徴表'
  Run 'bun' @('run', 'ml/tools/export-cards.ts')

  if ($TextBackend -ne 'none' -and -not (Test-Path -LiteralPath 'ml/cards/cards-emb.npy')) {
    Write-Host "==> カードテキストの埋め込み ($TextBackend)"
    $done = $false
    if ($TextBackend -eq 'st') {
      try {
        PipInstall @('sentence-transformers')
        Run $py @('ml/python/embed_cards.py', '--backend', 'st')
        $done = $true
      } catch {
        Write-Host "st の埋め込みに失敗したので hash で作ります: $_" -ForegroundColor Yellow
      }
    }
    if (-not $done) { Run $py @('ml/python/embed_cards.py', '--backend', 'hash') }
  }

  Write-Host '==> 完了。ml\scripts\*.ps1 はこの venv の Python を自動で使います（環境変数 PY で上書き可）'
} finally {
  Exit-Repo
}
