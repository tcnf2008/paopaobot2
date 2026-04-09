---
name: release-readiness
title: Release Readiness
description: Helps the agent verify a workspace is in a shippable state by checking local changes, validation coverage, and unresolved risks before release or handoff.
version: 1.0.0
tags: [release, qa, handoff, git]
preferred_agents: [general-purpose, worker]
recommended_tools: [Read, Bash, SkillRun]
required_tools: [Bash]
file_patterns: [package.json, pnpm-lock.yaml]
---

# Release Readiness

## Use When
- The user asks if a branch or workspace is ready to ship.
- A task needs a final validation pass or handoff checklist.
- The agent should summarize unresolved risk before merge or release.

## Avoid When
- The user is asking for implementation, not readiness.
- The workspace is too early for any meaningful validation.

## Quick Start
1. Check local git status and notable changed files.
2. Run the narrow validation commands that match the touched area.
3. Summarize what passed, what was skipped, and what still looks risky.

## Workflow
1. Inspect local changes and identify the impacted surface area.
2. Prefer targeted typecheck, tests, or lint steps over generic full runs when time matters.
3. Record concrete evidence for release readiness, not vague confidence statements.

## Validation
- Separate verified results from assumptions.
- Include skipped checks and why they were skipped.

## Resources
- Script: [scripts/check-dirty.sh](scripts/check-dirty.sh)
