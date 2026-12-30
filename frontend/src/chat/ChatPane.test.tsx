/* @vitest-environment jsdom */

import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPane } from "./ChatPane";
import { useAppStore } from "../stores";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";

const { messageRenders, summaryRenders, messageFixture } = vi.hoisted(() => ({
  messageRenders: vi.fn(),
  summaryRenders: vi.fn(),
  messageFixture: { extra: null as (() => JSX.Element) | null },
}));
vi.mock("./MessageList", () => ({
  MessageList: () => {
    messageRenders();
    const Extra = messageFixture.extra;
    return <div>messages{Extra ? <Extra /> : null}</div>;
  },
}));
vi.mock("../composer/Composer", () => ({ Composer: () => <textarea aria-label="composer" /> }));
vi.mock("./ChatContextCard", () => ({ ChatContextCard: ({ displayMode }: { displayMode: string }) => { summaryRenders(displayMode); return <aside>context</aside>; } }));

describe("ChatPane search shortcuts", () => {
  beforeEach(() => {
    messageFixture.extra = null;
    useAppStore.setState({
      conversationId: "conv-chat-pane",
      pendingConversationSwitchId: null,
      conversationHydration: {},
      conversations: [], conversationMessages: {},
      messages: [],
      appMode: "cowork",
      panelSlots: [{ id: "main-chat", kind: "chat", focused: true }],
      contextCardPinned: false,
      contextCardCollapsed: true,
    });
  });

  afterEach(() => { messageFixture.extra = null; cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("updates only the summary at layout breakpoints while a sidebar animates", () => {
    let resized: ResizeObserverCallback;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resized = callback; }
      observe() {} disconnect() {}
    });
    render(<ChatPane />);
    messageRenders.mockClear(); summaryRenders.mockClear();
    for (const width of [1210, 1240, 1280, 1320, 1400]) act(() => resized([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(messageRenders).not.toHaveBeenCalled();
    expect(summaryRenders).not.toHaveBeenCalled();
    act(() => resized([{ contentRect: { width: 1600 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(summaryRenders).toHaveBeenCalledWith("gutter");
    expect(messageRenders).not.toHaveBeenCalled();
  });

  it("opens a body-portaled search overlay on Ctrl+F, keeps it open and selects query on repeat Ctrl+F, and closes with Escape", async () => {
    messageFixture.extra = () => <p>alpha needle phrase and multiline block</p>;
    const { container } = render(<ChatPane />);

    const pane = container.querySelector<HTMLElement>(".chat-pane");
    expect(pane?.style.display).toBe("grid");
    expect(pane?.classList.contains("flex")).toBe(false);
    expect(pane?.classList.contains("flex-col")).toBe(false);

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const search = await screen.findByPlaceholderText("在对话中搜索…") as HTMLInputElement;
    const layout = container.querySelector(".chat-pane-layout");
    const main = container.querySelector(".chat-pane-main");
    const messages = container.querySelector(".chat-pane-message-transition");
    const composerRegion = container.querySelector(".chat-pane-composer-region");
    expect(search).toBeTruthy();
    expect(document.body.contains(search)).toBe(true);
    expect(search.closest(".chat-search-portal")?.parentElement).toBe(document.body);
    expect(pane?.getAttribute("data-search-active")).toBe("true");
    expect(layout?.parentElement).toBe(pane);
    expect(main?.parentElement).toBe(layout);
    expect(main?.contains(search)).toBe(false);
    expect(messages?.parentElement).toBe(main);
    expect(composerRegion?.parentElement).toBe(main);
    expect(composerRegion?.querySelector('[aria-label="composer"]')).toBeTruthy();
    expect(main?.nextElementSibling?.tagName).toBe("ASIDE");

    // Repeating Ctrl+F while open keeps the search bar mounted, retains the query, and selects it.
    fireEvent.change(search, { target: { value: "alpha needle" } });
    search.blur();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const sameInput = screen.getByPlaceholderText("在对话中搜索…") as HTMLInputElement;
    expect(sameInput).toBe(search);
    expect(sameInput.value).toBe("alpha needle");
    expect(document.activeElement).toBe(sameInput);
    expect([sameInput.selectionStart, sameInput.selectionEnd]).toEqual([0, "alpha needle".length]);
    expect(pane?.getAttribute("data-search-active")).toBe("true");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByPlaceholderText("在对话中搜索…")).toBeNull();
    expect(pane?.hasAttribute("data-search-active")).toBe(false);
    expect(container.querySelectorAll("mark[data-search-match]").length).toBe(0);
  });

  it("initializes search query from single-line transcript selection on open, but ignores multi-line selections", async () => {
    messageFixture.extra = () => (
      <div data-testid="selection-target">
        <p data-testid="line-one">  chosen-phrase  </p>
        <p data-testid="line-two">second-line</p>
      </div>
    );
    render(<ChatPane />);

    const lineOne = screen.getByTestId("line-one").firstChild!;
    const lineTwo = screen.getByTestId("line-two").firstChild!;
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    const singleRange = document.createRange();
    singleRange.setStart(lineOne, 0);
    singleRange.setEnd(lineOne, lineOne.textContent!.length);
    selection.addRange(singleRange);

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const searchInput = await screen.findByLabelText("搜索对话内容") as HTMLInputElement;
    expect(searchInput.value).toBe("chosen-phrase");
    fireEvent.keyDown(searchInput, { key: "Escape" });

    selection.removeAllRanges();
    const multiRange = document.createRange();
    multiRange.setStart(lineOne, 2);
    multiRange.setEnd(lineTwo, 6);
    vi.spyOn(selection, "toString").mockReturnValueOnce("chosen-phrase\nsecond");
    selection.addRange(multiRange);

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect((screen.getByLabelText("搜索对话内容") as HTMLInputElement).value).toBe("");
    selection.removeAllRanges();
  });

  it("lets a focused Monaco editor handle Ctrl+F instead of opening chat search", async () => {
    useAppStore.setState({
      appMode: "code",
      panelSlots: [
        { id: "main-chat", kind: "chat", focused: true },
        { id: "main-editor", kind: "editor", focused: false },
      ],
    });
    render(<><div role="textbox" aria-label="Monaco editor" tabIndex={0} /><ChatPane /></>);
    const editor = screen.getByRole("textbox", { name: "Monaco editor" });
    editor.focus();
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const findEvent = new KeyboardEvent("keydown", { key: "f", ...modifier, bubbles: true, cancelable: true });
      editor.dispatchEvent(findEvent);
      expect(findEvent.defaultPrevented).toBe(false);
    }
    expect(screen.queryByPlaceholderText("在对话中搜索…")).toBeNull();

    useAppStore.getState().focusPanel("main-editor");
    const focusedEditorEvent = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
    editor.dispatchEvent(focusedEditorEvent);
    expect(focusedEditorEvent.defaultPrevented).toBe(false);

    useAppStore.getState().focusPanel("main-chat");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(await screen.findByPlaceholderText("在对话中搜索…")).toBeTruthy();
  });

  it("shows opening progress while a switch waits for its public page and preserves the source draft", () => {
    useAppStore.setState({ draft: "Unsent prompt" });
    const { container } = render(<ChatPane />);
    expect(screen.getByText("messages")).toBeTruthy();
    const composer = screen.getByRole("textbox", { name: "composer" });
    fireEvent.change(composer, { target: { value: "Unsent prompt" } });

    act(() => useAppStore.setState({ pendingConversationSwitchId: "conv-next" }));
    expect(container.querySelector(".chat-pane")?.getAttribute("data-switching")).toBe("true");
    const messages = screen.getByText("messages");
    expect(messages.closest(".chat-pane-layout")?.hasAttribute("inert")).toBe(true);
    expect(messages.closest<HTMLElement>(".chat-pane-layout")?.style.visibility).toBe("hidden");
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
    expect(screen.getByRole("textbox", { hidden: true })).toBe(composer);
    expect(container.querySelector<HTMLElement>(".chat-pane-layout")?.style.visibility).toBe("hidden");
    expect(container.querySelector("aside")?.closest<HTMLElement>(".chat-pane-layout")?.style.visibility).toBe("hidden");
    const opening = screen.getByRole("status");
    expect(opening.textContent).toContain("正在加载聊天");
    expect(opening.className).toBe("chat-pane-switch-status");
    expect(opening.parentElement?.classList.contains("chat-pane")).toBe(true);
    expect(opening.hasAttribute("data-thread-opening-pending")).toBe(true);
    expect(opening.querySelector("svg.animate-spin")).toBeNull();
    const placeholder = container.querySelector("[data-thread-opening-composer]");
    expect(placeholder?.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder?.hasAttribute("inert")).toBe(true);
    expect(placeholder?.querySelectorAll("button, input, [contenteditable]")).toHaveLength(0);
    expect(placeholder?.textContent).toContain("和 MiniCode 一起工作");
    expect(useAppStore.getState().draft).toBe("Unsent prompt");

    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
    expect(screen.getByRole("textbox", { name: "composer" })).toBe(composer);
    expect(messages.closest(".chat-pane-layout")?.hasAttribute("inert")).toBe(false);
    expect((composer as HTMLTextAreaElement).value).toBe("Unsent prompt");
    expect(screen.getByText("messages")).toBe(messages);
    expect(screen.queryByText("正在加载聊天…")).toBeNull();
    expect(document.querySelector("[data-thread-opening-composer]")).toBeNull();
    expect(useAppStore.getState().draft).toBe("Unsent prompt");
  });

  it("keeps a cached target visible but read-only until navigation is confirmed", () => {
    useAppStore.setState({ draft: "source draft", conversationMessages: {
      "conv-next": [{ id: "target-user", role: "user", content: "cached target", timestamp: 1, artifacts: [] }],
    } });
    const { container } = render(<ChatPane />);
    const composer = screen.getByRole("textbox", { name: "composer" });
    act(() => useAppStore.setState({ pendingConversationSwitchId: "conv-next" }));
    expect(container.querySelector<HTMLElement>(".chat-pane-layout")?.style.visibility).not.toBe("hidden");
    expect(container.querySelector(".chat-pane-switch-status")?.getAttribute("data-preview")).toBe("true");
    expect(container.querySelector("[data-thread-opening-composer]")).toBeNull();
    expect(container.querySelector<HTMLElement>(".chat-pane-composer-region")?.inert).toBe(true);
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
    expect(useAppStore.getState().conversationId).toBe("conv-chat-pane");
    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
    expect(screen.getByRole("textbox", { name: "composer" })).toBe(composer);
    expect(useAppStore.getState().draft).toBe("source draft");
  });

  it("shows an informative hydration status while backend context is being restored", () => {
    useAppStore.setState({
      messages: [{ id: "cached", role: "user", content: "cached content", timestamp: 1, artifacts: [] }],
      conversationHydration: {
        "conv-chat-pane": { isHydrating: true, updatedAt: 1 },
      },
    });

    render(<ChatPane />);

    expect(screen.getByRole("status").textContent).toContain("正在恢复会话上下文、运行状态和工具记录");
    expect(screen.getByText("messages")).toBeTruthy();
    expect(screen.getByRole("status").querySelector(".animate-spin")).toBeNull();
  });

  it("keeps the verified empty thread editable while the backend restores its execution context", () => {
    const id = "conv-chat-pane";
    useAppStore.setState({
      conversations: [{ id, title: "New chat", messageCount: 0, updatedAt: "today" }],
      conversationHydration: { [id]: { isHydrating: true, updatedAt: 1 } },
      conversationMessages: { [id]: [] },
    });
    const { container } = render(<ChatPane />);
    const composer = screen.getByRole("textbox", { name: "composer" });
    expect(container.querySelector(".chat-pane-switch-status")).toBeNull();
    fireEvent.change(composer, { target: { value: "未发送的草稿" } });
    act(() => useAppStore.setState({ conversationHydration: {} }));
    expect(screen.getByRole("textbox", { name: "composer" })).toBe(composer);
    expect((composer as HTMLTextAreaElement).value).toBe("未发送的草稿");
    act(() => useAppStore.setState({ pendingConversationSwitchId: "other" }));
    expect(screen.getByRole("status").textContent).toContain("正在加载聊天");
  });

  it.each([undefined, 7])("does not treat a missing page as empty with %s reported messages", (messageCount) => {
    const id = "conv-chat-pane";
    useAppStore.setState({
      conversations: [{ id, title: "New chat", messageCount, updatedAt: "today" }],
      conversationHydration: { [id]: { isHydrating: true, updatedAt: 1 } },
      conversationMessages: { [id]: [] },
    });
    render(<ChatPane />);
    expect(screen.getByRole("status").textContent).toContain("正在加载聊天");
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
  });

  it("announces cold loading and keeps the actual composer hidden behind an inert placeholder", () => {
    useAppStore.setState({ conversationHydration: { "conv-chat-pane": { isHydrating: true, updatedAt: 1 } } });
    render(<ChatPane />);
    expect(screen.getByText("messages").closest<HTMLElement>(".chat-pane-layout")?.style.visibility).toBe("hidden");
    expect(screen.getByRole("status").textContent).toBe("正在加载聊天…");
    expect(screen.getByRole("status").querySelector(".animate-spin")).toBeNull();
    expect(document.querySelector("[data-thread-opening-composer]")?.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
    expect(screen.getByRole("textbox", { hidden: true })).toBeTruthy();
    act(() => useAppStore.setState({ conversationHydration: {} }));
    expect(screen.getByText("messages")).toBeTruthy();
    expect(screen.queryByText("正在加载聊天…")).toBeNull();
    expect(document.querySelector("[data-thread-opening-composer]")).toBeNull();
  });

  it("never mounts home empty-state background particles across theme, motion, and conversation return transitions", () => {
    const addListenerSpy = vi.spyOn(window, "addEventListener");
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");

    const { container } = render(<ChatPane />);
    expect(container.querySelector(".mc-home-aura")).toBeNull();
    expect(container.querySelector('canvas[data-variant="field"]')).toBeNull();
    expect(screen.getByRole("textbox", { name: "composer" })).toBeTruthy();
    expect(addListenerSpy.mock.calls.filter(([type]) => type === "pointermove")).toHaveLength(0);
    expect(rafSpy).not.toHaveBeenCalled();

    // Return to empty state after leaving an active thread and toggling theme/motion.
    act(() => {
      useAppStore.setState({
        resolvedTheme: "light",
        messages: [{ id: "m1", role: "user", content: "hello", timestamp: 1, artifacts: [] }],
      });
    });
    act(() => {
      useAppStore.getState().setReducedMotionPreference("on");
      useAppStore.setState({
        resolvedTheme: "dark",
        messages: [],
      });
    });
    expect(container.querySelector(".mc-home-aura")).toBeNull();
    expect(container.querySelector('canvas[data-variant="field"]')).toBeNull();

    act(() => {
      useAppStore.getState().setReducedMotionPreference("off");
    });
    expect(container.querySelector(".mc-home-aura")).toBeNull();
    expect(container.querySelector('canvas[data-variant="field"]')).toBeNull();
    expect(addListenerSpy.mock.calls.filter(([type]) => type === "pointermove")).toHaveLength(0);
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it("ignores hidden zero-width ResizeObserver reports so returning from Settings preserves pinned summary state", () => {
    let resized: ResizeObserverCallback;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1448);
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resized = callback; }
      observe() {}
      disconnect() {}
    });

    useAppStore.setState({ contextCardPinned: true, contextCardCollapsed: false });
    render(<ChatPane />);
    expect(summaryRenders).toHaveBeenLastCalledWith("shift");
    expect(useAppStore.getState().contextCardCollapsed).toBe(false);

    // Opening Settings hides the workbench pane with display:none -> ResizeObserver reports width 0.
    act(() => resized([{ contentRect: { width: 0 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(useAppStore.getState().contextCardCollapsed).toBe(false);
    expect(summaryRenders).toHaveBeenLastCalledWith("shift");

    // Returning at the original wide viewport preserves the pinned expanded summary.
    act(() => resized([{ contentRect: { width: 1448 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(useAppStore.getState().contextCardCollapsed).toBe(false);
    expect(summaryRenders).toHaveBeenLastCalledWith("shift");

    // Returning at a narrow overlay viewport still collapses the floating popover.
    act(() => resized([{ contentRect: { width: 0 } } as ResizeObserverEntry], {} as ResizeObserver));
    act(() => resized([{ contentRect: { width: 900 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(useAppStore.getState().contextCardCollapsed).toBe(true);
    expect(summaryRenders).toHaveBeenLastCalledWith("overlay");

    // Visible narrow resize also collapses; manually collapsed wide summary stays collapsed across hide/show.
    act(() => {
      useAppStore.setState({ contextCardCollapsed: false });
      resized([{ contentRect: { width: 1448 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    expect(useAppStore.getState().contextCardCollapsed).toBe(false);
    act(() => resized([{ contentRect: { width: 900 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(useAppStore.getState().contextCardCollapsed).toBe(true);

    act(() => resized([{ contentRect: { width: 1448 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(useAppStore.getState().contextCardCollapsed).toBe(true);
    act(() => resized([{ contentRect: { width: 0 } } as ResizeObserverEntry], {} as ResizeObserver));
    act(() => resized([{ contentRect: { width: 1448 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(useAppStore.getState().contextCardCollapsed).toBe(true);
  });

  it("ignores Escape and Enter during IME composition across both ChatPane and ChatSearch", async () => {
    messageFixture.extra = () => <><p>中文第一项</p><p>中文第二项</p></>;
    const { container } = render(<ChatPane />);

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const searchInput = await screen.findByLabelText("搜索对话内容") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "中文" } });
    expect(screen.getByText("1 个结果，共 2 个结果")).toBeTruthy();

    fireEvent.compositionStart(searchInput);
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    const imeEnter = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    searchInput.dispatchEvent(imeEsc);
    searchInput.dispatchEvent(imeEnter);

    expect(imeEsc.defaultPrevented).toBe(false);
    expect(imeEnter.defaultPrevented).toBe(false);
    expect(screen.getByLabelText("搜索对话内容")).toBe(searchInput);
    expect(searchInput.value).toBe("中文");
    expect(screen.getByText("1 个结果，共 2 个结果")).toBeTruthy();
    expect(container.querySelector(".chat-pane")?.getAttribute("data-search-active")).toBe("true");

    fireEvent.compositionEnd(searchInput);
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(screen.getByText("2 个结果，共 2 个结果")).toBeTruthy();

    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByLabelText("搜索对话内容")).toBeNull();
  });

  it("closes only the topmost modal dialog on first Escape while preserving chat search state, then closes search on second Escape", async () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const RawDialogHarness = () => {
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement>(null);
      const Modal = () => {
        const dialogRef = useFocusTrap(true, triggerRef);
        useEscapeKey(() => setOpen(false), true, dialogRef);
        return (
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="原始工具输出" tabIndex={-1}>
            <button type="button" onClick={() => setOpen(false)}>关闭对话框</button>
          </div>
        );
      };
      return (
        <>
          <p>raw-output-needle</p>
          <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>显示原始工具调用输出</button>
          {open && <Modal />}
        </>
      );
    };
    messageFixture.extra = () => <RawDialogHarness />;

    render(<ChatPane />);
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const searchInput = await screen.findByLabelText("搜索对话内容") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "raw-output-needle" } });
    expect(screen.getByText("1 个结果，共 1 个结果")).toBeTruthy();

    const rawTrigger = screen.getByRole("button", { name: "显示原始工具调用输出" });
    rawTrigger.focus();
    fireEvent.click(rawTrigger);
    expect(screen.getByRole("dialog", { name: "原始工具输出" })).toBeTruthy();

    // First Escape closes only the topmost dialog, keeps focus on trigger, and preserves search query & match.
    const closeBtn = screen.getByRole("button", { name: "关闭对话框" });
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "原始工具输出" })).toBeNull();
    expect(document.activeElement).toBe(rawTrigger);
    expect((screen.getByLabelText("搜索对话内容") as HTMLInputElement).value).toBe("raw-output-needle");
    expect(screen.getByText("1 个结果，共 1 个结果")).toBeTruthy();

    // Second Escape from the search layer closes the search bar.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("搜索对话内容")).toBeNull();
  });

  it("checks the active worktree before asking stale repository owners after handoff", async () => {
    const workspaceApi = await import("../protocol/workspace");
    const { WorktreeRestoreBanner, getLostWorktreeBlockReason, resetWorktreeRestoreStateForTests } =
      await import("./WorktreeRestoreBanner");
    resetWorktreeRestoreStateForTests();
    const root = "/repo";
    const checkout = "/profile/config/worktrees/conv_linked";
    const id = "conv_linked";
    const status = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktree").mockImplementation(async path => {
      if (path !== checkout) throw new Error("409 workspace owner changed");
      return {
        is_git_repo: true, is_worktree: true, current_path: checkout, main_repo_path: root,
        worktrees: [{ path: checkout, is_current: true }, { path: root, is_main: true }],
      };
    });
    const snapshots = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktreeSnapshots").mockResolvedValue({ snapshots: [] });
    try {
      useAppStore.setState({
        isConnected: true, conversationId: id, workingDirectory: checkout,
        recentWorkspaces: [{ path: root, name: "repo", lastOpened: "2026-12-04T00:00:00Z" }],
        conversations: [{ id, title: "Linked", workspaceRoot: checkout, worktreePath: checkout, gitIsolated: true }],
      });
      render(<WorktreeRestoreBanner />);
      await waitFor(() => expect(status).toHaveBeenCalledExactlyOnceWith(checkout));
      expect(snapshots).not.toHaveBeenCalled();
      expect(getLostWorktreeBlockReason(id)).toBeNull();
      expect(screen.queryByText("当前工作目录缺失")).toBeNull();
    } finally {
      status.mockRestore();
      snapshots.mockRestore();
      resetWorktreeRestoreStateForTests();
    }
  });

  it("detects modern ~/.minicode/worktrees/<hash>/<repo> missing worktrees, blocks sending until restored, and emits restore event + terminal resync", async () => {
    const workspaceApi = await import("../protocol/workspace");
    const {
      WorktreeRestoreBanner,
      WORKTREE_RESTORED_EVENT,
      getLostWorktreeBlockReason,
      resetWorktreeRestoreStateForTests,
    } = await import("./WorktreeRestoreBanner");
    resetWorktreeRestoreStateForTests();

    const repoRoot = "/Users/dev/projects/my-app";
    const modernWorktreePath = "/Users/dev/.minicode/worktrees/a1b2c3/my-app";
    const convId = "conv_modern_wt";

    const worktreeSpy = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktree").mockResolvedValue({
      is_git_repo: true,
      current_path: repoRoot,
      branch: "main",
      worktrees: [{ path: repoRoot, branch: "main", is_current: true, is_main: true }],
    });
    const snapshotsSpy = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktreeSnapshots").mockResolvedValue({
      snapshots: [
        {
          id: "snap-unrelated",
          conversation_id: "conv_other",
          branch: "other",
          original_path: "/Users/dev/.minicode/worktrees/zzzzzz/my-app",
          snapshot_sha: "111",
          snapshot_ref: "refs/snapshots/1",
          label: "other",
          created_at: "2026-12-04T00:00:00Z",
        },
        {
          id: "snap-modern",
          conversation_id: convId,
          branch: "minicode/conv_modern_wt",
          original_path: modernWorktreePath,
          snapshot_sha: "222",
          snapshot_ref: "refs/snapshots/2",
          label: "modern",
          created_at: "2026-12-04T00:01:00Z",
        },
      ],
    });
    const restoreSpy = vi.spyOn(workspaceApi, "restoreWorkspaceGitWorktree").mockResolvedValue({
      restored: true,
      snapshot_id: "snap-modern",
      path: modernWorktreePath,
      branch: "minicode/conv_modern_wt",
    });

    const restoredEvents: CustomEvent[] = [];
    const onRestored = (event: Event) => restoredEvents.push(event as CustomEvent);
    window.addEventListener(WORKTREE_RESTORED_EVENT, onRestored);

    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: convId,
        workingDirectory: modernWorktreePath,
        recentWorkspaces: [{ path: repoRoot, name: "my-app", lastOpened: "2026-12-04T00:00:00Z" }],
        conversations: [{
          id: convId,
          title: "Modern worktree chat",
          workspaceRoot: modernWorktreePath,
          worktreePath: modernWorktreePath,
          gitIsolated: true,
        }],
      });

      render(<WorktreeRestoreBanner />);
      await waitFor(() => expect(worktreeSpy).toHaveBeenCalledWith(repoRoot));
      await waitFor(() => expect(snapshotsSpy).toHaveBeenCalledWith(repoRoot, convId, { worktreePath: modernWorktreePath, repoRoot }));
      const restoreButton = await screen.findByRole("button", { name: "恢复工作树" });
      expect(getLostWorktreeBlockReason(convId)).toContain("工作树");

      fireEvent.click(restoreButton);
      await waitFor(() => expect(restoreSpy).toHaveBeenCalledWith(repoRoot, "snap-modern", modernWorktreePath, { worktreePath: modernWorktreePath, repoRoot }));
      await waitFor(() => expect(getLostWorktreeBlockReason(convId)).toBeNull());
      expect(restoredEvents).toHaveLength(1);
      expect(restoredEvents[0].detail).toMatchObject({
        conversationId: convId,
        path: modernWorktreePath,
        repoRoot,
      });
    } finally {
      window.removeEventListener(WORKTREE_RESTORED_EVENT, onRestored);
      resetWorktreeRestoreStateForTests();
      worktreeSpy.mockRestore();
      snapshotsSpy.mockRestore();
      restoreSpy.mockRestore();
    }
  });

  it("uses backend worktree_repo_root directly even when recentWorkspaces is empty", async () => {
    const workspaceApi = await import("../protocol/workspace");
    const { WorktreeRestoreBanner, resetWorktreeRestoreStateForTests } = await import("./WorktreeRestoreBanner");
    resetWorktreeRestoreStateForTests();
    const repoRoot = "/Users/dev/repos/backend-provided";
    const modernWorktreePath = "/Users/dev/.minicode/worktrees/deadbeef/backend-provided";
    const convId = "conv_backend_repo_root";
    const worktreeSpy = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktree").mockResolvedValue({
      is_git_repo: true,
      current_path: repoRoot,
      branch: "main",
      worktrees: [{ path: repoRoot, branch: "main", is_current: true, is_main: true }],
    });
    const snapshotsSpy = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktreeSnapshots").mockResolvedValue({
      snapshots: [{
        id: "snap-b2a",
        conversation_id: convId,
        branch: "minicode/conv_backend_repo_root",
        original_path: modernWorktreePath,
        snapshot_sha: "abc123",
        snapshot_ref: "refs/snapshots/b2a",
        label: "b2a",
        created_at: "2026-12-04T00:05:00Z",
      }],
    });
    const restoreSpy = vi.spyOn(workspaceApi, "restoreWorkspaceGitWorktree").mockResolvedValue({
      restored: true,
      snapshot_id: "snap-b2a",
      path: modernWorktreePath,
      branch: "minicode/conv_backend_repo_root",
    });

    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: convId,
        workingDirectory: modernWorktreePath,
        recentWorkspaces: [],
        conversations: [{
          id: convId,
          title: "Backend repo root worktree",
          workspaceRoot: modernWorktreePath,
          worktreePath: modernWorktreePath,
          worktreeRepoRoot: repoRoot,
          gitIsolated: true,
        } as unknown as import("../stores/types").ConversationMeta],
      });

      render(<WorktreeRestoreBanner />);
      await waitFor(() => expect(snapshotsSpy).toHaveBeenCalledWith(repoRoot, convId, { worktreePath: modernWorktreePath, repoRoot }));
      const restoreButton = await screen.findByRole("button", { name: "恢复工作树" });
      fireEvent.click(restoreButton);
      await waitFor(() => expect(restoreSpy).toHaveBeenCalledWith(repoRoot, "snap-b2a", modernWorktreePath, { worktreePath: modernWorktreePath, repoRoot }));
    } finally {
      resetWorktreeRestoreStateForTests();
      worktreeSpy.mockRestore();
      snapshotsSpy.mockRestore();
      restoreSpy.mockRestore();
    }
  });

  it("W10SELF-02: still discovers restorable snapshots when fetchWorkspaceGitWorktree throws 409 on a deleted worktree", async () => {
    const workspaceApi = await import("../protocol/workspace");
    const {
      WorktreeRestoreBanner,
      resetWorktreeRestoreStateForTests,
    } = await import("./WorktreeRestoreBanner");
    resetWorktreeRestoreStateForTests();

    const repoRoot = "/Users/dev/projects/isolated-repo";
    const deletedWorktreePath = "/Users/dev/.minicode/worktrees/deadbeef/isolated-repo";
    const convId = "conv_deleted_409";

    const worktreeSpy = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktree").mockRejectedValue(
      new Error("409 Conflict: workspace owner no longer exists"),
    );
    const snapshotsSpy = vi.spyOn(workspaceApi, "fetchWorkspaceGitWorktreeSnapshots").mockResolvedValue({
      snapshots: [{
        id: "snap-409",
        conversation_id: convId,
        branch: "minicode/conv_deleted_409",
        original_path: deletedWorktreePath,
        snapshot_sha: "409sha",
        snapshot_ref: "refs/snapshots/409",
        label: "409",
        created_at: "2026-12-04T00:10:00Z",
      }],
    });

    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: convId,
        workingDirectory: deletedWorktreePath,
        recentWorkspaces: [],
        conversations: [{
          id: convId,
          title: "Deleted 409 worktree",
          workspaceRoot: deletedWorktreePath,
          worktreePath: deletedWorktreePath,
          worktreeRepoRoot: repoRoot,
          gitIsolated: true,
        } as unknown as import("../stores/types").ConversationMeta],
      });

      render(<WorktreeRestoreBanner />);
      await waitFor(() => expect(snapshotsSpy).toHaveBeenCalledWith(repoRoot, convId, { worktreePath: deletedWorktreePath, repoRoot }));
      expect(await screen.findByRole("button", { name: "恢复工作树" })).toBeTruthy();
    } finally {
      resetWorktreeRestoreStateForTests();
      worktreeSpy.mockRestore();
      snapshotsSpy.mockRestore();
    }
  });

  it("UI13-03: renders read-only archived banner instead of Composer during archived preview and allows closing preview", async () => {
    const {
      closeArchivedConversationPreview,
      useArchivedPreviewStore,
    } = await import("./archived-preview-store");
    const archivedMeta = {
      id: "conv-archived-preview",
      title: "Archived architecture note",
      archived: true,
      updatedAt: "2026-12-04T00:00:00Z",
    } as unknown as import("../stores/types").ConversationMeta;
    useAppStore.setState({
      conversationId: "conv-chat-pane",
      conversations: [archivedMeta],
      conversationMessages: {
        "conv-archived-preview": [{ id: "arch-m1", role: "user", content: "archived question", timestamp: 1, artifacts: [] }],
      },
    });
    try {
      const { container } = render(<ChatPane />);
      expect(screen.getByRole("textbox", { name: "composer" })).toBeTruthy();

      act(() => {
        useArchivedPreviewStore.setState({ conversation: archivedMeta, loading: false, error: "" });
      });

      expect(screen.queryByRole("textbox", { name: "composer" })).toBeNull();
      const banner = screen.getByTestId("archived-conversation-readonly-banner");
      expect(banner.getAttribute("aria-label")).toBe("当前聊天已归档");
      expect(banner.textContent).toContain("Archived architecture note");
      expect(banner.textContent).toContain("取消归档并打开");
      expect(banner.textContent).toContain("删除");
      expect(container.querySelector<HTMLElement>(".chat-pane-composer-region")?.inert).toBe(false);

      fireEvent.click(screen.getByRole("button", { name: "完成" }));
      expect(screen.queryByTestId("archived-conversation-readonly-banner")).toBeNull();
      expect(screen.getByRole("textbox", { name: "composer" })).toBeTruthy();

      // W10FW2-03: clicking the already-active conversation exits archived preview via store event.
      act(() => {
        useArchivedPreviewStore.setState({ conversation: archivedMeta, loading: false, error: "" });
      });
      expect(screen.getByTestId("archived-conversation-readonly-banner")).toBeTruthy();
      await act(async () => {
        await useAppStore.getState().requestConversationSwitch("conv-chat-pane");
      });
      expect(screen.queryByTestId("archived-conversation-readonly-banner")).toBeNull();

      act(() => {
        useArchivedPreviewStore.setState({ conversation: { ...archivedMeta, title: "" }, loading: false, error: "" });
      });
      expect(screen.getByTestId("archived-conversation-readonly-banner").textContent).toContain("无标题聊天");
    } finally {
      closeArchivedConversationPreview();
    }
  });
});
