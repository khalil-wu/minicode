import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  LoaderCircle,
  LockKeyhole,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  X,
  XCircle,
} from "../lib/icons";
import { useI18n } from "../i18n";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { useAppStore } from "../stores";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { openModelsAccounts } from "../lib/settings-navigation";
import { desktop, isDesktop } from "../desktop/runtime";
import { currentSettingsHost } from "../protocol/settings-host";
import { sendClientCommand } from "../protocol/ws-outbox";
import { RemoteHostMismatchCard, type LLMSettingsPayload, type ProviderHistoryEntry } from "./settingsShared";
import "./GatewaysSettingsTab.css";

export type GatewayProviderKind =
  | "bedrock_runtime"
  | "bedrock_mantle"
  | "gcp_vertex"
  | "custom_gateway";

export type GatewayConnectionStatus =
  | "untested"
  | "checking"
  | "connected"
  | "failed"
  | "pending_restart";

export interface BedrockProfileOption {
  name: string;
  region: string | null;
}

export interface BedrockEnvCredentialOption {
  type: string;
  region: string | null;
}

export interface NormalizedBedrockDiscovery {
  profiles: BedrockProfileOption[];
  environmentCredentials: BedrockEnvCredentialOption[];
  hasEnvCredentials: boolean;
  defaultRegion: string;
}

export interface GcpDiscoveryPayload {
  gcloudAvailable?: boolean;
  adcAvailable?: boolean;
  projectId?: string | null;
  location?: string | null;
  credentialsPath?: string | null;
  credentialFileValid?: boolean | null;
  diagnostic?: string | null;
  message?: string | null;
}

export function normalizeGcpDiscovery(raw: unknown): GcpDiscoveryPayload {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const gcloudAvailable =
    typeof obj.gcloud_available === "boolean"
      ? obj.gcloud_available
      : typeof obj.gcloudAvailable === "boolean"
        ? obj.gcloudAvailable
        : undefined;
  const adcAvailable =
    typeof obj.adc_configured === "boolean"
      ? obj.adc_configured
      : typeof obj.adcAvailable === "boolean"
        ? obj.adcAvailable
        : undefined;
  const projectId =
    typeof obj.env_project === "string" && obj.env_project.trim()
      ? obj.env_project.trim()
      : typeof obj.projectId === "string" && obj.projectId.trim()
        ? obj.projectId.trim()
        : null;
  const location =
    typeof obj.env_location === "string" && obj.env_location.trim()
      ? obj.env_location.trim()
      : typeof obj.location === "string" && obj.location.trim()
        ? obj.location.trim()
        : null;
  const credentialsPath =
    typeof obj.credential_file_path === "string" && obj.credential_file_path.trim()
      ? obj.credential_file_path.trim()
      : typeof obj.credentialsPath === "string" && obj.credentialsPath.trim()
        ? obj.credentialsPath.trim()
        : null;
  const credentialFileValid =
    typeof obj.credential_file_valid === "boolean"
      ? obj.credential_file_valid
      : typeof obj.credentialFileValid === "boolean"
        ? obj.credentialFileValid
        : null;
  const rawDiag =
    typeof obj.diagnostic_code === "string" && obj.diagnostic_code.trim()
      ? obj.diagnostic_code.trim()
      : typeof obj.diagnostic === "string" && obj.diagnostic.trim()
        ? obj.diagnostic.trim()
        : null;
  const diagnostic =
    rawDiag === "ok"
      ? null
      : rawDiag === "missing_gcloud_and_adc"
        ? "gcloud CLI not found and ADC not configured; install Google Cloud SDK or select a Service Account JSON credential file."
        : rawDiag === "credential_file_invalid"
          ? "Configured Google Cloud credential JSON file is missing or invalid."
          : rawDiag;
  const message = typeof obj.message === "string" && obj.message.trim() ? obj.message.trim() : null;
  return {
    gcloudAvailable,
    adcAvailable,
    projectId,
    location,
    credentialsPath,
    credentialFileValid,
    diagnostic,
    message,
  };
}

export interface ConfigLayerSourcePayload {
  type?: string;
  display?: string;
  file?: string | null;
  domain?: string | null;
  key?: string | null;
  name?: string | null;
}

export interface ConfigLayersPayload {
  layers?: Array<{
    source?: ConfigLayerSourcePayload | string;
    version?: string;
    disabled_reason?: string | null;
    managed?: boolean;
    read_only?: boolean;
    keys?: string[];
  }>;
  origins?: Record<string, { source?: ConfigLayerSourcePayload | string }>;
  requirements?: {
    configured?: boolean;
    fields?: Record<string, { value?: unknown; source?: ConfigLayerSourcePayload | null }>;
  };
  managed?: boolean;
}

export interface ManagedLockEvaluation {
  locked: boolean;
  reasonEn: string;
  reasonZh: string;
}

export interface GatewayRowItem {
  id: string;
  provider: string;
  profileId: string;
  kind: GatewayProviderKind;
  name: string;
  subtitle: string;
  baseUrl: string;
  model: string;
  wireApi: string;
  active: boolean;
  entry: ProviderHistoryEntry;
}

const GCP_MODELS = ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"] as const;
const GCP_ASCII_ID_RE = /^[A-Za-z0-9-]+$/;

const MANAGED_SOURCE_TYPES = new Set([
  "enterprise_managed",
  "legacy_managed_config_mdm",
  "legacy_managed_config_toml",
  "legacy_managed_config_file",
  "managed_preferences",
  "mdm",
  "policy",
  "managed",
]);

const PROVIDER_POLICY_KEY_RE = /^(?:llm(?:\.|$)|model_provider(?:s)?(?:\.|$)|allowed_login_methods|gateways(?:\.|$)|openai_base_url|chatgpt_base_url)/i;

function extractSourceType(source: ConfigLayerSourcePayload | string | null | undefined): string {
  if (!source) return "";
  if (typeof source === "string") return source.trim().toLowerCase();
  return String(source.type || "").trim().toLowerCase();
}

function extractSourceDisplay(source: ConfigLayerSourcePayload | string | null | undefined): string {
  if (!source) return "";
  if (typeof source === "string") return source;
  return String(source.display || source.name || source.type || "");
}

export function normalizeBedrockDiscovery(raw: unknown): NormalizedBedrockDiscovery {
  const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawProfiles = Array.isArray(record.profiles) ? record.profiles : [];
  const profiles: BedrockProfileOption[] = [];
  const seenProfiles = new Set<string>();
  for (const item of rawProfiles) {
    let name = "";
    let region: string | null = null;
    if (typeof item === "string") {
      name = item.trim();
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      name = typeof obj.name === "string" ? obj.name.trim() : "";
      region = typeof obj.region === "string" && obj.region.trim() ? obj.region.trim() : null;
    }
    if (!name || seenProfiles.has(name)) continue;
    seenProfiles.add(name);
    profiles.push({ name, region });
  }

  const rawEnv = Array.isArray(record.environmentCredentials) ? record.environmentCredentials : [];
  const environmentCredentials: BedrockEnvCredentialOption[] = [];
  for (const item of rawEnv) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type.trim() : "";
    if (!type) continue;
    const region = typeof obj.region === "string" && obj.region.trim() ? obj.region.trim() : null;
    environmentCredentials.push({ type, region });
  }

  const legacyEnv = Boolean(record.has_env_credentials || record.has_access_keys || record.has_bedrock_api_key);
  const legacyRegion = typeof record.default_region === "string" ? record.default_region.trim() : "";
  const defaultRegion =
    profiles.find((p) => p.region)?.region
    || environmentCredentials.find((e) => e.region)?.region
    || legacyRegion
    || "";

  return {
    profiles,
    environmentCredentials,
    hasEnvCredentials: environmentCredentials.length > 0 || legacyEnv,
    defaultRegion,
  };
}

export function evaluateManagedProviderLock(layersPayload: ConfigLayersPayload | null | undefined): ManagedLockEvaluation {
  if (!layersPayload || typeof layersPayload !== "object") {
    return { locked: false, reasonEn: "", reasonZh: "" };
  }

  const activeManagedLayer = (layersPayload.layers ?? []).find((layer) => {
    if (!layer || layer.disabled_reason) return false;
    const sourceType = extractSourceType(layer.source);
    return MANAGED_SOURCE_TYPES.has(sourceType) || Boolean(layer.managed) || Boolean(layer.read_only);
  });

  const managedOriginEntry = Object.entries(layersPayload.origins ?? {}).find(([key, origin]) => {
    if (!PROVIDER_POLICY_KEY_RE.test(key)) return false;
    const sourceType = extractSourceType(origin?.source);
    return MANAGED_SOURCE_TYPES.has(sourceType);
  });

  const reqFields =
    layersPayload.requirements && layersPayload.requirements.configured !== false && layersPayload.requirements.fields
      ? layersPayload.requirements.fields
      : undefined;

  let lockedRequirementKey = "";
  if (reqFields && typeof reqFields === "object") {
    for (const [fieldKey, fieldEntry] of Object.entries(reqFields)) {
      if (fieldKey === "allowed_login_methods") {
        const val = fieldEntry?.value;
        if (Array.isArray(val)) {
          const allowsApi = val.some((item) => String(item).toLowerCase() === "api");
          if (!allowsApi) {
            lockedRequirementKey = fieldKey;
            break;
          }
        } else if (val !== undefined && val !== null) {
          lockedRequirementKey = fieldKey;
          break;
        }
      } else if (PROVIDER_POLICY_KEY_RE.test(fieldKey)) {
        lockedRequirementKey = fieldKey;
        break;
      }
    }
  }

  if (managedOriginEntry) {
    const [key, origin] = managedOriginEntry;
    const sourceLabel = extractSourceDisplay(origin?.source) || "organization policy";
    return {
      locked: true,
      reasonEn: `Model providers and gateways are locked by ${sourceLabel} (${key}). Read-only mode.`,
      reasonZh: `模型提供商与网关已被托管策略「${sourceLabel}」锁定（${key}），当前为只读模式。`,
    };
  }

  if (lockedRequirementKey) {
    return {
      locked: true,
      reasonEn: `Model providers and gateways are restricted by organization requirement "${lockedRequirementKey}" (read-only).`,
      reasonZh: `模型提供商与网关受组织策略要求「${lockedRequirementKey}」限制，当前为只读模式。`,
    };
  }

  if (activeManagedLayer || layersPayload.managed) {
    const sourceLabel = extractSourceDisplay(activeManagedLayer?.source) || "enterprise managed policy";
    return {
      locked: true,
      reasonEn: `Model providers and gateways are managed by ${sourceLabel} (read-only).`,
      reasonZh: `模型提供商与网关由托管策略「${sourceLabel}」管控，当前为只读模式。`,
    };
  }

  return { locked: false, reasonEn: "", reasonZh: "" };
}

export function buildVertexBaseUrl(projectId: string, location: string): string {
  const cleanProject = projectId.trim();
  const cleanLocation = (location.trim() || "global").trim();
  if (!cleanProject || !GCP_ASCII_ID_RE.test(cleanProject)) {
    throw new Error("Google Cloud Project ID must be non-empty and contain only ASCII letters, digits, and hyphens.");
  }
  if (!cleanLocation || !GCP_ASCII_ID_RE.test(cleanLocation)) {
    throw new Error("Google Cloud Location must contain only ASCII letters, digits, and hyphens.");
  }
  return `https://aiplatform.googleapis.com/v1/projects/${cleanProject}/locations/${cleanLocation}/publishers/openai/v1`;
}

export function classifyGcpDiagnostic(message: string): "gcloud_missing" | "credential_file_invalid" | "token_failed" {
  if (/gcloud|command not found|enoent|not recognized/i.test(message)) return "gcloud_missing";
  if (/json|credential|service_account|private_key|file/i.test(message)) return "credential_file_invalid";
  return "token_failed";
}

function inferGatewayKind(entry: ProviderHistoryEntry): GatewayProviderKind {
  const url = (entry.base_url || "").toLowerCase();
  if (entry.aws?.endpoint === "runtime" || url.includes("bedrock-runtime")) return "bedrock_runtime";
  if (entry.aws?.endpoint === "mantle" || entry.aws || url.includes("bedrock-mantle")) return "bedrock_mantle";
  if (entry.provider === "gcp" || url.includes("aiplatform.googleapis.com")) return "gcp_vertex";
  return "custom_gateway";
}

export function buildGatewaySettingsBody(
  row: GatewayRowItem,
  options: {
    mode: "refresh" | "activate";
    confirmSensitiveChange: boolean;
  },
): Record<string, unknown> {
  const normalizedProvider = (row.provider || "custom").trim().toLowerCase();
  const baseHeaders = row.entry.headers ? { ...row.entry.headers } : {};
  const base: Record<string, unknown> = {
    provider: normalizedProvider,
    profile_id: row.profileId,
    confirm_sensitive_change: options.confirmSensitiveChange,
    ...(options.mode === "activate" ? { profile_mode: "activate" } : {}),
  };

  if (normalizedProvider === "openai") {
    base.openai = {
      profile_id: row.profileId,
      display_name: row.name,
      base_url: row.baseUrl,
      model: row.model,
      wire_api: row.wireApi || "responses",
      ...(options.mode === "refresh" ? { api_key: row.entry.api_key || "" } : {}),
      headers: baseHeaders,
    };
    return base;
  }

  if (normalizedProvider === "anthropic") {
    base.anthropic = {
      profile_id: row.profileId,
      display_name: row.name,
      base_url: row.baseUrl,
      model: row.model,
      ...(options.mode === "refresh" ? { api_key: row.entry.api_key || "" } : {}),
      headers: baseHeaders,
    };
    return base;
  }

  if (normalizedProvider === "ollama" || normalizedProvider === "lmstudio") {
    base[normalizedProvider] = {
      display_name: row.name,
      base_url: row.baseUrl,
      model: row.model,
      wire_api: row.wireApi || "responses",
      ...(options.mode === "refresh" ? { api_key: row.entry.api_key || "" } : {}),
      headers: baseHeaders,
    };
    return base;
  }

  if (normalizedProvider === "gcp") {
    const match = row.baseUrl.match(/\/projects\/([^/]+)\/locations\/([^/]+)\//);
    base.gcp = {
      display_name: row.name,
      base_url: row.baseUrl,
      model: row.model || GCP_MODELS[0],
      ...(match ? { project_id: match[1], location: match[2] } : {}),
    };
    return base;
  }

  base.provider = "custom";
  base.custom = {
    profile_id: row.profileId,
    display_name: row.name,
    base_url: row.baseUrl,
    model: row.model,
    wire_api: row.wireApi || "responses",
    ...(options.mode === "refresh" ? { api_key: row.entry.api_key || "" } : {}),
    headers: baseHeaders,
    aws: row.entry.aws ?? null,
  };
  return base;
}

function hasRunningConversations(): boolean {
  const state = useAppStore.getState();
  if (state.isStreaming) return true;
  return Object.values(state.conversationStreaming || {}).some(Boolean);
}

export function GatewaysSettingsTab({ active = true }: { active?: boolean }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const isRemoteHost = Boolean(selectedHost && selectedHost.kind !== "local");
  const isStreaming = useAppStore((state) => state.isStreaming);
  const conversationStreaming = useAppStore((state) => state.conversationStreaming);
  const anyChatRunning = isStreaming || Object.values(conversationStreaming || {}).some(Boolean);

  const [payload, setPayload] = useState<LLMSettingsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [managedReadOnly, setManagedReadOnly] = useState(false);
  const [managedReason, setManagedReason] = useState("");
  const [restartRequired, setRestartRequired] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, { state: GatewayConnectionStatus; detail?: string }>>({});
  const [bedrockDiscovery, setBedrockDiscovery] = useState<NormalizedBedrockDiscovery | null>(null);
  const [gcpDiscovery, setGcpDiscovery] = useState<GcpDiscoveryPayload | null>(null);

  const writeLocked = managedReadOnly || hostMismatch;

  // Add / Edit / View wizard modal state
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardReadOnly, setWizardReadOnly] = useState(false);
  const [wizardKind, setWizardKind] = useState<GatewayProviderKind>("bedrock_runtime");
  const [wizardBusy, setWizardBusy] = useState(false);
  const [wizardError, setWizardError] = useState("");

  // Bedrock fields
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [awsAuthMode, setAwsAuthMode] = useState<"profile" | "environment" | "amazonBedrock" | "amazonBedrockAccessKeys">("profile");
  const [awsProfile, setAwsProfile] = useState("default");
  const [awsProfileFilter, setAwsProfileFilter] = useState("");
  const [awsApiKey, setAwsApiKey] = useState("");
  const [awsAccessKeyId, setAwsAccessKeyId] = useState("");
  const [awsSecretAccessKey, setAwsSecretAccessKey] = useState("");
  const [awsSessionToken, setAwsSessionToken] = useState("");

  // Google Cloud Vertex AI fields
  const [gcpName, setGcpName] = useState("Google Cloud Vertex AI");
  const [gcpProjectId, setGcpProjectId] = useState("");
  const [gcpLocation, setGcpLocation] = useState("global");
  const [gcpAuthMode, setGcpAuthMode] = useState<"adc" | "credential_file">("adc");
  const [gcpCredentialFile, setGcpCredentialFile] = useState("");
  const [gcpModel, setGcpModel] = useState<string>(GCP_MODELS[0]);

  // Custom Gateway fields
  const [customName, setCustomName] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customAuthMode, setCustomAuthMode] = useState<"api_key" | "none">("api_key");
  const [customApiKey, setCustomApiKey] = useState("");
  const [customModel, setCustomModel] = useState("gpt-5");
  const [customWireApi, setCustomWireApi] = useState<"responses" | "chat" | "anthropic">("responses");

  // Delete active provider replacement modal state
  const [deleteTarget, setDeleteTarget] = useState<GatewayRowItem | null>(null);
  const [replacementId, setReplacementId] = useState("");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      const [settingsRes, layersRes, bedrockRes, gcpRes] = await Promise.all([
        fetchWithTimeout(new URL("/api/llm/settings", apiBase()), { headers: authHeaders(), cache: "no-store", signal }),
        fetchWithTimeout(new URL("/api/settings/config-layers", apiBase()), { headers: authHeaders(), cache: "no-store", signal }).catch(() => null),
        fetchWithTimeout(new URL("/api/llm/bedrock/discover", apiBase()), { headers: authHeaders(), cache: "no-store", signal }).catch(() => null),
        fetchWithTimeout(new URL("/api/llm/gcp/discover", apiBase()), { headers: authHeaders(), cache: "no-store", signal }).catch(() => null),
      ]);
      if (!settingsRes.ok) {
        throw new Error(errorMessageFromResponseText(await settingsRes.text(), settingsRes.statusText));
      }
      const nextPayload = (await settingsRes.json()) as LLMSettingsPayload;
      if (!signal?.aborted) setPayload(nextPayload);

      if (layersRes && layersRes.ok) {
        const layers = (await layersRes.json()) as ConfigLayersPayload;
        const lock = evaluateManagedProviderLock(layers);
        if (!signal?.aborted) {
          setManagedReadOnly(lock.locked);
          setManagedReason(lock.locked ? (isEn ? lock.reasonEn : lock.reasonZh) : "");
        }
      }

      if (bedrockRes && bedrockRes.ok) {
        const discovered = normalizeBedrockDiscovery(await bedrockRes.json());
        if (!signal?.aborted) {
          setBedrockDiscovery(discovered);
          const preferredRegion = discovered.profiles[0]?.region || discovered.defaultRegion;
          if (preferredRegion) {
            setAwsRegion((current) => (current && current !== "us-east-1" ? current : preferredRegion));
          }
          if (discovered.profiles.length > 0) {
            const first = discovered.profiles[0];
            setAwsProfile((current) => (current && current !== "default" ? current : first.name));
          }
        }
      }

      if (gcpRes && gcpRes.ok) {
        const discoveredGcp = normalizeGcpDiscovery(await gcpRes.json());
        if (!signal?.aborted) {
          setGcpDiscovery(discoveredGcp);
          if (discoveredGcp.projectId) {
            setGcpProjectId((current) => current || discoveredGcp.projectId || "");
          }
          if (discoveredGcp.location) {
            setGcpLocation((current) => (current && current !== "global" ? current : discoveredGcp.location || "global"));
          }
          if (discoveredGcp.credentialsPath) {
            setGcpCredentialFile((current) => current || discoveredGcp.credentialsPath || "");
          }
        }
      }
    } catch (reason) {
      if (!signal?.aborted) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [isEn]);

  useEffect(() => {
    if (!active || hostMismatch) return;
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [active, hostMismatch, loadAll]);

  const rows = useMemo<GatewayRowItem[]>(() => {
    if (!payload) return [];
    const items: GatewayRowItem[] = [];
    const rawEntries: Array<{ key: string; entry: ProviderHistoryEntry }> = [];
    const seen = new Set<string>();
    const activeProviderId = payload.active_provider_id || payload.active_custom_provider_id || "";
    const collectEntry = (key: string, entry: ProviderHistoryEntry) => {
      if (seen.has(key)) return;
      seen.add(key);
      rawEntries.push({ key, entry });
    };

    if (payload.provider_profiles) {
      for (const [profileKey, section] of Object.entries(payload.provider_profiles)) {
        collectEntry(profileKey, { ...section, profile_id: section.profile_id || profileKey });
      }
    }
    for (const entry of payload.provider_history ?? []) {
      const key = entry.profile_id || entry.provider_id || `${entry.provider || "custom"}:${entry.base_url || ""}:${entry.model || ""}`;
      collectEntry(key, entry);
    }
    const gcpSection = (payload as LLMSettingsPayload & { gcp?: Record<string, unknown> }).gcp;
    if (gcpSection && typeof gcpSection === "object" && (gcpSection.base_url || gcpSection.project_id)) {
      collectEntry("gcp", {
        provider: "gcp",
        profile_id: "gcp",
        provider_id: "gcp",
        display_name: typeof gcpSection.display_name === "string" && gcpSection.display_name.trim()
          ? gcpSection.display_name.trim()
          : "Google Cloud Vertex AI",
        base_url: typeof gcpSection.base_url === "string" ? gcpSection.base_url : "",
        model: typeof gcpSection.model === "string" ? gcpSection.model : GCP_MODELS[0],
        wire_api: "responses",
      });
    }
    if (rawEntries.length === 0 && payload.custom?.base_url) {
      collectEntry(payload.custom.profile_id || "custom-default", { ...payload.custom, provider: "custom" });
    }

    const hasExactActiveMatch = Boolean(
      activeProviderId
      && rawEntries.some(({ key, entry }) => {
        const pid = entry.profile_id || entry.provider_id || key;
        return pid === activeProviderId || entry.provider_id === activeProviderId;
      }),
    );
    let fallbackActiveAssigned = false;

    for (const { key, entry } of rawEntries) {
      const kind = inferGatewayKind(entry);
      const kindLabel =
        kind === "bedrock_runtime" ? "Amazon Bedrock Runtime"
          : kind === "bedrock_mantle" ? "Amazon Bedrock Mantle"
            : kind === "gcp_vertex" ? "Google Cloud Vertex AI"
              : (entry.display_name || entry.name || entry.provider || "Custom Gateway");
      const profileId = entry.profile_id || entry.provider_id || key;
      let isActive = Boolean(
        activeProviderId && (profileId === activeProviderId || entry.provider_id === activeProviderId),
      );
      if (!isActive && !hasExactActiveMatch && !fallbackActiveAssigned) {
        const matchesCustomFallback = Boolean(
          entry.provider === payload.provider
          && entry.base_url
          && entry.base_url === payload.custom?.base_url
          && (!payload.custom?.model || !entry.model || entry.model === payload.custom.model)
          && (!payload.custom?.wire_api || !entry.wire_api || entry.wire_api === payload.custom.wire_api),
        );
        const matchesNamedProvider = Boolean(
          entry.provider === payload.provider
          && (entry.provider === "openai" || entry.provider === "anthropic" || entry.provider === "gcp")
          && (!activeProviderId || activeProviderId === payload.provider),
        );
        if (matchesCustomFallback || matchesNamedProvider) {
          isActive = true;
          fallbackActiveAssigned = true;
        }
      }
      items.push({
        id: profileId,
        provider: entry.provider || "custom",
        profileId,
        kind,
        name: entry.display_name || entry.name || kindLabel,
        subtitle:
          kind === "bedrock_runtime"
            ? `${isEn ? "Cross-region" : "跨区推理"} · ${entry.aws?.region || "us-east-1"}`
            : kind === "bedrock_mantle"
              ? `${isEn ? "Single-region" : "单区推理"} · ${entry.aws?.region || "us-east-1"}`
              : kind === "gcp_vertex"
                ? entry.base_url || "Vertex AI"
                : entry.base_url || entry.wire_api || "OpenAI-compatible",
        baseUrl: entry.base_url || "",
        model: entry.model || "",
        wireApi: entry.wire_api || "responses",
        active: isActive,
        entry,
      });
    }
    return items;
  }, [payload, isEn]);

  const setRowStatus = (id: string, state: GatewayConnectionStatus, detail?: string) => {
    setStatuses((current) => ({ ...current, [id]: { state, detail } }));
  };

  const testGatewayRow = async (row: GatewayRowItem) => {
    setRowStatus(row.id, "checking");
    try {
      const response = await fetchWithTimeout(new URL("/api/llm/models/refresh", apiBase()), {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(
          buildGatewaySettingsBody(row, { mode: "refresh", confirmSensitiveChange: false }),
        ),
      });
      if (!response.ok) {
        const message = errorMessageFromResponseText(await response.text(), response.statusText);
        throw new Error(message);
      }
      const data = (await response.json()) as {
        source?: string;
        failure_kind?: string;
        error?: string;
        message?: string;
        source_message?: string;
        models?: string[];
      };
      const isLiveVerified = data?.source === "live" && !data?.failure_kind;
      if (!isLiveVerified) {
        const detail =
          data?.error
          || data?.source_message
          || data?.message
          || (data?.failure_kind
            ? (isEn ? `Connection check failed (${data.failure_kind}).` : `连接探测失败（${data.failure_kind}）。`)
            : (isEn ? "Provider did not return a live /models verification." : "提供商未返回实时模型列表验证结果。"));
        throw new Error(detail);
      }
      const count = Array.isArray(data.models) ? data.models.length : 0;
      setRowStatus(
        row.id,
        "connected",
        count > 0
          ? (isEn ? `${count} live models verified` : `已实时验证 ${count} 个可用模型`)
          : (data.source_message || data.message || (isEn ? "Live endpoint verified" : "实时连接测试通过")),
      );
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      if (row.kind === "gcp_vertex") {
        const diag = classifyGcpDiagnostic(msg);
        const hint =
          diag === "gcloud_missing"
            ? (isEn ? "gcloud CLI not installed or not in PATH." : "未检测到 gcloud CLI，请安装并执行 gcloud auth application-default login。")
            : diag === "credential_file_invalid"
              ? (isEn ? "Google Cloud credential JSON file is invalid or unreadable." : "Google Cloud 凭证 JSON 文件格式无效或无法读取。")
              : msg;
        setRowStatus(row.id, "failed", hint);
      } else {
        setRowStatus(row.id, "failed", msg);
      }
    }
  };

  const activateGatewayRow = async (row: GatewayRowItem) => {
    if (writeLocked) return;
    if (hasRunningConversations()) {
      setError(isEn ? "Finish running chats before changing sign-in or active provider." : "请先完成当前运行中的聊天，再切换模型提供商或登录方式。");
      return;
    }
    setError("");
    try {
      const response = await fetchWithTimeout(new URL("/api/llm/settings", apiBase()), {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(
          buildGatewaySettingsBody(row, { mode: "activate", confirmSensitiveChange: true }),
        ),
      });
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const next = (await response.json()) as LLMSettingsPayload;
      setPayload(next);
      setRestartRequired(true);
      setRowStatus(row.id, "pending_restart", isEn ? "Restart required to apply to running workers" : "配置已保存，重启后对所有工作进程生效");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const openAddWizard = (kind: GatewayProviderKind) => {
    if (writeLocked) return;
    if (hasRunningConversations()) {
      setError(isEn ? "Finish running chats before changing sign-in or adding a provider." : "请先完成当前运行中的聊天，再新增或切换模型提供商。");
      return;
    }
    // Reset all draft fields cleanly so viewing an existing row never leaks stale config into Add wizard.
    const defaultAwsProfile = bedrockDiscovery?.profiles[0]?.name || "default";
    const defaultAwsRegion = bedrockDiscovery?.profiles[0]?.region || bedrockDiscovery?.defaultRegion || "us-east-1";
    setAwsAuthMode("profile");
    setAwsRegion(defaultAwsRegion);
    setAwsProfile(defaultAwsProfile);
    setAwsProfileFilter("");
    setAwsApiKey("");
    setAwsAccessKeyId("");
    setAwsSecretAccessKey("");
    setAwsSessionToken("");
    setGcpName("");
    setGcpProjectId(gcpDiscovery?.projectId || "");
    setGcpLocation(gcpDiscovery?.location || "global");
    setGcpAuthMode("adc");
    setGcpCredentialFile(gcpDiscovery?.credentialsPath || "");
    setGcpModel(GCP_MODELS[0]);
    setCustomName("");
    setCustomBaseUrl("");
    setCustomAuthMode("api_key");
    setCustomApiKey("");
    setCustomModel("gpt-5");
    setCustomWireApi("responses");

    setWizardReadOnly(false);
    setWizardKind(kind);
    setWizardError("");
    setWizardOpen(true);
  };

  const openViewRow = (row: GatewayRowItem) => {
    setWizardReadOnly(true);
    setWizardKind(row.kind);
    setWizardError("");
    if (row.kind === "bedrock_runtime" || row.kind === "bedrock_mantle") {
      setAwsRegion(row.entry.aws?.region || "us-east-1");
      setAwsProfile(row.entry.aws?.profile || "default");
    } else if (row.kind === "gcp_vertex") {
      setGcpName(row.name);
      const match = row.baseUrl.match(/\/projects\/([^/]+)\/locations\/([^/]+)\//);
      setGcpProjectId(match?.[1] || "");
      setGcpLocation(match?.[2] || "global");
      setGcpModel(row.model || GCP_MODELS[0]);
    } else {
      setCustomName(row.name);
      setCustomBaseUrl(row.baseUrl);
      setCustomModel(row.model);
      setCustomWireApi((row.wireApi as "responses" | "chat" | "anthropic") || "responses");
      setCustomAuthMode(row.entry.auth_header === false && !row.entry.api_key ? "none" : "api_key");
    }
    setWizardOpen(true);
  };

  const submitWizard = async () => {
    if (wizardReadOnly || writeLocked || wizardBusy) return;
    if (hasRunningConversations()) {
      setWizardError(isEn ? "Finish running chats before changing sign-in." : "请先完成当前运行中的聊天，再变更提供商配置。");
      return;
    }
    setWizardBusy(true);
    setWizardError("");
    try {
      if (wizardKind === "bedrock_runtime" || wizardKind === "bedrock_mantle") {
        const endpoint = wizardKind === "bedrock_runtime" ? "runtime" : "mantle";
        const response = await fetchWithTimeout(new URL("/api/llm/bedrock/setup", apiBase()), {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            type: awsAuthMode,
            region: awsRegion.trim(),
            profile: awsAuthMode === "profile" ? awsProfile.trim() : null,
            endpoint,
            apiKey: awsAuthMode === "amazonBedrock" ? awsApiKey.trim() : "",
            accessKeyId: awsAuthMode === "amazonBedrockAccessKeys" ? awsAccessKeyId.trim() : "",
            secretAccessKey: awsAuthMode === "amazonBedrockAccessKeys" ? awsSecretAccessKey.trim() : "",
            sessionToken: awsAuthMode === "amazonBedrockAccessKeys" && awsSessionToken.trim() ? awsSessionToken.trim() : null,
            confirm_sensitive_change: true,
          }),
        });
        if (!response.ok) {
          throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
        }
        const next = (await response.json()) as LLMSettingsPayload;
        setPayload(next);
        setRestartRequired(true);
        setWizardOpen(false);
        return;
      }

      if (wizardKind === "gcp_vertex") {
        const baseUrl = buildVertexBaseUrl(gcpProjectId, gcpLocation);
        if (gcpAuthMode === "credential_file") {
          const credPath = gcpCredentialFile.trim();
          if (!credPath || !/\.json$/i.test(credPath)) {
            throw new Error(
              isEn
                ? "Google Cloud credential file must be a valid .json service account file path."
                : "Google Cloud 凭证文件必须为有效的 .json 服务账号文件路径。",
            );
          }
        }
        const response = await fetchWithTimeout(new URL("/api/llm/settings", apiBase()), {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            provider: "gcp",
            confirm_sensitive_change: true,
            gcp: {
              display_name: gcpName.trim() || `Google Cloud (${gcpProjectId.trim()})`,
              project_id: gcpProjectId.trim(),
              location: gcpLocation.trim() || "global",
              base_url: baseUrl,
              model: gcpModel || GCP_MODELS[0],
              auth_mode: gcpAuthMode,
              ...(gcpAuthMode === "credential_file" ? { credentials_path: gcpCredentialFile.trim() } : {}),
            },
          }),
        });
        if (!response.ok) {
          const serverErr = errorMessageFromResponseText(await response.text(), response.statusText);
          if (response.status === 400 || response.status === 422) {
            throw new Error(
              isEn
                ? `${serverErr} — If this backend build does not yet accept PUT /api/llm/settings with provider="gcp", configure llm.gcp (project_id="${gcpProjectId.trim()}", location="${gcpLocation.trim() || "global"}") in settings.json.`
                : `${serverErr} — 若当前后端版本暂未开放 PUT /api/llm/settings 的 gcp 写段，请在 settings.json 中直接配置 llm.gcp（project_id="${gcpProjectId.trim()}", location="${gcpLocation.trim() || "global"}"）。`,
            );
          }
          throw new Error(serverErr);
        }
        const next = (await response.json()) as LLMSettingsPayload;
        setPayload(next);
        setRestartRequired(true);
        setWizardOpen(false);
        return;
      }

      // Custom Gateway
      const baseUrl = customBaseUrl.trim();
      if (!/^https?:\/\//i.test(baseUrl)) {
        throw new Error(isEn ? "Gateway Base URL must start with http:// or https://." : "网关 Base URL 必须以 http:// 或 https:// 开头。");
      }
      const useAuth = customAuthMode === "api_key";
      const response = await fetchWithTimeout(new URL("/api/llm/settings", apiBase()), {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          provider: "custom",
          profile_mode: "create",
          custom: {
            display_name: customName.trim() || baseUrl,
            base_url: baseUrl,
            wire_api: customWireApi,
            model: customModel.trim() || "gpt-5",
            auth_header: useAuth,
            api_key: useAuth ? customApiKey.trim() : "",
            headers: {},
          },
          confirm_sensitive_change: true,
        }),
      });
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const next = (await response.json()) as LLMSettingsPayload;
      setPayload(next);
      setRestartRequired(true);
      setWizardOpen(false);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      if (wizardKind === "gcp_vertex") {
        const diag = classifyGcpDiagnostic(msg);
        if (diag === "gcloud_missing") {
          setWizardError(isEn ? `gcloud CLI unavailable: ${msg}` : `未检测到 gcloud CLI：${msg}`);
        } else if (diag === "credential_file_invalid") {
          setWizardError(isEn ? `Invalid credential file: ${msg}` : `凭证文件无效：${msg}`);
        } else {
          setWizardError(msg);
        }
      } else {
        setWizardError(msg);
      }
    } finally {
      setWizardBusy(false);
    }
  };

  const requestDeleteRow = (row: GatewayRowItem) => {
    if (writeLocked) return;
    if (hasRunningConversations()) {
      setError(isEn ? "Finish running chats before removing an active provider." : "请先完成当前运行中的聊天，再移除模型提供商。");
      return;
    }
    const alternatives = rows.filter((item) => item.id !== row.id);
    if (row.active) {
      setDeleteTarget(row);
      setReplacementId(alternatives[0]?.id ?? "");
      setDeleteError("");
      return;
    }
    void performDeleteRow(row, null);
  };

  const performDeleteRow = async (row: GatewayRowItem, replacement: GatewayRowItem | null) => {
    if (writeLocked) return;
    setDeleteBusy(true);
    setDeleteError("");
    setError("");
    try {
      if (row.active) {
        if (!replacement) {
          throw new Error(
            isEn
              ? "Select a replacement provider before deleting the currently active provider."
              : "删除当前激活的提供商前，必须先选择一个替代提供商。",
          );
        }
        const switchRes = await fetchWithTimeout(new URL("/api/llm/settings", apiBase()), {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify(
            buildGatewaySettingsBody(replacement, { mode: "activate", confirmSensitiveChange: true }),
          ),
        });
        if (!switchRes.ok) {
          throw new Error(errorMessageFromResponseText(await switchRes.text(), switchRes.statusText));
        }
      }
      const deleteRes = await fetchWithTimeout(new URL("/api/llm/provider-history", apiBase()), {
        method: "DELETE",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          provider: row.provider,
          profile_id: row.profileId,
          provider_id: row.entry.provider_id || row.profileId,
          base_url: row.baseUrl,
          model: row.model,
          wire_api: row.wireApi,
          clear_api_key: true,
          confirm_sensitive_change: true,
        }),
      });
      if (!deleteRes.ok) {
        throw new Error(errorMessageFromResponseText(await deleteRes.text(), deleteRes.statusText));
      }
      const next = (await deleteRes.json()) as LLMSettingsPayload;
      setPayload(next);
      setDeleteTarget(null);
      setRestartRequired(true);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      if (row.active) setDeleteError(msg);
      else setError(msg);
    } finally {
      setDeleteBusy(false);
    }
  };

  const filteredAwsProfiles = useMemo(() => {
    const profiles = bedrockDiscovery?.profiles ?? [];
    const q = awsProfileFilter.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter((p) => p.name.toLowerCase().includes(q));
  }, [bedrockDiscovery, awsProfileFilter]);

  const envCredentialSummary = useMemo(() => {
    const creds = bedrockDiscovery?.environmentCredentials ?? [];
    if (creds.length === 0) return "";
    return creds
      .map((item) =>
        item.type === "bedrockApiKey"
          ? "Bedrock API Key"
          : item.type === "accessKeys"
            ? "AWS Access Keys"
            : item.type,
      )
      .join(" / ");
  }, [bedrockDiscovery]);

  const renderStatusBadge = (row: GatewayRowItem) => {
    const status = statuses[row.id] ?? { state: "untested" as GatewayConnectionStatus };
    const labelMap: Record<GatewayConnectionStatus, string> = {
      untested: isEn ? "Untested" : "未测试",
      checking: isEn ? "Checking…" : "检测中…",
      connected: isEn ? "Connected" : "已连接",
      failed: isEn ? "Failed" : "连接失败",
      pending_restart: isEn ? "Pending restart" : "待重启生效",
    };
    return (
      <span
        className="mc-gateway-status-badge"
        data-status={status.state}
        title={status.detail || labelMap[status.state]}
      >
        {status.state === "checking" && <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />}
        {status.state === "connected" && <CheckCircle2 size={12} aria-hidden="true" />}
        {status.state === "failed" && <XCircle size={12} aria-hidden="true" />}
        {status.state === "pending_restart" && <AlertTriangle size={12} aria-hidden="true" />}
        {status.state === "untested" && <CircleDashed size={12} aria-hidden="true" />}
        <span>{labelMap[status.state]}</span>
      </span>
    );
  };

  const applyAndRefreshGateways = async () => {
    setError("");
    try {
      sendClientCommand({ type: "runtime.capabilities.inspect", source: "settings.gateways.apply" }, { silent: true });
      const activeRow = rows.find((item) => item.active);
      if (activeRow && !isRemoteHost) {
        await fetchWithTimeout(new URL("/api/llm/models/refresh", apiBase()), {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify(buildGatewaySettingsBody(activeRow, { mode: "refresh", confirmSensitiveChange: false })),
        }).catch(() => null);
      }
      await loadAll();
      setStatuses((current) => {
        const next: Record<string, { state: GatewayConnectionStatus; detail?: string }> = {};
        for (const [id, entry] of Object.entries(current)) {
          if (entry.state !== "pending_restart") next[id] = entry;
        }
        return next;
      });
      setRestartRequired(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const replacementChoices = deleteTarget ? rows.filter((item) => item.id !== deleteTarget.id) : [];

  if (hostMismatch && selectedHost && !payload) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={isEn ? "model providers & gateways" : "模型提供商与网关"}
        onSelectHost={selectHost}
      />
    );
  }

  return (
    <div className="mc-gateways-page" data-testid="gateways-settings-page">
      {(isRemoteHost || hostMismatch) && selectedHost && (
        <div className="settings-host-scope-banner" role="status" data-testid="gateways-remote-host-banner">
          <span className="settings-host-scope-banner-copy">
            <span className="settings-host-scope-dot" aria-hidden="true" />
            <span>
              {hostMismatch
                ? (isEn
                    ? `Viewing remote host "${selectedHost.displayName}". Local gateway writes are locked; open that host window or switch back to Local.`
                    : `当前正在查看远程主机「${selectedHost.displayName}」，已锁定本机网关修改以防跨主机误写；请打开目标主机窗口或切回本地。`)
                : (isEn
                    ? `Managing model providers & gateways on remote host: ${selectedHost.displayName}`
                    : `正在管理远程主机「${selectedHost.displayName}」的模型提供商与网关`)}
            </span>
          </span>
          {hostMismatch && (
            <button type="button" className="settings-action-button" onClick={() => selectHost?.(windowHost.id)}>
              {isEn ? "Switch to Local" : "切回本地"}
            </button>
          )}
        </div>
      )}

      {managedReadOnly && (
        <div className="mc-gateways-banner" data-tone="managed" role="status" data-testid="gateways-managed-lock">
          <LockKeyhole size={15} aria-hidden="true" />
          <span>{managedReason}</span>
        </div>
      )}

      {anyChatRunning && (
        <div className="mc-gateways-banner" data-tone="warning" role="status" data-testid="gateways-busy-guard">
          <ShieldAlert size={15} aria-hidden="true" />
          <span>
            {isEn
              ? "Finish running chats before changing sign-in or switching active model providers."
              : "检测到正在运行中的聊天回合：请等待回合结束后再切换激活的模型提供商或登录方式。"}
          </span>
        </div>
      )}

      {restartRequired && (
        <div className="mc-gateways-banner" data-tone="restart" role="status" data-testid="gateways-restart-banner">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>
            {isEn
              ? "Provider changes saved. Restart or reload the app for all background workers to pick up the new gateway."
              : "提供商与网关变更已保存。重启或重新加载应用后生效（当前活跃聊天将停止）。"}
          </span>
          <button
            type="button"
            className="settings-action-button"
            disabled={loading}
            onClick={() => { void applyAndRefreshGateways(); }}
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : undefined} aria-hidden="true" />
            <span>{isEn ? "Apply & Refresh" : "应用并刷新"}</span>
          </button>
        </div>
      )}

      {error && <p role="alert" className="mc-gateways-error">{error}</p>}

      <section className="settings-group">
        <div className="mc-gateways-section-header">
          <h3 className="settings-group-title">{isEn ? "Add provider or gateway" : "添加模型提供商或网关"}</h3>
          <button type="button" className="settings-action-button" onClick={() => openModelsAccounts()}>
            {isEn ? "Open full Models & Accounts" : "打开完整模型目录"}
          </button>
        </div>
        <div className="mc-gateways-provider-cards">
          <button
            type="button"
            className="mc-gateway-provider-card"
            disabled={writeLocked || anyChatRunning}
            onClick={() => openAddWizard("bedrock_runtime")}
          >
            <Server size={16} aria-hidden="true" />
            <strong>Amazon Bedrock Runtime</strong>
            <span>{isEn ? "Cross-region inference on AWS" : "AWS 跨区域推理端点 (Runtime)"}</span>
          </button>
          <button
            type="button"
            className="mc-gateway-provider-card"
            disabled={writeLocked || anyChatRunning}
            onClick={() => openAddWizard("bedrock_mantle")}
          >
            <Server size={16} aria-hidden="true" />
            <strong>Amazon Bedrock Mantle</strong>
            <span>{isEn ? "Single-region inference on AWS" : "AWS 单区域推理端点 (Mantle)"}</span>
          </button>
          <button
            type="button"
            className="mc-gateway-provider-card"
            disabled={writeLocked || anyChatRunning}
            onClick={() => openAddWizard("gcp_vertex")}
          >
            <Server size={16} aria-hidden="true" />
            <strong>Google Cloud Vertex AI</strong>
            <span>{isEn ? "Inference through your Google Cloud project" : "通过 Google Cloud 项目与 ADC / 服务账号推理"}</span>
          </button>
          <button
            type="button"
            className="mc-gateway-provider-card"
            disabled={writeLocked || anyChatRunning}
            onClick={() => openAddWizard("custom_gateway")}
          >
            <Plus size={16} aria-hidden="true" />
            <strong>{isEn ? "Gateway or custom provider" : "自定义网关 / 兼容提供商"}</strong>
            <span>{isEn ? "OpenAI-compatible model endpoints" : "OpenAI / Anthropic 兼容网关端点"}</span>
          </button>
        </div>
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">{isEn ? "Configured providers & gateways" : "已配置的提供商与网关"}</h3>
        <div className="settings-card">
          {loading && !payload && (
            <div className="settings-row">
              <span role="status">{isEn ? "Loading providers…" : "正在加载提供商配置…"}</span>
            </div>
          )}
          {!loading && rows.length === 0 && (
            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">{isEn ? "No gateways configured yet" : "尚未配置模型网关"}</div>
                <div className="settings-row-description">
                  {isEn ? "Add Bedrock Runtime, Bedrock Mantle, Google Cloud Vertex AI, or a custom gateway above." : "点击上方卡片添加 Bedrock Runtime、Bedrock Mantle、Google Cloud Vertex AI 或自定义网关。"}
                </div>
              </div>
            </div>
          )}
          {rows.map((row) => {
            const status = statuses[row.id];
            return (
              <div className="settings-row mc-gateway-row" key={row.id} data-active={row.active ? "true" : undefined}>
                <div className="settings-row-copy">
                  <div className="mc-gateway-row-title-line">
                    <span className="settings-row-title">{row.name}</span>
                    {row.active && <span className="mc-gateway-active-pill">{isEn ? "Active" : "当前激活"}</span>}
                    {renderStatusBadge(row)}
                  </div>
                  <div className="settings-row-description">
                    {row.subtitle}
                    {row.model ? ` · ${row.model}` : ""}
                  </div>
                  {status?.state === "failed" && status.detail && (
                    <div className="mc-gateway-row-error" role="alert">{status.detail}</div>
                  )}
                </div>
                <div className="mc-gateway-row-actions">
                  <button
                    type="button"
                    className="settings-action-button"
                    disabled={status?.state === "checking" || isRemoteHost}
                    onClick={() => { void testGatewayRow(row); }}
                  >
                    {status?.state === "failed"
                      ? (isEn ? "Retry test" : "重试测试")
                      : (isEn ? "Test connection" : "测试连接")}
                  </button>
                  {writeLocked ? (
                    <button type="button" className="settings-action-button" onClick={() => openViewRow(row)}>
                      {isEn ? "View" : "查看"}
                    </button>
                  ) : (
                    <>
                      {!row.active && (
                        <button
                          type="button"
                          className="settings-action-button"
                          disabled={anyChatRunning}
                          onClick={() => { void activateGatewayRow(row); }}
                        >
                          {isEn ? "Use" : "切换使用"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="settings-action-button"
                        aria-label={isEn ? `Delete ${row.name}` : `删除 ${row.name}`}
                        disabled={anyChatRunning}
                        onClick={() => requestDeleteRow(row)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {wizardOpen && (
        <div className="mc-gateway-modal-backdrop" onClick={() => { if (!wizardBusy) setWizardOpen(false); }}>
          <form
            className="mc-gateway-modal"
            role="dialog"
            aria-modal="true"
            aria-label={
              wizardKind === "bedrock_runtime" ? "Amazon Bedrock Runtime"
                : wizardKind === "bedrock_mantle" ? "Amazon Bedrock Mantle"
                  : wizardKind === "gcp_vertex" ? "Google Cloud Vertex AI"
                    : (isEn ? "Custom Gateway" : "自定义模型网关")
            }
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !wizardBusy && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                setWizardOpen(false);
              }
            }}
            onSubmit={(event) => {
              event.preventDefault();
              void submitWizard();
            }}
          >
            <header className="mc-gateway-modal-header">
              <h3>
                {wizardKind === "bedrock_runtime" ? "Amazon Bedrock Runtime (Cross-Region)"
                  : wizardKind === "bedrock_mantle" ? "Amazon Bedrock Mantle (Single-Region)"
                    : wizardKind === "gcp_vertex" ? "Google Cloud Vertex AI"
                      : (isEn ? "Gateway or custom provider" : "配置自定义模型网关")}
              </h3>
              <button type="button" className="mc-gateway-close-btn" disabled={wizardBusy} aria-label={isEn ? "Close" : "关闭"} onClick={() => setWizardOpen(false)}>
                <X size={15} aria-hidden="true" />
              </button>
            </header>

            {(wizardKind === "bedrock_runtime" || wizardKind === "bedrock_mantle") && (
              <div className="mc-gateway-form-body">
                <p className="mc-gateway-form-hint">
                  {wizardKind === "bedrock_runtime"
                    ? (isEn ? "Uses AWS Bedrock Runtime endpoint for cross-region inference." : "使用 AWS Bedrock Runtime 端点进行跨区域推理。")
                    : (isEn ? "Uses AWS Bedrock Mantle endpoint for single-region inference." : "使用 AWS Bedrock Mantle 端点进行单区域推理。")}
                </p>
                <label className="mc-gateway-field">
                  <span>{isEn ? "AWS Region" : "AWS 区域 (Region)"}</span>
                  <input value={awsRegion} disabled={wizardReadOnly} required onChange={(e) => setAwsRegion(e.target.value)} placeholder="us-east-1" />
                </label>
                <label className="mc-gateway-field">
                  <span>{isEn ? "Authentication method" : "认证方式"}</span>
                  <select value={awsAuthMode} disabled={wizardReadOnly} onChange={(e) => setAwsAuthMode(e.target.value as typeof awsAuthMode)}>
                    <option value="profile">{isEn ? "AWS Profile (~/.aws/credentials)" : "AWS Profile（本地凭证文件）"}</option>
                    <option value="environment">
                      {isEn ? "Environment credentials" : "环境变量凭证"}
                      {bedrockDiscovery?.hasEnvCredentials
                        ? (envCredentialSummary ? ` (${isEn ? "Detected" : "已检测到"}: ${envCredentialSummary})` : (isEn ? " (Detected)" : "（已检测到）"))
                        : ""}
                    </option>
                    <option value="amazonBedrock">{isEn ? "Bedrock API Key" : "Bedrock API Key"}</option>
                    <option value="amazonBedrockAccessKeys">{isEn ? "AWS Access Keys (AK/SK)" : "AWS Access Keys (AK/SK)"}</option>
                  </select>
                </label>
                {awsAuthMode === "profile" && (
                  <>
                    {(bedrockDiscovery?.profiles.length ?? 0) > 0 && (
                      <label className="mc-gateway-field">
                        <span>{isEn ? "Search discovered AWS profiles" : "筛选本地 AWS Profile"}</span>
                        <input
                          value={awsProfileFilter}
                          disabled={wizardReadOnly}
                          placeholder={isEn ? "Filter profiles…" : "搜索 Profile 名称…"}
                          onChange={(e) => setAwsProfileFilter(e.target.value)}
                        />
                        <div className="mc-gateway-profile-chips">
                          {filteredAwsProfiles.map((profile) => (
                            <button
                              key={profile.name}
                              type="button"
                              className="mc-gateway-chip"
                              disabled={wizardReadOnly}
                              data-active={awsProfile === profile.name ? "true" : undefined}
                              onClick={() => {
                                if (wizardReadOnly) return;
                                setAwsProfile(profile.name);
                                if (profile.region) setAwsRegion(profile.region);
                              }}
                            >
                              {profile.name}
                              {profile.region ? ` (${profile.region})` : ""}
                            </button>
                          ))}
                        </div>
                      </label>
                    )}
                    <label className="mc-gateway-field">
                      <span>{isEn ? "AWS Profile name" : "AWS Profile 名称"}</span>
                      <input value={awsProfile} disabled={wizardReadOnly} required onChange={(e) => setAwsProfile(e.target.value)} placeholder="default" />
                    </label>
                  </>
                )}
                {awsAuthMode === "amazonBedrock" && (
                  <label className="mc-gateway-field">
                    <span>Bedrock API Key</span>
                    <input type="password" value={awsApiKey} disabled={wizardReadOnly} required onChange={(e) => setAwsApiKey(e.target.value)} />
                  </label>
                )}
                {awsAuthMode === "amazonBedrockAccessKeys" && (
                  <>
                    <label className="mc-gateway-field">
                      <span>AWS Access Key ID</span>
                      <input value={awsAccessKeyId} disabled={wizardReadOnly} required onChange={(e) => setAwsAccessKeyId(e.target.value)} />
                    </label>
                    <label className="mc-gateway-field">
                      <span>AWS Secret Access Key</span>
                      <input type="password" value={awsSecretAccessKey} disabled={wizardReadOnly} required onChange={(e) => setAwsSecretAccessKey(e.target.value)} />
                    </label>
                    <label className="mc-gateway-field">
                      <span>AWS Session Token ({isEn ? "Optional" : "可选"})</span>
                      <input type="password" value={awsSessionToken} disabled={wizardReadOnly} onChange={(e) => setAwsSessionToken(e.target.value)} />
                    </label>
                  </>
                )}
              </div>
            )}

            {wizardKind === "gcp_vertex" && (
              <div className="mc-gateway-form-body">
                <p className="mc-gateway-form-hint">
                  {isEn
                    ? "Routes through aiplatform.googleapis.com using OpenAI Responses wire API via native backend GCP auth (gcloud ADC / credential JSON)."
                    : "通过后端原生 GCP 鉴权（gcloud ADC / 服务账号凭证 JSON）路由至 aiplatform.googleapis.com Vertex AI OpenAI Responses 端点。"}
                </p>
                {gcpDiscovery && (
                  <div className="mc-gateways-banner" data-tone={gcpDiscovery.gcloudAvailable === false ? "warning" : "managed"} role="status" data-testid="gcp-discovery-status">
                    <span>
                      {gcpDiscovery.diagnostic || gcpDiscovery.message || (
                        gcpDiscovery.gcloudAvailable
                          ? (isEn
                            ? `gcloud CLI detected${gcpDiscovery.adcAvailable ? " · ADC ready" : " · Run gcloud auth application-default login"}`
                            : `已检测到 gcloud CLI${gcpDiscovery.adcAvailable ? " · ADC 已就绪" : " · 请执行 gcloud auth application-default login"}`)
                          : (isEn
                            ? "gcloud CLI not detected in PATH; install Google Cloud SDK or select a Service Account JSON credential file."
                            : "未在 PATH 检测到 gcloud CLI；请安装 Google Cloud SDK 或改用服务账号 JSON 凭证文件。")
                      )}
                    </span>
                  </div>
                )}
                <label className="mc-gateway-field">
                  <span>{isEn ? "Display name" : "显示名称"}</span>
                  <input value={gcpName} disabled={wizardReadOnly} onChange={(e) => setGcpName(e.target.value)} />
                </label>
                <label className="mc-gateway-field">
                  <span>{isEn ? "Google Cloud Project ID" : "Google Cloud 项目 ID (Project ID)"}</span>
                  <input
                    aria-label="Google Cloud Project ID"
                    value={gcpProjectId}
                    disabled={wizardReadOnly}
                    required
                    placeholder="my-gcp-project-123"
                    onChange={(e) => setGcpProjectId(e.target.value)}
                  />
                </label>
                <label className="mc-gateway-field">
                  <span>{isEn ? "Location (optional, default: global)" : "区域 Location（可选，默认 global）"}</span>
                  <input
                    aria-label="Google Cloud Location"
                    value={gcpLocation}
                    disabled={wizardReadOnly}
                    placeholder="global"
                    onChange={(e) => setGcpLocation(e.target.value)}
                  />
                </label>
                <label className="mc-gateway-field">
                  <span>{isEn ? "Authentication" : "认证方式"}</span>
                  <select value={gcpAuthMode} disabled={wizardReadOnly} onChange={(e) => setGcpAuthMode(e.target.value as "adc" | "credential_file")}>
                    <option value="adc">{isEn ? "Application Default Credentials (gcloud ADC)" : "Application Default Credentials (gcloud ADC)"}</option>
                    <option value="credential_file">{isEn ? "Credential file (Service Account JSON)" : "凭证文件（服务账号 JSON）"}</option>
                  </select>
                </label>
                {gcpAuthMode === "credential_file" && (
                  <label className="mc-gateway-field">
                    <span>{isEn ? "Credential JSON path" : "凭证 JSON 文件路径"}</span>
                    <div className="mc-gateway-file-row">
                      <input
                        aria-label="Credential JSON path"
                        value={gcpCredentialFile}
                        disabled={wizardReadOnly}
                        required
                        placeholder="/path/to/service-account.json"
                        onChange={(e) => setGcpCredentialFile(e.target.value)}
                      />
                      {!wizardReadOnly && isDesktop() && (
                        <button
                          type="button"
                          className="settings-action-button"
                          onClick={() => {
                            void desktop()?.attachments?.pickFiles?.(
                              isEn ? "Select Google Cloud credential JSON" : "选择 Google Cloud 凭证 JSON 文件",
                            ).then((picked) => {
                              const first = picked?.[0];
                              if (first?.path) setGcpCredentialFile(first.path);
                            }).catch(() => {});
                          }}
                        >
                          {isEn ? "Browse…" : "浏览…"}
                        </button>
                      )}
                    </div>
                  </label>
                )}
                <label className="mc-gateway-field">
                  <span>{isEn ? "Default Vertex model" : "默认 Vertex 模型"}</span>
                  <select value={gcpModel} disabled={wizardReadOnly} onChange={(e) => setGcpModel(e.target.value)}>
                    {GCP_MODELS.map((modelId) => (
                      <option key={modelId} value={modelId}>{modelId}</option>
                    ))}
                  </select>
                </label>
              </div>
            )}

            {wizardKind === "custom_gateway" && (
              <div className="mc-gateway-form-body">
                <label className="mc-gateway-field">
                  <span>{isEn ? "Gateway name" : "网关名称"}</span>
                  <input value={customName} disabled={wizardReadOnly} required placeholder="Corporate AI Gateway" onChange={(e) => setCustomName(e.target.value)} />
                </label>
                <label className="mc-gateway-field">
                  <span>Base URL</span>
                  <input value={customBaseUrl} disabled={wizardReadOnly} required placeholder="https://gateway.internal/v1" onChange={(e) => setCustomBaseUrl(e.target.value)} />
                </label>
                <label className="mc-gateway-field">
                  <span>{isEn ? "Authentication" : "认证方式"}</span>
                  <select value={customAuthMode} disabled={wizardReadOnly} onChange={(e) => setCustomAuthMode(e.target.value as "api_key" | "none")}>
                    <option value="api_key">{isEn ? "API key / Bearer token" : "API 密钥 / Bearer 令牌"}</option>
                    <option value="none">{isEn ? "None (no authentication header)" : "无认证 (None)"}</option>
                  </select>
                </label>
                {customAuthMode === "api_key" && (
                  <label className="mc-gateway-field">
                    <span>{isEn ? "API key / Bearer token" : "API 密钥 / Bearer 令牌"}</span>
                    <input
                      type="password"
                      value={customApiKey}
                      disabled={wizardReadOnly}
                      placeholder={isEn ? "sk-... (leave blank if host environment injects key)" : "sk-...（若宿主机环境已注入可留空）"}
                      onChange={(e) => setCustomApiKey(e.target.value)}
                    />
                  </label>
                )}
                <label className="mc-gateway-field">
                  <span>{isEn ? "Wire API" : "协议类型 (Wire API)"}</span>
                  <select value={customWireApi} disabled={wizardReadOnly} onChange={(e) => setCustomWireApi(e.target.value as typeof customWireApi)}>
                    <option value="responses">OpenAI Responses</option>
                    <option value="chat">OpenAI Chat Completions</option>
                    <option value="anthropic">Anthropic Messages</option>
                  </select>
                </label>
                <label className="mc-gateway-field">
                  <span>{isEn ? "Default model" : "默认模型"}</span>
                  <input value={customModel} disabled={wizardReadOnly} placeholder="gpt-5" onChange={(e) => setCustomModel(e.target.value)} />
                </label>
              </div>
            )}

            {wizardError && <p role="alert" className="mc-gateways-error">{wizardError}</p>}

            <footer className="mc-gateway-modal-footer">
              <button type="button" className="settings-action-button" disabled={wizardBusy} onClick={() => setWizardOpen(false)}>
                {wizardReadOnly ? (isEn ? "Close" : "关闭") : (isEn ? "Cancel" : "取消")}
              </button>
              {!wizardReadOnly && (
                <button type="submit" className="settings-action-button" data-primary="true" disabled={wizardBusy || writeLocked}>
                  {wizardBusy ? (isEn ? "Saving…" : "保存中…") : (isEn ? "Save gateway" : "保存配置")}
                </button>
              )}
            </footer>
          </form>
        </div>
      )}

      {deleteTarget && (
        <div className="mc-gateway-modal-backdrop" onClick={() => { if (!deleteBusy) setDeleteTarget(null); }}>
          <div
            className="mc-gateway-modal"
            role="dialog"
            aria-modal="true"
            aria-label={isEn ? "Replace active provider before deleting" : "删除当前激活提供商"}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="mc-gateway-modal-header">
              <h3>{isEn ? "Select a replacement provider" : "删除前请选择替代提供商"}</h3>
              <button type="button" className="mc-gateway-close-btn" aria-label={isEn ? "Close" : "关闭"} onClick={() => setDeleteTarget(null)}>
                <X size={15} aria-hidden="true" />
              </button>
            </header>
            <div className="mc-gateway-form-body">
              <p className="mc-gateway-form-hint">
                {isEn
                  ? `"${deleteTarget.name}" is currently active. Choose another provider to switch to before removing it.`
                  : `「${deleteTarget.name}」当前正在使用。删除前必须先选择另一个替代提供商：`}
              </p>
              {replacementChoices.length === 0 ? (
                <p role="alert" className="mc-gateways-error">
                  {isEn ? "Add another provider first before removing the last active provider." : "当前没有其他可切换的提供商，请先添加一个新提供商后再删除。"}
                </p>
              ) : (
                <label className="mc-gateway-field">
                  <span>{isEn ? "Switch to" : "切换到"}</span>
                  <select
                    aria-label={isEn ? "Replacement provider" : "替代提供商"}
                    value={replacementId}
                    onChange={(event) => setReplacementId(event.target.value)}
                  >
                    {replacementChoices.map((choice) => (
                      <option key={choice.id} value={choice.id}>
                        {choice.name} ({choice.subtitle})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {deleteError && <p role="alert" className="mc-gateways-error">{deleteError}</p>}
            </div>
            <footer className="mc-gateway-modal-footer">
              <button type="button" className="settings-action-button" disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>
                {isEn ? "Cancel" : "取消"}
              </button>
              <button
                type="button"
                className="settings-action-button"
                data-primary="true"
                disabled={deleteBusy || !replacementId || writeLocked}
                onClick={() => {
                  const chosen = replacementChoices.find((item) => item.id === replacementId) ?? null;
                  void performDeleteRow(deleteTarget, chosen);
                }}
              >
                {deleteBusy ? (isEn ? "Switching & deleting…" : "切换并删除中…") : (isEn ? "Switch & delete" : "切换并删除")}
              </button>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
