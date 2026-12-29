/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserBookmarkLibrary, BrowserBookmarkLibraryBookmark } from "../desktop/runtime";
import { BrowserBookmarkButton } from "./BrowserBookmarkButton";

const action = vi.hoisted(() => vi.fn());
vi.mock("../desktop/runtime", () => ({ browserBookmarkLibraryAction: action }));
vi.mock("../i18n", () => ({ useI18n: () => ({ locale: "en-US", formatMessage: ({ id }: { id: string }) => id }) }));
const url = "https://example.test/guide";
const bookmark: BrowserBookmarkLibraryBookmark = { kind: "bookmark", id: "stable", title: "Guide", url, createdAt: 1, editable: true };
const library: BrowserBookmarkLibrary = { bookmarks: [], folders: [], tree: [], defaultFolderId: null, defaultFolderChildrenEditable: true };
const props = { url, title: bookmark.title, library, visible: true };
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
beforeEach(() => {
  action.mockReset();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("allows an existing bookmark to be edited in a read-only default folder and never toggles it off", async () => {
  const locked = { ...library, defaultFolderChildrenEditable: false };
  const view = render(<BrowserBookmarkButton {...props} library={null} />);
  expect(button("browser.bookmarks.unavailable").disabled).toBe(true);
  view.rerender(<BrowserBookmarkButton {...props} library={locked} />);
  expect(button("browser.bookmarks.savingNotAllowed").disabled).toBe(true);
  view.rerender(<BrowserBookmarkButton {...props} library={{ ...locked, bookmarks: [bookmark] }} />);
  const edit = button("browser.bookmarks.edit");
  fireEvent.click(edit);
  const name = screen.getByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "Draft" } });
  fireEvent.click(edit);
  expect(document.activeElement).toBe(name);
  expect(action).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Open in new tab" })).toBeNull();
  fireEvent.click(button("Cancel bookmark changes"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

it("offers a retry for an unconfirmed initial save without removing or overwriting an existing bookmark", async () => {
  action.mockResolvedValueOnce({ ok: false, reason: "storage-unavailable" }).mockResolvedValueOnce({ ok: true, value: bookmark });
  render(<BrowserBookmarkButton {...props} />);
  fireEvent.click(button("browser.bookmarks.add"));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
  fireEvent.click(button("Save bookmark changes"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(action.mock.calls).toEqual([
    [{ type: "save", url, title: "Guide" }],
    [{ type: "save", url, title: "Renamed" }],
  ]);
});

it("ignores late saves after a tab is hidden and does not enqueue duplicate saves", async () => {
  let finish!: (result: unknown) => void;
  action.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(<BrowserBookmarkButton {...props} />);
  const add = button("browser.bookmarks.add");
  fireEvent.click(add);
  fireEvent.click(add);
  view.rerender(<BrowserBookmarkButton {...props} visible={false} />);
  await act(async () => finish({ ok: true, value: bookmark }));
  view.rerender(<BrowserBookmarkButton {...props} library={{ ...library, bookmarks: [bookmark] }} />);
  expect(button("browser.bookmarks.edit").getAttribute("aria-expanded")).toBe("false");
  expect(action).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});
