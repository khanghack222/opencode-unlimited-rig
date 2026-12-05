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

# decide up front: a live stream must not be cut by an update
$dep = Join-Path $env:USERPROFILE ".rig-deploy"
New-Item -ItemType Directory -Force -Path $dep | Out-Null
$pending = Join-Path $dep "pending.json"
$h0 = $null
try { $h0 = Invoke-RestMethod "http://127.0.0.1:8083/rig/health" -TimeoutSec 3 } catch {}
$busy = $false
if ($h0) { $busy = ([int]$h0.activeStreams -gt 0) }
$stage = ($Update -and $busy)
if ($stage) { Say ("busy: " + $h0.activeStreams + " stream(s) live -> staging files, no restart") }

# 1. engine + config + supervisor (fetches the binary if missing)
if ($stage) { & (Join-Path $Root "install.ps1") -SkipRestart } else { & (Join-Path $Root "install.ps1") }
Say "core install done"

# 2. guard + db compactor live next to the engine, tasks registered silent
foreach ($f in @("rig-guard.cjs", "rig-db-compact.cjs")) {
  $src = Join-Path $Root $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $Rig $f) -Force; Say "deployed $f" }
}
$guard = Join-Path $Rig "rig-guard.cjs"
$compact = Join-Path $Rig "rig-db-compact.cjs"
function Register-RigTask($name, $scriptPath, $minutes) {
  $action = New-ScheduledTaskAction -Execute $Node -Argument ('"' + $scriptPath + '"') -WorkingDirectory (Split-Path $scriptPath)
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $minutes)
  $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Hours 1)
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Say "task $name registered (every $minutes min, SYSTEM, hidden)"
}
if (Test-Path $guard) { Register-RigTask "rig-guard" $guard 10 }
if (Test-Path $compact) { Register-RigTask "rig-db-compact" $compact 30 }

# 3. supervisor task: SYSTEM, hidden, at boot + at logon (no console window)
if (Test-Path (Join-Path $Root "install-startup.ps1")) {
  if ($stage) { & (Join-Path $Root "install-startup.ps1") -SkipRestart } else { & (Join-Path $Root "install-startup.ps1") }
  Say "startup + supervisor task done"
}

# 4. self-update task: pulls the repo and re-runs this script when HEAD moves
$self = Join-Path $Rig "rig-selfupdate.ps1"
if (Test-Path (Join-Path $Root "rig-selfupdate.ps1")) {
  Copy-Item (Join-Path $Root "rig-selfupdate.ps1") $self -Force
  $a = New-ScheduledTaskAction -Execute "powershell.exe" -Argument ('-NoProfile -ExecutionPolicy Bypass -File "' + $self + '"') -WorkingDirectory $Rig
  $t = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 15)
  $p = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  $st = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Hours 1)
  Register-ScheduledTask -TaskName "rig-selfupdate" -Action $a -Trigger $t -Principal $p -Settings $st -Force | Out-Null
  Say "task rig-selfupdate registered (every 15 min, SYSTEM, hidden)"
}

# 5. staged path: mark it so rig-guard restarts the supervisor once everyone is idle
if ($stage) {
  @{ staged_at = (Get-Date).ToUniversalTime().ToString("o"); activeStreams = [int]$h0.activeStreams } |
    ConvertTo-Json | Set-Content -Path $pending -Encoding UTF8
  Say "staged: rig-guard will apply the restart when idle"
  Say "done (deferred)"
  exit 0
}

# 6. verify
$health = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  try { $health = Invoke-RestMethod "http://127.0.0.1:8083/rig/health" -TimeoutSec 3; if ($health.ok) { break } } catch {}
}
$hjson = if ($health) { $health | ConvertTo-Json -Compress } else { "(down)" }
Say ("health: " + $hjson)
Say "done"
