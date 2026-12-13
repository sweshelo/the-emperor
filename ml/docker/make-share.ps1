# 協力者ごとに新しい出力先を指定する。既存の学習結果を上書きしない。
param(
  [Parameter(Mandatory = $true)][string]$Dest,
  [string]$Seed = 'bc-v3/latest.pt'
)
$ErrorActionPreference = 'Stop'
$Ml = Split-Path $PSScriptRoot
$Dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dest)
if ((Test-Path -LiteralPath $Dest) -or (Test-Path -LiteralPath "$Dest.zip")) {
  throw "新しいフォルダ名を指定してください: $Dest"
}
$source = Join-Path $Ml "runs\$Seed"
if ($Seed -notmatch '^[a-zA-Z0-9_-]+([/\\][a-zA-Z0-9_-]+)*\.pt$' -or !(Test-Path -LiteralPath $source -PathType Leaf)) {
  throw "ml/runs 内の .pt を指定してください: $Seed"
}
$cards = 'cards.json', 'cards-emb.npy', 'cards-emb.json'
foreach ($file in $cards) {
  if (!(Test-Path -LiteralPath "$Ml\cards\$file")) { throw "ml/cards/$file がありません" }
}
Copy-Item -LiteralPath "$PSScriptRoot\dist" -Destination $Dest -Recurse
foreach ($dir in 'cards','seed','runs','data') {
  New-Item -ItemType Directory -Path "$Dest\$dir" | Out-Null
}
foreach ($file in $cards) { Copy-Item -LiteralPath "$Ml\cards\$file" -Destination "$Dest\cards" }
$hash = (Get-FileHash -LiteralPath $source).Hash
Copy-Item -LiteralPath $source -Destination "$Dest\seed\latest.pt"
if ($hash -ne (Get-FileHash -LiteralPath "$Dest\seed\latest.pt").Hash) {
  throw 'コピー中にモデルが変化しました。保存済みの bc_XXXX.pt を指定してください'
}
"ml/runs/$Seed SHA256 $hash" | Set-Content "$Dest\seed\source.txt"
Compress-Archive -Path "$Dest\*" -DestinationPath "$Dest.zip"
Get-FileHash -LiteralPath "$Dest.zip" | Format-List
