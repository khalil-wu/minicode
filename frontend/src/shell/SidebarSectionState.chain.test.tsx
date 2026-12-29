/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ConversationsTab } from "./ConversationsTab";
import { SidebarSectionFrame } from "./SidebarSections";

vi.mock("../desktop/runtime", () => ({ isDesktop: () => false, desktop: () => undefined, revealPath: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(), sendClientCommandAwaitResult: vi.fn(),
  LONG_COMMAND_RESULT_TIMEOUT_MS: 600000, commandResultSucceeded: () => false }));

beforeEach(() => {
  localStorage.removeItem("minicode.sidebar.conversations.state");
  localStorage.removeItem("minicode.sidebar.organizeMode");
  useAppStore.setState({ conversationId: "current", pendingConversationSwitchId: null,
    conversations: [{ id: "recent", title: "Visible recent chat", updatedAt: "2026-12-07" }],
    recentWorkspaces: [], sidebarOrder: null, conversationDirectory: null, conversationStreaming: {},
    conversationMessages: {}, conversationHydration: {}, messages: [], workingDirectory: "",
    isConnected: false, isStreaming: false, runtimeSession: null,
    pendingApproval: null, approvalQueue: [], pendingDiffReview: null, diffReviewQueue: [], pendingAskUser: null, askUserQueue: [],
    draft: "Keep the current input" });
});
afterEach(cleanup);

it("defers a collapsed section until first open and restores the same rows without clipping them", async () => {
  const previous = useAppStore.getState().reducedMotion;
  useAppStore.setState({ reducedMotion: true });
  try {
    const section = (collapsed: boolean) => <SidebarSectionFrame label="Projects" collapsed={collapsed} onToggle={vi.fn()}>
      <input aria-label="Project name" defaultValue="Initial" />
    </SidebarSectionFrame>;
    const view = render(section(true));
    expect(view.container.querySelector("input")).toBeNull();
    view.rerender(section(false));
    const input = screen.getByRole("textbox", { name: "Project name" }) as HTMLInputElement;
    const body = input.closest<HTMLElement>(".mc-sidebar-section-body")!;
    const grid = body.firstElementChild as HTMLElement;
    expect(input.closest("[data-sidebar-nav-list]")).toBeTruthy();
    await waitFor(() => expect(grid.style.overflow).toBe("visible"));
    fireEvent.change(input, { target: { value: "Draft" } });
    view.rerender(section(true));
    expect(body.inert).toBe(true);
    expect(body.getAttribute("aria-hidden")).toBe("true");
    expect(input.closest("[hidden]")).toBeTruthy();
    await waitFor(() => expect(grid.style.gridTemplateRows).toBe("0fr"));
    view.rerender(section(false));
    expect(screen.getByRole("textbox", { name: "Project name" })).toBe(input);
    expect(input.value).toBe("Draft");
    expect(body.inert).toBe(false);
    expect(input.closest("[hidden]")).toBeNull();
    await waitFor(() => expect(grid.style.gridTemplateRows).toBe("1fr"));
    expect(grid.style.overflow).toBe("visible");
  } finally {
    act(() => useAppStore.setState({ reducedMotion: previous }));
  }
});

it("uses one persisted expansion state for the visible Recents and numbered navigation", () => {
  const original = useAppStore.getState().requestConversationSwitch;
  const select = vi.fn();
  useAppStore.setState({ requestConversationSwitch: select });
  try {
    const mount = () => render(<ConversationsTab conversationId="current" onSetConfirmDialog={vi.fn()} />);
    const view = mount();
    const recent = screen.getByRole("region", { name: "最近" });
    const toggle = within(recent).getByRole("button", { name: "最近", exact: true });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(recent).getByRole("button", { name: "Visible recent chat", exact: true })).toBeTruthy();
    act(() => window.dispatchEvent(new CustomEvent("select-numbered-chat", { detail: { index: 0, conversationId: "current" } })));
    expect(select).toHaveBeenLastCalledWith("recent");
    select.mockClear();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(recent).queryByRole("button", { name: "Visible recent chat", exact: true })).toBeNull();
    act(() => window.dispatchEvent(new CustomEvent("select-numbered-chat", { detail: { index: 0, conversationId: "current" } })));
    expect(select).not.toHaveBeenCalled();
    view.unmount();
    expect(JSON.parse(localStorage.getItem("minicode.sidebar.conversations.state")!).collapsedGroups).toContain("builtin:recents");
    mount();
    expect(screen.getByRole("button", { name: "最近", exact: true }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "最近", exact: true }));
    act(() => window.dispatchEvent(new CustomEvent("select-numbered-chat", { detail: { index: 0, conversationId: "current" } })));
    expect(select).toHaveBeenCalledExactlyOnceWith("recent");
    expect(useAppStore.getState().draft).toBe("Keep the current input");
  } finally { useAppStore.setState({ requestConversationSwitch: original }); }
});
