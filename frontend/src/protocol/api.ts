import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { safeJsonParse, safeURL } from "../lib/safe-parse";
import { workspaceRequestPath } from "./workspace-request-path";

interface RuntimeEndpointSnapshot {
  revision?: number;
  reattach?: boolean;
  apiBaseUrl?: string;
  wsBaseUrl?: string;
  runtimeToken?: string;
  windowBindingToken?: string;
}

type GlobalRuntimeObject = RuntimeEndpointSnapshot & {
  desktop?: {
    getRuntimeConfig?: () => RuntimeEndpointSnapshot | null;
  };
};

let runtimeOverride: RuntimeEndpointSnapshot | null = null;
let runtimeOverrideAnchor: GlobalRuntimeObject | undefined = undefined;
let runtimeOverrideRevision = -1;

const readGlobalRuntime = (): GlobalRuntimeObject | undefined =>
  (globalThis as unknown as { __MINICODE_RUNTIME__?: GlobalRuntimeObject }).__MINICODE_RUNTIME__;

const syncOverrideAnchor = (globalRuntime: GlobalRuntimeObject | undefined): void => {
  if (runtimeOverride !== null && globalRuntime !== runtimeOverrideAnchor) {
    runtimeOverride = null;
    runtimeOverrideRevision = -1;
    runtimeOverrideAnchor = undefined;
  }
};

const currentRuntime = (): RuntimeEndpointSnapshot | undefined => {
  const base = readGlobalRuntime();
  syncOverrideAnchor(base);
  const desktopLive = base?.desktop?.getRuntimeConfig?.() ?? undefined;
  const desktopRev = typeof desktopLive?.revision === "number" && Number.isFinite(desktopLive.revision)
    ? desktopLive.revision
    : -1;
  if (!base && !desktopLive && !runtimeOverride) return undefined;
  if (desktopLive && desktopRev >= runtimeOverrideRevision) {
    return {
      ...base,
      ...runtimeOverride,
      ...desktopLive,
    };
  }
  return {
    ...base,
    ...desktopLive,
    ...runtimeOverride,
  };
};

export const applyRuntimeConfigUpdate = (snapshot?: RuntimeEndpointSnapshot | null): boolean => {
  if (!snapshot || typeof snapshot !== "object") return false;
  const base = readGlobalRuntime();
  syncOverrideAnchor(base);
  const previous = currentRuntime();
  const prevKey = [
    trimBase(previous?.apiBaseUrl) ?? "",
    trimBase(previous?.wsBaseUrl) ?? "",
    previous?.runtimeToken?.trim() ?? "",
    previous?.windowBindingToken?.trim() ?? "",
  ].join("\0");

  const nextRev = typeof snapshot.revision === "number" && Number.isFinite(snapshot.revision)
    ? snapshot.revision
    : runtimeOverrideRevision;
  if (typeof snapshot.revision === "number" && Number.isFinite(snapshot.revision) && snapshot.revision < runtimeOverrideRevision) {
    return false;
  }

  const nextOverride: RuntimeEndpointSnapshot = {
    ...(runtimeOverride ?? {}),
    ...(typeof snapshot.revision === "number" && Number.isFinite(snapshot.revision) ? { revision: snapshot.revision } : {}),
    ...(typeof snapshot.apiBaseUrl === "string" ? { apiBaseUrl: snapshot.apiBaseUrl } : {}),
    ...(typeof snapshot.wsBaseUrl === "string" ? { wsBaseUrl: snapshot.wsBaseUrl } : {}),
    ...(typeof snapshot.runtimeToken === "string" ? { runtimeToken: snapshot.runtimeToken } : {}),
    ...(typeof snapshot.windowBindingToken === "string" ? { windowBindingToken: snapshot.windowBindingToken } : {}),
  };
  runtimeOverride = nextOverride;
  runtimeOverrideRevision = nextRev;
  runtimeOverrideAnchor = base;

  const next = currentRuntime();
  const nextKey = [
    trimBase(next?.apiBaseUrl) ?? "",
    trimBase(next?.wsBaseUrl) ?? "",
    next?.runtimeToken?.trim() ?? "",
    next?.windowBindingToken?.trim() ?? "",
  ].join("\0");
  return nextKey !== prevKey;
};

export const resetRuntimeConfigOverrideForTests = (): void => {
  runtimeOverride = null;
  runtimeOverrideRevision = -1;
  runtimeOverrideAnchor = undefined;
};

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("minicode:runtime-updated", (event: Event) => {
    const detail = (event as CustomEvent<RuntimeEndpointSnapshot | undefined>).detail;
    if (detail) applyRuntimeConfigUpdate(detail);
  });
}

// Vite inlines the entire public environment when import.meta.env is read
// dynamically. Name the renderer inputs explicitly to exclude build paths.
const ENV = {
  VITE_API_BASE_URL: import.meta.env?.VITE_API_BASE_URL,
  VITE_WS_BASE_URL: import.meta.env?.VITE_WS_BASE_URL,
  VITE_DEV_BACKEND_ORIGIN: import.meta.env?.VITE_DEV_BACKEND_ORIGIN,
  DEV: import.meta.env?.DEV as boolean | string | undefined,
};

const envValue = (key: "VITE_API_BASE_URL" | "VITE_WS_BASE_URL" | "VITE_DEV_BACKEND_ORIGIN"): string | undefined =>
  ENV[key] ??
  (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.[key];

const trimBase = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim().replace(/\/+$/, "");
  return trimmed || undefined;
};

interface RuntimeLocation {
  protocol?: string;
  host?: string;
}

const currentLocation = (): RuntimeLocation | undefined => {
  if (typeof window !== "undefined") return window.location;
  return (globalThis as typeof globalThis & { location?: RuntimeLocation }).location;
};

const currentHttpOrigin = (): string => {
  const location = currentLocation();
  if (location?.protocol && location.host) return `${location.protocol}//${location.host}`;
  return "http://127.0.0.1:5173";
};

const isViteDevServer = (): boolean => ENV.DEV === true || ENV.DEV === "true";

const sameOrigin = (left: string | undefined, right: string | undefined): boolean => {
  const leftUrl = safeURL(left || "");
  const rightUrl = safeURL(right || "");
  return Boolean(leftUrl && rightUrl && leftUrl.protocol === rightUrl.protocol && leftUrl.host === rightUrl.host);
};

const devProxyApiOrigin = (): string =>
  trimBase(envValue("VITE_DEV_BACKEND_ORIGIN")) ??
  trimBase(envValue("VITE_API_BASE_URL")) ??
  "http://127.0.0.1:8000";

const devProxyWsOrigin = (): string =>
  trimBase(envValue("VITE_WS_BASE_URL")) ??
  devProxyApiOrigin().replace(/^http/i, "ws");

const shouldUseDevProxyForRuntimeApi = (runtimeApi: string | undefined): boolean =>
  Boolean(runtimeApi && isViteDevServer() && sameOrigin(runtimeApi, devProxyApiOrigin()));

const shouldUseDevProxyForRuntimeWs = (runtimeWs: string | undefined): boolean =>
  Boolean(runtimeWs && isViteDevServer() && sameOrigin(runtimeWs, devProxyWsOrigin()));

const currentWsOrigin = (): string => {
  const location = currentLocation();
  const proto = location?.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location?.host ?? "127.0.0.1:5173"}`;
};

/*
 * VITE_DEV_BACKEND_ORIGIN and related env vars configure Vite's dev proxy.
 * Browser code stays same-origin in dev so API/WS traffic goes through that
 * proxy instead of crossing CORS/runtime-token boundaries.
 */
export const apiBase = (): string =>
  (() => {
    const runtimeApi = trimBase(currentRuntime()?.apiBaseUrl);
    if (runtimeApi && !shouldUseDevProxyForRuntimeApi(runtimeApi)) return runtimeApi;
    if (isViteDevServer()) return currentHttpOrigin();
    return runtimeApi ?? trimBase(envValue("VITE_API_BASE_URL")) ?? currentHttpOrigin();
  })();

export const wsBase = (): string => {
  const runtimeWs = trimBase(currentRuntime()?.wsBaseUrl);
  if (runtimeWs && !shouldUseDevProxyForRuntimeWs(runtimeWs)) return runtimeWs;
  if (isViteDevServer()) return currentWsOrigin();
  const explicit = trimBase(envValue("VITE_WS_BASE_URL"));
  if (explicit) return explicit;
  const api = trimBase(envValue("VITE_API_BASE_URL"));
  if (api) return api.replace(/^http/i, "ws");
  return currentWsOrigin();
};

export const runtimeToken = (): string => currentRuntime()?.runtimeToken?.trim() ?? "";

const base64UrlEncode = (value: string): string => {
  if (typeof TextEncoder !== "undefined" && typeof btoa !== "undefined") {
    const bytes = new TextEncoder().encode(value);
    let binary = "";
    bytes.forEach((byte) => {
      binary += String.fromCharCode(byte);
    });
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  if (typeof btoa !== "undefined") {
    return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  return encodeURIComponent(value).replace(/%/g, ".");
};

export const wsProtocols = (): string[] | undefined => {
  const token = runtimeToken();
  if (!token) return undefined;
  const windowBindingToken = currentRuntime()?.windowBindingToken?.trim();
  return ["minicode", `minicode-token.${base64UrlEncode(token)}`,
    ...(windowBindingToken ? [`minicode-window.${windowBindingToken}`] : []),
  ];
};

export const authHeaders = (headers?: HeadersInit): HeadersInit => {
  const next = new Headers(headers);
  const token = runtimeToken();
  if (token) next.set("X-MiniCode-Token", token);
  return next;
};

const toUtf8Bytes = (value: string): Uint8Array => new TextEncoder().encode(value);

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  if (typeof btoa === "undefined") {
    return encodeURIComponent(binary).replace(/%/g, ".");
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const hmacSha256Bytes = (key: Uint8Array, message: Uint8Array): Uint8Array => {
  return hmac(sha256, key, message);
};

/**
 * Canonical JSON-array HMAC payload kinds minted by the renderer (W4LM-03).
 *
 * The backend (`backend/api/auth.py`) validates these canonical kinds first
 * and retains backwards-compatible verification for the legacy colon-delimited
 * prefixes listed in `SIGNED_TOKEN_LEGACY_COMPAT_PREFIXES`.
 */
export const SIGNED_TOKEN_CANONICAL_KINDS = {
  workspaceRaw: "workspace_raw:v4",
  skillAsset: "skill_asset:v3",
  pluginAsset: "plugin_asset:v3",
  attachmentRaw: "attachment_raw:v3",
  artifactRaw: "artifact_raw:v2",
} as const;

export const SIGNED_TOKEN_LEGACY_COMPAT_PREFIXES = [
  "workspace_raw:v2:",
  "workspace_raw:v3:",
  "skill_asset:v1:",
  "plugin_asset:v1:",
  "attachment_raw:v2:",
  "artifact_raw:v1:",
] as const;

export const canonicalAssetHmac = (
  kind: string,
  fields: ReadonlyArray<string | number>,
  secret: string,
): string => {
  const payload = JSON.stringify([kind, ...fields]);
  return bytesToBase64Url(hmacSha256Bytes(toUtf8Bytes(secret), toUtf8Bytes(payload)));
};

type WorkspaceRawOwner = { session_id: string; conversation_id: string; environment_id?: string };

const workspaceRawToken = (path: string, workspaceRoot: string, owner?: WorkspaceRawOwner): string => {
  const token = runtimeToken();
  if (!token) return "";
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const signature = canonicalAssetHmac(
    SIGNED_TOKEN_CANONICAL_KINDS.workspaceRaw,
    [owner?.session_id ?? "", owner?.conversation_id ?? "", owner?.environment_id ?? "", workspaceRoot, path, expiresAt],
    token,
  );
  return `${expiresAt}.${signature}`;
};

const skillAssetToken = (skillPath: string, variant: "small" | "large", workspaceRoot = ""): string => {
  const token = runtimeToken();
  if (!token) return "";
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const signature = canonicalAssetHmac(SIGNED_TOKEN_CANONICAL_KINDS.skillAsset, [workspaceRoot, skillPath, variant, expiresAt], token);
  return `${expiresAt}.${signature}`;
};

const pluginAssetToken = (pluginPath: string, variant: "composer" | "logo" | "logo-dark", workspaceRoot = ""): string => {
  const token = runtimeToken();
  if (!token) return "";
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const signature = canonicalAssetHmac(SIGNED_TOKEN_CANONICAL_KINDS.pluginAsset, [workspaceRoot, pluginPath, variant, expiresAt], token);
  return `${expiresAt}.${signature}`;
};

const attachmentAssetToken = (
  artifactId: string,
  sessionId: string,
  conversationId: string,
): string => {
  const token = runtimeToken();
  if (!token) return "";
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const signature = canonicalAssetHmac(SIGNED_TOKEN_CANONICAL_KINDS.attachmentRaw, [sessionId, conversationId, artifactId, expiresAt], token);
  return `${expiresAt}.${signature}`;
};

const artifactAssetToken = (
  artifactId: string,
  sessionId: string,
  conversationId: string,
): string => {
  const token = runtimeToken();
  if (!token) return "";
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const signature = canonicalAssetHmac(SIGNED_TOKEN_CANONICAL_KINDS.artifactRaw, [sessionId, conversationId, artifactId, expiresAt], token);
  return `${expiresAt}.${signature}`;
};

export const workspaceRawResourceUrlWithToken = (
  path: string,
  workspaceRoot: string,
  base = apiBase(),
  owner?: WorkspaceRawOwner | null,
): string => {
  const url = safeURL(`${base}/api/workspace/raw`, currentHttpOrigin());
  if (!url) {
    return `${base}/api/workspace/raw?path=${encodeURIComponent(path)}&workspace_root=${encodeURIComponent(workspaceRoot)}`;
  }
  path = owner ? workspaceRequestPath(path, workspaceRoot) : path;
  url.searchParams.set("path", path);
  url.searchParams.set("workspace_root", workspaceRoot);
  if (owner) {
    url.searchParams.set("session_id", owner.session_id);
    url.searchParams.set("conversation_id", owner.conversation_id);
    if (owner.environment_id) url.searchParams.set("environment_id", owner.environment_id);
  }
  const rawToken = workspaceRawToken(path, workspaceRoot, owner ?? undefined);
  if (rawToken) url.searchParams.set("raw_token", rawToken);
  return url.toString();
};

export const skillAssetResourceUrlWithToken = (
  skillPath: string,
  variant: "small" | "large" = "small",
  base = apiBase(),
  workspaceRoot?: string,
): string => {
  if (!skillPath.trim()) return "";
  const url = safeURL(`${base}/api/skills/asset`, currentHttpOrigin());
  if (!url) return "";
  url.searchParams.set("skill_path", skillPath);
  url.searchParams.set("variant", variant);
  if (workspaceRoot !== undefined) url.searchParams.set("workspace_root", workspaceRoot);
  const assetToken = skillAssetToken(skillPath, variant, workspaceRoot);
  if (assetToken) url.searchParams.set("asset_token", assetToken);
  return url.toString();
};

export const pluginAssetResourceUrlWithToken = (
  pluginPath: string,
  variant: "composer" | "logo" | "logo-dark" = "logo",
  base = apiBase(),
  workspaceRoot?: string,
): string => {
  if (!pluginPath.trim()) return "";
  const url = safeURL(`${base}/api/plugins/asset`, currentHttpOrigin());
  if (!url) return "";
  url.searchParams.set("plugin_path", pluginPath);
  url.searchParams.set("variant", variant);
  if (workspaceRoot !== undefined) url.searchParams.set("workspace_root", workspaceRoot);
  const assetToken = pluginAssetToken(pluginPath, variant, workspaceRoot);
  if (assetToken) url.searchParams.set("asset_token", assetToken);
  return url.toString();
};

export const attachmentRawResourceUrlWithToken = (
  artifactId: string,
  sessionId: string,
  conversationId: string,
  base = apiBase(),
): string => {
  if (!artifactId.trim() || !sessionId.trim() || !conversationId.trim()) return "";
  const url = safeURL(`${base}/api/attachments/raw`, currentHttpOrigin());
  if (!url) return "";
  url.searchParams.set("artifact_id", artifactId);
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("conversation_id", conversationId);
  const assetToken = attachmentAssetToken(artifactId, sessionId, conversationId);
  if (assetToken) url.searchParams.set("asset_token", assetToken);
  return url.toString();
};

export const artifactRawResourceUrlWithToken = (
  artifactId: string,
  sessionId: string,
  conversationId: string,
  base = apiBase(),
): string => {
  if (!artifactId.trim() || !sessionId.trim() || !conversationId.trim()) return "";
  const url = safeURL(`${base}/api/artifacts/raw`, currentHttpOrigin());
  if (!url) return "";
  url.searchParams.set("artifact_id", artifactId);
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("conversation_id", conversationId);
  const assetToken = artifactAssetToken(artifactId, sessionId, conversationId);
  if (assetToken) url.searchParams.set("asset_token", assetToken);
  return url.toString();
};

export const wsUrl = (path: string, params?: Record<string, string | undefined>): string => {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = safeURL(`${wsBase()}${normalizedPath}`);
  if (!url) {
    // Fallback to a basic URL if construction fails
    console.error(`Failed to construct WebSocket URL for path: ${path}`);
    return `${wsBase()}${normalizedPath}`;
  }
  Object.entries(params ?? {}).forEach(([key, value]) => {
    if (value != null && value !== "") url.searchParams.set(key, value);
  });
  return url.toString();
};

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
export const LONG_HTTP_TIMEOUT_MS = 10 * 60_000;

export type FetchTimeoutOptions = {
  timeoutMs?: number;
  timeoutMessage?: string;
};

const unconsumedBodyFinalizer = typeof FinalizationRegistry === "function"
  ? new FinalizationRegistry<() => void>((release) => {
    try {
      release();
    } catch {
      // ignore release failures on GC
    }
  })
  : null;

/**
 * Fetch with one bounded lifetime while preserving caller cancellation.
 *
 * Desktop operations must always reach a visible terminal state. Native fetch
 * has no timeout, so a dead backend or stalled installer would otherwise leave
 * its button spinning forever.
 */
export const fetchWithTimeout = async (
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: FetchTimeoutOptions = {},
): Promise<Response> => {
  const configuredTimeout = Number(options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : DEFAULT_HTTP_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const controller = new AbortController();
  const callerSignal = init.signal;
  let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
  let callerListening = false;

  const timeoutError = () => new Error(
    options.timeoutMessage
    || `请求超时：${Math.ceil(timeoutMs / 1000)} 秒内没有收到完整响应`,
  );

  const clearAuthority = () => {
    if (timeout !== undefined) {
      globalThis.clearTimeout(timeout);
      timeout = undefined;
    }
    if (callerListening) {
      callerSignal?.removeEventListener("abort", abortFromCaller);
      callerListening = false;
    }
  };

  const abortFromCaller = () => {
    controller.abort(callerSignal?.reason);
    clearAuthority();
  };

  const armAuthority = (remainingMs: number): boolean => {
    if (callerSignal?.aborted) {
      abortFromCaller();
      return false;
    }
    if (remainingMs <= 0) {
      controller.abort(timeoutError());
      clearAuthority();
      return false;
    }
    if (callerSignal && !callerListening) {
      callerSignal.addEventListener("abort", abortFromCaller, { once: true });
      callerListening = true;
    }
    if (timeout !== undefined) globalThis.clearTimeout(timeout);
    timeout = globalThis.setTimeout(() => {
      controller.abort(timeoutError());
      clearAuthority();
    }, remainingMs);
    return true;
  };

  armAuthority(timeoutMs);

  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    // Clear the header timer and signal listener immediately once headers arrive so
    // callers that only check response.ok and discard the body do not leak timers.
    clearAuthority();
    const sourceBody = response.body;
    if (!sourceBody) {
      return response;
    }
    // Re-arm bounded timeout and caller abort lazily when the consumer actually
    // pulls the body, and release unconsumed streams on cancel or GC.
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let bodyAuthorityArmed = false;
    const gcToken = {};
    const cleanup = () => {
      clearAuthority();
      unconsumedBodyFinalizer?.unregister(gcToken);
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        if (!bodyAuthorityArmed) {
          bodyAuthorityArmed = true;
          unconsumedBodyFinalizer?.unregister(gcToken);
          if (!armAuthority(deadlineAt - Date.now())) {
            stream.error(controller.signal.reason);
            void sourceBody.cancel(controller.signal.reason).catch(() => {});
            return;
          }
          reader = sourceBody.getReader();
        }
        try {
          const chunk = await reader!.read();
          if (chunk.done) {
            cleanup();
            stream.close();
          } else stream.enqueue(chunk.value);
        } catch (error) {
          cleanup();
          stream.error(controller.signal.aborted ? controller.signal.reason : error);
        }
      },
      cancel(reason) {
        cleanup();
        return reader ? reader.cancel(reason) : sourceBody.cancel(reason);
      },
    }, { highWaterMark: 0 });
    unconsumedBodyFinalizer?.register(body, () => {
      void sourceBody.cancel("response body discarded").catch(() => {});
    }, gcToken);
    const boundedResponse = new Response(body, response);
    Object.defineProperties(boundedResponse, {
      url: { value: response.url },
      redirected: { value: response.redirected },
      type: { value: response.type },
    });
    return boundedResponse;
  } catch (error) {
    clearAuthority();
    throw controller.signal.aborted ? controller.signal.reason : error;
  }
};

export const errorMessageFromResponseText = (text: string, fallback: string): string => {
  const trimmed = text.trim();
  if (!trimmed) return fallback;
  const parsed = safeJsonParse<unknown>(trimmed, null);
  if (parsed && typeof parsed === "object") {
    const detail = (parsed as { detail?: unknown; message?: unknown; error?: unknown }).detail
      ?? (parsed as { message?: unknown }).message
      ?? (parsed as { error?: unknown }).error;
    if (Array.isArray(detail)) {
      return detail.map((item) => {
        if (item && typeof item === "object" && "msg" in item) return String((item as { msg?: unknown }).msg);
        return String(item);
      }).filter(Boolean).join("; ") || fallback;
    }
    if (detail && typeof detail === "object" && "message" in detail) return String(detail.message);
    if (detail != null) return String(detail);
  }
  return trimmed;
};

export const fetchLLMSettings = async (signal?: AbortSignal): Promise<unknown> => {
  const res = await fetchWithTimeout(`${apiBase()}/api/llm/settings`, {
    signal, cache: "no-store",
    headers: authHeaders(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  return res.json();
};

export type DraftModelSelection = import("./capabilities").AgentProviderCapabilities & {
  current_model: string;
  available_models: string[];
  models_source: "configured" | "extension";
  available_permission_modes: import("../stores/types").PermissionMode[];
  config_version: string;
  config_cwd: string;
  feature_flags: NonNullable<import("./capabilities").AgentCapabilitiesPayload["feature_flags"]>;
  composer_commands: import("./capabilities").AgentCapabilityNamedItem[];
};

export const fetchDraftModelSelection = async (workspaceRoot: string, model = "", effort = "", signal?: AbortSignal, configCwd = workspaceRoot): Promise<DraftModelSelection> => {
  const url = safeURL(`${apiBase()}/api/llm/draft-selection`, currentHttpOrigin());
  if (!url) throw new ApiError(400, "Invalid draft model selection URL");
  url.searchParams.set("workspace_root", workspaceRoot);
  if (configCwd) url.searchParams.set("config_cwd", configCwd);
  if (model) url.searchParams.set("model", model);
  if (effort) url.searchParams.set("reasoning_effort", effort);
  const response = await fetchWithTimeout(url.toString(), { cache: "no-store", headers: authHeaders(), signal });
  if (!response.ok) throw new ApiError(response.status, errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json();
};

export interface UploadResponse {
  conversation_id: string;
  file_name: string;
  doc_id: string;
  artifact_id: string;
  attachment: Record<string, unknown>;
  source?: { path: string; name: string; mediaType: string; sizeBytes: number };
}

export interface AttachmentPreviewResponse {
  artifact_id: string;
  conversation_id: string;
  file_name: string;
  media_type: string;
  kind: string;
  size_bytes: number;
  summary: string;
  parse_error: string;
  parse_warning?: string;
  content: string;
  content_chars: number;
  truncated: boolean;
  has_native: boolean;
}

export const fetchAttachmentPreview = async (
  sessionId: string,
  conversationId: string,
  artifactId: string,
  signal?: AbortSignal,
): Promise<AttachmentPreviewResponse> => {
  const url = safeURL(`${apiBase()}/api/attachments/preview`, currentHttpOrigin());
  if (!url) throw new ApiError(400, "Invalid attachment preview URL");
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("conversation_id", conversationId);
  url.searchParams.set("artifact_id", artifactId);
  const res = await fetchWithTimeout(
    url.toString(),
    { headers: authHeaders(), signal },
    { timeoutMessage: "附件预览加载超时，请重试。" },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  return (await res.json()) as AttachmentPreviewResponse;
};

export const fetchAttachmentOriginal = async (
  sessionId: string,
  conversationId: string,
  artifactId: string,
): Promise<Blob> => {
  const url = safeURL(`${apiBase()}/api/attachments/raw`, currentHttpOrigin());
  if (!url) throw new ApiError(400, "Invalid attachment download URL");
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("conversation_id", conversationId);
  url.searchParams.set("artifact_id", artifactId);
  url.searchParams.set("download", "true");
  const response = await fetchWithTimeout(url.toString(), { headers: authHeaders() }, {
    timeoutMessage: "原文件下载超时，请重试。",
  });
  if (!response.ok) {
    throw new ApiError(response.status, errorMessageFromResponseText(await response.text(), response.statusText));
  }
  return response.blob();
};

export const fetchArtifactOriginal = async (
  sessionId: string,
  conversationId: string,
  artifactId: string,
): Promise<Blob> => {
  const url = artifactRawResourceUrlWithToken(artifactId, sessionId, conversationId);
  if (!url) {
    throw new ApiError(400, "缺少产物下载参数");
  }
  const response = await fetchWithTimeout(url, { headers: authHeaders() }, {
    timeoutMessage: "产物下载超时，请重试。",
  });
  if (!response.ok) {
    throw new ApiError(response.status, errorMessageFromResponseText(await response.text(), response.statusText));
  }
  return response.blob();
};

export type AttachmentUploadPhase = "uploading" | "processing";

export interface UploadAttachmentOptions {
  signal?: AbortSignal;
  workspaceRoot?: string;
  onProgress?: (percent: number, phase: AttachmentUploadPhase) => void;
}

const abortError = (): Error => {
  if (typeof DOMException !== "undefined") {
    return new DOMException("附件上传已取消。", "AbortError");
  }
  const error = new Error("附件上传已取消。");
  error.name = "AbortError";
  return error;
};

const uploadAttachmentWithXhr = (
  url: string,
  form: FormData,
  options: UploadAttachmentOptions,
): Promise<UploadResponse> => new Promise((resolve, reject) => {
  const xhr = new XMLHttpRequest();
  let settled = false;
  const callerSignal = options.signal;

  const cleanup = () => {
    callerSignal?.removeEventListener("abort", abortFromCaller);
  };
  const finish = (callback: () => void) => {
    if (settled) return;
    settled = true;
    cleanup();
    callback();
  };
  const abortFromCaller = () => {
    xhr.abort();
    finish(() => reject(abortError()));
  };

  xhr.open("POST", url, true);
  xhr.timeout = LONG_HTTP_TIMEOUT_MS;
  const headers = new Headers(authHeaders());
  headers.forEach((value, key) => xhr.setRequestHeader(key, value));

  xhr.upload.addEventListener("progress", (event) => {
    if (!event.lengthComputable || event.total <= 0) return;
    const percent = Math.max(0, Math.min(100, Math.round((event.loaded / event.total) * 100)));
    options.onProgress?.(percent, "uploading");
  });
  xhr.upload.addEventListener("load", () => {
    options.onProgress?.(100, "processing");
  });
  xhr.addEventListener("load", () => {
    finish(() => {
      const responseText = String(xhr.responseText || "");
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ApiError(
          xhr.status || 500,
          errorMessageFromResponseText(responseText, xhr.statusText || "附件上传失败"),
        ));
        return;
      }
      const parsed = safeJsonParse<UploadResponse | undefined>(responseText, undefined);
      if (parsed === undefined) {
        reject(new ApiError(500, "附件上传响应无效，请重试。"));
        return;
      }
      resolve(parsed);
    });
  });
  xhr.addEventListener("error", () => {
    finish(() => reject(new Error("附件上传失败，请检查连接后重试。")));
  });
  xhr.addEventListener("timeout", () => {
    finish(() => reject(new Error("附件上传超时，请检查连接后重试。")));
  });
  xhr.addEventListener("abort", () => {
    finish(() => reject(abortError()));
  });

  if (callerSignal?.aborted) {
    abortFromCaller();
    return;
  }
  callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  options.onProgress?.(0, "uploading");
  xhr.send(form);
});

export const uploadAttachment = async (
  sessionId: string,
  conversationId: string,
  file: File,
  options: UploadAttachmentOptions = {},
): Promise<UploadResponse> => {
  const form = new FormData();
  form.append("file", file);
  const url = safeURL(`${apiBase()}/api/uploads`, currentHttpOrigin());
  if (!url) throw new ApiError(400, "Invalid attachment upload URL");
  url.searchParams.set("session_id", sessionId);
  if (conversationId.trim()) url.searchParams.set("conversation_id", conversationId.trim());
  if (options.workspaceRoot?.trim()) url.searchParams.set("workspace_root", options.workspaceRoot.trim());

  if (typeof XMLHttpRequest !== "undefined") {
    return uploadAttachmentWithXhr(url.toString(), form, options);
  }

  options.onProgress?.(0, "uploading");
  const res = await fetchWithTimeout(
    url.toString(),
    { method: "POST", body: form, headers: authHeaders(), signal: options.signal },
    {
      timeoutMs: LONG_HTTP_TIMEOUT_MS,
      timeoutMessage: "附件上传超时，请检查连接后重试。",
    },
  );
  options.onProgress?.(100, "processing");
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  return (await res.json()) as UploadResponse;
};

export interface DeleteUploadOptions {
  workspaceRoot?: string;
  queuedMessageId?: string;
}

export const deleteUploadedAttachment = async (
  sessionId: string,
  conversationId: string,
  artifactId: string,
  options: DeleteUploadOptions = {},
): Promise<{ deleted?: boolean; artifact_id?: string }> => {
  const cleanSession = sessionId.trim();
  const cleanConversation = conversationId.trim();
  const cleanArtifact = artifactId.trim();
  if (!cleanSession || !cleanConversation || !cleanArtifact) return { deleted: false };
  const url = safeURL(`${apiBase()}/api/uploads/${encodeURIComponent(cleanArtifact)}`, currentHttpOrigin());
  if (!url) throw new ApiError(400, "Invalid attachment delete URL");
  url.searchParams.set("session_id", cleanSession);
  url.searchParams.set("conversation_id", cleanConversation);
  if (options.workspaceRoot?.trim()) url.searchParams.set("workspace_root", options.workspaceRoot.trim());
  if (options.queuedMessageId) url.searchParams.set("queued_message_id", options.queuedMessageId);
  const res = await fetchWithTimeout(
    url.toString(),
    { method: "DELETE", headers: authHeaders() },
    { timeoutMs: 15_000, timeoutMessage: "删除附件超时。" },
  );
  if (!res.ok) {
    if (res.status === 404) return { deleted: false, artifact_id: cleanArtifact };
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  return (await res.json().catch(() => ({ deleted: true }))) as { deleted?: boolean; artifact_id?: string };
};

export interface GoalImageAttachmentInput {
  artifact_id?: string;
  filename?: string;
  media_type?: string;
  data_url?: string;
  url?: string;
  contents_base64?: string;
}

export interface GoalPastedTextAttachmentInput {
  artifact_id?: string;
  filename?: string;
  contents_base64?: string;
  content?: string;
}

export interface GoalMaterializeRequest {
  session_id: string;
  conversation_id: string;
  objective: string;
  image_attachments: GoalImageAttachmentInput[];
  pasted_text_attachments: GoalPastedTextAttachmentInput[];
}

export interface GoalMaterializeResponse {
  objective: string;
  attachment_directory: string | null;
}

export interface GoalResolveRequest {
  session_id: string;
  conversation_id: string;
  objective: string;
}

export interface GoalResolveResponse {
  objective: string;
  materialized: boolean;
  path: string | null;
}

export interface GoalCleanupRequest {
  session_id: string;
  conversation_id: string;
  attachment_directory: string;
}

export const materializeGoalAttachments = async (
  payload: GoalMaterializeRequest,
): Promise<GoalMaterializeResponse> => {
  const res = await fetchWithTimeout(
    `${apiBase()}/api/goal-attachments/materialize`,
    {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    },
    { timeoutMessage: "准备目标附件超时，请重试。" },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  return (await res.json()) as GoalMaterializeResponse;
};

export const resolveGoalObjectiveFile = async (
  payload: GoalResolveRequest,
): Promise<GoalResolveResponse> => {
  const res = await fetchWithTimeout(
    `${apiBase()}/api/goal-attachments/resolve`,
    {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    },
    { timeoutMessage: "读取目标正文超时，请重试。" },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  return (await res.json()) as GoalResolveResponse;
};

export const cleanupGoalAttachmentDirectory = async (
  payload: GoalCleanupRequest,
): Promise<{ removed: boolean }> => {
  const res = await fetchWithTimeout(
    `${apiBase()}/api/goal-attachments/cleanup`,
    {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  return (await res.json()) as { removed: boolean };
};

export interface ConversationSearchOccurrenceItem {
  turnId?: string;
  itemId?: string;
  messageId?: string;
  snippet: string;
  snippetMatchRange?: { start: number; end: number };
  turnCursor?: string;
}

export interface ConversationSearchOccurrencesResponse {
  data: ConversationSearchOccurrenceItem[];
  nextCursor: string | null;
}

export const MAX_CONVERSATION_SEARCH_OCCURRENCES_LIMIT = 200;

export const searchConversationOccurrences = async (
  conversationId: string,
  options: {
    sessionId: string;
    query: string;
    caseSensitive?: boolean;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<ConversationSearchOccurrencesResponse> => {
  const url = new URL(`${apiBase()}/api/conversations/${encodeURIComponent(conversationId)}/search-occurrences`);
  url.searchParams.set("session_id", options.sessionId);
  url.searchParams.set("query", options.query);
  if (options.caseSensitive) url.searchParams.set("case_sensitive", "true");
  if (options.cursor) url.searchParams.set("cursor", options.cursor);
  if (typeof options.limit === "number" && options.limit > 0) {
    url.searchParams.set(
      "limit",
      String(Math.max(1, Math.min(Math.floor(options.limit), MAX_CONVERSATION_SEARCH_OCCURRENCES_LIMIT))),
    );
  }
  const res = await fetchWithTimeout(url, {
    headers: authHeaders(),
    signal: options.signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(res.status, errorMessageFromResponseText(text, res.statusText));
  }
  const payload = (await res.json()) as {
    data?: ConversationSearchOccurrenceItem[];
    nextCursor?: string | null;
    next_cursor?: string | null;
  };
  return {
    data: Array.isArray(payload?.data) ? payload.data : [],
    nextCursor: typeof payload?.nextCursor === "string"
      ? payload.nextCursor
      : (typeof payload?.next_cursor === "string" ? payload.next_cursor : null),
  };
};
