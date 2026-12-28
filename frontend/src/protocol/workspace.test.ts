import { afterEach, describe, expect, it, vi } from "vitest";

const loadWorkspace = async () => {
  vi.resetModules();
  vi.stubEnv("DEV", true as never);
  vi.stubGlobal("__MINICODE_RUNTIME__", undefined);
  vi.stubGlobal("location", {
    protocol: "http:",
    host: "127.0.0.1:5173",
  });
  return import("./workspace");
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("listWorkspaceTree", () => {
  it("normalizes backend tree entries", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      workspace_root: "C:\\Desktop\\MiniCode",
      requested_path: ".",
      entries: [{
        name: "backend",
        path: "backend",
        is_dir: true,
        size_bytes: null,
        modified_at: "2026-06-04T00:00:00Z",
        has_children: true,
      }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const { listWorkspaceTree } = await loadWorkspace();
    const tree = await listWorkspaceTree("C:\\Desktop\\MiniCode", ".");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:5173/api/workspace/tree?workspace_root=C%3A%5CDesktop%5CMiniCode&path=.",
      expect.any(Object),
    );
    expect(tree?.children?.[0]).toMatchObject({
      name: "backend",
      path: "backend",
      is_dir: true,
      has_children: true,
    });
  });

  it("surfaces backend error details instead of returning null", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      detail: "Workspace folder is missing: C:\\missing",
    }), { status: 404, statusText: "Not Found", headers: { "content-type": "application/json" } })));

    const { listWorkspaceTree } = await loadWorkspace();

    await expect(listWorkspaceTree("C:\\missing", ".")).rejects.toThrow("Workspace folder is missing: C:\\missing");
  });

  it("surfaces network failures with a diagnostic file tree message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const { listWorkspaceTree } = await loadWorkspace();

    await expect(listWorkspaceTree("C:\\Desktop\\MiniCode", ".")).rejects.toThrow(/Could not load file tree.*API request failed/i);
  });

  it("AUDIT261205-FE-013: forwards AbortSignal and preserves AbortError on directory cancellation", async () => {
    const controller = new AbortController();
    let capturedSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { listWorkspaceTree } = await loadWorkspace();
    const pending = listWorkspaceTree("/repo", "src/lib", undefined, controller.signal);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:5173/api/workspace/tree?workspace_root=%2Frepo&path=src%2Flib",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});

describe("workspace request errors", () => {
  it.each(["fetchWorkspaceGitStatus", "fetchWorkspaceGitWorktree", "fetchWorkspaceGitDiff", "searchWorkspaceFiles", "readWorkspaceFile"] as const)(
    "%s preserves the typed sandbox error's original message",
    async (operation) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: {
        code: "sandbox_unavailable", message: "Original executor sandbox is unavailable", environment_id: "accepted-peer",
      } }), { status: 503, statusText: "Service Unavailable" })));
      const workspace = await loadWorkspace();
      await expect(workspace[operation]("C:\\repo", "file.txt")).rejects.toThrow("Original executor sandbox is unavailable");
    },
  );

  it("retains the HTTP diagnostic when the validation error list is empty", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"detail":[]}', { status: 422 })));
    const { fetchWorkspaceGitStatus } = await loadWorkspace();
    await expect(fetchWorkspaceGitStatus("C:\\repo")).rejects.toThrow("Workspace request failed (422 error).");
  });

  it.each(["fetchWorkspaceGitStatus", "fetchWorkspaceGitWorktree", "fetchWorkspaceGitDiff"] as const)(
    "%s preserves a normal non-Git folder response",
    async (operation) => {
      const payload = { is_git_repo: false, branch: "", modified: [], staged: [], untracked: [], diff: "", current_path: "C:\\folder", worktrees: [] };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 })));
      const workspace = await loadWorkspace();
      await expect(workspace[operation]("C:\\folder")).resolves.toEqual(payload);
    },
  );

  it.each(["fetchWorkspaceGitStatus", "fetchWorkspaceGitWorktree", "fetchWorkspaceGitDiff"] as const)(
    "%s reports Git failures returned inside a successful HTTP response",
    async (operation) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        error: "fatal: not a git repository",
      }), { status: 200 })));
      const workspace = await loadWorkspace();
      await expect(workspace[operation]("C:\\repo")).rejects.toThrow("not a git repository");
    },
  );

  it.each(["fetchWorkspaceGitStatus", "fetchWorkspaceGitWorktree", "fetchWorkspaceGitDiff", "searchWorkspaceFiles", "readWorkspaceFile"] as const)(
    "%s retains the server's actionable HTTP error",
    async (operation) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
        detail: "Workspace folder is not trusted.",
      }), { status: 403 })));
      const workspace = await loadWorkspace();
      await expect(workspace[operation]("C:\\repo", "file.txt")).rejects.toThrow("Workspace folder is not trusted.");
    },
  );

  it("does not turn a failed search into no matches", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const { searchWorkspaceFiles } = await loadWorkspace();
    await expect(searchWorkspaceFiles("C:\\repo", "name")).rejects.toThrow("Failed to fetch");
  });

  it("preserves workspace ownership and literal filenames in diff requests", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ diff: "selected patch" })));
    vi.stubGlobal("fetch", fetchMock);
    const { fetchWorkspaceGitDiff } = await loadWorkspace();

    await expect(fetchWorkspaceGitDiff("C:\\项目 A", "报告[1].txt")).resolves.toEqual({ diff: "selected patch" });

    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get("workspace_root")).toBe("C:\\项目 A");
    expect(url.searchParams.get("file")).toBe("报告[1].txt");
  });

  it("W10SELF-02: sends worktree_path and repo_root as query parameters on worktree restore", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      restored: true,
      snapshot_id: "snap-1",
      path: "/home/dev/.minicode/worktrees/ab12/repo",
      branch: "minicode/c1",
    })));
    vi.stubGlobal("fetch", fetchMock);
    const { restoreWorkspaceGitWorktree } = await loadWorkspace();

    await restoreWorkspaceGitWorktree("/repo", "snap-1", "/home/dev/.minicode/worktrees/ab12/repo", {
      worktreePath: "/home/dev/.minicode/worktrees/ab12/repo",
      repoRoot: "/repo",
    });

    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe("/api/workspace/git/worktree/restore");
    expect(url.searchParams.get("workspace_root")).toBe("/repo");
    expect(url.searchParams.get("worktree_path")).toBe("/home/dev/.minicode/worktrees/ab12/repo");
    expect(url.searchParams.get("repo_root")).toBe("/repo");
    const parsedBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body ?? "{}"));
    expect(parsedBody).toEqual({
      snapshot_id: "snap-1",
      dest: "/home/dev/.minicode/worktrees/ab12/repo",
    });
  });

  it("W5FE1-04: preserves path_uri/has_children and safely round-trips remote file:// URIs with %, #, ?", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      workspace_root: "file://remote-host/repo",
      requested_path: ".",
      entries: [{
        name: "100% #draft?v=1.md",
        path: "notes/100% #draft?v=1.md",
        path_uri: "file://remote-host/repo/notes/100%25%20%23draft%3Fv%3D1.md",
        is_dir: false,
        has_children: false,
      }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const { listWorkspaceTree } = await loadWorkspace();
    const { workspaceRequestPath } = await import("./workspace-request-path");
    const tree = await listWorkspaceTree("file://remote-host/repo", ".");
    expect(tree?.children?.[0]).toMatchObject({
      name: "100% #draft?v=1.md",
      path: "notes/100% #draft?v=1.md",
      path_uri: "file://remote-host/repo/notes/100%25%20%23draft%3Fv%3D1.md",
      has_children: false,
    });
    expect(workspaceRequestPath(tree!.children![0].path_uri!, "file://remote-host/repo")).toBe("notes/100% #draft?v=1.md");
    expect(workspaceRequestPath("file://remote-host/repo/notes/100%.md", "file://remote-host/repo")).toBe("notes/100%.md");
  });
});
