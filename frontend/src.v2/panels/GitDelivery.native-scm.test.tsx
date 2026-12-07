/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitDelivery } from "./GitDelivery";
import { useAppStore } from "../stores";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";

const transport = vi.hoisted(() => ({ confirm: vi.fn(), prompt: vi.fn() }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: transport.confirm, showPrompt: transport.prompt }));
vi.mock("./NativeScmInput", () => ({ NativeScmInput: ({ value, label, onChange, onAccept }: { value: string; label: string; onChange: (value: string) => void; onAccept: () => void }) =>
  <textarea aria-label={label} value={value} onChange={event => onChange(event.target.value)} onKeyDown={event => { if (event.ctrlKey && event.key === "Enter") onAccept(); }} /> }));
const root = "/native-scm";
const firstHash = "a".repeat(40);
const secondHash = "b".repeat(40);
const secondMessage = "Second commit\n\n保留第二段和换行\n\nSigned-off-by: Lin <lin@example.invalid>";
const baseline = { is_git_repo: true, branch: "feature", repo_root: root, remotes: ["origin"], upstream: "origin/feature", upstream_remote: "origin", upstream_branch: "feature",
  commits: [{ hash: "head", subject: "Latest" }], detached: false, has_changes: true, staged_count: 1, modified_count: 0, untracked_count: 0,
  ahead: 0, behind: 0, conflicts: [], preferences: { always_force_push: false, create_draft_pull_requests: true },
  registration_id: "registered-target", environment_id: "local", session_id: "window-a", conversation_id: "chat-a" };
let status: typeof baseline & Record<string, unknown>;
let posted: Record<string, unknown>[];
let reply: (body: Record<string, unknown>) => Promise<Response>;
beforeEach(() => {
  localStorage.clear(); vi.clearAllMocks(); status = { ...baseline }; posted = [];
  reply = async () => new Response(JSON.stringify({ message: "done" }));
  transport.confirm.mockResolvedValue(true);
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  useAppStore.setState({ appMode: "code", workingDirectory: root, conversationId: "chat-a", resolvedTheme: "dark" });
  bindWorkspaceOwnerRuntime(() => ({ session_id: "window-a", conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: root }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === "POST") { const payload = JSON.parse(String(init.body)); posted.push(payload); return reply(payload); }
    if (url.pathname.endsWith("/git/log")) return new Response(JSON.stringify({ commits: [
      { hash: firstHash, short_hash: "aaaaaaa", parents: [secondHash], author: "Ada", relative_date: "today", subject: "First commit", message: "First commit", refs: ["feature"] },
      { hash: secondHash, short_hash: "bbbbbbb", parents: [], author: "Lin", relative_date: "yesterday", subject: "Second commit", message: secondMessage, refs: [] },
    ], has_more: false, tags: [] }));
    return new Response(JSON.stringify(status));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); bindWorkspaceOwnerRuntime(() => undefined); });
const mount = (stagedCount = 1) => render(<GitDelivery workspaceRoot={root} stagedCount={stagedCount} onChanged={() => {}} />);
const primary = () => within(document.querySelector(".mc-scm-action-row") as HTMLElement).getAllByRole("button")[0];

describe("native SCM actions and graph", () => {
  it("uses one native action button and contextual commands while preserving the commit draft", async () => {
    const view = mount(); await waitFor(() => expect(primary().getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "KEEP DRAFT" } });
    expect(primary().classList.contains("monaco-button")).toBe(true);
    expect(screen.queryByText("修订上次提交 (--amend)")).toBeNull();
    expect(view.container.querySelector("details")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menuitem", { name: "贮藏" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("KEEP DRAFT");
    view.rerender(<GitDelivery workspaceRoot={root} stagedCount={1} active={false} onChanged={() => {}} />);
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("KEEP DRAFT");
  });

  it.each([
    { action: "publish", patch: { has_changes: false, upstream: "" }, label: "发布分支" },
    { action: "sync", patch: { has_changes: false, ahead: 2, behind: 1 }, label: "同步更改 1↓ 2↑" },
    { action: "merge_continue", patch: { merge_in_progress: true }, label: "继续" },
    { action: "rebase_continue", patch: { rebase_in_progress: true }, label: "继续" },
  ])("runs $action from the current native main action with the captured owner", async ({ action, patch, label }) => {
    Object.assign(status, patch); mount(0);
    await waitFor(() => expect(primary().textContent).toBe(label));
    fireEvent.click(primary());
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ action, expected_branch: "feature", expected_registration_id: "registered-target", remote: "origin" });
    const url = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST")![0];
    expect(new URL(String(url)).searchParams.get("conversation_id")).toBe("chat-a");
  });

  it("disables Continue with unresolved conflicts and does not issue a mutation", async () => {
    Object.assign(status, { merge_in_progress: true, conflicts: ["conflict.txt"] }); mount();
    await waitFor(() => expect(primary().textContent).toBe("继续"));
    expect(primary().getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(primary()); expect(posted).toEqual([]);
  });

  it.each([false, true])("stages unstaged changes only after explicit smart-commit confirmation=%s", async accepted => {
    Object.assign(status, { staged_count: 0, modified_count: 1 }); transport.confirm.mockResolvedValue(accepted); mount(0);
    await waitFor(() => expect(primary().getAttribute("aria-disabled")).toBe("false"));
    fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "commit reviewed changes" } });
    fireEvent.click(primary());
    await waitFor(() => expect(transport.confirm).toHaveBeenCalledOnce());
    if (accepted) await waitFor(() => expect(posted[0]).toMatchObject({ action: "commit", stage_all: true, message: "commit reviewed changes" }));
    else expect(posted).toEqual([]);
  });

  it("rejects smart commit after its confirmation changes the owning chat", async () => {
    let answer!: (value: boolean) => void; transport.confirm.mockReturnValue(new Promise(resolve => { answer = resolve; })); mount(0);
    await waitFor(() => expect(primary().getAttribute("aria-disabled")).toBe("false"));
    fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "old owner" } }); fireEvent.click(primary());
    await waitFor(() => expect(transport.confirm).toHaveBeenCalledOnce());
    act(() => useAppStore.setState({ conversationId: "another-chat" }));
    await act(async () => answer(true)); expect(posted).toEqual([]);
  });

  it("does not erase a newer commit draft when an older commit receipt arrives", async () => {
    let complete!: (value: Response) => void; reply = () => new Promise(resolve => { complete = resolve; }); mount();
    await waitFor(() => expect(primary().getAttribute("aria-disabled")).not.toBe("true"));
    const input = screen.getByRole("textbox", { name: "提交说明" });
    fireEvent.change(input, { target: { value: "submitted" } }); fireEvent.click(primary());
    await waitFor(() => expect(posted).toHaveLength(1));
    fireEvent.change(input, { target: { value: "next commit draft" } });
    await act(async () => complete(new Response(JSON.stringify({ message: "committed" }))));
    expect((input as HTMLTextAreaElement).value).toBe("next commit draft");
  });

  it("keeps graph rows compact and exposes native commit actions without arbitrary reset", async () => {
    mount(); const first = await screen.findByRole("option", { name: /First commit/ });
    expect(first.querySelector("svg")?.getAttribute("height")).toBe("22");
    expect(within(first).queryByRole("button")).toBeNull();
    first.focus(); fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: /Second commit/ }));
    fireEvent.contextMenu(first, { clientX: 20, clientY: 40 });
    expect(screen.queryByRole("menuitem", { name: /重置|Reset/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "挑选提交", exact: true }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ action: "cherry_pick", commit_hash: firstHash });
  });

  it("copies the full hash and message from the context menu's commit", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      mount();
      const first = await screen.findByRole("option", { name: /First commit/ });
      const second = screen.getByRole("option", { name: /Second commit/ });
      act(() => second.focus());
      fireEvent.contextMenu(first, { clientX: 20, clientY: 40 });
      fireEvent.click(screen.getByRole("menuitem", { name: "复制提交哈希" }));
      expect(writeText).toHaveBeenNthCalledWith(1, firstHash);

      act(() => second.focus());
      fireEvent.keyDown(second, { key: "F10", shiftKey: true });
      fireEvent.click(screen.getByRole("menuitem", { name: "复制提交消息" }));
      expect(writeText).toHaveBeenNthCalledWith(2, secondMessage);
      expect(posted).toEqual([]);
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});
