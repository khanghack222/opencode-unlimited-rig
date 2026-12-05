param(
  [switch]$Update,          # non-interactive run (what the self-updater passes)
  [string]$RepoDir = (Join-Path $env:USERPROFILE "rig-src"),
  [string]$SourceRoot                # optional: install from a local folder instead of $RepoDir
)
# install-all.ps1 - one-shot, idempotent deployment of the whole rig on Windows.
#   install-all.ps1                 full install
#   install-all.ps1 -Update         same, silent, used by rig-selfupdate
#   install-all.ps1 -SourceRoot X   install from an unpacked copy of the repo
$ErrorActionPreference = "Stop"
$Root = if ($SourceRoot) { $SourceRoot } else { Join-Path $RepoDir "windows" }
$Rig  = Join-Path $env:USERPROFILE "opencode2api\rig"
$Cfg  = Join-Path $env:USERPROFILE ".config\opencode"
$Node = (Get-Command node).Source
function Say($m) { Write-Host ("[install-all] " + $m) }

if (-not (Test-Path (Join-Path $Root "install.ps1"))) { throw "install.ps1 not found under $Root" }
Say "source: $Root"

# 1. engine + config + supervisor (fetches the binary if missing)
& (Join-Path $Root "install.ps1")
Say "core install done"

# 2. guard + db compactor live next to the engine, tasks registered silent
foreach ($f in @("rig-guard.cjs", "rig-db-compact.cjs")) {
  $src = Join-Path $Root $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $Rig $f) -Force; Say "deployed $f" }
}
$guard = Join-Path $Rig "rig-guard.cjs"
$compact = Join-Path $Rig "rig-db-compact.cjs"
if (Test-Path $guard) {
  & schtasks.exe /Create /TN "rig-guard" /TR ('"' + $Node + '" "' + $guard + '"') /SC MINUTE /MO 10 /RU SYSTEM /RL HIGHEST /F 2>&1 | Out-Null
  Say "task rig-guard registered"
}
if (Test-Path $compact) {
  & schtasks.exe /Create /TN "rig-db-compact" /TR ('"' + $Node + '" "' + $compact + '"') /SC MINUTE /MO 30 /RU SYSTEM /RL HIGHEST /F 2>&1 | Out-Null
  Say "task rig-db-compact registered"
}

# 3. supervisor task: SYSTEM, hidden, at boot + at logon (no console window)
if (Test-Path (Join-Path $Root "install-startup.ps1")) {
  & (Join-Path $Root "install-startup.ps1")
  Say "startup + supervisor task done"
}

# 4. self-update task: pulls the repo and re-runs this script when HEAD moves
$self = Join-Path $Rig "rig-selfupdate.ps1"
if (Test-Path (Join-Path $Root "rig-selfupdate.ps1")) {
  Copy-Item (Join-Path $Root "rig-selfupdate.ps1") $self -Force
  & schtasks.exe /Create /TN "rig-selfupdate" /TR ('powershell -NoProfile -ExecutionPolicy Bypass -File "' + $self + '"') /SC MINUTE /MO 15 /RU SYSTEM /RL HIGHEST /F 2>&1 | Out-Null
  Say "task rig-selfupdate registered"
}

# 5. verify
$health = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  try { $health = Invoke-RestMethod "http://127.0.0.1:8083/rig/health" -TimeoutSec 3; if ($health.ok) { break } } catch {}
}
$hjson = if ($health) { $health | ConvertTo-Json -Compress } else { "(down)" }
Say ("health: " + $hjson)
Say "done"
