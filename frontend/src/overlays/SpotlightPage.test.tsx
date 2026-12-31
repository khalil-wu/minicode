/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { SpotlightPage } from "./SpotlightPage";
import { useSpotlightStore } from "./spotlight-store";

const mocks = vi.hoisted(() => ({
  searchConversations: vi.fn(),
  connection: { sessionId: "spot-sess-1" },
  toast: vi.fn(),
}));

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => mocks.connection }));
vi.mock("../protocol/conversation-search", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/conversation-search")>(),
  searchConversations: mocks.searchConversations,
}));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));

const makeHit = (index: number, overrides?: Partial<{
  id: string; title: string; snippet: string; message_id: string;
  archived: boolean; conversation_type: "main" | "side_chat";
}>) => ({
  conversation: {
    id: overrides?.id ?? `conv-${index}`,
    title: overrides?.title ?? `Chat Result ${index}`,
    created_at: `2026-12-05T10:${String(index % 60).padStart(2, "0")}:00Z`,
    updated_at: `2026-12-05T11:${String(index % 60).padStart(2, "0")}:00Z`,
    conversation_type: overrides?.conversation_type ?? "main" as const,
    archived: overrides?.archived ?? false,
    project_id: null,
    workspace_root: "/repo",
    execution_cwd: "/repo",
    worktree_path: "",
    git_isolated: false,
  },
  message_id: overrides?.message_id ?? `msg-${index}`,
  snippet: overrides?.snippet ?? `matched needle snippet #${index}`,
});

describe("SpotlightPage FE-016 & FE-017 regression suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connection.sessionId = "spot-sess-1";
    mocks.searchConversations.mockResolvedValue({ data: [], next_cursor: null });
    useSpotlightStore.setState({
      open: true,
      initialScope: "chats",
      initialQuery: "",
      initialDirection: null,
      directionRequest: null,
      returnFocusTo: null,
    });
    useAppStore.setState({
      isConnected: true,
      conversationId: "conv-current",
      workingDirectory: "/repo",
      conversations: [],
      availableSkills: [],
      messageRevealTarget: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("excludes temporary chats and stale same-host results while allowing a remote chat with the same id", async () => {
    useAppStore.setState({ conversations: [{ id: "private", title: "Temporary needle", ephemeral: true, updatedAt: "today" }] });
    mocks.searchConversations.mockResolvedValue({ data: [
      makeHit(1, { id: "private", title: "Stale local" }),
      { ...makeHit(2, { id: "private", title: "Shared remote" }), host_id: "ssh-lab" },
      { ...makeHit(3), conversation: { id: "hidden", title: "Other temporary", ephemeral: true } },
    ], next_cursor: null });
    render(<SpotlightPage standalone />);
    expect(screen.queryByText("Temporary needle")).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
    expect(await screen.findByText("Shared remote")).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });

  it("AUDIT261205-FE-017: renders all >30 chat hits without truncation, paginates via Load more button & scroll, and exposes full path from All scope", async () => {
    const page1 = Array.from({ length: 50 }, (_, idx) => makeHit(idx + 1));
    const page2 = Array.from({ length: 12 }, (_, idx) => makeHit(idx + 51));
    mocks.searchConversations
      .mockResolvedValueOnce({ data: page1, next_cursor: "cursor-page-2" })
      .mockResolvedValueOnce({ data: page2, next_cursor: null });

    render(<SpotlightPage standalone />);
    const main = screen.getByRole("main", { name: "全局 Spotlight 搜索" });
    const input = within(main).getByRole("combobox");

    fireEvent.change(input, { target: { value: "needle" } });

    // All 50 page-1 results appear in Chats scope (old 30-item truncation is gone!).
    await waitFor(() => expect(within(main).getAllByRole("option")).toHaveLength(50));
    expect(within(main).getByText("Chat Result 31")).toBeTruthy();
    expect(within(main).getByText("Chat Result 50")).toBeTruthy();

    // Select item #2 to verify pagination preserves current selection and results.
    fireEvent.keyDown(main, { key: "ArrowDown" });
    const secondOption = within(main).getAllByRole("option")[1];
    expect(secondOption.getAttribute("aria-selected")).toBe("true");

    // Click Load more to fetch page 2 -> total 62 options, selection stays on #2, button disappears when exhausted.
    const loadMoreBtn = within(main).getByTestId("spotlight-chat-load-more");
    fireEvent.click(loadMoreBtn);
    await waitFor(() => expect(within(main).getAllByRole("option")).toHaveLength(62));
    expect(within(main).getByText("Chat Result 62")).toBeTruthy();
    expect(within(main).getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    expect(within(main).queryByTestId("spotlight-chat-load-more")).toBeNull();

    // Switching to All scope shows quick summary (5) + explicit "View all chat results…" path back to Chats.
    fireEvent.click(within(main).getByRole("tab", { name: "全部" }));
    const viewAll = await within(main).findByText("查看全部聊天结果…");
    fireEvent.click(viewAll);
    expect(within(main).getByRole("tab", { name: "聊天" }).getAttribute("aria-selected")).toBe("true");
  });

  it("AUDIT261205-FE-017: triggers loadMore on listbox scroll near bottom and handles error + retry without showing false empty state", async () => {
    mocks.searchConversations
      .mockRejectedValueOnce(new Error("search index temporarily busy"))
      .mockResolvedValueOnce({ data: Array.from({ length: 50 }, (_, idx) => makeHit(idx + 1)), next_cursor: "scroll-p2" })
      .mockResolvedValueOnce({ data: [makeHit(51, { title: "Scroll Loaded 51" })], next_cursor: null });

    render(<SpotlightPage standalone />);
    const main = screen.getByRole("main", { name: "全局 Spotlight 搜索" });
    fireEvent.change(within(main).getByRole("combobox"), { target: { value: "needle" } });

    // Error banner + Retry button shown; empty state ("未找到匹配结果。") MUST NOT appear.
    const errorBox = await within(main).findByTestId("spotlight-chat-search-error");
    expect(errorBox.textContent).toContain("search index temporarily busy");
    expect(within(main).queryByText("未找到匹配结果。")).toBeNull();

    // Retry succeeds and loads page 1.
    fireEvent.click(within(main).getByTestId("spotlight-chat-search-retry"));
    await waitFor(() => expect(within(main).getAllByRole("option")).toHaveLength(50));
    expect(within(main).queryByTestId("spotlight-chat-search-error")).toBeNull();

    // Scroll listbox near bottom triggers loadMore for page 2.
    const listbox = within(main).getByRole("listbox");
    Object.defineProperty(listbox, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(listbox, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(listbox, "scrollTop", { configurable: true, value: 560 });
    fireEvent.scroll(listbox);

    await waitFor(() => expect(within(main).getByText("Scroll Loaded 51")).toBeTruthy());
    expect(within(main).getAllByRole("option")).toHaveLength(51);
  });

  it("AUDIT261205-FE-016: integrates desktop cross-host chatSearch worker in Spotlight and opens target remote host on click", async () => {
    const openConnection = vi.fn(async () => {});
    const workerQuery = vi.fn(async () => ({
      query: "gpu-kernel",
      results: [
        { hostId: "ssh-lab", threadId: "hidden", metadata: { ephemeral: true }, title: "Temporary worker hit" },
        {
          hostId: "ssh-lab",
          hostKind: "ssh",
          hostName: "Lab GPU",
          threadId: "remote-thread-88",
          title: "CUDA Kernel Debug",
          snippet: "gpu-kernel memory alignment fix",
          updatedAt: Date.parse("2026-12-05T12:00:00Z"),
          archived: false,
        },
      ],
      total: 1,
      hasMore: false,
      nextOffset: null,
      cancelled: false,
    }));
    const onChunk = vi.fn(() => () => {});
    const switchSpy = vi.fn();
    const originalSwitch = useAppStore.getState().requestConversationSwitch;
    useAppStore.setState({ requestConversationSwitch: switchSpy });

    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        chatSearch: { query: workerQuery, onChunk },
        connections: { open: openConnection },
      } as never,
    };

    try {
      const onClose = vi.fn();
      render(<SpotlightPage onClose={onClose} />);
      const dialog = screen.getByRole("dialog", { name: "全局 Spotlight 搜索" });
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "gpu-kernel" } });

      const remoteOption = await within(dialog).findByRole("option", { name: /CUDA Kernel Debug/ });
      expect(remoteOption.getAttribute("data-host-id")).toBe("ssh-lab");
      expect(remoteOption.textContent).toContain("Lab GPU");
      expect(screen.queryByText("Temporary worker hit")).toBeNull();

      await act(async () => {
        fireEvent.click(remoteOption);
      });
      expect(openConnection).toHaveBeenCalledWith("ssh-lab");
      expect(switchSpy).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
      useAppStore.setState({ requestConversationSwitch: originalSwitch });
    }
  });

  it("clears returnFocusTo on closeSpotlight/toggleSpotlight and restores a connected target on Escape", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Original trigger";
    document.body.appendChild(trigger);
    try {
      const HandedOffHarness = () => {
        const open = useSpotlightStore((s) => s.open);
        const close = useSpotlightStore((s) => s.closeSpotlight);
        return open ? <SpotlightPage onClose={close} /> : null;
      };
      useSpotlightStore.getState().openSpotlight({ returnFocusTo: trigger });
      expect(useSpotlightStore.getState().returnFocusTo).toBe(trigger);

      render(<HandedOffHarness />);
      const input = await screen.findByRole("combobox", { name: "Spotlight 搜索内容" });
      await waitFor(() => expect(document.activeElement).toBe(input));

      fireEvent.keyDown(input, { key: "Escape" });
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Re-opening directly without returnFocusTo must not inherit a stale target.
      useSpotlightStore.getState().openSpotlight();
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      useSpotlightStore.getState().closeSpotlight();
      useSpotlightStore.getState().openSpotlight({ returnFocusTo: trigger });
      useSpotlightStore.getState().toggleSpotlight();
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
    } finally {
      trigger.remove();
    }
  });

  it("renders 49173 ZaWL/UnifiedSearchDialog desktop shell attributes, motion wrapper, and variant markers", async () => {
    const onClose = vi.fn();
    const { container, rerender } = render(<SpotlightPage onClose={onClose} />);
    const frame = container.querySelector<HTMLElement>(".command-menu-dialog.global-command-menu-dialog.unified-search-dialog");
    expect(frame).toBeTruthy();
    const motion = frame?.querySelector<HTMLElement>(".mc-spotlight-motion");
    expect(motion?.getAttribute("data-open")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "全局 Spotlight 搜索" });
    expect(dialog.hasAttribute("data-desktop-search")).toBe(true);
    expect(dialog.hasAttribute("data-desktop-search-query")).toBe(false);
    expect(dialog.hasAttribute("data-command-menu-variant")).toBe(false);
    expect(dialog.querySelector("[data-search-tabs]")).toBeTruthy();

    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "needle" } });
    expect(dialog.hasAttribute("data-desktop-search-query")).toBe(true);

    fireEvent.click(within(dialog).getByRole("tab", { name: "文本" }));
    const optionsBar = within(dialog).getByTestId("spotlight-search-options");
    expect(optionsBar.hasAttribute("data-search-options")).toBe(true);
    expect(optionsBar.getAttribute("role")).toBe("toolbar");

    // Clicking inner surface must NOT close overlay; pointerDown on backdrop closes overlay.
    fireEvent.pointerDown(dialog);
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(container.querySelector<HTMLElement>(".mc-spotlight-backdrop")!);
    expect(onClose).toHaveBeenCalledOnce();

    rerender(<SpotlightPage standalone />);
    const main = screen.getByRole("main", { name: "全局 Spotlight 搜索" });
    expect(main.getAttribute("data-command-menu-variant")).toBe("standalone");
    expect(main.hasAttribute("data-desktop-search")).toBe(true);
  });

  it("shows codex.spotlight.openError alert when opening a selected item fails", async () => {
    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        chatSearch: {
          query: async () => ({
            query: "boom",
            results: [{
              hostId: "ssh-boom",
              hostName: "Broken Host",
              threadId: "t-boom",
              title: "Failing Remote Chat",
              snippet: "boom",
              updatedAt: Date.now(),
              archived: false,
            }],
            total: 1,
            hasMore: false,
            nextOffset: null,
            cancelled: false,
          }),
          onChunk: () => () => {},
        },
        connections: {
          open: async () => { throw new Error("connection refused"); },
        },
      } as never,
    };
    try {
      render(<SpotlightPage onClose={vi.fn()} />);
      const dialog = screen.getByRole("dialog", { name: "全局 Spotlight 搜索" });
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "boom" } });
      const option = await within(dialog).findByRole("option", { name: /Failing Remote Chat/ });
      await act(async () => {
        fireEvent.click(option);
      });
      const alert = await screen.findByRole("alert");
      expect(alert.classList.contains("mc-spotlight-open-error")).toBe(true);
      expect(alert.textContent).toContain("无法打开此项。请重试");
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });

  it("F11: filters archived chats, side chats and attached threads from local fallback and search hits", async () => {
    useAppStore.setState({
      conversations: [
        { id: "visible-chat", title: "Visible chat", updatedAt: "2026-12-05T10:00:00Z" },
        { id: "archived-chat", title: "Archived chat", updatedAt: "2026-12-05T10:00:00Z", archived: true },
        { id: "side-chat", title: "Side chat", updatedAt: "2026-12-05T10:00:00Z", conversationType: "side_chat" },
        { id: "attached-chat", title: "Attached chat", updatedAt: "2026-12-05T10:00:00Z", attachedToThreadId: "visible-chat" },
        { id: "temporary-chat", title: "Temporary chat", updatedAt: "2026-12-05T10:00:00Z", ephemeral: true },
        { id: "stale-local", title: "Stale local archive", updatedAt: "2026-12-05T10:00:00Z", archived: true },
      ],
    });
    mocks.searchConversations.mockResolvedValue({ data: [
      makeHit(1, { id: "active-hit", title: "Active hit" }),
      makeHit(2, { id: "archived-hit", title: "Archived hit", archived: true }),
      makeHit(3, { id: "side-hit", title: "Side hit", conversation_type: "side_chat" }),
      makeHit(4, { id: "stale-local", title: "Stale local hit" }),
      { ...makeHit(5, { id: "remote-ok", title: "Remote active" }), host_id: "ssh-lab" },
      { ...makeHit(6, { id: "remote-archived", title: "Remote archived" }), host_id: "ssh-lab", conversation: { ...makeHit(6).conversation, archived: true } },
    ], next_cursor: null });
    render(<SpotlightPage standalone />);
    expect(await screen.findByText("Visible chat")).toBeTruthy();
    for (const hidden of ["Archived chat", "Side chat", "Attached chat", "Temporary chat", "Stale local archive"]) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
    expect(await screen.findByText("Active hit")).toBeTruthy();
    expect(screen.getByText("Remote active")).toBeTruthy();
    for (const hidden of ["Archived hit", "Side hit", "Stale local hit", "Remote archived"]) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
  });

  it("F4: previous chat search starts on the last chat and cycles backwards while Spotlight stays open", async () => {
    useAppStore.setState({
      conversationId: "conv-current",
      conversations: [
        { id: "chat-a", title: "Chat A", updatedAt: "2026-12-05T10:03:00Z" },
        { id: "chat-b", title: "Chat B", updatedAt: "2026-12-05T10:02:00Z" },
        { id: "chat-c", title: "Chat C", updatedAt: "2026-12-05T10:01:00Z" },
      ],
    });
    useSpotlightStore.setState({ open: true, initialScope: "chats", initialQuery: "", initialDirection: "previous", directionRequest: null, returnFocusTo: null });
    render(<SpotlightPage standalone />);
    const options = () => screen.getAllByRole("option");
    await waitFor(() => expect(options()).toHaveLength(3));
    expect(options()[2].getAttribute("aria-selected")).toBe("true");

    act(() => { useSpotlightStore.getState().openSpotlight({ scope: "chats", direction: "previous" }); });
    expect(options()[1].getAttribute("aria-selected")).toBe("true");
    act(() => { useSpotlightStore.getState().openSpotlight({ scope: "chats", direction: "previous" }); });
    expect(options()[0].getAttribute("aria-selected")).toBe("true");
    act(() => { useSpotlightStore.getState().openSpotlight({ scope: "chats", direction: "previous" }); });
    expect(options()[2].getAttribute("aria-selected")).toBe("true");
  });

  it("F4: next chat search skips the active chat when it is the first result", async () => {
    useAppStore.setState({
      conversationId: "chat-a",
      conversations: [
        { id: "chat-a", title: "Chat A", updatedAt: "2026-12-05T10:03:00Z" },
        { id: "chat-b", title: "Chat B", updatedAt: "2026-12-05T10:02:00Z" },
      ],
    });
    useSpotlightStore.setState({ open: true, initialScope: "chats", initialQuery: "", initialDirection: "next", directionRequest: null, returnFocusTo: null });
    render(<SpotlightPage standalone />);
    const options = () => screen.getAllByRole("option");
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(options()[1].getAttribute("aria-selected")).toBe("true");
  });

  it("F10: F6 focuses the first search option control and Tab navigates options without switching scope", () => {
    render(<SpotlightPage standalone />);
    const main = screen.getByRole("main", { name: "全局 Spotlight 搜索" });
    const input = within(main).getByRole("combobox");

    // Text scope: first option control is the file-types mask input.
    fireEvent.click(within(main).getByRole("tab", { name: "文本" }));
    input.focus();
    fireEvent.keyDown(input, { key: "F6" });
    const mask = within(main).getByRole("textbox", { name: "文件类型掩码" });
    expect(document.activeElement).toBe(mask);
    // F6 again returns to the query input.
    fireEvent.keyDown(mask, { key: "F6" });
    expect(document.activeElement).toBe(input);

    // F6 -> options, then F6 on an option control returns to the query input.
    fireEvent.keyDown(input, { key: "F6" });
    expect(document.activeElement).toBe(mask);
    const caseToggle = within(main).getByRole("button", { name: "Aa" });
    caseToggle.focus();
    fireEvent.keyDown(caseToggle, { key: "F6" });
    expect(document.activeElement).toBe(input);

    // Tab inside the options bar must not be hijacked into scope switching.
    input.focus();
    fireEvent.keyDown(input, { key: "F6" });
    expect(document.activeElement).toBe(mask);
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    mask.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(within(main).getByRole("tab", { name: "文本" }).getAttribute("aria-selected")).toBe("true");

    // Tab from the query input still cycles search scopes.
    input.focus();
    fireEvent.keyDown(input, { key: "Tab" });
    expect(within(main).getByRole("tab", { name: "浏览器标签页" }).getAttribute("aria-selected")).toBe("true");

    // Files scope: F6 focuses the folder picker option control.
    fireEvent.click(within(main).getByRole("tab", { name: "文件" }));
    input.focus();
    fireEvent.keyDown(input, { key: "F6" });
    const optionsBar = within(main).getByTestId("spotlight-search-options");
    const folderButton = within(optionsBar).getByRole("button", { name: /repo/ });
    expect(document.activeElement).toBe(folderButton);
    fireEvent.keyDown(folderButton, { key: "F6" });
    expect(document.activeElement).toBe(input);
  });

});
