import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Copy, Download, LockKeyhole, RefreshCw, Terminal, Trash2 } from "../lib/icons";
import { focusDesktopWindow, isDesktop } from "../desktop/runtime";
import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { type OfficialAgentConnectionState, notifyOfficialAgentsChanged } from "../hooks/useOfficialAgentSelection";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import {
  consumeOpenAcpDirectoryRequest,
  formatManagedSize,
  openAcpDirectoryEvent,
  requestTerminalLoginCommand,
  type OfficialAgentQuota,
} from "../protocol/official-agents";
import { openAuthWebLink, openPreferredWebLink } from "../lib/open-preferred-target";
import { visitNavigationRoot } from "../lib/page-navigation";
import { useAppStore } from "../stores";
import { SelectMenu } from "../components/SelectMenu";
import { OfficialAccountIcon } from "../components/OfficialAccountIcon";
import { MaskedEmail, OfficialQuotaMeter } from "../components/OfficialQuotaMeter";
import { maskEmailForPrivacy } from "../lib/official-quota";
import { showConfirm } from "./DialogService";
import { OfficialAgentRegistry } from "./OfficialAgentRegistry";
import { dismissToast, pushToast } from "./ToastContainer";
import "./OfficialAgentsSettings.css";

type Provider = {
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

const isImeComposing = (event: KeyboardEvent<HTMLElement>): boolean =>
  Boolean(event.nativeEvent?.isComposing)
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent?.keyCode === 229
  || event.key === "Process";
type AuthMethod = {
  id: string;
  name: string;
  description?: string;
  type: "agent" | "terminal" | "env_var";
  command?: string;
  env_var_names?: string[];
  link?: string;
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
  state?: OfficialAgentConnectionState;
  runtime: {
    available: boolean;
    version?: string;
    path?: string;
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
    methods?: AuthMethod[];
    configured_env_vars?: string[];
    supports_logout?: boolean;
  };
  models: { id: string; name: string; description?: string; reasoning_efforts?: string[] }[];
  quota?: OfficialAgentQuota | null;
  operation?: {
    id: string;
    type: "login" | "refresh" | "install";
    status: "pending" | "requires_action" | "completed" | "cancelled" | "error";
    failure_stage?: "startup";
    authorization_url?: string | null;
    user_code?: string;
    message?: string;
    requires_code?: boolean;
    requires_consent?: boolean;
    interaction_id?: string;
  } | null;
  error?: string;
};
type Draft = { name: string; binary_path: string; arguments: string };
type VerifyFeedback = {
  tone: "ok" | "warn" | "error";
  text: string;
  failedRequest?: { baselineOpId?: string };
};
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const errorToastId = (connectionId: string) => `official-agent-error:${connectionId}`;
const asArray = <T,>(value: unknown): T[] => (Array.isArray(value) ? value : []);
const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value && typeof value === "object" && !Array.isArray(value))
);

const optionalString = (value: unknown): string | undefined => (
  typeof value === "string" ? value : undefined
);

const hasBadOptionalString = (value: unknown): boolean => (
  value !== undefined && typeof value !== "string"
);

const isValidOptionalNullableString = (value: unknown): boolean => (
  value === undefined || value === null || typeof value === "string"
);

const hasBadOptionalBoolean = (value: unknown): boolean => (
  value !== undefined && typeof value !== "boolean"
);

const isValidManagedSizeBytes = (value: unknown): boolean => (
  value === undefined || value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0)
);

const isValidLoginMode = (value: unknown): value is Provider["login_mode"] => (
  value === undefined || value === "browser" || value === "terminal" || value === "native"
);

const isValidRuntimeKind = (value: unknown): value is Provider["runtime_kind"] => (
  value === undefined || value === "cli" || value === "sdk"
);

const isValidAuthMethodType = (value: unknown): value is AuthMethod["type"] => (
  value === "agent" || value === "terminal" || value === "env_var"
);

const isValidStringArray = (value: unknown): value is string[] | undefined => (
  value === undefined || (Array.isArray(value) && value.every(item => typeof item === "string"))
);

const normalizeStringArray = (value: unknown): string[] | undefined => (
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined
);

const isValidAuthMethod = (value: unknown): value is AuthMethod => (
  isRecord(value)
  && typeof value.id === "string" && value.id.length > 0
  && typeof value.name === "string"
  && isValidAuthMethodType(value.type)
  && !hasBadOptionalString(value.description)
  && !hasBadOptionalString(value.command)
  && !hasBadOptionalString(value.link)
  && isValidStringArray(value.env_var_names)
);

function normalizeAuthMethods(value: unknown): AuthMethod[] | undefined {
  if (!Array.isArray(value)) return undefined;
  let changed = false;
  const out: AuthMethod[] = [];
  for (const item of value) {
    if (isValidAuthMethod(item)) {
      out.push(item);
      continue;
    }
    changed = true;
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || !isValidAuthMethodType(item.type)) {
      continue;
    }
    out.push({
      ...item,
      id: item.id,
      name: typeof item.name === "string" ? item.name : item.id,
      type: item.type,
      description: optionalString(item.description),
      command: optionalString(item.command),
      link: optionalString(item.link),
      env_var_names: normalizeStringArray(item.env_var_names),
    });
  }
  return changed ? out : (value as AuthMethod[]);
}

type ConnectionModel = OfficialAgentConnection["models"][number];

const isValidModel = (value: unknown): value is ConnectionModel => (
  isRecord(value)
  && typeof value.id === "string" && value.id.length > 0
  && typeof value.name === "string"
  && !hasBadOptionalString(value.description)
  && isValidStringArray(value.reasoning_efforts)
);

function normalizeModels(value: unknown): ConnectionModel[] {
  if (!Array.isArray(value)) return [];
  let changed = false;
  const out: ConnectionModel[] = [];
  for (const item of value) {
    if (isValidModel(item)) {
      out.push(item);
      continue;
    }
    changed = true;
    if (!isRecord(item) || typeof item.id !== "string" || !item.id) {
      continue;
    }
    out.push({
      ...item,
      id: item.id,
      name: typeof item.name === "string" ? item.name : item.id,
      description: optionalString(item.description),
      reasoning_efforts: normalizeStringArray(item.reasoning_efforts),
    });
  }
  return changed ? out : (value as ConnectionModel[]);
}

type ConnectionQuotaWindow = OfficialAgentQuota["windows"][number];
type ConnectionResetCredits = NonNullable<OfficialAgentQuota["reset_credits"]>;
type ConnectionOperation = NonNullable<OfficialAgentConnection["operation"]>;

const isValidQuotaPeriod = (value: unknown): value is ConnectionQuotaWindow["period"] => (
  value === "five_hour" || value === "seven_day" || value === "weekly" || value === "monthly" || value === "unknown"
);

const isValidOptionalNonNegativeNumber = (value: unknown): boolean => (
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0)
);

const isValidQuotaWindow = (value: unknown): value is ConnectionQuotaWindow => (
  isRecord(value)
  && typeof value.id === "string" && value.id.length > 0
  && typeof value.label === "string"
  && isValidQuotaPeriod(value.period)
  && typeof value.used_percent === "number" && Number.isFinite(value.used_percent)
  && !hasBadOptionalString(value.scope)
  && !hasBadOptionalString(value.resets_at)
  && isValidOptionalNonNegativeNumber(value.window_duration_mins)
);

function normalizeQuotaWindows(value: unknown): ConnectionQuotaWindow[] {
  if (!Array.isArray(value)) return [];
  let changed = false;
  const out: ConnectionQuotaWindow[] = [];
  for (const item of value) {
    if (isValidQuotaWindow(item)) {
      out.push(item);
      continue;
    }
    changed = true;
    if (
      !isRecord(item)
      || typeof item.id !== "string" || !item.id
      || typeof item.used_percent !== "number" || !Number.isFinite(item.used_percent)
    ) {
      continue;
    }
    out.push({
      ...item,
      id: item.id,
      label: typeof item.label === "string" ? item.label : item.id,
      period: isValidQuotaPeriod(item.period) ? item.period : "unknown",
      used_percent: item.used_percent,
      scope: optionalString(item.scope),
      resets_at: optionalString(item.resets_at),
      window_duration_mins: typeof item.window_duration_mins === "number"
        && Number.isFinite(item.window_duration_mins)
        && item.window_duration_mins >= 0
        ? item.window_duration_mins
        : undefined,
    });
  }
  return changed ? out : (value as ConnectionQuotaWindow[]);
}

const isValidResetCredits = (value: unknown): value is ConnectionResetCredits => (
  isRecord(value)
  && typeof value.available_count === "number" && Number.isFinite(value.available_count) && value.available_count >= 0
  && !hasBadOptionalString(value.next_expires_at)
  && isValidStringArray(value.expires_at)
);

function normalizeResetCredits(value: unknown): ConnectionResetCredits | undefined {
  if (value === undefined) return undefined;
  if (isValidResetCredits(value)) return value;
  if (
    !isRecord(value)
    || typeof value.available_count !== "number"
    || !Number.isFinite(value.available_count)
    || value.available_count < 0
  ) {
    return undefined;
  }
  return {
    ...value,
    available_count: value.available_count,
    next_expires_at: optionalString(value.next_expires_at),
    expires_at: normalizeStringArray(value.expires_at),
  };
}

const isValidQuota = (value: unknown): value is OfficialAgentQuota => (
  isRecord(value)
  && !hasBadOptionalString(value.plan)
  && !hasBadOptionalString(value.fetched_at)
  && Array.isArray(value.windows) && value.windows.every(isValidQuotaWindow)
  && (value.reset_credits === undefined || isValidResetCredits(value.reset_credits))
);

const isValidOperationType = (value: unknown): value is ConnectionOperation["type"] => (
  value === "login" || value === "refresh" || value === "install"
);

const isValidOperationStatus = (value: unknown): value is ConnectionOperation["status"] => (
  value === "pending"
  || value === "requires_action"
  || value === "completed"
  || value === "cancelled"
  || value === "error"
);

const isValidOperation = (value: unknown): value is ConnectionOperation => (
  isRecord(value)
  && typeof value.id === "string" && value.id.length > 0
  && isValidOperationType(value.type)
  && isValidOperationStatus(value.status)
  && (value.failure_stage === undefined || value.failure_stage === "startup")
  && isValidOptionalNullableString(value.authorization_url)
  && !hasBadOptionalString(value.user_code)
  && !hasBadOptionalString(value.message)
  && !hasBadOptionalBoolean(value.requires_code)
  && !hasBadOptionalBoolean(value.requires_consent)
  && !hasBadOptionalString(value.interaction_id)
);

function normalizeOperation(value: unknown): OfficialAgentConnection["operation"] {
  if (!isRecord(value)) return null;
  if (isValidOperation(value)) return value;
  if (
    typeof value.id !== "string" || !value.id
    || !isValidOperationType(value.type)
    || !isValidOperationStatus(value.status)
  ) {
    return null;
  }
  return {
    ...value,
    id: value.id,
    type: value.type,
    status: value.status,
    failure_stage: value.failure_stage === "startup" ? "startup" : undefined,
    authorization_url: isValidOptionalNullableString(value.authorization_url)
      ? (value.authorization_url as string | null | undefined)
      : undefined,
    user_code: optionalString(value.user_code),
    message: optionalString(value.message),
    requires_code: typeof value.requires_code === "boolean" ? value.requires_code : undefined,
    requires_consent: typeof value.requires_consent === "boolean" ? value.requires_consent : undefined,
    interaction_id: optionalString(value.interaction_id),
  };
}

export function normalizeConnection(raw: unknown): OfficialAgentConnection | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null;
  const rawRuntime = isRecord(raw.runtime) ? raw.runtime : null;
  const rawAuth = isRecord(raw.auth) ? raw.auth : null;
  const rawOperation = isRecord(raw.operation) ? raw.operation : null;
  const rawQuota = isRecord(raw.quota) ? raw.quota : null;
  const validRuntime = rawRuntime !== null
    && typeof rawRuntime.available === "boolean"
    && isValidOptionalNullableString(rawRuntime.version)
    && isValidOptionalNullableString(rawRuntime.path)
    && !hasBadOptionalString(rawRuntime.installation_url)
    && !hasBadOptionalBoolean(rawRuntime.managed_installed)
    && isValidManagedSizeBytes(rawRuntime.managed_size_bytes);
  const validAuth = rawAuth !== null
    && (rawAuth.status === "signed_in" || rawAuth.status === "signed_out" || rawAuth.status === "error" || rawAuth.status === "unknown")
    && !hasBadOptionalString(rawAuth.label)
    && !hasBadOptionalString(rawAuth.plan)
    && !hasBadOptionalString(rawAuth.message)
    && !hasBadOptionalString(rawAuth.login_command)
    && !hasBadOptionalBoolean(rawAuth.supports_logout);
  const validMethods = rawAuth?.methods === undefined
    || (Array.isArray(rawAuth.methods) && rawAuth.methods.every(isValidAuthMethod));
  const validEnvVars = isValidStringArray(rawAuth?.configured_env_vars);
  const validModels = Array.isArray(raw.models) && raw.models.every(isValidModel);
  const validArgs = isValidStringArray(raw.arguments);
  const validQuota = raw.quota == null || isValidQuota(raw.quota);
  const validOp = raw.operation == null || isValidOperation(raw.operation);
  if (
    validRuntime
    && validAuth
    && validMethods
    && validEnvVars
    && validModels
    && validArgs
    && validQuota
    && validOp
    && typeof raw.provider === "string"
    && typeof raw.name === "string"
    && typeof raw.binary_path === "string"
    && typeof raw.enabled === "boolean"
    && typeof raw.can_run === "boolean"
  ) {
    return raw as OfficialAgentConnection;
  }
  const authStatus = rawAuth?.status;
  const status: OfficialAgentConnection["auth"]["status"] = (
    authStatus === "signed_in" || authStatus === "signed_out" || authStatus === "error" || authStatus === "unknown"
      ? authStatus
      : "unknown"
  );
  const runtime: OfficialAgentConnection["runtime"] = {
    ...(rawRuntime ?? {}),
    available: typeof rawRuntime?.available === "boolean" ? rawRuntime.available : false,
    ...(rawRuntime && !isValidOptionalNullableString(rawRuntime.version) ? { version: undefined } : {}),
    ...(rawRuntime && !isValidOptionalNullableString(rawRuntime.path) ? { path: undefined } : {}),
    ...(rawRuntime && hasBadOptionalString(rawRuntime.installation_url)
      ? { installation_url: undefined }
      : {}),
    ...(rawRuntime && hasBadOptionalBoolean(rawRuntime.managed_installed)
      ? { managed_installed: undefined }
      : {}),
    ...(rawRuntime && !isValidManagedSizeBytes(rawRuntime.managed_size_bytes)
      ? { managed_size_bytes: null }
      : {}),
  };
  const auth: OfficialAgentConnection["auth"] = {
    ...(rawAuth ?? {}),
    status,
    ...(rawAuth && hasBadOptionalString(rawAuth.label) ? { label: undefined } : {}),
    ...(rawAuth && hasBadOptionalString(rawAuth.plan) ? { plan: undefined } : {}),
    ...(rawAuth && hasBadOptionalString(rawAuth.message) ? { message: undefined } : {}),
    ...(rawAuth && hasBadOptionalString(rawAuth.login_command)
      ? { login_command: undefined }
      : {}),
    ...(rawAuth && hasBadOptionalBoolean(rawAuth.supports_logout)
      ? { supports_logout: undefined }
      : {}),
    ...(rawAuth?.methods !== undefined
      ? { methods: normalizeAuthMethods(rawAuth.methods) }
      : {}),
    ...(rawAuth?.configured_env_vars !== undefined
      ? { configured_env_vars: asArray<unknown>(rawAuth.configured_env_vars).filter((item): item is string => typeof item === "string") }
      : {}),
  };
  const quota: OfficialAgentConnection["quota"] = rawQuota
    ? (isValidQuota(rawQuota)
      ? rawQuota
      : {
          ...(rawQuota as OfficialAgentQuota),
          plan: optionalString(rawQuota.plan),
          fetched_at: typeof rawQuota.fetched_at === "string" ? rawQuota.fetched_at : "",
          windows: normalizeQuotaWindows(rawQuota.windows),
          reset_credits: normalizeResetCredits(rawQuota.reset_credits),
        })
    : (raw.quota === null ? null : undefined);
  return {
    ...(raw as Partial<OfficialAgentConnection>),
    id: raw.id,
    provider: typeof raw.provider === "string" ? raw.provider : "",
    name: typeof raw.name === "string" ? raw.name : raw.id,
    binary_path: typeof raw.binary_path === "string" ? raw.binary_path : "",
    arguments: raw.arguments === undefined
      ? undefined
      : asArray<unknown>(raw.arguments).filter((item): item is string => typeof item === "string"),
    enabled: Boolean(raw.enabled),
    can_run: Boolean(raw.can_run),
    runtime,
    auth,
    models: normalizeModels(raw.models),
    quota,
    operation: rawOperation ? normalizeOperation(rawOperation) : null,
  };
}

const isValidProvider = (value: unknown): value is Provider => (
  isRecord(value)
  && typeof value.id === "string" && value.id.trim().length > 0
  && typeof value.name === "string" && value.name.trim().length > 0
);

function normalizeProvider(item: Provider): Provider {
  if (
    !hasBadOptionalString(item.description)
    && !hasBadOptionalString(item.installation_url)
    && !hasBadOptionalString(item.login_command)
    && !hasBadOptionalString(item.channel_label)
    && isValidLoginMode(item.login_mode)
    && isValidRuntimeKind(item.runtime_kind)
    && isValidStringArray(item.default_env_vars)
    && !hasBadOptionalBoolean(item.supports_multi_account)
    && !hasBadOptionalBoolean(item.can_install_managed)
  ) {
    return item;
  }
  return {
    ...item,
    description: optionalString(item.description),
    installation_url: optionalString(item.installation_url),
    login_mode: isValidLoginMode(item.login_mode) ? item.login_mode : undefined,
    login_command: optionalString(item.login_command),
    default_env_vars: normalizeStringArray(item.default_env_vars),
    runtime_kind: isValidRuntimeKind(item.runtime_kind) ? item.runtime_kind : undefined,
    supports_multi_account: typeof item.supports_multi_account === "boolean" ? item.supports_multi_account : undefined,
    can_install_managed: typeof item.can_install_managed === "boolean" ? item.can_install_managed : undefined,
    channel_label: optionalString(item.channel_label),
  };
}

function normalizeProviders(value: unknown): Provider[] {
  if (!Array.isArray(value)) return [];
  let changed = false;
  const out: Provider[] = [];
  for (const item of value) {
    if (isValidProvider(item)) {
      const normalized = normalizeProvider(item);
      if (normalized !== item) changed = true;
      out.push(normalized);
    } else {
      changed = true;
    }
  }
  return changed ? out : (value as Provider[]);
}

const normalizeConnections = (value: unknown): OfficialAgentConnection[] => (
  asArray<unknown>(value)
    .map(normalizeConnection)
    .filter((row): row is OfficialAgentConnection => row !== null)
);

function startupFailed(connection: OfficialAgentConnection) {
  return connection.operation?.status === "error" && connection.operation.failure_stage === "startup";
}

function configuredProgramUnavailable(connection: OfficialAgentConnection) {
  return connection.state === "not_installed" && !connection.runtime.available && Boolean(connection.binary_path.trim());
}

function connectionFailure(connection: OfficialAgentConnection) {
  if (connection.operation?.status === "error") {
    return connection.operation.message || connection.error || (startupFailed(connection) ? "" : connection.auth.message);
  }
  return connection.error || (connection.auth.status === "error" ? connection.auth.message : "");
}

function summarizeVerifyResult(connection: OfficialAgentConnection, tr: Translate): VerifyFeedback {
  if (startupFailed(connection)) return { tone: "error", text: connectionFailure(connection) || tr("启动失败") };
  if (configuredProgramUnavailable(connection)) return { tone: "error", text: connectionFailure(connection) || tr("指定程序不可用") };
  const ready = connection.enabled && connection.can_run
    && (!connection.state || connection.state === "ready")
    && connection.auth.status !== "signed_out" && connection.auth.status !== "error";
  if (ready) {
    const count = connection.models.length;
    return {
      tone: "ok",
      text: count > 0 ? tr("连接验证通过（{count} 个可用模型）", { count }) : tr("连接验证通过"),
    };
  }
  if (connection.state === "not_installed" || connection.runtime.available === false) {
    return { tone: "warn", text: tr("未检测到本机 CLI 程序，请先安装或指定路径") };
  }
  if (connection.state === "signed_out" || connection.auth.status === "signed_out") {
    return { tone: "warn", text: tr("已检测到本机 CLI，但尚未登录，请先完成登录") };
  }
  const reason = connectionFailure(connection);
  if (reason) {
    return { tone: "error", text: tr("验证失败：{reason}", { reason }) };
  }
  return { tone: "warn", text: tr("已完成检测") };
}

function hasInlineAuthFailure(connection: OfficialAgentConnection) {
  if (connection.auth.status !== "error" || connection.operation?.status === "pending") return false;
  const reason = connectionFailure(connection);
  return Boolean(reason) && (!connection.auth.message || connection.auth.message === reason);
}

function notifyVerification(connection: OfficialAgentConnection, summary: VerifyFeedback, expanded: boolean) {
  const id = errorToastId(connection.id);
  // Startup failures have a permanent alert even on collapsed cards. Expanded
  // cards also show the next sign-in step beside the verifying control.
  if (startupFailed(connection) || configuredProgramUnavailable(connection)
    || (expanded && summary.tone === "error" && hasInlineAuthFailure(connection))
    || (expanded && summary.tone === "warn" && !connectionFailure(connection))) {
    dismissToast(id);
  } else if (summary.tone === "error") {
    pushToast(summary.text, "error", undefined, undefined, { id });
  } else {
    dismissToast(id);
    pushToast(summary.text, summary.tone === "ok" ? "success" : "warning");
  }
}

export function OfficialAgentsSettings({ active, currentConnectionId }: { active: boolean; currentConnectionId?: string }) {
  const { t: tr } = useI18n();
  const [connections, setConnections] = useState<OfficialAgentConnection[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [envDrafts, setEnvDrafts] = useState<Record<string, string>>({});
  const [editor, setEditor] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [registryOpen, setRegistryOpen] = useState(false);
  const detailsId = useId();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [verifyingIds, setVerifyingIds] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<Record<string, VerifyFeedback>>({});
  const activeRef = useRef(active);
  const activationSeqRef = useRef(0);
  const readOperation = useRef<AbortController>();
  const writeOperation = useRef<{ id: symbol; controller: AbortController }>();
  const readVersion = useRef(0);
  const pendingVerifications = useRef<Map<string, { baselineOpId?: string; seenPending: boolean }>>(new Map());
  const openedAuthUrlsRef = useRef<Set<string>>(new Set());
  const pendingLoginOpsRef = useRef<Set<string>>(new Set());
  const openedLoginOpsRef = useRef<Set<string>>(new Set());
  const handledLoginResultsRef = useRef<Set<string>>(new Set());

  const request = async <T,>(path: string, options: RequestInit = {}): Promise<T> => {
    const response = await fetchWithTimeout(new URL(`/api/official-agents${path}`, apiBase()), {
      ...options, headers: authHeaders({ "content-type": "application/json" }), cache: "no-store",
    });
    if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    return response.json() as Promise<T>;
  };

  const refresh = useCallback(async () => {
    if (!activeRef.current || writeOperation.current) return;
    readOperation.current?.abort();
    const controller = readOperation.current = new AbortController(), version = ++readVersion.current;
    setLoading(true);
    try {
      const result = await request<{ connections?: OfficialAgentConnection[]; providers?: Provider[] } | null>("", { signal: controller.signal });
      if (!controller.signal.aborted && version === readVersion.current) {
        setConnections(normalizeConnections(result?.connections));
        setProviders(normalizeProviders(result?.providers));
        setError("");
        setLoadFailed(false);
        notifyOfficialAgentsChanged();
      }
    } catch (reason) {
      if (!controller.signal.aborted && version === readVersion.current) {
        setError(messageOf(reason));
        setLoadFailed(true);
      }
    } finally {
      if (!controller.signal.aborted && version === readVersion.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    activeRef.current = active;
    activationSeqRef.current += 1;
    setBusy(null);
    writeOperation.current = undefined;
    pendingVerifications.current.clear();
    setVerifyingIds({});
    if (active) {
      if (consumeOpenAcpDirectoryRequest()) setRegistryOpen(true);
      void refresh();
    } else {
      // Models stays mounted for unsaved edits. A local request error belongs
      // to this visit only. Server diagnostics remain on each connection.
      setFeedback({});
      setError("");
      setLoadFailed(false);
    }
    return () => {
      activeRef.current = false;
      activationSeqRef.current += 1;
      ++readVersion.current;
      readOperation.current?.abort();
      writeOperation.current?.controller.abort();
      writeOperation.current = undefined;
      pendingVerifications.current.clear();
    };
  }, [active, refresh]);

  useEffect(() => {
    const onOpenDirectory = () => {
      if (activeRef.current && consumeOpenAcpDirectoryRequest()) {
        setRegistryOpen(true);
      }
    };
    window.addEventListener(openAcpDirectoryEvent, onOpenDirectory);
    return () => window.removeEventListener(openAcpDirectoryEvent, onOpenDirectory);
  }, []);

  const safeConnections = useMemo(() => normalizeConnections(connections), [connections]);
  const safeProviders = useMemo(() => normalizeProviders(providers), [providers]);
  const pending = safeConnections.some(connection => connection.operation?.status === "pending");
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  useEffect(() => {
    if (!active || !pending) return;
    const timer = window.setInterval(() => {
      if (!readOperation.current || readOperation.current.signal.aborted || !loadingRef.current) void refresh();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [active, pending, refresh]);

  const clearConnectionVerification = useCallback((connectionId: string) => {
    pendingVerifications.current.delete(connectionId);
    setVerifyingIds(prev => {
      if (!(connectionId in prev)) return prev;
      const next = { ...prev };
      delete next[connectionId];
      return next;
    });
  }, []);

  const clearConnectionLoginTracking = useCallback((connectionId: string) => {
    const prefix = `${connectionId}:`;
    for (const key of Array.from(pendingLoginOpsRef.current)) {
      if (key.startsWith(prefix)) pendingLoginOpsRef.current.delete(key);
    }
    for (const key of Array.from(openedLoginOpsRef.current)) {
      if (key.startsWith(prefix)) openedLoginOpsRef.current.delete(key);
    }
  }, []);

  useEffect(() => {
    if (pendingVerifications.current.size > 0) {
      for (const [connId, tracker] of Array.from(pendingVerifications.current.entries())) {
        const conn = safeConnections.find(row => row.id === connId);
        if (!conn || !conn.enabled || conn.state === "disabled") {
          dismissToast(errorToastId(connId));
          clearConnectionVerification(connId);
          continue;
        }
        const op = conn.operation;
        if (!op) {
          if (tracker.seenPending) clearConnectionVerification(connId);
          continue;
        }
        if (op.type !== "refresh") {
          clearConnectionVerification(connId);
          continue;
        }
        if (op.status === "pending") {
          if (op.id !== tracker.baselineOpId) tracker.seenPending = true;
          continue;
        }
        if (op.id !== tracker.baselineOpId || tracker.seenPending) {
          clearConnectionVerification(connId);
          if (op.status === "cancelled") continue;
          const summary = summarizeVerifyResult(conn, tr);
          setFeedback(prev => ({ ...prev, [connId]: summary }));
          notifyVerification(conn, summary, Boolean(expanded[connId]));
        }
      }
    }
    setFeedback(prev => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const connId of keys) {
        const conn = safeConnections.find(row => row.id === connId);
        const failedRequest = prev[connId].failedRequest;
        if (!conn || !conn.enabled || conn.state === "disabled"
          || (failedRequest && failedRequest.baselineOpId !== conn.operation?.id)) {
          delete next[connId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [clearConnectionVerification, expanded, safeConnections, tr]);

  const openLoginUrl = useCallback(async (connectionId: string, operationId: string, url: string) => {
    const authKey = JSON.stringify([connectionId, operationId, url]);
    if (openedAuthUrlsRef.current.has(authKey)) return true;
    openedAuthUrlsRef.current.add(authKey);
    pendingLoginOpsRef.current.add(`${connectionId}:${operationId}`);
    const opened = await openAuthWebLink(url);
    if (opened) openedLoginOpsRef.current.add(`${connectionId}:${operationId}`);
    return opened;
  }, []);

  useEffect(() => {
    if (!active) return;
    for (const conn of safeConnections) {
      if (!conn.enabled || conn.state === "disabled") {
        clearConnectionLoginTracking(conn.id);
        continue;
      }
      const op = conn.operation;
      if (!op || op.type !== "login") continue;
      const opKey = `${conn.id}:${op.id}`;
      if (op.status === "pending") {
        pendingLoginOpsRef.current.add(opKey);
        if (op.authorization_url && !op.requires_consent) {
          void openLoginUrl(conn.id, op.id, op.authorization_url);
        }
        continue;
      }
      if (op.status === "cancelled") {
        pendingLoginOpsRef.current.delete(opKey);
        openedLoginOpsRef.current.delete(opKey);
        continue;
      }
      if ((op.status === "completed" || op.status === "error")
        && pendingLoginOpsRef.current.has(opKey)
        && !handledLoginResultsRef.current.has(opKey)) {
        handledLoginResultsRef.current.add(opKey);
        pendingLoginOpsRef.current.delete(opKey);
        if (openedLoginOpsRef.current.has(opKey)) {
          openedLoginOpsRef.current.delete(opKey);
          void focusDesktopWindow();
        }
        if (op.status === "completed") {
          dismissToast(errorToastId(conn.id));
          pushToast(`${maskEmailForPrivacy(conn.name)} ${tr("已登录")}`, "success", 3500);
        } else if (startupFailed(conn) || configuredProgramUnavailable(conn)
          || (expanded[conn.id] && hasInlineAuthFailure(conn))) {
          dismissToast(errorToastId(conn.id));
        } else if (op.message) {
          pushToast(op.message, "error", 5000, undefined, { id: errorToastId(conn.id) });
        }
      }
    }
  }, [active, clearConnectionLoginTracking, expanded, safeConnections, openLoginUrl, tr]);

  const settleVerificationIfTerminal = useCallback((conn: OfficialAgentConnection) => {
    if (!pendingVerifications.current.has(conn.id)) return;
    if (!conn.enabled || conn.state === "disabled") {
      clearConnectionVerification(conn.id);
      return;
    }
    const op = conn.operation;
    if (op && op.type !== "refresh") {
      clearConnectionVerification(conn.id);
      return;
    }
    if (op?.status === "pending") {
      const tracker = pendingVerifications.current.get(conn.id);
      if (tracker) tracker.seenPending = true;
      return;
    }
    clearConnectionVerification(conn.id);
    if (op?.status === "cancelled") return;
    const summary = summarizeVerifyResult(conn, tr);
    setFeedback(prev => ({ ...prev, [conn.id]: summary }));
    notifyVerification(conn, summary, Boolean(expanded[conn.id]));
  }, [clearConnectionVerification, expanded, tr]);

  const operate = async (key: string, run: (signal: AbortSignal, current: () => boolean) => Promise<void>): Promise<boolean> => {
    if (!activeRef.current || writeOperation.current) return false;
    readOperation.current?.abort(); ++readVersion.current; setLoading(false);
    const operation = writeOperation.current = { id: Symbol(), controller: new AbortController() };
    const current = () => activeRef.current && writeOperation.current === operation && !operation.controller.signal.aborted;
    setBusy(key); setError("");
    if (safeProviders.length > 0) setLoadFailed(false);
    try { await run(operation.controller.signal, current); }
    catch (reason) {
      if (current()) {
        const message = messageOf(reason);
        const verification = pendingVerifications.current.get(key);
        if (verification) {
          // The request failed before the server returned a new operation.
          // Keep one retryable alert on its account, even when collapsed.
          clearConnectionVerification(key);
          dismissToast(errorToastId(key));
          const text = tr("验证失败：{reason}", { reason: message });
          setFeedback(prev => ({
            ...prev, [key]: { tone: "error", text, failedRequest: { baselineOpId: verification.baselineOpId } },
          }));
        } else setError(message);
      }
    } finally {
      if (current()) { writeOperation.current = undefined; setBusy(null); }
    }
    return true;
  };

  const saveConnection = (id: string, path: string, body?: unknown, method = "POST", clearDraft = false) =>
    operate(id, async (signal, current) => {
      if (id !== "add" && !path.endsWith("/refresh")) {
        setFeedback(prev => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
      const result = await request<{ connection?: OfficialAgentConnection } | null>(path, {
        method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const nextConnection = normalizeConnection(result?.connection);
      if (current() && nextConnection) {
        setConnections(rows => {
          const list = normalizeConnections(rows);
          return list.some(row => row.id === nextConnection.id)
            ? list.map(row => row.id === nextConnection.id ? nextConnection : row) : [...list, nextConnection];
        });
        if (id === "add") setExpanded(rows => ({ ...rows, [nextConnection.id]: true }));
        if (clearDraft) { setEditor(value => value === id ? null : value); setDrafts(rows => { const next = { ...rows }; delete next[id]; return next; }); }
        if (!nextConnection.enabled || nextConnection.state === "disabled") {
          dismissToast(errorToastId(nextConnection.id));
          clearConnectionVerification(nextConnection.id);
          clearConnectionLoginTracking(nextConnection.id);
        }
        if (path.endsWith("/refresh")) {
          settleVerificationIfTerminal(nextConnection);
        }
        notifyOfficialAgentsChanged();
      }
    });

  const verifyConnection = (connection: OfficialAgentConnection) => {
    if (!activeRef.current || writeOperation.current || !connection.enabled) return;
    setFeedback(prev => { const next = { ...prev }; delete next[connection.id]; return next; });
    setVerifyingIds(prev => ({ ...prev, [connection.id]: true }));
    pendingVerifications.current.set(connection.id, { baselineOpId: connection.operation?.id, seenPending: false });
    void saveConnection(connection.id, `/${encodeURIComponent(connection.id)}/refresh`).then(started => {
      if (!started) {
        pendingVerifications.current.delete(connection.id);
        setVerifyingIds(prev => {
          if (!(connection.id in prev)) return prev;
          const next = { ...prev };
          delete next[connection.id];
          return next;
        });
      }
    });
  };

  const handleRegistryInstalled = (installed: OfficialAgentConnection) => {
    const nextInstalled = normalizeConnection(installed);
    if (!nextInstalled) return;
    setConnections(rows => {
      const list = normalizeConnections(rows);
      return list.some(row => row.id === nextInstalled.id)
        ? list.map(row => (row.id === nextInstalled.id ? nextInstalled : row))
        : [...list, nextInstalled];
    });
    setExpanded(rows => ({ ...rows, [nextInstalled.id]: true }));
    notifyOfficialAgentsChanged();
    verifyConnection(nextInstalled);
  };

  const remove = (connection: OfficialAgentConnection) => operate(connection.id, async (signal, current) => {
    const confirmed = await showConfirm({
      title: tr("移除官方智能体账号？"),
      message: tr("移除“{name}”的连接配置并停止其运行会话？已有对话记录和本机登录资料会保留。", { name: maskEmailForPrivacy(connection.name) }),
      confirmLabel: tr("移除"),
      danger: true,
    });
    if (!current() || !confirmed) return;
    const result = await request<{ removed: boolean }>(`/${encodeURIComponent(connection.id)}`, { method: "DELETE", signal });
    if (current() && result.removed) {
      const prefix = `${connection.id}:`;
      dismissToast(errorToastId(connection.id));
      clearConnectionVerification(connection.id);
      clearConnectionLoginTracking(connection.id);
      setConnections(rows => rows.filter(row => row.id !== connection.id));
      setEditor(value => value === connection.id ? null : value);
      setExpanded(rows => { const next = { ...rows }; delete next[connection.id]; return next; });
      setDrafts(rows => { const next = { ...rows }; delete next[connection.id]; return next; });
      setFeedback(rows => { const next = { ...rows }; delete next[connection.id]; return next; });
      setCodes(rows => {
        let changed = false;
        const next = { ...rows };
        for (const key of Object.keys(next)) {
          if (key.startsWith(prefix)) { delete next[key]; changed = true; }
        }
        return changed ? next : rows;
      });
      setEnvDrafts(rows => {
        let changed = false;
        const next = { ...rows };
        for (const key of Object.keys(next)) {
          if (key.startsWith(prefix)) { delete next[key]; changed = true; }
        }
        return changed ? next : rows;
      });
      notifyOfficialAgentsChanged();
    }
  });

  const uninstallRuntime = (connection: OfficialAgentConnection) => operate(connection.id, async (signal, current) => {
    const sizeText = formatManagedSize(connection.runtime.managed_size_bytes);
    const displayName = maskEmailForPrivacy(connection.name);
    const confirmed = await showConfirm({
      title: tr("卸载托管运行时？"),
      message: sizeText
        ? tr("将删除 MiniCode 独立安装的“{name}”程序文件（释放 {size}），不会影响系统自有 CLI 或已有对话记录。", { name: displayName, size: sizeText })
        : tr("将删除 MiniCode 独立安装的“{name}”程序文件，不会影响系统自有 CLI 或已有对话记录。", { name: displayName }),
      confirmLabel: tr("卸载运行时"),
      danger: true,
    });
    if (!current() || !confirmed) return;
    setFeedback(prev => { const next = { ...prev }; delete next[connection.id]; return next; });
    const result = await request<{ connection?: OfficialAgentConnection } | null>(
      `/${encodeURIComponent(connection.id)}/uninstall`,
      { method: "POST", signal },
    );
    const nextConnection = normalizeConnection(result?.connection);
    if (current() && nextConnection) {
      setConnections(rows => normalizeConnections(rows).map(row => row.id === nextConnection.id ? nextConnection : row));
      notifyOfficialAgentsChanged();
      pushToast(tr("已卸载 {name} 托管运行时", { name: displayName }), "success");
    }
  });

  const saveEditorDraft = async (connection: OfficialAgentConnection, draft: Draft) => {
    if (!activeRef.current || writeOperation.current) return;
    const nextName = draft.name.trim();
    if (!nextName) return;
    const nextBinaryPath = draft.binary_path;
    const prevBinaryPath = connection.binary_path || "";
    const nextArgs = connection.provider === "acp"
      ? draft.arguments.split(/\r?\n/).filter(value => value.length > 0)
      : undefined;
    const prevArgs = asArray<string>(connection.arguments);
    const binaryChanged = nextBinaryPath.trim() !== prevBinaryPath.trim();
    const argsChanged = nextArgs !== undefined && (
      nextArgs.length !== prevArgs.length || nextArgs.some((val, idx) => val !== prevArgs[idx])
    );
    const sensitiveChanged = binaryChanged || argsChanged;
    if (sensitiveChanged) {
      const seq = activationSeqRef.current;
      const confirmed = await showConfirm({
        title: tr("确认修改可执行程序配置？"),
        message: tr("修改“{name}”的可执行文件路径或启动参数将更改智能体在本机运行的程序。请确认路径与参数来源可信。", { name: maskEmailForPrivacy(nextName) }),
        confirmLabel: tr("确认保存"),
        danger: true,
      });
      if (!confirmed || !activeRef.current || seq !== activationSeqRef.current) return;
    }
    const endpoint = `/${encodeURIComponent(connection.id)}`;
    const payload: Record<string, unknown> = { name: draft.name };
    if (sensitiveChanged) {
      payload.binary_path = nextBinaryPath;
      if (nextArgs !== undefined) payload.arguments = nextArgs;
      payload.confirm_sensitive_change = true;
    }
    await saveConnection(connection.id, endpoint, payload, "PUT", true);
  };

  const saveEnvSecrets = async (connection: OfficialAgentConnection, envNames: string[]) => {
    const env: Record<string, string> = {};
    for (const envName of envNames) {
      const value = (envDrafts[`${connection.id}:${envName}`] ?? "").trim();
      if (value) env[envName] = value;
    }
    if (Object.keys(env).length === 0) {
      if (asArray<string>(connection.auth.configured_env_vars).length > 0) {
        verifyConnection(connection);
      }
      return;
    }
    const previousOpId = connection.operation?.id;
    await operate(connection.id, async (signal, current) => {
      setFeedback(prev => { const next = { ...prev }; delete next[connection.id]; return next; });
      const saved = await request<{ connection?: OfficialAgentConnection } | null>(
        `/${encodeURIComponent(connection.id)}/env`,
        { method: "POST", signal, body: JSON.stringify({ env }) },
      );
      const nextConnection = normalizeConnection(saved?.connection);
      if (!current() || !nextConnection) return;
      setConnections(rows => normalizeConnections(rows).map(row => row.id === nextConnection.id ? nextConnection : row));
      setEnvDrafts(prev => {
        const next = { ...prev };
        for (const envName of envNames) delete next[`${connection.id}:${envName}`];
        return next;
      });
      setVerifyingIds(prev => ({ ...prev, [connection.id]: true }));
      pendingVerifications.current.set(connection.id, {
        baselineOpId: previousOpId,
        seenPending: nextConnection.operation?.status === "pending",
      });
      if (nextConnection.operation?.status === "pending") {
        pushToast(tr("环境变量凭据已保存，正在验证…"), "info");
      } else {
        settleVerificationIfTerminal(nextConnection);
      }
      notifyOfficialAgentsChanged();
    });
  };

  const link = async (url: string) => {
    try { await openPreferredWebLink(url); }
    catch (reason) { if (activeRef.current) setError(messageOf(reason)); }
  };

  const openAuthLink = async (url: string) => {
    try { await openAuthWebLink(url); }
    catch (reason) { if (activeRef.current) setError(messageOf(reason)); }
  };

  const copyText = (text: string, messageKey: "已复制授权链接" | "已复制登录命令" | "已复制环境变量") => {
    void navigator.clipboard?.writeText(text).then(() => {
      pushToast(tr(messageKey), "success");
    }).catch(() => {});
  };

  const runTerminalLogin = (command: string) => {
    const store = useAppStore.getState();
    const canUseEmbeddedTerminal = isDesktop() && Boolean(store.workingDirectory?.trim()) && Boolean(store.conversationId?.trim());
    if (canUseEmbeddedTerminal) {
      requestTerminalLoginCommand(command);
      visitNavigationRoot("home");
      store.openTerminal();
      return;
    }
    void navigator.clipboard?.writeText(command).catch(() => {});
    pushToast(tr("已复制登录命令，请先打开项目目录再试或在系统终端运行"), "info");
  };

  const renderTerminalActions = (command: string) => (
    <div className="official-agent-actions">
      <button type="button" className="settings-action-button" onClick={() => runTerminalLogin(command)}>
        <Terminal size={12} aria-hidden="true" />
        <span>{tr("在内置终端登录")}</span>
      </button>
      <button type="button" className="settings-action-button" onClick={() => copyText(command, "已复制登录命令")}>
        <Copy size={12} aria-hidden="true" />
        <span>{tr("复制命令")}</span>
      </button>
    </div>
  );

  const consent = (connection: OfficialAgentConnection, action: "accept" | "decline") => {
    const operation = connection.operation;
    if (!operation?.requires_consent || !operation.interaction_id) return;
    const opKey = `${connection.id}:${operation.id}`;
    if (action === "decline") {
      if (operation.authorization_url) {
        openedAuthUrlsRef.current.add(JSON.stringify([connection.id, operation.id, operation.authorization_url]));
      }
      pendingLoginOpsRef.current.delete(opKey);
    }
    return operate(connection.id, async (signal, current) => {
      if (action === "accept") {
        if (!operation.authorization_url) return;
        pendingLoginOpsRef.current.add(opKey);
        openedAuthUrlsRef.current.add(JSON.stringify([connection.id, operation.id, operation.authorization_url]));
        const opened = await openAuthWebLink(operation.authorization_url);
        if (opened) openedLoginOpsRef.current.add(opKey);
        if (!current()) return;
      }
      const result = await request<{ connection?: OfficialAgentConnection } | null>(
        `/${encodeURIComponent(connection.id)}/login/${encodeURIComponent(operation.id)}/respond`,
        { method: "POST", signal, body: JSON.stringify({ interaction_id: operation.interaction_id, action }) },
      );
      const nextConnection = normalizeConnection(result?.connection);
      if (current() && nextConnection) {
        setConnections(rows => normalizeConnections(rows).map(row => row.id === connection.id ? nextConnection : row));
        notifyOfficialAgentsChanged();
      }
    });
  };

  const providerMap = useMemo(() => new Map(safeProviders.map(provider => [provider.id, provider])), [safeProviders]);
  const optionDescriptions = useMemo(
    () => Object.fromEntries(
      safeProviders
        .filter((p): p is Provider & { channel_label: string } => typeof p.channel_label === "string" && p.channel_label.trim().length > 0)
        .map(p => [p.id, tr(p.channel_label as TranslationKey)]),
    ),
    [safeProviders, tr],
  );
  const renderOptionIcon = useCallback((value: string) => {
    if (!value) return null;
    const provider = providerMap.get(value);
    return <OfficialAccountIcon provider={value} name={provider?.name || value} size={15} />;
  }, [providerMap]);

  return <div className="official-agents-settings">
    <div className="settings-section-heading settings-section-heading-row">
      <p className="settings-section-description">{tr("连接官方智能体账号，使用其已登录身份和可用模型。")}</p>
      <div className="official-agents-toolbar">
        <button
          type="button"
          className="settings-action-button"
          aria-expanded={registryOpen}
          onClick={() => setRegistryOpen(value => !value)}
        >
          {tr("ACP 目录")}
        </button>
        <SelectMenu
          ariaLabel={tr("添加官方智能体账号")}
          value=""
          className="settings-select"
          align="end"
          menuWidth={300}
          renderOptionIcon={renderOptionIcon}
          optionDescriptions={optionDescriptions}
          loading={busy === "add" || (loading && safeProviders.length === 0)}
          disabled={Boolean(busy) || safeProviders.length === 0}
          onValueChange={value => { if (value) void saveConnection("add", "", { provider: value }); }}
        >
          <option value="" disabled>{tr("添加账号")}</option>
          {safeProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
        </SelectMenu>
      </div>
    </div>
    <OfficialAgentRegistry
      active={active && registryOpen}
      installedConnections={safeConnections}
      onInstalled={handleRegistryInstalled}
    />
    {error && (
      <div className="official-agents-error-row">
        <p className="official-agents-error" role="alert">{error}</p>
        {loadFailed && (
          <button
            type="button"
            className="settings-action-button"
            disabled={loading || Boolean(busy)}
            onClick={() => void refresh()}
          >
            <RefreshCw size={12} className={loading ? "official-agent-spin" : undefined} aria-hidden="true" />
            <span>{tr("重试")}</span>
          </button>
        )}
      </div>
    )}
    {loading && safeConnections.length === 0 && !error && (
      <div className="settings-card official-agents-empty"><p className="settings-page-note" role="status">{tr("正在读取官方智能体账号…")}</p></div>
    )}
    {!loading && safeConnections.length === 0 && !error && (
      <div className="settings-card official-agents-empty"><p className="settings-page-note">{tr("尚未添加官方智能体账号。")}</p></div>
    )}
    {safeConnections.length > 0 && <div className="official-agents-list">{safeConnections.map(connection => {
      const endpoint = `/${encodeURIComponent(connection.id)}`, operation = connection.operation;
      const provider = providerMap.get(connection.provider), providerName = provider?.name ?? connection.provider;
      const installationUrl = connection.runtime.installation_url || provider?.installation_url;
      const loginCommand = connection.auth.login_command || provider?.login_command;
      const modelSummary = connection.models.length > 0 ? tr("{count} 个模型", { count: connection.models.length }) : "";
      const operationPending = operation?.status === "pending", locked = Boolean(busy) || operationPending;
      const actionsDisabled = locked || !connection.enabled;
      const isInstalling = operationPending && operation?.type === "install";
      const isVerifying = Boolean(verifyingIds[connection.id] || (operationPending && operation?.type === "refresh"));
      const authenticated = connection.auth.status === "signed_in";
      const state = connection.state ?? (!connection.enabled ? "disabled" : operationPending ? "checking"
        : startupFailed(connection) ? "error"
        : !connection.runtime.available ? "unverified" : authenticated ? "ready"
        : connection.auth.status === "signed_out" ? "signed_out" : connection.auth.status === "error" ? "error" : "unverified");
      const status = tr(
        isInstalling ? "正在安装运行时…"
          : state === "disabled" ? "已停用"
          : state === "checking" ? "正在验证"
          : state === "not_installed" ? (configuredProgramUnavailable(connection) ? "指定程序不可用" : "未安装")
          : state === "ready" ? (authenticated ? "已登录" : "已就绪")
          : state === "signed_out" ? "未登录"
          : state === "error" ? (startupFailed(connection) ? "启动失败" : connection.auth.status === "error" ? "登录验证失败" : "连接失败")
          : "尚未验证",
      );
      const draft = drafts[connection.id] ?? { name: connection.name, binary_path: connection.binary_path || "", arguments: (connection.arguments ?? []).join("\n") };
      const operationKey = operation ? `${connection.id}:${operation.id}` : "";
      const isExpanded = expanded[connection.id] === true;
      const panelId = `${detailsId}-${encodeURIComponent(connection.id)}`;
      const connectionFeedback = feedback[connection.id];
      const connectionError = connectionFeedback?.failedRequest ? connectionFeedback.text : connectionFailure(connection);
      const requiresActionMessage = operation?.status === "requires_action" ? (operation.message || connection.auth.message || "") : "";
      const rawAccountIdentity = connection.auth.label && connection.auth.label !== connection.name ? connection.auth.label : "";
      const planLabel = connection.quota?.plan || connection.auth.plan;
      const managedSizeLabel = formatManagedSize(connection.runtime.managed_size_bytes);

      return <section key={connection.id} className="settings-group official-agent-card" aria-label={connection.name}>
        <div className="official-agent-summary">
          <button type="button" className="official-agent-disclosure" aria-label={connection.name} title={maskEmailForPrivacy(connection.name) !== connection.name ? undefined : connection.name} aria-expanded={isExpanded} aria-controls={panelId} disabled={busy === connection.id}
            onClick={() => {
              if (!isExpanded && hasInlineAuthFailure(connection)) dismissToast(errorToastId(connection.id));
              setExpanded(rows => ({ ...rows, [connection.id]: !isExpanded }));
            }}>
            <OfficialAccountIcon provider={connection.provider} agentId={connection.registry_agent_id} name={connection.name} size={16} />
            <span className="official-agent-summary-main">
              <MaskedEmail className="official-agent-name" value={connection.name} />
              {rawAccountIdentity && <MaskedEmail className="official-agent-identity" value={rawAccountIdentity} />}
              {planLabel && <span className="official-agent-plan-tag">{planLabel}</span>}
            </span>
            <span className="official-agent-summary-meta">
              {currentConnectionId === connection.id && <span className="official-agent-status is-current">{tr("当前对话")}</span>}
              <span className="official-agent-status" data-state={state}>{status}</span>
              {modelSummary && <span className="official-agent-selected-model">{modelSummary}</span>}
            </span>
            <ChevronDown className="official-agent-chevron" size={16} aria-hidden="true" />
          </button>
          <button type="button" role="switch" className="settings-toggle" aria-label={tr("启用 {name}", { name: connection.name })} aria-checked={connection.enabled} data-active={connection.enabled} disabled={locked}
            onClick={() => void saveConnection(connection.id, endpoint, { enabled: !connection.enabled }, "PUT")}><span /></button>
          <button type="button" className="settings-icon-button official-agent-delete" aria-label={tr("移除 {name}", { name: connection.name })} title={tr("移除官方智能体账号")}
            disabled={Boolean(busy)} onClick={() => void remove(connection)}><Trash2 size={14} /></button>
        </div>
        {authenticated && connection.quota && connection.quota.windows.length > 0 && (
          <div className="official-agent-card-quota">
            <OfficialQuotaMeter quota={connection.quota} variant="settings" />
          </div>
        )}
        <div id={panelId} className="official-agent-details" hidden={!isExpanded}>
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">
                {providerName}
                {connection.runtime.version ? ` · ${connection.runtime.version}` : ""}
                {typeof provider?.channel_label === "string" && provider.channel_label.trim().length > 0 ? ` · ${tr(provider.channel_label as TranslationKey)}` : ""}
              </div>
              {connection.auth.label ? <div className="settings-row-description"><MaskedEmail value={connection.auth.label} /></div>
                : connection.auth.message && !startupFailed(connection) && !configuredProgramUnavailable(connection) && connection.auth.message !== connectionError
                  && connection.auth.message !== requiresActionMessage && <div className="settings-row-description">{connection.auth.message}</div>}
            </div>
            <div className="official-agent-actions">
              {state === "not_installed" && provider?.can_install_managed && (
                <button type="button" className="settings-action-button" disabled={actionsDisabled}
                  onClick={() => void saveConnection(connection.id, `${endpoint}/install`)}>
                  <Download size={13} aria-hidden="true" />
                  <span>{tr("一键安装运行时")}</span>
                </button>
              )}
              {state === "not_installed" && installationUrl && (
                <button type="button" className="settings-action-button" onClick={() => void link(installationUrl!)}>
                  {tr("安装指南")}
                </button>
              )}
              {connection.runtime.available && provider?.login_mode !== "terminal" && provider?.login_mode !== "native" && (
                <>
                  <button type="button" className="settings-action-button" disabled={actionsDisabled}
                    onClick={() => void saveConnection(connection.id, `${endpoint}/${authenticated ? "logout" : "login"}`)}>
                    {tr(authenticated ? "退出登录" : "登录")}
                  </button>
                  {!authenticated && connection.auth.status === "error" && Boolean(connection.auth.label) && (
                    <button type="button" className="settings-action-button" disabled={actionsDisabled}
                      onClick={() => void saveConnection(connection.id, `${endpoint}/logout`)}>
                      {tr("退出登录")}
                    </button>
                  )}
                </>
              )}
              {connection.runtime.available && authenticated && provider?.login_mode === "native" && connection.auth.supports_logout && (
                <button type="button" className="settings-action-button" disabled={actionsDisabled}
                  onClick={() => void saveConnection(connection.id, `${endpoint}/logout`)}>
                  {tr("退出登录")}
                </button>
              )}
              <button type="button" className="settings-action-button" disabled={actionsDisabled} onClick={() => verifyConnection(connection)}>
                {isVerifying && <RefreshCw size={12} className="official-agent-spin" aria-hidden="true" />}
                <span>{tr(isVerifying ? "正在验证…" : "验证连接")}</span>
              </button>
              {connection.runtime.managed_installed && (
                <button
                  type="button"
                  className="settings-action-button official-agent-action-danger"
                  disabled={locked}
                  onClick={() => void uninstallRuntime(connection)}
                >
                  <Trash2 size={12} aria-hidden="true" />
                  <span>{managedSizeLabel ? tr("卸载运行时（{size}）", { size: managedSizeLabel }) : tr("卸载运行时")}</span>
                </button>
              )}
              <button type="button" className="settings-action-button" disabled={locked} onClick={() => setEditor(editor === connection.id ? null : connection.id)}>
                {tr("编辑")}
              </button>
            </div>
          </div>
          {!operationPending && connectionFeedback && !connectionError && connection.enabled && state !== "disabled" && (
            <p className="official-agent-feedback" data-tone={connectionFeedback.tone} role="status">{connectionFeedback.text}</p>
          )}
          {connection.runtime.available && !authenticated && state !== "ready" && (provider?.login_mode === "terminal" || (provider?.login_mode === "native" && !connection.auth.methods?.length)) && loginCommand && (
            <div className="official-agent-operation">
              <p>{tr("在终端运行以下命令，然后验证连接。")}</p>
              <code>{loginCommand}</code>
              {renderTerminalActions(loginCommand)}
            </div>
          )}
          {connection.runtime.available && !authenticated && connection.auth.methods?.map(method => {
            const envNames = asArray<string>(method.env_var_names);
            const configuredSet = new Set(asArray<string>(connection.auth.configured_env_vars));
            return (
              <div key={method.id} className="official-agent-operation">
                <div className="settings-row-title">{method.name}</div>{method.description && <p>{method.description}</p>}
                {method.type === "agent" && <button type="button" className="settings-action-button" disabled={actionsDisabled}
                  onClick={() => void saveConnection(connection.id, `${endpoint}/login`, { method_id: method.id })}>{tr("登录")}</button>}
                {method.type === "terminal" && (
                  <>
                    <p>{tr("在终端运行以下命令，然后验证连接。")}</p>
                    <code>{method.command}</code>
                    {method.command && renderTerminalActions(method.command)}
                  </>
                )}
                {method.type === "env_var" && (
                  <>
                    <p>{tr("配置以下环境变量，然后验证连接。")}</p>
                    <code>{envNames.join(", ")}</code>
                    {envNames.length > 0 && (
                      <div className="official-agent-env-form">
                        {envNames.map(envName => {
                          const draftKey = `${connection.id}:${envName}`;
                          const configured = configuredSet.has(envName);
                          return (
                            <label key={envName} className="official-agent-env-field">
                              {(envNames.length > 1 || configured) && (
                                <span className="official-agent-env-label">
                                  {envNames.length > 1 && <span>{envName}</span>}
                                  {configured && <span className="official-agent-env-saved">{tr("已配置（输入新值覆盖）")}</span>}
                                </span>
                              )}
                              <input
                                type="password"
                                autoComplete="off"
                                spellCheck={false}
                                className="settings-input"
                                aria-label={envName}
                                disabled={actionsDisabled}
                                placeholder={configured ? tr("已配置（输入新值覆盖）") : envName}
                                value={envDrafts[draftKey] ?? ""}
                                onChange={e => setEnvDrafts(prev => ({ ...prev, [draftKey]: e.target.value }))}
                                onKeyDown={e => {
                                  if (isImeComposing(e)) {
                                    if (e.key === "Escape") e.stopPropagation();
                                    return;
                                  }
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    if (actionsDisabled) return;
                                    void saveEnvSecrets(connection, envNames);
                                  }
                                }}
                              />
                            </label>
                          );
                        })}
                      </div>
                    )}
                    <div className="official-agent-actions">
                      {envNames.length > 0 && (
                        <button
                          type="button"
                          className="settings-action-button"
                          disabled={actionsDisabled}
                          onClick={() => void saveEnvSecrets(connection, envNames)}
                        >
                          <LockKeyhole size={12} aria-hidden="true" />
                          <span>{tr("保存并验证")}</span>
                        </button>
                      )}
                      {envNames.length > 0 && (
                        <button type="button" className="settings-action-button" onClick={() => copyText(envNames.join(" "), "已复制环境变量")}>
                          <Copy size={12} aria-hidden="true" />
                          <span>{tr("复制变量名")}</span>
                        </button>
                      )}
                      {method.link && (
                        <button type="button" className="settings-action-button" onClick={() => void link(method.link!)}>
                          {tr("配置说明")}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })}
          {editor === connection.id && <form className="official-agent-editor" onSubmit={event => {
            event.preventDefault();
            void saveEditorDraft(connection, draft);
          }}>
            <label><span>{tr("名称")}</span><input className="settings-input" aria-label={tr("账号名称")} value={draft.name} disabled={locked} onChange={event => setDrafts(previous => ({ ...previous, [connection.id]: { ...draft, name: event.target.value } }))} /></label>
            <label><span>{tr("可执行文件路径")}</span><input className="settings-input" aria-label={tr("可执行文件路径")} placeholder={connection.runtime.path || providerName} value={draft.binary_path} disabled={locked} onChange={event => setDrafts(previous => ({ ...previous, [connection.id]: { ...draft, binary_path: event.target.value } }))} /></label>
            {connection.provider === "acp" && <label><span>{tr("启动参数（每行一个）")}</span><textarea className="settings-input" aria-label={tr("启动参数（每行一个）")} rows={3} value={draft.arguments} disabled={locked} onChange={event => setDrafts(previous => ({ ...previous, [connection.id]: { ...draft, arguments: event.target.value } }))} /></label>}
            <div className="official-agent-actions">
              <button type="submit" className="settings-action-button" disabled={locked || !draft.name.trim()}>{tr("保存")}</button>
              <button type="button" className="settings-action-button" disabled={locked} onClick={() => { setEditor(null); setDrafts(previous => { const next = { ...previous }; delete next[connection.id]; return next; }); }}>{tr("取消")}</button>
            </div>
          </form>}
        </div>
        {operationPending && <div className="official-agent-operation" role="status">
          <p>{operation.message || tr(operation.type === "install" ? "正在安装运行时…" : operation.type === "login" ? "正在等待官方账号登录…" : "正在验证连接…")}</p>
          {operation.requires_consent ? <div className="official-agent-actions">
            <button type="button" className="settings-action-button" disabled={Boolean(busy) || !operation.authorization_url || !operation.interaction_id} onClick={() => void consent(connection, "accept")}>{tr("打开并继续")}</button>
            <button type="button" className="settings-action-button" disabled={Boolean(busy) || !operation.interaction_id} onClick={() => void consent(connection, "decline")}>{tr("拒绝")}</button>
          </div> : operation.authorization_url && <div className="official-agent-actions">
            <button type="button" className="settings-action-button" onClick={() => void openAuthLink(operation.authorization_url!)}>{tr("打开登录页面")}</button>
            <button type="button" className="settings-action-button" onClick={() => copyText(operation.authorization_url!, "已复制授权链接")}>
              <Copy size={12} aria-hidden="true" />
              <span>{tr("复制授权链接")}</span>
            </button>
          </div>}
          {operation.user_code && <p>{tr("设备代码")} <code>{operation.user_code}</code></p>}
          {operation.requires_code && <form className="official-agent-code" onSubmit={event => {
            event.preventDefault();
            if (codes[operationKey]?.trim()) void saveConnection(connection.id, `${endpoint}/login/${encodeURIComponent(operation.id)}/submit`, { code: codes[operationKey].trim() });
          }}>
            <input className="settings-input" aria-label={tr("授权代码")} autoComplete="off" value={codes[operationKey] ?? ""} disabled={Boolean(busy)} onChange={event => setCodes(previous => ({ ...previous, [operationKey]: event.target.value }))} />
            <button type="submit" className="settings-action-button" disabled={Boolean(busy) || !codes[operationKey]?.trim()}>{tr("提交")}</button>
          </form>}
          {operation.type === "login" && <button type="button" className="settings-action-button" disabled={Boolean(busy)} onClick={() => void saveConnection(connection.id, `${endpoint}/login/${encodeURIComponent(operation.id)}/cancel`)}>{tr("取消登录")}</button>}
        </div>}
        {!operationPending && !connectionError && requiresActionMessage && (
          <div className="official-agent-operation official-agent-requires-action" role="status">
            <p>{requiresActionMessage}</p>
          </div>
        )}
        {!operationPending && connectionError && (
          <div className="official-agent-error-row">
            <p className="official-agents-error" role="alert">{connectionError}</p>
            {!isExpanded && (
              <button
                type="button"
                className="settings-action-button"
                disabled={actionsDisabled}
                onClick={() => verifyConnection(connection)}
              >
                {isVerifying && <RefreshCw size={12} className="official-agent-spin" aria-hidden="true" />}
                <span>{tr(isVerifying ? "正在验证…" : "验证连接")}</span>
              </button>
            )}
          </div>
        )}
      </section>;
    })}</div>}
  </div>;
}
