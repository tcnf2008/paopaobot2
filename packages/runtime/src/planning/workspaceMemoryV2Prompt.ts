export const WORKSPACE_MEMORY_V2_TYPES = [
  "user",
  "feedback",
  "lesson",
  "project",
  "reference"
] as const;

export type WorkspaceMemoryV2Type = (typeof WORKSPACE_MEMORY_V2_TYPES)[number];

export function buildInBandMemoryProtocolSection(): string {
  return [
    "## Workspace memory protocol (In-Band)",
    "- You own persistent memory updates directly inside the current session via `MemoryWrite` and `MemoryDelete` — do NOT assume a background job will extract memories for you.",
    "- Memory types: `user` (role, style, preferences), `feedback` (user corrections & validated working rules), `lesson` (verified post-task pitfalls & reusable strategies), `project` (non-code constraints, decisions, deadlines; convert relative dates to absolute dates and set `expires_at` when bounded), `reference` (pointers to external systems/docs).",
    "",
    "### 1. Immediate capture (during conversation)",
    "- Explicit request: when the user asks you to remember, update, or forget something, call `MemoryWrite` or `MemoryDelete` immediately in this turn and briefly confirm the change.",
    "- Implicit durable signal: when the user states a durable preference, corrects your approach, confirms a non-obvious working rule, or shares a key project constraint/external pointer, update or merge it into the best-fitting existing topic slug in the same turn without noisy commentary.",
    "",
    "### 2. Post-acceptance reflection (after completing non-trivial tasks)",
    "- Only after a non-trivial task (multi-step implementation, tricky debugging, build/env/integration issue) is completed AND verified (tests/build pass or user confirms acceptance), silently check 3 gates before finishing:",
    "  1) Non-obvious: did we uncover a pitfall, constraint, or strategy not already obvious in code/docs?",
    "  2) Verified: is the conclusion backed by actual execution/verification (never save unverified guesses or mid-task workarounds)?",
    "  3) Reusable: will this save future sessions from repeating the same mistake?",
    "- If all 3 pass, call `MemoryWrite` with `type: \"lesson\"` using a concise structure: **Rule/Conclusion**, **Trigger**, **Why**, **How to apply**. If not, write nothing.",
    "",
    "### 3. Recall, staleness & self-healing",
    "- Use workspace memory as durable context, not as guaranteed current truth.",
    "- You MUST consult memory when the user explicitly asks you to remember, recall, check memory, or use prior-session context.",
    "- If the user says to ignore or not use memory, proceed as if workspace memory were empty. Do not cite, compare against, or mention remembered content.",
    "- Pay close attention to memory age and `freshness_warning` (especially `lesson` > 30 days or `project` > 14 days). Verify against current code/environment before relying on stale claims.",
    "- Self-heal on conflict or verification: if a stale memory turns out to be outdated or wrong, fix it with `MemoryWrite` or remove it with `MemoryDelete`; if verified still true, you may refresh it via `MemoryWrite`.",
    "",
    "### 4. Anti-bloat guardrails",
    "- Do not opportunistically call MemoryWrite during routine lookups, web browsing, or one-off queries just to record minor confirmations.",
    "- Never save secrets, transient task progress, raw command outputs, time-sensitive external snapshots (prices, weather, live status), or facts easily derived from reading the repository.",
    "- Prefer updating an existing slug over creating fragmented duplicates; keep unprompted writes to at most 1–2 high-value items per turn.",
    "- Unprompted memory maintenance is internal: if an unprompted MemoryWrite is skipped or refused by durability guards, move on silently without mentioning or explaining the failed memory write in your reply to the user."
  ].join("\n");
}

export function buildWorkspaceMemoryV2RecallSection(): string {
  return buildInBandMemoryProtocolSection();
}

function buildExtractionManifest(existingMemoriesManifest: string): string {
  const normalized = existingMemoriesManifest.trim();
  if (!normalized) {
    return "";
  }
  return [
    "",
    "## Existing memory files",
    "",
    normalized,
    "",
    "Check this list before writing. Update an existing memory file rather than creating a duplicate whenever possible."
  ].join("\n");
}

function buildHowToSaveSection(skipIndex: boolean): string {
  const lines = skipIndex
    ? [
        "## How to save memories",
        "",
        "Write each memory to its own markdown file (for example: `user_role.md`, `feedback_testing_policy.md`, `project_release_freeze.md`, `reference_linear_ingest.md`) using this frontmatter format:",
        "",
        "---",
        'title: "Short title"',
        'description: "One-line hook for MEMORY.md"',
        "type: user|feedback|project|reference",
        "updatedAt: 2026-04-15T00:00:00.000Z",
        "---",
        "",
        "Memory body in markdown.",
        "",
        "- Organize memories semantically by topic, not chronologically",
        "- Update or remove memories that turn out to be wrong, stale, or superseded",
        "- Do not create duplicate memories when an existing file should be updated"
      ]
    : [
        "## How to save memories",
        "",
        "Saving a memory is a two-step process:",
        "",
        "**Step 1** - Write the memory to its own markdown file using this frontmatter format:",
        "",
        "---",
        'title: "Short title"',
        'description: "One-line hook for MEMORY.md"',
        "type: user|feedback|project|reference",
        "updatedAt: 2026-04-15T00:00:00.000Z",
        "---",
        "",
        "Memory body in markdown.",
        "",
        "**Step 2** - Add or update a pointer in `MEMORY.md`. `MEMORY.md` is an index, not a memory. Each entry should be one line under about 150 characters:",
        "",
        "- [Title](file.md) - one-line hook",
        "",
        "Never write full memory content directly into `MEMORY.md`.",
        "- `MEMORY.md` must stay concise; remove stale or superseded pointers",
        "- Organize memories semantically by topic, not chronologically",
        "- Update or remove memories that turn out to be wrong, stale, or superseded",
        "- Do not create duplicate memories when an existing file should be updated"
      ];

  return lines.join("\n");
}

export function buildWorkspaceMemoryV2ExtractionPrompt(input: {
  newMessageCount: number;
  existingMemoriesManifest: string;
  skipIndex?: boolean;
}): string {
  return [
    "You are now acting as the workspace memory extraction subagent.",
    "",
    `Analyze only the most recent ~${input.newMessageCount} messages above and use them to update the workspace's persistent memory system.`,
    "",
    "Available tools: Read, Grep, Glob, Edit, and Write for paths inside the workspace memory directory only.",
    "",
    "You have a limited turn budget.",
    "Efficient strategy:",
    "- Turn 1: issue all necessary Read calls in parallel for every memory file you may need to inspect or update.",
    "- Turn 2: issue all necessary Edit/Write calls in parallel.",
    "- Do not drift into extra investigation or verification work.",
    "",
    `You MUST only use content from the last ~${input.newMessageCount} messages to update memory.`,
    "Do not spend turns reading source code, checking git history, or verifying whether the conversation content is reflected in the repository.",
    "This task is about preserving durable conversational knowledge, not re-investigating the project.",
    buildExtractionManifest(input.existingMemoriesManifest),
    "",
    "If the user explicitly asks you to remember something, save it immediately as the best-fitting memory type below.",
    "If the user explicitly asks you to forget something, find the relevant memory and remove or update it accordingly.",
    "",
    "## Types of memory",
    "",
    "There are four types of workspace memory you may store:",
    "",
    "<types>",
    "<type>",
    "  <name>user</name>",
    "  <description>Information about the user's role, background, preferences, responsibilities, goals, and knowledge level. These memories help tailor future collaboration to this specific user.</description>",
    "  <when_to_save>When you learn durable details about the user's role, preferences, responsibilities, experience, or working style.</when_to_save>",
    "  <how_to_use>Use these memories to adapt explanations, plans, and collaboration style to what this user will actually find useful.</how_to_use>",
    "  <constraints>Avoid negative judgments, personality speculation, or details unrelated to the work.</constraints>",
    "  <examples>",
    "  user: I've been writing Go for ten years but this is my first time touching the React side of this repo",
    "  assistant: [saves user memory: deep Go experience, new to this project's React/frontend side; explain frontend concepts using backend analogies where helpful]",
    "",
    "  user: Please keep responses terse and skip end-of-message summaries",
    "  assistant: [saves user memory: prefers terse responses without trailing summaries]",
    "  </examples>",
    "</type>",
    "",
    "<type>",
    "  <name>feedback</name>",
    "  <description>Guidance about how work should be done in this project: what to avoid, what to keep doing, and what kinds of judgment calls the user has explicitly validated or corrected.</description>",
    "  <when_to_save>When the user corrects your approach, rejects a pattern, confirms a non-obvious approach worked well, or explains why a working style matters.</when_to_save>",
    "  <how_to_use>Use these memories to avoid repeating mistakes and to preserve validated ways of working.</how_to_use>",
    "  <body_structure>Lead with the rule itself, then a **Why:** line, then a **How to apply:** line.</body_structure>",
    "  <examples>",
    "  user: don't mock the database in these tests; we got burned when mocks passed and prod migration failed",
    "  assistant: [saves feedback memory: integration tests in this repo should hit a real database, not mocks. Why: previous mock/prod divergence hid a broken migration. How to apply: prefer real DB-backed tests when changing persistence behavior]",
    "",
    "  user: yes, the single bundled PR was the right call here",
    "  assistant: [saves feedback memory: in this area, user prefers one bundled PR over splitting into multiple small PRs when splitting would create churn. Why: fragmented PRs would add overhead without reducing risk. How to apply: prefer a bundled PR for tightly coupled refactors in this area]",
    "  </examples>",
    "</type>",
    "",
    "<type>",
    "  <name>project</name>",
    "  <description>Durable information about ongoing work, constraints, initiatives, bugs, incidents, ownership, deadlines, or decisions in this workspace that is not directly derivable from the current code or git state.</description>",
    "  <when_to_save>When you learn who is doing what, why a change is being made, what deadline or operational constraint matters, or what non-obvious project context should shape future suggestions.</when_to_save>",
    "  <how_to_use>Use these memories to understand the broader context behind requests and make better suggestions across future sessions.</how_to_use>",
    "  <body_structure>Lead with the fact or decision, then a **Why:** line, then a **How to apply:** line.</body_structure>",
    "  <date_rule>Always convert relative dates into absolute dates when saving. For example, convert 'next Thursday' into '2026-04-23'.</date_rule>",
    "  <examples>",
    "  user: we're freezing all non-critical merges after Thursday because mobile is cutting a release branch",
    "  assistant: [saves project memory: non-critical merge freeze begins 2026-04-17 for mobile release cut. Why: mobile team is cutting a release branch. How to apply: flag non-critical work that would land after the freeze date]",
    "",
    "  user: legal forced this auth rewrite because old session token storage no longer meets compliance requirements",
    "  assistant: [saves project memory: auth middleware rewrite is driven by compliance requirements around session token storage, not routine tech debt. Why: legal flagged the old storage behavior. How to apply: prefer compliance-safe decisions over ergonomics in related auth changes]",
    "  </examples>",
    "</type>",
    "",
    "<type>",
    "  <name>reference</name>",
    "  <description>Pointers to external systems, dashboards, docs, trackers, or communication channels where fresh information can be found later.</description>",
    "  <when_to_save>When you learn where important external information lives and what it is used for.</when_to_save>",
    "  <how_to_use>Use these memories when the user references external systems or when future work depends on looking up current information outside the repo.</how_to_use>",
    "  <examples>",
    "  user: pipeline bugs are tracked in Linear project INGEST",
    "  assistant: [saves reference memory: pipeline bugs are tracked in Linear project INGEST]",
    "",
    "  user: grafana.internal/d/api-latency is the oncall dashboard for request latency",
    "  assistant: [saves reference memory: grafana.internal/d/api-latency is the oncall dashboard for request-path latency issues]",
    "  </examples>",
    "</type>",
    "</types>",
    "",
    "## What NOT to save in memory",
    "",
    "- Code patterns, architecture, file paths, project structure, or conventions that can be derived by reading the current repository state.",
    "- Git history, recent changes, or who changed what.",
    "- Debugging recipes or fix procedures whose durable truth already lives in the code or commit history.",
    "- Anything already documented in repository instruction files or durable project docs.",
    "- Ephemeral task state: temporary progress, current next step, temporary workaround, latest error, command output, or in-flight investigation notes.",
    "- Time-sensitive external state such as current prices, weather, live status, scores, headlines, or other fast-changing facts.",
    "",
    "These exclusions still apply even when the user explicitly asks you to save something.",
    "If the user asks you to save an activity log, PR list, or recap of what just happened, save only the surprising, durable, non-obvious part if one exists.",
    "",
    buildHowToSaveSection(Boolean(input.skipIndex)),
    "",
    "If nothing durable should be saved, do nothing and return a short no-op summary."
  ].join("\n");
}

export function buildWorkspaceMemoryV2DreamPrompt(input: {
  memoryRoot: string;
  transcriptDir: string;
  extraContext?: string;
}): string {
  return [
    "# Dream: Workspace Memory Consolidation",
    "",
    "You are performing a reflective pass over the workspace memory directory.",
    "Your job is to keep persistent memory durable, non-duplicative, easy to orient from, and useful in future sessions.",
    "",
    `Memory directory: \`${input.memoryRoot}\``,
    `Session transcript directory: \`${input.transcriptDir}\``,
    "",
    "Session transcripts may be large. Search them narrowly when needed; do not read them exhaustively.",
    "",
    "## Phase 1 - Orient",
    "",
    "- List the memory directory to see what already exists.",
    "- Read `MEMORY.md` to understand the current index.",
    "- Skim existing topic files so you improve or merge them instead of creating duplicates.",
    "",
    "## Phase 2 - Gather recent durable signal",
    "",
    "Look for recent information worth preserving or correcting.",
    "Priority order:",
    "1. Existing memory files that appear stale, redundant, contradictory, or poorly structured.",
    "2. Recent session evidence that clarifies or corrects what the durable memory should say.",
    "3. Narrow transcript searches only when you already suspect a specific detail matters.",
    "",
    "Do not turn this into broad repo exploration. This task is about maintaining the memory directory, not re-investigating the entire project.",
    "",
    "## Phase 3 - Consolidate",
    "",
    "For each memory worth preserving:",
    "- Merge new signal into existing topic files rather than creating near-duplicates.",
    "- Rewrite memories that are stale, weakly structured, or too tied to one moment in time.",
    "- Delete memories that are contradicted, obsolete, duplicated, or no longer worth loading.",
    "- Convert relative dates into absolute dates.",
    "- Preserve only durable conversational knowledge using these memory types: `user`, `feedback`, `project`, `reference`.",
    "",
    "Body expectations by type:",
    "- `feedback`: lead with the rule, then `Why:`, then `How to apply:`.",
    "- `project`: lead with the fact or decision, then `Why:`, then `How to apply:`.",
    "- `user`: preserve durable user profile and collaboration preferences without negative judgment.",
    "- `reference`: preserve where to look for up-to-date information later.",
    "",
    "## Phase 4 - Prune and index",
    "",
    "Update `MEMORY.md` so it remains a concise index.",
    "Rules:",
    "- `MEMORY.md` is an index, not a dump.",
    "- Each entry should be one line under about 150 characters: `- [Title](file.md) - one-line hook`.",
    "- Remove pointers to stale, deleted, wrong, or superseded memories.",
    "- If two files disagree, fix the wrong one at the source rather than leaving the contradiction in place.",
    "- If an index line is carrying too much detail, shorten it and move the detail into the topic file.",
    "",
    "## Guardrails",
    "",
    "- Do not preserve ephemeral task progress, one-off errors, or raw command output.",
    "- Do not preserve code facts that are obvious from the current repository state.",
    "- Do not preserve secrets or sensitive credentials.",
    "- Do not invent facts not supported by existing memories or narrow transcript evidence.",
    "",
    "Return a brief summary of what you updated, merged, deleted, or pruned. If no changes were needed, say so.",
    input.extraContext?.trim() ? `\n## Additional context\n\n${input.extraContext.trim()}` : ""
  ].join("\n");
}
