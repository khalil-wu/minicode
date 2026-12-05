/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
vi.mock("../chat/openAttachmentPreview", () => ({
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
    const { buildPastedTextFile } = await import("./pastedText");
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
});
