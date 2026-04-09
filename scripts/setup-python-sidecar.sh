#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SIDECAR_ROOT="${REPO_ROOT}/python_sidecar"
VENV_DIR="${SIDECAR_ROOT}/.venv"
PYTHON_BIN_DEFAULT="python3.13"
PYTHON_BIN="${PAOPAO_PYTHON_BOOTSTRAP_BIN:-${PYTHON_BIN_DEFAULT}}"

if ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
  if command -v python3 >/dev/null 2>&1; then
    PYTHON_BIN="python3"
  elif command -v python >/dev/null 2>&1; then
    PYTHON_BIN="python"
  else
    echo "Python was not found. Install Python 3.13 before bootstrapping python_sidecar." >&2
    exit 1
  fi
fi

echo "Using Python interpreter: ${PYTHON_BIN}"

"${PYTHON_BIN}" - <<'PY'
import sys
version = sys.version_info
if version.major != 3 or version.minor != 13:
    raise SystemExit(
        f"python_sidecar requires Python 3.13.x, but found {version.major}.{version.minor}.{version.micro}."
    )
PY

if [ ! -d "${VENV_DIR}" ]; then
  echo "Creating virtual environment at ${VENV_DIR}"
  "${PYTHON_BIN}" -m venv "${VENV_DIR}"
fi

VENV_PYTHON="${VENV_DIR}/bin/python"
VENV_PIP="${VENV_DIR}/bin/pip"

# Some enterprise/private package mirrors do not mirror setuptools or wheel
# as standalone artifacts. Upgrading pip alone is enough for this sidecar
# because the runtime only installs predeclared requirements below.
"${VENV_PYTHON}" -m pip install --upgrade pip
"${VENV_PIP}" install -r "${SIDECAR_ROOT}/requirements.txt"

echo "python_sidecar virtual environment is ready."
echo "Run scripts/check-python-sidecar.mjs to verify startup health."
