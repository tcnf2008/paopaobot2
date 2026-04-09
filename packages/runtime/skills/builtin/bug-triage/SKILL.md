---
name: bug-triage
title: Bug Triage
description: Guides the agent to reproduce failures, isolate causes, and choose the smallest safe fix with targeted validation.
version: 1.0.0
tags: [bug, debugging, validation, tests]
preferred_agents: [general-purpose, worker]
recommended_tools: [Read, Grep, Bash, Edit]
required_tools: [Read]
file_patterns: [*.test.ts, *.spec.ts, package.json]
---

# Bug Triage

## Use When
- The user reports a bug, regression, or repeated runtime error.
- Tests are failing and the agent needs to isolate the cause.
- The task requires a fix with explicit verification.

## Avoid When
- The work is greenfield feature design with no failure mode to investigate.
- The task is purely documentation or UX copy.

## Quick Start
1. Reproduce or inspect the failing path.
2. Narrow the defect to a subsystem, assumption, or input shape.
3. Make the smallest fix that removes the failure and preserves behavior.

## Workflow
1. Collect the exact symptom: error, failing test, or wrong output.
2. Read the code nearest to the failure before broad searching.
3. Verify whether the issue is state, data shape, prompt, tool contract, or UI sync.
4. Add or run the narrowest useful validation after the fix.

## Validation
- Prefer one focused reproduction command or test over broad suites first.
- Explicitly state residual risk if the failure could not be reproduced end-to-end.

## Resources
- Use nearby test files and runtime logs as the primary evidence.
