import { desktop, runtime, type SettingsAction, type SettingsHost } from "../desktop/runtime";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";

export const currentSettingsHost = (): SettingsHost => {
  const host = runtime()?.remoteHost;
  return host ? { id: host.id, displayName: host.displayName, kind: host.kind } : { id: "local", displayName: "Local", kind: "local" };
};

export async function listSettingsHosts(): Promise<SettingsHost[]> {
  const native = desktop()?.settings;
  return native ? native.listHosts() : [currentSettingsHost()];
}

export async function settingsRequest<T>(hostId: string, action: SettingsAction, payload?: unknown, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const native = desktop()?.settings;
  if (native && typeof native.request === "function") {
    return await native.request(hostId, action, payload) as T;
  }
  if (hostId !== currentSettingsHost().id) throw new Error("This settings host is not connected to this page.");
  const pluginFile = payload as { plugin_id?: string; path?: string; workspace_root?: string | null } | undefined;
  const pluginId = typeof pluginFile?.plugin_id === "string" ? pluginFile.plugin_id.trim() : "";
  if (action === "read-plugin-file" && (!pluginId || pluginId.includes("/") || pluginId.includes("\\"))) {
    throw new TypeError("Invalid plugin_id for settings request");
  }
  const operations = {
    "read-memory": ["GET", "/api/settings/memory"], "update-memory": ["PUT", "/api/settings/memory"],
    "read-instructions": ["GET", "/api/settings/personalization"], "update-instructions": ["PUT", "/api/settings/personalization"],
    "reset-memory": ["POST", "/api/settings/memory/reset"],
    "read-config": ["GET", "/api/settings/agent-config"], "update-config": ["PUT", "/api/settings/agent-config"],
    "read-code-navigation": ["GET", "/api/settings/code-navigation"],
    "update-code-navigation": ["PUT", "/api/settings/code-navigation"],
    "stop-code-navigation-server": ["POST", "/api/settings/code-navigation/servers/stop"],
    "remove-code-navigation-server": ["POST", "/api/settings/code-navigation/servers/remove"],
    "read-viewer-catalog": ["GET", "/api/settings/file-type-handlers/catalog"],
    "open-plugin-viewer": ["POST", "/api/mcp/apps/viewer/open"],
    "read-projects": ["GET", "/api/projects"],
    "read-hooks": ["GET", "/api/settings/hooks"],
    "update-hooks": ["PUT", "/api/settings/hooks"],
    "read-worktrees": ["GET", "/api/settings/worktrees"],
    "read-worktrees-managed": ["GET", "/api/settings/worktrees/managed"],
    "read-worktrees-repositories": ["GET", "/api/settings/worktrees/repositories"],
    "update-worktrees": ["PUT", "/api/settings/worktrees"],
    "update-worktrees-repositories": ["PUT", "/api/settings/worktrees/repositories"],
    "remove-worktree": ["POST", "/api/settings/worktrees/remove"],
    "read-storage": ["GET", "/api/settings/storage"],
    "read-plugins": ["GET", "/api/plugins"],
    "read-plugin-file": ["GET", `/api/plugins/${encodeURIComponent(pluginId)}/files/content`],
  } as const;
  const [method, path] = operations[action];
  const url = new URL(path, apiBase());
  if (action === "read-config" || action === "read-plugins") {
    const { workspace_root } = (payload as { workspace_root?: string | null } | undefined) ?? {};
    if (workspace_root != null) url.searchParams.set("workspace_root", workspace_root);
  } else if (action === "read-plugin-file") {
    const { path: pluginPath, workspace_root } = payload as { path: string; workspace_root?: string | null };
    url.searchParams.set("path", pluginPath);
    if (workspace_root != null) url.searchParams.set("workspace_root", workspace_root);
  } else if (action === "read-storage") {
    const { workspace_root } = (payload as { workspace_root?: string | null } | undefined) ?? {};
    if (workspace_root !== undefined && workspace_root !== null) url.searchParams.set("workspace_root", String(workspace_root));
  } else if (action === "read-code-navigation") {
    const { workspace_root } = (payload as { workspace_root?: string } | undefined) ?? {};
    url.searchParams.set("host_id", "local");
    if (workspace_root) url.searchParams.set("workspace_root", workspace_root);
  } else if (action === "read-viewer-catalog") {
    const { workspace_root } = (payload as { workspace_root?: string } | undefined) ?? {};
    url.searchParams.set("host_id", hostId);
    if (workspace_root) url.searchParams.set("workspace_root", workspace_root);
  } else if (action === "read-hooks") {
    const { workspace_root, cwds } = (payload as { workspace_root?: string; cwds?: string[] } | undefined) ?? {};
    if (workspace_root) url.searchParams.set("workspace_root", workspace_root);
    for (const cwd of cwds ?? []) url.searchParams.append("cwds", cwd);
  }
  const bodyPayload = (action === "update-code-navigation" || action === "stop-code-navigation-server" || action === "remove-code-navigation-server")
    ? { ...(payload && typeof payload === "object" ? payload as Record<string, unknown> : {}), host_id: "local" }
    : payload;
  const response = await fetchWithTimeout(url, { method, headers: authHeaders({ "content-type": "application/json" }),
    cache: "no-store", signal, ...method !== "GET" ? { body: JSON.stringify(bodyPayload) } : {} });
  if (!response.ok) {
    const rawText = await response.text();
    const error = new Error(errorMessageFromResponseText(rawText, response.statusText)) as Error & { code?: string };
    let errorCode = response.headers.get("X-MiniCode-Error-Code") || undefined;
    if (!errorCode && rawText) {
      try {
        const parsed = JSON.parse(rawText) as { code?: unknown; detail?: { code?: unknown } };
        if (typeof parsed?.code === "string" && parsed.code) errorCode = parsed.code;
        else if (typeof parsed?.detail?.code === "string" && parsed.detail.code) errorCode = parsed.detail.code;
      } catch {
        // plain text error response
      }
    }
    if (errorCode) error.code = errorCode;
    throw error;
  }
  return await response.json() as T;
}
