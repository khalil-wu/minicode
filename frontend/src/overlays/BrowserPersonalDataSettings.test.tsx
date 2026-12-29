/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserPersonalDataSettings } from "./BrowserPersonalDataSettings";
import { BrowserBookmarksSettings } from "./BrowserBookmarksSettings";
import { clearDesktopBrowserBookmarks, importDesktopBrowserBookmarks, syncDesktopBrowserBookmarks } from "../panels/browser-bookmarks";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { LanguageProvider } from "../i18n";
import { clearBrowserData } from "../lib/browser-data";
import * as toast from "./ToastContainer";
import { recordQueuedMessageUndo, resetQueuedMessageHistoryForTests, routeQueuedMessageHistory } from "../composer/queued-message-undo";
import type { BrowserContact, BrowserContactSettings, BrowserDataSummary, BrowserDataTimeRange, BrowserPersonalDataState, BrowserSavedPassword } from "../desktop/runtime";

const { records, api, clearBrowsingDataMock, getBrowsingDataSummaryMock, bookmarksStore, bookmarksApi } = vi.hoisted(() => {
  let undoSeq = 0;
  const bookmarksStore = {
    items: [] as Array<{ id: string; title: string; url: string; folder: string; createdAt: number }>,
    listeners: new Set<(items: any[]) => void>(),
    libraryListeners: new Set<(value: any) => void>(),
    adapter: null as null | any,
  };
  const emitBookmarks = () => {
    const snap = bookmarksStore.adapter ? bookmarksStore.adapter.list() : bookmarksStore.items.map(item => ({ ...item }));
    for (const cb of bookmarksStore.listeners) cb(snap);
    const library = bookmarksStore.adapter?.getLibrary() ?? null;
    for (const cb of bookmarksStore.libraryListeners) cb(library);
  };
  const bookmarksApi = {
    bookmarks: vi.fn(async (query?: { text?: string; folder?: string }) => bookmarksStore.adapter ? bookmarksStore.adapter.list(query) : bookmarksStore.items.map(item => ({ ...item }))),
    addBookmark: vi.fn(async (entry: { title?: string; url: string; folder?: string }) => {
      const next = { id: `bm-${bookmarksStore.items.length + 1}`, title: entry.title || entry.url, url: entry.url, folder: entry.folder || "", createdAt: Date.now() };
      bookmarksStore.items = [next, ...bookmarksStore.items.filter(i => !(i.url === next.url && i.folder === next.folder))];
      emitBookmarks();
      return { bookmark: next, bookmarks: bookmarksStore.items.map(i => ({ ...i })) };
    }),
    updateBookmark: vi.fn(async (id: string, patch: { title?: string; url?: string; folder?: string }) => {
      if (bookmarksStore.adapter) { const value = bookmarksStore.adapter.update(id, patch); emitBookmarks(); return value; }
      bookmarksStore.items = bookmarksStore.items.map(item => item.id === id
        ? { ...item, title: patch.title ?? item.title, url: patch.url ?? item.url, folder: patch.folder ?? item.folder }
        : item);
      const updated = bookmarksStore.items.find(i => i.id === id) ?? null;
      emitBookmarks();
      return updated;
    }),
    removeBookmarks: vi.fn(async ({ ids }: { ids: string[] }) => {
      const removeSet = new Set(ids);
      bookmarksStore.items = bookmarksStore.items.filter(i => !removeSet.has(i.id));
      emitBookmarks();
      return ids.length;
    }),
    importBookmarks: vi.fn(async (items: Array<{ title?: string; url: string; folder?: string }>, options?: { source?: string }) => {
      if (bookmarksStore.adapter) { const value = bookmarksStore.adapter.importBookmarks(items, options); if (value.imported) emitBookmarks(); return value; }
      let imported = 0;
      let skippedExisting = 0;
      for (const item of items) {
        const folder = item.folder || "";
        if (!bookmarksStore.items.some(existing => existing.url === item.url && existing.folder === folder)) {
          bookmarksStore.items.push({ id: `imp-${++imported}`, title: item.title || item.url, url: item.url, folder, createdAt: Date.now() });
        } else {
          skippedExisting += 1;
        }
      }
      emitBookmarks();
      return { imported, skippedExisting, skippedInvalid: 0, total: bookmarksStore.items.length, bookmarks: bookmarksStore.items.map(i => ({ ...i })) };
    }),
    clearBookmarks: vi.fn(async () => {
      if (bookmarksStore.adapter) { const value = bookmarksStore.adapter.clear(); if (value) emitBookmarks(); return value; }
      bookmarksStore.items = [];
      emitBookmarks();
      return true;
    }),
    onBookmarksChanged: (cb: (items: any[]) => void) => {
      bookmarksStore.listeners.add(cb);
      return () => { bookmarksStore.listeners.delete(cb); };
    },
    bookmarkLibrary: vi.fn(async () => bookmarksStore.adapter?.getLibrary() ?? null),
    bookmarkAction: vi.fn(async (action: any) => {
      if (!bookmarksStore.adapter) return { ok: false, reason: "storage-unavailable" };
      const result = await bookmarksStore.adapter.action(action);
      if (result.ok) emitBookmarks();
      return result;
    }),
    onBookmarkLibraryChanged: (cb: (value: any) => void) => {
      bookmarksStore.libraryListeners.add(cb);
      return () => { bookmarksStore.libraryListeners.delete(cb); };
    },
  };
  const records = {
    passwords: [] as BrowserSavedPassword[],
    removedPasswords: [] as Array<{ token: string; record: BrowserSavedPassword }>,
    contacts: [] as BrowserContact[],
    available: true,
    passwordAutofillEnabled: true,
    contactAutofillEnabled: true,
  };
  const listPasswords = vi.fn(async () => ({ available: records.available, passwordAutofillEnabled: records.passwordAutofillEnabled,
    contactAutofillEnabled: records.contactAutofillEnabled, items: records.passwords.map(({ id, origin, username }) => ({ id, origin, username })) }));
  const api = { listPasswords,
    getContactSettings: undefined as undefined | (() => Promise<BrowserContactSettings>),
    listContacts: vi.fn(async () => records.contacts),
    getPassword: vi.fn(async ({ id }: { id: string }) => {
      const found = records.passwords.find(item => item.id === id)!;
      return { ...found, note: found.note ?? "" };
    }),
    savePassword: vi.fn(async (item: BrowserSavedPassword) => {
      const existing = item.id ? records.passwords.find(saved => saved.id === item.id) : undefined;
      const next: BrowserSavedPassword = {
        ...item,
        id: item.id || "added",
        note: item.note ?? existing?.note ?? "",
      };
      records.passwords = [...records.passwords.filter(saved => saved.id !== next.id), next];
    }),
    removePassword: vi.fn(async ({ id }: { id: string }) => {
      const found = records.passwords.find(item => item.id === id);
      records.passwords = records.passwords.filter(item => item.id !== id);
      if (!found) return undefined;
      const undoToken = `undo-${++undoSeq}`;
      records.removedPasswords.push({ token: undoToken, record: { ...found, note: found.note ?? "" } });
      return { id: found.id, origin: found.origin, username: found.username, undoToken };
    }),
    undoRemovePassword: vi.fn(async (request?: { token?: string }) => {
      const idx = request?.token
        ? records.removedPasswords.findIndex(entry => entry.token === request.token)
        : records.removedPasswords.length - 1;
      if (idx < 0) throw new Error("There is no removed password to restore.");
      const [{ record }] = records.removedPasswords.splice(idx, 1);
      records.passwords = [...records.passwords, { ...record }];
      return { id: record.id, origin: record.origin, username: record.username };
    }),
    saveContact: vi.fn(async (item: BrowserContact) => { records.contacts = [...records.contacts.filter(saved => saved.id !== item.id), { ...item, id: item.id || "added" }]; }),
    removeContact: vi.fn(async ({ id }: { id: string }) => { records.contacts = records.contacts.filter(item => item.id !== id); }),
    setAutofillSettings: vi.fn(async (patch: { passwordAutofillEnabled?: boolean; contactAutofillEnabled?: boolean }): Promise<Partial<BrowserPersonalDataState> | undefined> => {
      Object.assign(records, patch);
      return { available: records.available, passwordAutofillEnabled: records.passwordAutofillEnabled, contactAutofillEnabled: records.contactAutofillEnabled };
    }),
  };
  const clearBrowsingDataMock = vi.fn(async () => true);
  const getBrowsingDataSummaryMock = vi.fn(async (timeRange: BrowserDataTimeRange = "lastHour"): Promise<BrowserDataSummary> => ({
    history: timeRange === "lastHour" ? { firstSite: "hour.example", siteCount: 1 } : { firstSite: "hour.example", siteCount: 3 },
    siteData: { siteCount: 2 },
    cache: { sizeBytes: 2048 },
    downloads: { count: timeRange === "lastHour" ? 1 : 4 },
    capabilities: { history: true, siteData: true, cache: true, downloads: true, formData: true, siteSettings: true },
  }));
  return { records, api, clearBrowsingDataMock, getBrowsingDataSummaryMock, bookmarksStore, bookmarksApi };
});
vi.mock("../desktop/runtime", async (load) => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  desktop: () => ({ preferences: sidebarWidthHost, browserPersonalData: api, browser: bookmarksApi, embeddedBrowser: { clearBrowsingData: clearBrowsingDataMock, getBrowsingDataSummary: getBrowsingDataSummaryMock } }),
  browserBookmarksList: () => bookmarksApi.bookmarks(),
  browserBookmarkAdd: (entry: { title?: string; url: string; folder?: string }) => bookmarksApi.addBookmark(entry),
  browserBookmarkUpdate: (id: string, patch: { title?: string; url?: string; folder?: string }) => bookmarksApi.updateBookmark(id, patch),
  browserBookmarksRemove: (ids: string[]) => bookmarksApi.removeBookmarks({ ids }),
  browserBookmarksImport: (items: Array<{ title?: string; url: string; folder?: string }>, options?: { source?: string }) => bookmarksApi.importBookmarks(items, options),
  browserBookmarksClear: () => bookmarksApi.clearBookmarks(),
  browserBookmarkLibraryGet: () => bookmarksApi.bookmarkLibrary(),
  browserBookmarkLibraryAction: (action: unknown) => bookmarksApi.bookmarkAction(action),
  onDesktopBrowserBookmarkLibraryChanged: (cb: (value: any) => void) => bookmarksApi.onBookmarkLibraryChanged(cb),
  onDesktopBrowserBookmarksChanged: (cb: (items: any[]) => void) => bookmarksApi.onBookmarksChanged(cb),
  embeddedBrowserClearBrowsingData: (...args: Parameters<typeof clearBrowsingDataMock>) => clearBrowsingDataMock(...args),
  embeddedBrowserGetBrowsingDataSummary: (...args: Parameters<typeof getBrowsingDataSummaryMock>) => getBrowsingDataSummaryMock(...args),
}));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));

beforeEach(() => {
  vi.clearAllMocks();
  api.getContactSettings = undefined;
  records.passwords = []; records.removedPasswords = []; records.contacts = [];
  records.available = true; records.passwordAutofillEnabled = true; records.contactAutofillEnabled = true;
});
afterEach(() => {
  cleanup();
  resetQueuedMessageHistoryForTests();
  vi.useRealTimers();
});
const breadcrumb = (current: string) => <nav>{current}</nav>;

it("keeps passwords out of the list and fetches the secret only after opening password details then editing", async () => {
  records.passwords = [{ id: "saved", origin: "https://example.test", username: "fixture-user", password: "fixture-secret" }];
  render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  const entry = await screen.findByRole("button", { name: "example.test fixture-user" });
  expect(api.getPassword).not.toHaveBeenCalled();
  expect(screen.queryByDisplayValue("fixture-secret")).toBeNull();
  fireEvent.click(entry);
  const details = await screen.findByRole("dialog", { name: "密码详情" });
  expect(api.getPassword).toHaveBeenCalledTimes(1);
  expect(api.getPassword).toHaveBeenCalledWith({ id: "saved" });
  expect(details.querySelector('input[type="password"]')).toHaveProperty("value", "fixture-secret");
  expect(within(details).getByText("未添加备注")).toBeTruthy();

  fireEvent.click(within(details).getByRole("button", { name: "编辑", exact: true }));
  const dialog = await screen.findByRole("dialog", { name: "编辑密码" });
  expect(api.getPassword).toHaveBeenCalledTimes(1);
  expect(dialog.querySelector('input[type="password"]')).toHaveProperty("value", "fixture-secret");
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "updated-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(api.savePassword).toHaveBeenCalledWith({ id: "saved", origin: "https://example.test", username: "fixture-user", password: "updated-secret", note: "" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑密码" })).toBeNull());
  const refreshedDetails = await screen.findByRole("dialog", { name: "密码详情" });
  fireEvent.click(within(refreshedDetails).getByRole("button", { name: "完成", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("retains the owner's password draft and actual storage error after a failed save", async () => {
  api.savePassword.mockRejectedValueOnce(new Error("OS encryption failed"));
  render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));
  fireEvent.change(screen.getByLabelText("网站"), { target: { value: "https://example.test" } });
  fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "fixture-user" } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "fixture-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  expect((await screen.findByRole("alert")).textContent).toContain("OS encryption failed");
  expect(screen.getByLabelText("密码")).toHaveProperty("value", "fixture-secret");
  expect(screen.getByRole("dialog", { name: "添加密码" })).toBeTruthy();
});

it("contact edits save all actual address fields and the autofill switch uses native settings", async () => {
  records.contacts = [{ id: "contact", fullName: "Fixture Contact", organization: "", addressLine1: "123 Test St", addressLine2: "", city: "Test City", region: "", postalCode: "12345", country: "US", email: "contact@example.test", phone: "123456789" }];
  render(<BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />);
  fireEvent.click(await screen.findByRole("switch", { name: "保存并填写地址" }));
  await waitFor(() => expect(api.setAutofillSettings).toHaveBeenCalledWith({ contactAutofillEnabled: false }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "保存并填写地址" }).getAttribute("aria-checked")).toBe("false"));
  expect(api.listPasswords).toHaveBeenCalledOnce();
  expect(api.listContacts).toHaveBeenCalledOnce();
  fireEvent.click(await screen.findByRole("button", { name: "Fixture Contact 123 Test St · Test City · contact@example.test · 123456789", exact: true }));
  await screen.findByRole("dialog", { name: "编辑地址" });
  fireEvent.change(screen.getByLabelText("城市"), { target: { value: "Updated City" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(api.saveContact).toHaveBeenCalledWith({ ...records.contacts[0], city: "Updated City" }));
});

it("applies only the acknowledged flag, recovers missing or failed receipts, and ignores legacy password directories", async () => {
  records.passwords = [{ id: "saved", origin: "https://example.test", username: "fixture-user", password: "fixture-secret" }];
  render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  const row = await screen.findByRole("button", { name: "example.test fixture-user" });
  const toggle = screen.getByRole("switch", { name: "自动填充密码" });
  api.setAutofillSettings.mockRejectedValueOnce(new Error("EACCES: write failed"));
  fireEvent.click(toggle);
  expect((await screen.findByRole("alert")).textContent).toContain("write failed");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  api.setAutofillSettings.mockResolvedValueOnce({ available: true, passwordAutofillEnabled: false, contactAutofillEnabled: true, items: [] });
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(api.listPasswords).toHaveBeenCalledOnce();
  expect(document.body.contains(row)).toBe(true);
  api.setAutofillSettings.mockResolvedValueOnce(undefined);
  fireEvent.click(toggle);
  await waitFor(() => expect(api.listPasswords).toHaveBeenCalledTimes(2));
  expect((await screen.findByRole("switch")).getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["read", "switch", "receipt"] as const)("clears password rows after a denied %s and focuses the storage warning", async operation => {
  records.passwords = [{ id: "saved", origin: "https://example.test", username: "fixture-user", password: "fixture-secret" }];
  const view = render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  const row = await screen.findByRole("button", { name: "example.test fixture-user" });
  const target = operation === "read" ? row : screen.getByRole("switch");
  const denial = new Error("The operating system's secure storage is unavailable.");
  if (operation === "read") api.getPassword.mockRejectedValueOnce(denial);
  else if (operation === "switch") api.setAutofillSettings.mockRejectedValueOnce(denial);
  else api.setAutofillSettings.mockResolvedValueOnce({ available: false });
  target.focus();
  fireEvent.click(target);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("操作系统安全存储不可用");
  expect(document.activeElement).toBe(alert);
  expect(screen.queryByText("fixture-user")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(api.listPasswords).toHaveBeenCalledOnce();
  view.rerender(<BrowserPersonalDataSettings section="passwords" active={false} breadcrumb={breadcrumb} />);
  view.rerender(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  expect(await screen.findByRole("button", { name: "example.test fixture-user" })).toBeTruthy();
  expect(api.listPasswords).toHaveBeenCalledTimes(2);
});

it("a late autofill receipt cannot reopen a denied page after it is hidden", async () => {
  let reply!: (result: Partial<BrowserPersonalDataState>) => void;
  api.setAutofillSettings.mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
  const view = render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  fireEvent.click(await screen.findByRole("switch"));
  view.rerender(<BrowserPersonalDataSettings section="passwords" active={false} breadcrumb={breadcrumb} />);
  records.available = false;
  view.rerender(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  await screen.findByRole("alert");
  await act(async () => reply({ available: true, passwordAutofillEnabled: false }));
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("操作系统安全存储不可用");
});

it("opens the contact snapshot once, rechecks on return and drops cached addresses on denial", async () => {
  const contact = { id: "fixture", fullName: "Recheck Contact", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "", phone: "" };
  api.getContactSettings = vi.fn(async () => ({
    available: records.available, contactAutofillEnabled: false, contacts: records.available ? [contact] : [],
  }));
  const view = render(<BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />);
  await screen.findByRole("button", { name: "Recheck Contact" });
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  expect(api.getContactSettings).toHaveBeenCalledOnce();
  view.rerender(<BrowserPersonalDataSettings section="contacts" active={false} breadcrumb={breadcrumb} />);
  records.available = false;
  view.rerender(<BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />);
  await screen.findByText("操作系统安全存储不可用，无法管理浏览器个人数据。");
  expect(screen.queryByText("Recheck Contact")).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(api.getContactSettings).toHaveBeenCalledTimes(2);
  expect(api.listContacts).not.toHaveBeenCalled();
  expect(api.listPasswords).not.toHaveBeenCalled();
});

it("unavailable OS encryption exposes an explicit unavailable state and never reads contacts or invents records", async () => {
  records.available = false;
  render(<BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />);
  await screen.findByText("操作系统安全存储不可用，无法管理浏览器个人数据。");
  expect(api.listContacts).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "添加", exact: true })).toBeNull();
});


it.each(["passwords", "contacts"] as const)("preserves an unsaved %s editor while another settings page is visible", async section => {
  const view = render(<BrowserPersonalDataSettings section={section} active breadcrumb={breadcrumb} />);
  fireEvent.click(await screen.findByRole("button", {name: "添加", exact: true}));
  const field = section === "passwords" ? "用户名" : "姓名";
  fireEvent.change(screen.getByLabelText(field), {target: {value: "Unsaved personal draft"}});
  view.rerender(<BrowserPersonalDataSettings section={section} active={false} breadcrumb={breadcrumb} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  const reads = api.listPasswords.mock.calls.length;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(api.listPasswords).toHaveBeenCalledTimes(reads);
  view.rerender(<BrowserPersonalDataSettings section={section} active breadcrumb={breadcrumb} />);
  expect(screen.getByLabelText(field)).toHaveProperty("value", "Unsaved personal draft");
  expect(api.savePassword).not.toHaveBeenCalled();
  expect(api.saveContact).not.toHaveBeenCalled();
});

it("retires a pending password read when the settings page is hidden", async () => {
  records.passwords = [{id: "saved", origin: "https://example.test", username: "fixture-user", password: "fixture-secret"}];
  let release!: (value: BrowserSavedPassword) => void;
  api.getPassword.mockReturnValueOnce(new Promise(resolve => {release = resolve;}));
  const view = render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  fireEvent.click(await screen.findByRole("button", {name: "example.test fixture-user"}));
  view.rerender(<BrowserPersonalDataSettings section="passwords" active={false} breadcrumb={breadcrumb} />);
  await act(async () => release(records.passwords[0]));
  view.rerender(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  await screen.findByRole("button", {name: "example.test fixture-user"});
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "添加", exact: true}));
  expect(screen.getByLabelText("密码")).toHaveProperty("value", "");
});

it("recovers dialog focus and closes with Escape without dismissing outer settings when saving a duplicate password fails via Electron IPC", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  try {
    records.passwords = [{ id: "existing", origin: "https://audit.invalid", username: "audit-fixture", password: "original-secret" }];
    // Emulate a stale list snapshot / concurrent external write so Save exercises Electron IPC duplicate rejection recovery.
    api.listPasswords.mockResolvedValueOnce({ available: true, passwordAutofillEnabled: true, contactAutofillEnabled: true, items: [] });
    let rejectSave!: (reason: Error) => void;
    api.savePassword.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject; }));
    const onSettingsEscape = vi.fn();

    const OuterSettings = () => {
      const pageRef = useRef<HTMLDivElement>(null);
      useFocusTrap(true);
      useEscapeKey(onSettingsEscape, true, pageRef);
      return (
        <div ref={pageRef} tabIndex={-1}>
          <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
        </div>
      );
    };

    render(<OuterSettings />);
    const addButton = await screen.findByRole("button", { name: "添加", exact: true });
    addButton.focus();
    fireEvent.click(addButton);

    const dialog = await screen.findByRole("dialog", { name: "添加密码" });
    const siteInput = screen.getByLabelText("网站") as HTMLInputElement;
    const usernameInput = screen.getByLabelText("用户名") as HTMLInputElement;
    const passwordInput = screen.getByLabelText("密码") as HTMLInputElement;
    fireEvent.change(siteInput, { target: { value: "https://audit.invalid" } });
    fireEvent.change(usernameInput, { target: { value: "audit-fixture" } });
    fireEvent.change(passwordInput, { target: { value: "candidate-secret" } });

    const saveButton = screen.getByRole("button", { name: "保存", exact: true });
    saveButton.focus();
    fireEvent.click(saveButton);

    // Emulate Electron dropping focus onto body while the Save button is disabled during IPC.
    saveButton.blur();
    fireEvent.focusOut(dialog, { relatedTarget: null });
    await Promise.resolve();
    expect(document.activeElement).not.toBe(document.body);

    // While saving is in flight, Escape must not close the dialog or cancel submission.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "添加密码" })).toBeTruthy();

    await act(async () => {
      rejectSave(new Error("Error invoking remote method 'minicode:browserPersonalData:savePassword': Error: A password for this website and username already exists."));
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("该网站和用户名已保存过密码。");
    expect(alert.textContent).not.toContain("Error invoking remote method");
    expect(alert.textContent).not.toContain("minicode:browserPersonalData");
    expect(siteInput.value).toBe("https://audit.invalid");
    expect(passwordInput.value).toBe("candidate-secret");
    expect(siteInput.getAttribute("aria-invalid")).toBe("true");
    expect(siteInput.getAttribute("aria-describedby")).toBe(alert.id);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(siteInput);

    // Escape closes only the personal-data editor directly and does not trigger outer settings close.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加密码" })).toBeNull());
    expect(onSettingsEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(addButton);
    expect(records.passwords).toEqual([{ id: "existing", origin: "https://audit.invalid", username: "audit-fixture", password: "original-secret" }]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([true, false])("recovers focus and preserves a new contact draft on save failure, access revoked = %s", async revoked => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  try {
    let rejectContact!: (reason: Error) => void;
    api.saveContact.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectContact = reject; }));
    const onSettingsEscape = vi.fn();

    const OuterSettings = () => {
      const pageRef = useRef<HTMLDivElement>(null);
      useFocusTrap(true);
      useEscapeKey(onSettingsEscape, true, pageRef);
      return (
        <div ref={pageRef} tabIndex={-1}>
          <BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />
        </div>
      );
    };

    render(<OuterSettings />);
    const addButton = await screen.findByRole("button", { name: "添加", exact: true });
    addButton.focus();
    fireEvent.click(addButton);

    const dialog = await screen.findByRole("dialog", { name: "添加地址" });
    const nameInput = screen.getByLabelText("姓名") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Unsaved Contact" } });

    const saveButton = screen.getByRole("button", { name: "保存", exact: true });
    saveButton.focus();
    fireEvent.click(saveButton);
    // Double submit while busy must be ignored.
    fireEvent.submit(dialog.querySelector("form")!);
    expect(api.saveContact).toHaveBeenCalledTimes(1);

    saveButton.blur();
    fireEvent.focusOut(dialog, { relatedTarget: null });
    await Promise.resolve();
    expect(document.activeElement).not.toBe(document.body);

    await act(async () => {
      rejectContact(new Error("Error invoking remote method 'minicode:browserPersonalData:saveContact': Error: " +
        (revoked ? "The operating system's secure storage is unavailable." : "Disk full")));
    });

    const alert = await screen.findByRole("alert");
    if (revoked) expect(alert.textContent).toBe("操作系统安全存储不可用，无法保存更改。");
    else expect(alert.textContent).toContain("Disk full");
    expect(alert.textContent).not.toContain("Error invoking remote method");
    expect(nameInput.value).toBe("Unsaved Contact");
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加地址" })).toBeNull());
    expect(onSettingsEscape).not.toHaveBeenCalled();
    if (revoked) {
      expect(document.body.contains(addButton)).toBe(false);
      expect(document.activeElement).toBe(screen.getByRole("alert"));
    } else {
      expect(document.activeElement).toBe(addButton);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("localizes unsupported scheme and credentialed URL validation errors without leaking Electron IPC wrappers", async () => {
  render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));

  const siteInput = screen.getByLabelText("网站") as HTMLInputElement;
  const passwordInput = screen.getByLabelText("密码") as HTMLInputElement;
  fireEvent.change(siteInput, { target: { value: "ftp://audit.invalid" } });
  fireEvent.change(passwordInput, { target: { value: "audit-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));

  const ftpAlert = await screen.findByRole("alert");
  expect(ftpAlert.textContent).toBe("网站地址仅支持 http:// 或 https:// 协议。");
  expect(ftpAlert.textContent).not.toContain("Error invoking remote method");
  expect(ftpAlert.textContent).not.toContain("minicode:browserPersonalData");
  expect(siteInput.getAttribute("aria-invalid")).toBe("true");
  expect(siteInput.getAttribute("aria-describedby")).toBe(ftpAlert.id);
  expect(siteInput.value).toBe("ftp://audit.invalid");
  expect(document.activeElement).toBe(siteInput);
  expect(api.savePassword).not.toHaveBeenCalled();

  fireEvent.change(siteInput, { target: { value: "https://user:pass@audit.invalid" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  const credAlert = await screen.findByRole("alert");
  expect(credAlert.textContent).toBe("网站地址不能包含用户名或密码。");
  expect(api.savePassword).not.toHaveBeenCalled();

  // Also verify IPC fallback translation if a valid-looking submission reaches backend validation.
  api.savePassword.mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:browserPersonalData:savePassword': Error: Password websites must use HTTP or HTTPS."));
  fireEvent.change(siteInput, { target: { value: "https://audit.invalid" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  const backendAlert = await screen.findByRole("alert");
  expect(backendAlert.textContent).toBe("网站地址仅支持 http:// 或 https:// 协议。");
  expect(backendAlert.textContent).not.toContain("Error invoking remote method");
});

describe("clearBrowserData dialog and localization", () => {
  it("supports time ranges, 6 categories with summaries, empty-selection blocking, cancel, and failure preservation", async () => {
    const toastSpy = vi.spyOn(toast, "pushToast");
    render(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);

    // 1. Open dialog, verify defaults (lastHour + 4 categories), switch time range, cancel -> zero clears
    const cancelPromise = clearBrowserData();
    expect(await clearBrowserData()).toBe(false);
    expect(await clearBrowserData("cookies")).toBe(false);
    const dialog = await screen.findByRole("dialog", { name: "清除浏览数据" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: "最近 1 小时" }).getAttribute("aria-pressed")).toBe("true");
    expect((within(dialog).getByLabelText(/浏览历史/) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText(/Cookie 和网站数据/) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText(/缓存的图片和文件/) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText(/下载历史记录/) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText(/自动填充表单数据/) as HTMLInputElement).checked).toBe(false);
    expect((within(dialog).getByLabelText(/网站设置/) as HTMLInputElement).checked).toBe(false);
    await within(dialog).findByText("来自 hour.example");
    await within(dialog).findByText("当前共有 2 个网站的 Cookie");
    await within(dialog).findByText("当前缓存大小：2 kB");
    await within(dialog).findByText("1 条下载记录");

    fireEvent.click(within(dialog).getByRole("button", { name: "所有时间" }));
    await waitFor(() => expect(getBrowsingDataSummaryMock).toHaveBeenCalledWith("allTime"));
    await within(dialog).findByText("来自 hour.example + 另外 2 个网站");
    await within(dialog).findByText("4 条下载记录");

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(await cancelPromise).toBe(false);
    expect(clearBrowsingDataMock).not.toHaveBeenCalled();

    // 2. Empty selection disables submit button; unavailable formData capability disables row
    getBrowsingDataSummaryMock.mockResolvedValueOnce({
      history: { firstSite: null, siteCount: 0 },
      siteData: { siteCount: 0 },
      cache: { sizeBytes: 0 },
      downloads: { count: 0 },
      capabilities: { history: true, siteData: true, cache: true, downloads: true, formData: false, siteSettings: true },
    });
    const emptyPromise = clearBrowserData();
    const dialog2 = await screen.findByRole("dialog", { name: "清除浏览数据" });
    await within(dialog2).findByText("未访问任何网站");
    await waitFor(() => expect((within(dialog2).getByLabelText(/自动填充表单数据/) as HTMLInputElement).disabled).toBe(true));
    for (const label of [/浏览历史/, /Cookie 和网站数据/, /缓存的图片和文件/, /下载历史记录/]) {
      fireEvent.click(within(dialog2).getByLabelText(label));
    }
    expect((within(dialog2).getByRole("button", { name: "删除数据" }) as HTMLButtonElement).disabled).toBe(true);

    // 3. Submit failure keeps dialog open with alert and never emits success toast
    clearBrowsingDataMock.mockRejectedValueOnce(new Error("EACCES: history locked"));
    fireEvent.click(within(dialog2).getByLabelText(/浏览历史/));
    fireEvent.click(within(dialog2).getByRole("button", { name: "删除数据" }));
    const errAlert = await within(dialog2).findByRole("alert");
    expect(errAlert.textContent).toContain("无法清除浏览数据");
    expect(errAlert.textContent).toContain("EACCES: history locked");
    expect(toastSpy).not.toHaveBeenCalledWith(expect.any(String), "success");
    expect(screen.getByRole("dialog", { name: "清除浏览数据" })).toBeTruthy();

    // 4. Retry with siteData also selected -> expands cookies + siteData for lastHour and closes on success
    fireEvent.click(within(dialog2).getByLabelText(/Cookie 和网站数据/));
    fireEvent.click(within(dialog2).getByRole("button", { name: "删除数据" }));
    expect(await emptyPromise).toBe(true);
    expect(clearBrowsingDataMock).toHaveBeenLastCalledWith({
      dataTypes: ["history", "cookies", "siteData"],
      timeRange: "lastHour",
    });
    expect(toastSpy).toHaveBeenCalledWith("已清除所选浏览数据", "success");
    toastSpy.mockRestore();
  });

  it("localizes both multi-scope dialog and single-category clear confirmations completely in English", async () => {
    const toastSpy = vi.spyOn(toast, "pushToast");
    const langView = render(<LanguageProvider locale="en-US"><div /></LanguageProvider>);
    const hasCjk = (text: string) => /[\u4e00-\u9fff]/.test(text);

    // Full dialog in en-US
    const multiPromise = clearBrowserData();
    const dialog = await screen.findByRole("dialog", { name: "Clear browsing data" });
    expect(hasCjk(dialog.textContent || "")).toBe(false);
    expect(within(dialog).getByRole("button", { name: "Last hour" }).getAttribute("aria-pressed")).toBe("true");
    await within(dialog).findByText("From hour.example");
    await within(dialog).findByText("Cookies currently stored for 2 sites");
    await within(dialog).findByText("1 download");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete data" }));
    expect(await multiPromise).toBe(true);
    expect(toastSpy).toHaveBeenCalledWith("Selected browsing data cleared", "success");

    // Single category clear confirmation in en-US
    const singlePromise = clearBrowserData("cookies");
    const confirmDialog = await screen.findByRole("dialog", { name: "Clear Cookies" });
    expect(hasCjk(confirmDialog.textContent || "")).toBe(false);
    expect(confirmDialog.textContent).toContain("Clear Cookies in the in-app browser?");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Clear" }));
    expect(await singlePromise).toBe(true);
    expect(clearBrowsingDataMock).toHaveBeenLastCalledWith({ dataTypes: ["cookies"], timeRange: "allTime" });
    expect(toastSpy).toHaveBeenCalledWith("Browser cookies cleared", "success");

    // Reset global locale back to default zh-CN cleanly
    langView.rerender(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);
    toastSpy.mockRestore();
  });

  it("W5FE2-01: keeps dialog usable on summary failure without false clear error, preserves checks on range switch, and supports retry", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const toastSpy = vi.spyOn(toast, "pushToast");
    const langView = render(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);
    try {
      // 1. Initial summary failure in zh-CN: dialog still opens with non-blocking warning, never says "无法清除浏览数据", and Delete remains usable
      getBrowsingDataSummaryMock.mockRejectedValueOnce(new Error("EIO: summary store unreadable"));
      const degradedPromise = clearBrowserData();
      const degradedDialog = await screen.findByRole("dialog", { name: "清除浏览数据" });
      const warning = await within(degradedDialog).findByRole("status");
      expect(warning.textContent).toContain("无法加载浏览数据摘要");
      expect(warning.textContent).not.toContain("无法清除浏览数据");
      expect((within(degradedDialog).getByLabelText(/浏览历史/) as HTMLInputElement).disabled).toBe(false);
      expect((within(degradedDialog).getByRole("button", { name: "删除数据" }) as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(within(degradedDialog).getByRole("button", { name: "删除数据" }));
      expect(await degradedPromise).toBe(true);
      expect(clearBrowsingDataMock).toHaveBeenLastCalledWith({
        dataTypes: ["history", "cookies", "siteData", "cache", "downloads"],
        timeRange: "lastHour",
      });

      // 2. Initial summary failure in en-US: localized non-blocking summary warning + Retry recovers counts cleanly
      langView.rerender(<LanguageProvider locale="en-US"><div /></LanguageProvider>);
      getBrowsingDataSummaryMock.mockRejectedValueOnce(new Error("EIO: summary store unreadable"));
      const enPromise = clearBrowserData();
      const enDialog = await screen.findByRole("dialog", { name: "Clear browsing data" });
      const enWarning = await within(enDialog).findByRole("status");
      expect(enWarning.textContent).toContain("Could not load browsing data summary");
      expect(enWarning.textContent).not.toContain("Unable to clear browsing data");
      fireEvent.click(within(enDialog).getByRole("button", { name: "Retry" }));
      await within(enDialog).findByText("From hour.example");
      fireEvent.click(within(enDialog).getByRole("button", { name: "Cancel" }));
      expect(await enPromise).toBe(false);

      // 3. Switching range into a summary failure keeps Delete button & checkboxes usable and offers Retry
      langView.rerender(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);
      const openPromise = clearBrowserData();
      const dialog = await screen.findByRole("dialog", { name: "清除浏览数据" });
      await within(dialog).findByText("来自 hour.example");

      getBrowsingDataSummaryMock.mockRejectedValueOnce(new Error("EIO: allTime summary failed"));
      fireEvent.click(within(dialog).getByRole("button", { name: "所有时间" }));
      const rangeStatus = await within(dialog).findByRole("status");
      expect(rangeStatus.textContent).toContain("无法加载浏览数据摘要");
      expect((within(dialog).getByRole("button", { name: "删除数据" }) as HTMLButtonElement).disabled).toBe(false);
      expect((within(dialog).getByLabelText(/浏览历史/) as HTMLInputElement).disabled).toBe(false);

      // 4. Retry reloads summary cleanly, and Cancel performs zero extra clears
      const clearCallsBeforeCancel = clearBrowsingDataMock.mock.calls.length;
      fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
      await within(dialog).findByText("来自 hour.example + 另外 2 个网站");
      fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
      expect(await openPromise).toBe(false);
      expect(clearBrowsingDataMock).toHaveBeenCalledTimes(clearCallsBeforeCancel);
    } finally {
      langView.rerender(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);
      toastSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

it("blocks malformed ContactEditor emails on add and edit without invoking IPC, preserves drafts, focuses email, and allows valid/empty emails", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  try {
    records.contacts = [{
      id: "c-existing",
      fullName: "Existing User",
      organization: "",
      addressLine1: "100 Main",
      addressLine2: "",
      city: "Beijing",
      region: "",
      postalCode: "",
      country: "CN",
      email: "existing@example.test",
      phone: "",
    }];

    render(<BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />);

    // 1. Add path with invalid email blocks IPC, focuses email, preserves draft, then valid email saves.
    fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));
    const nameInput = screen.getByLabelText("姓名") as HTMLInputElement;
    const emailInput = screen.getByLabelText("电子邮箱") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "R59 Owned Contact" } });
    fireEvent.change(emailInput, { target: { value: "not-an-email" } });
    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("请输入有效的电子邮箱地址。");
    expect(api.saveContact).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "添加地址" })).toBeTruthy();
    expect(nameInput.value).toBe("R59 Owned Contact");
    expect(emailInput.value).toBe("not-an-email");
    expect(emailInput.getAttribute("aria-invalid")).toBe("true");
    expect(emailInput.getAttribute("aria-describedby")).toBe(alert.id);
    expect(document.activeElement).toBe(emailInput);

    fireEvent.change(emailInput, { target: { value: "r59@example.invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
    await waitFor(() => expect(api.saveContact).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加地址" })).toBeNull());
    expect(records.contacts.find(c => c.fullName === "R59 Owned Contact")?.email).toBe("r59@example.invalid");

    // 2. Edit path rejects invalid email without corrupting existing record, then accepts cleared empty email.
    fireEvent.click(await screen.findByRole("button", { name: "Existing User 100 Main · Beijing · existing@example.test" }));
    const editEmailInput = screen.getByLabelText("电子邮箱") as HTMLInputElement;
    fireEvent.change(editEmailInput, { target: { value: "broken@invalid@email" } });
    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));

    const editAlert = await screen.findByRole("alert");
    expect(editAlert.textContent).toBe("请输入有效的电子邮箱地址。");
    expect(api.saveContact).toHaveBeenCalledTimes(1);
    expect(editEmailInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(editEmailInput);
    expect(records.contacts.find(c => c.id === "c-existing")?.email).toBe("existing@example.test");

    fireEvent.change(editEmailInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
    await waitFor(() => expect(api.saveContact).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑地址" })).toBeNull());
    expect(records.contacts.find(c => c.id === "c-existing")?.email).toBe("");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("restores focus to the originating password row or menu trigger after async details/edit load, Escape, failure, or row removal", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  try {
    records.passwords = [
      { id: "r59-pw", origin: "https://r59-zh.invalid", username: "r59-fixture", password: "secret-value" },
    ];
    let resolveRead!: (value: BrowserSavedPassword) => void;
    let rejectRead!: (reason: Error) => void;

    render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
    const rowButton = await screen.findByRole("button", { name: "r59-zh.invalid r59-fixture" }) as HTMLButtonElement;

    // 1. Row click with async getPassword disables the row button (dropping browser focus to body);
    // plain Escape from Password Details must restore focus to the row button, never document.body.
    api.getPassword.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    rowButton.focus();
    fireEvent.click(rowButton);
    expect(rowButton.disabled).toBe(true);
    rowButton.disabled = false;
    rowButton.blur();
    rowButton.disabled = true;
    expect(document.activeElement).toBe(document.body);

    await act(async () => resolveRead(records.passwords[0]));
    await screen.findByRole("dialog", { name: "密码详情" });

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "密码详情" })).toBeNull());
    expect(document.activeElement).toBe(rowButton);

    // 2. Details -> Edit -> real save failure -> Escape returns to Details, then Escape returns to the row button.
    api.savePassword.mockRejectedValueOnce(new Error("EISDIR: illegal operation on a directory"));
    fireEvent.click(rowButton);
    const detailsDialog = await screen.findByRole("dialog", { name: "密码详情" });
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "编辑", exact: true }));
    await screen.findByRole("dialog", { name: "编辑密码" });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "updated-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
    await screen.findByRole("alert");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑密码" })).toBeNull());
    await screen.findByRole("dialog", { name: "密码详情" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "密码详情" })).toBeNull());
    expect(document.activeElement).toBe(rowButton);

    // 3. Menu -> Edit -> Escape restores focus to the row's More actions trigger.
    const menuTrigger = screen.getByRole("button", { name: "密码操作：https://r59-zh.invalid" });
    menuTrigger.focus();
    fireEvent.click(menuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    await screen.findByRole("dialog", { name: "编辑密码" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑密码" })).toBeNull());
    expect(document.activeElement).toBe(menuTrigger);

    // 4. Async getPassword rejection before opening dialog restores focus instead of leaving activeElement on body.
    api.getPassword.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    rowButton.focus();
    fireEvent.click(rowButton);
    rowButton.disabled = false;
    rowButton.blur();
    rowButton.disabled = true;
    expect(document.activeElement).toBe(document.body);
    // A recoverable read error leaves a focus target. Revocation removes
    // the row and focuses the storage warning, covered separately above.
    await act(async () => rejectRead(new Error("Temporary read error")));
    await screen.findByRole("alert");
    expect(document.activeElement).toBe(rowButton);

    // 5. If the inspected row vanishes before close, focus falls back to the Add button instead of body.
    fireEvent.click(rowButton);
    await screen.findByRole("dialog", { name: "密码详情" });
    records.passwords = [];
    const addButton = screen.getByRole("button", { name: "添加", exact: true });
    rowButton.disabled = true;
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "密码详情" })).toBeNull());
    expect(document.activeElement).toBe(addButton);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("requires confirmation before deleting a contact in both locales, preserves focus/records on cancel or failure, and deletes only after confirm", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  try {
    records.contacts = [
      { id: "c1", fullName: "Alpha Contact", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "", phone: "" },
      { id: "c2", fullName: "Beta Contact", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "", phone: "" },
    ];
    const onSettingsEscape = vi.fn();
    const Wrapper = ({ locale }: { locale: "zh-CN" | "en-US" }) => {
      const pageRef = useRef<HTMLDivElement>(null);
      useFocusTrap(true);
      useEscapeKey(onSettingsEscape, true, pageRef);
      return (
        <LanguageProvider locale={locale}>
          <div ref={pageRef} tabIndex={-1}>
            <BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />
          </div>
        </LanguageProvider>
      );
    };

    const view = render(<Wrapper locale="zh-CN" />);
    const alphaMenuTrigger = await screen.findByRole("button", { name: "联系信息操作：Alpha Contact" });
    alphaMenuTrigger.focus();
    fireEvent.click(alphaMenuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));

    const confirmDialog = await screen.findByRole("dialog", { name: "删除地址" });
    expect(confirmDialog.textContent).toContain("此地址将从此设备中删除。");
    expect(api.removeContact).not.toHaveBeenCalled();

    // Cancel preserves contact and restores focus to menu trigger.
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "删除地址" })).toBeNull());
    expect(api.removeContact).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(alphaMenuTrigger);
    expect(records.contacts).toHaveLength(2);

    // Escape closes only confirmation dialog without dismissing outer settings.
    fireEvent.click(alphaMenuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await screen.findByRole("dialog", { name: "删除地址" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "删除地址" })).toBeNull());
    expect(onSettingsEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(alphaMenuTrigger);
    expect(api.removeContact).not.toHaveBeenCalled();

    // Failed removeContact keeps dialog open with alert and retains record until explicit retry succeeds.
    api.removeContact.mockRejectedValueOnce(new Error("EACCES: locked"));
    fireEvent.click(alphaMenuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    const confirmForDelete = await screen.findByRole("dialog", { name: "删除地址" });
    fireEvent.click(within(confirmForDelete).getByRole("button", { name: "删除", exact: true }));
    expect((await within(confirmForDelete).findByRole("alert")).textContent).toContain("EACCES: locked");
    expect(records.contacts).toHaveLength(2);

    fireEvent.click(within(confirmForDelete).getByRole("button", { name: "删除", exact: true }));
    await waitFor(() => expect(api.removeContact).toHaveBeenCalledWith({ id: "c1" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "删除地址" })).toBeNull());
    expect(records.contacts.map(c => c.id)).toEqual(["c2"]);

    // Verify English locale confirmation copy and deletion flow.
    view.rerender(<Wrapper locale="en-US" />);
    const betaMenuTrigger = await screen.findByRole("button", { name: "Contact info actions for Beta Contact" });
    fireEvent.click(betaMenuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const enDialog = await screen.findByRole("dialog", { name: "Delete address" });
    expect(enDialog.textContent).toContain("This address will be deleted from this device.");
    expect(api.removeContact).toHaveBeenCalledTimes(2);
    fireEvent.click(within(enDialog).getByRole("button", { name: "Delete", exact: true }));
    await waitFor(() => expect(api.removeContact).toHaveBeenLastCalledWith({ id: "c2" }));
    await waitFor(() => expect(records.contacts).toEqual([]));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("displays recognizable summaries and action aria-labels for all ten single-field contact variants in Chinese and English", async () => {
  const empty = { fullName: "", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "", phone: "" };
  const samples = [
    { id: "f-org", field: "organization", value: "Acme Org" },
    { id: "f-addr2", field: "addressLine2", value: "Floor 9" },
    { id: "f-city", field: "city", value: "Hangzhou" },
    { id: "f-region", field: "region", value: "Zhejiang" },
    { id: "f-zip", field: "postalCode", value: "310000" },
    { id: "f-country", field: "country", value: "CN" },
    { id: "f-addr1", field: "addressLine1", value: "100 Main Rd" },
    { id: "f-name", field: "fullName", value: "Lin Wei" },
    { id: "f-email", field: "email", value: "lin@example.test" },
    { id: "f-phone", field: "phone", value: "13800138000" },
  ] as const;

  records.contacts = samples.map(({ id, field, value }) => ({ ...empty, id, [field]: value }));
  const view = render(<LanguageProvider locale="zh-CN"><BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} /></LanguageProvider>);

  for (const { value } of samples) {
    const actionBtn = await screen.findByRole("button", { name: `联系信息操作：${value}` });
    expect(actionBtn).toBeTruthy();
    const editBtn = actionBtn.previousElementSibling as HTMLButtonElement;
    expect(editBtn.getAttribute("aria-label")).toContain(value);
    expect(editBtn.textContent).toContain(value);
  }

  view.rerender(<LanguageProvider locale="en-US"><BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} /></LanguageProvider>);
  for (const { value } of samples) {
    expect(await screen.findByRole("button", { name: `Contact info actions for ${value}` })).toBeTruthy();
  }
});

it("distinguishes initial storage load failures from OS secure-storage unavailability on both tabs and locales", async () => {
  for (const section of ["passwords", "contacts"] as const) {
    for (const locale of ["zh-CN", "en-US"] as const) {
      api.listPasswords.mockRejectedValueOnce(new Error("error:1C800064:Provider routines::bad decrypt"));
      const view = render(
        <LanguageProvider locale={locale}>
          <BrowserPersonalDataSettings section={section} active breadcrumb={breadcrumb} />
        </LanguageProvider>,
      );
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("bad decrypt");
      expect(screen.queryByText("操作系统安全存储不可用，无法管理浏览器个人数据。")).toBeNull();
      expect(screen.queryByText(/Operating system secure storage is unavailable/)).toBeNull();
      expect(screen.queryByRole("button", { name: locale === "zh-CN" ? "添加" : "Add", exact: true })).toBeNull();

      // When backend recovers and page re-activates, normal records load cleanly.
      view.rerender(
        <LanguageProvider locale={locale}>
          <BrowserPersonalDataSettings section={section} active={false} breadcrumb={breadcrumb} />
        </LanguageProvider>,
      );
      view.rerender(
        <LanguageProvider locale={locale}>
          <BrowserPersonalDataSettings section={section} active breadcrumb={breadcrumb} />
        </LanguageProvider>,
      );
      expect(await screen.findByRole("button", { name: locale === "zh-CN" ? "添加" : "Add", exact: true })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      view.unmount();
    }
  }
});

it("supports multiline password notes in add/details/edit with 900/1000 counter limits and show-more expansion", async () => {
  render(<LanguageProvider locale="zh-CN"><BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} /></LanguageProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));
  const addDialog = await screen.findByRole("dialog", { name: "添加密码" });

  fireEvent.change(within(addDialog).getByLabelText("网站"), { target: { value: "https://notes.example" } });
  fireEvent.change(within(addDialog).getByLabelText("用户名"), { target: { value: "alice" } });
  fireEvent.change(within(addDialog).getByLabelText("密码"), { target: { value: "s3cr3t!" } });

  const addNote = within(addDialog).getByLabelText("备注") as HTMLTextAreaElement;
  fireEvent.change(addNote, { target: { value: "a".repeat(899) } });
  expect(within(addDialog).queryByText("899/1000")).toBeNull();

  fireEvent.change(addNote, { target: { value: "a".repeat(900) } });
  expect(within(addDialog).getByText("900/1000")).toBeTruthy();
  expect(within(addDialog).getByText("备注最多支持 1000 个字符。")).toBeTruthy();

  fireEvent.change(addNote, { target: { value: "a".repeat(1001) } });
  expect(within(addDialog).getByText("1001/1000")).toBeTruthy();
  expect(within(addDialog).getByText("备注不能超过 1000 个字符。")).toBeTruthy();
  expect(within(addDialog).getByRole("button", { name: "保存", exact: true })).toHaveProperty("disabled", true);

  const multilineLong = "Line 1  \nLine 2\nLine 3\nLine 4";
  fireEvent.change(addNote, { target: { value: multilineLong } });
  const saveBtn = within(addDialog).getByRole("button", { name: "保存", exact: true }) as HTMLButtonElement;
  expect(saveBtn.disabled).toBe(false);
  fireEvent.click(saveBtn);

  await waitFor(() => expect(api.savePassword).toHaveBeenCalledWith({
    id: "",
    origin: "https://notes.example",
    username: "alice",
    password: "s3cr3t!",
    note: multilineLong,
  }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加密码" })).toBeNull());

  // Open Details -> read-only multiline note collapses with "显示更多", expands when clicked.
  fireEvent.click(await screen.findByRole("button", { name: "notes.example alice" }));
  const details = await screen.findByRole("dialog", { name: "密码详情" });
  const noteBox = within(details).getByRole("textbox", { name: "备注" });
  expect(noteBox.getAttribute("aria-readonly")).toBe("true");
  expect(noteBox.textContent).toBe(multilineLong);
  const showMoreBtn = within(details).getByRole("button", { name: "显示更多" });
  fireEvent.click(showMoreBtn);
  expect(within(details).queryByRole("button", { name: "显示更多" })).toBeNull();

  // Edit username only -> existing note is preserved; then clear note explicitly -> persisted as "".
  fireEvent.click(within(details).getByRole("button", { name: "编辑", exact: true }));
  const editDialog = await screen.findByRole("dialog", { name: "编辑密码" });
  expect((within(editDialog).getByLabelText("备注") as HTMLTextAreaElement).value).toBe(multilineLong);
  fireEvent.change(within(editDialog).getByLabelText("用户名"), { target: { value: "alice-updated" } });
  fireEvent.click(within(editDialog).getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(api.savePassword).toHaveBeenLastCalledWith({
    id: "added",
    origin: "https://notes.example",
    username: "alice-updated",
    password: "s3cr3t!",
    note: multilineLong,
  }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑密码" })).toBeNull());

  const updatedDetails = await screen.findByRole("dialog", { name: "密码详情" });
  fireEvent.click(within(updatedDetails).getByRole("button", { name: "编辑", exact: true }));
  const clearEditDialog = await screen.findByRole("dialog", { name: "编辑密码" });
  fireEvent.change(within(clearEditDialog).getByLabelText("备注"), { target: { value: "" } });
  fireEvent.click(within(clearEditDialog).getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(api.savePassword).toHaveBeenLastCalledWith({
    id: "added",
    origin: "https://notes.example",
    username: "alice-updated",
    password: "s3cr3t!",
    note: "",
  }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑密码" })).toBeNull());
  const emptyDetails = await screen.findByRole("dialog", { name: "密码详情" });
  expect(within(emptyDetails).getByText("未添加备注")).toBeTruthy();
});

it("toggles password visibility in add, details, and edit dialogs without leaking state across hide/reopen or triggering extra IPC", async () => {
  records.passwords = [{ id: "vis-1", origin: "https://vis.example", username: "u", password: "top-secret", note: "hint" }];
  const view = render(<LanguageProvider locale="en-US"><BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} /></LanguageProvider>);

  // Add dialog visibility toggle
  fireEvent.click(await screen.findByRole("button", { name: "Add", exact: true }));
  const addDialog = await screen.findByRole("dialog", { name: "Add password" });
  const addPw = within(addDialog).getByLabelText("Password") as HTMLInputElement;
  expect(addPw.type).toBe("password");
  fireEvent.change(addPw, { target: { value: "typed-secret" } });
  const addToggle = within(addDialog).getByRole("button", { name: "Show password" });
  fireEvent.click(addToggle);
  expect(addPw.type).toBe("text");
  expect(addPw.value).toBe("typed-secret");
  expect(within(addDialog).getByRole("button", { name: "Hide password" }).getAttribute("aria-pressed")).toBe("true");
  expect(api.getPassword).not.toHaveBeenCalled();
  expect(api.savePassword).not.toHaveBeenCalled();

  // Hiding settings page resets visibility back to masked when reopened.
  view.rerender(<LanguageProvider locale="en-US"><BrowserPersonalDataSettings section="passwords" active={false} breadcrumb={breadcrumb} /></LanguageProvider>);
  view.rerender(<LanguageProvider locale="en-US"><BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} /></LanguageProvider>);
  const reopenedPw = within(await screen.findByRole("dialog", { name: "Add password" })).getByLabelText("Password") as HTMLInputElement;
  expect(reopenedPw.type).toBe("password");
  fireEvent.click(within(screen.getByRole("dialog", { name: "Add password" })).getByRole("button", { name: "Cancel", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Details & Edit visibility toggles
  fireEvent.click(await screen.findByRole("button", { name: "vis.example u" }));
  const details = await screen.findByRole("dialog", { name: "Password details" });
  const detailPw = within(details).getByLabelText("Password") as HTMLInputElement;
  expect(detailPw.type).toBe("password");
  fireEvent.click(within(details).getByRole("button", { name: "Show password" }));
  expect(detailPw.type).toBe("text");
  fireEvent.click(within(details).getByRole("button", { name: "Hide password" }));
  expect(detailPw.type).toBe("password");

  fireEvent.click(within(details).getByRole("button", { name: "Edit", exact: true }));
  const editDialog = await screen.findByRole("dialog", { name: "Edit password" });
  const editPw = within(editDialog).getByLabelText("Password") as HTMLInputElement;
  expect(editPw.type).toBe("password");
  fireEvent.click(within(editDialog).getByRole("button", { name: "Show password" }));
  expect(editPw.type).toBe("text");
  expect(editPw.value).toBe("top-secret");
  expect(api.getPassword).toHaveBeenCalledTimes(1);
});

it("shows a 5000ms Undo toast on password deletion, restores via IPC, and routes non-editable Mod+Z without touching queue undo", async () => {
  const queueUndo = vi.fn(async () => {});
  recordQueuedMessageUndo({ ownerId: "conv-1", expiresAfterMs: 30000, undo: queueUndo, redo: async () => {} });

  records.passwords = [
    { id: "pw-1", origin: "https://undo.example", username: "bob", password: "secret-password", note: "remember" },
  ];
  render(<LanguageProvider locale="zh-CN"><BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} /></LanguageProvider>);
  const menuBtn = await screen.findByRole("button", { name: "密码操作：https://undo.example" });

  // Delete via ContextMenu -> toast shows with 5000ms duration and Undo restores via undoRemovePassword.
  fireEvent.click(menuBtn);
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
  await screen.findByText("密码已删除");
  expect(records.passwords).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "撤销" }));
  await waitFor(() => expect(api.undoRemovePassword).toHaveBeenCalledWith({ token: "undo-1" }));
  await screen.findByRole("button", { name: "undo.example bob" });
  expect(screen.queryByText("密码已删除")).toBeNull();
  expect(queueUndo).not.toHaveBeenCalled();

  // Delete from Details dialog, test non-editable Mod+Z vs input Mod+Z, and test 5000ms toast dismissal.
  fireEvent.click(screen.getByRole("button", { name: "undo.example bob" }));
  const details = await screen.findByRole("dialog", { name: "密码详情" });
  fireEvent.click(within(details).getByRole("button", { name: "删除", exact: true }));
  await screen.findByText("密码已删除");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "密码详情" })).toBeNull());

  // Pressing Mod+Z while search input is focused must NOT trigger password undo or queue undo.
  const searchInput = screen.getByRole("textbox", { name: "搜索 密码管理器" });
  searchInput.focus();
  fireEvent.keyDown(searchInput, { key: "z", metaKey: true });
  expect(api.undoRemovePassword).toHaveBeenCalledTimes(1);

  // Transient undo failure surfaces alert without faking restore, then explicit retry succeeds.
  api.undoRemovePassword.mockRejectedValueOnce(new Error("EIO: disk busy"));
  fireEvent.click(screen.getByRole("button", { name: "撤销" }));
  expect((await screen.findByRole("alert")).textContent).toContain("EIO: disk busy");
  expect(records.passwords).toEqual([]);

  // Focusing a non-editable container and routing global Mod+Z / undo-app-action triggers password undo (NOT queue undo).
  searchInput.blur();
  (document.body as HTMLElement).focus();
  expect(routeQueuedMessageHistory("undo")).toBe("handled");
  await waitFor(() => expect(api.undoRemovePassword).toHaveBeenCalledTimes(3));
  await screen.findByRole("button", { name: "undo.example bob" });
  expect(queueUndo).not.toHaveBeenCalled();

  // Delete once more and test keyboard Mod+Z dispatch as well as 5000ms toast dismissal.
  fireEvent.click(screen.getByRole("button", { name: "密码操作：https://undo.example" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
  await screen.findByText("密码已删除");
  fireEvent.keyDown(document, { key: "z", metaKey: true });
  await waitFor(() => expect(api.undoRemovePassword).toHaveBeenCalledTimes(4));
  await screen.findByRole("button", { name: "undo.example bob" });
  expect(queueUndo).not.toHaveBeenCalled();

  // Verify 5000ms toast auto-dismiss timer cleanly.
  fireEvent.click(screen.getByRole("button", { name: "密码操作：https://undo.example" }));
  const menuDelete = await screen.findByRole("menuitem", { name: "删除" });
  vi.useFakeTimers();
  fireEvent.click(menuDelete);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.getByText("密码已删除")).toBeTruthy();
  act(() => { vi.advanceTimersByTime(4999); });
  expect(screen.getByText("密码已删除")).toBeTruthy();
  act(() => { vi.advanceTimersByTime(1); });
  expect(screen.queryByText("密码已删除")).toBeNull();
});

it("moves focus to the first password result on Enter when matched and provides a search clear button", async () => {
  records.passwords = [
    { id: "p-alpha", origin: "https://alpha.example", username: "alpha-user", password: "p1" },
    { id: "p-beta", origin: "https://beta.example", username: "beta-user", password: "p2" },
  ];

  const view = render(<LanguageProvider locale="zh-CN"><BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} /></LanguageProvider>);
  const searchInput = await screen.findByRole("textbox", { name: "搜索 密码管理器" }) as HTMLInputElement;
  expect(screen.queryByRole("button", { name: "清除搜索" })).toBeNull();

  // Empty query Enter stays in search input.
  searchInput.focus();
  fireEvent.keyDown(searchInput, { key: "Enter" });
  expect(document.activeElement).toBe(searchInput);

  // Matching query shows clear button; composing Enter stays in search input; ordinary Enter focuses first match without getPassword.
  fireEvent.change(searchInput, { target: { value: "beta" } });
  const clearBtn = screen.getByRole("button", { name: "清除搜索" });
  fireEvent.keyDown(searchInput, { key: "Enter", isComposing: true });
  expect(document.activeElement).toBe(searchInput);
  fireEvent.keyDown(searchInput, { key: "Enter", keyCode: 229 });
  expect(document.activeElement).toBe(searchInput);

  fireEvent.keyDown(searchInput, { key: "Enter" });
  const betaRow = screen.getByRole("button", { name: "beta.example beta-user" });
  expect(document.activeElement).toBe(betaRow);
  expect(api.getPassword).not.toHaveBeenCalled();
  expect(api.savePassword).not.toHaveBeenCalled();

  // Clicking clear button empties query, restores full list, focuses search input, and hides clear button.
  fireEvent.click(clearBtn);
  expect(searchInput.value).toBe("");
  expect(document.activeElement).toBe(searchInput);
  expect(screen.queryByRole("button", { name: "清除搜索" })).toBeNull();
  expect(screen.getByRole("button", { name: "alpha.example alpha-user" })).toBeTruthy();

  // English locale non-matching query still shows Clear search button and keeps focus on Enter.
  view.rerender(<LanguageProvider locale="en-US"><BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} /></LanguageProvider>);
  const enSearch = await screen.findByRole("textbox", { name: "Search Password manager" }) as HTMLInputElement;
  fireEvent.change(enSearch, { target: { value: "no-such-site" } });
  enSearch.focus();
  fireEvent.keyDown(enSearch, { key: "Enter" });
  expect(document.activeElement).toBe(enSearch);
  const enClear = screen.getByRole("button", { name: "Clear search" });
  fireEvent.click(enClear);
  expect(enSearch.value).toBe("");
  expect(document.activeElement).toBe(enSearch);
  expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
});

it("enforces missing-TLD blur and submit gating on Add password while allowing localhost and IPv6 origins", async () => {
  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  // 1. Chinese locale: dotless non-local host blur shows missing-TLD suggestion, sets aria-invalid & aria-describedby, disables Save.
  fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));
  const zhSite = screen.getByLabelText("网站") as HTMLInputElement;
  const zhPassword = screen.getByLabelText("密码") as HTMLInputElement;
  fireEvent.change(zhSite, { target: { value: "http://intranet" } });
  fireEvent.blur(zhSite);

  const zhAlert = await screen.findByRole("alert");
  expect(zhAlert.textContent).toBe("添加顶级域名，例如 http://intranet.com");
  expect(zhSite.getAttribute("aria-invalid")).toBe("true");
  expect(zhSite.getAttribute("aria-describedby")).toBe(zhAlert.id);

  fireEvent.change(zhPassword, { target: { value: "secret-123" } });
  const zhSaveBtn = screen.getByRole("button", { name: "保存", exact: true }) as HTMLButtonElement;
  expect(zhSaveBtn.disabled).toBe(true);
  expect(api.savePassword).not.toHaveBeenCalled();

  // Submitting without blur via form still blocks dotless non-local origin cleanly.
  fireEvent.change(zhSite, { target: { value: "http://corpbox" } });
  fireEvent.submit(zhSite.closest("form")!);
  expect((await screen.findByRole("alert")).textContent).toBe("添加顶级域名，例如 http://corpbox.com");
  expect(api.savePassword).not.toHaveBeenCalled();

  // Localhost with port is allowed without a dot and preserves host:port label in the list.
  fireEvent.change(zhSite, { target: { value: "http://localhost:3000" } });
  fireEvent.blur(zhSite);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(zhSite.getAttribute("aria-invalid")).toBeNull();
  expect(zhSaveBtn.disabled).toBe(false);
  fireEvent.click(zhSaveBtn);
  await waitFor(() => expect(api.savePassword).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加密码" })).toBeNull());
  expect(await screen.findByText("localhost:3000")).toBeTruthy();

  // 2. English locale: dotless non-local host shows English suggestion, while http://[::1]:8080 is accepted.
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add", exact: true }));
  const enSite = screen.getByLabelText("Website") as HTMLInputElement;
  const enPassword = screen.getByLabelText("Password") as HTMLInputElement;
  fireEvent.change(enSite, { target: { value: "http://internal" } });
  fireEvent.blur(enSite);

  const enAlert = await screen.findByRole("alert");
  expect(enAlert.textContent).toBe("Add a top-level domain, like http://internal.com");
  expect(enSite.getAttribute("aria-invalid")).toBe("true");
  expect(enSite.getAttribute("aria-describedby")).toBe(enAlert.id);

  fireEvent.change(enPassword, { target: { value: "secret-123" } });
  expect((screen.getByRole("button", { name: "Save", exact: true }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.savePassword).toHaveBeenCalledTimes(1);

  fireEvent.change(enSite, { target: { value: "http://[::1]:8080" } });
  fireEvent.blur(enSite);
  expect(screen.queryByRole("alert")).toBeNull();
  expect((screen.getByRole("button", { name: "Save", exact: true }) as HTMLButtonElement).disabled).toBe(false);
});

it("exposes accessible list and listitem semantics with localized list labels across filtered and empty states", async () => {
  records.passwords = [
    { id: "list-1", origin: "https://alpha.example", username: "user-a", password: "pa" },
    { id: "list-2", origin: "https://beta.example", username: "user-b", password: "pb" },
  ];

  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  const zhList = await screen.findByRole("list", { name: "已保存的密码" });
  expect(within(zhList).getAllByRole("listitem")).toHaveLength(2);

  // Filtered match keeps list/listitem semantics for the remaining entry.
  const zhSearch = screen.getByRole("textbox", { name: "搜索 密码管理器" });
  fireEvent.change(zhSearch, { target: { value: "alpha" } });
  expect(within(screen.getByRole("list", { name: "已保存的密码" })).getAllByRole("listitem")).toHaveLength(1);

  // Activation still fetches the original record ID without extra writes.
  fireEvent.click(screen.getByRole("button", { name: "alpha.example user-a" }));
  await screen.findByRole("dialog", { name: "密码详情" });
  expect(api.getPassword).toHaveBeenCalledWith({ id: "list-1" });
  fireEvent.click(screen.getByRole("button", { name: "完成", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.savePassword).not.toHaveBeenCalled();

  // No-match state hides list and shows empty state.
  fireEvent.change(zhSearch, { target: { value: "nonexistent" } });
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.getByText("没有匹配的密码")).toBeTruthy();

  // English locale exposes localized list aria-label.
  fireEvent.change(zhSearch, { target: { value: "" } });
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  const enList = await screen.findByRole("list", { name: "Saved passwords" });
  expect(within(enList).getAllByRole("listitem")).toHaveLength(2);

  records.passwords = [];
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="passwords" active={false} breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  await screen.findByText("No saved passwords");
  expect(screen.queryByRole("list")).toBeNull();
});

it("keeps website immutable as a site link in Edit, focuses username, allows unchanged Save, and gates empty/duplicate/overlong inputs", async () => {
  records.passwords = [
    { id: "pw-a", origin: "https://site.example", username: "alice", password: "secret-a", note: "existing note" },
    { id: "pw-b", origin: "https://site.example", username: "bob", password: "secret-b", note: "" },
  ];

  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  // Open Edit directly from row menu on alice -> site is rendered as link (no website textbox), username has focus, Save is enabled with 0 changes.
  fireEvent.click(await screen.findByRole("button", { name: "site.example alice" }));
  const details = await screen.findByRole("dialog", { name: "密码详情" });
  fireEvent.click(within(details).getByRole("button", { name: "编辑", exact: true }));
  const editDialog = await screen.findByRole("dialog", { name: "编辑密码" });

  expect(within(editDialog).queryByLabelText("网站")).toBeNull();
  const siteLink = within(editDialog).getByRole("link", { name: "site.example" }) as HTMLAnchorElement;
  expect(siteLink.getAttribute("href")).toBe("https://site.example");
  expect(siteLink.getAttribute("target")).toBe("_blank");

  const usernameInput = within(editDialog).getByLabelText("用户名") as HTMLInputElement;
  expect(document.activeElement).toBe(usernameInput);

  const saveBtn = within(editDialog).getByRole("button", { name: "保存", exact: true }) as HTMLButtonElement;
  expect(saveBtn.disabled).toBe(false);

  // Unchanged save succeeds, closes Edit dialog, and retains exact ID, origin, username, password, note.
  fireEvent.click(saveBtn);
  await waitFor(() => expect(api.savePassword).toHaveBeenCalledWith({
    id: "pw-a",
    origin: "https://site.example",
    username: "alice",
    password: "secret-a",
    note: "existing note",
  }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑密码" })).toBeNull());
  fireEvent.click(within(await screen.findByRole("dialog", { name: "密码详情" })).getByRole("button", { name: "完成", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Duplicate username, empty password, and overlong note remain disabled with errors; switching to English keeps contract.
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "site.example alice" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "Password details" })).getByRole("button", { name: "Edit", exact: true }));
  const enEdit = await screen.findByRole("dialog", { name: "Edit password" });
  const enUser = within(enEdit).getByLabelText("Username") as HTMLInputElement;
  const enPw = within(enEdit).getByLabelText("Password") as HTMLInputElement;
  const enNote = within(enEdit).getByLabelText("Note") as HTMLTextAreaElement;
  const enSave = within(enEdit).getByRole("button", { name: "Save", exact: true }) as HTMLButtonElement;

  fireEvent.change(enUser, { target: { value: "bob" } });
  const dupAlert = await within(enEdit).findByRole("alert");
  expect(dupAlert.textContent).toBe("A password for this website and username is already saved.");
  expect(enUser.getAttribute("aria-invalid")).toBe("true");
  expect(enSave.disabled).toBe(true);

  fireEvent.change(enUser, { target: { value: "alice-v2" } });
  expect(within(enEdit).queryByRole("alert")).toBeNull();
  expect(enSave.disabled).toBe(false);

  fireEvent.change(enPw, { target: { value: "" } });
  expect(enPw.getAttribute("aria-invalid")).toBe("true");
  expect(enSave.disabled).toBe(true);

  fireEvent.change(enPw, { target: { value: "secret-a2" } });
  fireEvent.change(enNote, { target: { value: "n".repeat(1001) } });
  expect(enSave.disabled).toBe(true);

  fireEvent.change(enNote, { target: { value: "updated note" } });
  expect(enSave.disabled).toBe(false);
  fireEvent.click(enSave);
  await waitFor(() => expect(api.savePassword).toHaveBeenLastCalledWith({
    id: "pw-a",
    origin: "https://site.example",
    username: "alice-v2",
    password: "secret-a2",
    note: "updated note",
  }));
});

it("FE-BROWSER-PASSWORD-SEARCH-ESCAPE: clears query, restores full list, blurs search input, and preserves outer settings on ordinary Escape", async () => {
  records.passwords = [
    { id: "p-alpha", origin: "https://alpha.example", username: "alpha-user", password: "secret-alpha" },
    { id: "p-beta", origin: "https://beta.example", username: "beta-user", password: "secret-beta" },
  ];
  const onSettingsEscape = vi.fn();

  const OuterSettings = ({ locale }: { locale: "zh-CN" | "en-US" }) => {
    const pageRef = useRef<HTMLDivElement>(null);
    useFocusTrap(true);
    useEscapeKey(onSettingsEscape, true, pageRef);
    return (
      <LanguageProvider locale={locale}>
        <div ref={pageRef} tabIndex={-1}>
          <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
        </div>
      </LanguageProvider>
    );
  };

  const view = render(<OuterSettings locale="zh-CN" />);
  const searchInput = await screen.findByRole("textbox", { name: "搜索 密码管理器" }) as HTMLInputElement;
  fireEvent.change(searchInput, { target: { value: "alpha" } });
  expect(screen.queryByRole("button", { name: "beta.example beta-user" })).toBeNull();
  expect(screen.getByRole("button", { name: "alpha.example alpha-user" })).toBeTruthy();

  searchInput.focus();
  expect(document.activeElement).toBe(searchInput);

  // Modified and composing Escape do not clear or blur the search input.
  fireEvent.keyDown(searchInput, { key: "Escape", isComposing: true });
  fireEvent.keyDown(searchInput, { key: "Escape", keyCode: 229 });
  expect(searchInput.value).toBe("alpha");
  expect(document.activeElement).toBe(searchInput);
  expect(onSettingsEscape).not.toHaveBeenCalled();

  fireEvent.keyDown(searchInput, { key: "Escape", ctrlKey: true });
  expect(searchInput.value).toBe("alpha");
  expect(document.activeElement).toBe(searchInput);
  onSettingsEscape.mockClear();

  // Ordinary Escape clears query, restores full list, blurs search input, and does not dismiss outer settings.
  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect(searchInput.value).toBe("");
  expect(document.activeElement).not.toBe(searchInput);
  expect(onSettingsEscape).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "alpha.example alpha-user" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "beta.example beta-user" })).toBeTruthy();
  expect(api.getPassword).not.toHaveBeenCalled();
  expect(api.savePassword).not.toHaveBeenCalled();

  // Clear search button still retains its distinct refocus contract, and English Escape works identically.
  view.rerender(<OuterSettings locale="en-US" />);
  const enSearch = await screen.findByRole("textbox", { name: "Search Password manager" }) as HTMLInputElement;
  fireEvent.change(enSearch, { target: { value: "beta" } });
  enSearch.focus();
  fireEvent.keyDown(enSearch, { key: "Escape" });
  expect(enSearch.value).toBe("");
  expect(document.activeElement).not.toBe(enSearch);
  expect(onSettingsEscape).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "alpha.example alpha-user" })).toBeTruthy();

  fireEvent.change(enSearch, { target: { value: "alpha" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(enSearch.value).toBe("");
  expect(document.activeElement).toBe(enSearch);
});

it("FE-BROWSER-PASSWORD-SEARCH-ANNOUNCE: announces localized plural search result counts on count changes for non-empty queries only", async () => {
  records.passwords = [
    { id: "p1", origin: "https://alpha.example", username: "user-one", password: "s1" },
    { id: "p2", origin: "https://beta-one.example", username: "user-beta-one", password: "s2" },
    { id: "p3", origin: "https://beta-two.example", username: "user-two", password: "s3" },
  ];

  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  const zhSearch = await screen.findByRole("textbox", { name: "搜索 密码管理器" }) as HTMLInputElement;
  expect(document.querySelector("[data-password-search-announcer]")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();

  // 3 -> 2 results
  fireEvent.change(zhSearch, { target: { value: "beta" } });
  const zhMulti = await screen.findByRole("alert");
  expect(zhMulti.getAttribute("aria-live")).toBe("polite");
  expect(zhMulti.getAttribute("aria-relevant")).toBe("additions");
  expect(zhMulti.textContent).toBe("找到 2 条结果");

  // 2 -> 1 result
  fireEvent.change(zhSearch, { target: { value: "two" } });
  expect((await screen.findByRole("alert")).textContent).toBe("找到 1 条结果");

  // 1 -> 0 results
  fireEvent.change(zhSearch, { target: { value: "none-match" } });
  expect((await screen.findByRole("alert")).textContent).toBe("未找到密码");

  // Clearing search back to empty stops search announcement.
  fireEvent.change(zhSearch, { target: { value: "" } });
  await waitFor(() => expect(document.querySelector("[data-password-search-announcer]")).toBeNull());

  // English pluralization 3 -> 2 -> 1 -> 0
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  const enSearch = await screen.findByRole("textbox", { name: "Search Password manager" }) as HTMLInputElement;
  fireEvent.change(enSearch, { target: { value: "beta" } });
  expect((await screen.findByRole("alert")).textContent).toBe("2 results found");
  fireEvent.change(enSearch, { target: { value: "two" } });
  expect((await screen.findByRole("alert")).textContent).toBe("1 result found");
  fireEvent.change(enSearch, { target: { value: "none-match" } });
  expect((await screen.findByRole("alert")).textContent).toBe("No passwords found");
  expect(api.getPassword).not.toHaveBeenCalled();
  expect(api.savePassword).not.toHaveBeenCalled();
});

it("FE-BROWSER-PASSWORD-ADD-DUPLICATE-USERNAME: blocks duplicate website+username during input and links to existing PasswordDetailsDialog", async () => {
  records.passwords = [
    { id: "pw-dup", origin: "https://dup.example", username: "alice", password: "stored-secret", note: "kept note" },
  ];

  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));
  const addDialog = await screen.findByRole("dialog", { name: "添加密码" });
  const siteInput = within(addDialog).getByLabelText("网站") as HTMLInputElement;
  const userInput = within(addDialog).getByLabelText("用户名") as HTMLInputElement;
  const pwInput = within(addDialog).getByLabelText("密码") as HTMLInputElement;
  const saveBtn = within(addDialog).getByRole("button", { name: "保存", exact: true }) as HTMLButtonElement;

  fireEvent.change(siteInput, { target: { value: "https://dup.example/login" } });
  fireEvent.change(userInput, { target: { value: "bob" } });
  fireEvent.change(pwInput, { target: { value: "candidate-secret" } });
  expect(saveBtn.disabled).toBe(false);
  expect(userInput.getAttribute("aria-invalid")).toBeNull();
  expect(within(addDialog).queryByRole("link", { name: "查看已有密码" })).toBeNull();

  // Typing existing username disables Save immediately, sets aria-invalid + aria-describedby, and exposes View Existing link.
  fireEvent.change(userInput, { target: { value: "alice" } });
  expect(saveBtn.disabled).toBe(true);
  expect(userInput.getAttribute("aria-invalid")).toBe("true");
  const dupAlert = await within(addDialog).findByRole("alert");
  expect(dupAlert.textContent).toBe("该网站和用户名已保存过密码。");
  expect(userInput.getAttribute("aria-describedby")).toBe(dupAlert.id);
  const viewExistingLink = within(addDialog).getByRole("link", { name: "查看已有密码" });
  expect(viewExistingLink.getAttribute("aria-description")).toContain("alice");
  expect(viewExistingLink.getAttribute("aria-description")).toContain("dup.example");
  expect(api.savePassword).not.toHaveBeenCalled();

  // Changing back to unique username clears duplicate error and hides View Existing link.
  fireEvent.change(userInput, { target: { value: "charlie" } });
  expect(saveBtn.disabled).toBe(false);
  expect(userInput.getAttribute("aria-invalid")).toBeNull();
  expect(within(addDialog).queryByRole("link", { name: "查看已有密码" })).toBeNull();

  // Switching to English and clicking View Existing closes Add and opens real PasswordDetailsDialog for pw-dup.
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  const enAdd = await screen.findByRole("dialog", { name: "Add password" });
  const enUser = within(enAdd).getByLabelText("Username") as HTMLInputElement;
  fireEvent.change(enUser, { target: { value: "alice" } });
  expect((within(enAdd).getByRole("button", { name: "Save", exact: true }) as HTMLButtonElement).disabled).toBe(true);
  const enLink = within(enAdd).getByRole("link", { name: "View existing password" });
  expect(enLink.getAttribute("aria-description")).toContain("alice");
  fireEvent.click(enLink);

  await waitFor(() => expect(api.getPassword).toHaveBeenCalledWith({ id: "pw-dup" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add password" })).toBeNull());
  const details = await screen.findByRole("dialog", { name: "Password details" });
  expect(within(details).getByText("https://dup.example")).toBeTruthy();
  expect(within(details).getByText("alice")).toBeTruthy();
  expect(api.savePassword).not.toHaveBeenCalled();
});

it("FE-BROWSER-PASSWORD-ADD-EMPTY-INVALID: marks empty cleared password aria-invalid on blur without inventing extra error text", async () => {
  records.passwords = [
    { id: "keep-1", origin: "https://keep.example", username: "owner", password: "original-password" },
  ];

  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  for (const [locale, labels] of [
    ["zh-CN", { add: "添加", dialog: "添加密码", site: "网站", user: "用户名", pw: "密码", save: "保存", cancel: "取消" }],
    ["en-US", { add: "Add", dialog: "Add password", site: "Website", user: "Username", pw: "Password", save: "Save", cancel: "Cancel" }],
  ] as const) {
    view.rerender(
      <LanguageProvider locale={locale}>
        <BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />
      </LanguageProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: labels.add, exact: true }));
    const dialog = await screen.findByRole("dialog", { name: labels.dialog });
    const siteInput = within(dialog).getByLabelText(labels.site) as HTMLInputElement;
    const userInput = within(dialog).getByLabelText(labels.user) as HTMLInputElement;
    const pwInput = within(dialog).getByLabelText(labels.pw) as HTMLInputElement;
    const saveBtn = within(dialog).getByRole("button", { name: labels.save, exact: true }) as HTMLButtonElement;

    // Untouched Add dialog keeps aria-invalid unset while required=true and Save is disabled.
    expect(pwInput.required).toBe(true);
    expect(pwInput.getAttribute("aria-invalid")).toBeNull();
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(siteInput, { target: { value: "https://fresh.example" } });
    fireEvent.change(userInput, { target: { value: "new-user" } });
    fireEvent.change(pwInput, { target: { value: "s3cr3t-value" } });
    expect(pwInput.getAttribute("aria-invalid")).toBeNull();
    expect(saveBtn.disabled).toBe(false);

    // Clearing password and blurring triggers explicit aria-invalid="true" with no invented alert text.
    fireEvent.change(pwInput, { target: { value: "" } });
    fireEvent.blur(pwInput);
    expect(pwInput.getAttribute("aria-invalid")).toBe("true");
    expect(saveBtn.disabled).toBe(true);
    expect(within(dialog).queryByRole("alert")).toBeNull();

    // Restoring non-empty password clears aria-invalid and re-enables Save; Cancel preserves saved records.
    fireEvent.change(pwInput, { target: { value: "restored-secret" } });
    expect(pwInput.getAttribute("aria-invalid")).toBeNull();
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: labels.cancel, exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }
  expect(api.savePassword).not.toHaveBeenCalled();
  expect(records.passwords).toEqual([
    { id: "keep-1", origin: "https://keep.example", username: "owner", password: "original-password" },
  ]);
});

it("FE-BROWSER-CONTACT-COUNTRY-CONTROL: uses localized select with disabled divider, refreshes address format, and preserves existing values", async () => {
  records.contacts = [
    {
      id: "c-us",
      fullName: "Alice Legacy",
      organization: "Acme",
      addressLine1: "1 Main St",
      addressLine2: "",
      city: "Seattle",
      region: "WA",
      postalCode: "98101",
      country: "CustomLegacyCountry",
      email: "alice@example.test",
      phone: "5550100",
    },
  ];

  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  // 1. Add Address uses a real <select> with empty option, default CN option, and disabled SPACER divider.
  fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));
  const addDialog = await screen.findByRole("dialog", { name: "添加地址" });
  const countrySelect = within(addDialog).getByLabelText("国家或地区") as HTMLSelectElement;
  expect(countrySelect.tagName).toBe("SELECT");
  const options = Array.from(countrySelect.options);
  expect(options[0].value).toBe("");
  expect(options[1].value).toBe("CN");
  const spacer = options.find(opt => opt.value === "SPACER");
  expect(spacer?.disabled).toBe(true);
  expect(spacer?.textContent).toBe("------");

  // Switching country refreshes field layout/labels in both Chinese and English.
  fireEvent.change(countrySelect, { target: { value: "US" } });
  expect(countrySelect.value).toBe("US");
  expect(addDialog.querySelector('[data-country-format="US"]')).toBeTruthy();
  expect(within(addDialog).getByLabelText("州")).toBeTruthy();

  fireEvent.change(countrySelect, { target: { value: "JP" } });
  expect(countrySelect.value).toBe("JP");
  expect(addDialog.querySelector('[data-country-format="JP"]')).toBeTruthy();
  expect(within(addDialog).getByLabelText("都道府县")).toBeTruthy();

  fireEvent.click(within(addDialog).getByRole("button", { name: "取消", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.saveContact).not.toHaveBeenCalled();

  // 2. Edit preserves legacy free-text country value cleanly and allows switching + saving in en-US.
  view.rerender(
    <LanguageProvider locale="en-US">
      <BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /^Alice Legacy / }));
  const editDialog = await screen.findByRole("dialog", { name: "Edit address" });
  const enSelect = within(editDialog).getByLabelText("Country or region") as HTMLSelectElement;
  expect(enSelect.tagName).toBe("SELECT");
  expect(enSelect.value).toBe("CustomLegacyCountry");
  expect(Array.from(enSelect.options)[1].value).toBe("US");

  fireEvent.change(enSelect, { target: { value: "GB" } });
  expect(editDialog.querySelector('[data-country-format="GB"]')).toBeTruthy();
  expect(within(editDialog).getByLabelText("County")).toBeTruthy();
  expect(within(editDialog).getByLabelText("Postcode")).toBeTruthy();

  fireEvent.click(within(editDialog).getByRole("button", { name: "Save", exact: true }));
  await waitFor(() => expect(api.saveContact).toHaveBeenCalledWith({
    ...records.contacts[0],
    country: "GB",
  }));
});

it("FE-BROWSER-CONTACT-PHONE-MAXLENGTH: enforces maxLength=1000 on phone inputs for both Add and Edit in both locales", async () => {
  records.contacts = [
    {
      id: "c-phone",
      fullName: "Phone Owner",
      organization: "",
      addressLine1: "",
      addressLine2: "",
      city: "",
      region: "",
      postalCode: "",
      country: "US",
      email: "",
      phone: "123-456-7890",
    },
  ];

  const view = render(
    <LanguageProvider locale="zh-CN">
      <BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />
    </LanguageProvider>,
  );

  for (const [locale, labels] of [
    ["zh-CN", { add: "添加", addTitle: "添加地址", editTitle: "编辑地址", phone: "电话号码", cancel: "取消" }],
    ["en-US", { add: "Add", addTitle: "Add address", editTitle: "Edit address", phone: "Phone number", cancel: "Cancel" }],
  ] as const) {
    view.rerender(
      <LanguageProvider locale={locale}>
        <BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />
      </LanguageProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: labels.add, exact: true }));
    const addDialog = await screen.findByRole("dialog", { name: labels.addTitle });
    const addPhone = within(addDialog).getByLabelText(labels.phone) as HTMLInputElement;
    expect(addPhone.type).toBe("tel");
    expect(addPhone.maxLength).toBe(1000);
    expect(addPhone.getAttribute("maxlength")).toBe("1000");
    fireEvent.change(addPhone, { target: { value: "9".repeat(1000) } });
    expect(addPhone.value).toHaveLength(1000);
    fireEvent.click(within(addDialog).getByRole("button", { name: labels.cancel, exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(await screen.findByRole("button", { name: /^Phone Owner / }));
    const editDialog = await screen.findByRole("dialog", { name: labels.editTitle });
    const editPhone = within(editDialog).getByLabelText(labels.phone) as HTMLInputElement;
    expect(editPhone.type).toBe("tel");
    expect(editPhone.maxLength).toBe(1000);
    expect(editPhone.getAttribute("maxlength")).toBe("1000");
    expect(editPhone.value).toBe("123-456-7890");
    fireEvent.click(within(editDialog).getByRole("button", { name: labels.cancel, exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }

  expect(api.saveContact).not.toHaveBeenCalled();
  expect(records.contacts[0].phone).toBe("123-456-7890");
});

it("W4FE2-03: renders malformed saved password origins without crashing and guards missing contact on context-menu edit", async () => {
  records.passwords = [
    { id: "bad-origin", origin: "not-a-valid-url", username: "u1", password: "p1" },
    { id: "local-port", origin: "http://localhost:5173", username: "u2", password: "p2" },
  ];
  const view = render(<BrowserPersonalDataSettings section="passwords" active breadcrumb={breadcrumb} />);
  expect(await screen.findByText("not-a-valid-url")).toBeTruthy();
  expect(screen.getByText("localhost:5173")).toBeTruthy();

  records.contacts = [{
    id: "vanishing-contact",
    fullName: "Ephemeral Contact",
    organization: "",
    addressLine1: "1 Main St",
    addressLine2: "",
    city: "Metro",
    region: "",
    postalCode: "10001",
    country: "US",
    email: "ephemeral@example.test",
    phone: "555-0100",
  }];
  view.rerender(<BrowserPersonalDataSettings section="contacts" active breadcrumb={breadcrumb} />);
  const actionsBtn = await screen.findByRole("button", { name: "联系信息操作：Ephemeral Contact" });
  fireEvent.click(actionsBtn);
  const editMenuItem = await screen.findByRole("menuitem", { name: "编辑" });
  // Simulate external deletion before clicking Edit in the open context menu.
  records.contacts = [];
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(() => fireEvent.click(editMenuItem)).not.toThrow();
});

it("DESK-018: the source bookmark UI and legacy import/clear helpers persist through the production desktop store", async () => {
  localStorage.clear();
  const desktopPath = decodeURIComponent(new URL("../../../desktop/browser-bookmarks.js", import.meta.url).pathname.replace(/^\/@fs/, ""));
  const desktopRequire = createRequire(desktopPath);
  const nodeModule = desktopRequire("node:module") as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
  const nodeFs = desktopRequire("node:fs") as typeof import("node:fs");
  const nodeOs = desktopRequire("node:os") as typeof import("node:os");
  const originalLoad = nodeModule._load;
  nodeModule._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "electron") return { app: { getPath: () => nodeOs.tmpdir(), getLocale: () => "zh-CN" } };
    if (request === "write-file-atomic") {
      try { return originalLoad.call(this, request, parent, isMain); }
      catch { return { sync: (file: string, data: string) => nodeFs.writeFileSync(file, data) }; }
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let native!: { init(file: string): void; action(value: unknown): Promise<any>; list(query?: unknown): any[]; add(entry: unknown): any; update(id: string, patch: unknown): any; importBookmarks(items: unknown[], options?: unknown): any; clear(): boolean; getLibrary(): any; flushSync(): boolean };
  try { native = desktopRequire(desktopPath); }
  finally { nodeModule._load = originalLoad; }
  const directory = mkdtempSync(join(tmpdir(), "minicode-bookmark-owner-"));
  const file = join(directory, "browser-bookmarks.json");
  const originalRuntime = window.__MINICODE_RUNTIME__;
  bookmarksStore.adapter = native;

  try {
    native.init(file);
    const originalBookmark = native.add({ id: "bm-1", title: "Original Docs", url: "https://docs.example.com/", folder: "Work", addedAt: 1000 });
    const workFolderId = native.getLibrary().folders.find((item: any) => item.title === "Work").id;
    expect(native.getLibrary().bookmarks.map((item: any) => item.title)).toEqual(["Original Docs"]);
    expect(native.getLibrary().tree[0].children?.[0]?.title).toBe("Bookmarks bar");
    history.replaceState(null, "", "/");
    window.__MINICODE_RUNTIME__ = { desktop: { browser: bookmarksApi } } as never;
    render(<LanguageProvider locale="zh-CN"><BrowserBookmarksSettings active /></LanguageProvider>);
    await screen.findByRole("button", { name: "新建文件夹" });
    fireEvent.click(await screen.findByRole("button", { name: "Work", exact: true }));
    expect(await screen.findByRole("link", { name: "Original Docs" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "管理 Original Docs" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Edited Docs Title" } });
    fireEvent.click(screen.getByRole("button", { name: "保存对书签所做的更改" }));
    await waitFor(() => expect(bookmarksApi.bookmarkAction).toHaveBeenCalledWith({ type: "update", id: originalBookmark.id, title: "Edited Docs Title", expectedUrl: originalBookmark.url }));
    expect(await screen.findByRole("link", { name: "Edited Docs Title" })).toBeTruthy();
    await syncDesktopBrowserBookmarks();
    expect(JSON.parse(nodeFs.readFileSync(file, "utf8")).version).toBe(2);
    native.init(file);
    expect(native.getLibrary().bookmarks[0].folderId).toBe(workFolderId);
    expect(native.list().map(item => item.title)).toContain("Edited Docs Title");
    expect((await importDesktopBrowserBookmarks([{ title: "Imported Guide", url: "https://guide.example.com/", folder: "Ref" }]))?.imported).toBe(1);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索书签" }), { target: { value: "Imported Guide" } });
    expect(await screen.findByRole("link", { name: "Imported Guide" })).toBeTruthy();
    expect(native.list().map(item => item.title)).toContain("Imported Guide");
    expect(await clearDesktopBrowserBookmarks()).toBe(true);
    expect(native.list()).toEqual([]);
    expect(native.getLibrary().bookmarks).toEqual([]);
    expect(await syncDesktopBrowserBookmarks()).toEqual([]);
    native.init(file);
    expect(native.list()).toEqual([]);
    expect(bookmarksApi.bookmarkAction).toHaveBeenCalledWith({ type: "update", id: originalBookmark.id, title: "Edited Docs Title", expectedUrl: originalBookmark.url });
  } finally {
    cleanup();
    bookmarksStore.adapter = null;
    window.__MINICODE_RUNTIME__ = originalRuntime;
    native.init("");
    rmSync(directory, { recursive: true, force: true });
  }
});

it("B40-W1: shows 49173 descriptions and provides a working Retry button after initial load failure on both tabs and locales", async () => {
  for (const section of ["passwords", "contacts"] as const) {
    for (const locale of ["zh-CN", "en-US"] as const) {
      api.listPasswords.mockRejectedValueOnce(new Error("transient database lock"));
      const view = render(
        <LanguageProvider locale={locale}>
          <BrowserPersonalDataSettings section={section} active breadcrumb={breadcrumb} />
        </LanguageProvider>,
      );
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("transient database lock");
      const expectedDescription = section === "passwords"
        ? (locale === "en-US" ? "Add, delete, and edit saved passwords" : "添加、删除和编辑已保存的密码")
        : (locale === "en-US" ? "Add, delete, and edit saved addresses, phone numbers, and email addresses" : "添加、删除和编辑已保存的地址、电话号码和电子邮箱地址");
      expect(screen.getByText(expectedDescription)).toBeTruthy();

      const retryButton = screen.getByRole("button", { name: locale === "en-US" ? "Retry" : "重试" });
      fireEvent.click(retryButton);
      expect(await screen.findByRole("button", { name: locale === "en-US" ? "Add" : "添加", exact: true })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      view.unmount();
    }
  }
  const reset = render(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);
  reset.unmount();
});
