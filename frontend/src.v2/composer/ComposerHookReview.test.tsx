/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ComposerHookReview, type ComposerReviewHook } from "./ComposerHookReview";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  return {
    fetchWithTimeout: vi.fn(),
  };
});

vi.mock("../protocol/api", async (load) => ({
  ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://localhost:8765",
  authHeaders: () => ({}),
  fetchWithTimeout: mocks.fetchWithTimeout,
}));

const makeHook = (workspace: string, key: string, command: string): ComposerReviewHook => ({
  key,
  event: "pre_tool_use",
  handler_type: "command",
  matcher: "Bash",
  command,
  prompt: null,
  url: null,
  source_path: `${workspace}/.minicode/hooks.json`,
  source: "project",
  plugin_id: null,
  enabled: true,
  is_managed: false,
  current_hash: `hash-${key}`,
  trust_status: "untrusted",
  timeout_seconds: 30,
});

const jsonResponse = (body: unknown, ok = true) => ({
  ok,
  status: ok ? 200 : 500,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

describe("AUDIT261205-FE-032: ComposerHookReview workspace owner isolation", () => {
  beforeEach(() => {
    mocks.fetchWithTimeout.mockReset();
    useAppStore.setState({
      workingDirectory: "/repo/workspace-a",
      isConnected: true,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("clears stale workspace A hooks immediately on switch to workspace B and rejects late A GET/PUT receipts from polluting B", async () => {
    const hookA = makeHook("/repo/workspace-a", "hook-a", "echo from-workspace-a");
    const hookB = makeHook("/repo/workspace-b", "hook-b", "echo from-workspace-b");

    let resolveGetB!: (value: unknown) => void;
    let resolvePutA!: (value: unknown) => void;
    const putCalls: Array<{ workspaceRoot: string; body: Record<string, unknown> }> = [];

    mocks.fetchWithTimeout.mockImplementation((url: URL | string, init?: RequestInit) => {
      const target = typeof url === "string" ? new URL(url) : url;
      const ws = target.searchParams.get("workspace_root") ?? "";
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        if (ws === "/repo/workspace-a") {
          return Promise.resolve(jsonResponse({ hooks: [hookA] }));
        }
        if (ws === "/repo/workspace-b") {
          return new Promise((resolve) => { resolveGetB = resolve; });
        }
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        putCalls.push({ workspaceRoot: String(body.workspace_root ?? ws), body });
        return new Promise((resolve) => { resolvePutA = resolve; });
      }
      return Promise.resolve(jsonResponse({ hooks: [] }));
    });

    const view = render(<ComposerHookReview />);

    // 1. Workspace A loads pending hook and user opens review dialog
    expect((await screen.findByRole("button", { name: "审查钩子" })).getAttribute("aria-description")).toBe("审查钩子 · 1 个待批准");
    fireEvent.click(screen.getByRole("button", { name: "审查钩子" }));
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(screen.getByText("echo from-workspace-a")).toBeTruthy();

    // 2. Start approving Workspace A's hook (PUT stays in flight), then immediately switch to Workspace B
    fireEvent.click(screen.getByRole("button", { name: "全部允许" }));
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].workspaceRoot).toBe("/repo/workspace-a");

    act(() => {
      useAppStore.setState({ workingDirectory: "/repo/workspace-b" });
    });

    // Immediately upon switching to B (while B's GET is still pending), A's trigger & dialog MUST be gone!
    expect(screen.queryByRole("button", { name: "审查钩子" })).toBeNull();
    expect(screen.queryByText("echo from-workspace-a")).toBeNull();

    // 3. Workspace B's GET resolves with hookB
    await act(async () => {
      resolveGetB(jsonResponse({ hooks: [hookB] }));
    });
    expect((await screen.findByRole("button", { name: "审查钩子" })).getAttribute("aria-description")).toBe("审查钩子 · 1 个待批准");

    // 4. Late PUT receipt from Workspace A settles (with empty hooks for A!) -> MUST NOT overwrite or hide B's pending hook!
    const getCallsBeforeLatePut = mocks.fetchWithTimeout.mock.calls.filter(
      ([, init]) => ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "GET",
    ).length;

    await act(async () => {
      resolvePutA(jsonResponse({ hooks: [] }));
    });

    expect(screen.getByRole("button", { name: "审查钩子" }).getAttribute("aria-description")).toBe("审查钩子 · 1 个待批准");
    fireEvent.click(screen.getByRole("button", { name: "审查钩子" }));
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(screen.getByText("echo from-workspace-b")).toBeTruthy();
    expect(screen.queryByText("echo from-workspace-a")).toBeNull();

    // Late A receipt must NOT dispatch a cross-workspace refresh event that triggers an extra GET for B
    const getCallsAfterLatePut = mocks.fetchWithTimeout.mock.calls.filter(
      ([, init]) => ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "GET",
    ).length;
    expect(getCallsAfterLatePut).toBe(getCallsBeforeLatePut);

    // 5. Foreign workspace hooks-settings-updated event must NOT refresh workspace B
    act(() => {
      window.dispatchEvent(new CustomEvent("minicode:hooks-settings-updated", {
        detail: { workspaceRoot: "/repo/workspace-a" },
      }));
    });
    const getCallsAfterForeignEvent = mocks.fetchWithTimeout.mock.calls.filter(
      ([, init]) => ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "GET",
    ).length;
    expect(getCallsAfterForeignEvent).toBe(getCallsBeforeLatePut);

    view.unmount();
  });

  it("approves hooks normally within the same workspace owner (positive control)", async () => {
    const hookA = makeHook("/repo/workspace-a", "hook-ok", "echo safe-hook");
    mocks.fetchWithTimeout.mockImplementation((_url: URL | string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT") {
        return Promise.resolve(jsonResponse({ hooks: [{ ...hookA, trust_status: "trusted" }] }));
      }
      return Promise.resolve(jsonResponse({ hooks: [hookA] }));
    });

    const view = render(<ComposerHookReview />);
    expect((await screen.findByRole("button", { name: "审查钩子" })).getAttribute("aria-description")).toBe("审查钩子 · 1 个待批准");
    fireEvent.click(screen.getByRole("button", { name: "审查钩子" }));
    fireEvent.click(screen.getByRole("button", { name: "全部允许" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "审查钩子" })).toBeNull());
    view.unmount();
  });
});

describe("composer hook review from the current host's workspace", () => {
  const root = "/repo/workspace-a";
  const original = makeHook(root, "a", "echo inspect");
  const modified = { ...makeHook(root, "b", "echo more"), trust_status: "modified", status_message: "Check files" };
  const rows = (hooks: ComposerReviewHook[]) => ({ hooks, entries: [{ cwd: root, source: "project", hooks }] });
  beforeEach(() => {
    mocks.fetchWithTimeout.mockReset();
    useAppStore.setState({ workingDirectory: root, isConnected: true, draft: "Keep my draft" });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("skips disconnected and empty workspaces, and never offers plugins or disabled hooks for approval", async () => {
    mocks.fetchWithTimeout.mockResolvedValueOnce(jsonResponse({ hooks: [original], entries: [
      { cwd: null, hooks: [{ ...original, source: "plugin" }] },
      { cwd: root, hooks: [{ ...original, enabled: false }, { ...modified, is_managed: true }] },
    ] })).mockResolvedValueOnce(jsonResponse({ hooks: [{ ...original, source: "plugin" }] }))
      .mockResolvedValueOnce(jsonResponse(rows([])));
    useAppStore.setState({ isConnected: false });
    render(<ComposerHookReview />);
    act(() => useAppStore.setState({ workingDirectory: "", isConnected: true }));
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
    await act(async () => useAppStore.setState({ workingDirectory: root }));
    for (let reads = 1; reads <= 3; reads++) {
      if (reads > 1) await act(async () => { window.dispatchEvent(new CustomEvent("minicode:hooks-settings-updated")); });
      expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(reads);
      expect(screen.queryByRole("button", { name: "审查钩子" })).toBeNull();
    }
  });

  it("keeps review and trust writes on the remote desktop host even if another host uses the same path", async () => {
    const request = vi.fn().mockResolvedValueOnce(rows([original])).mockResolvedValueOnce(rows([]));
    vi.stubGlobal("__MINICODE_RUNTIME__", { remoteHost: { id: "ssh-one", kind: "ssh", displayName: "Remote" }, desktop: { settings: { request } } });
    render(<ComposerHookReview />);
    fireEvent.click(await screen.findByRole("button", { name: "审查钩子" }));
    await act(async () => { window.dispatchEvent(new CustomEvent("minicode:hooks-settings-updated", {
      detail: { workspaceRoot: root, ownerKey: JSON.stringify(["local", root]) },
    })); });
    fireEvent.click(screen.getByRole("button", { name: "全部允许" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(request.mock.calls).toEqual([
      ["ssh-one", "read-hooks", { workspace_root: root }],
      ["ssh-one", "update-hooks", { workspace_root: root, updates: [{ key: "a", trusted_hash: "hash-a" }] }],
    ]);
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
  });

  it("filters by exact source root, enabled state and trust before deduplicating, then leaves approvals unchecked", async () => {
    const data = rows([{ ...original, enabled: false }, original, original, modified,
      { ...modified, key: "managed", is_managed: true }, { ...modified, key: "trusted", trust_status: "trusted" },
      { ...modified, key: "disabled", enabled: false }]);
    data.entries.push({ cwd: "/repo/workspace-b", source: "project", hooks: [{ ...modified, key: "foreign" }] });
    mocks.fetchWithTimeout.mockResolvedValue(jsonResponse(data));
    render(<ComposerHookReview />);
    const trigger = await screen.findByRole("button", { name: "审查钩子" });
    expect(trigger.getAttribute("aria-description")).toBe("审查钩子 · 2 个待批准");
    expect(trigger.textContent).toBe("");
    expect(trigger.querySelector('[data-source-icon="hook-light-20"]')?.getAttribute("width")).toBe("20");
    fireEvent.click(trigger);
    const box = screen.getByRole("checkbox", { name: "钩子 1 新建" });
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    expect(screen.getByRole("checkbox", { name: "2 - Check files 已修改" })).toBeTruthy();
    const selected = screen.getByRole("button", { name: "允许所选项" });
    expect(selected).toHaveProperty("disabled", true);
    expect(screen.queryByText("echo inspect")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "详情" })[0]);
    expect(screen.getByText("echo inspect")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "详情" })[0].querySelector('[data-source-icon="chevron-down-sm-light-16"]')).toBeTruthy();
    expect(selected).toHaveProperty("disabled", true);
    fireEvent.click(box);
    expect(box.querySelector('[data-source-icon="checkmark-lg-bold-12"]')?.getAttribute("width")).toBe("12");
    expect(selected).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "以后再说" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "允许所选项" })).toHaveProperty("disabled", true);
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().draft).toBe("Keep my draft");
  });

  it("pins the reviewed hashes across a refresh, prevents double submit, reports override and retries only the selected item", async () => {
    let resolve!: (response: Response) => void;
    const writes: unknown[] = [];
    let read = 0;
    const changed = { ...original, current_hash: "other", command: "echo changed" };
    mocks.fetchWithTimeout.mockImplementation(async (_url, init) => {
      if (init.method !== "PUT") return jsonResponse(rows([read++ ? changed : original, modified]));
      writes.push(JSON.parse(init.body));
      if (writes.length === 1) return new Promise<Response>(done => { resolve = done; });
      return jsonResponse(rows([changed]));
    });
    render(<ComposerHookReview />);
    fireEvent.click(await screen.findByRole("button", { name: "审查钩子" }));
    fireEvent.click(screen.getAllByRole("checkbox")[1]);
    await act(async () => { window.dispatchEvent(new CustomEvent("minicode:hooks-settings-updated")); });
    fireEvent.click(screen.getAllByRole("button", { name: "详情" })[0]);
    expect(screen.getByText("echo inspect")).toBeTruthy();
    expect(screen.queryByText("echo changed")).toBeNull();
    const submit = screen.getByRole("button", { name: "允许所选项" });
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(screen.getByRole("button", { name: "允许所选项" })).toBe(submit);
    expect(submit.querySelector('[data-source-icon="loading-indicator-24"]')?.getAttribute("width")).toBe("12");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("button", { name: "以后再说" })).toHaveProperty("disabled", true);
    expect(writes).toEqual([{ workspace_root: root, updates: [{ key: "b", trusted_hash: "hash-b" }] }]);
    await act(async () => resolve(new Response(JSON.stringify({ detail: "Another config layer overrides these hook settings." }), { status: 409 })));
    expect(screen.getByRole("alert").textContent).toContain("另一个配置层覆盖");
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    fireEvent.click(screen.getByRole("button", { name: "审查钩子" }));
    fireEvent.click(screen.getAllByRole("button", { name: "详情" })[0]);
    expect(screen.getByText("echo changed")).toBeTruthy();
  });
});
