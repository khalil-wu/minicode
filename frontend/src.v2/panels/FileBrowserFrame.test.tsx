/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.hoisted(() => Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
import { useAppStore } from "../stores";
import { FileBrowserControls, FileBrowserFrame } from "./FileBrowserFrame";
import { useFileBrowserShell } from "./file-browser-state";

beforeEach(() => {
  localStorage.removeItem("app-shell-file-tree-open");
  localStorage.removeItem("app-shell-file-tree-width");
  useFileBrowserShell.setState({ treeVisible: false, treeWidth: 250, animateTree: false });
  useAppStore.setState({ reducedMotion: true, draft: "unsent", attachments: [] });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const frame = (name: string, available = true) => <FileBrowserFrame navigation={name} tree={<div role="tree" aria-label={`${name} files`} />} treeAvailable={available}><p>{name} content</p></FileBrowserFrame>;

it("shares the toggle across file panels while retaining mounted content and the real preference", async () => {
  const view = render(frame("first"));
  const tree = screen.getByLabelText("文件树");
  expect(tree.getAttribute("aria-hidden")).toBe("true");
  expect((tree as HTMLElement).inert).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "显示文件" }));
  await waitFor(() => expect(tree.style.width).toBe("250px"));
  expect(tree.getAttribute("aria-hidden")).toBe("false");
  expect((tree as HTMLElement).inert).toBe(false);
  expect(localStorage.getItem("app-shell-file-tree-open")).toBe("true");
  view.unmount();
  render(frame("second"));
  expect(screen.getByRole("button", { name: "隐藏文件" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "隐藏文件" }));
  await waitFor(() => expect(screen.getByLabelText("文件树").style.width).toBe("0px"));
  expect(screen.getByText("second content")).toBeTruthy();
  expect(screen.getByRole("tree", { name: "second files", hidden: true })).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("unsent");
});

it("resizes within the page width and closes below the native drag threshold", async () => {
  useFileBrowserShell.setState({ treeVisible: true });
  render(frame("sizing"));
  const tree = screen.getByLabelText("文件树");
  expect(tree.style.maxWidth).toBe("60%");
  const separator = screen.getByRole("separator", { name: "调整文件树宽度" });
  fireEvent.keyDown(separator, { key: "ArrowLeft" });
  expect(separator.getAttribute("aria-valuenow")).toBe("266");
  expect(localStorage.getItem("app-shell-file-tree-width")).toBe("266");
  act(() => useFileBrowserShell.getState().setTreeWidth(275.5));
  expect(localStorage.getItem("app-shell-file-tree-width")).toBe("275.5");
  expect(useFileBrowserShell.getState().treeWidth).toBe(275.5);
  act(() => useFileBrowserShell.getState().setTreeWidth(900));
  expect(separator.getAttribute("aria-valuenow")).toBe("480");
  act(() => useFileBrowserShell.getState().setTreeWidth(250));
  separator.setPointerCapture = vi.fn();
  separator.releasePointerCapture = vi.fn();
  const pointer = (type: string, x: number) => Object.assign(new Event(type, { bubbles: true }), { pointerId: 5, button: 0, clientX: x });
  fireEvent(separator, pointer("pointerdown", 0));
  fireEvent(separator, pointer("pointermove", 160));
  fireEvent(separator, pointer("pointerup", 160));
  expect(separator.setPointerCapture).toHaveBeenCalledWith(5);
  expect(separator.releasePointerCapture).toHaveBeenCalledWith(5);
  expect(useFileBrowserShell.getState().treeVisible).toBe(false);
  await waitFor(() => expect(screen.getByLabelText("文件树").style.width).toBe("0px"));
});

it("exposes both the wide inline search button and narrow overflow controls menu", () => {
  const onSearch = vi.fn();
  render(<FileBrowserFrame navigation="/" controls={<FileBrowserControls onSearch={onSearch} />} tree={<div />} />);
  fireEvent.click(screen.getByRole("button", { name: "在文件中搜索" }));
  expect(onSearch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "更多控件" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "在文件中搜索" }));
  expect(onSearch).toHaveBeenCalledTimes(2);
});

it("returns focus to the overflow button after Escape, even when another control was focused", () => {
  render(<FileBrowserFrame navigation="/" controls={<FileBrowserControls onSearch={() => {}} />} tree={<div />} />);
  const previous = screen.getByRole("button", { name: "显示文件" });
  const trigger = screen.getByRole("button", { name: "更多控件" });
  previous.focus();
  expect(fireEvent.mouseDown(trigger)).toBe(false);
  expect(document.activeElement).toBe(previous);
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "更多控件" });
  expect(document.activeElement).toBe(menu);
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("moves focus to inline search when resizing hides the open overflow menu", () => {
  const observed = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { observed.set(target, this.callback); }
    disconnect() {}
  });
  render(<FileBrowserFrame navigation="/" controls={<FileBrowserControls onSearch={() => {}} />} tree={<div />} />);
  const trigger = screen.getByRole("button", { name: "更多控件" });
  const search = screen.getByRole("button", { name: "在文件中搜索" });
  vi.spyOn(search, "getClientRects").mockReturnValue([new DOMRect(0, 0, 32, 32)] as unknown as DOMRectList);
  fireEvent.click(trigger);
  expect(screen.getByRole("menu")).toBeTruthy();
  act(() => observed.get(trigger)!([{ target: trigger, contentRect: new DOMRect() } as ResizeObserverEntry], {} as ResizeObserver));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(search);
});

it("retains the shell preference when this page has no tree root", () => {
  useFileBrowserShell.setState({ treeVisible: true });
  render(frame("no root", false));
  expect(screen.getByLabelText("文件树").getAttribute("aria-hidden")).toBe("true");
  expect(useFileBrowserShell.getState().treeVisible).toBe(true);
  expect(screen.getByRole("button", { name: "隐藏文件" })).toBeTruthy();
});
