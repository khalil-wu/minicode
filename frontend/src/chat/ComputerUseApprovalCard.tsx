import { useRef, useState } from "react";
import { TriangleAlert } from "../lib/icons";
import { Button } from "../components/Button";
import { useI18n } from "../i18n";
import { buildElicitationResponseCommand } from "../protocol/prompt-responses";
import { commandResultSucceeded, sendPromptResponseCommand } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import type { PendingAskUser } from "../stores/types";
import { useApprovalShortcuts } from "./useApprovalShortcuts";

type PersistMode = "session" | "always";
interface ComputerUseMeta extends Record<string, unknown> {
  codex_approval_kind: "mcp_tool_call";
  connector_id: "computer-use";
  connector_name?: string;
  subtitle?: string;
  persist?: PersistMode | PersistMode[];
  riskLevel?: "low" | "high";
  tool_params: { app: string };
  tool_params_display: { name: string; display_name?: string; value: string }[];
}
type ComputerUseRequest = PendingAskUser & {
  elicitation: NonNullable<PendingAskUser["elicitation"]> & { meta: ComputerUseMeta };
};
const approvedAppDisclosureKey = "minicode:has-approved-computer-use-app";

function readDisclosureFlag(): boolean {
  try {
    return localStorage.getItem(approvedAppDisclosureKey) !== "true";
  } catch {
    return true;
  }
}

function writeDisclosureFlag(): void {
  try {
    localStorage.setItem(approvedAppDisclosureKey, "true");
  } catch {
    // Storage quota or privacy mode must never block clearing a settled approval.
  }
}

function normalizePersistModes(persist: unknown): PersistMode[] {
  if (typeof persist === "string") {
    return persist === "session" || persist === "always" ? [persist] : [];
  }
  if (!Array.isArray(persist)) return [];
  return persist.filter((entry): entry is PersistMode => entry === "session" || entry === "always");
}

function extractAppDisplayName(meta: Record<string, unknown>): string | null {
  const display = meta.tool_params_display;
  if (!Array.isArray(display)) return null;
  const appParam = display.find((parameter): parameter is { name: string; value: string } => Boolean(
    parameter
    && typeof parameter === "object"
    && (parameter as { name?: unknown }).name === "app"
    && typeof (parameter as { value?: unknown }).value === "string"
    && (parameter as { value: string }).value.trim().length > 0,
  ));
  return appParam ? appParam.value.trim() : null;
}

export function isComputerUseApproval(request: PendingAskUser): request is ComputerUseRequest {
  if (request.elicitation?.mode !== "form") return false;
  const meta = request.elicitation.meta;
  if (!meta || typeof meta !== "object") return false;
  if (meta.codex_approval_kind !== "mcp_tool_call" || meta.connector_id !== "computer-use") return false;
  const toolParams = meta.tool_params;
  if (!toolParams || typeof toolParams !== "object" || typeof (toolParams as { app?: unknown }).app !== "string") {
    return false;
  }
  if (!(toolParams as { app: string }).app.trim()) return false;
  return extractAppDisplayName(meta) !== null;
}

// Computer-use app approval is app access, not a generic empty MCP form. The
// existing prompt owner/queue still owns settlement.
export function ComputerUseApprovalCard({ request }: { request: ComputerUseRequest }) {
  const { t, formatMessage } = useI18n();
  const meta = request.elicitation.meta;
  const appId = typeof meta.tool_params?.app === "string" ? meta.tool_params.app : "";
  const appDisplayName = extractAppDisplayName(meta) ?? appId;
  const persistModes = normalizePersistModes(meta.persist);
  const connectorName = typeof meta.connector_name === "string" && meta.connector_name.trim()
    ? meta.connector_name.trim()
    : "Computer Use";
  const subtitleText = typeof meta.subtitle === "string" ? meta.subtitle.trim() : "";
  const title = formatMessage({ id: "composer.computerUseAppApproval.title.chatgpt" }, { appDisplayName });
  const [showDisclosure] = useState(readDisclosureFlag);
  const responding = request.status === "submitted";
  const pending = useRef(false);
  const respond = async (action: "accept" | "decline", persist?: PersistMode) => {
    if (pending.current) return;
    pending.current = true;
    const owner = { conversationId: request.conversationId, turnId: request.turnId,
      messageId: request.messageId, taskId: request.taskId };
    useAppStore.getState().updateAskUserStatus(request.requestId, { status: "submitted", error: undefined }, owner);
    try {
      // Align with Codex MCP CUA elicitation wire contract: content stays `{}` for accept
      // (so strict empty JSON Schema passes) and persistence scope lives in `_meta.persist`.
      const command = buildElicitationResponseCommand(
        request.requestId,
        action,
        action === "accept" ? {} : undefined,
        owner,
      );
      if (action === "accept" && persist && command.type === "control_response") {
        command.response.response._meta = { persist };
      }
      const result = await sendPromptResponseCommand(command);
      if (!commandResultSucceeded(result)) throw new Error(result.message || t("回答未被后端接受"));
      if (action === "accept") writeDisclosureFlag();
      useAppStore.getState().clearAskUser(request.requestId, request.conversationId,
        { turnId: request.turnId, messageId: request.messageId, taskId: request.taskId });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      useAppStore.getState().updateAskUserStatus(request.requestId, { status: "error", error: message }, owner);
      pending.current = false;
    }
  };
  const allowConversation = () => void respond("accept", persistModes.includes("session") ? "session" : undefined);
  const actions = useApprovalShortcuts({ responding, onDeny: () => void respond("decline"), onAllow: allowConversation });
  const elevated = meta.riskLevel === "high";
  const subtitles = [showDisclosure ? formatMessage({ id: "composer.computerUseAppApproval.disclosure" }) : "", subtitleText].filter(Boolean);
  return <section className="inline-approval-bar inline-computer-use-approval" aria-label={title}
    aria-busy={responding} data-computer-use-app-id={appId}>
    <div className="inline-approval-heading" style={elevated ? { color: "var(--warning-yellow)" } : undefined}>
      {elevated ? <TriangleAlert size={16} aria-hidden="true" /> : <img alt="" draggable={false}
        src={`${import.meta.env.BASE_URL}apps/computer-use.png`}
        style={{ width: 16, height: 16, borderRadius: 3, objectFit: "contain" }} />}
      <span>{elevated ? t("较高风险") : connectorName}</span>
    </div>
    <div className="inline-approval-main">
      <div className="inline-prompt-title">{title}</div>
      {subtitles.map((line, index) => (
        <div key={index} className="inline-prompt-subtitle">{line}</div>
      ))}
    </div>
    {request.error && <div role="alert" className="inline-prompt-error">{request.error}</div>}
    <div ref={actions} className="inline-approval-actions">
      {persistModes.includes("always") && <Button variant="secondary" size="sm" className="inline-approval-leading"
        disabled={responding} onClick={() => void respond("accept", "always")}>{formatMessage({ id: "composer.computerUseAppApproval.action.alwaysApprove" })}</Button>}
      <Button variant="secondary" size="sm" className="inline-approval-deny" disabled={responding}
        onClick={() => void respond("decline")}>{formatMessage({ id: "approvalRequestCard.deny" })}<kbd aria-hidden="true">Esc</kbd></Button>
      <div className="inline-approval-allow-group"><Button variant="primary" size="sm" className="inline-approval-allow"
        disabled={responding} loading={responding} onClick={allowConversation}>{formatMessage({ id: "composer.computerUseAppApproval.action.approve" })}{!responding && <kbd aria-hidden="true">↵</kbd>}</Button></div>
    </div>
  </section>;
}
