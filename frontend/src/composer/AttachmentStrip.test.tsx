/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { AttachmentStrip } from "./AttachmentStrip";
import * as desktopRuntime from "../desktop/runtime";

const uploadMocks = vi.hoisted(() => ({
  cancelComposerUpload: vi.fn(),
  retryComposerAttachment: vi.fn(() => true),
  openAttachmentPreview: vi.fn(() => true),
  openLocalFilePreview: vi.fn(() => true),
}));

vi.mock("./uploads", () => uploadMocks);
vi.mock("../chat/open-attachment-preview", () => ({
  openAttachmentPreview: uploadMocks.openAttachmentPreview,
  openLocalFilePreview: uploadMocks.openLocalFilePreview,
}));

vi.hoisted(() => {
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
});

describe("AttachmentStrip", () => {
  it.each([ ["capturing", "正在截取应用快照"], ["permissionRequired", "需要系统权限"] ] as const)(
    "shows the actual native %s stage before upload begins", (capturePhase, label) => {
      useAppStore.setState({ attachments: [{ id: "native-capture", captureId: "native-capture", capturePhase,
        name: "Browser", type: "image/png", size: 0, status: "uploading", uploadPhase: "processing" }] });
      const view = render(<AttachmentStrip />);
      expect(screen.getByRole("status").textContent).toBe(label);
      expect(screen.queryByText("上传中 0%")).toBeNull();
      expect(view.container.querySelector(".composer-attachment-file-progress")).toBeNull();
    });

  beforeEach(() => {
    uploadMocks.cancelComposerUpload.mockClear();
    uploadMocks.retryComposerAttachment.mockClear();
    uploadMocks.openAttachmentPreview.mockClear();
    uploadMocks.openLocalFilePreview.mockClear();
    useAppStore.setState({ attachments: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reveals a picked folder through the shared file-manager navigation action", () => {
    const revealPath = vi.fn(async () => true);
    vi.spyOn(desktopRuntime, "desktop").mockReturnValue({ revealPath } as never);
    vi.spyOn(desktopRuntime, "revealPath").mockImplementation(revealPath);
    useAppStore.setState({ attachments: [{ id: "folder", name: "assets", type: "inode/directory", size: 0, status: "ready",
      contextRef: { kind: "folder", name: "assets", path: "/outside/assets/" } }] });
    render(<AttachmentStrip />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("文件夹")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "assets", exact: true }));
    expect(revealPath).toHaveBeenCalledExactlyOnceWith("/outside/assets/");
    fireEvent.click(screen.getByRole("button", { name: "移除 assets" }));
    expect(useAppStore.getState().attachments).toHaveLength(0);
    expect(revealPath).toHaveBeenCalledOnce();
  });

  it("releases a main composer's blob exactly once through its store removal owner", () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static revokeObjectURL = revoke; });
    useAppStore.setState({ attachments: [{ id: "blob-main", name: "photo.png", type: "image/png", size: 1, status: "ready", dataUrl: "blob:main" }] });
    render(<AttachmentStrip />);
    fireEvent.click(screen.getByRole("button", { name: "移除 photo.png" }));
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:main");
  });

  it("shows failed image uploads directly on the chip", () => {
    useAppStore.setState({
      attachments: [{
        id: "image-failed",
        name: "screen.png",
        type: "image/png",
        size: 2048,
        status: "error",
        dataUrl: "data:image/png;base64,AA==",
        error: "Image upload failed",
      }],
    });

    render(<AttachmentStrip />);
    const thumbnail = screen.getByRole("img", { name: "screen.png" });
    expect(thumbnail.getAttribute("src")).toBe("data:image/png;base64,AA==");

    fireEvent.click(screen.getByRole("button", { name: "预览 screen.png" }));
    expect(uploadMocks.openLocalFilePreview).toHaveBeenCalledWith(expect.objectContaining({
      id: "image-failed",
      name: "screen.png",
      mediaType: "image/png",
      url: "data:image/png;base64,AA==",
    }));

    expect(screen.getByLabelText("screen.png 上传失败")).toBeTruthy();
    expect(screen.queryByText("failed")).toBeNull();
    expect(screen.getAllByTitle("Image upload failed")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "移除 screen.png" }));
    expect(useAppStore.getState().attachments).toHaveLength(0);
  });

  it("keeps document upload warnings visible without blocking the ready status", () => {
    useAppStore.setState({
      attachments: [{
        id: "pdf-warning",
        name: "report.pdf",
        type: "application/pdf",
        size: 4096,
        status: "ready",
        artifactId: "artifact-pdf",
        error: "PDF attached; extracted text is not indexed.",
        attachment: { id: "artifact-pdf", kind: "document" },
      }],
    });

    render(<AttachmentStrip />);

    expect(screen.queryByText("warning")).toBeNull();
    expect(screen.getByText("PDF attached; extracted text is not indexed.")).toBeTruthy();
  });

  it("keeps ready document chips focused on the filename", () => {
    useAppStore.setState({
      attachments: [{
        id: "doc-ready",
        name: "requirements.md",
        type: "text/markdown",
        size: 8192,
        status: "ready",
        artifactId: "artifact-doc",
        docId: "doc-1",
      }],
    });

    render(<AttachmentStrip />);

    expect(screen.getByText("requirements.md")).toBeTruthy();
    expect(screen.queryByText(/KB|chunks|text ready|stored|ready/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "预览 requirements.md" }));
    expect(uploadMocks.openAttachmentPreview).toHaveBeenCalledWith({
      artifactId: "artifact-doc",
      name: "requirements.md",
      mediaType: "text/markdown",
      kind: "document",
    });
  });

  it("shows pasted-text size and lets a failed upload retry without losing the source", () => {
    const localFile = new File(["long text"], "pasted-7.txt", { type: "text/plain" });
    useAppStore.setState({
      attachments: [{
        id: "pasted-failed",
        name: "pasted-7.txt",
        type: "text/plain",
        size: localFile.size,
        status: "error",
        error: "Session disconnected",
        inputSource: "pasted_text",
        sourceCharCount: 20_001,
        localFile,
      }],
    });

    render(<AttachmentStrip />);

    expect(screen.getByText("20,001 字符")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重新上传 pasted-7.txt" }));
    expect(uploadMocks.retryComposerAttachment).toHaveBeenCalledWith("pasted-failed");

    fireEvent.click(screen.getByRole("button", { name: "移除 pasted-7.txt" }));
    expect(uploadMocks.cancelComposerUpload).toHaveBeenCalledWith("pasted-failed");
    expect(useAppStore.getState().attachments).toHaveLength(0);
  });

  it("W5FE2-14: hides dead retry button for unretryable image errors, avoids broken img when disconnected, localizes chars in en-US, and guards SideChat removal", () => {
    useAppStore.setState({
      isConnected: false,
      attachments: [
        {
          id: "offline-image-error",
          name: "offline.png",
          type: "image/png",
          size: 512,
          status: "error",
          artifactId: "art-1",
          conversationId: "conv-1",
          error: "Upload failed permanently",
        },
        {
          id: "pasted-en",
          name: "paste.txt",
          type: "text/plain",
          size: 100,
          status: "ready",
          inputSource: "pasted_text",
          sourceCharCount: 1234,
        },
      ],
    });
    const view = render(<LanguageProvider locale="en-US"><AttachmentStrip /></LanguageProvider>);
    expect(view.container.querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: /Retry|重试/ })).toBeNull();
    expect(screen.getByRole("status", { name: "offline.png Upload failed" })).toBeTruthy();
    expect(screen.getByText("1,234 chars")).toBeTruthy();
    view.unmount();

    // SideChat removal safely handles a concurrently cleared thread without throwing TypeError
    useAppStore.setState({
      sideChats: {
        "side-1": {
          id: "side-1",
          ownerConversationId: "conv-1",
          workingDirectory: "/repo",
          messages: [],
          draft: "",
          contextRefs: [],
          attachments: [{ id: "side-att", name: "a.txt", type: "text/plain", size: 10, status: "ready" }],
        } as never,
      },
    });
    render(<AttachmentStrip conversationId="side-1" />);
    useAppStore.setState({ sideChats: {} });
    expect(() => fireEvent.click(screen.getByRole("button", { name: "移除 a.txt" }))).not.toThrow();
  });

  it("W10ICO-12 & W10UX-07: renders monochrome Codex file/folder icons and expands pasted_text chip back into composer text field", async () => {
    const { buildPastedTextFile } = await import("./pasted-text");
    const longPastedText = "Alpha line\n".repeat(2500);
    const pastedFile = buildPastedTextFile(longPastedText);
    useAppStore.setState({
      attachments: [
        {
          id: "pasted-expand-1",
          name: pastedFile.name,
          type: "text/plain",
          size: pastedFile.size,
          status: "ready",
          inputSource: "pasted_text",
          sourceCharCount: longPastedText.length,
          localFile: pastedFile,
        },
        {
          id: "folder-chip-1",
          name: "docs",
          type: "inode/directory",
          size: 0,
          status: "ready",
          contextRef: { kind: "folder", name: "docs", path: "/workspace/docs" },
        },
      ],
    });

    const insertedTexts: string[] = [];
    const onInsert = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string }>).detail;
      if (detail?.text) insertedTexts.push(detail.text);
    };
    window.addEventListener("composer:insert-text", onInsert);
    try {
      const { container } = render(<AttachmentStrip />);
      // Monochrome Codex file icon & 20px Codex folder icon
      expect(container.querySelector('svg[data-source-icon="document-text-light-16"]')).toBeTruthy();
      expect(container.querySelector('svg[data-source-icon="folder-light-20"]')).toBeTruthy();

      // Click "在输入框中展开编辑" to restore pasted text inline and remove chip
      fireEvent.click(screen.getByRole("button", { name: `在输入框中展开编辑 ${pastedFile.name}` }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(insertedTexts).toEqual([longPastedText]);
      expect(useAppStore.getState().attachments.some((a) => a.id === "pasted-expand-1")).toBe(false);
    } finally {
      window.removeEventListener("composer:insert-text", onInsert);
    }
  });

  it("AUDIT261205-FE-025: discards async restored pasted-text expansion after conversation switch, removal, duplicate click, or consumer rejection", async () => {
    // Helper creating a restored File (not in WeakMap) whose text() resolves on demand
    const makeDeferredPastedFile = (name: string) => {
      let resolveText!: (value: string) => void;
      const promise = new Promise<string>((resolve) => { resolveText = resolve; });
      const file = new File(["placeholder"], name, { type: "text/plain" });
      Object.defineProperty(file, "text", { configurable: true, value: () => promise });
      return { file, resolveText };
    };

    const insertedEvents: Array<{ text?: string; ownerKey?: string; attachmentId?: string }> = [];
    let rejectNext = false;
    const onInsert = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; ownerKey?: string; attachmentId?: string; rejected?: boolean }>).detail;
      if (rejectNext) {
        detail.rejected = true;
        return;
      }
      insertedEvents.push({ text: detail?.text, ownerKey: detail?.ownerKey, attachmentId: detail?.attachmentId });
    };
    window.addEventListener("composer:insert-text", onInsert);
    try {
      // Scenario 1: Switch conversation A -> B while async text() is in flight
      const deferredSwitch = makeDeferredPastedFile("pasted-restored-a.txt");
      useAppStore.setState({
        conversationId: "conv-a",
        attachments: [{
          id: "att-switch",
          name: deferredSwitch.file.name,
          type: "text/plain",
          size: 4096,
          status: "ready",
          inputSource: "pasted_text",
          sourceCharCount: 25_000,
          localFile: deferredSwitch.file,
        }],
      });
      const view = render(<AttachmentStrip />);
      fireEvent.click(screen.getByRole("button", { name: `在输入框中展开编辑 ${deferredSwitch.file.name}` }));
      // Duplicate click while pending must be ignored
      fireEvent.click(screen.getByRole("button", { name: `在输入框中展开编辑 ${deferredSwitch.file.name}` }));

      act(() => useAppStore.setState({ conversationId: "conv-b", attachments: [] }));
      deferredSwitch.resolveText("STALE_CONV_A_TEXT");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(insertedEvents).toEqual([]);

      // Scenario 2: Remove attachment before async text() resolves
      const deferredRemove = makeDeferredPastedFile("pasted-remove.txt");
      act(() => useAppStore.setState({
        conversationId: "conv-b",
        attachments: [{
          id: "att-remove",
          name: deferredRemove.file.name,
          type: "text/plain",
          size: 4096,
          status: "ready",
          inputSource: "pasted_text",
          sourceCharCount: 25_000,
          localFile: deferredRemove.file,
        }],
      }));
      fireEvent.click(screen.getByRole("button", { name: `在输入框中展开编辑 ${deferredRemove.file.name}` }));
      fireEvent.click(screen.getByRole("button", { name: `移除 ${deferredRemove.file.name}` }));
      deferredRemove.resolveText("REMOVED_ATTACHMENT_TEXT");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(insertedEvents).toEqual([]);

      // Scenario 3: Consumer marks detail.rejected = true -> chip must NOT be removed
      const deferredReject = makeDeferredPastedFile("pasted-reject.txt");
      act(() => useAppStore.setState({
        conversationId: "conv-b",
        attachments: [{
          id: "att-reject",
          name: deferredReject.file.name,
          type: "text/plain",
          size: 4096,
          status: "ready",
          inputSource: "pasted_text",
          sourceCharCount: 25_000,
          localFile: deferredReject.file,
        }],
      }));
      rejectNext = true;
      fireEvent.click(screen.getByRole("button", { name: `在输入框中展开编辑 ${deferredReject.file.name}` }));
      deferredReject.resolveText("REJECTED_OWNER_TEXT");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(useAppStore.getState().attachments.some((a) => a.id === "att-reject")).toBe(true);

      // Scenario 4: Same owner positive control succeeds and removes chip once
      rejectNext = false;
      const deferredOk = makeDeferredPastedFile("pasted-ok.txt");
      act(() => useAppStore.setState({
        conversationId: "conv-b",
        attachments: [{
          id: "att-ok",
          name: deferredOk.file.name,
          type: "text/plain",
          size: 4096,
          status: "ready",
          inputSource: "pasted_text",
          sourceCharCount: 25_000,
          localFile: deferredOk.file,
        }],
      }));
      fireEvent.click(screen.getByRole("button", { name: `在输入框中展开编辑 ${deferredOk.file.name}` }));
      deferredOk.resolveText("VALID_CONV_B_TEXT");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(insertedEvents).toEqual([{
        text: "VALID_CONV_B_TEXT",
        ownerKey: "conversation:conv-b",
        attachmentId: "att-ok",
      }]);
      expect(useAppStore.getState().attachments.some((a) => a.id === "att-ok")).toBe(false);
      view.unmount();
    } finally {
      window.removeEventListener("composer:insert-text", onInsert);
    }
  });
});
