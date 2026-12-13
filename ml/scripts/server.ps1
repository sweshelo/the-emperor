<#
.SYNOPSIS
  対戦サーバ（the-fool）を手元で起動する。play.ps1 の接続先（既定 ws://localhost:5000）になる。

.DESCRIPTION
  人が遊ぶにはブラウザのクライアント（the-magician）を別に起動し、このサーバにつなぐ。
  試合の記録（学習用。ml/docs/live-learning.md）は既定で ml/data/matches/ に残す。-NoRecord で記録しない
  （環境変数 MATCH_RECORD_DIR で記録先を変えられる）。

.EXAMPLE
  .\ml\scripts\server.ps1
.EXAMPLE
  .\ml\scripts\server.ps1 -Port 5001
#>
[CmdletBinding(PositionalBinding = $false)]
param([int]$Port = 0, [switch]$NoRecord)
. (Join-Path $PSScriptRoot 'common.ps1')
Enter-Repo
try {
  if ($Port -le 0) { $Port = [int](Get-EnvOr 'PORT' 5000) }
  $env:PORT = "$Port"
  if ($NoRecord) {
    Remove-Item Env:MATCH_RECORD_DIR -ErrorAction SilentlyContinue
  } else {
    if (-not $env:MATCH_RECORD_DIR) { $env:MATCH_RECORD_DIR = Join-Path $Root 'ml/data/matches' }
    Write-Host "試合の記録: $env:MATCH_RECORD_DIR"
  }
  Push-Location (Join-Path $Root 'the-fool')
  try { Invoke-Native 'bun' @('run', 'src/index.ts') } finally { Pop-Location }
} finally {
  Exit-Repo
}
