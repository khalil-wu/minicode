import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => null }));
vi.mock("./api", () => ({ apiBase: () => "http://127.0.0.1:8000", authHeaders: () => ({ "X-MiniCode-Token": "fixture" }),
  fetchWithTimeout: mocks.fetch, ApiError: class extends Error { constructor(public status: number, message: string) { super(message); } },
  errorMessageFromResponseText: (text: string) => JSON.parse(text).detail }));
import { readWorkspaceGitEditorText } from "./file-workspace";
import { bindWorkspaceOwnerRuntime } from "./workspace-owner";

beforeEach(() => { mocks.fetch.mockReset().mockResolvedValue(new Response(JSON.stringify({ content: "", encoding: "gbk", byte_hash: "bytes", size_bytes: 0 }))); });

describe("SCM editor text request", () => {
  it("keeps the exact captured owner when the runtime session changes", async () => {
    bindWorkspaceOwnerRuntime(() => ({ session_id: "new-session", conversation_id: "new-conversation", workspace_root: "/elsewhere" }));
    const signal = new AbortController().signal;
    expect(await readWorkspaceGitEditorText("/repo 用户 #%/a # %.txt", "/repo 用户 #%", "staged", "new",
      { session_id: "captured-session", conversation_id: "captured-conversation", environment_id: "host-A", path_uri: "file:///repo/a.txt" }, "gbk", signal))
      .toMatchObject({ content: "", encoding: "gbk", byte_hash: "bytes", size_bytes: 0 });
    const url = new URL(String(mocks.fetch.mock.calls[0][0]));
    expect(url.pathname).toBe("/api/workspace/git/file");
    expect(Object.fromEntries(url.searchParams)).toEqual({ workspace_root: "/repo 用户 #%", file: "a # %.txt", source: "staged",
      side: "new", format: "text", encoding: "gbk", session_id: "captured-session", conversation_id: "captured-conversation", environment_id: "host-A" });
    expect(mocks.fetch.mock.calls[0][1]).toEqual({ headers: { "X-MiniCode-Token": "fixture" }, signal });
  });

  it("reads local Home without inventing a session and propagates content errors", async () => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ detail: "Selected Git content is unavailable: gone.txt" }), { status: 404 }));
    await expect(readWorkspaceGitEditorText("gone.txt", "/repo", "head", "old")).rejects.toMatchObject({ status: 404, message: "Selected Git content is unavailable: gone.txt" });
    const params = new URL(String(mocks.fetch.mock.calls[0][0])).searchParams;
    expect(params.has("session_id")).toBe(false); expect(params.has("conversation_id")).toBe(false);
  });
});
