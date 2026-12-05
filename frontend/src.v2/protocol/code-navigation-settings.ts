import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { currentSettingsHost, settingsRequest } from "./settings-host";

export const CODE_NAVIGATION_SETTINGS_CHANGED_EVENT = "code-navigation:settings-changed";
export const CODE_NAVIGATION_STATUS_REFRESH_EVENT = "code-navigation:status-refresh";

export const SUPPORTED_CODE_NAVIGATION_LANGUAGES = [
  "python",
  "typescript",
  "javascript",
  "rust",
  "go",
  "java",
  "kotlin",
  "swift",
  "latex",
  "yaml",
  "c",
  "cpp",
] as const;

export const SUPPORTED_CODE_NAVIGATION_SERVERS = [
  "pyright",
  "typescript-language-server",
  "rust-analyzer",
  "gopls",
  "jdtls",
  "kotlin-language-server",
  "sourcekit-lsp",
  "texlab",
  "yaml-language-server",
  "clangd",
] as const;

export type BuiltinCodeNavigationLanguageId = (typeof SUPPORTED_CODE_NAVIGATION_LANGUAGES)[number];
export type BuiltinCodeNavigationServerId = (typeof SUPPORTED_CODE_NAVIGATION_SERVERS)[number];
export type CodeNavigationLanguageId = BuiltinCodeNavigationLanguageId | (string & {});
export type CodeNavigationServerId = BuiltinCodeNavigationServerId | (string & {});
export type CodeNavigationSettingsChangeReason = "update" | "stop" | "remove";

export interface CodeNavigationSettingsChangeMeta {
  reason?: CodeNavigationSettingsChangeReason;
  stopped_server_id?: CodeNavigationServerId;
  removed_server_id?: CodeNavigationServerId;
  changed?: {
    enabled?: boolean;
    project?: boolean;
    project_key?: string;
    project_enabled?: boolean;
    language_id?: CodeNavigationLanguageId;
  };
}

export interface CodeNavigationSettingsChangedDetail extends CodeNavigationSnapshot, CodeNavigationSettingsChangeMeta {}

export interface CodeNavigationProject {
  key: string;
  label: string;
  path: string;
  enabled: boolean;
  disabled_by?: string | null;
  disabled_by_label?: string | null;
  is_current?: boolean;
  saved?: boolean;
}

export interface CodeNavigationLanguage {
  id: CodeNavigationLanguageId;
  label: string;
  server_id: CodeNavigationServerId;
  server_name: string;
  enabled: boolean;
}

export interface CodeNavigationServer {
  id: CodeNavigationServerId;
  name: string;
  languages: string[];
  version: string;
  installed: boolean;
  status: "running" | "installed" | "not_installed";
  running_count: number;
  path: string | null;
  can_remove: boolean;
}

export interface CodeNavigationSnapshot {
  host_id: string;
  enabled: boolean;
  projects: CodeNavigationProject[];
  languages: CodeNavigationLanguage[];
  servers: CodeNavigationServer[];
}

export interface CodeNavigationUpdatePayload {
  host_id: string;
  workspace_root: string;
  enabled?: boolean;
  project?: { key: string; enabled: boolean };
  language?: { id: CodeNavigationLanguageId; enabled: boolean };
}

export function emitCodeNavigationSettingsChanged(
  snapshot?: CodeNavigationSnapshot,
  meta?: CodeNavigationSettingsChangeMeta,
): void {
  if (typeof window === "undefined") return;
  const detail = snapshot ? { ...snapshot, ...(meta ?? {}) } : (meta ?? null);
  window.dispatchEvent(new CustomEvent(CODE_NAVIGATION_SETTINGS_CHANGED_EVENT, { detail }));
}

export function emitCodeNavigationStatusRefresh(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CODE_NAVIGATION_STATUS_REFRESH_EVENT));
}

export async function fetchCodeNavigationSettings(
  hostId: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<CodeNavigationSnapshot> {
  const targetHost = hostId || currentSettingsHost().id;
  const snapshot = await settingsRequest<CodeNavigationSnapshot>(
    targetHost,
    "read-code-navigation",
    { workspace_root: workspaceRoot || "" },
    signal,
  );
  return { ...snapshot, host_id: targetHost };
}

export async function updateCodeNavigationSettings(
  payload: CodeNavigationUpdatePayload,
): Promise<CodeNavigationSnapshot> {
  const targetHost = payload.host_id || currentSettingsHost().id;
  const snapshot = await settingsRequest<CodeNavigationSnapshot>(
    targetHost,
    "update-code-navigation",
    { ...payload, host_id: targetHost },
  );
  const normalized: CodeNavigationSnapshot = { ...snapshot, host_id: targetHost };
  if (targetHost === currentSettingsHost().id) {
    emitCodeNavigationSettingsChanged(normalized, {
      reason: "update",
      changed: {
        ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
        ...(payload.project !== undefined
          ? { project: true, project_key: payload.project.key, project_enabled: payload.project.enabled }
          : {}),
        ...(payload.language !== undefined ? { language_id: payload.language.id } : {}),
      },
    });
  }
  return normalized;
}

export async function stopCodeNavigationServer(
  serverId: CodeNavigationServerId,
  hostId: string,
  workspaceRoot: string,
): Promise<CodeNavigationSnapshot> {
  const targetHost = hostId || currentSettingsHost().id;
  const snapshot = await settingsRequest<CodeNavigationSnapshot>(
    targetHost,
    "stop-code-navigation-server",
    {
      server_id: serverId,
      host_id: targetHost,
      workspace_root: workspaceRoot || "",
    },
  );
  const normalized: CodeNavigationSnapshot = { ...snapshot, host_id: targetHost };
  if (targetHost === currentSettingsHost().id) {
    emitCodeNavigationSettingsChanged(normalized, {
      reason: "stop",
      stopped_server_id: serverId,
    });
  }
  return normalized;
}

export async function removeCodeNavigationServer(
  serverId: CodeNavigationServerId,
  hostId: string,
  workspaceRoot: string,
): Promise<CodeNavigationSnapshot> {
  const targetHost = hostId || currentSettingsHost().id;
  if (targetHost !== currentSettingsHost().id) {
    throw new Error("Removing a language server is only supported on the connected host.");
  }
  const url = new URL("/api/settings/code-navigation/servers/remove", apiBase());
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: authHeaders({ "content-type": "application/json" }),
    cache: "no-store",
    body: JSON.stringify({
      server_id: serverId,
      host_id: "local",
      workspace_root: workspaceRoot || "",
    }),
  });
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    throw new Error("This language server cannot be removed from settings on the active backend.");
  }
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const snapshot = await response.json() as CodeNavigationSnapshot;
  const normalized: CodeNavigationSnapshot = { ...snapshot, host_id: targetHost };
  emitCodeNavigationSettingsChanged(normalized, {
    reason: "remove",
    removed_server_id: serverId,
  });
  return normalized;
}
