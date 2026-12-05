param([switch]$SkipRestart)
# install.ps1 - deploy the unlimited opencode stack on this Windows box.
# Writes: %USERPROFILE%\opencode2api\rig\{opencode2api.exe,config.json,rig-supervisor.cjs}
# Starts it, points opencode at it, registers a logon task.
$ErrorActionPreference = "Stop"
$Root    = Join-Path $env:USERPROFILE "opencode2api"
$Rig     = Join-Path $Root "rig"
$CfgDir  = Join-Path $env:USERPROFILE ".config\opencode"
$Src     = $PSScriptRoot
$WarpExe = "C:\Program Files\Cloudflare\Cloudflare WARP\warp-cli.exe"
$NodeExe = (Get-Command node).Source

function Say($m) { Write-Host "[rig] $m" }

Say "== engine binary"
if (-not (Test-Path (Join-Path $Rig "opencode2api.exe"))) {
  if (-not (Test-Path (Join-Path $Src "engine\opencode2api.exe"))) { & (Join-Path $Src "fetch-engine.ps1") }
}

Say "== stage files into $Rig"
New-Item -ItemType Directory -Force -Path $Rig | Out-Null
if (Test-Path (Join-Path $Src "engine\opencode2api.exe")) { Copy-Item (Join-Path $Src "engine\opencode2api.exe") (Join-Path $Rig "opencode2api.exe") -Force }
Copy-Item (Join-Path $Src "engine\config.json")          (Join-Path $Rig "config.json")          -Force
Copy-Item (Join-Path $Src "engine\rig-supervisor.cjs")   (Join-Path $Rig "rig-supervisor.cjs")   -Force
Copy-Item (Join-Path $Src "RIG.md")                      (Join-Path $CfgDir "RIG.md")            -Force

Say "== WARP into proxy mode on 127.0.0.1:40001"
& $WarpExe --accept-tos mode proxy   | Out-Null
& $WarpExe --accept-tos proxy port 40001 | Out-Null
& $WarpExe --accept-tos connect      | Out-Null
Start-Sleep -Seconds 3
Say ("warp: " + ((& $WarpExe --accept-tos status 2>&1) -join " "))

if (-not $SkipRestart) {
  Say "== stop any previous instance"
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like "*rig-supervisor.cjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-Process opencode2api -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
} else {
  Say "== restart skipped (zero-downtime mode)"
}

Say "== patch opencode.json provider -> 127.0.0.1:8083 / rig-free"
$cfgPath = Join-Path $CfgDir "opencode.json"
Copy-Item $cfgPath ($cfgPath + ".pre-rig." + [int](Get-Date -UFormat %s)) -Force
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
if (-not $cfg.provider) { $cfg | Add-Member -NotePropertyName provider -NotePropertyValue ([pscustomobject]@{}) -Force }
$prov = [pscustomobject]@{
  npm     = "@ai-sdk/openai-compatible"
  name    = "opencode Zen free (WARP rotator)"
  options = [pscustomobject]@{ baseURL = "http://127.0.0.1:8083/v1"; apiKey = "rig-free" }
  models  = [pscustomobject]@{
    "deepseek-v4.1-flash-free" = [pscustomobject]@{
      name    = "DeepSeek V4.1 Flash (free / rig)"; reasoning = $true; interleaved = $true
      limit   = [pscustomobject]@{ context = 200000; output = 131072 }
      options = [pscustomobject]@{ reasoningEffort = "high" }
    }
  }
}
$cfg.provider | Add-Member -NotePropertyName opencode -NotePropertyValue $prov -Force

$rigMd = Join-Path $CfgDir "RIG.md"
$instr = @()
if ($cfg.PSObject.Properties.Name -contains "instructions" -and $cfg.instructions) { $instr = @($cfg.instructions) }
if (-not ($instr | Where-Object { $_ -like "*RIG.md*" })) { $instr += $rigMd }
$cfg | Add-Member -NotePropertyName instructions -NotePropertyValue $instr -Force
$cfg | Add-Member -NotePropertyName compaction -NotePropertyValue ([pscustomobject]@{ auto = $true }) -Force

$cfg | ConvertTo-Json -Depth 40 | Set-Content -Path $cfgPath -Encoding UTF8
Say "config written: $cfgPath"

Say "== logon task rig-unlimited"
$cmd = "`"$NodeExe`" `"$Rig\rig-supervisor.cjs`""
try { cmd /c "schtasks /Delete /TN rig-unlimited /F >nul 2>nul" } catch {}
$action   = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$Rig\rig-supervisor.cjs`"" -WorkingDirectory $Rig
$trigger  = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)
Register-ScheduledTask -TaskName "rig-unlimited" -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest -Force | Out-Null
Say "task registered"

if ($SkipRestart) { Say "== staged only, supervisor untouched"; exit 0 }

Say "== start supervisor now"
Start-Process -FilePath $NodeExe -ArgumentList "`"$Rig\rig-supervisor.cjs`"" -WorkingDirectory $Rig -WindowStyle Hidden
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 1
  try { $h = Invoke-RestMethod -Uri "http://127.0.0.1:8083/rig/health" -TimeoutSec 3; if ($h.ok) { break } } catch {}
}
try { $h = Invoke-RestMethod -Uri "http://127.0.0.1:8083/rig/health" -TimeoutSec 5; Say ("health: " + ($h | ConvertTo-Json -Compress)) } catch { Say "health: not up yet ($_)" }

Say "== completion test through the proxy"
$body = '{"model":"deepseek-v4.1-flash-free","messages":[{"role":"user","content":"reply with exactly RIG OK"}],"max_tokens":16}'
try {
  $r = Invoke-RestMethod -Uri "http://127.0.0.1:8083/v1/chat/completions" -Method Post -TimeoutSec 120 `
        -Headers @{ Authorization = "Bearer rig-free" } -ContentType "application/json" -Body $body
  Say ("model said: " + $r.choices[0].message.content)
} catch { Say ("completion failed: " + $_.Exception.Message) }
Say "done"
