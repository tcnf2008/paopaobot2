export type MemoryType = "project" | "user" | "feedback" | "reference";

export type MemoryScope = "project" | "agent" | "user" | "global";

export type MemoryLocation = {
  scope: MemoryScope;
  agentType?: string;
};

export type MemoryTopic = {
  slug: string;
  title: string;
  description: string;
  type: MemoryType;
  content: string;
  filePath: string;
  updatedAt: string | null;
  scope: MemoryScope;
  agentType: string | null;
};

export type MemoryProposal = {
  action: "create" | "update" | "skip";
  type: MemoryType;
  slug: string;
  title: string;
  description: string;
  content: string;
  reason?: string;
  scope?: MemoryScope;
  agentType?: string;
};

export type MemoryConsolidationProposal =
  | {
      action: "merge";
      sourceSlugs: string[];
      targetSlug: string;
      title: string;
      description: string;
      content: string;
      reason?: string;
    }
  | {
      action: "rewrite";
      slug: string;
      title: string;
      description: string;
      content: string;
      reason?: string;
    }
  | {
      action: "delete";
      slug: string;
      reason?: string;
    }
  | {
      action: "keep";
      slug: string;
      reason?: string;
    };
