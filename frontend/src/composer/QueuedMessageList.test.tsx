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
import { showConfirm } from "../overlays/DialogService";
import type { ClientCommand } from "../protocol/events";
import { resetQueuedMessageHistoryForTests } from "./queued-message-undo";
import { openAttachmentPreview, openLocalFilePreview } from "../chat/open-attachment-preview";
import { openWebLinkFromClick } from "../lib/open-preferred-target";

vi.mock("../protocol/ws-outbox", async load => {
  const original = await load<typeof import("../protocol/ws-outbox")>();
  const send = vi.fn((_command: ClientCommand) => true);
  return { ...original, sendClientCommand: send, sendClientCommandAwaitResult: vi.fn(async (command: ClientCommand) => {
    send(command);
    return { type: "command.result", command: command.type, message: "", level: "success", data: { cancelled: true } };
  }) };
});
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: vi.fn() }));
vi.mock("../chat/open-attachment-preview", () => ({ openAttachmentPreview: vi.fn(), openLocalFilePreview: vi.fn() }));
vi.mock("../lib/open-preferred-target", async load => ({
  ...await load<typeof import("../lib/open-preferred-target")>(),
  openWebLinkFromClick: vi.fn((_, event) => { event?.preventDefault?.(); return true; }),
}));

describe("QueuedMessageList", () => {
  beforeEach(() => {
    vi.mocked(sendClientCommand).mockClear();
    vi.mocked(pushToast).mockClear();
    vi.mocked(showConfirm).mockReset();
    vi.mocked(showConfirm).mockResolvedValue(true);
    vi.mocked(openAttachmentPreview).mockClear();
    vi.mocked(openLocalFilePreview).mockClear();
    vi.mocked(openWebLinkFromClick).mockClear();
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
    const messages = useAppStore.getState().messages.slice();
    // The store checks roles to locate the target assistant after queued rows.
    // Only the queue projection needs the user row's queue state.
    const readQueueState = vi.fn(() => "queued" as const);
    messages[1] = { ...messages[1], get queueState() { return readQueueState(); } };
    useAppStore.setState({ messages });
    render(<Profiler id="queue-performance" onRender={() => { commits += 1; }}><QueuedMessageList /></Profiler>);
    commits = 0;
    expect(readQueueState).toHaveBeenCalled();
    readQueueState.mockClear();
    for (let index = 0; index < 32; index++) act(() => {
      useAppStore.getState().appendAgentMessageDelta("perf-output", ` frame-${index}`, "conv-queue", "assistant-active");
    });
    console.info("PERF", JSON.stringify({ scenario: "queued-input-frames", frames: 32, queueCommits: commits }));
    expect(commits).toBe(0);
    expect(readQueueState).not.toHaveBeenCalled();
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
    expect(screen.getByLabelText("调整队列中第 1 条消息的顺序：second request")).toBeTruthy();
    expect(screen.getByLabelText("调整队列中第 2 条消息的顺序：third request")).toBeTruthy();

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
      preserve_attachments: true,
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

      fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
      expect(screen.getByRole("menuitem", { name: "关闭排队" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "关闭排队" }));
      expect(screen.queryByRole("menu")).toBeNull();
      expect(useAppStore.getState().followUpBehavior).toBe("steer");
      expect(localStorage.getItem(LS.followUpBehavior)).toBe("steer");
      expect(sendClientCommand).not.toHaveBeenCalled();
      expect(useAppStore.getState().messages).toBe(beforeMessages);
      expect(useAppStore.getState().draft).toBe("keep composer draft");

      view.rerender(<LanguageProvider locale="en-US"><QueuedMessageList /></LanguageProvider>);
      fireEvent.click(screen.getAllByRole("button", { name: "Queued message actions" })[0]);
      expect(screen.getByRole("menuitem", { name: "Turn on queueing" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "Turn on queueing" }));
      expect(useAppStore.getState().followUpBehavior).toBe("queue");
      expect(localStorage.getItem(LS.followUpBehavior)).toBe("queue");

      fireEvent.click(screen.getAllByRole("button", { name: "Queued message actions" })[0]);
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
    expect(screen.getByRole("button", { name: "调整队列中第 1 条消息的顺序：third request" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "调整队列中第 2 条消息的顺序：second request" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "删除队列中第 1 条消息" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "删除队列中第 2 条消息" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "排队消息操作" })).toHaveLength(2);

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
    expect(screen.getByRole("button", { name: "调整队列中第 1 条消息的顺序：third request" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /调整队列中第 2 条消息的顺序/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "删除队列中第 1 条消息" }));
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.cancel",
      conversation_id: "conv-queue",
      message_id: "assistant-three",
      user_message_id: "user-three",
      preserve_attachments: true,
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
      const trigger = await screen.findByRole("group", { name: expectedLabel });
      expect(trigger.getAttribute("aria-label")).toBe(expectedLabel);
      expect(fetchCatalog).toHaveBeenCalledTimes(locale === "en" || locale === "en-GB" ? 0 : 2);
      act(() => trigger.focus());
      const dialog = screen.getByRole("dialog", { name: title });
      expect(dialog.textContent).toBe(fullPreviewText);
      expect(dialog.getAttribute("aria-modal")).not.toBe("true");
      expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(trigger);
      fireEvent.keyDown(trigger, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger);
      expect(sendClientCommand).not.toHaveBeenCalled();
    } finally {
      cleanup();
      window.__MINICODE_RUNTIME__ = previousRuntime;
      if (ownerId) useAppStore.setState({ sideChats: previousSideChats });
      vi.unstubAllGlobals();
    }
  });

  it("keeps a short message collapsed on focus and click", () => {
    render(<QueuedMessageList />);
    const trigger = screen.getByRole("group", { name: /second request/ });
    act(() => trigger.focus());
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([[101, 100, 20, 20], [100, 100, 22, 20]])("opens when the summary overflows (%i/%i width, %i/%i height)", (scrollWidth, clientWidth, scrollHeight, clientHeight) => {
    render(<QueuedMessageList />);
    const trigger = screen.getByRole("group", { name: /second request/ });
    Object.defineProperties(trigger.firstElementChild!, {
      scrollWidth: { value: scrollWidth }, clientWidth: { value: clientWidth },
      scrollHeight: { value: scrollHeight }, clientHeight: { value: clientHeight },
    });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog").textContent).toBe("second request");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("waits 700 ms for hover and closes when sorting starts", () => {
    const code = "\x60\x60\x60ts\nconst example = 1;\n\x60\x60\x60";
    useAppStore.setState(state => ({ messages: state.messages.map(message => message.id === "user-two" ? { ...message, content: code } : message) }));
    vi.useFakeTimers();
    try {
      render(<QueuedMessageList />);
      const trigger = screen.getByRole("group", { name: /const example/ });
      expect(trigger.querySelector("[data-queued-code]")?.textContent).toBe("const example = 1;");
      fireEvent.pointerMove(trigger, { pointerType: "touch" });
      act(() => { vi.advanceTimersByTime(700); });
      expect(screen.queryByRole("dialog")).toBeNull();

      fireEvent.pointerMove(trigger, { pointerType: "mouse" });
      act(() => { vi.advanceTimersByTime(699); });
      expect(screen.queryByRole("dialog")).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByRole("dialog").textContent).toBe(code);

      const handle = screen.getByRole("button", { name: /^调整队列中第 1 条消息的顺序：/ });
      act(() => handle.focus());
      fireEvent.keyDown(handle, { key: " ", code: "Space" });
      expect(handle.getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(trigger);
      expect(screen.queryByRole("dialog")).toBeNull();
      act(() => { vi.advanceTimersByTime(0); });
      fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
      expect(handle.getAttribute("aria-pressed")).toBeNull();
      fireEvent.click(trigger);
      expect(screen.getByRole("dialog")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens summary links with the owning conversation without opening the text preview", () => {
    const url = "https://example.invalid/notes";
    useAppStore.setState(state => ({ messages: state.messages.map(message => message.id === "user-two"
      ? { ...message, content: "Read [the notes](" + url + ")" } : message) }));
    render(<QueuedMessageList />);
    const link = within(screen.getByRole("group", { name: /Read/ })).getByRole("link", { name: "the notes" });
    expect(link.getAttribute("href")).toBe(url);
    fireEvent.click(link);
    fireEvent(link, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    expect(openWebLinkFromClick).toHaveBeenCalledTimes(2);
    expect(openWebLinkFromClick).toHaveBeenLastCalledWith(url, expect.objectContaining({ button: 1 }), "conv-queue");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lets the user Tab into the text and return to the summary or continue past it", () => {
    const content = "First line\n\nSecond paragraph";
    useAppStore.setState(state => ({ messages: state.messages.map(message => message.id === "user-two" ? { ...message, content } : message) }));
    render(<QueuedMessageList />);
    const trigger = screen.getByRole("group", { name: /First line/ });
    Object.defineProperties(trigger.firstElementChild!, { scrollHeight: { value: 40 }, clientHeight: { value: 20 } });
    act(() => trigger.focus());
    const body = screen.getByRole("dialog").querySelector<HTMLElement>(".queued-message-preview-content")!;
    expect(fireEvent.keyDown(trigger, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(body);
    expect(fireEvent.keyDown(body, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Tab" });
    expect(document.activeElement).toBe(body);
    expect(fireEvent.keyDown(body, { key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("W10UX-06: renders paused banner with Resume, failed Retry, unconfirmed status, text preview, and first-Steer inline tip", async () => {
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
          attachmentRefs: [{ id: "att-q1", name: "spec.md", kind: "document", mediaType: "text/markdown", sizeBytes: 128, artifactId: "artifact-q1" }],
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
      fireEvent.click(screen.getByRole("button", { name: "继续" }));
    });
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.start",
      conversation_id: "conv-queue",
      message_id: "assistant-paused",
      user_message_id: "user-paused",
    });

    const pausedBadge = container.querySelector(".queued-message-paused")!;
    expect(pausedBadge.getAttribute("title")).toBe("这条排队中的消息未能发送 重试、编辑或删除该消息以继续发送排队的消息");
    const steerButton = container.querySelector(".queued-message-steer")!;
    expect(steerButton.getAttribute("title")).toBe("提交，但不中断模型运行");

    // Failed row exposes Retry button
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();

    // The row keeps attachment actions separate from the full text.
    const details = screen.getByRole("group", { name: "预览排队中的第 1 条消息：First paused queued message with full multi-line body Line two detail" });
    fireEvent.click(details);
    const dialog = screen.getByRole("dialog", { name: "排队中的消息预览" });
    expect(dialog.textContent).toBe("First paused queued message with full multi-line body\nLine two detail");
    expect(within(dialog).queryByRole("button")).toBeNull();
    fireEvent.keyDown(details, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "排队中的消息预览" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "预览 spec.md" }));
    expect(openAttachmentPreview).toHaveBeenCalledWith({ artifactId: "artifact-q1", name: "spec.md", kind: "document",
      mediaType: "text/markdown", conversationId: "conv-queue" });

    // Steering once shows first-Steer inline tip with "默认使用排队"
    vi.mocked(sendClientCommand).mockReturnValueOnce(false);
    fireEvent.click(screen.getAllByRole("button", { name: "引导" })[0]);
    expect(screen.getByText("尚未确认送达")).toBeTruthy();
    const tip = screen.getByTestId("follow-up-steer-tip");
    expect(tip).toBeTruthy();
    const tipCopy = tip.textContent ?? "";
    expect(tipCopy).toContain("后续消息现在可以引导正在进行的对话。");
    expect(tipCopy).toContain("可将消息加入队列。");
    expect(tip.querySelector("button[aria-label='关闭提示']")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "默认使用“排队”" }));
    expect(useAppStore.getState().followUpBehavior).toBe("queue");
    expect(screen.queryByTestId("follow-up-steer-tip")).toBeNull();
  });
  it("confirms before retrying a failed queued message using Codex retryUnconfirmed copy", async () => {
    useAppStore.setState({
      conversationId: "conv-queue",
      isStreaming: false,
      isConnected: true,
      messages: [
        { id: "user-failed", role: "user", content: "Failed queued message", artifacts: [], timestamp: 2,
          queueState: "queued", queuePosition: 1, queueMessageId: "assistant-failed",
          deliveryStatus: "failed", failureMessage: "Socket dropped" },
      ],
    });
    vi.mocked(showConfirm).mockResolvedValueOnce(false);
    render(<QueuedMessageList />);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(showConfirm).toHaveBeenCalledTimes(1));
    expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({
      title: "要重试发送这条消息吗？",
      message: "原消息可能已经送达。请先查看聊天，因为再次发送可能导致同一请求执行两次。",
      confirmLabel: "再次发送",
      cancelLabel: "取消",
    }));
    expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "user_message.queue.start" }));

    vi.mocked(showConfirm).mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.start", conversation_id: "conv-queue",
      message_id: "assistant-failed", user_message_id: "user-failed",
    }));
  });

  it("shows the Codex unconfirmed label with a retry action that asks for confirmation", async () => {
    useAppStore.setState({
      conversationId: "conv-queue",
      isStreaming: true,
      isConnected: true,
      messages: [
        { id: "assistant-active", turnId: "turn-active", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
        { id: "user-pending", role: "user", content: "Pending request", artifacts: [], timestamp: 2,
          queueState: "queued", queuePosition: 1, queueMessageId: "assistant-pending" },
      ],
    });
    vi.mocked(sendClientCommand).mockReturnValueOnce(false);
    render(<QueuedMessageList />);
    fireEvent.click(screen.getByRole("button", { name: "引导" }));
    const label = screen.getByText("尚未确认送达");
    expect(label.closest(".queued-message-unconfirmed")?.getAttribute("title")).toBe("无法确认消息是否已送达。请先查看对话，再删除这条已保存的消息。");
    const retry = screen.getByRole("button", { name: "重试" });
    vi.mocked(showConfirm).mockResolvedValueOnce(true);
    fireEvent.click(retry);
    await waitFor(() => expect(showConfirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.steer", conversation_id: "conv-queue", message_id: "assistant-pending",
      user_message_id: "user-pending", expected_turn_id: "turn-active",
    }));
  });

  it("moves queued messages with menu Move up / Move down and disables boundary moves", async () => {
    render(<QueuedMessageList />);
    fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[0]);
    const up1 = screen.getByRole("menuitem", { name: "上移" }) as HTMLButtonElement;
    const down1 = screen.getByRole("menuitem", { name: "下移" }) as HTMLButtonElement;
    expect(up1.disabled).toBe(true);
    expect(down1.disabled).toBe(false);
    fireEvent.click(down1);
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.reorder", conversation_id: "conv-queue",
      message_ids: ["assistant-three", "assistant-two"],
    }));

    vi.mocked(sendClientCommand).mockClear();
    fireEvent.click(screen.getAllByRole("button", { name: "排队消息操作" })[1]);
    const up2 = screen.getByRole("menuitem", { name: "上移" }) as HTMLButtonElement;
    const down2 = screen.getByRole("menuitem", { name: "下移" }) as HTMLButtonElement;
    expect(up2.disabled).toBe(false);
    expect(down2.disabled).toBe(true);
    fireEvent.click(up2);
    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({
      type: "user_message.queue.reorder", conversation_id: "conv-queue",
      message_ids: ["assistant-three", "assistant-two"],
    }));
  });


  it("hides the paused-queue Resume action when the first paused message cannot be sent now", () => {
    useAppStore.setState((state) => ({
      isStreaming: false,
      messages: state.messages.map((message) => ({ ...message,
        queuePaused: message.queueState === "queued",
        ...(message.id === "user-two" ? { canSendNow: false } : {}),
      })),
    }));
    render(<QueuedMessageList />);
    const banner = screen.getByTestId("queued-paused-banner");
    expect(banner.textContent).toContain("由于你中断了当前响应，队列已暂停");
    expect(within(banner).queryByRole("button", { name: "继续" })).toBeNull();
  });

  it("announces localized reorder instructions and keyboard drag activity for screen readers", async () => {
    render(<QueuedMessageList />);
    expect(screen.getByText("按空格键拾起消息，使用方向键移动，然后按空格键放下消息，或按 Esc 键取消")).toBeTruthy();
    const handle = screen.getByRole("button", { name: "调整队列中第 1 条消息的顺序：second request" });
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: " ", code: "Space" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("已拾起消息"));
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("已取消调整顺序"));
  });
});
