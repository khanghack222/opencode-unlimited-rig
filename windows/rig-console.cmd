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
