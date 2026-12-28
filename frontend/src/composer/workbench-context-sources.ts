import type { WorkbenchContextRef } from "../stores/types";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import { normalizeWorkspacePath, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";

export type WorkbenchContextSource = "problems" | "git" | "terminal" | "codebase";

export const MAX_WORKBENCH_CONTEXT_CHARS = 8000;

const terminalSnapshotReaders: Array<() => string> = [];

export function registerTerminalSnapshotReader(reader: (() => string) | null): () => void {
  if (!reader) {
    terminalSnapshotReaders.length = 0;
    return () => {};
  }
  const existingIndex = terminalSnapshotReaders.indexOf(reader);
  if (existingIndex >= 0) terminalSnapshotReaders.splice(existingIndex, 1);
  terminalSnapshotReaders.push(reader);
  return () => {
    const idx = terminalSnapshotReaders.lastIndexOf(reader);
    if (idx >= 0) terminalSnapshotReaders.splice(idx, 1);
  };
}

export function truncateWorkbenchSnapshot(
  text: string,
  maxChars = MAX_WORKBENCH_CONTEXT_CHARS,
  mode: "head" | "tail" = "head",
): string {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized || maxChars <= 0 || normalized.length <= maxChars) return normalized;
  const omitted = normalized.length - maxChars;
  if (mode === "tail") {
    return `... [truncated: ${omitted} earlier chars omitted]\n${normalized.slice(-maxChars).trimStart()}`;
  }
  return `${normalized.slice(0, maxChars).trimEnd()}\n... [truncated: ${omitted} trailing chars omitted]`;
}

export function workbenchContextReference(
  source: WorkbenchContextSource,
  label = source,
): WorkbenchContextRef {
  return {
    kind: "workbench",
    source,
    name: label,
    path: `workbench://${source}`,
  };
}

async function collectProblemsSnapshot(workspaceRoot?: string): Promise<string> {
  let targetRoot = workspaceRoot?.trim() || "";
  if (!targetRoot) {
    try {
      const { useAppStore } = await import("../stores");
      targetRoot = useAppStore.getState().workingDirectory?.trim() || "";
    } catch {
      // Pure unit tests may run without a store.
    }
  }
  try {
    const monaco = await import("../panels/monaco-runtime");
    const lines: string[] = [];
    const seen = new Set<string>();

    if (targetRoot) {
      try {
        const { collectWorkspaceProblems } = await import("../panels/workspace-problems");
        const workerProblems = await collectWorkspaceProblems(monaco, targetRoot);
        for (const item of workerProblems) {
          if (item.severity !== "error" && item.severity !== "warning") continue;
          const level = item.severity === "error" ? "Error" : "Warning";
          const entry = `[${level}] ${item.path}:${item.range.startLineNumber}:${item.range.startColumn} ${item.message.trim()}`;
          if (!seen.has(entry)) {
            seen.add(entry);
            lines.push(entry);
          }
        }
      } catch {
        // Fall through to Monaco model markers if TS worker is not initialized.
      }
    }

    const getMarkers = monaco.editor?.getModelMarkers;
    if (typeof getMarkers === "function") {
      const markers = getMarkers({})
        .filter((marker) => {
          if (!marker || marker.severity < 4 || typeof marker.message !== "string" || !marker.message.trim()) return false;
          if (!targetRoot) return true;
          const markerPath = marker.resource?.fsPath || marker.resource?.path || "";
          return markerPath ? workspacePathWithin(markerPath, targetRoot) : false;
        })
        .sort((a, b) => b.severity - a.severity || String(a.resource).localeCompare(String(b.resource)) || a.startLineNumber - b.startLineNumber);
      for (const marker of markers) {
        const level = marker.severity >= 8 ? "Error" : "Warning";
        const rawPath = marker.resource?.fsPath || marker.resource?.path || marker.resource?.toString?.() || "unknown";
        const filePath = rawPath === "unknown" ? rawPath : normalizeWorkspacePath(rawPath);
        const entry = `[${level}] ${filePath}:${marker.startLineNumber}:${marker.startColumn} ${marker.message.trim()}`;
        if (!seen.has(entry)) {
          seen.add(entry);
          lines.push(entry);
        }
      }
    }

    if (lines.length === 0) {
      return "No active diagnostics reported in the workspace.";
    }
    return truncateWorkbenchSnapshot(lines.join("\n"), MAX_WORKBENCH_CONTEXT_CHARS, "head");
  } catch {
    return "No active diagnostics reported in the workspace.";
  }
}

async function fetchRemoteGitSnapshot(targetRoot: string): Promise<string> {
  if (typeof fetch !== "function") {
    return "Working tree is clean or not a Git repository.";
  }
  try {
    const owner = workspaceRequestOwner();
    const statusUrl = new URL("/api/workspace/git/status", apiBase());
    statusUrl.searchParams.set("workspace_root", targetRoot);
    appendWorkspaceOwner(statusUrl, owner);
    const diffUrl = new URL("/api/workspace/git/diff", apiBase());
    diffUrl.searchParams.set("workspace_root", targetRoot);
    diffUrl.searchParams.set("source", "uncommitted");
    appendWorkspaceOwner(diffUrl, owner);
    const [statusResp, diffResp] = await Promise.all([
      fetchWithTimeout(statusUrl, { headers: authHeaders() }).catch(() => null),
      fetchWithTimeout(diffUrl, { headers: authHeaders() }).catch(() => null),
    ]);
    const statusData = statusResp?.ok ? await statusResp.json().catch(() => null) : null;
    const diffData = diffResp?.ok ? await diffResp.json().catch(() => null) : null;
    if (statusData?.is_git_repo === false || diffData?.is_git_repo === false) {
      return "Working tree is clean or not a Git repository.";
    }
    const sections: string[] = [`Workspace: ${targetRoot}`];
    if (typeof statusData?.branch === "string" && statusData.branch) {
      sections.push(`Branch: ${statusData.branch}`);
    }
    const files = Array.isArray(diffData?.files) ? diffData.files as Array<{ path?: string; status?: string; additions?: number; deletions?: number; patch?: string }> : [];
    const seenPatchPaths = new Set<string>();
    const patches: string[] = [];
    if (files.length > 0) {
      sections.push(`Changed files (${files.length}):\n${files.map((f) => `- [${f.status ?? "M"}] ${f.path ?? ""} (+${f.additions ?? 0}/-${f.deletions ?? 0})`).join("\n")}`);
      for (const file of files) {
        const key = normalizeWorkspacePath(String(file.path ?? ""));
        if (key && file.patch && !seenPatchPaths.has(key)) {
          seenPatchPaths.add(key);
          patches.push(`--- ${file.path}\n${file.patch}`);
        }
      }
    }
    const diffText = patches.join("\n\n") || (typeof diffData?.diff === "string" ? diffData.diff : "");
    if (diffText.trim()) {
      sections.push(`Diff excerpt:\n${truncateWorkbenchSnapshot(diffText, Math.floor(MAX_WORKBENCH_CONTEXT_CHARS / 2), "head")}`);
    } else {
      sections.push("Status: clean (no staged, unstaged, or untracked changes).");
    }
    return truncateWorkbenchSnapshot(sections.join("\n\n"), MAX_WORKBENCH_CONTEXT_CHARS, "head");
  } catch {
    return "Working tree is clean or not a Git repository.";
  }
}

async function collectGitSnapshot(workspaceRoot?: string): Promise<string> {
  let state;
  try {
    const { useAppStore } = await import("../stores");
    state = useAppStore.getState();
  } catch {
    return "Working tree is clean or not a Git repository.";
  }
  const git = state.gitChanges;
  const requestedRoot = workspaceRoot?.trim() || "";
  const storeGitRoot = git.workspaceRoot?.trim() || state.workingDirectory?.trim() || "";
  if (requestedRoot && storeGitRoot && !workspaceRootsEqual(requestedRoot, storeGitRoot)) {
    return fetchRemoteGitSnapshot(requestedRoot);
  }
  if (git.isGitRepo === false) {
    return "Working tree is clean or not a Git repository.";
  }
  const sections: string[] = [];
  const root = requestedRoot || git.workspaceRoot || state.workingDirectory;
  if (root) sections.push(`Workspace: ${root}`);

  const activeConversation = state.conversations.find((item) => item.id === state.conversationId);
  if (activeConversation?.gitBranch) {
    sections.push(`Branch: ${activeConversation.gitBranch}`);
  }

  if (git.staged.length > 0) {
    sections.push(`Staged files (${git.staged.length}):\n${git.staged.map((f) => `- [${f.status}] ${f.path} (+${f.additions}/-${f.deletions})`).join("\n")}`);
  }
  if (git.workingTree.length > 0) {
    sections.push(`Unstaged changes (${git.workingTree.length}):\n${git.workingTree.map((f) => `- [${f.status}] ${f.path} (+${f.additions}/-${f.deletions})`).join("\n")}`);
  }
  if (git.untracked.length > 0) {
    sections.push(`Untracked files (${git.untracked.length}):\n${git.untracked.map((file) => `- ${file}`).join("\n")}`);
  }
  const seenPaths = new Set<string>();
  const diffPatches: string[] = [];
  for (const file of [
    ...(git.comparison?.files ?? []),
    ...git.staged,
    ...git.workingTree,
  ]) {
    if (!file.patch) continue;
    const normalizedPath = normalizeWorkspacePath(file.path);
    if (seenPaths.has(normalizedPath)) continue;
    seenPaths.add(normalizedPath);
    diffPatches.push(`--- ${file.path}\n${file.patch}`);
  }
  const diffPreview = diffPatches.join("\n\n");
  if (diffPreview.trim()) {
    sections.push(`Diff excerpt:\n${truncateWorkbenchSnapshot(diffPreview, Math.floor(MAX_WORKBENCH_CONTEXT_CHARS / 2), "head")}`);
  }

  if (git.staged.length === 0 && git.workingTree.length === 0 && git.untracked.length === 0 && !diffPreview.trim()) {
    if (git.isGitRepo !== true) {
      return "Working tree is clean or not a Git repository.";
    }
    sections.push("Status: clean (no staged, unstaged, or untracked changes).");
  }
  return truncateWorkbenchSnapshot(sections.join("\n\n"), MAX_WORKBENCH_CONTEXT_CHARS, "head");
}

async function collectTerminalSnapshot(workspaceRoot?: string): Promise<string> {
  for (let i = terminalSnapshotReaders.length - 1; i >= 0; i -= 1) {
    try {
      const raw = terminalSnapshotReaders[i]?.() ?? "";
      const trimmed = truncateWorkbenchSnapshot(raw, MAX_WORKBENCH_CONTEXT_CHARS, "tail");
      if (trimmed) return trimmed;
    } catch {
      // Try next registered terminal reader or store fallback.
    }
  }
  try {
    const { useAppStore } = await import("../stores");
    const state = useAppStore.getState();
    const targetRoot = workspaceRoot?.trim() || state.workingDirectory?.trim() || "";
    const activeConvId = state.conversationId?.trim() || "";
    const snapshots = Object.values(state.terminalSnapshots ?? {})
      .filter((snap) => Boolean(snap && typeof snap.output === "string" && snap.output.trim()))
      .filter((snap) => {
        if (activeConvId && snap.conversationId === activeConvId) return true;
        if (targetRoot && snap.cwd) {
          return workspaceRootsEqual(snap.cwd, targetRoot) || workspacePathWithin(snap.cwd, targetRoot);
        }
        return !activeConvId && !targetRoot;
      })
      .sort((a, b) => (b.capturedAt ?? 0) - (a.capturedAt ?? 0));
    if (snapshots.length > 0) {
      const combined = snapshots
        .slice(0, 3)
        .map((snap) => (snap.cwd ? `$ [cwd: ${snap.cwd}]\n${snap.output}` : snap.output))
        .join("\n\n---\n\n");
      const trimmed = truncateWorkbenchSnapshot(combined, MAX_WORKBENCH_CONTEXT_CHARS, "tail");
      if (trimmed) return trimmed;
    }
  } catch {
    // Store may be unavailable in pure unit tests.
  }
  return "No active terminal output available.";
}

async function collectCodebaseSnapshot(workspaceRoot?: string, query?: string): Promise<string> {
  let root = workspaceRoot?.trim() || "";
  let fallbackQuery = query?.trim() || "";
  if (!root || !fallbackQuery) {
    try {
      const { useAppStore } = await import("../stores");
      const state = useAppStore.getState();
      if (!root) root = state.workingDirectory?.trim() || "";
      if (!fallbackQuery) {
        const activeFile = state.activeEditorPath || state.editorTabs?.[0]?.path || "";
        fallbackQuery = activeFile ? activeFile.split(/[/\\]/).slice(-2).join(" ") : "main app config";
      }
    } catch {
      // Store may be unavailable in pure unit tests.
    }
  }
  if (!root || typeof fetch !== "function") {
    return "Codebase semantic index requires an active workspace.";
  }
  try {
    const url = new URL("/api/workspace/semantic-search", apiBase());
    url.searchParams.set("workspace_root", root);
    url.searchParams.set("query", fallbackQuery);
    url.searchParams.set("limit", "6");
    appendWorkspaceOwner(url, workspaceRequestOwner());
    const response = await fetchWithTimeout(url, { headers: authHeaders() });
    if (!response.ok) {
      return `Codebase semantic search unavailable (${response.status}).`;
    }
    const data = (await response.json()) as {
      hits?: Array<{ path?: string; start_line?: number; end_line?: number; symbol?: string; score?: number; snippet?: string }>;
    };
    const hits = Array.isArray(data?.hits) ? data.hits : [];
    if (hits.length === 0) {
      return `No matching codebase chunks found for "${fallbackQuery}".`;
    }
    const blocks = hits
      .filter((h) => h && typeof h.path === "string" && typeof h.snippet === "string")
      .map((h) => {
        const header = `${h.path}:${h.start_line ?? 1}-${h.end_line ?? 1}${h.symbol ? ` (${h.symbol})` : ""}`;
        return `### ${header}\n\`\`\`\n${h.snippet}\n\`\`\``;
      });
    return truncateWorkbenchSnapshot(blocks.join("\n\n"), MAX_WORKBENCH_CONTEXT_CHARS, "head");
  } catch {
    return "Codebase semantic search failed to complete.";
  }
}

export async function collectWorkbenchContextSnapshot(
  source: WorkbenchContextSource,
  workspaceRoot?: string,
  query?: string,
): Promise<string> {
  if (source === "problems") return collectProblemsSnapshot(workspaceRoot);
  if (source === "git") return collectGitSnapshot(workspaceRoot);
  if (source === "codebase") return collectCodebaseSnapshot(workspaceRoot, query);
  return collectTerminalSnapshot(workspaceRoot);
}
