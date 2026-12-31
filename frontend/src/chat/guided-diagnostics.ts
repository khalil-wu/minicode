import { z } from "zod";
import type { StructuredTurnError } from "./turn-error-registry";
import { stringifyErrorField } from "./error-diagnostics";

/**
 * Codex guided diagnostics: deterministic local rules over the visible error
 * and app-provided details. Ported from the desktop renderer (`OJNr` module)
 * so the category, evidence signal, sanitized evidence, failure context and
 * diagnostic handoff stay byte-for-byte compatible with Codex's copy.
 *
 * The desktop supplies only the public status response. All matching stays local.
 */

export type GuidedDiagnosticCategory =
  | "network"
  | "auth"
  | "permissions"
  | "workspace_setup"
  | "sandbox_approval"
  | "quota_rate_limit"
  | "platform_incident"
  | "unknown";

export type GuidedDiagnosticSignal =
  | "sandbox_blocked_operation"
  | "approval_missing"
  | "http_401_unauthorized"
  | "expired_or_invalid_token"
  | "session_refresh_failed"
  | "account_mismatch"
  | "http_403_forbidden"
  | "permission_denied"
  | "access_missing"
  | "dns_host_lookup_failure"
  | "timeout"
  | "connection_failure"
  | "blocked_host"
  | "http_429_too_many_requests"
  | "rate_limit"
  | "quota_usage_limit"
  | "missing_repo"
  | "missing_dependency"
  | "unsupported_environment"
  | "platform_incident";

export type GuidedDiagnosticConfidence = "high" | "medium" | "low";

export interface GuidedDiagnosticClassification {
  category: GuidedDiagnosticCategory;
  confidence: GuidedDiagnosticConfidence;
  matchedSignal: GuidedDiagnosticSignal | null;
}

export type GuidedDiagnosticStatusSignal =
  | { type: "unavailable" }
  | { type: "no_matching_incident" }
  | { type: "active_incident"; incidentNames: string[] }
  | { type: "skipped"; reason: "missing_failure_time" };

export interface GuidedFailureContext {
  userId: string | null;
  accountId: string | null;
  organizationId: string | null;
  source: string | null;
  stage: string | null;
  httpStatusCode: number | null;
  errorCode: string | null;
  requestedModel: string | null;
  provider: string | null;
  sandboxMode: string | null;
  approvalMode: string | null;
}

export interface GuidedDiagnosticContext {
  conversationId: string | null;
  messageId: string | null;
  occurredAt: Date | null;
  requestId: string | null;
  surface: "codex";
  turnId: string | null;
}

export interface GuidedDiagnosis extends GuidedDiagnosticClassification {
  failureContext: GuidedFailureContext;
  additionalDetailsChecked: boolean;
  sanitizedEvidence: string;
  statusSignal: GuidedDiagnosticStatusSignal;
  context: GuidedDiagnosticContext;
}

export interface GuidedDiagnosticSupportItem {
  /** Message id (`guidedDiagnostics.support.*`). */
  id: string;
  isAvailable: boolean;
  values: Record<string, string | number>;
}

interface SignalRule {
  type: GuidedDiagnosticSignal;
  pattern: RegExp;
  specificity: number;
}

interface CategoryRule {
  category: Exclude<GuidedDiagnosticCategory, "platform_incident" | "unknown">;
  confidence: GuidedDiagnosticConfidence;
  signals: SignalRule[];
}

/** Same ordering and specificity scoring as Codex's `OJNr` classifier. */
const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    category: "sandbox_approval",
    confidence: "high",
    signals: [
      { type: "sandbox_blocked_operation", pattern: /\bsandbox\b[^\n]{0,80}\b(?:blocked|denied|not permitted|permission denied)\b|blocked by (?:sandbox|policy)/i, specificity: 150 },
      { type: "sandbox_blocked_operation", pattern: /operation not permitted/i, specificity: 60 },
      { type: "approval_missing", pattern: /approval required|missing approval|requires approval/i, specificity: 140 },
    ],
  },
  {
    category: "auth",
    confidence: "high",
    signals: [
      { type: "http_401_unauthorized", pattern: /\b401\b|unauthori[sz]ed/i, specificity: 130 },
      { type: "expired_or_invalid_token", pattern: /(?:expired|invalid)\s+(?:(?:access|refresh|id)\s+)?token|token\s+(?:has\s+)?expired|invalid_api_key/i, specificity: 140 },
      { type: "session_refresh_failed", pattern: /failed refresh|refresh token|sign in/i, specificity: 120 },
      { type: "account_mismatch", pattern: /account mismatch|wrong account/i, specificity: 120 },
    ],
  },
  {
    category: "permissions",
    confidence: "high",
    signals: [
      { type: "http_403_forbidden", pattern: /\b403\b|forbidden/i, specificity: 130 },
      { type: "permission_denied", pattern: /rbac|missing workspace access/i, specificity: 140 },
      { type: "permission_denied", pattern: /permission denied/i, specificity: 120 },
      { type: "access_missing", pattern: /access denied/i, specificity: 120 },
      { type: "access_missing", pattern: /not allowed|requires[^\n]{0,80}access/i, specificity: 110 },
    ],
  },
  {
    category: "network",
    confidence: "medium",
    signals: [
      { type: "dns_host_lookup_failure", pattern: /enotfound|getaddrinfo/i, specificity: 140 },
      { type: "dns_host_lookup_failure", pattern: /\bdns\b/i, specificity: 60 },
      { type: "timeout", pattern: /timed? out|timeout|deadline has elapsed/i, specificity: 110 },
      { type: "connection_failure", pattern: /econnreset|econnrefused|enetunreach|os error 51/i, specificity: 140 },
      { type: "connection_failure", pattern: /network error|network is unreachable|network unreachable|fetch failed/i, specificity: 80 },
      { type: "blocked_host", pattern: /certificate/i, specificity: 120 },
      { type: "blocked_host", pattern: /blocked host/i, specificity: 110 },
      { type: "blocked_host", pattern: /proxy|vpn/i, specificity: 60 },
    ],
  },
  {
    category: "quota_rate_limit",
    confidence: "high",
    signals: [
      { type: "http_429_too_many_requests", pattern: /\b429\b|too many requests/i, specificity: 130 },
      { type: "rate_limit", pattern: /rate limit|rate_limit|rate-limit/i, specificity: 120 },
      { type: "quota_usage_limit", pattern: /quota|usage limit|limit exceeded/i, specificity: 110 },
    ],
  },
  {
    category: "workspace_setup",
    confidence: "medium",
    signals: [
      { type: "missing_repo", pattern: /missing repo|repository [^\n]{0,120}not found|not a git repository/i, specificity: 120 },
      { type: "missing_dependency", pattern: /missing dependency|module not found|command not found/i, specificity: 120 },
      { type: "unsupported_environment", pattern: /unsupported environment|config [^\n]{0,120}missing|enoent/i, specificity: 80 },
    ],
  },
];

/**
 * Deterministic local classification, matching Codex `OJNr.J`. The ChatGPT
 * surface drops workspace and sandbox rules; MiniCode always renders the
 * Codex surface.
 */
export function classifyGuidedDiagnostic(
  errorMessage: string,
  additionalDetails = "",
  surface: "codex" | "chatgpt" = "codex",
): GuidedDiagnosticClassification {
  const input = [errorMessage, additionalDetails ?? ""].map((part) => part.slice(0, 32768)).join("\n");
  let best: { rule: CategoryRule; signal: SignalRule } | null = null;
  for (const rule of CATEGORY_RULES) {
    if (surface === "chatgpt" && (rule.category === "workspace_setup" || rule.category === "sandbox_approval")) continue;
    for (const signal of rule.signals) {
      if (signal.pattern.test(input) && (best === null || signal.specificity > best.signal.specificity)) {
        best = { rule, signal };
      }
    }
  }
  return best
    ? { category: best.rule.category, confidence: best.rule.confidence, matchedSignal: best.signal.type }
    : { category: "unknown", confidence: "low", matchedSignal: null };
}

// ── Sanitized evidence (Codex `OJNr.A`) ─────────────────────────────────────

const EMAIL_LIKE = /(?:"[^"\r\n]+"|[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-])(?:@|%40|\\u0040)/iu;
const ABSOLUTE_PATH_LIKE = /(?:^|[\s"'`(<=>:,])(?:file:\/\/|[a-z]:[\\/]|\\|\/(?!\/)|~[\\/]|\.{1,2}[\\/]|(?:[a-z]%3a)?%(?:2f|5c))/iu;
const RELATIVE_PATH_LIKE = /(?:^|[\s"'`(<=>,])[\p{L}\p{N}_.-]+[\\/](?!\/)/iu;
const SECRET_KEY = String.raw`(?:authorization|token|secret|api[_-]?key|access[_-]?key|cookie|password|passwd|pwd|passcode|credential|private[_-]?key|otp|database[_-]?url|db[_-]?url|postgres[_-]?url|redis[_-]?url|mongodb[_-]?uri)`;
const JSON_DOUBLE_SECRET = new RegExp(String.raw`"([^"]*${SECRET_KEY}[^"]*)"\s*:\s*"(?:\\.|[^"\\])*"`, "gi");
const JSON_SINGLE_SECRET = new RegExp(String.raw`'([^']*${SECRET_KEY}[^']*)'\s*:\s*'(?:\\.|[^'\\])*'`, "gi");
const ENV_ASSIGN_SECRET = new RegExp(String.raw`\b([A-Z0-9_-]*${SECRET_KEY}[A-Z0-9_-]*)\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+)`, "gi");
const HEADER_SECRET = new RegExp(String.raw`\b(?!Authorization\s*:|Cookie\s*:)[A-Z0-9_-]*${SECRET_KEY}[A-Z0-9_-]*\s*:\s*[^\n]+`, "gi");
const QUERY_SECRET = new RegExp(String.raw`\b([A-Z0-9_-]*${SECRET_KEY}[A-Z0-9_-]*)=([^&\s]+)`, "gi");
const URL_CREDENTIALS = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#:"<>]*:[^\s/?#"<>]*@/g;
const URL_CREDENTIALS_TRUNCATED = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#:"<>]*:[^\s/?#"<>]*$/g;
const TRUNCATED_DOUBLE_QUOTE_SECRET = new RegExp(String.raw`((?:"[^"\r\n]*${SECRET_KEY}[^"\r\n]*"|'[^'\r\n]*${SECRET_KEY}[^'\r\n]*'|\b[A-Z0-9_-]*${SECRET_KEY}[A-Z0-9_-]*\b)\s*[:=]\s*)"(?:\\[\s\S]|[^"\\])*\\?$`, "i");
const TRUNCATED_SINGLE_QUOTE_SECRET = new RegExp(String.raw`((?:"[^"\r\n]*${SECRET_KEY}[^"\r\n]*"|'[^'\r\n]*${SECRET_KEY}[^'\r\n]*'|\b[A-Z0-9_-]*${SECRET_KEY}[A-Z0-9_-]*\b)\s*[:=]\s*)'(?:\\[\s\S]|[^'\\])*\\?$`, "i");
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]*/g;

/** Reduces a user-visible error to the bounded, redacted evidence string. */
export function sanitizeGuidedDiagnosticEvidence(input: string): string {
  const slice = input.slice(0, 4096);
  const truncated = input.length > slice.length;
  let text = slice;
  if (truncated) {
    text = text
      .replace(TRUNCATED_DOUBLE_QUOTE_SECRET, '$1"[redacted_secret]"')
      .replace(TRUNCATED_SINGLE_QUOTE_SECRET, "$1'[redacted_secret]'")
      .replace(URL_CREDENTIALS_TRUNCATED, "$1[redacted_secret]");
  }
  text = text
    .replace(URL_CREDENTIALS, "$1[redacted_secret]@")
    .replace(PRIVATE_KEY_BLOCK, "[redacted_private_key]")
    .replace(/\bAuthorization:\s*Bearer\s+[^\s]+/gi, "Authorization: Bearer [redacted_bearer_token]")
    .replace(/\bAuthorization:(?![ \t]*Bearer\b)[^\n]+/gi, "Authorization: [redacted_secret]")
    .replace(/\bBearer\s+[^\s]+/gi, "Bearer [redacted_bearer_token]")
    .replace(/\bCookie:\s*[^\n]+/gi, "Cookie: [redacted_cookie]")
    .replace(JSON_DOUBLE_SECRET, '"$1": "[redacted_secret]"')
    .replace(JSON_SINGLE_SECRET, "'$1': '[redacted_secret]'")
    .replace(ENV_ASSIGN_SECRET, "$1=[redacted_secret]")
    .replace(HEADER_SECRET, (match) => `${match.slice(0, match.indexOf(":"))}: [redacted_secret]`)
    .replace(QUERY_SECRET, "$1=[redacted_secret]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted_api_key]");
  const evidence = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => (EMAIL_LIKE.test(line) || ABSOLUTE_PATH_LIKE.test(line) || RELATIVE_PATH_LIKE.test(line)
      ? "[redacted_private_details]"
      : line))
    .slice(0, 5)
    .join("\n");
  return evidence.length <= 700 ? evidence : `${evidence.slice(0, 700)}\u2026`;
}

// ── Failure context (Codex `No32.Y` + `fBHX.s`) ─────────────────────────────

function sanitizeIdentifier(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(trimmed) && !/^sk-/i.test(trimmed) ? trimmed : null;
}

function sanitizeStatusCode(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

export function sanitizeGuidedFailureContext(raw: Partial<GuidedFailureContext> = {}): GuidedFailureContext {
  return {
    userId: sanitizeIdentifier(raw.userId),
    accountId: sanitizeIdentifier(raw.accountId),
    organizationId: sanitizeIdentifier(raw.organizationId),
    source: raw.source ?? null,
    stage: raw.stage ?? null,
    httpStatusCode: sanitizeStatusCode(raw.httpStatusCode),
    errorCode: sanitizeIdentifier(raw.errorCode),
    requestedModel: sanitizeIdentifier(raw.requestedModel),
    provider: raw.provider ?? null,
    sandboxMode: raw.sandboxMode ?? null,
    approvalMode: raw.approvalMode ?? null,
  };
}

export function guidedApprovalMode(value: unknown): string | null {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase().replace(/_/g, "-");
    if (normalized === "on-request") return "on_request";
    if (normalized === "untrusted" || normalized === "never") return normalized;
    return null;
  }
  if (value && typeof value === "object") return "granular";
  return null;
}

export function guidedSandboxMode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  switch (value.trim()) {
    case "read-only":
    case "readOnly": return "readOnly";
    case "workspace-write":
    case "workspaceWrite": return "workspaceWrite";
    case "danger-full-access":
    case "dangerFullAccess": return "dangerFullAccess";
    case "external-sandbox":
    case "externalSandbox": return "externalSandbox";
    default: return null;
  }
}

const ERROR_INFO_OBJECT_FIELDS: ReadonlyArray<[string, string | null]> = [
  ["httpConnectionFailed", "connection"],
  ["responseStreamConnectionFailed", "connection"],
  ["responseStreamDisconnected", "response_stream"],
  ["responseTooManyFailedAttempts", null],
  ["activeTurnNotSteerable", null],
];

function statusCodeFromErrorInfo(info: unknown): number | null {
  if (!info || typeof info !== "object") return null;
  const record = info as Record<string, unknown>;
  for (const [field] of ERROR_INFO_OBJECT_FIELDS) {
    const value = record[field];
    if (value && typeof value === "object") {
      const nested = sanitizeStatusCode((value as Record<string, unknown>).httpStatusCode);
      if (nested !== null) return nested;
    }
  }
  return sanitizeStatusCode(record.httpStatusCode);
}

/** Mirrors Codex's turn failure-context builder (`fBHX.s`). */
export function guidedFailureContextFromTurnError(options: {
  turnError?: StructuredTurnError | null;
  requestedModel?: unknown;
  sandboxMode?: unknown;
  approvalMode?: unknown;
  provider?: unknown;
}): GuidedFailureContext {
  let errorCode: string | null = null;
  let stage = "turn_execution";
  const info = options.turnError?.codexErrorInfo;
  if (typeof info === "string" && info.trim()) {
    errorCode = info.trim();
  } else if (info && typeof info === "object" && !Array.isArray(info)) {
    const record = info as Record<string, unknown>;
    for (const [field, stageOverride] of ERROR_INFO_OBJECT_FIELDS) {
      if (field in record) {
        errorCode = field;
        if (stageOverride) stage = stageOverride;
        break;
      }
    }
  }
  return sanitizeGuidedFailureContext({
    source: "codex_turn",
    stage,
    httpStatusCode: statusCodeFromErrorInfo(info),
    errorCode,
    requestedModel: typeof options.requestedModel === "string" ? options.requestedModel : null,
    provider: options.provider === "openai" ? "openai" : null,
    sandboxMode: guidedSandboxMode(options.sandboxMode),
    approvalMode: guidedApprovalMode(options.approvalMode),
  });
}

// ── Diagnosis + support items ───────────────────────────────────────────────

// Codex 26.1218.102019, webview 509236 (OJNr.C). Invalid summaries are
// unavailable, distinct from a valid summary with no matching active incident.
const statusSummary = z.object({
  incidents: z.array(z.object({
    name: z.string().catch("OpenAI incident"),
    status: z.enum(["investigating", "identified", "monitoring", "resolved"]),
    created_at: z.iso.datetime({ offset: true }),
    impact: z.string().catch(""),
    components: z.array(z.object({ name: z.string().catch("") })).catch([]),
  })),
});

const statusKeywords: Record<GuidedDiagnosticCategory, string[]> = {
  auth: ["auth", "login", "sign in", "signin", "session", "codex"],
  network: ["api", "platform", "gateway", "network", "codex"],
  quota_rate_limit: ["codex", "api", "rate limit", "quota", "usage"],
  permissions: ["codex", "chatgpt"],
  workspace_setup: ["codex", "chatgpt"],
  sandbox_approval: ["codex", "chatgpt"],
  platform_incident: ["codex", "api", "chatgpt", "platform"],
  unknown: ["codex", "api", "chatgpt", "platform"],
};

export function matchGuidedStatus(body: unknown, category: GuidedDiagnosticCategory, occurredAt: Date): GuidedDiagnosticStatusSignal {
  const result = statusSummary.safeParse(body);
  const time = occurredAt.getTime();
  if (!result.success || !Number.isFinite(time)) return { type: "unavailable" };
  const incidentNames = result.data.incidents.filter((incident) => {
    if (incident.status === "resolved" || Date.parse(incident.created_at) - 900_000 > time) return false;
    const text = [incident.name, incident.impact, ...incident.components.map((item) => item.name)].join(" ").toLowerCase();
    return statusKeywords[category].some((word) => text.includes(word));
  }).map((incident) => incident.name).filter((name) => name.trim().length > 0);
  return incidentNames.length ? { type: "active_incident", incidentNames } : { type: "no_matching_incident" };
}

export async function buildGuidedDiagnosis(input: {
  readStatus?: () => Promise<unknown>;
  errorMessage: string;
  additionalDetails?: string;
  failureContext?: Partial<GuidedFailureContext>;
  context: GuidedDiagnosticContext;
}): Promise<GuidedDiagnosis> {
  const classification = classifyGuidedDiagnostic(input.errorMessage, input.additionalDetails ?? "", input.context.surface);
  const additionalDetails = input.additionalDetails ?? "";
  const { occurredAt } = input.context;
  let statusSignal: GuidedDiagnosticStatusSignal;
  if (!occurredAt || !Number.isFinite(occurredAt.getTime())) {
    statusSignal = { type: "skipped", reason: "missing_failure_time" };
  } else {
    try {
      statusSignal = matchGuidedStatus(await input.readStatus?.(), classification.category, occurredAt);
    } catch {
      statusSignal = { type: "unavailable" };
    }
  }
  return {
    ...(classification.category === "unknown" && statusSignal.type === "active_incident"
      ? { category: "platform_incident" as const, confidence: "medium" as const, matchedSignal: null }
      : classification),
    failureContext: sanitizeGuidedFailureContext(input.failureContext),
    additionalDetailsChecked: additionalDetails.trim().length > 0,
    sanitizedEvidence: sanitizeGuidedDiagnosticEvidence(input.errorMessage),
    statusSignal,
    context: input.context,
  };
}

export function guidedEvidenceSignal(diagnosis: GuidedDiagnosticClassification): GuidedDiagnosticSignal | "none" {
  if (diagnosis.category === "platform_incident") return "platform_incident";
  return diagnosis.matchedSignal ?? "none";
}

/** Codex `S(e)`: the failure context rows and the fixed checks row. */
export function guidedSupportItems(diagnosis: GuidedDiagnosis): GuidedDiagnosticSupportItem[] {
  const context = diagnosis.failureContext;
  const boolean = (value: boolean) => (value ? "true" : "false");
  const status = diagnosis.statusSignal.type === "skipped" ? diagnosis.statusSignal.reason : diagnosis.statusSignal.type;
  return [
    {
      id: "guidedDiagnostics.support.userId",
      isAvailable: context.userId != null,
      values: { available: boolean(context.userId != null), userId: context.userId ?? "" },
    },
    {
      id: "guidedDiagnostics.support.accountId",
      isAvailable: context.accountId != null,
      values: { available: boolean(context.accountId != null), accountId: context.accountId ?? "" },
    },
    {
      id: "guidedDiagnostics.support.organizationId",
      isAvailable: context.organizationId != null,
      values: { available: boolean(context.organizationId != null), organizationId: context.organizationId ?? "" },
    },
    {
      id: "guidedDiagnostics.support.source",
      isAvailable: context.source != null,
      values: { source: context.source ?? "unknown" },
    },
    {
      id: "guidedDiagnostics.support.stage",
      isAvailable: context.stage != null,
      values: { stage: context.stage ?? "unknown" },
    },
    {
      id: "guidedDiagnostics.support.httpStatus",
      isAvailable: context.httpStatusCode != null,
      values: { available: boolean(context.httpStatusCode != null), code: context.httpStatusCode ?? "" },
    },
    {
      id: "guidedDiagnostics.support.errorCode",
      isAvailable: context.errorCode != null,
      values: { available: boolean(context.errorCode != null), code: context.errorCode ?? "" },
    },
    {
      id: "guidedDiagnostics.support.requestedModel",
      isAvailable: context.requestedModel != null,
      values: { available: boolean(context.requestedModel != null), model: context.requestedModel ?? "" },
    },
    {
      id: "guidedDiagnostics.support.provider",
      isAvailable: context.provider != null,
      values: { provider: context.provider ?? "unknown" },
    },
    {
      id: "guidedDiagnostics.support.sandbox",
      isAvailable: diagnosis.context.surface === "codex" && context.sandboxMode != null,
      values: { mode: context.sandboxMode ?? "unknown" },
    },
    {
      id: "guidedDiagnostics.support.approval",
      isAvailable: diagnosis.context.surface === "codex" && context.approvalMode != null,
      values: { mode: context.approvalMode ?? "unknown" },
    },
    {
      id: "guidedDiagnostics.support.checks",
      isAvailable: true,
      values: { details: boolean(diagnosis.additionalDetailsChecked), status },
    },
  ];
}

// ── Result / handoff status lines ───────────────────────────────────────────

export function guidedStatusMessage(
  signal: GuidedDiagnosticStatusSignal,
  variant: "result" | "handoff",
): { id: string; values?: Record<string, string | number> } {
  const prefix = variant === "handoff"
    ? "localConversation.guidedDiagnostics.handoff.status"
    : "localConversation.guidedDiagnostics.status";
  switch (signal.type) {
    case "active_incident":
      return signal.incidentNames.length > 0
        ? { id: `${prefix}.activeIncident`, values: { incidentNames: signal.incidentNames.join(", ") } }
        : { id: `${prefix}.activeIncidentWithoutName` };
    case "no_matching_incident":
      return { id: `${prefix}.noMatchingIncident` };
    case "skipped":
      return variant === "handoff"
        ? { id: "guidedDiagnostics.handoff.statusMissingFailureTime" }
        : { id: "guidedDiagnostics.status.missingFailureTime" };
    case "unavailable":
    default:
      return { id: `${prefix}.unavailable` };
  }
}

export type GuidedMessageFormatter = (descriptor: { id: string }, values?: Record<string, string | number>) => string;

/** Builds the "Copy diagnostic details" handoff text, matching Codex `WGkK.eI`. */
export function buildGuidedDiagnosticHandoff(diagnosis: GuidedDiagnosis, format: GuidedMessageFormatter): string {
  const occurredAt = diagnosis.context.occurredAt;
  const hasOccurredAt = occurredAt instanceof Date && !Number.isNaN(occurredAt.getTime());
  const status = guidedStatusMessage(diagnosis.statusSignal, "handoff");
  const lines: string[] = [
    format({ id: "localConversation.guidedDiagnostics.handoff.title" }),
    format({ id: "localConversation.guidedDiagnostics.handoff.userVisibleError" }, { errorMessage: diagnosis.sanitizedEvidence }),
    hasOccurredAt
      ? format({ id: "localConversation.guidedDiagnostics.handoff.timestamp" }, { timestamp: occurredAt.toISOString() })
      : format({ id: "localConversation.guidedDiagnostics.handoff.timestampUnavailable" }),
    format({ id: "guidedDiagnostics.handoff.productModeAtCopy" }, { mode: "other" }),
    diagnosis.context.conversationId
      ? format({ id: "localConversation.guidedDiagnostics.handoff.threadId" }, { threadId: diagnosis.context.conversationId })
      : format({ id: "localConversation.guidedDiagnostics.handoff.threadIdUnavailable" }),
    ...(diagnosis.context.surface === "codex"
      ? [diagnosis.context.turnId
        ? format({ id: "localConversation.guidedDiagnostics.handoff.turnId" }, { turnId: diagnosis.context.turnId })
        : format({ id: "localConversation.guidedDiagnostics.handoff.turnIdUnavailable" })]
      : []),
    format({ id: "localConversation.guidedDiagnostics.handoff.category" }, { category: diagnosis.category }),
    format({ id: "localConversation.guidedDiagnostics.handoff.diagnosticMethod" }),
    format(status, status.values),
    ...guidedSupportItems(diagnosis)
      .filter((item) => item.isAvailable)
      .map((item) => format({ id: item.id }, item.values)),
    format({ id: "localConversation.guidedDiagnostics.handoff.evidenceHeading" }),
    format({ id: "localConversation.guidedDiagnostics.handoff.evidence.signal" }, { signal: guidedEvidenceSignal(diagnosis) }),
    format({ id: "localConversation.guidedDiagnostics.handoff.evidence.userError" }, { errorMessage: diagnosis.sanitizedEvidence }),
    format({ id: "localConversation.guidedDiagnostics.handoff.recommendedStep" }, { category: diagnosis.category }),
    format({ id: "localConversation.guidedDiagnostics.handoff.unavailableEvidence" }),
  ];
  return lines.join("\n");
}

/** Visible error text + app-provided details fed into classification. */
export function guidedDiagnosticInputs(cell: { message: string; rawError?: string }, displayMessage: string, turnError?: StructuredTurnError | null): {
  errorMessage: string;
  additionalDetails: string;
} {
  const errorMessage = displayMessage || cell.message || cell.rawError || "";
  const rawError = cell.rawError && cell.rawError.trim() !== cell.message.trim() ? cell.rawError : "";
  const extra = stringifyErrorField(turnError?.additionalDetails);
  return {
    errorMessage,
    additionalDetails: [rawError, extra].filter((part) => part.trim().length > 0).join("\n"),
  };
}
