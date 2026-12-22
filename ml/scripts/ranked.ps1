<#
.SYNOPSIS
  学習済みモデルを本番のランクマッチ（マッチングのキュー）に参加させる。1 試合だけ、または続けて何試合でも。複数体を並行でも。

.DESCRIPTION
  キューに入り、マッチングが成立したらその試合を行う。-Games 回（0 なら止めるまで）繰り返す。
  -Parallel N で同じアカウントの AI を N 体まで並行させる。自分の AI 同士がマッチングしないよう、キューで待つのは常に 1 体だけで、
  その AI の試合が決まると次の AI がキューに入る（試合は並行で進む）。
  デッキは -Deck の並びを試合ごとに順に使う（既定は学習した 10 デッキ: KoK → ぶくぶ → KoK赤紫 → 武身 → 赤単 → 妲己版 → クルセイド → ヒトミ → 緑単 → 青単）。
  試合ごとに、サーバとのやり取りをすべて ml/data/ranked/<日時>-<モード>-s<枠>.jsonl に記録する（人間の手を学ぶための材料）。
  判断のログは ml/runs/live/ranked-<日時>-<モード>-s<枠>.log。
  AI ごとに、失敗（キューに入れない・接続が切れる・試合が始まらない）が 3 回続いたらその AI を止める。全部止めるときは Ctrl+C。

  アカウントのユーザー ID（Supabase の UUID）は -Id か環境変数 RANKED_PLAYER_ID で渡す。
  サーバはこの ID のプレイ可能回数を確かめ、1 試合ごとに 1 回消費する（limited で LIMITED_FREE_PLAY が有効な場合を除く）。
  中身は ml/src/ranked.ts。

.EXAMPLE
  .\ml\scripts\ranked.ps1 -Id <UUID> -Games 1               # 1 試合だけ（standard）
.EXAMPLE
  .\ml\scripts\ranked.ps1 -Id <UUID>                        # 止めるまで続ける
.EXAMPLE
  .\ml\scripts\ranked.ps1 -Id <UUID> -Parallel 3            # 3 体まで並行して、止めるまで続ける
.EXAMPLE
  .\ml\scripts\ranked.ps1 -Id <UUID> -Mode freedom -Deck green -Games 10   # 緑単だけで 10 試合
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$Id = '',                                  # アカウントのユーザー ID（環境変数 RANKED_PLAYER_ID でも可）
  [ValidateSet('freedom', 'standard', 'legacy', 'limited')]
  [string]$Mode = 'standard',
  [int]$Games = 0,                                   # 試合数（0 で止めるまで）
  [int]$Parallel = 1,                                # 並行させる AI の数
  [string]$Deck = 'kok,bukubu,kok-rp,bushin,red,kok-rp-dakki,bushin-crusade,hitomi,green,blue', # 使うデッキ（カンマ区切りで試合ごとに順に替える。モデルが学習した 10 デッキ）
  [string]$Name = '[AI] Emperor',                    # 表示名
  [string]$Ckpt = 'ml/runs/ppo/latest.pt',
  [string]$Server = '',                              # 既定は環境変数 RANKED_SERVER_URL、無ければ wss://the-fool.fly.dev/
  [int]$ThinkMs = 200,                               # 行動の前に待つ時間
  [int]$PauseSec = 5,                                # 試合と試合の間に待つ秒数
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
. (Join-Path $PSScriptRoot 'common.ps1')
Enter-Repo
try {
  if (-not $Id) { $Id = Get-EnvOr 'RANKED_PLAYER_ID' '' }
  if (-not $Id) {
    Write-Host 'アカウントのユーザー ID が要ります（-Id か環境変数 RANKED_PLAYER_ID）' -ForegroundColor Red
    exit 1
  }
  if (-not $Server) { $Server = Get-EnvOr 'RANKED_SERVER_URL' 'wss://the-fool.fly.dev/' }
  if (-not (Test-Path -LiteralPath $Ckpt)) {
    Write-Host "チェックポイントが見つかりません: $Ckpt（-Ckpt で指定）" -ForegroundColor Red
    exit 1
  }
  $Py = Get-Py
  $argList = @('run', 'ml/src/ranked.ts', '--py', $Py, '--id', $Id, '--mode', $Mode, '--games', "$Games",
    '--parallel', "$Parallel", '--decks', $Deck, '--name', $Name, '--ckpt', $Ckpt, '--server', $Server,
    '--think-ms', "$ThinkMs", '--pause-sec', "$PauseSec", '--') + @($Rest)
  & bun @argList
  exit $LASTEXITCODE
} finally {
  Exit-Repo
}
