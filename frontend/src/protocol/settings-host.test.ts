/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ native: null as unknown, fetch: vi.fn(), runtime: { remoteHost: { id: "remote-window", displayName: "Owned remote", kind: "ssh" } } }));
vi.mock("../desktop/runtime", () => ({ desktop: () => mocks.native, runtime: () => mocks.runtime }));
vi.mock("./api", () => ({ apiBase: () => "http://bound-window.test", authHeaders: () => ({ "X-MiniCode-Token": "window-token" }), fetchWithTimeout: mocks.fetch,
  errorMessageFromResponseText: (text: string) => text }));
import { listSettingsHosts, settingsRequest } from "./settings-host";
import {
  CODE_NAVIGATION_SETTINGS_CHANGED_EVENT,
  fetchCodeNavigationSettings,
  removeCodeNavigationServer,
  stopCodeNavigationServer,
  updateCodeNavigationSettings,
} from "./code-navigation-settings";
beforeEach(() => { mocks.native = null; mocks.fetch.mockReset().mockImplementation(async () => Response.json({ feature_enabled: false })); });
afterEach(() => vi.restoreAllMocks());

it("routes selected-host requests through the narrow native API without borrowing another host's credentials", async () => {
  const listHosts = vi.fn(async () => [{ id: "local", displayName: "Local", kind: "local" }]);
  const request = vi.fn(async () => ({ feature_enabled: true }));
  mocks.native = { settings: { listHosts, request } };
  expect(await listSettingsHosts()).toEqual([{ id: "local", displayName: "Local", kind: "local" }]);
  await settingsRequest("local", "update-memory", { enabled: true });
  expect(request).toHaveBeenCalledWith("local", "update-memory", { enabled: true });
  await settingsRequest("local", "read-config", { workspace_root: null });
  await settingsRequest("local", "update-config", { workspace_root: null, scope_id: "user", expected_version: "actual-v1", model_verbosity: null });
  expect(request.mock.calls.slice(1)).toEqual([
    ["local", "read-config", { workspace_root: null }],
    ["local", "update-config", { workspace_root: null, scope_id: "user", expected_version: "actual-v1", model_verbosity: null }],
  ]);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.runtime.remoteHost.id).toBe("remote-window");
});

it("keeps a browser page on its actual server owner and reports a different-host request", async () => {
  expect(await listSettingsHosts()).toEqual([{ id: "remote-window", displayName: "Owned remote", kind: "ssh" }]);
  await settingsRequest("remote-window", "read-memory");
  expect(String(mocks.fetch.mock.calls[0][0])).toBe("http://bound-window.test/api/settings/memory");
  expect(mocks.fetch.mock.calls[0][1]).toMatchObject({ method: "GET" });
  await expect(settingsRequest("local", "read-memory")).rejects.toThrow("not connected");
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("reads selected-owner projects and carries every hook cwd through read and write transports", async () => {
  const cwds = ["/remote/first folder", "/remote/工程"];
  await settingsRequest("remote-window", "read-projects");
  await settingsRequest("remote-window", "read-hooks", { cwds });
  await settingsRequest("remote-window", "update-hooks", { cwds, updates: [{ key: "hook", enabled: false }] });
  expect(new URL(mocks.fetch.mock.calls[0][0]).pathname).toBe("/api/projects");
  expect(new URL(mocks.fetch.mock.calls[1][0]).searchParams.getAll("cwds")).toEqual(cwds);
  expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toEqual({ cwds, updates: [{ key: "hook", enabled: false }] });
  await settingsRequest("remote-window", "read-hooks", { workspace_root: cwds[0] });
  expect(new URL(mocks.fetch.mock.calls[3][0]).searchParams.get("workspace_root")).toBe(cwds[0]);
});

it("keeps a projectless config read projectless and forwards the actual cwd and abort signal when provided", async () => {
  const controller = new AbortController();
  await settingsRequest("remote-window", "read-config", { workspace_root: null }, controller.signal);
  const first = new URL(mocks.fetch.mock.calls[0][0]);
  expect(first.pathname).toBe("/api/settings/agent-config");
  expect(first.searchParams.has("workspace_root")).toBe(false);
  expect(mocks.fetch.mock.calls[0][1]).toMatchObject({ method: "GET", signal: controller.signal });
  expect(mocks.fetch.mock.calls[0][1]).not.toHaveProperty("body");
  await settingsRequest("remote-window", "read-config", { workspace_root: "/actual workspace/工程" });
  expect(new URL(mocks.fetch.mock.calls[1][0]).searchParams.get("workspace_root")).toBe("/actual workspace/工程");
});

it("reads the selected owner's plugin inventory and actual registry file through authenticated read-only routes", async () => {
  const controller = new AbortController();
  await settingsRequest("remote-window", "read-plugins", { workspace_root: "/actual workspace/工程" }, controller.signal);
  await settingsRequest("remote-window", "read-plugin-file", { plugin_id: "browser@minicode-bundled", path: "scripts/extension-ids.json", workspace_root: "/actual workspace/工程" }, controller.signal);
  const [inventory, file] = mocks.fetch.mock.calls.map(([url, init]) => ({ url: new URL(url), init }));
  expect(inventory.url.pathname).toBe("/api/plugins");
  expect(inventory.url.searchParams.get("workspace_root")).toBe("/actual workspace/工程");
  expect(file.url.pathname).toBe("/api/plugins/browser%40minicode-bundled/files/content");
  expect(Object.fromEntries(file.url.searchParams)).toEqual({ path: "scripts/extension-ids.json", workspace_root: "/actual workspace/工程" });
  expect(file.init).toMatchObject({ method: "GET", signal: controller.signal, cache: "no-store", headers: { "X-MiniCode-Token": "window-token" } });
  expect(file.init).not.toHaveProperty("body");
  await expect(settingsRequest("local", "read-plugin-file", { plugin_id: "browser@minicode-bundled", path: "scripts/extension-ids.json" })).rejects.toThrow("not connected");
  for (const plugin_id of ["", "browser/fake", "browser\\fake"]) await expect(settingsRequest("remote-window", "read-plugin-file", { plugin_id, path: "scripts/extension-ids.json" })).rejects.toThrow("Invalid plugin_id");
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
});

it("writes only the captured host's config patch with its explicit null cwd and layer version", async () => {
  const patch = { workspace_root: null, scope_id: "user", expected_version: "user-v2", model_verbosity: null };
  await settingsRequest("remote-window", "update-config", patch);
  expect(String(mocks.fetch.mock.calls[0][0])).toBe("http://bound-window.test/api/settings/agent-config");
  expect(mocks.fetch.mock.calls[0][1]).toMatchObject({ method: "PUT", body: JSON.stringify(patch), headers: { "X-MiniCode-Token": "window-token" } });
  await expect(settingsRequest("local", "update-config", patch)).rejects.toThrow("not connected");
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("routes code-navigation settings through desktop settings bridge when available and limits changed events to current window host", async () => {
  const request = vi.fn(async (_hostId: string, action: string, payload: unknown) => ({
    host_id: "local",
    enabled: action !== "update-code-navigation" || (payload as { enabled?: boolean }).enabled !== false,
    projects: [],
    languages: [],
    servers: [],
  }));
  mocks.native = { settings: { listHosts: vi.fn(async () => []), request } };

  const events: unknown[] = [];
  const listener = (event: Event) => events.push((event as CustomEvent).detail);
  window.addEventListener(CODE_NAVIGATION_SETTINGS_CHANGED_EVENT, listener);
  try {
    const snap = await fetchCodeNavigationSettings("local", "/local/ws");
    expect(snap.host_id).toBe("local");
    await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/local/ws", enabled: false });
    expect(events).toHaveLength(0);

    await updateCodeNavigationSettings({ host_id: "remote-window", workspace_root: "", enabled: false });
    await stopCodeNavigationServer("pyright", "remote-window", "");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ reason: "update", changed: { enabled: false } });
    expect(events[1]).toMatchObject({ reason: "stop", stopped_server_id: "pyright" });
    expect(request.mock.calls).toEqual([
      ["local", "read-code-navigation", { workspace_root: "/local/ws" }],
      ["local", "update-code-navigation", { host_id: "local", workspace_root: "/local/ws", enabled: false }],
      ["remote-window", "update-code-navigation", { host_id: "remote-window", workspace_root: "", enabled: false }],
      ["remote-window", "stop-code-navigation-server", { server_id: "pyright", host_id: "remote-window", workspace_root: "" }],
    ]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener(CODE_NAVIGATION_SETTINGS_CHANGED_EVENT, listener);
  }
});

it("routes remote-window browser code-navigation requests with canonical host_id=local and rejects disconnected hosts", async () => {
  mocks.fetch.mockImplementation(async () => Response.json({ host_id: "local", enabled: true, projects: [], languages: [], servers: [] }));
  await fetchCodeNavigationSettings("remote-window", "/remote/ws");
  const getUrl = new URL(mocks.fetch.mock.calls[0][0]);
  expect(getUrl.pathname).toBe("/api/settings/code-navigation");
  expect(getUrl.searchParams.get("host_id")).toBe("local");
  expect(getUrl.searchParams.get("workspace_root")).toBe("/remote/ws");

  await updateCodeNavigationSettings({ host_id: "remote-window", workspace_root: "/remote/ws", enabled: false });
  expect(JSON.parse(mocks.fetch.mock.calls[1][1].body)).toEqual({ host_id: "local", workspace_root: "/remote/ws", enabled: false });

  await stopCodeNavigationServer("pyright", "remote-window", "/remote/ws");
  expect(new URL(mocks.fetch.mock.calls[2][0]).pathname).toBe("/api/settings/code-navigation/servers/stop");
  expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toEqual({ server_id: "pyright", host_id: "local", workspace_root: "/remote/ws" });

  await expect(fetchCodeNavigationSettings("local", "")).rejects.toThrow("not connected");
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
});

it("W10FW12B-01: routes worktrees, storage, and code-navigation server removal via settingsRequest across native and browser paths", async () => {
  const controller = new AbortController();
  mocks.fetch.mockImplementation(async () => Response.json({ ok: true, servers: [] }));

  await settingsRequest("remote-window", "read-storage", { workspace_root: "/remote/proj" }, controller.signal);
  const storageUrl = new URL(mocks.fetch.mock.calls[0][0]);
  expect(storageUrl.pathname).toBe("/api/settings/storage");
  expect(storageUrl.searchParams.get("workspace_root")).toBe("/remote/proj");
  expect(mocks.fetch.mock.calls[0][1]).toMatchObject({ method: "GET", signal: controller.signal });

  await settingsRequest("remote-window", "read-worktrees", undefined, controller.signal);
  await settingsRequest("remote-window", "update-worktrees", { keep_count: 8 });
  await settingsRequest("remote-window", "remove-worktree", { path: "/remote/wt/1" });
  await removeCodeNavigationServer("pyright", "remote-window", "/remote/proj");

  expect(mocks.fetch.mock.calls.slice(1).map(([u, init]) => [new URL(String(u)).pathname, init.method])).toEqual([
    ["/api/settings/worktrees", "GET"],
    ["/api/settings/worktrees", "PUT"],
    ["/api/settings/worktrees/remove", "POST"],
    ["/api/settings/code-navigation/servers/remove", "POST"],
  ]);
  expect(JSON.parse(mocks.fetch.mock.calls[4][1].body)).toEqual({
    server_id: "pyright",
    host_id: "local",
    workspace_root: "/remote/proj",
  });

  // Native desktop bridge routes removeCodeNavigationServer to non-window remote host
  const nativeReq = vi.fn(async () => ({ host_id: "local", enabled: true, projects: [], languages: [], servers: [] }));
  mocks.native = { settings: { listHosts: vi.fn(async () => []), request: nativeReq } };
  const removed = await removeCodeNavigationServer("rust-analyzer", "ssh-other", "/other/ws");
  expect(removed.host_id).toBe("ssh-other");
  expect(nativeReq).toHaveBeenCalledWith("ssh-other", "remove-code-navigation-server", {
    server_id: "rust-analyzer",
    host_id: "ssh-other",
    workspace_root: "/other/ws",
  });
});
