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
