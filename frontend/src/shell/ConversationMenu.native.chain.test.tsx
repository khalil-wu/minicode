// @vitest-environment jsdom
import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import type { DesktopContextMenuItem } from "../desktop/runtime";
import { loadConversationMenu } from "./ConversationMenu";
import { SessionRow } from "./SessionRow";
import { SidebarSortMenu } from "./SidebarSortMenu";
import { useAppStore } from "../stores";

const host = vi.hoisted(() => ({ show: vi.fn(), open: vi.fn(), platform: "darwin", zoom: 1 }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  desktop: () => ({ preferences: sidebarWidthHost, platformInfo: { platform: host.platform }, menu: { showContextMenu: host.show },
    vscodeWorkbench: { getParentZoomFactor: () => host.zoom }, windowControls: { openConversation: host.open } }),
}));
const events = { onSwitch: vi.fn(), onStartRename: vi.fn(), onCommitRename: vi.fn(), onCancelRename: vi.fn(),
  onSetRenameValue: vi.fn(), onArchive: vi.fn(), onCopyLink: vi.fn(), onCopyMarkdown: vi.fn(), onHandoff: vi.fn(),
  onCopy: vi.fn(), onPin: vi.fn(), onReadState: vi.fn(), onProjectChange: vi.fn(), onSectionChange: vi.fn(), onNewSection: vi.fn(),
  onFork: vi.fn(), onDelete: vi.fn() };
const replies: ((id: string | null) => void)[] = [];
beforeAll(async () => { await loadConversationMenu(); });
beforeEach(() => {
  vi.clearAllMocks();
  host.platform = "darwin";
  host.zoom = 1;
  replies.length = 0;
  host.show.mockImplementation(() => new Promise<string | null>(resolve => replies.push(resolve)));
  useAppStore.setState({ conversationId: "reader", draft: "Keep this draft" });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Rows({ recent = true, section = false, remote, git, isolated, ephemeral, count = 2, projectName = "Same name" }: { recent?: boolean; section?: boolean; remote?: boolean; git?: boolean; isolated?: boolean; ephemeral?: boolean; count?: number; projectName?: string }) {
  const [owner, setOwner] = useState<string | null>(null);
  return <StrictMode>{["one", "two"].map(id => <SessionRow key={id} {...events}
    rowId={id} recentRow={recent} conversation={{ id, title: id, updatedAt: "today",
      ephemeral, worktreePath: isolated ? "/repo/linked" : undefined,
      environment: remote ? "remote" : "local", gitBranch: git ? "main" : undefined, readState: { revision: "1", firstUnread: null } }}
    sessionStatus="idle" active={false} menuOpen={owner === id} onSetMenuFor={setOwner}
    renaming={false} renameValue="" waitingLabel={null} currentProject=""
    projectOptions={Array.from({ length: count }, (_, i) => ({ id: "project-" + i, name: projectName }))}
    onRemoveFromSection={section ? vi.fn() : undefined} currentSection="alpha" sectionOptions={[{ id: "alpha", name: "Alpha" }]} />)}</StrictMode>;
}
const owner = (name = "one") => screen.getByRole("button", { name });
const context = async (name = "one") => {
  await act(async () => { fireEvent.contextMenu(owner(name), { clientX: 70, clientY: 407 }); });
};
const items = (index = 0): DesktopContextMenuItem[] => host.show.mock.calls[index][0];
const entry = (label: string, index = 0) => items(index).find(item => item.label === label)!;
const finish = async (id: string | null, index = 0) => { await act(async () => replies[index](id)); };

function renderIcons(decode: (source: string) => Promise<void>) {
  vi.stubGlobal("Image", class {
    src = "";
    decode() { return decode(this.src); }
  });
  const drawImage = vi.fn();
  const getImageData = (_x: number, _y: number, width: number, height: number) => {
    const data = new Uint8ClampedArray(width * height * 4);
    data.set([11, 12, 13, 35, 14, 15, 16, 230]);
    return { data };
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage, getImageData } as unknown as CanvasRenderingContext2D);
  return drawImage;
}

it("renders a single 16pt template per icon at display scale and sends only alpha through the menu bridge", async () => {
  host.zoom = 1.25;
  vi.stubGlobal("devicePixelRatio", 2.5);
  const decode = vi.fn(async (_source: string) => {});
  const draw = renderIcons(decode);
  render(<Rows git projectName="R&D && More" />);
  await context();
  const mask = entry("重命名").iconMask!;
  expect(mask).toBeInstanceOf(Uint8Array);
  expect(mask).toHaveLength(32 * 32);
  expect(Array.from(mask.slice(0, 2))).toEqual([35, 230]);
  expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 32, 32);
  expect(entry("移至项目").submenu![0]).toMatchObject({ label: "R&D && More" });
  expect(entry("移至项目").submenu![0].iconMask).toBeUndefined();
  expect(entry("移至分区").submenu![0].iconMask).toBe(entry("移至分区").iconMask);
  expect(entry("复制").submenu!.every(item => item.iconMask === entry("复制").iconMask)).toBe(true);
  for (const item of entry("分叉").submenu!) expect(item.iconMask).toHaveLength(1024);
  expect(decode.mock.calls.every(([src]) => src.startsWith("data:image/svg+xml;utf8,") && !src.includes("currentColor"))).toBe(true);
  expect(new Set(decode.mock.calls.map(([src]) => src)).size).toBe(decode.mock.calls.length);
  await finish(null);
});

it("renders calendar and drag SVGs for the two native Pinned sort radios", async () => {
  const paths: number[] = [];
  renderIcons(async source => {
    const svg = new DOMParser().parseFromString(decodeURIComponent(source.split(",")[1]), "image/svg+xml");
    paths.push(svg.querySelectorAll('svg[viewBox="0 0 16 16"] path').length);
  });
  render(<SidebarSortMenu section="pinned" mode="manual" onSelect={vi.fn()} />);
  await act(async () => { fireEvent.keyDown(screen.getByRole("button", { name: "置顶选项" }), { key: "F10", shiftKey: true }); });
  expect(paths).toEqual([1, 6]);
  expect(items().map(item => [item.type, item.checked, item.iconMask?.length])).toEqual([
    ["radio", false, 256], ["radio", true, 256],
  ]);
  await finish(null);
});

it("retains the actions when one template fails to decode", async () => {
  renderIcons(vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("unavailable")));
  render(<Rows />);
  await context();
  expect(entry("重命名").iconMask).toBeUndefined();
  expect(entry("置顶").iconMask).toHaveLength(256);
  await finish(entry("重命名").id!);
  expect(events.onStartRename).toHaveBeenCalledExactlyOnceWith("one", "one", "one");
});

it.each(["Escape", "blur", "pointerdown", "unmount"])("cancels icon decoding on %s before opening a native menu", async event => {
  let done!: () => void;
  const pending = new Promise<void>(resolve => { done = resolve; });
  renderIcons(() => pending);
  const view = render(<Rows />);
  await context();
  expect(host.show).not.toHaveBeenCalled();
  if (event === "unmount") view.unmount();
  else if (event === "Escape") fireEvent.keyDown(document, { key: "Escape" });
  else if (event === "blur") fireEvent(window, new Event("blur"));
  else fireEvent.pointerDown(document.body);
  await act(async () => done());
  expect(host.show).not.toHaveBeenCalled();
  if (event === "unmount") return;
  if (event === "Escape") expect(document.activeElement).toBe(owner());
  expect(owner().getAttribute("aria-expanded")).toBe("false");
  await context();
  expect(host.show).toHaveBeenCalledOnce();
  await finish(null);
});

it.each(["F10", "ContextMenu"])("opens one native menu from %s on the recent row and dismisses it without a selection", async key => {
  render(<Rows />);
  const title = owner();
  vi.spyOn(title.closest("[data-session-row]")!, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 391, 174, 30));
  title.focus();
  await act(async () => { fireEvent.keyDown(title, { key, shiftKey: key === "F10" }); });
  expect(host.show).toHaveBeenCalledExactlyOnceWith(expect.any(Array), { x: 50, y: 421 });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(title.getAttribute("aria-expanded")).toBe("true");
  expect(title.hasAttribute("aria-controls")).toBe(false);
  expect(items().flatMap(item => item.accelerator ?? [])).toEqual(["P", "R", "U", "W", "A"]);
  expect(entry("复制").submenu?.map(item => item.accelerator)).toEqual(["L", "M", "D"]);
  expect(entry("重命名").enabled).toBe(true);
  expect(entry("归档").enabled).toBe(true);
  expect(items().some(item => item.type === "separator")).toBe(true);
  expect(items().some(item => item.submenu?.some(option => option.label === "✓ Alpha"))).toBe(true);
  await finish(null);
  expect(title.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(title);
  expect(events.onSwitch).not.toHaveBeenCalled();
  expect(events.onArchive).not.toHaveBeenCalled();
});

it("keeps the native context menu and keyboard anchor after a move into a section", async () => {
  render(<Rows recent={false} section />);
  const title = owner();
  vi.spyOn(title.closest("[data-session-row]")!, "getBoundingClientRect").mockReturnValue(new DOMRect(48, 112, 174, 30));
  title.focus();
  await act(async () => { fireEvent.keyDown(title, { key: "F10", shiftKey: true }); });
  expect(host.show).toHaveBeenCalledExactlyOnceWith(expect.any(Array), { x: 48, y: 142 });
  const current = entry("移至分区").submenu!.find(item => item.label === "✓ Alpha")!;
  await finish(current.id!);
  expect(events.onSectionChange).toHaveBeenCalledExactlyOnceWith("one", null);
  expect(events.onSwitch).not.toHaveBeenCalled();
});

it("keeps duplicate project names distinct and resolves the action for the original owner", async () => {
  const { rerender } = render(<Rows />);
  await context();
  expect(host.show).toHaveBeenCalledExactlyOnceWith(expect.any(Array), { x: 70, y: 407 });
  const projects = items().find(item => item.submenu?.[0]?.label === "Same name")!.submenu!;
  expect(projects[0].id).not.toBe(projects[1].id);
  expect(entry("复制").submenu!.find(item => item.label === "复制工作目录")).toMatchObject({ enabled: false });
  rerender(<Rows count={3} />);
  expect(host.show).toHaveBeenCalledOnce();
  await finish(projects[1].id!);
  expect(events.onProjectChange).toHaveBeenCalledExactlyOnceWith("one", "project-1");
  expect(events.onSwitch).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", draft: "Keep this draft" });
});

it("ignores disabled, unknown and expired replies even when the new request uses the same row and point", async () => {
  const { unmount } = render(<Rows />);
  await context();
  expect(host.show).toHaveBeenCalledOnce();
  await context();
  await finish(entry("置顶").id!);
  expect(owner().getAttribute("aria-expanded")).toBe("true");
  await context("two");
  await finish(entry("归档", 1).id!, 1);
  expect(owner("two").getAttribute("aria-expanded")).toBe("true");
  await finish(entry("复制", 2).submenu!.find(item => item.label === "复制工作目录")!.id!, 2);
  await context();
  await finish("missing-action", 3);
  await context();
  unmount();
  await finish(entry("归档", 4).id!, 4);
  expect(events.onCopy).not.toHaveBeenCalled();
  expect(events.onPin).not.toHaveBeenCalled();
  expect(events.onArchive).not.toHaveBeenCalled();
});

it("closes on bridge failure and retries through the existing window action", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  host.show.mockRejectedValueOnce(new Error("unavailable"));
  render(<Rows />);
  await context();
  expect(owner().getAttribute("aria-expanded")).toBe("false");
  expect(log).toHaveBeenCalled();
  await context("two");
  await finish(entry("在新窗口中打开", 1).id!);
  expect(host.open).toHaveBeenCalledExactlyOnceWith("two");
  expect(events.onSwitch).not.toHaveBeenCalled();
});

it.each([false, true])("opens a separate worktree fork for a Git checkout, linked=%s", async isolated => {
  render(<Rows git={!isolated} isolated={isolated} />);
  await context();
  const options = entry("分叉").submenu!;
  expect(options.map(item => item.label)).toEqual([
    isolated ? "在同一工作树中创建聊天分支" : "创建聊天分支", "在新工作树中创建聊天分支",
  ]);
  await finish(options[1].id!);
  expect(events.onFork).toHaveBeenCalledExactlyOnceWith("one", "worktree");
  expect(events.onHandoff).not.toHaveBeenCalled();
  expect(events.onSwitch).not.toHaveBeenCalled();
});

it("keeps both fork actions out of ephemeral thread menus", async () => {
  render(<Rows git ephemeral />);
  await context();
  expect(items().map(item => item.label)).not.toContain("分叉");
  await finish(null);
});

it("presents the same native menu for local project rows and forwards direct forks for non-Git chats", async () => {
  render(<Rows recent={false} />);
  await context();
  expect(items().map(item => item.label || "-")).toEqual([
    "置顶", "重命名", "复制", "-", "标记为未读", "移至项目", "移至分区", "-", "分叉", "-", "在新窗口中打开", "-", "归档", "删除",
  ]);
  expect(entry("分叉").submenu).toBeUndefined();
  await finish(entry("分叉").id!);
  expect(events.onFork).toHaveBeenCalledExactlyOnceWith("one");
  expect(events.onSwitch).not.toHaveBeenCalled();
});

it.each([["win32", true, 2], ["linux", true, 2], ["darwin", false, 2], ["darwin", true, 201]] as const)(
  "retains the web menu on %s for recent=%s with %i projects", async (platform, recent, count) => {
    host.platform = platform;
    render(<Rows recent={recent} remote={!recent} count={count} />);
    await context();
    expect(host.show).not.toHaveBeenCalled();
    const menu = screen.getByRole("menu");
    expect(owner().getAttribute("aria-controls")).toBe(menu.id);
    expect(document.activeElement).toBe(menu);
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶", exact: true }));
    expect(events.onPin).toHaveBeenCalledExactlyOnceWith("one", true);
    expect(owner().hasAttribute("aria-controls")).toBe(false);
    expect(document.activeElement).toBe(owner());
  },
);

it.each(["", " ", "a".repeat(257)])("keeps an unsupported project label on the web until the gesture ends (%#)", async projectName => {
  const { rerender } = render(<Rows projectName={projectName} />);
  const row = owner();
  row.focus();
  fireEvent.keyDown(row, { key: "F10", shiftKey: true });
  const menu = screen.getByRole("menu");
  expect(row.getAttribute("aria-controls")).toBe(menu.id);
  const pin = screen.getByRole("menuitem", { name: "置顶", exact: true });
  expect(document.activeElement).toBe(pin);
  fireEvent.keyDown(pin, { key: "ArrowDown" });
  const rename = screen.getByRole("menuitem", { name: "重命名" });
  expect(document.activeElement).toBe(rename);
  rerender(<Rows projectName={"b".repeat(256)} />);
  expect(screen.getByRole("menu")).toBe(menu);
  expect(document.activeElement).toBe(rename);
  fireEvent.keyDown(rename, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(row);
  expect(row.hasAttribute("aria-controls")).toBe(false);
  expect(host.show).not.toHaveBeenCalled();
  await context();
  expect(host.show).toHaveBeenCalledOnce();
  expect(row.hasAttribute("aria-controls")).toBe(false);
  await finish(null);
  expect(events.onStartRename).not.toHaveBeenCalled();
});

it("keeps the pending native choice on project refresh and retires it on a web retry at the same point", async () => {
  const { rerender } = render(<Rows />);
  await context();
  rerender(<Rows count={201} />);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(owner().hasAttribute("aria-controls")).toBe(false);
  await context();
  const menu = screen.getByRole("menu");
  expect(owner().getAttribute("aria-controls")).toBe(menu.id);
  rerender(<Rows />);
  expect(screen.getByRole("menu")).toBe(menu);
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(document.activeElement).toBe(owner());
  await finish(entry("归档").id!);
  expect(events.onArchive).not.toHaveBeenCalled();
  expect(host.show).toHaveBeenCalledOnce();
  expect(owner().getAttribute("aria-expanded")).toBe("false");
  await context();
  await finish(entry("置顶", 1).id!, 1);
  expect(events.onPin).toHaveBeenCalledExactlyOnceWith("one", true);
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});
