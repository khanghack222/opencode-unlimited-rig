# install-startup.ps1 — start the rig with Windows, and give it a window.
#
#   * scheduled task `rig-unlimited`  : principal SYSTEM, trigger AtStartup + AtLogOn,
#     restarts on failure -> the service-like path, runs before anyone logs in.
#   * Startup-folder shortcut        : opens `rig-console.cmd` at logon, a visible
#     console that either hosts the supervisor or tails its live log.
#
# Run once, after install.ps1.  Idempotent.
$ErrorActionPreference = "Stop"
$Rig     = Join-Path $env:USERPROFILE "opencode2api\rig"
$NodeExe = (Get-Command node).Source
$Sup     = Join-Path $Rig "rig-supervisor.cjs"
$Console = Join-Path $Rig "rig-console.cmd"

function Say($m) { Write-Host "[rig-start] $m" }

# ---- visible console ------------------------------------------------------
Say "writing $Console"
$cmd = @'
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
Set-Content -Path $Console -Value $cmd -Encoding ASCII

# ---- scheduled task: SYSTEM, at boot + at logon ---------------------------
Say "registering task rig-unlimited (SYSTEM, AtStartup + AtLogOn)"
try { cmd /c "schtasks /Delete /TN rig-unlimited /F >nul 2>nul" } catch {}

$action  = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$Sup`"" -WorkingDirectory $Rig
$triggers = @(
  (New-ScheduledTaskTrigger -AtStartup),
  (New-ScheduledTaskTrigger -AtLogOn)
)
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
             -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
             -ExecutionTimeLimit (New-TimeSpan -Days 0) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "rig-unlimited" -Action $action -Trigger $triggers `
  -Principal $principal -Settings $settings -Force | Out-Null

# ---- startup-folder window ------------------------------------------------
$startup = [Environment]::GetFolderPath("Startup")
$lnkPath = Join-Path $startup "Rig Unlimited.lnk"
Say "writing shortcut $lnkPath"
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut($lnkPath)
$lnk.TargetPath        = $Console
$lnk.WorkingDirectory  = $Rig
$lnk.WindowStyle       = 1
$lnk.IconLocation      = "C:\Windows\System32\shell32.dll,13"
$lnk.Description       = "Rig Unlimited - opencode free-tier supervisor console"
$lnk.Save()

# ---- restart clean and verify --------------------------------------------
Say "restarting task"
cmd /c "schtasks /End /TN rig-unlimited >nul 2>nul"
Start-Sleep -Seconds 2
cmd /c "schtasks /Run /TN rig-unlimited >nul 2>nul"
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 1
  try { $h = Invoke-RestMethod "http://127.0.0.1:8083/rig/health" -TimeoutSec 3; if ($h.ok) { break } } catch {}
}
try {
  $h = Invoke-RestMethod "http://127.0.0.1:8083/rig/health" -TimeoutSec 5
  Say ("health: " + ($h | ConvertTo-Json -Compress))
} catch { Say "health: not up ($_)" }

Say "== task state"
cmd /c "schtasks /Query /TN rig-unlimited /V /FO LIST" | Select-String -Pattern "TaskName|Status|Run As User|Schedule Type|Task To Run" | ForEach-Object { Say $_.ToString().Trim() }
Say ("shortcut = " + (Test-Path $lnkPath))
Say "done"
