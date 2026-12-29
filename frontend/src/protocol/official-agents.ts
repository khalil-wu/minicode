import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";

export type OfficialAgentConnectionState = "disabled" | "checking" | "not_installed" | "signed_out" | "error" | "ready" | "unverified";
export type OfficialAgentProvider = {
  id: string;
  name: string;
  description?: string;
  installation_url?: string;
  login_mode?: "browser" | "terminal" | "native";
  login_command?: string;
  default_env_vars?: string[];
  runtime_kind?: "cli" | "sdk";
  supports_multi_account?: boolean;
  can_install_managed?: boolean;
  channel_label?: string;
};
export type OfficialAgentAuthMethod = {
  id: string;
  name: string;
  description?: string;
  type: "agent" | "terminal" | "env_var";
  command?: string;
  env_var_names?: string[];
  link?: string;
};
export type OfficialAgentModel = { id: string; name: string; description?: string; reasoning_efforts?: string[]; default_reasoning_effort?: string;
  /** Opaque native options; not interpreted as reasoning capabilities. */
  parameters?: { id: string; displayName?: string; values: { value: string; displayName?: string }[] }[];
  variants?: { displayName: string; params: { id: string; value: string }[]; isDefault?: boolean; isMaxMode?: boolean }[];
};
export type OfficialAgentOperation = {
  id: string;
  type: "login" | "refresh" | "install";
  status: "pending" | "requires_action" | "completed" | "cancelled" | "error";
  authorization_url?: string | null;
  user_code?: string;
  message?: string;
  requires_code?: boolean;
  requires_consent?: boolean;
  interaction_id?: string;
};
export type OfficialAgentQuotaPeriod = "five_hour" | "seven_day" | "weekly" | "monthly" | "unknown";
export type OfficialAgentQuotaWindow = {
  id: string;
  label: string;
  period: OfficialAgentQuotaPeriod;
  scope?: string;
  used_percent: number;
  resets_at?: string;
  /** Native Codex windowDurationMins, retained by this connection's quota owner. */
  window_duration_mins?: number;
};
export type OfficialAgentResetCredits = {
  available_count: number;
  next_expires_at?: string;
  expires_at?: string[];
};
export type OfficialAgentQuota = {
  plan?: string;
  fetched_at: string;
  windows: OfficialAgentQuotaWindow[];
  reset_credits?: OfficialAgentResetCredits;
};
export type OfficialAgentConnection = {
  id: string;
  provider: string;
  name: string;
  binary_path: string;
  arguments?: string[];
  registry_agent_id?: string;
  enabled: boolean;
  can_run: boolean;
  /** A local ACP catalog is selectable. The first turn verifies the live account. */
  verify_on_use?: boolean;
  state?: OfficialAgentConnectionState;
  runtime: {
    available: boolean;
    version?: string | null;
    path?: string | null;
    installation_url?: string;
    managed_installed?: boolean;
    managed_size_bytes?: number | null;
  };
  auth: {
    status: "unknown" | "signed_out" | "signed_in" | "error";
    label?: string;
    plan?: string;
    message?: string;
    login_command?: string;
    methods?: OfficialAgentAuthMethod[];
    configured_env_vars?: string[];
    supports_logout?: boolean;
  };
  models: OfficialAgentModel[];
  quota?: OfficialAgentQuota | null;
  operation?: OfficialAgentOperation | null;
  error?: string | null;
};
export type OfficialAgentAccounts = { connections: OfficialAgentConnection[]; providers: OfficialAgentProvider[] };

export const officialAccountsChangedEvent = "official-agents:connections-changed";
export function notifyOfficialAccountsChanged() { window.dispatchEvent(new Event(officialAccountsChangedEvent)); }

export const openAcpDirectoryEvent = "minicode:open-acp-registry";
let openAcpDirectoryRequested = false;
export function requestOpenAcpDirectory() {
  openAcpDirectoryRequested = true;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(openAcpDirectoryEvent));
}
export function consumeOpenAcpDirectoryRequest() {
  const requested = openAcpDirectoryRequested;
  openAcpDirectoryRequested = false;
  return requested;
}

export const runTerminalLoginCommandEvent = "minicode:terminal-run-login-command";
let pendingTerminalLoginCommand: string | null = null;
export function requestTerminalLoginCommand(command: string) {
  const trimmed = command.trim();
  if (!trimmed) return;
  pendingTerminalLoginCommand = trimmed;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(runTerminalLoginCommandEvent));
}
export function consumeTerminalLoginCommand() {
  const cmd = pendingTerminalLoginCommand;
  pendingTerminalLoginCommand = null;
  return cmd;
}

export function formatManagedSize(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function isOfficialAccountReady(connection: OfficialAgentConnection) {
  const verified = connection.can_run && (!connection.state || connection.state === "ready");
  const pending = connection.verify_on_use && connection.state === "unverified"
    && connection.runtime.available && connection.auth.status === "unknown";
  return connection.enabled && (verified || Boolean(pending))
    && !(connection.operation?.type === "login" && connection.operation.status === "pending")
    && connection.auth.status !== "signed_out" && connection.auth.status !== "error";
}

/** Account queries are independent of the selected chat or workspace. */
export async function requestOfficialAccounts<T>(path = "", options: RequestInit = {}, base = apiBase()): Promise<T> {
  const response = await fetchWithTimeout(new URL(`/api/official-agents${path}`, base), {
    ...options, headers: authHeaders({ "Content-Type": "application/json", ...options.headers }), cache: "no-store",
  });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json() as Promise<T>;
}
