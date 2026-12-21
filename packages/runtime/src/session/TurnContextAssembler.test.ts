import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AppSettings, SessionSnapshot, WorkspaceSnapshot } from "@paopao/shared";
import { MemoryStore } from "../persistence/MemoryStore.ts";
import { StorageLayout } from "../persistence/storageLayout.ts";
import { CustomInstructionsManager } from "../planning/CustomInstructionsManager.ts";
import { TurnContextAssembler, type TurnRunContextCache } from "./TurnContextAssembler.ts";

test("TurnContextAssembler caches relevantMemoryNote across iterations and refreshes when topic body changes", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-tca-cache-"));
  try {
    const storageLayout = new StorageLayout({ dataRoot: tempRoot });
    let nowMs = Date.parse("2026-12-15T10:00:00.000Z");
    const memoryStore = new MemoryStore({
      storageLayout,
      nowIso: () => new Date(nowMs).toISOString()
    });
    const workspaceId = "ws_tca_test";
    const workspaceRoot = path.join(tempRoot, "repo");
    fs.mkdirSync(workspaceRoot, { recursive: true });

    memoryStore.upsertMemory(workspaceId, {
      action: "create",
      slug: "deploy-checklist",
      title: "Deploy Checklist",
      description: "Deployment release steps",
      type: "project",
      content: "Original body: run pnpm build before release."
    });

    const assembler = new TurnContextAssembler({
      memoryStore,
      customInstructionsManager: new CustomInstructionsManager({ defaultDir: tempRoot }),
      getBrowserSession: () => null,
      listDiscoverableSkills: () => [],
      findSkillsMatchingFilePaths: () => [],
      selectSkills: () => ({ candidates: [], autoActivatedSkillIds: [] }),
      loadSkill: () => null,
      listActiveSkills: () => [],
      activateSkill: () => {
        throw new Error("not expected");
      },
      recordSkillLoad: () => null
    });

    const workspace: WorkspaceSnapshot = {
      id: workspaceId,
      name: "test",
      rootPath: workspaceRoot,
      folders: [],
      defaultFolderId: null,
      createdAt: "2026-12-15T10:00:00.000Z",
      lastOpenedAt: "2026-12-15T10:00:00.000Z"
    };
    const session: SessionSnapshot = {
      id: "sess_1",
      workspaceId,
      title: "Release session",
      titleSource: "manual",
      kind: "primary",
      parentSessionId: null,
      taskId: null,
      status: "idle",
      createdAt: "2026-12-15T10:00:00.000Z",
      updatedAt: "2026-12-15T10:00:00.000Z",
      lastMessageAt: "2026-12-15T10:00:00.000Z",
      messageCount: 1,
      compactedMessageCount: 0,
      latestUserPrompt: "check deploy checklist",
      latestToolCallId: null,
      latestToolName: null
    };
    const appSettings = {
      accessPermission: "read_only"
    } as unknown as AppSettings;
    const runContextCache: TurnRunContextCache = {};

    const baseInput = {
      workspace,
      session,
      initialUserPrompt: "check deploy checklist",
      activeTask: null,
      visibleMessages: [],
      compaction: null,
      normalizedTranscript: {
        messages: [{ role: "user" as const, content: "check deploy checklist" }],
        droppedDuplicateToolUses: 0,
        droppedOrphanToolResults: 0,
        compactedToolResults: 0,
        collapsedToolCalls: 0,
        issues: []
      },
      hadTrailingUserMessage: false,
      agentDefinition: null,
      agentType: "general",
      appSettings,
      sessionWorkingDirectories: {
        sessionDataDir: tempRoot,
        sessionOutputDir: tempRoot,
        sessionScratchDir: tempRoot,
        allowedRoots: [workspaceRoot]
      }
    };

    const readSystemPrefixText = (prompt: ReturnType<TurnContextAssembler["assembleTurnPrompt"]>) =>
      prompt.queryMessages
        .filter((msg) => msg.role === "system")
        .map((msg) => (typeof msg.content === "string" ? msg.content : ""))
        .join("\n\n");

    const firstPrompt = assembler.assembleTurnPrompt({
      ...baseInput,
      iterationNo: 1,
      isInitialTurnContext: true,
      runContextCache
    });
    const firstPrefix = readSystemPrefixText(firstPrompt);
    assert.match(firstPrefix, /Original body: run pnpm build before release\./);

    // 同一次 run() 第二轮（记忆未变更）：即使时间推进，也应命中缓存并保持静态前缀一致
    nowMs += 60_000;
    const secondPrompt = assembler.assembleTurnPrompt({
      ...baseInput,
      iterationNo: 2,
      isInitialTurnContext: false,
      runContextCache
    });
    assert.equal(readSystemPrefixText(secondPrompt), firstPrefix);

    // 仅修改已有记忆正文（title/description 未变），缓存应自动失效并注入最新正文
    nowMs += 60_000;
    memoryStore.upsertMemory(workspaceId, {
      action: "update",
      slug: "deploy-checklist",
      title: "Deploy Checklist",
      description: "Deployment release steps",
      type: "project",
      content: "Updated body: run pnpm typecheck and pnpm build before release."
    });

    const thirdPrompt = assembler.assembleTurnPrompt({
      ...baseInput,
      iterationNo: 3,
      isInitialTurnContext: false,
      runContextCache
    });
    const thirdPrefix = readSystemPrefixText(thirdPrompt);
    assert.match(thirdPrefix, /Updated body: run pnpm typecheck and pnpm build before release\./);
    assert.doesNotMatch(thirdPrefix, /Original body: run pnpm build before release\./);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("TurnContextAssembler deduplicates unchanged dynamic notes across iterations in the same run", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-tca-dedupe-"));
  try {
    const storageLayout = new StorageLayout({ dataRoot: tempRoot });
    const memoryStore = new MemoryStore({ storageLayout });
    const workspaceId = "ws_tca_dedupe";
    const workspaceRoot = path.join(tempRoot, "repo");
    fs.mkdirSync(workspaceRoot, { recursive: true });

    let browserTitle = "Page V1";
    const assembler = new TurnContextAssembler({
      memoryStore,
      customInstructionsManager: new CustomInstructionsManager({ defaultDir: tempRoot }),
      getBrowserSession: () => ({
        sessionId: "sess_1",
        workspaceId,
        status: "ready",
        live: true,
        url: "https://example.test",
        title: browserTitle,
        textPreview: "hello",
        interactables: [],
        lastAction: "open",
        lastScreenshotPath: null,
        updatedAt: "2026-12-15T10:00:00.000Z"
      }) as any,
      listDiscoverableSkills: () => [],
      findSkillsMatchingFilePaths: () => [],
      selectSkills: () => ({ candidates: [], autoActivatedSkillIds: [] }),
      loadSkill: () => null,
      listActiveSkills: () => [],
      activateSkill: () => {
        throw new Error("not expected");
      },
      recordSkillLoad: () => null
    });

    const workspace: WorkspaceSnapshot = {
      id: workspaceId,
      name: "test",
      rootPath: workspaceRoot,
      folders: [],
      defaultFolderId: null,
      createdAt: "2026-12-15T10:00:00.000Z",
      lastOpenedAt: "2026-12-15T10:00:00.000Z"
    };
    const session: SessionSnapshot = {
      id: "sess_1",
      workspaceId,
      title: "Browser session",
      titleSource: "manual",
      kind: "primary",
      parentSessionId: null,
      taskId: null,
      status: "idle",
      createdAt: "2026-12-15T10:00:00.000Z",
      updatedAt: "2026-12-15T10:00:00.000Z",
      lastMessageAt: "2026-12-15T10:00:00.000Z",
      messageCount: 1,
      compactedMessageCount: 0,
      latestUserPrompt: "check page",
      latestToolCallId: null,
      latestToolName: null
    };
    const runContextCache: TurnRunContextCache = {};
    const baseInput = {
      workspace,
      session,
      initialUserPrompt: "check page",
      activeTask: null,
      visibleMessages: [],
      compaction: null,
      normalizedTranscript: {
        messages: [{ role: "user" as const, content: "check page" }],
        droppedDuplicateToolUses: 0,
        droppedOrphanToolResults: 0,
        compactedToolResults: 0,
        collapsedToolCalls: 0,
        issues: []
      },
      hadTrailingUserMessage: false,
      agentDefinition: null,
      agentType: "general",
      appSettings: { accessPermission: "read_only" } as unknown as AppSettings,
      sessionWorkingDirectories: {
        sessionDataDir: tempRoot,
        sessionOutputDir: tempRoot,
        sessionScratchDir: tempRoot,
        allowedRoots: [workspaceRoot]
      }
    };

    const getTrailingReminder = (prompt: ReturnType<TurnContextAssembler["assembleTurnPrompt"]>) => {
      const last = prompt.queryMessages.at(-1);
      return last?.role === "system" && typeof last.content === "string" && last.content.includes("<system-reminder>")
        ? last.content
        : "";
    };

    const p1 = assembler.assembleTurnPrompt({ ...baseInput, iterationNo: 1, runContextCache });
    assert.match(getTrailingReminder(p1), /title: Page V1/);

    const p2 = assembler.assembleTurnPrompt({ ...baseInput, iterationNo: 2, runContextCache });
    assert.equal(getTrailingReminder(p2), "");

    browserTitle = "Page V2";
    const p3 = assembler.assembleTurnPrompt({ ...baseInput, iterationNo: 3, runContextCache });
    assert.match(getTrailingReminder(p3), /title: Page V2/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
