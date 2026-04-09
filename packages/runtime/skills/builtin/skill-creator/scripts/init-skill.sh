#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "usage: $0 <target-root> <skill-name>" >&2
  exit 1
fi

TARGET_ROOT="$1"
SKILL_NAME="$2"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="${TARGET_ROOT%/}/${SKILL_NAME}"

mkdir -p \
  "$SKILL_DIR/references" \
  "$SKILL_DIR/examples" \
  "$SKILL_DIR/templates" \
  "$SKILL_DIR/scripts" \
  "$SKILL_DIR/assets"

if [[ ! -f "$SKILL_DIR/SKILL.md" ]]; then
  cp "$SCRIPT_DIR/../templates/SKILL.template.md" "$SKILL_DIR/SKILL.md"
  python3 - <<'PY' "$SKILL_DIR/SKILL.md" "$SKILL_NAME"
from pathlib import Path
import re
import sys

skill_path = Path(sys.argv[1])
skill_name = sys.argv[2]
raw = skill_path.read_text(encoding="utf-8")
title = " ".join(part.capitalize() for part in skill_name.replace("_", "-").split("-") if part)
raw = re.sub(r"^name: my-skill$", f"name: {skill_name}", raw, flags=re.MULTILINE)
raw = re.sub(r"^title: My Skill$", f"title: {title or skill_name}", raw, flags=re.MULTILINE)
skill_path.write_text(raw, encoding="utf-8")
PY
fi

echo "initialized skill at: $SKILL_DIR"
