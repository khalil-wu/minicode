import { apiBase, authHeaders, ApiError, errorMessageFromResponseText } from "./api";
import { appendWorkspaceOwner, workspaceFileOwner, type WorkspaceRequestOwner } from "./workspace-owner";
import { editorPathsEqual } from "../stores/shared-helpers";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { useAppStore } from "../stores";
import type { WorkspaceFileResponse, WorkspaceCompareWriteResult } from "./workspace";
import { pushToast } from "../overlays/ToastContainer";

type CommitEditorSession = { token: string; path: string; root: string; owner?: WorkspaceRequestOwner; controller: AbortController; closing: boolean; tabId?: string };
const sessions = new Map<string, CommitEditorSession>();

function url(root: string, owner?: WorkspaceRequestOwner, suffix = "") {
  const result = new URL(`/api/workspace/git/commit-editor${suffix}`, apiBase());
  result.searchParams.set("workspace_root", root); appendWorkspaceOwner(result, owner); return result;
}
async function json(response: Response) {
  if (!response.ok) throw new ApiError(response.status, errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json();
}
export function commitEditorSession(path: string, root: string) {
  return [...sessions.values()].find(session => workspaceRootsEqual(session.root, root) && editorPathsEqual(session.path, path, root));
}
export async function readCommitEditorFile(path: string, root: string): Promise<WorkspaceFileResponse | null> {
  const session = commitEditorSession(path, root); if (!session) return null;
  return json(await fetch(url(root, session.owner, `/${session.token}`), { headers: authHeaders() }));
}
export async function saveCommitEditorFile(path: string, root: string, expectedHash: string, content: string,
  options?: { encoding?: string; sourceEncoding?: string; expectedByteHash?: string }): Promise<WorkspaceCompareWriteResult | null> {
  const session = commitEditorSession(path, root); if (!session) return null;
  try {
    const file = await json(await fetch(url(root, session.owner, `/${session.token}`), { method: "PUT", headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ path: session.path, content, expected_hash: expectedHash, encoding: options?.encoding, source_encoding: options?.sourceEncoding, expected_byte_hash: options?.expectedByteHash }) }));
    return { ok: true, file };
  } catch (error) {
    return { ok: false, conflict: error instanceof ApiError && error.status === 409, message: error instanceof Error ? error.message : String(error) };
  }
}
export async function closeCommitEditor(path: string, root: string, discard = false): Promise<boolean> {
  const session = commitEditorSession(path, root); if (!session || session.closing) return !session;
  session.closing = true;
  try {
    await json(await fetch(url(root, session.owner, `/${session.token}/close`), { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ discard }) }));
    return true;
  } catch (error) {
    session.closing = false; pushToast(error instanceof Error ? error.message : String(error), "error"); return false;
  }
}

export async function startCommitEditor(root: string, owner: WorkspaceRequestOwner | undefined,
  request: { expected_branch: string; expected_registration_id: string; stage_all?: boolean; amend?: boolean },
  onComplete: () => void): Promise<void> {
  const controller = new AbortController();
  const conversationId = useAppStore.getState().conversationId;
  let session: CommitEditorSession | undefined;
  const unsubscribe = useAppStore.subscribe(state => {
    // Retire the original waiting Git process permanently on owner transitions.
    if (!workspaceRootsEqual(state.workingDirectory, root) || state.conversationId !== conversationId) controller.abort();
    if (session?.tabId && !session.closing && !state.editorTabs.some(tab => tab.id === session!.tabId)) {
      // A direct close/reload path must never accidentally complete a commit.
      controller.abort();
    }
  });
  try {
    const response = await fetch(url(root, owner), { method: "POST", signal: controller.signal, headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ action: "commit", ...request }) });
    if (!response.ok || !response.body) throw new ApiError(response.status, await response.text());
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = "";
    while (true) {
      const { value, done } = await reader.read(); pending += decoder.decode(value, { stream: !done });
      let boundary: number;
      while ((boundary = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, boundary); pending = pending.slice(boundary + 1); if (!line) continue;
        const event = JSON.parse(line) as { type: string; token: string; path: string; file: WorkspaceFileResponse; message: string };
        if (event.type === "ready") {
          if (controller.signal.aborted) return;
          session = { token: event.token, path: event.path, root, owner, controller, closing: false };
          sessions.set(session.token, session);
          const store = useAppStore.getState();
          store.openEditorTab(event.path, { preview: false, workspaceOwner: workspaceFileOwner(event.file) ?? owner });
          store.markTabLoaded(event.path, event.file.content, null, event.file.content_hash, { encoding: event.file.encoding,
            byteHash: event.file.byte_hash, sizeBytes: event.file.size_bytes, workspaceOwner: workspaceFileOwner(event.file) ?? owner, preserveEdits: true });
          useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(tab => editorPathsEqual(tab.path, event.path, root) ? { ...tab, language: "git-commit" } : tab) }));
          session.tabId = useAppStore.getState().editorTabs.find(tab => editorPathsEqual(tab.path, event.path, root))?.id;
        } else if (event.type === "completed") { onComplete(); }
        else if (event.type === "error") throw new Error(event.message);
      }
      if (done) break;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    unsubscribe(); if (session) sessions.delete(session.token);
  }
}
