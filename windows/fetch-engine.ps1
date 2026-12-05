# fetch-engine.ps1 — pull the opencode2api windows binary into the rig folder.
# Third-party release, kept out of git so the repo stays small.
$ErrorActionPreference = "Stop"
$Rig = Join-Path $env:USERPROFILE "opencode2api\rig"
$Ver = "v1.5.2"
$Url = "https://github.com/jasonxu114514/opencode2api/releases/download/$Ver/opencode2api_${Ver}_windows_amd64.zip"
$Tmp = Join-Path $env:TEMP "oc2a-$Ver"

if (Test-Path (Join-Path $Rig "opencode2api.exe")) { Write-Host "[fetch] already present"; exit 0 }
New-Item -ItemType Directory -Force -Path $Rig, $Tmp | Out-Null
Write-Host "[fetch] $Url"
Invoke-WebRequest -Uri $Url -OutFile (Join-Path $Tmp "engine.zip") -UseBasicParsing
Expand-Archive -Path (Join-Path $Tmp "engine.zip") -DestinationPath $Tmp -Force
$exe = Get-ChildItem $Tmp -Recurse -Filter opencode2api.exe | Select-Object -First 1
if (-not $exe) { throw "opencode2api.exe not found in archive" }
Copy-Item $exe.FullName (Join-Path $Rig "opencode2api.exe") -Force
Write-Host ("[fetch] installed " + $exe.Length + " bytes")
