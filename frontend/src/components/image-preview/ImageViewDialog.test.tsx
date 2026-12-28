/* @vitest-environment jsdom */

import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageViewDialog, type ImageViewDialogProps } from "./ImageViewDialog";
import { downloadImageView } from "./image-view-dialog-download";
import { dispatchImagePreviewZoomCommand, imagePreviewIsOpen } from "../../lib/image-preview-zoom";
import type { DesktopWindowState } from "../../desktop/runtime";
import { useAppStore } from "../../stores";
import { ImagePreviewHeader } from "./ImagePreviewHeader";
import { ImagePreviewToolbar, TOOLBAR_POSITION_STORAGE_KEY } from "./ImagePreviewToolbar";
import { ImageEraseLayer, buildEraseMaskPngBlob } from "./ImageEraseLayer";
import { ImagePreviewWorkspace } from "./ImagePreviewWorkspace";
import { ImagePreviewOverlay } from "./ImagePreviewOverlay";
import { closeImagePreviewOverlay, openImagePreviewOverlay } from "./image-preview-state";
import {
  attachAnnotatedPngToComposer,
  captureImagePreviewOwner,
  downloadImageItem,
  submitImageCommentsToConversation,
} from "./image-preview-composer-bridge";
import { emptyConversationWorkbenchState } from "../../stores/ui-slice";
import { hasOtherActiveFocusTrap } from "../../hooks/useFocusTrap";

const {
  saveMock,
  pushToastMock,
  getWebSocketMock,
  fetchAttachmentOriginalMock,
  uploadAttachmentMock,
  sendChatMessageMock,
} = vi.hoisted(() => ({
  saveMock: vi.fn(),
  pushToastMock: vi.fn(),
  getWebSocketMock: vi.fn(),
  fetchAttachmentOriginalMock: vi.fn(),
  uploadAttachmentMock: vi.fn(),
  sendChatMessageMock: vi.fn(),
}));
vi.mock("../../lib/save-blob", () => ({ saveBlobFile: saveMock }));
vi.mock("../../overlays/ToastContainer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../overlays/ToastContainer")>()),
  pushToast: pushToastMock,
}));
vi.mock("../../hooks/useWebSocket", () => ({
  getWebSocket: getWebSocketMock,
}));
vi.mock("../../protocol/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../protocol/api")>()),
  fetchAttachmentOriginal: fetchAttachmentOriginalMock,
  uploadAttachment: uploadAttachmentMock,
}));
vi.mock("../../chat/send-chat-message", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat/send-chat-message")>()),
  sendChatMessage: sendChatMessageMock,
}));
vi.mock("../../i18n", () => ({
  useI18n: () => ({ locale: "en-US", t: (key: string) => ({
    "图片预览": "Image preview", "关闭图片预览": "Close image preview", "下载图片": "Download image",
    "上一张图片": "Previous image", "下一张图片": "Next image", "放大图片": "Zoom in image", "缩小图片": "Zoom out image",
  } as Record<string, string>)[key] }),
}));

const src = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'/%3E";
const props = (overrides: Partial<ImageViewDialogProps> = {}): ImageViewDialogProps => ({
  occurrenceKey: "first", src, alt: "original.svg", downloadFileName: "original.svg",
  onClose: vi.fn(), onImageError: vi.fn(), ...overrides,
});
const previewImage = () => screen.getByRole("dialog").querySelector("img") as HTMLImageElement;
const viewport = () => screen.getByTestId("image-preview-dismiss-area");
const loadImage = () => {
  const image = previewImage();
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: 4000 },
    naturalHeight: { configurable: true, value: 3000 },
  });
  fireEvent.load(image);
  return image;
};
function pointer(target: Element, type: string, pointerType: string, pointerId: number, clientX: number, clientY: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerType, pointerId, clientX, clientY });
  fireEvent(target, event);
  return event;
}

beforeEach(() => {
  saveMock.mockReset().mockResolvedValue(true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("mc-image-view-dialog-viewport")) return new DOMRect(0, 0, 800, 600);
    if (this instanceof HTMLImageElement) return new DOMRect(0, 0,
      parseFloat(this.style.width) || 800, parseFloat(this.style.height) || 600);
    return new DOMRect();
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("native classic image-view dialog", () => {
  it("keeps a fit below 25%, uses strict ramp steps, and resets the actual scroll position to fit", () => {
    const view = render(<ImageViewDialog {...props()} />);
    const image = loadImage();
    expect(image.style.width).toBe("800px");
    expect(screen.getByText("20%")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Zoom out image" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.wheel(viewport(), { ctrlKey: true, deltaY: -200 * Math.log(24.8 / 20) });
    expect(parseFloat(image.style.width)).toBeCloseTo(992, 5);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in image" }));
    expect(image.style.width).toBe("1000px");
    expect(screen.getByText("25%")).toBeTruthy();
    viewport().scrollLeft = 180;
    viewport().scrollTop = 240;
    expect(imagePreviewIsOpen()).toBe(true);
    act(() => dispatchImagePreviewZoomCommand({ type: "reset-zoom" }));
    expect(image.style.width).toBe("800px");
    expect(viewport().scrollLeft).toBe(0);
    expect(viewport().scrollTop).toBe(0);
    view.unmount();
    expect(imagePreviewIsOpen()).toBe(false);
  });

  it("uses Ctrl wheel with native line/page delta scaling and clamps to fit and the ramp maximum", () => {
    render(<ImageViewDialog {...props()} />);
    const image = loadImage();
    fireEvent.wheel(viewport(), { metaKey: true, deltaY: -100 });
    expect(image.style.width).toBe("800px");
    fireEvent.wheel(viewport(), { ctrlKey: true, deltaY: -1, deltaMode: 1 });
    expect(parseFloat(image.style.width)).toBeCloseTo(800 * Math.exp(16 / 200), 5);
    fireEvent.wheel(viewport(), { ctrlKey: true, deltaY: -1, deltaMode: 2 });
    expect(image.style.width).toBe("20000px");
    expect((screen.getByRole("button", { name: "Zoom in image" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.wheel(viewport(), { ctrlKey: true, deltaY: 10000 });
    expect(image.style.width).toBe("800px");
  });

  it("honors modified, IME and editable/menu arrow boundaries before calling the occurrence owner", () => {
    const previous = vi.fn(), next = vi.fn(), close = vi.fn();
    render(<ImageViewDialog {...props({ onPreviousImage: previous, onNextImage: next, onClose: close })} />);
    const dialog = screen.getByRole("dialog");
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
      fireEvent.keyDown(dialog, { key: "ArrowRight", [modifier]: true });
    }
    fireEvent.keyDown(dialog, { key: "ArrowRight", isComposing: true });
    const input = document.createElement("input");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    dialog.append(input, menu);
    fireEvent.keyDown(input, { key: "ArrowRight" });
    fireEvent.keyDown(menu, { key: "ArrowLeft" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    expect(previous).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(previous).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("records mouse points without mouse panning and uses touch pan, pinch and cancellation", () => {
    render(<ImageViewDialog {...props()} />);
    const image = loadImage();
    const area = viewport();
    area.scrollLeft = 150;
    area.scrollTop = 100;
    pointer(image, "pointerdown", "mouse", 1, 100, 100);
    pointer(area, "pointermove", "mouse", 1, 120, 80);
    expect(area.scrollLeft).toBe(150);
    expect(area.scrollTop).toBe(100);
    pointer(image, "pointerdown", "touch", 1, 100, 100);
    pointer(area, "pointermove", "touch", 1, 120, 80);
    expect(area.scrollLeft).toBe(130);
    expect(area.scrollTop).toBe(120);
    pointer(area, "pointerup", "touch", 1, 120, 80);
    pointer(image, "pointerdown", "touch", 1, 100, 100);
    pointer(image, "pointerdown", "touch", 2, 200, 100);
    pointer(area, "pointermove", "touch", 2, 300, 100);
    expect(image.style.width).toBe("1600px");
    pointer(area, "pointercancel", "touch", 2, 300, 100);
    pointer(area, "pointerup", "touch", 1, 100, 100);
    act(() => dispatchImagePreviewZoomCommand({ type: "reset-zoom" }));
    expect(image.style.width).toBe("800px");
  });

  it("keeps the classic controls view-only and uses download/close pointer and image dismissal semantics", () => {
    const close = vi.fn();
    render(<ImageViewDialog {...props({ onClose: close })} />);
    const image = loadImage();
    expect(screen.getAllByRole("button").map(button => button.getAttribute("aria-label")))
      .toEqual(["Download image", "Close image preview", "Zoom out image", "Zoom in image"]);
    expect(screen.getByRole("dialog").hasAttribute("data-theme")).toBe(false);
    expect(screen.getByRole("dialog").closest("#root")).toBeNull();
    expect(screen.getByRole("button", { name: "Download image" }).hasAttribute("title")).toBe(false);
    expect(pointer(screen.getByRole("button", { name: "Close image preview" }), "pointerdown", "mouse", 1, 5, 5).defaultPrevented).toBe(true);
    pointer(image, "pointerdown", "mouse", 1, 100, 100);
    expect(close).not.toHaveBeenCalled();
    pointer(viewport(), "pointerdown", "mouse", 1, 0, 0);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reads real Windows host zoom and overlay geometry, follows fullscreen state, and releases the window subscription", async () => {
    let right = 0;
    const overlay = Object.assign(new EventTarget(), {
      visible: true,
      getTitlebarAreaRect: () => new DOMRect(0, 0, window.innerWidth - right, 32),
    });
    const originalOverlay = Object.getOwnPropertyDescriptor(navigator, "windowControlsOverlay");
    Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay });
    const listeners = new Set<(state: DesktopWindowState) => void>();
    const unsubscribe = vi.fn();
    vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: {
      platformInfo: { isDesktop: true, platform: "win32", arch: "x64" },
      windowControls: {
        getState: async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: .8 }),
        onStateChanged: (listener: (state: DesktopWindowState) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); unsubscribe(); };
        },
      },
    } });
    try {
      const view = render(<ImageViewDialog {...props()} />);
      const dialog = screen.getByRole("dialog");
      const frame = dialog.querySelector(".mc-image-view-dialog-frame")!;
      expect(dialog.getAttribute("data-windows-electron")).toBe("true");
      await waitFor(() => expect(dialog.style.getPropertyValue("--codex-window-zoom")).toBe("0.8"));
      expect(frame.hasAttribute("data-right-window-controls")).toBe(false);
      act(() => { right = 110; overlay.dispatchEvent(new Event("geometrychange")); });
      expect(frame.getAttribute("data-right-window-controls")).toBe("true");
      act(() => { overlay.visible = false; window.dispatchEvent(new Event("resize")); });
      expect(frame.hasAttribute("data-right-window-controls")).toBe(false);
      act(() => { overlay.visible = true; overlay.dispatchEvent(new Event("geometrychange")); });
      expect(frame.getAttribute("data-right-window-controls")).toBe("true");
      act(() => { for (const listener of listeners) listener({ isMaximized: false, isFocused: true, isFullScreen: true, zoomFactor: 1.1 }); });
      expect(frame.hasAttribute("data-right-window-controls")).toBe(false);
      expect(dialog.style.getPropertyValue("--codex-window-zoom")).toBe("1.1");
      view.unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(0);
    } finally {
      if (originalOverlay) Object.defineProperty(navigator, "windowControlsOverlay", originalOverlay);
      else delete (navigator as Navigator & { windowControlsOverlay?: unknown }).windowControlsOverlay;
    }
  });

  it("resets viewport scroll offsets on Previous/Next/arrow navigation and on occurrenceKey or src changes", () => {
    const next = vi.fn();
    const previous = vi.fn();
    const secondSrc = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='200'/%3E";
    const view = render(<ImageViewDialog {...props({ onPreviousImage: previous, onNextImage: next })} />);
    loadImage();
    const area = viewport();

    area.scrollLeft = 140;
    area.scrollTop = 210;
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(next).toHaveBeenCalledTimes(1);
    expect(area.scrollLeft).toBe(0);
    expect(area.scrollTop).toBe(0);

    area.scrollLeft = 95;
    area.scrollTop = 165;
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    expect(previous).toHaveBeenCalledTimes(1);
    expect(area.scrollLeft).toBe(0);
    expect(area.scrollTop).toBe(0);

    area.scrollLeft = 110;
    area.scrollTop = 190;
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
    expect(next).toHaveBeenCalledTimes(2);
    expect(area.scrollLeft).toBe(0);
    expect(area.scrollTop).toBe(0);

    area.scrollLeft = 75;
    area.scrollTop = 125;
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowLeft" });
    expect(previous).toHaveBeenCalledTimes(2);
    expect(area.scrollLeft).toBe(0);
    expect(area.scrollTop).toBe(0);

    // External occurrenceKey change with the same src resets scroll.
    area.scrollLeft = 180;
    area.scrollTop = 240;
    view.rerender(<ImageViewDialog {...props({ occurrenceKey: "second", onPreviousImage: previous, onNextImage: next })} />);
    expect(area.scrollLeft).toBe(0);
    expect(area.scrollTop).toBe(0);

    // External src change with the same occurrenceKey resets scroll.
    area.scrollLeft = 220;
    area.scrollTop = 130;
    view.rerender(<ImageViewDialog {...props({ occurrenceKey: "second", src: secondSrc, onPreviousImage: previous, onNextImage: next })} />);
    expect(area.scrollLeft).toBe(0);
    expect(area.scrollTop).toBe(0);
  });
});

describe("image-view download result", () => {
  it.each([true, false])("returns the real Save as result %s and preserves the original Blob", async saved => {
    const blob = new Blob(["original image bytes"], { type: "image/png" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => blob })));
    saveMock.mockResolvedValue(saved);
    expect(await downloadImageView("https://local.test/image", "original.svg")).toBe(saved);
    expect(saveMock).toHaveBeenCalledWith(blob, "original.png");
  });

  it("keeps an unavailable response unsuccessful without starting a Save as operation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
    expect(await downloadImageView("https://local.test/image", "original.png")).toBe(false);
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("retains a download exception in the actual warning and returns failure", async () => {
    const error = new Error("download transport failed");
    vi.stubGlobal("fetch", vi.fn(async () => { throw error; }));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await downloadImageView("https://local.test/image", "original.png")).toBe(false);
    expect(warning).toHaveBeenCalledWith("Failed to download image", error);
    expect(saveMock).not.toHaveBeenCalled();
  });
});

describe("image preview batch 55 reliability fixes", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    pushToastMock.mockReset();
    getWebSocketMock.mockReset().mockReturnValue({ sessionId: "sess-1" });
    fetchAttachmentOriginalMock.mockReset();
    uploadAttachmentMock.mockReset();
    sendChatMessageMock.mockReset();
    window.localStorage.removeItem(TOOLBAR_POSITION_STORAGE_KEY);
    useAppStore.setState({
      isConnected: true,
      conversationId: "conv-img",
      workingDirectory: "/repo/img",
      conversations: [{ id: "conv-img", title: "Image owner", updatedAt: "", workspaceRoot: "/repo/img" }],
      draft: "",
    });
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("refreshes expired comment source images and prevents empty-attachment send + preserves comments on failure", async () => {
    const expiredItem = {
      id: "att-1",
      attachmentId: "att-1",
      artifactId: "art-1",
      source: "attachment" as const,
      conversationId: "conv-img",
      alt: "shot.png",
      downloadFilename: "shot.png",
      mediaType: "image/png",
      src: "http://api.test/api/attachments/raw?artifact_id=art-1&session_id=sess-1&conversation_id=conv-img&sig=expired",
    };
    const comments = [{ id: "c1", x: 0.25, y: 0.5, text: "Check alignment" }];
    const refreshedBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });

    // 1. Expired signed src returns 401 -> refreshes via fetchAttachmentOriginal and sends with image attachment.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("expired", { status: 401 })));
    fetchAttachmentOriginalMock.mockResolvedValueOnce(refreshedBlob);
    uploadAttachmentMock.mockResolvedValueOnce({ attachment: { artifact_id: "art-refreshed", mime_type: "image/png" } });
    sendChatMessageMock.mockResolvedValueOnce(true);

    const refreshedResult = await submitImageCommentsToConversation(expiredItem, comments);
    expect(refreshedResult).toEqual({ ok: true, sentImmediately: true });
    expect(fetchAttachmentOriginalMock).toHaveBeenCalledWith("sess-1", "conv-img", "art-1");
    expect(uploadAttachmentMock).toHaveBeenCalledTimes(1);
    expect(sendChatMessageMock).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conv-img",
      attachments: [{ artifact_id: "art-refreshed", mime_type: "image/png" }],
      attachmentRefs: [expect.objectContaining({ artifactId: "art-refreshed", kind: "image" })],
    }));

    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-comment-layer")) return new DOMRect(0, 0, 1000, 600);
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 1000, 600);
      return new DOMRect(0, 0, 1000, 600);
    });

    // 2. When refresh also fails, must NOT send text-only message and workspace must retain comment state.
    sendChatMessageMock.mockClear();
    uploadAttachmentMock.mockClear();
    fetchAttachmentOriginalMock.mockRejectedValueOnce(new Error("401 expired"));
    const onClose = vi.fn();

    render(<ImagePreviewWorkspace item={expiredItem} presentation="overlay" onClose={onClose} />);
    const img = screen.getByAltText("shot.png") as HTMLImageElement;
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1000 }, naturalHeight: { configurable: true, value: 600 } });
    fireEvent.load(img);
    fireEvent.click(await screen.findByRole("button", { name: /Add comment|添加评论/ }));
    const overlaySurface = await waitFor(() => {
      const node = document.querySelector(".mc-image-comment-layer");
      expect(node).toBeTruthy();
      return node as HTMLDivElement;
    });
    fireEvent.click(overlaySurface, { clientX: 200, clientY: 120 });
    const textarea = await screen.findByPlaceholderText(/Add a comment|添加评论/);
    fireEvent.change(textarea, { target: { value: "AUDIT_COMMENT_EXPIRED" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$|^添加$/ }));
    const sendBtn = await screen.findByRole("button", { name: /^Send$|^发送$/ });
    await act(async () => {
      fireEvent.click(sendBtn);
    });

    expect(sendChatMessageMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Comment 1: AUDIT_COMMENT_EXPIRED|评论 1: AUDIT_COMMENT_EXPIRED/ })).toBeTruthy();
    expect(pushToastMock).toHaveBeenCalledWith("无法获取原图，评论未发送，请重试。", "error", 3600);

    // 3. Retry in the same open workspace once the original image refresh succeeds.
    fetchAttachmentOriginalMock.mockResolvedValueOnce(refreshedBlob);
    uploadAttachmentMock.mockResolvedValueOnce({ attachment: { artifact_id: "art-retry", mime_type: "image/png" } });
    sendChatMessageMock.mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.click(sendBtn);
    });
    expect(sendChatMessageMock).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conv-img",
      displayContent: expect.stringContaining("AUDIT_COMMENT_EXPIRED"),
      attachments: [{ artifact_id: "art-retry", mime_type: "image/png" }],
    }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports 2D vertical and horizontal drag/keyboard movement, clamps on resize, and persists position", () => {
    const primaryPointer = (target: Element, type: string, pointerId: number, clientX: number, clientY: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { isPrimary: true, button: 0, pointerType: "mouse", pointerId, clientX, clientY });
      fireEvent(target, event);
    };
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    let boundaryRect = new DOMRect(0, 0, 1000, 700);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.boundary === "1") return boundaryRect;
      if (this.classList.contains("mc-image-preview-toolbar-stage")) return new DOMRect(12, 14, 976, 672);
      if (this.classList.contains("mc-image-preview-toolbar-pill")) return new DOMRect(300, 644, 400, 42);
      return new DOMRect(0, 0, 100, 40);
    });

    function ToolbarHarness() {
      const boundaryRef = React.useRef<HTMLDivElement | null>(null);
      return (
        <div ref={boundaryRef} data-boundary="1">
          <ImagePreviewToolbar
            mode="view"
            capabilities={{
              localMarkup: true,
              localComment: true,
              localEraseMask: true,
              serverRemoveBackground: false,
              serverResize: false,
              serverEraseInpaint: false,
            }}
            dragBoundaryRef={boundaryRef}
            onStartMarkup={() => {}}
            onStartComment={() => {}}
            onSubmitComments={() => {}}
            onCancelComment={() => {}}
            onStartErase={() => {}}
            onSelectRemoveBackground={() => {}}
            onSelectResizeRatio={() => {}}
          />
        </div>
      );
    }

    const firstMount = render(<ToolbarHarness />);
    const grip = screen.getByRole("button", { name: "Move toolbar" });
    const pill = screen.getByRole("toolbar") as HTMLDivElement;

    primaryPointer(grip, "pointerdown", 1, 500, 660);
    primaryPointer(grip, "pointermove", 1, 440, 540);
    primaryPointer(grip, "pointerup", 1, 440, 540);

    expect(pill.style.transform).toBe("translate(-60px, -120px)");
    const saved = JSON.parse(window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY)!);
    expect(saved.y).toBeLessThan(1);

    fireEvent.keyDown(grip, { key: "ArrowUp", shiftKey: true });
    expect(pill.style.transform).toBe("translate(-60px, -130px)");
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    expect(pill.style.transform).toBe("translate(-60px, -120px)");

    firstMount.unmount();

    // Cold restore picks up saved vertical offset and clamps when boundary shrinks.
    boundaryRect = new DOMRect(0, 0, 1000, 200);
    render(<ToolbarHarness />);
    const restoredPill = screen.getByRole("toolbar") as HTMLDivElement;
    expect(restoredPill.style.transform).not.toBe("translate(0px, 0px)");

    fireEvent.keyDown(screen.getByRole("button", { name: "Move toolbar" }), { key: "Home" });
    expect(restoredPill.style.transform).toBe("translate(0px, 0px)");
    expect(window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY)).toBeNull();
  });

  it("distinguishes saved, cancelled, and failed downloads across header anchor and actions", async () => {
    const item = {
      id: "dl-1",
      artifactId: "art-dl",
      conversationId: "conv-img",
      alt: "photo.png",
      title: "photo.png",
      src: "http://api.test/api/attachments/raw?artifact_id=art-dl",
      mediaType: "image/png",
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blob = new Blob(["bytes"], { type: "image/png" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(blob, { status: 200, headers: { "content-type": "image/png" } })));

    // 1. User cancellation returns cancelled without error toast.
    saveMock.mockResolvedValueOnce(false);
    expect(await downloadImageItem(item)).toBe("cancelled");
    expect(pushToastMock).not.toHaveBeenCalled();

    // 2. Write failure via header anchor prevents default navigation, surfaces error toast, and retains retry ability.
    saveMock.mockRejectedValueOnce(new Error("EISDIR: illegal operation on a directory"));
    render(
      <ImagePreviewHeader
        item={item}
        presentation="overlay"
        zoomPercent={100}
        isFitZoom
        naturalSize={{ width: 100, height: 100 }}
        onSelectZoomPercent={() => {}}
        onSelectZoomToFit={() => {}}
      />,
    );
    const link = screen.getByRole("link", { name: "Download image" });
    fireEvent.click(link);
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("无法下载图片", "error", 3200));
    expect(warnSpy).toHaveBeenCalled();

    // 3. Subsequent valid save target succeeds without new error toasts.
    pushToastMock.mockClear();
    saveMock.mockResolvedValueOnce(true);
    expect(await downloadImageItem(item)).toBe("saved");
    expect(pushToastMock).not.toHaveBeenCalled();
  });

  it("exports B&W erase masks directly to Blob without fetch(data:) CSP violations and handles cancel vs error", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("CSP connect-src blocks fetch(data:)");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 1000, 600));
    const toBlobSpy = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
    });
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgo=");

    const helperBlob = await buildEraseMaskPngBlob(
      { width: 1000, height: 600 },
      [{ size: 95, points: [{ x: 10, y: 10 }, { x: 40, y: 40 }] }],
    );
    expect(helperBlob).toBeInstanceOf(Blob);
    expect(helperBlob?.type).toBe("image/png");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Verify pure-memory dataURL fallback when toBlob yields null.
    toBlobSpy.mockImplementationOnce((callback) => callback(null));
    const fallbackBlob = await buildEraseMaskPngBlob(
      { width: 1000, height: 600 },
      [{ size: 95, points: [{ x: 10, y: 10 }] }],
    );
    expect(fallbackBlob).toBeInstanceOf(Blob);
    expect(fallbackBlob?.type).toBe("image/png");
    expect(fetchSpy).not.toHaveBeenCalled();

    const portalHost = document.createElement("div");
    document.body.appendChild(portalHost);
    try {
      render(
        <ImageEraseLayer
          item={{ id: "erase-1", alt: "erase.png", src: "https://example.test/erase.png", downloadFilename: "erase.png" }}
          naturalSize={{ width: 1000, height: 600 }}
          capabilities={{
            localMarkup: true,
            localComment: true,
            localEraseMask: true,
            serverRemoveBackground: false,
            serverResize: false,
            serverEraseInpaint: false,
          }}
          toolbarPortalTarget={portalHost}
          onCancel={() => {}}
        />,
      );
      const canvas = screen.getByLabelText("Erase mask canvas");
      const canvasPointer = (type: string, clientX: number, clientY: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(event, { isPrimary: true, button: 0, pointerType: "mouse", pointerId: 1, clientX, clientY });
        fireEvent(canvas, event);
      };
      canvasPointer("pointerdown", 20, 20);
      canvasPointer("pointermove", 50, 50);
      canvasPointer("pointerup", 50, 50);

      const exportBtn = screen.getByRole("button", { name: "Export mask" });
      saveMock.mockResolvedValueOnce(false);
      fireEvent.click(exportBtn);
      await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(pushToastMock).not.toHaveBeenCalled();

      saveMock.mockRejectedValueOnce(new Error("EACCES"));
      fireEvent.click(exportBtn);
      await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("Failed to export erase mask. Please try again.", "error", 3200));
      expect(warnSpy).toHaveBeenCalled();

      saveMock.mockResolvedValueOnce(true);
      fireEvent.click(exportBtn);
      await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("Exported black-and-white erase mask PNG.", "success", 2400));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      portalHost.remove();
    }
  });
});

describe("image preview batch 83 reliability fixes", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    act(() => {
      closeImagePreviewOverlay({ restoreFocus: false });
    });
    pushToastMock.mockReset();
    getWebSocketMock.mockReset().mockReturnValue({ sessionId: "sess-1" });
    fetchAttachmentOriginalMock.mockReset();
    uploadAttachmentMock.mockReset();
    sendChatMessageMock.mockReset();
    window.localStorage.removeItem(TOOLBAR_POSITION_STORAGE_KEY);
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("mc-image-preview-toolbar-stage")) return new DOMRect(0, 0, 1000, 600);
      if (this.classList.contains("mc-image-preview-toolbar-pill")) return new DOMRect(300, 540, 400, 42);
      return new DOMRect(0, 0, 1000, 600);
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-preview-toolbar-stage")) return new DOMRect(0, 0, 1000, 600);
      if (this.classList.contains("mc-image-preview-toolbar-pill")) return new DOMRect(300, 540, 400, 42);
      return new DOMRect(0, 0, 1000, 600);
    });
    useAppStore.setState({
      isConnected: true,
      composerDraftsReady: true,
      conversationId: "conv-A",
      activeConversationDraftId: null,
      workingDirectory: "/repo/a",
      conversations: [
        { id: "conv-A", title: "Conversation A", updatedAt: "", workspaceRoot: "/repo/a" },
        { id: "conv-B", title: "Conversation B", updatedAt: "", workspaceRoot: "/repo/b" },
      ],
      conversationWorkbenchStates: {},
      workspaceComposerDrafts: {},
      sideChats: {},
      draft: "A initial draft",
      attachments: [],
    });
  });

  afterEach(() => {
    act(() => {
      closeImagePreviewOverlay({ restoreFocus: false });
    });
    globalThis.ResizeObserver = originalResizeObserver;
  });

  const dispatchPointer = (
    target: Element,
    type: string,
    pointerId: number,
    clientX: number,
    clientY: number,
  ) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, {
      isPrimary: true,
      button: 0,
      pointerType: "mouse",
      pointerId,
      clientX,
      clientY,
    });
    fireEvent(target, event);
    return event;
  };

  const dispatchKey = (
    target: EventTarget,
    key: string,
    opts: { keyCode?: number; isComposing?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {},
  ) => {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      metaKey: Boolean(opts.metaKey),
      ctrlKey: Boolean(opts.ctrlKey),
      isComposing: Boolean(opts.isComposing),
    });
    if (opts.keyCode !== undefined) {
      Object.defineProperty(event, "keyCode", { configurable: true, value: opts.keyCode });
      Object.defineProperty(event, "which", { configurable: true, value: opts.keyCode });
    }
    if (opts.isComposing !== undefined) {
      Object.defineProperty(event, "isComposing", { configurable: true, value: opts.isComposing });
    }
    fireEvent(target, event);
    return event;
  };

  const markOverlayImageLoaded = (altText: string) => {
    const img = screen.getByAltText(altText) as HTMLImageElement;
    Object.defineProperties(img, {
      complete: { configurable: true, value: true },
      naturalWidth: { configurable: true, value: 1000 },
      naturalHeight: { configurable: true, value: 600 },
    });
    fireEvent.load(img);
    return img;
  };

  it("FE-IMAGE-COMMENT-IME-KEYS: protects IME composition Enter/Escape on new and edit comment inputs", async () => {
    const item = {
      id: "img-ime-comment",
      conversationId: "conv-A",
      alt: "ime.png",
      src: "data:image/png;base64,iVBORw0KGgo=",
    };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "gallery-1", items: [item] });
    });

    const findCommentLayer = () =>
      waitFor(() => {
        const node = document.querySelector(".mc-image-comment-layer") as HTMLDivElement | null;
        expect(node).toBeTruthy();
        return node as HTMLDivElement;
      });

    const addCommentBtn = await screen.findByRole("button", { name: "Add comment" });
    fireEvent.click(addCommentBtn);
    const layer = await findCommentLayer();
    expect(layer).toBeTruthy();

    // 1. New comment IME Enter (keyCode 229, isComposing=false) and IME Escape must preserve input/candidate/selection/focus.
    fireEvent.click(layer, { clientX: 250, clientY: 180 });
    const newInput = (await screen.findByPlaceholderText("Add a comment...")) as HTMLInputElement;
    fireEvent.compositionStart(newInput);
    fireEvent.change(newInput, { target: { value: "zhongwen" } });
    newInput.setSelectionRange(2, 5);
    newInput.focus();

    dispatchKey(newInput, "Enter", { keyCode: 229, isComposing: false });
    expect(screen.getByPlaceholderText("Add a comment...")).toBe(newInput);
    expect(newInput.value).toBe("zhongwen");
    expect([newInput.selectionStart, newInput.selectionEnd]).toEqual([2, 5]);
    expect(document.activeElement).toBe(newInput);
    expect(screen.queryByRole("button", { name: /Comment 1:/ })).toBeNull();

    dispatchKey(newInput, "Escape", { isComposing: true });
    expect(screen.getByPlaceholderText("Add a comment...")).toBe(newInput);
    expect(newInput.value).toBe("zhongwen");
    expect(document.activeElement).toBe(newInput);
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    dispatchKey(newInput, "Escape", { keyCode: 229, isComposing: false });
    expect(screen.getByPlaceholderText("Add a comment...")).toBe(newInput);
    expect(newInput.value).toBe("zhongwen");
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // 2. End composition -> ordinary Enter commits comment.
    fireEvent.compositionEnd(newInput);
    dispatchKey(newInput, "Enter");
    const pin1 = await screen.findByRole("button", { name: "Comment 1: zhongwen" });
    expect(pin1).toBeTruthy();

    // 3. Edit existing comment with IME Enter(229) & Escape(isComposing/229) preserves candidate/selection/original.
    fireEvent.click(pin1);
    const editInput = (await screen.findByPlaceholderText("Add a comment...")) as HTMLInputElement;
    fireEvent.compositionStart(editInput);
    fireEvent.change(editInput, { target: { value: "xiugaihou" } });
    editInput.setSelectionRange(1, 4);
    editInput.focus();

    dispatchKey(editInput, "Enter", { keyCode: 229, isComposing: false });
    expect(screen.getByPlaceholderText("Add a comment...")).toBe(editInput);
    expect(editInput.value).toBe("xiugaihou");
    expect([editInput.selectionStart, editInput.selectionEnd]).toEqual([1, 4]);
    expect(document.activeElement).toBe(editInput);

    dispatchKey(editInput, "Escape", { isComposing: true });
    dispatchKey(editInput, "Escape", { keyCode: 229, isComposing: false });
    expect(screen.getByPlaceholderText("Add a comment...")).toBe(editInput);
    expect(editInput.value).toBe("xiugaihou");
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // 4. Ordinary Escape on edit cancels edit cleanly without deleting original comment or closing overlay.
    fireEvent.compositionEnd(editInput);
    dispatchKey(editInput, "Escape");
    expect(screen.queryByPlaceholderText("Add a comment...")).toBeNull();
    expect(screen.getByRole("button", { name: "Comment 1: zhongwen" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();
  });

  it("FE-IMAGE-PREVIEW-STALE-COMMENT-CLOSE: late A comment settle never closes or clears same-gallery second image or B preview", async () => {
    let resolveFetchA1!: (response: Response) => void;
    let resolveFetchA2!: (response: Response) => void;
    const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (String(url).includes("img-a1")) {
          return new Promise<Response>((resolve) => {
            resolveFetchA1 = resolve;
          });
        }
        if (String(url).includes("img-a2-cross")) {
          return new Promise<Response>((resolve) => {
            resolveFetchA2 = resolve;
          });
        }
        return Promise.resolve(new Response(pngBlob, { status: 200, headers: { "content-type": "image/png" } }));
      }),
    );

    const itemA1 = { id: "img-a1", conversationId: "conv-A", alt: "a1.png", src: "http://img.test/img-a1.png" };
    const itemA2 = { id: "img-a2", conversationId: "conv-A", alt: "a2.png", src: "http://img.test/img-a2.png" };
    render(<ImagePreviewOverlay />);

    // Scenario 1: Same gallery ownerId -> close A1 while pending -> open second image (A2) and add unsent comment.
    act(() => {
      openImagePreviewOverlay({ ownerId: "same-gallery", items: [itemA1, itemA2], initialIndex: 0 });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
    const layer1 = await waitFor(() => document.querySelector(".mc-image-comment-layer") as HTMLDivElement);
    fireEvent.click(layer1, { clientX: 200, clientY: 150 });
    fireEvent.change(await screen.findByPlaceholderText("Add a comment..."), { target: { value: "A1 comment" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull();

    act(() => {
      openImagePreviewOverlay({ ownerId: "same-gallery", items: [itemA1, itemA2], initialIndex: 1 });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
    const layer2 = await waitFor(() => document.querySelector(".mc-image-comment-layer") as HTMLDivElement);
    fireEvent.click(layer2, { clientX: 300, clientY: 200 });
    fireEvent.change(await screen.findByPlaceholderText("Add a comment..."), { target: { value: "A2 unsent" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("button", { name: "Comment 1: A2 unsent" })).toBeTruthy();

    await act(async () => {
      resolveFetchA1(new Response(pngBlob, { status: 200, headers: { "content-type": "image/png" } }));
      await Promise.resolve();
    });

    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment 1: A2 unsent" })).toBeTruthy();
    expect(sendChatMessageMock).not.toHaveBeenCalled();

    // Scenario 2: Cross conversation A -> B late completion keeps B preview and B comments intact.
    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    const itemA = { id: "img-a2-cross", conversationId: "conv-A", alt: "a.png", src: "http://img.test/img-a2-cross.png" };
    const itemB = { id: "img-b", conversationId: "conv-B", alt: "b.png", src: "http://img.test/img-b.png" };
    act(() => {
      openImagePreviewOverlay({ ownerId: "owner-a", items: [itemA] });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
    const layerA = await waitFor(() => document.querySelector(".mc-image-comment-layer") as HTMLDivElement);
    fireEvent.click(layerA, { clientX: 150, clientY: 150 });
    fireEvent.change(await screen.findByPlaceholderText("Add a comment..."), { target: { value: "Old A comment" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "conv-B", workingDirectory: "/repo/b", draft: "B draft", attachments: [] });

    act(() => {
      openImagePreviewOverlay({ ownerId: "owner-b", items: [itemB] });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
    const layerB = await waitFor(() => document.querySelector(".mc-image-comment-layer") as HTMLDivElement);
    fireEvent.click(layerB, { clientX: 400, clientY: 250 });
    fireEvent.change(await screen.findByPlaceholderText("Add a comment..."), { target: { value: "B fresh comment" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await act(async () => {
      resolveFetchA2(new Response("not found", { status: 404 }));
      await Promise.resolve();
    });

    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment 1: B fresh comment" })).toBeTruthy();
    expect(pushToastMock).not.toHaveBeenCalled();

    // Scenario 3: Normal active send on B closes preview once.
    uploadAttachmentMock.mockResolvedValueOnce({ attachment: { artifact_id: "art-b", mime_type: "image/png" } });
    sendChatMessageMock.mockResolvedValueOnce(true);
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull());
    expect(sendChatMessageMock).toHaveBeenCalledTimes(1);
  });

  it("FE-IMAGE-COMMENT-FALLBACK-OWNER: cancels cleanly on preview Close and isolates uncancelled fallback to original A owner", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const pngBlob = new Blob([pngBytes], { type: "image/png" });
    let resolveSlowFetch!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => {
        resolveSlowFetch = resolve;
      })),
    );
    getWebSocketMock.mockReturnValue(null);
    useAppStore.setState({ isConnected: false, conversationId: "conv-A", draft: "A original draft", attachments: [] });

    const itemA = {
      id: "fallback-a",
      conversationId: "conv-A",
      workspaceRoot: "/repo/a",
      alt: "a-source.png",
      downloadFilename: "a-source.png",
      src: "http://img.test/fallback-a.png",
    };

    // 1. Offline comment submit aborted when preview Close is clicked before original image arrives -> B and A stay untouched.
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "fallback-overlay", items: [itemA] });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
    const layer = await waitFor(() => document.querySelector(".mc-image-comment-layer") as HTMLDivElement);
    fireEvent.click(layer, { clientX: 250, clientY: 200 });
    fireEvent.change(await screen.findByPlaceholderText("Add a comment..."), { target: { value: "Offline closed A" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ isConnected: true, conversationId: "conv-B", workingDirectory: "/repo/b", draft: "B clean draft", attachments: [] });
    getWebSocketMock.mockReturnValue({ sessionId: "sess-reconnected" });

    await act(async () => {
      resolveSlowFetch(new Response(pngBlob, { status: 200, headers: { "content-type": "image/png" } }));
      await Promise.resolve();
    });

    expect(uploadAttachmentMock).not.toHaveBeenCalled();
    expect(pushToastMock).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-B", draft: "B clean draft", attachments: [] });
    expect(useAppStore.getState().conversationWorkbenchStates["conv-A"]).toMatchObject({
      draft: "A original draft",
      attachments: [],
    });

    // 2. Uncancelled offline fallback captured while on A, then reconnected & switched to B -> routes A draft + A image to conv-A only.
    let resolveSlowFetch2!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => {
        resolveSlowFetch2 = resolve;
      })),
    );
    useAppStore.setState({
      isConnected: false,
      conversationId: "conv-A",
      workingDirectory: "/repo/a",
      draft: "A existing draft",
      attachments: [],
      conversationWorkbenchStates: {},
    });
    getWebSocketMock.mockReturnValue(null);

    const pendingFallback = submitImageCommentsToConversation(itemA, [
      { id: "c-off-1", x: 0.25, y: 0.5, text: "Check A layout" },
    ]);

    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({
      isConnected: true,
      conversationId: "conv-B",
      workingDirectory: "/repo/b",
      draft: "B stays untouched",
      attachments: [],
    });
    getWebSocketMock.mockReturnValue({ sessionId: "sess-reconnected" });
    uploadAttachmentMock.mockResolvedValueOnce({
      conversation_id: "conv-A",
      artifact_id: "art-fallback-a",
      doc_id: "doc-fallback-a",
      file_name: "a-source.png",
      attachment: { artifact_id: "art-fallback-a", kind: "image", mime_type: "image/png" },
    });

    resolveSlowFetch2(new Response(pngBlob, { status: 200, headers: { "content-type": "image/png" } }));
    const outcome = await pendingFallback;
    expect(outcome).toEqual({ ok: true, sentImmediately: false });
    await waitFor(() => expect(uploadAttachmentMock).toHaveBeenCalledTimes(1));
    expect(uploadAttachmentMock).toHaveBeenCalledWith(
      "sess-reconnected",
      "conv-A",
      expect.objectContaining({ name: "a-source.png" }),
      expect.objectContaining({ workspaceRoot: "/repo/a" }),
    );
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "conv-B",
      draft: "B stays untouched",
      attachments: [],
    });
    expect(useAppStore.getState().conversationWorkbenchStates["conv-A"].draft).toContain("A existing draft");
    expect(useAppStore.getState().conversationWorkbenchStates["conv-A"].draft).toContain("Check A layout");
    await waitFor(() =>
      expect(useAppStore.getState().conversationWorkbenchStates["conv-A"].attachments[0]?.status).toBe("ready"),
    );
  });

  it("FE-IMAGE-MARKUP-IME-KEYS, FE-IMAGE-MARKUP-MULTILINE-TEXT & FE-IMAGE-MARKUP-ESCAPE-DISCARDS-TEXT", async () => {
    const strokeCalls: Array<{ text: string; x: number; y: number }> = [];
    const fillCalls: Array<{ text: string; x: number; y: number }> = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      strokeText: vi.fn((text: string, x: number, y: number) => {
        strokeCalls.push({ text, x, y });
      }),
      fillText: vi.fn((text: string, x: number, y: number) => {
        fillCalls.push({ text, x, y });
      }),
      font: "",
      textBaseline: "top",
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
    });

    const item = { id: "mk-text", conversationId: "conv-A", workspaceRoot: "/repo/a", alt: "text.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "mk-text-owner", items: [item] });
    });
    markOverlayImageLoaded("text.png");

    fireEvent.click(await screen.findByRole("button", { name: "Annotate" }));
    const svg = (await screen.findByRole("application", { name: "Markup canvas" })) as unknown as SVGSVGElement;
    fireEvent.click(await screen.findByRole("button", { name: "Text" }));

    // 1. IME composition protects Enter (229) and Escape (isComposing / 229).
    dispatchPointer(svg, "pointerdown", 1, 200, 300);
    const textarea = (await screen.findByPlaceholderText("Enter text...")) as HTMLTextAreaElement;
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(textarea.getAttribute("aria-multiline")).toBe("true");
    expect(textarea.getAttribute("wrap")).toBe("soft");

    fireEvent.compositionStart(textarea);
    fireEvent.change(textarea, { target: { value: "houxuan" } });
    textarea.setSelectionRange(1, 4);
    textarea.focus();

    dispatchKey(textarea, "Enter", { keyCode: 229, isComposing: false });
    expect(screen.getByPlaceholderText("Enter text...")).toBe(textarea);
    expect(document.querySelectorAll(".mc-image-markup-text-node")).toHaveLength(0);
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 4]);

    dispatchKey(textarea, "Escape", { isComposing: true });
    dispatchKey(textarea, "Escape", { keyCode: 229, isComposing: false });
    expect(screen.getByPlaceholderText("Enter text...")).toBe(textarea);
    expect(textarea.value).toBe("houxuan");
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();
    fireEvent.compositionEnd(textarea);

    // 2. Ordinary non-composing Escape discards text draft and focuses canvas without exporting/closing (W4FE1-06).
    fireEvent.change(textarea, { target: { value: "Ordinary Escape text" } });
    dispatchKey(textarea, "Escape");
    expect(screen.queryByPlaceholderText("Enter text...")).toBeNull();
    expect(document.querySelectorAll(".mc-image-markup-text-node")).toHaveLength(0);
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(svg);
    expect(uploadAttachmentMock).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // 3. Multiline LF & CRLF support: ordinary Enter keeps editing, Cmd/Ctrl+Enter commits, Done draws lines separately.
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    dispatchPointer(svg, "pointerdown", 2, 100, 300);
    const multiTextarea = (await screen.findByPlaceholderText("Enter text...")) as HTMLTextAreaElement;
    fireEvent.change(multiTextarea, { target: { value: "LineA\r\nLineB" } });
    expect(multiTextarea.value).toBe("LineA\nLineB");
    multiTextarea.focus();
    const ordinaryEnterEvent = dispatchKey(multiTextarea, "Enter");
    expect(ordinaryEnterEvent.defaultPrevented).toBe(false);
    expect(screen.getByPlaceholderText("Enter text...")).toBe(multiTextarea);

    dispatchKey(multiTextarea, "Enter", { ctrlKey: true });
    expect(screen.queryByPlaceholderText("Enter text...")).toBeNull();
    const nodes = document.querySelectorAll(".mc-image-markup-text-node");
    expect(nodes).toHaveLength(1);
    expect(nodes[0].textContent).toBe("LineA\nLineB");

    // 4. Directly create another multiline text and click Done without blur first -> verifies rasterization & line spacing.
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    dispatchPointer(svg, "pointerdown", 3, 150, 320);
    const pendingDoneTextarea = (await screen.findByPlaceholderText("Enter text...")) as HTMLTextAreaElement;
    fireEvent.change(pendingDoneTextarea, { target: { value: "TopLine\nBottomLine" } });

    strokeCalls.length = 0;
    fillCalls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(uploadAttachmentMock).toHaveBeenCalledTimes(1));

    const drawnBottom = fillCalls.find((call) => call.text === "BottomLine");
    const drawnTop = fillCalls.find((call) => call.text === "TopLine");
    expect(drawnTop).toBeTruthy();
    expect(drawnBottom).toBeTruthy();
    expect(drawnBottom!.y).toBeGreaterThan(drawnTop!.y + 10);
    expect(fillCalls.some((call) => call.text === "LineA")).toBe(true);
    expect(fillCalls.some((call) => call.text === "LineB")).toBe(true);
  });

  it("FE-IMAGE-MARKUP-POINTERCANCEL-COMMIT: rolls back pen/shape/move/eraser on pointercancel and lostpointercapture while keeping completed work", async () => {
    const item = { id: "mk-cancel", alt: "cancel.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewWorkspace item={item} presentation="overlay" />);
    const img = screen.getByAltText("cancel.png") as HTMLImageElement;
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1000 }, naturalHeight: { configurable: true, value: 600 } });
    fireEvent.load(img);

    fireEvent.click(await screen.findByRole("button", { name: "Annotate" }));
    const svg = (await screen.findByRole("application", { name: "Markup canvas" })) as unknown as SVGSVGElement;
    const undoBtn = () => screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    const redoBtn = () => screen.getByRole("button", { name: "Redo" }) as HTMLButtonElement;
    const doneBtn = () => screen.getByRole("button", { name: "Done" }) as HTMLButtonElement;

    // 1. Pen pointercancel -> no path committed, Undo & Done remain disabled.
    dispatchPointer(svg, "pointerdown", 10, 100, 100);
    dispatchPointer(svg, "pointermove", 10, 220, 180);
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);
    dispatchPointer(svg, "pointercancel", 10, 220, 180);
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(0);
    expect(undoBtn().disabled).toBe(true);
    expect(doneBtn().disabled).toBe(true);

    // 2. Foreign pointerId cancel ignored; completed pen stroke followed by lostpointercapture stays committed.
    dispatchPointer(svg, "pointerdown", 11, 100, 100);
    dispatchPointer(svg, "pointermove", 11, 200, 150);
    dispatchPointer(svg, "pointercancel", 999, 200, 150);
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);
    dispatchPointer(svg, "pointerup", 11, 200, 150);
    dispatchPointer(svg, "lostpointercapture", 11, 200, 150);
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);
    expect(undoBtn().disabled).toBe(false);

    // 3. Shape pointercancel rolls back draft rect and preserves redo history.
    fireEvent.click(screen.getByRole("button", { name: "Shape" }));
    dispatchPointer(svg, "pointerdown", 12, 300, 200);
    dispatchPointer(svg, "pointermove", 12, 500, 400);
    expect(svg.querySelectorAll("rect")).toHaveLength(1);
    dispatchPointer(svg, "pointercancel", 12, 500, 400);
    expect(svg.querySelectorAll("rect")).toHaveLength(0);

    // Commit a real rectangle, then undo+redo check:
    dispatchPointer(svg, "pointerdown", 13, 300, 200);
    dispatchPointer(svg, "pointermove", 13, 500, 400);
    dispatchPointer(svg, "pointerup", 13, 500, 400);
    expect(svg.querySelectorAll("rect")).toHaveLength(1);
    const rectBeforeMove = svg.querySelector("rect")!.getAttribute("x");

    // 4. Select/Move lostpointercapture mid-drag restores original coordinates and selection without adding undo.
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    dispatchPointer(svg, "pointerdown", 14, 350, 250);
    dispatchPointer(svg, "pointermove", 14, 550, 350);
    expect(svg.querySelector("rect")!.getAttribute("x")).not.toBe(rectBeforeMove);
    dispatchPointer(svg, "lostpointercapture", 14, 550, 350);
    expect(svg.querySelector("rect")!.getAttribute("x")).toBe(rectBeforeMove);
    expect(redoBtn().disabled).toBe(true);

    // 5. Eraser pointercancel mid-drag restores erased rectangle without touching history.
    fireEvent.click(screen.getByRole("button", { name: "Eraser" }));
    dispatchPointer(svg, "pointerdown", 15, 350, 250);
    expect(svg.querySelectorAll("rect")).toHaveLength(0);
    dispatchPointer(svg, "pointercancel", 15, 350, 250);
    expect(svg.querySelectorAll("rect")).toHaveLength(1);
  });

  it("FE-IMAGE-ERASE-POINTERCANCEL-COMMIT: reverts active erase mask stroke on pointercancel and lostpointercapture", async () => {
    const redrawOps: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      clearRect: vi.fn(() => redrawOps.push("clear")),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(() => redrawOps.push("arc")),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(() => redrawOps.push("lineTo")),
      stroke: vi.fn(() => redrawOps.push("stroke")),
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);

    const portalHost = document.createElement("div");
    document.body.appendChild(portalHost);
    try {
      render(
        <ImageEraseLayer
          item={{ id: "erase-cancel", alt: "erase.png", src: "https://example.test/erase.png", downloadFilename: "erase.png" }}
          naturalSize={{ width: 1000, height: 600 }}
          capabilities={{
            localMarkup: true,
            localComment: true,
            localEraseMask: true,
            serverRemoveBackground: false,
            serverResize: false,
            serverEraseInpaint: false,
          }}
          toolbarPortalTarget={portalHost}
          onCancel={() => {}}
        />,
      );
      const canvas = screen.getByLabelText("Erase mask canvas");
      const undoBtn = screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
      const redoBtn = screen.getByRole("button", { name: "Redo" }) as HTMLButtonElement;
      const exportBtn = screen.getByRole("button", { name: "Export mask" }) as HTMLButtonElement;

      // 1. Cancelled stroke when empty keeps Undo & Export disabled and clears preview.
      dispatchPointer(canvas, "pointerdown", 1, 20, 20);
      dispatchPointer(canvas, "pointermove", 1, 60, 60);
      redrawOps.length = 0;
      dispatchPointer(canvas, "pointercancel", 1, 60, 60);
      expect(redrawOps).toEqual(["clear"]);
      expect(undoBtn.disabled).toBe(true);
      expect(exportBtn.disabled).toBe(true);

      // 2. Committed stroke #1 & #2, Undo #2 (now redoStack has #2), then cancel new stroke #3 -> keeps #1 and preserves Redo!
      dispatchPointer(canvas, "pointerdown", 2, 20, 20);
      dispatchPointer(canvas, "pointermove", 2, 50, 50);
      dispatchPointer(canvas, "pointercancel", 999, 50, 50); // unrelated pointerId ignored
      dispatchPointer(canvas, "pointerup", 2, 50, 50);
      dispatchPointer(canvas, "lostpointercapture", 2, 50, 50); // post-up lostpointercapture does not revert #1
      expect(undoBtn.disabled).toBe(false);
      expect(exportBtn.disabled).toBe(false);

      dispatchPointer(canvas, "pointerdown", 3, 80, 80);
      dispatchPointer(canvas, "pointerup", 3, 80, 80);
      fireEvent.click(undoBtn);
      expect(redoBtn.disabled).toBe(false);

      dispatchPointer(canvas, "pointerdown", 4, 120, 120);
      dispatchPointer(canvas, "pointermove", 4, 160, 160);
      dispatchPointer(canvas, "lostpointercapture", 4, 160, 160);
      expect(undoBtn.disabled).toBe(false);
      expect(redoBtn.disabled).toBe(false);
      expect(exportBtn.disabled).toBe(false);
    } finally {
      portalHost.remove();
    }
  });

  it("FE-IMAGE-MARKUP-SAVE-OWNER: aborts export/upload on Close and routes uncancelled captured owner to A or sideChat only", async () => {
    let resolveToBlob!: (blob: Blob | null) => void;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      resolveToBlob = cb;
    });

    const itemA = { id: "mk-save-a", conversationId: "conv-A", workspaceRoot: "/repo/a", alt: "convA.png", downloadFilename: "convA.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    const itemB = { id: "mk-save-b", conversationId: "conv-B", workspaceRoot: "/repo/b", alt: "convB.png", downloadFilename: "convB.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "mk-owner-a", items: [itemA] });
    });
    markOverlayImageLoaded("convA.png");

    fireEvent.click(await screen.findByRole("button", { name: "Annotate" }));
    const svg = (await screen.findByRole("application", { name: "Markup canvas" })) as unknown as SVGSVGElement;
    dispatchPointer(svg, "pointerdown", 1, 100, 100);
    dispatchPointer(svg, "pointermove", 1, 200, 200);
    dispatchPointer(svg, "pointerup", 1, 200, 200);

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(resolveToBlob).toBeTypeOf("function"));

    // Close preview while toBlob is pending, switch to B and open B preview.
    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "conv-B", workingDirectory: "/repo/b", draft: "B draft", attachments: [] });
    act(() => {
      openImagePreviewOverlay({ ownerId: "mk-owner-b", items: [itemB] });
    });

    await act(async () => {
      resolveToBlob(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
      await Promise.resolve();
    });

    expect(uploadAttachmentMock).not.toHaveBeenCalled();
    expect(pushToastMock).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-B", draft: "B draft", attachments: [] });
    expect(useAppStore.getState().conversationWorkbenchStates["conv-A"].attachments).toEqual([]);
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // Direct owner-captured bridge save after switching to B still routes A's markup PNG strictly to conv-A (and sideChat to sideChat).
    useAppStore.setState({ conversationId: "conv-A", workingDirectory: "/repo/a", draft: "A draft", attachments: [] });
    const capturedA = captureImagePreviewOwner(itemA);
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ conversationId: "conv-B", workingDirectory: "/repo/b", draft: "B draft", attachments: [] });

    uploadAttachmentMock.mockResolvedValueOnce({
      conversation_id: "conv-A",
      artifact_id: "art-mk-a",
      doc_id: "doc-mk-a",
      file_name: "convA-markup.png",
      attachment: { artifact_id: "art-mk-a", kind: "image", mime_type: "image/png" },
    });
    expect(attachAnnotatedPngToComposer(new Blob(["png"], { type: "image/png" }), itemA, "", { owner: capturedA })).toBe(true);
    await waitFor(() => expect(uploadAttachmentMock).toHaveBeenCalledTimes(1));
    expect(uploadAttachmentMock).toHaveBeenCalledWith(
      "sess-1",
      "conv-A",
      expect.objectContaining({ name: "convA-markup.png" }),
      expect.objectContaining({ workspaceRoot: "/repo/a" }),
    );
    expect(useAppStore.getState().attachments).toEqual([]);
    await waitFor(() =>
      expect(useAppStore.getState().conversationWorkbenchStates["conv-A"].attachments[0]?.status).toBe("ready"),
    );

    // sideChat destination stays scoped to sideChat only.
    useAppStore.setState({
      sideChats: {
        "side-1": { id: "side-1", workspaceRoot: "/repo/side", messages: [], isStreaming: false, draft: "", attachments: [] },
      },
    });
    uploadAttachmentMock.mockResolvedValueOnce({
      conversation_id: "side-1",
      artifact_id: "art-side-mk",
      doc_id: "doc-side-mk",
      file_name: "side-markup.png",
      attachment: { artifact_id: "art-side-mk", kind: "image", mime_type: "image/png" },
    });
    expect(attachAnnotatedPngToComposer(new Blob(["png"], { type: "image/png" }), {
      id: "side-img",
      conversationId: "side-1",
      downloadFilename: "side.png",
      alt: "side.png",
      src: "data:image/png;base64,iVBORw0KGgo=",
    })).toBe(true);
    await waitFor(() => expect(useAppStore.getState().sideChats["side-1"].attachments?.[0]?.status).toBe("ready"));
    expect(useAppStore.getState().attachments).toEqual([]);
  });

  it("FE-IMAGE-MARKUP-DISCARD-CONFIRM: shows Keep editing / Discard changes dialog when dirty and preserves clean Cancel & Done", async () => {
    const originalReducedMotion = useAppStore.getState().reducedMotion;
    useAppStore.setState({ reducedMotion: false });
    const item = { id: "mk-discard", alt: "discard.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "mk-discard-owner", items: [item] });
    });
    markOverlayImageLoaded("discard.png");

    // 1. Clean Cancel returns to view without confirmation dialog.
    fireEvent.click(await screen.findByRole("button", { name: "Annotate" }));
    expect(await screen.findByRole("application", { name: "Markup canvas" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect(screen.queryByRole("application", { name: "Markup canvas" })).toBeNull();

    // 2. Dirty stroke Cancel opens confirmation dialog with Keep editing default focus -> Keep editing preserves stroke.
    fireEvent.click(await screen.findByRole("button", { name: "Annotate" }));
    const svg = (await screen.findByRole("application", { name: "Markup canvas" })) as unknown as SVGSVGElement;
    dispatchPointer(svg, "pointerdown", 1, 100, 100);
    dispatchPointer(svg, "pointermove", 1, 250, 200);
    dispatchPointer(svg, "pointerup", 1, 250, 200);
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const discardDialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    const discardBackdrop = discardDialog.closest(".mc-image-discard-backdrop")!;
    expect(discardBackdrop.hasAttribute("data-theme")).toBe(false);
    expect(discardBackdrop.getAttribute("data-reduced-motion")).toBe("false");
    act(() => { useAppStore.setState({ reducedMotion: true }); });
    expect(discardBackdrop.getAttribute("data-reduced-motion")).toBe("true");
    act(() => { useAppStore.setState({ reducedMotion: originalReducedMotion }); });
    expect(screen.getByText("Your changes won't be saved")).toBeTruthy();
    const keepBtn = screen.getByRole("button", { name: "Keep editing" });
    expect(document.activeElement).toBe(keepBtn);

    // Escape inside confirmation keeps editing without closing confirmation's parent preview.
    dispatchKey(discardDialog, "Escape");
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect(screen.getByRole("application", { name: "Markup canvas" }).querySelectorAll(":scope > path")).toHaveLength(1);
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(false);

    // Clicking backdrop or Keep editing also preserves local edits & active pending text.
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    dispatchPointer(svg, "pointerdown", 2, 120, 240);
    const pendingText = (await screen.findByPlaceholderText("Enter text...")) as HTMLTextAreaElement;
    fireEvent.change(pendingText, { target: { value: "Keep this unsaved text" } });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("dialog", { name: "Discard changes?" });
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect((screen.getByPlaceholderText("Enter text...") as HTMLTextAreaElement).value).toBe("Keep this unsaved text");
    expect(screen.getByRole("application", { name: "Markup canvas" }).querySelectorAll(":scope > path")).toHaveLength(1);

    // Clicking Discard changes returns to view, clears local edits, zero uploads.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("dialog", { name: "Discard changes?" });
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect(screen.queryByRole("application", { name: "Markup canvas" })).toBeNull();
    expect(uploadAttachmentMock).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // 3. Saving with Done never pops discard confirmation.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
    });
    uploadAttachmentMock.mockResolvedValueOnce({ attachment: { artifact_id: "art-done-no-confirm", kind: "image", mime_type: "image/png" } });

    fireEvent.click(await screen.findByRole("button", { name: "Annotate" }));
    const svg2 = (await screen.findByRole("application", { name: "Markup canvas" })) as unknown as SVGSVGElement;
    dispatchPointer(svg2, "pointerdown", 3, 100, 100);
    dispatchPointer(svg2, "pointermove", 3, 200, 200);
    dispatchPointer(svg2, "pointerup", 3, 200, 200);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull());
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
  });

  it("FE-IMAGE-PREVIEW-TOOLBAR-ARROW-NAV: ignores Left/Right inside role=toolbar and inner spans/svgs while keeping backdrop navigation", async () => {
    const items = [
      { id: "nav-1", conversationId: "conv-A", alt: "nav-one.png", src: "data:image/png;base64,iVBORw0KGgo=" },
      { id: "nav-2", conversationId: "conv-A", alt: "nav-two.png", src: "data:image/png;base64,R0lGODlhAQAB" },
    ];
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "nav-gallery", items, initialIndex: 0 });
    });

    const dialog = await screen.findByRole("dialog", { name: "Image preview" });
    expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-one.png");

    // 4 ordinary toolbar buttons and their inner <span>/<svg> descendants must not switch images on ArrowLeft/Right.
    const toolNames = ["Annotate", "Add comment", "Erase", "Resize"];
    for (const name of toolNames) {
      const btn = screen.getByRole("button", { name });
      btn.focus();
      dispatchKey(btn, "ArrowRight");
      expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-one.png");

      const innerSpan = btn.querySelector("span")!;
      dispatchKey(innerSpan, "ArrowRight");
      expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-one.png");

      const innerSvg = btn.querySelector("svg")!;
      dispatchKey(innerSvg, "ArrowLeft");
      expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-one.png");
    }

    // Toolbar drag grip handles its own ArrowRight without switching the preview image.
    const grip = screen.getByRole("button", { name: "Move toolbar" });
    grip.focus();
    dispatchKey(grip, "ArrowRight");
    expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-one.png");

    // Ordinary dialog/backdrop focus switches forward (0 -> 1) and backward (1 -> 0), then Escape closes.
    dialog.focus();
    dispatchKey(dialog, "ArrowRight");
    expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-two.png");

    for (const name of toolNames) {
      const btn = screen.getByRole("button", { name });
      btn.focus();
      dispatchKey(btn, "ArrowLeft");
      expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-two.png");
    }

    dialog.focus();
    dispatchKey(dialog, "ArrowLeft");
    expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("nav-one.png");

    dispatchKey(dialog, "Escape");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull());
  });

  it("FE-IMAGE-COPY-OWNER-REFRESH & FE-IMAGE-COPY-NONPNG: refreshes internal owner on expired src, converts non-PNG to real PNG, preserves Save As, and aborts on close/switch", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const jpegBytes = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70]);
    const webpBytes = new Uint8Array([82, 73, 70, 70, 12, 0, 0, 0, 87, 69, 66, 80]);
    const pngBlob = new Blob([pngBytes], { type: "image/png" });
    const jpegBlob = new Blob([jpegBytes], { type: "image/jpeg" });
    const webpBlob = new Blob([webpBytes], { type: "image/webp" });

    class StubClipboardItem {
      constructor(public readonly data: Record<string, Blob | Promise<Blob>>) {}
    }
    vi.stubGlobal("ClipboardItem", StubClipboardItem);

    const writtenItems: StubClipboardItem[] = [];
    let rejectNextWrite = false;
    const clipboardWriteMock = vi.fn(async (items: StubClipboardItem[]) => {
      if (rejectNextWrite) {
        rejectNextWrite = false;
        throw new DOMException("Clipboard write denied", "NotAllowedError");
      }
      for (const entry of items) {
        const keys = Object.keys(entry.data);
        if (keys.length !== 1 || keys[0] !== "image/png") {
          throw new DOMException("Only image/png supported", "NotSupportedError");
        }
        const payload = await entry.data["image/png"];
        const head = new Uint8Array(await payload.slice(0, 8).arrayBuffer());
        if (head[0] !== 137 || head[1] !== 80 || head[2] !== 78 || head[3] !== 71) {
          throw new DOMException("Clipboard payload is not valid PNG bytes", "NotSupportedError");
        }
      }
      writtenItems.push(...items);
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: clipboardWriteMock },
    });

    // 1. Owned attachment expired direct URL (401) refreshes using captured owner A even after switching store to B.
    let resolveOriginal!: (blob: Blob) => void;
    fetchAttachmentOriginalMock.mockImplementationOnce(
      () => new Promise<Blob>((resolve) => { resolveOriginal = resolve; }),
    );
    getWebSocketMock.mockReturnValue({ sessionId: "sess-copy-1" });
    useAppStore.setState({ conversationId: "conv-A" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));

    const ownedItem = {
      id: "att-item-a",
      attachmentId: "att-A1",
      conversationId: "conv-A",
      source: "attachment" as const,
      alt: "owned-a.png",
      src: "http://img.test/api/attachments/raw?artifact_id=att-A1&exp=expired",
    };
    const view = render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "copy-owned", items: [ownedItem] });
    });

    fireEvent.click(await screen.findByRole("button", { name: "Open options menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
    await waitFor(() => expect(fetchAttachmentOriginalMock).toHaveBeenCalledTimes(1));
    expect(fetchAttachmentOriginalMock).toHaveBeenCalledWith("sess-copy-1", "conv-A", "att-A1");

    // Mutate active store conversation to B mid-flight -> copied payload still resolves A cleanly.
    useAppStore.setState({ conversationId: "conv-B" });
    await act(async () => {
      resolveOriginal(pngBlob);
      await Promise.resolve();
    });
    await waitFor(() => expect(clipboardWriteMock).toHaveBeenCalledTimes(1));
    expect(pushToastMock).toHaveBeenCalledWith("Image copied", "success", 1800);
    expect(pushToastMock).not.toHaveBeenCalledWith(
      "System cannot copy this image directly; use save image instead.",
      "warning",
      3200,
    );

    // 2. Non-PNG (JPEG and WebP) decode via createImageBitmap + drawImage + bitmap.close() + toBlob("image/png").
    const bitmapClose = vi.fn();
    const createBitmapMock = vi.fn(async () => ({ width: 320, height: 180, close: bitmapClose }));
    vi.stubGlobal("createImageBitmap", createBitmapMock);
    const drawImageMock = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      drawImage: drawImageMock,
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, mimeType) => {
      expect(mimeType).toBe("image/png");
      cb(new Blob([pngBytes], { type: "image/png" }));
    });

    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("photo.jpg")) {
        return { ok: true, blob: async () => jpegBlob } as unknown as Response;
      }
      if (String(url).includes("photo.webp")) {
        return { ok: true, blob: async () => webpBlob } as unknown as Response;
      }
      return { ok: false, blob: async () => new Blob([]) } as unknown as Response;
    }));

    for (const [id, srcUrl, alt, origBlob, expectedName] of [
      ["jpg-1", "https://cdn.example/photo.jpg", "photo.jpg", jpegBlob, "photo.jpg"],
      ["webp-1", "https://cdn.example/photo.webp", "photo.webp", webpBlob, "photo.webp"],
    ] as const) {
      pushToastMock.mockClear();
      createBitmapMock.mockClear();
      bitmapClose.mockClear();
      drawImageMock.mockClear();

      act(() => {
        openImagePreviewOverlay({
          ownerId: `fmt-${id}`,
          items: [{ id, alt, src: srcUrl, mediaType: origBlob.type }],
        });
      });
      fireEvent.click(await screen.findByRole("button", { name: "Open options menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
      await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("Image copied", "success", 1800));
      expect(createBitmapMock).toHaveBeenCalledWith(origBlob);
      expect(drawImageMock).toHaveBeenCalledTimes(1);
      expect(bitmapClose).toHaveBeenCalledTimes(1);

      const saved = await downloadImageItem({ id, alt, src: srcUrl, mediaType: origBlob.type });
      expect(saved).toBe("saved");
      expect(saveMock).toHaveBeenLastCalledWith(origBlob, expectedName);
    }

    // 3. Unowned 3rd-party HTTP 401 never triggers owner refresh, preserves synchronous clipboard gesture call, and emits clear read error.
    pushToastMock.mockClear();
    fetchAttachmentOriginalMock.mockClear();
    clipboardWriteMock.mockClear();
    act(() => {
      openImagePreviewOverlay({
        ownerId: "third-party-fail",
        items: [{ id: "tp-1", alt: "tp.png", source: "browser", src: "https://cdn.example/fail.png?artifact_id=decoy" }],
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Open options menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("Unable to read image data", "error", 3200));
    expect(fetchAttachmentOriginalMock).not.toHaveBeenCalled();
    expect(clipboardWriteMock).toHaveBeenCalledTimes(1);

    // 4. Null canvas context / clipboard rejection keep preview open without success toast, and retry works.
    pushToastMock.mockClear();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValueOnce(null);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => jpegBlob } as unknown as Response)));
    act(() => {
      openImagePreviewOverlay({
        ownerId: "retry-owner",
        items: [{ id: "retry-1", alt: "retry.jpg", src: "https://cdn.example/photo.jpg", mediaType: "image/jpeg" }],
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Open options menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("Could not copy image", "error", 3200));
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    pushToastMock.mockClear();
    rejectNextWrite = true;
    fireEvent.click(await screen.findByRole("button", { name: "Open options menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("Could not copy image", "error", 3200));

    pushToastMock.mockClear();
    fireEvent.click(await screen.findByRole("button", { name: "Open options menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("Image copied", "success", 1800));

    // 5. Closing preview mid-copy aborts late completion cleanly (zero clipboard write, zero toast).
    pushToastMock.mockClear();
    clipboardWriteMock.mockClear();
    let resolveLate!: (blob: Blob) => void;
    fetchAttachmentOriginalMock.mockImplementationOnce(
      () => new Promise<Blob>((resolve) => { resolveLate = resolve; }),
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    act(() => {
      openImagePreviewOverlay({ ownerId: "abort-copy", items: [{ ...ownedItem, id: "abort-item" }] });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Open options menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
    await waitFor(() => expect(fetchAttachmentOriginalMock).toHaveBeenCalledTimes(1));

    act(() => {
      closeImagePreviewOverlay();
    });
    view.unmount();
    await act(async () => {
      resolveLate(pngBlob);
      await Promise.resolve();
    });
    expect(clipboardWriteMock).toHaveBeenCalledTimes(1);
    expect(pushToastMock).not.toHaveBeenCalled();
    expect(writtenItems).toHaveLength(4);
  });

  it("FE-IMAGE-PREVIEW-EDITING-NATIVE-ZOOM: executes desktop step/reset zoom across markup, erase, and comment modes while keeping drafts and loadFailed/close gates", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("mc-image-preview-viewport")) return new DOMRect(0, 0, 800, 500);
      if (this instanceof HTMLImageElement) {
        return new DOMRect(0, 0, parseFloat(this.style.width) || 800, parseFloat(this.style.height) || 480);
      }
      if (this.classList.contains("mc-image-preview-toolbar-stage")) return new DOMRect(0, 0, 800, 500);
      if (this.classList.contains("mc-image-preview-toolbar-pill")) return new DOMRect(200, 440, 400, 42);
      return new DOMRect(0, 0, 800, 500);
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-preview-viewport")) return new DOMRect(0, 0, 800, 500);
      if (this instanceof HTMLImageElement) {
        return new DOMRect(0, 0, parseFloat(this.style.width) || 800, parseFloat(this.style.height) || 480);
      }
      if (this.classList.contains("mc-image-preview-toolbar-stage")) return new DOMRect(0, 0, 800, 500);
      if (this.classList.contains("mc-image-preview-toolbar-pill")) return new DOMRect(200, 440, 400, 42);
      return new DOMRect(0, 0, 800, 500);
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this instanceof HTMLImageElement) return parseFloat(this.style.width) || 800;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this instanceof HTMLImageElement) return parseFloat(this.style.height) || 480;
      return 0;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);

    const item = {
      id: "edit-zoom-item",
      conversationId: "conv-A",
      alt: "zoom-target.png",
      src: "data:image/png;base64,iVBORw0KGgo=",
    };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "edit-zoom-owner", items: [item] });
    });

    const img = markOverlayImageLoaded("zoom-target.png");
    const zoomBtn = () => screen.getByRole("button", { name: "Zoom" });
    const workspace = () => document.querySelector("[data-image-preview-workspace]") as HTMLElement;
    const surface = () => document.querySelector(".mc-image-editing-surface") as HTMLElement;

    await waitFor(() => expect(zoomBtn().textContent).toBe("80%"));
    expect(imagePreviewIsOpen()).toBe(true);
    expect(img.style.width).toBe("800px");
    expect(img.style.height).toBe("480px");

    const expectZoomState = (percentText: string, widthPx: string, heightPx: string, mode?: string) => {
      expect(zoomBtn().textContent).toBe(percentText);
      expect(img.style.width).toBe(widthPx);
      expect(img.style.height).toBe(heightPx);
      if (mode) {
        expect(workspace().getAttribute("data-editing-mode")).toBe(mode);
        expect(surface().style.width).toBe(widthPx);
        expect(surface().style.height).toBe(heightPx);
      }
      expect(img.src).toBe(item.src);
    };

    // 1. View mode native zoom 80% -> 90%.
    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }); });
    expectZoomState("90%", "900px", "540px");

    // 2. Markup mode preserves stroke draft across native step-in -> 100%, step-out -> 90%, reset -> 80%, Header 100%, and exit control.
    fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
    const svg = (await screen.findByRole("application", { name: "Markup canvas" })) as unknown as SVGSVGElement;
    dispatchPointer(svg, "pointerdown", 1, 100, 100);
    dispatchPointer(svg, "pointermove", 1, 220, 180);
    dispatchPointer(svg, "pointerup", 1, 220, 180);
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);
    expectZoomState("90%", "900px", "540px", "markup");

    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }); });
    expectZoomState("100%", "1000px", "600px", "markup");
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);

    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 }); });
    expectZoomState("90%", "900px", "540px", "markup");
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);

    act(() => { dispatchImagePreviewZoomCommand({ type: "reset-zoom" }); });
    expectZoomState("80%", "800px", "480px", "markup");
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(1);

    fireEvent.click(zoomBtn());
    fireEvent.click(await screen.findByRole("menuitem", { name: "100%" }));
    expectZoomState("100%", "1000px", "600px", "markup");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(workspace().getAttribute("data-editing-mode")).toBe("view");
    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 }); });
    expectZoomState("90%", "900px", "540px");

    // 3. Erase mode preserves mask stroke across native zoom commands and Header control.
    fireEvent.click(screen.getByRole("button", { name: "Erase" }));
    const canvas = await screen.findByLabelText("Erase mask canvas");
    dispatchPointer(canvas, "pointerdown", 2, 40, 40);
    dispatchPointer(canvas, "pointermove", 2, 120, 100);
    dispatchPointer(canvas, "pointerup", 2, 120, 100);
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(false);

    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }); });
    expectZoomState("100%", "1000px", "600px", "erase");
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(false);

    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 }); });
    expectZoomState("90%", "900px", "540px", "erase");

    act(() => { dispatchImagePreviewZoomCommand({ type: "reset-zoom" }); });
    expectZoomState("80%", "800px", "480px", "erase");

    fireEvent.click(zoomBtn());
    fireEvent.click(await screen.findByRole("menuitem", { name: "100%" }));
    expectZoomState("100%", "1000px", "600px", "erase");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(workspace().getAttribute("data-editing-mode")).toBe("view");
    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 }); });
    expectZoomState("90%", "900px", "540px");

    // 4. Comment mode preserves comment pins across native zoom commands and Header control.
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    const commentLayer = await waitFor(() => document.querySelector(".mc-image-comment-layer") as HTMLDivElement);
    fireEvent.click(commentLayer, { clientX: 250, clientY: 180 });
    fireEvent.change(await screen.findByPlaceholderText("Add a comment..."), { target: { value: "Pin draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("button", { name: "Comment 1: Pin draft" })).toBeTruthy();

    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }); });
    expectZoomState("100%", "1000px", "600px", "comment");
    expect(screen.getByRole("button", { name: "Comment 1: Pin draft" })).toBeTruthy();

    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 }); });
    expectZoomState("90%", "900px", "540px", "comment");
    expect(screen.getByRole("button", { name: "Comment 1: Pin draft" })).toBeTruthy();

    act(() => { dispatchImagePreviewZoomCommand({ type: "reset-zoom" }); });
    expectZoomState("80%", "800px", "480px", "comment");
    expect(screen.getByRole("button", { name: "Comment 1: Pin draft" })).toBeTruthy();

    fireEvent.click(zoomBtn());
    fireEvent.click(await screen.findByRole("menuitem", { name: "100%" }));
    expectZoomState("100%", "1000px", "600px", "comment");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard comments" }));
    expect(workspace().getAttribute("data-editing-mode")).toBe("view");
    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 }); });
    act(() => { dispatchImagePreviewZoomCommand({ type: "reset-zoom" }); });
    expectZoomState("80%", "800px", "480px");

    // 5. Failed image ignores desktop zoom commands and closing clears imagePreviewIsOpen.
    fireEvent.error(img);
    act(() => { dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }); });
    expect(zoomBtn().textContent).toBe("80%");

    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    expect(imagePreviewIsOpen()).toBe(false);
  });

  it("FE-IMAGE-PREVIEW-ZOOM-MENU-KEYBOARD: supports keyboard entry, non-looping menu navigation, Tab consumption, and Escape focus restore", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("mc-image-preview-viewport")) return new DOMRect(0, 0, 800, 500);
      return new DOMRect(0, 0, 800, 500);
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-preview-viewport")) return new DOMRect(0, 0, 800, 500);
      return new DOMRect(0, 0, 800, 500);
    });
    const items = [
      { id: "zm-0", conversationId: "conv-A", alt: "first.png", src: "data:image/png;base64,iVBORw0KGgo=" },
      { id: "zm-1", conversationId: "conv-A", alt: "middle.png", src: "data:image/png;base64,iVBORw0KGgo=" },
      { id: "zm-2", conversationId: "conv-A", alt: "last.png", src: "data:image/png;base64,iVBORw0KGgo=" },
    ];
    useAppStore.setState({
      conversationId: "conv-A",
      draft: "Keep main draft",
      attachments: [],
    });

    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "zoom-kbd-owner", items, initialIndex: 1 });
    });

    const img = markOverlayImageLoaded("middle.png");
    const zoomBtn = () => screen.getByRole("button", { name: "Zoom" }) as HTMLButtonElement;
    await waitFor(() => expect(zoomBtn().textContent).toBe("80%"));

    // 1. ArrowUp on closed trigger must NOT open the menu.
    zoomBtn().focus();
    fireEvent.keyDown(zoomBtn(), { key: "ArrowUp" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(zoomBtn().getAttribute("aria-expanded")).toBe("false");

    // 2. ArrowDown opens menu and focuses first item (25%); Escape closes and restores focus to Zoom button.
    fireEvent.keyDown(zoomBtn(), { key: "ArrowDown" });
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(zoomBtn().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "25%" }));

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(zoomBtn());
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();
    expect(screen.getByAltText("middle.png")).toBeTruthy();

    // 3. Space opens menu and focuses 25%; Escape closes and restores focus.
    fireEvent.keyDown(zoomBtn(), { key: " " });
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "25%" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(zoomBtn());

    // 4. Enter opens menu and focuses 25%.
    fireEvent.keyDown(zoomBtn(), { key: "Enter" });
    const menu = await screen.findByRole("menu");
    const itemsInMenu = [
      screen.getByRole("menuitem", { name: "25%" }),
      screen.getByRole("menuitem", { name: "50%" }),
      screen.getByRole("menuitem", { name: "100%" }),
      screen.getByRole("menuitem", { name: "150%" }),
      screen.getByRole("menuitem", { name: "200%" }),
      screen.getByRole("menuitem", { name: "Zoom to fit" }),
    ];
    expect(document.activeElement).toBe(itemsInMenu[0]);

    // 5. ArrowDown moves sequentially 25% -> 50% -> ... -> Zoom to fit without wrapping (loop=false).
    for (let i = 1; i < itemsInMenu.length; i += 1) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(itemsInMenu[i]);
    }
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(itemsInMenu[5]);

    // 6. ArrowUp moves upward and clamps at 25% without wrapping.
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(itemsInMenu[4]);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(itemsInMenu[0]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(itemsInMenu[0]);

    // 7. End jumps to Zoom to fit.
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(itemsInMenu[5]);

    // 8. ArrowLeft/ArrowRight inside menu must NOT switch preview images; Tab/Shift+Tab stays on current menuitem (50%).
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(itemsInMenu[1]);
    fireEvent.keyDown(itemsInMenu[1], { key: "ArrowLeft" });
    fireEvent.keyDown(itemsInMenu[1], { key: "ArrowRight" });
    expect(screen.getByAltText("middle.png")).toBeTruthy();

    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    itemsInMenu[1].dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(screen.getByRole("menu")).toBe(menu);
    expect(document.activeElement).toBe(itemsInMenu[1]);

    const shiftTabEvent = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    itemsInMenu[1].dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(screen.getByRole("menu")).toBe(menu);
    expect(document.activeElement).toBe(itemsInMenu[1]);

    // 9. Activating 100% and Zoom to fit zooms correctly and closes the menu while keeping owner/index/draft.
    fireEvent.click(itemsInMenu[2]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(zoomBtn().textContent).toBe("100%");
    expect(img.style.width).toBe("1000px");

    fireEvent.keyDown(zoomBtn(), { key: "ArrowDown" });
    await screen.findByRole("menu");
    fireEvent.click(screen.getByRole("menuitem", { name: "Zoom to fit" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(zoomBtn().textContent).toBe("80%");
    expect(screen.getByAltText("middle.png")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("Keep main draft");
  });

  it("FE-IMAGE-PREVIEW-RESIZE-MENU-ANCHOR: keeps Resize menu anchored to its button across window resizes and toolbar movement", async () => {
    let winWidth = 1280;
    let winHeight = 720;
    let btnRect = new DOMRect(400, 620, 84, 34);
    let menuWidth = 160;
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => winWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => winHeight });

    const resizeObserverCallbacks = new Set<ResizeObserverCallback>();
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeObserverCallbacks.add(cb);
      }
      observe() {}
      disconnect() {}
    };

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-preview-toolbar-stage")) return new DOMRect(0, 0, winWidth, winHeight - 60);
      if (this.classList.contains("mc-image-preview-toolbar-pill")) return new DOMRect(winWidth / 2 - 200, winHeight - 80, 400, 42);
      if (this.classList.contains("mc-image-preview-resize-menu")) return new DOMRect(0, 0, menuWidth, 220);
      if (this instanceof HTMLButtonElement && this.getAttribute("aria-haspopup") === "menu") return btnRect;
      return new DOMRect(0, 0, winWidth, winHeight);
    });

    const item = { id: "resize-anchor", alt: "anchor.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "resize-anchor-owner", items: [item] });
    });

    const img = screen.getByAltText("anchor.png") as HTMLImageElement;
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 800 }, naturalHeight: { configurable: true, value: 600 } });
    fireEvent.load(img);

    const resizeBtn = await screen.findByRole("button", { name: "Resize" });
    fireEvent.click(resizeBtn);

    const menu = await screen.findByRole("menu", { name: "Resize" });
    expect(menu.style.left).toBe("442px");
    expect(menu.style.bottom).toBe("108px");

    // Widen window and relocate Resize button as centered layout shifts.
    winWidth = 1600;
    winHeight = 900;
    btnRect = new DOMRect(720, 800, 84, 34);
    act(() => {
      window.dispatchEvent(new Event("resize"));
      for (const cb of resizeObserverCallbacks) cb([], {} as ResizeObserver);
    });
    expect(menu.style.left).toBe("762px");
    expect(menu.style.bottom).toBe("108px");

    // Move toolbar via keyboard while menu stays open and follow updated button coords.
    btnRect = new DOMRect(752, 800, 84, 34);
    const dragGrip = screen.getByRole("button", { name: "Move toolbar" });
    fireEvent.keyDown(dragGrip, { key: "ArrowRight", shiftKey: true });
    expect(menu.style.left).toBe("794px");

    // Keep the real disabled menu inside a narrow viewport with native 6px collision padding.
    winWidth = 360;
    winHeight = 640;
    btnRect = new DOMRect(270, 560, 84, 34);
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(menu.style.left).toBe("274px");
    expect(Number.parseFloat(menu.style.left) + menuWidth / 2).toBe(winWidth - 6);

    // Horizontal toolbar scrolling can move the trigger to the opposite edge without a resize.
    btnRect = new DOMRect(-20, 560, 84, 34);
    fireEvent.scroll(resizeBtn.closest(".mc-image-preview-toolbar-content")!);
    expect(menu.style.left).toBe("86px");
    expect(Number.parseFloat(menu.style.left) - menuWidth / 2).toBe(6);

    // Re-measure when content or text scaling changes the open menu width.
    menuWidth = 224;
    btnRect = new DOMRect(270, 560, 84, 34);
    act(() => { for (const cb of resizeObserverCallbacks) cb([], {} as ResizeObserver); });
    expect(menu.style.left).toBe("242px");
    expect(Number.parseFloat(menu.style.left) + menuWidth / 2).toBe(winWidth - 6);

    // Shrink back to initial viewport.
    winWidth = 1280;
    winHeight = 720;
    menuWidth = 160;
    btnRect = new DOMRect(400, 620, 84, 34);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(menu.style.left).toBe("442px");
    expect(menu.style.bottom).toBe("108px");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Resize" })).toBeNull();
    expect(document.activeElement).toBe(resizeBtn);
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();
  });

  it("FE-IMAGE-COMMENT-SURFACE-KEYBOARD: creates centered draft comments from the keyboard-focusable comment surface button", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-comment-layer")) return new DOMRect(0, 0, 1000, 600);
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 1000, 600);
      return new DOMRect(0, 0, 1000, 600);
    });

    const item = { id: "kbd-comment", conversationId: "conv-A", alt: "kbd.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "kbd-comment-owner", items: [item] });
    });

    const img = screen.getByAltText("kbd.png") as HTMLImageElement;
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1000 }, naturalHeight: { configurable: true, value: 600 } });
    fireEvent.load(img);

    fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
    const surfaceBtn = await screen.findByRole("button", { name: "Image comment surface" });
    surfaceBtn.focus();
    fireEvent.keyDown(surfaceBtn, { key: "Enter" });
    fireEvent.click(surfaceBtn);

    const input = await screen.findByPlaceholderText("Add a comment...");
    await waitFor(() => expect(document.activeElement).toBe(input));
    const draftAnchor = input.closest(".mc-image-comment-anchor") as HTMLElement;
    expect(draftAnchor.style.left).toBe("50%");
    expect(draftAnchor.style.top).toBe("50%");

    fireEvent.change(input, { target: { value: "Keyboard pin" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("button", { name: "Comment 1: Keyboard pin" })).toBeTruthy();

    // Activating the surface again via keyboard Space opens a second centered draft.
    surfaceBtn.focus();
    fireEvent.keyDown(surfaceBtn, { key: " " });
    fireEvent.click(surfaceBtn);
    const secondInput = await screen.findByPlaceholderText("Add a comment...");
    const secondAnchor = secondInput.closest(".mc-image-comment-anchor") as HTMLElement;
    expect(secondAnchor.style.left).toBe("50%");
    expect(secondAnchor.style.top).toBe("50%");
  });

  it("FE-IMAGE-COMMENT-DRAG-CREATES-PIN: blocks drags beyond 8px even when returning to origin while keeping <= 8px clicks active", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-comment-layer")) return new DOMRect(0, 0, 1000, 600);
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 1000, 600);
      return new DOMRect(0, 0, 1000, 600);
    });

    const item = { id: "drag-comment", conversationId: "conv-A", alt: "drag.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "drag-comment-owner", items: [item] });
    });

    const img = screen.getByAltText("drag.png") as HTMLImageElement;
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1000 }, naturalHeight: { configurable: true, value: 600 } });
    fireEvent.load(img);

    fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
    const surfaceBtn = await screen.findByRole("button", { name: "Image comment surface" });

    // 1. Drag > 8px and release -> must not open draft even on trailing click.
    dispatchPointer(surfaceBtn, "pointerdown", 1, 200, 200);
    dispatchPointer(surfaceBtn, "pointermove", 1, 215, 200);
    dispatchPointer(surfaceBtn, "pointerup", 1, 215, 200);
    fireEvent.click(surfaceBtn, { clientX: 215, clientY: 200, detail: 1 });
    expect(screen.queryByPlaceholderText("Add a comment...")).toBeNull();

    // 2. Drag > 8px and move back onto origin before release -> stays suppressed.
    dispatchPointer(surfaceBtn, "pointerdown", 2, 200, 200);
    dispatchPointer(surfaceBtn, "pointermove", 2, 220, 200);
    dispatchPointer(surfaceBtn, "pointermove", 2, 200, 200);
    dispatchPointer(surfaceBtn, "pointerup", 2, 200, 200);
    fireEvent.click(surfaceBtn, { clientX: 200, clientY: 200, detail: 1 });
    expect(screen.queryByPlaceholderText("Add a comment...")).toBeNull();

    // 3. Micro jitter <= 8px (~6.4px) creates one draft and trailing detail=1 click does not cancel it.
    dispatchPointer(surfaceBtn, "pointerdown", 3, 300, 240);
    dispatchPointer(surfaceBtn, "pointermove", 3, 305, 244);
    dispatchPointer(surfaceBtn, "pointerup", 3, 305, 244);
    fireEvent.click(surfaceBtn, { clientX: 305, clientY: 244, detail: 1 });
    expect(await screen.findByPlaceholderText("Add a comment...")).toBeTruthy();
  });

  it("FE-IMAGE-BACKDROP-DRAG-CLOSE: ignores drags exceeding 5px on both overlay backdrop and viewport while allowing <= 5px clicks", async () => {
    const item = { id: "backdrop-drag", alt: "backdrop.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "backdrop-drag-owner", items: [item] });
    });

    const backdrop = await screen.findByRole("dialog", { name: "Image preview" });
    const viewportEl = document.querySelector(".mc-image-preview-viewport") as HTMLElement;
    const img = screen.getByAltText("backdrop.png") as HTMLImageElement;

    // 1. Backdrop drag > 5px -> trailing click keeps overlay open.
    dispatchPointer(backdrop, "pointerdown", 1, 20, 20);
    dispatchPointer(backdrop, "pointermove", 1, 30, 20);
    dispatchPointer(backdrop, "pointerup", 1, 30, 20);
    fireEvent.click(backdrop, { clientX: 30, clientY: 20, detail: 1 });
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // 2. Viewport drag > 5px (including returning to origin) keeps overlay open.
    dispatchPointer(viewportEl, "pointerdown", 2, 100, 100);
    dispatchPointer(viewportEl, "pointermove", 2, 112, 100);
    dispatchPointer(viewportEl, "pointermove", 2, 100, 100);
    dispatchPointer(viewportEl, "pointerup", 2, 100, 100);
    fireEvent.click(viewportEl, { clientX: 100, clientY: 100, detail: 1 });
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // 3. Pressing on image and releasing on viewport background must not close.
    dispatchPointer(img, "pointerdown", 3, 200, 200);
    dispatchPointer(viewportEl, "pointerup", 3, 40, 40);
    fireEvent.click(viewportEl, { clientX: 40, clientY: 40, detail: 1 });
    expect(screen.getByRole("dialog", { name: "Image preview" })).toBeTruthy();

    // 4. Short click <= 5px (~4.2px) on viewport closes overlay.
    dispatchPointer(viewportEl, "pointerdown", 4, 10, 10);
    dispatchPointer(viewportEl, "pointermove", 4, 13, 13);
    dispatchPointer(viewportEl, "pointerup", 4, 13, 13);
    fireEvent.click(viewportEl, { clientX: 13, clientY: 13, detail: 1 });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull());

    // 5. Reopen and verify short click <= 5px directly on backdrop closes overlay too.
    act(() => {
      openImagePreviewOverlay({ ownerId: "backdrop-drag-owner-2", items: [item] });
    });
    const backdropAgain = await screen.findByRole("dialog", { name: "Image preview" });
    dispatchPointer(backdropAgain, "pointerdown", 5, 10, 10);
    dispatchPointer(backdropAgain, "pointermove", 5, 12, 12);
    dispatchPointer(backdropAgain, "pointerup", 5, 12, 12);
    fireEvent.click(backdropAgain, { clientX: 12, clientY: 12, detail: 1 });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull());
  });

  it("FE-IMAGE-ERASE-BRUSH-HOVER-STALE & FE-IMAGE-ERASE-BRUSH-KEYBOARD-STEP: steps by 10 on PageUp/PageDown/Shift+Arrows and clears stale hover circle", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this instanceof HTMLCanvasElement) return new DOMRect(0, 0, 1000, 600);
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 1000, 600);
      return new DOMRect(0, 0, 1000, 600);
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);

    const item = { id: "erase-brush", alt: "erase.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "erase-brush-owner", items: [item] });
    });

    const img = screen.getByAltText("erase.png") as HTMLImageElement;
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1000 }, naturalHeight: { configurable: true, value: 600 } });
    fireEvent.load(img);

    fireEvent.click(await screen.findByRole("button", { name: "Erase" }));
    const canvas = await screen.findByLabelText("Erase mask canvas");
    const slider = screen.getByRole("slider", { name: "Brush size" }) as HTMLInputElement;
    expect(slider.value).toBe("70");

    // Hover canvas at initial size -> 70px cursor circle appears.
    dispatchPointer(canvas, "pointermove", 1, 200, 150);
    const initialHover = document.querySelector(".mc-image-erase-cursor") as HTMLElement;
    expect(initialHover).toBeTruthy();
    expect(initialHover.style.width).toBe("70px");

    // PageUp jumps +10 and immediately clears stale hover circle until next pointermove.
    slider.focus();
    fireEvent.keyDown(slider, { key: "PageUp" });
    expect(slider.value).toBe("80");
    expect(document.querySelector(".mc-image-erase-cursor")).toBeNull();

    // Pointer move recreates circle with updated diameter.
    dispatchPointer(canvas, "pointermove", 1, 220, 160);
    expect((document.querySelector(".mc-image-erase-cursor") as HTMLElement).style.width).toBe("80px");

    // PageDown (-10) and Shift+Arrow +/-10 also clear stale hover circle.
    fireEvent.keyDown(slider, { key: "PageDown" });
    expect(slider.value).toBe("70");
    expect(document.querySelector(".mc-image-erase-cursor")).toBeNull();

    fireEvent.keyDown(slider, { key: "ArrowRight", shiftKey: true });
    expect(slider.value).toBe("80");
    fireEvent.keyDown(slider, { key: "ArrowUp", shiftKey: true });
    expect(slider.value).toBe("90");
    fireEvent.keyDown(slider, { key: "ArrowLeft", shiftKey: true });
    expect(slider.value).toBe("80");
    fireEvent.keyDown(slider, { key: "ArrowDown", shiftKey: true });
    expect(slider.value).toBe("70");

    // Regular Arrows step by 1, End/Home clamp to [5, 130].
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider.value).toBe("71");
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(slider.value).toBe("70");
    fireEvent.keyDown(slider, { key: "End" });
    expect(slider.value).toBe("130");
    fireEvent.keyDown(slider, { key: "PageUp" });
    expect(slider.value).toBe("130");
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider.value).toBe("5");
    fireEvent.keyDown(slider, { key: "PageDown" });
    expect(slider.value).toBe("5");

    dispatchPointer(canvas, "pointermove", 1, 240, 180);
    expect((document.querySelector(".mc-image-erase-cursor") as HTMLElement).style.width).toBe("5px");
  });

  it("FE-IMAGE-ERASE-BRUSH-BOUNDARY-HOVER-CLEAR: keeps hover circle on no-op boundary keys while clearing on real changes", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 1000, 600));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 1,
    }) as unknown as CanvasRenderingContext2D);

    const item = { id: "erase-boundary", alt: "erase-boundary.png", src: "data:image/png;base64,iVBORw0KGgo=" };
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({ ownerId: "erase-boundary-owner", items: [item] });
    });

    const img = screen.getByAltText("erase-boundary.png") as HTMLImageElement;
    Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1000 }, naturalHeight: { configurable: true, value: 600 } });
    fireEvent.load(img);

    fireEvent.click(await screen.findByRole("button", { name: "Erase" }));
    const canvas = await screen.findByLabelText("Erase mask canvas");
    const slider = screen.getByRole("slider", { name: "Brush size" }) as HTMLInputElement;

    slider.focus();
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider.value).toBe("5");

    dispatchPointer(canvas, "pointermove", 1, 200, 150);
    expect((document.querySelector(".mc-image-erase-cursor") as HTMLElement).style.width).toBe("5px");

    const minNoOpKeys: Array<{ key: string; shiftKey?: boolean }> = [
      { key: "Home" },
      { key: "ArrowLeft" },
      { key: "ArrowDown" },
      { key: "PageDown" },
      { key: "ArrowLeft", shiftKey: true },
      { key: "ArrowDown", shiftKey: true },
    ];
    for (const init of minNoOpKeys) {
      fireEvent.keyDown(slider, init);
      expect(slider.value).toBe("5");
      expect(document.activeElement).toBe(slider);
      const circle = document.querySelector(".mc-image-erase-cursor") as HTMLElement | null;
      expect(circle).toBeTruthy();
      expect(circle!.style.width).toBe("5px");
    }

    // Real change 5 -> 6 must clear stale hover until next pointermove.
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider.value).toBe("6");
    expect(document.querySelector(".mc-image-erase-cursor")).toBeNull();
    dispatchPointer(canvas, "pointermove", 1, 210, 160);
    expect((document.querySelector(".mc-image-erase-cursor") as HTMLElement).style.width).toBe("6px");

    // Jump to max (130), re-establish hover, then verify all 6 upper-boundary no-op keys preserve hover.
    fireEvent.keyDown(slider, { key: "End" });
    expect(slider.value).toBe("130");
    expect(document.querySelector(".mc-image-erase-cursor")).toBeNull();
    dispatchPointer(canvas, "pointermove", 1, 220, 170);
    expect((document.querySelector(".mc-image-erase-cursor") as HTMLElement).style.width).toBe("130px");

    const maxNoOpKeys: Array<{ key: string; shiftKey?: boolean }> = [
      { key: "End" },
      { key: "ArrowRight" },
      { key: "ArrowUp" },
      { key: "PageUp" },
      { key: "ArrowRight", shiftKey: true },
      { key: "ArrowUp", shiftKey: true },
    ];
    for (const init of maxNoOpKeys) {
      fireEvent.keyDown(slider, init);
      expect(slider.value).toBe("130");
      expect(document.activeElement).toBe(slider);
      const circle = document.querySelector(".mc-image-erase-cursor") as HTMLElement | null;
      expect(circle).toBeTruthy();
      expect(circle!.style.width).toBe("130px");
    }

    // Real change 130 -> 129 must clear stale hover until next pointermove.
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(slider.value).toBe("129");
    expect(document.querySelector(".mc-image-erase-cursor")).toBeNull();
    dispatchPointer(canvas, "pointermove", 1, 230, 180);
    expect((document.querySelector(".mc-image-erase-cursor") as HTMLElement).style.width).toBe("129px");
  });

  it("FE-IMAGE-TOOLBAR-KEYBOARD-STEP: steps 10px in all four directions with or without Shift, clamps, resets on Home, and blocks gallery navigation", async () => {
    let boundaryRect = new DOMRect(0, 0, 1000, 800);
    const stageRect = new DOMRect(12, 14, 976, 772);
    const pillRect = new DOMRect(300, 720, 400, 42);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.boundary === "1") return boundaryRect;
      if (this.classList.contains("mc-image-preview-toolbar-stage")) return stageRect;
      if (this.classList.contains("mc-image-preview-toolbar-pill")) return pillRect;
      return new DOMRect(0, 0, 100, 40);
    });

    function StepHarness() {
      const ref = React.useRef<HTMLDivElement | null>(null);
      return (
        <div ref={ref} data-boundary="1" style={{ width: 1000, height: 800 }}>
          <ImagePreviewToolbar
            mode="view"
            capabilities={{
              localMarkup: true,
              localComment: true,
              localEraseMask: true,
              serverRemoveBackground: false,
              serverResize: false,
              serverEraseInpaint: false,
            }}
            dragBoundaryRef={ref}
            commentCount={0}
            onStartMarkup={() => {}}
            onStartComment={() => {}}
            onSubmitComments={() => {}}
            onCancelComment={() => {}}
            onStartErase={() => {}}
            onSelectRemoveBackground={() => {}}
            onSelectResizeRatio={() => {}}
            portalTargetRef={() => {}}
          />
        </div>
      );
    }

    const view = render(<StepHarness />);
    const grip = screen.getByRole("button", { name: "Move toolbar" });
    const pill = screen.getByRole("toolbar") as HTMLDivElement;
    const primaryPointer = (target: Element, type: string, pointerId: number, clientX: number, clientY: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { isPrimary: true, button: 0, pointerType: "mouse", pointerId, clientX, clientY });
      fireEvent(target, event);
    };

    // Move toolbar away from edges via pointer drag first: (-100, -130).
    primaryPointer(grip, "pointerdown", 1, 500, 740);
    primaryPointer(grip, "pointermove", 1, 400, 610);
    primaryPointer(grip, "pointerup", 1, 400, 610);
    expect(pill.style.transform).toBe("translate(-100px, -130px)");

    // All 4 directions with and without Shift step strictly by 10px.
    fireEvent.keyDown(grip, { key: "ArrowUp" });
    expect(pill.style.transform).toBe("translate(-100px, -140px)");
    fireEvent.keyDown(grip, { key: "ArrowRight", shiftKey: true });
    expect(pill.style.transform).toBe("translate(-90px, -140px)");
    fireEvent.keyDown(grip, { key: "ArrowDown", shiftKey: true });
    expect(pill.style.transform).toBe("translate(-90px, -130px)");
    fireEvent.keyDown(grip, { key: "ArrowLeft" });
    expect(pill.style.transform).toBe("translate(-100px, -130px)");
    fireEvent.keyDown(grip, { key: "ArrowUp", shiftKey: true });
    expect(pill.style.transform).toBe("translate(-100px, -140px)");
    fireEvent.keyDown(grip, { key: "ArrowRight" });
    expect(pill.style.transform).toBe("translate(-90px, -140px)");
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    expect(pill.style.transform).toBe("translate(-90px, -130px)");
    fireEvent.keyDown(grip, { key: "ArrowLeft", shiftKey: true });
    expect(pill.style.transform).toBe("translate(-100px, -130px)");

    // Clamps to boundary minX (-288) instead of escaping and still steps cleanly inside.
    primaryPointer(grip, "pointerdown", 1, 500, 740);
    primaryPointer(grip, "pointermove", 1, 100, 740);
    primaryPointer(grip, "pointerup", 1, 100, 740);
    expect(pill.style.transform).toBe("translate(-288px, -130px)");
    fireEvent.keyDown(grip, { key: "ArrowLeft", shiftKey: true });
    expect(pill.style.transform).toBe("translate(-288px, -130px)");
    fireEvent.keyDown(grip, { key: "ArrowRight", shiftKey: true });
    expect(pill.style.transform).toBe("translate(-278px, -130px)");

    // Unmount and remount preserves persisted position; Home clears storage and resets transform.
    view.unmount();
    const view2 = render(<StepHarness />);
    expect((screen.getByRole("toolbar") as HTMLDivElement).style.transform).toBe("translate(-278px, -130px)");
    fireEvent.keyDown(screen.getByRole("button", { name: "Move toolbar" }), { key: "Home" });
    expect((screen.getByRole("toolbar") as HTMLDivElement).style.transform).toBe("translate(0px, 0px)");
    expect(window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY)).toBeNull();
    view2.unmount();

    // Real ImagePreviewOverlay gallery check: stepping toolbar grip does not switch prev/next gallery images.
    render(<ImagePreviewOverlay />);
    act(() => {
      openImagePreviewOverlay({
        ownerId: "step-gallery",
        items: [
          { id: "step-1", conversationId: "conv-A", alt: "step-one.png", src: "data:image/png;base64,iVBORw0KGgo=" },
          { id: "step-2", conversationId: "conv-A", alt: "step-two.png", src: "data:image/png;base64,R0lGODlhAQAB" },
        ],
        initialIndex: 0,
      });
    });
    const dialog = await screen.findByRole("dialog", { name: "Image preview" });
    const dialogGrip = screen.getByRole("button", { name: "Move toolbar" });
    dialogGrip.focus();
    dispatchKey(dialogGrip, "ArrowRight");
    fireEvent.keyDown(dialogGrip, { key: "ArrowLeft", shiftKey: true });
    expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("step-one.png");
    dialog.focus();
    dispatchKey(dialog, "ArrowRight");
    expect((dialog.querySelector("img") as HTMLImageElement).alt).toBe("step-two.png");
    dispatchKey(dialog, "Escape");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull());
  });

  it("FE-IMAGE-HEADER-ZOOM-MENU-ANCHOR-RESIZE: keeps top zoom menu end-aligned across window resizes and clamps when narrow", async () => {
    let winWidth = 1280;
    let winHeight = 820;
    let zoomBtnRect = new DOMRect(860, 12, 64, 30); // right = 924
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => winWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => winHeight });

    const resizeCallbacks = new Set<ResizeObserverCallback>();
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { resizeCallbacks.add(cb); }
      observe() {}
      disconnect() {}
    };

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-preview-pill-zoom")) return zoomBtnRect;
      return new DOMRect(0, 0, winWidth, winHeight);
    });
    const offsetWidthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? 196 : 0;
    });
    const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? 220 : 0;
    });

    try {
      const item = { id: "zoom-resize", alt: "zoom-resize.png", src: "data:image/png;base64,iVBORw0KGgo=" };
      render(<ImagePreviewOverlay />);
      act(() => {
        openImagePreviewOverlay({ ownerId: "zoom-resize-owner", items: [item] });
      });

      const img = screen.getByAltText("zoom-resize.png") as HTMLImageElement;
      Object.defineProperties(img, { naturalWidth: { configurable: true, value: 1000 }, naturalHeight: { configurable: true, value: 600 } });
      fireEvent.load(img);

      const zoomBtn = await screen.findByRole("button", { name: "Zoom" });
      fireEvent.click(zoomBtn);
      const menu = await screen.findByRole("menu", { name: "Zoom options" });
      // Menu right = window.innerWidth - style.right = 1280 - 356 = 924 === zoomBtnRect.right
      expect(menu.style.right).toBe("356px");
      expect(winWidth - Number.parseFloat(menu.style.right)).toBe(924);

      // Widen window 1280 -> 1680: button right moves +400px to 1324; open menu tracks it.
      winWidth = 1680;
      zoomBtnRect = new DOMRect(1260, 12, 64, 30); // right = 1324
      act(() => {
        window.dispatchEvent(new Event("resize"));
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      });
      expect(menu.style.right).toBe("356px");
      expect(winWidth - Number.parseFloat(menu.style.right)).toBe(1324);

      // Shrink window so button right=120 (< menuWidth + 8): clamps right so left edge stays >= 8px on screen.
      winWidth = 300;
      zoomBtnRect = new DOMRect(56, 12, 64, 30);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      const narrowRight = Number.parseFloat(menu.style.right);
      expect(winWidth - narrowRight - 196).toBe(8);

      // Escape returns focus to zoom button; reopening and picking 100% updates zoom.
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(zoomBtn);
      fireEvent.click(zoomBtn);
      fireEvent.click(screen.getByRole("menuitem", { name: "100%" }));
      expect(zoomBtn.textContent).toBe("100%");
    } finally {
      offsetWidthSpy.mockRestore();
      offsetHeightSpy.mockRestore();
    }
  });

  it("renders a single .5px border ring plus --codex-shadow-xl on .mc-image-preview-resize-menu (outer in light, inset in dark)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const tokensCss = readFileSync(resolve(__dirname, "../../styles/tokens.css"), "utf8");
    const previewCss = readFileSync(resolve(__dirname, "./image-preview.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = `${tokensCss}\n${previewCss}`;
    document.head.appendChild(styleEl);

    const prevTheme = document.documentElement.getAttribute("data-theme");
    try {
      const item = { id: "resize-ring", alt: "ring.png", src: "data:image/png;base64,iVBORw0KGgo=" };
      render(<ImagePreviewOverlay />);
      act(() => {
        openImagePreviewOverlay({ ownerId: "resize-ring-owner", items: [item] });
      });

      const img = screen.getByAltText("ring.png") as HTMLImageElement;
      Object.defineProperties(img, { naturalWidth: { configurable: true, value: 800 }, naturalHeight: { configurable: true, value: 600 } });
      fireEvent.load(img);

      fireEvent.click(await screen.findByRole("button", { name: "Resize" }));
      const menu = await screen.findByRole("menu", { name: "Resize" });

      document.documentElement.setAttribute("data-theme", "light");
      const lightShadow = getComputedStyle(menu).boxShadow.replace(/\s*,\s*/g, ", ");
      expect(lightShadow).toBe("0 0 0 .5px var(--codex-border-default), var(--codex-shadow-xl)");
      expect(lightShadow).not.toContain("--codex-shadow-xl-spread");

      document.documentElement.setAttribute("data-theme", "dark");
      const darkShadow = getComputedStyle(menu).boxShadow.replace(/\s*,\s*/g, ", ");
      expect(darkShadow).toBe("inset 0 0 0 .5px var(--codex-border-default), var(--codex-shadow-xl)");
      expect(darkShadow).not.toContain("--codex-shadow-xl-spread");
    } finally {
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      styleEl.remove();
    }
  });

  it("links nested comment, erase, and markup discard portal dialogs to ImagePreviewOverlay via FocusTrapParentContext", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open preview";
    document.body.appendChild(trigger);

    try {
      const item = { id: "nested-trap-item", alt: "trap.png", src: "data:image/png;base64,iVBORw0KGgo=" };
      render(<ImagePreviewOverlay />);

      // 1. Comment discard dialog
      trigger.focus();
      act(() => {
        openImagePreviewOverlay({ ownerId: "nested-trap-comment", items: [item] });
      });
      markOverlayImageLoaded("trap.png");

      const overlayDialog1 = await screen.findByRole("dialog", { name: "Image preview" });
      fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
      const commentLayer = await waitFor(() => {
        const node = document.querySelector(".mc-image-comment-layer") as HTMLDivElement | null;
        expect(node).toBeTruthy();
        return node as HTMLDivElement;
      });
      fireEvent.click(commentLayer, { clientX: 200, clientY: 160 });
      const commentInput = (await screen.findByPlaceholderText("Add a comment...")) as HTMLInputElement;
      fireEvent.change(commentInput, { target: { value: "keep me" } });
      dispatchKey(commentInput, "Enter");
      expect(await screen.findByRole("button", { name: "Comment 1: keep me" })).toBeTruthy();

      const commentCancel = screen.getByRole("button", { name: "Cancel" });
      commentCancel.focus();
      fireEvent.click(commentCancel);

      const commentDiscard = await screen.findByRole("dialog", { name: "Discard comments?" });
      expect(overlayDialog1.contains(commentDiscard)).toBe(false);
      expect(hasOtherActiveFocusTrap(commentDiscard)).toBe(false);
      expect(hasOtherActiveFocusTrap(overlayDialog1)).toBe(true);
      await waitFor(() => expect(document.activeElement).toBe(within(commentDiscard).getByRole("button", { name: "Keep commenting" })));

      // First Escape closes only the discard dialog and returns focus to Cancel inside the overlay.
      dispatchKey(commentDiscard, "Escape");
      expect(screen.queryByRole("dialog", { name: "Discard comments?" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Image preview" })).toBe(overlayDialog1);
      expect(hasOtherActiveFocusTrap(overlayDialog1)).toBe(false);
      expect(document.activeElement).toBe(commentCancel);

      // Re-open via Escape from overlay in dirty comment mode, then confirm discard.
      dispatchKey(commentCancel, "Escape");
      const commentDiscard2 = await screen.findByRole("dialog", { name: "Discard comments?" });
      expect(hasOtherActiveFocusTrap(commentDiscard2)).toBe(false);
      fireEvent.click(within(commentDiscard2).getByRole("button", { name: "Discard comments" }));
      expect(screen.queryByRole("dialog", { name: "Discard comments?" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Image preview" })).toBe(overlayDialog1);
      expect(hasOtherActiveFocusTrap(overlayDialog1)).toBe(false);

      // Final Escape in view mode closes overlay and restores focus to the original trigger.
      dispatchKey(overlayDialog1, "Escape");
      expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // 2. Erase discard dialog
      trigger.focus();
      act(() => {
        openImagePreviewOverlay({ ownerId: "nested-trap-erase", items: [item] });
      });
      markOverlayImageLoaded("trap.png");

      const overlayDialog2 = await screen.findByRole("dialog", { name: "Image preview" });
      fireEvent.click(await screen.findByRole("button", { name: "Erase" }));
      const eraseCanvas = await screen.findByLabelText("Erase mask canvas");
      dispatchPointer(eraseCanvas, "pointerdown", 1, 40, 40);
      dispatchPointer(eraseCanvas, "pointermove", 1, 120, 100);
      dispatchPointer(eraseCanvas, "pointerup", 1, 120, 100);

      const eraseCancel = screen.getByRole("button", { name: "Cancel" });
      eraseCancel.focus();
      fireEvent.click(eraseCancel);

      const eraseDiscard = await screen.findByRole("dialog", { name: "Discard changes?" });
      expect(overlayDialog2.contains(eraseDiscard)).toBe(false);
      expect(hasOtherActiveFocusTrap(eraseDiscard)).toBe(false);
      expect(hasOtherActiveFocusTrap(overlayDialog2)).toBe(true);
      await waitFor(() => expect(document.activeElement).toBe(within(eraseDiscard).getByRole("button", { name: "Keep editing" })));

      dispatchKey(eraseDiscard, "Escape");
      expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Image preview" })).toBe(overlayDialog2);
      expect(hasOtherActiveFocusTrap(overlayDialog2)).toBe(false);
      expect(document.activeElement).toBe(eraseCancel);

      dispatchKey(eraseCancel, "Escape");
      const eraseDiscard2 = await screen.findByRole("dialog", { name: "Discard changes?" });
      expect(hasOtherActiveFocusTrap(eraseDiscard2)).toBe(false);
      fireEvent.click(within(eraseDiscard2).getByRole("button", { name: "Discard changes" }));
      expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Image preview" })).toBe(overlayDialog2);
      expect(hasOtherActiveFocusTrap(overlayDialog2)).toBe(false);

      dispatchKey(overlayDialog2, "Escape");
      expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // 3. Markup discard dialog
      trigger.focus();
      act(() => {
        openImagePreviewOverlay({ ownerId: "nested-trap-markup", items: [item] });
      });
      markOverlayImageLoaded("trap.png");

      const overlayDialog3 = await screen.findByRole("dialog", { name: "Image preview" });
      fireEvent.click(await screen.findByRole("button", { name: "Annotate" }));
      const markupSvg = (await screen.findByRole("application", { name: "Markup canvas" })) as unknown as SVGSVGElement;
      dispatchPointer(markupSvg, "pointerdown", 1, 80, 80);
      dispatchPointer(markupSvg, "pointermove", 1, 200, 180);
      dispatchPointer(markupSvg, "pointerup", 1, 200, 180);
      expect(markupSvg.querySelectorAll(":scope > path")).toHaveLength(1);

      const markupCancel = screen.getByRole("button", { name: "Cancel" });
      markupCancel.focus();
      fireEvent.click(markupCancel);

      const markupDiscard = await screen.findByRole("dialog", { name: "Discard changes?" });
      expect(overlayDialog3.contains(markupDiscard)).toBe(false);
      expect(hasOtherActiveFocusTrap(markupDiscard)).toBe(false);
      expect(hasOtherActiveFocusTrap(overlayDialog3)).toBe(true);
      await waitFor(() => expect(document.activeElement).toBe(within(markupDiscard).getByRole("button", { name: "Keep editing" })));

      dispatchKey(markupDiscard, "Escape");
      expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Image preview" })).toBe(overlayDialog3);
      expect(hasOtherActiveFocusTrap(overlayDialog3)).toBe(false);
      expect(document.activeElement).toBe(markupCancel);

      dispatchKey(markupCancel, "Escape");
      const markupDiscard2 = await screen.findByRole("dialog", { name: "Discard changes?" });
      expect(hasOtherActiveFocusTrap(markupDiscard2)).toBe(false);
      fireEvent.click(within(markupDiscard2).getByRole("button", { name: "Discard changes" }));
      expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Image preview" })).toBe(overlayDialog3);
      expect(hasOtherActiveFocusTrap(overlayDialog3)).toBe(false);

      dispatchKey(overlayDialog3, "Escape");
      expect(screen.queryByRole("dialog", { name: "Image preview" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

});
