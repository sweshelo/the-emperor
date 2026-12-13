# Asks Codex for a second opinion on a training stage. Turns on the same thread keep the context.
#   New thread:   ./codex-review.ps1 -Prompt "..."            -> prints thread_id, then the reply
#   Follow-up:    ./codex-review.ps1 -Thread <id> -Prompt "..."
# Codex runs read-only: it reviews and suggests, it does not edit files.
param(
  [Parameter(Mandatory = $true)][string]$Prompt,
  [string]$Thread = "",
  [string]$OutDir = "ml/runs/codex-review"
)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force $OutDir | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$reply = Join-Path $OutDir "$stamp-reply.md"
$log = Join-Path $OutDir "$stamp-events.jsonl"

if ($Thread -eq "") {
  # Save all of the output before reading it: ending the pipeline early would kill codex.
  codex exec -s read-only --json -o $reply $Prompt 2>$null | Out-File -Encoding utf8 $log
  $started = Get-Content $log | Where-Object { $_ -match '"thread.started"' } | Select-Object -First 1
  if ($started -match '"thread_id":"([^"]+)"') { $Thread = $Matches[1] }
} else {
  codex exec resume $Thread -o $reply $Prompt 2>&1 | Out-File -Encoding utf8 $log
}
Add-Content (Join-Path $OutDir "transcript.md") "`n## $stamp thread=$Thread`n### Claude`n$Prompt`n### Codex`n$(Get-Content -Raw $reply)"
"thread_id=$Thread"
Get-Content -Raw $reply
