$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Resolve-Path (Join-Path $scriptDir "..")
$sidecarRoot = Join-Path $repoRoot "python_sidecar"
$venvDir = Join-Path $sidecarRoot ".venv"
$pythonBin = if ($env:PAOPAO_PYTHON_BOOTSTRAP_BIN) { $env:PAOPAO_PYTHON_BOOTSTRAP_BIN } else { "py -3.13" }

function Invoke-PythonCommand {
  param(
    [string]$Command,
    [string[]]$Arguments
  )

  if ($Command -eq "py -3.13") {
    & py -3.13 @Arguments
  } else {
    & $Command @Arguments
  }
}

try {
  Invoke-PythonCommand -Command $pythonBin -Arguments @("-c", "import sys; assert sys.version_info[:2] == (3, 13), sys.version")
} catch {
  throw "python_sidecar requires Python 3.13.x. Set PAOPAO_PYTHON_BOOTSTRAP_BIN if needed."
}

if (-not (Test-Path $venvDir)) {
  Write-Host "Creating virtual environment at $venvDir"
  Invoke-PythonCommand -Command $pythonBin -Arguments @("-m", "venv", $venvDir)
}

$venvPython = Join-Path $venvDir "Scripts\python.exe"

& $venvPython -m pip install --upgrade pip setuptools wheel
& $venvPython -m pip install -r (Join-Path $sidecarRoot "requirements.txt")

Write-Host "python_sidecar virtual environment is ready."
Write-Host "Run node ./scripts/check-python-sidecar.mjs to verify startup health."
