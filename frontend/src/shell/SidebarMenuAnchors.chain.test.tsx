// @vitest-environment jsdom
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });
import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationMenu } from "./sidebar-components";
import { SidebarSortMenu } from "./SidebarSortMenu";
import { useAppStore } from "../stores";

vi.mock("../desktop/runtime", () => ({ isDesktop: () => false, desktop: () => undefined }));

function ConversationMenuHarness() {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <><button ref={anchor} onClick={() => setOpen(value => !value)}>原会话菜单</button>
    {open && <ConversationMenu anchor={anchor.current} menuId="actual-conversation-menu" conversationId="background-owner"
      workspaceRoot="C:/actual-owner" archived={false} isIsolated={false} canCopy={true} canHandoff={false}
      onPin={vi.fn()} onReadState={vi.fn()} onProjectChange={vi.fn()} onRename={vi.fn()} onCopy={vi.fn()}
      onCopyLink={vi.fn()} onCopyMarkdown={vi.fn()} onHandoff={vi.fn()} onArchive={vi.fn()} onClose={() => setOpen(false)} />}</>;
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(236);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(180);
  useAppStore.setState({ conversationId: "reader", workingDirectory: "C:/reader", draft: "unchanged reader draft" });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it.each(["conversation", "sort"])("anchors the %s menu to its real trigger as the sidebar scrolls", async kind => {
  render(kind === "conversation" ? <ConversationMenuHarness /> : <SidebarSortMenu section="chats" mode="manual" onSelect={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: kind === "conversation" ? "原会话菜单" : "聊天侧边栏选项" });
  let top = 160;
  vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({ top, bottom: top + 24, left: 80, right: 316,
    width: 236, height: 24, x: 80, y: top, toJSON: () => ({}) }));
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: kind === "conversation" ? "会话操作" : "聊天侧边栏选项" });
  expect(menu.style.top).toBe(kind === "sort" ? "189px" : "190px");
  const focused = document.activeElement;
  top = 60; fireEvent.scroll(window);
  expect(menu.style.top).toBe(kind === "sort" ? "89px" : "90px");
  expect(menu.style.left).toBe(kind === "sort" ? "81px" : "80px");
  expect(document.activeElement).toBe(focused);
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(trigger);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", workingDirectory: "C:/reader", draft: "unchanged reader draft" });
});

it.each(["conversation", "sort"])("a second real click closes the %s menu instead of closing on mousedown and reopening on click", async kind => {
  render(kind === "conversation" ? <ConversationMenuHarness /> : <SidebarSortMenu section="projects" mode="manual" onSelect={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: kind === "conversation" ? "原会话菜单" : "项目侧边栏选项" });
  fireEvent.click(trigger);
  expect(screen.getByRole("menu")).toBeTruthy();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  fireEvent.mouseDown(trigger);
  // The trigger belongs to the open menu; its click is the one toggle owner.
  expect(screen.getByRole("menu")).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.queryByRole("menu")).toBeNull();
});

it.each(["projects", "chats"] as const)("the actual %s menu uses native sorting and section placement", section => {
  const onSelect = vi.fn(), onNewSection = vi.fn();
  render(<SidebarSortMenu section={section} mode="updated_at" onSelect={onSelect} organizeMode="project"
    onSelectOrganize={vi.fn()} onNewSection={onNewSection} />);
  const trigger = screen.getByRole("button", { name: section === "projects" ? "项目侧边栏选项" : "聊天侧边栏选项" });
  expect(trigger.getAttribute("title")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.queryByRole("menuitem", { name: "新建分区", exact: true }) !== null).toBe(section === "chats");
  fireEvent.click(screen.getByRole("menuitem", { name: section === "projects" ? "聊天排序方式" : "排序方式" }));
  const entries = screen.getAllByRole("menuitemradio");
  expect(entries.map(item => item.textContent?.trim())).toEqual(["最近更新", "手动排序"]);
  expect(entries.map(item => item.querySelector("[data-sidebar-source-icon]")?.getAttribute("data-sidebar-source-icon"))).toEqual(["updated", "manual"]);
  fireEvent.click(entries[1]);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("manual");
  expect(document.activeElement).toBe(trigger);
  if (section === "chats") {
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "新建分区", exact: true }));
    expect(onNewSection).toHaveBeenCalledOnce();
  } else expect(onNewSection).not.toHaveBeenCalled();
});

it.each(["projects", "chats"] as const)("%s pointer opens on the parent, keyboard enters its existing dropdown", section => {
  vi.useFakeTimers();
  const onSelect = vi.fn();
  render(<SidebarSortMenu section={section} mode="manual" onSelect={onSelect} organizeMode="project" onSelectOrganize={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: section === "projects" ? "项目侧边栏选项" : "聊天侧边栏选项" });
  fireEvent.click(trigger);
  expect(screen.queryByRole("separator")).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "新建分区" })).toBeNull();
  const sort = screen.getByRole("menuitem", { name: section === "projects" ? "聊天排序方式" : "排序方式" });
  const organize = screen.getByRole("menuitem", { name: "整理侧边栏" });
  for (const parent of [sort, organize]) {
    for (const key of ["ArrowRight", "Enter", " "]) {
      fireEvent.mouseMove(parent);
      act(() => vi.advanceTimersByTime(99));
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      if (key === "Enter") act(() => vi.advanceTimersByTime(1));
      else fireEvent.click(parent, { detail: 1 });
      const child = screen.getAllByRole("menu")[1];
      expect(child).toBeTruthy();
      expect(document.activeElement).toBe(parent);
      fireEvent.click(parent, { detail: 1 });
      expect(document.activeElement).toBe(parent);
      expect(fireEvent.keyDown(parent, { key })).toBe(false);
      expect(screen.getAllByRole("menu")[1]).toBe(child);
      expect(document.activeElement).toBe(screen.getAllByRole("menuitemradio")[0]);
      fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
      expect(document.activeElement).toBe(parent);
    }
  }
  fireEvent.keyDown(organize, { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
  expect(onSelect).not.toHaveBeenCalled();
});

it.each(["projects", "chats"] as const)("%s only restores focus on selection if a keyboard was used", section => {
  const onSelect = vi.fn();
  render(<SidebarSortMenu section={section} mode="updated_at" onSelect={onSelect} organizeMode="project" onSelectOrganize={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: section === "projects" ? "项目侧边栏选项" : "聊天侧边栏选项" });
  for (const keyboard of [false, true]) {
    fireEvent.pointerDown(trigger, { button: 0 });
    const parent = screen.getByRole("menuitem", { name: section === "projects" ? "聊天排序方式" : "排序方式" });
    fireEvent.click(parent, { detail: 1 });
    if (keyboard) fireEvent.keyDown(parent, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "手动排序" }), { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(keyboard ? trigger : document.body);
  }
  expect(onSelect.mock.calls).toEqual([["manual"], ["manual"]]);
});

it.each(["Enter", " "])("confirms a pointer-opened sort option once on %j keydown", key => {
  const onSelect = vi.fn();
  render(<SidebarSortMenu section="chats" mode="updated_at" onSelect={onSelect} />);
  const trigger = screen.getByRole("button", { name: "聊天侧边栏选项" });
  fireEvent.pointerDown(trigger, { button: 0 });
  fireEvent.click(screen.getByRole("menuitem", { name: "排序方式" }), { detail: 1 });
  const manual = screen.getByRole("menuitemradio", { name: "手动排序" });
  fireEvent.mouseMove(manual);
  fireEvent.keyDown(manual, { key, isComposing: true });
  expect(onSelect).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(manual, { key })).toBe(false);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  fireEvent.keyUp(trigger, { key });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("manual");
});

it("returns to the current option when re-entering the same flyout, then resets on close", () => {
  render(<SidebarSortMenu section="projects" mode="updated_at" onSelect={vi.fn()} />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "项目侧边栏选项" }), { button: 0 });
  const sort = screen.getByRole("menuitem", { name: "聊天排序方式" });
  fireEvent.click(sort, { detail: 1 });
  fireEvent.keyDown(sort, { key: "ArrowRight" });
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  const manual = screen.getByRole("menuitemradio", { name: "手动排序" });
  expect(document.activeElement).toBe(manual);
  fireEvent.click(sort, { detail: 1 });
  expect(document.activeElement).toBe(sort);
  fireEvent.keyDown(sort, { key: "ArrowRight" });
  expect(document.activeElement).toBe(manual);
  expect(manual.tabIndex).toBe(0);
  expect(screen.getByRole("menuitemradio", { name: "最近更新" }).tabIndex).toBe(-1);
  fireEvent.keyDown(manual, { key: "ArrowLeft" });
  fireEvent.keyDown(sort, { key: "ArrowRight" });
  expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "最近更新" }));
});

it.each([
  { ratio: 1, x: 164, y: 117, root: [165, 146, "bottom"], child: [342, 175, "right"] },
  { ratio: 2, x: 166.25, y: 202.5, root: [167.5, 231.5, "bottom"], child: [344.5, 260, "right"] },
  { ratio: 1, x: 1282, y: 891, root: [1173, 817, "top"], child: [996, 846, "left"] },
  { ratio: 1, x: 50, y: 923, root: [51, 849, "top"], child: [228, 860, "right"] },
])("places both dropdowns at ($x,$y) on a $ratio× screen", ({ ratio, x, y, root, child }) => {
  vi.stubGlobal("innerWidth", 1360);
  vi.stubGlobal("innerHeight", 960);
  vi.stubGlobal("devicePixelRatio", ratio);
  try {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(180);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(69);
    render(<SidebarSortMenu section="projects" mode="updated_at" onSelect={vi.fn()} organizeMode="project" onSelectOrganize={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "项目侧边栏选项" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(x, y, 24, 24));
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    const menu = screen.getByRole("menu");
    const geometry = (el: HTMLElement) => [parseFloat(el.style.left), parseFloat(el.style.top), el.dataset.side];
    expect(geometry(menu)).toEqual(root);
    const sort = screen.getByRole("menuitem", { name: "聊天排序方式" });
    vi.spyOn(sort, "getBoundingClientRect").mockReturnValue(new DOMRect(Number(root[0]) + 6, Number(root[1]) + 34.5625, 168, 28.5625));
    fireEvent.keyDown(sort, { key: "ArrowRight" });
    const flyout = screen.getAllByRole("menu")[1];
    expect(geometry(flyout)).toEqual(child);
    expect(menu.style.padding).toBe("6px");
    expect(flyout.style.padding).toBe("6px");
    expect(sort.querySelector('svg[viewBox="0 0 24 24"]')).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "最近更新" }).querySelector('svg[viewBox="0 0 24 24"]')).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "手动排序" }).querySelector('svg[viewBox="0 0 24 24"]')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("native projects Options keeps aria-label without non-upstream tooltip (Eq0M/cuHO)", async () => {
  render(<SidebarSortMenu section="projects" mode="updated_at" onSelect={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: "项目侧边栏选项" });
  act(() => trigger.focus());
  fireEvent.pointerEnter(trigger);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(trigger.getAttribute("aria-describedby")).toBeNull();
  expect(trigger.getAttribute("title")).toBeNull();
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByRole("menu")).toBeNull();
});

it.each(["projects", "chats"] as const)("%s ArrowUp targets its own last item with a duplicate menu label elsewhere", section => {
  const label = section === "projects" ? "项目侧边栏选项" : "聊天侧边栏选项";
  render(<>
    <div role="menu" aria-label={label}><button role="menuitem">Other menu</button></div>
    <SidebarSortMenu section={section} mode="updated_at" onSelect={vi.fn()} organizeMode="project"
      onSelectOrganize={vi.fn()} onNewSection={vi.fn()} />
  </>);
  fireEvent.keyDown(screen.getByRole("button", { name: label }), { key: "ArrowUp" });
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: section === "projects" ? "聊天排序方式" : "新建分区" }));
});

it.each(["projects", "chats"] as const)("%s Escape keeps the same root and parent for pointer and keyboard flyouts", section => {
  vi.useFakeTimers();
  const onSelect = vi.fn(), onSelectOrganize = vi.fn();
  render(<SidebarSortMenu section={section} mode="updated_at" onSelect={onSelect} organizeMode="project"
    onSelectOrganize={onSelectOrganize} onNewSection={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: section === "projects" ? "项目侧边栏选项" : "聊天侧边栏选项" });
  const restore = vi.spyOn(trigger, "focus");
  fireEvent.keyDown(trigger, { key: "Enter" });
  const root = screen.getByRole("menu");
  const sort = screen.getByRole("menuitem", { name: section === "projects" ? "聊天排序方式" : "排序方式" });
  const organize = screen.getByRole("menuitem", { name: "整理侧边栏" });
  for (const parent of [sort, organize]) {
    for (const input of ["hover", "keyboard"]) {
      if (input === "hover") {
        fireEvent.mouseMove(parent);
        act(() => vi.advanceTimersByTime(200));
        expect(document.activeElement).toBe(parent);
      } else {
        parent.focus();
        fireEvent.keyDown(parent, { key: "ArrowRight" });
        expect(document.activeElement).toBe(screen.getAllByRole("menuitemradio")[0]);
        if (parent === sort) {
          const manual = screen.getByRole("menuitemradio", { name: "手动排序" });
          fireEvent.mouseEnter(manual);
          expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "最近更新" }));
          fireEvent.mouseMove(manual);
          expect(document.activeElement).toBe(manual);
        }
      }
      expect(screen.getAllByRole("menu")).toHaveLength(2);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.getByRole("menu")).toBe(root);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(parent.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(parent);
      expect(restore).not.toHaveBeenCalled();
    }
  }
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  act(() => vi.advanceTimersByTime(500));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(onSelect).not.toHaveBeenCalled();
  expect(onSelectOrganize).not.toHaveBeenCalled();
});

it("projects Options opens from the original keys, focuses the edge item, and dismisses one menu layer per Escape", async () => {
  render(<SidebarSortMenu section="projects" mode="updated_at" onSelect={vi.fn()} organizeMode="project" onSelectOrganize={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: "项目侧边栏选项" });

  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  await waitFor(() => expect(screen.getByRole("menu")).toBeTruthy());
  expect(document.activeElement?.textContent).toContain("整理侧边栏");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  fireEvent.keyDown(trigger, { key: "ArrowUp" });
  await waitFor(() => expect(screen.getByRole("menu")).toBeTruthy());
  await waitFor(() => expect(document.activeElement?.textContent).toContain("聊天排序方式"));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  fireEvent.keyDown(trigger, { key: "Enter" });
  await waitFor(() => expect(screen.getByRole("menu")).toBeTruthy());
  expect(document.activeElement?.textContent).toContain("整理侧边栏");
  fireEvent.click(screen.getByRole("menuitem", { name: "聊天排序方式" }));
  expect(screen.getAllByRole("menu")).toHaveLength(2);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(1));
  expect(document.activeElement?.textContent).toContain("聊天排序方式");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(trigger);
});
