import { useState } from "react";
import {
  CircleAlert,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Layers,
  LoaderCircle,
  MessageSquare,
} from "../../../lib/icons";
import { useI18n } from "../../../i18n";
import type { ToolCallRecord } from "../../../lib/tool-call-reducer";
import { isToolCallExecuting } from "../../../lib/tool-call-reducer";
import { getRecordOutputText, recordPresentationStatus } from "../../cells/activityCellHelpers";
import { useAppStore } from "../../../stores";
import "./CodexAppToolCard.css";

export type CodexAppToolSemanticState =
  | "active"
  | "completed"
  | "following"
  | "failed"
  | "failedFollowing"
  | "other";

const CODEX_APP_TOOL_NAMES = new Set([
  "list_threads",
  "read_thread",
  "create_thread",
  "search_threads",
  "switch_thread",
  "archive_thread",
  "rename_thread",
  "wait_threads",
  "send_message_to_thread",
  "fork_thread",
  "handoff_thread",
  "get_handoff_status",
  "set_thread_archived",
  "set_thread_title",
  "set_thread_pinned",
  "list_projects",
  "create_project",
  "move_thread_to_project",
  "read_thread_terminal",
  "read_settings",
  "write_settings",
  "list_windows",
  "focus_window",
  "get_active_context",
  "get_workspace_state",
  "list_tabs",
  "focus_tab",
  "open_review_tab",
  "toggle_review_tab",
  "toggle_workspace_tabs",
  "open_settings",
  "open_panel",
  "open_code_review",
  "open_feedback",
  "open_artifact_editor",
  "open_browser_url",
  "show_notification",
  "show_mini_overlay",
  "toggle_sidebar",
  "list_automations",
  "run_automation",
  "list_plugins",
]);

export function normalizeCodexAppToolName(record: Pick<ToolCallRecord, "name" | "args">): string | null {
  const raw = String(record.name || "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.startsWith("mcp__codex_app__")) {
    return raw.slice("mcp__codex_app__".length);
  }
  if (lower.startsWith("codex_app:") || lower.startsWith("codex_app.") || lower.startsWith("codex_app/")) {
    return raw.slice("codex_app:".length);
  }
  if (lower.startsWith("localconversation.codextool.")) {
    return raw.slice("localConversation.codexTool.".length);
  }
  const server = String((record.args as Record<string, unknown> | undefined)?.server || (record.args as Record<string, unknown> | undefined)?.mcp_server || "").toLowerCase();
  if (server === "codex_app") {
    return String((record.args as Record<string, unknown> | undefined)?.tool || raw);
  }
  if (CODEX_APP_TOOL_NAMES.has(lower)) {
    return lower;
  }
  return null;
}

export function isCodexAppToolRecord(record: Pick<ToolCallRecord, "name" | "args">): boolean {
  return normalizeCodexAppToolName(record) !== null;
}

export function resolveCodexAppToolSemanticState(record: ToolCallRecord): CodexAppToolSemanticState {
  const args = (record.args || {}) as Record<string, unknown>;
  const explicitState = String(
    args.codexToolState
    ?? args.followState
    ?? (record as unknown as { codexToolState?: string }).codexToolState
    ?? "",
  ).trim();
  if (
    explicitState === "active"
    || explicitState === "completed"
    || explicitState === "following"
    || explicitState === "failed"
    || explicitState === "failedFollowing"
    || explicitState === "other"
  ) {
    return explicitState;
  }
  const isFollowing = Boolean(args.follow || args.following || args.watch);
  const presentation = recordPresentationStatus(record);
  const failed = presentation === "failed" || presentation === "blocked" || presentation === "timeout";
  if (failed) {
    return isFollowing ? "failedFollowing" : "failed";
  }
  if (isToolCallExecuting(record)) {
    return isFollowing ? "following" : "active";
  }
  if (presentation === "success") {
    return isFollowing ? "following" : "completed";
  }
  return "other";
}

function describeCodexTool(toolName: string, semanticState: CodexAppToolSemanticState, isEn: boolean): string {
  const active = semanticState === "active" || semanticState === "following";
  switch (toolName) {
    case "read_thread":
      return active ? (isEn ? "Reading referenced chat" : "正在读取关联对话") : (isEn ? "Read referenced chat" : "已读取关联对话");
    case "list_threads":
      return active ? (isEn ? "Listing chats" : "正在列出对话") : (isEn ? "Listed chats" : "已列出对话");
    case "search_threads":
      return active ? (isEn ? "Searching chats" : "正在搜索对话") : (isEn ? "Searched chats" : "已搜索对话");
    case "create_thread":
      return active ? (isEn ? "Creating chat" : "正在创建新对话") : (isEn ? "Created chat" : "已创建新对话");
    case "switch_thread":
      return active ? (isEn ? "Switching chat" : "正在切换对话") : (isEn ? "Switched chat" : "已切换对话");
    case "wait_threads":
      return active ? (isEn ? "Waiting for chats" : "正在等待对话完成") : (isEn ? "Waited for chats" : "已等待对话完成");
    case "send_message_to_thread":
      return active ? (isEn ? "Sending message to chat" : "正在向目标对话发送消息") : (isEn ? "Sent message to chat" : "已向目标对话发送消息");
    case "fork_thread":
      return active ? (isEn ? "Forking chat" : "正在分叉对话") : (isEn ? "Forked chat" : "已分叉对话");
    case "handoff_thread":
      return active ? (isEn ? "Handing off chat" : "正在移交对话") : (isEn ? "Handed off chat" : "已移交对话");
    case "get_handoff_status":
      return active ? (isEn ? "Checking handoff status" : "正在查询移交状态") : (isEn ? "Checked handoff status" : "已查询移交状态");
    case "set_thread_archived":
    case "archive_thread":
      return isEn ? "Update archive status" : "更新对话归档状态";
    case "set_thread_title":
    case "rename_thread":
      return isEn ? "Rename chat" : "重命名对话";
    case "set_thread_pinned":
      return isEn ? "Update pin status" : "更新对话置顶状态";
    case "create_project":
      return active ? (isEn ? "Creating project" : "正在创建项目") : (isEn ? "Created project" : "已创建项目");
    case "move_thread_to_project":
      return isEn ? "Move chat to project" : "移动对话到项目";
    case "read_thread_terminal":
      return active ? (isEn ? "Reading chat terminal" : "正在读取对话终端") : (isEn ? "Read chat terminal" : "已读取对话终端");
    case "read_settings":
      return active ? (isEn ? "Reading settings" : "正在读取应用设置") : (isEn ? "Read settings" : "已读取应用设置");
    case "write_settings":
      return active ? (isEn ? "Updating settings" : "正在更新应用设置") : (isEn ? "Updated settings" : "已更新应用设置");
    case "open_review_tab":
    case "toggle_review_tab":
      return isEn ? "Workspace Review" : "工作区代码审阅";
    case "toggle_workspace_tabs":
    case "list_tabs":
    case "focus_tab":
      return isEn ? "Workspace Tabs" : "工作区标签页";
    case "open_settings":
      return isEn ? "App Settings" : "应用设置";
    case "open_artifact_editor":
      return isEn ? "Rich Artifact Editor" : "富文档编辑器";
    case "list_automations":
    case "run_automation":
      return isEn ? "Automations" : "自动化任务";
    case "list_plugins":
      return isEn ? "Plugins" : "插件";
    default:
      return isEn ? `App tool · ${toolName}` : `应用工具 · ${toolName}`;
  }
}

function stateBadgeLabel(state: CodexAppToolSemanticState, isEn: boolean): string {
  switch (state) {
    case "active":
      return isEn ? "Running" : "执行中";
    case "completed":
      return isEn ? "Done" : "已完成";
    case "following":
      return isEn ? "Following" : "跟随中";
    case "failed":
      return isEn ? "Failed" : "失败";
    case "failedFollowing":
      return isEn ? "Follow failed" : "跟随失败";
    case "other":
    default:
      return isEn ? "Idle" : "其他";
  }
}

function extractReferencedThreadId(record: ToolCallRecord): string | null {
  const args = (record.args || {}) as Record<string, unknown>;
  const direct = args.threadId ?? args.thread_id ?? args.conversationId ?? args.conversation_id;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const output = getRecordOutputText(record);
  if (output) {
    try {
      const parsed = JSON.parse(output) as Record<string, unknown>;
      const fromRes = parsed.threadId ?? parsed.thread_id ?? parsed.conversationId ?? parsed.conversation_id;
      if (typeof fromRes === "string" && fromRes.trim()) return fromRes.trim();
    } catch {
      /* non-json output */
    }
  }
  return null;
}

export function CodexAppToolCard({
  record,
  compact = false,
}: {
  record: ToolCallRecord;
  compact?: boolean;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const toolName = normalizeCodexAppToolName(record) || record.name;
  const semanticState = resolveCodexAppToolSemanticState(record);
  const failed = semanticState === "failed" || semanticState === "failedFollowing";
  const [expanded, setExpanded] = useState(failed);

  const label = describeCodexTool(toolName, semanticState, isEn);
  const output = getRecordOutputText(record);
  const targetThreadId = extractReferencedThreadId(record);
  const targetSummary = typeof record.args?.title === "string"
    ? record.args.title
    : typeof record.args?.query === "string"
      ? record.args.query
      : targetThreadId || "";

  return (
    <div
      className="mc-codex-tool-card"
      data-testid={`codex-app-tool-${record.id}`}
      data-codex-tool-name={toolName}
      data-codex-tool-state={semanticState}
      style={compact ? { padding: "6px 10px" } : undefined}
    >
      <div className="mc-codex-tool-header">
        <button
          type="button"
          className="mc-codex-tool-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          {semanticState === "active" || semanticState === "following" ? (
            <LoaderCircle size={13} className="animate-spin shrink-0" aria-hidden="true" />
          ) : failed ? (
            <CircleAlert size={13} aria-hidden="true" />
          ) : semanticState === "completed" ? (
            <CheckCircle2 size={13} aria-hidden="true" />
          ) : (
            <Layers size={13} aria-hidden="true" />
          )}
          <span className="mc-codex-tool-title">{label}</span>
          {targetSummary && <span className="mc-codex-tool-target">{targetSummary}</span>}
        </button>

        <span className="mc-codex-tool-badge" data-tone={semanticState}>
          {stateBadgeLabel(semanticState, isEn)}
        </span>

        {targetThreadId && (
          <button
            type="button"
            className="mc-codex-tool-open-btn"
            onClick={() => useAppStore.getState().requestConversationSwitch(targetThreadId)}
          >
            <MessageSquare size={11} aria-hidden="true" style={{ marginRight: 4, verticalAlign: "middle" }} />
            {isEn ? "Open" : "打开"}
          </button>
        )}
      </div>

      {expanded && (
        <div className="mc-codex-tool-body">
          {record.args && Object.keys(record.args).length > 0 && (
            <pre className="mc-codex-tool-pre">{JSON.stringify(record.args, null, 2)}</pre>
          )}
          {output && <pre className="mc-codex-tool-pre">{output}</pre>}
        </div>
      )}
    </div>
  );
}
