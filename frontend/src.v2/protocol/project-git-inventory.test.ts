import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchProjectGitInventory } from "./project-git-inventory";
import { fetchWithTimeout } from "./api";

vi.mock("./api", () => ({ apiBase: () => "http://local.invalid", authHeaders: () => ({ authorization: "fixture" }),
  fetchWithTimeout: vi.fn(), errorMessageFromResponseText: (text: string) => text }));

const snapshot = () => ({ project_path: "/registered/project", project_kind: "local", workspace_roots: ["/project/src"],
  origins: [{ dir: "/project/src", root: "/project", common_dir: "/project/.git", origin_url: null }], unavailable_roots: [] });

describe("project Git inventory wire contract", () => {
  beforeEach(() => vi.mocked(fetchWithTimeout).mockReset().mockResolvedValue(new Response(JSON.stringify(snapshot()))));

  it("requests a registered local project with application authentication and explicit refresh", async () => {
    const signal = new AbortController().signal;
    expect(await fetchProjectGitInventory("/registered/project", { forceRefresh: true, signal })).toEqual(snapshot());
    const [url, options] = vi.mocked(fetchWithTimeout).mock.calls[0];
    expect((url as URL).pathname).toBe("/api/projects/git-origins");
    expect((url as URL).searchParams.get("project_path")).toBe("/registered/project");
    expect((url as URL).searchParams.get("force_refresh")).toBe("true");
    expect(options).toMatchObject({ headers: { authorization: "fixture" }, signal });
  });

  it.each(["file://executor/work/project", "relative/project", "https://host/project"])("does not send non-local identity %s to the local producer", async (identity) => {
    await expect(fetchProjectGitInventory(identity)).rejects.toThrow("local registered project");
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it.each([
    { project_kind: "remote" }, { project_path: "/foreign" }, { workspace_roots: ["file://executor/project"] },
    { origins: [{ dir: "/project/src", root: "file://executor/project", common_dir: "/project/.git", origin_url: null }] },
    { origins: [{ dir: "/project/src", root: "/project", common_dir: "/project/.git", origin_url: false }] },
    { unavailable_roots: [1] },
  ])("rejects an invalid inventory snapshot %j", async (change) => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(new Response(JSON.stringify({ ...snapshot(), ...change })));
    await expect(fetchProjectGitInventory("/registered/project")).rejects.toThrow("invalid local project snapshot");
  });

  it("preserves the actual unavailable-root distinction without inferring a positive repository", async () => {
    const value = { ...snapshot(), origins: [], unavailable_roots: ["/project/src"] };
    vi.mocked(fetchWithTimeout).mockResolvedValue(new Response(JSON.stringify(value)));
    expect(await fetchProjectGitInventory("/registered/project")).toEqual(value);
  });
});
