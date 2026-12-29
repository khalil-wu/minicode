import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../../protocol/workspace-owner";
import { runtime } from "../../desktop/runtime";
import { normalizeLspLocations, type LspLocationEntry } from "./lsp-locations";

export type LspNavMethod = "definition" | "typeDefinition" | "implementation" | "references";
export type FileViewerLspStatus = "ready" | "indexing" | "paused" | "unavailable" | "unsupported";
export type LspQueryStatus =
  | "success"
  | "unconfigured"
  | "incomplete"
  | "paused"
  | "unavailable"
  | "unsupported"
  | "timeout"
  | "cancelled"
  | "error";

const BACKEND_BUILTIN_LSP_LANGUAGES = new Set([
  "python",
  "yaml",
  "c",
  "cpp",
  "go",
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "java",
  "kotlin",
  "swift",
  "latex",
]);

export function getLanguageServerMode(language: string): "backend" | "unsupported" {
  const normalized = (language || "").trim().toLowerCase();
  if (BACKEND_BUILTIN_LSP_LANGUAGES.has(normalized)) return "backend";
  return "unsupported";
}

let viewerLspRevision = 1;
const VIEWER_LSP_CLIENT_ID = `file-viewer-lsp-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2, 10)}`;
const FALLBACK_WINDOW_INSTANCE_ID = `viewer-win-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2, 10)}`;
const FALLBACK_WINDOW_BINDING_TOKEN = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
  ? crypto.randomUUID()
  : `viewer-bind-${Math.random().toString(36).slice(2)}-${Date.now()}`;

export function resolveEditorLanguageWindowIdentity(): {
  windowOwnerId: string;
  windowInstanceId: string;
  windowBindingToken: string;
} {
  const rt = runtime();
  return {
    windowOwnerId: rt?.windowOwnerId || "primary",
    windowInstanceId: rt?.windowInstanceId || FALLBACK_WINDOW_INSTANCE_ID,
    windowBindingToken: rt?.windowBindingToken || FALLBACK_WINDOW_BINDING_TOKEN,
  };
}

export interface LspServerStatusProbe {
  status: FileViewerLspStatus | null;
  reason?: string;
  serverId?: string;
  capabilities?: Record<string, unknown> | null;
}

export async function probeFileViewerLspStatus(options: {
  workspaceRoot: string;
  language: string;
  signal?: AbortSignal;
}): Promise<LspServerStatusProbe> {
  const mode = getLanguageServerMode(options.language);
  if (mode === "unsupported") {
    return { status: "unsupported", reason: "unsupported_language", capabilities: {} };
  }
  if (!options.workspaceRoot) {
    return { status: null };
  }
  const url = new URL("/api/workspace/language/status", apiBase());
  url.searchParams.set("workspace_root", options.workspaceRoot);
  url.searchParams.set("language", options.language);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  try {
    const response = await fetchWithTimeout(url, {
      method: "GET",
      headers: authHeaders(),
      signal: options.signal,
    });
    if (!response.ok) {
      return { status: null };
    }
    const payload = (await response.json()) as {
      status?: unknown;
      reason?: unknown;
      server_id?: unknown;
      capabilities?: unknown;
    };
    const rawStatus = typeof payload?.status === "string" ? payload.status : "";
    if (
      rawStatus === "ready"
      || rawStatus === "paused"
      || rawStatus === "unavailable"
      || rawStatus === "unsupported"
      || rawStatus === "indexing"
    ) {
      return {
        status: rawStatus,
        reason: typeof payload.reason === "string" ? payload.reason : undefined,
        serverId: typeof payload.server_id === "string" ? payload.server_id : undefined,
        capabilities: payload.capabilities && typeof payload.capabilities === "object"
          ? (payload.capabilities as Record<string, unknown>)
          : null,
      };
    }
    return { status: null };
  } catch {
    return { status: null };
  }
}

export interface LspQueryOutcome {
  ok: boolean;
  status: LspQueryStatus;
  locations: LspLocationEntry[];
  disabled?: boolean;
  disabledReason?: string;
  error?: string;
  warning?: string;
  capabilities?: Record<string, unknown>;
  engine?: "backend_lsp";
}

function parseErrorDetailPayload(bodyText: string): { status?: string; code?: string; message?: string } {
  try {
    const parsed = JSON.parse(bodyText) as { detail?: unknown };
    if (parsed && typeof parsed === "object" && parsed.detail && typeof parsed.detail === "object") {
      const detail = parsed.detail as Record<string, unknown>;
      return {
        status: typeof detail.status === "string" ? detail.status : undefined,
        code: typeof detail.code === "string" ? detail.code : undefined,
        message: typeof detail.message === "string" ? detail.message : undefined,
      };
    }
  } catch {
    // Not structured JSON error detail.
  }
  return {};
}

export async function queryFileViewerLsp(options: {
  workspaceRoot: string;
  filePath: string;
  content: string;
  language: string;
  method: LspNavMethod;
  line: number;
  character: number;
  symbolName?: string;
  signal?: AbortSignal;
}): Promise<LspQueryOutcome> {
  if (options.signal?.aborted) {
    return { ok: false, status: "cancelled", locations: [], engine: "backend_lsp" };
  }

  const mode = getLanguageServerMode(options.language);
  if (mode === "unsupported") {
    return {
      ok: false,
      status: "unsupported",
      locations: [],
      engine: "backend_lsp",
      error: `This action is not supported for ${options.language || "this file"}.`,
    };
  }

  const url = new URL("/api/workspace/language", apiBase());
  url.searchParams.set("workspace_root", options.workspaceRoot);
  const requestOwner = workspaceRequestOwner();
  appendWorkspaceOwner(url, requestOwner);

  const identity = resolveEditorLanguageWindowIdentity();
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-minicode-window-binding-token": identity.windowBindingToken,
  };

  try {
    const response = await fetchWithTimeout(url, {
      method: "POST",
      headers: authHeaders(headers),
      signal: options.signal,
      body: JSON.stringify({
        window_owner_id: identity.windowOwnerId,
        window_instance_id: identity.windowInstanceId,
        client_id: VIEWER_LSP_CLIENT_ID,
        snapshot_revision: ++viewerLspRevision,
        method: options.method,
        documents: [
          {
            document_id: `viewer:${options.filePath}`,
            model_version: 1,
            path: options.filePath,
            content: options.content,
            language: options.language,
          },
        ],
        line: Math.max(0, options.line - 1),
        character: Math.max(0, options.character),
      }),
    });
    if (options.signal?.aborted) {
      return { ok: false, status: "cancelled", locations: [], engine: "backend_lsp" };
    }
    if (!response.ok) {
      const text = await response.text();
      const structured = parseErrorDetailPayload(text);
      const message = structured.message || errorMessageFromResponseText(text, response.statusText);
      const status: LspQueryStatus =
        structured.status === "timeout" || response.status === 504
          ? "timeout"
          : structured.status === "unavailable" || response.status === 503
            ? "unavailable"
            : structured.status === "unsupported" || response.status === 422
              ? "unsupported"
              : "error";
      return {
        ok: false,
        status,
        locations: [],
        engine: "backend_lsp",
        error: message,
      };
    }
    const payload = (await response.json()) as {
      result?: unknown;
      capabilities?: Record<string, unknown>;
      status?: string;
      disabled?: boolean;
      disabled_reason?: string;
      cancelled?: boolean;
      cancelled_reason?: string;
    };
    if (options.signal?.aborted) {
      return { ok: false, status: "cancelled", locations: [], engine: "backend_lsp" };
    }
    if (payload.disabled || payload.status === "paused") {
      return {
        ok: false,
        status: "paused",
        locations: [],
        disabled: true,
        disabledReason: payload.disabled_reason,
        engine: "backend_lsp",
        capabilities: payload.capabilities,
        error: payload.disabled_reason || `Code Navigation is paused for ${options.language}.`,
      };
    }
    if (payload.cancelled) {
      return {
        ok: false,
        status: "cancelled",
        locations: [],
        engine: "backend_lsp",
        capabilities: payload.capabilities,
        error: payload.cancelled_reason,
      };
    }
    if (payload.status === "unsupported") {
      return {
        ok: false,
        status: "unsupported",
        locations: [],
        engine: "backend_lsp",
        capabilities: payload.capabilities,
        error: `This action (${options.method}) is not supported by the ${options.language} language server.`,
      };
    }
    const lines = options.content.split(/\r?\n/);
    const locations = normalizeLspLocations(
      payload.result,
      options.workspaceRoot,
      options.filePath,
      lines,
      options.symbolName,
    );
    const resolvedStatus: LspQueryStatus =
      payload.status === "unconfigured"
        ? "unconfigured"
        : payload.status === "incomplete"
          ? "incomplete"
          : "success";
    return {
      ok: true,
      status: resolvedStatus,
      engine: "backend_lsp",
      capabilities: payload.capabilities,
      ...(resolvedStatus === "unconfigured"
        ? { warning: "References may be missing because this file isn't part of a configured project." }
        : resolvedStatus === "incomplete"
          ? { warning: "The language server reported a problem. Results may be incomplete." }
          : {}),
      locations,
    };
  } catch (reason) {
    if (
      options.signal?.aborted
      || (reason instanceof Error && reason.name === "AbortError")
    ) {
      return {
        ok: false,
        status: "cancelled",
        locations: [],
        engine: "backend_lsp",
      };
    }
    const isTimeout = reason instanceof Error && /timeout|timed out/i.test(reason.message);
    return {
      ok: false,
      status: isTimeout ? "timeout" : "error",
      locations: [],
      engine: "backend_lsp",
      error: reason instanceof Error ? reason.message : String(reason),
    };
  }
}
