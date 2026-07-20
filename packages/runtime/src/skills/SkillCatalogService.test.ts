import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SkillCatalogService } from "./SkillCatalogService.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(input: {
  rootDir: string;
  name: string;
  title: string;
  description: string;
  tags?: string[];
  extraFrontmatter?: string[];
  body?: string;
  resources?: Array<{ relativePath: string; content: string }>;
}): string {
  const skillDir = path.join(input.rootDir, input.name);
  fs.mkdirSync(skillDir, { recursive: true });

  const frontmatter = [
    "---",
    `name: ${input.name}`,
    `title: ${input.title}`,
    `description: ${input.description}`,
    `tags: [${(input.tags ?? []).join(", ")}]`,
    ...(input.extraFrontmatter ?? []),
    "---"
  ].join("\n");

  const body = input.body ?? [
    "# Skill",
    "",
    "## Use When",
    "- Default use case",
    "",
    "## Avoid When",
    "- Default avoid case",
    "",
    "## Quick Start",
    "1. Read the nearest file.",
    "",
    "## Workflow",
    "Follow the local evidence."
  ].join("\n");

  fs.writeFileSync(path.join(skillDir, "SKILL.md"), `${frontmatter}\n${body}\n`, "utf8");

  for (const resource of input.resources ?? []) {
    const resourcePath = path.join(skillDir, resource.relativePath);
    fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
    fs.writeFileSync(resourcePath, resource.content, "utf8");
  }

  return skillDir;
}

test("SkillCatalogService migrates workspace skills into the global user root", () => {
  const builtinRoot = createTempDir("skill-builtin-");
  const userRoot = createTempDir("skill-user-");
  const workspaceRoot = createTempDir("skill-workspace-");
  const workspaceSkillsRoot = path.join(workspaceRoot, ".paopao", "skills");

  writeSkill({
    rootDir: builtinRoot,
    name: "shared-skill",
    title: "Shared Skill Builtin",
    description: "Builtin shared skill.",
    tags: ["builtin"]
  });
  writeSkill({
    rootDir: userRoot,
    name: "user-helper",
    title: "User Helper",
    description: "User scoped helper.",
    tags: ["user"]
  });
  writeSkill({
    rootDir: workspaceSkillsRoot,
    name: "shared-skill",
    title: "Shared Skill Workspace",
    description: "Workspace override.",
    tags: ["workspace"],
    resources: [
      {
        relativePath: "scripts/check.sh",
        content: "#!/usr/bin/env bash\necho workspace\n"
      }
    ]
  });

  const service = new SkillCatalogService({
    builtinRoots: [builtinRoot],
    userRoot,
    nowIso: () => "2026-04-09T10:00:00.000Z"
  });

  const skills = service.listSkills(workspaceRoot);
  assert.equal(skills.length, 3);

  const migratedSkill = skills.find((skill) => skill.id === "skill:user:shared-skill");
  const builtinSkill = skills.find((skill) => skill.id === "skill:builtin:shared-skill");
  const userSkill = skills.find((skill) => skill.id === "skill:user:user-helper");

  assert.ok(migratedSkill);
  assert.ok(builtinSkill);
  assert.ok(userSkill);
  assert.equal(migratedSkill.status, "enabled");
  assert.equal(builtinSkill.status, "shadowed");
  assert.equal(builtinSkill.shadowedBySkillId, migratedSkill.id);
  assert.equal(migratedSkill.skillDir, path.join(userRoot, "shared-skill"));
  assert.equal(migratedSkill.resourceIndex[0]?.relativePath, "scripts/check.sh");
  assert.ok(fs.existsSync(path.join(userRoot, "shared-skill", "SKILL.md")));
  assert.equal(skills.some((skill) => (skill.scope as string) === "workspace"), false);

  const overview = service.load(workspaceRoot, {
    skillId: migratedSkill.id,
    mode: "overview"
  });
  assert.ok(overview);
  assert.deepEqual(
    overview.sections.map((section) => section.section),
    ["use_when", "avoid_when", "quick_start"]
  );

  const resource = service.load(workspaceRoot, {
    skillId: migratedSkill.id,
    mode: "resource",
    resourcePath: "scripts/check.sh"
  });
  assert.ok(resource);
  assert.equal(resource.skillDir, migratedSkill.skillDir);
  assert.equal(resource.resources.length, 1);
  assert.equal(resource.resources[0]?.kind, "script");
});

test("SkillCatalogService imports and exports global user skills", () => {
  const builtinRoot = createTempDir("skill-builtin-");
  const userRoot = createTempDir("skill-user-");
  const workspaceRoot = createTempDir("skill-workspace-");
  const sourceRoot = createTempDir("skill-import-source-");
  const exportRoot = createTempDir("skill-export-root-");

  writeSkill({
    rootDir: builtinRoot,
    name: "builtin-skill",
    title: "Builtin Skill",
    description: "Builtin catalog entry."
  });
  const importedSkillDir = writeSkill({
    rootDir: sourceRoot,
    name: "workspace-imported",
    title: "Workspace Imported",
    description: "Imported into global user scope.",
    resources: [
      {
        relativePath: "templates/summary.md",
        content: "# Template\n"
      }
    ]
  });

  const service = new SkillCatalogService({
    builtinRoots: [builtinRoot],
    userRoot
  });

  const imported = service.importSkill({
    workspaceRoot,
    sourcePath: importedSkillDir,
    scope: "user"
  });

  assert.equal(imported.id, "skill:user:workspace-imported");
  assert.ok(fs.existsSync(path.join(userRoot, "workspace-imported", "SKILL.md")));

  const exportedPath = service.exportSkill({
    workspaceRoot,
    skillId: imported.id,
    destinationPath: exportRoot
  });

  assert.equal(exportedPath, path.join(exportRoot, "workspace-imported"));
  assert.ok(fs.existsSync(path.join(exportedPath, "SKILL.md")));
  assert.ok(fs.existsSync(path.join(exportedPath, "templates", "summary.md")));
});

test("SkillCatalogService treats file_patterns as conditional activation and matches workspace files", () => {
  const userRoot = createTempDir("skill-user-");
  const workspaceRoot = createTempDir("skill-workspace-");
  const docsDir = path.join(workspaceRoot, "docs");
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, "guide.md"), "# Guide\n", "utf8");

  writeSkill({
    rootDir: userRoot,
    name: "doc-writer",
    title: "Doc Writer",
    description: "Writes docs when markdown files are in play.",
    extraFrontmatter: ['file_patterns: ["docs/**/*.md"]']
  });
  writeSkill({
    rootDir: userRoot,
    name: "always-on",
    title: "Always On",
    description: "Always discoverable."
  });

  const service = new SkillCatalogService({
    userRoot
  });

  const conditionalSkill = service.getSkill(workspaceRoot, "skill:user:doc-writer");
  const unconditionalSkill = service.getSkill(workspaceRoot, "skill:user:always-on");

  assert.ok(conditionalSkill);
  assert.ok(unconditionalSkill);
  assert.equal(conditionalSkill.conditional, true);
  assert.equal(unconditionalSkill.conditional, false);

  const discoverableWithoutActivation = service.listDiscoverableSkills(workspaceRoot, [], {
    enabledOnly: true
  });
  assert.deepEqual(
    discoverableWithoutActivation.map((skill) => skill.id),
    ["skill:user:always-on"]
  );

  const matched = service.getSkillsMatchingFilePaths(workspaceRoot, ["docs/guide.md"], {
    enabledOnly: true
  });
  assert.deepEqual(
    matched.map((skill) => skill.id),
    ["skill:user:doc-writer"]
  );

  const discoverableWithActivation = service.listDiscoverableSkills(
    workspaceRoot,
    ["skill:user:doc-writer"],
    { enabledOnly: true }
  );
  assert.deepEqual(
    discoverableWithActivation.map((skill) => skill.id).sort(),
    ["skill:user:always-on", "skill:user:doc-writer"]
  );
});

test("SkillCatalogService.touchSkillLastUsedAt refreshes one skill without a full re-scan", () => {
  const userRoot = createTempDir("skill-user-");
  const workspaceRoot = createTempDir("skill-workspace-");

  writeSkill({
    rootDir: userRoot,
    name: "alpha",
    title: "Alpha",
    description: "Alpha skill."
  });
  writeSkill({
    rootDir: userRoot,
    name: "beta",
    title: "Beta",
    description: "Beta skill."
  });

  const usage = new Map<string, string | null>([
    ["skill:user:alpha", null],
    ["skill:user:beta", null]
  ]);
  let scanCount = 0;
  const service = new SkillCatalogService({
    userRoot,
    nowIso: () => "2026-04-09T10:00:00.000Z",
    readLastUsedAt: (skillId) => {
      scanCount += 1;
      return usage.get(skillId) ?? null;
    }
  });

  // Populate the cache. readLastUsedAt fires once per skill during the scan.
  service.listSkills(workspaceRoot);
  const scansAfterInitialScan = scanCount;

  const alphaBefore = service.getSkill(workspaceRoot, "skill:user:alpha");
  assert.equal(alphaBefore?.lastUsedAt, null);

  usage.set("skill:user:alpha", "2026-04-10T10:00:00.000Z");
  service.touchSkillLastUsedAt(workspaceRoot, "skill:user:alpha");

  // Only the touched skill's lastUsedAt is re-read; the other skill is NOT
  // re-scanned (no full reload).
  assert.equal(scanCount, scansAfterInitialScan + 1);

  const alphaAfter = service.getSkill(workspaceRoot, "skill:user:alpha");
  assert.equal(alphaAfter?.lastUsedAt, "2026-04-10T10:00:00.000Z");

  // The untouched skill is still present and unchanged.
  const betaAfter = service.getSkill(workspaceRoot, "skill:user:beta");
  assert.equal(betaAfter?.lastUsedAt, null);

  // touchSkillLastUsedAt on a cold cache is a no-op (no throw, no scan).
  const coldScanCountBefore = scanCount;
  service.touchSkillLastUsedAt(createTempDir("skill-cold-"), "skill:user:alpha");
  assert.equal(scanCount, coldScanCountBefore);
});
