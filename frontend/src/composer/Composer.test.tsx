/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler, useLayoutEffect } from "react";
import type { ComposerSelection } from "./input-selection";
import type { RichComposerDocument } from "./rich-composer-document";
import type { ComposerReferenceInsertion } from "./composer-references";
import type { SendChatMessageOptions } from "../chat/send-chat-message";
import { emptyComposerDraft, flushComposerDrafts } from "../stores/composer-drafts";
import { retainFailedComposerInput, restoreRetainedComposerInput } from "./retained-composer-inputs";
import { handleCommandResultEvent } from "../chat/command-result-events";
import { translate } from "../i18n";

const mocks = vi.hoisted(() => {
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

  return {
    sendClientCommand: vi.fn(() => true),
    sendClientCommandAwaitResult: vi.fn(),
    sendChatMessage: vi.fn((_options: SendChatMessageOptions): boolean | Promise<boolean> => true),
    pushToast: vi.fn(),
    buildContextPayload: vi.fn(async () => "File: src/App.tsx\n```tsx\nexport const value = 1;\n```"),
    buildContextNativeAttachments: vi.fn(async () => ({ attachments: [], attachmentRefs: [], notes: "" })),
    promptResponse: vi.fn(async () => ({ type: "command.result", level: "success", message: "", data: {} })),
    menuSelection: "/usage",
  };
});

vi.mock("../protocol/ws-outbox", () => ({
  LONG_COMMAND_RESULT_TIMEOUT_MS: 600_000,
  registerWebSocketSender: vi.fn(),
  sendClientCommand: mocks.sendClientCommand,
  sendClientCommandAwaitResult: mocks.sendClientCommandAwaitResult,
  commandResultSucceeded: (event: { level?: string }) => event.level !== "error" && event.level !== "failed",
  sendPromptResponseCommand: mocks.promptResponse,
  resolveClientCommandResult: vi.fn(() => false),
}));

vi.mock("../chat/send-chat-message", async load => ({
  ...await load<typeof import("../chat/send-chat-message")>(),
  sendChatMessage: mocks.sendChatMessage,
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: mocks.pushToast,
}));

vi.mock("./context-payload", () => ({
  buildContextPayload: mocks.buildContextPayload,
  buildContextNativeAttachments: mocks.buildContextNativeAttachments,
}));

vi.mock("./ActionChipRegion", () => ({
  ContextChipRegion: () => null,
}));

vi.mock("./AttachmentStrip", () => ({
  AttachmentStrip: () => null,
}));

vi.mock("./ComposerTextarea", async () => {
  const { insertLiteralReference } = await import("../../tests/support/literal-composer-editor");
  return {
  ComposerTextarea: ({
    value,
    placeholder,
    onChange,
    onSubmit,
    referenceInsertion,
    ghostPrediction,
    onAcceptGhostPrediction,
  }: {
    value: string;
    placeholder?: string;
    onChange: (value: string, selection?: ComposerSelection, document?: RichComposerDocument) => void;
    onSubmit: () => void | Promise<void>;
    referenceInsertion?: ComposerReferenceInsertion;
    ghostPrediction?: string;
    onAcceptGhostPrediction?: () => void;
  }) => {
    useLayoutEffect(() => {
      if (!referenceInsertion) return;
      const next = insertLiteralReference(value, referenceInsertion);
      onChange(next.value, next.selection, next.document);
    }, [referenceInsertion]);
    return (
    <>
    <textarea
      aria-label="composer"
      data-ghost-prediction={ghostPrediction || ""}
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChange(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Tab" && ghostPrediction && onAcceptGhostPrediction) {
          event.preventDefault();
          onAcceptGhostPrediction();
          return;
        }
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          void onSubmit();
        }
      }}
    />
    </>
    );
  },
  };
});

vi.mock("./MenuOverlay", () => ({
  MenuOverlay: ({ open, kind, onSelect }: { open: boolean; kind: string; onSelect: (value: string) => void }) => (
    open
      ? <button type="button" onClick={() => onSelect(mocks.menuSelection)}>{kind === "skill" ? "Mock skill option" : "Mock slash option"}</button>
      : null
  ),
}));

vi.mock("./FooterRow", () => ({
  FooterRow: ({ sendState, onSend }: { sendState: "idle" | "sending" | "stop" | "disabled"; onSend: () => void | Promise<void> }) => (
    <button type="button" onClick={onSend}>{sendState === "stop" ? "Stop" : "Send"}</button>
  ),
}));

vi.mock("./uploads", async load => ({
  ...await load<typeof import("./uploads")>(),
  uploadComposerFiles: vi.fn(),
}));

import { useAppStore } from "../stores";
// These cases exercise the supported literal-input mode. Rich editing has its own document/IME suite.
beforeEach(() => useAppStore.setState({ composerPlainTextMode: true }));
vi.mock("./RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));

import { Composer, loadComposerMenuOverlay, loadPromptHistoryOverlay } from "./Composer";
import { appendPromptHistory, readPromptHistory } from "./prompt-history";

beforeAll(async () => {
  await Promise.all([loadComposerMenuOverlay(), loadPromptHistoryOverlay()]);
});

const originalGetAnimations = Object.getOwnPropertyDescriptor(Element.prototype, "getAnimations");

describe("Composer goal bar", () => {
  it.each([undefined, null, Number.NaN, 1.25, 0, 17])("preserves the actual shell exit receipt (%s) and canonical tool identity", async (exitCode) => {
    const toolArgs = { cmd: "echo actual", workdir: "C:/shell-owner", tty: false };
    mocks.sendClientCommandAwaitResult.mockResolvedValueOnce({ type: "command.result", command: "terminal.exec", level: "success", message: "",
      data: { output: "ACTUAL_OUTPUT", exit_code: exitCode, tool_name: "exec_command", tool_args: toolArgs,
        turn_id: "shell-turn", user_message_id: "shell-user", assistant_message_id: "shell-assistant", tool_call_id: "shell-tool" } });
    useAppStore.setState({ conversationId: "shell-owner", workingDirectory: "C:/shell-owner", appMode: "chat", draft: "!echo actual",
      isConnected: true, isStreaming: false, currentModel: "gpt-5", messages: [], conversationMessages: {},
      conversationStreaming: {}, sideChats: {}, attachments: [], quotedMessage: null, selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false, queuedEdit: undefined, activeGoal: null });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "terminal.exec", command: "echo actual", conversation_id: "shell-owner", workspace_root: "C:/shell-owner", record_transcript: true,
    }), "terminal.exec"));
    await waitFor(() => expect(useAppStore.getState().messages.some(message => message.id === "shell-assistant")).toBe(true));
    const assistant = useAppStore.getState().messages.find(message => message.id === "shell-assistant")!;
    const knownExit = typeof exitCode === "number" && Number.isInteger(exitCode);
    expect(assistant.blocks?.[0]).toMatchObject({ type: "tool_call", record: { id: "shell-tool", name: "exec_command", args: toolArgs,
      summary: "ACTUAL_OUTPUT", status: knownExit ? exitCode === 0 ? "success" : "failed" : "pending" } });
    expect(assistant.terminalStatus).toBe(knownExit ? exitCode === 0 ? "completed" : "failed" : undefined);
    const record = assistant.blocks?.[0]?.type === "tool_call" ? assistant.blocks[0].record : undefined;
    expect(record?.exitCode).toBe(knownExit ? exitCode : undefined);
    expect(record?.commandId).toBeUndefined();
    if (!knownExit) {
      expect(assistant.completedAt).toBeUndefined();
      const block = assistant.blocks?.[0];
      expect(block?.type === "tool_call" ? block.record.finishedAt : undefined).toBeUndefined();
    }
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
  });

  it("keeps a delayed shell receipt on its original chat without completing the new chat", async () => {
    let finish!: (value: unknown) => void;
    mocks.sendClientCommandAwaitResult.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({ conversationId: "shell-owner", workingDirectory: "C:/shell-owner", appMode: "chat", draft: "!echo actual",
      isConnected: true, isStreaming: false, currentModel: "gpt-5", messages: [], conversationMessages: {},
      conversationStreaming: {}, sideChats: {}, attachments: [], quotedMessage: null, selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false, queuedEdit: undefined, activeGoal: null });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalled());
    act(() => useAppStore.setState({ conversationId: "new-owner", workingDirectory: "C:/new-owner", draft: "KEEP_NEW_DRAFT", messages: [] }));
    await act(async () => finish({ type: "command.result", command: "terminal.exec", level: "success", message: "",
      data: { output: "OLD_RUNNING_OUTPUT", status: "pending", tool_name: "exec_command", tool_args: { cmd: "echo actual", workdir: "C:/shell-owner" },
        command_id: "bg-real-owner", session_id: 1000, assistant_message_id: "old-shell-assistant" } }));
    const state = useAppStore.getState();
    expect(state.draft).toBe("KEEP_NEW_DRAFT");
    expect(state.messages).toEqual([]);
    const assistant = state.conversationMessages["shell-owner"].find(message => message.id === "old-shell-assistant")!;
    expect(assistant.terminalStatus).toBeUndefined();
    expect(assistant.completedAt).toBeUndefined();
    expect(assistant.blocks?.[0]).toMatchObject({ type: "tool_call", record: { status: "pending", commandId: "bg-real-owner", summary: "OLD_RUNNING_OUTPUT" } });
  });

  it("routes a template through the upload fence and sends attachments and quoted context", async () => {
    const quote = { id: "template-quote", role: "assistant" as const, content: "Quoted template context" };
    const uploading = { id: "template-upload", name: "notes.txt", type: "text/plain", size: 12, status: "uploading" as const, conversationId: "template-owner" };
    useAppStore.setState({ conversationId: "template-owner", workingDirectory: "", appMode: "chat", draft: "/analyze inspect",
      currentModel: "gpt-5", isConnected: true, isStreaming: false, runtimeSession: null, attachments: [uploading],
      quotedMessage: quote, selectedMentions: [], selectedSkills: [], slashPanelOpen: false, mentionPanelOpen: false,
      slashCommands: [{ name: "analyze", command: "analyze", type: "template", label: "/analyze", description: "Analyze" }] });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining("仍在上传"), "warning", 3500));
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ attachments: [{ ...uploading, status: "ready", attachment: { id: "file-id", artifact_id: "artifact-id", file_name: "notes.txt", kind: "document", media_type: "text/plain" } }] }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      displayContent: "/analyze inspect", backendContent: expect.stringContaining("Quoted template context"), quotedMessage: quote,
      attachments: [expect.objectContaining({ artifact_id: "artifact-id" })], attachmentRefs: [expect.objectContaining({ artifactId: "artifact-id" })], skipLocalAppend: false,
    })));
    await waitFor(() => expect(useAppStore.getState().attachments).toEqual([]));
    expect(useAppStore.getState().quotedMessage).toBeNull();
    expect(useAppStore.getState().draft).toBe("");
  });
  beforeEach(() => {
    localStorage.clear();
    // JSDOM does not run CSS animations; keep the real spinner lifecycle with an empty native animation list.
    Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] });
    mocks.sendClientCommand.mockClear();
    mocks.sendClientCommandAwaitResult.mockReset();
    mocks.sendClientCommandAwaitResult.mockImplementation(async command => {
      const previous = useAppStore.getState().activeGoal;
      return { type: "command.result", command: "goal", level: "success", message: "Updated", data: {
        conversation_id: command.conversation_id, revision: 999999,
        goal: command.action === "clear" ? {} : { text: command.text || previous?.text || "Goal",
          status: command.action === "pause" ? "paused" : "active" },
      } };
    });
    mocks.sendChatMessage.mockClear();
    mocks.pushToast.mockClear();
    mocks.buildContextPayload.mockClear();
    mocks.promptResponse.mockClear();
    mocks.menuSelection = "/usage";
    useAppStore.setState({
      activeConversationDraftId: null,
      retainedComposerInputs: {}, retainedInputEdit: undefined,
      pendingConversationCreateId: null,
      pendingConversationSwitchId: null,
      pendingApproval: null,
      approvalQueue: [],
      pendingAskUser: null,
      askUserQueue: [],
      pendingDiffReview: null,
      diffReviewQueue: [],
      quotedMessage: null,
      activeGoal: null,
      goalMode: false,
    });
  });

  afterEach(() => {
    cleanup();
    if (originalGetAnimations) Object.defineProperty(Element.prototype, "getAnimations", originalGetAnimations);
    else Reflect.deleteProperty(Element.prototype, "getAnimations");
  });

  it("owns the wake hint and timer together through input, adjacent plan progress, and early wake", () => {
    const previous = useAppStore.getState();
    const sleep = { type: "sleep" as const, id: "sleep1", durationMs: 120_000, startedAtMs: Date.now(), completedAtMs: null };
    const answer = { id: "run-answer", turnId: "turn", role: "assistant" as const, timestamp: 100, artifacts: [],
      content: "", isStreaming: true, requestedReasoningEffort: "persistent", blocks: [sleep] };
    useAppStore.setState({ conversationId: "timer-owner", currentModel: "test", draft: "", messages: [answer], isStreaming: true,
      effortLevel: "low", plan: { threadId: "timer-owner", turnId: "turn", plan: [{ step: "Wait", status: "in_progress" }] } });
    try {
      const view = render(<Composer />);
      const input = screen.getByLabelText("composer") as HTMLTextAreaElement;
      expect(input.placeholder).toBe("发送消息以唤醒 MiniCode");
      const timer = screen.getByRole("timer");
      expect(timer.textContent).toContain("休眠中");
      expect(timer.parentElement?.querySelector(".turn-plan-pill")).toBeTruthy();
      fireEvent.change(input, { target: { value: "keep draft" } });
      act(() => useAppStore.getState().recordSleepItem({ ...sleep, completedAtMs: Date.now() }, "timer-owner", "run-answer", "turn"));
      expect(screen.getByRole("timer").textContent).toBe("处理中");
      expect(input.placeholder).toBe("和 MiniCode 一起工作");
      expect(input.value).toBe("keep draft");
      act(() => useAppStore.setState({ messages: [answer], pendingConversationSwitchId: "next" }));
      expect(screen.queryByRole("timer")).toBeNull();
      expect(input.placeholder).toBe("和 MiniCode 一起工作");
      act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
      view.rerender(<Composer minimal />);
      expect(screen.queryByRole("timer")).toBeNull();
      expect(screen.queryByPlaceholderText("发送消息以唤醒 MiniCode")).toBeNull();
    } finally {
      cleanup();
      useAppStore.setState(previous, true);
    }
  });

  it("retires a recalled failed input through its new submission and restores the newer draft", async () => {
    useAppStore.setState({ conversationId: "retry-owner", workingDirectory: "", draft: "keep newer draft", richDraft: undefined,
      attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null, isConnected: true, isStreaming: false,
      messages: [], sideChats: {}, conversationMessages: {}, conversationStreaming: {}, currentModel: "gpt-5", activeGoal: null });
    retainFailedComposerInput({ owner: { kind: "conversation", id: "retry-owner", workspaceRoot: "" },
      message: { id: "recalled-failure", role: "user", content: "retry original input", timestamp: 1, artifacts: [], deliveryStatus: "failed" },
      draft: { ...emptyComposerDraft(), draft: "retry original input" }, comments: [] });
    restoreRetainedComposerInput("recalled-failure");
    mocks.sendChatMessage.mockResolvedValueOnce(true);
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(useAppStore.getState().retainedComposerInputs).toEqual({}));
    expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ displayContent: "retry original input" }));
    await waitFor(() => expect(useAppStore.getState().draft).toBe("keep newer draft"));
    expect(useAppStore.getState().retainedInputEdit).toBeUndefined();
  });

  it.each(["build", "plan"] as const)("keeps the %s composer out of 32 transcript frame updates", async (agentMode) => {
    const history = Array.from({ length: 256 }, (_, index) => ({ id: `perf-history-${index}`,
      role: "assistant" as const, content: "settled ".repeat(512), timestamp: index, terminalStatus: "completed" as const }));
    useAppStore.setState({ conversationId: "perf-owner", workingDirectory: "", agentMode, isStreaming: true,
      messages: [...history, { id: "perf-answer", role: "assistant", content: "", timestamp: 300, isStreaming: true,
        blocks: [{ type: "text", itemId: "perf-text", content: "seed", source: "model_final", status: "in_progress", isStreaming: true }] }],
      draft: "KEEP_PERF_DRAFT", richDraft: undefined, promptDrafts: {}, attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false, isConnected: true, currentModel: "gpt-5", activeGoal: null });
    let commits = 0;
    render(<Profiler id="composer-performance" onRender={() => { commits += 1; }}><Composer /></Profiler>);
    await act(async () => Promise.resolve());
    commits = 0;
    let legacyTranscriptNotifications = 0;
    const stop = useAppStore.subscribe(state => state.messages, () => { legacyTranscriptNotifications += 1; });
    const started = performance.now();
    try {
      for (let index = 0; index < 32; index++) await act(async () => {
        useAppStore.getState().appendAgentMessageDelta("perf-text", ` frame-${index}`, "perf-owner", "perf-answer", "model_final");
      });
      console.info("PERF", JSON.stringify({ scenario: `composer-${agentMode}`, historyMessages: 256, frames: 32,
        legacyTranscriptNotifications, composerCommits: commits, elapsedMs: performance.now() - started }));
      expect(legacyTranscriptNotifications).toBe(32);
      expect(commits).toBe(0);
      expect(useAppStore.getState().draft).toBe("KEEP_PERF_DRAFT");
    } finally { stop(); }
  });

  it.each(["old draft", "/permissions auto"])("does not start preparing or dispatching %s while switching owners", async (draft) => {
    useAppStore.setState({ conversationId: "old-owner", pendingConversationSwitchId: "new-owner", draft,
      currentModel: "gpt-5", isConnected: true, isStreaming: false, attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false });
    render(<Composer />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "composer" }), { key: "Enter" });
    await act(async () => Promise.resolve());
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(mocks.buildContextPayload).not.toHaveBeenCalled();
    expect(mocks.sendClientCommand).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe(draft);
  });

  it("submits once while context preparation is pending and preserves a newly typed draft", async () => {
    let finishContext!: (value: string) => void;
    mocks.buildContextPayload.mockReturnValueOnce(new Promise((resolve) => { finishContext = resolve; }));
    useAppStore.setState({
      conversationId: "send-owner", draft: "first draft", currentModel: "gpt-5",
      isConnected: true, isStreaming: false, attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false,
    });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "composer" }), { key: "Enter" });
    expect(mocks.buildContextPayload).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole("textbox", { name: "composer" }), { target: { value: "next draft" } });
    await act(async () => finishContext(""));
    expect(mocks.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ displayContent: "first draft" }));
    expect(useAppStore.getState().draft).toBe("next draft");
  });

  it("retains the original input independently when preparation fails after the next draft was typed", async () => {
    let reject!: (error: Error) => void;
    mocks.buildContextPayload.mockReturnValueOnce(new Promise((_resolve, failure) => { reject = failure; }));
    useAppStore.setState({ conversationId: "failed-owner", workingDirectory: "C:/failed-owner", draft: "original unsent input",
      isConnected: true, isStreaming: false, currentModel: "gpt-5", messages: [], attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false, queuedEdit: undefined });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(useAppStore.getState().draft).toBe("");
    fireEvent.change(screen.getByRole("textbox", { name: "composer" }), { target: { value: "newer authored input" } });
    await act(async () => reject(new Error("Actual preparation failure")));
    expect(useAppStore.getState().draft).toBe("newer authored input");
    const inputs = Object.values(useAppStore.getState().retainedComposerInputs);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ owner: { kind: "conversation", id: "failed-owner", workspaceRoot: "C:/failed-owner" },
      message: { content: "original unsent input", deliveryStatus: "failed", failureMessage: "Actual preparation failure" }, draft: { draft: "original unsent input" } });
    expect(useAppStore.getState().messages).toEqual([inputs[0].message]);
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
  });

  it("does not label an unconfirmed transport result as a retained failed input", async () => {
    mocks.sendChatMessage.mockImplementationOnce(options => { options.onSubmitted?.(); return Promise.resolve(false); });
    useAppStore.setState({ conversationId: "unconfirmed-owner", draft: "submitted input", isConnected: true, isStreaming: false,
      currentModel: "gpt-5", messages: [], attachments: [], selectedMentions: [], selectedSkills: [], queuedEdit: undefined });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(Object.values(useAppStore.getState().retainedComposerInputs)).toEqual([
      expect.objectContaining({ unconfirmed: true, message: expect.objectContaining({ deliveryStatus: "sending" }) }),
    ]);
  });

  it("does not resurrect a confirmed deleted conversation when its pending preparation rejects", async () => {
    let reject!: (error: Error) => void;
    mocks.buildContextPayload.mockReturnValueOnce(new Promise((_resolve, failure) => { reject = failure; }));
    useAppStore.setState({ conversationId: "deleted-prepare-owner", workingDirectory: "C:/deleted-prepare-owner", draft: "old input",
      isConnected: true, isStreaming: false, currentModel: "gpt-5", messages: [], attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false, queuedEdit: undefined });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {
      handleCommandResultEvent({ type: "command.result", command: "conversation.delete", level: "success", message: "",
        data: { conversation_id: "deleted-prepare-owner", deleted: true } });
      await flushComposerDrafts();
    });
    act(() => useAppStore.setState({ conversationId: "next-owner", workingDirectory: "C:/next-owner", draft: "new owner input", messages: [] }));
    await act(async () => reject(new Error("Late context error")));
    expect(useAppStore.getState().draft).toBe("new owner input");
    expect(useAppStore.getState().retainedComposerInputs).toEqual({});
    expect(useAppStore.getState().messages).toEqual([]);
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
  });

  it("captures the selected live turn before preparing composer context", async () => {
    let finishContext!: (value: string) => void;
    mocks.buildContextPayload.mockReturnValueOnce(new Promise(resolve => { finishContext = resolve; }));
    useAppStore.setState({ conversationId: "steer-owner", workingDirectory: "C:/steer-owner", draft: "change this turn", currentModel: "gpt-5",
      isConnected: true, isStreaming: true, followUpBehavior: "steer", attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false,
      messages: [{ id: "old-answer", turnId: "original-live-turn", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true }] });
    render(<Composer />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "composer" }), { key: "Enter" });
    await waitFor(() => expect(mocks.buildContextPayload).toHaveBeenCalled());
    act(() => useAppStore.setState({ messages: [{ id: "new-answer", turnId: "later-live-turn", role: "assistant", content: "new work", artifacts: [], timestamp: 2, isStreaming: true }] }));
    await act(async () => finishContext(""));
    expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ busyBehavior: "steer", expectedTurnId: "original-live-turn" }));
  });

  it.each([true, false])("clears only the original owner's unchanged composer after a delayed submission returns %s", async (accepted) => {
    let finishSend!: (value: boolean) => void;
    mocks.sendChatMessage.mockReturnValueOnce(new Promise((resolve) => { finishSend = resolve; }));
    useAppStore.setState({ conversationId: "send-owner-a", workingDirectory: "C:/owner-a", draft: "A requested task",
      currentModel: "gpt-5", isConnected: true, isStreaming: false, attachments: [], selectedMentions: [], selectedSkills: [],
      quotedMessage: null, slashPanelOpen: false, mentionPanelOpen: false });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalled());
    expect(useAppStore.getState().draft).toBe("");
    act(() => {
      useAppStore.getState().snapshotWorkbenchState("send-owner-a");
      useAppStore.setState({ conversationId: "send-owner-b", workingDirectory: "C:/owner-b", draft: "B unsent task" });
    });
    await act(async () => { finishSend(accepted); });

    expect(useAppStore.getState().draft).toBe("B unsent task");
    expect(useAppStore.getState().conversationWorkbenchStates["send-owner-a"].draft).toBe(accepted ? "" : "A requested task");
  });

  it("keeps raw display text and quoted metadata separate from references in the assembled input", async () => {
    const quote = { id: "quoted-A", role: "assistant" as const, content: "exact quote" };
    const mention = { kind: "file" as const, name: "App.tsx", path: "src/App.tsx" };
    useAppStore.setState({ conversationId: "display-owner", workingDirectory: "C:/A", draft: "original @literal",
      currentModel: "gpt-5", isConnected: true, isStreaming: false, attachments: [],
      selectedMentions: [mention], selectedSkills: [], quotedMessage: quote, slashPanelOpen: false, mentionPanelOpen: false });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      displayContent: "original @literal", quotedMessage: quote, contextRefs: [mention],
      backendContent: expect.stringContaining("Quoted Assistant message:\nexact quote\n\noriginal @literal"),
    })));
  });

  it.each(["quote", "annotation"])("preserves a newer %s with the same identity during context preparation", async (changed) => {
    let finishContext!: (value: string) => void;
    mocks.buildContextPayload.mockReturnValueOnce(new Promise((resolve) => { finishContext = resolve; }));
    const quote = { id: "same-quote", role: "assistant" as const, content: "old quote" };
    const mention = { kind: "browser_annotation" as const, name: "target", path: "https://example.test",
      url: "https://example.test", note: "old note" };
    useAppStore.setState({ conversationId: "display-owner", workingDirectory: "C:/A", draft: "unchanged draft",
      currentModel: "gpt-5", isConnected: true, isStreaming: false, attachments: [],
      selectedMentions: [mention], selectedSkills: [], quotedMessage: quote, slashPanelOpen: false, mentionPanelOpen: false });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    act(() => useAppStore.setState(changed === "quote"
      ? { quotedMessage: { ...quote, content: "new quote" } }
      : { selectedMentions: [{ ...mention, note: "new note" }] }));
    await act(async () => finishContext(""));
    expect(useAppStore.getState().draft).toBe("");
    expect(changed === "quote" ? useAppStore.getState().quotedMessage?.content : useAppStore.getState().selectedMentions[0]?.kind === "browser_annotation"
      ? useAppStore.getState().selectedMentions[0].note : "").toBe(changed === "quote" ? "new quote" : "new note");
  });

  it("marks Code mode for the wide composer axis", () => {
    useAppStore.setState({
      appMode: "code",
      draft: "",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      attachments: [],
      selectedSkills: [],
    });

    const { container } = render(<Composer />);

    expect(container.querySelector(".composer-container")?.getAttribute("data-layout-mode")).toBe("code");
  });

  it("applies the home project rail only until a thread takes ownership", () => {
    useAppStore.setState({ conversationId: null, messages: [], pendingConversationSwitchId: null });
    const view = render(<Composer />);
    const placement = () => view.container.querySelector(".composer-container")?.getAttribute("data-composer-placement");
    expect(placement()).toBe("home");
    act(() => useAppStore.setState({ pendingConversationSwitchId: "thread" }));
    expect(placement()).toBeNull();
    act(() => useAppStore.setState({ pendingConversationSwitchId: null, conversationId: "thread" }));
    expect(placement()).toBeNull();
    act(() => useAppStore.setState({ conversationId: null }));
    view.rerender(<Composer minimal />);
    expect(placement()).toBeNull();
  });

  it("uses the same code-layout composer in Cowork mode", () => {
    useAppStore.setState({ appMode: "cowork" });

    const { container } = render(<Composer />);

    expect(container.querySelector(".composer-container")?.getAttribute("data-layout-mode")).toBe("code");
  });

  it("shows an active goal and sends pause or clear actions", async () => {
    useAppStore.setState({
      conversationId: "conv-1",
      activeGoal: {
        id: "goal-1",
        text: "Match MiniCode desktop goal mode",
        status: "active",
      },
      appMode: "chat",
      draft: "",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    mocks.sendClientCommand.mockClear();

    expect(screen.getByText(translate("zh-CN", "追求目标"))).toBeTruthy();
    expect(screen.getByText("Match MiniCode desktop goal mode")).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "暂停目标" })); });
    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "conversation.goal.set",
      conversation_id: "conv-1",
      action: "pause",
      source: "frontend.goal",
    }, "goal");
    await waitFor(() => expect(useAppStore.getState().activeGoal?.status).toBe("paused"));

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "清除目标" })); });
    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "conversation.goal.set",
      conversation_id: "conv-1",
      action: "clear",
      source: "frontend.goal",
    }, "goal");
    expect(useAppStore.getState().activeGoal).toBeNull();
    expect(mocks.pushToast).not.toHaveBeenCalled();
  });

  it("sends resume for a paused goal", async () => {
    useAppStore.setState({
      conversationId: "conv-2",
      activeGoal: {
        id: "goal-2",
        text: "Continue the desktop parity pass",
        status: "paused",
      },
      appMode: "chat",
      draft: "",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    mocks.sendClientCommand.mockClear();

    expect(screen.getByText(translate("zh-CN", "已暂停目标"))).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: translate("zh-CN", "继续目标") })); });
    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "conversation.goal.set",
      conversation_id: "conv-2",
      action: "resume",
      source: "frontend.goal",
    }, "goal");
    expect(useAppStore.getState().activeGoal).toMatchObject({ text: "Continue the desktop parity pass", status: "active" });
    expect(screen.getByText(translate("zh-CN", "追求目标"))).toBeTruthy();
    expect(mocks.pushToast).not.toHaveBeenCalled();
  });

  it("submits the original composer text in goal mode while retaining attachments and quotes", async () => {
    const attachment = { id: "goal-file", name: "notes.txt", type: "text/plain", size: 12, status: "ready" as const,
      conversationId: "goal-mode-owner", attachment: { id: "uploaded-goal-file" } };
    const quote = { id: "goal-quote", role: "assistant" as const, content: "Preserved quote" };
    useAppStore.setState({ conversationId: "goal-mode-owner", workingDirectory: "C:/goal-mode", draft: "Pursue this actual goal",
      goalMode: true, activeGoal: null, attachments: [attachment], quotedMessage: quote, selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false, currentModel: "fixture", isConnected: true, isStreaming: false });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(useAppStore.getState().goalMode).toBe(false));
    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.goal.set",
      conversation_id: "goal-mode-owner", text: "Pursue this actual goal", action: "set" }), "goal");
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ draft: "", attachments: [attachment], quotedMessage: quote });
  });

  it("allows image-only goal submission when ready and blocks uploading images without omitting them", async () => {
    const { clearGoalEditorCacheForTests } = await import("./goal-state");
    clearGoalEditorCacheForTests();
    const uploadingImage = {
      id: "goal-img-up",
      name: "chart.png",
      type: "image/png",
      size: 53770,
      status: "uploading" as const,
      conversationId: "goal-img-owner",
    };
    const docKept = {
      id: "goal-doc-kept",
      name: "notes.txt",
      type: "text/plain",
      size: 12,
      status: "ready" as const,
      conversationId: "goal-img-owner",
    };
    const quote = { id: "goal-quote", role: "assistant" as const, content: "Preserved quote" };
    useAppStore.setState({
      conversationId: "goal-img-owner",
      workingDirectory: "C:/goal-mode",
      draft: "Inspect this screenshot",
      goalMode: true,
      activeGoal: null,
      attachments: [uploadingImage, docKept],
      quotedMessage: quote,
      selectedMentions: [],
      selectedSkills: [],
      slashPanelOpen: false,
      mentionPanelOpen: false,
      currentModel: "fixture",
      isConnected: true,
      isStreaming: false,
    });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining("仍在上传"), "warning", 3500));
    expect(mocks.sendClientCommandAwaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.goal.set" }), "goal");

    // Clear text and leave only a ready image with inline dataUrl in disconnected mock socket? Wait: attach session via ws-outbox mock or test Send enabled via dataUrl + active session mock:
    // Verify image-only ready state enables Send button (not disabled) even with empty text draft.
    const readyImage = {
      ...uploadingImage,
      status: "ready" as const,
      artifactId: "art-chart",
      attachment: { artifact_id: "art-chart", kind: "image", media_type: "image/png", file_name: "chart.png" },
    };
    act(() => useAppStore.setState({ draft: "", attachments: [readyImage, docKept] }));
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
    // Submitting offline image-only goal rejects with connection error rather than sending empty text or dropping the image.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining("连接已断开"), "error", 4500));
    expect(mocks.sendClientCommandAwaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.goal.set" }), "goal");
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ goalMode: true, attachments: [readyImage, docKept], quotedMessage: quote });
  });

  it.each(["literal", "menu"])("enters goal mode from %s input by leaving plan without submitting or dropping attachments", async entry => {
    const attachment = { id: "goal-transition-file", name: "notes.txt", type: "text/plain", size: 12, status: "ready" as const };
    const quote = { id: "goal-transition-quote", role: "assistant" as const, content: "Preserved quote" };
    mocks.menuSelection = "/goal";
    useAppStore.setState({ conversationId: "goal-transition-owner", workingDirectory: "C:/goal-transition", draft: entry === "literal" ? "/goal" : "/go Keep next text",
      goalMode: false, activeGoal: null, agentMode: "plan", pendingAgentModeChanges: {}, latestAgentModeCommandIds: {},
      permissionMode: "auto", attachments: [attachment], quotedMessage: quote, selectedMentions: [], selectedSkills: [],
      slashPanelOpen: entry === "menu", mentionPanelOpen: false, currentModel: "fixture", isConnected: true, isStreaming: false,
      slashCommands: [{ name: "goal", command: "goal", label: "/goal", description: "Set goal", source: "builtin", type: "local" }] });
    render(<Composer />);
    if (entry === "literal") fireEvent.click(screen.getByRole("button", { name: "Send" }));
    else fireEvent.click(screen.getByText("Mock slash option"));
    await waitFor(() => expect(useAppStore.getState().pendingAgentModeChanges).toEqual({}));
    expect(useAppStore.getState()).toMatchObject({ goalMode: true, agentMode: "build", permissionMode: "auto", attachments: [attachment], quotedMessage: quote,
      draft: entry === "literal" ? "" : "Keep next text" });
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.agent_mode.set", conversation_id: "goal-transition-owner", agent_mode: "build" }), "conversation.agent_mode.set");
    expect(mocks.sendClientCommandAwaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.goal.set" }), "goal");
  });

  it("sends slash commands with inline file context in backend content", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-slash",
      appMode: "chat",
      draft: "/review @file:src/App.tsx",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedMentions: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalled());
    expect(mocks.buildContextPayload).toHaveBeenCalledWith([
      { path: "src/App.tsx", name: "App.tsx", kind: "file" },
    ]);
    expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      displayContent: "/review",
      backendContent: expect.stringContaining("File: src/App.tsx"),
      skipLocalAppend: true,
      contextRefs: [
        { path: "src/App.tsx", name: "App.tsx", kind: "file" },
      ],
    }));
    expect(useAppStore.getState().draft).toBe("");
  });

  it("renders a quoted message placeholder and sends it as backend-only context", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    mocks.buildContextPayload.mockResolvedValueOnce("");
    useAppStore.setState({
      conversationId: "conv-quote",
      appMode: "chat",
      draft: "继续解释一下",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedMentions: [],
      selectedSkills: [],
      quotedMessage: {
        id: "assistant-quoted",
        role: "assistant",
        content: "上一条助手回复里比较长的内容",
      },
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);

    expect(screen.getByText(/回复\s*助手/)).toBeTruthy();
    expect(screen.getByText("上一条助手回复里比较长的内容")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      displayContent: "继续解释一下",
      backendContent: [
        "Quoted Assistant message:",
        "上一条助手回复里比较长的内容",
        "",
        "继续解释一下",
      ].join("\n"),
    })));
    expect(useAppStore.getState().quotedMessage).toBeNull();
  });

  it("routes slash menu protocol commands through the shared runtime executor", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    mocks.buildContextPayload.mockResolvedValueOnce("");
    mocks.menuSelection = "/usage";
    useAppStore.setState({
      conversationId: "conv-menu-protocol",
      appMode: "chat",
      draft: "/",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: true,
      mentionPanelOpen: false,
      attachments: [],
      selectedMentions: [],
      selectedSkills: [],
      availableSkills: [],
      slashCommands: [
        { name: "usage", command: "usage", label: "/usage", description: "Usage", type: "protocol" },
      ],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);

    fireEvent.click(screen.getByText("Mock slash option"));

    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      displayContent: "/usage",
      backendContent: "/usage",
      skipLocalAppend: true,
    })));
  });

  it("does not send or clear the composer while an attachment is still uploading", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-uploading",
      appMode: "chat",
      draft: "please inspect this screenshot",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [{
        id: "att-uploading",
        name: "screen.png",
        type: "image/png",
        size: 2048,
        status: "uploading",
      }],
      selectedMentions: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledWith(
      '“screen.png”仍在上传，请等待完成后发送。',
      "warning",
      3500,
    ));
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("please inspect this screenshot");
    expect(useAppStore.getState().attachments).toHaveLength(1);
  });

  it("sends a pasted-text attachment as the whole user message when the draft is empty", async () => {
    mocks.buildContextPayload.mockResolvedValueOnce("");
    const attachmentPayload = {
      id: "artifact-paste",
      file_name: "pasted-4.txt",
      kind: "document",
      media_type: "text/plain",
      artifact_id: "artifact-paste",
      doc_id: "doc-paste",
      input_source: "pasted_text",
      source_char_count: 25_000,
    };
    useAppStore.setState({
      conversationId: "conv-paste",
      appMode: "chat",
      draft: "",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [{
        id: "composer-paste",
        name: "pasted-4.txt",
        type: "text/plain",
        size: 25_000,
        status: "ready",
        artifactId: "artifact-paste",
        docId: "doc-paste",
        attachment: attachmentPayload,
        conversationId: "conv-paste",
        inputSource: "pasted_text",
        sourceCharCount: 25_000,
      }],
      selectedMentions: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      displayContent: "",
      backendContent: "",
      attachments: [attachmentPayload],
    })));
    expect(useAppStore.getState().attachments).toHaveLength(0);
  });

  it("resends a recalled durable attachment in its original conversation", async () => {
    mocks.buildContextPayload.mockResolvedValueOnce("");
    const attachmentPayload = {
      id: "att-original",
      file_name: "design.pdf",
      kind: "document",
      media_type: "application/pdf",
      artifact_id: "artifact-design",
      doc_id: "doc-design",
      size_bytes: 4096,
    };
    useAppStore.setState({
      conversationId: "conv-recall",
      appMode: "chat",
      draft: "review this again",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [{
        id: "att-recall-artifact-design",
        name: "design.pdf",
        type: "application/pdf",
        size: 4096,
        status: "ready",
        conversationId: "conv-recall",
        artifactId: "artifact-design",
        docId: "doc-design",
        attachment: attachmentPayload,
      }],
      selectedMentions: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      displayContent: "review this again",
      backendContent: "review this again",
      attachments: [attachmentPayload],
      conversationId: "conv-recall",
      attachmentRefs: [expect.objectContaining({
        artifactId: "artifact-design",
        docId: "doc-design",
        name: "design.pdf",
      })],
    })));
    expect(useAppStore.getState().attachments).toHaveLength(0);
  });

  it("keeps an invalid recalled attachment visible and explains that it must be re-uploaded", async () => {
    useAppStore.setState({
      conversationId: "conv-recall-invalid",
      appMode: "chat",
      draft: "retry this",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [{
        id: "att-recall-invalid",
        name: "missing.txt",
        type: "text/plain",
        size: 10,
        status: "error",
        conversationId: "conv-recall-invalid",
        error: "原附件缺少可验证的持久化引用，请重新上传。",
      }],
      selectedMentions: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledWith(
      "“missing.txt”原附件缺少可验证的持久化引用，请重新上传。",
      "warning",
      3500,
    ));
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(useAppStore.getState().attachments).toHaveLength(1);
  });

  it("routes template slash menu commands into composer command mode", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    mocks.menuSelection = "/review";
    useAppStore.setState({
      conversationId: "conv-menu-template",
      appMode: "chat",
      draft: "/",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: true,
      mentionPanelOpen: false,
      attachments: [],
      selectedMentions: [],
      selectedSkills: [],
      availableSkills: [],
      slashCommands: [
        { name: "review", command: "review", label: "/review", description: "Review", type: "template" },
      ],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);

    fireEvent.click(screen.getByText("Mock slash option"));

    await waitFor(() => expect(screen.getByPlaceholderText("补充指令…")).toBeTruthy());
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
  });

  it("enters a second-level picker for /skill before selecting a skill", async () => {
    mocks.menuSelection = "/skill";
    useAppStore.setState({
      conversationId: "conv-menu-skill",
      appMode: "chat",
      draft: "/skill",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: true,
      mentionPanelOpen: false,
      attachments: [],
      selectedMentions: [],
      selectedSkills: [],
      availableSkills: [
        { name: "openai-docs", description: "Use official OpenAI docs", source_level: "builtin" },
      ],
      slashCommands: [
        { name: "skill", command: "skill", label: "/skill", description: "Choose a skill", type: "local" },
      ],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    fireEvent.click(screen.getByText("Mock slash option"));

    expect(useAppStore.getState().draft).toBe("/skill ");
    expect(useAppStore.getState().slashPanelOpen).toBe(true);
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();

    mocks.menuSelection = "skill-name:openai-docs";
    fireEvent.click(screen.getByText("Mock slash option"));

    expect(useAppStore.getState().selectedSkills).toMatchObject([
      { name: "openai-docs", sourceLevel: "builtin" },
    ]);
    expect(useAppStore.getState().draft).toBe("[$openai-docs]() ");
  });

  it("turns an explicit $skill picker selection into a composer skill chip", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    mocks.menuSelection = "skill-name:openai-docs";
    useAppStore.setState({
      conversationId: "conv-skill-picker",
      appMode: "chat",
      draft: "",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedMentions: [],
      selectedSkills: [],
      availableSkills: [
        { name: "openai-docs", description: "Use official OpenAI docs", source_level: "builtin" },
      ],
      slashCommands: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);

    fireEvent.change(screen.getByLabelText("composer"), { target: { value: "$open" } });
    await waitFor(() => expect(screen.getByText("Mock skill option")).toBeTruthy());
    fireEvent.click(screen.getByText("Mock skill option"));

    expect(useAppStore.getState().selectedSkills).toMatchObject([
      { name: "openai-docs", description: "Use official OpenAI docs", sourceLevel: "builtin" },
    ]);
    expect(useAppStore.getState().draft).toBe("[$openai-docs]() ");
  });

  it("does not add git chrome to the code composer", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-diff",
      appMode: "code",
      draft: "",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: {
        workingTree: [
          {
            path: "src/app.ts",
            patch: "diff --git a/src/app.ts b/src/app.ts\n@@\n-old\n+new",
            additions: 1,
            deletions: 1,
          },
        ],
        staged: [],
        untracked: [],
        loading: false,
      },
      diffReview: null,
      rightPanelOpen: false,
      rightStackTab: "preview",
      rightStackTabLocked: false,
    });

    render(<Composer />);

    expect(screen.queryByText("Commit changes")).toBeNull();
    expect(screen.queryByRole("button", { name: /Review diff/ })).toBeNull();
  });

  it("replaces the composer with its approval and restores the same draft, selection and attachment after acceptance", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-approval",
      appMode: "chat",
      draft: "unfinished task",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
      pendingApproval: null,
      approvalQueue: [],
    });

    const { container } = render(<Composer />);
    const input = screen.getByRole("textbox", { name: "composer" }) as HTMLTextAreaElement;
    input.setSelectionRange(3, 7);
    const attachment = { id: "draft-file", name: "notes.txt", type: "text/plain", size: 4, status: "ready" as const,
      conversationId: "conv-approval", artifactId: "draft-artifact",
      attachment: { id: "draft-artifact", artifact_id: "draft-artifact", file_name: "notes.txt", media_type: "text/plain", kind: "document" } };
    act(() => useAppStore.setState({
      attachments: [attachment],
      pendingApproval: {
        requestId: "approval-inline",
        conversationId: "conv-approval",
        toolName: "run_command",
        args: { command: "npm test" },
      },
    }));

    expect(await screen.findByText("允许 MiniCode 运行此命令？")).toBeTruthy();
    expect(container.querySelector(".composer-container")?.getAttribute("data-approval-replacement")).toBe("true");
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(container.querySelector("textarea")).toBe(input);
    expect(input.closest(".composer-input-region")?.hasAttribute("hidden")).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByText("Send", { selector: "button" }));
    await act(async () => Promise.resolve());
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
    expect(mocks.buildContextPayload).not.toHaveBeenCalled();
    expect(mocks.promptResponse).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "composer" })).toBe(input));
    expect(input.value).toBe("unfinished task");
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 7]);
    expect(useAppStore.getState().attachments).toEqual([attachment]);
    expect(container.querySelector(".composer-container")?.getAttribute("data-approval-replacement")).toBe("false");
  });

  it("replaces the input with Source Computer Use approval and restores its same draft, selection and attachment", async () => {
    useAppStore.setState({ conversationId: "native-composer", appMode: "chat", draft: "unfinished application task",
      currentModel: "gpt-5", isConnected: true, isStreaming: false, slashPanelOpen: false, mentionPanelOpen: false,
      attachments: [], selectedSkills: [], selectedMentions: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false } });
    const { container } = render(<Composer />);
    const input = screen.getByRole("textbox", { name: "composer" }) as HTMLTextAreaElement;
    input.setSelectionRange(2, 9);
    const attachment = { id: "native-draft-file", name: "notes.txt", type: "text/plain", size: 4, status: "ready" as const,
      conversationId: "native-composer", artifactId: "native-artifact",
      attachment: { id: "native-artifact", artifact_id: "native-artifact", file_name: "notes.txt", media_type: "text/plain", kind: "document" } };
    act(() => useAppStore.setState({ attachments: [attachment], pendingAskUser: {
      requestId: "native-composer-approval", conversationId: "native-composer", turnId: "native-turn", messageId: "native-message", taskId: "native-task",
      question: "Allow Codex to use Calculator?", inputSchema: {}, elicitation: { mode: "form", serverName: "cua_repl", meta: {
        codex_approval_kind: "mcp_tool_call", connector_id: "computer-use", connector_name: "Computer Use", persist: ["session", "always"], riskLevel: "low",
        tool_params: { app: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" }, tool_params_display: [{ name: "app", display_name: "App", value: "Calculator" }],
      } },
    } }));
    expect(container.querySelector(".composer-container")?.getAttribute("data-approval-replacement")).toBe("true");
    await waitFor(() => expect(container.querySelector(".composer-container .inline-computer-use-approval")).toBeTruthy());
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container.querySelector("textarea")).toBe(input);
    fireEvent.click(screen.getByRole("button", { name: /允许此对话/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "composer" })).toBe(input));
    expect(mocks.promptResponse).toHaveBeenCalledWith({ type: "control_response", request_id: "native-composer-approval",
      conversation_id: "native-composer", turn_id: "native-turn", message_id: "native-message", task_id: "native-task",
      response: { subtype: "success", response: { action: "accept", content: {}, _meta: { persist: "session" } } } });
    expect(input.value).toBe("unfinished application task");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 9]);
    expect(useAppStore.getState().attachments).toEqual([attachment]);
    expect(container.querySelector(".composer-container")?.getAttribute("data-approval-replacement")).toBe("false");
    expect(mocks.sendChatMessage).not.toHaveBeenCalled();
  });

  it("replaces input only for the current owner's queued approval and suppresses old approval during a switch", async () => {
    useAppStore.setState({ conversationId: "composer-owner", draft: "kept draft", currentModel: "gpt-5",
      isConnected: true, isStreaming: false, attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false,
      pendingApproval: { requestId: "other-approval", conversationId: "another-owner", toolName: "read_file", args: {} },
    });
    const { container } = render(<Composer />);
    const input = screen.getByRole("textbox", { name: "composer" });
    expect(screen.queryByText("权限")).toBeNull();
    act(() => useAppStore.setState({ approvalQueue: [
      { requestId: "owned-approval", conversationId: "composer-owner", toolName: "run_command", args: { command: "npm test" } },
    ] }));
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
    expect(await screen.findByText("允许 MiniCode 运行此命令？")).toBeTruthy();
    act(() => useAppStore.setState({ pendingConversationSwitchId: "another-owner" }));
    expect(screen.queryByText("权限")).toBeNull();
    expect(container.querySelector("textarea")).toBe(input);
    expect(container.querySelector(".composer-container")?.getAttribute("data-approval-replacement")).toBe("false");
    act(() => useAppStore.setState({ pendingConversationSwitchId: null, conversationId: "new-owner" }));
    expect(screen.getByRole("textbox", { name: "composer" })).toBe(input);
    expect(screen.queryByText("权限")).toBeNull();
  });

  it("keeps the ordinary composer alongside a question", async () => {
    useAppStore.setState({ conversationId: "question-owner", draft: "kept draft", currentModel: "gpt-5",
      isConnected: true, isStreaming: false, attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false,
      pendingAskUser: { requestId: "question", conversationId: "question-owner", question: "Choose a direction" },
    });
    const { container } = render(<Composer />);
    expect(screen.getByRole("textbox", { name: "composer" })).toBeTruthy();
    expect(await screen.findByText("Choose a direction")).toBeTruthy();
    expect(container.querySelector(".composer-container")?.getAttribute("data-approval-replacement")).toBe("false");
  });

  it("suspends the saved input menu while approval replaces it and restores the menu afterward", () => {
    useAppStore.setState({ conversationId: "menu-owner", draft: "/usage", currentModel: "gpt-5",
      isConnected: true, isStreaming: false, attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: true, mentionPanelOpen: false,
    });
    const { container } = render(<Composer />);
    expect(screen.getByText("Mock slash option")).toBeTruthy();
    act(() => useAppStore.setState({ pendingApproval: {
      requestId: "menu-approval", conversationId: "menu-owner", toolName: "run_command", args: { command: "npm test" },
    } }));
    expect(container.querySelector(".composer-input-region")?.textContent).not.toContain("Mock slash option");
    expect(useAppStore.getState().slashPanelOpen).toBe(true);
    act(() => useAppStore.getState().clearApproval("menu-approval"));
    expect(screen.getByText("Mock slash option")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("/usage");
  });

  it("uses the queued file review's owner to replace input and keeps unrelated reviews out", async () => {
    useAppStore.setState({ conversationId: "review-owner", draft: "kept draft", currentModel: "gpt-5",
      isConnected: true, isStreaming: false, attachments: [], selectedMentions: [], selectedSkills: [],
      slashPanelOpen: false, mentionPanelOpen: false,
      pendingDiffReview: { requestId: "other-review", conversationId: "another-owner", filePath: "other.ts", diff: "+other" },
    });
    const { container } = render(<Composer />);
    const input = screen.getByRole("textbox", { name: "composer" });
    act(() => useAppStore.setState({ diffReviewQueue: [
      { requestId: "owned-review", conversationId: "review-owner", filePath: "app.ts", diff: "-old\n+new" },
    ] }));
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
    expect(container.querySelector("textarea")).toBe(input);
    expect(container.querySelector(".composer-container")?.getAttribute("data-approval-replacement")).toBe("true");
    await waitFor(() => expect(container.querySelector(".inline-agent-prompt")).toBeTruthy());
    expect(container.querySelector(".inline-agent-prompt")?.textContent).not.toContain("other.ts");
    act(() => useAppStore.getState().clearDiffReview("owned-review"));
    expect(screen.getByRole("textbox", { name: "composer" })).toBe(input);
    expect(useAppStore.getState().pendingDiffReview?.requestId).toBe("other-review");
  });

  it("hides review diff in code mode until changes exist", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-empty-diff",
      appMode: "code",
      draft: "",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);

    expect(screen.queryByRole("button", { name: /Review diff/ })).toBeNull();
  });

  it("does not interrupt a streaming turn when Enter is pressed in an empty composer", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-streaming-enter",
      appMode: "chat",
      draft: "",
      isConnected: true,
      isStreaming: true,
      conversationStreaming: { "conv-streaming-enter": true },
      messages: [{
        id: "assistant-running",
        role: "assistant",
        content: "",
        artifacts: [],
        timestamp: 1,
        isStreaming: true,
      }],
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    mocks.sendClientCommand.mockClear();

    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Enter" });

    expect(mocks.sendClientCommand).not.toHaveBeenCalledWith({ type: "interrupt" });
    expect(useAppStore.getState().isStreaming).toBe(true);
  });

  it("opens workspace prompt history from the global Ctrl+R event and restores a prompt", async () => {
    const workspace = "C:\\Desktop\\MiniCode";
    appendPromptHistory({ conversationId: "conv-history", workspaceRoot: workspace }, "inspect the queue ordering");
    useAppStore.setState({
      conversationId: "conv-history",
      workingDirectory: workspace,
      appMode: "chat",
      draft: "",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });
    render(<Composer />);

    fireEvent(window, new Event("composer:history-search"));

    expect(screen.getByLabelText("搜索输入历史")).toBeTruthy();
    fireEvent.click(screen.getByText("inspect the queue ordering"));
    await waitFor(() => expect(useAppStore.getState().draft).toBe("inspect the queue ordering"));
    expect(screen.queryByLabelText("搜索输入历史")).toBeNull();
  });

  it("queues typed input when Enter is pressed during a streaming turn", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-streaming-queue",
      appMode: "chat",
      draft: "do this next",
      isConnected: true,
      isStreaming: true,
      currentModel: "gpt-test",
      conversationStreaming: { "conv-streaming-queue": true },
      messages: [{
        id: "assistant-running",
        role: "assistant",
        content: "",
        artifacts: [],
        timestamp: 1,
        isStreaming: true,
      }],
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    mocks.sendChatMessage.mockClear();

    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Enter" });

    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      allowWhileStreaming: true,
    })));
    expect(useAppStore.getState().draft).toBe("");
    expect(mocks.sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "interrupt" }));
  });

  it("keeps streaming until the backend confirms the Stop terminal event", async () => {
    const { useAppStore } = await import("../stores");
    const { Composer } = await import("./Composer");

    useAppStore.setState({
      conversationId: "conv-streaming-stop",
      appMode: "chat",
      draft: "",
      isConnected: true,
      isStreaming: true,
      conversationStreaming: { "conv-streaming-stop": true },
      messages: [{
        id: "assistant-running",
        role: "assistant",
        content: "",
        artifacts: [],
        timestamp: 1,
        isStreaming: true,
      }],
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    });

    render(<Composer />);
    mocks.sendClientCommand.mockClear();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop" })));

    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "interrupt",
      conversation_id: "conv-streaming-stop",
      message_id: "assistant-running",
    }, "interrupt", { silent: true });
    expect(useAppStore.getState().isStreaming).toBe(true);
  });

  it("records the first prompt of a projectless new chat under its materialized conversation instead of global, even across owner switches", async () => {
    localStorage.clear();
    const originalMaterialize = useAppStore.getState().materializeConversationDraft;
    let resolveMaterialize!: (id: string | null) => void;
    const materializeMock = vi.fn(() => new Promise<string | null>((resolve) => {
      resolveMaterialize = resolve;
    }));
    let finishAdmission!: (sent: boolean) => void;
    let capturedOptions: SendChatMessageOptions | undefined;
    mocks.sendChatMessage.mockImplementationOnce(
      (options: SendChatMessageOptions) => new Promise<boolean>((resolve) => {
        capturedOptions = options;
        finishAdmission = resolve;
      }),
    );

    useAppStore.setState({
      conversationId: null,
      activeConversationDraftId: null,
      workingDirectory: "",
      appMode: "chat",
      draft: "FIRST_PROJECTLESS_PROMPT",
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      slashPanelOpen: false,
      mentionPanelOpen: false,
      attachments: [],
      selectedSkills: [],
      conversations: [],
      materializeConversationDraft: materializeMock,
    });

    try {
      render(<Composer />);
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(materializeMock).toHaveBeenCalledTimes(1));

      // Before materialization resolves (onPreparing has already consumed the draft), nothing is written to global.
      expect(readPromptHistory("")).toEqual([]);

      // User switches to another chat B while materialization & admission are in flight.
      act(() => {
        useAppStore.setState({
          conversationId: "conv-other",
          workingDirectory: "/tmp/other-project",
          conversations: [
            { id: "conv-mat-1", title: "Materialized", workspaceRoot: "/tmp/mat-ws", updatedAt: "now" },
            { id: "conv-other", title: "Other", workspaceRoot: "/tmp/other-project", updatedAt: "now" },
          ],
        });
      });

      await act(async () => { resolveMaterialize("conv-mat-1"); });
      await waitFor(() => expect(capturedOptions).toBeTruthy());

      capturedOptions!.onSubmitted?.();
      capturedOptions!.onAdmission?.({ type: "command.result", level: "success", message: "", data: { conversation_id: "conv-mat-1" } } as unknown as CommandResultEvent);
      await act(async () => { finishAdmission(true); });

      expect(readPromptHistory("")).toEqual([]);
      expect(readPromptHistory({ conversationId: "conv-other", workspaceRoot: "/tmp/other-project" })).toEqual([]);
      expect(readPromptHistory({ conversationId: "conv-mat-1", workspaceRoot: "/tmp/mat-ws" })).toEqual(["FIRST_PROJECTLESS_PROMPT"]);
      expect(readPromptHistory({ conversationId: "conv-mat-1", workspaceRoot: "" })).toEqual(["FIRST_PROJECTLESS_PROMPT"]);

      // Rejected submission must not write prompt history.
      materializeMock.mockResolvedValueOnce("conv-mat-2");
      mocks.sendChatMessage.mockImplementationOnce(async (options: SendChatMessageOptions) => {
        options.onRejected?.("network rejected");
        return false;
      });
      act(() => {
        useAppStore.setState({
          conversationId: null,
          activeConversationDraftId: null,
          conversationDrafts: {},
          homeConversationDraftIds: {},
          workspaceComposerDrafts: {},
          workingDirectory: "",
          currentModel: "gpt-5",
          draft: "FAILED_FIRST_PROMPT",
        });
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledTimes(2));
      expect(readPromptHistory("")).toEqual([]);
      expect(readPromptHistory({ conversationId: "conv-mat-2", workspaceRoot: "" })).toEqual([]);
    } finally {
      useAppStore.setState({ materializeConversationDraft: originalMaterialize });
    }
  });

  it("W11UI-11: indicates Full Access on the footer permission control without rendering a persistent red banner above Composer", async () => {
    const { FooterRow: RealFooterRow } = await vi.importActual<typeof import("./FooterRow")>("./FooterRow");
    useAppStore.setState({
      permissionMode: "bypass",
      isConnected: true,
      conversationId: "conv-safety",
      runtimeCapabilities: { permission: { available_modes: ["confirm", "auto", "bypass"] } },
    });
    render(
      <>
        <Composer />
        <RealFooterRow
          sendState="idle"
          submitting={false}
          isStopping={false}
          onSend={() => {}}
          onStop={() => {}}
        />
      </>,
    );
    expect(screen.queryByTestId("full-access-warning-banner")).toBeNull();
    expect(document.querySelector(".composer-full-access-warning-banner")).toBeNull();
    const permBtn = screen.getByRole("button", { name: "更改权限" });
    expect(permBtn.getAttribute("data-warning")).toBe("true");
    expect(permBtn.textContent).toContain("完全访问");
  });

  it("does not mirror temporary submissions into conversation or workspace history when the user navigates before admission", async () => {
    localStorage.clear();
    const workspaceRoot = "/tmp/shared-ws";
    appendPromptHistory(workspaceRoot, "keep this");
    mocks.sendChatMessage.mockImplementationOnce(async (options: SendChatMessageOptions) => {
      useAppStore.setState({ conversationId: "ordinary", conversations: [{ id: "ordinary", title: "ordinary", updatedAt: "now" }] });
      options.onSubmitted?.();
      return true;
    });
    useAppStore.setState({ conversationId: "private", activeConversationDraftId: null, workingDirectory: workspaceRoot,
      conversations: [{ id: "private", title: "private", workspaceRoot, updatedAt: "now", ephemeral: true }],
      currentModel: "gpt-5", isConnected: true, isStreaming: false, draft: "temporary prompt", attachments: [],
      selectedSkills: [], selectedMentions: [], slashPanelOpen: false, mentionPanelOpen: false });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledOnce());
    expect(readPromptHistory({ conversationId: "private", workspaceRoot })).toEqual([]);
    expect(readPromptHistory(workspaceRoot)).toEqual(["keep this"]);
  });

  it("W7FE1-03: mirrors conversation submissions to workspace history so new chats can recall prior workspace prompts", async () => {
    localStorage.clear();
    mocks.sendChatMessage.mockImplementationOnce(async (options: SendChatMessageOptions) => {
      options.onSubmitted?.();
      return true;
    });
    useAppStore.setState({
      conversationId: "conv-existing",
      workingDirectory: "/tmp/shared-ws",
      conversations: [{ id: "conv-existing", title: "Existing", workspaceRoot: "/tmp/shared-ws", updatedAt: "now" }],
      currentModel: "gpt-5",
      isConnected: true,
      isStreaming: false,
      draft: "Workspace shared prompt",
      attachments: [],
      selectedSkills: [],
      selectedMentions: [],
      slashPanelOpen: false,
      mentionPanelOpen: false,
    });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(readPromptHistory({ conversationId: "conv-existing", workspaceRoot: "/tmp/shared-ws" }))
      .toEqual(["Workspace shared prompt"]));
    // New chat in the same workspace (conversationId: null) immediately recalls it, while global stays clean.
    expect(readPromptHistory({ conversationId: null, workspaceRoot: "/tmp/shared-ws" }))
      .toEqual(["Workspace shared prompt"]);
    expect(readPromptHistory("")).toEqual([]);
  });

  it("W14A-HOLD-05/07: pre-start /memories stores draft metadata without empty conversation_id and worktree create carries environment_name", async () => {
    const { getDraftExtendedOptions, writeSelectedLocalEnvironment } = await import("../stores/conversation-drafts");
    writeSelectedLocalEnvironment("/repo/env-ws", "staging");
    useAppStore.setState({
      conversationId: null,
      activeConversationDraftId: null,
      workingDirectory: "/repo/env-ws",
      workspaceGit: { branch: "main", isWorktree: false, currentPath: "/repo/env-ws" },
      gitChanges: { isGitRepo: true, loading: false, workingTree: [], staged: [], untracked: [] },
      messages: [],
      isConnected: true,
      isStreaming: false,
      draft: "",
    });
    mocks.sendClientCommand.mockClear();
    mocks.sendClientCommandAwaitResult.mockResolvedValueOnce({
      type: "command.result",
      command: "conversation.create",
      level: "success",
      message: "",
      data: { conversation_id: "conv-wt-1" },
    });

    render(<Composer />);
    act(() => {
      window.dispatchEvent(new CustomEvent("composer:open-slash-card", { detail: { kind: "memories" } }));
    });
    const useMemoriesCheckbox = await screen.findByLabelText(/使用记忆|Use memories/i);
    fireEvent.click(useMemoriesCheckbox);
    // Must NEVER send conversation.memory_mode.set with empty conversation_id
    expect(mocks.sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.memory_mode.set" }));
    const draftId = useAppStore.getState().activeConversationDraftId;
    expect(draftId).toBeTruthy();
    expect(getDraftExtendedOptions(draftId)).toMatchObject({ useMemories: false });

    // Switching execution target to worktree carries selected local environment_name
    act(() => {
      useAppStore.setState({
        workspaceGit: { branch: "main", isWorktree: false, currentPath: "/repo/env-ws" },
        gitChanges: { isGitRepo: true, loading: false, workingTree: [], staged: [], untracked: [] },
      });
      window.dispatchEvent(new CustomEvent("composer:switch-execution-target", { detail: { target: "worktree" } }));
    });
    await waitFor(() => expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "conversation.create",
        git_isolated: true,
        workspace_root: "/repo/env-ws",
        environment_name: "staging",
      }),
      "conversation.create",
      expect.anything(),
    ));
  });

  it("W14A-HOLD-08: derives real ghost prediction from local prompt history and accepts via Tab without custom events", async () => {
    localStorage.clear();
    appendPromptHistory({ conversationId: "conv-ghost", workspaceRoot: "/repo/ghost" }, "Refactor authentication middleware for OAuth2");
    useAppStore.setState({
      conversationId: "conv-ghost",
      workingDirectory: "/repo/ghost",
      isConnected: false,
      isStreaming: false,
      draft: "Refactor auth",
      slashPanelOpen: false,
      mentionPanelOpen: false,
      pendingApproval: null,
      approvalQueue: [],
    });
    render(<Composer />);
    const input = screen.getByLabelText("composer");
    await waitFor(() => expect(input.getAttribute("data-ghost-prediction")).toBe("Refactor authentication middleware for OAuth2"), { timeout: 1500 });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(useAppStore.getState().draft).toBe("Refactor authentication middleware for OAuth2");
  });

  it("W14A-HOLD-09/10: wires real pendingApproval website access, real MCP failure suggestion, real Windows sandbox.setup(), and real desktop().connections reconnect", async () => {
    const setSettingsMock = vi.fn(async () => ({}));
    const setSitePolicyMock = vi.fn(async () => ({}));
    const sandboxSetupMock = vi.fn(async () => ({ ok: true }));
    const connectMock = vi.fn(async () => {});
    window.__MINICODE_RUNTIME__ = {
      remoteHost: { id: "ssh-1", displayName: "Remote Dev", kind: "ssh", platform: "linux", home: "/home/dev", generation: "g1" },
      desktop: {
        platformInfo: { isDesktop: true, platform: "win32", arch: "x64" },
        embeddedBrowser: {
          setSettings: setSettingsMock,
          setSitePolicy: setSitePolicyMock,
          onEvent: vi.fn(() => () => {}),
        },
        sandbox: { setup: sandboxSetupMock },
        connections: {
          list: vi.fn(async () => [{ id: "ssh-1", displayName: "Remote Dev", kind: "ssh", status: "error", disconnectReason: "SSH handshake timeout" }]),
          connect: connectMock,
          onChanged: vi.fn(() => () => {}),
        },
      },
    } as unknown as typeof window.__MINICODE_RUNTIME__;

    useAppStore.setState({
      conversationId: "conv-hold-910",
      workingDirectory: "/repo/app",
      isConnected: true,
      isStreaming: false,
      messages: [
        {
          id: "msg-a-1",
          role: "assistant",
          content: "",
          timestamp: Date.now(),
          blocks: [
            {
              type: "tool_call",
              record: {
                id: "tc-1",
                name: "mcp__github__list_prs",
                args: {},
                status: "failed",
                startedAt: Date.now(),
                mcpSource: { server: "github", tool: "list_prs" },
                userSummary: "MCP server github not connected",
              },
            },
          ],
        },
      ],
      mcpServers: [{ name: "github", title: "GitHub MCP", status: "error", lastError: "Token expired" }],
      pendingApproval: {
        requestId: "req-web-1",
        conversationId: "conv-hold-910",
        toolName: "browser_navigate",
        args: { url: "https://docs.example.com/guide" },
        availableDecisions: ["accept", "decline"],
        networkApprovalContext: { host: "docs.example.com", protocol: "https" },
        approvalReason: "Site access required",
      },
      runtimeCapabilities: {
        permission: {
          sandbox_status: {
            os: "windows",
            probe_status: "error",
            backend_available: false,
            backend: "windows_appcontainer",
            reason: "Sandbox container needs setup",
          },
        },
      },
    });

    try {
      render(<Composer />);
      // 1. Real website access prompt from pendingApproval -> allow_site calls setSettings + setSitePolicy + sendPromptResponseCommand
      const accessBanner = await screen.findByTestId("composer-browser-access-prompt");
      expect(accessBanner.textContent).toContain("docs.example.com");
      fireEvent.click(screen.getByRole("button", { name: /仅允许此网站|Allow docs\.example\.com/i }));
      await waitFor(() => expect(setSettingsMock).toHaveBeenCalledWith({
        browserUse: { operation: "site", origin: "https://docs.example.com", values: { origin: "allow" } },
      }));
      expect(setSitePolicyMock).toHaveBeenCalledWith({ origin: "https://docs.example.com", category: "javascript", setting: "allow" });
      expect(mocks.promptResponse).toHaveBeenCalled();

      // 2. Real MCP tool suggestion card derived from failed MCP tool call
      const suggestionCard = screen.getByTestId("composer-tool-suggestion-card");
      expect(suggestionCard.textContent).toContain("GitHub MCP");

      // 3. Real Windows sandbox banner from runtimeCapabilities.permission.sandbox_status -> Retry calls desktop().sandbox.setup()
      const sandboxBanner = screen.getByTestId("composer-windows-sandbox-banner");
      expect(sandboxBanner.textContent).toContain("Sandbox container needs setup");
      fireEvent.click(screen.getByRole("button", { name: /重试|Retry/i }));
      await waitFor(() => expect(sandboxSetupMock).toHaveBeenCalledTimes(1));

      // 4. Real SSH reconnect banner from desktop().connections -> non-hardcoded localHistoryMissing (false since messages.length === 1), real errorDetail, Reconnect calls connect("ssh-1")
      const sshBanner = await screen.findByTestId("composer-ssh-reconnect-banner");
      expect(sshBanner.textContent).not.toContain("远程历史记录未同步至本地");
      expect(screen.getByRole("button", { name: /连接错误详细信息|Connection error details/i })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /重新连接|Reconnect/i }));
      expect(connectMock).toHaveBeenCalledWith("ssh-1");
    } finally {
      delete window.__MINICODE_RUNTIME__;
    }
  });

  it("AUDIT261205-FE-027: snapshots thread references at send start and removes only the submitted batch on receipt without dropping newly added refs", async () => {
    const {
      addThreadReference,
      clearThreadReferences,
      getThreadReferences,
      removeThreadReference,
    } = await import("../lib/thread-references");

    clearThreadReferences("conv-refs");
    clearThreadReferences("draft:default");
    mocks.buildContextNativeAttachments.mockClear();
    mocks.sendChatMessage.mockClear();

    let resolveNative!: (value: { attachments: []; attachmentRefs: []; notes: string }) => void;
    mocks.buildContextNativeAttachments.mockImplementationOnce(
      () => new Promise((resolve) => { resolveNative = resolve; }),
    );
    let resolveSend!: (ok: boolean) => void;
    let capturedOptions: SendChatMessageOptions | undefined;
    mocks.sendChatMessage.mockImplementationOnce((options) => {
      capturedOptions = options;
      return new Promise<boolean>((resolve) => { resolveSend = resolve; });
    });

    useAppStore.setState({
      conversationId: "conv-refs",
      workingDirectory: "/repo/refs",
      isConnected: true,
      isStreaming: false,
      currentModel: "gpt-5",
      draft: "Check thread A",
      richDraft: undefined,
      attachments: [],
      selectedSkills: [],
      messages: [],
      selectedMentions: [{ kind: "file", name: "App.tsx", path: "/repo/refs/src/App.tsx" }],
      pendingApproval: null,
      approvalQueue: [],
      pendingAskUser: null,
      askUserQueue: [],
      pendingDiffReview: null,
      diffReviewQueue: [],
      runtimeCapabilities: null,
      conversations: [
        { id: "conv-refs", title: "Current", workspaceRoot: "/repo/refs" },
        { id: "thread-a", title: "Thread A", workspaceRoot: "/repo/refs" },
        { id: "thread-b", title: "Thread B", workspaceRoot: "/repo/refs" },
        { id: "thread-c", title: "Thread C", workspaceRoot: "/repo/refs" },
      ],
    });
    addThreadReference("conv-refs", { threadId: "thread-a", hostId: "local", title: "Thread A", source: "picker" }, "conv-refs");

    const view = render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    // During async native attachment preparation, user adds Thread B
    await waitFor(() => expect(mocks.buildContextNativeAttachments).toHaveBeenCalledTimes(1));
    addThreadReference("conv-refs", { threadId: "thread-b", hostId: "local", title: "Thread B", source: "paste" }, "conv-refs");
    resolveNative({ attachments: [], attachmentRefs: [], notes: "" });

    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledTimes(1));
    // Snapshot taken at send start must contain ONLY Thread A, never Thread B added during async preparation
    expect(capturedOptions?.backendContent).toContain("thread-a");
    expect(capturedOptions?.backendContent).not.toContain("thread-b");

    // During admission wait, user removes Thread A, re-adds Thread A, and adds Thread C
    removeThreadReference("conv-refs", "thread-a", "local");
    addThreadReference("conv-refs", { threadId: "thread-a", hostId: "local", title: "Thread A re-added", source: "picker" }, "conv-refs");
    addThreadReference("conv-refs", { threadId: "thread-c", hostId: "local", title: "Thread C", source: "picker" }, "conv-refs");

    await act(async () => {
      capturedOptions?.onModelAccepted?.();
      resolveSend(true);
    });

    // Receipt must keep Thread B, Thread C, and the freshly re-added Thread A (different instance from submitted batch)
    const remainingIds = getThreadReferences("conv-refs").map((ref) => `${ref.threadId}:${ref.title}`);
    expect(remainingIds).toEqual([
      "thread-b:Thread B",
      "thread-a:Thread A re-added",
      "thread-c:Thread C",
    ]);

    // Positive control: untouched submitted ref is cleared on acceptance, and restored if send fails
    clearThreadReferences("conv-refs");
    addThreadReference("conv-refs", { threadId: "thread-a", hostId: "local", title: "Thread A", source: "picker" }, "conv-refs");
    mocks.sendChatMessage.mockImplementationOnce(async () => false);
    act(() => useAppStore.setState({ draft: "Will fail" }));
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Enter" });
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledTimes(2));
    expect(getThreadReferences("conv-refs").map((ref) => ref.threadId)).toEqual(["thread-a"]);

    mocks.sendChatMessage.mockImplementationOnce(async (options) => {
      options.onModelAccepted?.();
      return true;
    });
    act(() => useAppStore.setState({ draft: "Will succeed" }));
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Enter" });
    await waitFor(() => expect(mocks.sendChatMessage).toHaveBeenCalledTimes(3));
    expect(getThreadReferences("conv-refs")).toEqual([]);

    view.unmount();
    clearThreadReferences("conv-refs");
  });

  it("shows the Codex full-access beacon on an empty full-access composer and persists dismissals", async () => {
    sessionStorage.clear();
    localStorage.removeItem("minicode.composer.fullAccessWarningDismissedAt");
    useAppStore.setState({
      permissionMode: "bypass", conversationId: null, activeConversationDraftId: null, messages: [],
      attachments: [], selectedMentions: [], selectedSkills: [], draft: "", richDraft: undefined,
      isConnected: true, isStreaming: false, currentModel: "gpt-5", agentMode: "build", activeGoal: null, goalMode: false,
      subagents: [], pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [],
      pendingDiffReview: null, diffReviewQueue: [], workspaceGit: null, pendingConversationSwitchId: null,
      runtimeCapabilities: { permission: { available_modes: ["confirm", "auto", "bypass"] } } as never,
    });

    const first = render(<Composer />);
    const banner = await screen.findByTestId("full-access-warning-banner");
    expect(banner.textContent).toContain("完整访问权限已开启");
    expect(banner.textContent).toContain("ChatGPT 无需你的批准");
    fireEvent.click(within(banner).getByRole("button", { name: "在此会话中关闭完整访问权限警告" }));
    expect(screen.queryByTestId("full-access-warning-banner")).toBeNull();
    expect(sessionStorage.getItem("minicode.composer.fullAccessWarningDismissedForSession")).toBe("1");
    first.unmount();

    sessionStorage.clear();
    const second = render(<Composer />);
    const secondBanner = await screen.findByTestId("full-access-warning-banner");
    fireEvent.click(within(secondBanner).getByRole("button", { name: "不再显示" }));
    expect(localStorage.getItem("minicode.composer.fullAccessWarningDismissedAt")).toBeTruthy();
    expect(screen.queryByTestId("full-access-warning-banner")).toBeNull();
    second.unmount();

    const third = render(<Composer />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId("full-access-warning-banner")).toBeNull();
    third.unmount();

    localStorage.removeItem("minicode.composer.fullAccessWarningDismissedAt");
    sessionStorage.clear();
    useAppStore.setState({ permissionMode: "bypass",
      messages: [{ id: "existing-user", role: "user", content: "hello", artifacts: [], timestamp: 1 }] });
    render(<Composer />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId("full-access-warning-banner")).toBeNull();
  });
});
