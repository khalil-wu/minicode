/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserImageAttachments } from "./UserImageAttachments";
import { dispatchImagePreviewZoomCommand, imagePreviewIsOpen } from "../../lib/image-preview-zoom";

const { saveImageMock } = vi.hoisted(() => {
  Object.defineProperty(globalThis, "__MINICODE_RUNTIME__", { configurable: true,
    value: { runtimeToken: "attachment-preview-test-token", apiBaseUrl: "http://127.0.0.1:8000" } });
  return { saveImageMock: vi.fn() };
});
vi.mock("../../lib/save-blob", () => ({ saveBlobFile: saveImageMock }));

const images = [
  { id: "first", name: "first.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" },
  { id: "second", name: "second.png", type: "image/png", dataUrl: "data:image/png;base64,AQ==" },
  { id: "third", name: "third.png", type: "image/png", dataUrl: "data:image/png;base64,Ag==" },
];

beforeEach(() => {
  saveImageMock.mockReset().mockResolvedValue(true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("user-image-preview-viewport")) return new DOMRect(100, 60, 800, 500);
    if (this.classList.contains("user-image-preview-image")) {
      const width = Number.parseFloat(this.style.width || "800");
      const height = Number.parseFloat(this.style.height || "500");
      const viewport = this.parentElement!;
      return new DOMRect(100 + Math.max(0, (800 - width) / 2) - viewport.scrollLeft, 60 + Math.max(0, (500 - height) / 2) - viewport.scrollTop, width, height);
    }
    return new DOMRect();
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function loadPreview(width = 1600, height = 1000) {
  const dialog = await screen.findByRole("dialog", { name: "图片预览" });
  const image = within(dialog).getByRole("img") as HTMLImageElement;
  Object.defineProperties(image, { naturalWidth: { configurable: true, value: width }, naturalHeight: { configurable: true, value: height } });
  fireEvent.load(image);
  return { dialog, image, viewport: image.parentElement! };
}

function pointer(type: string, id: number, pointerType: "mouse" | "touch", clientX: number, clientY: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
  Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: pointerType } });
  return event;
}

describe("uploaded-image gallery", () => {
  it.each(["Enter", " "])("opens with %s and returns focus to the real thumbnail on Escape", async key => {
    render(<UserImageAttachments attachments={[images[0]]} conversationId="owner" isConnected={false} />);
    const thumbnail = screen.getByRole("button", { name: "first.png" });
    thumbnail.focus();
    fireEvent.keyDown(thumbnail, { key });
    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    expect(within(dialog).getByRole("img").getAttribute("src")).toBe(images[0].dataUrl);
    expect(within(dialog).getByRole("button", { name: "下载图片" })).toBeTruthy();
    expect(imagePreviewIsOpen()).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(thumbnail));
    expect(imagePreviewIsOpen()).toBe(false);
    expect(document.body.style.overflow).toBe("");
  });

  it.each([true, false])("keeps local image bytes and the preview through a native save result of %s", async saved => {
    const original = new Blob([new Uint8Array([0, 255, 13, 10, 65])], { type: "image/png" });
    const readBlob = vi.fn(async () => original);
    const fetchSource = vi.fn(async () => ({ ok: true, blob: readBlob }));
    vi.stubGlobal("fetch", fetchSource);
    saveImageMock.mockResolvedValue(saved);
    render(<UserImageAttachments attachments={[images[0]]} conversationId="owner" isConnected={false} />);
    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    fireEvent.click(within(dialog).getByRole("button", { name: "下载图片" }));
    await waitFor(() => expect(saveImageMock).toHaveBeenCalledExactlyOnceWith(original, "first.png"));
    expect(fetchSource).toHaveBeenCalledExactlyOnceWith(images[0].dataUrl);
    expect(readBlob).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog")).toBe(dialog);
  });

  it("keeps an owner-scoped HTTP source on the native anchor branch", async () => {
    render(<UserImageAttachments attachments={[{ ...images[0], artifactId: "persisted-image", dataUrl: undefined }]}
      conversationId="owner" sessionId="session" isConnected />);
    const source = screen.getByRole("img", { name: "first.png" }).getAttribute("src")!;
    expect(source).toMatch(/^https?:/);
    expect(source).toContain("persisted-image");
    expect(source).toContain("owner");
    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    const download = within(dialog).getByRole("link", { name: "下载图片" });
    expect(download.getAttribute("href")).toBe(source);
    expect(download.getAttribute("download")).toBe("first.png");
    expect(saveImageMock).not.toHaveBeenCalled();
  });

  it("skips a source that actually failed and keeps the current image's thumbnail as the close target", async () => {
    render(<UserImageAttachments attachments={images} conversationId="owner" isConnected={false} />);
    fireEvent.error(screen.getByRole("img", { name: "second.png" }));
    expect(screen.queryByRole("button", { name: "second.png" })).toBeNull();
    expect(screen.getByRole("img", { name: "图片加载失败" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    expect(within(dialog).queryByRole("button", { name: "上一张图片" })).toBeNull();
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByRole("img").getAttribute("src")).toBe(images[2].dataUrl);
    expect(within(dialog).queryByRole("button", { name: "下一张图片" })).toBeNull();
    fireEvent.keyDown(dialog, { key: "ArrowLeft", ctrlKey: true });
    expect(within(dialog).getByRole("img").getAttribute("src")).toBe(images[2].dataUrl);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭图片预览" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "third.png" })));
  });

  it("does not expose a preview action before owner-scoped image bytes are available", () => {
    const { container } = render(<UserImageAttachments attachments={[{ id: "pending", artifactId: "pending-artifact", name: "pending.png", type: "image/png" }]}
      conversationId="owner" isConnected={false} />);
    expect(screen.getByRole("img", { name: "pending.png" })).toBeTruthy();
    expect(container.querySelector("[data-loading-indicator] svg")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "pending.png" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(imagePreviewIsOpen()).toBe(false);
  });

  it("starts at the measured fit, follows the native ramp, and resets through the active preview command owner", async () => {
    render(<UserImageAttachments attachments={[images[0]]} conversationId="owner" isConnected={false} />);
    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    const { dialog, image, viewport } = await loadPreview();
    expect(within(dialog).getByText("50%")).toBeTruthy();
    act(() => dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }));
    expect(within(dialog).getByText("67%")).toBeTruthy();
    expect(image.style.width).toBe("1072px");
    expect(viewport.scrollLeft).toBe(136);
    act(() => dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 }));
    expect(within(dialog).getByText("50%")).toBeTruthy();
    act(() => dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }));
    act(() => dispatchImagePreviewZoomCommand({ type: "reset-zoom" }));
    expect(within(dialog).getByText("50%")).toBeTruthy();
    expect(viewport.scrollLeft).toBe(0);
    expect(viewport.scrollTop).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "缩放" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "100%" }));
    expect(within(dialog).getByText("100%")).toBeTruthy();
  });

  it("handles Ctrl-wheel without a passive listener and uses the last pointer when the wheel has no position", async () => {
    render(<UserImageAttachments attachments={[images[0]]} conversationId="owner" isConnected={false} />);
    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    const { dialog, image, viewport } = await loadPreview();
    fireEvent(viewport, pointer("pointermove", 1, "mouse", 700, 410));
    const plainWheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    fireEvent(viewport, plainWheel);
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(within(dialog).getByText("50%")).toBeTruthy();
    const zoomWheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -200 * Math.log(1.1), clientX: 0, clientY: 0 });
    fireEvent(viewport, zoomWheel);
    expect(zoomWheel.defaultPrevented).toBe(true);
    expect(within(dialog).getByText("55%")).toBeTruthy();
    expect(Number.parseFloat(image.style.width)).toBeCloseTo(880);
    expect(viewport.scrollLeft).toBeCloseTo(60);
    expect(viewport.scrollTop).toBeCloseTo(35);
  });

  it("pins natural dimensions and selected zoom to the current source while preserving the dialog", async () => {
    const view = render(<UserImageAttachments attachments={[images[0]]} conversationId="owner" isConnected={false} />);
    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    const { dialog } = await loadPreview();
    act(() => dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }));
    view.rerender(<UserImageAttachments attachments={[{ ...images[0], dataUrl: images[1].dataUrl }]} conversationId="owner" isConnected={false} />);
    expect(screen.getByRole("dialog")).toBe(dialog);
    const image = within(dialog).getByRole("img") as HTMLImageElement;
    expect(image.getAttribute("src")).toBe(images[1].dataUrl);
    expect(image.style.width).toBe("");
    expect((within(dialog).getByRole("button", { name: "缩放" }) as HTMLButtonElement).disabled).toBe(true);
    await loadPreview(800, 800);
    expect(within(dialog).getByText("63%")).toBeTruthy();
    expect(image.style.width).toBe("500px");
  });

  it("uses real touch pointers for pan and pinch, releasing each capture", async () => {
    render(<UserImageAttachments attachments={[images[0]]} conversationId="owner" isConnected={false} />);
    fireEvent.click(screen.getByRole("button", { name: "first.png" }));
    const { dialog, image, viewport } = await loadPreview();
    act(() => dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 }));
    const captured = new Set<number>();
    const capture = vi.fn((id: number) => { captured.add(id); });
    const release = vi.fn((id: number) => { captured.delete(id); });
    Object.defineProperties(viewport, { setPointerCapture: { value: capture }, hasPointerCapture: { value: (id: number) => captured.has(id) }, releasePointerCapture: { value: release } });
    fireEvent(image, pointer("pointerdown", 1, "touch", 300, 310));
    fireEvent(viewport, pointer("pointermove", 1, "touch", 280, 290));
    expect(viewport.scrollLeft).toBe(156);
    expect(viewport.scrollTop).toBe(105);
    fireEvent(viewport, pointer("pointerup", 1, "touch", 280, 290));
    act(() => dispatchImagePreviewZoomCommand({ type: "reset-zoom" }));
    fireEvent(image, pointer("pointerdown", 2, "touch", 300, 310));
    fireEvent(image, pointer("pointerdown", 3, "touch", 700, 310));
    fireEvent(viewport, pointer("pointermove", 3, "touch", 900, 310));
    expect(within(dialog).getByText("75%")).toBeTruthy();
    expect(image.style.width).toBe("1200px");
    fireEvent(viewport, pointer("pointerup", 3, "touch", 900, 310));
    fireEvent(viewport, pointer("pointerup", 2, "touch", 300, 310));
    expect(capture.mock.calls.map(([id]) => id)).toEqual([1, 2, 3]);
    expect(release.mock.calls.map(([id]) => id)).toEqual([1, 3, 2]);
    expect(captured.size).toBe(0);
  });
});
