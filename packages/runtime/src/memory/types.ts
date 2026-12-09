export type MemoryType =
  | "user"
  | "feedback"
  | "lesson"
  | "project"
  | "reference"
  // 向后兼容历史持久化文件类型
  | "fact"
  | "strategy";

export type MemoryScope = "project" | "agent" | "global";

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
  createdAt: string | null;
  updatedAt: string | null;
  lastVerifiedAt: string | null;
  expiresAt: string | null;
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
  expiresAt?: string | null;
  lastVerifiedAt?: string | null;
  source?: "tool" | "extract" | "consolidate" | "dream";
};

export type MemoryConsolidationProposal =
  | {
      action: "merge";
      sourceSlugs: string[];
      targetSlug: string;
      title: string;
      description: string;
      type?: MemoryType;
      content: string;
      reason?: string;
    }
  | {
      action: "rewrite";
      slug: string;
      title: string;
      description: string;
      type?: MemoryType;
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
