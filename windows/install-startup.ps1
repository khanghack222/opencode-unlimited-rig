param([switch]$ShowConsole, [switch]$SkipRestart)
# install-startup.ps1 - start the rig with Windows, silently.
#
#   * scheduled task `rig-unlimited` : principal SYSTEM, triggers AtStartup + AtLogOn,
#     Hidden, restart on failure -> runs before anyone logs in, no console window.
#   * `rig-start-hidden.vbs`         : double-click launcher, wscript hides the console.
#   * `-ShowConsole` switch          : opt-in, puts back the visible console shortcut
#     in the Startup folder (off by default - the node window annoys).
#
# Run after install.ps1. Idempotent.

$ErrorActionPreference = "Stop"

$Rig      = Join-Path $env:USERPROFILE "opencode2api\rig"
$NodeExe  = (Get-Command node).Source
$Sup      = Join-Path $Rig "rig-supervisor.cjs"
$Console  = Join-Path $Rig "rig-console.cmd"
$TaskName = "rig-unlimited"

function Say($m) { Write-Host "[rig-start] $m" }

New-Item -ItemType Directory -Force -Path $Rig | Out-Null

# ---- console script (only reachable with -ShowConsole) --------------------
$consoleBody = @'
@echo off
setlocal
title Rig Unlimited - engine 8082 ^| supervisor 8083
cd /d "%~dp0"
echo.
echo  ============================================================
echo   Rig Unlimited  ^|  engine 127.0.0.1:8082  ^|  proxy 127.0.0.1:8083
echo   WARP proxy 127.0.0.1:40001   ^|  log: rig-supervisor.log
echo  ============================================================
echo.
curl.exe -s -m 3 http://127.0.0.1:8083/rig/health >nul 2>&1
if errorlevel 1 (
  echo  [rig] no supervisor on 8083 - starting one in this window...
  echo.
  node rig-supervisor.cjs
  echo.
  echo  [rig] supervisor exited. Window stays open.
  pause
  exit /b
)
echo  [rig] supervisor already running. Live log below - Ctrl+C to close.
echo.
powershell -NoProfile -Command "Get-Content -Path 'rig-supervisor.log' -Tail 25 -Wait"
'@
Set-Content -Path $Console -Value $consoleBody -Encoding ASCII

# ---- hidden launcher (no console flash at all) ----------------------------
$vbs = Join-Path $Rig "rig-start-hidden.vbs"
$vbsTemplate = @'
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "{0}"
sh.Run """{1}"" ""{2}""", 0, False
'@
$vbsBody = $vbsTemplate -f $Rig, $NodeExe, $Sup
Set-Content -Path $vbs -Value $vbsBody -Encoding ASCII
Say "hidden launcher: $vbs"

# ---- scheduled task: SYSTEM, hidden, boot + logon -------------------------
Say "registering task $TaskName (SYSTEM, AtStartup + AtLogOn, Hidden)"
& schtasks.exe /Delete /TN $TaskName /F 2>&1 | Out-Null

$action   = New-ScheduledTaskAction -Execute $NodeExe -Argument ('"' + $Sup + '"') -WorkingDirectory $Rig
$triggers = @(
  (New-ScheduledTaskTrigger -AtStartup),
  (New-ScheduledTaskTrigger -AtLogOn)
)
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
             -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
             -ExecutionTimeLimit (New-TimeSpan -Days 0) -MultipleInstances IgnoreNew -Hidden
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers `
  -Principal $principal -Settings $settings -Force | Out-Null

# ---- startup folder: nothing by default ----------------------------------
$startup = [Environment]::GetFolderPath("Startup")
$lnkPath = Join-Path $startup "Rig Unlimited.lnk"
if (Test-Path $lnkPath) { Remove-Item $lnkPath -Force; Say "removed visible console shortcut" }
if ($ShowConsole) {
  Say "writing visible console shortcut (opt-in)"
  $ws  = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut($lnkPath)
  $lnk.TargetPath       = $Console
  $lnk.WorkingDirectory = $Rig
  $lnk.WindowStyle      = 1
  $lnk.IconLocation     = "C:\Windows\System32\shell32.dll,13"
  $lnk.Description      = "Rig Unlimited - opencode free-tier supervisor console"
  $lnk.Save()
} else {
  Say "no startup shortcut: the SYSTEM task owns the rig, zero windows"
}

# ---- restart clean, verify ----------------------------------------------
if ($SkipRestart) { Say "task re-registered, restart deferred"; Say "done (deferred)"; exit 0 }
Say "restarting task"
& schtasks.exe /End /TN $TaskName 2>&1 | Out-Null
Start-Sleep -Seconds 2
& schtasks.exe /Run /TN $TaskName 2>&1 | Out-Null

$health = $null
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 1
  try { $health = Invoke-RestMethod "http://127.0.0.1:8083/rig/health" -TimeoutSec 3; if ($health.ok) { break } } catch { }
}
if ($health) { Say ("health: " + ($health | ConvertTo-Json -Compress)) } else { Say "health: not up yet" }

Say "== task state"
& schtasks.exe /Query /TN $TaskName /V /FO LIST 2>&1 |
  Select-String -Pattern "TaskName|Status|Run As User|Schedule Type|Task To Run|Hidden" |
  ForEach-Object { Say $_.ToString().Trim() }

Say ("startup shortcut present = " + (Test-Path $lnkPath))
Say ("hidden launcher present  = " + (Test-Path $vbs))
Say "done"
