<#
.SYNOPSIS
  模倣学習（ルーチン同士の試合を手本にする）。train.ps1 の出発点になるチェックポイントを作る。

.DESCRIPTION
  出力先に latest.pt があれば続きから再開する（-Fresh で最初から）。
  それ以外の引数（--eval-every 10 など）は bc.py にそのまま渡す。
  各値は同名の環境変数（OUT, ROUNDS, WORKERS, GAMES, HOURS）でも指定できる。

.EXAMPLE
  .\ml\scripts\bc.ps1 -Hours 3
.EXAMPLE
  .\ml\scripts\bc.ps1 -Rounds 60 --eval-every 10
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$Out = '',     # 出力先（既定 ml/runs/bc）
  [int]$Rounds = 0,      # 手本を集めて学習する回数（既定 40）
  [int]$Workers = 0,     # 対戦ワーカー数（既定 CPU コア数-2、最大 12）
  [int]$Games = 0,       # 1 回・1 ワーカーあたりの手本の試合数（既定 8）
  [double]$Hours = -1,   # この時間で打ち切る（既定 0 = 無制限）
  [switch]$Fresh,        # 続きがあっても最初から
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
. (Join-Path $PSScriptRoot 'common.ps1')
Enter-Repo
try {
  $Py = Get-Py

  if (-not $Out) { $Out = Get-EnvOr 'OUT' 'ml/runs/bc' }
  if ($Rounds -le 0) { $Rounds = [int](Get-EnvOr 'ROUNDS' 40) }
  if ($Workers -le 0) { $Workers = [int](Get-EnvOr 'WORKERS' (Get-DefaultWorkers)) }
  if ($Games -le 0) { $Games = [int](Get-EnvOr 'GAMES' 8) }
  if ($Hours -lt 0) { $Hours = [double](Get-EnvOr 'HOURS' 0) }

  $resume = @()
  $latest = Join-Path $Out 'latest.pt'
  if (-not $Fresh -and -not $env:FRESH -and (Test-Path -LiteralPath $latest)) {
    Write-Host "==> $latest から続けます（最初からなら -Fresh）"
    $resume = @('--resume', $latest)
  }

  New-Item -ItemType Directory -Force -Path $Out | Out-Null
  $argList = @('ml/python/bc.py', '--out', $Out, '--rounds', $Rounds, '--workers', $Workers, '--games', $Games,
    '--hours', $Hours) + $resume + @($Rest)
  Invoke-Native $Py $argList -Log (Join-Path $Out 'console.log')
} finally {
  Exit-Repo
}
