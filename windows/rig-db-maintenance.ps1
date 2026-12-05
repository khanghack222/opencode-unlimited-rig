param([switch]$Force)
# rig-db-maintenance.ps1 — checkpoint + vacuum the opencode session DB.
# Run with the TUI CLOSED. Never while a session is streaming.
$ErrorActionPreference = "Stop"
$Db   = Join-Path $env:USERPROFILE ".local\share\opencode\opencode.db"
$Node = (Get-Command node).Source
function Say($m) { Write-Host "[db] $m" }
function Size($p) { if (Test-Path $p) { [math]::Round((Get-Item $p).Length / 1MB, 1) } else { 0 } }

$open = Get-Process opencode -ErrorAction SilentlyContinue
if ($open -and -not $Force) {
  Say "opencode.exe still running (pid: $($open.Id -join ', ')). Close the TUI or pass -Force to kill it."
  exit 1
}
if ($open -and $Force) { $open | Stop-Process -Force; Start-Sleep -Seconds 2; Say "killed TUI" }

Say ("before: db=" + (Size $Db) + " MB  wal=" + (Size ($Db + "-wal")) + " MB")

$js = @"
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('$($Db -replace '\\','\\')');
db.exec('PRAGMA busy_timeout=20000');
console.log('integrity:', JSON.stringify(db.prepare('PRAGMA integrity_check').all()).slice(0,120));
try { console.log('checkpoint:', JSON.stringify(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all())); } catch (e) { console.log('checkpoint err', e.message); }
try { db.exec('VACUUM'); console.log('vacuum ok'); } catch (e) { console.log('vacuum err', e.message.slice(0,80)); }
try { db.exec('PRAGMA optimize'); } catch {}
db.close();
"@
$tmp = Join-Path $env:TEMP "rig-db-maintenance.cjs"
Set-Content -Path $tmp -Value $js -Encoding UTF8
& $Node $tmp

Say ("after: db=" + (Size $Db) + " MB  wal=" + (Size ($Db + "-wal")) + " MB")
Say "start the TUI again (animations are on)."
