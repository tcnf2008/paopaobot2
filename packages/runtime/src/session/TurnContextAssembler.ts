import path from "node:path";
import { getTranscriptToolName } from "@paopao/shared";
import type {
  ActiveSkillSnapshot,
  AppSettings,
  BrowserSessionSnapshot,
  SessionCompactionSnapshot,
  SessionSnapshot,
  SkillContentLoadRequest,
  SkillContentSnapshot,
  SkillListFilterInput,
  SkillLoadLevel,
  SkillSectionName,
  SkillSelectionCandidateSnapshot,
  SkillSnapshot,
  TaskSnapshot,
  TranscriptMessageSnapshot,
  WorkspaceSnapshot
} from "@paopao/shared";
import type { AgentDefinition } from "../agents/AgentRegistry.ts";
import type { MemoryLocation, MemoryTopic } from "../memory/types.ts";
import { evaluateMemoryFreshness } from "../memory/memoryFreshness.ts";
import { MemoryStore, scoreMemory } from "../persistence/MemoryStore.ts";
import { CustomInstructionsManager } from "../planning/CustomInstructionsManager.ts";
import {
  buildQueryTurnPrompt,
  getQueryProtocolMessageText,
  type QueryProtocolMessage,
  type QueryTurnPrompt
} from "../planning/prompt.ts";
import type { SessionWorkingDirectories } from "../tooling/types.ts";
import type { normalizeTranscriptForModel } from "./messageProtocol.ts";

export type TurnContextAssemblerOptions = {
  memoryStore: MemoryStore;
  customInstructionsManager: CustomInstructionsManager;
  getBrowserSession: (
    workspaceRoot: string,
    workspaceId: string,
    sessionId: string
  ) => BrowserSessionSnapshot | null;
  listDiscoverableSkills: (
    workspaceRoot: string,
    activeSkillIds: string[],
    input?: SkillListFilterInput
  ) => SkillSnapshot[];
  findSkillsMatchingFilePaths: (
    workspaceRoot: string,
    filePaths: string[],
    input?: SkillListFilterInput
  ) => SkillSnapshot[];
  selectSkills: (input: {
    workspace: WorkspaceSnapshot;
    session: SessionSnapshot;
    latestUserPrompt: string;
    activeTaskText: string | null;
    activeFilePaths: string[];
    matchedFilePatternSkillIds: string[];
    activeSkillIds: string[];
    maxCandidates: number;
  }) => {
    candidates: SkillSelectionCandidateSnapshot[];
    autoActivatedSkillIds: string[];
  };
  loadSkill: (workspaceRoot: string, input: SkillContentLoadRequest) => SkillContentSnapshot | null;
  listActiveSkills: (workspaceRoot: string, sessionId: string) => ActiveSkillSnapshot[];
  activateSkill: (input: {
    rootPath: string;
    workspaceId: string;
    sessionId: string;
    skillId: string;
    triggerMode: "explicit" | "suggested" | "auto" | "manual";
    selectionReasons: string[];
  }) => ActiveSkillSnapshot;
  recordSkillLoad: (input: {
    rootPath: string;
    sessionId: string;
    skillId: string;
    loadLevel: SkillLoadLevel;
    loadedSections?: SkillSectionName[];
    loadedResourcePaths?: string[];
  }) => ActiveSkillSnapshot | null;
  getActivatedDynamicTools?: (sessionId: string) => ReadonlySet<string>;
};

export type TurnRunContextCache = {
  memoryManifestSignature?: string;
  relevantMemoryNote?: string | null;
  skillDiscoveryNotes?: string[];
  lastDynamicNoteSignatures?: Record<string, string>;
};

export type AssembleTurnPromptInput = {
  workspace: WorkspaceSnapshot;
  session: SessionSnapshot;
  iterationNo: number;
  isInitialTurnContext?: boolean;
  runContextCache?: TurnRunContextCache;
  initialUserPrompt: string;
  activeTask: TaskSnapshot | null;
  visibleMessages: TranscriptMessageSnapshot[];
  compaction: SessionCompactionSnapshot | null;
  normalizedTranscript: ReturnType<typeof normalizeTranscriptForModel>;
  hadTrailingUserMessage: boolean;
  agentDefinition: AgentDefinition | null;
  agentType: string;
  appSettings: AppSettings;
  sessionWorkingDirectories: SessionWorkingDirectories;
  extraContextNotes?: string[];
};

/**
 * 每轮模型推理的上下文装配器：
 * 集中负责 Skill 条件发现/激活/分级加载、Durable Memory 索引与相关性召回、
 * Browser 会话摘要及协议注记的组装，让 QueryLoop 聚焦于状态机调度。
 */
export class TurnContextAssembler {
  constructor(private readonly options: TurnContextAssemblerOptions) {}

  assembleTurnPrompt(input: AssembleTurnPromptInput): QueryTurnPrompt {
    const { workspace, session, activeTask, visibleMessages, compaction, normalizedTranscript } = input;
    const browserSession = this.options.getBrowserSession(workspace.id, workspace.id, session.id);
    const activeFilePaths = this.extractActiveFilePaths(visibleMessages, compaction);
    const activeSkills = this.options.listActiveSkills(workspace.rootPath, session.id);
    const activeSkillIdsBefore = new Set(activeSkills.map((skill) => skill.skillId));
    const matchedConditionalSkills = this.activateConditionalSkillsForTurn(
      workspace,
      session,
      activeFilePaths,
      activeSkills
    );
    const hasNewConditionalActivation = matchedConditionalSkills.some(
      (skill) => !activeSkillIdsBefore.has(skill.id)
    );
    const activeSkillsAfterConditionalActivation = hasNewConditionalActivation
      ? this.options.listActiveSkills(workspace.rootPath, session.id)
      : activeSkills;
    const initialSkillSelection = this.selectSkillsForTurn(
      workspace,
      session,
      activeTask,
      input.initialUserPrompt,
      activeFilePaths,
      activeSkillsAfterConditionalActivation,
      matchedConditionalSkills.map((skill) => skill.id)
    );
    const autoActivatedCandidates = initialSkillSelection.candidates.filter((candidate) =>
      initialSkillSelection.autoActivatedSkillIds.includes(candidate.skillId)
    );
    for (const candidate of autoActivatedCandidates) {
      this.options.activateSkill({
        rootPath: workspace.rootPath,
        workspaceId: workspace.id,
        sessionId: session.id,
        skillId: candidate.skillId,
        triggerMode: "auto",
        selectionReasons: candidate.reasons
      });
    }
    const updatedActiveSkills =
      autoActivatedCandidates.length > 0
        ? this.options.listActiveSkills(workspace.rootPath, session.id)
        : activeSkillsAfterConditionalActivation;
    const skillSelection =
      autoActivatedCandidates.length > 0
        ? this.selectSkillsForTurn(
            workspace,
            session,
            activeTask,
            input.initialUserPrompt,
            activeFilePaths,
            updatedActiveSkills,
            matchedConditionalSkills.map((skill) => skill.id)
          )
        : initialSkillSelection;
    const finalizedActiveSkills = this.syncActiveSkillLoadLevelsForTurn(
      workspace,
      session,
      skillSelection.candidates,
      updatedActiveSkills
    );

    const isInitialIteration = input.isInitialTurnContext ?? input.iterationNo <= 1;
    const manifestNotes = this.getDurableMemoryManifestNotes(workspace.id, input.agentType);
    const topicSignatures = this.getDurableMemoryLocations(input.agentType)
      .map((location) => this.options.memoryStore.getTopicsSignature?.(workspace.id, location) ?? "")
      .join("\n");
    const memoryManifestSignature = `${manifestNotes.join("\n")}\n---\n${topicSignatures}`;
    const effectiveMemoryQuery = this.resolveEffectiveMemoryQuery(
      normalizedTranscript.messages,
      input.initialUserPrompt
    );
    // 在单次 run() 首轮召回相关性记忆并直接缓存渲染后的静态文本，后续迭代复用以保持顶部 system prefix
    // 字节级稳定（避免动态 [already consulted] 标记或时间戳变化击穿 Prompt Caching）；
    // 当同一次 run() 内发生 MemoryWrite/MemoryDelete 或直接改写记忆正文导致 manifest/topic 签名变化时自动刷新。
    let relevantMemoryNote: string | null = null;
    if (input.runContextCache) {
      if (
        input.runContextCache.relevantMemoryNote === undefined ||
        input.runContextCache.memoryManifestSignature !== memoryManifestSignature
      ) {
        const recalled = this.getRelevantDurableMemories(
          workspace.id,
          effectiveMemoryQuery,
          input.agentType
        );
        input.runContextCache.memoryManifestSignature = memoryManifestSignature;
        input.runContextCache.relevantMemoryNote =
          recalled.length > 0 ? this.buildMemoryContextNote(recalled) : null;
      }
      relevantMemoryNote = input.runContextCache.relevantMemoryNote;
    } else if (isInitialIteration) {
      const recalled = this.getRelevantDurableMemories(
        workspace.id,
        effectiveMemoryQuery,
        input.agentType
      );
      if (recalled.length > 0) {
        const surfacedMemories = this.collectSurfacedMemoryPaths(normalizedTranscript.messages);
        relevantMemoryNote = this.buildMemoryContextNote(recalled, surfacedMemories);
      }
    }

    let skillDiscoveryNotes: string[];
    if (input.runContextCache) {
      if (input.runContextCache.skillDiscoveryNotes === undefined || hasNewConditionalActivation) {
        input.runContextCache.skillDiscoveryNotes = this.buildSkillDiscoveryDigest(
          workspace.rootPath,
          skillSelection.candidates,
          finalizedActiveSkills
        );
      }
      skillDiscoveryNotes = input.runContextCache.skillDiscoveryNotes;
    } else {
      skillDiscoveryNotes =
        isInitialIteration || hasNewConditionalActivation
          ? this.buildSkillDiscoveryDigest(
              workspace.rootPath,
              skillSelection.candidates,
              finalizedActiveSkills
            )
          : [];
    }

    const globalInstructions = this.options.customInstructionsManager.loadInstructions();
    const workspaceRoots = workspace.folders?.length
      ? workspace.folders.map((folder) => folder.path)
      : [workspace.rootPath];
    const projectInstructions =
      this.options.customInstructionsManager.loadProjectInstructions?.(workspaceRoots) ?? null;
    const customInstructions = [globalInstructions, projectInstructions].filter(Boolean).join("\n\n") || null;

    const latestToolWasBrowser = this.wasLatestToolBrowserAction(visibleMessages);
    const { staticNotes, dynamicNotes } = this.buildContextNotes(
      session,
      activeTask,
      normalizedTranscript,
      input.hadTrailingUserMessage,
      manifestNotes,
      relevantMemoryNote,
      skillDiscoveryNotes,
      this.buildActiveSkillContentNotes(
        workspace.rootPath,
        finalizedActiveSkills
      ),
      finalizedActiveSkills,
      browserSession,
      isInitialIteration || latestToolWasBrowser,
      input.runContextCache
    );

    return buildQueryTurnPrompt({
      workspaceRoot: workspace.rootPath,
      workspaceFolders: workspace.folders,
      accessPermission: input.appSettings.accessPermission,
      sessionDataDir: input.sessionWorkingDirectories.sessionDataDir,
      sessionOutputDir: input.sessionWorkingDirectories.sessionOutputDir,
      sessionScratchDir: input.sessionWorkingDirectories.sessionScratchDir,
      iterationNo: input.iterationNo,
      session,
      activeTask,
      transcriptMessages: normalizedTranscript.messages,
      compaction,
      agentDefinition: input.agentDefinition,
      customInstructions,
      activatedDynamicToolNames: this.options.getActivatedDynamicTools?.(session.id),
      contextNotes: staticNotes,
      dynamicContextNotes: [
        ...dynamicNotes,
        ...(input.extraContextNotes ?? [])
      ]
    });
  }

  getDurableMemoryManifestNotes(workspaceRef: string, agentType: string): string[] {
    return this.getDurableMemoryLocations(agentType)
      .map((location) => {
        const manifest = this.options.memoryStore.readIndex(workspaceRef, location);
        if (!manifest) {
          return null;
        }
        return this.buildMemoryManifestNote(location, manifest);
      })
      .filter((note): note is string => Boolean(note));
  }

  private buildContextNotes(
    session: SessionSnapshot,
    activeTask: TaskSnapshot | null,
    normalization: ReturnType<typeof normalizeTranscriptForModel>,
    hadTrailingUserMessage: boolean,
    manifestNotes: string[],
    relevantMemoryNote: string | null = null,
    skillDiscoveryNotes: string[] = [],
    activeSkillContentNotes: string[] = [],
    activeSkills: ActiveSkillSnapshot[] = [],
    browserSession: BrowserSessionSnapshot | null = null,
    includeDetailedBrowserPreview: boolean = true,
    runContextCache?: TurnRunContextCache
  ): { staticNotes: string[]; dynamicNotes: string[] } {
    // 静态/低频变动的上下文留在前置 system prefix 中，确保 Prompt Caching 前缀稳定，
    // 同时避免无实质变化的元数据触发尾部 <system-reminder> 在 OpenAI 协议下追加多余的 role="user" 消息。
    const staticNotes: string[] = [...manifestNotes];
    if (session.title) {
      staticNotes.push(`Session title: ${session.title}.`);
    }
    if (session.kind === "sidechain" && session.parentSessionId) {
      staticNotes.push(`This is a sidechain session spawned from parent session ${session.parentSessionId}.`);
    }
    // 已稳定激活（overview / full 级）的 Skill 内容放入静态前缀，避免每轮在缓存断点后全价重发
    if (activeSkillContentNotes.length > 0) {
      staticNotes.push(...activeSkillContentNotes);
    }
    if (relevantMemoryNote) {
      staticNotes.push(relevantMemoryNote);
    }
    if (skillDiscoveryNotes.length > 0) {
      staticNotes.push(...skillDiscoveryNotes);
    }

    // 每轮可能动态变化的运行时状态放入尾部 dynamicContextNotes；
    // 同一 run() 内未发生实质变化的状态注记跳过重复注入，降低无缓存尾部输入 token 消耗。
    const dynamicNotes: string[] = [];
    const pushDeduplicatedDynamicNote = (key: string, note: string) => {
      if (!runContextCache) {
        dynamicNotes.push(note);
        return;
      }
      if (!runContextCache.lastDynamicNoteSignatures) {
        runContextCache.lastDynamicNoteSignatures = {};
      }
      if (runContextCache.lastDynamicNoteSignatures[key] === note) {
        return;
      }
      runContextCache.lastDynamicNoteSignatures[key] = note;
      dynamicNotes.push(note);
    };

    if (activeTask) {
      pushDeduplicatedDynamicNote(
        "activeTask",
        [
          `Task id: ${activeTask.id}.`,
          `Task kind: ${activeTask.kind}.`,
          `Task status: ${activeTask.status}.`,
          `Task input: ${activeTask.input}.`,
          activeTask.latestSummary ? `Task summary: ${activeTask.latestSummary}.` : null,
          activeTask.resolution?.outcome ? `Task outcome: ${activeTask.resolution.outcome}.` : null,
          activeTask.resolution?.verification.length
            ? `Task verification: ${activeTask.resolution.verification.map((item) => `[${item.status}] ${item.label}`).join(" | ")}.`
            : null,
          activeTask.resolution?.risks.length
            ? `Task risks: ${activeTask.resolution.risks.join(" | ")}.`
            : null,
          activeTask.plan.length > 0
            ? `Task plan: ${activeTask.plan.map((step) => `[${step.status}] ${step.title}`).join(" | ")}.`
            : null
        ]
          .filter(Boolean)
          .join(" ")
      );
    }

    if (hadTrailingUserMessage) {
      dynamicNotes.push(
        "The transcript was recovered from an interrupted state where the most recent durable message came from the user. Resume from the existing context instead of restarting the task."
      );
    }

    if (activeSkills.length > 0) {
      pushDeduplicatedDynamicNote("activeSkills", this.buildActiveSkillsNote(activeSkills));
    }

    if (browserSession) {
      const browserStateSignature = JSON.stringify([
        browserSession.status,
        browserSession.live,
        browserSession.title ?? "",
        browserSession.url ?? "",
        browserSession.lastAction ?? "",
        browserSession.lastScreenshotPath ?? "",
        browserSession.textPreview ?? "",
        browserSession.interactables
          .slice(0, 8)
          .map((element) => [element.selector, element.tagName, element.text])
      ]);
      if (runContextCache) {
        if (!runContextCache.lastDynamicNoteSignatures) {
          runContextCache.lastDynamicNoteSignatures = {};
        }
        const prevBrowserSig = runContextCache.lastDynamicNoteSignatures["browserSession"];
        const prevBrowserDetail = runContextCache.lastDynamicNoteSignatures["browserSessionDetail"] === "1";
        const needsReinject =
          prevBrowserSig !== browserStateSignature ||
          (includeDetailedBrowserPreview && !prevBrowserDetail);
        if (needsReinject) {
          runContextCache.lastDynamicNoteSignatures["browserSession"] = browserStateSignature;
          runContextCache.lastDynamicNoteSignatures["browserSessionDetail"] =
            includeDetailedBrowserPreview || prevBrowserDetail ? "1" : "0";
          dynamicNotes.push(this.buildBrowserSessionNote(browserSession, includeDetailedBrowserPreview));
        }
      } else {
        dynamicNotes.push(this.buildBrowserSessionNote(browserSession, includeDetailedBrowserPreview));
      }
    }

    if (
      normalization.droppedDuplicateToolUses > 0 ||
      normalization.droppedOrphanToolResults > 0 ||
      normalization.compactedToolResults > 0 ||
      normalization.issues.length > 0
    ) {
      const protocolNotes = [
        normalization.droppedDuplicateToolUses > 0
          ? `${normalization.droppedDuplicateToolUses} duplicate tool calls were removed during normalization.`
          : null,
        normalization.droppedOrphanToolResults > 0
          ? `${normalization.droppedOrphanToolResults} orphan tool results were dropped during normalization.`
          : null,
        normalization.compactedToolResults > 0
          ? `${normalization.compactedToolResults} older tool results were compacted for model context.`
          : null,
        ...normalization.issues.map((issue) => `${issue.count}x ${issue.message}`)
      ].filter(Boolean);

      if (protocolNotes.length > 0) {
        pushDeduplicatedDynamicNote(
          "protocolNotes",
          `Transcript protocol notes: ${protocolNotes.join(" ")}`
        );
      }
    }

    return { staticNotes, dynamicNotes };
  }

  private selectSkillsForTurn(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    activeTask: TaskSnapshot | null,
    latestUserPrompt: string,
    activeFilePaths: string[],
    activeSkills: ActiveSkillSnapshot[],
    matchedFilePatternSkillIds: string[]
  ): {
    candidates: SkillSelectionCandidateSnapshot[];
    autoActivatedSkillIds: string[];
  } {
    return this.options.selectSkills({
      workspace,
      session,
      latestUserPrompt: session.latestUserPrompt ?? latestUserPrompt,
      activeTaskText: activeTask?.input ?? null,
      activeFilePaths,
      matchedFilePatternSkillIds,
      activeSkillIds: activeSkills.map((skill) => skill.skillId),
      maxCandidates: 10
    });
  }

  private extractActiveFilePaths(
    messages: TranscriptMessageSnapshot[],
    compaction: SessionCompactionSnapshot | null
  ): string[] {
    const filePaths = new Set<string>(compaction?.structuredSummary.filesTouched ?? []);
    for (const message of messages) {
      const inputJson =
        message.contentJson?.input && typeof message.contentJson.input === "object"
          ? (message.contentJson.input as Record<string, unknown>)
          : null;
      const filePath = typeof inputJson?.file_path === "string" ? inputJson.file_path : null;
      if (filePath) {
        filePaths.add(filePath);
      }
    }
    return [...filePaths];
  }

  private activateConditionalSkillsForTurn(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    activeFilePaths: string[],
    activeSkills: ActiveSkillSnapshot[]
  ): SkillSnapshot[] {
    if (activeFilePaths.length === 0) {
      return [];
    }

    const matchedSkills = this.options.findSkillsMatchingFilePaths(workspace.rootPath, activeFilePaths, {
      enabledOnly: true
    });
    const activeSkillIdSet = new Set(activeSkills.map((skill) => skill.skillId));
    for (const skill of matchedSkills) {
      if (activeSkillIdSet.has(skill.id)) {
        continue;
      }
      this.options.activateSkill({
        rootPath: workspace.rootPath,
        workspaceId: workspace.id,
        sessionId: session.id,
        skillId: skill.id,
        triggerMode: "auto",
        selectionReasons: ["Activated because active file paths matched the skill file_patterns."]
      });
    }

    return matchedSkills;
  }

  private syncActiveSkillLoadLevelsForTurn(
    workspace: WorkspaceSnapshot,
    session: SessionSnapshot,
    candidates: SkillSelectionCandidateSnapshot[],
    activeSkills: ActiveSkillSnapshot[]
  ): ActiveSkillSnapshot[] {
    if (activeSkills.length === 0) {
      return activeSkills;
    }

    const skillMap = new Map(
      this.options
        .listDiscoverableSkills(workspace.rootPath, activeSkills.map((skill) => skill.skillId), {
          enabledOnly: true
        })
        .map((skill) => [skill.id, skill] as const)
    );
    const candidateMap = new Map(candidates.map((candidate) => [candidate.skillId, candidate] as const));
    let updatedAny = false;
    for (const activeSkill of activeSkills) {
      const skill = skillMap.get(activeSkill.skillId);
      if (!skill) {
        continue;
      }
      const candidate = candidateMap.get(activeSkill.skillId) ?? null;
      const desiredLoadLevel = this.determineDesiredSkillLoadLevel(skill, activeSkill, candidate);
      if (!this.shouldUpdateSkillLoadLevel(activeSkill.loadLevel, desiredLoadLevel)) {
        continue;
      }
      const content = this.options.loadSkill(workspace.rootPath, {
        skillId: activeSkill.skillId,
        mode: desiredLoadLevel
      });
      if (!content) {
        continue;
      }
      this.options.recordSkillLoad({
        rootPath: workspace.rootPath,
        sessionId: session.id,
        skillId: activeSkill.skillId,
        loadLevel: desiredLoadLevel,
        loadedSections: content.sections.map((section) => section.section)
      });
      updatedAny = true;
    }

    return updatedAny ? this.options.listActiveSkills(workspace.rootPath, session.id) : activeSkills;
  }

  private determineDesiredSkillLoadLevel(
    skill: SkillSnapshot,
    activeSkill: ActiveSkillSnapshot,
    candidate: SkillSelectionCandidateSnapshot | null
  ): Exclude<SkillLoadLevel, "resource"> {
    const currentlyLoaded = activeSkill.loadLevel;
    const currentlyHasFullContent = currentlyLoaded === "full";
    const manuallyPinnedOverview = activeSkill.triggerMode === "manual" && currentlyLoaded === "overview";
    const filePatternMatched = Boolean(candidate?.signals.filePatternMatched);

    if (currentlyHasFullContent) {
      return "full";
    }

    if (activeSkill.triggerMode === "explicit") {
      return "full";
    }

    if (candidate?.signals.explicitMention || (skill.conditional && filePatternMatched)) {
      return "full";
    }

    if (candidate && candidate.signals.alreadyActive && candidate.score >= 6) {
      return "full";
    }

    if (manuallyPinnedOverview) {
      return "overview";
    }

    if (candidate && candidate.score >= 4) {
      return "overview";
    }

    if (currentlyLoaded === "overview") {
      return "overview";
    }

    return "metadata";
  }

  private shouldUpdateSkillLoadLevel(
    currentLoadLevel: SkillLoadLevel,
    desiredLoadLevel: Exclude<SkillLoadLevel, "resource">
  ): boolean {
    const rank = (value: SkillLoadLevel): number => {
      if (value === "full") {
        return 3;
      }
      if (value === "overview") {
        return 2;
      }
      if (value === "metadata") {
        return 1;
      }
      return 0;
    };

    return rank(desiredLoadLevel) > rank(currentLoadLevel);
  }

  private buildSkillDiscoveryDigest(
    workspaceRoot: string,
    candidates: SkillSelectionCandidateSnapshot[],
    activeSkills: ActiveSkillSnapshot[]
  ): string[] {
    if (candidates.length === 0) {
      return [];
    }

    const activeSkillIdSet = new Set(activeSkills.map((skill) => skill.skillId));
    const skillMap = new Map(
      this.options
        .listDiscoverableSkills(workspaceRoot, [...activeSkillIdSet], { enabledOnly: true })
        .map((skill) => [skill.id, skill] as const)
    );
    const lines = candidates
      .map((candidate) => {
        const skill = skillMap.get(candidate.skillId);
        return [
          `skill_id: ${candidate.skillId}`,
          skill ? `title: ${skill.title}` : null,
          skill ? `description: ${skill.description}` : null,
          skill && skill.useWhen.length > 0 ? `use_when: ${skill.useWhen.slice(0, 2).join(" | ")}` : null,
          skill?.conditional ? "activation: conditional" : "activation: default",
          activeSkillIdSet.has(candidate.skillId) ? "active: yes" : null,
          `score: ${candidate.score.toFixed(2)}`,
          `suggested_load: ${candidate.suggestedLoadLevel}`,
          candidate.signals.explicitMention ? "explicit_mention: yes" : null,
          candidate.signals.filePatternMatched ? "path_match: yes" : null
        ]
          .filter(Boolean)
          .join(" | ");
      })
      .filter(Boolean);

    if (lines.length === 0) {
      return [];
    }

    return [[
      "Skill discovery digest for this turn. Treat this as a lightweight index of relevant skills. Do not assume the full workflow is loaded unless active skill notes below include it.",
      ...lines
    ].join("\n\n")];
  }

  private buildActiveSkillContentNotes(
    workspaceRoot: string,
    activeSkills: ActiveSkillSnapshot[]
  ): string[] {
    const notes: string[] = [];

    // 稳定地将已激活的 overview/full 级 Skill 放入 staticNotes，避免依赖 16 条消息滑动窗口
    // 导致任务中途 staticNotes 突然增减而击穿 Anthropic/OpenAI Prompt Caching 前缀。
    for (const skill of activeSkills) {
      if (skill.loadLevel !== "overview" && skill.loadLevel !== "full") {
        continue;
      }
      const content = this.options.loadSkill(workspaceRoot, {
        skillId: skill.skillId,
        mode: skill.loadLevel
      });
      if (!content || content.sections.length === 0) {
        continue;
      }

      notes.push(
        [
          `Active skill content: ${skill.skillId}`,
          `trigger: ${skill.triggerMode}`,
          `load_level: ${skill.loadLevel}`,
          ...content.sections.map((section) => `## ${section.title}\n${section.content}`)
        ].join("\n\n")
      );
    }

    return notes;
  }

  private buildActiveSkillsNote(activeSkills: ActiveSkillSnapshot[]): string {
    const lines = activeSkills.map((skill) =>
      [
        `skill_id: ${skill.skillId}`,
        `trigger: ${skill.triggerMode}`,
        `load_level: ${skill.loadLevel}`,
        skill.loadedSections.length > 0 ? `sections: ${skill.loadedSections.join(", ")}` : null,
        skill.loadedResourcePaths.length > 0 ? `resources: ${skill.loadedResourcePaths.join(", ")}` : null
      ]
        .filter(Boolean)
        .join(" | ")
    );

    return [
      "Active skills already in use for this session. Preserve consistency with them unless the current task clearly requires a different approach.",
      ...lines
    ].join("\n");
  }

  private wasLatestToolBrowserAction(messages: TranscriptMessageSnapshot[]): boolean {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg) {
        continue;
      }
      if (msg.kind === "tool_use" || msg.kind === "tool_result") {
        const toolName = getTranscriptToolName(msg) ?? "";
        return toolName.startsWith("Browser");
      }
    }
    return false;
  }

  private buildBrowserSessionNote(
    browserSession: BrowserSessionSnapshot,
    includeDetailedPreview: boolean = true
  ): string {
    const lines = [
      `status: ${browserSession.status}`,
      `live: ${browserSession.live}`,
      `title: ${browserSession.title ?? "(untitled)"}`,
      `url: ${browserSession.url ?? "(none)"}`,
      browserSession.lastAction ? `last_action: ${browserSession.lastAction}` : null,
      browserSession.lastScreenshotPath
        ? `last_screenshot: ${browserSession.lastScreenshotPath}`
        : null,
      includeDetailedPreview && browserSession.textPreview
        ? `text_preview: ${browserSession.textPreview}`
        : null,
      includeDetailedPreview && browserSession.interactables.length > 0
        ? `interactables: ${browserSession.interactables
            .slice(0, 8)
            .map((element) => `${element.selector} (${element.tagName}) ${element.text}`.trim())
            .join(" | ")}`
        : null
    ].filter(Boolean);

    return [
      "Current browser session state for this task. Reuse it instead of reopening the page unless navigation is required.",
      ...lines
    ].join("\n");
  }

  private getDurableMemoryLocations(agentType: string): MemoryLocation[] {
    return [
      { scope: "project" },
      { scope: "agent", agentType },
      { scope: "global" }
    ];
  }

  private buildMemoryManifestNote(location: MemoryLocation, manifest: string): string {
    const scopeLabel = location.scope === "agent"
      ? `Agent durable memory manifest (${location.agentType ?? "unknown"})`
      : location.scope === "global"
        ? "Global durable memory manifest"
        : "Project durable memory manifest";
    const recallRule = location.scope === "project"
      ? "Use workspace/project memory as durable but revisable context. If it mentions specific files, functions, flags, or current project conditions, verify against the current repository state before relying on it."
      : "Treat this as stable but revisable long-term context; newer transcript facts or tool results win on conflict.";
    return [
      `${scopeLabel}. ${recallRule}`,
      manifest
    ].join("\n\n");
  }

  private getRelevantDurableMemories(
    workspaceRef: string,
    query: string,
    agentType: string
  ): MemoryTopic[] {
    if (!query.trim()) {
      return [];
    }

    const nowMs = this.options.memoryStore.getNowMs();
    const seen = new Set<string>();
    const scoredList = this.getDurableMemoryLocations(agentType)
      .flatMap((location) => {
        return this.options.memoryStore.listMemories(workspaceRef, location)
          .map((topic) => ({ topic, score: scoreMemory(query, topic, nowMs) }))
          .filter((entry) => entry.score > 0);
      })
      .filter((entry) => {
        if (seen.has(entry.topic.filePath)) {
          return false;
        }
        seen.add(entry.topic.filePath);
        return true;
      })
      .sort((left, right) => right.score - left.score || (right.topic.updatedAt ?? "").localeCompare(left.topic.updatedAt ?? ""));

    return scoredList.slice(0, 5).map((entry) => entry.topic);
  }

  private resolveEffectiveMemoryQuery(
    messages: QueryProtocolMessage[],
    fallbackQuery: string
  ): string {
    let latestUserText = "";
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg.role === "user") {
        const text = getQueryProtocolMessageText(msg).trim();
        if (text) {
          latestUserText = text;
          break;
        }
      }
    }

    const rawQuery = (latestUserText || fallbackQuery).trim();
    return rawQuery.slice(0, 300).trim() || fallbackQuery;
  }

  private collectSurfacedMemoryPaths(messages: QueryProtocolMessage[]): Set<string> {
    const surfaced = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          const name = call.function?.name;
          const rawArgs = call.function?.arguments;
          if ((name === "MemoryRead" || name === "MemoryWrite" || name === "MemoryDelete") && rawArgs) {
            try {
              const parsed = JSON.parse(rawArgs) as { slug?: string };
              if (parsed.slug) {
                surfaced.add(parsed.slug.toLowerCase());
              }
            } catch {}
          } else if ((name === "Read" || name === "Edit" || name === "Write") && rawArgs) {
            try {
              const parsed = JSON.parse(rawArgs) as { file_path?: string };
              if (parsed.file_path && parsed.file_path.toLowerCase().endsWith(".md")) {
                surfaced.add(parsed.file_path.toLowerCase());
                surfaced.add(path.basename(parsed.file_path, ".md").toLowerCase());
              }
            } catch {}
          }
        }
      }
    }
    return surfaced;
  }

  private buildMemoryContextNote(
    memories: MemoryTopic[],
    surfacedSlugsOrPaths: Set<string> = new Set()
  ): string {
    const sections = memories.map((memory) => {
      const content = memory.content.length > 2_000
        ? `${memory.content.slice(0, 2_000).trim()}...`
        : memory.content;
      const scope = memory.scope === "agent" ? `agent:${memory.agentType}` : memory.scope;
      const isAlreadySurfaced =
        surfacedSlugsOrPaths.has(memory.slug.toLowerCase()) ||
        surfacedSlugsOrPaths.has(memory.filePath.toLowerCase());
      const consultNote = isAlreadySurfaced ? " [already consulted in conversation]" : "";
      const freshness = evaluateMemoryFreshness(memory, this.options.memoryStore.getNowMs());
      const ageLine = freshness.ageLabel
        ? `last_verified: ${freshness.referenceTimestamp} (${freshness.ageLabel})`
        : "";
      const expiresLine = freshness.expiresAt ? `expires_at: ${freshness.expiresAt}` : "";
      const warningLine = freshness.warningText ? `freshness_warning: ${freshness.warningText}` : "";
      return [
        `## ${memory.title}${consultNote}`,
        `scope: ${scope}`,
        `type: ${memory.type}`,
        `slug: ${memory.slug}`,
        ageLine,
        expiresLine,
        warningLine,
        memory.description,
        content
      ].filter(Boolean).join("\n");
    });

    return [
      "Relevant durable memories. Treat these as long-term context, not as fresh tool output. Pay attention to `last_verified` age and `freshness_warning`; verify against current repository/environment state before relying on stale memories, and update or delete outdated ones.",
      ...sections
    ].join("\n\n");
  }
}
