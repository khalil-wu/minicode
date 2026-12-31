import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { settingsRequest } from "./settings-host";

export const managedSources = new Set(["policy", "mdm", "session_flags", "legacy_managed_config_file", "legacy_managed_config_mdm", "enterprise_managed"]);

export type AgentConfigFields = {
  approval_policy: string | Record<string, unknown>;
  sandbox_mode: string;
  network_access: boolean;
  web_search: string;
  model_verbosity: string | null;
  model_reasoning_summary: string;
  service_tier?: string | null;
};
export type ConfigSource = { type: string; display: string; file?: string | null; profile?: string | null };
export type ConfigOrigin = { source: ConfigSource; version: string };
export type ConfigScope = { id: string; kind: "project" | "user" | "managed"; path: string | null;
  workspace_root: string | null; disabled_reason: string | null;
  version: string; values: Partial<AgentConfigFields>; readonly: boolean; source: ConfigSource };
export type WriteField = { requested_value: unknown; effective_value: unknown; overriding_source?: ConfigOrigin };
export type ConfigDiagnostic = {
  path?: string | null;
  line?: number | null;
  column?: number | null;
  range?: { start: { line: number; column: number }; end: { line: number; column: number } } | null;
  summary: string;
  details?: string;
  message?: string;
  code?: string;
  severity?: "error" | "warning" | string;
  key?: string;
};
export type AgentConfigSnapshot = AgentConfigFields & {
  path: string;
  default_scope_id: string;
  effective: AgentConfigFields;
  scopes: ConfigScope[];
  origins: Partial<Record<keyof AgentConfigFields, ConfigOrigin>>;
  warnings: string[];
  diagnostics?: ConfigDiagnostic[];
  requirements: { allowed_approval_policies?: Array<string | Record<string, unknown>>;
    allowed_sandbox_modes?: string[]; allowed_web_search_modes?: string[]; allow_appshots?: boolean };
  permission_profiles?: Array<{ id: string; description?: string | null; allowed?: boolean;
    rules?: { filesystem?: unknown; network?: unknown } }>;
  default_permission_profile?: string | null;
  experimental_features?: Array<{ name: string; stage?: string | null; displayName?: string | null;
    description?: string | null; default?: boolean; enabled?: boolean; override?: boolean | null;
    source?: string; env_var?: string; env_override?: boolean | null; managed_value?: boolean | null }>;
  write?: { status: "applied" | "overridden"; path: string; version: string;
    fields: Partial<Record<keyof AgentConfigFields, WriteField>> };
};

export async function readAgentConfigSettings(workspaceRoot: string, signal?: AbortSignal): Promise<AgentConfigSnapshot> {
  const url = new URL("/api/settings/agent-config", apiBase());
  url.searchParams.set("workspace_root", workspaceRoot);
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json() as Promise<AgentConfigSnapshot>;
}

export const readSettingsAgentConfig = (hostId: string, workspaceRoot: string | null, signal?: AbortSignal) =>
  settingsRequest<AgentConfigSnapshot>(hostId, "read-config", { workspace_root: workspaceRoot }, signal);

export const updateSettingsAgentConfig = (hostId: string, request: Partial<{ [K in keyof AgentConfigFields]: AgentConfigFields[K] | null }> & {
  workspace_root: string | null; scope_id: string; expected_version: string;
}) => settingsRequest<AgentConfigSnapshot>(hostId, "update-config", request);
