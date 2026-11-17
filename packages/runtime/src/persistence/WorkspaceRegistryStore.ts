import fs from "node:fs";
import type { WorkspaceSnapshot } from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";

export type WorkspaceRegistryWorkspaceState = {
  id?: string;
  name?: string;
  rootPath?: string;
  isCollapsed: boolean;
  isOverflowExpanded: boolean;
  sessionListMode: "default" | "automation";
  lastActiveSessionId: string | null;
};

export type WorkspaceRegistryState = {
  openWorkspaceIds: string[];
  lastActiveWorkspaceId: string | null;
  lastActiveSessionId: string | null;
  workspaces: Record<string, WorkspaceRegistryWorkspaceState>;
};

type WorkspaceRegistryStoreOptions = {
  path: string;
};

const DEFAULT_STATE: WorkspaceRegistryState = {
  openWorkspaceIds: [],
  lastActiveWorkspaceId: null,
  lastActiveSessionId: null,
  workspaces: {}
};

export class WorkspaceRegistryStore {
  constructor(private readonly options: WorkspaceRegistryStoreOptions) {}

  private normalize(input: Partial<WorkspaceRegistryState> | null | undefined): WorkspaceRegistryState {
    const workspaces: Record<string, WorkspaceRegistryWorkspaceState> = Object.fromEntries(
      Object.entries(input?.workspaces ?? {}).map(([workspaceId, workspace]) => [
        workspaceId,
        {
          id: workspaceId,
          name: typeof workspace?.name === "string" ? workspace.name : undefined,
          rootPath: typeof workspace?.rootPath === "string" ? workspace.rootPath : undefined,
          isCollapsed: workspace?.isCollapsed === true,
          isOverflowExpanded: workspace?.isOverflowExpanded === true,
          sessionListMode: workspace?.sessionListMode === "automation" ? "automation" : "default",
          lastActiveSessionId:
            typeof workspace?.lastActiveSessionId === "string" ? workspace.lastActiveSessionId : null
        }
      ])
    );

    const openWorkspaceIds = Array.from(
      new Set((input?.openWorkspaceIds ?? []).filter((workspaceId) => typeof workspaceId === "string"))
    ).filter((workspaceId) => Boolean(workspaces[workspaceId]));

    return {
      openWorkspaceIds,
      lastActiveWorkspaceId:
        typeof input?.lastActiveWorkspaceId === "string" ? input.lastActiveWorkspaceId : null,
      lastActiveSessionId:
        typeof input?.lastActiveSessionId === "string" ? input.lastActiveSessionId : null,
      workspaces
    };
  }

  read(): WorkspaceRegistryState {
    if (!fs.existsSync(this.options.path)) {
      return DEFAULT_STATE;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.path, "utf8")) as Partial<WorkspaceRegistryState>;
      return this.normalize(parsed);
    } catch {
      return DEFAULT_STATE;
    }
  }

  write(state: WorkspaceRegistryState): WorkspaceRegistryState {
    const nextState = this.normalize(state);
    writeJsonAtomic(this.options.path, nextState);
    return nextState;
  }

  upsertWorkspace(
    workspace: WorkspaceSnapshot,
    input: {
      open?: boolean;
      moveToFront?: boolean;
    } = {}
  ): WorkspaceRegistryState {
    const current = this.read();
    const existing = current.workspaces[workspace.id];
    const nextOpenWorkspaceIds = current.openWorkspaceIds.filter((workspaceId) => workspaceId !== workspace.id);

    if (input.open !== false && (input.moveToFront !== false || !current.openWorkspaceIds.includes(workspace.id))) {
      nextOpenWorkspaceIds.unshift(workspace.id);
    } else if (input.open !== false && current.openWorkspaceIds.includes(workspace.id)) {
      nextOpenWorkspaceIds.push(workspace.id);
    }

    return this.write({
      ...current,
      openWorkspaceIds: input.open === false ? current.openWorkspaceIds : nextOpenWorkspaceIds,
      workspaces: {
        ...current.workspaces,
        [workspace.id]: {
          id: workspace.id,
          name: workspace.name,
          rootPath: workspace.rootPath,
          isCollapsed: existing?.isCollapsed ?? false,
          isOverflowExpanded: existing?.isOverflowExpanded ?? false,
          sessionListMode: existing?.sessionListMode ?? "default",
          lastActiveSessionId: existing?.lastActiveSessionId ?? null
        }
      }
    });
  }

  closeWorkspace(workspaceId: string): WorkspaceRegistryState {
    const current = this.read();
    const nextOpenWorkspaceIds = current.openWorkspaceIds.filter((id) => id !== workspaceId);

    return this.write({
      ...current,
      openWorkspaceIds: nextOpenWorkspaceIds,
      lastActiveWorkspaceId:
        current.lastActiveWorkspaceId === workspaceId ? nextOpenWorkspaceIds[0] ?? null : current.lastActiveWorkspaceId
    });
  }

  reorderWorkspaces(workspaceIds: string[]): WorkspaceRegistryState {
    const current = this.read();
    const allowed = new Set(current.openWorkspaceIds);
    const nextOpenWorkspaceIds = Array.from(new Set(workspaceIds)).filter((workspaceId) => allowed.has(workspaceId));

    for (const workspaceId of current.openWorkspaceIds) {
      if (!nextOpenWorkspaceIds.includes(workspaceId)) {
        nextOpenWorkspaceIds.push(workspaceId);
      }
    }

    return this.write({
      ...current,
      openWorkspaceIds: nextOpenWorkspaceIds
    });
  }

  setWorkspaceUiState(
    workspaceId: string,
    input: {
      isCollapsed?: boolean;
      isOverflowExpanded?: boolean;
      sessionListMode?: "default" | "automation";
    }
  ): WorkspaceRegistryState {
    const current = this.read();
    const workspace = current.workspaces[workspaceId];
    if (!workspace) {
      return current;
    }

    return this.write({
      ...current,
      workspaces: {
        ...current.workspaces,
        [workspaceId]: {
          ...workspace,
          isCollapsed: input.isCollapsed ?? workspace.isCollapsed,
          isOverflowExpanded: input.isOverflowExpanded ?? workspace.isOverflowExpanded,
          sessionListMode: input.sessionListMode ?? workspace.sessionListMode
        }
      }
    });
  }

  setActive(workspaceId: string, sessionId: string | null): WorkspaceRegistryState {
    const current = this.read();
    const workspace = current.workspaces[workspaceId];
    if (!workspace) {
      return current;
    }

    return this.write({
      ...current,
      lastActiveWorkspaceId: workspaceId,
      lastActiveSessionId: sessionId,
      workspaces: {
        ...current.workspaces,
        [workspaceId]: {
          ...workspace,
          lastActiveSessionId: sessionId
        }
      }
    });
  }

  removeSessionReferences(workspaceId: string, sessionId: string): WorkspaceRegistryState {
    const current = this.read();
    const workspace = current.workspaces[workspaceId];
    if (!workspace) {
      return current;
    }

    return this.write({
      ...current,
      lastActiveSessionId: current.lastActiveSessionId === sessionId ? null : current.lastActiveSessionId,
      workspaces: {
        ...current.workspaces,
        [workspaceId]: {
          ...workspace,
          lastActiveSessionId:
            workspace.lastActiveSessionId === sessionId ? null : workspace.lastActiveSessionId
        }
      }
    });
  }
}
