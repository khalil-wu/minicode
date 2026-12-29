/* @vitest-environment jsdom */
import { File as NativeFile } from "node:buffer";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import type { ClientCommand, CommandResultEvent } from "../../protocol/events";
import { currentSettingsHost } from "../../protocol/settings-host";
import { clientCommandIsAwaitingReceipt, notifyClientCommandReceived, registerWebSocketSender,
  resetPendingCommandResultsForTests, resolveClientCommandResult } from "../../protocol/ws-outbox";
import { useAppStore, waitComposerDraftRecovery } from "../../stores";
import { composerDraftOf, composerWorkspaceKey, emptyComposerDraft, flushComposerDrafts,
  type ComposerDraft } from "../../stores/composer-drafts";
import type { ComposerQuote, MessageContextRef } from "../../stores/types";
import { parseComposerMarkdown, richDocumentState } from "../../composer/rich-composer-document";
import { formatDiffCommentsPrompt, type DiffComment } from "../../lib/diff-comments";
import { handleUserMessageAdmission, resetPendingUserMessagesForTests } from "../send-chat-message";
import { editableUserMessage, resetPendingUserMessageEditsForTests } from "../edit-user-message";
import { inheritMessageTopology } from "../../lib/message-changes";
import { hydrateMessages, type BackendTranscriptMessage } from "../transcript-hydration";
import { projectMessagesToTurns } from "../chat-surface-state";
import { readLocalUserMessageFormat, saveLocalUserMessageFormat, type LocalUserMessageFormat } from "../local-user-message-formats";
import { releaseConversationReadingState, TranscriptReadingContext, turnReadingState } from "../transcript-reading-state";
import { UserMessageCell } from "./UserMessageCell";
import type { UserMessageEditDraft } from "./UserMessageEditor";

const transport = vi.hoisted(() => ({ send: vi.fn<(command: ClientCommand) => boolean>(), sessionId: "inline-edit-session" }));
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: transport.sessionId, send: transport.send }) }));

const FORMATS_DATABASE = "minicode-local-user-message-formats";
const HOST_ID = "inline-edit-connected-host";
const initial = useAppStore.getState();
const readingOwners = new Set<string>();
const openedDatabases = new Set<IDBDatabase>();
let sequence = 0;
let previousRuntime: Window["__MINICODE_RUNTIME__"];
let editorViews: WeakMap<HTMLElement, EditorView>;
let completedFormats: Array<{ key: IDBValidKey; value: unknown }>;
type SentUserMessage = Extract<ClientCommand, { type: "user_message" }>;
let packets: Array<{ command: SentUserMessage; formatAtSend: unknown }>;

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

async function diskFormat(hostId: string, id: string): Promise<unknown> {
  const db = await requestValue(indexedDB.open(FORMATS_DATABASE));
  openedDatabases.add(db);
  const transaction = db.transaction("formats", "readonly");
  const completion = transactionDone(transaction);
  const [format] = await Promise.all([requestValue(transaction.objectStore("formats").get([hostId, id])), completion]);
  db.close();
  openedDatabases.delete(db);
  return format;
}

function Transcript({ conversationId, workspaceRoot }: { conversationId: string; workspaceRoot: string }) {
  const messages = useAppStore(state => state.getVisibleMessages(conversationId));
  const streaming = useAppStore(state => conversationId === state.conversationId ? state.isStreaming
    : state.conversationStreaming[conversationId] ?? false);
  return <>{projectMessagesToTurns(messages, streaming, workspaceRoot).map(turn => turn.userCell && (
    <TranscriptReadingContext.Provider key={`${conversationId}:${turn.id}`} value={turnReadingState(conversationId, turn.id)}>
      <UserMessageCell cell={turn.userCell} conversationId={conversationId} turnId={turn.turnId} workspaceRoot={workspaceRoot} />
    </TranscriptReadingContext.Provider>
  ))}</>;
}

function protectedDraft(name: string): ComposerDraft {
  const richDraft = { ...richDocumentState(parseComposerMarkdown(`**${name} unsaved** text`)), selection: { start: 3, end: 9 } };
  const file = new File([`${name} unsaved file bytes`], `${name}.txt`, { type: "text/plain", lastModified: 17 });
  return { ...emptyComposerDraft(), draft: richDraft.markdown, richDraft,
    attachments: [{ id: `${name}-file`, name: file.name, type: file.type, size: file.size, status: "ready", localFile: file,
      artifactId: `${name}-artifact`, dataUrl: `blob:${name}-unsaved` }],
    quotedMessage: { id: `${name}-quote`, role: "assistant", content: `${name} unsaved quote` },
    selectedMentions: [{ kind: "file", name: `${name}.ts`, path: `/protected/${name}.ts` }] };
}

async function fixture({ savedFormat = "plain", globalPlain = false, raw = {}, hidden = false }: {
  savedFormat?: LocalUserMessageFormat | null;
  globalPlain?: boolean;
  raw?: BackendTranscriptMessage | ((workspaceRoot: string) => BackendTranscriptMessage);
  hidden?: boolean;
} = {}) {
  const owner = `inline-edit-${++sequence}`, otherOwner = `${owner}-other`;
  const root = `/inline/${owner}`, otherRoot = `/inline/${otherOwner}`;
  const authoredInput = typeof raw === "function" ? raw(root) : raw;
  const messages = hydrateMessages([
    { content: "original authored input", ...authoredInput, id: `${owner}-user`, role: "user", turn_id: `${owner}-turn`, timestamp: 1 },
    { id: `${owner}-answer`, role: "assistant", turn_id: `${owner}-turn`, content: "original completed answer",
      terminal_status: "completed", timestamp: 2 },
  ]);
  const otherMessages = hydrateMessages([
    { id: `${otherOwner}-user`, role: "user", turn_id: `${otherOwner}-turn`, content: "other owner's original input", timestamp: 1 },
    { id: `${otherOwner}-answer`, role: "assistant", turn_id: `${otherOwner}-turn`, content: "other completed answer",
      terminal_status: "completed", timestamp: 2 },
  ]);
  const turn = projectMessagesToTurns(messages, false, root)[0];
  const mainDraft = protectedDraft(`${owner}-main`), otherDraft = protectedDraft(`${owner}-other`);
  const hiddenWorkspaceKey = composerWorkspaceKey(`/hidden/${owner}`), hiddenWorkspaceDraft = protectedDraft(`${owner}-workspace`);
  readingOwners.add(owner); readingOwners.add(otherOwner);
  useAppStore.setState({ conversationId: owner, messages, workingDirectory: root,
    conversations: [{ id: owner, title: owner, workspaceRoot: root }, { id: otherOwner, title: otherOwner, workspaceRoot: otherRoot }],
    conversationMessages: { [owner]: messages, [otherOwner]: otherMessages },
    conversationStreaming: { [owner]: false, [otherOwner]: false },
    workspaceComposerDrafts: { [hiddenWorkspaceKey]: hiddenWorkspaceDraft }, ...otherDraft });
  // Record the secondary composer's draft with the actual workbench owner.
  useAppStore.getState().snapshotWorkbenchState(otherOwner);
  useAppStore.setState(mainDraft);
  if (hidden) useAppStore.getState().applyConversationSwitched({ conversationId: otherOwner });
  const captured = useAppStore.getState();
  const protectedInputs = { activeOwner: captured.conversationId, active: composerDraftOf(captured),
    hiddenOwner: hidden ? owner : otherOwner,
    hidden: composerDraftOf(captured.conversationWorkbenchStates[hidden ? owner : otherOwner]),
    workspace: captured.workspaceComposerDrafts[hiddenWorkspaceKey] };
  expect(currentSettingsHost().id).toBe(HOST_ID);
  if (savedFormat !== null) await saveLocalUserMessageFormat(HOST_ID, messages[0].id, savedFormat);
  // A conflicting local record must not override this connected host.
  const expectedFormat = savedFormat ?? (globalPlain ? "plain" : "markdown");
  await saveLocalUserMessageFormat("local", messages[0].id, expectedFormat === "plain" ? "markdown" : "plain");
  await saveLocalUserMessageFormat(HOST_ID, otherMessages[0].id, "plain");
  return { owner, otherOwner, root, otherRoot, messages, otherMessages, original: messages[0], turn, mainDraft, otherDraft,
    preferences: turnReadingState(owner, turn.id), editKey: `user-message-edit:${messages[0].id}`,
    hiddenWorkspaceKey, protectedInputs };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const draftOf = (fixture: Fixture) => fixture.preferences.get(fixture.editKey) as UserMessageEditDraft;
const messagesOf = (fixture: Fixture) => useAppStore.getState().getVisibleMessages(fixture.owner);
const viewOf = (input: HTMLElement) => editorViews.get(input)!;
const mount = (fixture: Fixture) => render(<Transcript conversationId={fixture.owner} workspaceRoot={fixture.root} />);

async function beginEdit() {
  fireEvent.click(await screen.findByRole("button", { name: "编辑消息", exact: true }));
  return screen.getByRole("textbox", { name: "编辑消息", exact: true });
}

function paste(input: HTMLElement, text: string) {
  fireEvent.paste(input, { clipboardData: { items: [], files: [], types: ["text/plain"],
    getData: (type: string) => type === "text/plain" ? text : "" } });
}

function replaceText(input: HTMLElement, text: string) {
  const view = viewOf(input);
  act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, view.state.doc.content.size - 1))));
  if (text) paste(input, text);
  else act(() => view.dispatch(view.state.tr.deleteSelection()));
}

function typeIntoParagraph(input: HTMLElement, text: string, inputType = "insertText") {
  const paragraph = input.querySelector("p")!;
  paragraph.textContent = text;
  const range = document.createRange();
  range.setStart(paragraph.firstChild!, text.length); range.collapse(true);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  fireEvent.input(input, { inputType, data: text });
}

const enter = (input: HTMLElement, modifiers: KeyboardEventInit = {}) => fireEvent.keyDown(input, { key: "Enter", keyCode: 13, ...modifiers });

async function packet(index = 0) {
  await waitFor(() => expect(packets).toHaveLength(index + 1));
  return packets[index];
}

async function deliver(command: SentUserMessage, data: CommandResultEvent["data"], level = "success", message = "") {
  const event: CommandResultEvent & { client_command_id?: string } = { type: "command.result", command: "user_message", client_command_id: command.client_command_id,
    level, message, data: { conversation_id: command.conversation_id, user_message_id: command.user_message_id, ...data } };
  // The production command-result handler applies admission before resolving
  // its owning outbox waiter. The Promise path then sees the same event again.
  let consumed = false;
  await act(async () => { handleUserMessageAdmission(event); consumed = resolveClientCommandResult(event); await Promise.resolve(); });
  return consumed;
}

async function expectProtectedInputs(fixture: Fixture) {
  const state = useAppStore.getState(), expected = fixture.protectedInputs;
  expect(state.conversationId).toBe(expected.activeOwner);
  expect(composerDraftOf(state)).toEqual(expected.active);
  expect(composerDraftOf(state.conversationWorkbenchStates[expected.hiddenOwner])).toEqual(expected.hidden);
  expect(state.workspaceComposerDrafts[fixture.hiddenWorkspaceKey]).toBe(expected.workspace);
  for (const draft of [composerDraftOf(state), state.conversationWorkbenchStates[expected.hiddenOwner], expected.workspace]) {
    expect(await draft.attachments[0].localFile!.text()).toBe(`${draft.attachments[0].name.slice(0, -4)} unsaved file bytes`);
  }
}

beforeEach(async () => {
  await waitComposerDraftRecovery();
  resetPendingUserMessagesForTests(); resetPendingUserMessageEditsForTests(); resetPendingCommandResultsForTests();
  previousRuntime = window.__MINICODE_RUNTIME__;
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "inline-edit-test-window", remoteHost: { id: HOST_ID, displayName: "Connected test host",
    kind: "ssh", platform: "linux", home: "/home/test", generation: "test-generation" } };
  vi.stubGlobal("File", NativeFile);
  editorViews = new WeakMap(); completedFormats = []; packets = [];
  const originalFocus = EditorView.prototype.focus;
  vi.spyOn(EditorView.prototype, "focus").mockImplementation(function (this: EditorView) {
    editorViews.set(this.dom, this); return originalFocus.call(this);
  });
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  const originalPut = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (value, key) {
    const request = originalPut.call(this, value, key);
    if (this.transaction.db.name === FORMATS_DATABASE) this.transaction.addEventListener("complete", () => {
      completedFormats.push({ key: key!, value });
    }, { once: true });
    return request;
  });
  transport.send.mockReset().mockImplementation(command => {
    if (command.type === "user_message") packets.push({ command, formatAtSend: completedFormats.find(format =>
      JSON.stringify(format.key) === JSON.stringify([HOST_ID, command.user_message_id]))?.value });
    return true;
  });
  registerWebSocketSender(transport.send);
  useAppStore.setState({ ...initial, appMode: "cowork", activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {},
    conversationWorkbenchStates: {}, conversationAgentStates: {}, conversationRecallTruncations: {}, conversationHistoryPages: {},
    conversationHydration: {}, retainedComposerInputs: {}, pendingProviderProgress: {}, turnDiffs: {}, sideChats: {},
    pendingConversationSwitchId: null, pendingConversationCreateId: null, pendingPermissionModeChanges: {},
    composerDraftsReady: true, composerDraftStorageError: null, isConnected: true, serverReady: true, isStreaming: false,
    runtimeSession: null, pendingApproval: null, approvalQueue: [], pendingDiffReview: null, diffReviewQueue: [], pendingAskUser: null, askUserQueue: [],
    composerPlainTextMode: false, sendShortcut: "enter", editorTabs: [], activeTabPath: null, activeEditorPath: null }, true);
});

afterEach(async () => {
  cleanup();
  resetPendingCommandResultsForTests();
  await Promise.resolve();
  resetPendingUserMessagesForTests(); resetPendingUserMessageEditsForTests(); registerWebSocketSender(null);
  await flushComposerDrafts();
  for (const db of openedDatabases) db.close();
  openedDatabases.clear();
  for (const owner of readingOwners) releaseConversationReadingState(owner);
  readingOwners.clear();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (previousRuntime === undefined) delete window.__MINICODE_RUNTIME__;
  else window.__MINICODE_RUNTIME__ = previousRuntime;
});

describe("ordinary user-message inline edit through the real input and admission owners", () => {
  it("shares the latest prompt across cells but rechecks thinking on each new assistant snapshot", async () => {
    const f = await fixture();
    const read = vi.fn(() => "user" as const);
    const readTurn = vi.fn(() => "prior");
    const prior = { ...f.original, id: "earlier", get turnId() { return readTurn(); }, get role() { return read(); } };
    const messages = [prior, ...f.messages,
      { ...f.original, id: "queued", queueState: "queued" as const },
      { ...f.original, id: "cancelled", queueState: "cancelled" as const },
      { ...f.original, id: "async", asyncRequestId: "ask" }];
    useAppStore.setState({ messages });
    const select = (message = f.original) => editableUserMessage(useAppStore.getState(), f.owner, message.id, message.turnId);
    expect(select(prior)).toBeUndefined();
    expect(select()).toBe(f.original);
    read.mockClear();
    readTurn.mockClear();
    for (let i = 0; i < 12; i++) expect(select()).toBe(f.original);
    expect(read).not.toHaveBeenCalled();
    expect(readTurn).not.toHaveBeenCalled();
    const thinking = messages.slice();
    thinking[2] = { ...messages[2], isThinkingStreaming: true };
    inheritMessageTopology(messages, thinking, 2);
    useAppStore.setState({ messages: thinking });
    expect(select()).toBeUndefined();
    useAppStore.setState({ messages, isStreaming: true });
    expect(select()).toBeUndefined();
    useAppStore.setState({ isStreaming: false });
    expect(select()).toBe(f.original);
  });

  it("checks the live owner before reading a hidden or side conversation", async () => {
    const f = await fixture({ hidden: true });
    const { owner, original, messages } = f;
    const select = () => editableUserMessage(useAppStore.getState(), owner, original.id, original.turnId);
    const read = vi.fn(useAppStore.getState().getVisibleMessages);
    useAppStore.setState({ getVisibleMessages: read, conversationStreaming: { [owner]: true } });
    expect(select()).toBeUndefined();
    const side = { id: owner, messages, isStreaming: true, draft: "", attachments: [] };
    useAppStore.setState({ sideChats: { [owner]: side }, conversationStreaming: { [owner]: false } });
    expect(select()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    useAppStore.setState({ sideChats: { [owner]: { ...side, isStreaming: false } },
      conversationStreaming: { [owner]: true }, isStreaming: true });
    expect(select()).toBe(original);
  });

  it("never falls back to an older prompt when the latest user message is protected", async () => {
    const { owner, original, messages } = await fixture();
    for (const extra of [{ deliveryStatus: "sending" }, { messageSource: { kind: "scheduled_task" } },
      { messageSource: { kind: "codex_delegation", sourceThreadId: "source" } }, { content: "Please implement the plan." }] as const) {
      const latest = { ...original, ...extra, id: "next", turnId: "next-turn" };
      useAppStore.setState({ messages: [...messages, latest] });
      for (const row of [original, latest]) expect(editableUserMessage(useAppStore.getState(), owner, row.id, row.turnId)).toBeUndefined();
    }
  });

  it.each([
    { savedFormat: "plain", globalPlain: false, expected: "plain" },
    { savedFormat: "markdown", globalPlain: true, expected: "markdown" },
    { savedFormat: null, globalPlain: false, expected: "markdown" },
    { savedFormat: null, globalPlain: true, expected: "plain" },
  ] as const)("pins $expected for saved=$savedFormat and opposite global=$globalPlain, then persists it before sending", async ({ savedFormat, globalPlain, expected }) => {
    const f = await fixture({ savedFormat, globalPlain, raw: { content: "**saved message**" } });
    useAppStore.setState({ composerPlainTextMode: globalPlain });
    const mounted = mount(f);
    if (savedFormat === null) expect(mounted.container.querySelector(".user-cell-wrap")).toBeNull();
    await screen.findByRole("button", { name: "编辑消息", exact: true });
    const bubble = mounted.container.querySelector(".user-cell-bubble")!;
    expect(Boolean(bubble.querySelector("strong"))).toBe(expected === "markdown");
    const input = await beginEdit(), view = viewOf(input);
    expect(input.getAttribute("data-plain")).toBe(String(expected === "plain"));
    expect(Boolean(input.querySelector("strong"))).toBe(expected === "markdown");
    expect(draftOf(f).format).toBe(expected);
    expect([...mounted.container.querySelectorAll("[data-user-message-edit] button")].map(button => button.textContent)).toEqual(["取消", "发送"]);
    await act(() => useAppStore.getState().setComposerPlainTextMode(!globalPlain));
    expect(viewOf(screen.getByRole("textbox", { name: "编辑消息" }))).toBe(view);
    expect(input.getAttribute("data-plain")).toBe(String(expected === "plain"));
    replaceText(input, "**edited message**");
    expect(Boolean(input.querySelector("strong"))).toBe(expected === "markdown");
    fireEvent.click(screen.getByRole("button", { name: "发送", exact: true }));
    const sent = await packet();
    expect(sent.formatAtSend).toBe(expected);
    expect(sent.command).toMatchObject({ content: "**edited message**", display_content: "**edited message**",
      conversation_id: f.owner, retry_from_message_id: f.original.id, turn_trigger: "edit_user_message" });
    expect(sent.command.user_message_id).not.toBe(f.original.id);
    expect(await diskFormat(HOST_ID, sent.command.user_message_id!)).toBe(expected);
    expect(await diskFormat(HOST_ID, f.original.id)).toBe(savedFormat ?? undefined);
    expect(await readLocalUserMessageFormat(HOST_ID, sent.command.user_message_id!)).toBe(expected);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(f.preferences.has(f.editKey)).toBe(false);
    expect(messagesOf(f).map(message => message.id)).toEqual([sent.command.user_message_id]);
    expect(Boolean(mounted.container.querySelector(".user-cell-bubble strong"))).toBe(expected === "markdown");
    await expectProtectedInputs(f);
  });

  it("renders native plain code and explicit links through the real Cell, then retries the pinned literal editor", async () => {
    const inlineCode = "inline [inside](https://example.com/inside-code)";
    const fencedCode = 'const source = "[fenced](https://example.com/fenced-code)";';
    let plainText = "";
    const f = await fixture({ savedFormat: "plain", globalPlain: false, raw: workspaceRoot => {
      plainText = ["**literal bold** and _literal emphasis_ &amp;", `inline: \`${inlineCode}\``,
        `[existing-authored.ts](${workspaceRoot}/existing-authored.ts)`, "[Docs](https://example.com/inline-edit-docs)",
        "```ts", fencedCode, "```"].join("\n");
      return { content: plainText };
    } });
    const revision = plainText.replace("literal bold", "literal revision");
    const mounted = mount(f);
    await screen.findByRole("button", { name: "编辑消息", exact: true });
    const expectPlainBubble = (literal: string) => {
      const bubble = mounted.container.querySelector(".user-cell-bubble")!;
      expect(bubble.querySelector("strong, em")).toBeNull();
      expect(bubble.textContent).toContain(`**${literal}** and _literal emphasis_ &amp;`);
      // W7FE1-04: plain user messages preserve literal code delimiters while preventing links inside code spans/fences.
      expect(bubble.textContent).toContain(`\`${inlineCode}\``);
      expect(bubble.textContent).toContain(`\`\`\`ts\n${fencedCode}\n\`\`\``);
      expect(bubble.querySelector('a[href="https://example.com/inside-code"]')).toBeNull();
      expect(bubble.querySelector('a[href="https://example.com/fenced-code"]')).toBeNull();
      expect(bubble.textContent).toContain("existing-authored.ts");
      expect(bubble.textContent).not.toContain(`[existing-authored.ts](${f.root}/existing-authored.ts)`);
      expect(bubble.textContent).toContain("[Docs](https://example.com/inline-edit-docs)");
      expect(bubble.querySelector('a[href="https://example.com/inline-edit-docs"]')).toBeNull();
    };
    expectPlainBubble("literal bold");
    const input = await beginEdit();
    expect(input.getAttribute("data-plain")).toBe("true");
    expect(input.querySelector("strong, em, pre, code, a")).toBeNull();
    expect(draftOf(f).message).toBe(plainText);
    expect(draftOf(f).format).toBe("plain");
    replaceText(input, revision);
    expect(draftOf(f).message).toBe(revision);
    enter(input);
    const sent = await packet();
    expect(sent.formatAtSend).toBe("plain");
    expect(sent.command).toMatchObject({ content: revision, display_content: revision, conversation_id: f.owner,
      retry_from_message_id: f.original.id, turn_trigger: "edit_user_message" });
    expect(await diskFormat(HOST_ID, sent.command.user_message_id!)).toBe("plain");
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(f.preferences.has(f.editKey)).toBe(false);
    expectPlainBubble("literal revision");
    await expectProtectedInputs(f);
  });

  it.each(["plain", "markdown"] as const)("commits actual DOM composition in %s without sending candidate, keyCode 229 or Safari confirmation Enter", async format => {
    const f = await fixture({ savedFormat: format }); mount(f);
    const input = await beginEdit();
    replaceText(input, "typed seed");
    typeIntoParagraph(input, "typed directly");
    await waitFor(() => expect(draftOf(f).message).toBe("typed directly"));
    enter(input, { keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    fireEvent.compositionStart(input);
    typeIntoParagraph(input, "中文候选", "insertCompositionText");
    enter(input, { isComposing: true, keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(packets).toHaveLength(0);
    expect(screen.getByRole("textbox", { name: "编辑消息" })).toBe(input);
    typeIntoParagraph(input, "中文确认", "insertCompositionText");
    fireEvent.compositionEnd(input, { data: "中文确认" });
    enter(input);
    expect(packets).toHaveLength(0);
    await waitFor(() => expect(draftOf(f).message).toBe("中文确认"));
    enter(input);
    const sent = await packet();
    expect(sent.command.display_content).toBe("中文确认");
    expect(sent.formatAtSend).toBe(format);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(f.preferences.has(f.editKey)).toBe(false);
    await expectProtectedInputs(f);
  });

  it.each([
    { shortcut: "enter", content: "one line", split: "shift", modifier: false },
    { shortcut: "mod-enter", content: "one line", split: "bare", modifier: true },
    { shortcut: "cmdIfMultiline", content: "one line", split: "none", modifier: false },
    { shortcut: "cmdIfMultiline", content: "first\nsecond", split: "bare", modifier: true },
  ] as const)("uses the actual PM newline and $shortcut submit boundary for $content", async ({ shortcut, content, split, modifier }) => {
    const f = await fixture({ raw: { content } });
    useAppStore.getState().setSendShortcut(shortcut); mount(f);
    const input = await beginEdit(), view = viewOf(input), paragraphs = view.state.doc.childCount;
    if (split !== "none") {
      enter(input, split === "shift" ? { shiftKey: true } : {});
      expect(view.state.doc.childCount).toBe(paragraphs + 1);
      expect(draftOf(f).message).toContain("\n");
      expect(packets).toHaveLength(0);
    }
    const submitted = draftOf(f).message.trim();
    enter(input, modifier ? { metaKey: true } : {});
    const sent = await packet();
    expect(sent.command.display_content).toBe(submitted);
    expect(sent.command.retry_from_message_id).toBe(f.original.id);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(f.preferences.has(f.editKey)).toBe(false);
    await expectProtectedInputs(f);
  });

  it.each(["button", "Escape"] as const)("cancels a real empty inline document with $0 while preserving transcript and all composer inputs", async cancel => {
    const f = await fixture(); mount(f);
    const input = await beginEdit(); replaceText(input, "");
    expect(viewOf(input).state.doc.textContent).toBe("");
    expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    enter(input);
    expect(packets).toHaveLength(0);
    if (cancel === "button") fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    else fireEvent.keyDown(input, { key: "Escape", keyCode: 27 });
    expect(f.preferences.has(f.editKey)).toBe(false);
    expect(screen.queryByRole("textbox", { name: "编辑消息" })).toBeNull();
    expect(messagesOf(f)).toEqual(f.messages);
    await expectProtectedInputs(f);
  });

  it.each([
    { outcome: "rejected", data: { admitted: false }, level: "error" },
    { outcome: "cancelled", data: { cancelled: true }, level: "warning" },
    { outcome: "unknown", data: { native_completion: "unknown" }, level: "success" },
  ] as const)("retains the real inline draft on $outcome and clears an unknown outcome only after late canonical admission", async ({ outcome, data, level }) => {
    const f = await fixture(); mount(f);
    const input = await beginEdit(); replaceText(input, "unconfirmed authored revision");
    const captured = draftOf(f);
    fireEvent.click(screen.getByRole("button", { name: "发送", exact: true }));
    const sent = await packet();
    expect(messagesOf(f)).toEqual(f.messages);
    expect(clientCommandIsAwaitingReceipt(sent.command.client_command_id!)).toBe(true);
    act(() => notifyClientCommandReceived(sent.command.client_command_id!));
    expect(clientCommandIsAwaitingReceipt(sent.command.client_command_id!)).toBe(false);
    expect(draftOf(f).document).toBe(captured.document);
    expect(await deliver(sent.command, data, level, `${outcome} fixture receipt`)).toBe(true);
    await waitFor(() => expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole("textbox", { name: "编辑消息" })).toBe(input);
    expect(draftOf(f).message).toBe(captured.message);
    expect(draftOf(f).document).toBe(captured.document);
    expect(messagesOf(f)).toEqual(f.messages);
    await expectProtectedInputs(f);
    if (outcome === "unknown") {
      expect(await deliver(sent.command, { admitted: true })).toBe(false);
      expect(f.preferences.has(f.editKey)).toBe(false);
      expect(messagesOf(f).map(message => message.id)).toEqual([sent.command.user_message_id]);
    }
  });

  it("keeps submitted and received separate from admission, then clears after a real selection-only transaction without a second send", async () => {
    const f = await fixture(); mount(f);
    const input = await beginEdit(); replaceText(input, "selection-only submitted draft");
    const submitted = draftOf(f), view = viewOf(input);
    enter(input);
    const sent = await packet();
    expect(clientCommandIsAwaitingReceipt(sent.command.client_command_id!)).toBe(true);
    expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "取消", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    act(() => notifyClientCommandReceived(sent.command.client_command_id!));
    expect(f.preferences.has(f.editKey)).toBe(true);
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 6))));
    const selected = draftOf(f);
    expect(selected).not.toBe(submitted);
    expect(selected.document).toBe(submitted.document);
    expect(selected.message).toBe(submitted.message);
    expect(selected.selection).not.toEqual(submitted.selection);
    enter(input); enter(input, { repeat: true });
    await act(async () => { expect(await diskFormat(HOST_ID, sent.command.user_message_id!)).toBe("plain"); });
    expect(packets).toHaveLength(1);
    expect(messagesOf(f)).toEqual(f.messages);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    // The row also disappears when the retry cuts history. Inspect its real
    // reading owner so hiding the editor cannot masquerade as draft cleanup.
    expect(f.preferences.has(f.editKey)).toBe(false);
    expect(messagesOf(f).map(message => message.id)).toEqual([sent.command.user_message_id]);
    await expectProtectedInputs(f);
  });

  it.each(["new text", "text round trip", "cancel and reopen"] as const)("preserves a newer PM document and selection after old admission: $0", async change => {
    const f = await fixture(); mount(f);
    let input = await beginEdit(); replaceText(input, "submitted revision");
    const submitted = draftOf(f), originalView = viewOf(input);
    enter(input);
    const sent = await packet();
    if (change === "new text") replaceText(input, "newer unsent revision");
    else if (change === "text round trip") {
      act(() => originalView.dispatch(originalView.state.tr.insertText("x", 1)));
      act(() => originalView.dispatch(originalView.state.tr.delete(1, 2)));
      expect(draftOf(f).message).toBe(submitted.message);
      expect(originalView.state.doc.toJSON()).toEqual(submitted.document!.document);
    } else {
      fireEvent.keyDown(input, { key: "Escape", keyCode: 27 });
      expect(f.preferences.has(f.editKey)).toBe(false);
      input = await beginEdit(); replaceText(input, submitted.message);
      expect(viewOf(input)).not.toBe(originalView);
    }
    const newerView = viewOf(input);
    act(() => newerView.dispatch(newerView.state.tr.setSelection(TextSelection.create(newerView.state.doc, 2, 5))));
    const newer = draftOf(f);
    expect(newer.document).not.toBe(submitted.document);
    expect(newer.selection).toMatchObject({ start: 1, end: 4 });
    expect(packets).toHaveLength(1);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(f.preferences.has(f.editKey)).toBe(true);
    expect(draftOf(f)).toBe(newer);
    expect(draftOf(f).document).toBe(newer.document);
    expect(draftOf(f).selection).toEqual(newer.selection);
    expect(messagesOf(f).map(message => message.id)).toEqual([sent.command.user_message_id]);
    await expectProtectedInputs(f);
  });

  it("restores the real rich document, selection and format after row eviction and actual conversation switches, then submits its original owner", async () => {
    const f = await fixture({ savedFormat: "markdown", globalPlain: true });
    useAppStore.setState({ composerPlainTextMode: true });
    let mounted = mount(f), input = await beginEdit();
    replaceText(input, "# Draft title\n\n**keep rich** tail");
    expect(input.querySelector("strong")).toBeTruthy();
    const originalView = viewOf(input);
    act(() => originalView.dispatch(originalView.state.tr.setSelection(TextSelection.create(originalView.state.doc, 2, 5))));
    const saved = draftOf(f), document = originalView.state.doc.toJSON(), selection = originalView.state.selection.toJSON();
    mounted.unmount();
    mounted = mount(f); input = await screen.findByRole("textbox", { name: "编辑消息" });
    expect(viewOf(input)).not.toBe(originalView);
    expect(viewOf(input).state.doc.toJSON()).toEqual(document);
    expect(viewOf(input).state.selection.toJSON()).toEqual(selection);
    expect(draftOf(f).format).toBe("markdown");
    mounted.unmount();
    act(() => useAppStore.getState().applyConversationSwitched({ conversationId: f.otherOwner }));
    mounted = render(<Transcript conversationId={f.otherOwner} workspaceRoot={f.otherRoot} />);
    await screen.findByRole("button", { name: "编辑消息", exact: true });
    expect(screen.queryByRole("textbox", { name: "编辑消息" })).toBeNull();
    const otherTurn = projectMessagesToTurns(f.otherMessages, false, f.otherRoot)[0];
    expect(turnReadingState(f.otherOwner, otherTurn.id).has(f.editKey)).toBe(false);
    expect(composerDraftOf(useAppStore.getState())).toEqual(f.otherDraft);
    expect(composerDraftOf(useAppStore.getState().conversationWorkbenchStates[f.owner])).toEqual(f.mainDraft);
    mounted.unmount();
    act(() => useAppStore.getState().applyConversationSwitched({ conversationId: f.owner }));
    mounted = mount(f); input = await screen.findByRole("textbox", { name: "编辑消息" });
    expect(viewOf(input).state.doc.toJSON()).toEqual(document);
    expect(viewOf(input).state.selection.toJSON()).toEqual(selection);
    expect(input.getAttribute("data-plain")).toBe("false");
    expect(input.querySelector("strong")).toBeTruthy();
    expect(draftOf(f).message).toBe(saved.message);
    fireEvent.click(screen.getByRole("button", { name: "发送", exact: true }));
    const sent = await packet();
    expect(sent.command).toMatchObject({ conversation_id: f.owner, workspace_root: f.root,
      display_content: saved.message, retry_from_message_id: f.original.id });
    expect(sent.formatAtSend).toBe("markdown");
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(f.preferences.has(f.editKey)).toBe(false);
    await expectProtectedInputs(f);
  });

  it("submits a hidden conversation's editor to its real owner without modifying the active transcript or main and hidden composer inputs", async () => {
    const f = await fixture({ hidden: true }); mount(f);
    const input = await beginEdit(); replaceText(input, "hidden owner authored revision");
    enter(input);
    const sent = await packet();
    expect(sent.command).toMatchObject({ conversation_id: f.owner, workspace_root: f.root,
      retry_from_message_id: f.original.id, turn_trigger: "edit_user_message", display_content: "hidden owner authored revision" });
    expect(useAppStore.getState().messages).toEqual(f.otherMessages);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(useAppStore.getState().messages).toEqual(f.otherMessages);
    expect(useAppStore.getState().conversationMessages[f.owner].map(message => message.id)).toEqual([sent.command.user_message_id]);
    expect(f.preferences.has(f.editKey)).toBe(false);
    await expectProtectedInputs(f);
  });

  it.each(["template LF", "template CRLF", "attachment-only", "attachment-only empty submit", "empty Diff request", "review request"] as const)
  ("hydrates the public $0 envelope and sends an actual inline retry with its durable context", async kind => {
    const replacement = kind === "attachment-only empty submit" ? "" : "new authored 中文 request";
    const newline = kind === "template CRLF" ? "\r\n" : "\n";
    const quote: ComposerQuote = { id: "quoted-answer", role: "assistant", content: "quoted answer\nsecond line" };
    const context: MessageContextRef = { kind: "file", name: "selected.ts", path: "/source/selected.ts",
      range: { startLineNumber: 3, startColumn: 2, endLineNumber: 7, endColumn: 1 } };
    const prefix = `File reference: /source/selected.ts${newline}${newline}Quoted Assistant message:${newline}quoted answer${newline}second line${newline}${newline}`;
    const originalBody = "/prompts:stored old authored request";
    let refs: MessageContextRef[] = [context], display = originalBody;
    let submitted: string | undefined = prefix + originalBody;
    let backend = prefix + "Expanded stored template\nold authored request", expected = prefix + replacement;
    let codeReview: BackendTranscriptMessage["code_review"];
    if (kind === "attachment-only" || kind === "attachment-only empty submit") {
      display = ""; submitted = undefined; backend = prefix.trimEnd();
      expected = replacement ? backend + "\n\n" + replacement : backend;
    }
    if (kind === "empty Diff request") {
      const comment: DiffComment = { type: "comment", content: [{ content_type: "text", text: "keep this selected range" }],
        position: { path: "src/selected.ts", side: "right", line: 7, start_line: 3 }, localDiffHunk: "@@ -3,1 +3,1 @@\n-old\n+new" };
      refs = [{ kind: "diff_comment", name: "selected.ts", path: comment.position.path, comment }];
      display = ""; submitted = undefined; backend = formatDiffCommentsPrompt("", [comment]);
      expected = formatDiffCommentsPrompt(replacement, [comment]);
    }
    if (kind === "review request") {
      codeReview = { mode: "uncommitted", cwd: "/review-source", gitRoot: "/review-source" };
      display = "original review request";
      submitted = "saved pre-review request envelope\n\n" + display;
      backend = "Prepared code review context\n\n" + display;
      expected = "Prepared code review context\n\n" + replacement;
    }
    const attachment = { id: "durable-text", artifact_id: "durable-artifact", kind: "document", file_name: "selected.txt",
      media_type: "text/plain", size_bytes: 17, input_source: "pasted_text", source_char_count: 17, dataUrl: "blob:old-session-preview" };
    const f = await fixture({ raw: { content: backend, display_content: display, submitted_content: submitted,
      code_review: codeReview, context_refs: refs, quoted_message: kind === "empty Diff request" ? null : quote, attachments: [attachment] } });
    expect(f.original.submittedContent).toBe(submitted);
    expect(f.original.backendContent).toBe(backend);
    const mounted = mount(f), input = await beginEdit();
    expect(mounted.container.querySelector(".user-cell-files")!.textContent).toContain("selected.txt");
    expect(draftOf(f).message).toBe(display);
    replaceText(input, replacement);
    expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(false);
    enter(input);
    const sent = await packet();
    expect(sent.command).toMatchObject({ content: expected, display_content: replacement, conversation_id: f.owner,
      retry_from_message_id: f.original.id, turn_trigger: "edit_user_message", context_refs: refs,
      quoted_message: kind === "empty Diff request" ? null : quote,
      attachments: [{ id: "durable-text", artifact_id: "durable-artifact", file_name: "selected.txt", media_type: "text/plain",
        input_source: "pasted_text", source_char_count: 17 }] });
    expect(sent.command.user_message_id).not.toBe(f.original.id);
    expect(sent.formatAtSend).toBe("plain");
    expect(await diskFormat(HOST_ID, sent.command.user_message_id!)).toBe("plain");
    expect(messagesOf(f)).toEqual(f.messages);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    const admitted = messagesOf(f)[0];
    expect(admitted).toMatchObject({ id: sent.command.user_message_id, content: replacement, backendContent: expected,
      contextRefs: refs, attachmentRefs: [{ artifactId: "durable-artifact", inputSource: "pasted_text", sourceCharCount: 17 }] });
    expect(admitted.attachmentRefs![0].dataUrl).toBeUndefined();
    if (kind === "review request") expect(admitted.codeReview).toEqual(codeReview);
    expect(f.preferences.has(f.editKey)).toBe(false);
    await expectProtectedInputs(f);
  });

  it("preserves pending edit state across remounts and blocks duplicate submit or cancel until admission settles", async () => {
    const f = await fixture(), mounted = mount(f), input = await beginEdit();
    replaceText(input, "submitted once before switch");
    fireEvent.click(screen.getByRole("button", { name: "发送", exact: true }));
    const sent = await packet();
    expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "发送", exact: true }).getAttribute("aria-busy")).toBe("true");
    expect((screen.getByRole("button", { name: "取消", exact: true }) as HTMLButtonElement).disabled).toBe(true);

    // Switching away unmounts the pending editor; the other conversation's editor stays interactive.
    mounted.rerender(<Transcript conversationId={f.otherOwner} workspaceRoot={f.otherRoot} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "编辑消息" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
    const otherInput = await waitFor(() => screen.getByRole("textbox", { name: "编辑消息" }));
    expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: "发送", exact: true }).getAttribute("aria-busy")).toBeNull();
    expect(otherInput).toBeTruthy();

    // Returning remounts the original editor with its pending state intact and blocks duplicate sends/cancels.
    mounted.rerender(<Transcript conversationId={f.owner} workspaceRoot={f.root} />);
    const remountedInput = await waitFor(() => screen.getByRole("textbox", { name: "编辑消息" }));
    const remountedSend = screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement;
    const remountedCancel = screen.getByRole("button", { name: "取消", exact: true }) as HTMLButtonElement;
    expect(remountedSend.disabled).toBe(true);
    expect(remountedSend.getAttribute("aria-busy")).toBe("true");
    expect(remountedCancel.disabled).toBe(true);

    fireEvent.click(remountedSend);
    enter(remountedInput);
    await Promise.resolve();
    expect(packets).toHaveLength(1);
    expect(f.preferences.has(f.editKey)).toBe(true);

    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    expect(packets).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "编辑消息" })).toBeNull());
    await expectProtectedInputs(f);
  });

  it("re-enables a remounted inline edit when admission is rejected", async () => {
    const f = await fixture(), mounted = mount(f), input = await beginEdit();
    replaceText(input, "rejected after remount");
    enter(input);
    const sent = await packet();

    mounted.rerender(<Transcript conversationId={f.otherOwner} workspaceRoot={f.otherRoot} />);
    mounted.rerender(<Transcript conversationId={f.owner} workspaceRoot={f.root} />);
    const remountedSend = await waitFor(() => screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement);
    expect(remountedSend.disabled).toBe(true);

    expect(await deliver(sent.command, { error: "rejected" }, "error", "edit rejected")).toBe(true);
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByRole("button", { name: "取消", exact: true }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.getByRole("button", { name: "发送", exact: true }).getAttribute("aria-busy")).toBeNull();
  });

  it("keeps pasted files private to the inline edit draft and sends merged new attachments and inline @/$ context refs without polluting main composer", async () => {
    const api = await import("../../protocol/api");
    const uploadSpy = vi.spyOn(api, "uploadAttachment").mockImplementation(async (_sid, convId, file) => ({
      artifact_id: "inline-art-1",
      doc_id: "inline-doc-1",
      conversation_id: convId,
      file_name: file.name,
      attachment: {
        id: "inline-att-payload-1",
        kind: "document",
        file_name: file.name,
        media_type: file.type || "text/plain",
        artifact_id: "inline-art-1",
        doc_id: "inline-doc-1",
        size_bytes: file.size,
      },
    }));
    const f = await fixture({
      savedFormat: "markdown",
      raw: {
        content: "original text",
        attachments: [{
          id: "orig-att",
          artifact_id: "orig-art",
          kind: "document",
          file_name: "original.txt",
          media_type: "text/plain",
          size_bytes: 5,
        }],
      },
    });
    mount(f);
    const input = await beginEdit();
    const pastedFile = new File(["inline pasted bytes"], "pasted-note.txt", { type: "text/plain" });
    fireEvent.paste(input, {
      clipboardData: { items: [], files: [pastedFile], types: ["Files"], getData: () => "" },
    });

    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(draftOf(f).attachments?.[0]?.status).toBe("ready"));
    expect(screen.getByText("pasted-note.txt")).toBeTruthy();
    // Main composer draft MUST remain completely untouched!
    await expectProtectedInputs(f);

    // Insert a new inline @file context reference into the edited ProseMirror document.
    const view = viewOf(input);
    const newRef = { kind: "file" as const, name: "added.ts", path: `${f.root}/added.ts` };
    const schema = view.state.schema;
    act(() => {
      view.dispatch(
        view.state.tr
          .insertText(" check ", view.state.doc.content.size - 1)
          .insert(view.state.doc.content.size - 1 + 7, schema.nodes.context_mention.create({ reference: newRef })),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "发送", exact: true }));
    const sent = await packet();
    expect(sent.command.attachments).toEqual(expect.arrayContaining([
      expect.objectContaining({ artifact_id: "orig-art", file_name: "original.txt" }),
      expect.objectContaining({ artifact_id: "inline-art-1", file_name: "pasted-note.txt" }),
    ]));
    expect(sent.command.context_refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "file", name: "added.ts", path: `${f.root}/added.ts` }),
    ]));
    expect(sent.command.content).toContain(`File reference: ${f.root}/added.ts`);
    expect(await deliver(sent.command, { admitted: true })).toBe(true);
    await expectProtectedInputs(f);
  });
});
