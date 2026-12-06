/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ComposerHooksReviewBanner, type ComposerReviewHook } from "./ComposerHooksReviewBanner";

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

describe("AUDIT261205-FE-032: ComposerHooksReviewBanner workspace owner isolation", () => {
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

    const view = render(<ComposerHooksReviewBanner />);

    // 1. Workspace A loads pending hook and user opens review popover
    expect((await screen.findByTestId("composer-hooks-pending-count")).textContent).toBe("1 个待批准");
    fireEvent.click(screen.getByRole("button", { name: "审查" }));
    expect(screen.getByText("echo from-workspace-a")).toBeTruthy();

    // 2. Start approving Workspace A's hook (PUT stays in flight), then immediately switch to Workspace B
    fireEvent.click(screen.getByRole("button", { name: "全部允许" }));
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].workspaceRoot).toBe("/repo/workspace-a");

    act(() => {
      useAppStore.setState({ workingDirectory: "/repo/workspace-b" });
    });

    // Immediately upon switching to B (while B's GET is still pending), A's banner & popover MUST be gone!
    expect(screen.queryByTestId("composer-hooks-pending-count")).toBeNull();
    expect(screen.queryByText("echo from-workspace-a")).toBeNull();

    // 3. Workspace B's GET resolves with hookB
    await act(async () => {
      resolveGetB(jsonResponse({ hooks: [hookB] }));
    });
    expect((await screen.findByTestId("composer-hooks-pending-count")).textContent).toBe("1 个待批准");

    // 4. Late PUT receipt from Workspace A settles (with empty hooks for A!) -> MUST NOT overwrite or hide B's pending hook!
    const getCallsBeforeLatePut = mocks.fetchWithTimeout.mock.calls.filter(
      ([, init]) => ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "GET",
    ).length;

    await act(async () => {
      resolvePutA(jsonResponse({ hooks: [] }));
    });

    expect(screen.getByTestId("composer-hooks-pending-count").textContent).toBe("1 个待批准");
    fireEvent.click(screen.getByRole("button", { name: "审查" }));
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

    const view = render(<ComposerHooksReviewBanner />);
    expect((await screen.findByTestId("composer-hooks-pending-count")).textContent).toBe("1 个待批准");
    fireEvent.click(screen.getByRole("button", { name: "审查" }));
    fireEvent.click(screen.getByRole("button", { name: "全部允许" }));

    await waitFor(() => expect(screen.queryByTestId("composer-hooks-pending-count")).toBeNull());
    view.unmount();
  });
});
