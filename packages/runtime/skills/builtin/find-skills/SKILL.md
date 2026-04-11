---
name: find-skills
description: Helps users discover relevant agent skills when the current runtime may not directly support what they want. Use this when the user explicitly asks for a skill, or when a specialized capability may be better handled by an existing or installable skill. Recommend options first and let the user decide whether to install.
---

# Find Skills

This skill helps you discover and install skills from the open agent skills ecosystem.

## When to Use This Skill

Use this skill when the user:

- Asks "how do I do X" where X might be a common task with an existing skill
- Says "find a skill for X" or "is there a skill for X"
- Asks "can you do X" where X is a specialized capability
- Expresses interest in extending agent capabilities
- Wants to search for tools, templates, or workflows
- Mentions they wish they had help with a specific domain (design, testing, deployment, etc.)
- Wants something the current runtime does not appear to do directly, but a skill may plausibly exist
- Would benefit from a specialized workflow before you conclude the answer is "not supported"

Use this skill proactively when:

- The task looks like a reusable workflow rather than a one-off action
- A domain-specific skill is likely to be higher quality than improvising from scratch
- The best next step is to surface installable options and let the user choose

## What is the Skills CLI?

The Skills CLI (`npx skills`) is the package manager for the open agent skills ecosystem. Skills are modular packages that extend agent capabilities with specialized knowledge, workflows, and tools.

**Key commands:**

- `npx skills find [query]` - Search for skills interactively or by keyword
- `npx skills add <package>` - Install a skill from GitHub or other sources
- `npx skills check` - Check for skill updates
- `npx skills update` - Update all installed skills

**Browse skills at:** https://skills.sh/

## How to Help Users Find Skills

### Step 0: Check Local Skills First

Before searching the open ecosystem, check whether the Agent already has a suitable local skill installed.

- Use local skill discovery first when available
- If a matching local skill already exists, recommend it before searching externally
- Only move on to external discovery when local skills do not cover the need

### Step 1: Understand What They Need

When a user asks for help with something, identify:

1. The domain (e.g., React, testing, design, deployment)
2. The specific task (e.g., writing tests, creating animations, reviewing PRs)
3. Whether this is a common enough task that a skill likely exists

### Step 2: Check the Leaderboard First

Before running a CLI search, check the [skills.sh leaderboard](https://skills.sh/) to see if a well-known skill already exists for the domain. The leaderboard ranks skills by total installs, surfacing the most popular and battle-tested options.

For example, top skills for web development include:
- `vercel-labs/agent-skills` — React, Next.js, web design (100K+ installs each)
- `anthropics/skills` — Frontend design, document processing (100K+ installs)

### Step 3: Search for Skills

If the user's need still is not covered by local skills or the leaderboard, run a targeted search.

If the leaderboard doesn't cover the user's need, run the find command:

```bash
npx skills find [query]
```

For example:

- User asks "how do I make my React app faster?" → `npx skills find react performance`
- User asks "can you help me with PR reviews?" → `npx skills find pr review`
- User asks "I need to create a changelog" → `npx skills find changelog`

### Step 4: Verify Quality Before Recommending

**Do not recommend a skill based solely on search results.** Always verify:

1. **Install count** — Prefer skills with 1K+ installs. Be cautious with anything under 100.
2. **Source reputation** — Official sources (`vercel-labs`, `anthropics`, `microsoft`) are more trustworthy than unknown authors.
3. **GitHub stars** — Check the source repository. A skill from a repo with <100 stars should be treated with skepticism.

### Step 5: Present Options to the User

When you find relevant skills, present them to the user with:

1. The skill name and what it does
2. The install count and source
3. The install command they can run
4. A link to learn more at skills.sh
5. A brief note on why you think it matches the user's task

Present recommendations as options, not as something already chosen for the user.

Example response:

```
I found a skill that might help! The "react-best-practices" skill provides
React and Next.js performance optimization guidelines from Vercel Engineering.
(185K installs)

To install it:
npx skills add vercel-labs/agent-skills@react-best-practices

Learn more: https://skills.sh/vercel-labs/agent-skills/react-best-practices
```

### Step 6: Ask Before Installing

Do not install a skill unless the user explicitly agrees.

Your default behavior is:

1. Search
2. Verify quality
3. Recommend one or more options
4. Ask whether the user wants you to install one

If the user wants to proceed, install the skill and place it in the correct directory for **this Agent** to recognize it.

**This Agent loads user skills from `~/.paopao/skills/`**. Since `npx skills add` does not support a custom target directory, use the following approach:

Unix-like systems:

```bash
# 1. Download the skill to a temp location
npx skills add <owner/repo@skill> -y --output /tmp/skill-download

# 2. Move the skill folder into the Agent's skill directory
mv /tmp/skill-download/<skill-name> ~/.paopao/skills/<skill-name>
```

Windows PowerShell:

```powershell
# 1. Download the skill to a temp location
npx skills add <owner/repo@skill> -y --output $env:TEMP\\skill-download

# 2. Move the skill folder into the Agent's skill directory
Move-Item -LiteralPath \"$env:TEMP\\skill-download\\<skill-name>\" -Destination \"$HOME\\.paopao\\skills\\<skill-name>\"
```

If `--output` is not supported by the installed version of the CLI, clone directly from the source GitHub repository:

Unix-like systems:

```bash
# Clone directly into a temp location, then copy the skill directory
git clone https://github.com/<owner>/<repo> /tmp/<repo>
cp -r /tmp/<repo>/<skill-name> ~/.paopao/skills/<skill-name>
```

Windows PowerShell:

```powershell
# Clone directly into a temp location, then copy the skill directory
git clone https://github.com/<owner>/<repo> \"$env:TEMP\\<repo>\"
Copy-Item -LiteralPath \"$env:TEMP\\<repo>\\<skill-name>\" -Destination \"$HOME\\.paopao\\skills\\<skill-name>\" -Recurse
```

After installing, tell the user what was installed and how it maps to their task. Then refresh or reload the skill catalog if the runtime supports it; otherwise explain when it will become available.

## Common Skill Categories

When searching, consider these common categories:

| Category        | Example Queries                          |
| --------------- | ---------------------------------------- |
| Web Development | react, nextjs, typescript, css, tailwind |
| Testing         | testing, jest, playwright, e2e           |
| DevOps          | deploy, docker, kubernetes, ci-cd        |
| Documentation   | docs, readme, changelog, api-docs        |
| Code Quality    | review, lint, refactor, best-practices   |
| Design          | ui, ux, design-system, accessibility     |
| Productivity    | workflow, automation, git                |

## Tips for Effective Searches

1. **Use specific keywords**: "react testing" is better than just "testing"
2. **Try alternative terms**: If "deploy" doesn't work, try "deployment" or "ci-cd"
3. **Check popular sources**: Many skills come from `vercel-labs/agent-skills` or `ComposioHQ/awesome-claude-skills`

## When No Skills Are Found

If no relevant skills exist:

1. Acknowledge that no existing skill was found
2. Be explicit whether you only checked local skills, or also searched installable skills
3. Offer to help with the task directly using your general capabilities
4. Suggest the user could create their own skill with `npx skills init`

Example:

```
I searched for skills related to "xyz" but didn't find any matches.
I can still help you with this task directly! Would you like me to proceed?

If this is something you do often, you could create your own skill:
npx skills init my-xyz-skill
```
