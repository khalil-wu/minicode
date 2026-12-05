import { useRef, useState } from "react";
import { Button } from "../components/Button";
import { useI18n } from "../i18n";
import { Plugin } from "../lib/icons";
import { safeJsonParse } from "../lib/safe-parse";
import { useAppStore } from "../stores";
import type { PendingAskUser } from "../stores/types";
import {
  apiBase,
  authHeaders,
  errorMessageFromResponseText,
  fetchWithTimeout,
  LONG_HTTP_TIMEOUT_MS,
  pluginAssetResourceUrlWithToken,
} from "../protocol/api";
import { getWebSocket } from "../hooks/useWebSocket";
import { buildElicitationResponseCommand } from "../protocol/prompt-responses";
import { commandResultSucceeded, sendPromptResponseCommand } from "../protocol/ws-outbox";
import { useApprovalShortcuts } from "./useApprovalShortcuts";

interface PluginInstallMeta extends Record<string, unknown> {
  codex_approval_kind: "tool_suggestion";
  tool_type: "plugin";
  suggest_type: "install" | "enable";
  tool_id: string;
  tool_name: string;
  plugin_name?: string;
  plugin_path?: string;
  pluginPath?: string;
  logo_path?: string;
  logoPath?: string;
  suggest_reason: string;
  suggestion_id: string;
  persist?: string | string[];
}
type Request = PendingAskUser & { elicitation: NonNullable<PendingAskUser["elicitation"]> & { meta: PluginInstallMeta } };
export const isPluginInstallRequest = (request: PendingAskUser): request is Request =>
  request.elicitation?.mode === "form"
  && request.elicitation.meta?.codex_approval_kind === "tool_suggestion"
  && request.elicitation.meta.tool_type === "plugin"
  && (request.elicitation.meta.suggest_type === "install" || request.elicitation.meta.suggest_type === "enable");

const allowsAlwaysPersist = (persist: unknown): boolean =>
  persist === "always" || (Array.isArray(persist) && persist.includes("always"));

const readResponsePayload = async (
  response: Response,
): Promise<{ parsed: Record<string, unknown>; rawText: string }> => {
  if (typeof response.text === "function") {
    const rawText = await response.text().catch(() => "");
    const parsed = safeJsonParse<unknown>(rawText, null);
    return {
      parsed: parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {},
      rawText,
    };
  }
  if (typeof response.json === "function") {
    const parsed = await response.json().catch(() => null);
    return {
      parsed: parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {},
      rawText: "",
    };
  }
  return { parsed: {}, rawText: "" };
};

const extractResponseError = (
  response: Response,
  rawText: string,
  parsed: Record<string, unknown>,
  fallback: string,
): string => {
  if (rawText.trim()) {
    return errorMessageFromResponseText(rawText, response.statusText || fallback);
  }
  const detail = parsed.detail ?? parsed.message ?? parsed.error;
  if (typeof detail === "string" && detail.trim()) return detail.trim();
  return response.statusText || fallback;
};

const resolvePluginIconUrl = (meta: PluginInstallMeta, workspaceRoot?: string): string => {
  const pluginPath = String(meta.plugin_path || meta.pluginPath || "").trim();
  if (pluginPath) {
    return pluginAssetResourceUrlWithToken(pluginPath, "logo", apiBase(), workspaceRoot);
  }
  const logoPath = String(meta.logo_path || meta.logoPath || "").trim();
  if (logoPath && (/^https?:\/\//i.test(logoPath) || logoPath.startsWith("/"))) {
    return logoPath;
  }
  return "";
};

export function PluginInstallRequestCard({ request }: { request: Request }) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const busy = useRef(false);
  const [iconFailed, setIconFailed] = useState(false);
  const responding = request.status === "submitted";
  const meta = request.elicitation.meta;
  const isEnable = meta.suggest_type === "enable";
  const canPersistAlways = allowsAlwaysPersist(meta.persist);
  const workspaceRoot = (typeof meta.workspace_root === "string" ? meta.workspace_root : "")
    || useAppStore.getState().conversations.find((item) => item.id === request.conversationId)?.workspaceRoot
    || useAppStore.getState().workingDirectory
    || "";
  const iconUrl = resolvePluginIconUrl(meta, workspaceRoot);

  const respond = async (action: "accept" | "decline", persist = false) => {
    if (busy.current) return;
    busy.current = true;
    const owner = {
      conversationId: request.conversationId,
      turnId: request.turnId,
      messageId: request.messageId,
      taskId: request.taskId,
    };
    useAppStore.getState().updateAskUserStatus(request.requestId, { status: "submitted", error: undefined }, owner);
    try {
      if (action === "accept") {
        if (isEnable) {
          const pluginKey = String(meta.tool_id || meta.plugin_name || meta.tool_name || "").trim();
          if (!pluginKey) {
            throw new Error(t("启用插件失败"));
          }
          const response = await fetchWithTimeout(
            `${apiBase()}/api/plugins/${encodeURIComponent(pluginKey)}/state`,
            {
              method: "PUT",
              headers: authHeaders({ "content-type": "application/json" }),
              body: JSON.stringify({ enabled: true, workspace_root: workspaceRoot }),
            },
            {
              timeoutMs: LONG_HTTP_TIMEOUT_MS,
              timeoutMessage: t("启用插件超时，请重试。"),
            },
          );
          const { parsed, rawText } = await readResponsePayload(response);
          if (!response.ok) {
            throw new Error(extractResponseError(response, rawText, parsed, t("启用插件失败")));
          }
          if (parsed.enabled === false) {
            throw new Error(extractResponseError(response, rawText, parsed, t("启用插件失败")));
          }
        } else {
          const sessionId = getWebSocket()?.sessionId;
          if (!sessionId) {
            throw new Error(isEn ? "Connection is not ready. Please reconnect and try again." : "连接尚未就绪，请重连后再试。");
          }
          const response = await fetchWithTimeout(
            `${apiBase()}/api/plugins/install-request`,
            {
              method: "POST",
              headers: authHeaders({ "content-type": "application/json" }),
              body: JSON.stringify({
                session_id: sessionId,
                request_id: request.requestId,
                conversation_id: request.conversationId,
                turn_id: request.turnId,
                message_id: request.messageId ?? "",
              }),
            },
            {
              timeoutMs: LONG_HTTP_TIMEOUT_MS,
              timeoutMessage: t("插件安装超时，请重试查看安装状态。"),
            },
          );
          const { parsed, rawText } = await readResponsePayload(response);
          if (!response.ok) {
            throw new Error(extractResponseError(response, rawText, parsed, t("安装插件失败")));
          }
          if (!parsed.installed) {
            throw new Error(extractResponseError(response, rawText, parsed, t("安装插件失败")));
          }
        }
      }
      const command = buildElicitationResponseCommand(request.requestId, action, undefined, owner);
      if (persist && canPersistAlways && command.type === "control_response") {
        command.response.response._meta = { persist: "always" };
      }
      const result = await sendPromptResponseCommand(command);
      if (!commandResultSucceeded(result)) throw new Error(result.message || t("回答未被后端接受"));
      useAppStore.getState().clearAskUser(request.requestId, request.conversationId, owner);
    } catch (error) {
      useAppStore.getState().updateAskUserStatus(
        request.requestId,
        { status: "error", error: String(error instanceof Error ? error.message : error) },
        owner,
      );
      busy.current = false;
    }
  };
  const actions = useApprovalShortcuts({
    responding,
    onDeny: () => void respond("decline"),
    onAllow: () => void respond("accept"),
  });
  const cardLabel = isEnable ? (isEn ? "Enable plugin" : "启用插件") : t("安装插件");
  const acceptLabel = isEnable ? (isEn ? "Enable plugin" : "启用插件") : t("安装插件");
  const denyLabel = isEnable ? (isEn ? "Not now" : "暂不启用") : t("暂不安装");

  return (
    <section className="inline-approval-bar" aria-label={cardLabel} aria-busy={responding}>
      <div className="inline-approval-main">
        <div className="inline-prompt-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span
            className="inline-prompt-plugin-icon"
            aria-hidden="true"
            style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
          >
            {iconUrl && !iconFailed ? (
              <img
                src={iconUrl}
                alt=""
                width={18}
                height={18}
                style={{ width: 18, height: 18, borderRadius: 4, objectFit: "contain" }}
                onError={() => setIconFailed(true)}
              />
            ) : (
              <Plugin size={16} />
            )}
          </span>
          <span>{meta.tool_name}</span>
        </div>
        <div className="inline-prompt-subtitle">{meta.suggest_reason}</div>
      </div>
      {request.error && <div role="alert" className="inline-prompt-error">{request.error}</div>}
      <div ref={actions} className="inline-approval-actions">
        {canPersistAlways && (
          <Button
            variant="secondary"
            size="sm"
            className="inline-approval-leading"
            disabled={responding}
            onClick={() => void respond("decline", true)}
          >
            {t("不再建议此插件")}
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          className="inline-approval-deny"
          disabled={responding}
          onClick={() => void respond("decline")}
        >
          {denyLabel}<kbd>Esc</kbd>
        </Button>
        <div className="inline-approval-allow-group">
          <Button
            variant="primary"
            size="sm"
            className="inline-approval-allow"
            disabled={responding}
            loading={responding}
            onClick={() => void respond("accept")}
          >
            {acceptLabel}{!responding && <kbd>↵</kbd>}
          </Button>
        </div>
      </div>
    </section>
  );
}
