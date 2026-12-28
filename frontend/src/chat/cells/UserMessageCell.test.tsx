/* @vitest-environment jsdom */

import { Blob as NativeBlob } from "node:buffer";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserMessageCell } from "./UserMessageCell";
import { useAppStore } from "../../stores";
import { literalComposerDocument, richComposerSchema, serializeComposerDocument } from "../../composer/rich-composer-document";
import { MarkdownRenderer } from "../messages/MarkdownRenderer";
import * as desktopRuntime from "../../desktop/runtime";
import * as blobSaving from "../../lib/save-blob";

const { sendMock, cancelQueuedMessageMock, openAttachmentPreviewMock, openLocalFilePreviewMock, socket, geometry } = vi.hoisted(() => {
  Object.defineProperty(globalThis, "__MINICODE_RUNTIME__", { configurable: true,
    value: { runtimeToken: "attachment-thumbnail-test-token", apiBaseUrl: "http://127.0.0.1:8000" } });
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
  return {
    geometry: { width: 400, height: 20 },
    socket: { sessionId: "" },
    sendMock: vi.fn(),
    cancelQueuedMessageMock: vi.fn(async () => ({
      type: "command_result",
      ok: true,
      status: "success",
    })),
    openAttachmentPreviewMock: vi.fn(() => true),
    openLocalFilePreviewMock: vi.fn(() => true),
  };
});

// The inline edit chain exercises the asynchronous format owner separately.
vi.mock("../useUserMessageFormat", () => ({
  useUserMessageFormat: (_hostId: string, _id: string | null | undefined, localComposerFormat?: "plain" | "markdown" | null) => ({
    format: localComposerFormat ?? "plain",
    isPending: false,
  }),
}));

class CellResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class CellIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

beforeEach(() => {
  geometry.width = 400;
  geometry.height = 20;
  vi.stubGlobal("ResizeObserver", CellResizeObserver);
  vi.stubGlobal("IntersectionObserver", CellIntersectionObserver);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
  useAppStore.setState({ messages: [], conversationMessages: {}, sideChats: {}, conversationId: null,
    isStreaming: false, conversationStreaming: {}, retainedComposerInputs: {}, composerDraftsReady: true });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function () {
    return this.hasAttribute("data-user-message-measurement") ? geometry.width : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function () {
    return this.hasAttribute("data-user-message-measurement") ? geometry.height : 0;
  });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation(element => element.hasAttribute("data-user-message-measurement")
    ? { ...computed(element), fontSize: "14px", lineHeight: "20px", whiteSpace: "pre-wrap" } as CSSStyleDeclaration
    : computed(element));
});

vi.mock("../../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ send: sendMock, sessionId: socket.sessionId }),
}));

vi.mock("../../protocol/ws-outbox", () => ({
  sendClientCommand: sendMock,
  sendClientCommandAwaitResult: cancelQueuedMessageMock,
  commandResultSucceeded: vi.fn(() => true),
}));

vi.mock("../../overlays/DialogService", () => ({
  showConfirm: vi.fn(async () => true),
}));

vi.mock("../open-attachment-preview", () => ({
  openAttachmentPreview: openAttachmentPreviewMock,
  openLocalFilePreview: openLocalFilePreviewMock,
}));

afterEach(() => {
  cleanup();
  sendMock.mockClear();
  cancelQueuedMessageMock.mockClear();
  openAttachmentPreviewMock.mockClear();
  openLocalFilePreviewMock.mockClear();
  useAppStore.setState({
    isConnected: false,
    conversationId: null,
    messages: [],
    conversationStreaming: {},
    isStreaming: false,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  socket.sessionId = "";
});

describe("UserMessageCell", () => {
  it("keeps a sent directory as a clickable folder pill above the user text", () => {
    const reveal = vi.spyOn(desktopRuntime, "revealPath").mockResolvedValue(true);
    useAppStore.setState({ editorOpenRequests: [] });
    const { container } = render(<UserMessageCell conversationId="folder-owner" cell={{ kind: "user_message", id: "sent-folder", createdAt: 1,
      content: "inspect assets", contextRefs: [{ kind: "folder", name: "assets", path: "/outside/assets/", workspaceRoot: "/previous-workspace" }] }} />);
    const pill = screen.getByRole("button", { name: "打开引用 assets", exact: true });
    expect(pill.hasAttribute("disabled")).toBe(false); expect(pill.className).toBe("user-cell-attachment-chip");
    expect(pill.textContent).toBe("assets"); expect(pill.querySelector('svg[data-source-icon="folder-light-16"]')).toBeTruthy();
    expect(pill.closest(".user-cell-attachments")?.nextElementSibling).toBe(container.querySelector(".user-cell-text-group"));
    expect(pill.hasAttribute("data-composer-attachment-pill")).toBe(true);
    expect(container.querySelector(".composer-attachment-file")).toBeNull();
    fireEvent.click(pill); expect(reveal).toHaveBeenCalledExactlyOnceWith("/outside/assets/");
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);
  });
  it("keeps signed thumbnail URLs stable across turn rebuilds and refreshes them for a new session", () => {
    let now = 100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    socket.sessionId = "session-a";
    useAppStore.setState({ isConnected: true });
    const cell = () => ({ kind: "user_message" as const, id: "image-owner", content: "图片", createdAt: 1,
      attachments: [{ id: "image", artifactId: "image-artifact", name: "image.png", type: "image/png", size: 1 }] });
    const view = render(<UserMessageCell cell={cell()} conversationId="owner-A" />);
    const image = screen.getByRole("img", { name: "image.png" });
    const first = image.getAttribute("src");
    now += 15_000;
    view.rerender(<UserMessageCell cell={cell()} conversationId="owner-A" />);
    expect(image.getAttribute("src")).toBe(first);
    const rebuilt = cell();
    rebuilt.attachments[0].name = "renamed.png";
    rebuilt.attachments.push({ id: "new-image", artifactId: "new-artifact", name: "new.png", type: "image/png", size: 1 });
    now += 15_000;
    view.rerender(<UserMessageCell cell={rebuilt} conversationId="owner-A" />);
    expect(image.getAttribute("src")).toBe(first);
    expect(image.getAttribute("alt")).toBe("renamed.png");
    socket.sessionId = "session-b";
    view.rerender(<UserMessageCell cell={cell()} conversationId="owner-A" />);
    expect(image.getAttribute("src")).not.toBe(first);
    expect(image.getAttribute("src")).toContain("owner-A");
  });
  it("places image thumbnails and files above a separate message bubble", async () => {
    const { container } = render(<UserMessageCell conversationId="owner" cell={{
      kind: "user_message", id: "attachments-above", createdAt: 1, content: "核对这两份资料",
      attachments: [
        { id: "img", name: "diagram.png", type: "image/png", size: 1, dataUrl: "data:image/png;base64,AA==" },
        { id: "doc", name: "brief.pdf", type: "application/pdf", size: 1, artifactId: "pdf-artifact" },
      ],
    }} />);
    const images = container.querySelector(".user-cell-images")!;
    const files = container.querySelector(".user-cell-files")!;
    const bubble = container.querySelector(".edit-bubble-wrap")!;
    expect(images.nextElementSibling).toBe(files);
    expect(files.nextElementSibling).toBe(bubble.closest(".user-cell-text-group"));
    expect(bubble.querySelector(".user-cell-attachments")).toBeNull();
    expect(screen.getByRole("img", { name: "diagram.png" }).getAttribute("src")).toBe("data:image/png;base64,AA==");
    const file = screen.getByRole("button", { name: "brief.pdf" });
    expect(file.closest(".user-cell-attachments")).toBe(files);
    expect(file.closest("[data-composer-attachment-pill]")).toBeTruthy();
    expect(bubble.querySelector("[data-user-message-bubble]")).toBeTruthy();
    fireEvent.click(file);
    expect(openAttachmentPreviewMock).toHaveBeenCalledExactlyOnceWith({ artifactId: "pdf-artifact", name: "brief.pdf", mediaType: "application/pdf", kind: "document", conversationId: "owner" });
    fireEvent.click(screen.getByRole("button", { name: "diagram.png" }));
    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    expect(within(dialog).getByRole("img", { name: "diagram.png" }).getAttribute("src")).toBe("data:image/png;base64,AA==");
    expect(openLocalFilePreviewMock).not.toHaveBeenCalled();
  });
  it("labels messages initiated by a scheduled task", () => {
    render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "scheduled-user",
          content: "nightly check",
          createdAt: 1,
          messageSource: {
            kind: "scheduled_task",
            taskId: "task-nightly",
            runId: "run-2026-09-03",
          },
        }}
      />,
    );

    expect(screen.getByText("定时任务")).toBeTruthy();
    expect(screen.queryByText("运行 run-2026-09-03")).toBeNull();
    expect(screen.queryByTitle("定时任务 · 任务 task-nightly · 运行 run-2026-09-03")).toBeNull();
    expect(screen.getByTitle("定时任务")).toBeTruthy();
  });

  it("collapses at the rendered twenty-line boundary and allows expanding the whole input", () => {
    geometry.height = 402;
    const longMessage = "A soft-wrapped paragraph with no explicit line breaks.";
    const { container } = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "user-long",
          content: longMessage,
          createdAt: 1,
        }}
      />,
    );

    expect(container.querySelector(".user-cell-content")?.getAttribute("data-collapsed")).toBe("true");
    expect(container.querySelector(".user-cell-content")?.getAttribute("style")).toContain("19lh");
    expect(container.querySelector(".user-cell-text-ellipsis")?.textContent).toBe("…");
    const expand = screen.getByRole("button", { name: "显示更多" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(expand);

    expect(container.querySelector(".user-cell-content")?.getAttribute("data-collapsed")).toBe("false");
    expect(container.querySelector(".user-cell-text-ellipsis")).toBeNull();
    expect(screen.getByRole("button", { name: "显示更少" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("leaves the measured twenty lines plus one pixel expanded", () => {
    geometry.height = 401;
    const { container } = render(<UserMessageCell cell={{ kind: "user_message", id: "at-boundary", createdAt: 1,
      content: Array.from({ length: 25 }, (_, index) => `line ${index}`).join("\n") }} />);
    expect(container.querySelector(".user-cell-content")?.getAttribute("data-collapsed")).toBe("false");
    expect(screen.queryByRole("button", { name: "显示更多" })).toBeNull();
  });

  it("keeps short user messages expanded without a toggle", () => {
    const { container } = render(
      <UserMessageCell
        cell={{ kind: "user_message", id: "user-short", content: "short message", createdAt: 1 }}
      />,
    );

    expect(container.querySelector(".user-cell-content")?.getAttribute("data-collapsed")).toBe("false");
    expect(screen.queryByRole("button", { name: "显示更多" })).toBeNull();
  });

  it("keeps admitted steer content without an extra delivery status", () => {
    const { container } = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "user-steer",
          content: "change direction",
          createdAt: 1,
          steeredIntoMessageId: "assistant-current",
        }}
      />,
    );

    expect(screen.getByText("change direction")).toBeTruthy();
    expect(container.querySelector(".user-cell-queue-status")).toBeNull();
  });

  it("does not render an empty text row for attachment-only prompts", () => {
    const { container } = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "user-attachment-only",
          content: "   ",
          createdAt: 1,
          steeredIntoMessageId: "assistant-current",
          attachments: [
            { id: "att-doc", artifactId: "artifact-doc", name: "brief.md", type: "text/markdown" },
          ],
        }}
      />,
    );

    expect(container.querySelector(".user-cell-content")).toBeNull();
    expect(container.querySelector(".user-cell-bubble")).toBeNull();
    expect(container.querySelector(".user-cell-attachments-only")).toBeTruthy();
    expect(screen.getByText("brief.md")).toBeTruthy();
  });

  it("renders repeated attachment names without duplicate React keys", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "user-1",
          content: "see images",
          createdAt: 1,
          attachments: [
            { id: "att-1", artifactId: "artifact-1", name: "image.png", type: "image/png" },
            { id: "att-2", artifactId: "artifact-2", name: "image.png", type: "image/png" },
          ],
        }}
      />,
    );

    expect(screen.getAllByRole("img", { name: "image.png" })).toHaveLength(2);
    expect(errorSpy.mock.calls.flat().join("\n")).not.toContain("Encountered two children with the same key");
  });

  it("opens a local uploaded image in the native gallery dialog and saves its original bytes", async () => {
    const original = new Blob([new Uint8Array([0])], { type: "image/png" });
    const fetchImage = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, blob: async () => original } as Response);
    const saveImage = vi.spyOn(blobSaving, "saveBlobFile").mockResolvedValue(true);
    render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "user-2",
          content: "see image",
          createdAt: 1,
          attachments: [
            {
              id: "att-1",
              name: "image.png",
              type: "image/png",
              dataUrl: "data:image/png;base64,AA==",
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "image.png" }));

    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    expect(within(dialog).getByRole("img", { name: "image.png" }).getAttribute("src")).toBe("data:image/png;base64,AA==");
    fireEvent.click(within(dialog).getByRole("button", { name: "下载图片" }));
    await waitFor(() => expect(saveImage).toHaveBeenCalledExactlyOnceWith(original, "image.png"));
    expect(fetchImage).toHaveBeenCalledExactlyOnceWith("data:image/png;base64,AA==");
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBe(dialog);
    expect(openLocalFilePreviewMock).not.toHaveBeenCalled();
  });

  it("resolves an uploaded image from its transcript owner for the gallery", async () => {
    socket.sessionId = "uploaded-gallery-session";
    useAppStore.setState({ isConnected: true, conversationId: "active-other-owner" });
    render(
      <UserMessageCell
        conversationId="uploaded-gallery-owner"
        cell={{
          kind: "user_message",
          id: "user-3",
          content: "see uploaded image",
          createdAt: 1,
          attachments: [
            {
              id: "att-1",
              artifactId: "artifact-image-1",
              name: "uploaded.png",
              type: "image/png",
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "uploaded.png" }));

    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    const preview = within(dialog).getByRole("img", { name: "uploaded.png" }).getAttribute("src");
    expect(preview).toContain("artifact-image-1");
    expect(preview).toContain("uploaded-gallery-session");
    expect(preview).toContain("uploaded-gallery-owner");
    expect(preview).not.toContain("active-other-owner");
    expect(within(dialog).getByRole("link", { name: "下载图片" }).getAttribute("href")).toBe(preview);
    expect(openAttachmentPreviewMock).not.toHaveBeenCalled();
  });

  it("keeps repeated image names individually addressable by artifact id", async () => {
    socket.sessionId = "multiple-gallery-session";
    useAppStore.setState({ isConnected: true });
    render(
      <UserMessageCell
        conversationId="multiple-gallery-owner"
        cell={{
          kind: "user_message",
          id: "user-4",
          content: "see uploaded images",
          createdAt: 1,
          attachments: [
            { id: "att-1", artifactId: "artifact-image-1", name: "image.png", type: "image/png" },
            { id: "att-2", artifactId: "artifact-image-2", name: "image.png", type: "image/png" },
          ],
        }}
      />,
    );

    const chips = screen.getAllByRole("button", { name: "image.png" });
    fireEvent.click(chips[1]);

    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    const preview = within(dialog).getByRole("img", { name: "image.png" }).getAttribute("src");
    expect(preview).toContain("artifact-image-2");
    expect(preview).toContain("multiple-gallery-owner");
    expect(within(dialog).queryByRole("button", { name: "下一张图片" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "上一张图片" }));
    expect(within(dialog).getByRole("img", { name: "image.png" }).getAttribute("src")).toContain("artifact-image-1");
    expect(openAttachmentPreviewMock).not.toHaveBeenCalled();
  });

  it("cancels a queued message against its transcript owner instead of the active conversation", async () => {
    useAppStore.setState({ conversationId: "conv-active" });
    render(
      <UserMessageCell
        conversationId="conv-queue-owner"
        cell={{
          kind: "user_message",
          id: "user-queued-owner",
          content: "queued prompt",
          createdAt: 1,
          queueState: "queued",
          queueMessageId: "queue-message-owner",
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "取消排队消息" }));

    await waitFor(() => expect(cancelQueuedMessageMock).toHaveBeenCalledWith({
      type: "user_message.queue.cancel",
      conversation_id: "conv-queue-owner",
      message_id: "queue-message-owner",
      user_message_id: "user-queued-owner",
    }, "user_message.queue.cancel"));
  });

  it("copies both complete MIME payloads beyond the render budget and preserves the collapsed choice", async () => {
    vi.stubGlobal("Blob", NativeBlob);
    class ClipboardPayload {
      constructor(readonly data: Record<string, Blob>) {}
    }
    vi.stubGlobal("ClipboardItem", ClipboardPayload);
    const write = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    const text = `start\n${"长消息 & <literal> ".repeat(900)}ACTUAL-END`;
    const { container } = render(<UserMessageCell cell={{ kind: "user_message", id: "copy-complete", content: text, createdAt: 1 }} />);
    expect(container.textContent).not.toContain("ACTUAL-END");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制消息" })); });
    expect(write).toHaveBeenCalledOnce();
    const payload = (write.mock.calls[0] as unknown as [ClipboardPayload[]])[0][0].data;
    expect(await (payload["text/plain"] as unknown as NativeBlob).text()).toBe(text);
    const html = await (payload["text/html"] as unknown as NativeBlob).text();
    expect(html).toContain('style="white-space: pre-wrap"');
    expect(html).toContain("start<br>");
    expect(html).toContain("&amp; &lt;literal&gt;");
    expect(html).toContain("ACTUAL-END");
    expect(container.querySelector(".user-cell-content")?.getAttribute("data-collapsed")).toBe("true");
    expect(container.textContent).not.toContain("ACTUAL-END");
    expect(html).not.toContain("显示更多");
  });

  it("copies native citation paths and line ranges while retaining unrecognized citations", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const content = " \n见【/repo/a.ts†L1】和【F: relative%20path.md†L2-L4】；保留【relative.md†L8】\n"
      + "【C:\\project\\b.ts†L3-L3】；【//server/share/a.ts†L4】；【F: malformed%xy.md†L1】\n ";
    render(<UserMessageCell cell={{ kind: "user_message", id: "copy-citations", content, createdAt: 1 }} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制消息" })); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("见/repo/a.ts和relative path.md:2-4；保留【relative.md†L8】\n"
      + "C:\\project\\b.ts:3；//server/share/a.ts:4；malformed%xy.md");
  });

  it("shows copied feedback only after a successful write and restores it at 1500 ms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<UserMessageCell cell={{ kind: "user_message", id: "copy-feedback", content: " \ntext\n\nend \n", createdAt: 1 }} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制消息" })); });
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "已复制" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("text\n\nend");
    act(() => { vi.advanceTimersByTime(1499); });
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole("button", { name: "复制消息" })).toBeTruthy();
  });

  it("retains the disclosure choice and permits retry after a rejected clipboard write", async () => {
    const writeText = vi.fn(async () => {}).mockRejectedValueOnce(new Error("clipboard denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const text = "long user input ".repeat(900);
    const { container } = render(<UserMessageCell cell={{ kind: "user_message", id: "copy-rejected", content: text, createdAt: 1 }} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制消息" })); });
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
    expect(container.querySelector(".user-cell-content")?.getAttribute("data-collapsed")).toBe("true");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制消息" })); });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    expect(container.querySelector(".user-cell-content")?.getAttribute("data-collapsed")).toBe("true");
  });

  it("offers no inline edit while the real turn is running", () => {
    useAppStore.setState({
      conversationId: "conv-recall",
      messages: [
        { id: "user-5", role: "user", content: "old prompt", artifacts: [], timestamp: 1 },
        { id: "assistant-5", role: "assistant", content: "", blocks: [], artifacts: [], timestamp: 2, isStreaming: true },
      ],
      conversationMessages: {
        "conv-recall": [
          { id: "user-5", role: "user", content: "old prompt", artifacts: [], timestamp: 1 },
          { id: "assistant-5", role: "assistant", content: "", blocks: [], artifacts: [], timestamp: 2, isStreaming: true },
        ],
      },
      conversationStreaming: { "conv-recall": true },
      isStreaming: true,
    });

    render(
      <UserMessageCell
        conversationId="conv-recall"
        turnId="real-turn"
        cell={{
          kind: "user_message",
          id: "user-5",
          content: "old prompt",
          createdAt: 1,
        }}
      />,
    );

    expect(screen.queryByRole("button", { name: "编辑消息" })).toBeNull();
    expect(screen.queryByRole("button", { name: "撤回到输入框" })).toBeNull();
    expect(sendMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().isStreaming).toBe(true);
  });

  it("keeps literal brackets out of math rendering in rich-serialized user messages while preserving math, rich formatting, and assistant bracket math", () => {
    const renderSerializedUser = (id: string, rawText: string) => {
      const content = serializeComposerDocument(literalComposerDocument(rawText), false);
      return render(
        <UserMessageCell
          cell={{
            kind: "user_message",
            id,
            content,
            localComposerFormat: "markdown",
            createdAt: 1,
          }}
        />,
      );
    };

    const singleLine = renderSerializedUser(
      "rich-brackets-single",
      "AUDIT_TYPED [ordinary words] [中文 标签] arr[0] [Owned page A](https://example.com/a)",
    );
    expect(singleLine.container.querySelectorAll(".katex")).toHaveLength(0);
    expect(singleLine.container.textContent).toContain("[ordinary words]");
    expect(singleLine.container.textContent).toContain("[中文 标签]");
    expect(singleLine.container.textContent).toContain("arr[0]");
    expect(singleLine.container.textContent).toContain("[Owned page A](https://example.com/a)");
    expect(within(singleLine.container).queryByRole("link", { name: "Owned page A" })).toBeNull();

    const multiline = renderSerializedUser("rich-brackets-multi", "[first line]\n[second line]");
    expect(multiline.container.querySelectorAll(".katex")).toHaveLength(0);
    expect(multiline.container.textContent).toContain("[first line]");
    expect(multiline.container.textContent).toContain("[second line]");

    const dollarMath = renderSerializedUser("rich-dollar-math", "$E=mc^2$\n\n$$x^2+y^2$$");
    const annotations = Array.from(dollarMath.container.querySelectorAll(".katex annotation")).map((el) => el.textContent);
    expect(annotations.length).toBeGreaterThanOrEqual(2);
    expect(annotations.some((text) => text?.includes("E=mc^2"))).toBe(true);
    expect(annotations.some((text) => text?.includes("x^2+y^2"))).toBe(true);

    const richDoc = richComposerSchema.nodes.doc.create({}, [
      richComposerSchema.nodes.paragraph.create({}, [
        richComposerSchema.text("加粗文本", [richComposerSchema.marks.strong.create()]),
        richComposerSchema.text(" "),
        richComposerSchema.text("文档链接", [richComposerSchema.marks.link.create({ href: "https://example.com/docs" })]),
      ]),
    ]);
    const richSerialized = serializeComposerDocument(richDoc, false);
    const richView = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "rich-formatted-marks",
          content: richSerialized,
          localComposerFormat: "markdown",
          createdAt: 2,
        }}
      />,
    );
    expect(richView.container.querySelector("strong")?.textContent).toBe("加粗文本");
    expect(within(richView.container).getByRole("link", { name: "文档链接" }).getAttribute("href")).toBe("https://example.com/docs");

    const plainControl = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "plain-bracket-math",
          content: "\\[x^2+y^2\\]",
          localComposerFormat: "plain",
          createdAt: 3,
        }}
      />,
    );
    expect(plainControl.container.querySelectorAll(".katex")).toHaveLength(0);
    expect(plainControl.container.textContent).toContain("\\[x^2+y^2\\]");

    const assistantControl = render(<MarkdownRenderer content={"\\[x^2+y^2\\]"} />);
    expect(assistantControl.container.querySelectorAll(".katex")).toHaveLength(1);
    expect(assistantControl.container.querySelector(".katex annotation")?.textContent).toContain("x^2+y^2");
  });

  it("preserves serialized blank lines in saved-markdown user messages while keeping assistant markdown spacing unchanged", () => {
    const cases = [
      { input: "ALPHA paragraph\n\nBETA paragraph", expected: ["\n"] },
      { input: "ALPHA paragraph\n\n\n\nBETA paragraph", expected: ["\n\n\n"] },
      { input: "ALPHA paragraph\n\n\n\n\n\nBETA paragraph", expected: ["\n\n\n\n\n"] },
    ];
    for (const { input, expected } of cases) {
      const serialized = serializeComposerDocument(literalComposerDocument(input), false);
      const view = render(
        <UserMessageCell
          cell={{
            kind: "user_message",
            id: `serialized-blank-${expected[0].length}`,
            content: serialized,
            localComposerFormat: "markdown",
            createdAt: 1,
          }}
        />,
      );
      const mdBody = view.container.querySelector(".user-cell-markdown-content .md-body");
      expect(mdBody?.getAttribute("data-serialized-paragraphs")).toBe("true");
      const blanks = Array.from(view.container.querySelectorAll('[data-markdown-copy="blank-lines"]')).map(el => el.textContent);
      expect(blanks).toEqual(expected);
      cleanup();
    }

    const mixedTight = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "serialized-mixed-tight",
          content: "> quoted line\n\nfollowing paragraph",
          localComposerFormat: "markdown",
          createdAt: 2,
        }}
      />,
    );
    expect(mixedTight.container.querySelector('[data-markdown-copy="blank-lines"]')).toBeNull();
    expect(mixedTight.container.querySelector("blockquote")?.textContent).toContain("quoted line");
    cleanup();

    const mixedSpaced = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "serialized-mixed-spaced",
          content: "> quoted line\n\n\n\nfollowing paragraph",
          localComposerFormat: "markdown",
          createdAt: 3,
        }}
      />,
    );
    const mixedBlanks = Array.from(mixedSpaced.container.querySelectorAll('[data-markdown-copy="blank-lines"]')).map(el => el.textContent);
    expect(mixedBlanks).toEqual(["\n"]);
    cleanup();

    const assistantView = render(<MarkdownRenderer content={"ALPHA paragraph\n\n\n\nBETA paragraph"} />);
    expect(assistantView.container.querySelector(".md-body")?.getAttribute("data-serialized-paragraphs")).toBeNull();
    expect(assistantView.container.querySelector('[data-markdown-copy="blank-lines"]')).toBeNull();
  });

  it("scopes saved-markdown list inset and serialized top-level paragraph/quote spacing rules strictly to user bubbles", () => {
    const view = render(
      <UserMessageCell
        cell={{
          kind: "user_message",
          id: "user-list-and-quote",
          content: "- bullet one\n- bullet two\n\n> quoted first\n> quoted second",
          localComposerFormat: "markdown",
          createdAt: 1,
        }}
      />,
    );
    const markdownRoot = view.container.querySelector(".user-cell-content.user-cell-markdown-content.md-prose");
    expect(markdownRoot).toBeTruthy();
    expect(markdownRoot?.querySelector(".md-body[data-serialized-paragraphs='true'] > ul")).toBeTruthy();
    expect(markdownRoot?.querySelector(".md-body[data-serialized-paragraphs='true'] > blockquote")).toBeTruthy();

    const userCss = readFileSync(resolve(__dirname, "./user-message-text.css"), "utf8");
    expect(userCss).toMatch(/\.user-cell-content\.user-cell-markdown-content ul[\s\S]*padding-inline-start:\s*calc\(var\(--spacing,\s*0\.25rem\)\s*\*\s*6\)/);
    expect(userCss).toMatch(/\.user-cell-content\.user-cell-markdown-content ol[\s\S]*padding-inline-start:\s*calc\(var\(--spacing,\s*0\.25rem\)\s*\*\s*6\)/);
    expect(userCss).toMatch(/\.md-prose \.md-body\[data-serialized-paragraphs="true"\] > p[\s\S]*margin-block:\s*0/);
    expect(userCss).toMatch(/\.md-prose \.md-body\[data-serialized-paragraphs="true"\] > blockquote[\s\S]*margin-block:\s*0[\s\S]*padding-block:\s*0/);
    expect(userCss).toMatch(/\.md-prose \.md-body\[data-serialized-paragraphs="true"\] > blockquote::after[\s\S]*inset-block:\s*0/);

    const cellsCss = readFileSync(resolve(__dirname, "./cells.css"), "utf8");
    expect(cellsCss).toContain(".md-prose .md-task-list");
  });

  it("W11UI-07: renders hook blocked status with Manage Hooks action, unavailable attachment state, and edit-failure copy button", async () => {
    const { UserMessageEditor } = await import("./UserMessageEditor");
    const view = render(
      <UserMessageCell
        cell={{
          kind: "user",
          id: "u-w11ui07",
          content: "Original prompt",
          createdAt: 1,
          hookBlocked: true,
          hookFeedback: "Blocked by pre-submit policy",
          attachments: [
            { name: "missing.pdf", type: "application/pdf", unavailable: true },
          ],
        }}
      />,
    );
    expect(view.container.querySelector('[data-testid="user-message-hook-status"]')?.textContent).toContain("Blocked by pre-submit policy");
    expect(view.getByRole("button", { name: /Hooks/ })).toBeTruthy();
    const unavailableChip = view.container.querySelector('[data-unavailable="true"]') as HTMLButtonElement | null;
    expect(unavailableChip).toBeTruthy();
    expect(unavailableChip?.disabled).toBe(true);
    expect(unavailableChip?.textContent).toContain("missing.pdf");
    view.unmount();

    // Failed inline edit preserves edited draft and exposes inline error + one-click Copy edited message CTA.
    const onSubmit = vi.fn(async () => false);
    const editView = render(
      <UserMessageEditor
        messageId="u-w11ui07"
        conversationId="conv-w11ui07"
        draft={{ message: "Updated prompt text", contextRefs: [] }}
        onDraftChange={() => {}}
        onCancel={() => {}}
        onSubmit={onSubmit}
      />,
    );
    const submitBtn = editView.getByRole("button", { name: /发送|Send|保存/ });
    fireEvent.click(submitBtn);
    await waitFor(() => expect(editView.container.querySelector('[data-testid="user-message-edit-error"]')).toBeTruthy());
    expect(editView.container.querySelector('[data-testid="copy-edited-message-btn"]')).toBeTruthy();
    expect(onSubmit).toHaveBeenCalledOnce();
  });
});
