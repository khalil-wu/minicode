import type { StructuredTurnError } from "./turnErrorRegistry";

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
  | "unknown";

export interface ErrorDiagnosticAttribution {
  category: DiagnosticCategory;
  isWriterConflict: boolean;
  isServerOverloaded: boolean;
  isModelUnavailable: boolean;
  retryAfterSeconds?: number;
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
  const codeText = stringifyErrorField(options.turnError?.codexErrorInfo);
  const detailsText = stringifyErrorField(options.turnError?.additionalDetails);
  const parts = [
    options.message || "",
    options.rawError || "",
    options.turnError?.message || "",
    codeText,
    detailsText,
  ].filter(Boolean);
  const combined = parts.join("\n");
  const lower = combined.toLowerCase();
  const code = codeText.toLowerCase();

  const turnErrorExtra = options.turnError as (StructuredTurnError & { writerConflict?: boolean; retryAfterMs?: number }) | null | undefined;
  const isWriterConflict = Boolean(turnErrorExtra?.writerConflict)
    || /writer[_\s-]?conflict|concurrent[_\s-]?writer|(?:already\s+)?open\s+in\s+another\s+app|locked\s+by\s+another\s+(?:window|app|process)|已在另一个应用中打开/.test(lower)
    || code.includes("writerconflict");

  const isServerOverloaded = /\b(?:529|503)\b|server[_\s-]?is[_\s-]?overloaded|service[_\s-]?overloaded|overloaded_error|temporarily\s+overloaded|too\s+many\s+requests|\b429\b|服务过载|服务器繁忙/.test(lower)
    || code.includes("overload")
    || code.includes("ratelimit");

  const isModelUnavailable = /model[_\s-]?(?:not[_\s-]?found|unavailable|deprecated|does\s+not\s+exist|is\s+not\s+available)|unknown\s+model|invalid\s+model|模型不可用|不支持该模型/.test(lower)
    || code.includes("modelunavailable")
    || code.includes("model_not_found");

  const explicitRetrySeconds = typeof turnErrorExtra?.retryAfterMs === "number" && turnErrorExtra.retryAfterMs > 0
    ? Math.max(1, Math.min(120, Math.ceil(turnErrorExtra.retryAfterMs / 1000)))
    : undefined;
  const retryAfterSeconds = isServerOverloaded ? (explicitRetrySeconds ?? extractRetryAfterSeconds(combined) ?? 5) : undefined;

  if (isWriterConflict) {
    return {
      category: "writer_conflict",
      isWriterConflict: true,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (isModelUnavailable) {
    return {
      category: "model_unavailable",
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: true,
    };
  }

  if (isServerOverloaded || /\b429\b|quota|rate[_\s-]?limit|billing|insufficient[_\s_]?quota|配额|限流/.test(lower)) {
    const isQuota = /quota|billing|insufficient|credit|balance|配额|余额/.test(lower);
    return {
      category: isQuota ? "quota_rate_limit" : "server_overloaded",
      isWriterConflict: false,
      isServerOverloaded,
      isModelUnavailable: false,
      retryAfterSeconds,
    };
  }

  if (/sandbox|seatbelt|landlock|approval|denied\s+by\s+policy|execpolicy|沙箱|审批拒绝/.test(lower) || options.source === "permission") {
    return {
      category: "sandbox_approval",
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/\b401\b|\b403\b|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|oauth|token\s+expired|认证失败|鉴权/.test(lower)) {
    return {
      category: "auth",
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/eacces|eperm|permission\s+denied|read-?only\s+file\s+system|权限不足/.test(lower)) {
    return {
      category: "permissions",
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/worktree|git\s+repo|workspace_missing|enoent|not\s+a\s+git\s+repository|工作区|工作树/.test(lower)) {
    return {
      category: "workspace_setup",
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/network|econnrefused|econnreset|etimedout|enotfound|dns|tls|ssl|socket|fetch\s+failed|连接失败|超时/.test(lower) || options.source === "network") {
    return {
      category: "network",
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }
  return {
    category: "unknown",
    isWriterConflict: false,
    isServerOverloaded: false,
    isModelUnavailable: false,
  };
}
