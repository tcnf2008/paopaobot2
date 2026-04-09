---
name: repo-onboarding
title: Repository Onboarding
description: Helps the agent get oriented in an unfamiliar repository, identify key entry points, and build a concise working map before making changes.
version: 1.0.0
tags: [repo, onboarding, architecture, exploration]
preferred_agents: [general-purpose, explorer]
recommended_tools: [Read, Glob, Grep, TaskRead]
required_tools: [Read]
file_patterns: [README.md, package.json, tsconfig.json]
---

# Repository Onboarding

## Use When
- The user asks what the project does or where to start.
- The workspace is unfamiliar and the agent needs a fast mental model.
- A task requires identifying app entry points, runtime boundaries, or package ownership.

## Avoid When
- The user already named the exact file or subsystem to change.
- The task is a small follow-up inside a well-understood session.

## Quick Start
1. Read top-level docs and manifests first.
2. Identify package boundaries, app entry points, and primary runtime loops.
3. Summarize findings before proposing broad changes.

## Workflow
1. Read `README.md`, root manifests, and the main app entry points.
2. Build a short map of packages, persistence, runtime, UI, and tooling.
3. Note the files that actually control behavior for the current task.
4. Prefer local evidence over assumptions.

## Validation
- Confirm the summary cites concrete files or commands.
- Distinguish verified structure from inferred relationships.

## Resources
- Check `package.json`, workspace config, and app bootstrap files.
