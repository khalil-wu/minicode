/* @vitest-environment jsdom */
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ImageViewContextMenu, getGeneratedImageContextMenuItems } from "./image-view-context-menu";

const fixture = vi.hoisted(() => ({
  desktop: null as any,
  upload: vi.fn(),
  toast: vi.fn(),
  state: { conversationId: "owner", activeConversationDraftId: null as string | null,
    draft: "keep this unsent draft", sideChats: {} as Record<string, unknown> },
}));
vi.mock("../../desktop/runtime", () => ({ desktop: () => fixture.desktop, runtime: () => undefined }));
vi.mock("../../stores", () => ({ useAppStore: { getState: () => fixture.state } }));
vi.mock("../../composer/uploads", () => ({ uploadComposerFiles: fixture.upload }));
vi.mock("../../overlays/ToastContainer", () => ({ pushToast: fixture.toast }));
vi.mock("../../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("../../lib/clipboard", () => ({ copyText: vi.fn() }));
vi.mock("./image-view-dialog-download", () => ({
  downloadImageView: vi.fn().mockResolvedValue(true),
  downloadImageViewResult: vi.fn().mockResolvedValue("saved"),
}));

const image = { src: "data:image/png;base64,AQ==", alt: "first.png", filename: "first.png" };
const items = (overrides = {}) => getGeneratedImageContextMenuItems({ image: { ...image, ...overrides },
  conversationId: "owner", onOpenInNewTab: vi.fn(), t: key => key });

beforeEach(() => {
  fixture.desktop = null;
  fixture.state.conversationId = "owner";
  fixture.state.activeConversationDraftId = null;
  fixture.state.draft = "keep this unsent draft";
  fixture.upload.mockReset();
  fixture.toast.mockReset();
  vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Promise<Blob>>) {} });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write: vi.fn().mockResolvedValue(undefined) } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("keeps native item order and applies address, local-file, and clipboard capability gates", () => {
  fixture.desktop = { platformInfo: { platform: "darwin" }, revealPath: vi.fn() };
  expect(items({ originalUrl: "https://example.test/image.png", localPath: "/images/first.png" }).map(item => item.id))
    .toEqual(["open-image-in-new-tab", "copy-image-address", "add-to-chat", "copy-image", "open-in-file-manager", "download-a-copy"]);
  expect(items().map(item => item.id)).toEqual(["open-image-in-new-tab", "add-to-chat", "copy-image", "download-a-copy"]);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  expect(items().map(item => item.id)).toEqual(["open-image-in-new-tab", "add-to-chat", "download-a-copy"]);
});

it("uses the native popup and executes selection after dismissal with the prior focus restored", async () => {
  let finish!: (id: "copy-image") => void;
  const popup = vi.fn(() => new Promise<"copy-image">(resolve => { finish = resolve; }));
  fixture.desktop = { imageContextMenu: { popup } };
  const select = vi.fn();
  render(<><input aria-label="draft" defaultValue="keep this unsent draft" />
    <ImageViewContextMenu getItems={() => [{ id: "copy-image", label: "复制图像", onClick: select }]}>
      <button>image</button>
    </ImageViewContextMenu></>);
  const draft = screen.getByRole("textbox");
  draft.focus();
  fireEvent.contextMenu(screen.getByRole("button"), { clientX: 20, clientY: 30 });
  expect(popup).toHaveBeenCalledWith([{ id: "copy-image", label: "复制图像", enabled: true }], { x: 20, y: 30 });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(select).not.toHaveBeenCalled();
  await act(async () => finish("copy-image"));
  expect(document.activeElement).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe("keep this unsent draft");
  expect(select).toHaveBeenCalledTimes(1);
});

it("supports the keyboard context-menu key in the browser and respects modifiers", async () => {
  const select = vi.fn();
  render(<ImageViewContextMenu getItems={() => [{ id: "copy-image", label: "复制图像", onClick: select }]}>
    <button>image</button>
  </ImageViewContextMenu>);
  const trigger = screen.getByRole("button");
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "F10", shiftKey: true, ctrlKey: true });
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.keyDown(trigger, { key: "F10", shiftKey: true });
  await waitFor(() => expect(screen.getByRole("menu", { name: "图像菜单" })).toBeTruthy());
  fireEvent.click(screen.getByRole("menuitem", { name: "复制图像" }));
  expect(select).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("menu")).toBeNull();
});

it("adds an image through composer uploads while preserving the draft and refuses an owner change during loading", async () => {
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(blob) }));
  items().find(item => item.id === "add-to-chat")!.onClick!();
  await waitFor(() => expect(fixture.upload).toHaveBeenCalledTimes(1));
  const file = fixture.upload.mock.calls[0][0][0] as File;
  expect(file.name).toBe("first.png");
  expect(file.type).toBe("image/png");
  expect(fixture.state.draft).toBe("keep this unsent draft");
  fixture.upload.mockClear();
  let loaded!: (blob: Blob) => void;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: () => new Promise<Blob>(resolve => { loaded = resolve; }) }));
  items().find(item => item.id === "add-to-chat")!.onClick!();
  await waitFor(() => expect(loaded).toBeTypeOf("function"));
  fixture.state.conversationId = "other-owner";
  loaded(blob);
  await waitFor(() => expect(fixture.toast).toHaveBeenCalledWith("无法选择图像", "error"));
  expect(fixture.upload).not.toHaveBeenCalled();
  expect(fixture.state.draft).toBe("keep this unsent draft");
});

it("starts the clipboard write synchronously and passes the original PNG bytes through its promise", async () => {
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(blob) }));
  items().find(item => item.id === "copy-image")!.onClick!();
  expect(navigator.clipboard.write).toHaveBeenCalledTimes(1);
  const clipboardItem = vi.mocked(navigator.clipboard.write).mock.calls[0][0][0] as unknown as { data: Record<string, Promise<Blob>> };
  expect(await clipboardItem.data["image/png"]).toBe(blob);
});

it("W4FE1-06: does not show an error toast when native Save-As is canceled, only on real download failure", async () => {
  const downloadMod = await import("./image-view-dialog-download");
  vi.mocked(downloadMod.downloadImageViewResult).mockResolvedValueOnce("canceled");
  items().find(item => item.id === "download-a-copy")!.onClick!();
  await waitFor(() => expect(downloadMod.downloadImageViewResult).toHaveBeenCalledTimes(1));
  expect(fixture.toast).not.toHaveBeenCalled();

  vi.mocked(downloadMod.downloadImageViewResult).mockResolvedValueOnce("failed");
  items().find(item => item.id === "download-a-copy")!.onClick!();
  await waitFor(() => expect(fixture.toast).toHaveBeenCalledWith("无法下载图像", "error"));
});
