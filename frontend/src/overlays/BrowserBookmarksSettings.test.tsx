/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserBookmarksSettings } from "./BrowserBookmarksSettings";
import { bookmarkMoveTarget } from "./BrowserBookmarkDrag";
import { useFocusTrap } from "../hooks/useFocusTrap";
import type { BrowserBookmarkLibrary } from "../desktop/runtime";
const bridge = vi.hoisted(() => ({ get: vi.fn(), action: vi.fn(), listener: undefined as undefined | ((value: BrowserBookmarkLibrary | null) => void), open: vi.fn(() => true), leave: vi.fn() }));
vi.mock("../i18n", () => ({ useI18n: () => ({ locale: "en-US", t: (key: string) => key }) }));
vi.mock("../desktop/runtime", () => ({ browserBookmarkLibraryGet: bridge.get, browserBookmarkLibraryAction: bridge.action, onDesktopBrowserBookmarkLibraryChanged: (listener: typeof bridge.listener) => { bridge.listener = listener; return () => { bridge.listener = undefined; }; } }));
vi.mock("../chat/open-web-in-browser", () => ({ openWebInBrowser: bridge.open }));
vi.mock("../lib/settings-navigation", () => ({ openRightPanelFromSettings: bridge.leave }));
function library(): BrowserBookmarkLibrary {
  const first = { id: "first", parentId: "bar", title: "Alpha", url: "https://example.test/alpha", dateAdded: 1, editable: true };
  const nested = { id: "nested", parentId: "folder", title: "Beta", url: "https://example.test/beta", dateAdded: 2, editable: true };
  const folder = { id: "folder", parentId: "bar", title: "Research", dateAdded: 1, editable: true, childrenEditable: true, children: [nested] };
  return { tree: [{ id: "root", title: "", dateAdded: 0, editable: false, childrenEditable: false, folderType: "root", children: [{ id: "bar", parentId: "root", title: "Bookmarks bar", dateAdded: 0, editable: false, childrenEditable: true, folderType: "bookmarks-bar", storage: "local", children: [first, folder] }] }],
    bookmarks: [{ id: "first", kind: "bookmark", title: "Alpha", url: first.url, createdAt: 1, editable: true }, { id: "nested", kind: "bookmark", title: "Beta", url: nested.url, createdAt: 2, editable: true, folderId: "folder" }],
    folders: [{ id: "folder", kind: "folder", title: "Research", createdAt: 1, editable: true, childrenEditable: true }], defaultFolderId: "bar", defaultFolderChildrenEditable: true };
}
beforeEach(() => { vi.clearAllMocks(); history.replaceState(null, "", "/"); bridge.get.mockResolvedValue(library()); bridge.action.mockResolvedValue({ ok: true }); Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { observe() {} unobserve() {} disconnect() {} } }); });
afterEach(cleanup);
it("uses source folder navigation, URL state, title/url-only search and existing back callback", async () => {
  const back = vi.fn(); render(<BrowserBookmarksSettings onBack={back} />);
  await screen.findByRole("link", { name: "Alpha" });
  expect(screen.queryByRole("link", { name: "Beta" })).toBeNull();
  expect(screen.queryByText("Import JSON")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Research", exact: true }));
  expect(new URLSearchParams(location.search).get("folder")).toBe("folder");
  expect(screen.getByRole("link", { name: "Beta" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New folder" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Search bookmarks" }), { target: { value: "Research" } });
  expect(screen.getByText("No matching bookmarks")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Search bookmarks" }), { target: { value: "alpha" } });
  expect(screen.getByRole("link", { name: "Alpha" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back", exact: true }));
  expect(back).toHaveBeenCalledOnce(); expect(location.search).toBe("");
});
it("submits source folder action, keeps failure visible, and cancels Escape without leaving page", async () => {
  render(<BrowserBookmarksSettings />); await screen.findByRole("button", { name: "New folder" });
  fireEvent.click(screen.getByRole("button", { name: "New folder" }));
  fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "  New  " } });
  bridge.action.mockResolvedValueOnce({ ok: false, reason: "not-editable" });
  fireEvent.click(screen.getByRole("button", { name: "Save folder" }));
  await screen.findByRole("alert"); expect(bridge.action).toHaveBeenLastCalledWith({ type: "create-folder", title: "  New  " });
  fireEvent.keyDown(screen.getByLabelText("Folder name"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByTestId("browser-bookmarks-settings")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New folder" })));
});
it("renames through authoritative update and never submits an edited URL or optimistic local projection", async () => {
  render(<BrowserBookmarksSettings />); await screen.findByRole("button", { name: "Manage Alpha" });
  fireEvent.click(screen.getByRole("button", { name: "Manage Alpha" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Renamed" } });
  expect(screen.queryByLabelText(/URL/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save bookmark changes" }));
  await waitFor(() => expect(bridge.action).toHaveBeenCalledWith({ type: "update", id: "first", title: "Renamed", folderId: null }));
  expect(screen.getByRole("link", { name: "Alpha" })).toBeTruthy();
  const next = library(); next.tree[0].children![0].children![0].title = "Renamed"; next.bookmarks[0].title = "Renamed";
  act(() => bridge.listener?.(next)); expect(screen.getByRole("link", { name: "Renamed" })).toBeTruthy();
});
it("nested folder editor cancels before outer bookmark editor and leaves the main draft intact", async () => {
  render(<BrowserBookmarksSettings />); await screen.findByRole("button", { name: "Manage Alpha" }); fireEvent.click(screen.getByRole("button", { name: "Manage Alpha" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Folder", exact: true }));
  fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
  const input = screen.getByLabelText("Folder name"); fireEvent.change(input, { target: { value: "Uncommitted" } });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByLabelText("Folder name")).toBeNull(); expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Draft"); expect(bridge.action).not.toHaveBeenCalled();
});
it("opens current or new tab through production owner routing and keeps unavailable distinct", async () => {
  const view = render(<BrowserBookmarksSettings />); const link = await screen.findByRole("link", { name: "Alpha" });
  fireEvent.click(link); expect(bridge.open).toHaveBeenLastCalledWith("https://example.test/alpha", undefined); expect(bridge.leave).toHaveBeenCalledWith("browser");
  fireEvent.click(link, { metaKey: true }); expect(bridge.open).toHaveBeenLastCalledWith("https://example.test/alpha", { disposition: "new-tab" });
  act(() => bridge.listener?.(null)); expect(screen.getByText("Bookmarks unavailable")).toBeTruthy(); expect(screen.queryByRole("link")).toBeNull();
  view.unmount(); expect(bridge.listener).toBeUndefined();
});
it("validates source move permissions, cycles, beforeId, and no-op placement", () => {
  const data = library(), nodes = new Map<string, typeof data.tree[number]>(); const visit = (node: typeof data.tree[number]) => { nodes.set(node.id, node); node.children?.forEach(visit); }; data.tree.forEach(visit);
  expect(bookmarkMoveTarget(nodes, "first", { parentId: "folder" })).toEqual({ ok: true, value: { parentId: "folder", index: 1 } });
  expect(bookmarkMoveTarget(nodes, "folder", { parentId: "folder" }).ok).toBe(false);
  expect(bookmarkMoveTarget(nodes, "first", { parentId: "root" }).ok).toBe(false);
  expect(bookmarkMoveTarget(nodes, "first", { parentId: "bar", beforeId: "missing" }).ok).toBe(false);
  expect(bookmarkMoveTarget(nodes, "first", { parentId: "bar", beforeId: "folder" })).toEqual({ ok: true, value: null });
});

it("guards BookmarkPopover Escape against IME/defaultPrevented/external modal traps and skips microtask focus restore during active traps", async () => {
  function TrapModal() {
    const ref = useFocusTrap(true);
    return (
      <div ref={ref} role="dialog" aria-modal="true" aria-label="External modal" tabIndex={-1}>
        <input aria-label="Trap input" />
      </div>
    );
  }
  const docSpy = vi.fn();
  document.addEventListener("keydown", docSpy);
  try {
    const view = render(<BrowserBookmarksSettings />);
    const trigger = await screen.findByRole("button", { name: "New folder" });
    fireEvent.click(trigger);
    const input = screen.getByLabelText("Folder name");

    // IME composing Escape must not close popover or bubble to document listener
    docSpy.mockClear();
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "Bookmark" })).toBeTruthy();
    expect(docSpy).not.toHaveBeenCalled();

    // defaultPrevented Escape must not close popover
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { input.dispatchEvent(prevented); });
    expect(screen.getByRole("dialog", { name: "Bookmark" })).toBeTruthy();

    // External modal focus trap suppresses popover capture Escape, focusin dismissal, and microtask focus steal
    view.rerender(
      <>
        <BrowserBookmarksSettings />
        <TrapModal />
      </>,
    );
    const trapInput = screen.getByLabelText("Trap input");
    fireEvent.focusIn(trapInput);
    expect(screen.getByRole("dialog", { name: "Bookmark" })).toBeTruthy();
    fireEvent.keyDown(trapInput, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Bookmark" })).toBeTruthy();

    // Unmounting popover while trap is active must not steal focus back to trigger
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => { trapInput.focus(); });
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(trapInput);
  } finally {
    document.removeEventListener("keydown", docSpy);
  }
});
