param(
  [string]$RepoDir = (Join-Path $env:USERPROFILE "rig-src"),
  [string]$RemoteName = "origin",
  [string]$Branch  = "master",
  [switch]$Force
)
# rig-selfupdate.ps1 - pull the rig repo and re-install when HEAD moves.
#   powershell -File rig-selfupdate.ps1            normal run (what the task does)
#   powershell -File rig-selfupdate.ps1 -Force     reinstall even without a new commit
#
# Token: %USERPROFILE%\.rig-deploy\token  (fine-grained PAT, read-only on the repo)
# Log:   %USERPROFILE%\.rig-deploy\selfupdate.log
$ErrorActionPreference = "Continue"
$Dep    = Join-Path $env:USERPROFILE ".rig-deploy"
$TokenF = Join-Path $Dep "token"
$Log    = Join-Path $Dep "selfupdate.log"
$State  = Join-Path $Dep "state.json"
$Node   = (Get-Command node).Source


New-Item -ItemType Directory -Force -Path $Dep | Out-Null
function Say($m) {
  $line = ("[" + (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ") + "] " + $m)
  Add-Content -Path $Log -Value $line
  Write-Host $line
}

if (-not (Test-Path $TokenF)) { Say "no token at $TokenF - cannot self-update"; exit 0 }
if (-not (Test-Path (Join-Path $RepoDir ".git"))) {
  Say "cloning into $RepoDir"
  $tok = (Get-Content $TokenF -Raw).Trim()
  & git clone --quiet ("https://x-access-token:" + $tok + "@github.com/khanghack222/opencode-unlimited-rig.git") $RepoDir 2>&1 | ForEach-Object { Say "  git: $_" }
}

$before = (& git -C $RepoDir rev-parse HEAD 2>$null)
Say "current HEAD: $before"
& git -C $RepoDir fetch --quiet $RemoteName $Branch 2>&1 | ForEach-Object { Say "  fetch: $_" }
$remoteHead = (& git -C $RepoDir rev-parse "$RemoteName/$Branch" 2>$null)
Say "remote HEAD:  $remoteHead"

if (-not $Force -and $before -eq $remoteHead) { Say "up to date"; exit 0 }
if (-not $Force) {
  Say "update found -> resetting working tree"
  & git -C $RepoDir reset --hard --quiet ("$RemoteName/$Branch") 2>&1 | ForEach-Object { Say "  reset: $_" }
  & git -C $RepoDir clean -fdq 2>&1 | ForEach-Object { Say "  clean: $_" }
}

$installer = Join-Path $RepoDir "windows\install-all.ps1"
if (-not (Test-Path $installer)) { Say "installer missing: $installer"; exit 1 }
Say "running installer"
$out = & powershell -NoProfile -ExecutionPolicy Bypass -File $installer -Update -RepoDir $RepoDir 2>&1
$out | ForEach-Object { Say ("  " + $_) }

@{ head = $remoteHead; installed_at = (Get-Date).ToUniversalTime().ToString("o"); ok = $true } |
  ConvertTo-Json | Set-Content -Path $State -Encoding UTF8
Say "done, head=$remoteHead"
