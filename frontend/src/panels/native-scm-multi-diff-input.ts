/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed VS Code 1.149.0: Git CommandCenter._viewResourceGroupChanges
 * (git/dist/main.js 700703), ScmMultiDiffSourceResolver/M7o (6614562),
 * MultiDiffEditorInput.doSaveOrRevert (5274935). The existing workspace
 * protocol and TextFile working copies provide their service boundaries.
 */
import { URI } from "monaco-editor/base/common/uri.js";
import { useAppStore } from "../stores";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner } from "../protocol/workspace-owner";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent, type WorkspaceGitRefreshOwner } from "../lib/refresh-workspace-git-snapshot";
import { pushToast } from "../overlays/ToastContainer";
import type { NativeTextFileWorkingCopy } from "../stores/native-text-file-working-copies";
import { fetchWorkspaceGitStatus } from "../protocol/workspace";
import type { EditorScmOpenRequest, EditorScmRequestWindow } from "./editor-scm-comparison";

export interface NativeScmMultiDiffInput {
  readonly resourceGroupId: "index" | "workingTree";
  readonly captured: WorkspaceGitRefreshOwner;
  readonly sourceUri: string;
  readonly label: string;
  title: string;
}
export interface NativeScmResource {
  path: string; old_path?: string | null; status: string; is_binary?: boolean;
  old_oid?: string | null; new_oid?: string | null;
}
export function nativeScmMultiDiffSourceUri(repositoryUri: string, groupId: string) {
  return URI.from({ scheme: "scm-multi-diff-source", query: JSON.stringify({ repositoryUri, groupId }) });
}
export function isNativeScmInputCurrent(input: NativeScmMultiDiffInput) {
  return useAppStore.getState().appMode === "code" && isWorkspaceGitRefreshCurrent(input.captured);
}
export function nativeScmComparisonUrl(input: NativeScmMultiDiffInput, endpoint: "diff" | "file", file?: string, side?: "old" | "new", head = false) {
  const url = new URL(`/api/workspace/git/${endpoint}`, apiBase());
  url.searchParams.set("workspace_root", input.captured.workspaceRoot);
  url.searchParams.set("source", head ? "head" : input.resourceGroupId === "index" ? "staged" : "unstaged");
  if (file) { url.searchParams.set("file", file); url.searchParams.set("side", side ?? "new"); url.searchParams.set("format", "text"); }
  appendWorkspaceOwner(url, input.captured.owner);
  return url;
}
export async function readNativeScmResources(input: NativeScmMultiDiffInput, signal: AbortSignal) {
  if (!isNativeScmInputCurrent(input)) return [];
  const [response, status] = await Promise.all([
    fetchWithTimeout(nativeScmComparisonUrl(input, "diff"), { headers: authHeaders(), signal }),
    fetchWorkspaceGitStatus(input.captured.workspaceRoot, "", input.captured.owner),
  ]);
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  const result = await response.json() as { files: NativeScmResource[]; status: string; reason?: string };
  if (!isNativeScmInputCurrent(input)) return [];
  if (result.status !== "success") throw new Error(result.reason || "Selected SCM resource group is unavailable");
  // Files comparisons can infer a rename between a deletion and an untracked
  // file. SCM keeps the provider's actual groups and their individual resources.
  const resources: NativeScmResource[] = input.resourceGroupId === "index"
    ? status.staged.flatMap(path => result.files.filter(file => file.path === path))
    : [...status.modified.map(path => result.files.find(file => file.path === path && file.status !== "R")
      ?? { path, status: "D", is_binary: result.files.find(file => file.old_path === path)?.is_binary }),
    ...status.untracked.map(path => ({ ...result.files.find(file => file.path === path), path, status: "U" }))];
  // M7o sorts sourceUri paths, before the optional file-list presentation order.
  return resources.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
/** Git ResourceCommandResolver.getLeft/RightResource and toGitUri/Ke. */
export function nativeScmResourceUris(input: NativeScmMultiDiffInput, resource: NativeScmResource) {
  const root = /^[a-zA-Z][\w+.-]*:/.test(input.captured.workspaceRoot) ? URI.parse(input.captured.workspaceRoot) : URI.file(input.captured.workspaceRoot);
  const file = (path: string) => root.with({ path: `${root.path.replace(/\/$/, "")}/${path}`, query: "", fragment: "" });
  const git = (uri: URI, ref: string) => uri.with({ scheme: "git", query: JSON.stringify({ path: uri.fsPath, ref }) });
  const sourceUri = file(resource.path);
  const added = resource.status === "A" || resource.status === "U";
  const original = added ? undefined : git(file(resource.old_path || resource.path), input.resourceGroupId === "index" || resource.status === "D" ? "HEAD" : "~");
  const modified = resource.status === "D" ? undefined : input.resourceGroupId === "index" ? git(sourceUri, "") : sourceUri;
  return { original, modified, sourceUri };
}
export function openNativeScmMultiDiff(workspaceRoot: string, resourceGroupId: NativeScmMultiDiffInput["resourceGroupId"], label: string, resourceCount: number, isEn = false) {
  if (!resourceCount) {
    pushToast(resourceGroupId === "index" ? isEn ? "The repository does not have any staged changes." : "存储库没有任何暂存的更改。"
      : isEn ? "The repository does not have any changes." : "存储库没有任何更改。", "info");
    return;
  }
  const captured = captureWorkspaceGitRefreshOwner(workspaceRoot);
  if (!isWorkspaceGitRefreshCurrent(captured) || useAppStore.getState().appMode !== "code") return;
  const repositoryUri = /^[a-zA-Z][\w+.-]*:/.test(workspaceRoot) ? URI.parse(workspaceRoot) : URI.file(workspaceRoot);
  const sourceUri = nativeScmMultiDiffSourceUri(repositoryUri.toString(), resourceGroupId).toString();
  const state = useAppStore.getState();
  const existing = state.editorTabs.find(tab => tab.scmMultiDiffInput?.sourceUri === sourceUri && isNativeScmInputCurrent(tab.scmMultiDiffInput));
  const input: NativeScmMultiDiffInput = { resourceGroupId, captured, sourceUri, label, title: label };
  const tab = existing ?? { id: crypto.randomUUID(), path: sourceUri, content: "", original: "", loading: false,
    preview: false, readOnly: false, scmMultiDiffInput: input };
  useAppStore.setState({ editorTabs: existing ? state.editorTabs : [...state.editorTabs, tab], activeTabPath: tab.path, activeEditorPath: tab.path });
}

/** M7o.goToFileUri always points at the provider resource, including index rows. */
export function openNativeScmResource(input: NativeScmMultiDiffInput, resource: NativeScmResource, diff = false) {
  if (!isNativeScmInputCurrent(input)) return;
  const state = useAppStore.getState();
  const detail: EditorScmOpenRequest = { path: resource.path,
    section: input.resourceGroupId === "index" ? "staged" : resource.status === "U" ? "untracked" : "working",
    workspaceRoot: input.captured.workspaceRoot, timestamp: Date.now(), owner: input.captured };
  if (diff) (window as EditorScmRequestWindow).__minicodePendingGitDiff = detail;
  state.openEditorFile(resource.path, resource.path.split("/").at(-1), { exact: true, preview: true });
  if (diff) window.dispatchEvent(new CustomEvent("editor:open-git-diff", { detail }));
}

const inputCopies = new WeakMap<NativeScmMultiDiffInput, Set<() => readonly NativeTextFileWorkingCopy[]>>();
export function bindNativeScmWorkingCopies(input: NativeScmMultiDiffInput, copies: () => readonly NativeTextFileWorkingCopy[]) {
  const consumers = inputCopies.get(input) ?? new Set(); consumers.add(copies); inputCopies.set(input, consumers);
  return { dispose() { consumers.delete(copies); if (!consumers.size) inputCopies.delete(input); } };
}
export function nativeScmWorkingCopies(input: NativeScmMultiDiffInput) {
  return [...new Set([...(inputCopies.get(input) ?? [])].flatMap(read => [...read()]))].filter(copy => !copy.isDisposed());
}
export async function nativeScmSaveOrRevert(input: NativeScmMultiDiffInput, operation: (copy: NativeTextFileWorkingCopy) => Promise<unknown>) {
  if (!isNativeScmInputCurrent(input)) return false;
  await Promise.all(nativeScmWorkingCopies(input).map(copy => isNativeScmInputCurrent(input) ? operation(copy) : Promise.resolve()));
  return isNativeScmInputCurrent(input);
}
