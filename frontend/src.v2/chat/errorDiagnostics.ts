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
  labelZh: string;
  labelEn: string;
  evidenceSignals: string[];
  nextStepsZh: string[];
  nextStepsEn: string[];
  isWriterConflict: boolean;
  isServerOverloaded: boolean;
  isModelUnavailable: boolean;
  retryAfterSeconds?: number;
}

const SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1[REDACTED]" },
  { pattern: /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[A-Za-z0-9_-]{20,})/g, replacement: "[REDACTED_KEY]" },
  { pattern: /((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}{]{6,}/gi, replacement: "$1[REDACTED]" },
  { pattern: /\/Users\/[^/\s"'<>]+/g, replacement: "/Users/<redacted>" },
  { pattern: /\/home\/[^/\s"'<>]+/g, replacement: "/home/<redacted>" },
  { pattern: /[A-Za-z]:\\Users\\[^\\\s"'<>]+/g, replacement: "C:\\Users\\<redacted>" },
];

export function sanitizeDiagnosticText(input: string): string {
  let output = String(input || "");
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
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
  const evidenceSignals: string[] = [];

  if (codeText) {
    evidenceSignals.push(`code: ${codeText}`);
  }
  const httpMatch = combined.match(/\bHTTP\s*(\d{3})\b/i) ?? combined.match(/\bstatus[_\s]*code[:=\s]*(\d{3})\b/i);
  if (httpMatch) {
    evidenceSignals.push(`HTTP ${httpMatch[1]}`);
  }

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
    evidenceSignals.push("检测到跨应用并发写入锁冲突");
    return {
      category: "writer_conflict",
      labelZh: "跨应用写入冲突",
      labelEn: "Writer conflict",
      evidenceSignals,
      nextStepsZh: [
        "确认其他 MiniCode / Codex 窗口是否正在写入同一会话。",
        "点击「重试」重新尝试接管，或点击「分叉新聊天」在独立副本中继续。",
      ],
      nextStepsEn: [
        "Check whether another window or app is actively writing to this conversation.",
        "Click Retry to acquire ownership, or Fork chat to continue in a clean copy.",
      ],
      isWriterConflict: true,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (isModelUnavailable) {
    evidenceSignals.push("目标模型当前不可用或无访问权限");
    return {
      category: "model_unavailable",
      labelZh: "模型不可用",
      labelEn: "Model unavailable",
      evidenceSignals,
      nextStepsZh: [
        "在下方直接切换到另一个可用模型并继续当前回合。",
        "检查模型提供方配置或账号权限是否包含当前模型。",
      ],
      nextStepsEn: [
        "Pick an available fallback model inline below to continue immediately.",
        "Verify your provider configuration and model entitlement in Settings.",
      ],
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: true,
    };
  }

  if (isServerOverloaded || /\b429\b|quota|rate[_\s-]?limit|billing|insufficient[_\s_]?quota|配额|限流/.test(lower)) {
    const isQuota = /quota|billing|insufficient|credit|balance|配额|余额/.test(lower);
    evidenceSignals.push(isQuota ? "命中配额或账单限额信号" : "命中服务过载 / 速率限制信号");
    return {
      category: isQuota ? "quota_rate_limit" : "server_overloaded",
      labelZh: isQuota ? "配额与限流" : "服务过载",
      labelEn: isQuota ? "Quota & rate limit" : "Server overloaded",
      evidenceSignals,
      nextStepsZh: isQuota
        ? ["检查当前 API 密钥的额度余额或订阅套餐。", "稍后重试或切换至其他可用提供方/模型。"]
        : ["上游服务短时高负载，可等待倒计时自动重试或立即点击重试。", "若持续繁忙，可切换其他模型继续。"],
      nextStepsEn: isQuota
        ? ["Verify API key quota, billing status, or rate limit tier.", "Retry later or switch to another configured provider/model."]
        : ["The upstream service is temporarily overloaded. Wait for automatic retry or retry now.", "Switch to another model if congestion persists."],
      isWriterConflict: false,
      isServerOverloaded,
      isModelUnavailable: false,
      retryAfterSeconds,
    };
  }

  if (/sandbox|seatbelt|landlock|approval|denied\s+by\s+policy|execpolicy|沙箱|审批拒绝/.test(lower) || options.source === "permission") {
    evidenceSignals.push("命中沙箱策略或工具审批限制");
    return {
      category: "sandbox_approval",
      labelZh: "沙箱与审批限制",
      labelEn: "Sandbox & approval",
      evidenceSignals,
      nextStepsZh: [
        "检查权限模式与受保护路径策略，必要时在设置中放行该命令或目录。",
        "确认该工具调用已在待审批卡片中得到批准。",
      ],
      nextStepsEn: [
        "Review permission mode and sandbox rules in Settings.",
        "Approve the pending tool request or adjust allowed paths/commands.",
      ],
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/\b401\b|\b403\b|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|oauth|token\s+expired|认证失败|鉴权/.test(lower)) {
    evidenceSignals.push("命中身份认证 / API 密钥失效信号");
    return {
      category: "auth",
      labelZh: "身份认证异常",
      labelEn: "Authentication",
      evidenceSignals,
      nextStepsZh: [
        "在「模型与账号」设置中重新核对 API Key 或刷新 OAuth 登录状态。",
        "确认该密钥拥有调用目标接口的权限。",
      ],
      nextStepsEn: [
        "Verify your API key or re-authenticate your provider account in Settings.",
        "Ensure the credential has access to the requested endpoint.",
      ],
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/eacces|eperm|permission\s+denied|read-?only\s+file\s+system|权限不足/.test(lower)) {
    evidenceSignals.push("命中本地文件或系统权限拒绝信号");
    return {
      category: "permissions",
      labelZh: "系统权限受限",
      labelEn: "Permissions",
      evidenceSignals,
      nextStepsZh: [
        "检查目标文件或目录的读写权限。",
        "在系统隐私设置中确认 MiniCode 拥有对应目录访问权限。",
      ],
      nextStepsEn: [
        "Check read/write permissions on the target file or directory.",
        "Confirm OS privacy permissions grant MiniCode access to the workspace.",
      ],
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/worktree|git\s+repo|workspace_missing|enoent|not\s+a\s+git\s+repository|工作区|工作树/.test(lower)) {
    evidenceSignals.push("命中工作区 / Worktree 环境配置信号");
    return {
      category: "workspace_setup",
      labelZh: "工作区环境配置",
      labelEn: "Workspace setup",
      evidenceSignals,
      nextStepsZh: [
        "确认当前工作区目录仍存在于磁盘且 Git 状态健康。",
        "若 Worktree 已被清理，可从顶部横幅恢复快照或切回本地工作区。",
      ],
      nextStepsEn: [
        "Verify that the workspace directory exists on disk and Git metadata is intact.",
        "Restore the worktree snapshot or switch back to the local checkout.",
      ],
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  if (/network|econnrefused|econnreset|etimedout|enotfound|dns|tls|ssl|socket|fetch\s+failed|连接失败|超时/.test(lower) || options.source === "network") {
    evidenceSignals.push("命中网络连接 / 代理 / TLS 异常信号");
    return {
      category: "network",
      labelZh: "网络连接异常",
      labelEn: "Network",
      evidenceSignals,
      nextStepsZh: [
        "检查本地网络连接、VPN 或 HTTP 代理设置。",
        "确认目标接口地址可从当前网络正常访问后重试。",
      ],
      nextStepsEn: [
        "Check internet connectivity, VPN, or proxy settings.",
        "Confirm the endpoint host is reachable and retry.",
      ],
      isWriterConflict: false,
      isServerOverloaded: false,
      isModelUnavailable: false,
    };
  }

  evidenceSignals.push("未命中特定错误码，已记录原始失败摘要");
  return {
    category: "unknown",
    labelZh: "常规执行异常",
    labelEn: "Execution error",
    evidenceSignals,
    nextStepsZh: [
      "展开下方脱敏诊断详情确认完整错误上下文。",
      "点击重试，或复制诊断报告用于进一步排查。",
    ],
    nextStepsEn: [
      "Inspect the diagnostic details below for the full error context.",
      "Retry the turn or copy the sanitized diagnostic report.",
    ],
    isWriterConflict: false,
    isServerOverloaded: false,
    isModelUnavailable: false,
  };
}

export function buildSanitizedDiagnosticReport(params: {
  attribution: ErrorDiagnosticAttribution;
  message: string;
  rawError?: string;
  turnError?: StructuredTurnError | null;
  conversationId?: string;
  turnId?: string;
  timestampMs?: number;
}): string {
  const utc = new Date(params.timestampMs || Date.now()).toISOString();
  const codeText = stringifyErrorField(params.turnError?.codexErrorInfo);
  const detailsText = stringifyErrorField(params.turnError?.additionalDetails);
  const lines = [
    `# MiniCode Diagnostic Report`,
    `- timestamp_utc: ${utc}`,
    `- category: ${params.attribution.category}`,
    `- thread_id: ${params.conversationId || "unknown"}`,
    `- turn_id: ${params.turnId || "unknown"}`,
    ...(codeText ? [`- error_code: ${sanitizeDiagnosticText(codeText)}`] : []),
    `- evidence: ${params.attribution.evidenceSignals.map(sanitizeDiagnosticText).join("; ")}`,
    `- summary: ${sanitizeDiagnosticText(params.message)}`,
    ...(params.rawError && params.rawError.trim() !== params.message.trim()
      ? [`- raw_error: ${sanitizeDiagnosticText(params.rawError)}`]
      : []),
    ...(detailsText
      ? [`- additional_details: ${sanitizeDiagnosticText(detailsText)}`]
      : []),
  ];
  return lines.join("\n");
}
