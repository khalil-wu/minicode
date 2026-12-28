import { runtime } from "../desktop/runtime";
import type { RemoteDirectoryEntries } from "../desktop/runtime";
import type { WorkspaceFileOwner } from "../stores/types";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { fileWorkspaceRequestOwner } from "./file-workspace";

export type FileContentSearchErrorCode = "invalid-file-mask" | "missing-ripgrep" | "unsupported-host" | "search-failed";
export interface FileContentSearchMatch {
  path: string;
  root: string;
  relativePath: string;
  line: number;
  column: number;
  preview: string;
  matchRanges: Array<{ start: number; end: number }>;
}
export interface FileContentSearchRequest {
  hostId: string;
  roots: string[];
  query: string;
  fileMask: string;
  priorityFolders?: string[];
}
export type FileContentSearchEvent = { type: "match"; match: FileContentSearchMatch }
  | { type: "done"; limited: boolean }
  | { type: "error"; code: FileContentSearchErrorCode };

export function fileContentSearchHostId(owner: WorkspaceFileOwner): string {
  return owner.environmentId ?? runtime()?.remoteHost?.id ?? "local";
}

export function validFileContentSearchQuery(query: string): boolean {
  return query.length <= 256 && !/[\r\n\0]/.test(query);
}

function fileSearchUrl(owner: WorkspaceFileOwner, method: string): URL {
  const url = new URL(`${apiBase()}/api/workspace/${owner.conversationId ? "browser-" : ""}${method}`);
  url.searchParams.set("workspace_root", owner.conversationId ? owner.executionCwd : owner.browserRoot);
  const captured = fileWorkspaceRequestOwner(owner);
  if (captured) {
    url.searchParams.set("session_id", captured.session_id);
    url.searchParams.set("conversation_id", captured.conversation_id);
    if (captured.environment_id) url.searchParams.set("environment_id", captured.environment_id);
  }
  return url;
}

export function fileSearchNativePath(path: string): string {
  if (!path.startsWith("file:")) return path;
  const uri = new URL(path);
  const native = decodeURIComponent(uri.pathname);
  return uri.hostname ? `//${uri.hostname}${native}` : /^\/[a-z]:\//i.test(native) ? native.slice(1) : native;
}

export interface FileSearchDirectory extends RemoteDirectoryEntries { pathUri: string; platform: string }
export async function readFileSearchDirectory(owner: WorkspaceFileOwner, path: string): Promise<FileSearchDirectory> {
  const url = fileSearchUrl(owner, "file-search-directory");
  url.searchParams.set("path", path);
  const response = await fetchWithTimeout(url, { headers: authHeaders() });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json();
}

/** Read the original request's disk search stream; returning closes that same reader. */
export async function* searchFileContent(owner: WorkspaceFileOwner, request: FileContentSearchRequest,
  signal: AbortSignal): AsyncGenerator<FileContentSearchEvent> {
  const url = fileSearchUrl(owner, "file-content-search");
  // Native search has a deadline per rg process, rather than a deadline for the whole stream.
  const response = await fetch(url, { method: "POST", headers: authHeaders({ "content-type": "application/json" }),
    signal, body: JSON.stringify(request) });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  if (!response.body) throw new Error("File content search returned no stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "", completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split("\n");
      pending = lines.pop()!;
      if (done && pending) { lines.push(pending); pending = ""; }
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line) as FileContentSearchEvent;
        completed ||= event.type === "done" || event.type === "error";
        yield event;
      }
      if (done) break;
    }
    if (!completed) throw new Error("File content search ended before completion.");
  } finally {
    // Like the native reader's disposal, a transport failure remains the read's error.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
