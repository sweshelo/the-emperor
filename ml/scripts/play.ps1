<#
.SYNOPSIS
  対戦サーバのルームに AI を参加させる。

.DESCRIPTION
  -Policy（1 つ目の位置引数）:
    model（既定）    学習済みモデル。-Ckpt（既定 ml/runs/ppo/latest.pt、無ければ bc）を使う
    routine          規定の赤単ルーチン（routine-noise で性格を抽選）
    routine-green    規定の緑単ルーチン（routine-green-noise で性格を抽選）
    routine-hitomi   規定のヒトミデメテルのルーチン（routine-hitomi-noise で性格を抽選）
    routine-blue     規定の青単（テトラ海洋）のルーチン（routine-blue-noise で性格を抽選）
    routine-chinju   珍獣のルーチン（台帳の chinju）。判断の理由つきのログを ml/runs/live/ に保存する（routine-chinju-noise で性格を抽選）
    routine-generic  汎用ルーチン。デッキは 台帳（ml/data/decks.jsonl）のセット decks-2 から抽選（--deck-name 名前 で固定、--deck で別のプール）。
                     判断の理由つきのログを ml/runs/live/ に保存する（routine-generic-noise で性格を抽選）
    デッキ専用 playbook（ml/docs/deck-routines.md。-noise を付けると性格を抽選。判断の理由つきのログを ml/runs/live/ に保存）:
    routine-bushin   武身（-Deck bushin-crusade でインペリアルクルセイド版）
    routine-shiseiju 四聖獣（テトラクテュス版。-Deck shiseiju で加速装置版）
    routine-himiko   卑弥呼
    routine-bukubu   ぶくぶブブ
    routine-kok      キングオブキングス（-Deck kok-rp で赤紫、kok-rp-dakki で赤紫の妲己版）
    greedy / random  モデルなしで接続を試す
  -Room（2 つ目の位置引数）を省略すると、ルームを作って ID を表示し、相手の参加を待つ。
  接続先は環境変数 GAME_SERVER_URL（既定 ws://localhost:5000）か --server。
  それ以外の引数（--think-ms 0 など）はそのまま渡す。

.EXAMPLE
  .\ml\scripts\play.ps1 model abcd1234
.EXAMPLE
  .\ml\scripts\play.ps1 -Deck green          # 緑単のモデルがルームを作って待つ
.EXAMPLE
  .\ml\scripts\play.ps1 routine-green abcd1234
.EXAMPLE
  .\ml\scripts\play.ps1 routine-blue abcd1234   # 青単（テトラ海洋）のルーチンを参加させる
.EXAMPLE
  .\ml\scripts\play.ps1 routine-chinju          # 珍獣のルーチンがルームを作って待つ
.EXAMPLE
  .\ml\scripts\play.ps1 routine-kok -Deck kok-rp abcd1234   # KoK 赤紫のルーチンを参加させる
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [Parameter(Position = 0)]
  [ValidateSet('model', 'routine', 'routine-noise', 'routine-green', 'routine-green-noise', 'routine-hitomi', 'routine-hitomi-noise', 'routine-blue', 'routine-blue-noise', 'routine-chinju', 'routine-chinju-noise', 'routine-generic', 'routine-generic-noise', 'routine-bushin', 'routine-bushin-noise', 'routine-shiseiju', 'routine-shiseiju-noise', 'routine-himiko', 'routine-himiko-noise', 'routine-bukubu', 'routine-bukubu-noise', 'routine-kok', 'routine-kok-noise', 'greedy', 'random')]
  [string]$Policy = 'model',
  [Parameter(Position = 1)][string]$Room = '',
  [string]$Ckpt = '',   # モデルのチェックポイント（環境変数 CKPT でも可）
  [string]$Deck = '',   # モデル・汎用ルーチン・デッキ専用ルーチンのバリエーションのデッキ: red / green / hitomi / blue（モデルの既定 red。プールのデッキ名も可。環境変数 DECK でも可）
  [string]$Name = '',   # 表示名（既定 model なら ML、ルーチンなら ルーチン）
  [switch]$Sample,      # 最善手ではなく方策の確率に従って選ぶ
  [switch]$Search,      # 候補を影 Core で試してから選ぶ（--eval、ml/runs/potential/coef.json が要る）＋悪手を直す（--guard）。環境変数 SEARCH でも可
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
. (Join-Path $PSScriptRoot 'common.ps1')
Enter-Repo
try {
  if (Test-Flag $Room) { $Rest = @($Room) + @($Rest); $Room = '' }
  $roomArgs = @()
  if ($Room) { $roomArgs = @('--room', $Room) }

  if ($Policy -eq 'model') {
    $Py = Get-Py
    if (-not $Ckpt) { $Ckpt = Get-EnvOr 'CKPT' (Find-Checkpoint @('ml/runs/ppo/latest.pt', 'ml/runs/bc/latest.pt')) }
    if (-not $Ckpt -or -not (Test-Path -LiteralPath $Ckpt)) {
      Write-Host "チェックポイントが見つかりません: $Ckpt（-Ckpt で指定）" -ForegroundColor Red
      exit 1
    }
    if (-not $Deck) { $Deck = Get-EnvOr 'DECK' 'red' }
    if (-not $Name) { $Name = 'ML' }
    $sampleArgs = @()
    if ($Sample -or $env:SAMPLE) { $sampleArgs = @('--sample') }
    if ($Search -or $env:SEARCH) { $sampleArgs += @('--eval', '--guard') }
    $argList = @('ml/python/play_live.py', '--ckpt', $Ckpt) + $sampleArgs + @('--deck-name', $Deck, '--name', $Name) + $roomArgs + @($Rest)
    Invoke-Native $Py $argList
  } else {
    if (-not $Name) { if ($Policy -in @('greedy', 'random')) { $Name = $Policy } else { $Name = 'ルーチン' } }
    $deckArgs = @()
    $playbooks = @('routine-bushin', 'routine-shiseiju', 'routine-himiko', 'routine-bukubu', 'routine-kok')
    $isPlaybook = $playbooks -contains ($Policy -replace '-noise$', '')
    if ($Policy -like 'routine-generic*' -or $isPlaybook) {
      if (-not $Deck) { $Deck = Get-EnvOr 'DECK' '' }
      if ($Deck) { $deckArgs = @('--deck-name', $Deck) }
    }
    $argList = @('run', 'ml/src/live/main.ts', '--policy', $Policy, '--name', $Name) + $deckArgs + $roomArgs + @($Rest)
    Invoke-Native 'bun' $argList
  }
} finally {
  Exit-Repo
}
