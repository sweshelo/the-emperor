# ml/scripts/*.ps1 から dot-source する共通部分。単体では実行しない。
# Windows PowerShell 5.1 と PowerShell 7 の両方で動くように書いている。
$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

# リポジトリのルートに移り、Python / Bun の日本語出力が化けないように UTF-8 にそろえる。
# 終わったら Exit-Repo で元のディレクトリと文字コードに戻す（各スクリプトの finally で呼ぶ）
function Enter-Repo {
  $script:SavedEncoding = [Console]::OutputEncoding
  Push-Location $Root
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $script:OutputEncoding = [System.Text.Encoding]::UTF8
  $env:PYTHONUTF8 = '1'
  $env:PYTHONIOENCODING = 'utf-8'
  $env:PYTHONUNBUFFERED = '1'   # パイプ越しでも進捗をすぐ表示する
}
function Exit-Repo {
  Pop-Location
  if ($script:SavedEncoding) { [Console]::OutputEncoding = $script:SavedEncoding }
}

# 環境変数があればその値、無ければ既定値
function Get-EnvOr([string]$Name, $Default) {
  $v = [Environment]::GetEnvironmentVariable($Name)
  if ($v) { return $v }
  return $Default
}

# Python の選び方: 環境変数 PY > CUDA 版の venv > CPU 版の venv
function Get-Py {
  if ($env:PY) { return $env:PY }
  foreach ($c in @('ml\.venv-cuda\Scripts\python.exe', 'ml\.venv\Scripts\python.exe', 'ml/.venv-cuda/bin/python', 'ml/.venv/bin/python')) {
    if (Test-Path -LiteralPath $c) { return (Resolve-Path -LiteralPath $c).Path }
  }
  Write-Host 'Python の仮想環境が見つかりません。先に ml\scripts\setup.ps1 を実行してください' -ForegroundColor Red
  exit 1
}

# ワーカー数の既定: CPU の論理コア数 - 2（推論・学習の Python に 2 コア残す）。最大 12（それ以上は頭打ち）
function Get-DefaultWorkers {
  $n = [Environment]::ProcessorCount - 2
  if ($n -lt 1) { $n = 1 }
  if ($n -gt 12) { $n = 12 }
  return $n
}

# 先頭が -- の引数（Python 側に渡すもの）を、位置引数として誤って受け取っていないか
function Test-Flag([string]$s) { return $s -and $s.StartsWith('-') }

# 最初に見つかったチェックポイント
function Find-Checkpoint([string[]]$Candidates) {
  foreach ($c in $Candidates) { if (Test-Path -LiteralPath $c) { return $c } }
  return $null
}

# 外部コマンドを表示してから実行する。-Log を付けると標準出力をファイルにも追記する。
# 失敗（終了コードが 0 以外）したらスクリプトもその終了コードで終わる。
function Invoke-Native {
  param([string]$Exe, [string[]]$ArgList = @(), [string]$Log = '')
  $ArgList = @($ArgList | Where-Object { $null -ne $_ -and $_ -ne '' })
  Write-Host ('+ ' + $Exe + ' ' + ($ArgList -join ' ')) -ForegroundColor DarkGray
  if ($Log) {
    & $Exe @ArgList | ForEach-Object {
      Write-Host $_
      Add-Content -LiteralPath $Log -Value $_ -Encoding UTF8
    }
  } else {
    & $Exe @ArgList
  }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
