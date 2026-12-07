import { useAppStore } from "../stores";
import type { WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { appendWorkspaceOwner } from "../protocol/workspace-owner";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";

export interface NativeGitComparisonFile { path: string; old_path?: string | null; status: string; is_binary?: boolean }

export interface NativeGitComparison {
  source: "commit" | "refs";
  workspaceRoot: string;
  conversationId: string | null;
  owner?: WorkspaceRequestOwner;
  commitHash: string;
  baseRef?: string;
  title: string;
  files?: readonly NativeGitComparisonFile[];
}
/** EditorService's resource/diff input backed by one immutable Git comparison. */
export interface NativeGitResourceInput {
  comparison: NativeGitComparison;
  file: NativeGitComparisonFile;
  kind: "file" | "diff";
  side?: "old" | "new";
  title: string;
}

export function openNativeGitResource(input: NativeGitResourceInput) {
  const state = useAppStore.getState(), comparison = input.comparison;
  if (state.appMode !== "code" || state.workingDirectory !== comparison.workspaceRoot || state.conversationId !== comparison.conversationId) return;
  const path = `git-resource:${JSON.stringify([comparison.workspaceRoot, comparison.source, comparison.baseRef, comparison.commitHash, input.file.path, input.kind, input.side])}`;
  const existing = state.editorTabs.find(tab => tab.path === path && tab.gitResourceInput?.comparison.conversationId === comparison.conversationId);
  const tab = existing ?? { id: crypto.randomUUID(), path, content: "", original: "", loading: false, readOnly: true, preview: false,
    workspaceOwner: comparison.owner, gitResourceInput: input };
  useAppStore.setState({ editorTabs: existing ? state.editorTabs : [...state.editorTabs, tab], activeTabPath: path, activeEditorPath: path });
}

export function nativeGitComparisonUrl(comparison: NativeGitComparison, endpoint: "diff" | "file", file?: string, side?: "old" | "new") {
  const url = new URL(`/api/workspace/git/${endpoint}`, apiBase());
  url.searchParams.set("workspace_root", comparison.workspaceRoot);
  url.searchParams.set("source", comparison.source);
  url.searchParams.set("commit_sha", comparison.commitHash);
  if (comparison.baseRef) url.searchParams.set("base_branch", comparison.baseRef);
  if (file) { url.searchParams.set("file", file); url.searchParams.set("side", side!); url.searchParams.set("format", "text"); }
  appendWorkspaceOwner(url, comparison.owner);
  return url;
}

export async function readNativeGitComparisonFiles(comparison: NativeGitComparison, signal: AbortSignal) {
  const response = await fetchWithTimeout(nativeGitComparisonUrl(comparison, "diff"), { headers: authHeaders(), signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  const result = await response.json() as { files: NativeGitComparisonFile[]; status: string; reason?: string };
  if (result.status !== "success") throw new Error(result.reason || "Selected comparison is unavailable");
  return Object.freeze(result.files.map(file => Object.freeze({ ...file })));
}

/** Git's _workbench.openMultiDiffEditor input; original file models stay intact. */
export function openNativeGitComparison(comparison: NativeGitComparison) {
  const state = useAppStore.getState();
  if (state.appMode !== "code" || state.workingDirectory !== comparison.workspaceRoot || state.conversationId !== comparison.conversationId) return;
  const path = `git-ref-compare:${comparison.workspaceRoot}/${comparison.baseRef ?? comparison.commitHash + "^"}..${comparison.commitHash}`;
  const existing = state.editorTabs.find(tab => tab.path === path && tab.gitGraphComparison?.conversationId === comparison.conversationId);
  const tab = existing ?? { id: crypto.randomUUID(), path, content: "", original: "", loading: false, readOnly: true, preview: false,
    workspaceOwner: comparison.owner, gitGraphComparison: comparison };
  useAppStore.setState({ editorTabs: existing ? state.editorTabs : [...state.editorTabs, tab], activeTabPath: path, activeEditorPath: path });
}
