/* @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { RecentWorkspaceProjection } from "../stores/types";
import { fetchProjectGitInventory, type ProjectGitInventoryResponse } from "../protocol/project-git-inventory";
import { invalidateProjectGitInventory, projectGitRepositories, useProjectGitInventory } from "./useProjectGitInventory";

const runtime = vi.hoisted(() => ({ api: "http://local.invalid" }));
vi.mock("../protocol/api", async (original) => ({ ...await original<typeof import("../protocol/api")>(), apiBase: () => runtime.api }));
vi.mock("../protocol/project-git-inventory", async (original) => ({
  ...await original<typeof import("../protocol/project-git-inventory")>(), fetchProjectGitInventory: vi.fn(),
}));

const project = (roots = ["/project/plain", "/project/repo/src"]): RecentWorkspaceProjection => ({
  path: "/registered/project", name: "Collection", projectType: "project", lastOpened: 1, sourceFolders: roots,
});
const payload = (roots = project().sourceFolders!, gitDirs = [roots[1]]): ProjectGitInventoryResponse => ({
  project_path: "/registered/project", project_kind: "local", workspace_roots: roots,
  origins: gitDirs.filter(Boolean).map((dir) => ({ dir, root: "/project/repo", common_dir: "/project/repo/.git", origin_url: null })), unavailable_roots: [],
});

describe("actual selected project Git inventory", () => {
  beforeEach(() => {
    invalidateProjectGitInventory();
    runtime.api = "http://local.invalid";
    vi.mocked(fetchProjectGitInventory).mockReset().mockResolvedValue(payload());
    useAppStore.setState({ isConnected: true, fileTreeVersion: 0, gitOverviewInvalidation: { workspaceRoot: "", version: 0 } });
  });
  afterEach(() => { cleanup(); invalidateProjectGitInventory(); vi.restoreAllMocks(); });

  it("matches exact requested dirs, combines one checkout, and keeps linked worktrees distinct", () => {
    const origins = payload().origins;
    origins.push({ dir: "/project/repo/tests", root: "/project/repo", common_dir: "/project/repo/.git", origin_url: "https://github.com/owner/repo.git" });
    origins.push({ dir: "/project/linked", root: "/project/linked", common_dir: "/project/repo/.git", origin_url: null });
    const repos = projectGitRepositories(["/project/plain", "/project/repo/src", "/project/repo/tests", "/project/linked", "/project/repo/unprobed"], origins);
    expect(repos).toHaveLength(2);
    expect(repos[0].workspaceRoots).toEqual(["/project/repo/src", "/project/repo/tests"]);
    expect(repos[1].root).toBe("/project/linked");
    expect(projectGitRepositories(["/foreign", "/project/repo/unprobed"], origins)).toEqual([]);
  });

  it("coalesces concurrent readers and uses the actual no-remote inactive source", async () => {
    let resolve!: (data: ProjectGitInventoryResponse) => void;
    vi.mocked(fetchProjectGitInventory).mockReturnValue(new Promise((complete) => { resolve = complete; }));
    const first = renderHook(() => useProjectGitInventory(project()));
    const second = renderHook(() => useProjectGitInventory(project()));
    expect(fetchProjectGitInventory).toHaveBeenCalledTimes(1);
    await act(async () => resolve(payload()));
    expect(first.result.current.gitRepos).toHaveLength(1);
    expect(second.result.current.gitRepos[0].originUrl).toBeNull();
    expect(first.result.current.gitRepos[0].workspaceRoots).toEqual(["/project/repo/src"]);
  });

  it("rejects a late removed-source result and requests the replacement source set", async () => {
    let resolveOld!: (data: ProjectGitInventoryResponse) => void;
    vi.mocked(fetchProjectGitInventory).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue(payload(["/project/plain"], []));
    const hook = renderHook(({ selected }) => useProjectGitInventory(selected), { initialProps: { selected: project() } });
    hook.rerender({ selected: project(["/project/plain"]) });
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(fetchProjectGitInventory).toHaveBeenLastCalledWith("/registered/project", { forceRefresh: true });
    await act(async () => resolveOld(payload()));
    expect(hook.result.current.gitRepos).toEqual([]);
  });

  it("does not publish a backend snapshot for a different registered root generation", async () => {
    vi.mocked(fetchProjectGitInventory).mockResolvedValue(payload(["/project/replaced"], ["/project/replaced"]));
    const hook = renderHook(() => useProjectGitInventory(project()));
    await waitFor(() => expect(hook.result.current.error).toContain("source folders changed"));
    expect(hook.result.current.gitRepos).toEqual([]);
  });

  it("keeps an actual successful snapshot during a failed same-source refetch", async () => {
    const hook = renderHook(() => useProjectGitInventory(project()));
    await waitFor(() => expect(hook.result.current.gitRepos).toHaveLength(1));
    vi.mocked(fetchProjectGitInventory).mockRejectedValue(new Error("metadata unavailable"));
    act(() => useAppStore.setState({ gitOverviewInvalidation: { workspaceRoot: "/project/repo", version: 1 } }));
    await waitFor(() => expect(hook.result.current.error).toBe("metadata unavailable"));
    expect(hook.result.current.gitRepos).toHaveLength(1);
    expect(fetchProjectGitInventory).toHaveBeenLastCalledWith("/registered/project", { forceRefresh: true });
  });

  it("does not fabricate an origin for an unavailable source", async () => {
    vi.mocked(fetchProjectGitInventory).mockResolvedValue({ ...payload(project().sourceFolders!, []), unavailable_roots: ["/project/repo/src"] });
    const hook = renderHook(() => useProjectGitInventory(project()));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.gitRepos).toEqual([]);
    expect(hook.result.current.unavailableRoots).toEqual(["/project/repo/src"]);
  });

  it("probes the actual managed root when registered source folders are empty", async () => {
    const managedRoot = "/app/projects/id/workspace";
    vi.mocked(fetchProjectGitInventory).mockResolvedValue(payload([managedRoot], [managedRoot]));
    const hook = renderHook(() => useProjectGitInventory({ ...project([]), managedWorkspaceRoot: managedRoot }));
    await waitFor(() => expect(hook.result.current.gitRepos).toHaveLength(1));
    expect(hook.result.current.gitRepos[0].workspaceRoots).toEqual([managedRoot]);
  });

  it("keeps executor URI inventory empty without calling the local producer", () => {
    const root = "file://executor/project/repo";
    const hook = renderHook(() => useProjectGitInventory({ ...project([root]), path: root }));
    expect(hook.result.current.isLocalProject).toBe(false);
    expect(hook.result.current.gitRepos).toEqual([]);
    expect(fetchProjectGitInventory).not.toHaveBeenCalled();
  });

  it("separates equal path text across runtime endpoints", async () => {
    const hook = renderHook(() => useProjectGitInventory(project()));
    await waitFor(() => expect(hook.result.current.gitRepos).toHaveLength(1));
    runtime.api = "http://other-host.invalid";
    vi.mocked(fetchProjectGitInventory).mockResolvedValue(payload(project().sourceFolders!, []));
    hook.rerender();
    await waitFor(() => expect(hook.result.current.gitRepos).toEqual([]));
    expect(fetchProjectGitInventory).toHaveBeenCalledTimes(2);
  });

  it("uses the five-second cache while preserving source order independently of query key", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const hook = renderHook(({ selected }) => useProjectGitInventory(selected), { initialProps: { selected: project() } });
    await waitFor(() => expect(hook.result.current.gitRepos).toHaveLength(1));
    hook.rerender({ selected: project([...project().sourceFolders!].reverse()) });
    expect(fetchProjectGitInventory).toHaveBeenCalledTimes(1);
    now += 5_001;
    act(() => useAppStore.setState({ fileTreeVersion: 1 }));
    await waitFor(() => expect(fetchProjectGitInventory).toHaveBeenCalledTimes(2));
  });

  it("coalesces foreground events and refreshes actual Git after initialization/removal", async () => {
    const hook = renderHook(() => useProjectGitInventory(project()));
    await waitFor(() => expect(hook.result.current.gitRepos).toHaveLength(1));
    vi.mocked(fetchProjectGitInventory).mockResolvedValue(payload(project().sourceFolders!, []));
    act(() => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(hook.result.current.gitRepos).toEqual([]));
    expect(fetchProjectGitInventory).toHaveBeenCalledTimes(2);
  });

  it("shares a foreground refresh across readers and rejects an older in-flight generation", async () => {
    let completeOld!: (value: ProjectGitInventoryResponse) => void;
    let completeNew!: (value: ProjectGitInventoryResponse) => void;
    vi.mocked(fetchProjectGitInventory)
      .mockImplementationOnce(() => new Promise((resolve) => { completeOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { completeNew = resolve; }));
    const first = renderHook(() => useProjectGitInventory(project()));
    const second = renderHook(() => useProjectGitInventory(project()));
    expect(fetchProjectGitInventory).toHaveBeenCalledTimes(1);
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(fetchProjectGitInventory).toHaveBeenCalledTimes(2));
    await act(async () => completeNew(payload(project().sourceFolders!, [])));
    expect(first.result.current.gitRepos).toEqual([]);
    expect(second.result.current.gitRepos).toEqual([]);
    await act(async () => completeOld(payload()));
    expect(first.result.current.gitRepos).toEqual([]);
    expect(second.result.current.gitRepos).toEqual([]);
    const third = renderHook(() => useProjectGitInventory(project()));
    await waitFor(() => expect(third.result.current.loading).toBe(false));
    expect(third.result.current.gitRepos).toEqual([]);
    expect(fetchProjectGitInventory).toHaveBeenCalledTimes(2);
  });
});
