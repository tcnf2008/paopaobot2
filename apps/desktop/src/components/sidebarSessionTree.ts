import type { SessionSnapshot } from "@paopao/shared";

export type SidebarSessionTreeNode = {
  session: SessionSnapshot;
  children: SidebarSessionTreeNode[];
};

export function buildSidebarSessionTree(
  sessions: SessionSnapshot[]
): SidebarSessionTreeNode[] {
  const nodes = new Map<string, SidebarSessionTreeNode>();
  const childrenByParentId = new Map<string, SidebarSessionTreeNode[]>();
  const roots: SidebarSessionTreeNode[] = [];

  for (const session of sessions) {
    nodes.set(session.id, {
      session,
      children: []
    });
  }

  for (const session of sessions) {
    const node = nodes.get(session.id);
    if (!node) {
      continue;
    }

    const parentSessionId = getSidebarParentSessionId(session);
    if (session.kind === "sidechain") {
      if (!parentSessionId || parentSessionId === session.id || !nodes.has(parentSessionId)) {
        continue;
      }
    } else if (!parentSessionId || parentSessionId === session.id || !nodes.has(parentSessionId)) {
      roots.push(node);
      continue;
    }

    const siblings = childrenByParentId.get(parentSessionId) ?? [];
    siblings.push(node);
    childrenByParentId.set(parentSessionId, siblings);
  }

  for (const [parentSessionId, children] of childrenByParentId) {
    const parentNode = nodes.get(parentSessionId);
    if (!parentNode) {
      roots.push(...children);
      continue;
    }
    parentNode.children = children;
  }

  return roots;
}

export function collectSidebarAncestorSessionIds(
  sessions: SessionSnapshot[],
  sessionId: string | null
): string[] {
  if (!sessionId) {
    return [];
  }

  const sessionMap = new Map(sessions.map((session) => [session.id, session]));
  const ancestorIds: string[] = [];
  const seen = new Set<string>();
  let current = sessionMap.get(sessionId) ?? null;

  while (current) {
    const parentId = getSidebarParentSessionId(current);
    if (!parentId) {
      break;
    }
    if (seen.has(parentId) || !sessionMap.has(parentId)) {
      break;
    }
    ancestorIds.push(parentId);
    seen.add(parentId);
    current = sessionMap.get(parentId) ?? null;
  }

  return ancestorIds;
}

function getSidebarParentSessionId(session: SessionSnapshot): string | null {
  if (session.kind !== "sidechain") {
    return null;
  }
  return session.parentSessionId ?? null;
}
