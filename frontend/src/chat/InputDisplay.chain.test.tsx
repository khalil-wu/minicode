// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent, UserMessageCommand } from "../protocol/events";
import type { ChatMessage, ComposerQuote, MessageContextRef } from "../stores/types";
import { useAppStore } from "../stores";
import { resetPendingUserMessagesForTests, sendChatMessage } from "./send-chat-message";
import { hydrateMessages } from "./transcript-hydration";
import { handleSessionEvent } from "./session-events";
import { projectMessagesToTurns } from "./chat-surface-state";
import * as contextActions from "./context-reference-actions";
import { UserMessageCell } from "./cells/UserMessageCell";
import { AssistantMarkdownCell } from "./cells/AssistantMarkdownCell";
import { formatDiffCommentsPrompt, type DiffComment } from "../lib/diff-comments";
import { clearDiffCommentScope, readDiffCommentState } from "../lib/diff-comment-storage";
import { composerReferenceMarkdown, type InlineComposerReference } from "../composer/composer-references";

const mocks = vi.hoisted(() => ({ send: vi.fn(() => true), receipt: vi.fn(), promptResponse: vi.fn(), toast: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "input-session", send: mocks.send }) }));
vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: mocks.send, sendClientCommandAwaitResult: mocks.receipt, sendPromptResponseCommand: mocks.promptResponse,
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: vi.fn(async () => true) }));
vi.mock("./messages/MarkdownRenderer", async (importOriginal) => ({
  ...await importOriginal<typeof import("./messages/MarkdownRenderer")>(),
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}));

const initial = useAppStore.getState();
const refs: MessageContextRef[] = [
  { kind: "file", name: "main.ts", path: "C:/A/main.ts" },
  { kind: "folder", name: "src", path: "C:/A/src" },
  { kind: "url", name: "reference", path: "https://example.test/reference" },
  { kind: "skill", name: "workflow", path: "C:/A/.minicode/skills/workflow/SKILL.md", description: "selected skill", sourceLevel: "project" },
  { kind: "plugin", name: "docs", configName: "docs", path: "plugin://docs", description: "selected plugin" },
  { kind: "browser_annotation", name: "target", path: "https://example.test/page", url: "https://example.test/page",
    note: "this exact target", selector: "#main", targetId: "tab-A", xPercent: 0, yPercent: 0.5,
    widthPercent: 0.25, heightPercent: 0.2, viewportWidth: 1200, viewportHeight: 800 },
];
const quote: ComposerQuote = { id: "quoted-answer", role: "assistant", content: "exact previous reply\nsecond line" };
const input = "Question @main.ts";
const modelInput = "File reference: C:/A/main.ts\n\nQuoted Assistant message:\n" + quote.content + "\n\n" + input;
const attachment = { id: "text", artifact_id: "artifact-A", kind: "document", file_name: "pasted.txt",
  media_type: "text/plain", size_bytes: 12, input_source: "pasted_text", source_char_count: 12 };
const buffers = () => ({
  textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() },
  thinkingStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() },
});
const receipt = () => ({ type: "command.result", command: "conversation.truncate", level: "success", message: "" });
const persistedInput = (display = input) => ({
  id: "input-user", role: "user", content: modelInput, display_content: display,
  context_refs: refs, quoted_message: quote, attachments: [attachment], timestamp: 1,
});
const synced = (session: Record<string, unknown>) => handleSessionEvent({
  type: "session.synced", protocol_version: "1.0.0", active_conversation_id: "A",
  session: { session_id: "input-session", active_conversation_id: "A", workspace_root: "C:/A", ...session },
} as ServerEvent, buffers());

beforeEach(() => {
  vi.clearAllMocks();
  resetPendingUserMessagesForTests();
  clearDiffCommentScope("A");
  mocks.receipt.mockResolvedValue(receipt());
  useAppStore.setState({ ...initial, appMode: "chat", conversationId: "A", workingDirectory: "C:/A",
    conversations: [{ id: "A", title: "A", updatedAt: "", workspaceRoot: "C:/A" }],
    messages: [], conversationMessages: {}, conversationStreaming: {}, conversationRecallTruncations: {},
    conversationHistoryPages: {}, conversationAgentStates: {}, conversationWorkbenchStates: {},
    isConnected: true, serverReady: true, isStreaming: false, runtimeSession: null,
    draft: "", attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null, sideChats: {} }, true);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("user input, model context and durable display", () => {
  it("preserves inline reference names and stable icon descriptors through the actual send/hydration/display/recall envelope", async () => {
    const references: InlineComposerReference[] = [
      { kind: "plugin", name: "电脑", configName: "computer-use@runtime", path: "plugin://computer-use@runtime", pluginPath: "C:/plugins/computer-use", iconVariant: "composer" },
      { kind: "skill", name: "playwright", displayName: "Playwright CLI Skill", path: "C:/skills/playwright/SKILL.md", iconVariant: "small" },
      { kind: "url", name: "继续完成 MiniCode UI 复刻", path: "codex://threads/other-chat" },
    ];
    const display = references.map(composerReferenceMarkdown).join(" ") + " 123";
    expect(sendChatMessage({ displayContent: display, backendContent: display, contextRefs: references, conversationId: "A" })).toBe(true);
    const command = mocks.send.mock.calls.find(([value]) => value.type === "user_message")![0] as UserMessageCommand;
    expect(command).toMatchObject({ display_content: display, context_refs: references, plugins: [{ config_name: "computer-use@runtime", path: "plugin://computer-use@runtime" }],
      skills: [{ name: "playwright", path: "C:/skills/playwright/SKILL.md" }] });
    const [restored] = hydrateMessages([{ id: command.user_message_id, role: "user", content: command.content,
      display_content: command.display_content, context_refs: JSON.parse(JSON.stringify(command.context_refs)) }]);
    useAppStore.setState({ messages: [restored], conversationMessages: { A: [restored] } });
    render(<UserMessageCell cell={projectMessagesToTurns([restored], false)[0].userCell!} conversationId="A" isTranscriptMode />);
    expect(document.querySelectorAll(".user-cell-content .composer-inline-reference")).toHaveLength(0);
    await waitFor(() => expect(document.querySelector(".user-cell-content")?.textContent).toBe("123"));
    expect(document.querySelectorAll(".user-cell-attachments .user-cell-attachment-chip")).toHaveLength(3);
    expect(document.querySelector(".user-cell-attachments")!.textContent).toContain("电脑");
    expect(document.querySelector(".user-cell-attachments")!.textContent).toContain("Playwright CLI Skill");
    expect(document.querySelector(".user-cell-attachments")!.textContent).toContain("继续完成 MiniCode UI 复刻");
    expect(document.querySelector(".user-cell-bubble")!.textContent).not.toContain("plugin://");
    expect(await useAppStore.getState().recallMessage(restored.id)).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ draft: display, selectedMentions: [references[0], references[2]], selectedSkills: [references[1]] });
  });

  it("keeps a references-only input above the transcript bubble without showing serialized wrappers or an empty bubble", async () => {
    const reference = { kind: "plugin" as const, name: "电脑", configName: "computer-use@runtime", path: "plugin://computer-use@runtime" };
    const [message] = hydrateMessages([{ id: "only-reference", role: "user", content: composerReferenceMarkdown(reference), context_refs: [reference] }]);
    render(<UserMessageCell cell={projectMessagesToTurns([message], false)[0].userCell!} conversationId="unlisted-history-owner" isTranscriptMode />);
    await waitFor(() => expect(document.querySelector(".user-cell-attachments")?.textContent).toContain("电脑"));
    expect(document.querySelector(".user-cell-bubble")).toBeNull();
    expect(document.querySelector('img[src*="/api/plugins/asset"]')).toBeNull();
  });
  it("round trips ordinary Diff comments into a readonly count preview and restores them separately on recall", async () => {
    const comment: DiffComment = { type: "comment", content: [{ content_type: "text", text: "只改这个旧行范围" }],
      position: { path: "src/app.ts", side: "left", line: 103, start_line: 100 },
      localWorkspaceRoot: "C:/A", localDiffHunk: "@@ -100,4 +90,2 @@\n-old\n+new" };
    const commentRef = { kind: "diff_comment" as const, name: "app.ts", path: comment.position.path, comment };
    const prompt = formatDiffCommentsPrompt(input, [comment]);
    expect(sendChatMessage({ displayContent: input, backendContent: prompt, contextRefs: [commentRef], conversationId: "A" })).toBe(true);
    const command = mocks.send.mock.calls.find(([value]) => value.type === "user_message")![0] as UserMessageCommand;
    expect(command.content).toBe(prompt);
    const [restored] = hydrateMessages([{ id: command.user_message_id, role: "user", content: command.content,
      display_content: command.display_content, context_refs: JSON.parse(JSON.stringify(command.context_refs)) }]);
    useAppStore.setState({ messages: [restored], conversationMessages: { A: [restored] } });
    const turn = projectMessagesToTurns([restored], false)[0];
    render(<UserMessageCell cell={turn.userCell!} conversationId="A" isTranscriptMode />);
    fireEvent.click(await screen.findByRole("button", { name: "查看 1 条评论" }));
    expect(screen.getByRole("region", { name: "Diff 评论预览" }).textContent).toContain("100-103");
    expect(screen.getByText("L")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "移除所有 Diff 评论" })).toBeNull();
    expect(screen.queryByText(prompt)).toBeNull();
    expect(await useAppStore.getState().recallMessage(restored.id)).toBe(true);
    expect(useAppStore.getState().draft).toBe(input);
    expect(useAppStore.getState().selectedMentions).toEqual([]);
    expect(readDiffCommentState("A").comments).toEqual([comment]);
  });
  it("sends the exact display/ref/quote envelope while preserving assembled model input", () => {
    expect(sendChatMessage({ displayContent: input, backendContent: modelInput, conversationId: "A",
      contextRefs: refs, quotedMessage: quote, attachments: [attachment] })).toBe(true);
    const command = mocks.send.mock.calls.find(([value]) => value.type === "user_message")![0] as UserMessageCommand;
    expect(command).toMatchObject({ content: modelInput, display_content: input, context_refs: refs, quoted_message: quote });
    const local = useAppStore.getState().messages[0];
    expect(local).toMatchObject({ content: input, backendContent: modelInput, contextRefs: refs, quotedMessage: quote });
    const [restored] = hydrateMessages([{ ...persistedInput(), id: command.user_message_id }]);
    expect(restored).toMatchObject({ content: input, backendContent: modelInput, contextRefs: refs, quotedMessage: quote });
    expect(restored.attachmentRefs?.[0]).toMatchObject({ inputSource: "pasted_text", sourceCharCount: 12 });
  });

  it("restores a browser annotation preview and opens only the selected page from a multi-page message", async () => {
    const open = vi.spyOn(contextActions, "openContextReference").mockImplementation(() => {});
    const screenshotId = "browser-screenshot-test";
    const first = { ...refs[5], browserScreenshotId: screenshotId,
      browserSelections: [{ kind: "region" }], previewDataUrl: "data:image/png;base64,UNTRUSTED" };
    const second = { ...refs[5], url: "https://other.test/", path: "browser-comment:direct:0", targetId: "tab-B", note: "Other comment",
      browserSelections: [{ kind: "element", elementType: "button", immediateText: "Submit" }] };
    const extraAnchor = { ...second, path: "browser-comment:direct:1", browserSelections: [{ kind: "region" }] };
    const [message] = hydrateMessages([{ id: "annotation-input", role: "user", content: "Review this",
      context_refs: [first, second, extraAnchor], attachments: [{ id: screenshotId, kind: "image", file_name: "crop.png",
        media_type: "image/png", size_bytes: 32, artifact_id: "area-crop" }] }]);
    expect(message.contextRefs?.[0]).not.toHaveProperty("previewDataUrl");
    const { container } = render(<UserMessageCell cell={projectMessagesToTurns([message], false)[0].userCell!}
      conversationId="A" isTranscriptMode />);
    const trigger = await screen.findByRole("button", { name: /this exact target/ });
    expect(container.querySelectorAll("[data-annotation-attachment]")).toHaveLength(1);
    fireEvent.mouseEnter(trigger);
    const preview = screen.getByRole("dialog");
    expect(preview.textContent).toContain("所选区域截图已添加");
    expect(preview.querySelectorAll("button")).toHaveLength(2);
    expect(preview.textContent).toContain("已选择 2 项");
    expect(preview.textContent).toContain("区域 1");
    expect(preview.textContent).toContain("Submit");
    expect(preview.querySelector("img")).toBeNull();
    expect(container.querySelectorAll(".user-cell-attachment-image")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "crop.png" })).toBeTruthy();
    expect(preview.innerHTML).not.toContain("UNTRUSTED");
    fireEvent.keyDown(preview, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Other comment/ }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ targetId: "tab-B" }), "A", expect.anything());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps an explicit empty display for reference-only input", async () => {
    expect(sendChatMessage({ displayContent: "", backendContent: "File reference: C:/A/main.ts",
      contextRefs: [refs[0]], conversationId: "A" })).toBe(true);
    expect(useAppStore.getState().messages[0].content).toBe("");
    const [restored] = hydrateMessages([persistedInput("")]);
    expect(restored.content).toBe("");
    const turn = projectMessagesToTurns([restored], false)[0];
    render(<UserMessageCell cell={turn.userCell!} conversationId="A" isTranscriptMode />);
    expect((await screen.findByLabelText("消息上下文")).textContent).toContain("main.ts");
    expect(screen.queryByText(modelInput)).toBeNull();
    expect(screen.queryByRole("button", { name: "取消引用" })).toBeNull();
  });

  it("recalls literal authored text and restores all original refs and quote after authoritative truncation", async () => {
    const messages = hydrateMessages([persistedInput()]);
    useAppStore.setState({ messages, conversationMessages: { A: messages } });
    mocks.receipt.mockImplementationOnce(async () => {
      useAppStore.getState().hydrateConversationMessages("A", [], { activate: true, isStreaming: false });
      return receipt();
    });
    expect(await useAppStore.getState().recallMessage("input-user")).toBe(true);
    const current = useAppStore.getState();
    expect(current.draft).toBe(input);
    expect(current.selectedMentions).toMatchObject(refs.filter((ref) => ref.kind !== "skill"));
    expect(current.selectedSkills).toMatchObject(refs.filter((ref) => ref.kind === "skill"));
    expect(current.quotedMessage).toEqual(quote);
  });

  it("leaves old stored text intact when the history has no original display metadata", async () => {
    const [old] = hydrateMessages([{ id: "old-input", role: "user", content: input, context_refs: [refs[0]] }]);
    expect(old.backendContent).toBeUndefined();
    useAppStore.setState({ messages: [old], conversationMessages: { A: [old] } });
    expect(await useAppStore.getState().recallMessage("old-input")).toBe(true);
    expect(useAppStore.getState().draft).toBe(input);
    expect(useAppStore.getState().quotedMessage).toBeNull();
  });

  it("regenerates the saved assembled input once while retaining the original display and quote", async () => {
    const user = hydrateMessages([persistedInput()])[0];
    const assistant: ChatMessage = { id: "assistant", role: "assistant", content: "owned answer", artifacts: [], timestamp: 2, terminalStatus: "completed" };
    useAppStore.setState({ messages: [user, assistant], conversationMessages: { A: [user, assistant] } });
    render(<AssistantMarkdownCell cell={{ kind: "assistant_markdown", id: "final", messageId: "assistant",
      markdownSource: "owned answer", phase: "final", copyable: false, createdAt: 2 }} conversationId="A" workspaceRoot="C:/A" />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重新生成" }));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({
      type: "user_message", content: modelInput, display_content: input, quoted_message: quote, retry_from_message_id: "input-user",
    })));
    const command = mocks.send.mock.calls.find(([value]) => value.type === "user_message")![0] as UserMessageCommand;
    expect(command.context_refs).toMatchObject(refs);
    expect(command.content.match(/File reference:/g)).toHaveLength(1);
  });
});

describe("queued and steer input restoration", () => {
  it("restores input metadata before its existing assistant placeholder without treating the assistant as a user", () => {
    const placeholder: ChatMessage = { id: "queued-assistant", role: "assistant", content: "", artifacts: [], timestamp: 1,
      queueState: "queued", queueMessageId: "queued-assistant" };
    useAppStore.setState({ messages: [placeholder], conversationMessages: {} });
    act(() => synced({ active_stream_conversation_ids: [], queued_user_messages: [{
      conversation_id: "A", message_id: "queued-assistant", user_message_id: "queued-user",
      content: modelInput, display_content: "", context_refs: refs, quoted_message: quote, attachments: [attachment],
    }] }));
    const current = useAppStore.getState().messages;
    expect(current.map((message) => [message.id, message.role])).toEqual([["queued-user", "user"], ["queued-assistant", "assistant"]]);
    expect(current[0]).toMatchObject({ content: "", backendContent: modelInput, contextRefs: refs, quotedMessage: quote });
    expect(current[0].attachmentRefs?.[0]).toMatchObject({ artifactId: "artifact-A", sourceCharCount: 12 });
  });

  it("restores a steered input with its display/ref/quote and original attachment metadata", () => {
    const assistant: ChatMessage = { id: "live-assistant", role: "assistant", content: "", blocks: [], artifacts: [], timestamp: 1, isStreaming: true };
    useAppStore.setState({ messages: [assistant], conversationMessages: { A: [assistant] }, isStreaming: true });
    act(() => synced({ active_stream_conversation_ids: ["A"], active_task_id: "run-A", pending_turn_inputs: [{
      mode: "steer", conversation_id: "A", message_id: "steer-placeholder", user_message_id: "steer-user",
      target_message_id: "live-assistant", content: modelInput, display_content: input,
      context_refs: refs, quoted_message: quote, attachments: [attachment],
    }] }));
    const current = useAppStore.getState().messages;
    expect(current[1]).toMatchObject({ id: "steer-user", role: "user", content: input, backendContent: modelInput,
      contextRefs: refs, quotedMessage: quote, steeredIntoMessageId: "live-assistant" });
    expect(current[1].attachmentRefs?.[0]).toMatchObject({ inputSource: "pasted_text", sourceCharCount: 12 });
    expect(current[0].id).toBe("live-assistant");
  });

  it("preserves a known local display when an old queued snapshot lacks display metadata", () => {
    const local = hydrateMessages([persistedInput()])[0];
    act(() => {
      useAppStore.setState({ messages: [local], conversationMessages: {} });
      synced({ active_stream_conversation_ids: [], queued_user_messages: [{
        conversation_id: "A", message_id: "queued-assistant", user_message_id: "input-user", content: modelInput,
      }] });
    });
    expect(useAppStore.getState().messages[0].content).toBe(input);
  });

  it("W7FE1-01: ComputerUseApprovalCard sends persist in _meta with empty content, guards incomplete metadata, renders subtitle, and survives localStorage failure", async () => {
    const { ComputerUseApprovalCard, isComputerUseApproval } = await import("./ComputerUseApprovalCard");
    // Incomplete or non-app computer-use requests must not match isComputerUseApproval
    expect(isComputerUseApproval({
      requestId: "req-missing",
      conversationId: "A",
      question: "Allow audio?",
      status: "pending",
      elicitation: {
        mode: "form",
        meta: { codex_approval_kind: "mcp_tool_call", connector_id: "computer-use" },
      },
    } as never)).toBe(false);

    const validRequest = {
      requestId: "req-cua-1",
      conversationId: "A",
      question: "Allow Safari?",
      status: "pending" as const,
      elicitation: {
        mode: "form" as const,
        meta: {
          codex_approval_kind: "mcp_tool_call" as const,
          connector_id: "computer-use" as const,
          connector_name: "Computer Use",
          subtitle: "Will capture Safari window only.",
          persist: ["session", "always"] as ("session" | "always")[],
          riskLevel: "low" as const,
          tool_params: { app: "com.apple.Safari" },
          tool_params_display: [{ name: "app", display_name: "App", value: "Safari" }],
        },
      },
    };
    expect(isComputerUseApproval(validRequest as never)).toBe(true);

    useAppStore.setState({ pendingAskUser: validRequest as never, askUserQueue: [] });
    mocks.promptResponse.mockResolvedValueOnce({ type: "command.result", level: "success", message: "ok" });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });

    try {
      render(<ComputerUseApprovalCard request={validRequest as never} />);
      expect(screen.getByText("Will capture Safari window only.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "始终允许" }));
      await waitFor(() => expect(mocks.promptResponse).toHaveBeenCalledTimes(1));
      const sentCommand = mocks.promptResponse.mock.calls[0][0];
      expect(sentCommand.response.response).toEqual({
        action: "accept",
        content: {},
        _meta: { persist: "always" },
      });
      // localStorage.setItem error must never prevent clearing the settled approval
      await waitFor(() => expect(useAppStore.getState().pendingAskUser).toBeNull());
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
