/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fsSearchFiles } from "../desktop/runtime";
import { searchWorkspaceFiles } from "./workspace";
import { bindWorkspaceOwnerRuntime } from "./workspace-owner";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

type Owner = { session_id: string; conversation_id: string; workspace_root: string };
let owner: Owner | undefined;

beforeEach(() => {
  owner = { session_id: "session-a", conversation_id: "conversation-a", workspace_root: "C:/view" };
  bindWorkspaceOwnerRuntime(() => owner);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete window.__MINICODE_RUNTIME__;
  bindWorkspaceOwnerRuntime(() => undefined);
});

describe("file-search HTTP lifetime", () => {
  it("keeps the captured conversation across the desktop adapter's import and preserves the search payload", async () => {
    const native = vi.fn();
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { searchFiles: native } } as never };
    const results = [{ path: "src/app.ts", name: "app.ts", score: 73, kind: "file" }];
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ query: "app", results })));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const request = fsSearchFiles("C:/view", "app", 20, "file", controller.signal);
    owner = { session_id: "session-new", conversation_id: "conversation-b", workspace_root: "C:/view" };
    expect(await request).toEqual(results);
    const params = Object.fromEntries(new URL(fetch.mock.calls[0][0]).searchParams);
    expect(params).toMatchObject({ session_id: "session-new", conversation_id: "conversation-a", workspace_root: "C:/view", query: "app", limit: "20", kind: "file" });
    expect(native).not.toHaveBeenCalled();
  });

  it.each(["protocol", "desktop"])("propagates caller cancellation through the real HTTP helper for %s", async (entry) => {
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const fetch = vi.fn((_url: RequestInfo | URL, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      started();
    }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const request = entry === "desktop"
      ? fsSearchFiles("C:/view", "app", 20, "file", controller.signal)
      : searchWorkspaceFiles("C:/view", "app", 20, "file", owner, controller.signal);
    const reason = new Error("caller ended this query");
    const failed = expect(request).rejects.toBe(reason);
    await entered;
    controller.abort(reason);
    await failed;
    expect(fetch.mock.calls[0][1].signal!.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves a real HTTP search failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: "Executor search was incomplete." }), { status: 500 })));
    await expect(searchWorkspaceFiles("C:/view", "app", 20, "file", owner, new AbortController().signal)).rejects.toThrow("Executor search was incomplete.");
  });

  it("preserves the ownerless native request, which has no cancellation contract", async () => {
    owner = undefined;
    let finish!: (value: unknown) => void;
    const native = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { searchFilesByKind: native } } as never };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const request = fsSearchFiles("C:/native", "app", 20, "file", controller.signal);
    controller.abort();
    finish({ results: [{ path: "app.ts", name: "app.ts", score: 10, kind: "file" }] });
    expect(await request).toEqual([{ path: "app.ts", name: "app.ts", score: 10, kind: "file" }]);
    expect(native).toHaveBeenCalledExactlyOnceWith("C:/native", "app", 20, "file");
    expect(fetch).not.toHaveBeenCalled();
  });
});
