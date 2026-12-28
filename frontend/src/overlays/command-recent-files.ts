import {
  isAbsoluteWorkspacePath, normalizeWorkspacePath, workspacePathComparisonKey,
  workspacePathsEqual, workspacePathWithin, workspaceRootsEqual,
} from "../lib/workspace-path";
import { fileWorkspaceOwner, workspaceFileAbsolutePath } from "../protocol/file-workspace";
import type { AppStore, QuickOpenResult } from "../stores/types";

type RecentFileState = Pick<AppStore,
  "workingDirectory" | "conversationId" | "conversations" | "pendingConversationSwitchId"
  | "editorTabs" | "closedEditorTabs" | "fileChanges" | "workspaceFileTabs" | "gitChanges"
>;

function localFile(raw: string, root: string): string | undefined {
  if (!raw || raw.includes("\0") || /(?:^|[\\/])\.{1,2}$|[\\/]$/.test(raw)) return;
  if (/^[a-z][\w+.-]*:/i.test(raw) && !/^(?:[a-z]:[\\/]|file:\/\/)/i.test(raw)) return;
  const path = normalizeWorkspacePath(raw);
  const full = workspaceFileAbsolutePath({ browserRoot: root }, path);
  if (!full || full.includes("\0") || workspacePathsEqual(full, root) || !workspacePathWithin(full, root)) return;
  return full;
}

// Codex Desktop 26.1218.51550, webview.asar 509236.9d5822ab29.js o29e
// and 465127.f17369cce3.js ep/eg. This is the local, window-owned history.
// The separate workspaceSearch.recentFiles filesystem query is not available here.
export function selectCommandRecentFiles(state: RecentFileState, hostId = "local"): QuickOpenResult[] {
  const root = normalizeWorkspacePath(state.workingDirectory);
  if (hostId !== "local" || !isAbsoluteWorkspacePath(root) || state.pendingConversationSwitchId) return [];
  const thread = state.conversations.find(item => item.id === state.conversationId);
  const current = fileWorkspaceOwner(state, state.conversationId);
  if ((thread?.environment && thread.environment !== "local") || !workspaceRootsEqual(root, current.executionCwd)) return [];

  const files = new Map<string, { path: string; updatedAt: number; deleted: boolean }>();
  function record(raw: string, updatedAt = 0, deleted = false) {
    const path = localFile(raw, root);
    if (!path || !Number.isFinite(updatedAt)) return;
    const key = workspacePathComparisonKey(path);
    const previous = files.get(key);
    if (!previous || updatedAt > previous.updatedAt || (deleted && updatedAt === previous.updatedAt)) {
      files.set(key, { path, updatedAt, deleted });
    }
  }

  for (const tab of state.editorTabs) {
    if (tab.loading || tab.error || tab.gitGraphComparison || tab.gitResourceInput || tab.scmMultiDiffInput) continue;
    const owner = tab.workspaceOwner;
    if (owner?.environment_id && owner.environment_id !== "local") continue;
    if (owner?.path_uri && !workspacePathsEqual(localFile(tab.path, root), owner.path_uri)) continue;
    if (tab.lastActivated !== 0) record(tab.path, tab.lastActivated);
  }
  // The viewer and closed-tab lists have no activation times. Keep their
  // newest-first order after timestamped entries, as in QuickOpen.
  for (const tab of [...state.workspaceFileTabs].reverse()) {
    const owner = tab.owner;
    if (!tab.open || tab.isDeleted || tab.comparisonTarget || owner.scopeId !== current.scopeId
      || owner.conversationId !== current.conversationId || !workspaceRootsEqual(owner.executionCwd, root)
      || (owner.environmentId && owner.environmentId !== "local")) continue;
    // Projectless viewer paths are relative to a shared browser root. Older
    // tabs can still use the execution root until the store reconciles them.
    const browserRoot = normalizeWorkspacePath(owner.browserRoot);
    if (!workspaceRootsEqual(browserRoot, root) && !workspaceRootsEqual(browserRoot, current.browserRoot)) continue;
    const absolute = localFile(tab.path, browserRoot);
    if (absolute) record(absolute);
  }
  for (const path of [...state.closedEditorTabs].reverse()) record(path);

  // file.changed is also raised for directories. Only promote a change
  // known to be a file from this workspace's open history or Git status.
  const git = state.gitChanges;
  const known = new Set(files.keys());
  if (state.fileChanges.length && workspaceRootsEqual(git.workspaceRoot, root)) {
    const paths = [...git.workingTree, ...git.staged].map(file => file.path);
    for (const raw of [...paths, ...git.untracked]) {
      const path = localFile(raw, root);
      if (path) known.add(workspacePathComparisonKey(path));
    }
  }
  for (const change of state.fileChanges) {
    if (!workspaceRootsEqual(change.workspaceRoot, root)) continue;
    const path = localFile(change.path, root);
    if (!path || !known.has(workspacePathComparisonKey(path))) continue;
    record(path, change.timestamp, /^(?:delete|deleted|remove|removed)$/i.test(change.event));
  }

  return [...files.values()].filter(file => !file.deleted)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10)
    .map(({ path }) => ({ path, name: path.slice(path.lastIndexOf("/") + 1) }));
}
