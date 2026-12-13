<#
.SYNOPSIS
協力者と共有するフォルダ（Google ドライブの COJ-AI など）に、配布物とデータを並べる（開発者用）。

.DESCRIPTION
次のものを -Dest に置く。何度実行してもよい（上書きする）。
  ml/docker/dist/*   compose.yml・.bat・説明。config/train.env は既にあれば上書きしない（-Force で上書き）
  ml/cards           カードの特徴表と埋め込み（手元のチェックポイントと同じものを使わせるため）
  ml/data            デッキの台帳など（archive/ は除く）。公開イメージには入れないので、ここで渡す
  -Checkpoints       ml/runs からの相対パスのチェックポイント（学習の出発点・対戦相手）。runs/ の同じ場所に置く
runs/ の中の既存のファイル（協力者の学習の結果）は消さない。

.EXAMPLE
.\ml\docker\make-share.ps1 -Dest "$HOME\My Drive\COJ-AI" -Checkpoints bc-chinju/latest.pt,ppo-chinju/best.pt
#>
param(
  [Parameter(Mandatory = $true)][string]$Dest,
  [string[]]$Checkpoints = @(),
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Ml = Join-Path $Root 'ml'

New-Item -ItemType Directory -Force -Path $Dest | Out-Null
foreach ($d in 'config', 'runs', 'data', 'cards') { New-Item -ItemType Directory -Force -Path (Join-Path $Dest $d) | Out-Null }

Write-Host '==> 配布物（compose.yml・.bat・説明）'
Get-ChildItem (Join-Path $PSScriptRoot 'dist') -File | Copy-Item -Destination $Dest -Force
$envDest = Join-Path $Dest 'config\train.env'
if ($Force -or -not (Test-Path $envDest)) {
  Copy-Item (Join-Path $PSScriptRoot 'dist\config\train.env') $envDest -Force
} else {
  Write-Host "    config\train.env は既にあるので残します（-Force で上書き）"
}

Write-Host '==> カードの特徴表と埋め込み（ml/cards）'
foreach ($f in 'cards.json', 'cards-emb.npy', 'cards-emb.json') {
  if (-not (Test-Path (Join-Path $Ml "cards\$f"))) { throw "ml/cards/$f がありません。先に ml/scripts/setup.ps1 を実行してください" }
}
Copy-Item (Join-Path $Ml 'cards\*') (Join-Path $Dest 'cards') -Recurse -Force

Write-Host '==> デッキの台帳など（ml/data。archive は除く）'
Get-ChildItem (Join-Path $Ml 'data') | Where-Object { $_.Name -ne 'archive' } |
  Copy-Item -Destination (Join-Path $Dest 'data') -Recurse -Force

foreach ($c in $Checkpoints) {
  $src = Join-Path $Ml "runs\$c"
  if (-not (Test-Path $src)) { throw "チェックポイントがありません: ml/runs/$c" }
  $to = Join-Path $Dest "runs\$c"
  New-Item -ItemType Directory -Force -Path (Split-Path $to) | Out-Null
  Write-Host "==> チェックポイント runs/$c"
  Copy-Item $src $to -Force
}

Write-Host "完了: $Dest"
Write-Host '学習の内容は config\train.env で決まります。BC= に書いた出発点のチェックポイントを -Checkpoints で置いたか確認してください。'
