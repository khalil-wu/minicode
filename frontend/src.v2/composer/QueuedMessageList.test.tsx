/* @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler } from "react";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

import { useAppStore } from "../stores";
import { DesktopLanguageProvider, LanguageProvider } from "../i18n";
import { sendClientCommand } from "../protocol/ws-outbox";
import { QueuedMessageList } from "./QueuedMessageList";
import type { ChatMessage, DiffCommentContextRef } from "../stores/types";
import { pushToast } from "../overlays/ToastContainer";
import type { ClientCommand } from "../protocol/events";
import { resetQueuedMessageHistoryForTests } from "./queued-message-undo";
import { openAttachmentPreview, openLocalFilePreview } from "../chat/openAttachmentPreview";

vi.mock("../protocol/ws-outbox", async load => {
  const original = await load<typeof import("../protocol/ws-outbox")>();
  const send = vi.fn((_command: ClientCommand) => true);
  return { ...original, sendClientCommand: send, sendClientCommandAwaitResult: vi.fn(async (command: ClientCommand) => {
    send(command);
    return { type: "command.result", command: command.type, message: "", level: "success", data: { cancelled: true } };
  }) };
});
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../chat/openAttachmentPreview", () => ({ openAttachmentPreview: vi.fn(), openLocalFilePreview: vi.fn() }));

describe("QueuedMessageList", () => {
  beforeEach(() => {
    vi.mocked(sendClientCommand).mockClear();
    vi.mocked(pushToast).mockClear();
    useAppStore.setState({
      conversationId: "conv-queue",
      isStreaming: true,
      messages: [
        { id: "assistant-active", turnId: "turn-active", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
        { id: "user-three", role: "user", content: "third request", artifacts: [], timestamp: 3, queueState: "queued", queuePosition: 2, queueMessageId: "assistant-three" },
        { id: "assistant-three", role: "assistant", content: "", artifacts: [], timestamp: 3, queueState: "queued", queuePosition: 2, queueMessageId: "assistant-three" },
        { id: "user-two", role: "user", content: "second request", artifacts: [], timestamp: 2, queueState: "queued", queuePosition: 1, queueMessageId: "assistant-two" },
        { id: "assistant-two", role: "assistant", content: "", artifacts: [], timestamp: 2, queueState: "queued", queuePosition: 1, queueMessageId: "assistant-two" },
      ],
    });
  });

  afterEach(async () => { cleanup(); await Promise.resolve(); await Promise.resolve(); resetQueuedMessageHistoryForTests(); });

  it("keeps an unchanged queue out of 32 answer frame commits while retaining real queue edits", () => {
    let commits = 0;
    render(<Profiler id="queue-performance" onRender={() => { commits += 1; }}><QueuedMessageList /></Profiler>);
    commits = 0;
    for (let index = 0; index < 32; index++) act(() => {
      useAppStore.getState().appendAgentMessageDelta("perf-output", ` frame-${index}`, "conv-queue", "assistant-active");
    });
    console.info("PERF", JSON.stringify({ scenario: "queued-input-frames", frames: 32, queueCommits: commits }));
    expect(commits).toBe(0);
    act(() => useAppStore.setState(state => ({ messages: state.messages.map(message => message.id === "user-two"
      ? { ...message, content: "edited queued request" } : message) })));
    expect(screen.getByText("edited queued request")).toBeTruthy();
    expect(commits).toBe(1);
  });

  it.each(["", "original authored request"])("summarizes real comments for queued input %j without replacing its normal steer identity", content => {
    const refs: DiffCommentContextRef[] = ["src/one.ts", "src/two.ts"].map(path => ({
      kind: "diff_comment", name: path, path, comment: { type: "comment", position: { path, side: "right", line: 100 },
        content: [{ content_type: "text", text: "original scoped comment" }], localDiffHunk: "@@ -1 +100 @@\n-old\n+new" },
    }));
    useAppStore.setState(state => ({ messages: [state.messages[0], { id: "comment-user", role: "user", content, artifacts: [], timestamp: 1,
      contextRefs: refs, queueState: "queued", queuePosition: 1, queueMessageId: "comment-assistant" }] }));
    render(<QueuedMessageList />);
    expect(screen.getByText(content || "2 条评论")).toBeTruthy();
    expect(screen.queryByText("Attachment")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "引导" }));
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "user_message.queue.steer", conversation_id: "conv-queue",
      message_id: "comment-assistant", user_message_id: "comment-user", expected_turn_id: "turn-active" });
    expect(useAppStore.getState().messages.find(message => message.id === "comment-user")?.contextRefs).toEqual(refs);
  });

  it("keeps stopped inputs visible and offers explicit queue continuation", () => {
    useAppStore.setState((state) => ({
      isStreaming: false,
      messages: state.messages.map((message) => ({ ...message, queuePaused: message.queueState === "queued" })),
    }));
    render(<QueuedMessageList />);
    expect(screen.getAllByText("已暂停")).toHaveLength(2);
    expect(sendClientCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "发送" })[0]);
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.start", conversation_id: "conv-queue",
      message_id: "assistant-two", user_message_id: "user-two",
    });
  });

  it("keeps paused actions in each row and shows the actual queued image above the composer", () => {
    const dataUrl = "data:image/png;base64,aGVsbG8=";
    useAppStore.setState(state => ({ isStreaming: false, messages: state.messages.map(message => message.id === "user-two"
      ? { ...message, queuePaused: true, attachmentRefs: [{ id: "image-one", name: "capture.png", kind: "image", mediaType: "image/png", sizeBytes: 5, dataUrl }] }
      : { ...message, queuePaused: message.queueState === "queued" }) }));
    const { container } = render(<QueuedMessageList />);
    const rows = container.querySelectorAll(".queued-message-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector("img")?.getAttribute("src")).toBe(dataUrl);
    expect(rows[0].textContent).toContain("second request");
    expect(rows[0].textContent).toContain("已暂停");
    expect(rows[0].querySelector(".queued-message-steer")?.textContent).toBe("发送");
    expect(rows[0].querySelector(".queued-message-more")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "预览 capture.png" }));
    expect(openLocalFilePreview).toHaveBeenCalledWith(expect.objectContaining({ id: "image-one", url: dataUrl, conversationId: "conv-queue" }));
    expect(openAttachmentPreview).not.toHaveBeenCalled();
  });

  it("renders MiniCode numbered rows and exposes steer and delete actions", () => {
    render(<QueuedMessageList />);

    expect(screen.getByText("second request")).toBeTruthy();
    expect(screen.getByText("third request")).toBeTruthy();
    expect(screen.getAllByText(/request$/).map((node) => node.textContent)).toEqual([
      "second request",
      "third request",
    ]);
    expect(screen.getByLabelText("队列第 1 项")).toBeTruthy();
    expect(screen.getByLabelText("队列第 2 项")).toBeTruthy();

    fireEvent.click(screen.getAllByText("引导")[1]);
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.steer",
      conversation_id: "conv-queue",
      message_id: "assistant-three",
      user_message_id: "user-three",
      expected_turn_id: "turn-active",
    });

    fireEvent.click(screen.getByRole("button", { name: "删除队列中第 1 条消息" }));
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.cancel",
      conversation_id: "conv-queue",
      message_id: "assistant-two",
      user_message_id: "user-two",
    });
  });

  it("rejects steering before run-start supplied a real turn and preserves the queue", () => {
    useAppStore.setState(state => ({ draft: "keep draft", messages: state.messages.map(message => message.id === "assistant-active"
      ? { ...message, turnId: undefined } : message) }));
    const messages = useAppStore.getState().messages;
    render(<QueuedMessageList />);
    fireEvent.click(screen.getAllByRole("button", { name: "引导" })[0]);
    expect(sendClientCommand).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("回合标识"), "warning");
    expect(useAppStore.getState()).toMatchObject({ messages, draft: "keep draft" });
  });

  it("captures the actual current turn for a paused queue item without taking its message id as the turn", () => {
    useAppStore.setState(state => ({ messages: state.messages.map(message => ({ ...message,
      ...(message.id === "assistant-active" ? { turnId: "new-real-turn" } : {}), queuePaused: message.queueState === "queued" })) }));
    render(<QueuedMessageList />);
    fireEvent.click(screen.getAllByRole("button", { name: "引导" })[0]);
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "user_message.queue.steer", conversation_id: "conv-queue",
      message_id: "assistant-two", user_message_id: "user-two", expected_turn_id: "new-real-turn" });
    expect(useAppStore.getState().messages.find(message => message.id === "user-two")?.queueState).toBe("queued");
  });

  it("toggles followUpBehavior between queueing and steering from the queued message menu in both locales", async () => {
    const { LS } = await import("../stores/shared-helpers");
    try {
      act(() => {
        useAppStore.setState({ draft: "keep composer draft" });
        useAppStore.getState().setFollowUpBehavior("queue");
      });
      const beforeMessages = useAppStore.getState().messages;
      const view = render(<QueuedMessageList />);

      fireEvent.click(screen.getByRole("button", { name: "排队消息 1 的更多操作" }));
      expect(screen.getByRole("menuitem", { name: "关闭排队" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "关闭排队" }));
      expect(screen.queryByRole("menu")).toBeNull();
      expect(useAppStore.getState().followUpBehavior).toBe("steer");
      expect(localStorage.getItem(LS.followUpBehavior)).toBe("steer");
      expect(sendClientCommand).not.toHaveBeenCalled();
      expect(useAppStore.getState().messages).toBe(beforeMessages);
      expect(useAppStore.getState().draft).toBe("keep composer draft");

      view.rerender(<LanguageProvider locale="en-US"><QueuedMessageList /></LanguageProvider>);
      fireEvent.click(screen.getByRole("button", { name: "More actions for queued message 1" }));
      expect(screen.getByRole("menuitem", { name: "Turn on queueing" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "Turn on queueing" }));
      expect(useAppStore.getState().followUpBehavior).toBe("queue");
      expect(localStorage.getItem(LS.followUpBehavior)).toBe("queue");

      fireEvent.click(screen.getByRole("button", { name: "More actions for queued message 1" }));
      expect(screen.getByRole("menuitem", { name: "Turn off queueing" })).toBeTruthy();
    } finally {
      localStorage.removeItem(LS.followUpBehavior);
      act(() => { useAppStore.setState({ followUpBehavior: "queue" }); });
    }
  });

  it("uses 1-based fallback numbering without queuePosition and updates accessible numbers after reorder", () => {
    useAppStore.setState(state => ({
      draft: "preserve draft",
      messages: state.messages.map(message =>
        message.queueState === "queued" ? { ...message, queuePosition: undefined } : message,
      ),
    }));
    render(<QueuedMessageList />);
    expect(screen.getByRole("button", { name: "队列第 1 项" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "队列第 2 项" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "删除队列中第 1 条消息" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "删除队列中第 2 条消息" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "排队消息 1 的更多操作" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "排队消息 2 的更多操作" })).toBeTruthy();

    // After reorder/removal, remaining item renumbers to 1 while retaining its message identity and draft.
    act(() => {
      useAppStore.setState({
        messages: [
          { id: "assistant-active", turnId: "turn-active", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
          { id: "user-three", role: "user", content: "third request", artifacts: [], timestamp: 3, queueState: "queued", queuePosition: 1, queueMessageId: "assistant-three" },
          { id: "assistant-three", role: "assistant", content: "", artifacts: [], timestamp: 3, queueState: "queued", queuePosition: 1, queueMessageId: "assistant-three" },
        ],
      });
    });
    expect(screen.getByRole("button", { name: "队列第 1 项" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "队列第 2 项" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "删除队列中第 1 条消息" }));
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.cancel",
      conversation_id: "conv-queue",
      message_id: "assistant-three",
      user_message_id: "user-three",
    });
    expect(useAppStore.getState().draft).toBe("preserve draft");
  });

  const summaryPrefix = "a".repeat(71);
  const fullPreviewText = summaryPrefix + "\n\t draft 👩‍💻 followed by the rest of the message";
  const expectedSummary = summaryPrefix + " draft 👩‍💻…";

  it.each([
    { locale: "en", systemLocale: "en", side: true,
      label: "Preview queued message 2: ", title: "Queued message preview" },
    { locale: "en-GB", systemLocale: "en-GB", side: false,
      label: "Preview queued message 2: ", title: "Queued message preview" },
    { locale: "zh-CN", systemLocale: "zh-Hans-CN", side: false, failCatalog: true,
      label: "预览排队中的第 2 条消息：", title: "排队中的消息预览" },
    { locale: "fr-FR", systemLocale: "fr-BE", side: false,
      label: "Prévisualiser le message n°\u00a02 en file d’attente\u00a0: ", title: "Aperçu du message en attente" },
    { locale: "ja-JP", systemLocale: "ja", side: true,
      label: "キュー内の2番目のメッセージをプレビュー：", title: "送信待ちのメッセージプレビュー" },
    { locale: "hi-Latn", systemLocale: "en-US", localeOverride: "hi-Latn", side: false,
      label: "Queue mein maujood message 2 ka preview dekhein: ", title: "Queue mein lage message ka preview" },
  ])("uses the $locale locale for the queued preview summary and dialog", async ({ locale, systemLocale, localeOverride, side, failCatalog, label, title }) => {
    const previousRuntime = window.__MINICODE_RUNTIME__;
    const previousSideChats = useAppStore.getState().sideChats;
    const ownerId = side ? "side-preview" : undefined;
    const messages: ChatMessage[] = [{ id: "preview-message", role: "user", content: fullPreviewText,
      timestamp: 1, queueState: "queued", queuePosition: 2, queueMessageId: "preview-queue-item" }];
    if (ownerId) {
      useAppStore.setState({ sideChats: { ...previousSideChats, [ownerId]: { id: ownerId, messages, draft: "", isStreaming: true } } });
    } else {
      useAppStore.setState({ messages });
    }
    window.__MINICODE_RUNTIME__ = { desktop: {
      preferences: { get: async () => ({ localeOverride: localeOverride ?? null, systemLocale }), onChanged: () => () => {} },
    } } as never;
    const fetchCatalog = vi.fn(async (url: string | URL | Request) => {
      if (failCatalog) return new Response(null, { status: 503 });
      const file = String(url).split("/").at(-1)!;
      const bytes = readFileSync(resolve(__dirname, "../../public/locales", file));
      return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    });
    vi.stubGlobal("fetch", fetchCatalog);
    try {
      render(<DesktopLanguageProvider><QueuedMessageList ownerId={ownerId} minimal={side} /></DesktopLanguageProvider>);
      await waitFor(() => expect(document.documentElement.lang).toBe(locale));
      const expectedLabel = label + expectedSummary;
      const trigger = await screen.findByRole("button", { name: expectedLabel });
      expect(trigger.getAttribute("aria-label")).toBe(expectedLabel);
      expect(fetchCatalog).toHaveBeenCalledTimes(locale === "en" || locale === "en-GB" ? 0 : 2);
      trigger.focus();
      fireEvent.click(trigger);
      const dialog = screen.getByRole("dialog", { name: title });
      expect(within(dialog).getByRole("heading", { name: title })).toBeTruthy();
      expect(dialog.querySelector("pre")?.textContent).toBe(fullPreviewText);
      const close = within(dialog).getByRole("button", { name: locale === "zh-CN" ? "关闭" : "Close" });
      await waitFor(() => expect(document.activeElement).toBe(close));
      fireEvent.click(close);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(sendClientCommand).not.toHaveBeenCalled();
    } finally {
      cleanup();
      window.__MINICODE_RUNTIME__ = previousRuntime;
      if (ownerId) useAppStore.setState({ sideChats: previousSideChats });
      vi.unstubAllGlobals();
    }
  });

  it("W10UX-06: renders paused banner with Resume, failed Retry, unconfirmed status, full preview modal, and first-Steer inline tip", async () => {
    localStorage.removeItem("minicode.composer.followUpSteerTipDismissed");
    localStorage.removeItem("minicode.composer.firstSteerTriggered");
    useAppStore.setState({
      followUpBehavior: "steer",
      isConnected: true,
      isStreaming: true,
      messages: [
        { id: "assistant-active", turnId: "turn-active", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
        {
          id: "user-paused",
          role: "user",
          content: "First paused queued message with full multi-line body\nLine two detail",
          artifacts: [],
          timestamp: 2,
          queueState: "queued",
          queuePosition: 1,
          queuePaused: true,
          queueMessageId: "assistant-paused",
          attachmentRefs: [{ id: "att-q1", name: "spec.md", kind: "document", mediaType: "text/markdown", sizeBytes: 128 }],
        },
        {
          id: "user-failed",
          role: "user",
          content: "Failed queued message",
          artifacts: [],
          timestamp: 3,
          queueState: "queued",
          queuePosition: 2,
          queueMessageId: "assistant-failed",
          deliveryStatus: "failed",
          failureMessage: "Socket dropped",
        },
      ],
    });

    const { container } = render(<QueuedMessageList />);

    // Monochrome Codex attachment icon in queued row (W10ICO-12)
    expect(container.querySelector('svg[data-source-icon="document-text-light-16"]')).toBeTruthy();

    // Paused queue banner + one-click Resume button
    expect(screen.getByTestId("queued-paused-banner")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "恢复队列" }));
    });
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.start",
      conversation_id: "conv-queue",
      message_id: "assistant-paused",
      user_message_id: "user-paused",
    });

    // Failed row exposes Retry button
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();

    // Clicking message text opens full preview modal
    fireEvent.click(screen.getByRole("button", { name: "预览排队中的第 1 条消息：First paused queued message with full multi-line body Line two detail" }));
    const dialog = screen.getByRole("dialog", { name: "排队中的消息预览" });
    expect(dialog.textContent).toContain("Line two detail");
    expect(dialog.textContent).toContain("spec.md");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog", { name: "排队中的消息预览" })).toBeNull();

    // Steering once shows first-Steer inline tip with "默认使用排队"
    vi.mocked(sendClientCommand).mockReturnValueOnce(false);
    fireEvent.click(screen.getAllByRole("button", { name: "引导" })[0]);
    expect(screen.getByText("投递未确认")).toBeTruthy();
    const tip = screen.getByTestId("follow-up-steer-tip");
    expect(tip).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "默认使用排队" }));
    expect(useAppStore.getState().followUpBehavior).toBe("queue");
    expect(screen.queryByTestId("follow-up-steer-tip")).toBeNull();
  });
});
