/* @vitest-environment jsdom */

import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { waitFor } from "@testing-library/react";
import { File as NativeFile } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sessionId: "session-1" as string | null,
  uploadAttachment: vi.fn(),
  deleteUploadedAttachment: vi.fn(async () => ({ deleted: true })),
  importRemoteFile: vi.fn(),
  pushToast: vi.fn(),
  command: vi.fn(), send: vi.fn(), createdOwner: "conv-upload-1", ownerRoots: new Map<string, string>(), listeners: new Set<(data: unknown) => void>(),
}));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  });
});

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => mocks.sessionId ? { sessionId: mocks.sessionId,
    subscribe: (listener: (data: unknown) => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
  } : null,
}));

vi.mock("../protocol/api", () => ({
  uploadAttachment: mocks.uploadAttachment,
  deleteUploadedAttachment: mocks.deleteUploadedAttachment,
  fetchDraftModelSelection: vi.fn(async (root: string) => ({ provider: "custom", current_model: "fixture", model: "fixture",
    available_models: ["fixture"], models_source: "configured", config_version: "fixture", config_cwd: root, effective_reasoning_effort: "off", available_permission_modes: ["confirm", "auto", "bypass"],
    feature_flags: {}, composer_commands: [], default_model_selection: { provider: "custom", model: "fixture", reasoning_effort: "off", conversation_id: "", working_directory: root } })),
}));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: mocks.send, sendClientCommandAwaitResult: mocks.command }));
vi.mock("../stores/shared-helpers", async load => ({ ...await load<typeof import("../stores/shared-helpers")>(), newConversationId: () => mocks.createdOwner }));

vi.mock("../desktop/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../desktop/runtime")>(),
  desktop: () => ({ attachments: { importRemoteFile: mocks.importRemoteFile }, preferences: { ...sidebarWidthHost, get: async () => ({ defaultPermissionMode: "confirm", defaultTaskDirectory: "" }) } }),
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: mocks.pushToast,
}));

import { useAppStore } from "../stores";
import { emptyComposerDraft, flushComposerDrafts, loadComposerDrafts } from "../stores/composer-drafts";
import { richComposerSchema, richDocumentState } from "./rich-composer-document";
import { handleCommandResultEvent } from "../chat/command-result-events";
import { handleSessionEvent } from "../chat/session-events";
import { retainFailedComposerInput, restoreRetainedComposerInput, cancelRetainedInputEdit } from "./retained-composer-inputs";
const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as never;
const switchProjection = (command: { type: string; conversation_id: string; client_command_id?: string }, hydrating: boolean) => {
  const event = { type: "conversation.switched", conversation_id: command.conversation_id, is_hydrating: hydrating, context_pending: hydrating,
    client_command_id: command.client_command_id, client_command_type: command.type,
    conversation: { id: command.conversation_id, title: "created", workspace_root: mocks.ownerRoots.get(command.conversation_id) || "", messages: [] } } as never;
  handleSessionEvent(event, buffers); for (const listener of [...mocks.listeners]) listener(event);
};
afterEach(() => { useAppStore.setState({ isConnected: false }); });
afterEach(() => { delete window.__MINICODE_RUNTIME__; vi.unstubAllGlobals(); });
import { buildPastedTextFile } from "./pasted-text";
import { addPickedComposerAttachments, applyComposerAppshotEvent, cancelComposerUpload, captureComposerOwner, completeComposerAppshot,
  failComposerAppshot, reserveComposerAppshot, retryComposerAttachment, uploadComposerFiles, uploadComposerRemoteFiles, uploadIsolatedFiles } from "./uploads";
import { discardConversationDraftsForOwner } from "../stores/conversation-drafts";

const appshot = { processId: 101, windowNumber: 22, appName: "Browser", bundleIdentifier: "fixture.browser", windowTitle: "Original window",
  axTree: "Original accessible text", imageName: "original.png", imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6wAAAABJRU5ErkJggg==" };

describe("composer uploads", () => {
  it("keeps capture events in a hidden draft after its conversation is created but before adoption", () => {
    useAppStore.setState({ conversationId: null, activeConversationDraftId: "capturing-draft", workingDirectory: "/original",
      composerDraftsReady: true, draft: "Original authored draft", attachments: [],
      conversationDrafts: { "capturing-draft": { id: "capturing-draft", conversationId: "future-owner", workspaceRoot: "/original" } as never } });
    const owner = captureComposerOwner();
    expect(reserveComposerAppshot("hidden-capture", appshot, owner, vi.fn())).toBe(true);
    expect(useAppStore.getState().attachments[0]).toMatchObject({ id: "hidden-capture", draftId: "capturing-draft", capturePhase: "capturing" });
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "later", activeConversationDraftId: null, workingDirectory: "/later", draft: "Later draft", attachments: [] });
    applyComposerAppshotEvent({ id: "hidden-capture", phase: "permissionRequired", accessibility: false, screenCapture: false });
    expect(useAppStore.getState().workspaceComposerDrafts["capturing-draft"].attachments[0].capturePhase).toBe("permissionRequired");
    failComposerAppshot("hidden-capture", "Actual Accessibility read error");
    expect(useAppStore.getState().workspaceComposerDrafts["capturing-draft"]).toMatchObject({ draft: "Original authored draft",
      attachments: [{ id: "hidden-capture", status: "error", error: "Actual Accessibility read error" }] });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "later", workingDirectory: "/later", draft: "Later draft", attachments: [] });
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
  });

  it("does not revive a removed capture through late native events or its stale workbench copy", async () => {
    useAppStore.setState({ conversationId: "removed-owner", activeConversationDraftId: null, workingDirectory: "/original", composerDraftsReady: true });
    const owner = captureComposerOwner(), cancel = vi.fn();
    expect(reserveComposerAppshot("removed-capture", appshot, owner, cancel)).toBe(true);
    useAppStore.getState().snapshotWorkbenchState();
    cancelComposerUpload("removed-capture"); useAppStore.getState().removeAttachment("removed-capture");
    applyComposerAppshotEvent({ id: "removed-capture", phase: "screenshot", context: appshot });
    expect(await completeComposerAppshot("removed-capture", appshot, owner)).toBe(false);
    expect(cancel).toHaveBeenCalledOnce(); expect(mocks.uploadAttachment).not.toHaveBeenCalled();
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(useAppStore.getState().conversationWorkbenchStates["removed-owner"].attachments).toEqual([]);
    useAppStore.getState().snapshotWorkbenchState();
    expect(useAppStore.getState().conversationWorkbenchStates["removed-owner"].attachments).toEqual([]);
  });

  it("uploads completed native bytes in the original conversation after switching chats and records the wire image name", async () => {
    vi.stubGlobal("File", NativeFile);
    useAppStore.setState({ conversationId: "capture-owner", activeConversationDraftId: null, workingDirectory: "/original",
      composerDraftsReady: true, draft: "Original draft", conversations: [{ id: "capture-owner", title: "Owner", workspaceRoot: "/original" }] });
    const owner = captureComposerOwner(); reserveComposerAppshot("complete-capture", appshot, owner, vi.fn());
    let finish!: (value: unknown) => void;
    mocks.uploadAttachment.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const result = completeComposerAppshot("complete-capture", appshot, owner);
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "later", workingDirectory: "/later", draft: "Later draft", attachments: [] });
    finish({ conversation_id: "capture-owner", file_name: "prepared-image.jpg", artifact_id: "captured-image", doc_id: "captured-doc",
      attachment: { artifact_id: "captured-image", kind: "image", file_name: "prepared-image.jpg", media_type: "image/jpeg", data: "wire image bytes" } });
    expect(await result).toBe(true);
    const [, actualOwner, file, options] = mocks.uploadAttachment.mock.calls[0];
    expect([actualOwner, options.workspaceRoot, file.name]).toEqual(["capture-owner", "/original", "original.png"]);
    expect(Buffer.from(await file.arrayBuffer()).toString("base64")).toBe(appshot.imageDataUrl.split(",")[1]);
    expect(useAppStore.getState().conversationWorkbenchStates["capture-owner"].attachments[0]).toMatchObject({
      status: "ready", artifactId: "captured-image", appshotContext: { axTree: appshot.axTree, imageName: "prepared-image.jpg" } });
    expect(useAppStore.getState().conversationWorkbenchStates["capture-owner"].attachments[0].attachment).not.toHaveProperty("data");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "later", draft: "Later draft", attachments: [] });
  });

  it("materializes the captured hidden draft on the existing upload chain without adopting a later chat", async () => {
    vi.stubGlobal("File", NativeFile);
    mocks.createdOwner = "new-capture-owner";
    useAppStore.setState({ conversationId: null, activeConversationDraftId: null, workingDirectory: "/original", composerDraftsReady: true,
      draft: "Original local draft", conversationDrafts: {}, homeConversationDraftIds: {} });
    const owner = captureComposerOwner();
    expect(reserveComposerAppshot("draft-capture", appshot, owner, vi.fn())).toBe(true);
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "later", activeConversationDraftId: null, workingDirectory: "/later", draft: "Later draft", attachments: [],
      conversations: [{ id: "later", title: "Later", workspaceRoot: "/later" }] });
    mocks.uploadAttachment.mockResolvedValue({ conversation_id: "new-capture-owner", file_name: "original.png", artifact_id: "draft-image", doc_id: "draft-doc",
      attachment: { artifact_id: "draft-image", file_name: "original.png", kind: "image", media_type: "image/png" } });
    expect(await completeComposerAppshot("draft-capture", appshot, owner)).toBe(true);
    expect(mocks.uploadAttachment.mock.calls[0][1]).toBe("new-capture-owner");
    expect(mocks.uploadAttachment.mock.calls[0][3].workspaceRoot).toBe("/original");
    expect(useAppStore.getState().conversationWorkbenchStates["new-capture-owner"].attachments[0]).toMatchObject({ status: "ready", artifactId: "draft-image" });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "later", workingDirectory: "/later", draft: "Later draft", attachments: [] });
  });

  it("retains native capture bytes after disconnect and retries the original hidden owner on the reconnected session", async () => {
    vi.stubGlobal("File", NativeFile);
    useAppStore.setState({ conversationId: "reconnect-capture-owner", activeConversationDraftId: null, workingDirectory: "/original",
      composerDraftsReady: true, draft: "Original draft", conversations: [{ id: "reconnect-capture-owner", title: "Owner", workspaceRoot: "/original" }] });
    const owner = captureComposerOwner(); reserveComposerAppshot("reconnect-capture", appshot, owner, vi.fn());
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "later", activeConversationDraftId: null, workingDirectory: "/later", draft: "Later draft", attachments: [] });
    mocks.sessionId = null;
    expect(await completeComposerAppshot("reconnect-capture", appshot, owner)).toBe(false);
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
    const retained = useAppStore.getState().conversationWorkbenchStates["reconnect-capture-owner"].attachments[0];
    expect(retained).toMatchObject({ status: "error", appshotContext: { axTree: appshot.axTree } });
    expect(Buffer.from(await retained.localFile!.arrayBuffer()).toString("base64")).toBe(appshot.imageDataUrl.split(",")[1]);
    mocks.sessionId = "session-2";
    mocks.uploadAttachment.mockResolvedValue({ conversation_id: "reconnect-capture-owner", file_name: "reconnected-image.png",
      artifact_id: "reconnected-image", doc_id: "reconnected-doc", attachment: { artifact_id: "reconnected-image", kind: "image", file_name: "reconnected-image.png" } });
    expect(retryComposerAttachment("reconnect-capture")).toBe(true);
    await waitFor(() => expect(useAppStore.getState().conversationWorkbenchStates["reconnect-capture-owner"].attachments[0]).toMatchObject({
      status: "ready", artifactId: "reconnected-image", appshotContext: { axTree: appshot.axTree, imageName: "reconnected-image.png" } }));
    expect(mocks.uploadAttachment).toHaveBeenCalledWith("session-2", "reconnect-capture-owner", expect.any(File), expect.objectContaining({ workspaceRoot: "/original" }));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "later", workingDirectory: "/later", draft: "Later draft", attachments: [] });
  });

  it("uploads only selected file bytes while retaining a native folder as context outside rich text", async () => {
    vi.stubGlobal("File", NativeFile);
    const richDraft = { markdown: "**keep**", plainTextMode: false, document: { type: "doc", content: [] } };
    useAppStore.setState({ conversationId: "picked-owner", workingDirectory: "/picked", activeConversationDraftId: null,
      composerDraftsReady: true, draft: "**keep**", richDraft, attachments: [], selectedMentions: [], conversationWorkbenchStates: {} });
    mocks.uploadAttachment.mockResolvedValue({ conversation_id: "picked-owner", artifact_id: "picked-bytes", attachment: { artifact_id: "picked-bytes" } });
    addPickedComposerAttachments([{ kind: "file", name: "keep.bin", path: "/picked/keep.bin", bytes: new Uint8Array([0, 127, 255]), lastModified: 42 },
      { kind: "folder", name: "assets", path: "/picked/assets/" }]);
    const folder = useAppStore.getState().attachments.find(item => item.contextRef)!;
    expect(folder).toMatchObject({ status: "ready", contextRef: { kind: "folder", path: "/picked/assets/", workspaceRoot: "/picked" } });
    expect(folder).not.toHaveProperty("attachment");
    expect(folder.progress).toBeUndefined(); expect(folder.uploadPhase).toBeUndefined(); expect(folder.artifactId).toBeUndefined();
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    const [session, owner, file, options] = mocks.uploadAttachment.mock.calls[0];
    expect([session, owner, options.workspaceRoot]).toEqual(["session-1", "picked-owner", "/picked"]);
    expect(file.lastModified).toBe(42);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([0, 127, 255]));
    await waitFor(() => expect(useAppStore.getState().attachments.every(item => item.status === "ready")).toBe(true));
    expect(useAppStore.getState()).toMatchObject({ draft: "**keep**", richDraft, selectedMentions: [] });
  });

  it("deduplicates native folders and keeps a folder-only draft local until submission", async () => {
    mocks.sessionId = null;
    useAppStore.setState({ conversationId: "", activeConversationDraftId: "picked-draft", workingDirectory: "/picked",
      composerDraftsReady: true, draft: "unsubmitted", attachments: [], selectedMentions: [], conversationWorkbenchStates: {},
      workspaceComposerDrafts: {}, conversationDrafts: { "picked-draft": { id: "picked-draft", conversationId: "future-owner", workspaceRoot: "/picked" } as never } });
    addPickedComposerAttachments([{ kind: "folder", name: "assets", path: "/picked/assets/" }, { kind: "folder", name: "assets", path: "/picked/assets" }]);
    addPickedComposerAttachments([{ kind: "folder", name: "assets", path: "/picked/assets/" }]);
    expect(useAppStore.getState().attachments).toHaveLength(1);
    const folder = useAppStore.getState().attachments[0];
    expect(folder).toMatchObject({ status: "ready", draftId: "picked-draft", contextRef: { kind: "folder", path: "/picked/assets/" } });
    expect(folder.conversationId).toBeUndefined(); expect(folder.error).toBeUndefined();
    expect(mocks.uploadAttachment).not.toHaveBeenCalled(); expect(mocks.command).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("unsubmitted");
  });

  it.each([false, true])("does not duplicate a directory restored as an existing reference (rich %s)", rich => {
    const folder = { kind: "folder" as const, name: "assets", path: "/picked/assets", workspaceRoot: "/picked" };
    const richDraft = rich ? richDocumentState(richComposerSchema.node("doc", null,
      richComposerSchema.node("paragraph", null, richComposerSchema.nodes.context_mention.create({ reference: folder })))) : undefined;
    useAppStore.setState({ ...emptyComposerDraft(), conversationId: "recalled-folder", activeConversationDraftId: null,
      workingDirectory: "/picked", composerDraftsReady: true, draft: "recalled directory", richDraft,
      selectedMentions: rich ? [] : [folder], attachments: [] });
    addPickedComposerAttachments([{ kind: "folder", name: "assets", path: "/picked/assets/" }]);
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(useAppStore.getState().draft).toBe("recalled directory");
    expect(useAppStore.getState().richDraft).toEqual(richDraft);
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();
  });

  it("rejects local folders on a remote host while keeping real local files on the original upload path", async () => {
    vi.stubGlobal("File", NativeFile);
    window.__MINICODE_RUNTIME__ = { remoteHost: { id: "remote", displayName: "Remote", kind: "ssh", platform: "linux", home: "/home/dev", generation: "1" } };
    useAppStore.setState({ conversationId: "remote-picked", activeConversationDraftId: null, workingDirectory: "/srv/project",
      composerDraftsReady: true, draft: "remote draft", attachments: [], conversationWorkbenchStates: {} });
    mocks.uploadAttachment.mockResolvedValue({ conversation_id: "remote-picked", artifact_id: "local-file", attachment: { artifact_id: "local-file" } });
    addPickedComposerAttachments([{ kind: "folder", name: "local-folder", path: "/local/folder/" },
      { kind: "file", name: "local.txt", path: "/local/local.txt", bytes: new Uint8Array([1, 2]), lastModified: 43 }]);
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    expect(mocks.pushToast).toHaveBeenCalledWith("文件夹只能添加到本地会话。", "error");
    expect(useAppStore.getState().attachments).toHaveLength(1);
    expect(useAppStore.getState().attachments[0].contextRef).toBeUndefined();
    expect(mocks.uploadAttachment.mock.calls[0][1]).toBe("remote-picked");
    expect(useAppStore.getState().draft).toBe("remote draft");
  });
  it("cancels uploads added during a recalled failed edit without inserting their late response into the restored draft", async () => {
    useAppStore.setState({ conversationId: "cancel-retry", workingDirectory: "C:/cancel-retry", activeConversationDraftId: null,
      draft: "newer draft", messages: [], conversationMessages: {}, retainedComposerInputs: {},
      conversationWorkbenchStates: {}, workspaceComposerDrafts: {}, attachments: [], queuedEdit: undefined, retainedInputEdit: undefined });
    retainFailedComposerInput({ owner: { kind: "conversation", id: "cancel-retry", workspaceRoot: "C:/cancel-retry" },
      message: { id: "failed-cancel", role: "user", content: "original", timestamp: 1, artifacts: [] },
      draft: { ...emptyComposerDraft(), draft: "original" }, comments: [] });
    restoreRetainedComposerInput("failed-cancel");
    let finish!: (value: unknown) => void;
    let signal!: AbortSignal;
    mocks.uploadAttachment.mockImplementation((_session, _owner, _file, options) => {
      signal = options.signal;
      return new Promise(resolve => { finish = resolve; });
    });
    uploadComposerFiles([new File(["temporary"], "temporary.txt")]);
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    cancelRetainedInputEdit();
    expect(signal.aborted).toBe(true);
    finish({ conversation_id: "cancel-retry", attachment: { artifact_id: "late-upload", file_name: "temporary.txt", kind: "document" } });
    await flushComposerDrafts();
    expect(useAppStore.getState()).toMatchObject({ draft: "newer draft", attachments: [] });
    expect(useAppStore.getState().conversationWorkbenchStates["cancel-retry"].attachments).toEqual([]);
    expect(useAppStore.getState().retainedComposerInputs["failed-cancel"].draft.draft).toBe("original");
  });

  it("finishes an upload in the newer draft backup while a retained failed input is being edited", async () => {
    useAppStore.setState({ conversationId: "upload-backup", workingDirectory: "C:/upload-backup", activeConversationDraftId: null,
      composerDraftsReady: true, draft: "newer upload draft", messages: [], retainedComposerInputs: {},
      conversations: [{ id: "upload-backup", title: "Owner", updatedAt: "2026-10-29", workspaceRoot: "C:/upload-backup" }] });
    let complete!: (value: unknown) => void;
    mocks.uploadAttachment.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    uploadComposerFiles([new File(["newer original bytes"], "newer.txt", { type: "text/plain" })]);
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    const attachment = useAppStore.getState().attachments[0];
    retainFailedComposerInput({ owner: { kind: "conversation", id: "upload-backup", workspaceRoot: "C:/upload-backup" },
      message: { id: "failed-local", role: "user", content: "failed original", timestamp: 1, artifacts: [] },
      draft: { ...emptyComposerDraft(), draft: "failed original" }, comments: [] });
    restoreRetainedComposerInput("failed-local");
    complete({ conversation_id: "upload-backup", artifact_id: "finished-upload", attachment: {
      id: attachment.id, artifact_id: "finished-upload", file_name: "newer.txt", kind: "document", media_type: "text/plain" } });
    await waitFor(() => expect(useAppStore.getState().retainedInputEdit?.backup.attachments[0].status).toBe("ready"));
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(useAppStore.getState().conversationWorkbenchStates["upload-backup"].attachments).toEqual([]);
    cancelRetainedInputEdit();
    expect(useAppStore.getState().draft).toBe("newer upload draft");
    expect(useAppStore.getState().attachments[0]).toMatchObject({ id: attachment.id, status: "ready", artifactId: "finished-upload", localFile: attachment.localFile });
  });
  beforeEach(() => {
    mocks.sessionId = "session-1";
    mocks.uploadAttachment.mockReset();
    mocks.deleteUploadedAttachment.mockReset().mockResolvedValue({ deleted: true });
    mocks.importRemoteFile.mockReset();
    mocks.pushToast.mockReset();
    mocks.createdOwner = "conv-upload-1"; mocks.ownerRoots.clear();
    mocks.listeners.clear(); mocks.command.mockReset(); mocks.send.mockReset();
    mocks.command.mockImplementation(async (command, expected) => {
      if (command.type === "conversation.switch") throw new Error("Switch success is a canonical notification, not command.result");
      if (command.type === "conversation.create") {
        mocks.ownerRoots.set(command.conversation_id, command.workspace_root || "");
        handleSessionEvent({ type: "conversation.list", active_conversation_id: useAppStore.getState().conversationId,
          conversations: [...useAppStore.getState().conversations.filter(item => item.id !== command.conversation_id).map(item => ({ id: item.id, title: item.title, workspace_root: item.workspaceRoot || "" })),
            { id: command.conversation_id, title: "created", workspace_root: command.workspace_root || "", execution_cwd: command.workspace_root || "" }] } as never, buffers);
      }
      return { type: "command.result", command: expected, level: "success", message: "", data: { conversation_id: command.conversation_id, execution_cwd: mocks.ownerRoots.get(command.conversation_id) || "" } };
    });
    mocks.send.mockImplementation(command => { if (command.type === "conversation.switch") { switchProjection(command, true); switchProjection(command, false); } return true; });
    useAppStore.setState({
      ...emptyComposerDraft(), workspaceComposerDrafts: {},
      retainedComposerInputs: {},
      conversationId: null,
      conversations: [],
      attachments: [],
      workingDirectory: "",
      conversationWorkbenchStates: {},
      sideChats: {},
      isConnected: true,
    });
  });

  it("imports a remote batch on its original host and adopts only its original workspace", async () => {
    mocks.createdOwner = "remote-owner";
    let finish!: (value: unknown) => void;
    const receipt = (path: string, type = "text/plain") => ({
      conversation_id: "remote-owner", file_name: path.split("/").at(-1), artifact_id: `artifact:${path}`, doc_id: `doc:${path}`,
      attachment: { artifact_id: `artifact:${path}`, file_name: path.split("/").at(-1), media_type: type, kind: type.startsWith("image/") ? "image" : "document", data: "original bytes" },
      source: { path, name: path.split("/").at(-1), mediaType: type, sizeBytes: 17 },
    });
    mocks.importRemoteFile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(receipt("/srv/中文资料/second.txt"));
    useAppStore.setState({ workingDirectory: "/srv/project", draft: "original remote draft" });
    uploadComposerRemoteFiles(["/srv/中文资料/image.png", "/srv/中文资料/second.txt"]);
    useAppStore.setState({ conversations: [{ id: "later-chat", title: "later", workspaceRoot: "/srv/later" }] });
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.getState().applyConversationSwitched({ conversationId: "later-chat" });
    useAppStore.setState({ conversationId: "later-chat", workingDirectory: "/srv/later", draft: "later draft", attachments: [] });
    await waitFor(() => expect(mocks.importRemoteFile).toHaveBeenCalledTimes(2));
    finish(receipt("/srv/中文资料/image.png", "image/png"));
    await waitFor(() => expect(useAppStore.getState().conversationWorkbenchStates["remote-owner"]?.attachments?.every(item => item.status === "ready")).toBe(true));
    expect(mocks.importRemoteFile.mock.calls.map(([request]) => request)).toEqual([
      { path: "/srv/中文资料/image.png", sessionId: "session-1", conversationId: "remote-owner", workspaceRoot: "/srv/project" },
      { path: "/srv/中文资料/second.txt", sessionId: "session-1", conversationId: "remote-owner", workspaceRoot: "/srv/project" },
    ]);
    const stored = useAppStore.getState().conversationWorkbenchStates["remote-owner"]!.attachments!;
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ remoteSourcePath: "/srv/中文资料/image.png", type: "image/png", size: 17, conversationId: "remote-owner", workspaceRoot: "/srv/project" });
    expect(stored[0].localFile).toBeUndefined();
    expect(stored[0].dataUrl).toBeUndefined();
    expect(stored[0].attachment).not.toHaveProperty("data");
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "later-chat", draft: "later draft", attachments: [] });
  });

  it("retries a failed remote source in its retained owner after a chat switch", async () => {
    mocks.importRemoteFile.mockRejectedValueOnce(new Error("remote file read denied"));
    useAppStore.setState({ conversationId: "remote-owner", workingDirectory: "/srv/project", draft: "owner draft" });
    uploadComposerRemoteFiles(["/outside/报告.txt"]);
    await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("error"));
    const attachment = useAppStore.getState().attachments[0];
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "other", workingDirectory: "/srv/other", draft: "untouched", attachments: [] });
    mocks.importRemoteFile.mockResolvedValueOnce({ conversation_id: "remote-owner", file_name: "报告.txt", artifact_id: "remote-artifact", doc_id: "remote-doc",
      attachment: { artifact_id: "remote-artifact", kind: "document", media_type: "text/plain" },
      source: { path: "/outside/报告.txt", name: "报告.txt", mediaType: "text/plain", sizeBytes: 25 } });
    expect(retryComposerAttachment(attachment.id)).toBe(true);
    await waitFor(() => expect(useAppStore.getState().conversationWorkbenchStates["remote-owner"]?.attachments?.[0].status).toBe("ready"));
    expect(mocks.importRemoteFile).toHaveBeenLastCalledWith({ path: "/outside/报告.txt", sessionId: "session-1", conversationId: "remote-owner", workspaceRoot: "/srv/project" });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "other", draft: "untouched", attachments: [] });
  });

  it("does not restore a removed attachment when its actual remote import settles late", async () => {
    let finish!: (value: unknown) => void;
    mocks.importRemoteFile.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({ conversationId: "remote-owner", workingDirectory: "/srv/project" });
    uploadComposerRemoteFiles(["/srv/file.txt"]);
    const attachment = useAppStore.getState().attachments[0];
    cancelComposerUpload(attachment.id);
    useAppStore.getState().removeAttachment(attachment.id);
    finish({ conversation_id: "remote-owner", artifact_id: "late", attachment: { kind: "document" } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(useAppStore.getState().conversationWorkbenchStates["remote-owner"]?.attachments ?? []).toEqual([]);
  });

  it("uploads a side attachment to its owner without adopting that owner into the main composer", async () => {
    useAppStore.setState({ conversationId: "main", draft: "main draft", sideChats: {
      side: { id: "side", messages: [], isStreaming: false, draft: "side draft", attachments: [], workspaceRoot: "/side-project" },
    } });
    mocks.uploadAttachment.mockResolvedValue({ conversation_id: "side", artifact_id: "side-artifact", attachment: { id: "side-artifact", file_name: "note.txt", kind: "document", media_type: "text/plain", artifact_id: "side-artifact" } });
    uploadComposerFiles([new File(["side body"], "note.txt", { type: "text/plain" })], "side");
    await waitFor(() => expect(useAppStore.getState().sideChats.side.attachments?.[0].status).toBe("ready"));
    expect(mocks.uploadAttachment).toHaveBeenCalledWith("session-1", "side", expect.any(File), expect.objectContaining({ workspaceRoot: "/side-project" }));
    expect(useAppStore.getState().conversationId).toBe("main");
    expect(useAppStore.getState().draft).toBe("main draft");
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(useAppStore.getState().conversationWorkbenchStates.side).toBeUndefined();
  });

  it("preserves pasted-text metadata and marks the backend attachment payload", async () => {
    mocks.uploadAttachment.mockResolvedValue({
      conversation_id: "conv-upload-1",
      file_name: "pasted-1.txt",
      doc_id: "doc-1",
      artifact_id: "artifact-1",
      attachment: {
        id: "artifact-1",
        file_name: "pasted-1.txt",
        kind: "document",
        media_type: "text/plain",
        artifact_id: "artifact-1",
        data: "large-native-body",
      },
    });
    const file = buildPastedTextFile("长".repeat(20_001));

    uploadComposerFiles([file]);

    expect(useAppStore.getState().attachments[0]).toMatchObject({
      status: "uploading",
      inputSource: "pasted_text",
      sourceCharCount: 20_001,
      localFile: file,
    });
    await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("ready"));
    expect(useAppStore.getState().attachments[0].attachment).toMatchObject({
      input_source: "pasted_text",
      source_char_count: 20_001,
    });
    expect(useAppStore.getState().attachments[0].attachment).not.toHaveProperty("data");
    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("将作为消息内容处理"),
      "info",
      4200,
    );
  });

  it("keeps the original file when disconnected and can retry after reconnecting", async () => {
    mocks.createdOwner = "conv-upload-2";
    mocks.sessionId = null;
    const file = buildPastedTextFile("x".repeat(20_001));
    uploadComposerFiles([file]);
    const failed = useAppStore.getState().attachments[0];

    expect(failed).toMatchObject({ status: "error", localFile: file });

    mocks.sessionId = "session-2";
    mocks.uploadAttachment.mockResolvedValue({
      conversation_id: "conv-upload-2",
      file_name: failed.name,
      doc_id: "doc-2",
      artifact_id: "artifact-2",
      attachment: { file_name: failed.name, kind: "document", artifact_id: "artifact-2" },
    });
    expect(retryComposerAttachment(failed.id)).toBe(true);

    await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("ready"));
    expect(mocks.uploadAttachment).toHaveBeenCalledWith(
      "session-2",
      "conv-upload-2",
      file,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("keeps a late first upload in its original workspace after an empty composer switches", async () => {
    mocks.createdOwner = "original-owner";
    let finish!: (value: unknown) => void;
    mocks.uploadAttachment.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    useAppStore.setState({ workingDirectory: "C:\\work\\original" });
    uploadComposerFiles([new File(["body"], "note.txt", { type: "text/plain" })]);
    useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: "C:\\work\\other" });
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalled());
    finish({
      conversation_id: "original-owner", file_name: "note.txt", doc_id: "doc", artifact_id: "artifact",
      attachment: { file_name: "note.txt", kind: "document", artifact_id: "artifact" },
    });
    await waitFor(() => expect(useAppStore.getState().conversationWorkbenchStates["original-owner"]?.attachments?.[0]?.status).toBe("ready"));
    const state = useAppStore.getState();
    expect(state.conversationId).toBeNull();
    expect(state.workingDirectory).toBe("C:\\work\\other");
    expect(state.attachments).toEqual([]);
    expect(state.conversations.find((conversation) => conversation.id === "original-owner")?.workspaceRoot?.replaceAll("\\", "/")).toBe("C:/work/original");
    expect(mocks.uploadAttachment).toHaveBeenCalledWith(
      "session-1", "original-owner", expect.any(File), expect.objectContaining({ workspaceRoot: expect.stringMatching(/C:[/\\]work[/\\]original/) }),
    );
  });

  it("keeps late main and side uploads with their owners across actual workspace switches", async () => {
    mocks.createdOwner = "owner-a";
    const finishes: Array<(value: unknown) => void> = [];
    mocks.uploadAttachment.mockImplementation(() => new Promise(resolve => { finishes.push(resolve); }));
    useAppStore.getState().setWorkingDirectory("C:/work/a");
    useAppStore.getState().setDraft("workspace A authored input");
    uploadComposerFiles([new File(["A file"], "a.txt")]);
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    const draftB = useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: "C:/work/b" });
    useAppStore.getState().setDraft("workspace B authored input");
    useAppStore.setState({ sideChats: { "side-b": { id: "side-b", workspaceRoot: "C:/work/b", messages: [],
      isStreaming: false, draft: "side B authored input", attachments: [] } } });
    uploadComposerFiles([new File(["side file"], "side.txt")], "side-b");
    finishes[0]({ conversation_id: "owner-a", attachment: { artifact_id: "a-artifact", file_name: "a.txt", kind: "document" } });
    finishes[1]({ conversation_id: "side-b", attachment: { artifact_id: "side-artifact", file_name: "side.txt", kind: "document" } });
    await waitFor(() => expect(useAppStore.getState().conversationWorkbenchStates["owner-a"]?.attachments[0]?.status).toBe("ready"));
    await waitFor(() => expect(useAppStore.getState().sideChats["side-b"].attachments?.[0]?.status).toBe("ready"));
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, workingDirectory: "C:/work/b", draft: "workspace B authored input", attachments: [] });
    expect(useAppStore.getState().conversationWorkbenchStates["owner-a"].draft).toBe("workspace A authored input");
    expect(useAppStore.getState().sideChats["side-b"].draft).toBe("side B authored input");
    expect(mocks.uploadAttachment.mock.calls.map(([, owner, , options]) => [owner, options.workspaceRoot])).toEqual([
      ["owner-a", "C:/work/a"], ["side-b", "C:/work/b"],
    ]);
    await flushComposerDrafts();
    expect((await loadComposerDrafts()).map(record => [record.owner.kind, record.owner.id, record.draft.draft])).toEqual(expect.arrayContaining([
      ["conversation", "owner-a", "workspace A authored input"], ["draft", draftB, "workspace B authored input"],
      ["side", "side-b", "side B authored input"],
    ]));
  });

  it("a backend-confirmed owner deletion aborts its upload and ignores an already arriving result", async () => {
    let finish!: (value: unknown) => void;
    let signal!: AbortSignal;
    mocks.uploadAttachment.mockImplementation((_session, _owner, _file, options) => {
      signal = options.signal;
      return new Promise(resolve => { finish = resolve; });
    });
    useAppStore.setState({ conversationId: "main", draft: "main stays", sideChats: { removed: {
      id: "removed", workspaceRoot: "C:/side", messages: [], isStreaming: false, draft: "deleted input", attachments: [],
    } } });
    uploadComposerFiles([new File(["side file"], "side.txt")], "removed");
    expect(handleCommandResultEvent({ type: "command.result", command: "conversation.delete", level: "success", message: "deleted",
      data: { deleted: true, conversation_id: "removed" } })).toBe(true);
    expect(signal.aborted).toBe(true);
    finish({ conversation_id: "removed", attachment: { artifact_id: "late-file", file_name: "side.txt", kind: "document" } });
    await flushComposerDrafts();
    expect(useAppStore.getState().sideChats.removed).toBeUndefined();
    expect(useAppStore.getState().conversationWorkbenchStates.removed).toBeUndefined();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "main", draft: "main stays", attachments: [] });
    expect((await loadComposerDrafts()).some(record => record.owner.id === "removed")).toBe(false);
  });

  it("does not restore a removed batch attachment when another upload creates the owner", async () => {
    mocks.createdOwner = "batch-owner";
    let finishFirst!: (value: unknown) => void;
    mocks.uploadAttachment.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    mocks.uploadAttachment.mockResolvedValue({
      conversation_id: "batch-owner", file_name: "second.txt", doc_id: "doc-2", artifact_id: "artifact-2",
      attachment: { file_name: "second.txt", kind: "document", artifact_id: "artifact-2" },
    });
    uploadComposerFiles([new File(["first"], "first.txt"), new File(["second"], "second.txt")]);
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledTimes(2));
    const removedId = useAppStore.getState().attachments[0].id;
    cancelComposerUpload(removedId);
    useAppStore.getState().removeAttachment(removedId);
    finishFirst({ conversation_id: "batch-owner" });
    await waitFor(() => expect(useAppStore.getState().attachments[0]?.status).toBe("ready"));
    expect(useAppStore.getState().attachments.map((attachment) => attachment.name)).toEqual(["second.txt"]);
    expect(useAppStore.getState().conversationWorkbenchStates["batch-owner"].attachments?.map((attachment) => attachment.name)).toEqual(["second.txt"]);
  });

  it.each(["remove", "clear"])("does not resurrect ready attachments from the owner cache after %s", async (operation) => {
    mocks.createdOwner = "cached-owner";
    mocks.uploadAttachment.mockResolvedValue({
      conversation_id: "cached-owner", file_name: "note.txt", doc_id: "doc", artifact_id: "artifact",
      attachment: { file_name: "note.txt", kind: "document", artifact_id: "artifact" },
    });
    uploadComposerFiles([new File(["body"], "note.txt")]);
    await waitFor(() => expect(useAppStore.getState().attachments[0]?.status).toBe("ready"));
    const state = useAppStore.getState();
    if (operation === "remove") state.removeAttachment(state.attachments[0].id);
    else state.clearAttachments();
    useAppStore.getState().restoreWorkbenchState("cached-owner");
    expect(useAppStore.getState().attachments).toEqual([]);
  });

  it("routes explicit captured owner uploads to the owner cache after chat switch and skips dead owners", async () => {
    vi.stubGlobal("File", NativeFile);
    useAppStore.setState({
      conversationId: "conv-owner-a",
      activeConversationDraftId: null,
      workingDirectory: "/repo/owner-a",
      composerDraftsReady: true,
      draft: "A draft",
      attachments: [],
      conversations: [
        { id: "conv-owner-a", title: "Owner A", updatedAt: "", workspaceRoot: "/repo/owner-a" },
        { id: "conv-owner-b", title: "Owner B", updatedAt: "", workspaceRoot: "/repo/owner-b" },
      ],
    });
    const ownerA = captureComposerOwner();
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({
      conversationId: "conv-owner-b",
      workingDirectory: "/repo/owner-b",
      draft: "B draft",
      attachments: [],
    });

    mocks.uploadAttachment.mockResolvedValueOnce({
      conversation_id: "conv-owner-a",
      file_name: "owner-a.txt",
      artifact_id: "art-owner-a",
      doc_id: "doc-owner-a",
      attachment: { artifact_id: "art-owner-a", file_name: "owner-a.txt", kind: "document" },
    });

    uploadComposerFiles([new File(["hello A"], "owner-a.txt", { type: "text/plain" })], undefined, ownerA);
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(useAppStore.getState().draft).toBe("B draft");

    await waitFor(() => expect(useAppStore.getState().conversationWorkbenchStates["conv-owner-a"]?.attachments[0]?.status).toBe("ready"));
    expect(mocks.uploadAttachment).toHaveBeenCalledWith(
      "session-1",
      "conv-owner-a",
      expect.any(File),
      expect.objectContaining({ workspaceRoot: "/repo/owner-a" }),
    );
    expect(useAppStore.getState().attachments).toEqual([]);

    // Deleted/invalid owner stops cleanly without polluting B.
    mocks.uploadAttachment.mockClear();
    uploadComposerFiles(
      [new File(["ghost"], "ghost.txt", { type: "text/plain" })],
      undefined,
      { conversationId: "deleted-conv", draftId: null, workspaceRoot: "/repo/deleted" },
    );
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
  });

  it("uploads recorded audio with its captured owner and deletes a late artifact after navigation cancels the upload", async () => {
    useAppStore.setState({ conversationId: "audio-owner", activeConversationDraftId: null, pendingConversationSwitchId: null,
      composerDraftsReady: true, workingDirectory: "/repo/audio", attachments: [], draft: "Original audio draft",
      conversations: [{ id: "audio-owner", title: "Original audio chat", workspaceRoot: "/repo/audio" }] });
    const file = new File(["original recorded bytes"], "recording.webm", { type: "audio/webm" });
    let finish!: (value: unknown) => void;
    let options!: { signal: AbortSignal; workspaceRoot: string; onProgress: (progress: number, phase: string) => void };
    mocks.uploadAttachment.mockImplementationOnce((_session, _owner, _file, actualOptions) => {
      options = actualOptions;
      return new Promise(resolve => { finish = resolve; });
    });
    const cancel = uploadComposerFiles([file], undefined, captureComposerOwner());
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    expect(mocks.uploadAttachment.mock.calls[0].slice(0, 3)).toEqual(["session-1", "audio-owner", file]);
    expect(options.workspaceRoot).toBe("/repo/audio");
    const id = useAppStore.getState().attachments[0].id;
    useAppStore.getState().snapshotWorkbenchState();
    const unrelated = { id: "new-owner-file", name: "keep.txt", type: "text/plain", size: 4, status: "ready" as const };
    useAppStore.setState({ conversationId: "next-audio-owner", workingDirectory: "/repo/next", draft: "New owner draft", attachments: [unrelated] });
    cancel();
    useAppStore.getState().removeAttachment(id);
    expect(options.signal.aborted).toBe(true);
    options.onProgress(95, "processing");
    finish({ conversation_id: "audio-owner", artifact_id: "late-recorded-audio", file_name: "recording.webm",
      attachment: { artifact_id: "late-recorded-audio", file_name: "recording.webm", media_type: "audio/webm", kind: "file" } });
    await waitFor(() => expect(mocks.deleteUploadedAttachment).toHaveBeenCalledWith("session-1", "audio-owner", "late-recorded-audio",
      { workspaceRoot: "/repo/audio" }));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "next-audio-owner", workingDirectory: "/repo/next", draft: "New owner draft",
      attachments: [unrelated] });
    expect(useAppStore.getState().conversationWorkbenchStates["audio-owner"].attachments).toEqual([]);
  });

  it("WSSTREAM-08: deletes server-side uploaded attachment when draft attachment is cancelled or late upload completes after cancel", async () => {
    useAppStore.setState({
      conversationId: "conv-delete-attach",
      workingDirectory: "/repo/delete-attach",
      attachments: [],
      messages: [],
    });
    mocks.uploadAttachment.mockResolvedValueOnce({
      conversation_id: "conv-delete-attach",
      file_name: "secret.png",
      artifact_id: "art-secret-1",
      doc_id: "doc-secret-1",
      attachment: { artifact_id: "art-secret-1", file_name: "secret.png", kind: "image", media_type: "image/png" },
    });
    uploadComposerFiles([new File(["png"], "secret.png", { type: "image/png" })]);
    await waitFor(() => expect(useAppStore.getState().attachments[0]?.status).toBe("ready"));
    const readyAttachment = useAppStore.getState().attachments[0];

    cancelComposerUpload(readyAttachment.id);
    await waitFor(() => expect(mocks.deleteUploadedAttachment).toHaveBeenCalledWith(
      "session-1",
      "conv-delete-attach",
      "art-secret-1",
      { workspaceRoot: "/repo/delete-attach" },
    ));

    // Late-settling upload after cancel also cleans up its server artifact
    mocks.deleteUploadedAttachment.mockClear();
    let resolveLate!: (value: unknown) => void;
    mocks.uploadAttachment.mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }));
    uploadComposerFiles([new File(["late"], "late.txt", { type: "text/plain" })]);
    await waitFor(() => expect(useAppStore.getState().attachments.length).toBe(2));
    const lateAttachment = useAppStore.getState().attachments[1];
    cancelComposerUpload(lateAttachment.id);
    resolveLate({
      conversation_id: "conv-delete-attach",
      file_name: "late.txt",
      artifact_id: "art-late-2",
      attachment: { artifact_id: "art-late-2", file_name: "late.txt", kind: "document" },
    });
    await waitFor(() => expect(mocks.deleteUploadedAttachment).toHaveBeenCalledWith(
      "session-1",
      "conv-delete-attach",
      "art-late-2",
      { workspaceRoot: "/repo/delete-attach" },
    ));
  });

  it("W10FW3-01: avoids TDZ crash in uploadIsolatedFiles onProgress cancel and deletes ready draft uploads on retained cancel / draft discard", async () => {
    // 1. uploadIsolatedFiles cancelled during onProgress must NOT throw ReferenceError and must still delete late artifact_id
    let resolveIsolated!: (value: unknown) => void;
    let triggerProgress: ((progress: number) => void) | undefined;
    mocks.uploadAttachment.mockImplementationOnce((_session, _owner, _file, options) => {
      triggerProgress = options.onProgress;
      return new Promise((resolve) => { resolveIsolated = resolve; });
    });
    const isolatedItems: Array<{ id: string; status?: string }> = [];
    uploadIsolatedFiles(
      [new File(["side"], "side.txt", { type: "text/plain" })],
      {
        conversationId: "side-owner-tdz",
        workspaceRoot: "/repo/side-tdz",
        onAdd: (items) => {
          for (const item of items) isolatedItems.push({ id: item.id, status: item.status });
        },
        onUpdate: (id, patch) => {
          const hit = isolatedItems.find((entry) => entry.id === id);
          if (hit && patch.status) hit.status = patch.status;
        },
      },
    );
    await waitFor(() => expect(mocks.uploadAttachment).toHaveBeenCalledOnce());
    expect(isolatedItems).toHaveLength(1);
    cancelComposerUpload(isolatedItems[0].id);
    expect(() => triggerProgress?.(45)).not.toThrow();
    resolveIsolated({
      conversation_id: "side-owner-tdz",
      file_name: "side.txt",
      artifact_id: "art-isolated-late",
      attachment: { artifact_id: "art-isolated-late", file_name: "side.txt", kind: "document" },
    });
    await waitFor(() => expect(mocks.deleteUploadedAttachment).toHaveBeenCalledWith(
      "session-1",
      "side-owner-tdz",
      "art-isolated-late",
      { workspaceRoot: "/repo/side-tdz" },
    ));

    // 2. cancelRetainedInputEdit deletes newly uploaded ready attachments without deleting backup attachments
    mocks.deleteUploadedAttachment.mockClear();
    useAppStore.setState({
      conversationId: "conv-retained-cleanup",
      workingDirectory: "/repo/retained",
      activeConversationDraftId: null,
      draft: "backup draft",
      attachments: [
        { id: "backup-att", name: "keep.txt", type: "text/plain", size: 4, status: "ready", artifactId: "art-backup-keep", conversationId: "conv-retained-cleanup" },
      ],
      retainedComposerInputs: {},
      retainedInputEdit: undefined,
    });
    retainFailedComposerInput({
      owner: { kind: "conversation", id: "conv-retained-cleanup", workspaceRoot: "/repo/retained" },
      message: { id: "failed-ret-1", role: "user", content: "old", timestamp: 1, artifacts: [] },
      draft: { ...emptyComposerDraft(), draft: "old" },
      comments: [],
    });
    restoreRetainedComposerInput("failed-ret-1");
    useAppStore.getState().addAttachment({
      id: "new-ready-during-edit",
      name: "discarded.txt",
      type: "text/plain",
      size: 9,
      status: "ready",
      artifactId: "art-discarded-ready",
      conversationId: "conv-retained-cleanup",
    });
    cancelRetainedInputEdit();
    await waitFor(() => expect(mocks.deleteUploadedAttachment).toHaveBeenCalledWith(
      "session-1",
      "conv-retained-cleanup",
      "art-discarded-ready",
      { workspaceRoot: "/repo/retained" },
    ));
    expect(mocks.deleteUploadedAttachment).not.toHaveBeenCalledWith(
      "session-1",
      "conv-retained-cleanup",
      "art-backup-keep",
      expect.anything(),
    );

    // 3. discardConversationDraftsForOwner cleans up ready draft attachments
    mocks.deleteUploadedAttachment.mockClear();
    useAppStore.setState({
      conversationId: null,
      activeConversationDraftId: "draft-discard-1",
      workingDirectory: "/repo/discard-draft",
      attachments: [
        { id: "draft-ready-att", name: "orphan.txt", type: "text/plain", size: 5, status: "ready", artifactId: "art-draft-orphan", conversationId: "owner-discard-1" },
      ],
      conversationDrafts: {
        "draft-discard-1": { id: "draft-discard-1", conversationId: "owner-discard-1", workspaceRoot: "/repo/discard-draft" } as never,
      },
    });
    discardConversationDraftsForOwner("owner-discard-1");
    await waitFor(() => expect(mocks.deleteUploadedAttachment).toHaveBeenCalledWith(
      "session-1",
      "owner-discard-1",
      "art-draft-orphan",
      { workspaceRoot: "/repo/discard-draft" },
    ));
  });
});
