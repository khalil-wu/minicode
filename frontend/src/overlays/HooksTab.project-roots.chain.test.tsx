/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HooksTab } from "./HooksTab";
import { useAppStore } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(),
  apiBase: () => "http://roots.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));

const local = { id: "local", displayName: "Local", kind: "local" as const };
const remote = { id: "ssh:root-owner", displayName: "Root owner", kind: "ssh" as const };
const project = (path: string, source_folders = [path]) => ({ path, source_folders, name: path, project_type: "project", last_opened: 1 });
const hook = (root: string, enabled = true) => ({ key: `${root}:hook`, event: "pre_tool_use", handler_type: "command",
  matcher: "*", command: `echo ${root}`, prompt: null, url: null, source_path: `${root}/.minicode/hooks.json`,
  source: "project", plugin_id: null, enabled, is_managed: false, current_hash: "actual-hash", trust_status: "trusted", timeout_seconds: 30 });
const hooks = (root: string, enabled = true) => ({ hooks: [hook(root, enabled)], warnings: [] });
const response = (value: unknown, status = 200) => Response.json(value, { status });
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const refresh = () => screen.getByRole("button", { name: "重新加载钩子" });
const originalRuntime = window.__MINICODE_RUNTIME__;
beforeEach(() => {
  mocks.fetch.mockReset();
  window.__MINICODE_RUNTIME__ = undefined;
  useSettingsHostStore.setState({ selectedHostId: local.id, hosts: [local], error: "" });
  useAppStore.setState({ workingDirectory: "/selected", recentWorkspaces: [], conversations: [], conversationId: null, draft: "Preserve this authored draft" });
});
afterEach(() => { cleanup(); window.__MINICODE_RUNTIME__ = originalRuntime; });

it("reads every registered source folder, then keeps the same roots for toggle and refresh", async () => {
  const roots = ["/selected", "/another/工程", "/last folder"];
  mocks.fetch.mockImplementation(async (url, init) => new URL(url).pathname === "/api/projects"
    ? response({ projects: [project("/last folder", ["/last folder", "/another/工程"]), project("/selected")] })
    : response(hooks("/selected", init?.method !== "PUT")));
  render(<HooksTab />);
  fireEvent.click(await screen.findByRole("button", { name: "selected", exact: true }));
  fireEvent.click(screen.getByRole("switch"));
  await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(refresh());
  await waitFor(() => expect(refresh()).toHaveProperty("disabled", false));
  const reads = mocks.fetch.mock.calls.filter(([url, init]) => new URL(url).pathname === "/api/settings/hooks" && init.method === "GET");
  expect(reads).toHaveLength(2);
  for (const [url] of reads) expect(new URL(url).searchParams.getAll("cwds")).toEqual(roots);
  const write = mocks.fetch.mock.calls.find(([, init]) => init.method === "PUT")!;
  expect(JSON.parse(write[1].body)).toEqual({ cwds: roots, updates: [{ key: "/selected:hook", enabled: false }] });
  expect(useAppStore.getState().draft).toBe("Preserve this authored draft");
});

it("keeps hooks idle while roots load and disables the empty-root refresh without a global fallback", async () => {
  const read = deferred<Response>();
  mocks.fetch.mockReturnValue(read.promise);
  const view = render(<HooksTab active={false} />);
  expect(mocks.fetch).not.toHaveBeenCalled();
  view.rerender(<HooksTab active />);
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
  expect(new URL(mocks.fetch.mock.calls[0][0]).pathname).toBe("/api/projects");
  expect(refresh()).toHaveProperty("disabled", true);
  await act(async () => read.resolve(response({ projects: [] })));
  expect(await screen.findByText("未找到钩子")).toBeTruthy();
  expect(refresh()).toHaveProperty("disabled", true);
  expect(mocks.fetch).toHaveBeenCalledOnce();
});

it.each([response({ detail: "Registry is unavailable" }, 503), response({ projects: [{ path: "/broken", source_folders: [null] }] })])(
  "reports unavailable project roots and never reads unscoped hooks", async result => {
    mocks.fetch.mockResolvedValue(result);
    render(<HooksTab />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(refresh()).toHaveProperty("disabled", true);
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(new URL(mocks.fetch.mock.calls[0][0]).pathname).toBe("/api/projects");
  },
);

it("rejects an old save after the same host switches roots A to B to A", async () => {
  let root = "/A";
  const write = deferred<Response>();
  mocks.fetch.mockImplementation(async (url, init) => new URL(url).pathname === "/api/projects"
    ? response({ projects: [project(root)] }) : init.method === "PUT" ? write.promise : response(hooks(root)));
  render(<HooksTab />);
  fireEvent.click(await screen.findByRole("button", { name: "A", exact: true }));
  fireEvent.click(screen.getByRole("switch"));
  root = "/B";
  act(() => useAppStore.setState({ recentWorkspaces: [{ path: root, sourceFolders: [root], name: root, projectType: "project", lastOpened: 1 }] }));
  await screen.findByRole("button", { name: "B", exact: true });
  expect(screen.queryByRole("dialog")).toBeNull();
  root = "/A";
  act(() => useAppStore.setState({ recentWorkspaces: [{ path: root, sourceFolders: [root], name: root, projectType: "project", lastOpened: 2 }] }));
  fireEvent.click(await screen.findByRole("button", { name: "A", exact: true }));
  await act(async () => write.resolve(response(hooks("/A", false))));
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("button", { name: "B", exact: true })).toBeNull();
  expect(useAppStore.getState().draft).toBe("Preserve this authored draft");
});

it("reads remote roots only from their selected owner and ignores a late local root listing", async () => {
  const localRoots = deferred<{ projects: ReturnType<typeof project>[] }>();
  const request = vi.fn((hostId: string, action: string) => {
    if (action === "read-projects") return hostId === local.id ? localRoots.promise : Promise.resolve({ projects: [project("/remote/root")] });
    return Promise.resolve(hooks("/remote/root"));
  });
  window.__MINICODE_RUNTIME__ = { desktop: { settings: { listHosts: async () => [local, remote], request } } as never };
  useSettingsHostStore.setState({ hosts: [local, remote], selectedHostId: local.id, error: "" });
  render(<HooksTab />);
  await waitFor(() => expect(request).toHaveBeenCalledWith(local.id, "read-projects", undefined));
  act(() => useSettingsHostStore.getState().selectHost(remote.id));
  await screen.findByRole("button", { name: "root", exact: true });
  await act(async () => localRoots.resolve({ projects: [project("/local/leak")] }));
  expect(request).toHaveBeenCalledWith(remote.id, "read-hooks", { cwds: ["/remote/root"] });
  expect(request.mock.calls.filter(([owner, action]) => owner === local.id && action === "read-hooks")).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "leak", exact: true })).toBeNull();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
