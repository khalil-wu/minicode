// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider, type Locale } from "../i18n";
import { Tip, TipProvider } from "../components/Tooltip";
import * as desktopRuntime from "../desktop/runtime";
import { useAppStore } from "../stores";
import type { ComposerAttachment } from "../stores/types";
import { AttachmentStrip } from "./AttachmentStrip";
import { FolderFileCountTip } from "./FolderFileCountTip";
import { folderFileCountQuery } from "./folder-file-count";

const mocks = vi.hoisted(() => ({ cancelComposerUpload: vi.fn(), retryComposerAttachment: vi.fn(), count: vi.fn(), reveal: vi.fn() }));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("./uploads", () => mocks);

let sequence = 0;
const path = () => "/outside-workspace/folder-hover-" + ++sequence + "/";
const attachment = (folderPath: string): ComposerAttachment => ({ id: "picked-folder-" + sequence, name: "assets", type: "inode/directory", size: 0, status: "ready",
  contextRef: { kind: "folder", name: "assets", path: folderPath } });
const settle = async () => { await act(async () => { await Promise.resolve(); }); };
const bubble = () => document.querySelector<HTMLSpanElement>(".mc-tip-bubble");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  mocks.count.mockReset().mockResolvedValue(2); mocks.reveal.mockReset().mockResolvedValue(true); mocks.cancelComposerUpload.mockClear();
  vi.spyOn(desktopRuntime, "desktop").mockReturnValue({ attachments: { countFolderFiles: mocks.count }, revealPath: mocks.reveal } as never);
  vi.spyOn(desktopRuntime, "revealPath").mockImplementation(mocks.reveal);
  useAppStore.setState({ attachments: [], sideChats: {}, draft: "UNSAVED_FOLDER_DRAFT" });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("waits for hover and a real count before showing a shared tooltip while preserving the folder card and draft", async () => {
  const folderPath = path(), picked = attachment(folderPath); let resolve!: (count: number | null) => void;
  mocks.count.mockReturnValue(new Promise<number | null>(done => { resolve = done; }));
  useAppStore.setState({ attachments: [picked] });
  const escape = vi.fn(); render(<div onKeyDown={escape}><AttachmentStrip /></div>);
  const trigger = screen.getByRole("button", { name: "assets", exact: true }), card = trigger.closest("[data-kind=folder]")!;
  expect(mocks.count).not.toHaveBeenCalled(); expect(card.hasAttribute("title")).toBe(false);
  fireEvent.pointerEnter(card); expect(mocks.count).toHaveBeenCalledExactlyOnceWith(folderPath);
  act(() => vi.advanceTimersByTime(150)); expect(bubble()).toBeNull();
  fireEvent.keyDown(trigger, { key: "Escape" }); expect(escape).toHaveBeenCalledOnce();
  await act(async () => { resolve(6); await Promise.resolve(); });
  expect(bubble()?.textContent).toBe("6 个文件"); expect(bubble()?.parentElement).toBe(document.body);
  expect(screen.getByText("文件夹")).toBeTruthy(); expect(useAppStore.getState().draft).toBe("UNSAVED_FOLDER_DRAFT");
  expect(useAppStore.getState().attachments[0]).toBe(picked);
  fireEvent.pointerLeave(card); expect(bubble()).toBeNull();
});

it("opens on keyboard focus, dismisses with Escape before the enclosing surface and reuses the count on refocus", async () => {
  const folderPath = path(), escape = vi.fn();
  useAppStore.setState({ attachments: [attachment(folderPath)] });
  render(<div onKeyDown={escape}><input aria-label="Other control" /><AttachmentStrip /></div>);
  const trigger = screen.getByRole("button", { name: "assets", exact: true });
  vi.spyOn(trigger, "matches").mockReturnValue(true);
  act(() => trigger.focus()); await settle(); expect(bubble()?.textContent).toBe("2 个文件");
  fireEvent.keyDown(trigger, { key: "Escape" }); expect(bubble()).toBeNull(); expect(escape).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  fireEvent.keyDown(trigger, { key: "Escape" }); expect(escape).toHaveBeenCalledOnce();
  act(() => screen.getByRole("textbox", { name: "Other control" }).focus());
  act(() => trigger.focus()); await settle(); expect(bubble()?.textContent).toBe("2 个文件");
  expect(mocks.count).toHaveBeenCalledExactlyOnceWith(folderPath);
});

it("keeps a late result hidden after the pointer leaves and uses it when the same card is revisited", async () => {
  const folderPath = path(); let resolve!: (count: number | null) => void;
  mocks.count.mockReturnValue(new Promise<number | null>(done => { resolve = done; }));
  render(<FolderFileCountTip folderPath={folderPath}><button>Folder</button></FolderFileCountTip>);
  const trigger = screen.getByRole("button", { name: "Folder" });
  fireEvent.pointerEnter(trigger); act(() => vi.advanceTimersByTime(150)); fireEvent.pointerLeave(trigger);
  await act(async () => { resolve(1); await Promise.resolve(); }); expect(bubble()).toBeNull();
  fireEvent.pointerEnter(trigger); act(() => vi.advanceTimersByTime(150)); await settle();
  expect(bubble()?.textContent).toBe("1 个文件"); expect(mocks.count).toHaveBeenCalledOnce();
});

it("disables the count hint on pointer leave while preserving the mounted query's already started retry", async () => {
  const folderPath = path(), error = new Error("EIO: first metadata call failed");
  mocks.count.mockRejectedValueOnce(error).mockResolvedValueOnce(4);
  render(<FolderFileCountTip folderPath={folderPath}><button>Folder</button></FolderFileCountTip>);
  const trigger = screen.getByRole("button", { name: "Folder" });
  fireEvent.pointerEnter(trigger); await settle(); fireEvent.pointerLeave(trigger);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(mocks.count).toHaveBeenCalledTimes(2); expect(folderFileCountQuery(folderPath).getSnapshot().data).toBe(4);
  expect(bubble()).toBeNull();
});

it.each<[Locale, number, string]>([
  ["en-US", 0, "0 files"], ["en-US", 1, "1 file"], ["en-US", 42, "42 files"], ["en-US", 1000, "1,000+ files"],
  ["zh-CN", 1, "1 个文件"], ["zh-CN", 1000, "1,000+ 个文件"],
])("formats %s file count %i as %s", async (locale, count, expected) => {
  mocks.count.mockResolvedValue(count);
  render(<LanguageProvider locale={locale}><FolderFileCountTip folderPath={path()}><button>Folder</button></FolderFileCountTip></LanguageProvider>);
  const trigger = screen.getByRole("button", { name: "Folder" }); vi.spyOn(trigger, "matches").mockReturnValue(true);
  act(() => trigger.focus()); await settle(); expect(bubble()?.textContent).toBe(expected);
});

it("shows no empty bubble for null or a native error and keeps the real error available without altering the draft", async () => {
  const folderPath = path(), escape = vi.fn(); mocks.count.mockResolvedValue(null);
  useAppStore.setState({ attachments: [attachment(folderPath)] });
  render(<div onKeyDown={escape}><AttachmentStrip /></div>);
  let trigger = screen.getByRole("button", { name: "assets", exact: true }); vi.spyOn(trigger, "matches").mockReturnValue(true);
  act(() => trigger.focus()); await settle(); expect(bubble()).toBeNull();
  expect(folderFileCountQuery(folderPath).getSnapshot().data).toBeNull();
  fireEvent.keyDown(trigger, { key: "Escape" }); expect(escape).toHaveBeenCalledOnce();
  const failedPath = path(), error = Object.assign(new Error("EACCES: metadata refused"), { status: 403 });
  mocks.count.mockRejectedValue(error);
  act(() => useAppStore.setState({ attachments: [attachment(failedPath)] }));
  trigger = screen.getByRole("button", { name: "assets", exact: true }); vi.spyOn(trigger, "matches").mockReturnValue(true);
  act(() => trigger.focus()); await settle(); expect(bubble()).toBeNull();
  expect(folderFileCountQuery(failedPath).getSnapshot().error).toBe(error);
  expect(screen.queryByRole("alert")).toBeNull(); expect(screen.getByText("文件夹")).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("UNSAVED_FOLDER_DRAFT");
});

it("shares native results across a main composer and side chat without changing their existing navigation or removal actions", async () => {
  const folderPath = path(), picked = attachment(folderPath); let resolve!: (count: number | null) => void;
  mocks.count.mockReturnValue(new Promise<number | null>(done => { resolve = done; }));
  useAppStore.setState({ attachments: [picked], sideChats: { side: { id: "side", messages: [], isStreaming: false,
    attachments: [picked], draft: "SIDE_CHAT_DRAFT" } } });
  render(<TipProvider><AttachmentStrip /><AttachmentStrip conversationId="side" /></TipProvider>);
  const [main, side] = screen.getAllByRole("button", { name: "assets", exact: true });
  act(() => main.focus()); fireEvent.pointerEnter(side); act(() => vi.advanceTimersByTime(150));
  expect(mocks.count).toHaveBeenCalledExactlyOnceWith(folderPath);
  await act(async () => { resolve(3); await Promise.resolve(); }); expect(bubble()?.textContent).toBe("3 个文件");
  fireEvent.click(side); expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith(folderPath);
  const remove = screen.getAllByRole("button", { name: "移除 assets" })[1];
  fireEvent.pointerDown(remove); fireEvent.click(remove);
  expect(useAppStore.getState().sideChats.side.attachments).toHaveLength(0);
  expect(useAppStore.getState().sideChats.side.draft).toBe("SIDE_CHAT_DRAFT");
  expect(useAppStore.getState().attachments[0]).toBe(picked); expect(useAppStore.getState().draft).toBe("UNSAVED_FOLDER_DRAFT");
});

it("does not intercept Escape or render a portal while an already open tooltip has null content", () => {
  const escape = vi.fn();
  const content = (value: string | null) => <div onKeyDown={escape}><Tip content={value}><button>Action</button></Tip></div>;
  const view = render(content(null)), trigger = screen.getByRole("button", { name: "Action" });
  vi.spyOn(trigger, "matches").mockReturnValue(true); act(() => trigger.focus());
  expect(bubble()).toBeNull(); fireEvent.keyDown(trigger, { key: "Escape" }); expect(escape).toHaveBeenCalledOnce();
  view.rerender(content("Count is ready")); expect(bubble()?.textContent).toBe("Count is ready");
  view.rerender(content(null)); expect(bubble()).toBeNull();
  fireEvent.keyDown(trigger, { key: "Escape" }); expect(escape).toHaveBeenCalledTimes(2);
});

it("W7FE2-07: degrades gracefully in Web mode without desktop bridge and avoids unhandled rejections", async () => {
  vi.spyOn(desktopRuntime, "desktop").mockReturnValue(undefined as never);
  render(<FolderFileCountTip path="/web-only-folder"><button>WebFolder</button></FolderFileCountTip>);
  const trigger = screen.getByRole("button", { name: "WebFolder" });
  fireEvent.mouseEnter(trigger);
  await act(async () => { await Promise.resolve(); });
  expect(bubble()).toBeNull();
});
