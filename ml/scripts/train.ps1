<#
.SYNOPSIS
  PPO 学習。初回は模倣学習のチェックポイント（BC）から始め、2 回目以降は出力先の続きから再開する。

.DESCRIPTION
  それ以外の引数（--lr 1e-4 など）は train.py にそのまま渡す。
  各値は同名の環境変数（OUT, BC, ITERS, HOURS, WORKERS, GAMES, DECKS, MIX, EVAL, EVAL_EVERY, EVAL_GAMES）でも指定できる。

.EXAMPLE
  .\ml\scripts\train.ps1 -Hours 12
.EXAMPLE
  .\ml\scripts\train.ps1 -Out ml/runs/ppo2 -Hours 12 --lr 1e-4
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$Out = '',        # 出力先（既定 ml/runs/ppo）。latest.pt があれば続きから
  [string]$BC = '',         # 初回の出発点（既定 ml/runs/bc/latest.pt）。none で乱数初期化から
  [int]$Iters = 0,          # イテレーション数の上限（既定 1000）
  [double]$Hours = -1,      # この時間で打ち切る（既定 0 = 無制限）
  [int]$Workers = 0,        # 対戦ワーカー数（既定 CPU コア数-2、最大 12）
  [int]$Games = 0,          # 1 イテレーション・1 ワーカーあたりの試合数（既定 11）
  [string]$Decks = '',      # モデルのデッキ（既定 red,green）。規定のデッキ・pool・台帳のセットか ml/data/<名前>.json のプール・<プール>/<デッキ名>、末尾の *N で重み
  [string]$Mix = '',        # イテレーションごとに順に使う相手（既定 self,self,routine,routine-green）
  [string]$Eval = '',       # 定期評価の相手
  [int]$EvalEvery = 0,      # 評価の間隔（既定 20）
  [int]$EvalGames = 0,      # 評価の 1 ワーカーあたりの試合数（既定 10）
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
. (Join-Path $PSScriptRoot 'common.ps1')
Enter-Repo
try {
  $Py = Get-Py

  if (-not $Out) { $Out = Get-EnvOr 'OUT' 'ml/runs/ppo' }
  if (-not $BC) { $BC = Get-EnvOr 'BC' 'ml/runs/bc/latest.pt' }
  if ($Iters -le 0) { $Iters = [int](Get-EnvOr 'ITERS' 1000) }
  if ($Hours -lt 0) { $Hours = [double](Get-EnvOr 'HOURS' 0) }
  if ($Workers -le 0) { $Workers = [int](Get-EnvOr 'WORKERS' (Get-DefaultWorkers)) }
  if ($Games -le 0) { $Games = [int](Get-EnvOr 'GAMES' 11) }
  if (-not $Decks) { $Decks = Get-EnvOr 'DECKS' 'red,green' }
  if (-not $Mix) { $Mix = Get-EnvOr 'MIX' 'self,self,routine,routine-green' }
  if (-not $Eval) { $Eval = Get-EnvOr 'EVAL' 'greedy,routine:red,routine-green:green,routine:green,routine-green:red' }
  if ($EvalEvery -le 0) { $EvalEvery = [int](Get-EnvOr 'EVAL_EVERY' 20) }
  if ($EvalGames -le 0) { $EvalGames = [int](Get-EnvOr 'EVAL_GAMES' 10) }

  $start = @()
  $latest = Join-Path $Out 'latest.pt'
  if (Test-Path -LiteralPath $latest) {
    Write-Host "==> $latest から再開します"
    $start = @('--auto-resume')
  } elseif ($BC -ne 'none' -and (Test-Path -LiteralPath $BC)) {
    Write-Host "==> 模倣学習のチェックポイント $BC から始めます"
    $start = @('--resume', $BC)
  } else {
    Write-Host '==> 模倣学習のチェックポイントが無いので、乱数初期化から始めます（先に ml\scripts\bc.ps1 を推奨）'
  }

  New-Item -ItemType Directory -Force -Path $Out | Out-Null
  $argList = @('ml/python/train.py', '--out', $Out, '--iters', $Iters, '--hours', $Hours,
    '--workers', $Workers, '--games', $Games, '--model-decks', $Decks,
    '--opponent', 'mix', '--mix', $Mix, '--eval-opponents', $Eval, '--eval-every', $EvalEvery, '--eval-games', $EvalGames) +
    $start + @($Rest)
  Invoke-Native $Py $argList -Log (Join-Path $Out 'console.log')
} finally {
  Exit-Repo
}
