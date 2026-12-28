import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileOwner } from "../stores/types";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "original-session" }) }));
vi.mock("./api", () => ({ apiBase: () => "http://127.0.0.1:8000", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch,
  ApiError: class extends Error { constructor(public status: number, message: string) { super(message); } },
  errorMessageFromResponseText: (body: string) => JSON.parse(body).detail }));
import { fileWorkspaceComparisonOwner, readFileWorkspaceBranches, readFileWorkspaceChanges,
  readFileWorkspaceComparisonDiff, readFileWorkspaceComparisonOriginal, readFileWorkspaceComparisonPreview,
  readFileWorkspaceDiff } from "./file-workspace";

beforeEach(() => {
  mocks.fetch.mockReset().mockImplementation(async () => new Response(JSON.stringify({
    is_git_repo: true, status: "success", files: [{ path: "src/a.ts", patch: "selected patch" }],
    diff: "selected patch", kind: "text", content: "selected content",
  })));
});

describe("Files Git directory selection on the original executor", () => {
  it.each([
    { executionCwd: "file:///source/original", root: "file:///outside%20%E7%94%A8%E6%88%B7%20%23%25", environmentId: "source" },
    { executionCwd: "C:/original", root: "D:/outside 用户 #%", environmentId: "windows-source" },
  ])("keeps the $environmentId owner for branches, diffs and selected bytes outside cwd", async ({ executionCwd, root, environmentId }) => {
    const owner: WorkspaceFileOwner = { scopeId: "conversation:original", conversationId: "original",
      executionCwd, browserRoot: executionCwd, environmentId };
    const selected = fileWorkspaceComparisonOwner(owner, root);
    expect(selected).toEqual({ ...owner, browserRoot: root });
    expect(fileWorkspaceComparisonOwner(selected, root)).toBe(selected);
    const selection = { source: "commit" as const, commitSha: "historical" };
    const path = `${root}/src/a.ts`;
    await readFileWorkspaceBranches(selected, undefined, "main", root);
    await readFileWorkspaceChanges(selected, { source: "staged" }, false, undefined, root);
    await readFileWorkspaceDiff(selected, "src/a.ts", "HEAD", undefined, root);
    expect(await readFileWorkspaceComparisonPreview(owner, path, selection, "old", undefined, root))
      .toMatchObject({ content: "selected content" });
    await readFileWorkspaceComparisonOriginal(owner, path, selection, "new", undefined, root);
    expect(await readFileWorkspaceComparisonDiff(owner, path, selection, undefined, root)).toBe("selected patch");
    const urls = mocks.fetch.mock.calls.map(call => new URL(String(call[0])));
    expect(urls.map(url => url.pathname)).toEqual(["/api/workspace/git/branches", "/api/workspace/git/diff",
      "/api/workspace/git/diff", "/api/workspace/git/file", "/api/workspace/git/file", "/api/workspace/git/diff"]);
    for (const url of urls) expect(Object.fromEntries(url.searchParams)).toMatchObject({
      workspace_root: executionCwd, path: root, conversation_id: "original", session_id: "original-session", environment_id: environmentId,
    });
    expect(urls[2].searchParams.get("file")).toBe("src/a.ts");
    expect(Object.fromEntries(urls[3].searchParams)).toMatchObject({ file: "src/a.ts", side: "old", format: "preview", commit_sha: "historical" });
    expect(Object.fromEntries(urls[4].searchParams)).toMatchObject({ file: "src/a.ts", side: "new", format: "raw", commit_sha: "historical" });
    expect(owner.browserRoot).toBe(executionCwd);
  });

  it("keeps Home's scope and execution directory when selecting another local repository", async () => {
    const owner: WorkspaceFileOwner = { scopeId: "home:/original", conversationId: null, executionCwd: "/original", browserRoot: "/original" };
    const selected = fileWorkspaceComparisonOwner(owner, "/outside");
    await readFileWorkspaceBranches(selected, undefined, undefined, "/outside");
    const url = new URL(String(mocks.fetch.mock.calls[0][0]));
    expect(selected).toEqual({ ...owner, browserRoot: "/outside" });
    expect(Object.fromEntries(url.searchParams)).toEqual({ workspace_root: "/outside", path: "/outside" });
  });
});
