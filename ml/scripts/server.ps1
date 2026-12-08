<#
.SYNOPSIS
  対戦サーバ（the-fool）を手元で起動する。play.ps1 の接続先（既定 ws://localhost:5000）になる。

.DESCRIPTION
  人が遊ぶにはブラウザのクライアント（the-magician）を別に起動し、このサーバにつなぐ。

.EXAMPLE
  .\ml\scripts\server.ps1
.EXAMPLE
  .\ml\scripts\server.ps1 -Port 5001
#>
[CmdletBinding(PositionalBinding = $false)]
param([int]$Port = 0)
. (Join-Path $PSScriptRoot 'common.ps1')
Enter-Repo
try {
  if ($Port -le 0) { $Port = [int](Get-EnvOr 'PORT' 5000) }
  $env:PORT = "$Port"
  Push-Location (Join-Path $Root 'the-fool')
  try { Invoke-Native 'bun' @('run', 'src/index.ts') } finally { Pop-Location }
} finally {
  Exit-Repo
}
