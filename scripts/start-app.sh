#!/bin/zsh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

cd "$REPO_ROOT"

if ! command -v corepack >/dev/null 2>&1; then
  echo "Error: corepack is not installed or not available in PATH."
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "pnpm is not available in PATH. Trying to activate it via corepack..."
  corepack enable >/dev/null 2>&1 || true
fi

if [ ! -d "$REPO_ROOT/node_modules" ]; then
  echo "Dependencies are missing. Running pnpm install..."
  corepack pnpm install --frozen-lockfile
fi

if [ ! -f "$REPO_ROOT/.env" ] && [ -f "$REPO_ROOT/.env.example" ]; then
  echo "Note: .env was not found. The app can still start, but LLM features may be unavailable."
  echo "      You can initialize it with: cp .env.example .env"
fi

echo "Starting paopaobot desktop app from $REPO_ROOT"
exec corepack pnpm dev
