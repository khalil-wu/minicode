import type { ConversationMeta } from "../stores/types";
import type { EnrichedConversation } from "./ConversationsTab";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";

export interface WorkspaceConversationGroup {
  path: string;
  baseLabel: string;
  label: string;
  items: EnrichedConversation[];
}

export const conversationWorkspacePath = (conversation: Pick<ConversationMeta, "workspaceRoot" | "worktreePath" | "projectId">): string => {
  if (conversation.projectId !== undefined && conversation.projectId !== null) return conversation.projectId;
  const worktree = conversation.worktreePath?.trim();
  if (worktree) return worktree;
  return conversation.workspaceRoot?.trim() || "";
};

export const isWorkspaceConversation = (conversation: Pick<ConversationMeta, "workspaceRoot" | "worktreePath" | "projectId">): boolean =>
  Boolean(conversationWorkspacePath(conversation));

export const workspaceGroupIdentity = (path: string | null | undefined): string => {
  const canonical = canonicalWorkspacePath(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!canonical) return "__computer__";
  const windowsStyle = /^[A-Za-z]:\//.test(canonical) || canonical.startsWith("//");
  return windowsStyle ? canonical.toLowerCase() : canonical;
};

const workspacePathParts = (path: string | null | undefined): string[] => {
  const canonical = canonicalWorkspacePath(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return canonical.split("/").filter(Boolean);
};

export function groupByWorkspace(conversations: (ConversationMeta & { sessionStatus: string })[], openedPaths: string[] = [], names = new Map<string, string>()): Map<string, WorkspaceConversationGroup> {
  const groups = new Map<string, WorkspaceConversationGroup>();
  const addWorkspace = (basePath: string) => {
    const key = workspaceGroupIdentity(basePath);
    if (!groups.has(key)) {
      const label = names.get(key) || workspaceDisplayName(canonicalWorkspacePath(basePath), "Computer");
      groups.set(key, { path: basePath, baseLabel: label, label, items: [] });
    }
    return groups.get(key)!;
  };
  for (const path of openedPaths) addWorkspace(path);
  for (const c of conversations) {
    addWorkspace(conversationWorkspacePath(c)).items.push(c as EnrichedConversation);
  }

  const groupsByLabel = new Map<string, Array<[string, WorkspaceConversationGroup]>>();
  for (const entry of groups) {
    const sameLabel = groupsByLabel.get(entry[1].baseLabel);
    if (sameLabel) sameLabel.push(entry);
    else groupsByLabel.set(entry[1].baseLabel, [entry]);
  }
  for (const duplicates of groupsByLabel.values()) {
    if (duplicates.length < 2) continue;
    const candidates = duplicates.map(([key, group]) => ({ key, group, parents: workspacePathParts(group.path).slice(0, -1) }));
    const unresolved = new Set(candidates.map(({ key, group }) => {
      group.label = `${group.baseLabel} — ${key}`;
      return key;
    }));
    const maxDepth = Math.max(...candidates.map(candidate => candidate.parents.length));
    // Resolve shortest unique parent suffixes together instead of comparing
    // and reparsing every pair of same-named projects on each sidebar update.
    for (let depth = 1; depth <= maxDepth && unresolved.size; depth += 1) {
      const qualifiers = candidates.map(candidate => candidate.parents.slice(-depth).join("/"));
      const counts = new Map<string, number>();
      for (const qualifier of qualifiers) counts.set(qualifier, (counts.get(qualifier) ?? 0) + 1);
      candidates.forEach(({ key, group, parents }, index) => {
        if (unresolved.has(key) && depth <= parents.length && counts.get(qualifiers[index]) === 1) {
          group.label = `${group.baseLabel} — ${qualifiers[index]}`;
          unresolved.delete(key);
        }
      });
    }
  }
  return groups;
}
