/* @vitest-environment jsdom */
import { File as NativeFile } from "node:buffer";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { registerWebSocketSender, resolveClientCommandResult, resetPendingCommandResultsForTests } from "../protocol/ws-outbox";
import type { ClientCommand, CommandResultEvent } from "../protocol/events";
import type { ChatMessage } from "../stores/types";
import { applyUserMessageQueueUpdate } from "../chat/session-events";
import { sendChatMessage } from "../chat/send-chat-message";
import { handleCommandCatalogEvent } from "../chat/command-catalog-events";
import { beginQueuedMessageEdit, cancelQueuedMessageEdit, deleteQueuedMessage, installQueuedEditRecovery } from "./queued-message-edit";
import { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } from "./queued-message-undo";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { ComposerTextarea } from "./ComposerTextarea";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { CommandPalette } from "../overlays/CommandPalette";
import { QueuedMessageList } from "./QueuedMessageList";
import { collectComposerDrafts, emptyComposerDraft, flushComposerDrafts, loadComposerDrafts, persistComposerDrafts } from "../stores/composer-drafts";
import { clearDiffCommentScope, getDiffCommentScope, readDiffCommentState, setDiffComments } from "../lib/diff-comment-storage";
import { completeRetainedInputEdit, retainFailedComposerInput, restoreRetainedComposerInput } from "./retained-composer-inputs";
import { buildContextNativeAttachments, buildContextPayload } from "./context-payload";
import { saveLocalUserMessageFormat } from "../chat/local-user-message-formats";
import { richComposerSchema } from "./rich-composer-document";
import { Composer } from "./Composer";
import * as websocket from "../hooks/useWebSocket";

const wire = vi.hoisted(() => ({ commands: [] as ClientCommand[], toast: vi.fn(),
  onQueueAdd: null as ((command: ClientCommand) => void) | null }));
vi.hoisted(() => Object.defineProperty(window, "matchMedia", { configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: wire.toast }));
const owner = "queue-edit-owner";
const root = "C:/queue-edit-workspace";
const first: ChatMessage = { id: "queued-user-one", role: "user", content: "queued request", backendContent: "original serialized request",
  timestamp: 1, artifacts: [], queueState: "queued", queueMessageId: "queued-assistant-one", queuePosition: 1,
  quotedMessage: { id: "quoted", role: "assistant", content: "original quote" },
  attachmentRefs: [{ id: "attachment-one", name: "文件.txt", kind: "document", mediaType: "text/plain", artifactId: "original-artifact", sizeBytes: 10 }],
  contextRefs: [{ kind: "skill", name: "original-skill", path: "C:/skills/original/SKILL.md" }],
};
const second: ChatMessage = { id: "queued-user-two", role: "user", content: "second request", timestamp: 2, artifacts: [],
  queueState: "queued", queueMessageId: "queued-assistant-two", queuePosition: 2 };
let queue: ChatMessage[];
let pending: (() => void)[];
let uploadedArtifacts: Set<string>;
let hold = false;

async function storedMessageFormat(id: string): Promise<unknown> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("minicode-local-user-message-formats");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction("formats", "readonly").objectStore("formats").get(["local", id]);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally { database.close(); }
}
const acknowledge = (command: ClientCommand, data: Record<string, unknown>, level = "success",
  message = level === "warning" ? "Queued message is no longer available" : "") => resolveClientCommandResult({
  type: "command.result", command: command.type, client_command_id: command.client_command_id,
  level, message, data: { conversation_id: owner, ...data },
} as CommandResultEvent);

const publish = () => queue.forEach((message, index) => applyUserMessageQueueUpdate({
  type: "user_message.queue.updated", status: "queued", conversation_id: owner,
  message_id: message.queueMessageId!, user_message_id: message.id, position: index + 1,
  input: { content: message.backendContent ?? message.content, display_content: message.content,
    attachments: message.attachmentRefs?.map(ref => ({ id: ref.id, file_name: ref.name, media_type: ref.mediaType,
      kind: ref.kind, artifact_id: ref.artifactId, size_bytes: ref.sizeBytes ?? 0 })),
    context_refs: message.contextRefs, quoted_message: message.quotedMessage },
}));

function stubUploadDeletion() {
  vi.spyOn(websocket, "getWebSocket").mockReturnValue({ sessionId: "queue-attachment-session" } as NonNullable<ReturnType<typeof websocket.getWebSocket>>);
  const deleteUpload = vi.fn((url: URL) => {
    expect(url.searchParams.get("conversation_id")).toBe(owner);
    expect(url.searchParams.get("workspace_root")).toBe(root);
    const artifactId = decodeURIComponent(url.pathname.split("/").at(-1)!);
    return Response.json({ deleted: uploadedArtifacts.delete(artifactId) });
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const url = new URL(String(input));
    if (options?.method === "DELETE" && url.pathname.startsWith("/api/uploads/")) return deleteUpload(url);
    return new Response(null, { status: 404 });
  });
  return deleteUpload;
}

function queueWithUploadedFile(artifactId: string) {
  const message = { ...first, quotedMessage: undefined, contextRefs: [],
    attachmentRefs: [{ ...first.attachmentRefs![0], artifactId }] };
  uploadedArtifacts.add(artifactId);
  queue[0] = message;
  publish();
  return message;
}

async function editFirstQueueRowAndRemoveFile() {
  fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  fireEvent.click(await screen.findByRole("button", { name: "移除 文件.txt" }));
  expect(useAppStore.getState().attachments).toHaveLength(0);
}

beforeEach(async () => {
  await waitComposerDraftRecovery();
  vi.stubGlobal("File", NativeFile);
  wire.commands = []; wire.toast.mockClear(); wire.onQueueAdd = null; hold = false; pending = [];
  resetQueuedMessageHistoryForTests();
  queue = [{ ...first }, { ...second }];
  uploadedArtifacts = new Set([first.attachmentRefs![0].artifactId!]);
  useAppStore.setState({ ...emptyComposerDraft(), conversationId: owner, workingDirectory: root,
    composerPlainTextMode: false,
    conversationWorkbenchStates: {}, workspaceComposerDrafts: {}, retainedComposerInputs: {}, composerDraftsReady: true,
    messages: [{ id: "actual-active-assistant", role: "assistant", content: "working", artifacts: [], timestamp: 0,
      isStreaming: true, turnId: "actual-active-turn" }, ...queue.map(message => ({ ...message }))],
    conversationMessages: {}, pendingConversationSwitchId: null,
    isStreaming: true, isConnected: true, currentModel: "queue-test-model",
    conversations: [{ id: owner, title: "Original", updatedAt: "now", workspaceRoot: root }] });
  useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS }, settingsOpen: false, shortcutsHelpOpen: false,
    commandPaletteOpen: false, quickOpenVisible: false, liveArtifactsOpen: false, agentEditorOpen: false });
  clearDiffCommentScope(getDiffCommentScope(owner, root));
  registerWebSocketSender(command => {
    wire.commands.push(command);
    if (command.type === "user_message.queue.add") wire.onQueueAdd?.(command);
    if (!["user_message.queue.cancel", "user_message.queue.add", "user_message.queue.reorder"].includes(command.type)) return true;
    const execute = () => {
      if (command.type === "user_message.queue.cancel") {
        const removed = queue.find(message => message.queueMessageId === command.message_id);
        if (!removed) { acknowledge(command, { cancelled: false }, "warning"); return; }
        queue = queue.filter(message => message.queueMessageId !== command.message_id);
        if (!("preserve_attachments" in command && command.preserve_attachments === true)) {
          for (const { artifactId } of removed.attachmentRefs ?? []) {
            if (artifactId && !queue.some(message => message.attachmentRefs?.some(ref => ref.artifactId === artifactId))) {
              uploadedArtifacts.delete(artifactId);
            }
          }
        }
        applyUserMessageQueueUpdate({ type: "user_message.queue.updated", status: "cancelled", conversation_id: owner,
          message_id: command.message_id, user_message_id: command.user_message_id });
        acknowledge(command, { cancelled: true });
      } else if (command.type === "user_message.queue.add") {
        if (command.attachments?.some(ref => !uploadedArtifacts.has(String(ref.artifact_id)))) {
          acknowledge(command, { queued: false }, "error");
          return;
        }
        queue.push({ id: command.user_message_id, role: "user", content: command.display_content ?? command.content,
          backendContent: command.content, timestamp: 3, artifacts: [], queueState: "queued", queueMessageId: command.message_id,
          contextRefs: command.context_refs, quotedMessage: command.quoted_message,
          attachmentRefs: command.attachments?.map(ref => ({ id: String(ref.id), name: String(ref.file_name), kind: "document",
            mediaType: String(ref.media_type), artifactId: String(ref.artifact_id), sizeBytes: Number(ref.size_bytes ?? 0) })) });
        publish(); acknowledge(command, { queued: true, message_id: command.message_id, assistant_message_id: command.message_id, user_message_id: command.user_message_id });
      } else if (command.type === "user_message.queue.reorder") {
        expect([...command.message_ids].sort()).toEqual(queue.map(message => message.queueMessageId).sort());
        queue = command.message_ids.map(id => queue.find(message => message.queueMessageId === id)!);
        publish(); acknowledge(command, {});
      }
    };
    if (hold) pending.push(execute); else queueMicrotask(execute);
    return true;
  });
});

afterEach(async () => {
  cleanup(); registerWebSocketSender(null); resetPendingCommandResultsForTests();
  resetQueuedMessageHistoryForTests();
  useAppStore.setState({ queuedEdit: undefined });
  await flushComposerDrafts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("restores an attachment-only queue item when the user removes its file and presses Escape", async () => {
  const attachmentOnly = { ...first, content: "", backendContent: "", contextRefs: [], quotedMessage: undefined };
  queue[0] = attachmentOnly;
  publish();
  useAppStore.setState({ draft: "prior draft" });
  const deleteUpload = stubUploadDeletion();
  render(<Composer />);
  await editFirstQueueRowAndRemoveFile();
  expect(deleteUpload).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  await waitFor(() => expect(useAppStore.getState().draft).toBe("prior draft"));
  expect(queue[0]).toMatchObject({ id: first.id, content: "", attachmentRefs: first.attachmentRefs });
  expect(uploadedArtifacts.has(first.attachmentRefs![0].artifactId!)).toBe(true);
});

it.each(["accepted", "rejected"] as const)("keeps a removed file until replacement is %s", async outcome => {
  const artifactId = `queue-replacement-${outcome}`;
  const original = queueWithUploadedFile(artifactId);
  useAppStore.setState({ draft: "prior draft" });
  const deleteUpload = stubUploadDeletion();
  render(<Composer />);
  await editFirstQueueRowAndRemoveFile();

  hold = true;
  fireEvent.click(screen.getByRole("button", { name: "排队" }));
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(queue.map(message => message.id)).toEqual([second.id]);
  expect(uploadedArtifacts.has(artifactId)).toBe(true);
  expect(deleteUpload).not.toHaveBeenCalled();
  const replacement = wire.commands.find(command => command.type === "user_message.queue.add")!;
  expect(replacement).toMatchObject({ conversation_id: owner, attachments: [], display_content: original.content,
    replaces_message_id: original.queueMessageId });
  hold = false;

  if (outcome === "accepted") {
    await act(async () => pending.shift()!());
    await waitFor(() => expect(useAppStore.getState().draft).toBe("prior draft"));
    expect(queue[0]).toMatchObject({
      id: replacement.user_message_id, content: original.content, attachmentRefs: [],
    });
    expect(useAppStore.getState().queuedEdit).toBeUndefined();
    expect(deleteUpload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pathname: `/api/uploads/${artifactId}` }));
    expect(uploadedArtifacts.has(artifactId)).toBe(false);
    expect(wire.commands.some(command => command.type === "user_message")).toBe(false);
  } else {
    pending.shift();
    await act(async () => acknowledge(replacement, { queued: false }, "error", "Queue storage is unavailable"));
    expect(wire.toast).toHaveBeenCalledWith("Queue storage is unavailable", "error");
    expect(useAppStore.getState().queuedEdit?.completed).toBeUndefined();
    expect(useAppStore.getState().queuedEdit?.original.id).toBe(original.id);
    expect(deleteUpload).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    await waitFor(() => expect(useAppStore.getState().draft).toBe("prior draft"));
    expect(queue[0]).toMatchObject({ id: original.id, queueMessageId: original.queueMessageId, attachmentRefs: original.attachmentRefs });
    expect(uploadedArtifacts.has(artifactId)).toBe(true);
    expect(deleteUpload).not.toHaveBeenCalled();
  }
});

it("keeps a shared upload available to an earlier queued edit nested in the replacement's backup", async () => {
  const artifactId = "queue-nested-shared-upload";
  const original = queueWithUploadedFile(artifactId);
  queue[1] = { ...second, attachmentRefs: original.attachmentRefs };
  publish();
  useAppStore.setState({ draft: "draft before both edits" });
  const deleteUpload = stubUploadDeletion();
  render(<Composer />);
  await editFirstQueueRowAndRemoveFile();
  await editFirstQueueRowAndRemoveFile();
  expect(useAppStore.getState().queuedEdit?.backup).toMatchObject({ attachments: [], queuedEdit: { original: { id: original.id } } });
  expect(queue).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "排队" }));
  await waitFor(() => expect(useAppStore.getState().queuedEdit?.original.id).toBe(original.id));
  expect(queue).toHaveLength(1);
  expect(queue[0]).toMatchObject({ content: second.content, attachmentRefs: [] });
  expect(deleteUpload).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  await waitFor(() => expect(useAppStore.getState().draft).toBe("draft before both edits"));
  expect(queue[0]).toMatchObject({ id: original.id, attachmentRefs: original.attachmentRefs });
  expect(uploadedArtifacts.has(artifactId)).toBe(true);
  expect(deleteUpload).not.toHaveBeenCalled();
});

it.each([false, true])("restores the queued document in current plain=%s mode and restores its previous draft on cancel", async plainTextMode => {
  const message = { ...second, content: "# Restored title\n\n**restored bold** tail" };
  queue[1] = message;
  const backupText = "existing unsaved input";
  useAppStore.setState(state => ({ composerPlainTextMode: plainTextMode, draft: backupText, richDraft: undefined,
    messages: state.messages.map(item => item.id === message.id ? message : item) }));
  await saveLocalUserMessageFormat("local", message.id, plainTextMode ? "markdown" : "plain");
  await beginQueuedMessageEdit(owner, message);
  const restored = useAppStore.getState();
  expect(restored.composerPlainTextMode).toBe(plainTextMode);
  expect(restored.richDraft).toBeDefined();
  expect(restored.richDraft!.plainTextMode).toBe(plainTextMode ? true : undefined);
  const document = richComposerSchema.nodeFromJSON(restored.richDraft!.document);
  expect(document.firstChild!.type.name).toBe(plainTextMode ? "paragraph" : "heading");
  expect(document.textContent).toContain(plainTextMode ? "**restored bold**" : "restored bold");
  expect(restored.queuedEdit?.backup.draft).toBe(backupText);
  expect(queue.some(item => item.id === message.id)).toBe(false);
  expect(await cancelQueuedMessageEdit()).toBe(true);
  expect(useAppStore.getState().draft).toBe(backupText);
  expect(useAppStore.getState().richDraft).toBeUndefined();
  expect(useAppStore.getState().composerPlainTextMode).toBe(plainTextMode);
  expect(queue.find(item => item.id === message.id)?.content).toBe(message.content);
});

it("keeps a recalled queued directory as path context without preparing directory media", async () => {
  const folder = { kind: "folder" as const, name: "assets", path: `${root}/assets/`, workspaceRoot: root };
  const message = { ...first, attachmentRefs: [], contextRefs: [folder] };
  queue[0] = message;
  useAppStore.setState(state => ({ messages: state.messages.map(item => item.id === first.id ? message : item), draft: "newer draft" }));
  await beginQueuedMessageEdit(owner, message);
  const refs = useAppStore.getState().selectedMentions;
  expect(refs).toEqual([folder]);
  expect(await buildContextPayload(refs)).toBe(`Directory reference: ${folder.path}`);
  const fetch = vi.spyOn(globalThis, "fetch");
  expect(await buildContextNativeAttachments(refs, "queue-session", owner, root))
    .toEqual({ attachments: [], attachmentRefs: [], notes: "", conversationId: owner });
  expect(fetch).not.toHaveBeenCalled();
  expect(await cancelQueuedMessageEdit()).toBe(true);
  expect(useAppStore.getState().draft).toBe("newer draft");
  expect(queue[0].contextRefs).toEqual([folder]);
});

it("moves a queued input into the original composer and Escape restores its position and the complete prior draft", async () => {
  const localFile = new File(["unsaved original bytes"], "未发送.txt", { type: "text/plain" });
  const backup = { ...emptyComposerDraft(), draft: "existing unsent draft", attachments: [{ id: "local-file", name: localFile.name,
    type: localFile.type, size: localFile.size, status: "uploading" as const, localFile }],
    selectedMentions: [{ kind: "file" as const, name: "before.ts", path: "before.ts" }] };
  useAppStore.setState(backup);
  const scope = getDiffCommentScope(owner, root);
  setDiffComments(scope, [{ type: "comment", position: { path: "before.ts", side: "right", line: 1 },
    content: [{ content_type: "text", text: "prior unsent comment" }] }]);
  await beginQueuedMessageEdit(owner, first);
  expect(queue.map(message => message.queueMessageId)).toEqual([second.queueMessageId]);
  expect(useAppStore.getState()).toMatchObject({ draft: first.content, queuedEdit: { ownerId: owner },
    attachments: [{ artifactId: "original-artifact", conversationId: owner, status: "ready" }],
    selectedSkills: [{ name: "original-skill" }], quotedMessage: first.quotedMessage });
  const edit = useAppStore.getState().queuedEdit!;
  persistComposerDrafts(collectComposerDrafts(useAppStore.getState(), 100)); await flushComposerDrafts();
  const cold = (await loadComposerDrafts()).find(record => record.owner.id === owner)!.draft.queuedEdit!;
  expect(cold.backup.draft).toBe("existing unsent draft");
  expect(cold.backup.attachments[0].localFile!.name).toBe(localFile.name);
  expect(await cold.backup.attachments[0].localFile!.text()).toBe("unsaved original bytes");
  useAppStore.setState({ draft: "edited body" });
  expect(await cancelQueuedMessageEdit()).toBe(true);
  expect(queue.map(message => message.queueMessageId)).toEqual([first.queueMessageId, second.queueMessageId]);
  expect(useAppStore.getState().draft).toBe("existing unsent draft");
  expect(useAppStore.getState().attachments[0].localFile).toBe(localFile);
  expect(readDiffCommentState(scope).comments[0].content[0].text).toBe("prior unsent comment");
  expect(useAppStore.getState().queuedEdit).toBe(edit.backup.queuedEdit);
  expect(wire.commands.some(command => command.type === "user_message")).toBe(false);
});

it("saves the edited input through the durable queue without starting a model turn and restores the earlier draft", async () => {
  useAppStore.setState({ draft: "return to this original draft" });
  await beginQueuedMessageEdit(owner, first);
  const captured = useAppStore.getState().queuedEdit!;
  useAppStore.setState({ draft: "actual edited text" });
  let formatAtDispatch: Promise<unknown> | undefined;
  wire.onQueueAdd = command => {
    if (command.type === "user_message.queue.add") formatAtDispatch = storedMessageFormat(command.user_message_id);
  };
  const result = await sendChatMessage({ queuedEdit: captured, conversationId: owner, displayContent: "actual edited text",
    userMessageFormat: "plain",
    backendContent: "actual model-visible edit", attachments: useAppStore.getState().attachments.map(attachment => attachment.attachment!),
    contextRefs: first.contextRefs, quotedMessage: first.quotedMessage,
    onReceived: () => useAppStore.setState({ draft: "", attachments: [], quotedMessage: null, selectedMentions: [], selectedSkills: [] }),
  });
  expect(result).toBe(true);
  expect(await formatAtDispatch).toBe("plain");
  expect(queue.map(message => message.content)).toEqual(["actual edited text", second.content]);
  expect(queue[0].backendContent).toBe("actual model-visible edit");
  expect(queue[0].attachmentRefs?.[0].artifactId).toBe("original-artifact");
  expect(useAppStore.getState().draft).toBe("return to this original draft");
  expect(useAppStore.getState().isStreaming).toBe(true);
  expect(wire.commands.some(command => command.type === "user_message")).toBe(false);
});

it("returns a removed message if navigation or new typing supersedes preparation without replacing B", async () => {
  hold = true;
  const operation = beginQueuedMessageEdit(owner, first);
  useAppStore.setState({ conversationId: "B", draft: "new B text" });
  hold = false; pending.splice(0).forEach(execute => execute());
  await operation;
  expect(queue.map(message => message.queueMessageId)).toEqual([first.queueMessageId, second.queueMessageId]);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "new B text", queuedEdit: undefined });
});

it("retains a newer draft typed during acceptance and returns its predecessor only after that newer input is consumed", async () => {
  useAppStore.setState({ draft: "prior unsent input" });
  await beginQueuedMessageEdit(owner, first);
  const edit = useAppStore.getState().queuedEdit!;
  const unsubscribe = installQueuedEditRecovery();
  hold = true;
  const saving = sendChatMessage({ queuedEdit: edit, conversationId: owner, displayContent: "saved edit", backendContent: "saved edit" });
  useAppStore.setState({ draft: "newer input before receipt", attachments: [], quotedMessage: null, selectedSkills: [] });
  hold = false; pending.splice(0).forEach(execute => execute());
  expect(await saving).toBe(true);
  expect(useAppStore.getState().draft).toBe("newer input before receipt");
  expect(useAppStore.getState().queuedEdit?.completed).toBe(true);
  useAppStore.setState({ draft: "", goalMode: true });
  await act(async () => {});
  expect(useAppStore.getState()).toMatchObject({ draft: "", goalMode: true, queuedEdit: { completed: true } });
  useAppStore.setState({ goalMode: false });
  await waitFor(() => expect(useAppStore.getState().draft).toBe("prior unsent input"));
  unsubscribe();
});

it.each(["send", "cancel", "undo"] as const)("keeps upload completion in the draft backup while queue %s is awaiting its receipt", async operation => {
  useAppStore.setState({ draft: "prior upload draft", attachments: [{ id: "backup-upload", name: "backup.txt", type: "text/plain", size: 6,
    status: "uploading", localFile: new File(["backup"], "backup.txt") }] });
  await beginQueuedMessageEdit(owner, first);
  const captured = useAppStore.getState().queuedEdit!;
  hold = true;
  let result: boolean | Promise<boolean> | Promise<void>;
  if (operation === "send") result = sendChatMessage({ queuedEdit: captured, conversationId: owner, displayContent: "saved replacement",
    onReceived: () => useAppStore.setState({ draft: "", attachments: [], quotedMessage: null, selectedSkills: [] }) });
  else if (operation === "cancel") result = cancelQueuedMessageEdit();
  else {
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    result = waitForQueuedMessageHistory();
  }
  await waitFor(() => expect(pending).toHaveLength(1));
  useAppStore.getState().updateAttachment("backup-upload", { status: "ready", artifactId: "completed-backup" });
  expect(useAppStore.getState().queuedEdit).not.toBe(captured);
  hold = false; pending.splice(0).forEach(execute => execute());
  await result;
  expect(useAppStore.getState()).toMatchObject({ draft: "prior upload draft", queuedEdit: undefined,
    attachments: [expect.objectContaining({ id: "backup-upload", status: "ready", artifactId: "completed-backup" })] });
  if (operation === "undo") {
    useAppStore.getState().updateAttachment("backup-upload", { artifactId: "updated-after-undo" });
    expect(dispatchQueuedMessageHistory("redo")).toBe(true);
    await waitForQueuedMessageHistory();
    expect(useAppStore.getState().queuedEdit?.backup.attachments[0].artifactId).toBe("updated-after-undo");
    await cancelQueuedMessageEdit();
    expect(useAppStore.getState().attachments[0].artifactId).toBe("updated-after-undo");
  } else {
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  }
});

it("does not overwrite a retained retry receipt received while a queued edit is being prepared", async () => {
  useAppStore.setState({ draft: "earlier authored draft" });
  retainFailedComposerInput({ owner: { kind: "conversation", id: owner, workspaceRoot: root },
    message: { id: "retained-before-queue", role: "user", content: "failed input", timestamp: 0, artifacts: [] },
    draft: { ...emptyComposerDraft(), draft: "failed input" }, comments: [] });
  restoreRetainedComposerInput("retained-before-queue");
  useAppStore.setState({ draft: "typed while retry was sending" });
  hold = true;
  const editing = beginQueuedMessageEdit(owner, first);
  completeRetainedInputEdit("retained-before-queue");
  hold = false; pending.splice(0).forEach(execute => execute());
  await editing;
  expect(useAppStore.getState()).toMatchObject({ draft: "typed while retry was sending", queuedEdit: undefined,
    retainedInputEdit: { completed: true, backup: { draft: "earlier authored draft" } } });
  expect(queue.map(message => message.id)).toEqual([first.id, second.id]);
  expect(useAppStore.getState().retainedComposerInputs).toEqual({});
});

it("exposes the source edit action and semantic drag handle through the existing numbered queue rows", async () => {
  render(<QueuedMessageList />);
  fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  await waitFor(() => expect(useAppStore.getState().draft).toBe(first.content));
  expect(screen.getByRole("button", { name: /^调整队列中第 1 条消息的顺序：/ })).toBeTruthy();
});

it("global skillsChanged requests fresh catalogs for the selected owner without fabricating catalog contents", () => {
  useAppStore.setState({ availableSkills: [{ name: "retained", description: "existing", active: false }] });
  expect(handleCommandCatalogEvent({ type: "skills/changed" })).toBe(true);
  expect(wire.commands.map(command => command.type)).toEqual(["skills.list", "commands.list", "runtime.capabilities.inspect"]);
  expect(wire.commands.every(command => command.conversation_id === owner)).toBe(true);
  expect(useAppStore.getState().availableSkills[0].name).toBe("retained");
});

it("undo and redo a deletion through its original identity without replacing the current draft", async () => {
  useAppStore.setState({ draft: "still unsent" });
  await deleteQueuedMessage(owner, first);
  expect(queue.map(message => message.id)).toEqual([second.id]);
  expect(dispatchQueuedMessageHistory("undo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(queue.map(message => message.id)).toEqual([first.id, second.id]);
  expect(queue[0].attachmentRefs?.[0].artifactId).toBe("original-artifact");
  expect(useAppStore.getState().draft).toBe("still unsent");
  expect(wire.toast).toHaveBeenCalledWith("排队消息已恢复", "success");
  expect(dispatchQueuedMessageHistory("redo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(queue.map(message => message.id)).toEqual([second.id]);
  expect(useAppStore.getState().draft).toBe("still unsent");
});

it("keeps a deleted upload for undo and releases it when the 60-second timer expires", async () => {
  const artifactId = "queue-delete-expiry";
  const original = queueWithUploadedFile(artifactId);
  const deleteUpload = stubUploadDeletion();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    render(<QueuedMessageList />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "删除队列中第 1 条消息" })));
    expect(queue.map(message => message.id)).toEqual([second.id]);
    expect(wire.commands).toContainEqual(expect.objectContaining({ type: "user_message.queue.cancel",
      message_id: original.queueMessageId, preserve_attachments: true }));
    await act(async () => vi.advanceTimersByTimeAsync(59_999));
    expect(uploadedArtifacts.has(artifactId)).toBe(true);
    expect(deleteUpload).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);
    expect(deleteUpload.mock.calls[0][0].searchParams.get("queued_message_id")).toBe(original.queueMessageId);
    expect(deleteUpload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pathname: `/api/uploads/${artifactId}` }));
    expect(uploadedArtifacts.has(artifactId)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("releases the deleted file only after an undo is rejected", async () => {
  const artifactId = "queue-delete-undo-rejected";
  const original = queueWithUploadedFile(artifactId);
  const deleteUpload = stubUploadDeletion();
  expect(await deleteQueuedMessage(owner, original)).toBe(true);

  hold = true;
  expect(dispatchQueuedMessageHistory("undo")).toBe(true);
  await waitFor(() => expect(pending).toHaveLength(1));
  const restore = wire.commands.at(-1)!;
  expect(restore).toMatchObject({ type: "user_message.queue.add", message_id: original.queueMessageId,
    user_message_id: original.id, attachments: [expect.objectContaining({ artifact_id: artifactId })] });
  expect(uploadedArtifacts.has(artifactId)).toBe(true);
  expect(deleteUpload).not.toHaveBeenCalled();
  pending.shift();
  acknowledge(restore, { queued: false }, "error", "The queue could not restore this message");
  await waitForQueuedMessageHistory();
  expect(queue.map(message => message.id)).toEqual([second.id]);
  expect(wire.toast).toHaveBeenCalledWith("The queue could not restore this message", "error");
  expect(dispatchQueuedMessageHistory("redo")).toBe(false);
  expect(deleteUpload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pathname: `/api/uploads/${artifactId}` }));
  expect(uploadedArtifacts.has(artifactId)).toBe(false);
});

it("retains a restored upload when the server rejects redoing its deletion", async () => {
  const artifactId = "queue-delete-redo-rejected";
  const original = queueWithUploadedFile(artifactId);
  const deleteUpload = stubUploadDeletion();
  expect(await deleteQueuedMessage(owner, original)).toBe(true);
  expect(dispatchQueuedMessageHistory("undo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(queue[0]).toMatchObject({ id: original.id, attachmentRefs: original.attachmentRefs });

  hold = true;
  expect(dispatchQueuedMessageHistory("redo")).toBe(true);
  await waitFor(() => expect(pending).toHaveLength(1));
  const removal = wire.commands.at(-1)!;
  expect(removal).toMatchObject({ type: "user_message.queue.cancel", message_id: original.queueMessageId,
    preserve_attachments: true });
  pending.shift();
  acknowledge(removal, { cancelled: false }, "error", "The queue could not remove this message");
  await waitForQueuedMessageHistory();
  expect(queue[0]).toMatchObject({ id: original.id, attachmentRefs: original.attachmentRefs });
  expect(wire.toast).toHaveBeenCalledWith("The queue could not remove this message", "error");
  expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  expect(deleteUpload).not.toHaveBeenCalled();
  expect(uploadedArtifacts.has(artifactId)).toBe(true);
});

it("keeps queue undo on A while B is selected and requests the original conversation only after acceptance", async () => {
  await deleteQueuedMessage(owner, first);
  useAppStore.setState({ conversationId: "B", messages: [], draft: "B original draft" });
  expect(dispatchQueuedMessageHistory("undo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(queue[0].id).toBe(first.id);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "B original draft" });
  expect(wire.commands.at(-1)).toMatchObject({ type: "conversation.switch", conversation_id: owner });
  expect(wire.commands.filter(command => command.type === "user_message.queue.add").at(-1)).toMatchObject({ conversation_id: owner, user_message_id: first.id, message_id: first.queueMessageId });
});

it("honors Source's 60-second delete and 30-minute edit action lifetimes", async () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  await deleteQueuedMessage(owner, first);
  vi.mocked(Date.now).mockReturnValue(now + 60_001);
  expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  expect(queue.map(message => message.id)).toEqual([second.id]);
  vi.mocked(Date.now).mockReturnValue(now);
  await beginQueuedMessageEdit(owner, second);
  vi.mocked(Date.now).mockReturnValue(now + 60_001);
  expect(dispatchQueuedMessageHistory("undo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(queue[0].id).toBe(second.id);
  vi.mocked(Date.now).mockReturnValue(now + 60_001 + 30 * 60_000 + 1);
  expect(dispatchQueuedMessageHistory("redo")).toBe(false);
});

it("undoes an edit with its original draft and redoes it until a new input branches the text history", async () => {
  useAppStore.setState({ draft: "earlier draft" });
  await beginQueuedMessageEdit(owner, first);
  expect(dispatchQueuedMessageHistory("undo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(useAppStore.getState().draft).toBe("earlier draft");
  expect(dispatchQueuedMessageHistory("redo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(useAppStore.getState().draft).toBe(first.content);
  expect(queue.some(message => message.id === first.id)).toBe(false);
  expect(dispatchQueuedMessageHistory("undo")).toBe(true);
  await waitForQueuedMessageHistory();
  useAppStore.setState({ draft: "a newer input branch" });
  expect(dispatchQueuedMessageHistory("redo")).toBe(false);
  expect(useAppStore.getState().draft).toBe("a newer input branch");
});

it("invalidates the edit action when its replacement is submitted rather than resurrecting the old request", async () => {
  await beginQueuedMessageEdit(owner, first);
  const edit = useAppStore.getState().queuedEdit!;
  expect(await sendChatMessage({ queuedEdit: edit, conversationId: owner, displayContent: "replacement", backendContent: "replacement" })).toBe(true);
  expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  expect(queue.map(message => message.content)).toEqual(["replacement", second.content]);
});

it("does not turn a consumed restored item back into queued work when redo arrives too late", async () => {
  await deleteQueuedMessage(owner, first);
  dispatchQueuedMessageHistory("undo"); await waitForQueuedMessageHistory();
  queue = queue.filter(message => message.id !== first.id);
  expect(dispatchQueuedMessageHistory("redo")).toBe(true);
  await waitForQueuedMessageHistory();
  expect(queue.some(message => message.id === first.id)).toBe(false);
  expect(wire.toast).toHaveBeenCalledWith("Queued message is no longer available", "error");
  expect(dispatchQueuedMessageHistory("undo")).toBe(false);
});

function KeyboardHistoryHarness() {
  useKeyboardShortcuts();
  const draft = useAppStore(state => state.draft);
  return <ComposerTextarea rich value={draft} richDocument={useAppStore(state => state.richDraft)}
    onChange={(value, _selection, document) => useAppStore.getState().setDraft(value, document)} onSubmit={() => {}} />;
}

it("lets actual ProseMirror text history run before queue undo and redo", async () => {
  await deleteQueuedMessage(owner, first);
  useAppStore.setState({ draft: "", richDraft: undefined, composerPlainTextMode: false });
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  render(<KeyboardHistoryHarness />);
  const input = screen.getByRole("textbox"); input.focus();
  fireEvent.paste(input, { clipboardData: { items: [], files: [], types: ["text/plain"], getData: () => "ordinary text" } });
  expect(useAppStore.getState().draft).toBe("ordinary text");
  fireEvent.keyDown(input, { key: "z", code: "KeyZ", ctrlKey: true });
  expect(useAppStore.getState().draft).toBe("");
  expect(queue.some(message => message.id === first.id)).toBe(false);
  fireEvent.keyDown(input, { key: "z", code: "KeyZ", ctrlKey: true });
  await act(waitForQueuedMessageHistory);
  expect(queue[0].id).toBe(first.id);
  fireEvent.keyDown(input, { key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true });
  expect(useAppStore.getState().draft).toBe("ordinary text");
  expect(queue[0].id).toBe(first.id);
  fireEvent.keyDown(input, { key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true });
  await act(waitForQueuedMessageHistory);
  expect(queue.some(message => message.id === first.id)).toBe(false);
  expect(useAppStore.getState().draft).toBe("ordinary text");
});

it("leaves other inputs and Monaco to their native text undo", async () => {
  await deleteQueuedMessage(owner, first);
  function Harness() { useKeyboardShortcuts(); return <><input aria-label="Other input" /><div className="monaco-editor"><textarea aria-label="Code input" /></div></>; }
  render(<Harness />);
  for (const name of ["Other input", "Code input"]) {
    const input = screen.getByRole("textbox", { name }); input.focus();
    const event = new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(queue.some(message => message.id === first.id)).toBe(false);
  }
});

it("exposes the verified queue undo consumer in the command menu and updates its redo availability", async () => {
  await deleteQueuedMessage(owner, first);
  useAppStore.setState({ commandPaletteOpen: true });
  render(<CommandPalette />);
  fireEvent.change(screen.getByPlaceholderText("搜索命令或会话…"), { target: { value: "撤销" } });
  fireEvent.click(screen.getByRole("option", { name: /撤销/ }));
  await act(waitForQueuedMessageHistory);
  expect(queue[0].id).toBe(first.id);
  act(() => useAppStore.setState({ commandPaletteOpen: true }));
  fireEvent.change(screen.getByPlaceholderText("搜索命令或会话…"), { target: { value: "重做" } });
  expect(screen.getByRole("option", { name: /重做/ })).toBeTruthy();
});

it("retains new input typed while cancelQueuedMessageEdit awaits ack and restores backup once cleared", async () => {
  const disposeRecovery = installQueuedEditRecovery();
  try {
    useAppStore.setState({ draft: "pre-edit backup" });
    await beginQueuedMessageEdit(owner, first);
    hold = true;
    const addCountBefore = wire.commands.filter(c => c.type === "user_message.queue.add").length;
    const cancelPromise = cancelQueuedMessageEdit();

    // Repeated Escape/cancel while restore is in-flight is ignored without duplicating queue.add.
    expect(await cancelQueuedMessageEdit()).toBe(false);
    useAppStore.setState({ draft: "fresh draft typed during cancel", attachments: [], quotedMessage: null, selectedSkills: [] });

    let settled = false;
    void cancelPromise.then(() => { settled = true; });
    while (!settled) {
      if (pending.length) pending.shift()!();
      else await Promise.resolve();
    }
    expect(await cancelPromise).toBe(true);
    expect(wire.commands.filter(c => c.type === "user_message.queue.add")).toHaveLength(addCountBefore + 1);
    expect(queue.some(message => message.id === first.id)).toBe(true);
    expect(useAppStore.getState().draft).toBe("fresh draft typed during cancel");
    expect(useAppStore.getState().queuedEdit?.completed).toBe(true);

    // Post-ack cancel is a no-op so it does not wipe the newly typed draft.
    expect(await cancelQueuedMessageEdit()).toBe(false);
    expect(useAppStore.getState().draft).toBe("fresh draft typed during cancel");

    useAppStore.setState({ draft: "" });
    await waitFor(() => expect(useAppStore.getState().draft).toBe("pre-edit backup"));
    expect(useAppStore.getState().queuedEdit).toBeUndefined();
  } finally {
    disposeRecovery();
  }
});

it("isolates queued edit cancel backup restoration when another conversation is edited during flight", async () => {
  const other = "queue-edit-other";
  useAppStore.setState({ draft: "owner pre-edit backup" });
  await beginQueuedMessageEdit(owner, first);
  hold = true;
  const cancelPromise = cancelQueuedMessageEdit();

  // Switching to another conversation and typing there does not mark owner as dirty.
  useAppStore.setState({ conversationId: other, draft: "other conversation text" });
  let settled = false;
  void cancelPromise.then(() => { settled = true; });
  while (!settled) {
    if (pending.length) pending.shift()!();
    else await Promise.resolve();
  }
  expect(await cancelPromise).toBe(true);
  expect(useAppStore.getState().draft).toBe("other conversation text");
  expect(useAppStore.getState().conversationWorkbenchStates[owner].draft).toBe("owner pre-edit backup");
  expect(useAppStore.getState().conversationWorkbenchStates[owner].queuedEdit).toBeUndefined();
});

it("keeps queued edit draft when queue restore during cancel fails", async () => {
  useAppStore.setState({ draft: "backup draft" });
  await beginQueuedMessageEdit(owner, first);
  useAppStore.getState().setDraft("unsaved queued edit");
  hold = true;
  const cancelPromise = cancelQueuedMessageEdit();
  await waitFor(() => expect(wire.commands.some(c => c.type === "user_message.queue.add")).toBe(true));
  const addCommand = wire.commands.filter(c => c.type === "user_message.queue.add").at(-1)!;
  pending.length = 0;
  acknowledge(addCommand, { queued: false }, "error");
  expect(await cancelPromise).toBe(false);
  expect(useAppStore.getState().draft).toBe("unsaved queued edit");
  expect(useAppStore.getState().queuedEdit?.original.id).toBe(first.id);
});

it("Q3: preserves new input typed during a failed cancel when a subsequent retry succeeds, and restores backup once consumed", async () => {
  const disposeRecovery = installQueuedEditRecovery();
  try {
    useAppStore.setState({ draft: "original backup draft" });
    await beginQueuedMessageEdit(owner, first);
    hold = true;

    // First cancel attempt: user types new draft while add is pending, then add fails.
    const firstCancel = cancelQueuedMessageEdit();
    await waitFor(() => expect(wire.commands.filter(c => c.type === "user_message.queue.add")).toHaveLength(1));
    const firstAdd = wire.commands.filter(c => c.type === "user_message.queue.add")[0];
    useAppStore.getState().setDraft("NEW_TYPED_WHILE_CANCEL_PENDING");
    pending.length = 0;
    acknowledge(firstAdd, { queued: false }, "error");
    expect(await firstCancel).toBe(false);
    expect(useAppStore.getState().draft).toBe("NEW_TYPED_WHILE_CANCEL_PENDING");
    expect(wire.commands.filter(c => c.type === "user_message.queue.reorder")).toHaveLength(0);

    // Retry cancel without typing anything further: new draft must stay protected.
    const retryCancel = cancelQueuedMessageEdit();
    let settled = false;
    void retryCancel.then(() => { settled = true; });
    while (!settled) {
      if (pending.length) pending.shift()!();
      else await Promise.resolve();
    }
    expect(await retryCancel).toBe(true);
    const addCommands = wire.commands.filter(c => c.type === "user_message.queue.add");
    expect(addCommands).toHaveLength(2);
    expect(addCommands[1].client_command_id).not.toBe(addCommands[0].client_command_id);
    expect(queue.map(message => message.queueMessageId)).toEqual([first.queueMessageId, second.queueMessageId]);
    expect(useAppStore.getState().draft).toBe("NEW_TYPED_WHILE_CANCEL_PENDING");
    expect(useAppStore.getState().queuedEdit?.completed).toBe(true);

    // Once the new draft is genuinely consumed/cleared, the old backup returns.
    useAppStore.setState({ draft: "", attachments: [], quotedMessage: null, selectedMentions: [], selectedSkills: [] });
    await waitFor(() => expect(useAppStore.getState().draft).toBe("original backup draft"));
    expect(useAppStore.getState().queuedEdit).toBeUndefined();
  } finally {
    disposeRecovery();
  }
});

it("Q3 control: ordinary edit before first cancel still restores backup after failed cancel retry with no pending input", async () => {
  useAppStore.setState({ draft: "original backup draft" });
  await beginQueuedMessageEdit(owner, first);
  useAppStore.getState().setDraft("ordinary edit before escape");
  hold = true;

  const firstCancel = cancelQueuedMessageEdit();
  await waitFor(() => expect(wire.commands.filter(c => c.type === "user_message.queue.add")).toHaveLength(1));
  const firstAdd = wire.commands.filter(c => c.type === "user_message.queue.add")[0];
  pending.length = 0;
  acknowledge(firstAdd, { queued: false }, "error");
  expect(await firstCancel).toBe(false);

  const retryCancel = cancelQueuedMessageEdit();
  let settled = false;
  void retryCancel.then(() => { settled = true; });
  while (!settled) {
    if (pending.length) pending.shift()!();
    else await Promise.resolve();
  }
  expect(await retryCancel).toBe(true);
  expect(useAppStore.getState().draft).toBe("original backup draft");
  expect(useAppStore.getState().queuedEdit).toBeUndefined();
});

it("Q4: restores owner backup and diff comments after snapshotWorkbenchState A->B switch with no new input on A", async () => {
  const other = "queue-edit-other-b";
  const backupFile = new File(["A backup file bytes"], "backup-a.txt", { type: "text/plain" });
  const scopeA = getDiffCommentScope(owner, root);
  setDiffComments(scopeA, [{
    type: "comment",
    position: { path: "a.ts", side: "right", line: 3 },
    content: [{ content_type: "text", text: "A backup comment" }],
  }]);
  useAppStore.setState({
    draft: "A backup draft",
    attachments: [{ id: "a-file", name: backupFile.name, type: backupFile.type, size: backupFile.size, status: "ready", localFile: backupFile }],
    quotedMessage: { id: "a-quote", role: "assistant", content: "A backup quote" },
    conversations: [
      { id: owner, title: "A", updatedAt: "now", workspaceRoot: root },
      { id: other, title: "B", updatedAt: "now", workspaceRoot: root },
    ],
  });

  await beginQueuedMessageEdit(owner, first);
  hold = true;
  const cancelPromise = cancelQueuedMessageEdit();
  await waitFor(() => expect(pending).toHaveLength(1));

  // Real workbench snapshot + switch to B (which clones attachments/mentions/skills/quote arrays/objects)
  useAppStore.getState().snapshotWorkbenchState(owner);
  useAppStore.setState({ conversationId: other });
  useAppStore.getState().restoreWorkbenchState(other);
  useAppStore.getState().setDraft("B fresh draft");

  let settled = false;
  void cancelPromise.then(() => { settled = true; });
  while (!settled) {
    if (pending.length) pending.shift()!();
    else await Promise.resolve();
  }
  expect(await cancelPromise).toBe(true);

  // B's live draft is completely untouched
  expect(useAppStore.getState().conversationId).toBe(other);
  expect(useAppStore.getState().draft).toBe("B fresh draft");
  expect(useAppStore.getState().queuedEdit).toBeUndefined();

  // A's cached workbench state restored its full backup + diff comments + queue order
  const cachedA = useAppStore.getState().conversationWorkbenchStates[owner];
  expect(cachedA.draft).toBe("A backup draft");
  expect(cachedA.queuedEdit).toBeUndefined();
  expect(cachedA.attachments[0].localFile).toBe(backupFile);
  expect(cachedA.quotedMessage?.content).toBe("A backup quote");
  expect(readDiffCommentState(scopeA).comments[0]?.content[0]?.text).toBe("A backup comment");
  expect(queue.map(message => message.queueMessageId)).toEqual([first.queueMessageId, second.queueMessageId]);
});

it("Q6: keeps completed queuedEdit backup deferred while quote or diff comment remains, and restores once consumed", async () => {
  const disposeRecovery = installQueuedEditRecovery();
  try {
    const scope = getDiffCommentScope(owner, root);
    useAppStore.setState({ draft: "Q6 prior backup draft" });
    await beginQueuedMessageEdit(owner, first);
    hold = true;
    const cancelPromise = cancelQueuedMessageEdit();
    await waitFor(() => expect(pending).toHaveLength(1));

    // User enters a new quote and diff comment while cancel is in-flight
    useAppStore.setState({
      draft: "",
      attachments: [],
      selectedMentions: [],
      selectedSkills: [],
      quotedMessage: { id: "q6-quote", role: "assistant", content: "new quote" },
    });
    setDiffComments(scope, [{
      type: "comment",
      position: { path: "q6.ts", side: "right", line: 7 },
      content: [{ content_type: "text", text: "new diff comment" }],
    }]);

    let settled = false;
    void cancelPromise.then(() => { settled = true; });
    while (!settled) {
      if (pending.length) pending.shift()!();
      else await Promise.resolve();
    }
    expect(await cancelPromise).toBe(true);
    expect(useAppStore.getState().queuedEdit?.completed).toBe(true);
    expect(useAppStore.getState().draft).toBe("");

    // Removing only the quote still leaves the diff comment -> backup must NOT restore yet
    useAppStore.setState({ quotedMessage: null });
    await act(async () => {});
    expect(useAppStore.getState().queuedEdit?.completed).toBe(true);
    expect(useAppStore.getState().draft).toBe("");

    // Consuming the remaining diff comment triggers backup restoration
    setDiffComments(scope, []);
    await waitFor(() => expect(useAppStore.getState().draft).toBe("Q6 prior backup draft"));
    expect(useAppStore.getState().queuedEdit).toBeUndefined();
  } finally {
    disposeRecovery();
  }
});

it("W10UX-05: lifts Edit lock on side-chat queued messages and exposes Open in side chat for main queued messages", () => {
  // 1. Main queued message menu offers "在侧边聊天中打开"
  const mainView = render(<QueuedMessageList />);
  fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
  expect(screen.getByRole("menuitem", { name: "在侧边聊天中打开" })).toBeTruthy();
  mainView.unmount();

  // 2. Side chat queued message menu unlocks "编辑" (L198 lock lifted)
  const sideId = "side-queue-owner";
  const sideQueued: ChatMessage = {
    id: "side-queued-1",
    role: "user",
    content: "Side queued follow-up",
    timestamp: 10,
    artifacts: [],
    queueState: "queued",
    queueMessageId: "side-queue-msg-1",
    queuePosition: 1,
  };
  useAppStore.setState({
    sideChats: {
      [sideId]: {
        id: sideId,
        workspaceRoot: root,
        permissionMode: "confirm",
        parentConversationId: owner,
        messages: [sideQueued],
        isStreaming: true,
        draft: "",
        attachments: [],
        contextRefs: [],
      },
    },
  });

  render(<QueuedMessageList ownerId={sideId} messages={[sideQueued]} />);
  fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
  expect(screen.getByRole("menuitem", { name: "编辑消息" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "在侧边聊天中打开" })).toBeNull();
});

it("W10FW3-06: restores a cancelled side-chat edit and carries attachments when moving a queued message to a side chat", async () => {
  // 1. Real side-chat beginQueuedMessageEdit + cancelQueuedMessageEdit
  const sideId = "side-edit-real";
  const sideQueued: ChatMessage = {
    id: "side-q-1",
    role: "user",
    content: "Side edit target",
    timestamp: 10,
    artifacts: [],
    queueState: "queued",
    queueMessageId: "side-qm-1",
    queuePosition: 1,
  };
  let sideQueue: ChatMessage[] = [sideQueued];
  useAppStore.setState({
    sideChats: {
      [sideId]: {
        id: sideId,
        workspaceRoot: root,
        permissionMode: "confirm",
        parentConversationId: owner,
        messages: [sideQueued],
        isStreaming: true,
        draft: "existing side draft",
        attachments: [],
        contextRefs: [],
      },
    },
  });
  registerWebSocketSender((command) => {
    wire.commands.push(command);
    if (command.type === "user_message.queue.cancel" && command.conversation_id === sideId) {
      queueMicrotask(() => {
        sideQueue = sideQueue.filter((item) => item.queueMessageId !== command.message_id);
        useAppStore.setState((state) => ({
          sideChats: {
            ...state.sideChats,
            [sideId]: { ...state.sideChats[sideId], messages: [...sideQueue] },
          },
        }));
        resolveClientCommandResult({
          type: "command.result",
          command: command.type,
          client_command_id: command.client_command_id,
          level: "success",
          message: "",
          data: { conversation_id: sideId, cancelled: true },
        } as CommandResultEvent);
      });
      return true;
    }
    if (command.type === "user_message.queue.add" && command.conversation_id === sideId) {
      queueMicrotask(() => {
        sideQueue = [{
          id: command.user_message_id,
          role: "user",
          content: command.display_content ?? command.content,
          timestamp: 11,
          artifacts: [],
          queueState: "queued",
          queueMessageId: command.message_id,
          queuePosition: 1,
        }];
        useAppStore.setState((state) => ({
          sideChats: {
            ...state.sideChats,
            [sideId]: { ...state.sideChats[sideId], messages: [...sideQueue] },
          },
        }));
        resolveClientCommandResult({
          type: "command.result",
          command: command.type,
          client_command_id: command.client_command_id,
          level: "success",
          message: "",
          data: { conversation_id: sideId, queued: true, message_id: command.message_id },
        } as CommandResultEvent);
      });
      return true;
    }
    if (command.type === "user_message.queue.reorder" && command.conversation_id === sideId) {
      queueMicrotask(() => {
        resolveClientCommandResult({
          type: "command.result",
          command: command.type,
          client_command_id: command.client_command_id,
          level: "success",
          message: "",
          data: { conversation_id: sideId },
        } as CommandResultEvent);
      });
      return true;
    }
    if (command.type === "user_message.queue.cancel" && command.conversation_id === owner) {
      queueMicrotask(() => {
        if (!queue.some((m) => m.queueMessageId === command.message_id)) {
          acknowledge(command, { cancelled: false }, "warning");
          return;
        }
        queue = queue.filter((m) => m.queueMessageId !== command.message_id);
        applyUserMessageQueueUpdate({
          type: "user_message.queue.updated",
          status: "cancelled",
          conversation_id: owner,
          message_id: command.message_id,
          user_message_id: command.user_message_id,
        });
        acknowledge(command, { cancelled: true });
      });
      return true;
    }
    return true;
  });

  await beginQueuedMessageEdit(sideId, sideQueued);
  expect(useAppStore.getState().sideChats[sideId].draft).toBe("Side edit target");
  expect(useAppStore.getState().conversationWorkbenchStates[sideId]?.queuedEdit?.ownerId).toBe(sideId);
  expect(await cancelQueuedMessageEdit(sideId)).toBe(true);
  expect(useAppStore.getState().sideChats[sideId].draft).toBe("existing side draft");
  expect(useAppStore.getState().conversationWorkbenchStates[sideId]?.queuedEdit).toBeUndefined();
  expect(useAppStore.getState().sideChats[sideId].messages).toHaveLength(1);

  // 2. Main "在侧边聊天中打开" awaits deleteQueuedMessage and carries attachmentRefs into new side chat
  const beforeSideIds = new Set(Object.keys(useAppStore.getState().sideChats));
  const mainView = render(<QueuedMessageList />);
  fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
  fireEvent.click(screen.getByRole("menuitem", { name: "在侧边聊天中打开" }));
  await waitFor(() => {
    const newId = Object.keys(useAppStore.getState().sideChats).find((id) => !beforeSideIds.has(id));
    expect(newId).toBeTruthy();
    const created = useAppStore.getState().sideChats[newId!];
    expect(created.attachments).toHaveLength(1);
    expect(created.attachments[0].artifactId).toBe("original-artifact");
  });
  mainView.unmount();
});

it("keeps a saved side chat discoverable and reopens its transcript and draft after closing its tab", async () => {
  const { discardSideChatThread, reopenSideChatThread } = await import("../chat/open-side-chat");
  const id = "persisted-side-9";
  const record = { id, title: "Side after reload", updatedAt: "now", workspaceRoot: root,
    conversationType: "side_chat" as const, ephemeral: false, parentConversationId: owner };
  const messages: ChatMessage[] = [{ id: "saved-side-answer", role: "assistant", content: "Earlier answer", timestamp: 8, artifacts: [] }];
  useAppStore.setState((state) => ({
    conversations: [...state.conversations, record],
  }));
  expect(await discardSideChatThread(id, { closingTab: true })).toBe(true);
  expect(useAppStore.getState().conversations).toContain(record);
  expect(useAppStore.getState().sideChats[id]).toBeUndefined();

  reopenSideChatThread(id);
  useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [id]: {
    ...state.sideChats[id], messages, draft: "Unsent follow-up",
  } } }));
  expect(await discardSideChatThread(id, { closingTab: true })).toBe(true);
  expect(useAppStore.getState().sideChats[id]).toMatchObject({ tabClosed: true, messages, draft: "Unsent follow-up" });
  expect(useAppStore.getState().conversations).toContain(record);
  expect(wire.commands).not.toContainEqual(expect.objectContaining({ type: "conversation.delete", conversation_id: id }));

  reopenSideChatThread(id);
  expect(useAppStore.getState()).toMatchObject({ activeSideChatId: id, conversationId: owner });
  expect(useAppStore.getState().sideChats[id]).toMatchObject({ tabClosed: false, messages, draft: "Unsent follow-up" });
});

it("W7FE2-01: routes Cmd/Ctrl+Z to focused composer undo even when current text is empty after cut/clear", async () => {
  const { registerComposerEditHistory, tryFocusedComposerHistory } = await import("./composer-edit-history");
  const { routeQueuedMessageHistory } = await import("./queued-message-undo");
  // Queue a deletable item so app-level undo would fire if composer undo short-circuited
  await deleteQueuedMessage(owner, first);

  const editorEl = document.createElement("div");
  editorEl.setAttribute("contenteditable", "true");
  editorEl.setAttribute("data-composer-input", "true");
  editorEl.tabIndex = 0;
  document.body.appendChild(editorEl);
  editorEl.focus();

  let undoRestored = false;
  const unregister = registerComposerEditHistory(editorEl, {
    hasText: () => false, // Simulates cleared draft or inline-capsule-only content
    undo: () => {
      if (undoRestored) return false;
      undoRestored = true;
      return true;
    },
    redo: () => false,
  });

  try {
    expect(tryFocusedComposerHistory("undo")).toBe(true);
    expect(undoRestored).toBe(true);
    // Reset to verify full routeQueuedMessageHistory stops at composer undo and never steals queue undo
    undoRestored = false;
    expect(routeQueuedMessageHistory("undo")).toBe("handled");
    expect(undoRestored).toBe(true);
    expect(queue.map((m) => m.id)).toEqual([second.id]);
  } finally {
    unregister();
    editorEl.remove();
  }
});

it("AUDIT261205-FE-029: moving a queued message to side chat preserves selected code ranges, diff comments, quoted message, and attachments through side-chat submission", async () => {
  const { SideChatPanel } = await import("../panels/SideChatPanel");
  const { handleCommandResultEvent } = await import("../chat/command-result-events");
  const wsModule = await import("../hooks/useWebSocket");
  vi.spyOn(wsModule, "getWebSocket").mockReturnValue({
    sessionId: "queue-side-session",
    send: (command: ClientCommand) => {
      wire.commands.push(command);
      return true;
    },
    subscribe: () => () => {},
  } as never);

  const selectionRef = {
    kind: "file" as const,
    name: "auth.ts",
    path: `${root}/src/auth.ts`,
    workspaceRoot: root,
    text: "export function verifyToken(token: string) {\n  return token.length > 0;\n}",
    range: { startLineNumber: 12, startColumn: 1, endLineNumber: 14, endColumn: 2 },
  };
  const diffCommentRef = {
    kind: "diff_comment" as const,
    name: "auth.ts:13",
    path: `${root}/src/auth.ts`,
    comment: {
      id: "dc-fe029-1",
      position: { path: `${root}/src/auth.ts`, side: "right" as const, line: 13 },
      content: [{ text: "请改为恒定时间比较以避免时序攻击" }],
      createdAt: 1000,
    },
  };
  const richQueued: ChatMessage = {
    id: "queued-rich-ctx",
    role: "user",
    content: "检查这段鉴权逻辑",
    backendContent: "检查这段鉴权逻辑",
    timestamp: 10,
    artifacts: [],
    queueState: "queued",
    queueMessageId: "queued-rich-assistant",
    queuePosition: 1,
    quotedMessage: { id: "quote-fe029", role: "assistant", content: "先确认 token 校验入口" },
    attachmentRefs: [{
      id: "att-fe029",
      name: "trace.log",
      kind: "document",
      mediaType: "text/plain",
      artifactId: "artifact-fe029",
      sizeBytes: 42,
    }],
    contextRefs: [selectionRef, diffCommentRef],
  };
  const diffOnlyQueued: ChatMessage = {
    id: "queued-diff-only",
    role: "user",
    content: "",
    timestamp: 11,
    artifacts: [],
    queueState: "queued",
    queueMessageId: "queued-diff-only-assistant",
    queuePosition: 2,
    contextRefs: [diffCommentRef],
  };

  queue = [richQueued, diffOnlyQueued];
  useAppStore.setState({
    messages: [
      { id: "actual-active-assistant", role: "assistant", content: "working", artifacts: [], timestamp: 0, isStreaming: true, turnId: "t0" },
      richQueued,
      diffOnlyQueued,
    ],
    sideChats: {},
    activeSideChatId: null,
  });

  // Extend wire sender to also acknowledge conversation.create for SideChatPanel
  registerWebSocketSender((command) => {
    wire.commands.push(command);
    if (command.type === "conversation.create") {
      queueMicrotask(() => handleCommandResultEvent({
        type: "command.result",
        command: "conversation.create",
        client_command_id: command.client_command_id,
        level: "success",
        message: "",
        data: { conversation_id: command.conversation_id, side_chat_transcript: [] },
      }));
      return true;
    }
    if (command.type === "user_message.queue.cancel") {
      queue = queue.filter((message) => message.queueMessageId !== command.message_id);
      applyUserMessageQueueUpdate({
        type: "user_message.queue.updated",
        status: "cancelled",
        conversation_id: owner,
        message_id: command.message_id,
        user_message_id: command.user_message_id,
      });
      acknowledge(command, { cancelled: true });
      return true;
    }
    return true;
  });

  const view = render(<><QueuedMessageList /><SideChatPanel /></>);
  const beforeSideIds = new Set(Object.keys(useAppStore.getState().sideChats));

  // Move queued item #1 (text + code selection + diff comment + quote + attachment) to side chat
  fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
  fireEvent.click(screen.getByRole("menuitem", { name: "在侧边聊天中打开" }));

  let createdSideId = "";
  await waitFor(() => {
    createdSideId = Object.keys(useAppStore.getState().sideChats).find((id) => !beforeSideIds.has(id)) ?? "";
    expect(createdSideId).toBeTruthy();
  });

  // Verify the side chat receives complete contextRefs & attachments AND submits them on wire
  await waitFor(() => {
    const sent = wire.commands.find(
      (cmd): cmd is Extract<ClientCommand, { type: "user_message" }> =>
        cmd.type === "user_message" && cmd.conversation_id === createdSideId,
    );
    expect(sent).toBeTruthy();
    expect(sent!.display_content).toBe("检查这段鉴权逻辑");
    expect(sent!.attachments).toEqual([expect.objectContaining({ artifact_id: "artifact-fe029" })]);
    expect(sent!.context_refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "file", path: `${root}/src/auth.ts`, range: selectionRef.range, text: selectionRef.text }),
      expect.objectContaining({ kind: "diff_comment", path: `${root}/src/auth.ts` }),
    ]));
    expect(sent!.content).toContain("verifyToken");
    expect(sent!.content).toContain("请改为恒定时间比较以避免时序攻击");
    expect(sent!.content).toContain("先确认 token 校验入口");
    expect(sent!.quoted_message).toMatchObject({ id: "quote-fe029" });
  });
  expect(queue.map((m) => m.id)).toEqual(["queued-diff-only"]);

  // Move queued item #2 (empty body + diff comment only) -> must NOT inject UI placeholder label as prompt body
  const beforeSideIds2 = new Set(Object.keys(useAppStore.getState().sideChats));
  fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
  fireEvent.click(screen.getByRole("menuitem", { name: "在侧边聊天中打开" }));

  let diffOnlySideId = "";
  await waitFor(() => {
    diffOnlySideId = Object.keys(useAppStore.getState().sideChats).find((id) => !beforeSideIds2.has(id)) ?? "";
    expect(diffOnlySideId).toBeTruthy();
  });
  await waitFor(() => {
    const sent = wire.commands.find(
      (cmd): cmd is Extract<ClientCommand, { type: "user_message" }> =>
        cmd.type === "user_message" && cmd.conversation_id === diffOnlySideId,
    );
    expect(sent).toBeTruthy();
    expect(sent!.display_content).toBe("");
    expect(sent!.content).toContain("请改为恒定时间比较以避免时序攻击");
    expect(sent!.context_refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "diff_comment", path: `${root}/src/auth.ts` }),
    ]));
  });

  view.unmount();
});

it("uses Codex pausedQueueSubmit copy and actions when sending with a paused queue", async () => {
  const paused: ChatMessage[] = [
    { id: "paused-user-1", role: "user", content: "paused one", timestamp: 1, artifacts: [],
      queueState: "queued", queueMessageId: "paused-msg-1", queuePosition: 1, queuePaused: true },
    { id: "paused-assistant-1", role: "assistant", content: "", timestamp: 1, artifacts: [],
      queueState: "queued", queueMessageId: "paused-msg-1", queuePosition: 1, queuePaused: true },
  ];
  queue = paused.map(message => ({ ...message }));
  useAppStore.setState({ messages: paused.map(message => ({ ...message })), isStreaming: false,
    draft: "send after pause", followUpBehavior: "steer", composerDraftsReady: true });
  render(<Composer />);
  fireEvent.click(document.querySelector<HTMLButtonElement>(".composer-send-btn")!);
  await waitFor(() => expect(screen.getByText("发送消息？")).toBeTruthy());
  expect(screen.getByText(/你即将发送一条消息。要清除之前已排队的1 条消息吗？/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "发送消息" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "清空队列" }));
  await waitFor(() => expect(wire.commands.some(command =>
    command.type === "user_message.queue.cancel" && command.message_id === "paused-msg-1")).toBe(true));
});
