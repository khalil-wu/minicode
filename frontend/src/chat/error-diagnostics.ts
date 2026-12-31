import type { StructuredTurnError } from "./turn-error-registry";

export type DiagnosticCategory =
  | "network"
  | "auth"
  | "permissions"
  | "workspace_setup"
  | "sandbox_approval"
  | "quota_rate_limit"
  | "writer_conflict"
  | "server_overloaded"
  | "model_unavailable"
  | "context_window_exceeded"
  | "unknown";

export interface ErrorDiagnosticAttribution {
  category: DiagnosticCategory;
  isWriterConflict: boolean;
  /** Any overload/rate-limit style failure (kept broad for the recovery panel). */
  isServerOverloaded: boolean;
  /** Codex `serverOverloaded` / `policyCapacityUnavailable` capacity failures. */
  isCapacityError: boolean;
  isModelUnavailable: boolean;
  isContextWindowExceeded: boolean;
  retryAfterSeconds?: number;
}

/** Mirrors Codex's `capacityErrorRetries` progressive capacity retry delays. */
export const CAPACITY_ERROR_RETRY_DELAYS_SECONDS = [10, 30, 120, 300] as const;

/**
 * Delay before the next automatic retry for a capacity failure. The index is
 * the number of immediately preceding consecutive capacity failures, matching
 * Codex's capacity error retry sequence. Returns null once the sequence is
 * exhausted (the user can still retry manually).
 */
export function capacityErrorRetryDelaySeconds(consecutiveCapacityFailures: number): number | null {
  const index = Math.max(0, Math.trunc(consecutiveCapacityFailures));
  if (index >= CAPACITY_ERROR_RETRY_DELAYS_SECONDS.length) return null;
  return CAPACITY_ERROR_RETRY_DELAYS_SECONDS[index];
}

function attribution(
  category: DiagnosticCategory,
  flags: Partial<Omit<ErrorDiagnosticAttribution, "category">> = {},
): ErrorDiagnosticAttribution {
  return {
    category,
    isWriterConflict: false,
    isServerOverloaded: false,
    isCapacityError: false,
    isModelUnavailable: false,
    isContextWindowExceeded: false,
    ...flags,
  };
}

function extractRetryAfterSeconds(haystack: string): number | undefined {
  const match = haystack.match(/retry[-_\s]*after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/i)
    ?? haystack.match(/(\d+)\s*(?:s|sec|seconds|秒)\s*(?:后重试|later|before retrying)/i);
  if (!match) return undefined;
  const raw = Number(match[1]);
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  const unit = (match[2] || "s").toLowerCase();
  const seconds = unit === "ms" ? Math.ceil(raw / 1000) : Math.ceil(raw);
  return Math.max(1, Math.min(120, seconds));
}

export function stringifyErrorField(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function classifyTurnError(options: {
  message?: string;
  rawError?: string;
  source?: string;
  turnError?: StructuredTurnError | null;
}): ErrorDiagnosticAttribution {
  const { turnError } = options;
  const codeText = stringifyErrorField(turnError?.codexErrorInfo);
  const detailsText = stringifyErrorField(turnError?.additionalDetails);
  const parts = [
    options.message || "",
    options.rawError || "",
    turnError?.message || "",
    codeText,
    detailsText,
  ].filter(Boolean);
  const combined = parts.join("\n");
  const lower = combined.toLowerCase();
  const code = codeText.toLowerCase();

  const isWriterConflict = Boolean(turnError?.writerConflict)
    || /writer[_\s-]?conflict|concurrent[_\s-]?writer|(?:already\s+)?open\s+in\s+another\s+app|locked\s+by\s+another\s+(?:window|app|process)|已在另一个应用中打开/.test(lower)
    || code.includes("writerconflict");

  const isContextWindowExceeded = Boolean(turnError?.contextWindowExceeded)
    || /context[_\s-]?window|context[_\s-]?length|contextwindowexceeded|contextlengthexceeded/.test(code)
    || /context[_\s-]?(?:window|length)|context\s+(?:limit|length)\s*(?:exceeded|reached)|maximum\s+context(?:\s+length)?|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context(?:\s+(?:length|window))?|prompt\s+(?:is\s+)?too\s+long|input\s+(?:is\s+)?too\s+long|too\s+many\s+tokens|上下文(?:长度|窗口|上限|超限)|(?:超出|超过).{0,6}上下文/.test(lower);

  const isServerOverloaded = /\b(?:529|503)\b|server[_\s-]?is[_\s-]?overloaded|serveroverloaded|service[_\s-]?overloaded|overloaded_error|temporarily\s+overloaded|too\s+many\s+requests|\b429\b|服务过载|服务器繁忙/.test(lower)
    || code.includes("overload")
    || code.includes("ratelimit");

  // Codex capacity failures are `serverOverloaded` and
  // `policyCapacityUnavailable`; plain 429/rate-limit/quota failures do not
  // auto-retry on the capacity retry schedule.
  const isCapacityError = /serveroverloaded|policycapacityunavailable|server[_\s-]?is[_\s-]?overloaded|service[_\s-]?overloaded|overloaded_error|temporarily\s+overloaded|\b(?:529|503)\b|服务过载|服务器繁忙/.test(lower)
    || code.includes("serveroverloaded")
    || code.includes("policycapacityunavailable");

  const isModelUnavailable = /model[_\s-]?(?:not[_\s-]?found|unavailable|deprecated|does\s+not\s+exist|is\s+not\s+available)|unknown\s+model|invalid\s+model|模型不可用|不支持该模型/.test(lower)
    || code.includes("modelunavailable")
    || code.includes("model_not_found");

  const explicitRetrySeconds = typeof turnError?.retryAfterMs === "number" && turnError.retryAfterMs > 0
    ? Math.max(1, Math.min(120, Math.ceil(turnError.retryAfterMs / 1000)))
    : undefined;
  const retryAfterSeconds = isServerOverloaded ? (explicitRetrySeconds ?? extractRetryAfterSeconds(combined)) : undefined;

  if (isWriterConflict) {
    return attribution("writer_conflict", { isWriterConflict: true });
  }

  if (isContextWindowExceeded) {
    return attribution("context_window_exceeded", { isContextWindowExceeded: true });
  }

  if (isModelUnavailable) {
    return attribution("model_unavailable", { isModelUnavailable: true });
  }

  if (isServerOverloaded || /\b429\b|quota|rate[_\s-]?limit|billing|insufficient[_\s_]?quota|配额|限流/.test(lower)) {
    const isQuota = /quota|billing|insufficient|credit|balance|配额|余额/.test(lower);
    return attribution(isQuota ? "quota_rate_limit" : "server_overloaded", {
      isServerOverloaded,
      isCapacityError: isCapacityError && !isQuota,
      retryAfterSeconds,
    });
  }

  if (/sandbox|seatbelt|landlock|approval|denied\s+by\s+policy|execpolicy|沙箱|审批拒绝/.test(lower) || options.source === "permission") {
    return attribution("sandbox_approval");
  }

  if (/\b401\b|\b403\b|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|oauth|token\s+expired|认证失败|鉴权/.test(lower)) {
    return attribution("auth");
  }

  if (/eacces|eperm|permission\s+denied|read-?only\s+file\s+system|权限不足/.test(lower)) {
    return attribution("permissions");
  }

  if (/worktree|git\s+repo|workspace_missing|enoent|not\s+a\s+git\s+repository|工作区|工作树/.test(lower)) {
    return attribution("workspace_setup");
  }

  if (/network|econnrefused|econnreset|etimedout|enotfound|dns|tls|ssl|socket|fetch\s+failed|连接失败|超时/.test(lower) || options.source === "network") {
    return attribution("network");
  }
  return attribution("unknown");
}
