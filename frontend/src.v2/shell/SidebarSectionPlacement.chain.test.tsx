/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } from "../composer/queued-message-undo";
import { SIDEBAR_SECTIONS_EVENT } from "../protocol/thread-metadata";
import { useAppStore } from "../stores";
import { ConversationsTab } from "./ConversationsTab";

const host = vi.hoisted(() => ({ desktop: vi.fn(), sessionId: "owner" }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: host.sessionId }) }));
vi.mock("../desktop/runtime", () => ({ desktop: host.desktop, isDesktop: () => false, runtime: () => undefined }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const sections = ["First", "Middle", "Last"].map(name => ({ id: `id-${name}`, name, item_keys: [], appearance: null }));
const writes: { method: string; url: URL; body?: unknown }[] = [];

beforeEach(() => {
  writes.length = 0;
  host.desktop.mockReset();
  host.sessionId = "owner";
  resetQueuedMessageHistoryForTests();
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (!init.method) return Response.json({ sections });
    writes.push({ method: init.method, url, body: init.body && JSON.parse(String(init.body)) });
    return Response.json({ section: { id: `created-${writes.length}` } });
  });
  useAppStore.setState({ appMode: "cowork", isConnected: true, conversationId: "reader", draft: "Keep me",
    conversations: [{ id: "reader", title: "Reader", updatedAt: "2026-12-12" }], recentWorkspaces: [] });
});

afterEach(() => {
  act(() => document.querySelector<HTMLButtonElement>(".mc-sidebar-rename-close")?.click());
  cleanup();
  resetQueuedMessageHistoryForTests();
  vi.unstubAllGlobals();
});

async function save(name: string) {
  const input = await screen.findByRole("textbox", { name: "分区名称" });
  fireEvent.change(input, { target: { value: name } });
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

it("uses the invoking section id across a new projection, undo and redo", async () => {
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Middle 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "新建分区" }));
  await screen.findByRole("dialog", { name: "新建分区" });
  act(() => window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, { detail: [sections[1], sections[2], sections[0]] })));
  await save("  Insert  ");
  expect(writes).toHaveLength(1);
  expect(writes[0].method).toBe("POST");
  expect(writes[0].url.pathname).toBe("/api/thread-metadata/sections");
  expect(Object.fromEntries(writes[0].url.searchParams)).toEqual({ session_id: "owner", before_section_id: "id-Middle" });
  expect(writes[0].body).toEqual({ name: "Insert" });
  for (const action of ["undo", "redo", "undo"] as const) {
    expect(dispatchQueuedMessageHistory(action)).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
  }
  expect(writes.map(w => [w.method, w.url.pathname.split("/").pop()])).toEqual([
    ["POST", "sections"], ["DELETE", "created-1"], ["POST", "sections"], ["DELETE", "created-3"],
  ]);
  expect(writes[2].url.href).toBe(writes[0].url.href);
  expect(writes[2].body).toEqual(writes[0].body);
  expect(useAppStore.getState().draft).toBe("Keep me");
});

it("places a default-named section before the first heading via the desktop menu", async () => {
  const showContextMenu = vi.fn().mockResolvedValue("new-section");
  host.desktop.mockReturnValue({ menu: { showContextMenu } });
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const first = await screen.findByRole("region", { name: "First" });
  fireEvent.contextMenu(within(first).getByRole("button", { name: "First" }), { button: 2 });
  await save("   ");
  expect(showContextMenu).toHaveBeenCalledOnce();
  expect(writes).toHaveLength(1);
  expect(writes[0].url.searchParams.get("before_section_id")).toBe("id-First");
  expect(writes[0].body).toEqual({ name: "新建分区" });
});

it("discards a cancelled placement when creating from the general chat menu", async () => {
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Last 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "新建分区" }));
  fireEvent.click(await screen.findByRole("button", { name: "取消" }));
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "聊天侧边栏选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "新建分区" }));
  await save("Append");
  expect(writes).toHaveLength(1);
  expect(Object.fromEntries(writes[0].url.searchParams)).toEqual({ session_id: "owner" });
  expect(writes[0].body).toEqual({ name: "Append" });
});

it.each([0, 1, 2])("restores section %i at its original position and keeps its logical identity on repeated undo", async index => {
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const section = sections[index];
  fireEvent.click(await screen.findByRole("button", { name: `${section.name} 的选项` }));
  fireEvent.click(screen.getByRole("menuitem", { name: "移除分区" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  for (const action of ["undo", "redo", "undo"] as const) {
    expect(dispatchQueuedMessageHistory(action)).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
  }
  expect(writes.map(w => w.method)).toEqual(["DELETE", "POST", "DELETE", "POST"]);
  for (const write of [writes[1], writes[3]]) {
    expect(write.url.searchParams.get("logical_section_id")).toBe(section.id);
    expect(write.url.searchParams.get("before_section_id")).toBe(index === 0 ? sections[1].id : null);
    expect(write.body).toEqual({ name: section.name, item_keys: [], ...(index ? { after_section_id: sections[index - 1].id } : {}) });
  }
  expect(writes[2].url.pathname).toBe("/api/thread-metadata/sections/created-2");
  expect(useAppStore.getState().draft).toBe("Keep me");
});

it.each(["undo", "redo"] as const)("never applies section removal %s to a replacement session", async direction => {
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "First 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "移除分区" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  if (direction === "redo") {
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(writes).toHaveLength(2);
  }
  host.sessionId = "replacement";
  expect(dispatchQueuedMessageHistory(direction)).toBe(true);
  await act(async () => { await waitForQueuedMessageHistory(); });
  expect(writes.map(w => w.url.searchParams.get("session_id"))).toEqual(direction === "redo" ? ["owner", "owner"] : ["owner"]);
  expect(useAppStore.getState().draft).toBe("Keep me");
});

async function selectedSectionChats(source: 'recent' | 'section' | 'pinned' = 'recent') {
  const ids = ['one', 'two', 'reader'];
  const key = (id: string) => 'thread:' + id;
  const group = (items: string[][]) => act(() => window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, {
    detail: sections.map((section, i) => ({ ...section, item_keys: (items[i] ?? []).map(key) })),
  })));
  const pinned = source === 'pinned';
  useAppStore.setState({ pinnedConversationIds: pinned ? ids : [], pendingConversationSwitchId: null, pendingConversationCreateId: null,
    conversations: ids.map((id, i) => ({ id, title: 'Test ' + id, updatedAt: new Date(Date.now() - 1000 * i).toISOString(), pinned })) });
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  await screen.findByRole('region', { name: 'First' });
  if (source === 'section') group([ids]);
  const row = (id: string) => screen.getByRole('button', { name: 'Test ' + id });
  fireEvent.click(row('one'), { shiftKey: true });
  const item = (name: string) => screen.getByRole('menuitem', { name, exact: true });
  const open = async () => {
    fireEvent.contextMenu(row('two'), { clientX: 65, clientY: 261 });
    const root = await screen.findByRole('menuitem', { name: '移至分区', exact: true });
    expect(screen.queryByRole('menuitem', { name: '重命名' })).toBeNull();
    fireEvent.click(root);
  };
  const change = (name: string) => fireEvent.click(screen.getByRole('menuitemcheckbox', { name }));
  return { ids, key, group, open, item, change };
}

async function sectionHistory(action: 'undo' | 'redo') {
  expect(dispatchQueuedMessageHistory(action)).toBe(true);
  await act(async () => { await waitForQueuedMessageHistory(); });
}

it('moves selected section chats in reverse order and skips the current destination', async () => {
  const { group, open, change } = await selectedSectionChats();
  group([['one'], ['two']]);
  await open();
  expect(screen.queryByRole('menuitemcheckbox', { checked: true })).toBeNull();
  expect(screen.getByRole('menuitem', { name: '从分区中移除' })).toBeTruthy();
  await act(async () => { change('Middle'); });
  expect(writes.map(w => w.body)).toEqual(['reader', 'one'].map(id => ({ kind: 'thread', id, section_id: 'id-Middle' })));
  await sectionHistory('undo');
  expect(writes[2].body).toEqual({ kind: 'thread', id: 'one', section_id: 'id-First', append: true });
  await sectionHistory('undo');
  expect(writes[3].body).toEqual({ kind: 'thread', id: 'reader', section_id: null });
  await sectionHistory('redo');
  expect(writes[4].body).toEqual(writes[0].body);
  expect(useAppStore.getState().draft).toBe('Keep me');
});

it('removes only selected section members across a mixed projection', async () => {
  const { group, open, item } = await selectedSectionChats();
  group([['one'], ['two']]);
  await open();
  await act(async () => { fireEvent.click(item('从分区中移除')); });
  expect(writes.map(w => w.body)).toEqual(['one', 'two'].map(id => ({ kind: 'thread', id, section_id: null })));
});

it.each(['checkbox', 'named'])('removes selected section chats in place via the common %s item', async action => {
  const { ids, open, item, change } = await selectedSectionChats('section');
  await open();
  expect(screen.getByRole('menuitemcheckbox', { checked: true, name: 'First' })).toBeTruthy();
  const remove = item('从“First”中移除');
  await act(async () => { if (action === 'named') fireEvent.click(remove); else change('First'); });
  expect(writes.map(w => w.body)).toEqual(ids.map(id => ({ kind: 'thread', id, section_id: null })));
  for (let i = 0; i < ids.length; i++) await sectionHistory('undo');
  expect(writes.slice(3).map(w => w.body)).toEqual([
    { kind: 'thread', id: 'reader', section_id: 'id-First', append: true },
    { kind: 'thread', id: 'two', section_id: 'id-First', before_item_key: 'thread:reader' },
    { kind: 'thread', id: 'one', section_id: 'id-First', before_item_key: 'thread:two' },
  ]);
});

it.each(['pinned', 'section'] as const)('creates one selected section from %s chats and restores all on undo', async source => {
  const { ids, key, open, item } = await selectedSectionChats(source);
  await open();
  fireEvent.click(item('新建分区…'));
  fireEvent.click(await screen.findByRole('button', { name: '取消' }));
  expect(writes).toHaveLength(0);
  await open();
  fireEvent.click(item('新建分区…'));
  await save('  Group  ');
  expect(writes.map(w => w.body)).toEqual([{ name: 'Group', item_keys: ids.map(key), ...(source === 'section' ? { after_section_id: 'id-First' } : {}) }]);
  await sectionHistory('undo');
  const section_id = source === 'section' ? 'id-First' : 'pinned';
  expect(writes.slice(1, 4).map(w => w.body)).toEqual([
    { kind: 'thread', id: 'reader', section_id, append: true },
    { kind: 'thread', id: 'two', section_id, before_item_key: 'thread:reader' },
    { kind: 'thread', id: 'one', section_id, before_item_key: 'thread:two' },
  ]);
  expect(writes[4].method).toBe('DELETE');
  await sectionHistory('redo');
  expect(writes[5].body).toEqual(writes[0].body);
  expect(useAppStore.getState().draft).toBe('Keep me');
});

it.each(['session', 'reader', 'membership'])('ignores selected section creation after a %s change', async change => {
  const { group, open, item } = await selectedSectionChats();
  await open();
  fireEvent.click(item('新建分区…'));
  const input = await screen.findByRole('textbox', { name: '分区名称' });
  if (change === 'session') host.sessionId = 'new';
  if (change === 'reader') act(() => useAppStore.setState({ pendingConversationSwitchId: 'other' }));
  if (change === 'membership') group([['two']]);
  await act(async () => { fireEvent.submit(input.closest('form')!); });
  expect(writes).toHaveLength(0);
  expect(useAppStore.getState().draft).toBe('Keep me');
});

it.each(['session', 'failure'])('stops a selected section move on a %s change and never replays into another session', async change => {
  const { open, change: select } = await selectedSectionChats();
  await open();
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    writes.push({ method: init.method!, url, body: JSON.parse(String(init.body)) });
    if (change === 'session') host.sessionId = 'other';
    return Response.json({}, { status: change === 'failure' ? 409 : 200 });
  });
  await act(async () => { select('Last'); });
  expect(writes.map(w => w.body)).toEqual([{ kind: 'thread', id: 'reader', section_id: 'id-Last' }]);
  expect(dispatchQueuedMessageHistory('undo')).toBe(false);
});
