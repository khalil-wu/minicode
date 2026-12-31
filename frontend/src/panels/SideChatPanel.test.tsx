/* @vitest-environment jsdom */

import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../stores/types";
import type { SendChatMessageOptions } from "../chat/send-chat-message";
import { File as NativeFile } from "node:buffer";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", {
  configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}));

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  awaitResult: vi.fn(),
  deleteConversation: vi.fn(async () => true),
  sendCommand: vi.fn((_command: unknown) => true),
  sendChatMessage: vi.fn((_options: SendChatMessageOptions): boolean | Promise<boolean> => true),
  promptResponse: vi.fn(async () => ({ type: "command.result", level: "success", message: "", data: {} })),
}));

vi.mock("../protocol/ws-outbox", () => ({
  commandResultSucceeded: (event: { level?: string }) => event.level !== "error" && event.level !== "failed",
  sendClientCommand: mocks.sendCommand,
  sendClientCommandAwaitResult: mocks.awaitResult,
  sendConversationDeleteCommand: mocks.deleteConversation,
  sendPromptResponseCommand: mocks.promptResponse,
}));

vi.mock("../chat/send-chat-message", async (importOriginal) => ({
  ...await importOriginal<typeof import("../chat/send-chat-message")>(),
  sendChatMessage: mocks.sendChatMessage,
}));

vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { showFullAccess: true } }) }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm }));

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

import { useAppStore } from "../stores";
// These cases exercise the supported literal-input mode. Rich editing has its own document/IME suite.
beforeEach(() => useAppStore.setState({ composerPlainTextMode: true }));
vi.mock("../composer/RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));

import { flushComposerDrafts, loadComposerDrafts, resetComposerDraftStorageForTests } from "../stores/composer-drafts";
import { SideChatPanel } from "./SideChatPanel";
import { discardSideChatThread, reopenSideChatThread, markSideChatUnread, openNewSideChat, setSideChatModelSelection, useSideChatMetaStore } from "../chat/open-side-chat";

const successfulCreate = {
  type: "command.result",
  command: "conversation.create",
  level: "info",
  message: "",
  data: {},
};

describe("SideChatPanel server lifecycle", () => {
  it("reserves the newest side turn in its own reply viewport and preserves upstream reading on composer resize", () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("ResizeObserver", class {
      entry: { callback: ResizeObserverCallback; targets: Set<Element> };
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, targets: new Set() }; observers.push(this.entry); }
      observe(target: Element) { this.entry.targets.add(target); }
      disconnect() { this.entry.targets.clear(); }
    });
    const { container } = render(<SideChatPanel />);
    const id = Object.keys(useAppStore.getState().sideChats)[0];
    act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], messages: [
      { id: "old-side-user", role: "user", content: "Earlier task", timestamp: 1, artifacts: [] },
      { id: "old-side-answer", role: "assistant", content: "Earlier reply", timestamp: 2, artifacts: [] },
      { id: "new-side-user", role: "user", content: "New task", timestamp: 3, artifacts: [] },
      { id: "new-side-answer", role: "assistant", content: "", timestamp: 4, artifacts: [], isStreaming: true },
    ], isStreaming: true } } })));
    const scroll = screen.getByRole("log", { name: "侧边对话历史" });
    scroll.style.padding = "20px";
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1300 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 800 });
    const resize = () => act(() => { observers.filter(observer => observer.targets.has(scroll))
      .forEach(observer => observer.callback([{ target: scroll,
        contentRect: { height: scroll.clientHeight - 40 } } as ResizeObserverEntry], {} as ResizeObserver)); });
    resize();
    expect(scroll.style.getPropertyValue("--reply-viewport-height")).toBe("");
    expect(container.querySelector<HTMLElement>('[data-reply-viewport="true"]')!.style.minHeight).toBe("460px");
    expect(container.querySelectorAll('[data-reply-viewport="true"]')).toHaveLength(1);
    expect(container.querySelector('[data-reply-viewport="false"]')?.getAttribute("style")).not.toContain("min-height");
    expect(scroll.scrollTop).toBe(1300);
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    resize();
    expect(container.querySelector<HTMLElement>('[data-reply-viewport="true"]')!.style.minHeight).toBe("360px");
    expect(scroll.scrollTop).toBe(100);
  });
  it("submits side-owned attachments and a precise selection as a follow-up without touching the main composer", async () => {
    useAppStore.setState({ isConnected: true, draft: "main draft" });
    render(<SideChatPanel />);
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalled());
    const range = { startLineNumber: 4, startColumn: 2, endLineNumber: 6, endColumn: 5 };
    act(() => useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [sideId]: {
      ...state.sideChats[sideId], draft: "follow-up", isStreaming: true,
      selectedContext: { text: "selected", source: "source.ts", range, workspaceRoot: "C:/workspace/primary" },
      attachments: [{ id: "side-att", name: "note.txt", type: "text/plain", size: 4, status: "ready", conversationId: sideId, artifactId: "side-file", attachment: { id: "side-file", file_name: "note.txt", artifact_id: "side-file", media_type: "text/plain", kind: "document" } }],
    } } })));
    fireEvent.click(screen.getByRole("button", { name: "排队" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: sideId, allowWhileStreaming: true,
      contextRefs: [expect.objectContaining({ range, path: "source.ts" })], attachments: [expect.objectContaining({ artifact_id: "side-file" })],
    })));
    expect(useAppStore.getState().draft).toBe("main draft");
    expect(useAppStore.getState().attachments).toEqual([]);
    expect(useAppStore.getState().sideChats[sideId].attachments).toEqual([]);
  });

  it("captures alternate side-chat steering before asynchronous attachment preparation", async () => {
    const context = await import("../composer/context-payload");
    let finishContext!: (value: { attachments: []; attachmentRefs: []; notes: string }) => void;
    const preparation = vi.spyOn(context, "buildContextNativeAttachments").mockImplementationOnce(() => new Promise(resolve => { finishContext = resolve; }));
    useAppStore.setState({ isConnected: true, followUpBehavior: "queue", draft: "keep main draft" });
    render(<SideChatPanel />);
    const id = Object.keys(useAppStore.getState().sideChats)[0];
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalled());
    act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], draft: "side direction", isStreaming: true,
      messages: [{ id: "original-side-answer", turnId: "original-side-turn", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true }] } } })));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "侧边对话消息" }), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(preparation).toHaveBeenCalled());
    act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id],
      messages: [{ id: "later-side-answer", turnId: "later-side-turn", role: "assistant", content: "new work", artifacts: [], timestamp: 2, isStreaming: true }] } } })));
    await act(async () => finishContext({ attachments: [], attachmentRefs: [], notes: "" }));
    expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: id, busyBehavior: "steer", expectedTurnId: "original-side-turn" }));
    expect(useAppStore.getState().draft).toBe("keep main draft");
    preparation.mockRestore();
  });

  it.each([true, false])("keeps the side draft until a delayed submission returns %s", async (accepted) => {
    let finishSend!: (value: boolean) => void;
    mocks.sendChatMessage.mockImplementationOnce(options => new Promise(resolve => { finishSend = value => {
      if (value) options.onModelAccepted?.();
      resolve(value);
    }; }));
    useAppStore.setState({ isConnected: true, draft: "main unsent draft" });
    render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalled());
    const id = Object.keys(useAppStore.getState().sideChats)[0];
    act(() => useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], draft: "side requested task" } } })));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalled());
    expect(useAppStore.getState().sideChats[id].draft).toBe("side requested task");
    await act(async () => { finishSend(accepted); });

    expect(useAppStore.getState().sideChats[id].draft).toBe(accepted ? "" : "side requested task");
    expect(useAppStore.getState().draft).toBe("main unsent draft");
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.confirm.mockResolvedValue(true);
    useSideChatMetaStore.setState({ efforts: {}, modelSelections: {} });
    mocks.sendChatMessage.mockImplementation(options => {
      options.onModelAccepted?.();
      return true;
    });
    mocks.awaitResult.mockImplementation(async (command) => ({ ...successfulCreate, data: { conversation_id: command.conversation_id, side_chat_transcript: [] } }));
    useAppStore.setState({
      sideChats: {}, conversations: [],
      activeSideChatId: null,
      sideChatPendingContext: null,
      isConnected: false,
      permissionMode: "confirm",
      workingDirectory: "C:/workspace/primary",
      sendShortcut: "enter",
      conversationId: "main-conversation",
      messages: [],
      attachments: [],
      isStreaming: false,
      viewMode: "normal",
      pendingApproval: null,
      approvalQueue: [],
      pendingAskUser: null,
      askUserQueue: [],
      pendingDiffReview: null,
      diffReviewQueue: [],
      turnDiffs: {},
      runtimeSession: null,
    });
  });

  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("forks the captured main context into an inactive side owner and never puts a shortened main transcript into the user's message", async () => {
    const mainMessages: ChatMessage[] = [{ id: "main-question", role: "user", content: "Main context that must be inherited by the backend", timestamp: 1, artifacts: [] }];
    useAppStore.setState({ isConnected: true, isStreaming: true, messages: mainMessages, draft: "Main draft" });
    const id = openNewSideChat({ conversationId: "main-conversation", workspaceRoot: "C:/workspace/primary", permissionMode: "confirm" });
    render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "conversation.create", conversation_id: id, conversation_type: "side_chat", source_conversation_id: "main-conversation", activate: false,
    }), "conversation.create"));
    expect(useAppStore.getState().sideChats[id].inheritedContext).toBeUndefined();
    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "My side question" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: id, displayContent: "My side question", backendContent: "My side question" })));
    expect(useAppStore.getState().messages).toBe(mainMessages);
    expect(useAppStore.getState().isStreaming).toBe(true);
    expect(useAppStore.getState().draft).toBe("Main draft");
  });

  it("loads the docked Quick Chat transcript without creating a new side conversation", async () => {
    const api = await import("../protocol/api");
    const socket = await import("../hooks/useWebSocket");
    const session = vi.spyOn(socket, "getWebSocket").mockReturnValue({ sessionId: "mini-owner" } as ReturnType<typeof socket.getWebSocket>);
    const id = "quick-docked";
    const read = vi.spyOn(api, "fetchWithTimeout").mockImplementation(async input => {
      expect(new URL(String(input)).pathname).toBe(`/api/conversations/${id}/messages`);
      return Response.json({ conversation_id: id, transcript: [{ id: "answer", role: "assistant", content: "Docked reply", timestamp: 1 }],
        transcript_page: { total_messages: 1, has_more: false, before_message_id: "" } });
    });
    try {
      useAppStore.setState({ isConnected: true, conversations: [{ id, title: "Quick", workspaceRoot: "/other" }], draft: "Keep main draft" });
      reopenSideChatThread(id, { dockQuickChat: true });
      const view = render(<SideChatPanel />);
      expect(await screen.findByText("Docked reply")).toBeTruthy();
      expect(useAppStore.getState().draft).toBe("Keep main draft");
      expect(mocks.awaitResult).not.toHaveBeenCalled();
      view.rerender(<SideChatPanel active={false} />);
      await act(async () => { expect(await discardSideChatThread(id, { closingTab: true })).toBe(true); });
      expect(mocks.deleteConversation).not.toHaveBeenCalled();
    } finally { session.mockRestore(); read.mockRestore(); }
  });

  it.each([false, true])("opens paged attached history and closes its tab without create or delete (retry: %s)", async retry => {
    const api = await import("../protocol/api");
    const socket = await import("../hooks/useWebSocket");
    const session = vi.spyOn(socket, "getWebSocket").mockReturnValue({ sessionId: "original-session" } as ReturnType<typeof socket.getWebSocket>);
    const id = retry ? "side-attached-retry" : "side-attached-cold";
    let repeatPage = retry;
    const read = vi.spyOn(api, "fetchWithTimeout").mockImplementation(async input => {
      const url = new URL(String(input));
      expect(url.pathname).toBe(`/api/conversations/${id}/messages`);
      expect(url.searchParams.get("session_id")).toBe("original-session");
      const older = url.searchParams.get("before_message_id") === "side-answer";
      const previous = older && !repeatPage;
      if (older) repeatPage = false;
      return Response.json({ conversation_id: id, transcript: previous ? [
        { id: "main-user", role: "user", content: "Parent only", timestamp: 1 },
        { id: "side-user", role: "user", content: "Actual side question", timestamp: 2 },
      ] : [{ id: "side-answer", role: "assistant", content: "Attached answer", timestamp: 3 }],
      transcript_page: { total_messages: 3, has_more: !previous, before_message_id: previous ? "" : "side-answer" } });
    });
    try {
      useAppStore.setState({ isConnected: true, conversations: [{ id, title: "Attached", updatedAt: "", conversationType: "main",
        revision: 7, attachedToThreadId: "main-conversation", parentMessageIndex: 0, workspaceRoot: "C:/workspace/primary" }],
        draft: "Keep main draft" });
      reopenSideChatThread(id);
      const view = render(<SideChatPanel />, { wrapper: StrictMode });
      expect(view.container.querySelectorAll("[data-side-chat-workspace]")).toHaveLength(1);
      expect(screen.getAllByRole("textbox", { name: "侧边对话消息" })).toHaveLength(1);
      if (retry) {
        const button = await screen.findByRole("button", { name: "重试创建" });
        expect(read).toHaveBeenCalledTimes(2);
        expect(useAppStore.getState().sideChats[id].messages).toEqual([]);
        expect(useAppStore.getState().draft).toBe("Keep main draft");
        fireEvent.click(button);
      }
      await screen.findByText("Attached answer");
      expect(useAppStore.getState().sideChats[id].messages.map(message => message.id)).toEqual(["side-user", "side-answer"]);
      expect(screen.queryByText("Parent only")).toBeNull();
      expect(read).toHaveBeenCalledTimes(retry ? 4 : 2);
      expect(mocks.awaitResult).not.toHaveBeenCalled();
      view.rerender(<SideChatPanel active={false} />);
      await act(async () => { expect(await discardSideChatThread(id, { closingTab: true })).toBe(true); });
      view.unmount();
      expect(useAppStore.getState().sideChats[id]).toMatchObject({ tabClosed: true, hasHistory: true });
      expect(useAppStore.getState().draft).toBe("Keep main draft");
      expect(mocks.awaitResult).not.toHaveBeenCalled();
      expect(mocks.deleteConversation).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      session.mockRestore();
    }
  });

  it("retains one composer and independent drafts per sibling when the layout effect replays", () => {
    const ids = ["sibling-a", "sibling-b"];
    useAppStore.setState({ conversations: ids.map(id => ({ id, title: id, updatedAt: "", attachedToThreadId: "main-conversation" })) });
    reopenSideChatThread(ids[0]);
    const view = render(<SideChatPanel />, { wrapper: StrictMode });
    const input = () => screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement;
    fireEvent.change(input(), { target: { value: "Draft A" } });
    act(() => reopenSideChatThread(ids[1]));
    expect(input().value).toBe("");
    fireEvent.change(input(), { target: { value: "Draft B" } });
    act(() => reopenSideChatThread(ids[0]));
    expect(input().value).toBe("Draft A");
    expect(useAppStore.getState().sideChats[ids[1]].draft).toBe("Draft B");
    expect(view.container.querySelectorAll("[data-side-chat-workspace]")).toHaveLength(2);
    expect(view.container.querySelectorAll("[data-side-chat-workspace]:not([hidden])")).toHaveLength(1);
  });

  it.each([undefined, 5])("restores only the side history after cold reuse with receipt revision %s", async (revision) => {
    const id = `side-recovered-${revision}`;
    useAppStore.setState({ isConnected: true, activeSideChatId: id, sideChats: { [id]: {
      id, workspaceRoot: "C:/workspace/primary", permissionMode: "confirm", parentConversationId: "main-conversation",
      messages: [], isStreaming: false, draft: "Keep my new side draft", attachments: [], contextRefs: [],
      revision: 8, ephemeral: false, archived: false,
    } } });
    mocks.awaitResult.mockResolvedValue({ ...successfulCreate, data: { conversation_id: id, parent_message_index: 0, revision, side_chat_transcript: [
      { id: "side-user", role: "user", content: "Real earlier side question", timestamp: 1 },
      { id: "side-answer", role: "assistant", content: "Real earlier side answer", timestamp: 2 },
    ] } });
    render(<SideChatPanel />);
    await screen.findByText("Real earlier side answer");
    expect(useAppStore.getState().sideChats[id].messages.map(message => message.id)).toEqual(["side-user", "side-answer"]);
    expect(useAppStore.getState().sideChats[id]).toMatchObject({ revision: 8, ephemeral: false, archived: false, hasHistory: true });
    expect((screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement).value).toBe("Keep my new side draft");
    expect(useAppStore.getState().conversationId).toBe("main-conversation");
  });

  it.each([undefined, 5, 8, 9])("keeps finished live messages when create receipt revision %s arrives", async (revision) => {
    let resolveCreate!: (value: typeof successfulCreate) => void;
    mocks.awaitResult.mockImplementationOnce(() => new Promise(resolve => { resolveCreate = resolve; }));
    useAppStore.setState({ isConnected: true });
    render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledOnce());
    const id = useAppStore.getState().activeSideChatId!;
    const messages: ChatMessage[] = [
      { id: "question", role: "user", content: "Question from this window", timestamp: 2, artifacts: [] },
      { id: "answer", role: "assistant", content: "Final streamed reply", timestamp: 3, artifacts: [] },
    ];
    act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id],
      messages, draft: "My next side message", revision: 8, ephemeral: false, archived: false,
    } } })));

    await act(async () => resolveCreate({ ...successfulCreate, data: {
      conversation_id: id, revision,
      ...(revision !== 9 ? { ephemeral: true, archived: true } : {}),
      side_chat_transcript: [
        { id: "earlier", role: "user", content: "Earlier saved question", timestamp: 1 },
        { id: "question", role: "user", content: "Question from this window", timestamp: 2 },
        { id: "answer", role: "assistant", content: "Partial reply in the snapshot", timestamp: 3 },
      ],
    } }));

    const thread = useAppStore.getState().sideChats[id];
    expect(thread).toMatchObject({ draft: "My next side message", revision: revision === 9 ? 9 : 8,
      ephemeral: false, archived: false, hasHistory: true });
    expect(thread.messages.at(-2)).toBe(messages[0]);
    expect(thread.messages.at(-1)).toBe(messages[1]);
    expect(thread.messages.map(message => message.id)).toEqual(revision === 8 || revision === 9
      ? ["earlier", "question", "answer"] : ["question", "answer"]);
    expect(screen.getByText("Final streamed reply")).toBeTruthy();
    expect(screen.queryByText("Partial reply in the snapshot")).toBeNull();
  });

  it("keeps each earlier side draft while a new header side chat is selected in the same workspace", async () => {
    useAppStore.setState({ isConnected: true });
    const first = openNewSideChat({ conversationId: "main-conversation", workspaceRoot: "C:/workspace/primary", permissionMode: "confirm" });
    const view = render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "Earlier side draft" } });
    let second!: string;
    act(() => { second = openNewSideChat({ conversationId: "main-conversation", workspaceRoot: "C:/workspace/primary", permissionMode: "confirm" }); });
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(2));
    expect((screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement).value).toBe("");
    expect(useAppStore.getState().sideChats[first].draft).toBe("Earlier side draft");
    expect(useAppStore.getState().activeSideChatId).toBe(second);
    expect(view.container.querySelectorAll('[data-side-chat-workspace="C:/workspace/primary"]')).toHaveLength(2);
  });

  it("retains an unmounted side draft, selection and original attachment bytes through a cold recovery read", async () => {
    vi.stubGlobal("File", NativeFile);
    useAppStore.setState({ isConnected: true });
    const range = { startLineNumber: 2, startColumn: 1, endLineNumber: 4, endColumn: 3 };
    useAppStore.getState().openSideChatWithSelection("retained selection", "source.ts", { range, workspaceRoot: "C:/workspace/primary" });
    const view = render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledOnce());
    const id = Object.keys(useAppStore.getState().sideChats)[0];
    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "hidden side input" } });
    const file = new File(["original side file bytes"], "side.txt", { type: "text/plain", lastModified: 456 });
    act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id],
      attachments: [{ id: "side-cold-file", name: file.name, type: file.type, size: file.size, status: "error", localFile: file }],
    } } })));
    view.unmount();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    await flushComposerDrafts();
    await resetComposerDraftStorageForTests(true);
    const recovered = (await loadComposerDrafts()).find(record => record.owner.kind === "side" && record.owner.id === id)!;
    expect(recovered.draft.draft).toBe("hidden side input");
    expect(recovered.side?.parentConversationId).toBe("main-conversation");
    expect(recovered.side?.selectedContext).toMatchObject({ text: "retained selection", source: "source.ts", range, workspaceRoot: "C:/workspace/primary" });
    expect(await recovered.draft.attachments[0].localFile!.text()).toBe("original side file bytes");
  });

  it("does not create while disconnected and creates exactly once after reconnect", async () => {
    render(<SideChatPanel />);
    expect(mocks.awaitResult).not.toHaveBeenCalled();

    act(() => useAppStore.setState({ isConnected: true }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));

    act(() => useAppStore.setState({ isConnected: false }));
    act(() => useAppStore.setState({ isConnected: true }));
    await act(async () => Promise.resolve());
    expect(mocks.awaitResult).toHaveBeenCalledTimes(1);
  });

  it("keeps Send disabled until the backend confirms creation", async () => {
    let resolveCreate: (value: typeof successfulCreate) => void = () => {};
    mocks.awaitResult.mockImplementationOnce(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    useAppStore.setState({ isConnected: true });
    render(<SideChatPanel />);

    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), {
      target: { value: "check this" },
    });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();

    await act(async () => resolveCreate({ ...successfulCreate, data: { conversation_id: mocks.awaitResult.mock.calls[0][0].conversation_id } }));
    await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("clears an empty side-chat unread registration when its local thread is removed", () => {
    useSideChatMetaStore.setState({ unreadIds: {} });
    const view = render(<SideChatPanel />, { wrapper: StrictMode });
    const id = useAppStore.getState().activeSideChatId!;
    expect(Object.keys(useAppStore.getState().sideChats)).toEqual([id]);
    act(() => {
      useAppStore.setState({ rightPanelOpen: false });
      markSideChatUnread(id);
    });
    expect(useSideChatMetaStore.getState().unreadIds[id]).toBe(true);

    view.unmount();
    expect(useAppStore.getState().sideChats[id]).toBeUndefined();
    expect(useSideChatMetaStore.getState().unreadIds[id]).toBeUndefined();
  });

  it("never sends or deletes a conversation when creation fails", async () => {
    mocks.awaitResult.mockResolvedValueOnce({ ...successfulCreate, level: "error", message: "rejected" });
    useAppStore.setState({ isConnected: true });
    const view = render(<SideChatPanel />);

    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), {
      target: { value: "check this" },
    });
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();

    view.unmount();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
  });

  it("deletes exactly once when an explicitly temporary create resolves after unmount", async () => {
    let resolveCreate: (value: typeof successfulCreate) => void = () => {};
    mocks.awaitResult.mockImplementationOnce(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    useAppStore.setState({ isConnected: true });
    const view = render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));

    view.unmount();
    await act(async () => resolveCreate({ ...successfulCreate, data: { conversation_id: mocks.awaitResult.mock.calls[0][0].conversation_id, ephemeral: true } }));
    await waitFor(() => expect(mocks.deleteConversation).toHaveBeenCalledTimes(1));
  });

  it("never deletes a delayed durable create after unmount", async () => {
    let resolveCreate!: (value: typeof successfulCreate) => void;
    mocks.awaitResult.mockImplementationOnce(() => new Promise(resolve => { resolveCreate = resolve; }));
    useAppStore.setState({ isConnected: true });
    const view = render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledOnce());
    const id = useAppStore.getState().activeSideChatId!;
    view.unmount();
    await act(async () => resolveCreate({ ...successfulCreate, data: { conversation_id: id, ephemeral: false, archived: false, revision: 3 } }));
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats[id]).toMatchObject({ ephemeral: false, archived: false, revision: 3 });
  });

  it("keeps each temporary thread bound to the workspace and permission mode in which it was opened", async () => {
    render(<SideChatPanel />);
    act(() => useAppStore.setState({ workingDirectory: "C:/workspace/other", permissionMode: "bypass", isConnected: true }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(2));
    expect(mocks.awaitResult.mock.calls.map(([command]) => command)).toEqual(expect.arrayContaining([
      expect.objectContaining({ workspace_root: "C:/workspace/primary", permission_mode: "confirm" }),
      expect.objectContaining({ workspace_root: "C:/workspace/other", permission_mode: "bypass" }),
    ]));
  });

  it("keeps the old workspace draft while the same relative file in another workspace gets its own side thread", async () => {
    const range = { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 15 };
    useAppStore.setState({ isConnected: true, workingDirectory: "C:/project-a" });
    useAppStore.getState().openSideChatWithSelection("project A code", "src/shared.ts", { range, workspaceRoot: "C:/project-a" });
    const view = render(<SideChatPanel />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));
    const firstId = Object.values(useAppStore.getState().sideChats).find((thread) => thread.workspaceRoot === "C:/project-a")!.id;
    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "A 的未发送草稿" } });
    act(() => {
      useAppStore.getState().setWorkingDirectory("C:/project-b");
      useAppStore.getState().openSideChatWithSelection("project B code", "src/shared.ts", { range, workspaceRoot: "C:/project-b" });
    });
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(2));
    const second = Object.values(useAppStore.getState().sideChats).find((thread) => thread.workspaceRoot === "C:/project-b")!;
    expect(second.id).not.toBe(firstId);
    expect(second.selectedContext).toEqual({ text: "project B code", source: "src/shared.ts", range, workspaceRoot: "C:/project-b" });
    expect(useAppStore.getState().sideChats[firstId]).toMatchObject({ draft: "A 的未发送草稿", selectedContext: { text: "project A code", source: "src/shared.ts", workspaceRoot: "C:/project-a" } });
    expect((screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement).value).toBe("");
    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "B 的草稿" } });
    act(() => useAppStore.getState().setWorkingDirectory("C:/project-a"));
    expect((screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement).value).toBe("A 的未发送草稿");
    expect(useAppStore.getState().sideChats[second.id].draft).toBe("B 的草稿");
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    view.unmount();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    await flushComposerDrafts();
    await resetComposerDraftStorageForTests(true);
    const recovered = (await loadComposerDrafts()).filter(record => record.owner.kind === "side");
    expect(recovered.find(record => record.owner.id === firstId)).toMatchObject({ draft: { draft: "A 的未发送草稿" },
      side: { selectedContext: { text: "project A code", source: "src/shared.ts", workspaceRoot: "C:/project-a" } } });
    expect(recovered.find(record => record.owner.id === second.id)).toMatchObject({ draft: { draft: "B 的草稿" },
      side: { selectedContext: { text: "project B code", source: "src/shared.ts", workspaceRoot: "C:/project-b" } } });
  });

  it("respects IME composition and the shared send shortcut", async () => {
    useAppStore.setState({ isConnected: true, sendShortcut: "mod-enter" });
    render(<SideChatPanel />);
    const input = screen.getByRole("textbox", { name: "侧边对话消息" });
    fireEvent.change(input, { target: { value: "测试输入" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledTimes(1));
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: sideId }));
    expect(useAppStore.getState().sideChats[sideId].draft).toBe("");
    expect(useAppStore.getState().messages).toEqual([]);
  });

  it("uses the main turn UI for side messages, process notes, command disclosure and failures", () => {
    const view = render(<SideChatPanel />);
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    const messages: ChatMessage[] = [
      { id: "side-user", role: "user", content: "检查所选内容", timestamp: 1, artifacts: [] },
      { id: "side-answer", role: "assistant", content: "", timestamp: 2, artifacts: [], isStreaming: true,
        blocks: [
          { type: "text", itemId: "note", source: "commentary", content: "我先检查现有实现。", status: "completed" },
          { type: "tool_call", record: { id: "side-command", name: "run_command", args: { command: "npm test" },
            status: "success", startedAt: 2, finishedAt: 3, stdoutPreview: "18 tests passed" } },
        ],
      },
    ];
    act(() => useAppStore.setState((state) => ({
      sideChats: { ...state.sideChats, [sideId]: { ...state.sideChats[sideId], messages, isStreaming: true } },
      messages: [{ id: "main-only", role: "user", content: "主对话独有内容", timestamp: 1, artifacts: [] }],
    })));
    expect(view.container.querySelector(".user-cell-bubble")?.textContent).toContain("检查所选内容");
    expect(screen.getByText("我先检查现有实现。")).toBeTruthy();
    expect(screen.queryByText("主对话独有内容")).toBeNull();
    expect(screen.queryByText("18 tests passed")).toBeNull();
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('.agent-loop-timeline-group-title[data-group-kind="work"]')!);
    fireEvent.click(screen.getByRole("button", { name: /展开命令详情.*npm test/ }));
    expect(screen.getByText("18 tests passed")).toBeTruthy();

    act(() => useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [sideId]: {
      ...state.sideChats[sideId], isStreaming: false,
      messages: [messages[0], { ...messages[1], isStreaming: false, terminalStatus: "failed", failureMessage: "侧边请求被拒绝" }],
    } } })));
    expect(screen.getByText("侧边请求被拒绝")).toBeTruthy();
  });

  it("shows and answers the side owner's queued question while the main conversation also waits", async () => {
    render(<SideChatPanel />);
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    act(() => useAppStore.setState({
      pendingAskUser: { requestId: "main-question", conversationId: "main-conversation", question: "主对话问题" },
      askUserQueue: [{ requestId: "side-question", conversationId: sideId, turnId: "side-turn", messageId: "side-answer",
        question: "侧边对话需要哪种方案？", options: [
          { label: "保留当前方案", value: "保留当前方案" }, { label: "换一种方案", value: "换一种方案" },
        ], allowCustom: true }],
    }));
    expect(screen.queryByText("主对话问题")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /保留当前方案/ }));
    expect(mocks.promptResponse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    await waitFor(() => expect(mocks.promptResponse).toHaveBeenCalledWith(expect.objectContaining({
      conversation_id: sideId, turn_id: "side-turn", message_id: "side-answer",
      request_id: "side-question", response: expect.objectContaining({ response: { answer: "保留当前方案" } }),
    })));
    expect(useAppStore.getState().pendingAskUser?.requestId).toBe("main-question");
  });

  it("submits the side owner's approval without clearing the main approval", async () => {
    const { container } = render(<SideChatPanel />);
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    const input = screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "side draft" } });
    input.setSelectionRange(2, 5);
    const attachment = { id: "side-draft-file", name: "notes.txt", type: "text/plain", size: 4, status: "ready" as const };
    act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats,
      [sideId]: { ...state.sideChats[sideId], attachments: [attachment] },
    } })));
    act(() => useAppStore.setState({
      pendingApproval: { requestId: "main-approval", conversationId: "main-conversation", toolName: "write_file", args: {} },
      approvalQueue: [{ requestId: "side-approval", conversationId: sideId, turnId: "side-turn", messageId: "side-answer",
        toolName: "read_file", args: { path: "src/app.ts" } }],
    }));
    expect(screen.queryByRole("textbox", { name: "侧边对话消息" })).toBeNull();
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
    expect(input.closest(".side-chat-composer")?.hasAttribute("hidden")).toBe(true);
    expect(container.querySelector(".side-chat-composer-region")?.getAttribute("data-approval-replacement")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => Promise.resolve());
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(mocks.promptResponse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(mocks.promptResponse).toHaveBeenCalledWith(expect.objectContaining({
      conversation_id: sideId, turn_id: "side-turn", message_id: "side-answer", request_id: "side-approval",
    })));
    expect(useAppStore.getState().pendingApproval?.requestId).toBe("main-approval");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "侧边对话消息" })).toBe(input));
    expect(input.value).toBe("side draft");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
    expect(useAppStore.getState().sideChats[sideId].attachments).toEqual([attachment]);
    expect(container.querySelector(".side-chat-composer-region")?.getAttribute("data-approval-replacement")).toBe("false");
  });

  it("interrupts only the side turn through the source composer and Escape actions", () => {
    render(<SideChatPanel />);
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    act(() => useAppStore.setState((state) => ({
      isStreaming: true,
      messages: [{ id: "main-answer", role: "assistant", content: "", timestamp: 1, artifacts: [], isStreaming: true, turnId: "main-turn" }],
      sideChats: { ...state.sideChats, [sideId]: { ...state.sideChats[sideId], isStreaming: true, messages: [
        { id: "side-answer", role: "assistant", content: "", timestamp: 1, artifacts: [], isStreaming: true, turnId: "side-turn",
          blocks: [{ type: "tool_call", record: { id: "side-command", name: "run_command", args: { command: "npm test" }, status: "running", startedAt: 1 } }] },
      ] } },
    })));
    expect(screen.queryByRole("button", { name: "停止命令" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "侧边对话消息" }), { key: "Escape" });
    expect(mocks.sendCommand).toHaveBeenCalledTimes(2);
    for (const [command] of mocks.sendCommand.mock.calls) expect(command).toEqual({
      type: "interrupt", conversation_id: sideId, turn_id: "side-turn", message_id: "side-answer",
    });
    expect(useAppStore.getState().isStreaming).toBe(true);
  });

  it("opens the side turn's authoritative multi-file review and retains independent drafts across tab visibility", () => {
    const view = render(<SideChatPanel />);
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    const patch = "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n";
    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "侧边草稿" } });
    act(() => useAppStore.setState((state) => ({
      draft: "主对话草稿",
      sideChats: { ...state.sideChats, [sideId]: { ...state.sideChats[sideId], messages: [
        { id: "side-answer", role: "assistant", content: "更新完成", timestamp: 1, artifacts: [], turnId: "side-turn", terminalStatus: "completed" },
      ] } },
      turnDiffs: { [sideId]: { threadId: sideId, turnId: "side-turn", messageId: "side-answer", diff: patch, updatedAt: 1 } },
    })));
    expect(screen.getByRole("button", { name: "复制回复" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "引用回复" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新生成" })).toBeNull();
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看变更" }));
    expect(useAppStore.getState().diffReview).toMatchObject({ conversationId: sideId, selectedPath: "src/app.ts" });
    view.rerender(<SideChatPanel active={false} />);
    view.rerender(<SideChatPanel active />);
    expect((screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement).value).toBe("侧边草稿");
    expect(useAppStore.getState().draft).toBe("主对话草稿");
    expect(Object.keys(useAppStore.getState().sideChats)).toEqual([sideId]);
  });

  it("preserves a reading position while streaming and offers an explicit return to the latest message", () => {
    const previousMotion = useAppStore.getState().reducedMotion;
    const previousPref = useAppStore.getState().reducedMotionPreference;
    try {
      useAppStore.setState({ reducedMotionPreference: "off", reducedMotion: false });
      render(<SideChatPanel />);
      const sideId = Object.keys(useAppStore.getState().sideChats)[0];
      const list = screen.getByRole("log", { name: "侧边对话历史" });
      Object.defineProperties(list, {
        scrollHeight: { configurable: true, value: 1200 },
        clientHeight: { configurable: true, value: 400 },
        scrollTo: { configurable: true, value: vi.fn() },
      });
      list.scrollTop = 100;
      fireEvent.scroll(list);
      act(() => useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [sideId]: {
        ...state.sideChats[sideId], isStreaming: true,
        messages: [{ id: "side-answer", role: "assistant", content: "继续输出", timestamp: 1, artifacts: [], isStreaming: true }],
      } } })));
      expect(list.scrollTop).toBe(100);
      fireEvent.click(screen.getByRole("button", { name: "回到侧边对话最新消息" }));
      expect(list.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: "smooth" });
    } finally {
      useAppStore.setState({ reducedMotion: previousMotion, reducedMotionPreference: previousPref });
    }
  });

  it("sends a newly selected code context after earlier side turns without changing the main draft", async () => {
    useAppStore.setState({ isConnected: true, draft: "主对话草稿" });
    render(<SideChatPanel />);
    const sideId = Object.keys(useAppStore.getState().sideChats)[0];
    act(() => useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [sideId]: {
      ...state.sideChats[sideId], selectedContext: { text: "const selected = true", source: "src/selected.ts" },
      messages: [{ id: "earlier", role: "assistant", content: "先前回答", timestamp: 1, artifacts: [] }],
    } } })));
    expect(screen.getByText("const selected = true")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "解释新的选区" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: sideId, primaryFile: "src/selected.ts", displayContent: "解释新的选区",
      backendContent: "File reference: src/selected.ts\n\nSelected code:\nconst selected = true\n\n解释新的选区",
      contextRefs: [expect.objectContaining({ kind: "file", path: "src/selected.ts", text: "const selected = true" })],
    })));
    expect(screen.queryByText("const selected = true")).toBeNull();
    expect(useAppStore.getState().draft).toBe("主对话草稿");
  });

  it("reuses ScrollToBottomButton without working dots, honors 112px threshold, and obeys reducedMotion scroll behavior", () => {
    const previousMotion = useAppStore.getState().reducedMotion;
    const previousPref = useAppStore.getState().reducedMotionPreference;
    try {
      useAppStore.setState({ reducedMotion: false, reducedMotionPreference: "off" });
      const { container } = render(<SideChatPanel />);
      const sideId = Object.keys(useAppStore.getState().sideChats)[0];
      act(() => useAppStore.setState((state) => ({
        sideChats: {
          ...state.sideChats,
          [sideId]: {
            ...state.sideChats[sideId],
            isStreaming: true,
            messages: [
              { id: "side-q1", role: "user", content: "侧边问题", timestamp: 1, artifacts: [] },
              { id: "side-a1", role: "assistant", content: "正在回复中", timestamp: 2, artifacts: [], isStreaming: true },
            ],
          },
        },
      })));
      const list = screen.getByRole("log", { name: "侧边对话历史" });
      const scrollTo = vi.fn();
      let top = 799;
      Object.defineProperties(list, {
        scrollHeight: { configurable: true, value: 1200 },
        clientHeight: { configurable: true, value: 400 },
        scrollTop: {
          configurable: true,
          get: () => top,
          set: (value: number) => { top = value; },
        },
        scrollTo: { configurable: true, value: scrollTo },
      });

      top = 688;
      fireEvent.scroll(list);
      const hiddenButton = container.querySelector<HTMLButtonElement>("button.mc-scroll-to-bottom");
      expect(hiddenButton).toBeTruthy();
      expect(hiddenButton?.getAttribute("data-visible")).toBe("false");
      expect(screen.queryByRole("button", { name: "回到侧边对话最新消息" })).toBeNull();

      top = 687;
      fireEvent.scroll(list);
      const button = screen.getByRole("button", { name: "回到侧边对话最新消息" });
      expect(button.className).toContain("mc-scroll-to-bottom");
      expect(button.getAttribute("data-visible")).toBe("true");
      expect(button.getAttribute("data-working")).toBe("false");
      expect(button.querySelectorAll(".mc-working-dot")).toHaveLength(0);
      const arrow = button.querySelector<SVGSVGElement>("svg.mc-scroll-to-bottom-arrow");
      expect(arrow?.getAttribute("viewBox")).toBe("0 0 20 20");

      act(() => useAppStore.setState({ reducedMotion: true, reducedMotionPreference: "on" }));
      fireEvent.click(button);
      expect(scrollTo).toHaveBeenLastCalledWith({ top: 1200, behavior: "instant" });

      top = 687;
      fireEvent.scroll(list);
      act(() => useAppStore.setState({ reducedMotion: false, reducedMotionPreference: "off" }));
      fireEvent.click(screen.getByRole("button", { name: "回到侧边对话最新消息" }));
      expect(scrollTo).toHaveBeenLastCalledWith({ top: 1200, behavior: "smooth" });
    } finally {
      useAppStore.setState({ reducedMotion: previousMotion, reducedMotionPreference: previousPref });
    }
  });

  it("drops discarded side threads and allocates a fresh ephemeral conversation when reopened", async () => {
    const { discardSideChatThread } = await import("../chat/open-side-chat");
    let resolveDelete!: (ok: boolean) => void;
    mocks.deleteConversation.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveDelete = resolve; }));

    useAppStore.setState({ isConnected: true, conversationId: "main-reopen", workingDirectory: "C:/reopen-ws", composerDraftsReady: true });
    render(<SideChatPanel active />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalled());
    const firstId = useAppStore.getState().activeSideChatId!;
    act(() => useAppStore.setState((state) => ({
      sideChats: {
        ...state.sideChats,
        [firstId]: {
          ...state.sideChats[firstId],
          ephemeral: true,
          isStreaming: true,
          draft: "blocked while closing",
          messages: [{ id: "m1", role: "user", content: "hi", timestamp: 1, artifacts: [] }],
        },
      },
    })));

    const closing = discardSideChatThread(firstId);
    // Submissions while closing must be ignored before deletion completes.
    fireEvent.click(screen.getByRole("button", { name: "排队" }));
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();

    await waitFor(() => expect(mocks.deleteConversation).toHaveBeenCalledWith({
      type: "conversation.delete",
      conversation_id: firstId,
    }));
    await act(async () => resolveDelete(true));
    expect(await closing).toBe(true);

    await waitFor(() => {
      const nextId = useAppStore.getState().activeSideChatId;
      expect(nextId).toBeTruthy();
      expect(nextId).not.toBe(firstId);
    });
  });

  it("persists hasHistory for completed draftless side chats and restores server transcript on cold recovery", async () => {
    useAppStore.setState({
      isConnected: true,
      conversationId: "main-cold-completed",
      workingDirectory: "C:/workspace/cold-completed",
      composerDraftsReady: true,
    });
    const view = render(<SideChatPanel active />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledOnce());
    const id = Object.keys(useAppStore.getState().sideChats)[0];

    act(() => useAppStore.setState((state) => ({
      sideChats: {
        ...state.sideChats,
        [id]: {
          ...state.sideChats[id],
          isStreaming: false,
          draft: "",
          messages: [
            { id: "u1", role: "user", content: "Explain bug", timestamp: 1, artifacts: [] },
            { id: "a1", role: "assistant", content: "Completed cold answer", timestamp: 2, artifacts: [], turnId: "t1" },
          ],
        },
      },
    })));

    view.unmount();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats[id]?.messages).toHaveLength(2);

    await flushComposerDrafts();
    await resetComposerDraftStorageForTests(true);
    const recovered = (await loadComposerDrafts()).find(record => record.owner.kind === "side" && record.owner.id === id)!;
    expect(recovered).toBeTruthy();
    expect(recovered.side?.parentConversationId).toBe("main-cold-completed");
    expect(recovered.side?.hasHistory).toBe(true);

    const { clearSideChatCreatedOnServer } = await import("../chat/open-side-chat");
    clearSideChatCreatedOnServer(id);
    mocks.awaitResult.mockResolvedValueOnce({
      type: "command.result",
      command: "conversation.create",
      level: "success",
      message: "",
      data: {
        conversation_id: id,
        side_chat_transcript: [
          { id: "u1", role: "user", content: "Explain bug", timestamp: 1 },
          { id: "a1", role: "assistant", content: "Completed cold answer", timestamp: 2, turn_id: "t1" },
        ],
      },
    });

    act(() => useAppStore.setState({
      activeSideChatId: id,
      sideChats: {
        [id]: {
          id,
          messages: [],
          isStreaming: false,
          draft: "",
          workspaceRoot: recovered.owner.workspaceRoot,
          ...recovered.side,
        },
      },
    }));

    render(<SideChatPanel active />);
    expect(await screen.findByText("Completed cold answer")).toBeTruthy();
    expect(useAppStore.getState().sideChats[id]?.hasHistory).toBe(true);
  });

  it("auto-submits initialPrompt passed via openNewSideChat (/side <prompt>)", async () => {
    const { openNewSideChat: openSide } = await import("../chat/open-side-chat");
    useAppStore.setState({ isConnected: true, conversationId: "main-conv", workingDirectory: "/repo" });
    const id = openSide({
      conversationId: "main-conv",
      workspaceRoot: "/repo",
      permissionMode: "confirm",
      initialPrompt: "Explain why this test failed",
    });

    render(<SideChatPanel active />);
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: id,
      displayContent: "Explain why this test failed",
    })));
  });

  it("FE8-02: supports slash command menu and isolated model, reasoning effort, and permission controls per side chat", async () => {
    const { handleSessionEvent } = await import("../chat/session-events");
    mocks.awaitResult.mockImplementation(async command => {
      if (command.type === "llm.model.set" || command.type === "llm.config.set") {
        handleSessionEvent({ type: "llm.model.updated", conversation_id: command.conversation_id,
          current_model: "gpt-5-mini", model_selection_mode: "model", reasoning_effort_supported: true,
          effective_reasoning_effort: command.reasoning_effort ?? "low", reasoning_effort_levels: ["off", "low", "high"],
        }, { textStreamBuffer: {} as never, thinkingStreamBuffer: {} as never });
      }
      return { ...successfulCreate, data: { conversation_id: command.conversation_id, side_chat_transcript: [] } };
    });
    useAppStore.setState({
      isConnected: true,
      currentModel: "gpt-5",
      runtimeCapabilities: { permission: { available_modes: ["confirm", "auto", "bypass"] } },
      effortLevel: "medium",
      permissionMode: "confirm",
      availableModels: ["gpt-5", "gpt-5-mini"],
      availableModelOptions: [
        { model: "gpt-5", reasoningEffortLevels: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
        { model: "gpt-5-mini", reasoningEffortLevels: ["off", "low", "high"], defaultReasoningEffort: "low" },
      ],
      slashCommands: [
        { command: "compact", name: "compact", label: "/compact", description: "压缩上下文", type: "local", source: "builtin" },
      ],
    });
    const id = openNewSideChat({
      conversationId: "main-conversation",
      workspaceRoot: "C:/workspace/primary",
      permissionMode: "confirm",
    });
    render(<SideChatPanel active />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(
      expect.objectContaining({ type: "conversation.create", conversation_id: id }),
      "conversation.create",
    ));

    // Slash command menu opens when typing "/" and dispatches to the side conversation.
    const input = screen.getByRole("textbox", { name: "侧边对话消息" });
    fireEvent.change(input, { target: { value: "/com" } });
    const compact = await screen.findByRole("option", { name: /^压缩/ });
    expect(compact.getAttribute("data-command")).toBe("compact");
    fireEvent.click(compact);
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: id, displayContent: "/compact", backendContent: "/compact" }),
    ));

    // Independent model switch targets only the side chat conversation_id.
    fireEvent.click(screen.getByRole("button", { name: /^侧边对话模型/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "选择模型" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /5 Mini/i }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(
      { type: "llm.model.set", conversation_id: id, model: "gpt-5-mini", selection_mode: "model" },
      "model.set",
    ));
    expect(useAppStore.getState().sideChats[id]?.model).toBe("gpt-5-mini");
    expect(useAppStore.getState().currentModel).toBe("gpt-5");

    // The shared model menu returns to the native effort slider after selecting a model.
    const reasoning = await screen.findByRole("menuitem", { name: "推理强度", exact: true });
    expect(screen.getByRole("button", { name: /^侧边对话模型/ }).querySelector("[data-effort]")?.getAttribute("data-effort")).toBe("low");
    fireEvent.keyDown(reasoning, { key: "ArrowRight" });
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(
      { type: "llm.config.set", conversation_id: id, reasoning_effort: "high", source: "frontend.footer" },
      "effort",
    ));
    expect(screen.getByRole("button", { name: /^侧边对话模型/ }).querySelector("[data-effort]")?.getAttribute("data-effort")).toBe("high");
    expect(useAppStore.getState().effortLevel).toBe("medium");

    // Independent permission mode targets only the side chat conversation_id.
    fireEvent.click(screen.getByRole("button", { name: /^侧边对话权限模式/ }));
    fireEvent.click(await screen.findByRole("option", { name: "完全访问权限" }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(
      { type: "conversation.permission_mode.set", conversation_id: id, mode: "bypass", source: "frontend.ui" },
      "conversation.permission_mode.set",
    ));
    expect(useAppStore.getState().sideChats[id]?.permissionMode).toBe("bypass");
    expect(useAppStore.getState().permissionMode).toBe("confirm");
  });

  it("projects a side owner's received effort and hides undeclared levels without changing the main composer", async () => {
    useAppStore.setState({ isConnected: true, currentModel: "main-model", effortLevel: "high", availableModelOptions: [] });
    render(<SideChatPanel active />);
    const id = useAppStore.getState().activeSideChatId!;
    await screen.findByRole("button", { name: /^侧边对话模型/ });
    act(() => setSideChatModelSelection(id, { type: "llm.model.updated", current_model: "main-model",
      effective_reasoning_effort: "low", reasoning_effort_levels: ["low", "high"], reasoning_effort_supported: true }));
    expect(screen.getByRole("button", { name: /^侧边对话模型/ }).querySelector("[data-effort]")?.getAttribute("data-effort")).toBe("low");
    fireEvent.click(screen.getByRole("button", { name: /^侧边对话模型/ }));
    expect(await screen.findByRole("menuitem", { name: "推理强度", exact: true })).toBeTruthy();
    act(() => setSideChatModelSelection(id, { type: "llm.model.updated", effective_reasoning_effort: "",
      reasoning_effort_levels: [], reasoning_effort_supported: false }));
    expect(screen.queryByRole("menuitem", { name: "推理强度", exact: true })).toBeNull();
    expect(screen.getByRole("button", { name: /^侧边对话模型/ }).querySelector(".composer-model-trigger-effort")).toBeNull();
    expect(useAppStore.getState().effortLevel).toBe("high");
  });

  it("uses the side owner's model catalog instead of leaking the main provider models", async () => {
    useAppStore.setState({ isConnected: true, currentModel: "main-only", availableModels: ["main-only"],
      availableModelOptions: [{ model: "main-only", reasoningEffortLevels: ["high"], defaultReasoningEffort: "high" }] });
    render(<SideChatPanel active />);
    const id = useAppStore.getState().activeSideChatId!;
    await screen.findByRole("button", { name: /^侧边对话模型/ });
    act(() => {
      useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], model: "side-one" } } }));
      setSideChatModelSelection(id, { type: "llm.model.updated", current_model: "side-one",
        available_models: ["side-one", "side-two"], available_model_options: [
          { model: "side-one", reasoning_effort_levels: ["low"], default_reasoning_effort: "low" },
          { model: "side-two", reasoning_effort_levels: ["medium"], default_reasoning_effort: "medium" },
        ] });
    });
    fireEvent.click(screen.getByRole("button", { name: /^侧边对话模型/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "选择模型", exact: true }));
    expect(await screen.findByRole("menuitemradio", { name: "side-two", exact: true })).toBeTruthy();
    expect(screen.queryByRole("menuitemradio", { name: "main-only", exact: true })).toBeNull();
    expect(useAppStore.getState().currentModel).toBe("main-only");
    // A sparse compatibility snapshot must neither retain the old provider
    // catalog nor fall back to the main owner's catalog.
    act(() => {
      useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], model: "side-three" } } }));
      setSideChatModelSelection(id, { type: "llm.model.updated", current_model: "side-three" });
    });
    expect(await screen.findByRole("menuitemradio", { name: "side-three", exact: true })).toBeTruthy();
    expect(screen.queryByRole("menuitemradio", { name: "side-two", exact: true })).toBeNull();
    expect(screen.queryByRole("menuitemradio", { name: "main-only", exact: true })).toBeNull();
  });

  it.each(["cancel", "owner changed", "capability revoked"])("does not grant full access after %s during confirmation", async scenario => {
    let confirm!: (value: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { confirm = resolve; }));
    useAppStore.setState({ isConnected: true, runtimeCapabilities: { permission: { available_modes: ["confirm", "bypass"] } } });
    render(<SideChatPanel active />);
    await screen.findByRole("button", { name: /^侧边对话模型/ });
    const id = useAppStore.getState().activeSideChatId!;
    fireEvent.click(screen.getByRole("button", { name: /^侧边对话权限模式/ }));
    fireEvent.click(await screen.findByRole("option", { name: "完全访问权限" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    if (scenario === "owner changed") act(() => useAppStore.setState({ workingDirectory: "C:/another-workspace" }));
    if (scenario === "capability revoked") act(() => useAppStore.setState({ runtimeCapabilities: { permission: { available_modes: ["confirm"] } } }));
    await act(async () => confirm(scenario !== "cancel"));
    expect(mocks.awaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.permission_mode.set" }), expect.anything());
    expect(useAppStore.getState().sideChats[id]?.permissionMode).toBe("confirm");
    expect(useAppStore.getState().permissionMode).toBe("confirm");
  });

  it("preserves Track F1 initialPrompt prefill and auto-submit compatibility on openNewSideChat", async () => {
    useAppStore.setState({ isConnected: true });
    const id = openNewSideChat({
      conversationId: "main-conversation",
      workspaceRoot: "C:/workspace/primary",
      permissionMode: "confirm",
      initialPrompt: "Explain why tests failed",
    });
    expect(useAppStore.getState().sideChats[id]?.draft).toBe("Explain why tests failed");

    render(<SideChatPanel active />);
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: id,
        displayContent: "Explain why tests failed",
        backendContent: "Explain why tests failed",
      }),
    ));
  });

  it("W10UX-05: shows expired context recovery banner and rebuilds a fresh side chat on click", async () => {
    const { markSideChatExpired, useSideChatMetaStore } = await import("../chat/open-side-chat");
    useSideChatMetaStore.setState({ unreadIds: {}, expiredReasons: {} });
    useAppStore.setState({ isConnected: true });
    const oldId = openNewSideChat({
      conversationId: "main-conversation",
      workspaceRoot: "C:/workspace/primary",
      permissionMode: "confirm",
    });
    const { container } = render(<SideChatPanel active />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));

    act(() => markSideChatExpired(oldId, "父会话已切换分支，此侧聊上下文已过期。"));
    const banner = container.querySelector('[data-sidechat-expired="true"]');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain("父会话已切换分支");

    fireEvent.click(screen.getByRole("button", { name: "开始新的侧边聊天" }));
    await waitFor(() => {
      const nextId = useAppStore.getState().activeSideChatId;
      expect(nextId).toBeTruthy();
      expect(nextId).not.toBe(oldId);
    });
    expect(container.querySelector('[data-sidechat-expired="true"]')).toBeNull();
  });

  it("W10FW3-06: renders side-chat queued edit banner and forwards active queuedEdit on submit", async () => {
    useAppStore.setState({ isConnected: true });
    const sideId = openNewSideChat({
      conversationId: "main-conversation",
      workspaceRoot: "C:/workspace/primary",
      permissionMode: "confirm",
    });
    const { container } = render(<SideChatPanel active />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));

    const queuedEdit = {
      ownerId: sideId,
      workspaceRoot: "C:/workspace/primary",
      original: { id: "side-q-orig", role: "user" as const, content: "old side prompt", timestamp: 1, artifacts: [], queueState: "queued" as const, queueMessageId: "qm-side-1" },
      backup: { draft: "prior draft", attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null },
      backupDiffComments: [],
    };
    act(() => {
      useAppStore.setState((state) => ({
        sideChats: {
          ...state.sideChats,
          [sideId]: { ...state.sideChats[sideId], draft: "edited side queued prompt" },
        },
        conversationWorkbenchStates: {
          ...state.conversationWorkbenchStates,
          [sideId]: { ...(state.conversationWorkbenchStates[sideId] ?? { draft: "", attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null }), queuedEdit },
        },
      }));
    });

    expect(container.querySelector('[data-sidechat-queued-edit="true"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: sideId,
      queuedEdit,
      displayContent: "edited side queued prompt",
    })));
  });
});
