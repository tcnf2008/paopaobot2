#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: $0 <skill-dir>" >&2
  exit 1
fi

SKILL_DIR="$1"
SKILL_FILE="${SKILL_DIR%/}/SKILL.md"

if [[ ! -f "$SKILL_FILE" ]]; then
  echo "missing SKILL.md: $SKILL_FILE" >&2
  exit 1
fi

python3 - <<'PY' "$SKILL_FILE"
from pathlib import Path
import re
import sys

skill_file = Path(sys.argv[1])
raw = skill_file.read_text(encoding="utf-8")

errors = []
warnings = []

if not raw.startswith("---\n"):
    errors.append("frontmatter is missing")
else:
    try:
        _, frontmatter, body = raw.split("---\n", 2)
    except ValueError:
        errors.append("frontmatter is malformed")
        frontmatter = ""
        body = raw

    if frontmatter:
        if not re.search(r"^name:\s+[a-z0-9][a-z0-9-]*\s*$", frontmatter, flags=re.MULTILINE):
            errors.append("name must be lowercase kebab-case")
        if not re.search(r"^description:\s+.+\S\s*$", frontmatter, flags=re.MULTILINE):
            errors.append("description is required")

    required_sections = [
        "Use When",
        "Avoid When",
        "Quick Start",
        "Workflow",
        "Validation",
        "Resources",
    ]
    for section in required_sections:
        pattern = rf"^##\s+{re.escape(section)}\s*$"
        if not re.search(pattern, body, flags=re.MULTILINE):
            warnings.append(f"missing recommended section: {section}")

line_count = len(raw.splitlines())
if line_count > 500:
    warnings.append(f"SKILL.md is {line_count} lines; consider splitting references out")

if errors:
    print("skill validation failed")
    for item in errors:
        print(f"ERROR: {item}")
    for item in warnings:
        print(f"WARN: {item}")
    raise SystemExit(1)

print("skill validation passed")
for item in warnings:
    print(f"WARN: {item}")
PY
