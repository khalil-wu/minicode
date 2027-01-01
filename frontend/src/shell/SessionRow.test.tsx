/* @vitest-environment jsdom */
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import type { DragMoveEvent, DragStartEvent } from "@dnd-kit/core";
import { useSidebarThreadDrag } from "./sidebar-thread-drag";
import { showPrompt } from "../overlays/DialogService";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { ArchivedSessionRow, SessionRow } from "./SessionRow";

const callbacks = {
  onSwitch: vi.fn(),
  onSetMenuFor: vi.fn(),
  onStartRename: vi.fn(),
  onCommitRename: vi.fn(),
  onCancelRename: vi.fn(),
  onSetRenameValue: vi.fn(),
  onArchive: vi.fn(),
  onCopyLink: vi.fn(),
  onCopyMarkdown: vi.fn(),
  onDelete: vi.fn(),
  onHandoff: vi.fn(),
  onReveal: vi.fn(),
  onCopy: vi.fn(),
  onPin: vi.fn(), onReadState: vi.fn(), onProjectChange: vi.fn(), currentProject: "", projectOptions: [],
};

describe("SessionRow hydration status", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it.each([[0, "新聊天"], [1, "New chat"], [undefined, "New chat"]] as const)(
    "shows the localized placeholder only for confirmed empty threads (%s)", (messageCount, title) => {
      const { container } = render(<SessionRow {...callbacks}
        conversation={{ id: "empty", title: "New chat", updatedAt: "today", messageCount }}
        sessionStatus="idle" active menuOpen={false} renaming={false} renameValue="" waitingLabel={null} />);
      expect(container.querySelector("[data-thread-title]")?.textContent).toBe(title);
    },
  );

  it("leaves the native text context menu available while the conversation title is being edited", () => {
    render(<SessionRow conversation={{ id: "renaming-owner", title: "Original title", updatedAt: "today" }}
      sessionStatus="idle" active={false} menuOpen={false} renaming renameValue="Unsubmitted title" waitingLabel={null} {...callbacks} />);
    const input = screen.getByRole("textbox", { name: "聊天标题" });
    expect(fireEvent.contextMenu(input, { clientX: 50, clientY: 60 })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "ContextMenu" })).toBe(true);
    expect(callbacks.onSetMenuFor).not.toHaveBeenCalled();
    expect(callbacks.onCommitRename).not.toHaveBeenCalled();
    expect(input).toHaveProperty("value", "Unsubmitted title");
    expect(input.closest("[data-session-row]")?.querySelectorAll("button")).toHaveLength(0);
  });

  it.each([
    { label: "重命名", action: callbacks.onStartRename, args: ["menu-owner", "Menu owner", "recent:menu-owner"] },
    { label: "归档", action: callbacks.onArchive, args: ["menu-owner", true] },
  ])("dismisses the original menu once before $label", ({ label, action, args }) => {
    function MenuRow() {
      const [menuFor, setMenuFor] = useState<string | null>(null);
      return <SessionRow {...callbacks} rowId="recent:menu-owner"
        conversation={{ id: "menu-owner", title: "Menu owner", updatedAt: "today", gitIsolated: true }}
        sessionStatus="idle" active={false} menuOpen={menuFor === "recent:menu-owner"}
        renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={id => { callbacks.onSetMenuFor(id); setMenuFor(id); }} />;
    }
    render(<MenuRow />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Menu owner" }));
    callbacks.onSetMenuFor.mockClear();

    fireEvent.click(screen.getByRole("menuitem", { name: label, exact: true }));

    expect(callbacks.onSetMenuFor).toHaveBeenCalledExactlyOnceWith(null);
    expect(action).toHaveBeenCalledExactlyOnceWith(...args);
    expect(callbacks.onSetMenuFor.mock.invocationCallOrder[0]).toBeLessThan(action.mock.invocationCallOrder[0]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(callbacks.onSwitch).not.toHaveBeenCalled();
  });

  it.each([
    ["waiting", true, "recording", "waiting"],
    ["running", true, "recording", "error"],
    ["running", false, "recording", "recording"],
    ["running", false, null, "working"],
    ["idle", false, null, "unread"],
  ] as const)("shows only one indicator for %s, error=%s, dictation=%s", (sessionStatus, hasError, dictationPhase, expected) => {
    const { container } = render(<SessionRow {...callbacks}
      conversation={{ id: "overlap", title: "Concurrent events", updatedAt: "2026-10-08T00:00:00Z", hasUnreadTurn: true }}
      sessionStatus={sessionStatus} hasError={hasError} dictationPhase={dictationPhase}
      active={false} menuOpen={false} renaming={false} renameValue="" waitingLabel={null} />);
    expect(container.querySelector("[data-session-row]")?.getAttribute("data-sidebar-indicator")).toBe(expected);
    expect(container.querySelectorAll(".mc-session-status-icon, .mc-session-status-pill, .mc-session-unread-dot")).toHaveLength(1);
  });

  it.each([false, true])("animates a real running row with active=%s", (active) => {
    render(<SessionRow
      conversation={{ id: "live", title: "Live task", updatedAt: "2026-10-08T00:00:00Z" }}
      sessionStatus="running"
      active={active}
      menuOpen={false}
      renaming={false}
      renameValue=""
      waitingLabel={null}
      {...callbacks}
    />);

    const indicator = screen.getByLabelText("正在处理");
    expect(indicator.querySelector(".session-status-spinner")).toBeTruthy();
    expect(indicator.querySelector('svg.mc-session-static[data-source-icon="chat-bubble-ellipsis-light-16"]')).toBeTruthy();
    expect(indicator.classList.contains("mc-session-status-active")).toBe(false);
  });

  it("does not add a running indicator to an idle conversation", () => {
    render(
      <SessionRow
        conversation={{
          id: "conv-1",
          title: "Audit",
          updatedAt: "2026-08-15T00:00:00Z",
        }}
        sessionStatus="idle"
        active
        deleting={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    expect(screen.queryByLabelText("正在恢复会话上下文")).toBeNull();
    expect(screen.queryByLabelText("正在处理")).toBeNull();
  });

  it("shows only the conversation title even when summary metadata exists", () => {
    render(
      <SessionRow
        conversation={{
          id: "conv-summary",
          title: "MiniCode release audit",
          updatedAt: "2026-08-15T00:00:00Z",
          summary: "User: audit all agents | Assistant: event contracts aligned",
        }}
        sessionStatus="idle"
        active={false}
        deleting={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    expect(screen.getByRole("button", { name: "MiniCode release audit" })).toBeTruthy();
    expect(screen.queryByText("audit all agents · event contracts aligned")).toBeNull();
    expect(screen.queryByText(/User:|Assistant:/)).toBeNull();
  });

  it.each([
    ["普通对话", 56, ""],
    ["普通对话", 99.75, ""],
    ["普通对话", 100, "1px"],
    ["前往侧边栏对照长标题样本", 168, "69px"],
  ] as const)("reserves the pin and archive buttons and measures title overflow for %s at %spx", (title, width, distance) => {
    // A 174px row has 16px of insets, a 3px gap and a 56px minimum for two controls.
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-sidebar-marquee-content")) return new DOMRect(8, 5, width, 20);
      if (this.classList.contains("mc-sidebar-marquee")) return new DOMRect(8, 5, 99, 20);
      return new DOMRect();
    });
    try {
      const { container } = render(<SessionRow conversation={{ id: "title-width", title, updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={false} renaming={false} renameValue="" waitingLabel={null} {...callbacks} />);
      const row = container.querySelector<HTMLElement>("[data-session-row]")!;
      expect(Array.from(row.querySelectorAll(".mc-session-action-rail button"), button => button.getAttribute("aria-label")))
        .toEqual(["置顶聊天", "归档"]);
      expect(row.style.getPropertyValue("--session-trailing-width")).toBe("56px");
      const viewport = row.querySelector<HTMLElement>("[data-thread-title]")!;
      expect(viewport.hasAttribute("data-marquee-overflowing")).toBe(Boolean(distance));
      const clip = viewport.querySelector<HTMLElement>(".mc-sidebar-marquee-clip")!;
      expect(clip.style.getPropertyValue("--marquee-scroll-distance")).toBe(distance);
    } finally {
      measure.mockRestore();
    }
  });

  it("uses the first action to pin, unpin, or remove a custom-section row without selecting it", () => {
    const change = vi.fn();
    const renderRow = (pinned: boolean, section = false) => (
      <SessionRow {...callbacks} rowId={section ? "section-team:thread" : "recent:thread"}
        conversation={{ id: "thread", title: "Team chat", pinned, updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={false} renaming={false} renameValue="" waitingLabel={null}
        currentSection="team" onSectionChange={change} onRemoveFromSection={section ? () => change("thread", null) : undefined} />
    );
    const { rerender } = render(renderRow(false));
    fireEvent.click(screen.getByRole("button", { name: "置顶聊天" }));
    expect(callbacks.onPin).toHaveBeenCalledExactlyOnceWith("thread", true);
    rerender(renderRow(true));
    fireEvent.click(screen.getByRole("button", { name: "取消置顶聊天" }));
    expect(callbacks.onPin).toHaveBeenLastCalledWith("thread", false);
    rerender(renderRow(false, true));
    fireEvent.click(screen.getByRole("button", { name: "从分区中移除" }));
    expect(change).toHaveBeenCalledExactlyOnceWith("thread", null);
    expect(callbacks.onPin).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    expect(callbacks.onArchive).toHaveBeenCalledExactlyOnceWith("thread", true);
    expect(callbacks.onSwitch).not.toHaveBeenCalled();
  });

  it.each([
    ["置顶聊天", "置顶聊天"], ["取消置顶聊天", "取消置顶"], ["从分区中移除", "从分区中移除"], ["归档", "归档聊天"],
  ])("shows the %s action hint without opening the thread preview over it", (label, hint) => {
    vi.useFakeTimers();
    try {
      const { container } = render(<SessionRow {...callbacks}
        conversation={{ id: "thread", title: "Team chat", pinned: label === "取消置顶聊天", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={false} renaming={false} renameValue="" waitingLabel={null}
        onRemoveFromSection={label === "从分区中移除" ? vi.fn() : undefined} />);
      const row = container.querySelector<HTMLElement>("[data-session-row]")!;
      const button = screen.getByRole("button", { name: label });
      fireEvent.pointerEnter(row);
      fireEvent.pointerEnter(button);
      act(() => { vi.advanceTimersByTime(149); });
      expect(screen.queryByRole("tooltip")).toBeNull();
      act(() => { vi.advanceTimersByTime(550); });
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.textContent).toBe(hint);
      expect(button.getAttribute("aria-describedby")).toBe(tooltip.id);
      expect(button.hasAttribute("title")).toBe(false);
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();
      fireEvent.keyDown(button, { key: "Escape" });
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.pointerLeave(button);
      act(() => button.focus());
      expect(screen.getByRole("tooltip").textContent).toBe(hint);
      fireEvent.pointerDown(button);
      fireEvent.click(button);
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(callbacks.onSwitch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps action keyboard focus and only shows hints for previously activated triggers", async () => {
    render(<SessionRow {...callbacks} conversation={{ id: "thread", title: "Team chat", updatedAt: "today" }}
      sessionStatus="idle" active={false} menuOpen={false} renaming={false} renameValue="" waitingLabel={null} />);
    const title = screen.getByRole("button", { name: "Team chat" });
    const pin = screen.getByRole("button", { name: "置顶聊天" });
    const archive = screen.getByRole("button", { name: "归档" });
    for (const button of [pin, archive]) {
      const matches = button.matches.bind(button);
      vi.spyOn(button, "matches").mockImplementation(selector => selector === ":focus-visible" || matches(selector));
    }
    for (const trigger of [title, pin, archive, pin, title]) {
      await act(async () => { trigger.focus(); });
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute("aria-describedby")).toBeNull();
      expect(screen.queryByRole("tooltip")).toBeNull();
    }
    fireEvent.pointerMove(pin, { pointerType: "mouse" });
    fireEvent.pointerLeave(pin);
    act(() => pin.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("置顶聊天");
    await act(async () => { archive.focus(); });
    expect(document.activeElement).toBe(archive);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(callbacks.onSwitch).not.toHaveBeenCalled();
    expect(callbacks.onArchive).not.toHaveBeenCalled();
    expect(callbacks.onPin).not.toHaveBeenCalled();
  });

  it("keeps the restore button accessible before and after the first pointer interaction", async () => {
    const onOpen = vi.fn(), onRestore = vi.fn();
    render(<ArchivedSessionRow conversation={{ id: "archived", title: "Team chat", archived: true, updatedAt: "today" }}
      active={false} onOpen={onOpen} onRestore={onRestore} />);
    const title = screen.getByRole("button", { name: "Team chat" });
    const restore = screen.getByRole("button", { name: "取消归档 Team chat" });
    const matches = restore.matches.bind(restore);
    vi.spyOn(restore, "matches").mockImplementation(selector => selector === ":focus-visible" || matches(selector));
    await act(async () => { restore.focus(); });
    expect(document.activeElement).toBe(restore);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => title.focus());
    fireEvent.pointerDown(restore);
    act(() => restore.focus());
    expect(screen.getByRole("tooltip").textContent).toBe(restore.getAttribute("aria-label"));
    fireEvent.keyDown(restore, { key: "Escape" });
    expect(document.activeElement).toBe(restore);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(restore);
    expect(onRestore).toHaveBeenCalledExactlyOnceWith("archived");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps branch creation scoped to a context invocation", () => {
    render(<SessionRow {...callbacks} conversation={{ id: "thread", title: "Team chat", updatedAt: "today" }}
      sessionStatus="idle" active={false} menuOpen renaming={false} renameValue="" waitingLabel={null} onFork={vi.fn()} />);
    expect(screen.getByRole("menu", { name: "会话操作" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "分叉" })).toBeNull();
  });

  it.each(["pointer", "keyboard"])("keeps actions hover-driven while the %s context menu owns focus", (source) => {
    function MenuRow() {
      const [open, setOpen] = useState<string | null>(null);
      return <SessionRow {...callbacks} conversation={{ id: "thread", title: "Team chat", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={!!open} renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={setOpen} />;
    }
    render(<MenuRow />);
    const owner = screen.getByRole("button", { name: "Team chat" });
    const row = owner.closest<HTMLElement>("[data-session-row]")!;
    if (source === "pointer") fireEvent.contextMenu(owner, { clientX: 76, clientY: 270 });
    else fireEvent.keyDown(owner, { key: "F10", shiftKey: true });
    const menu = screen.getByRole("menu", { name: "会话操作" });
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(owner.getAttribute("aria-expanded")).toBe("true");
    expect(owner.getAttribute("aria-controls")).toBe(menu.id);
    expect(row.dataset.previewActions).toBe("row-hover");
    expect(row.hasAttribute("data-menu-open")).toBe(false);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(owner);
    expect(owner.getAttribute("aria-expanded")).toBe("false");
    expect(callbacks.onSwitch).not.toHaveBeenCalled();
  });

  it.each(["F10", "ContextMenu"])("anchors %s on the entire recent chat row and leaves its nested controls independent", key => {
    function RecentChat() {
      const [open, setOpen] = useState<string | null>(null);
      return <SessionRow {...callbacks} rowId="recent:thread" recentRow
        conversation={{ id: "thread", title: "Team chat", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={!!open} renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={setOpen} />;
    }
    render(<RecentChat />);
    const owner = screen.getByRole("button", { name: "Team chat" });
    const row = owner.closest<HTMLElement>("[data-session-row]")!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 391, 174, 30));
    vi.spyOn(owner, "getBoundingClientRect").mockReturnValue(new DOMRect(58, 396, 99, 20));
    const shortcut = { key, shiftKey: key === "F10" };
    fireEvent.keyDown(owner, shortcut);
    const menu = screen.getByRole("menu", { name: "会话操作" });
    expect([menu.style.left, menu.style.top]).toEqual(["50px", "421px"]);
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(owner.getAttribute("aria-expanded")).toBe("true");
    expect(row.hasAttribute("data-recent-row")).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(owner);
    expect(owner.getAttribute("aria-expanded")).toBe("false");
    for (const label of ["置顶聊天", "归档聊天"]) {
      fireEvent.keyDown(screen.getByRole("button", { name: label }), shortcut);
      expect(screen.queryByRole("menu")).toBeNull();
    }
    expect(callbacks.onSwitch).not.toHaveBeenCalled();
    expect(callbacks.onArchive).not.toHaveBeenCalled();
    expect(callbacks.onPin).not.toHaveBeenCalled();
  });

  it("keeps recent chat actions independently clickable without a second preview or tooltip", () => {
    vi.useFakeTimers();
    try {
      render(<SessionRow {...callbacks} rowId="recent:thread" recentRow
        conversation={{ id: "thread", title: "Team chat", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={false} renaming={false} renameValue="" waitingLabel={null} />);
      for (const label of ["置顶聊天", "归档聊天"]) {
        const button = screen.getByRole("button", { name: label });
        fireEvent.pointerEnter(button);
        act(() => { vi.advanceTimersByTime(700); });
        expect(screen.queryByRole("tooltip")).toBeNull();
        expect(screen.queryByTestId("session-row-hover-card")).toBeNull();
        fireEvent.click(button);
        fireEvent.pointerLeave(button);
      }
      expect(callbacks.onPin).toHaveBeenCalledExactlyOnceWith("thread", true);
      expect(callbacks.onArchive).toHaveBeenCalledExactlyOnceWith("thread", true);
      expect(callbacks.onSwitch).not.toHaveBeenCalled();
      expect(callbacks.onSetMenuFor).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the desktop conversation glyphs and keeps move destinations scoped to the owner", () => {
    const changeSection = vi.fn();
    function MenuRow({ pinned }: { pinned: boolean }) {
      const [open, setOpen] = useState<string | null>(null);
      return <SessionRow {...callbacks} conversation={{ id: "thread", title: "Team chat", updatedAt: "today", pinned,
        readState: { revision: "1", firstUnread: null }, workspaceRoot: "/test", gitBranch: "main" }}
        sessionStatus="idle" active={false} menuOpen={!!open} renaming={false} renameValue="" waitingLabel={null}
        projectOptions={[{ id: "p", name: "Project name" }]}
        sectionOptions={[{ id: "s", name: "Section name" }]} onNewSection={vi.fn()} onSectionChange={changeSection}
        onFork={vi.fn()} onSetMenuFor={setOpen} />;
    }
    const view = render(<MenuRow pinned={false} />);
    const owner = screen.getByRole("button", { name: "Team chat" });
    fireEvent.contextMenu(owner, { clientX: 76, clientY: 270 });
    const item = (name: string) => screen.getByRole("menuitem", { name, exact: true });
    const icon = (name: string) => item(name).querySelector(".mc-menu-leading-icon svg");
    const labels = ["置顶", "重命名", "复制", "标记为未读", "移至项目", "移至分区", "分叉", "归档", "删除"];
    expect(screen.getAllByRole("menuitem")).toEqual(labels.map(item));
    for (const name of labels) expect(icon(name)?.getAttribute("viewBox"), name).toBe("0 0 16 16");
    for (const name of ["移至项目", "移至分区", "分叉", "复制"]) {
      expect(item(name).querySelector(":scope > svg")?.getAttribute("viewBox")).toBe("0 0 20 20");
    }
    const pin = icon("置顶")?.innerHTML;
    fireEvent.click(item("移至分区"));
    const section = screen.getByRole("menuitemcheckbox", { name: "Section name", checked: false });
    expect(section.querySelector(".mc-menu-leading-icon")?.childElementCount).toBe(0);
    expect(icon("新建分区…")?.getAttribute("viewBox")).toBe("0 0 16 16");
    fireEvent.click(section);
    expect(changeSection).toHaveBeenCalledExactlyOnceWith("thread", "s");
    expect(screen.queryByRole("menu")).toBeNull();
    view.rerender(<MenuRow pinned />);
    fireEvent.contextMenu(owner, { clientX: 76, clientY: 270 });
    expect(icon("取消置顶")?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(icon("取消置顶")?.innerHTML).not.toEqual(pin);
    fireEvent.click(item("复制"));
    for (const name of ["复制深度链接", "复制为 Markdown", "复制工作目录"]) {
      expect(icon(name)?.innerHTML).toEqual(icon("复制")?.innerHTML);
    }
    expect(callbacks.onSwitch).not.toHaveBeenCalled();
  });

  it("anchors the pointer menu and its Copy flyout without preselecting Rename", () => {
    function MenuRow() {
      const [open, setOpen] = useState<string | null>(null);
      return <SessionRow {...callbacks} conversation={{ id: "thread", title: "Team chat", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={!!open} renaming={false} renameValue="" waitingLabel={null}
        onFork={vi.fn()} onSetMenuFor={setOpen} />;
    }
    vi.useFakeTimers();
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(180);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(253);
    try {
      render(<MenuRow />);
      const owner = screen.getByRole("button", { name: "Team chat" });
      fireEvent.contextMenu(owner, { clientX: 76, clientY: 270 });
      const menu = screen.getByRole("menu", { name: "会话操作" });
      expect(document.activeElement).toBe(menu);
      expect(screen.queryByRole("menuitem", { name: "移至项目" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "移至分区" })).toBeNull();
      expect(menu.dataset.side).toBe("right");
      expect(menu.style.left).toBe("76px");
      expect(menu.style.top).toBe("270px");
      expect(menu.style.margin).toBe("1px");
      expect(menu.style.translate).toBe("2px");
      expect(menu.style.padding).toBe("6px");
      expect(screen.getAllByRole("separator")).toHaveLength(2);
      expect(screen.getByRole("menuitem", { name: "分叉" }).hasAttribute("aria-haspopup")).toBe(false);
      const copy = screen.getByRole("menuitem", { name: "复制", exact: true });
      expect(copy.nextElementSibling?.getAttribute("role")).toBe("separator");
      expect(copy.style.fontSize).toBe("var(--text-sm)");
      vi.spyOn(copy, "getBoundingClientRect").mockReturnValue(new DOMRect(85, 417.25, 168, 30.5625));
      fireEvent.mouseMove(copy, { clientX: 122, clientY: 430 });
      act(() => vi.advanceTimersByTime(99));
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      act(() => vi.advanceTimersByTime(1));
      const flyout = screen.getByRole("menu", { name: "复制" });
      expect(flyout.dataset.side).toBe("right");
      expect(flyout.style.left).toBe("253px");
      expect(flyout.style.top).toBe("406px");
      expect(flyout.style.margin).toBe("1px");
      expect(flyout.style.padding).toBe("6px");
      expect(document.activeElement).toBe(copy);
      const originalRatio = Object.getOwnPropertyDescriptor(window, "devicePixelRatio")!;
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
      try {
        fireEvent(window, new Event("resize"));
        expect(flyout.style.left).toBe("0px");
        expect(flyout.style.top).toBe("0px");
        expect(flyout.style.translate).toBe("253px 406.5px");
        expect(flyout.style.willChange).toBe("transform");
      } finally {
        Object.defineProperty(window, "devicePixelRatio", originalRatio);
      }
      fireEvent.keyDown(copy, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(owner);
      fireEvent.contextMenu(owner, { clientX: window.innerWidth - 80, clientY: window.innerHeight - 79 });
      const flipped = screen.getByRole("menu", { name: "会话操作" });
      expect(flipped.dataset.side).toBe("left");
      expect(flipped.style.left).toBe(`${window.innerWidth - 80 - 182}px`);
      expect(flipped.style.top).toBe(`${window.innerHeight - 6 - 255}px`);
      expect(flipped.style.translate).toBe("-2px");
      expect(callbacks.onSwitch).not.toHaveBeenCalled();
      expect(callbacks.onStartRename).not.toHaveBeenCalled();
    } finally {
      width.mockRestore();
      height.mockRestore();
      vi.useRealTimers();
    }
  });

  it("makes a deleting conversation visibly pending and non-interactive", () => {
    render(
      <SessionRow
        conversation={{
          id: "conv-delete",
          title: "Delete me",
          updatedAt: "2026-08-15T00:00:00Z",
        }}
        sessionStatus="running"
        active={false}
        deleting
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    expect(screen.queryByLabelText("正在删除会话")).toBeNull();
    expect(screen.queryByLabelText("正在处理")).toBeNull();
    expect((screen.getByRole("button", { name: "Delete me" }) as HTMLButtonElement).disabled).toBe(true);
    const row = screen.getByRole("button", { name: "Delete me" }).closest("[data-session-row]")!;
    fireEvent.contextMenu(row);
    fireEvent.keyDown(row, { key: "ContextMenu" });
    expect(callbacks.onSetMenuFor).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(row.querySelectorAll(".mc-session-action-rail button")).toHaveLength(0);
  });

  it("switches the active conversation on normal and modified clicks", () => {
    render(
      <SessionRow
        conversation={{ id: "conv-b", title: "Task B", updatedAt: "2026-08-15T00:00:00Z" }}
        sessionStatus="idle"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    const row = screen.getByRole("button", { name: "Task B" });
    fireEvent.click(row);
    fireEvent.click(row, { ctrlKey: true });
    fireEvent.click(row, { metaKey: true });
    expect(callbacks.onSwitch).toHaveBeenCalledTimes(3);
    expect(callbacks.onSwitch).toHaveBeenCalledWith("conv-b", "conv-b");
  });

  it("does not re-render an unchanged row when another row menu changes", () => {
    let unchangedTitleReads = 0;
    const firstConversation = {
      id: "conv-first",
      title: "First task",
      updatedAt: "2026-08-15T00:00:00Z",
    };
    const unchangedConversation = {
      id: "conv-unchanged",
      get title() {
        unchangedTitleReads += 1;
        return "Unchanged task";
      },
      updatedAt: "2026-08-15T00:00:01Z",
    };
    const renderRows = (firstMenuOpen: boolean) => (
      <>
        <SessionRow
          conversation={firstConversation}
          sessionStatus="idle"
          active={false}
          deleting={false}
          menuOpen={firstMenuOpen}
          renaming={false}
          renameValue=""
          waitingLabel={null}
          {...callbacks}
        />
        <SessionRow
          conversation={unchangedConversation}
          sessionStatus="idle"
          active={false}
          deleting={false}
          menuOpen={false}
          renaming={false}
          renameValue=""
          waitingLabel={null}
          {...callbacks}
        />
      </>
    );
    const { rerender } = render(renderRows(false));
    const readsAfterInitialRender = unchangedTitleReads;

    rerender(renderRows(true));

    expect(unchangedTitleReads).toBe(readsAfterInitialRender);
  });

  it("routes menu rename to onRenameFromMenu while keeping double-click inline rename on onStartRename", () => {
    const onRenameFromMenu = vi.fn();
    function MenuRow() {
      const [menuFor, setMenuFor] = useState<string | null>(null);
      return <SessionRow {...callbacks} rowId="recent:menu-owner"
        conversation={{ id: "menu-owner", title: "Menu owner", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={menuFor === "recent:menu-owner"}
        renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={setMenuFor} onRenameFromMenu={onRenameFromMenu} />;
    }
    render(<MenuRow />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Menu owner" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    expect(onRenameFromMenu).toHaveBeenCalledExactlyOnceWith("menu-owner", "Menu owner", "recent:menu-owner");
    expect(callbacks.onStartRename).not.toHaveBeenCalled();

    fireEvent.doubleClick(screen.getByText("Menu owner"));
    expect(callbacks.onStartRename).toHaveBeenCalledExactlyOnceWith("menu-owner", "Menu owner", "recent:menu-owner");
    expect(onRenameFromMenu).toHaveBeenCalledTimes(1);
  });

  it("uses PromptDialog for menu rename without blur submit and preserves Escape/backdrop/IME guards", async () => {
    const committed: Array<{ id: string; next: string }> = [];
    function DialogRow() {
      const [menuFor, setMenuFor] = useState<string | null>(null);
      return <SessionRow {...callbacks} rowId="recent:menu-owner"
        conversation={{ id: "menu-owner", title: "Menu owner", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={menuFor === "recent:menu-owner"}
        renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={setMenuFor}
        onRenameFromMenu={(id, currentTitle) => {
          void showPrompt({
            title: "重命名聊天",
            message: "聊天名称",
            defaultValue: currentTitle,
            confirmLabel: "保存",
            allowEmpty: true,
          }).then(next => {
            if (next !== null) committed.push({ id, next });
          });
        }} />;
    }
    render(<DialogRow />);
    const opener = screen.getByRole("button", { name: "Menu owner" });

    // Blur and Escape do not submit; Escape restores focus to opener
    fireEvent.keyDown(opener, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    const dialog1 = await screen.findByRole("dialog", { name: "重命名聊天" });
    const input1 = screen.getByRole("textbox", { name: "聊天名称" }) as HTMLInputElement;
    expect(input1.value).toBe("Menu owner");
    fireEvent.change(input1, { target: { value: "Edited then blurred" } });
    fireEvent.blur(input1);
    expect(screen.getByRole("dialog", { name: "重命名聊天" })).toBe(dialog1);
    expect(committed).toEqual([]);
    fireEvent.keyDown(input1, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(opener));

    // Backdrop dismiss does not submit
    fireEvent.keyDown(opener, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    fireEvent.click(document.querySelector(".mc-dialog-backdrop") as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([]);

    // Cancel button does not submit
    fireEvent.keyDown(opener, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([]);

    // IME Enter does not submit; real Enter submits and restores focus
    fireEvent.keyDown(opener, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    const input2 = screen.getByRole("textbox", { name: "聊天名称" });
    fireEvent.change(input2, { target: { value: "Dialog Enter Title" } });
    fireEvent.keyDown(input2, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input2, { key: "Enter", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "重命名聊天" })).toBeTruthy();
    expect(committed).toEqual([]);
    fireEvent.keyDown(input2, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([{ id: "menu-owner", next: "Dialog Enter Title" }]);
    await waitFor(() => expect(document.activeElement).toBe(opener));

    // Confirm button submits
    fireEvent.keyDown(opener, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    fireEvent.change(screen.getByRole("textbox", { name: "聊天名称" }), { target: { value: "Dialog Button Title" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([
      { id: "menu-owner", next: "Dialog Enter Title" },
      { id: "menu-owner", next: "Dialog Button Title" },
    ]);
  });

  it("W10ICO-09: renders semantic waiting pills without Clock3, shows error indicator, and wires one-click hover Archive", () => {
    const onArchive = vi.fn();
    const { container, rerender } = render(
      <SessionRow
        conversation={{ id: "s-approval", title: "Deploy check", updatedAt: "today" }}
        sessionStatus="waiting"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel="等待权限确认"
        waitingKind="approval"
        {...callbacks}
        onArchive={onArchive}
      />,
    );
    expect(container.querySelector("svg.lucide-clock-3")).toBeNull();
    const approvalPill = container.querySelector<HTMLElement>(".mc-session-status-pill");
    expect(approvalPill?.dataset.waitingKind).toBe("approval");
    expect(approvalPill?.textContent).toContain("待审批");

    const archiveBtn = container.querySelector<HTMLButtonElement>(".session-row-archive button")!;
    expect(archiveBtn).toBeTruthy();
    expect(archiveBtn.querySelector('svg[data-source-icon="archive-light-16"]')).toBeTruthy();
    fireEvent.click(archiveBtn);
    expect(onArchive).toHaveBeenCalledExactlyOnceWith("s-approval", true);

    rerender(
      <SessionRow
        conversation={{ id: "s-error", title: "Failed run", updatedAt: "today" }}
        sessionStatus="error"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
        onArchive={onArchive}
      />,
    );
    expect(container.querySelector('.mc-session-status-error[role="img"] svg[data-source-icon="circle-info-light-16"]')).toBeTruthy();
  });

  it("AUDIT261204-W10ICO-10: opens flicker-proof TaskRowHoverCard with metadata, supports click-to-rename inline commit, and closes on menu or Escape", async () => {
    vi.useFakeTimers();
    const onInlineRename = vi.fn();
    try {
      const { container } = render(
        <SessionRow
          conversation={{
            id: "hover-conv",
            title: "Very long thread title that gets clipped inside a narrow sidebar column",
            updatedAt: "2026-12-04T10:30:00Z",
            workspaceRoot: "/Users/dev/MiniCode",
            gitBranch: "codex/wave10",
            gitIsolated: true,
            environment: "local",
            summary: "User: Fix hover card | Assistant: Implemented Codex 26.1123 preview card",
            hasUnreadTurn: true,
          }}
          sessionStatus="idle"
          active={false}
          menuOpen={false}
          renaming={false}
          renameValue=""
          waitingLabel={null}
          projectName="MiniCode"
          {...callbacks}
          onInlineRename={onInlineRename}
        />,
      );

      const row = container.querySelector<HTMLElement>('[data-session-row="true"]')!;
      // Not shown before hover delay elapses
      fireEvent.pointerEnter(row);
      act(() => { vi.advanceTimersByTime(250); });
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      // Opens after 350ms delay
      act(() => { vi.advanceTimersByTime(120); });
      const card = screen.getByTestId("session-row-hover-card");
      expect(card.textContent).toContain("Very long thread title that gets clipped inside a narrow sidebar column");
      expect(card.querySelector('[data-meta-kind="project"]')?.textContent).toContain("MiniCode");
      expect(card.querySelector('[data-meta-kind="repository"]')?.textContent).toContain("codex/wave10");
      expect(card.querySelector('[data-meta-kind="environment"]')?.textContent).toContain("MiniCode");
      expect(card.querySelector(".mc-task-hover-card-summary")?.textContent).toContain("Implemented Codex 26.1123 preview card");
      expect(card.querySelector(".mc-task-hover-card-unread")).toBeTruthy();

      // Leaving row and entering card within grace period keeps card open (flicker-proof)
      fireEvent.pointerLeave(row);
      act(() => { vi.advanceTimersByTime(80); });
      fireEvent.pointerEnter(card);
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.getByTestId("session-row-hover-card")).toBeTruthy();

      // Clicking full title inside card enters inline rename mode with IME protection
      fireEvent.click(card.querySelector<HTMLButtonElement>(".mc-task-hover-card-title-btn")!);
      const renameInput = card.querySelector<HTMLInputElement>('input[aria-label="聊天标题"]')!;
      expect(renameInput).toBeTruthy();
      fireEvent.change(renameInput, { target: { value: "Renamed from hover card" } });
      fireEvent.keyDown(renameInput, { key: "Enter", isComposing: true });
      expect(onInlineRename).not.toHaveBeenCalled();
      fireEvent.keyDown(renameInput, { key: "Enter" });
      expect(onInlineRename).toHaveBeenCalledExactlyOnceWith("hover-conv", "Renamed from hover card");

      // Escape dismisses card when not editing
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("W10FW10B-01 & W10FW10B-02: closes hover card after rename when pointer left or blurred outside, on row click, on scroll/resize, and clamps tall cards by real height", () => {
    vi.useFakeTimers();
    const onInlineRename = vi.fn();
    const onSwitch = vi.fn();
    const origInnerHeight = window.innerHeight;
    const origInnerWidth = window.innerWidth;
    let rowTop = 740;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "session-row-hover-card") {
        return { left: 268, top: rowTop - 4, right: 588, bottom: rowTop - 4 + 260, width: 320, height: 260, x: 268, y: rowTop - 4, toJSON() {} } as DOMRect;
      }
      if (this.dataset?.sessionRow === "true") {
        return { left: 12, top: rowTop, right: 260, bottom: rowTop + 32, width: 248, height: 32, x: 12, y: rowTop, toJSON() {} } as DOMRect;
      }
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    try {
      const { container } = render(
        <div data-testid="sidebar-scroll-host">
          <SessionRow
            conversation={{
              id: "hover-clamp",
              title: "Bottom row task",
              updatedAt: "2026-12-04T10:30:00Z",
              workspaceRoot: "/Users/dev/MiniCode",
              gitBranch: "codex/w10b3",
              summary: "Detailed summary that increases card height beyond 200px",
            }}
            sessionStatus="idle"
            active={false}
            menuOpen={false}
            renaming={false}
            renameValue=""
            waitingLabel={null}
            projectName="MiniCode"
            {...callbacks}
            onSwitch={onSwitch}
            onInlineRename={onInlineRename}
          />
        </div>,
      );

      const row = container.querySelector<HTMLElement>('[data-session-row="true"]')!;
      const scrollHost = screen.getByTestId("sidebar-scroll-host");
      const openCard = () => {
        fireEvent.pointerEnter(row);
        act(() => { vi.advanceTimersByTime(360); });
        return screen.getByTestId("session-row-hover-card");
      };

      // 1. W10FW10B-02: tall card (260px) at bottom row (top=740, viewport=800) clamps to 800 - 260 - 8 = 532px
      const card1 = openCard();
      expect(card1.style.top).toBe("532px");

      // 2. W10FW10B-01: pointer leaves during rename + Enter closes hover card instead of stranding it
      fireEvent.click(card1.querySelector<HTMLButtonElement>(".mc-task-hover-card-title-btn")!);
      const input1 = card1.querySelector<HTMLInputElement>('input[aria-label="聊天标题"]')!;
      fireEvent.pointerLeave(card1);
      fireEvent.change(input1, { target: { value: "Updated via Enter" } });
      fireEvent.keyDown(input1, { key: "Enter" });
      expect(onInlineRename).toHaveBeenCalledExactlyOnceWith("hover-clamp", "Updated via Enter");
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      // 3. W10FW10B-01: pointer leaves during rename + Escape cancels and closes hover card
      const card2 = openCard();
      fireEvent.click(card2.querySelector<HTMLButtonElement>(".mc-task-hover-card-title-btn")!);
      const input2 = card2.querySelector<HTMLInputElement>('input[aria-label="聊天标题"]')!;
      fireEvent.pointerLeave(card2);
      fireEvent.keyDown(input2, { key: "Escape" });
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      // 4. W10FW10B-01: blur outside card commits and closes hover card even without prior pointerLeave
      const card3 = openCard();
      fireEvent.pointerEnter(card3);
      fireEvent.click(card3.querySelector<HTMLButtonElement>(".mc-task-hover-card-title-btn")!);
      const input3 = card3.querySelector<HTMLInputElement>('input[aria-label="聊天标题"]')!;
      fireEvent.change(input3, { target: { value: "Updated via Blur" } });
      fireEvent.blur(input3, { relatedTarget: document.body });
      expect(onInlineRename).toHaveBeenCalledWith("hover-clamp", "Updated via Blur");
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      // 5. W10FW10B-01: clicking the row closes the hover card synchronously while switching
      openCard();
      fireEvent.click(row.querySelector<HTMLButtonElement>(":scope > button")!);
      expect(onSwitch).toHaveBeenCalledWith("hover-clamp", "hover-clamp");
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      // 6. W10FW10B-02: capture-phase sidebar scroll & window resize close non-renaming card
      openCard();
      fireEvent.scroll(scrollHost);
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      openCard();
      fireEvent(window, new Event("resize"));
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      // 7. W10FW10B-02: while renaming, scroll repositions card and closes if row scrolls out of viewport
      rowTop = 300;
      const card4 = openCard();
      fireEvent.click(card4.querySelector<HTMLButtonElement>(".mc-task-hover-card-title-btn")!);
      rowTop = 180;
      fireEvent.scroll(scrollHost);
      expect(screen.getByTestId("session-row-hover-card").style.top).toBe("176px");
      rowTop = -60;
      fireEvent.scroll(scrollHost);
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
      vi.useRealTimers();
    }
  });

  it("reserves 36px for archive alone when the thread cannot be pinned", () => {
    render(<SessionRow {...callbacks} conversation={{ id: "thread", title: "Read only", updatedAt: "today" }}
      sessionStatus="idle" active={false} menuOpen={false} renaming={false} renameValue="" waitingLabel={null} onPin={undefined} />);
    const row = screen.getByRole("button", { name: "Read only" }).closest<HTMLElement>("[data-session-row]")!;
    expect(row.style.getPropertyValue("--session-trailing-width")).toBe("36px");
    expect(row.querySelectorAll(".mc-session-action-rail button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "归档" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "置顶聊天" })).toBeNull();
  });

  it("W10FW11A-02: keeps HTML5 and sortable drags separate and delivers the same thread MIME to the composer", async () => {
    const { MINICODE_THREAD_DRAG_MIME } = await import("../composer/pasted-text");
    const { addThreadReference, clearThreadReferences, getThreadReferences } = await import("../lib/thread-references");
    const { useAppStore } = await import("../stores");

    const original = useAppStore.getState();
    const conversation = { id: "sortable-thread-1", title: "Sortable Thread", updatedAt: "today", workspaceRoot: "/repo" };
    useAppStore.setState({ conversationId: "active-composer-owner", activeConversationDraftId: null, conversations: [conversation] });
    clearThreadReferences("active-composer-owner");

    const parentPointerDown = vi.fn();
    const activatorRef = vi.fn();
    const { container, rerender } = render(
      <div onPointerDown={parentPointerDown}>
        <SessionRow
          conversation={conversation}
          sessionStatus="idle"
          active={false}
          menuOpen={false}
          renaming={false}
          renameValue=""
          waitingLabel={null}
          dragActivatorRef={activatorRef}
          {...callbacks}
        />
      </div>,
    );

    const row = container.querySelector<HTMLElement>('[data-session-row="true"]')!;
    // 1. Outer row MUST NOT carry native draggable when @dnd-kit dragActivatorRef is attached
    expect(row.getAttribute("draggable")).toBeNull();

    // 2. Main row pointerDown still reaches parent @dnd-kit wrapper uninterrupted
    const mainButton = row.querySelector<HTMLButtonElement>(":scope > button")!;
    fireEvent.pointerDown(mainButton);
    expect(parentPointerDown).toHaveBeenCalledTimes(1);

    // 3. Action buttons never arm sorting. A whole-row pointer drag carries the thread payload.
    parentPointerDown.mockClear();
    for (const button of row.querySelectorAll(".mc-session-action-rail button")) fireEvent.pointerDown(button);
    expect(parentPointerDown).not.toHaveBeenCalled();
    expect(activatorRef).toHaveBeenCalledWith(mainButton);
    const composer = document.createElement("div");
    composer.className = "composer-container";
    const transfer = new Map<string, string>();
    const leave = vi.fn();
    const drop = vi.fn((event: DragEvent) => {
      const payload = JSON.parse(event.dataTransfer!.getData(MINICODE_THREAD_DRAG_MIME));
      const owner = useAppStore.getState().conversationId!;
      addThreadReference(owner, { ...payload, source: "drop" }, owner);
    });
    composer.addEventListener("dragover", event => event.preventDefault());
    composer.addEventListener("dragleave", leave);
    composer.addEventListener("drop", drop);
    const point = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: (x: number) => x > 200 ? composer : mainButton });
    const originalTransfer = globalThis.DataTransfer;
    const originalDragEvent = globalThis.DragEvent;
    Object.assign(globalThis, { DataTransfer: class {
      setData(key: string, value: string) { transfer.set(key, value); }
      getData(key: string) { return transfer.get(key); }
    }, DragEvent: class extends MouseEvent {
      dataTransfer: DataTransfer | null;
      constructor(name: string, init: DragEventInit) { super(name, init); this.dataTransfer = init.dataTransfer ?? null; }
    } });
    const { result: drag } = renderHook(useSidebarThreadDrag);
    const activatorEvent = new MouseEvent("pointerdown", { clientX: 20, clientY: 32 });
    mainButton.dispatchEvent(activatorEvent);
    const move = { activatorEvent, delta: { x: 280, y: 120 } } as DragMoveEvent;
    try {
      drag.current.start({ activatorEvent } as DragStartEvent);
      expect(drag.current.outsideSidebar(move)).toBe(true);
      expect(drag.current.outsideSidebar({ ...move, delta: { x: 12, y: -20 } })).toBe(false);
      expect(leave).toHaveBeenCalledTimes(1);
      expect(drag.current.outsideSidebar(move)).toBe(true);
      drag.current.cancel();
      expect(leave).toHaveBeenCalledTimes(2);
      expect(drop).not.toHaveBeenCalled();
      for (let i = 0; i < 2; i++) {
        drag.current.start({ activatorEvent } as DragStartEvent);
        expect(drag.current.outsideSidebar(move, true)).toBe(true);
      }
      expect(drop).toHaveBeenCalledTimes(2);
      expect(JSON.parse(transfer.get(MINICODE_THREAD_DRAG_MIME) || "{}")).toMatchObject({
        threadId: "sortable-thread-1", title: "Sortable Thread", workspaceRoot: "/repo",
      });
      expect(transfer.get("text/plain")).toBe("minicode://threads/sortable-thread-1");
      expect(getThreadReferences("active-composer-owner")).toEqual([
        expect.objectContaining({ threadId: "sortable-thread-1", title: "Sortable Thread" }),
      ]);
      useAppStore.setState({ conversationId: conversation.id });
      drag.current.start({ activatorEvent } as DragStartEvent);
      drag.current.outsideSidebar(move, true);
      expect(getThreadReferences(conversation.id)).toEqual([]);
    } finally {
      drag.current.cancel();
      if (point) Object.defineProperty(document, "elementFromPoint", point);
      else Reflect.deleteProperty(document, "elementFromPoint");
      Object.assign(globalThis, { DataTransfer: originalTransfer, DragEvent: originalDragEvent });
      clearThreadReferences("active-composer-owner");
      useAppStore.setState(original);
    }

    // 4. Non-sortable row (no dragActivatorRef) still permits outer native drag into composer
    rerender(
      <SessionRow
        conversation={{
          id: "plain-thread-2",
          title: "Plain Thread",
          updatedAt: "today",
          workspaceRoot: "/repo",
        }}
        sessionStatus="idle"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );
    const plainRow = container.querySelector<HTMLElement>('[data-session-row="true"]')!;
    expect(plainRow.getAttribute("draggable")).toBe("true");
    const plainTransfer = new Map<string, string>();
    fireEvent.dragStart(plainRow, {
      dataTransfer: { effectAllowed: "", setData: (m: string, v: string) => { plainTransfer.set(m, v); } },
    });
    expect(JSON.parse(plainTransfer.get(MINICODE_THREAD_DRAG_MIME) || "{}")).toMatchObject({
      threadId: "plain-thread-2",
      title: "Plain Thread",
    });
  });

  it("guards inline rename IME/defaultPrevented Escape, stops propagation, and respects active focus traps", async () => {
    const onCommitRename = vi.fn();
    const onCancelRename = vi.fn();
    const parentKeyDown = vi.fn();
    function TrapOverlay() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={ref} role="dialog" aria-modal="true" aria-label="Trap">
          <button type="button">Trap action</button>
        </div>
      );
    }

    const rowProps = {
      conversation: {
        id: "ime-thread",
        title: "IME Thread",
        updatedAt: "today",
        workspaceRoot: "/repo",
      },
      sessionStatus: "idle" as const,
      active: false,
      menuOpen: false,
      renameValue: "Renamed",
      waitingLabel: null,
      ...callbacks,
      onCommitRename,
      onCancelRename,
    };

    const { rerender } = render(
      <div onKeyDown={parentKeyDown}>
        <SessionRow {...rowProps} renaming />
      </div>,
    );
    const input = screen.getByRole("textbox", { name: "聊天标题" });
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    act(() => { input.dispatchEvent(imeEsc); });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(parentKeyDown).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Process" });
    expect(onCancelRename).not.toHaveBeenCalled();
    expect(onCommitRename).not.toHaveBeenCalled();

    const preventedEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedEsc.preventDefault();
    act(() => { input.dispatchEvent(preventedEsc); });
    expect(onCancelRename).not.toHaveBeenCalled();

    // Normal Escape cancels rename and restores focus to row button when no trap is active
    parentKeyDown.mockClear();
    const validEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(validEsc); });
    expect(validEsc.defaultPrevented).toBe(true);
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(onCancelRename).toHaveBeenCalledTimes(1);
    rerender(
      <div onKeyDown={parentKeyDown}>
        <SessionRow {...rowProps} renaming={false} />
      </div>,
    );
    await waitFor(() => expect(document.activeElement?.getAttribute("data-interactive-row-button")).toBe("true"));

    // Escape followed immediately by mounting a focus trap must not steal focus from the trap
    rerender(
      <div onKeyDown={parentKeyDown}>
        <SessionRow {...rowProps} renaming />
      </div>,
    );
    const input2 = screen.getByRole("textbox", { name: "聊天标题" });
    act(() => {
      fireEvent.keyDown(input2, { key: "Escape" });
      rerender(
        <div onKeyDown={parentKeyDown}>
          <SessionRow {...rowProps} renaming={false} />
          <TrapOverlay />
        </div>,
      );
    });
    const trapBtn = screen.getByRole("button", { name: "Trap action" });
    trapBtn.focus();
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(trapBtn);
  });

  it("ignores IME composing ContextMenu and Shift+F10 events via isImeComposingEvent", () => {
    const onSetMenuFor = vi.fn();
    render(
      <SessionRow
        conversation={{ id: "ctx-ime", title: "Context IME", updatedAt: "today", workspaceRoot: "/repo" }}
        sessionStatus="idle"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
        onSetMenuFor={onSetMenuFor}
      />,
    );
    const button = screen.getByRole("button", { name: "Context IME" });
    button.focus();

    fireEvent.keyDown(button, { key: "ContextMenu", isComposing: true });
    fireEvent.keyDown(button, { key: "ContextMenu", keyCode: 229 });
    fireEvent.keyDown(button, { key: "F10", shiftKey: true, isComposing: true });
    fireEvent.keyDown(button, { key: "F10", shiftKey: true, keyCode: 229 });
    fireEvent.keyDown(button, { key: "Process", shiftKey: true });
    const processNativeCtx = new KeyboardEvent("keydown", { key: "Process", bubbles: true, cancelable: true });
    Object.defineProperty(processNativeCtx, "keyCode", { value: 93 });
    act(() => { button.dispatchEvent(processNativeCtx); });
    expect(onSetMenuFor).not.toHaveBeenCalled();

    fireEvent.keyDown(button, { key: "ContextMenu" });
    expect(onSetMenuFor).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(button, { key: "F10", shiftKey: true });
    expect(onSetMenuFor).toHaveBeenCalledTimes(2);
  });

  it("supports archivePreview mode: opens archived preview, keeps unarchive, and disables pin/drag/menu/rename/hover-card/status indicators", () => {
    vi.useFakeTimers();
    const onOpenArchived = vi.fn();
    const onArchive = vi.fn();
    const onPin = vi.fn();
    const onStartRename = vi.fn();
    const onSwitch = vi.fn();
    const onSetMenuFor = vi.fn();
    const archivedConversation = {
      id: "arch-preview-1",
      title: "Archived Preview Thread",
      updatedAt: "2026-12-20T10:00:00Z",
      archived: true,
      hasUnreadTurn: true,
      summary: "Should not appear in hover card",
    };
    try {
      const { container } = render(
        <SessionRow
          {...callbacks}
          conversation={archivedConversation}
          sessionStatus="running"
          active={false}
          archivePreview
          onOpenArchived={onOpenArchived}
          onArchive={onArchive}
          onPin={onPin}
          onStartRename={onStartRename}
          onSwitch={onSwitch}
          onSetMenuFor={onSetMenuFor}
          dictationPhase="recording"
          menuOpen={false}
          renaming={false}
          renameValue=""
          waitingLabel={null}
        />,
      );

      const row = container.querySelector<HTMLElement>('[data-session-row="true"]')!;
      const button = screen.getByRole("button", { name: "Archived Preview Thread" }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.hasAttribute("aria-haspopup")).toBe(false);
      expect(button.hasAttribute("aria-expanded")).toBe(false);
      expect(button.hasAttribute("aria-keyshortcuts")).toBe(false);
      expect(row.hasAttribute("draggable")).toBe(false);
      expect(row.hasAttribute("data-unread")).toBe(false);
      expect(row.hasAttribute("data-sidebar-cycle-item")).toBe(true);

      // Status, unread, and dictation indicators suppressed on archive preview rows.
      expect(screen.queryByLabelText("正在处理")).toBeNull();
      expect(screen.queryByLabelText("未读")).toBeNull();
      expect(screen.queryByTestId("session-row-dictation-badge")).toBeNull();

      // Clicking opens archived preview instead of switching live thread.
      fireEvent.click(button);
      expect(onOpenArchived).toHaveBeenCalledExactlyOnceWith(archivedConversation);
      expect(onSwitch).not.toHaveBeenCalled();

      // Double-click does not trigger rename.
      fireEvent.doubleClick(screen.getByText("Archived Preview Thread"));
      expect(onStartRename).not.toHaveBeenCalled();

      // Context menu and keyboard shortcuts are suppressed.
      fireEvent.contextMenu(row);
      fireEvent.keyDown(row, { key: "ContextMenu" });
      fireEvent.keyDown(row, { key: "F10", shiftKey: true });
      expect(onSetMenuFor).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu")).toBeNull();

      // Pin button hidden; unarchive button stays available.
      expect(row.querySelector(".session-row-pin")).toBeNull();
      const unarchiveBtn = row.querySelector<HTMLButtonElement>(".session-row-archive button")!;
      expect(unarchiveBtn).toBeTruthy();
      fireEvent.pointerEnter(row);
      fireEvent.pointerEnter(unarchiveBtn);
      fireEvent.pointerLeave(unarchiveBtn, { relatedTarget: row });
      act(() => { vi.advanceTimersByTime(600); });
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      fireEvent.click(unarchiveBtn);
      expect(onArchive).toHaveBeenCalledExactlyOnceWith("arch-preview-1", false);
      expect(onPin).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
