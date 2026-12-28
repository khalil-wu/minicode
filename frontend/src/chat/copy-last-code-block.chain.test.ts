// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../stores/types";
import type { ConversationMarkdownOwner } from "./conversation-markdown";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), copy: vi.fn(), toast: vi.fn() }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), apiBase: () => "http://127.0.0.1:8000", fetchWithTimeout: mocks.fetch }));
vi.mock("../lib/clipboard", () => ({ copyText: mocks.copy }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));

import { useAppStore } from "../stores";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { cancelPendingCodeCopy, copyLastCodeBlock, findLastCompleteCodeBlock } from "./copy-last-code-block";

const message = (id: string, role: ChatMessage["role"], content: string): ChatMessage => ({ id, role, content, timestamp: 1, artifacts: [] });
const owner = (): ConversationMarkdownOwner => ({ id: "A", title: "A", workspaceRoot: "C:/A", sessionId: "session-A",
  messages: [message("new", "assistant", "No code here")], historyPage: { beforeMessageId: "new", hasMore: true, loading: false } });
const response = (payload: unknown) => ({ ok: true, json: async () => payload });

beforeEach(() => {
  vi.clearAllMocks(); mocks.fetch.mockReset(); mocks.copy.mockResolvedValue(true);
  useAppStore.setState({ conversationId: "A", workingDirectory: "C:/A", pendingConversationSwitchId: null,
    activeConversationDraftId: null, appMode: "cowork", settingsOpen: false, skillsMarketplaceOpen: false, projectsOpen: false,
    shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS }, draft: "Retain the draft" });
});
afterEach(() => cancelPendingCodeCopy());

describe("last complete assistant code block", () => {
  it.each([
    ["```ts\nconst value = 1\n```", "const value = 1"],
    ["~~~py\nprint(1)\n~~~\n```ts\nunfinished", "print(1)"],
    ["````md\n~~~\n```\n````", "~~~\n```"],
    ["> ```js\n> nested()\n> ```", "nested()"],
    ["1. item\n\n   ```ts\n   nestedList()\n   ```", "nestedList()"],
    ["    indented()\n", "indented()"],
    ["```\n```", ""],
    ["```ts\nnotClosed()", null],
    ["~~~\nnotClosed()\n````", null],
    ["Only `inlineCode()`", null],
  ])("copies only a genuinely completed Markdown block: %s", (markdown, expected) => {
    expect(findLastCompleteCodeBlock([message("assistant", "assistant", markdown)])).toBe(expected);
  });

  it("chooses the latest complete assistant text beyond rendering and ignores user, thinking and tool code", () => {
    const assistant = message("assistant", "assistant", "");
    assistant.blocks = [{ type: "text", content: "```ts\nfirst()\n```\n```ts\nlast()\n```" },
      { type: "thinking", content: "```ts\nprivateThinking()\n```" },
      { type: "text", content: "```ts\nstillStreaming()", isStreaming: true }];
    expect(findLastCompleteCodeBlock([assistant, message("user", "user", "```ts\nuserCode()\n```"),
      message("tool", "system", "```ts\ntoolOutput()\n```")])).toBe("last()");
  });

  it("copies a loaded block immediately without needless history reads or draft mutations", async () => {
    const captured = owner(); captured.messages = [message("assistant", "assistant", "```ts\nloaded()\n```")];
    await copyLastCodeBlock(captured);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("loaded()", "代码块", "已复制代码块到剪贴板");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", draft: "Retain the draft" });
  });

  it("loads the original owner's missing history while leaving its live messages and cursor untouched", async () => {
    const captured = owner(), originalMessages = captured.messages;
    mocks.fetch.mockResolvedValueOnce(response({ transcript: [message("older", "assistant", "```ts\nolderCode()\n```")],
      transcript_page: { has_more: false, before_message_id: "older" } }));
    await copyLastCodeBlock(captured);
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("olderCode()", "代码块");
    const url = mocks.fetch.mock.calls[0][0] as URL;
    expect(url.pathname).toBe("/api/conversations/A/messages");
    expect(url.searchParams.get("session_id")).toBe("session-A");
    expect(url.searchParams.get("before_message_id")).toBe("new");
    expect(captured.messages).toBe(originalMessages);
    expect(captured.historyPage).toMatchObject({ beforeMessageId: "new", hasMore: true });
  });

  it.each(["selection", "workspace", "binding"] as const)("aborts an outstanding owned read after its %s changes and never copies the late response", async change => {
    let finish!: (value: unknown) => void;
    mocks.fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const request = copyLastCodeBlock(owner());
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
    const signal = mocks.fetch.mock.calls[0][1].signal as AbortSignal;
    if (change === "selection") useAppStore.setState({ conversationId: "B" });
    if (change === "workspace") useAppStore.setState({ workingDirectory: "C:/B" });
    if (change === "binding") useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, copyLastCodeBlock: ["Alt+C"] } });
    expect(signal.aborted).toBe(true);
    finish(response({ transcript: [message("older", "assistant", "```ts\nlateCode()\n```")], transcript_page: { has_more: false } }));
    await request;
    expect(mocks.copy).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Retain the draft");
  });

  it("keeps only one active history read for repeated copy requests", async () => {
    let finish!: (value: unknown) => void;
    mocks.fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const request = copyLastCodeBlock(owner());
    await copyLastCodeBlock(owner());
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
    finish(response({ transcript: [message("older", "assistant", "```ts\nonce()\n```")], transcript_page: { has_more: false } }));
    await request;
    expect(mocks.copy).toHaveBeenCalledOnce();
  });

  it("recovers earlier assistant text from actual paged tool history without selecting command output", async () => {
    const captured = owner(); captured.historyPage = undefined;
    captured.messages[0] = { ...captured.messages[0], toolPage: { before: 20, remaining: 2, total: 3, revision: "tools-A" },
      blocks: [{ type: "text", content: "No code here", transcriptIndex: 21 }] };
    mocks.fetch.mockResolvedValueOnce(response({ blocks: [
      { type: "text", content: "```ts\nrestoredText()\n```", transcriptIndex: 0 },
      { type: "tool_call", transcriptIndex: 1, record: { id: "tool", name: "exec_command", args: { cmd: "echo text" }, status: "completed", stdoutPreview: "```ts\ntoolOutput()\n```" } },
    ], tool_page: { before: 0, remaining: 0, total: 3, revision: "tools-A" } }));
    await copyLastCodeBlock(captured);
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("restoredText()", "代码块");
    expect((mocks.fetch.mock.calls[0][0] as URL).pathname).toBe("/api/conversations/A/messages/new/tools");
    expect((mocks.fetch.mock.calls[0][0] as URL).searchParams.get("revision")).toBe("tools-A");
    expect(captured.messages[0].toolPage?.remaining).toBe(2);
  });

  it("does nothing when locally complete history has no code and reports the real result after an owned missing-history read", async () => {
    const complete = owner(); complete.historyPage!.hasMore = false;
    await copyLastCodeBlock(complete);
    expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled();
    mocks.fetch.mockResolvedValueOnce(response({ transcript: [message("older", "assistant", "No code here either")],
      transcript_page: { has_more: false } }));
    await expect(copyLastCodeBlock(owner())).rejects.toThrow("此聊天中没有完整的代码块");
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Retain the draft");
  });

  it("propagates real missing-history failures without copying partial data", async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 409, statusText: "Conflict", text: async () => "Original history changed" });
    await expect(copyLastCodeBlock(owner())).rejects.toThrow("Original history changed");
    expect(mocks.copy).not.toHaveBeenCalled();
  });
});
