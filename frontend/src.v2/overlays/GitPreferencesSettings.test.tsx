/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GitPreferencesSettings } from "./GitPreferencesSettings";
import { useAppStore } from "../stores";
import { isGitBasedReviewEnabled, refreshGitBasedReviewPreference, runWithGitBasedReviewBypass, setGitBasedReviewEnabled } from "../protocol/git-preferences";
import * as wsOutbox from "../protocol/ws-outbox";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("saves prefix on blur or Ctrl+S and autosaves instruction edits after three seconds", async () => {
  let preferences = { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "", review_delivery: "inline" };
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") preferences = { ...preferences, ...JSON.parse(String(init.body)) };
    return new Response(JSON.stringify(preferences));
  });
  vi.stubGlobal("fetch", fetchMock);
  const { rerender } = render(<GitPreferencesSettings active={false} />);
  expect(fetchMock).not.toHaveBeenCalled();
  rerender(<GitPreferencesSettings active />);
  const prefix = await screen.findByRole("textbox", { name: "分支前缀" });
  await waitFor(() => expect((prefix as HTMLInputElement).value).toBe("codex/"));
  fireEvent.change(prefix, { target: { value: "feature/" } });
  fireEvent.blur(prefix);
  await waitFor(() => expect(preferences.branch_prefix).toBe("feature/"));
  await waitFor(() => expect((prefix as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(prefix, { target: { value: "work/" } });
  fireEvent.keyDown(prefix, { key: "s", ctrlKey: true });
  await waitFor(() => expect(preferences.branch_prefix).toBe("work/"));
  await waitFor(() => expect((prefix as HTMLInputElement).disabled).toBe(false));
  vi.useFakeTimers();
  fireEvent.change(screen.getByRole("textbox", { name: "提交指令" }), { target: { value: "Use imperative Chinese" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Pull Request 指令" }), { target: { value: "Describe validation" } });
  await act(async () => { vi.advanceTimersByTime(2999); });
  expect(preferences.commit_instructions).toBe("");
  expect(preferences.pull_request_instructions).toBe("");
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(preferences.commit_instructions).toBe("Use imperative Chinese");
  expect(preferences.pull_request_instructions).toBe("Describe validation");
  expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(4);
});

it("keeps an acknowledged choice when an earlier settings read returns late", async () => {
  const preferences = { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "", review_delivery: "inline" };
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(preferences)));
  vi.stubGlobal("fetch", fetchMock);
  const { rerender } = render(<GitPreferencesSettings />);
  await waitFor(() => expect(screen.getByRole("button", { name: "合并", exact: true }).getAttribute("aria-pressed")).toBe("true"));
  rerender(<GitPreferencesSettings active={false} />);
  let completeRead!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise(resolve => { completeRead = resolve; }));
  rerender(<GitPreferencesSettings active />);
  await waitFor(() => expect(completeRead).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "压缩合并", exact: true }));
  await waitFor(() => expect(screen.getByRole("button", { name: "压缩合并", exact: true }).getAttribute("aria-pressed")).toBe("true"));
  await act(async () => { completeRead(new Response(JSON.stringify(preferences))); });
  expect(screen.getByRole("button", { name: "压缩合并", exact: true }).getAttribute("aria-pressed")).toBe("true");
});


it("saves independent preferences concurrently and keeps each control pending until its own write settles", async () => {
  const preferences = { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "", review_delivery: "inline" };
  const writes: { patch: Record<string, unknown>; resolve: (response: Response) => void }[] = [];
  const fetchMock = vi.fn(async (_url, init?: RequestInit) => init?.method === "PUT"
    ? new Promise<Response>(resolve => writes.push({ patch: JSON.parse(String(init.body)), resolve }))
    : new Response(JSON.stringify(preferences)));
  vi.stubGlobal("fetch", fetchMock);
  render(<GitPreferencesSettings />);
  const force = await screen.findByRole("switch", { name: "始终强制推送" });
  await waitFor(() => expect(force).toHaveProperty("disabled", false));
  fireEvent.click(force);
  const draft = screen.getByRole("switch", { name: "创建草稿 Pull Request" });
  expect(force).toHaveProperty("disabled", true);
  expect(draft).toHaveProperty("disabled", false);
  fireEvent.click(draft);
  await act(async () => writes[0].resolve(new Response(JSON.stringify({ ...preferences, ...writes[0].patch }))));
  expect(force.getAttribute("aria-checked")).toBe("true");
  expect(force).toHaveProperty("disabled", false);
  expect(draft).toHaveProperty("disabled", true);
  await act(async () => writes[1].resolve(new Response(JSON.stringify({ ...preferences, ...writes[1].patch }))));
  expect(force.getAttribute("aria-checked")).toBe("true");
  expect(draft.getAttribute("aria-checked")).toBe("false");
  expect(draft).toHaveProperty("disabled", false);
});

it("ignores a failed old read after a successful preference change", async () => {
  const preferences = { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "", review_delivery: "inline" };
  let failRead!: (reason: Error) => void;
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(preferences)));
  vi.stubGlobal("fetch", fetchMock);
  const view = render(<GitPreferencesSettings />);
  await waitFor(() => expect(screen.getByRole("switch", { name: "始终强制推送" })).toHaveProperty("disabled", false));
  view.rerender(<GitPreferencesSettings active={false} />);
  fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));
  view.rerender(<GitPreferencesSettings active />);
  fireEvent.click(screen.getByRole("switch", { name: "始终强制推送" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "始终强制推送" }).getAttribute("aria-checked")).toBe("true"));
  await act(async () => failRead(new Error("Obsolete read failure")));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("ignores Ctrl+S and Meta+S during IME composition across prefix and instruction fields", async () => {
  let preferences = { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "", review_delivery: "inline" };
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") preferences = { ...preferences, ...JSON.parse(String(init.body)) };
    return new Response(JSON.stringify(preferences));
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<GitPreferencesSettings />);
  const prefix = await screen.findByRole("textbox", { name: "分支前缀" }) as HTMLInputElement;
  await waitFor(() => expect(prefix.value).toBe("codex/"));
  const commitField = screen.getByRole("textbox", { name: "提交指令" }) as HTMLTextAreaElement;
  const prField = screen.getByRole("textbox", { name: "Pull Request 指令" }) as HTMLTextAreaElement;

  const fields = [
    { el: commitField, draft: "第一行中文提交指令\n第二行保留" },
    { el: prField, draft: "第一行中文 PR 指令\n第二行保留" },
    { el: prefix, draft: "功能/完整中文候选-" },
  ] as const;

  for (const { el, draft } of fields) {
    fireEvent.change(el, { target: { value: draft } });
    el.focus();
    for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
      for (const modifier of [{ ctrlKey: true }, { metaKey: true }] as const) {
        expect(fireEvent.keyDown(el, { key: "s", ...modifier, ...composition })).toBe(true);
        expect(el.value).toBe(draft);
        expect(document.activeElement).toBe(el);
        expect(screen.queryByText("已保存")).toBeNull();
        expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);
      }
    }
  }

  expect(fireEvent.keyDown(prefix, { key: "s", ctrlKey: true, isComposing: false })).toBe(false);
  await waitFor(() => expect(preferences.branch_prefix).toBe("功能/完整中文候选-"));
  await waitFor(() => expect(prefix.disabled).toBe(false));
  expect(fireEvent.keyDown(commitField, { key: "s", ctrlKey: true, isComposing: false })).toBe(false);
  await waitFor(() => expect(preferences.commit_instructions).toBe("第一行中文提交指令\n第二行保留"));
  expect(fireEvent.keyDown(prField, { key: "s", ctrlKey: true, isComposing: false })).toBe(false);
  await waitFor(() => expect(preferences.pull_request_instructions).toBe("第一行中文 PR 指令\n第二行保留"));
  await waitFor(() => expect(screen.queryAllByRole("button", { name: "保存" })).toHaveLength(0));
  expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(3);
});

it("blocks invalid branch prefixes before PUT, surfaces an alert, and recovers cleanly once fixed", async () => {
  let preferences = { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "", review_delivery: "inline" };
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") preferences = { ...preferences, ...JSON.parse(String(init.body)) };
    return new Response(JSON.stringify(preferences));
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<GitPreferencesSettings />);
  const prefix = await screen.findByRole("textbox", { name: "分支前缀" }) as HTMLInputElement;
  await waitFor(() => expect(prefix.value).toBe("codex/"));

  for (const invalidPrefix of ["bad prefix/", "bad..prefix/", "bad//prefix/", "blocked.lock/"]) {
    fireEvent.change(prefix, { target: { value: invalidPrefix } });
    fireEvent.blur(prefix);
    expect(prefix.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("分支前缀无法生成有效的 Git 分支名");
    expect(prefix.value).toBe(invalidPrefix);
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);

    fireEvent.keyDown(prefix, { key: "s", ctrlKey: true });
    expect(prefix.getAttribute("aria-invalid")).toBe("true");
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);
  }

  fireEvent.change(prefix, { target: { value: "feature/" } });
  expect(prefix.getAttribute("aria-invalid")).toBe("false");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.blur(prefix);
  await waitFor(() => expect(preferences.branch_prefix).toBe("feature/"));
  expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(1);
});

it("W10CHK-07: disabling git_based_review stops background requestGitChanges polling, allows explicit bypass, and refreshes when re-enabled", async () => {
  setGitBasedReviewEnabled(true);
  let preferences = {
    branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "",
    review_delivery: "inline", git_based_review: true,
  };
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") preferences = { ...preferences, ...JSON.parse(String(init.body)) };
    return new Response(JSON.stringify(preferences));
  });
  vi.stubGlobal("fetch", fetchMock);
  const sendSpy = vi.spyOn(wsOutbox, "sendClientCommand").mockReturnValue(true);
  const prevState = {
    conversationId: useAppStore.getState().conversationId,
    workingDirectory: useAppStore.getState().workingDirectory,
    pendingConversationSwitchId: useAppStore.getState().pendingConversationSwitchId,
    pendingConversationCreateId: useAppStore.getState().pendingConversationCreateId,
  };
  useAppStore.setState({
    conversationId: "conv-git-review",
    workingDirectory: "/repo/demo",
    pendingConversationSwitchId: null,
    pendingConversationCreateId: null,
  });
  try {
    render(<GitPreferencesSettings />);
    const toggle = await screen.findByRole("switch", { name: "基于 Git 的审查" });
    expect(screen.getByText("关闭时，“更改”面板仅显示“最近一轮”，且不会在后台执行 Git 操作")).toBeTruthy();
    await waitFor(() => expect(toggle).toHaveProperty("disabled", false));
    expect(isGitBasedReviewEnabled()).toBe(true);

    // Disable git_based_review -> background requestGitChanges must NOT send diff.git_* commands
    fireEvent.click(toggle);
    await waitFor(() => expect(isGitBasedReviewEnabled()).toBe(false));
    expect(preferences.git_based_review).toBe(false);
    sendSpy.mockClear();
    useAppStore.getState().requestGitChanges();
    expect(sendSpy).not.toHaveBeenCalled();

    // Explicit on-demand bypass (used by GitPanel) still dispatches
    runWithGitBasedReviewBypass(() => useAppStore.getState().requestGitChanges());
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "diff.git_working_tree" }), { silent: true });

    // Re-enabling git_based_review automatically triggers a refresh
    sendSpy.mockClear();
    fireEvent.click(toggle);
    await waitFor(() => expect(isGitBasedReviewEnabled()).toBe(true));
    expect(preferences.git_based_review).toBe(true);
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "diff.git_working_tree" }), { silent: true });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "diff.git_staged" }), { silent: true });
  } finally {
    setGitBasedReviewEnabled(true);
    useAppStore.setState(prevState);
    sendSpy.mockRestore();
  }
});

it("W10FW12B-02: discards a stale in-flight git_based_review GET response that resolves after an explicit save", async () => {
  setGitBasedReviewEnabled(true);
  let resolveStaleGet!: (res: Response) => void;
  const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveStaleGet = resolve; }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const inflight = refreshGitBasedReviewPreference();
    await waitFor(() => expect(resolveStaleGet).toBeTypeOf("function"));

    // User saves git_based_review = false while the older GET is still in flight
    setGitBasedReviewEnabled(false);
    expect(isGitBasedReviewEnabled()).toBe(false);

    // Stale GET returns { git_based_review: true } -> must be ignored
    resolveStaleGet(new Response(JSON.stringify({ git_based_review: true }), { status: 200 }));
    await inflight;
    expect(isGitBasedReviewEnabled()).toBe(false);
  } finally {
    setGitBasedReviewEnabled(true);
  }
});
