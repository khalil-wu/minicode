import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import {
  AlertTriangle,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Gauge,
  GitBranch,
  Globe,
  Info,
  Laptop,
  LoaderCircle,
  Mic,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldAlert,
  Square,
  Trash2,
  Wrench,
  X,
} from "../lib/icons";
import type { SubagentState } from "../stores/types";
import { sendChatMessage } from "../chat/send-chat-message";
import { useAppStore } from "../stores";
import { getWebSocket } from "../hooks/useWebSocket";
import { openSettings } from "../lib/settings-navigation";
import { pushToast } from "../overlays/ToastContainer";
import { useServiceTier } from "./service-tier-state";
import { isDesktop, openExternal } from "../desktop/runtime";
import { commandResultSucceeded, LONG_COMMAND_RESULT_TIMEOUT_MS, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { toBackendPermissionMode } from "../protocol/permissions";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { listWorkspaceTree } from "../protocol/workspace";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import {
  getDraftExtendedOptions,
  readSelectedLocalEnvironment,
  setDraftExtendedOptions,
  writeSelectedLocalEnvironment,
} from "../stores/conversation-drafts";

export { readSelectedLocalEnvironment };

const MEMORY_SETTINGS_STORAGE_KEY = "minicode:composer-memory-settings:v1";

type MemorySettings = { useMemories: boolean; generateMemories: boolean };

function readMemorySettings(): MemorySettings {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(MEMORY_SETTINGS_STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<MemorySettings>;
      return {
        useMemories: parsed.useMemories !== false,
        generateMemories: parsed.generateMemories !== false,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { useMemories: true, generateMemories: true };
}

function memoryModeToGenerateBoolean(memoryMode: string | null | undefined): boolean | undefined {
  if (memoryMode === "enabled") return true;
  if (memoryMode === "disabled" || memoryMode === "polluted") return false;
  return undefined;
}

function readDraftMemorySettings(draftId: string | null | undefined): MemorySettings {
  const base = readMemorySettings();
  const draftMeta = getDraftExtendedOptions(draftId);
  if (!draftMeta) return base;
  return {
    useMemories: typeof draftMeta.useMemories === "boolean" ? draftMeta.useMemories : base.useMemories,
    generateMemories: draftMeta.memoryMode ? draftMeta.memoryMode === "enabled" : base.generateMemories,
  };
}

/* ── 1. Inline Composer Slash Cards (/memories, /status, /mcp) — W11UI-14 ── */

export type ComposerSlashCardKind = "memories" | "status" | "mcp";

export function ComposerSlashInlineCard({
  kind,
  onClose,
}: {
  kind: ComposerSlashCardKind;
  onClose: () => void;
}) {
  const { locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const conversationId = useAppStore((s) => s.conversationId);
  const activeConversation = useAppStore((s) =>
    s.conversationId ? s.conversations.find((item) => item.id === s.conversationId) : undefined,
  );
  const activeDraftId = useAppStore((s) => s.activeConversationDraftId);
  const messageCount = useAppStore((s) => s.messages.length);
  const currentModel = useAppStore((s) => s.currentModel);
  const effortLevel = useAppStore((s) => s.effortLevel);
  const contextUsage = useAppStore((s) => s.contextUsage);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const serviceTier = useServiceTier(conversationId, activeDraftId);
  const [draftMemorySettings, setDraftMemorySettings] = useState<MemorySettings>(() => readDraftMemorySettings(activeDraftId));
  const [pendingMemoryUpdate, setPendingMemoryUpdate] = useState<{ conversationId: string; generateMemories: boolean } | null>(null);
  const [memorySaving, setMemorySaving] = useState(false);
  const memoryRequestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const [copiedId, setCopiedId] = useState(false);

  useEscapeKey(onClose, true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    memoryRequestSeqRef.current += 1;
    setPendingMemoryUpdate(null);
    setMemorySaving(false);
    if (!conversationId) {
      setDraftMemorySettings(readDraftMemorySettings(activeDraftId));
    }
  }, [conversationId, activeDraftId]);

  const sessionId = getWebSocket()?.sessionId ?? "";
  const threadStarted = Boolean(conversationId) || messageCount > 0;
  const authoritativeGenerateFromConversation = memoryModeToGenerateBoolean(activeConversation?.memoryMode);
  const matchedConversationDraftMeta = useMemo(() => {
    if (!conversationId) return undefined;
    const drafts = useAppStore.getState().conversationDrafts;
    for (const draft of Object.values(drafts)) {
      if (draft.conversationId === conversationId) {
        return getDraftExtendedOptions(draft.id);
      }
    }
    return undefined;
  }, [conversationId]);
  const effectiveGenerateMemories = conversationId
    ? (pendingMemoryUpdate?.conversationId === conversationId
      ? pendingMemoryUpdate.generateMemories
      : (authoritativeGenerateFromConversation
        ?? (matchedConversationDraftMeta?.memoryMode ? matchedConversationDraftMeta.memoryMode === "enabled" : true)))
    : draftMemorySettings.generateMemories;
  const effectiveUseMemories = conversationId
    ? (typeof matchedConversationDraftMeta?.useMemories === "boolean"
      ? matchedConversationDraftMeta.useMemories
      : true)
    : draftMemorySettings.useMemories;

  const updateMemory = (patch: Partial<MemorySettings>) => {
    if (conversationId) {
      if (patch.generateMemories === undefined || memorySaving) return;
      const targetConversationId = conversationId;
      const nextGenerate = patch.generateMemories;
      const nextMode: "enabled" | "disabled" = nextGenerate ? "enabled" : "disabled";
      const requestSeq = ++memoryRequestSeqRef.current;
      setPendingMemoryUpdate({ conversationId: targetConversationId, generateMemories: nextGenerate });
      setMemorySaving(true);
      void (async () => {
        try {
          const result = await sendClientCommandAwaitResult(
            {
              type: "conversation.memory_mode.set",
              conversation_id: targetConversationId,
              memory_mode: nextMode,
            },
            "conversation.memory_mode.set",
            { silent: true },
          );
          const rejectedByReason = result.data?.applied === false
            || result.data?.reason === "run_active"
            || result.data?.reason === "invalid_memory_mode";
          const returnedMode = typeof result.data?.memory_mode === "string" ? result.data.memory_mode : undefined;
          const applied = commandResultSucceeded(result)
            && !rejectedByReason
            && (returnedMode === undefined || returnedMode === nextMode);
          if (!applied) {
            const fallbackMsg = isEn
              ? "Failed to update session memory setting."
              : "更新当前会话记忆设置失败。";
            pushToast(result.message || fallbackMsg, result.level === "warning" ? "warning" : "error");
            return;
          }
          const committedMode = returnedMode || nextMode;
          const incomingRevision = typeof result.data?.revision === "number" && Number.isSafeInteger(result.data.revision)
            ? result.data.revision
            : undefined;
          useAppStore.setState((state) => ({
            conversations: state.conversations.map((conv) => {
              if (conv.id !== targetConversationId) return conv;
              if (incomingRevision !== undefined && conv.revision !== undefined && incomingRevision < conv.revision) {
                return conv;
              }
              return {
                ...conv,
                memoryMode: committedMode,
                ...(typeof result.data?.memory_polluted === "boolean"
                  ? { memoryPolluted: result.data.memory_polluted }
                  : {}),
                ...(Array.isArray(result.data?.memory_pollution_sources)
                  ? {
                      memoryPollutionSources: result.data.memory_pollution_sources.filter(
                        (item): item is string => typeof item === "string" && Boolean(item.trim()),
                      ),
                    }
                  : {}),
                ...(incomingRevision !== undefined ? { revision: incomingRevision } : {}),
              };
            }),
          }));
        } catch (error) {
          const fallbackMsg = isEn
            ? "Failed to update session memory setting."
            : "更新当前会话记忆设置失败。";
          const message = error instanceof Error && error.message.trim()
            ? error.message
            : fallbackMsg;
          pushToast(message, "error");
        } finally {
          if (mountedRef.current && memoryRequestSeqRef.current === requestSeq) {
            setPendingMemoryUpdate((current) =>
              current?.conversationId === targetConversationId ? null : current,
            );
            setMemorySaving(false);
          }
        }
      })();
      return;
    }

    const next = { ...draftMemorySettings, ...patch };
    setDraftMemorySettings(next);
    const memoryMode: "enabled" | "disabled" = next.generateMemories ? "enabled" : "disabled";
    const state = useAppStore.getState();
    const draftId = state.activeConversationDraftId ?? state.startConversationDraft({
      bindWorkspace: Boolean(state.workingDirectory),
      appMode: state.appMode,
    });
    setDraftExtendedOptions(draftId, {
      memoryMode,
      useMemories: next.useMemories,
    });
  };

  const copyId = async (value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1500);
    } catch {
      pushToast(isEn ? "Failed to copy ID." : "复制 ID 失败。", "error");
    }
  };

  const usedTokens = contextUsage?.used ?? 0;
  const limitTokens = contextUsage?.limit ?? 0;
  const remainingTokens = Math.max(0, limitTokens - usedTokens);
  const usagePercent = limitTokens > 0 ? Math.min(100, Math.round((usedTokens / limitTokens) * 100)) : 0;

  return (
    <div
      role="region"
      data-testid={`composer-slash-card-${kind}`}
      aria-label={
        kind === "memories"
          ? formatMessage({ id: "composer.memoriesSlashCommand.dialogTitle", defaultMessage: "Chat memories" })
          : kind === "status"
            ? formatMessage({ id: "composer.statusSlashCommand.title", defaultMessage: "Status" })
            : formatMessage({ id: "composer.mcpSlashCommand.title", defaultMessage: "MCP" })
      }
      style={inlineCardStyle}
    >
      <div style={inlineCardHeaderStyle}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
          {kind === "memories" && <Brain size={14} aria-hidden="true" />}
          {kind === "status" && <Gauge size={14} aria-hidden="true" />}
          {kind === "mcp" && <Paperclip size={14} aria-hidden="true" />}
          <span>
            {kind === "memories"
              ? formatMessage({ id: "composer.memoriesSlashCommand.dialogTitle", defaultMessage: "Chat memories" })
              : kind === "status"
                ? formatMessage({ id: "composer.statusSlashCommand.title", defaultMessage: "Status" })
                : formatMessage({ id: "composer.mcpSlashCommand.title", defaultMessage: "MCP" })}
          </span>
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={formatMessage({ id: "composer.worktreePrompt.education.close", defaultMessage: "Close" })}
          className="mc-icon-btn"
          style={{ width: 22, height: 22 }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <div data-testid="composer-slash-card-subtitle" style={{ padding: "6px 10px 0", fontSize: 11, color: "var(--text-muted)" }}>
        {kind === "memories"
          ? (threadStarted
            ? formatMessage({ id: "composer.memoriesSlashCommand.existingThreadDialogSubtitle", defaultMessage: "These switches apply to the current chat" })
            : formatMessage({ id: "composer.memoriesSlashCommand.newThreadDialogSubtitle", defaultMessage: "These switches apply to the chat started from this composer" }))
          : kind === "status"
            ? formatMessage({ id: "composer.statusSlashCommand.description", defaultMessage: "Show chat ID, context usage, and rate limits" })
            : formatMessage({ id: "composer.mcpSlashCommand.description", defaultMessage: "Show MCP server status" })}
      </div>

      {kind === "memories" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "8px 10px" }}>
          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 10,
              opacity: threadStarted ? 0.65 : 1,
              cursor: threadStarted ? "not-allowed" : "pointer",
            }}
            title={threadStarted
              ? formatMessage({ id: "composer.memoriesSlashCommand.useMemoriesStartedDescription", defaultMessage: "Cannot be changed after conversation has started" })
              : undefined}
          >
            <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontWeight: 500, color: "var(--text-primary)" }}>
                {formatMessage({ id: "composer.memoriesSlashCommand.useMemoriesLabel", defaultMessage: "Use memories" })}
              </span>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {threadStarted
                  ? formatMessage({ id: "composer.memoriesSlashCommand.useMemoriesStartedDescription", defaultMessage: "Cannot be changed after conversation has started" })
                  : formatMessage({ id: "composer.memoriesSlashCommand.useMemoriesDescription", defaultMessage: "Let ChatGPT bring existing memories into this chat's context" })}
              </span>
            </span>
            <input
              type="checkbox"
              checked={effectiveUseMemories}
              disabled={threadStarted}
              onChange={(e) => updateMemory({ useMemories: e.target.checked })}
              aria-label={formatMessage({ id: "composer.memoriesSlashCommand.useMemoriesLabel", defaultMessage: "Use memories" })}
            />
          </label>
          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 10,
              opacity: memorySaving ? 0.65 : 1,
              cursor: memorySaving ? "wait" : "pointer",
            }}
          >
            <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontWeight: 500, color: "var(--text-primary)" }}>
                {formatMessage({ id: "composer.memoriesSlashCommand.generateMemoriesLabel", defaultMessage: "Generate memories" })}
              </span>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {formatMessage({ id: "composer.memoriesSlashCommand.generateMemoriesDescription", defaultMessage: "Allow ChatGPT to use this chat when creating new memories later" })}
              </span>
            </span>
            <input
              type="checkbox"
              checked={effectiveGenerateMemories}
              disabled={memorySaving}
              aria-busy={memorySaving || undefined}
              onChange={(e) => updateMemory({ generateMemories: e.target.checked })}
              aria-label={formatMessage({ id: "composer.memoriesSlashCommand.generateMemoriesLabel", defaultMessage: "Generate memories" })}
            />
          </label>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <button
              type="button"
              className="mc-btn-primary"
              data-testid="composer-slash-card-done"
              style={{ ...miniActionBtnStyle, background: "var(--accent-primary)", color: "#ffffff", borderColor: "transparent" }}
              onClick={onClose}
            >
              {formatMessage({ id: "composer.memoriesSlashCommand.done", defaultMessage: "Done" })}
            </button>
          </div>
        </div>
      )}

      {kind === "status" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: "8px 10px", fontSize: 12 }}>
          <div style={statusRowStyle}>
            <span style={{ color: "var(--text-muted)" }}>{formatMessage({ id: "composer.statusPlain.threadLabel", defaultMessage: "Thread:" })}</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontFamily: "var(--font-mono)", fontSize: 11 }}>
              <span>{conversationId || (isEn ? "(new draft)" : "（新草稿）")}</span>
              {conversationId && (
                <button
                  type="button"
                  onClick={() => void copyId(conversationId)}
                  className="mc-icon-btn"
                  style={{ width: 20, height: 20 }}
                  title={isEn ? "Copy thread ID" : "复制会话 ID"}
                  aria-label={isEn ? "Copy thread ID" : "复制会话 ID"}
                >
                  {copiedId ? <Check size={12} /> : <Copy size={12} />}
                </button>
              )}
            </span>
          </div>
          {sessionId && (
            <div style={statusRowStyle}>
              <span style={{ color: "var(--text-muted)" }}>{formatMessage({ id: "composer.statusPlain.sessionLabel", defaultMessage: "Session:" })}</span>
              <span style={{ fontFamily: "var(--font-mono)", fontSize: 11 }}>{sessionId}</span>
            </div>
          )}
          <div style={statusRowStyle}>
            <span style={{ color: "var(--text-muted)" }}>{formatMessage({ id: "composer.modelSlashCommand.title", defaultMessage: "Model" })}</span>
            <span>
              {currentModel || (isEn ? "Official account default" : "官方账号默认")}
              {effortLevel ? ` · ${effortLevel}` : ""}
              {serviceTier ? ` · ${serviceTier}` : ""}
            </span>
          </div>
          <div style={statusRowStyle}>
            <span style={{ color: "var(--text-muted)" }}>
              {formatMessage({ id: "composer.statusPlain.modelRateLimitSectionLabel", defaultMessage: "{modelName} limits:" }, { modelName: currentModel || (isEn ? "Model" : "模型") })}
            </span>
            <span>{formatMessage({ id: "composer.statusPlain.rateLimitUnavailable", defaultMessage: "Unavailable" })}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={statusRowStyle}>
              <span style={{ color: "var(--text-muted)" }}>{formatMessage({ id: "composer.statusPlain.contextLabel", defaultMessage: "Context:" })}</span>
              <span>
                {limitTokens > 0
                  ? `${usedTokens.toLocaleString()} / ${limitTokens.toLocaleString()} · ${formatMessage({ id: "composer.statusPlain.contextValueRemaining", defaultMessage: "{remaining}% remaining" }, { remaining: Math.max(0, 100 - usagePercent) })}`
                  : (isEn ? "No token usage reported yet" : "尚无上下文令牌统计")}
              </span>
            </div>
            {limitTokens > 0 && (
              <div style={{ height: 5, borderRadius: 99, background: "var(--surface-hover)", overflow: "hidden" }}>
                <div
                  style={{
                    height: "100%",
                    width: `${usagePercent}%`,
                    background: usagePercent >= 85 ? "var(--state-danger)" : "var(--accent-primary)",
                  }}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {kind === "mcp" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px", fontSize: 12 }}>
          {mcpServers.length === 0 ? (
            <div style={{ color: "var(--text-muted)", padding: "4px 0" }}>
              {formatMessage({ id: "composer.mcpStatus.emptyValue", defaultMessage: "No MCP servers configured" })}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 170, overflowY: "auto" }}>
              {mcpServers.map((server) => {
                const statusColor = server.status === "connected"
                  ? "var(--state-success, #22c55e)"
                  : server.status === "error"
                    ? "var(--state-danger)"
                    : "var(--text-muted)";
                const statusLabel = server.status === "connected"
                  ? (isEn ? "Connected" : "已连接")
                  : server.status === "starting" || server.status === "reconnecting"
                    ? formatMessage({ id: "composer.mcpStatus.loading", defaultMessage: "Loading MCP status…" })
                    : server.status === "error"
                      ? formatMessage({ id: "composer.mcpStatus.errorValue", defaultMessage: "Couldn’t load MCP status" })
                      : formatMessage({ id: "composer.mcpStatus.disabled", defaultMessage: "Disabled" });
                const authLabel = server.authStatus === "not_logged_in"
                  ? formatMessage({ id: "composer.mcpStatus.authLoggedOut", defaultMessage: "Not authenticated" })
                  : server.authStatus === "oauth"
                    ? formatMessage({ id: "composer.mcpStatus.authOauth", defaultMessage: "Authenticated (OAuth)" })
                    : server.authStatus === "unsupported"
                      ? formatMessage({ id: "composer.mcpStatus.authUnsupportedNoAuth", defaultMessage: "Authentication not supported" })
                      : "";
                return (
                  <div
                    key={server.name}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "4px 6px",
                      borderRadius: "var(--radius-sm, 6px)",
                      background: "var(--surface-page)",
                    }}
                  >
                    <span style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {server.title || server.name}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0, fontSize: 11 }}>
                      {typeof server.tools === "number" && (
                        <span style={{ color: "var(--text-muted)" }}>
                          {isEn ? `${server.tools} tools` : `${server.tools} 个工具`}
                        </span>
                      )}
                      {authLabel && <span style={{ color: "var(--text-muted)" }}>{authLabel}</span>}
                      <span style={{ color: statusColor, fontWeight: 500 }}>{statusLabel}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 2 }}>
            <button
              type="button"
              className="mc-btn-secondary"
              style={miniActionBtnStyle}
              onClick={() => { onClose(); openSettings("connectors"); }}
            >
              <Settings size={12} aria-hidden="true" />
              <span>{isEn ? "Configure MCP servers" : "管理 MCP 服务器"}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── 2. Sketch Canvas Modal (exports 草图.png) — W11UI-13 ── */

const SKETCH_COLORS = ["#111827", "#ef4444", "#2563eb", "#16a34a", "#f59e0b", "#7c3aed"];

export function ComposerSketchModal({
  onClose,
  onAttach,
  isAvailable = () => true,
}: {
  onClose: () => void;
  onAttach: (file: File) => void;
  isAvailable?: () => boolean;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const [strokeColor, setStrokeColor] = useState(SKETCH_COLORS[0]);
  const [strokeWidth, setStrokeWidth] = useState(3);
  const [hasStrokes, setHasStrokes] = useState(false);

  const activeRef = useRef(true);
  const available = () => activeRef.current && isAvailable();
  const close = () => {
    if (!activeRef.current) return;
    activeRef.current = false;
    onClose();
  };
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(close, true, dialogRef);
  useEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }, []);

  const pointOf = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
      y: ((event.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    canvas.setPointerCapture?.(event.pointerId);
    drawingRef.current = true;
    const pt = pointOf(event);
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = strokeWidth;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
    ctx.lineTo(pt.x + 0.1, pt.y + 0.1);
    ctx.stroke();
    setHasStrokes(true);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const pt = pointOf(event);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
  };

  const handlePointerUp = () => {
    drawingRef.current = false;
  };

  const clearCanvas = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    setHasStrokes(false);
  };

  const exportSketch = () => {
    const canvas = canvasRef.current;
    if (!canvas || !available()) return;
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (!available()) return;
        if (!blob) {
          pushToast(isEn ? "Failed to export sketch." : "导出草图失败。", "error");
          return;
        }
        onAttach(new File([blob], "草图.png", { type: "image/png" }));
        close();
      }, "image/png");
      return;
    }
    const dataUrl = canvas.toDataURL("image/png");
    const raw = atob(dataUrl.split(",")[1] || "");
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    if (!available()) return;
    onAttach(new File([bytes], "草图.png", { type: "image/png" }));
    close();
  };

  return (
    <div ref={dialogRef} tabIndex={-1} style={modalBackdropStyle} role="dialog" aria-modal="true" aria-label={isEn ? "Draw sketch" : "绘制草图"} data-testid="composer-sketch-modal">
      <div style={{ ...modalCardStyle, width: "min(640px, calc(100vw - 32px))" }}>
        <div style={modalHeaderStyle}>
          <strong>{isEn ? "Draw Sketch" : "绘制草图"}</strong>
          <button type="button" className="mc-icon-btn" onClick={close} aria-label={isEn ? "Close" : "关闭"}>
            <X size={14} />
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "6px 12px", borderBottom: "1px solid var(--border-subtle)" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {SKETCH_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                aria-label={color}
                aria-pressed={strokeColor === color}
                onClick={() => setStrokeColor(color)}
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  background: color,
                  border: strokeColor === color ? "2px solid var(--accent-primary)" : "1px solid var(--border-subtle)",
                  cursor: "pointer",
                  padding: 0,
                }}
              />
            ))}
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
            {[2, 4, 7].map((width) => (
              <button
                key={width}
                type="button"
                aria-pressed={strokeWidth === width}
                onClick={() => setStrokeWidth(width)}
                style={{
                  ...miniActionBtnStyle,
                  background: strokeWidth === width ? "var(--surface-active)" : "transparent",
                }}
              >
                {width}px
              </button>
            ))}
            <button type="button" style={miniActionBtnStyle} onClick={clearCanvas}>
              <Trash2 size={12} aria-hidden="true" />
              <span>{isEn ? "Clear" : "清空"}</span>
            </button>
          </div>
        </div>
        <div style={{ padding: 12, background: "var(--surface-page)" }}>
          <canvas
            ref={canvasRef}
            width={600}
            height={340}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            style={{
              width: "100%",
              height: 300,
              borderRadius: "var(--radius-md, 8px)",
              border: "1px solid var(--border-subtle)",
              background: "#ffffff",
              touchAction: "none",
              cursor: "crosshair",
              display: "block",
            }}
          />
        </div>
        <div style={modalFooterStyle}>
          <button type="button" style={miniActionBtnStyle} onClick={close}>
            {isEn ? "Cancel" : "取消"}
          </button>
          <button
            type="button"
            style={{
              ...miniActionBtnStyle,
              background: "var(--accent-primary)",
              color: "#ffffff",
              borderColor: "transparent",
              opacity: hasStrokes ? 1 : 0.65,
            }}
            onClick={exportSketch}
          >
            {isEn ? "Attach 草图.png" : "附加 草图.png"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── 3. Managed Worktree Onboarding Education Modal — W11UI-21 ── */

export function ManagedWorktreeGuideModal({
  onClose,
  onCreateWorktree,
}: {
  onClose: () => void;
  onCreateWorktree: () => void;
}) {
  const { formatMessage, formatRichMessage } = useI18n();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, dialogRef);
  const title = formatMessage({ id: "composer.worktreePrompt.education.title", defaultMessage: "Worktrees that just work" });
  const closeLabel = formatMessage({ id: "composer.worktreePrompt.education.close", defaultMessage: "Close" });
  const benefits = [
    { key: "background", id: "composer.worktreePrompt.education.benefit.background", defaultMessage: "<strong>Get started right away.</strong> Codex keeps working while your worktrees are created." },
    { key: "cleanup", id: "composer.worktreePrompt.education.benefit.cleanup", defaultMessage: "<strong>Cleanup is automatic.</strong> Codex takes care of it when you archive the chat." },
    { key: "multiple", id: "composer.worktreePrompt.education.benefit.multiple", defaultMessage: "<strong>Use as many as you need.</strong> Codex adds them to your chat summary." },
  ];
  const previewItems = [
    { id: "composer.worktreePrompt.education.preview.tests", defaultMessage: "Add tests" },
    { id: "composer.worktreePrompt.education.preview.navigation", defaultMessage: "Update navigation" },
    { id: "composer.worktreePrompt.education.preview.edgeCases", defaultMessage: "Fix edge cases" },
  ];
  return (
    <div ref={dialogRef} tabIndex={-1} style={modalBackdropStyle} role="dialog" aria-modal="true" aria-label={title} data-testid="managed-worktree-guide-modal">
      <div style={{ ...modalCardStyle, width: "min(480px, calc(100vw - 32px))" }}>
        <div style={modalHeaderStyle}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <GitBranch size={15} aria-hidden="true" />
            <span>{title}</span>
          </span>
          <button type="button" className="mc-icon-btn" onClick={onClose} aria-label={closeLabel}>
            <X size={14} />
          </button>
        </div>
        <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
          {benefits.map((benefit) => (
            <div key={benefit.key} style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              {formatRichMessage({ id: benefit.id, defaultMessage: benefit.defaultMessage }, {
                strong: (chunks) => <strong style={{ color: "var(--text-primary)" }}>{chunks}</strong>,
              })}
            </div>
          ))}
          <div data-testid="worktree-education-preview" style={{ borderRadius: "var(--radius-md, 8px)", border: "1px solid var(--border-subtle)", background: "var(--surface-page)", padding: "8px 10px", display: "flex", flexDirection: "column", gap: 4 }}>
            {previewItems.map((item) => (
              <div key={item.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <GitBranch size={12} aria-hidden="true" style={{ color: "var(--text-muted)" }} />
                <span>{formatMessage({ id: item.id, defaultMessage: item.defaultMessage })}</span>
              </div>
            ))}
          </div>
        </div>
        <div style={modalFooterStyle}>
          <button type="button" style={miniActionBtnStyle} onClick={onClose}>
            {closeLabel}
          </button>
          <button
            type="button"
            style={{ ...miniActionBtnStyle, background: "var(--accent-primary)", color: "#ffffff", borderColor: "transparent" }}
            onClick={() => { onClose(); onCreateWorktree(); }}
          >
            <GitBranch size={12} aria-hidden="true" />
            <span>{formatMessage({ id: "composer.worktreePrompt.education.try", defaultMessage: "Try it now" })}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── 4. Remote SSH Error Details Modal — W11UI-22 ── */

export function RemoteHostErrorModal({
  hostLabel,
  detail,
  onClose,
  onReconnect,
}: {
  hostLabel: string;
  detail: string;
  onClose: () => void;
  onReconnect: () => void;
}) {
  const { locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, dialogRef);

  const title = formatMessage({ id: "composer.remoteConnectionBanner.errorDetails", defaultMessage: "Connection error details" });
  const reconnectLabel = formatMessage({ id: "composer.remoteConnectionBanner.reconnect", defaultMessage: "Reconnect" });
  return (
    <div ref={dialogRef} tabIndex={-1} style={modalBackdropStyle} role="dialog" aria-modal="true" aria-label={title} data-testid="remote-host-error-modal">
      <div style={{ ...modalCardStyle, width: "min(500px, calc(100vw - 32px))" }}>
        <div style={modalHeaderStyle}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{title} · {hostLabel}</span>
          </span>
          <button type="button" className="mc-icon-btn" onClick={onClose} aria-label={formatMessage({ id: "composer.worktreePrompt.education.close", defaultMessage: "Close" })}>
            <X size={14} />
          </button>
        </div>
        <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
          <pre
            style={{
              margin: 0,
              padding: "10px 12px",
              borderRadius: "var(--radius-sm, 6px)",
              background: "var(--surface-page)",
              border: "1px solid var(--border-subtle)",
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 200,
              overflowY: "auto",
            }}
          >
            {detail}
          </pre>
        </div>
        <div style={modalFooterStyle}>
          <button
            type="button"
            style={miniActionBtnStyle}
            onClick={() => {
              void navigator.clipboard?.writeText(detail);
              pushToast(isEn ? "Copied diagnostics" : "已复制错误诊断", "info", 1800);
            }}
          >
            <Copy size={12} aria-hidden="true" />
            <span>{isEn ? "Copy details" : "复制诊断"}</span>
          </button>
          <button
            type="button"
            style={{ ...miniActionBtnStyle, background: "var(--accent-primary)", color: "#ffffff", borderColor: "transparent" }}
            onClick={() => { onClose(); onReconnect(); }}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{reconnectLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── 5. Worktree Start-Branch + Local .codex/environments Popover — W8FE1-20 & W11UI-21 ── */

export function WorktreeEnvPopover({
  workspaceRoot,
  currentBranch,
  isMultiRoot,
  onClose,
}: {
  workspaceRoot: string;
  currentBranch: string;
  isMultiRoot: boolean;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [branchQuery, setBranchQuery] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [selectedBranch, setSelectedBranch] = useState(currentBranch || "");
  const [carryUncommitted, setCarryUncommitted] = useState(false);
  const [hasSubmodules, setHasSubmodules] = useState(false);
  const [loadingBranches, setLoadingBranches] = useState(true);
  const [creating, setCreating] = useState(false);
  const [envQuery, setEnvQuery] = useState("");
  const [environments, setEnvironments] = useState<string[]>([]);
  const [selectedEnv, setSelectedEnv] = useState(() => readSelectedLocalEnvironment(workspaceRoot));
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active !== document.body && !popoverRef.current?.contains(active)) {
      previousFocusRef.current = active;
    }
  }, []);

  const handleClose = () => {
    const active = document.activeElement;
    const hadFocus = Boolean(active && popoverRef.current?.contains(active));
    const restoreTarget = previousFocusRef.current;
    onClose();
    if (hadFocus && restoreTarget?.isConnected) {
      queueMicrotask(() => restoreTarget.focus({ preventScroll: true }));
    }
  };

  useEscapeKey(handleClose, true, popoverRef);

  useEffect(() => {
    let active = true;
    setLoadingBranches(true);
    const branchUrl = new URL("/api/workspace/git/branches", apiBase());
    branchUrl.searchParams.set("workspace_root", workspaceRoot);
    void Promise.all([
      fetchWithTimeout(branchUrl, { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      listWorkspaceTree(workspaceRoot, ".").catch(() => null),
      listWorkspaceTree(workspaceRoot, ".codex/environments").catch(() => null),
    ]).then(([branchData, rootTree, envTree]) => {
      if (!active) return;
      const list = Array.isArray((branchData as { branches?: unknown } | null)?.branches)
        ? (branchData as { branches: string[] }).branches.filter((b): b is string => typeof b === "string" && b.trim().length > 0)
        : [];
      setBranches(list);
      if (!selectedBranch && list.length > 0) setSelectedBranch(currentBranch || list[0]);
      const rootChildren = rootTree?.children ?? [];
      setHasSubmodules(rootChildren.some((node) => node.name === ".gitmodules"));
      const envChildren = (envTree?.children ?? [])
        .filter((node) => !node.is_dir && /\.(toml|json|ya?ml)$/i.test(node.name))
        .map((node) => node.name.replace(/\.(toml|json|ya?ml)$/i, ""));
      setEnvironments(envChildren);
      setLoadingBranches(false);
    });
    return () => { active = false; };
  }, [workspaceRoot, currentBranch]);

  const { localBranches, remoteBranches } = useMemo(() => {
    const q = branchQuery.trim().toLowerCase();
    const filtered = q ? branches.filter((b) => b.toLowerCase().includes(q)) : branches;
    const local: string[] = [];
    const remote: string[] = [];
    for (const branch of filtered) {
      if (branch.startsWith("remotes/") || branch.startsWith("origin/")) remote.push(branch);
      else local.push(branch);
    }
    return { localBranches: local, remoteBranches: remote };
  }, [branches, branchQuery]);

  const filteredEnvs = useMemo(() => {
    const q = envQuery.trim().toLowerCase();
    return q ? environments.filter((e) => e.toLowerCase().includes(q)) : environments;
  }, [environments, envQuery]);

  const applyEnv = (envName: string) => {
    setSelectedEnv(envName);
    writeSelectedLocalEnvironment(workspaceRoot, envName);
    const state = useAppStore.getState();
    if (!state.conversationId && state.activeConversationDraftId) {
      setDraftExtendedOptions(state.activeConversationDraftId, { environmentName: envName || undefined });
    }
    pushToast(
      envName
        ? (isEn ? `Local environment: ${envName}` : `已选择本地环境：${envName}`)
        : (isEn ? "Reset to no local environment" : "已重置为无本地环境"),
      "info",
      2200,
    );
  };

  const createWorktreeFromSelection = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const state = useAppStore.getState();
      const created = await sendClientCommandAwaitResult(
        {
          type: "conversation.create",
          conversation_type: "main",
          git_isolated: true,
          workspace_root: workspaceRoot,
          permission_mode: toBackendPermissionMode(state.permissionMode),
          ...(selectedBranch ? { base_branch: selectedBranch.replace(/^remotes\//, "") } : {}),
          ...(carryUncommitted ? { include_uncommitted: true } : {}),
          ...(selectedEnv ? { environment_name: selectedEnv } : {}),
        },
        "conversation.create",
        { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS, silent: true },
      );
      if (!commandResultSucceeded(created)) {
        pushToast(created.message || (isEn ? "Failed to create worktree" : "创建 Worktree 失败"), "error");
        return;
      }
      pushToast(isEn ? "Isolated worktree created" : "已基于所选分支创建隔离 Worktree", "success");
      onClose();
    } finally {
      setCreating(false);
    }
  };

  return (
    <div
      ref={popoverRef}
      tabIndex={-1}
      role="dialog"
      aria-label={isEn ? "Worktree and local environment" : "Worktree 与本地环境"}
      data-testid="composer-worktree-env-popover"
      className="mc-dropdown-menu"
      style={{
        position: "absolute",
        bottom: "calc(100% + 6px)",
        left: 0,
        width: "min(340px, calc(100vw - 32px))",
        padding: 10,
        zIndex: "var(--z-dropdown)",
        display: "flex",
        flexDirection: "column",
        gap: 10,
        fontSize: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
          <GitBranch size={13} aria-hidden="true" />
          <span>{isEn ? "Worktree & Environment" : "Worktree 起始分支与环境"}</span>
        </span>
        <button type="button" className="mc-icon-btn" onClick={handleClose} aria-label={isEn ? "Close" : "关闭"} style={{ width: 22, height: 22 }}>
          <X size={13} />
        </button>
      </div>

      {hasSubmodules && (
        <div
          role="status"
          data-testid="worktree-submodule-warning"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 6,
            padding: "6px 8px",
            borderRadius: "var(--radius-sm, 6px)",
            background: "color-mix(in oklch, var(--state-warning, #f59e0b) 12%, var(--surface-page))",
            color: "var(--text-primary)",
            fontSize: 11,
            lineHeight: 1.4,
          }}
        >
          <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
          <span>
            {isEn
              ? "Git submodules (.gitmodules) detected. Submodules may require manual sync inside new worktrees."
              : "检测到 Git 子模块 (.gitmodules)：新建 Worktree 后可能需要手动更新子模块。"}
          </span>
        </div>
      )}

      {isMultiRoot && (
        <div
          role="note"
          title={isEn ? "Multi-root workspace: worktree isolation applies to the active Git root." : "多根目录项目：Worktree 隔离仅针对当前活动主 Git 仓库创建。"}
          style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-muted)" }}
        >
          <Info size={12} aria-hidden="true" />
          <span>{isEn ? "Multi-root project: applies to active Git root." : "多根目录项目：仅针对当前主仓库生效。"}</span>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        <div style={{ fontWeight: 500, color: "var(--text-secondary)" }}>
          {isEn ? "Start branch (Local / Remote)" : "起始分支（本地 / 远程）"}
        </div>
        <input
          type="text"
          value={branchQuery}
          onChange={(e) => setBranchQuery(e.target.value)}
          placeholder={isEn ? "Search local or remote branches…" : "搜索本地或远程分支…"}
          aria-label={isEn ? "Search worktree start branches" : "搜索 Worktree 起始分支"}
          style={popoverInputStyle}
        />
        <div style={{ maxHeight: 110, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
          {loadingBranches ? (
            <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 6px", color: "var(--text-muted)" }}>
              <LoaderCircle size={12} className="animate-spin" />
              <span>{isEn ? "Loading branches…" : "正在加载分支…"}</span>
            </div>
          ) : (
            <>
              {localBranches.length > 0 && (
                <>
                  <div style={popoverGroupHeadingStyle}>{isEn ? "Local" : "本地分支"}</div>
                  {localBranches.map((branch) => (
                    <button
                      key={`local:${branch}`}
                      type="button"
                      onClick={() => setSelectedBranch(branch)}
                      style={{
                        ...popoverOptionBtnStyle,
                        background: selectedBranch === branch ? "var(--surface-active)" : "transparent",
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{branch}</span>
                      {selectedBranch === branch && <Check size={12} />}
                    </button>
                  ))}
                </>
              )}
              {remoteBranches.length > 0 && (
                <>
                  <div style={popoverGroupHeadingStyle}>{isEn ? "Remote" : "远程分支"}</div>
                  {remoteBranches.map((branch) => (
                    <button
                      key={`remote:${branch}`}
                      type="button"
                      onClick={() => setSelectedBranch(branch)}
                      style={{
                        ...popoverOptionBtnStyle,
                        background: selectedBranch === branch ? "var(--surface-active)" : "transparent",
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{branch}</span>
                      {selectedBranch === branch && <Check size={12} />}
                    </button>
                  ))}
                </>
              )}
              {localBranches.length === 0 && remoteBranches.length === 0 && (
                <div style={{ padding: "4px 6px", color: "var(--text-muted)" }}>
                  {isEn ? "No matching branches" : "未找到匹配分支"}
                </div>
              )}
            </>
          )}
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", paddingTop: 2 }}>
          <input
            type="checkbox"
            checked={carryUncommitted}
            onChange={(e) => {
              const checked = e.target.checked;
              setCarryUncommitted(checked);
              const state = useAppStore.getState();
              if (!state.conversationId && state.activeConversationDraftId) {
                setDraftExtendedOptions(state.activeConversationDraftId, { includeUncommitted: checked });
              }
            }}
          />
          <span>{isEn ? "Carry uncommitted local changes" : "携带本地未提交更改"}</span>
        </label>
        <button
          type="button"
          disabled={creating}
          onClick={() => void createWorktreeFromSelection()}
          style={{
            ...miniActionBtnStyle,
            justifyContent: "center",
            background: "var(--accent-primary)",
            color: "#ffffff",
            borderColor: "transparent",
          }}
        >
          <GitBranch size={12} aria-hidden="true" />
          <span>{creating ? (isEn ? "Creating…" : "创建中…") : (isEn ? "Create Worktree" : "从此分支创建 Worktree")}</span>
        </button>
      </div>

      <div style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 5 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 500, color: "var(--text-secondary)" }}>
            <Laptop size={12} aria-hidden="true" />
            <span>{isEn ? "Local environment (.codex/environments)" : "本地环境 (.codex/environments)"}</span>
          </span>
          {selectedEnv && (
            <button type="button" onClick={() => applyEnv("")} style={{ ...popoverLinkStyle }} title={isEn ? "Reset default" : "恢复默认"}>
              <RotateCcw size={11} aria-hidden="true" />
              <span>{isEn ? "Reset" : "重置"}</span>
            </button>
          )}
        </div>
        <input
          type="text"
          value={envQuery}
          onChange={(e) => setEnvQuery(e.target.value)}
          placeholder={isEn ? "Filter local environments…" : "搜索本地环境配置…"}
          aria-label={isEn ? "Filter local environments" : "搜索本地环境"}
          style={popoverInputStyle}
        />
        <div style={{ maxHeight: 84, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
          <button
            type="button"
            onClick={() => applyEnv("")}
            style={{
              ...popoverOptionBtnStyle,
              background: !selectedEnv ? "var(--surface-active)" : "transparent",
            }}
          >
            <span>{isEn ? "No environment" : "无环境（默认）"}</span>
            {!selectedEnv && <Check size={12} />}
          </button>
          {filteredEnvs.map((envName) => (
            <button
              key={envName}
              type="button"
              onClick={() => applyEnv(envName)}
              style={{
                ...popoverOptionBtnStyle,
                background: selectedEnv === envName ? "var(--surface-active)" : "transparent",
              }}
            >
              <span>{envName}</span>
              {selectedEnv === envName && <Check size={12} />}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingTop: 2 }}>
          <button
            type="button"
            onClick={() => { onClose(); openSettings("worktrees"); }}
            style={popoverLinkStyle}
          >
            <Settings size={11} aria-hidden="true" />
            <span>{isEn ? "Additional settings" : "更多环境设置"}</span>
          </button>
          <button
            type="button"
            onClick={() => { onClose(); openSettings("workspaceGit"); }}
            style={popoverLinkStyle}
          >
            <span>{isEn ? "Git settings" : "Git 设置"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export type ComposerBrowserAccessPrompt = {
  requestId: string;
  origin: string;
  host: string;
  reason?: string;
  approvalRequestId?: string;
};

export type ComposerToolSuggestionCard = {
  id: string;
  kind: "plugin" | "mcp" | "connector";
  name: string;
  description?: string;
  settingsTab?: "plugins" | "connectors" | "general";
  ready?: boolean;
  resumePrompt?: string;
};

export type ComposerRemoteReconnectNotice = {
  status: "connecting" | "reconnecting" | "error";
  retryInSec?: number;
  errorDetail?: string;
  localHistoryMissing?: boolean;
  connectionId?: string;
  connectionName?: string;
  kind?: "ssh" | "wsl";
};

export type ComposerLegacyWslBannerState = "checking" | "createProject" | "openConnections";

export type ComposerWindowsSandboxNotice = {
  status: "initializing" | "error" | "unavailable";
  code?: string;
  message?: string;
};

// Codex 647747.79f6dafb28.js Eu6K: learn-more target inside the full access beacon.
const FULL_ACCESS_WARNING_HELP_URL = "https://learn.chatgpt.com/docs/sandboxing?surface=app";
const openFullAccessWarningHelp = () => isDesktop()
  ? openExternal(FULL_ACCESS_WARNING_HELP_URL)
  : window.open(FULL_ACCESS_WARNING_HELP_URL, "_blank", "noopener,noreferrer");

export function ComposerStatusBanners({
  fullAccessWarning,
  onDismissFullAccessForSession,
  onDismissFullAccessForThirtyDays,
  wideMode,
  conversationId,
  workingDirectory,
  subagents,
  subagentsExpanded,
  onToggleSubagentsExpanded,
  showWorktreeSuggestion,
  worktreeBranch,
  onOpenWorktreeGuide,
  onDismissWorktreeSuggestion,
  remoteReconnectNotice,
  remoteCountdown,
  onOpenRemoteErrorModal,
  onReconnectRemote,
  windowsSandboxNotice,
  onRetryWindowsSandbox,
  onDismissWindowsSandbox,
  legacyWslState,
  onDismissWslBanner,
  browserAccessPrompt,
  onResolveBrowserAccess,
  toolSuggestion,
  toolSuggestionReady,
  onDismissToolSuggestion,
  audioRecordingState,
  onStopAudioRecording,
  slowStartNotice,
}: {
  fullAccessWarning: boolean;
  onDismissFullAccessForSession: () => void;
  onDismissFullAccessForThirtyDays: () => void;
  wideMode: boolean;
  conversationId: string | null;
  workingDirectory: string;
  subagents: SubagentState[];
  subagentsExpanded: boolean;
  onToggleSubagentsExpanded: () => void;
  showWorktreeSuggestion: boolean;
  worktreeBranch?: string;
  onOpenWorktreeGuide: () => void;
  onDismissWorktreeSuggestion: () => void;
  remoteReconnectNotice: ComposerRemoteReconnectNotice | null;
  remoteCountdown: number;
  onOpenRemoteErrorModal: () => void;
  onReconnectRemote: () => void;
  windowsSandboxNotice: ComposerWindowsSandboxNotice | null;
  onRetryWindowsSandbox: () => void;
  onDismissWindowsSandbox: () => void;
  legacyWslState: ComposerLegacyWslBannerState | null;
  onDismissWslBanner: () => void;
  browserAccessPrompt: ComposerBrowserAccessPrompt | null;
  onResolveBrowserAccess: (decision: "allow_site" | "deny" | "allow_any") => void;
  toolSuggestion: ComposerToolSuggestionCard | null;
  toolSuggestionReady: boolean;
  onDismissToolSuggestion: () => void;
  audioRecordingState: { active: boolean; elapsedSec: number };
  onStopAudioRecording: (attach: boolean) => void;
  slowStartNotice: boolean;
}) {
  const { locale, formatMessage, formatRichMessage } = useI18n();
  const isEn = locale === "en-US";
  const width = wideMode ? "var(--chat-wide-axis-width)" : "var(--chat-composer-axis-width)";
  const activeSubagents = useMemo(
    () => subagents.filter((agent) => !["done", "cancelled", "error"].includes(agent.status)),
    [subagents],
  );
  const bannerBox: React.CSSProperties = {
    width,
    margin: "0 auto 6px",
    padding: "6px 10px",
    borderRadius: "var(--radius-md, 10px)",
    border: "1px solid var(--border-subtle)",
    background: "var(--surface-elevated)",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    fontSize: 12,
  };

  const fullAccessWarningTitle = formatMessage({ id: "composer.fullAccessWarning.title", defaultMessage: "Full access is on" });
  const fullAccessDismissSessionLabel = formatMessage({
    id: "composer.fullAccessWarning.dismissForSessionLabel",
    defaultMessage: "Dismiss Full access warning for this session",
  });
  const beaconLinkStyle: React.CSSProperties = {
    border: 0,
    background: "transparent",
    padding: 0,
    font: "inherit",
    color: "inherit",
    textDecoration: "underline",
    textUnderlineOffset: 2,
    cursor: "pointer",
  };

  return (
    <>
      {fullAccessWarning && (
        <div
          data-testid="full-access-warning-banner"
          role="status"
          aria-live="polite"
          className="composer-full-access-warning-banner"
          style={{
            width,
            margin: "0 auto 6px",
            padding: "10px 12px",
            borderRadius: "var(--radius-lg, 12px)",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            fontSize: 12,
          }}
        >
          <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1, color: "var(--state-warning, #f59e0b)" }} />
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 13, fontWeight: 600, lineHeight: 1.35, color: "var(--text-primary)" }}>
              {fullAccessWarningTitle}
            </h3>
            <p style={{ margin: 0, lineHeight: 1.45, color: "var(--text-secondary)" }}>
              {formatMessage({
                id: "composer.fullAccessWarning.risks",
                defaultMessage: "ChatGPT can edit any file and run commands with internet access without your approval. This increases the risk of data loss, exposed information, and unexpected changes.",
              })}{" "}
              {formatRichMessage(
                { id: "composer.fullAccessWarning.learnMoreAboutRisks", defaultMessage: "<link>Learn more</link> about elevated risks." },
                { link: (chunks) => <button type="button" className="composer-full-access-warning-link" onClick={openFullAccessWarningHelp} style={beaconLinkStyle}>{chunks}</button> },
              )}
            </p>
            <div style={{ marginTop: 2 }}>
              <button type="button" className="composer-full-access-warning-dismiss" onClick={onDismissFullAccessForThirtyDays} style={beaconLinkStyle}>
                {formatMessage({ id: "composer.fullAccessWarning.dismissForThirtyDays", defaultMessage: "Don’t show again" })}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="mc-icon-btn"
            aria-label={fullAccessDismissSessionLabel}
            title={fullAccessDismissSessionLabel}
            onClick={onDismissFullAccessForSession}
            style={{ width: 20, height: 20, flexShrink: 0 }}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {subagents.length > 0 && (
        <div
          data-testid="composer-subagents-bar"
          role="region"
          aria-label={isEn ? "Background agents" : "后台子代理"}
          style={{ ...bannerBox, padding: 0, flexDirection: "column", alignItems: "stretch", gap: 0, overflow: "hidden" }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "5px 10px" }}>
            <button
              type="button"
              onClick={onToggleSubagentsExpanded}
              aria-expanded={subagentsExpanded}
              aria-label={formatMessage({
                id: subagentsExpanded ? "composer.backgroundSubagents.collapse" : "composer.backgroundSubagents.expand",
                defaultMessage: subagentsExpanded ? "Collapse background agent details" : "Expand background agent details",
              })}
              style={{ display: "inline-flex", alignItems: "center", gap: 6, border: 0, background: "transparent", color: "var(--text-primary)", cursor: "pointer", padding: 0, fontSize: 12, fontWeight: 500 }}
            >
              {subagentsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Bot size={13} aria-hidden="true" />
              <span>
                {formatMessage({
                  id: "composer.backgroundSubagents.summary",
                  defaultMessage: "{count, plural, one {# background agent} other {# background agents}}",
                }, { count: subagents.length })}
                {subagentsExpanded ? ` ${formatMessage({ id: "composer.backgroundSubagents.invokeAgents", defaultMessage: "(@ to tag agents)" })}` : ""}
              </span>
            </button>
            {activeSubagents.length > 0 && (
              <button
                type="button"
                title={formatMessage({ id: "composer.backgroundSubagents.stopAllTooltip", defaultMessage: "Stop all subagents in this chat" })}
                onClick={() => {
                  if (conversationId) {
                    for (const agent of activeSubagents) {
                      sendClientCommand({ type: "subagent.cancel", subagent_id: agent.id, conversation_id: conversationId });
                    }
                  }
                  pushToast(isEn ? "Stop signal sent to all running subagents." : "已向所有运行中的子代理发送停止指令。", "info", 2200);
                }}
                style={{ ...miniActionBtnStyle, padding: "2px 7px", fontSize: 11, color: "var(--state-danger)" }}
              >
                <Square size={10} aria-hidden="true" />
                <span>{formatMessage({ id: "composer.backgroundSubagents.stopAll", defaultMessage: "Stop all" })}</span>
              </button>
            )}
          </div>
          {subagentsExpanded && (
            <div style={{ borderTop: "1px solid var(--border-subtle)", padding: "6px 10px", display: "flex", flexDirection: "column", gap: 5 }}>
              {subagents.map((agent) => {
                const isClosed = ["done", "cancelled", "error"].includes(agent.status);
                const statusText = agent.status === "running"
                  ? formatMessage({ id: "composer.backgroundSubagents.row.activeLabel", defaultMessage: "is working" })
                  : agent.status === "pending" || agent.status === "blocked"
                    ? formatMessage({ id: "composer.backgroundSubagents.row.waitingLabel", defaultMessage: "is awaiting instruction" })
                    : agent.status === "done"
                      ? formatMessage({ id: "composer.backgroundSubagents.row.doneLabel", defaultMessage: "is done" })
                      : agent.status === "cancelled"
                        ? (isEn ? "Stopped" : "已停止")
                        : (isEn ? "Failed" : "失败");
                return (
                  <div
                    key={agent.id}
                    title={agent.model
                      ? formatMessage({ id: "composer.backgroundSubagents.row.modelTooltip", defaultMessage: "Uses {model}" }, { model: agent.model })
                      : (agent.summary || agent.role)}
                    style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <span style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{agent.role || agent.id}</span>
                      <span style={{ fontSize: 11, color: isClosed ? "var(--text-muted)" : "var(--accent-primary)" }}>{statusText}</span>
                    </span>
                    {!isClosed && (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          onClick={() => window.dispatchEvent(new CustomEvent("composer:insert-text", { cancelable: true, detail: { text: `@agent:${agent.role || agent.id} ` } }))}
                          style={{ ...miniActionBtnStyle, padding: "1px 6px", fontSize: 11 }}
                        >
                          @
                        </button>
                        <button
                          type="button"
                          onClick={() => { if (conversationId) sendClientCommand({ type: "subagent.cancel", subagent_id: agent.id, conversation_id: conversationId }); }}
                          style={{ ...miniActionBtnStyle, padding: "1px 6px", fontSize: 11, color: "var(--state-danger)" }}
                        >
                          {isEn ? "Stop" : "停止"}
                        </button>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {showWorktreeSuggestion && (
        <div data-testid="composer-worktree-suggestion-banner" role="status" style={bannerBox}>
          <span style={{ display: "inline-flex", alignItems: "flex-start", gap: 6, minWidth: 0 }}>
            <GitBranch size={13} aria-hidden="true" style={{ marginTop: 2 }} />
            <span style={{ display: "inline-flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
              <span style={{ fontWeight: 600 }}>
                {formatMessage({ id: "composer.worktreeOnboardingBanner.title", defaultMessage: "Start another chat without disturbing your work" })}
              </span>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {formatMessage({ id: "composer.worktreeOnboardingBanner.description", defaultMessage: "A Git worktree gives your chat its own workspace" })}
              </span>
            </span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <button type="button" onClick={() => window.dispatchEvent(new CustomEvent("composer:switch-execution-target", { detail: { target: "worktree" } }))} style={{ ...miniActionBtnStyle, padding: "2px 7px", fontSize: 11, background: "var(--accent-primary)", color: "#ffffff", borderColor: "transparent" }}>
              {formatMessage({ id: "composer.worktreeOnboardingBanner.newWorktree", defaultMessage: "New worktree" })}
            </button>
            <button type="button" onClick={onOpenWorktreeGuide} style={popoverLinkStyle}>
              {formatMessage({ id: "composer.worktreeOnboardingBanner.help", defaultMessage: "Learn more" })}
            </button>
            <button type="button" aria-label={formatMessage({ id: "composer.worktreeOnboardingBanner.dismissLabel", defaultMessage: "Dismiss worktree suggestion" })} onClick={onDismissWorktreeSuggestion} className="mc-icon-btn" style={{ width: 20, height: 20 }}>
              <X size={12} />
            </button>
          </span>
        </div>
      )}

      {remoteReconnectNotice && (() => {
        const connectionName = remoteReconnectNotice.connectionName || "";
        const text = remoteReconnectNotice.status === "connecting"
          ? formatMessage({ id: "composer.remoteConnectionBanner.connecting", defaultMessage: "Connecting to {connectionName}…" }, { connectionName })
          : remoteReconnectNotice.status === "error"
            ? formatMessage({ id: "composer.remoteConnectionBanner.failed", defaultMessage: "Couldn’t reconnect to {connectionName}" }, { connectionName })
            : `${formatMessage({ id: "composer.remoteConnectionBanner.reconnecting", defaultMessage: "Connection to {connectionName} was lost. Reconnecting…" }, { connectionName })} ${
              remoteCountdown > 0
                ? formatMessage({ id: "composer.remoteConnectionBanner.retryCountdown", defaultMessage: "Retrying in {seconds, plural, one {# second} other {# seconds}}…" }, { seconds: remoteCountdown })
                : formatMessage({ id: "composer.remoteConnectionBanner.retryDue", defaultMessage: "Retrying…" })
            }`;
        return (
          <div
            data-testid="composer-ssh-reconnect-banner"
            role="alert"
            style={{ ...bannerBox, borderColor: "color-mix(in oklch, var(--state-warning, #f59e0b) 40%, var(--border-subtle))" }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {remoteReconnectNotice.status === "connecting"
                ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                : <AlertTriangle size={13} aria-hidden="true" />}
              <span>{text}</span>
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {remoteReconnectNotice.errorDetail && (
                <button type="button" onClick={onOpenRemoteErrorModal} style={popoverLinkStyle}>
                  {formatMessage({ id: "composer.remoteConnectionBanner.errorDetails", defaultMessage: "Connection error details" })}
                </button>
              )}
              {remoteReconnectNotice.status !== "connecting" && (
                <button type="button" onClick={onReconnectRemote} style={{ ...miniActionBtnStyle, padding: "2px 7px", fontSize: 11 }}>
                  <RefreshCw size={11} aria-hidden="true" />
                  <span>
                    {remoteReconnectNotice.status === "error"
                      ? formatMessage({ id: "composer.remoteConnectionBanner.reconnect", defaultMessage: "Reconnect" })
                      : formatMessage({ id: "composer.remoteConnectionBanner.retryNow", defaultMessage: "Retry now" })}
                  </span>
                </button>
              )}
            </span>
          </div>
        );
      })()}

      {windowsSandboxNotice && (
        <div data-testid="composer-windows-sandbox-banner" role="status" style={bannerBox}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {windowsSandboxNotice.status === "initializing" ? <LoaderCircle size={13} className="animate-spin" /> : <ShieldAlert size={13} />}
            <span>
              {windowsSandboxNotice.status === "initializing"
                ? (isEn ? "Initializing Windows sandbox in background…" : "正在后台初始化 Windows 沙箱环境…")
                : (windowsSandboxNotice.message || (isEn
                  ? `Windows sandbox unavailable${windowsSandboxNotice.code ? ` (${windowsSandboxNotice.code})` : ""}. You can retry or continue in restricted non-admin mode.`
                  : `Windows 沙箱异常${windowsSandboxNotice.code ? `（错误码 ${windowsSandboxNotice.code}）` : ""}，可重试初始化或以非管理员受限模式继续。`))}
            </span>
          </span>
          {windowsSandboxNotice.status !== "initializing" && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <button type="button" onClick={onRetryWindowsSandbox} style={{ ...miniActionBtnStyle, padding: "2px 7px", fontSize: 11 }}>
                {isEn ? "Retry" : "重试"}
              </button>
              <button type="button" onClick={() => { onDismissWindowsSandbox(); openSettings("advanced"); }} style={popoverLinkStyle}>
                {isEn ? "Settings" : "安全设置"}
              </button>
            </span>
          )}
        </div>
      )}

      {legacyWslState && (() => {
        const message = legacyWslState === "checking"
          ? { id: "composer.legacyWslMigrationBanner.checking", defaultMessage: "Legacy WSL mode is active. Checking for a matching WSL project…" }
          : legacyWslState === "createProject"
            ? { id: "composer.legacyWslMigrationBanner.createProject", defaultMessage: "Legacy WSL mode is active. Create a matching WSL project to continue this chat in the new remote WSL flow" }
            : { id: "composer.legacyWslMigrationBanner.openConnections", defaultMessage: "Legacy WSL mode is active. Connect WSL to move future work to the new remote WSL flow" };
        const cta = legacyWslState === "createProject"
          ? { id: "composer.legacyWslMigrationBanner.createProjectCta", defaultMessage: "Create WSL project" }
          : { id: "composer.legacyWslMigrationBanner.openConnectionsCta", defaultMessage: "Open WSL connections" };
        return (
          <div data-testid="composer-wsl-migration-banner" role="status" style={bannerBox}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {legacyWslState === "checking"
                ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                : <Laptop size={13} aria-hidden="true" />}
              <span>{formatMessage(message)}</span>
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {legacyWslState !== "checking" && (
                <button type="button" onClick={() => openSettings("connections")} style={{ ...miniActionBtnStyle, padding: "2px 7px", fontSize: 11 }}>
                  {formatMessage(cta)}
                </button>
              )}
              <button type="button" aria-label={formatMessage({ id: "composer.worktreePrompt.education.close", defaultMessage: "Close" })} onClick={onDismissWslBanner} className="mc-icon-btn" style={{ width: 20, height: 20 }}>
                <X size={12} />
              </button>
            </span>
          </div>
        );
      })()}

      {browserAccessPrompt && (
        <div
          data-testid="composer-browser-access-prompt"
          role="alertdialog"
          aria-label={isEn ? "Embedded browser website access" : "内置浏览器网站访问授权"}
          style={{ ...bannerBox, flexDirection: "column", alignItems: "stretch", gap: 6 }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 500 }}>
            <Globe size={14} aria-hidden="true" />
            <span>
              {isEn
                ? `Allow embedded browser to access ${browserAccessPrompt.host}?`
                : `是否允许内置浏览器访问网站 ${browserAccessPrompt.host}？`}
            </span>
          </div>
          {browserAccessPrompt.reason && (
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{browserAccessPrompt.reason}</div>
          )}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
            <button type="button" onClick={() => onResolveBrowserAccess("deny")} style={{ ...miniActionBtnStyle, padding: "3px 8px", fontSize: 11 }}>
              {isEn ? "Deny" : "拒绝"}
            </button>
            <button type="button" onClick={() => onResolveBrowserAccess("allow_any")} style={{ ...miniActionBtnStyle, padding: "3px 8px", fontSize: 11, color: "var(--state-danger)" }}>
              {isEn ? "Allow any website" : "允许任意网站"}
            </button>
            <button type="button" onClick={() => onResolveBrowserAccess("allow_site")} style={{ ...miniActionBtnStyle, padding: "3px 9px", fontSize: 11, background: "var(--accent-primary)", color: "#ffffff", borderColor: "transparent" }}>
              {isEn ? `Allow ${browserAccessPrompt.host}` : "仅允许此网站"}
            </button>
          </div>
        </div>
      )}

      {toolSuggestion && (
        <div
          data-testid="composer-tool-suggestion-card"
          role="region"
          aria-label={isEn ? "Recommended tool or connector" : "推荐工具/连接器续跑卡片"}
          style={bannerBox}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Wrench size={13} aria-hidden="true" />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <strong>{toolSuggestion.name}</strong>
              {toolSuggestion.description ? ` — ${toolSuggestion.description}` : ""}
              {toolSuggestionReady ? (isEn ? " (Ready)" : "（已就绪）") : ""}
            </span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {!toolSuggestionReady && (
              <button type="button" onClick={() => openSettings(toolSuggestion.settingsTab || (toolSuggestion.kind === "plugin" ? "plugins" : "connectors"))} style={{ ...miniActionBtnStyle, padding: "2px 8px", fontSize: 11 }}>
                <Settings size={11} aria-hidden="true" />
                <span>{isEn ? "Configure" : "安装/配置"}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                const resume = toolSuggestion.resumePrompt || (isEn ? `Continue using ${toolSuggestion.name}.` : `工具 ${toolSuggestion.name} 已就绪，请继续刚才的任务。`);
                onDismissToolSuggestion();
                void sendChatMessage({ displayContent: resume, backendContent: resume, conversationId: conversationId || undefined });
              }}
              style={{ ...miniActionBtnStyle, padding: "2px 8px", fontSize: 11, background: "var(--accent-primary)", color: "#ffffff", borderColor: "transparent" }}
            >
              {isEn ? "Continue" : "继续"}
            </button>
            <button type="button" onClick={onDismissToolSuggestion} className="mc-icon-btn" style={{ width: 20, height: 20 }} aria-label={isEn ? "Dismiss" : "关闭"}>
              <X size={12} />
            </button>
          </span>
        </div>
      )}

      {audioRecordingState.active && (
        <div
          data-testid="composer-audio-recording-bar"
          role="status"
          style={{ ...bannerBox, borderColor: "color-mix(in oklch, var(--state-danger) 40%, var(--border-subtle))" }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--state-danger)" }}>
            <Mic size={13} aria-hidden="true" />
            <span>
              {isEn
                ? `Recording audio… ${audioRecordingState.elapsedSec}s (max 37.5 MB)`
                : `正在录制音频… ${audioRecordingState.elapsedSec} 秒（上限 37.5 MB）`}
            </span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <button type="button" onClick={() => onStopAudioRecording(false)} style={{ ...miniActionBtnStyle, padding: "2px 7px", fontSize: 11 }}>
              {isEn ? "Cancel" : "取消"}
            </button>
            <button type="button" onClick={() => onStopAudioRecording(true)} style={{ ...miniActionBtnStyle, padding: "2px 8px", fontSize: 11, background: "var(--state-danger)", color: "#ffffff", borderColor: "transparent" }}>
              {isEn ? "Stop & attach" : "完成并附加"}
            </button>
          </span>
        </div>
      )}

      {slowStartNotice && (
        <div
          data-testid="composer-slow-start-notice"
          role="status"
          style={{ width, margin: "0 auto 4px", padding: "4px 10px", fontSize: 11, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6 }}
        >
          <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
          <span>{formatMessage({ id: "composer.threadStartTakingLonger", defaultMessage: "It is taking longer than usual to start your chat" })}</span>
        </div>
      )}
    </>
  );
}

const inlineCardStyle: React.CSSProperties = {
  marginBottom: 8,
  borderRadius: "var(--radius-md, 10px)",
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-elevated)",
  overflow: "hidden",
  fontSize: "var(--text-sm)",
};

const inlineCardHeaderStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  padding: "6px 10px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-page)",
  fontSize: 12,
};

const statusRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};

const miniActionBtnStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  padding: "4px 9px",
  borderRadius: "var(--radius-sm, 6px)",
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-page)",
  color: "var(--text-primary)",
  fontSize: 12,
  cursor: "pointer",
};

const modalBackdropStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: "var(--z-modal, 1200)" as unknown as number,
  background: "rgba(0, 0, 0, 0.42)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
};

const modalCardStyle: React.CSSProperties = {
  borderRadius: "var(--radius-lg, 12px)",
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-elevated)",
  boxShadow: "var(--shadow-lg, 0 18px 42px rgba(0,0,0,0.28))",
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
};

const modalHeaderStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  padding: "10px 14px",
  borderBottom: "1px solid var(--border-subtle)",
  fontSize: 13,
};

const modalFooterStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: 8,
  padding: "10px 14px",
  borderTop: "1px solid var(--border-subtle)",
};

const popoverInputStyle: React.CSSProperties = {
  width: "100%",
  padding: "5px 8px",
  borderRadius: "var(--radius-sm, 6px)",
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-page)",
  color: "var(--text-primary)",
  fontSize: 12,
  outline: "none",
};

const popoverGroupHeadingStyle: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 600,
  color: "var(--text-muted)",
  padding: "3px 6px 1px",
  textTransform: "uppercase",
};

const popoverOptionBtnStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 6,
  width: "100%",
  padding: "4px 6px",
  border: 0,
  borderRadius: "var(--radius-sm, 5px)",
  color: "var(--text-primary)",
  fontSize: 12,
  cursor: "pointer",
  textAlign: "left",
};

const popoverLinkStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  border: 0,
  background: "transparent",
  color: "var(--accent-primary)",
  fontSize: 11,
  cursor: "pointer",
  padding: 0,
};
