/* @vitest-environment jsdom */
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { startCommitEditor, closeCommitEditor, commitEditorSession, readCommitEditorFile, saveCommitEditorFile } from "./commit-editor";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { bindWorkspaceOwnerRuntime } from "./workspace-owner";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
const root = "/workspace/commit"; const path = root + "/.git/COMMIT_EDITMSG";
let stream: ReadableStreamDefaultController<Uint8Array>;
let cancelled: boolean;
let file: { path: string; content: string; content_hash: string; byte_hash: string; encoding: string };
const send = (event: object) => stream.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n"));
beforeEach(() => {
  localStorage.clear(); clearEditorWorkspaceBufferCacheForTests(); cancelled = false;
  file = { path, content: "# commit template\n", content_hash: "before", byte_hash: "raw-before", encoding: "utf8" };
  useAppStore.setState({ workingDirectory: root, conversationId: "chat-a", appMode: "code", editorTabs: [], activeTabPath: null,
    pendingConversationSwitchId: null, pendingConversationCreateId: null });
  bindWorkspaceOwnerRuntime(() => ({ session_id: "window", conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: root }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/commit-editor")) {
      const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; }, cancel() { cancelled = true; } });
      init?.signal?.addEventListener("abort", () => { cancelled = true; stream.error(new DOMException("Aborted", "AbortError")); });
      queueMicrotask(() => send({ type: "ready", token: "operation-token", path, file }));
      return new Response(body);
    }
    if (url.pathname.endsWith("/close")) { send({ type: "completed", message: "committed" }); stream.close(); return new Response('{"ok":true}'); }
    if (init?.method === "PUT") { const body = JSON.parse(String(init.body)); file = { ...file, content: body.content, content_hash: "saved", byte_hash: "raw-saved" }; }
    return new Response(JSON.stringify(file));
  }));
});
afterEach(() => { vi.unstubAllGlobals(); bindWorkspaceOwnerRuntime(() => undefined); });
it("opens Git's real message as a pinned text tab and only completes after CAS save and close", async () => {
  const completed = vi.fn();
  const waiting = startCommitEditor(root, { session_id: "window", conversation_id: "chat-a" }, { expected_branch: "main", expected_registration_id: "" }, completed);
  await waitFor(() => expect(useAppStore.getState().editorTabs[0]?.language).toBe("git-commit"));
  expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path: ".git/COMMIT_EDITMSG", content: "# commit template\n", original: "# commit template\n", loading: false, preview: false });
  expect(completed).not.toHaveBeenCalled();
  const snapshot = await readCommitEditorFile(path, root);
  const saved = await saveCommitEditorFile(path, root, snapshot!.content_hash, "Subject\n\nBody\n", { expectedByteHash: snapshot!.byte_hash });
  expect(saved).toMatchObject({ ok: true, file: { content: "Subject\n\nBody\n" } });
  expect(await closeCommitEditor(path, root)).toBe(true);
  await waiting;
  expect(completed).toHaveBeenCalledOnce(); expect(cancelled).toBe(false); expect(commitEditorSession(path, root)).toBeUndefined();
});
it("cancels the original Git process on an owner transition and keeps the authored editor draft", async () => {
  const completed = vi.fn();
  const waiting = startCommitEditor(root, { session_id: "window", conversation_id: "chat-a" }, { expected_branch: "main", expected_registration_id: "" }, completed);
  await waitFor(() => expect(useAppStore.getState().editorTabs[0]?.language).toBe("git-commit"));
  useAppStore.getState().updateTabContent(path, "unsaved message");
  useAppStore.setState({ conversationId: "chat-b" });
  await waiting;
  expect(cancelled).toBe(true); expect(completed).not.toHaveBeenCalled();
  expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved message");
  expect(commitEditorSession(path, root)).toBeUndefined();
});

it("preserves an older unsaved message when Git opens the same resource again", async () => {
  useAppStore.getState().openEditorTab(path, { preview: false });
  useAppStore.getState().markTabLoaded(path, "old disk", null, "old-hash", { byteHash: "old-bytes", encoding: "utf8" });
  useAppStore.getState().updateTabContent(path, "KEEP OLDER DRAFT");
  const waiting = startCommitEditor(root, { session_id: "window", conversation_id: "chat-a" }, { expected_branch: "main", expected_registration_id: "" }, () => {});
  await waitFor(() => expect(commitEditorSession(path, root)).toBeTruthy());
  expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "KEEP OLDER DRAFT", original: "old disk", byteHash: "old-bytes", externalChanged: true });
  useAppStore.setState({ conversationId: "chat-b" }); await waiting;
});
