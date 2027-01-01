/* @vitest-environment jsdom */
import { File as NativeFile } from "node:buffer";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { collectComposerDrafts, emptyComposerDraft, flushComposerDrafts, loadComposerDrafts,
  persistComposerDrafts, resetComposerDraftStorageForTests } from "../stores/composer-drafts";
import { createMiniQuickChatOwner, quickChatThreadTarget } from "./mini-quick-chat-owner";
import type { AppshotContext, AppshotShortcut, AppshotsComposerApi, MiniCodeDesktop } from "./runtime";
import type { SendChatMessageOptions } from "../chat/send-chat-message";
import type { ConversationDraftContext } from "../stores/types";
import type { UploadResponse } from "../protocol/api";

const mocks = vi.hoisted(() => ({ upload: vi.fn(), send: vi.fn(), materialize: vi.fn(), toast: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "mini-session" }), useWebSocketConnection() {} }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), uploadAttachment: mocks.upload }));
vi.mock("../chat/send-chat-message", async load => ({ ...await load<typeof import("../chat/send-chat-message")>(), sendChatMessage: mocks.send }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast, ToastContainer: () => null }));
const pending = <T,>() => {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const image = (name = "Browser"): AppshotContext => ({
  processId: 101, windowNumber: 22, appName: name, bundleIdentifier: "fixture.browser", windowTitle: "Original window",
  axTree: "Actual <accessible> text", imageName: "capture.png", imageDataUrl: "data:image/png;base64,AH//",
});
const shortcut = (conversationId: string | null = null): AppshotShortcut => ({
  destination: "current", target: image(), threadTarget: conversationId ? { hostId: "local", conversationId } : null,
});
const rootContext = (): ConversationDraftContext => ({
  id: "mini-input", workspaceRoot: "", bindWorkspace: false, appMode: "cowork", permissionMode: "confirm",
  permissionEdited: false, modelSelection: { mode: "default" }, selectionLoading: false, selectionError: null,
});
const owners: ReturnType<typeof createMiniQuickChatOwner>[] = [];
function fixture() {
  const api: AppshotsComposerApi = {
    get: vi.fn(async () => ({ supported: true, quickChatEnabled: true, hasAcceptedIntro: true,
      configuredHotkey: "DoubleCommand", isActive: true, error: "" })),
    publishRoute: vi.fn(async () => {}), frontmostWindow: vi.fn(async () => image()), capture: vi.fn(),
    cancelCapture: vi.fn(async () => {}), onStateChanged: () => () => {}, onShortcut: () => () => {}, onCaptureEvent: () => () => {},
  };
  const owner = createMiniQuickChatOwner(api); owner.start(); owners.push(owner);
  return { api, owner };
}
beforeEach(async () => {
  await waitComposerDraftRecovery();
  vi.stubGlobal("File", NativeFile);
  vi.stubGlobal("createImageBitmap", undefined);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => `blob:mini-${crypto.randomUUID()}`);
    static revokeObjectURL = vi.fn();
  });
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "mini-quick-chat", windowKind: "mini-quick-chat",
    desktop: { preferences: { get: async () => ({ defaultPermissionMode: "confirm", defaultTaskDirectory: "" }),
      onChanged: () => () => {} } } as unknown as MiniCodeDesktop };
  mocks.upload.mockReset().mockImplementation(async (_session, conversationId, file: File) => ({
    conversation_id: conversationId, artifact_id: `artifact-${file.name}`, file_name: file.name, doc_id: "",
    attachment: { id: `payload-${file.name}`, kind: file.type.startsWith("image/") ? "image" : "document",
      file_name: file.name, media_type: file.type, artifact_id: `artifact-${file.name}`, size_bytes: file.size },
  }));
  mocks.send.mockReset().mockImplementation(async (options: SendChatMessageOptions) => {
    options.onSubmitted?.(); options.onModelAccepted?.(); return true;
  });
  mocks.materialize.mockReset().mockImplementation(async (id: string) => {
    expect(id).not.toBe("mini-input");
    const state = useAppStore.getState(), context = state.conversationDrafts[id];
    const conversationId = context.conversationId ?? `task-${id}`;
    useAppStore.setState(current => ({
      conversationDrafts: { ...current.conversationDrafts, [id]: { ...context, conversationId, adopted: true } },
      conversations: [...current.conversations.filter(item => item.id !== conversationId),
        { id: conversationId, title: "Actual created task", workspaceRoot: "", executionCwd: "/mini-task" }],
    }));
    return conversationId;
  });
  mocks.toast.mockReset();
  useAppStore.setState({
    ...emptyComposerDraft(), composerDraftsReady: true, isConnected: true, currentModel: "fixture",
    conversationId: null, activeConversationDraftId: "mini-input", workingDirectory: "", appMode: "cowork",
    conversationDrafts: { "mini-input": rootContext() }, workspaceComposerDrafts: {}, homeConversationDraftIds: {},
    conversationWorkbenchStates: {}, retainedComposerInputs: {}, sideChats: {}, messages: [], conversationMessages: {},
    conversations: [
      { id: "existing-a", title: "A", workspaceRoot: "/a" }, { id: "existing-b", title: "B", workspaceRoot: "/b" },
    ],
    materializeConversationDraft: mocks.materialize,
  });
});
afterEach(async () => {
  for (const owner of owners.splice(0)) owner.stop();
  await flushComposerDrafts();
  await resetComposerDraftStorageForTests();
  delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("requires the produced QuickChat gate and accepted intro; it never uses pet/popout visibility or an intro mutation", async () => {
  const f = fixture();
  vi.mocked(f.api.get).mockResolvedValue({ supported: true, quickChatEnabled: false, hasAcceptedIntro: true,
    configuredHotkey: "DoubleCommand", isActive: true, error: "" });
  expect(await f.owner.attachShortcut(shortcut())).toBe(false);
  vi.mocked(f.api.get).mockResolvedValue({ supported: true, quickChatEnabled: true, hasAcceptedIntro: false,
    configuredHotkey: "DoubleCommand", isActive: true, error: "" });
  expect(await f.owner.attachShortcut(shortcut())).toBe(false);
  expect(f.api.capture).not.toHaveBeenCalled(); expect(useAppStore.getState().attachments).toEqual([]);
});
it("uses the first actual Appshot context, even when capture completion order differs from request order", async () => {
  const f = fixture(), first = pending<AppshotContext>(), second = pending<AppshotContext>();
  vi.mocked(f.api.capture).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const a = f.owner.attachShortcut(shortcut("existing-a")); await waitFor(() => expect(f.api.capture).toHaveBeenCalledTimes(1));
  const b = f.owner.attachShortcut(shortcut("existing-b")); await waitFor(() => expect(f.api.capture).toHaveBeenCalledTimes(2));
  const ids = useAppStore.getState().attachments.map(item => item.id);
  second.resolve(image("Second completed first")); expect(await b).toBe(true);
  expect(quickChatThreadTarget(useAppStore.getState().attachments)).toEqual({ hostId: "local", conversationId: "existing-b" });
  first.resolve(image("First completed second")); expect(await a).toBe(true);
  expect(mocks.upload.mock.calls.map(call => call[1])).toEqual(["existing-b", "existing-b"]);
  f.owner.removeAttachment(ids[1]);
  expect(useAppStore.getState().attachments[0].id).toBe(ids[0]);
  expect(quickChatThreadTarget(useAppStore.getState().attachments)).toEqual({ hostId: "local", conversationId: "existing-b" });
  expect(useAppStore.getState().activeConversationDraftId).toBe("mini-input");
});
it.each(["existing-a", null])("removing the last actual Appshot discards its pending capture generation (%s)", async target => {
  const f = fixture(); vi.mocked(f.api.capture).mockResolvedValueOnce(image());
  expect(await f.owner.attachShortcut(shortcut(target))).toBe(true);
  const first = useAppStore.getState().attachments[0], capture = pending<AppshotContext>();
  vi.mocked(f.api.capture).mockReturnValue(capture.promise);
  const attaching = f.owner.attachShortcut(shortcut("existing-b"));
  await waitFor(() => expect(f.api.capture).toHaveBeenCalledTimes(2));
  const second = useAppStore.getState().attachments[1];
  expect(second.miniQuickChat).toMatchObject({ targetLatched: true, threadTarget: first.miniQuickChat!.threadTarget });
  useAppStore.getState().setDraft("Send after explicit removal"); expect(f.owner.requestSubmit()).toBe(true);
  f.owner.removeAttachment(first.id);
  expect(useAppStore.getState().attachments).toEqual([]);
  expect(f.api.cancelCapture).toHaveBeenCalledWith(second.id);
  capture.resolve(image("Discarded capture")); expect(await attaching).toBe(false);
  await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.send.mock.calls[0][0]).toMatchObject({ displayContent: "Send after explicit removal", attachments: [] });
  expect(mocks.send.mock.calls[0][0].conversationId).not.toBe("existing-b");
  expect(useAppStore.getState().attachments).toEqual([]);
});
it("ordinary files keep the real target when the last Appshot is removed, including another pending capture and cold recovery", async () => {
  const f = fixture(); vi.mocked(f.api.capture).mockResolvedValueOnce(image());
  expect(await f.owner.attachShortcut(shortcut("existing-a"))).toBe(true);
  const first = useAppStore.getState().attachments[0];
  f.owner.addFiles([new File(["kept"], "kept.txt", { type: "text/plain" })]);
  await waitFor(() => expect(useAppStore.getState().attachments[1].status).toBe("ready"));
  const capture = pending<AppshotContext>(); vi.mocked(f.api.capture).mockReturnValue(capture.promise);
  const attaching = f.owner.attachShortcut(shortcut("existing-b"));
  await waitFor(() => expect(f.api.capture).toHaveBeenCalledTimes(2));
  f.owner.removeAttachment(first.id);
  expect(quickChatThreadTarget(useAppStore.getState().attachments)).toEqual({ hostId: "local", conversationId: "existing-a" });
  persistComposerDrafts(collectComposerDrafts(useAppStore.getState(), 31)); await flushComposerDrafts();
  await resetComposerDraftStorageForTests(true);
  const cold = (await loadComposerDrafts()).find(record => record.owner.id === "mini-input")!.draft;
  expect(cold.attachments[0].name).toBe("kept.txt");
  expect(quickChatThreadTarget(cold.attachments)).toEqual({ hostId: "local", conversationId: "existing-a" });
  capture.resolve(image("Second context")); expect(await attaching).toBe(true);
  expect(mocks.upload.mock.calls.at(-1)![1]).toBe("existing-a");
  expect(f.api.cancelCapture).not.toHaveBeenCalled();
});
it("queues the first raw prompt through real pending capture/upload operations and preserves later typed text", async () => {
  const f = fixture(), capture = pending<AppshotContext>();
  vi.mocked(f.api.capture).mockReturnValue(capture.promise);
  useAppStore.getState().setDraft("Original queued prompt");
  const attached = f.owner.attachShortcut(shortcut()); await waitFor(() => expect(f.api.capture).toHaveBeenCalledOnce());
  expect(f.owner.requestSubmit()).toBe(true); expect(f.owner.getSnapshot().queued).toBe(true);
  useAppStore.getState().setDraft("Newer authored text");
  expect(f.owner.requestSubmit()).toBe(true); expect(mocks.send).not.toHaveBeenCalled();
  capture.resolve(image()); expect(await attached).toBe(true);
  await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.send.mock.calls[0][0]).toMatchObject({ displayContent: "Original queued prompt" });
  expect(mocks.send.mock.calls[0][0].backendContent).toContain('image="capture.png"');
  expect(mocks.send.mock.calls[0][0].backendContent).toContain("Actual &lt;accessible&gt; text");
  expect(useAppStore.getState().draft).toBe("Newer authored text");
  expect(useAppStore.getState().attachments).toEqual([]);
});
it("a failed capture cancels queued submission and retains its actual error and remaining capture evidence", async () => {
  const f = fixture(), first = pending<AppshotContext>(), second = pending<AppshotContext>();
  vi.mocked(f.api.capture).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  useAppStore.getState().setDraft("Keep queued original");
  const a = f.owner.attachShortcut(shortcut()); const b = f.owner.attachShortcut(shortcut());
  await waitFor(() => expect(f.api.capture).toHaveBeenCalledTimes(2));
  expect(f.owner.requestSubmit()).toBe(true);
  first.reject(new Error("Actual capture permission denied")); expect(await a).toBe(false);
  second.resolve(image()); expect(await b).toBe(true);
  expect(f.owner.getSnapshot().queued).toBe(false); expect(mocks.send).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep queued original");
  expect(useAppStore.getState().attachments[0]).toMatchObject({ status: "error", error: "Actual capture permission denied" });
  expect(useAppStore.getState().attachments[1]).toMatchObject({ status: "ready", appshotContext: { axTree: image().axTree } });
});
it("explicit removal permits the queued prompt without that capture and prevents a late native result from resurrecting it", async () => {
  const f = fixture(), capture = pending<AppshotContext>();
  vi.mocked(f.api.capture).mockReturnValue(capture.promise);
  useAppStore.getState().setDraft("Send without removed capture");
  const attached = f.owner.attachShortcut(shortcut()); await waitFor(() => expect(f.api.capture).toHaveBeenCalledOnce());
  const id = useAppStore.getState().attachments[0].id;
  expect(f.owner.requestSubmit()).toBe(true); f.owner.removeAttachment(id);
  await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(f.api.cancelCapture).toHaveBeenCalledWith(id);
  expect(mocks.send.mock.calls[0][0].attachments).toEqual([]);
  capture.resolve(image()); expect(await attached).toBe(false);
  expect(useAppStore.getState().attachments).toEqual([]); expect(mocks.upload).not.toHaveBeenCalled();
});
it("file uploads use an independent real task target while the same Mini input scope survives subsequent new tasks", async () => {
  const f = fixture();
  useAppStore.getState().setDraft("First task");
  f.owner.addFiles([new File(["original bytes"], "kept.txt", { type: "text/plain" })]);
  await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("ready"));
  const firstTarget = useAppStore.getState().attachments[0].conversationId;
  expect(useAppStore.getState().activeConversationDraftId).toBe("mini-input");
  expect(await f.owner.requestSubmit()).toBe(true);
  expect(mocks.send.mock.calls[0][0].conversationId).toBe(firstTarget);
  expect(useAppStore.getState().conversationDrafts["mini-input"].quickChatDestinationDraftId).toBeUndefined();
  useAppStore.getState().setDraft("Second task"); expect(await f.owner.requestSubmit()).toBe(true);
  expect(mocks.send.mock.calls[1][0].conversationId).not.toBe(firstTarget);
  expect(useAppStore.getState().activeConversationDraftId).toBe("mini-input");
});
it("file failure cancels a pending send and preserves the original local bytes", async () => {
  const f = fixture(), upload = pending<never>();
  mocks.upload.mockReturnValue(upload.promise);
  useAppStore.getState().setDraft("Keep original file prompt");
  f.owner.addFiles([new File([new Uint8Array([0, 127, 255])], "kept.bin")]);
  await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce()); expect(f.owner.requestSubmit()).toBe(true);
  upload.reject(new Error("Actual file upload failed"));
  await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("error"));
  expect(f.owner.getSnapshot().queued).toBe(false); expect(mocks.send).not.toHaveBeenCalled();
  expect(new Uint8Array(await useAppStore.getState().attachments[0].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 127, 255]));
  expect(useAppStore.getState().draft).toBe("Keep original file prompt");
});
it("a first existing-thread Appshot transfers previously uploaded files to that thread before dispatch", async () => {
  const f = fixture(); useAppStore.getState().setDraft("Send to existing");
  f.owner.addFiles([new File(["kept"], "kept.txt", { type: "text/plain" })]);
  await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("ready"));
  const earlierTarget = mocks.upload.mock.calls[0][1];
  vi.mocked(f.api.capture).mockResolvedValue(image());
  expect(await f.owner.attachShortcut(shortcut("existing-a"))).toBe(true);
  expect(await f.owner.requestSubmit()).toBe(true);
  expect(earlierTarget).not.toBe("existing-a");
  expect(mocks.upload.mock.calls.at(-1)![1]).toBe("existing-a");
  expect(mocks.upload.mock.calls.at(-1)![2].name).toBe("kept.txt");
  expect(mocks.send.mock.calls[0][0].conversationId).toBe("existing-a");
});
it("explicit file removal during owner transfer permits dispatch and ignores the late upload receipt", async () => {
  const f = fixture(); useAppStore.getState().setDraft("Send only the kept Appshot");
  f.owner.addFiles([new File(["kept bytes"], "kept.txt", { type: "text/plain" })]);
  await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("ready"));
  const file = useAppStore.getState().attachments[0];
  const original = await mocks.upload.mock.results[0].value as UploadResponse;
  vi.mocked(f.api.capture).mockResolvedValue(image());
  expect(await f.owner.attachShortcut(shortcut("existing-a"))).toBe(true);
  const transfer = pending<UploadResponse>(); mocks.upload.mockReturnValue(transfer.promise);
  const sending = f.owner.requestSubmit(); await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(3));
  f.owner.removeAttachment(file.id); transfer.resolve({ ...original, conversation_id: "existing-a" });
  expect(await sending).toBe(true);
  expect(mocks.send.mock.calls[0][0]).toMatchObject({ conversationId: "existing-a", displayContent: "Send only the kept Appshot" });
  expect(mocks.send.mock.calls[0][0].attachments).toHaveLength(1);
  expect(mocks.send.mock.calls[0][0].attachments[0].file_name).toBe("capture.png");
  expect(useAppStore.getState().attachments).toEqual([]);
  expect(Object.values(useAppStore.getState().workspaceComposerDrafts).flatMap(body => body.attachments)).toEqual([]);
});
it("an actual owner-transfer failure stops dispatch and keeps the file bytes and prompt available", async () => {
  const f = fixture(); useAppStore.getState().setDraft("Keep failed transfer input");
  f.owner.addFiles([new File(["kept bytes"], "kept.txt", { type: "text/plain" })]);
  await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("ready"));
  vi.mocked(f.api.capture).mockResolvedValue(image()); expect(await f.owner.attachShortcut(shortcut("existing-a"))).toBe(true);
  const transfer = pending<UploadResponse>(); mocks.upload.mockReturnValue(transfer.promise);
  const sending = f.owner.requestSubmit(); await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(3));
  transfer.reject(new Error("Actual transfer rejected")); expect(await sending).toBe(false);
  expect(mocks.send).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep failed transfer input");
  expect(useAppStore.getState().attachments[0]).toMatchObject({ status: "error", error: "Actual transfer rejected" });
  expect(await useAppStore.getState().attachments[0].localFile!.text()).toBe("kept bytes");
});
it("an unavailable target host is rejected without rebinding or fabricating local upload success", async () => {
  const f = fixture(), request = { ...shortcut("existing-a"), threadTarget: { hostId: "other-host", conversationId: "existing-a" } };
  expect(await f.owner.attachShortcut(request)).toBe(false);
  expect(f.api.capture).not.toHaveBeenCalled(); expect(mocks.materialize).not.toHaveBeenCalled();
  expect(f.owner.getSnapshot().error).toContain("not connected");
});
it("cancelled admission restores untouched input and exact Appshot identity in the original Mini scope", async () => {
  const f = fixture(); useAppStore.getState().setDraft("Original cancelled prompt");
  vi.mocked(f.api.capture).mockResolvedValue(image()); expect(await f.owner.attachShortcut(shortcut())).toBe(true);
  const original = useAppStore.getState().attachments[0], result = pending<boolean>();
  mocks.send.mockImplementation((options: SendChatMessageOptions) => { options.onSubmitted?.(); return result.promise; });
  const sending = f.owner.requestSubmit(); await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(useAppStore.getState().draft).toBe(""); expect(useAppStore.getState().attachments).toEqual([]);
  mocks.send.mock.calls[0][0].onRejected("Actual user cancellation"); result.resolve(false);
  expect(await sending).toBe(false);
  expect(useAppStore.getState().draft).toBe("Original cancelled prompt");
  expect(useAppStore.getState().attachments[0]).toMatchObject({ id: original.id, captureId: original.captureId, miniQuickChat: original.miniQuickChat });
  expect(new Uint8Array(await useAppStore.getState().attachments[0].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 127, 255]));
});
it("actual admission failure preserves later authored text while keeping the original failed input and bytes durably recoverable", async () => {
  const f = fixture(); useAppStore.getState().setDraft("Original failed prompt");
  vi.mocked(f.api.capture).mockResolvedValue(image()); expect(await f.owner.attachShortcut(shortcut("existing-a"))).toBe(true);
  const original = useAppStore.getState().attachments[0], result = pending<boolean>();
  mocks.send.mockImplementation((options: SendChatMessageOptions) => { options.onSubmitted?.(); return result.promise; });
  const sending = f.owner.requestSubmit(); await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  useAppStore.getState().setDraft("Newer input stays here");
  const options = mocks.send.mock.calls[0][0] as SendChatMessageOptions;
  options.onRejected!("Actual admission rejected"); result.resolve(false); expect(await sending).toBe(false);
  expect(useAppStore.getState().draft).toBe("Newer input stays here");
  const retained = useAppStore.getState().retainedComposerInputs[options.userMessageId!];
  expect(retained).toMatchObject({ owner: { kind: "conversation", id: "existing-a" },
    message: { failureMessage: "Actual admission rejected" }, draft: { draft: "Original failed prompt" } });
  expect(retained.draft.attachments[0].id).toBe(original.id);
  persistComposerDrafts(collectComposerDrafts(useAppStore.getState(), 20)); await flushComposerDrafts();
  await resetComposerDraftStorageForTests(true);
  const cold = await loadComposerDrafts(), recovered = cold.find(record => record.retainedInput?.message.id === options.userMessageId)!;
  expect(recovered.draft.draft).toBe("Original failed prompt");
  expect(new Uint8Array(await recovered.draft.attachments[0].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 127, 255]));
  expect(cold.find(record => record.owner.id === "mini-input")!.draft.draft).toBe("Newer input stays here");
});
it("an unknown receipt retains the original as unconfirmed instead of claiming rejection or restoring it as a duplicate", async () => {
  const f = fixture(); useAppStore.getState().setDraft("Unconfirmed original");
  mocks.send.mockImplementation(async (options: SendChatMessageOptions) => { options.onSubmitted?.(); return false; });
  expect(await f.owner.requestSubmit()).toBe(false);
  const options = mocks.send.mock.calls[0][0] as SendChatMessageOptions;
  expect(useAppStore.getState().retainedComposerInputs[options.userMessageId!]).toMatchObject({ unconfirmed: true,
    message: { deliveryStatus: "sending" }, draft: { draft: "Unconfirmed original" } });
  expect(f.owner.getSnapshot().error).toBe(""); expect(useAppStore.getState().draft).toBe("");
});
it.each(["existing-a", null])("cold reopen retains the latched Appshot target and interruption evidence (%s)", async target => {
  const f = fixture(); useAppStore.getState().setDraft("Cold reopen input");
  vi.mocked(f.api.capture).mockResolvedValueOnce(image()); expect(await f.owner.attachShortcut(shortcut(target))).toBe(true);
  const capture = pending<AppshotContext>(); vi.mocked(f.api.capture).mockReturnValue(capture.promise);
  const attaching = f.owner.attachShortcut(shortcut("existing-b")); await waitFor(() => expect(f.api.capture).toHaveBeenCalledTimes(2));
  persistComposerDrafts(collectComposerDrafts(useAppStore.getState(), 30)); await flushComposerDrafts();
  await resetComposerDraftStorageForTests(true);
  const cold = (await loadComposerDrafts()).find(record => record.owner.id === "mini-input")!.draft;
  expect(cold.draft).toBe("Cold reopen input"); expect(cold.attachments[0].status).toBe("ready");
  expect(cold.attachments[1]).toMatchObject({ status: "error", error: "应用快照已中断，请重新截取。" });
  expect(quickChatThreadTarget(cold.attachments)).toEqual(shortcut(target).threadTarget);
  expect(cold.attachments[1].miniQuickChat).toMatchObject({ targetLatched: true, threadTarget: shortcut(target).threadTarget });
  f.owner.removeAttachment(useAppStore.getState().attachments[1].id); capture.resolve(image()); expect(await attaching).toBe(false);
});

it("W11DESK-11 & SKL-03: MiniQuickChat consumes miniQuickChat.onOverlayAction for focus and continue-in-main actions", async () => {
  const { render } = await import("@testing-library/react");
  const { MiniQuickChat } = await import("./MiniQuickChat");
  let emitOverlay: ((event: { action: string; conversationId?: string; prompt?: string }) => void) | null = null;
  const hide = vi.fn(async () => {});
  const switchSpy = vi.fn();
  useAppStore.setState({ requestConversationSwitch: switchSpy, draft: "" });
  const focusSpy = vi.fn();
  window.addEventListener("composer:focus", focusSpy);
  const f = fixture();
  try {
    const view = render(
      <MiniQuickChat
        api={{
          platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
          preferences: { get: vi.fn(async () => ({}) as never), onChanged: () => () => {} },
          windowControls: { captureUnloadIntent: () => ({ id: "1", action: "close", ignoreCache: false }), resumeUnload: async () => true },
          appshots: f.api,
          miniQuickChat: {
            hide,
            resize: vi.fn(async () => {}),
            onFocus: () => () => {},
            onVisibilityChanged: () => () => {},
            onOverlayAction: (cb) => { emitOverlay = cb; return () => { emitOverlay = null; }; },
          },
        }}
      />,
    );
    expect(emitOverlay).toBeTypeOf("function");
    emitOverlay!({ action: "focus-quick-chat" });
    expect(focusSpy).toHaveBeenCalledTimes(1);

    emitOverlay!({ action: "continue-in-main", conversationId: "thread-mini-42", prompt: "Follow up from mini" });
    expect(useAppStore.getState().draft).toBe("Follow up from mini");
    expect(switchSpy).toHaveBeenCalledWith("thread-mini-42");
    expect(hide).toHaveBeenCalledOnce();
    view.unmount();
  } finally {
    window.removeEventListener("composer:focus", focusSpy);
  }
});

it("restores the same unsent input when Mini is refocused from history, collapse or corner mode", async () => {
  const { act, fireEvent, render, screen } = await import("@testing-library/react");
  const { MiniQuickChat } = await import("./MiniQuickChat");
  const f = fixture();
  window.__MINICODE_RUNTIME__!.desktop!.appshots = f.api;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ requirements: { allow_appshots: true } })));
  const hide = vi.fn(async () => {});
  let focus!: () => void;
  let visible!: (shown: boolean) => void;
  let overlay!: (event: { action: string }) => void;
  const view = render(<MiniQuickChat api={{
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    preferences: { get: vi.fn(async () => ({}) as never), onChanged: () => () => {} },
    windowControls: { captureUnloadIntent: () => ({ id: "1", action: "close", ignoreCache: false }), resumeUnload: async () => true },
    appshots: f.api,
    miniQuickChat: {
      hide, resize: vi.fn(async () => {}),
      onFocus: cb => { focus = cb; return () => {}; },
      onVisibilityChanged: cb => { visible = cb; return () => {}; },
      onOverlayAction: cb => { overlay = cb; return () => {}; },
    },
  }} />);
  try {
    const draft = "Hold for next time";
    const editor = () => screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    const checkDraft = () => {
      expect(document.activeElement).toBe(editor());
      expect(editor().value).toBe(draft);
      expect(useAppStore.getState().activeConversationDraftId).toBe("mini-input");
    };
    const option = (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "聊天选项" }));
      fireEvent.click(screen.getByRole("menuitem", { name }));
    };
    fireEvent.change(editor(), { target: { value: draft } });
    fireEvent.click(screen.getByRole("button", { name: "查看聊天历史记录，当前聊天：新聊天" }));
    expect(screen.getByRole("region", { name: "历史记录" })).toBeTruthy();
    act(() => focus());
    checkDraft();
    option("折叠聊天");
    expect(screen.queryByRole("textbox")).toBeNull();
    act(() => overlay({ action: "focus-quick-chat" }));
    checkDraft();
    option("将聊天最小化到角落");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(hide).toHaveBeenCalledOnce();
    act(() => visible(false));
    expect(screen.queryByRole("textbox")).toBeNull();
    act(() => visible(true));
    checkDraft();
    expect(mocks.send).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

it("F158: MiniQuickChat exposes history, new chat, status, response preview, options and minimize-to-corner", async () => {
  const { act, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
  const { MiniQuickChat } = await import("./MiniQuickChat");
  const hide = vi.fn(async () => {});
  const switchSpy = vi.fn();
  const markRead = vi.fn(async () => true);
  const openInMain = vi.fn(async () => true).mockResolvedValueOnce(false);
  const miniQuickChat = {
    hide, markRead, openInMain: openInMain as typeof openInMain | undefined,
    resize: vi.fn(async () => {}),
    onFocus: () => () => {},
    onVisibilityChanged: () => () => {},
    onOverlayAction: () => () => {},
  };
  const f = fixture();
  window.__MINICODE_RUNTIME__!.desktop!.appshots = f.api;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ requirements: { allow_appshots: true } })));
  useAppStore.setState({
    draft: "Draft text",
    conversations: [
      { id: "existing-a", title: "Task A", workspaceRoot: "/a" },
      { id: "existing-b", title: "Task B", workspaceRoot: "/b" },
    ],
    conversationMessages: {
      "existing-a": [{ id: "a1", role: "assistant", content: "Completed mini response", timestamp: 1, artifacts: [] } as never],
    },
    conversationStreaming: {},
    requestConversationSwitch: switchSpy,
  });
  const view = render(
    <MiniQuickChat
      api={{
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        preferences: { get: vi.fn(async () => ({}) as never), onChanged: () => () => {} },
        windowControls: { captureUnloadIntent: () => ({ id: "1", action: "close", ignoreCache: false }), resumeUnload: async () => true },
        appshots: f.api,
        miniQuickChat,
      }}
    />,
  );
  try {
    fireEvent.click(screen.getByRole("button", { name: "查看聊天历史记录，当前聊天：新聊天" }));
    expect(screen.getByRole("region", { name: "历史记录" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Task A" }));
    expect(screen.getByRole("button", { name: "查看聊天历史记录，当前聊天：Task A" })).toBeTruthy();

    expect(await screen.findByTestId("mini-quick-chat-response")).toBeTruthy();
    expect(screen.getByText("Completed mini response")).toBeTruthy();
    const send = view.container.querySelector<HTMLButtonElement>(".mini-quick-chat-send")!;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ conversationId: "existing-a", displayContent: "Draft text" });
    expect(mocks.materialize).not.toHaveBeenCalled();
    expect(screen.getByTestId("mini-quick-chat-status").textContent).toBe("回复已就绪");

    act(() => useAppStore.setState({ conversationStreaming: { "existing-a": true } }));
    await waitFor(() => expect(screen.getByTestId("mini-quick-chat-status").textContent).toBe("处理中…"));
    expect(screen.queryByTestId("mini-quick-chat-response")).toBeNull();
    act(() => useAppStore.setState({ conversationStreaming: {} }));
    await waitFor(() => expect(screen.getByTestId("mini-quick-chat-response")).toBeTruthy());

    markRead.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "关闭并标记为已读" }));
    expect(await screen.findByTestId("mini-quick-chat-response")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭并标记为已读" }));
    expect(screen.queryByTestId("mini-quick-chat-response")).toBeNull();
    expect(markRead).toHaveBeenCalledWith("existing-a");
    fireEvent.click(screen.getByRole("button", { name: "查看聊天历史记录，当前聊天：Task A" }));
    fireEvent.click(screen.getByRole("button", { name: "Task A" }));
    expect(screen.queryByTestId("mini-quick-chat-response")).toBeNull();
    act(() => useAppStore.setState({ conversationMessages: {
      "existing-a": [{ id: "a2", role: "assistant", content: "New completion", timestamp: 2, artifacts: [] } as never],
    } }));
    expect(await screen.findByText("New completion")).toBeTruthy();

    const dock = () => {
      fireEvent.click(screen.getByRole("button", { name: "聊天选项" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "在右侧面板中打开聊天" }));
    };
    dock();
    await act(async () => {});
    expect(openInMain).toHaveBeenCalledWith({ conversationId: "existing-a", target: "right-panel" });
    expect(hide).not.toHaveBeenCalled();
    expect(screen.getByText("New completion")).toBeTruthy();
    dock();
    await act(async () => {});
    expect(hide).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("mini-quick-chat-response")).toBeNull();
    expect(markRead).toHaveBeenCalledTimes(3);
    expect(switchSpy).not.toHaveBeenCalled();
    // A renderer talking to an older preload still uses the full-view fallback.
    miniQuickChat.openInMain = undefined;
    hide.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "聊天选项" }));
    expect(screen.getByRole("menuitem", { name: "在右侧面板中打开聊天" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "在完整视图中打开" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "将聊天最小化到角落" }));
    expect(await screen.findByRole("button", { name: "恢复浮动聊天：Task A" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "恢复浮动聊天：Task A" }));
    fireEvent.click(screen.getByRole("button", { name: "聊天选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在完整视图中打开" }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledWith("existing-a"));
    expect(hide).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "新聊天" }));
    expect(useAppStore.getState().draft).toBe("");
    expect(screen.getByRole("button", { name: "查看聊天历史记录，当前聊天：新聊天" })).toBeTruthy();
  } finally {
    view.unmount();
  }
});

it("keeps explicit history selection across sends, cancels stale queued sends and clears it for new chat", async () => {
  const { owner } = fixture();
  owner.selectConversation("existing-a");
  for (const message of ["one", "two"]) {
    useAppStore.getState().setDraft(message);
    expect(await owner.requestSubmit()).toBe(true);
    expect(mocks.send.mock.calls.at(-1)![0].conversationId).toBe("existing-a");
  }
  owner.selectConversation("existing-b");
  useAppStore.getState().setDraft("upload");
  owner.addFiles([new File(["data"], "test.txt", { type: "text/plain" })]);
  expect(await owner.requestSubmit()).toBe(true);
  owner.selectConversation(null);
  await waitFor(() => expect(useAppStore.getState().attachments[0].status).toBe("ready"));
  expect(owner.getSnapshot().queued).toBe(false);
  expect(mocks.send).toHaveBeenCalledTimes(2);
  owner.removeAttachment(useAppStore.getState().attachments[0].id);
  useAppStore.getState().setDraft("fresh");
  expect(await owner.requestSubmit()).toBe(true);
  expect(mocks.materialize).toHaveBeenCalledOnce();
  expect(mocks.send.mock.calls[2][0].conversationId).toMatch(/^task-/);
});
