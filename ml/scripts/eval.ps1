<#
.SYNOPSIS
  規定のデッキでルーチンと戦わせた対戦表を出す（ミラーのマスが腕前の比較。目標 50%）。

.DESCRIPTION
  チェックポイントの既定は ml/runs/ppo/latest.pt（無ければ ml/runs/bc/latest.pt）。
  結果は <チェックポイントのディレクトリ>/eval-<時刻>.json にも保存する。
  それ以外の引数（--decks red など）は eval_suite.py にそのまま渡す。

.EXAMPLE
  .\ml\scripts\eval.ps1
.EXAMPLE
  .\ml\scripts\eval.ps1 ml/runs/ppo/latest.pt -Games 100 --decks red
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [Parameter(Position = 0)][string]$Ckpt = '',
  [int]$Games = 0,      # 1 マス・1 ワーカーあたりの試合数（既定 50）
  [int]$Workers = 0,    # 対戦ワーカー数（既定 CPU コア数-2、最大 12）
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
. (Join-Path $PSScriptRoot 'common.ps1')
Enter-Repo
try {
  $Py = Get-Py

  if (Test-Flag $Ckpt) { $Rest = @($Ckpt) + @($Rest); $Ckpt = '' }
  if (-not $Ckpt) { $Ckpt = Find-Checkpoint @('ml/runs/ppo/latest.pt', 'ml/runs/bc/latest.pt') }
  if (-not $Ckpt -or -not (Test-Path -LiteralPath $Ckpt)) {
    Write-Host "チェックポイントが見つかりません: $Ckpt" -ForegroundColor Red
    exit 1
  }
  if ($Games -le 0) { $Games = [int](Get-EnvOr 'GAMES' 50) }
  if ($Workers -le 0) { $Workers = [int](Get-EnvOr 'WORKERS' (Get-DefaultWorkers)) }

  $outJson = Join-Path (Split-Path -Parent $Ckpt) ('eval-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
  $argList = @('ml/python/eval_suite.py', '--ckpt', $Ckpt, '--games', $Games, '--workers', $Workers, '--out', $outJson) + @($Rest)
  Invoke-Native $Py $argList
} finally {
  Exit-Repo
}
