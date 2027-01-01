/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { selectDraftWorktree } from "../stores/conversation-drafts";
import { useWorktreeOnboarding } from "./use-worktree-onboarding";
import { WorktreeOnboardingBanner } from "./WorktreeOnboardingBanner";

const host = vi.hoisted(() => ({ request: vi.fn(), open: vi.fn() }));
vi.mock("../protocol/settings-host", async load => ({
  ...await load<typeof import("../protocol/settings-host")>(),
  settingsRequest: host.request,
}));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  openExternal: host.open,
}));

function Home({ enabled = true }: { enabled?: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const actions = useWorktreeOnboarding(enabled, () => input.current?.focus({ preventScroll: true }));
  return <>
    {actions && <WorktreeOnboardingBanner {...actions} wideMode={false} />}
    <textarea ref={input} data-composer-input="" aria-label="Home draft" />
  </>;
}

const banner = "composer-worktree-suggestion-banner";
const project = "/project";
const key = "worktree-onboarding-state-v1";
const setPrompt = (draft: string) => act(() => { useAppStore.setState({ draft }); });

beforeEach(() => {
  localStorage.clear();
  host.request.mockReset().mockResolvedValue({ worktrees: [] });
  host.open.mockReset();
  const id = useAppStore.getState().startConversationDraft({ workspaceRoot: project, bindWorkspace: true, forceNew: true });
  useAppStore.setState({
    activeConversationDraftId: id, conversationId: null, workingDirectory: project,
    workspaceGit: { branch: "main", currentPath: project, isWorktree: false, isGitRepo: true },
    pendingConversationSwitchId: null, draft: "", messages: [],
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it("keeps blank, ordinary, disabled, non-Git, mismatched and already isolated drafts quiet", () => {
  const view = render(<Home />);
  for (const text of ["   ", "搜索网页", "please check this", "parallelism", "worktreeish"]) setPrompt(text);
  view.rerender(<Home enabled={false} />);
  setPrompt("another task");
  const git = useAppStore.getState().workspaceGit!;
  act(() => { useAppStore.setState({ workspaceGit: { ...git, currentPath: "/other" } }); });
  view.rerender(<Home />);
  act(() => { useAppStore.setState({ workspaceGit: { ...git, isWorktree: true } }); });
  act(() => { useAppStore.setState({ workspaceGit: { ...git, isGitRepo: false } }); });
  expect(screen.queryByTestId(banner)).toBeNull();
  expect(host.request).not.toHaveBeenCalled();
});

it("stacks one action group on narrow composers and preserves focus order across its three controls", async () => {
  const style = document.createElement("style");
  const css = readFileSync(resolve(__dirname, "WorktreeOnboardingBanner.css"), "utf8");
  style.textContent = css;
  document.head.appendChild(style);
  try {
    setPrompt("another task");
    render(<div id="root"><Home /></div>);
    const el = await screen.findByTestId(banner);
    const ctas = el.querySelector<HTMLElement>(".worktree-onboarding-ctas")!;
    const actions = ctas.querySelector<HTMLElement>(".worktree-onboarding-actions")!;
    expect(ctas.parentElement).toBe(el);
    expect(ctas.childElementCount).toBe(1);
    const buttons = [...actions.querySelectorAll("button")];
    expect(buttons.map(button => button.getAttribute("aria-label") ?? button.textContent))
      .toEqual(["了解更多", "新建工作树", "对工作树建议不感兴趣"]);
    fireEvent.keyDown(document, { key: "Tab" });
    for (const button of buttons) {
      button.focus();
      expect(document.activeElement).toBe(button);
      expect(getComputedStyle(button).outlineOffset).toMatch(/^0(px)?$/);
    }
    expect(host.open).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("another task");
    // jsdom has no layout engine. Check the two source container breakpoints separately.
    const [wide, stacked, narrow] = css.split(/@container \(width (?:< 560|<= 400)px\)/);
    expect(wide).toMatch(/\.worktree-onboarding aside \{[^}]*align-items: center/);
    expect(stacked).toMatch(/\.worktree-onboarding-ctas \{[^}]*width: 100%[^}]*flex-wrap: wrap/);
    expect(narrow).toMatch(/\.worktree-onboarding-actions \{[^}]*width: 100%/);
    expect(narrow).toContain("button:not(.worktree-onboarding-dismiss) { flex: 1; }");
  } finally {
    style.remove();
  }
});

it("uses the local managed list, opens source help, switches mode and restores focus with the draft intact", async () => {
  setPrompt("  PARALLEL task ");
  render(<Home />);
  const el = await screen.findByTestId(banner);
  expect(host.request).toHaveBeenCalledWith("local", "read-worktrees-managed", undefined, expect.any(AbortSignal));
  expect(el.querySelectorAll("button")[0].textContent).toBe("了解更多");
  fireEvent.click(screen.getByText("了解更多"));
  expect(host.open).toHaveBeenCalledWith("https://developers.openai.com/codex/app/worktrees");
  fireEvent.click(screen.getByText("新建工作树"));
  expect(screen.queryByTestId(banner)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("textbox"));
  const state = useAppStore.getState();
  expect(state.conversationId).toBeNull();
  expect(state.draft).toBe("  PARALLEL task ");
  expect(state.conversationDrafts[state.activeConversationDraftId!].worktree).toEqual({ baseBranch: "main" });
  act(() => { selectDraftWorktree(state.activeConversationDraftId!, undefined); });
  expect(await screen.findByTestId(banner)).toBeTruthy();
});

it("returns focus to the owner of the worktree suggestion when another input appears first", async () => {
  setPrompt("worktree");
  render(<><textarea data-composer-input="" aria-label="Other draft" defaultValue="Untouched" /><Home /></>);
  const other = screen.getByRole("textbox", { name: "Other draft" }) as HTMLTextAreaElement;
  other.focus();
  other.setSelectionRange(1, 4);
  fireEvent.click(await screen.findByText("新建工作树"));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Home draft" }));
  expect(other.value).toBe("Untouched");
  expect([other.selectionStart, other.selectionEnd]).toEqual([1, 4]);
  expect(useAppStore.getState().draft).toBe("worktree");
});

it("suppresses managed checkouts and remembers successful onboarding", async () => {
  host.request.mockResolvedValueOnce({ worktrees: [{ path: "/one" }] });
  setPrompt("without disturbing");
  const view = render(<Home />);
  await waitFor(() => expect(localStorage.getItem(key)).toBe("succeeded"));
  view.unmount();
  render(<Home />);
  expect(host.request).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId(banner)).toBeNull();
});

it("aborts stale lookups and never interprets loading, invalid data or errors as empty", async () => {
  let resolve!: (value: unknown) => void;
  host.request.mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({});
  setPrompt("separate task");
  render(<Home />);
  expect(screen.queryByTestId(banner)).toBeNull();
  setPrompt("");
  expect(host.request.mock.calls[0][3].aborted).toBe(true);
  await act(async () => { resolve({ worktrees: [{ path: "/prior" }] }); });
  for (const prompt of ["worktrees", "isolate"]) {
    await act(async () => { useAppStore.setState({ draft: prompt }); });
    expect(screen.queryByTestId(banner)).toBeNull();
    setPrompt("");
  }
  setPrompt("keep my changes");
  expect(await screen.findByTestId(banner)).toBeTruthy();
});

it("honors both current and legacy dismissal across mounts", async () => {
  setPrompt("isolation");
  const view = render(<Home />);
  const el = await screen.findByTestId(banner);
  fireEvent.click(el.querySelector("button[aria-label]")!);
  expect(localStorage.getItem(key)).toBe("dismissed");
  expect(screen.queryByTestId(banner)).toBeNull();
  view.unmount();
  render(<Home />).unmount();
  localStorage.removeItem(key);
  localStorage.setItem("minicode:worktree-tip-dismissed:v1", "1");
  render(<Home />);
  expect(host.request).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId(banner)).toBeNull();
});
