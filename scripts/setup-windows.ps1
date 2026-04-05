$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$nodeDir = Join-Path $env:USERPROFILE "tools\node-v22.22.2-win-x64"
$nodeZip = Join-Path $env:USERPROFILE "tools\node-v22.22.2-win-x64.zip"
$nodeExe = Join-Path $nodeDir "node.exe"
$corepackCmd = Join-Path $nodeDir "corepack.cmd"

New-Item -ItemType Directory -Force -Path (Split-Path $nodeDir) | Out-Null

if (-not (Test-Path $nodeExe)) {
  Invoke-WebRequest -Uri "https://nodejs.org/dist/v22.22.2/node-v22.22.2-win-x64.zip" -OutFile $nodeZip
  Expand-Archive -LiteralPath $nodeZip -DestinationPath (Split-Path $nodeDir) -Force
}

$env:Path = "$nodeDir;$env:Path"

& $nodeExe -v
& $corepackCmd prepare pnpm@10.8.1 --activate
& $corepackCmd pnpm install --frozen-lockfile

Write-Host ""
Write-Host "Windows environment is ready."
Write-Host "Use this shell session to run:"
Write-Host "  node .\scripts\start-app.mjs"
