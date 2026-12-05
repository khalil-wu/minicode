// Official Claude Agent SDK. Native authentication and sessions remain in Claude.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { query } from "@anthropic-ai/claude-agent-sdk";

// Some SDK internals log via console; keep stdout strictly NDJSON JSON-RPC.
console.log = console.info = (...args) => console.error(...args);

function redactErrorText(value) {
  return String(value ?? "")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+)/gi, "[REDACTED]")
    .replace(/\b((?:anthropic_)?api[_-]?key|x-api-key|authorization|token)\s*([=:])\s*\S+/gi, "$1$2[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function parseRelayHost(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const host = new URL(rawUrl.trim()).host.toLowerCase();
    if (!host || host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "";
    return host;
  } catch {
    return "";
  }
}

function detectCustomRelayHost(childEnv, cwd) {
  const fromEnv = parseRelayHost(childEnv.ANTHROPIC_BASE_URL);
  if (fromEnv) return fromEnv;
  const configDir = childEnv.CLAUDE_CONFIG_DIR || path.join(childEnv.HOME || os.homedir(), ".claude");
  const candidates = [
    cwd ? path.join(cwd, ".claude", "settings.local.json") : "",
    cwd ? path.join(cwd, ".claude", "settings.json") : "",
    configDir ? path.join(configDir, "settings.json") : "",
  ].filter(Boolean);
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const host = parseRelayHost(parsed?.env?.ANTHROPIC_BASE_URL);
      if (host) return host;
    } catch {
      // Ignore missing or unreadable settings files.
    }
  }
  return "";
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Map();
const abort = new AbortController();
let activeQuery;
let active = false;
let stopping = false;
let nextId = 0;
const write = value => {
  if (process.stdout.destroyed || process.stdout.writableEnded) return;
  try {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  } catch {
    void stop();
  }
};
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
process.stdout.on("error", () => { void stop(); });

function approval(tool, args) {
  const id = `claude-approval-${++nextId}`;
  return new Promise((resolve, reject) => {
    if (stopping) {
      reject(new Error("Session stopped"));
      return;
    }
    pending.set(id, { resolve, reject });
    write({ jsonrpc: "2.0", id, method: "sdk/approval", params: { tool, args } });
  });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  abort.abort();
  for (const request of pending.values()) request.reject(new Error("Session stopped"));
  pending.clear();
  try {
    activeQuery?.close();
  } catch {
    // Ignore close errors during shutdown.
  }
  try {
    input.close();
  } catch {
    // Ignore already-closed readline interface.
  }
}
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });

async function handle(request) {
  if (!request.method && request.id != null) {
    const waiter = pending.get(String(request.id));
    if (waiter) {
      pending.delete(String(request.id));
      waiter.resolve(request.result ?? { action: "reject" });
    }
    return;
  }
  if (active || !["probe", "run"].includes(request.method)) {
    write({ jsonrpc: "2.0", id: request.id, error: { code: -32600, message: "Invalid Claude operation" } });
    return;
  }
  if (stopping) return;
  active = true;
  const params = request.params ?? {};
  const probe = request.method === "probe";
  async function* prompts() {
    if (!probe) yield { type: "user", message: { role: "user", content: params.prompt }, parent_tool_use_id: null, session_id: params.session_id ?? "" };
    await new Promise(resolve => abort.signal.addEventListener("abort", resolve, { once: true }));
  }
  try {
    const childEnv = { ...process.env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const options = {
      pathToClaudeCodeExecutable: params.command,
      cwd: params.cwd,
      env: childEnv,
      abortController: abort,
      settingSources: ["user", "project", "local"],
      includePartialMessages: !probe,
      permissionMode: probe ? "default" : params.permission_mode === "plan" ? "plan"
        : ["bypass", "full_access", "bypassPermissions"].includes(params.permission_mode) ? "bypassPermissions" : "default",
      ...(!probe && ["bypass", "full_access", "bypassPermissions"].includes(params.permission_mode) ? { allowDangerouslySkipPermissions: true } : {}),
      persistSession: !probe,
      stderr: () => {},
      ...(params.model ? { model: params.model } : {}),
      ...(!probe && params.effort !== undefined ? { effort: params.effort } : {}),
      ...(params.session_id ? { resume: params.session_id } : {}),
      ...(probe ? { settings: { disableAllHooks: true }, allowedTools: [], mcpServers: {}, strictMcpConfig: true,
        env: { ...childEnv, ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_AUTO_CONNECT_IDE: "0", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1" } } : {}),
      canUseTool: async (name, args) => {
        if (probe) return { behavior: "deny", message: "Provider checks do not execute tools" };
        const result = await approval(name, args);
        if (["approve", "allow", "approve_once"].includes(result?.action)) {
          return { behavior: "allow", updatedInput: args };
        }
        const guidance = typeof result?.guidance === "string" ? result.guidance.trim() : "";
        return { behavior: "deny", message: guidance || "Declined in MiniCode" };
      },
    };
    activeQuery = query({ prompt: prompts(), options });
    if (probe) {
      const initialized = await activeQuery.initializationResult();
      const account = initialized.account ?? {};
      const noKey = !account.apiKeySource || account.apiKeySource === "none";
      const signedOut = (!account.tokenSource || account.tokenSource === "none") && noKey && !account.email && !account.subscriptionType;
      const authenticated = Boolean(account.email || account.subscriptionType || (account.tokenSource && account.tokenSource !== "none") || !noKey);
      const hasOfficialAccount = Boolean(account.email || account.subscriptionType) && account.tokenSource === "oauth" && noKey;
      const customRelayHost = authenticated && (!hasOfficialAccount || Boolean(childEnv.ANTHROPIC_BASE_URL))
        ? detectCustomRelayHost(childEnv, params.cwd)
        : "";
      const isRelayOrApiKey = authenticated && (Boolean(customRelayHost) || (!account.email && !account.subscriptionType && !noKey));
      const authPayload = signedOut
        ? { status: "signed_out" }
        : !authenticated
          ? { status: "unknown" }
          : customRelayHost
            ? { status: "signed_in", type: "relay", label: `本机中转 · ${customRelayHost}` }
            : isRelayOrApiKey
              ? { status: "signed_in", type: "api_key", label: "本机 API Key" }
              : { status: "signed_in", ...(account.email ? { label: account.email } : {}) };
      let usageRaw = null;
      if (authenticated && !isRelayOrApiKey && typeof activeQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET === "function") {
        let timer;
        try {
          usageRaw = await Promise.race([
            activeQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); }),
          ]);
        } catch {
          usageRaw = null;
        } finally {
          clearTimeout(timer);
        }
      }
      const models = (initialized.models ?? []).map(model => ({ id: model.value, name: model.displayName ?? model.value,
        description: model.description ?? "", reasoning_efforts: model.supportedEffortLevels ?? [] }));
      write({ jsonrpc: "2.0", id: request.id, result: { auth: authPayload,
        models,
        ...(usageRaw ? { usage_raw: usageRaw } : {}),
        ...(account.subscriptionType && !isRelayOrApiKey ? { account_raw: { subscriptionType: account.subscriptionType } } : {}) } });
    } else {
      let final;
      for await (const message of activeQuery) {
        notify("sdk/message", message);
        if (message.type === "result") { final = message; break; }
      }
      if (!final) throw new Error("Claude closed without a result");
      const errorDetail = final.is_error && Array.isArray(final.errors) && final.errors.length
        ? redactErrorText(final.errors[0])
        : "";
      write({ jsonrpc: "2.0", id: request.id, result: { status: final.is_error ? "failed" : "completed", usage: final.usage ?? {},
        reason: final.is_error ? (errorDetail || "Claude reported a failed turn") : "" } });
    }
  } catch (error) {
    if (!stopping) {
      const code = error?.code || error?.cause?.code;
      const status = error?.status ?? error?.statusCode ?? error?.cause?.status ?? error?.cause?.statusCode;
      const msg = String(error?.message || "");
      const redacted = redactErrorText(msg);
      const errName = typeof error?.name === "string" && error.name && error.name !== "Error" ? error.name : "";
      const detail = redacted
        ? (errName && !redacted.startsWith(errName) ? `${errName}: ${redacted}` : redacted)
        : (errName ? `Claude native operation failed (${errName})` : "Claude native operation failed");
      const safeMsg = code === "ENOENT"
        ? "找不到 Claude CLI 可执行文件，请检查安装路径。"
        : error?.name === "TimeoutError" || code === "ETIMEDOUT"
          ? "Claude 连接超时，请检查网络或代理设置后重试。"
          : ["ECONNRESET", "ENOTFOUND", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"].includes(code) || /fetch failed|network/i.test(msg)
            ? "无法连接 Claude 服务，请检查网络或代理设置后重试。"
            : status != null && !detail.includes(String(status))
              ? `HTTP ${status}: ${detail}`
              : detail;
      write({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: safeMsg } });
    }
  } finally {
    await stop();
  }
}
input.on("line", line => {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    if (!active) void stop();
    else console.error("Ignoring malformed JSON line on Claude bridge stdin");
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (!active) void stop();
    return;
  }
  void handle(parsed);
});
input.on("close", () => { void stop(); });
