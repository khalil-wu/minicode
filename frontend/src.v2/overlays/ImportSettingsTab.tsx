import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, AtSign, BookOpen, Bot, Braces, ChevronDown, FolderClosed, Info, Layers, LoaderCircle, MessageCircle, Settings, Terminal, Workflow, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { Tip } from "../components/Tooltip";
import { useAppStore } from "../stores";
import { programmaticScrollBehavior } from "../stores/shared-helpers";
import { invalidateConversationDraftSelection } from "../stores/conversation-drafts";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout, LONG_HTTP_TIMEOUT_MS } from "../protocol/api";
import { sendClientCommand } from "../protocol/ws-outbox";
import "./ProjectDialog.css";
import "./ImportSettingsTab.css";
import { projectOwnsWorkspace, projectWorkspaceRoots } from "../lib/project-registry";
import { openManagedSettingsTarget } from "../desktop/runtime";
import { openSettings } from "../lib/settings-navigation";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { ImportProviderIcon } from "./ImportProviderIcon";
import { captureExtensionSettingsOwner, extensionSettingsOwnerMatches, publishExtensionSettingsChange } from "../lib/extension-settings-events";

const LazyMigrationSettings = lazy(() =>
  import("./MigrationSettings").then((m) => ({ default: m.MigrationSettings })),
);

type ItemType = "sessions" | "projects" | "instructions" | "settings" | "skills" | "plugins" | "mcp" | "agents" | "hooks" | "commands" | "memory";
type Item = { id: string; provider_id: string; item_type: ItemType; title: string; source_path: string; target_path: string; workspace_root: string; supported: boolean; reason: string };
type ImportResult = Item & { status: "success" | "skipped" | "unsupported" | "error"; message: string; conversation_id?: string; plugin_id?: string; message_count?: number; source_name?: string; project_name?: string };
type ImportOutcome = { results: ImportResult[]; setup_errors?: string[]; workspace_root?: string };
type ImportReceipt = ImportOutcome & { history: History & { workspace_root: string } };
type ImportProgress = ImportOutcome & { id: string | null; detection_id?: string; status: "running" | "success" | "error" | "unchanged"; items: Item[]; error?: string };
type ImportAttentionMcp = {
  name: string;
  item_id: string;
  import_id?: string;
  provider_id?: string;
  provider_name?: string;
  workspace_root?: string;
  target_path?: string;
  url?: string;
  transport?: string;
  auth_status?: string;
  requires_auth?: boolean;
};
type ImportAttentionHook = {
  item_id: string;
  import_id?: string;
  provider_id?: string;
  provider_name?: string;
  title: string;
  workspace_root?: string;
  target_path?: string;
  needs_review?: boolean;
  untrusted_count: number;
};
type ImportAttentionPlugin = {
  item_id: string;
  import_id?: string;
  provider_id?: string;
  provider_name?: string;
  title: string;
  plugin_id?: string;
  target_path?: string;
  reason?: string;
};
type ImportNeedsAttention = {
  total_count: number;
  mcps: ImportAttentionMcp[];
  mcp_check_error?: string | null;
  hooks: ImportAttentionHook[];
  plugins: ImportAttentionPlugin[];
};
type HistoryCategoryAttention = {
  mcp_auth_required_count?: number;
  mcp_auth_required_names?: string[];
  hooks_needs_review?: boolean;
  hooks_untrusted_count?: number;
};
type History = ImportOutcome & {
  id: string;
  completed_at: string;
  automatic: boolean;
  provider_ids?: string[];
  provider_names?: string[];
  category_attention?: HistoryCategoryAttention;
};
type ImportState = {
  providers: { id: string; name: string }[];
  history: History[];
  sync: { enabled: boolean; item_types: ItemType[]; sync_all_categories?: boolean; last_error?: string };
  connected_provider_ids: string[];
  item_types: ItemType[];
  needs_attention?: ImportNeedsAttention;
  running_import: { id: string; item_types: ItemType[] } | null;
  import_progress: ImportProgress | null;
};
type Detection = { detection_id: string; items: Item[]; issues: { provider_id: string; source_path: string; status: string; message: string }[] };

const EN = {
  title: "Import from another AI app", detected: "Detected setup that can be added to MiniCode",
  generalTitle: "Import work from other AI apps", generalDescription: "Bring over your setup, projects, and recent chats", importedSetup: "Imported agent setup", lastImported: "Last imported {relativeTime}", generalChecking: "Checking", noData: "No data detected", importAgain: "Import again", viewImported: "View imported files", tryAgain: "Try again",
  resultTitle: "Imported external agent config", resultSubtitle: "Selected config was copied into MiniCode", resultErrorTitle: "Import failed", resultErrorSubtitle: "Some config could not be imported. Check the selected items and try again", resultUnchangedTitle: "No content imported", resultUnchangedSubtitle: "Review the results for the selected items", resultRunningTitle: "Importing external agent config", resultRunningSubtitle: "Hang tight, this may take a few moments", scrollToBottom: "Scroll to bottom", userConfig: "User config", currentProject: "Current project", ok: "OK",
  checking: "Checking for imports", checkingDetail: "Looking for compatible setup, projects, and recent chats", empty: "Import from other AI apps", emptyDetail: "No importable setup found", noNew: "No new items found",
  import: "Import", importTo: "Import", importFrom: "Import from {provider}", importing: "Importing", importProgress: "Import in progress", checkAgain: "Check again", retry: "Retry", review: "Select items to import", reviewDetail: "Choose what to bring over. Your existing setup won’t be affected.", cancel: "Cancel", close: "Close",
  dialogTitle: "Import from other AI apps", appsFound: "Apps found", continue: "Continue", tools: "Tools & setup", toolsDetail: "Settings, instructions, plugins, skills", projectsDetail: "Use your existing project folders", chatsDetail: "Recent chats", showTools: "Show Tools & setup details", hideTools: "Hide Tools & setup details", info: "What will be imported for", imported: "Import results",
  syncTitle: "Automatic sync", sync: "Keep imports in sync", syncDetail: "Automatically sync new and updated content from connected sources", paused: "Sync paused. Your content selections are saved", content: "Content to sync", customize: "Customize", afterImport: "Available after your first import", save: "Save",
  syncDescription: "Applies to all connected sources and projects", syncFutureHint: "Changes apply to future syncs. Content already imported stays in MiniCode", syncSaveError: "Couldn’t save sync preferences. Try again", syncShowAll: "Show all categories", syncShowAllDetail: "Choose what to sync when new categories become available", syncAllCategories: "Sync all categories", syncAllCategoriesDetail: "Include categories detected now and in the future", syncEmptyHint: "Select at least one category. To stop syncing, turn off “Keep imports in sync”.", syncCommandHint: "Imported as skills", syncPluginsHint: "Automatically syncs new and updated plugins from connected apps", syncSettingsHint: "Keeps compatible Claude & Claude Cowork settings in sync",
  needsAttentionTitle: "Needs attention", needsAttentionDetail: "{count} imported item(s) need authentication or review before use", needsAttentionMcpAuth: "Authenticate", needsAttentionMcpReason: "OAuth or credentials required", needsAttentionHooksReview: "Review hooks", needsAttentionHooksReason: "{count} untrusted hook(s) awaiting review", needsAttentionPluginOpen: "Open plugin",
  unsupportedProjectsTitle: "{count} project(s) contain unsupported setup",
  historyFromProvider: "Imported from {providers}",
  categoryAuthBadge: "{count} need auth",
  categoryReviewBadge: "{count} need review",
  issuesSummary: "{count} items couldn't be imported", issuesExpand: "View details",
  history: "Import history", automatic: "Automatic sync", viewMore: "View more", noneSelected: "No content selected", backupSectionTitle: "MiniCode preferences & chat backup", backupSectionHint: "Export or restore settings JSON and chat archives", categories: { sessions: "Chat sessions", projects: "Projects", instructions: "Instructions", settings: "Settings", skills: "Skills", plugins: "Plugins", mcp: "MCP servers", agents: "Agents", hooks: "Hooks", commands: "Commands", memory: "Memory" },
  openChat: "Open chat", openNamedChat: "Open {title}", openUntitledChat: "Open untitled chat", openItem: "Open {item}", openInSkills: "Open in Skills", openMcpSettings: "Open MCP settings", openPlugin: "Open plugin", openFile: "Open file", reviewHooks: "Manage imported hooks", openHooksSettings: "Open hooks settings",
  status: { success: "Imported", skipped: "Skipped", unsupported: "Unsupported", error: "Failed" },
};
const ZH: typeof EN = {
  title: "从其他 AI 应用导入", detected: "检测到可添加到 MiniCode 的配置",
  generalTitle: "从其他 AI 应用导入", generalDescription: "导入配置、项目和近期聊天", importedSetup: "已导入智能体配置", lastImported: "上次导入：{relativeTime}", generalChecking: "正在检查", noData: "未检测到数据", importAgain: "再次导入", viewImported: "查看导入的文件", tryAgain: "重试",
  resultTitle: "已导入外部智能体配置", resultSubtitle: "所选配置已复制到 MiniCode", resultErrorTitle: "导入失败", resultErrorSubtitle: "部分配置未能导入，请检查所选内容后重试", resultUnchangedTitle: "未导入内容", resultUnchangedSubtitle: "查看所选内容的处理结果", resultRunningTitle: "正在导入外部智能体配置", resultRunningSubtitle: "请稍候，这可能需要一些时间", scrollToBottom: "滚动到底部", userConfig: "用户配置", currentProject: "当前项目", ok: "确定",
  checking: "正在检查可导入的内容", checkingDetail: "查找兼容的配置、项目和近期聊天", empty: "从其他 AI 应用导入", emptyDetail: "未找到可导入的配置", noNew: "未发现新内容",
  import: "导入", importTo: "导入", importFrom: "从 {provider} 导入", importing: "正在导入", importProgress: "正在导入", checkAgain: "再次检查", retry: "重试", review: "选择要导入的内容", reviewDetail: "选择要导入的内容。现有配置不会受到影响。", cancel: "取消", close: "关闭",
  dialogTitle: "从其他 AI 应用导入", appsFound: "找到的应用", continue: "继续", tools: "工具与配置", toolsDetail: "设置、指令、插件、技能", projectsDetail: "使用现有项目文件夹", chatsDetail: "最近的聊天", showTools: "展开工具与配置详情", hideTools: "收起工具与配置详情", info: "将导入的内容", imported: "导入结果",
  syncTitle: "自动同步", sync: "保持导入同步", syncDetail: "自动同步已连接来源中新增和更新的内容", paused: "同步已暂停。你选择的内容已保存", content: "要同步的内容", customize: "自定义", afterImport: "首次导入后可用", save: "保存",
  syncDescription: "应用于所有已连接的来源和项目", syncFutureHint: "更改适用于之后的同步。已导入的内容会保留在 MiniCode 中", syncSaveError: "无法保存同步偏好设置，请重试", syncShowAll: "显示全部类别", syncShowAllDetail: "选择新增类别可用时要同步的内容", syncAllCategories: "同步全部类别", syncAllCategoriesDetail: "包含当前与未来检测到的全部类别", syncEmptyHint: "请至少选择一个类别。如需停止同步，请关闭“保持导入同步”。", syncCommandHint: "将作为技能导入", syncPluginsHint: "自动同步已连接来源中新增和更新的插件", syncSettingsHint: "与 Claude 及 Claude Cowork 兼容设置保持自动同步",
  needsAttentionTitle: "需要处理", needsAttentionDetail: "有 {count} 项已导入内容需要先完成认证或安全审查", needsAttentionMcpAuth: "前往认证", needsAttentionMcpReason: "需要完成 OAuth 或凭据认证", needsAttentionHooksReview: "审查 Hook", needsAttentionHooksReason: "{count} 个未受信任的 Hook 待审查", needsAttentionPluginOpen: "查看插件",
  unsupportedProjectsTitle: "{count} 个项目包含不支持导入的配置",
  historyFromProvider: "从 {providers} 导入",
  categoryAuthBadge: "{count} 项待认证",
  categoryReviewBadge: "{count} 项待审查",
  issuesSummary: "检测到 {count} 项无法导入的内容", issuesExpand: "查看详情",
  history: "导入历史", automatic: "自动同步", viewMore: "查看更多", noneSelected: "未选择内容", backupSectionTitle: "MiniCode 偏好与会话备份", backupSectionHint: "导出或导入设置 JSON 与会话归档", categories: { sessions: "聊天会话", projects: "项目", instructions: "指令", settings: "设置", skills: "技能", plugins: "插件", mcp: "MCP 服务", agents: "Agent", hooks: "Hook", commands: "命令", memory: "记忆" },
  openChat: "打开聊天", openNamedChat: "打开 {title}", openUntitledChat: "打开未命名聊天", openItem: "打开 {item}", openInSkills: "在技能中打开", openMcpSettings: "打开 MCP 设置", openPlugin: "打开插件", openFile: "打开文件", reviewHooks: "管理已导入的 Hook", openHooksSettings: "打开 Hook 设置",
  status: { success: "已导入", skipped: "已跳过", unsupported: "不支持", error: "导入失败" },
};

const ZH_ISSUE_MESSAGES: Record<string, string> = {
  "No supported user or assistant messages were found in this transcript.": "该记录中未包含可导入的对话消息。",
  "The source transcript does not contain dated messages.": "源聊天记录缺少消息时间信息，无法按时间排序导入。",
  "Chat workspace is unavailable; the source transcript was left untouched.": "原聊天所在工作区目录已不可用，已保留源记录。",
};

function translateIssueMessage(message: string, isZh: boolean) {
  if (!isZh) return message;
  if (ZH_ISSUE_MESSAGES[message]) return ZH_ISSUE_MESSAGES[message];
  if (message.startsWith("Unsupported source")) return `不支持的来源格式（${message}）`;
  return message;
}

function shortSourceName(filePath: string) {
  const parts = filePath.split(/[/\\]+/).filter(Boolean);
  return parts.length > 1 ? parts.slice(-2).join("/") : parts[0] || filePath;
}

function ImportIssuesSummary({ issues, text, isZh }: { issues: Detection["issues"]; text: typeof EN; isZh: boolean }) {
  if (issues.length === 0) return null;
  return <details className="settings-import-issues-summary">
    <summary>
      <span>{text.issuesSummary.replace("{count}", String(issues.length))}</span>
      <span className="settings-import-issues-toggle">{text.issuesExpand}</span>
    </summary>
    <div className="settings-import-issues-list">
      {issues.map((issue, index) => <p className="settings-import-issue" key={`${issue.source_path}:${index}`}>
        <strong>{issue.status === "unsupported" ? text.status.unsupported : text.status.error}</strong>
        {" · "}
        <span title={issue.source_path}>{shortSourceName(issue.source_path)}</span>
        <br />
        <span>{translateIssueMessage(issue.message, isZh)}</span>
      </p>)}
    </div>
  </details>;
}

function completedImport(outcome: ImportOutcome, id: string | null): ImportProgress {
  return { ...outcome, id, items: outcome.results,
    status: outcome.setup_errors?.length || outcome.results.some(result => result.status === "error") ? "error"
      : outcome.results.some(result => result.status === "success") ? "success" : "unchanged" };
}

const IMPORT_STATE_TIMEOUT_MS = 8_000;
const IMPORT_DETECT_TIMEOUT_MS = 12_000;

async function request<T>(
  path: string,
  body?: unknown,
  method = "POST",
  signal?: AbortSignal,
  timeoutMs = IMPORT_DETECT_TIMEOUT_MS,
): Promise<T> {
  const response = await fetchWithTimeout(new URL(`/api/settings/import${path}`, apiBase()), {
    method: body === undefined ? "GET" : method,
    signal,
    headers: authHeaders(body === undefined ? undefined : { "Content-Type": "application/json" }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, { timeoutMs });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json() as Promise<T>;
}

type OwnedDetection = {
  detection: Detection;
  rootsKey: string;
  workspace: string;
  backendOwner: ReturnType<typeof captureExtensionSettingsOwner>;
  stale?: boolean;
};

export function ImportSettingsTab({ active = true, variant = "page", searchTarget }: {
  active?: boolean;
  variant?: "page" | "general-row";
  searchTarget?: string;
}) {
  const { locale } = useI18n();
  const text = locale === "en-US" ? EN : ZH;
  const workspace = useAppStore(state => state.workingDirectory);
  const project = useAppStore(state => state.recentWorkspaces.find(item => projectOwnsWorkspace(item, state.workingDirectory)));
  const roots = useMemo(() => project ? projectWorkspaceRoots(project) : workspace ? [workspace] : [], [project, workspace]);
  const rootsKey = JSON.stringify(roots);
  const [state, setState] = useState<ImportState>();
  const [ownedDetection, setOwnedDetection] = useState<OwnedDetection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState<{ provider?: string } | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [importing, setImporting] = useState(false);
  const [syncSaving, setSyncSaving] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [customize, setCustomize] = useState(false);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const showBackupSection = Boolean(searchTarget && /备份|迁移|导出|backup|migration|export|json/i.test(searchTarget));
  const [backupExpanded, setBackupExpanded] = useState(showBackupSection);
  const [historyOpenError, setHistoryOpenError] = useState("");
  const sequence = useRef(0);
  const loadControllerRef = useRef<AbortController | null>(null);
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const activeOwnedDetection = ownedDetection
    && ownedDetection.rootsKey === rootsKey
    && extensionSettingsOwnerMatches(ownedDetection.backendOwner)
    && !ownedDetection.stale
    ? ownedDetection
    : null;
  const detection = activeOwnedDetection?.detection;
  const receiveState = (next: ImportState) => {
    setState(next);
    setProgress(current => {
      const remote = next?.import_progress;
      if (!current) return remote?.status === "running" ? remote : null;
      if (current.status !== "running") return current;
      if (remote && (remote.id === current.id || remote.detection_id === current.detection_id)) {
        return importing ? { ...remote, status: "running" } : remote;
      }
      const historyList = Array.isArray(next?.history) ? next.history : [];
      const history = historyList.find(entry => entry.id === current.id);
      return !importing && history ? completedImport(history, history.id) : current;
    });
  };
  const load = async () => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const revision = ++sequence.current;
    const requestRootsKey = rootsKey;
    const requestWorkspace = workspace;
    const requestOwner = captureExtensionSettingsOwner();
    setLoading(true); setError("");
    const isCurrent = () =>
      !controller.signal.aborted
      && sequence.current === revision
      && extensionSettingsOwnerMatches(requestOwner);
    try {
      const [stateResult, detectResult] = await Promise.allSettled([
        request<ImportState>("", undefined, "GET", controller.signal, IMPORT_STATE_TIMEOUT_MS).then(next => {
          // Restored work already has an owner and progress. Publish it as
          // soon as it arrives instead of waiting for the slower disk scan.
          if (isCurrent()) receiveState(next);
          return next;
        }),
        request<Detection>(
          "/detect",
          { workspace_roots: JSON.parse(requestRootsKey), provider_ids: ["claude", "claude_cowork", "cursor"], include_home: true, max_session_age_days: 30, max_sessions: 50 },
          "POST",
          controller.signal,
          IMPORT_DETECT_TIMEOUT_MS,
        ),
      ]);
      if (!isCurrent()) return;
      if (detectResult.status === "fulfilled") {
        setOwnedDetection({
          detection: detectResult.value,
          rootsKey: requestRootsKey,
          workspace: requestWorkspace,
          backendOwner: requestOwner,
        });
        if (stateResult.status === "rejected") {
          setError(stateResult.reason instanceof Error ? stateResult.reason.message : String(stateResult.reason));
        }
      } else {
        setOwnedDetection(current => current && current.rootsKey === requestRootsKey && extensionSettingsOwnerMatches(current.backendOwner)
          ? { ...current, stale: true }
          : null);
        const reason = detectResult.reason;
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } catch (reason) {
      if (isCurrent()) {
        setOwnedDetection(current => current && current.rootsKey === requestRootsKey && extensionSettingsOwnerMatches(current.backendOwner)
          ? { ...current, stale: true }
          : null);
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
      if (sequence.current === revision) {
        setLoading(false);
      }
    }
  };
  useEffect(() => {
    if (!active) {
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      setLoading(false);
      return;
    }
    setSelection(null);
    setError("");
    setHistoryOpenError("");
    void load();
    return () => {
      sequence.current++;
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      setLoading(false);
    };
  }, [active, rootsKey]);
  useEffect(() => {
    if (!active || !(importing || state?.running_import || progress?.status === "running")) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => { void request<ImportState>("", undefined, "GET", controller.signal).then(next => {
      if (controller.signal.aborted) return;
      receiveState(next);
      if (!next.running_import && !importing) void load();
    }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)); }); }, 2000);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [active, state?.running_import?.id, progress?.status, importing, rootsKey]);

  const apply = async (itemIds: string[]) => {
    const target = activeOwnedDetection;
    if (!target) return;
    const plan = target.detection;
    const owner = target.workspace;
    const backendOwner = target.backendOwner;
    setImporting(true); setError("");
    setSelection(null);
    setProgress({ id: null, detection_id: plan.detection_id, workspace_root: owner, status: "running", items: plan.items.filter(item => itemIds.includes(item.id)), results: [] });
    let imported: ImportReceipt | undefined;
    try {
      imported = await request<ImportReceipt>("", { detection_id: plan.detection_id, item_ids: itemIds, workspace_root: owner }, "POST", undefined, LONG_HTTP_TIMEOUT_MS);
      const outcome = imported;
      const pluginsChanged = outcome.results.some(result => result.item_type === "plugins" && result.status === "success");
      if (pluginsChanged) publishExtensionSettingsChange("plugins", backendOwner, sequence);
      if (pluginsChanged || outcome.results.some(result => result.item_type === "skills" && result.status === "success")) {
        publishExtensionSettingsChange("skills", backendOwner, sequence);
        const state = useAppStore.getState();
        if (extensionSettingsOwnerMatches(backendOwner) && state.activeConversationDraftId) {
          void invalidateConversationDraftSelection(state.activeConversationDraftId);
        }
      }
      setProgress(current => current?.detection_id === plan.detection_id
        ? completedImport({ ...outcome, workspace_root: outcome.history.workspace_root }, outcome.history.id) : current);
      sendClientCommand({ type: "conversation.list" }, { silent: true });
      sendClientCommand({ type: "workspace.recent" }, { silent: true });
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "commands.list" }, { silent: true });
      receiveState(await request<ImportState>(""));
    } catch (reason) {
      if (!imported) setProgress(current => current?.detection_id === plan.detection_id ? { ...current, status: "error", error: String(reason) } : current);
      else setError(String(reason));
    }
    finally { setImporting(false); }
  };
  const saveSync = async (enabled: boolean, itemTypes: ItemType[], syncAllCategories = state?.sync.sync_all_categories ?? false) => {
    setSyncSaving(true); setSyncError("");
    try { setState(await request<ImportState>("/sync", { enabled, item_types: itemTypes, sync_all_categories: syncAllCategories }, "PUT")); setCustomize(false); }
    catch (reason) { setSyncError(String(reason)); }
    finally { setSyncSaving(false); }
  };
  const stateProviders = Array.isArray(state?.providers) ? state.providers : [];
  const stateHistory = Array.isArray(state?.history) ? state.history : [];
  const detectionItems = Array.isArray(detection?.items) ? detection.items : [];
  const detectionIssues = Array.isArray(detection?.issues) ? detection.issues : [];
  const detectedProviders = useMemo(() => {
    const known = stateProviders.filter(provider => detectionItems.some(item => item.provider_id === provider.id));
    const knownIds = new Set(known.map(provider => provider.id));
    const fallbackNames: Record<string, string> = {
      claude: "Claude Code",
      claude_cowork: "Claude Cowork",
      cursor: "Cursor",
    };
    const extras: { id: string; name: string }[] = [];
    for (const item of detectionItems) {
      if (item.provider_id && !knownIds.has(item.provider_id)) {
        knownIds.add(item.provider_id);
        extras.push({ id: item.provider_id, name: fallbackNames[item.provider_id] || item.provider_id });
      }
    }
    return [...known, ...extras];
  }, [stateProviders, detectionItems]);
  const connected = Array.isArray(state?.connected_provider_ids) && state.connected_provider_ids.length > 0;
  const consumeResult = (targetProgress: ImportProgress) => {
    const matchesCurrent = progressRef.current === targetProgress;
    setProgress(current => (current === targetProgress ? null : current));
    if (matchesCurrent) {
      const currentState = useAppStore.getState();
      if (currentState.settingsOpen) currentState.toggleSettings();
    }
  };
  const openImportedConversation = (targetConversationId: string) => {
    const currentState = useAppStore.getState();
    currentState.requestConversationSwitch(targetConversationId);
    if (currentState.settingsOpen) useAppStore.setState({ settingsOpen: false });
  };
  const openHistoryFileTarget = async (history: History, result: ImportResult) => {
    const owner = useAppStore.getState().workingDirectory || result.workspace_root || history.workspace_root || "";
    setHistoryOpenError("");
    try {
      await openManagedSettingsTarget({ kind: "import-item", importId: history.id, itemId: result.id, workspaceRoot: owner });
    } catch (reason) {
      setHistoryOpenError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const renderHistoryItemAction = (history: History, result: ImportResult) => {
    if (result.status !== "success") return null;
    if (result.item_type === "sessions") {
      const targetConversationId = result.conversation_id?.trim();
      if (!targetConversationId) return null;
      return <button type="button" className="settings-action-button"
        aria-label={result.title ? text.openNamedChat.replace("{title}", result.title) : text.openUntitledChat}
        onClick={() => openImportedConversation(targetConversationId)}>{text.openChat}</button>;
    }
    if (result.item_type === "skills") {
      const targetName = result.target_path ? shortSourceName(result.target_path).split("/").pop() || "" : "";
      const skillQuery = (targetName || result.title).trim();
      if (!skillQuery) return null;
      return <button type="button" className="settings-action-button"
        aria-label={text.openItem.replace("{item}", result.title || skillQuery)}
        onClick={() => openSettings("skills", { integrationSearch: skillQuery })}>{text.openInSkills}</button>;
    }
    if (result.item_type === "mcp") {
      const serverName = result.title?.trim();
      if (!serverName) return null;
      return <button type="button" className="settings-action-button"
        aria-label={text.openItem.replace("{item}", serverName)}
        onClick={() => openSettings("connectors", { integrationSearch: serverName })}>{text.openMcpSettings}</button>;
    }
    if (result.item_type === "plugins") {
      const pluginQuery = (result.plugin_id || result.title)?.trim();
      if (!pluginQuery) return null;
      return <button type="button" className="settings-action-button"
        aria-label={text.openItem.replace("{item}", result.title || pluginQuery)}
        onClick={() => openSettings("plugins", { integrationSearch: pluginQuery })}>{text.openPlugin}</button>;
    }
    if (IMPORTED_HISTORY_FILE_TYPES.includes(result.item_type) && result.target_path?.trim()) {
      return <button type="button" className="settings-action-button"
        aria-label={text.openItem.replace("{item}", result.title || shortSourceName(result.target_path))}
        onClick={() => { void openHistoryFileTarget(history, result); }}>{text.openFile}</button>;
    }
    return null;
  };
  const closeSelection = () => {
    setSelection(null);
    void load();
  };
  const selectionDialog = <ImportSelectionDialog key={detection?.detection_id || "detecting"} text={text} providers={detectedProviders} preselectedProvider={selection?.provider} detection={detection} loading={loading} error={error} busy={importing || Boolean(state?.running_import)} onClose={closeSelection} onRetry={() => void load()} onImport={apply} />;
  const resultDialog = active && progress && <ImportedFilesDialog text={text} progress={progress} onClose={() => { setProgress(null); void load(); }} onConsumeResult={consumeResult} />;
  if (variant === "general-row") {
    const busy = importing || Boolean(state?.running_import);
    const hasImports = detectionItems.some(item => item.supported);
    const latestResult = stateHistory[0];
    const latestImport = stateHistory.find(history => Array.isArray(history.results) && history.results.some(result => result.status === "success"));
    const detectionFailed = Boolean(error) && !detection;
    const minutes = latestImport ? Math.floor((Date.now() - Date.parse(latestImport.completed_at)) / 60_000) : 0;
    const relativeTime = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(
      -(minutes < 60 ? minutes : minutes < 1440 ? Math.floor(minutes / 60) : Math.floor(minutes / 1440)),
      minutes < 60 ? "minute" : minutes < 1440 ? "hour" : "day",
    );
    return <>
      <div className="settings-row">
        <div className="settings-row-copy"><div className="settings-row-title">{latestImport ? text.importedSetup : text.generalTitle}</div>
          <div className="settings-row-description">{latestImport ? text.lastImported.replace("{relativeTime}", relativeTime) : text.generalDescription}</div></div>
        <div className="settings-row-control"><button type="button" className="settings-action-button"
          disabled={loading || busy || (!detectionFailed && !hasImports && !latestResult)} aria-busy={busy}
          onClick={() => { if (detectionFailed) void load(); else if (!hasImports && latestResult) setProgress(completedImport(latestResult, latestResult.id)); else setSelection({}); }}>
          {busy && <LoaderCircle className="animate-spin" size={14} />}
          {busy ? text.importing : loading ? text.generalChecking : detectionFailed ? text.tryAgain : hasImports ? latestImport ? text.importAgain : text.import : latestResult ? text.viewImported : text.noData}
        </button></div>
      </div>
      {active && selection && selectionDialog}
      {resultDialog}
      {error && detection && <p className="settings-import-error" role="alert">{error}</p>}
    </>;
  }
  const syncState = state?.sync;
  const syncItemTypes = Array.isArray(syncState?.item_types) ? syncState.item_types : [];
  const syncFooterError = syncError || syncState?.last_error || "";
  const needsAttention = state?.needs_attention;
  const attentionMcps = Array.isArray(needsAttention?.mcps) ? needsAttention.mcps : [];
  const attentionHooks = Array.isArray(needsAttention?.hooks) ? needsAttention.hooks : [];
  const attentionPlugins = Array.isArray(needsAttention?.plugins) ? needsAttention.plugins : [];
  const attentionTotal = needsAttention?.total_count ?? (attentionMcps.length + attentionHooks.length + attentionPlugins.length);
  const hasAttention = attentionTotal > 0 || Boolean(needsAttention?.mcp_check_error);
  const unsupportedProjectItems = detectionItems.filter(item => !item.supported && (item.item_type === "projects" || Boolean(item.workspace_root)));
  const providerNameById = new Map(stateProviders.map(provider => [provider.id, provider.name]));
  return <div className="settings-external-import">
    {hasAttention && (
      <section className="settings-group" data-testid="import-needs-attention" aria-label={text.needsAttentionTitle}>
        <header className="settings-section-heading">
          <h3 className="settings-group-title">{text.needsAttentionTitle}</h3>
          <p className="settings-section-description">{text.needsAttentionDetail.replace("{count}", String(attentionTotal))}</p>
        </header>
        <div className="settings-card">
          {needsAttention?.mcp_check_error && (
            <div className="settings-row" role="alert">
              <div className="settings-row-copy">
                <div className="settings-row-title">{text.categories.mcp}</div>
                <div className="settings-row-description">{needsAttention.mcp_check_error}</div>
              </div>
              <button type="button" className="settings-action-button" onClick={() => openSettings("connectors")}>{text.openMcpSettings}</button>
            </div>
          )}
          {attentionMcps.map((mcp) => (
            <div className="settings-row" key={`att-mcp:${mcp.item_id || mcp.name}`} data-attention-kind="mcp">
              <div className="settings-row-copy">
                <div className="settings-row-title">
                  {mcp.name}
                  {mcp.provider_name ? <small style={{ marginLeft: 8, color: "var(--text-muted)", fontWeight: 400 }}>{mcp.provider_name}</small> : null}
                </div>
                <div className="settings-row-description">
                  {text.needsAttentionMcpReason}{mcp.url ? ` · ${mcp.url}` : ""}
                </div>
              </div>
              <button
                type="button"
                className="settings-action-button"
                onClick={() => openSettings("connectors", { integrationSearch: mcp.name })}
              >
                {text.needsAttentionMcpAuth}
              </button>
            </div>
          ))}
          {attentionHooks.map((hook) => (
            <div className="settings-row" key={`att-hook:${hook.item_id}`} data-attention-kind="hooks">
              <div className="settings-row-copy">
                <div className="settings-row-title">
                  {hook.title || text.categories.hooks}
                  {hook.provider_name ? <small style={{ marginLeft: 8, color: "var(--text-muted)", fontWeight: 400 }}>{hook.provider_name}</small> : null}
                </div>
                <div className="settings-row-description">
                  {text.needsAttentionHooksReason.replace("{count}", String(hook.untrusted_count ?? 1))}
                  {hook.workspace_root ? ` · ${shortSourceName(hook.workspace_root)}` : ""}
                </div>
              </div>
              <button
                type="button"
                className="settings-action-button"
                onClick={() => openSettings("hooks")}
              >
                {text.needsAttentionHooksReview}
              </button>
            </div>
          ))}
          {attentionPlugins.map((plugin) => (
            <div className="settings-row" key={`att-plugin:${plugin.item_id || plugin.plugin_id}`} data-attention-kind="plugins">
              <div className="settings-row-copy">
                <div className="settings-row-title">{plugin.title || plugin.plugin_id}</div>
                <div className="settings-row-description">{plugin.reason || text.status.error}</div>
              </div>
              <button
                type="button"
                className="settings-action-button"
                onClick={() => openSettings("plugins", { integrationSearch: plugin.plugin_id || plugin.title })}
              >
                {text.needsAttentionPluginOpen}
              </button>
            </div>
          ))}
        </div>
      </section>
    )}
    {syncState && <section className="settings-group"><h3 className="settings-group-title">{text.syncTitle}</h3><div className="settings-card">
      <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{text.sync}</div><div className="settings-row-description">{syncState.enabled ? text.syncDetail : text.paused}</div></div><button type="button" role="switch" className="settings-toggle" aria-label={text.sync} aria-checked={syncState.enabled} data-active={syncState.enabled} disabled={!connected || syncSaving} onClick={() => void saveSync(!syncState.enabled, syncItemTypes)}><span /></button></div>
      <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{text.content}</div><div className="settings-row-description">{connected ? syncState.sync_all_categories ? text.syncAllCategories : syncItemTypes.map(type => text.categories[type]).join("、") || text.noneSelected : text.afterImport}</div></div><button type="button" className="settings-action-button" disabled={!connected || syncSaving} onClick={() => { setSyncError(""); setCustomize(true); }}>{text.customize}</button></div>
      {syncFooterError && <div className="settings-card-footer"><p className="settings-import-sync-error" role="alert">{syncFooterError}</p></div>}
    </div></section>}
    <section className="settings-group">
      {detectedProviders.length > 0 ? <header className="settings-section-heading settings-import-source-heading">
        <h3 className="settings-section-title">{text.title}</h3>
        <p className="settings-section-description">{text.detected}</p>
      </header> : <h3 className="settings-group-title">{text.title}</h3>}
      <div className="settings-card">
        {importing || state?.running_import ? <div className="settings-row" role="status"><div className="settings-row-copy"><div className="settings-row-title">{text.importProgress}</div>{state?.running_import && <div className="settings-row-description">{(state.running_import.item_types ?? []).map(type => text.categories[type]).join("、")}</div>}</div><LoaderCircle className="animate-spin" size={17} /></div> : loading ? <div className="settings-row" role="status"><div className="settings-row-copy"><div className="settings-row-title">{text.checking}</div><div className="settings-row-description">{text.checkingDetail}</div></div><LoaderCircle className="animate-spin" size={17} /></div> : error && !detection ? <div className="settings-row"><p role="alert">{error}</p><button type="button" className="settings-action-button" onClick={() => void load()}>{text.retry}</button></div> : detectedProviders.length === 0 ? <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{stateHistory.length ? text.noNew : text.empty}</div><div className="settings-row-description">{text.emptyDetail}</div></div><button type="button" className="settings-action-button" disabled={loading} onClick={() => void load()}>{text.checkAgain}</button></div> : detectedProviders.map(source => <div className="settings-row" key={source.id}>
          <div className="settings-row-copy settings-import-source-copy">
            <span className="settings-import-source-icon" data-provider={source.id}><ImportProviderIcon provider={source.id} size={40} /></span>
            <div className="settings-row-title">{source.name}</div>
          </div>
          <button type="button" className="settings-action-button" disabled={!detectionItems.some(item => item.provider_id === source.id && item.supported)} aria-label={text.importFrom.replace("{provider}", source.name)} onClick={() => setSelection({ provider: source.id })}>{text.import}</button>
        </div>)}
      </div>
      {unsupportedProjectItems.length > 0 && (
        <div className="settings-import-issues-summary" role="alert" data-testid="import-unsupported-projects" style={{ padding: "8px 12px" }}>
          <strong>{text.unsupportedProjectsTitle.replace("{count}", String(unsupportedProjectItems.length))}</strong>
          <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
            {unsupportedProjectItems.map((item) => (
              <li key={item.id}>
                <span>{item.title || shortSourceName(item.workspace_root || item.source_path)}</span>
                {item.reason ? ` — ${translateIssueMessage(item.reason, locale !== "en-US")}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ImportIssuesSummary issues={detectionIssues} text={text} isZh={locale !== "en-US"} />
    </section>
    {error && detection && <p role="alert">{error}</p>}
    {Boolean(stateHistory.length) && <section className="settings-group"><h3 className="settings-group-title">{text.history}</h3><div className="settings-card">{(showAllHistory ? stateHistory : stateHistory.slice(0, 3)).map(history => {
      const historyResults = Array.isArray(history.results) ? history.results : [];
      const historyProviders = Array.isArray(history.provider_names) && history.provider_names.length > 0
        ? history.provider_names
        : [...new Set(historyResults.map(r => providerNameById.get(r.provider_id) || r.provider_id).filter(Boolean))];
      const grouped = new Map<ItemType, ImportResult[]>();
      for (const result of historyResults) {
        const list = grouped.get(result.item_type);
        if (list) list.push(result); else grouped.set(result.item_type, [result]);
      }
      const catAttention = history.category_attention;
      return <details key={history.id} className="settings-import-history">
        <summary>
          <span>
            {historyProviders.length > 0 ? `${text.historyFromProvider.replace("{providers}", historyProviders.join("、"))} · ` : ""}
            {new Date(history.completed_at).toLocaleString(locale)}
            {history.automatic ? ` · ${text.automatic}` : ""}
          </span>
          <span>{Object.entries(text.status).map(([status, label]) => { const count = historyResults.filter(result => result.status === status).length; return count ? `${label} ${count}` : ""; }).filter(Boolean).join(" · ")}</span>
        </summary>
        <div className="settings-import-history-categories">
          {[...grouped].map(([itemType, results]) => {
            const attentionBadge = itemType === "mcp" && catAttention?.mcp_auth_required_count
              ? text.categoryAuthBadge.replace("{count}", String(catAttention.mcp_auth_required_count))
              : itemType === "hooks" && catAttention?.hooks_needs_review
                ? text.categoryReviewBadge.replace("{count}", String(catAttention.hooks_untrusted_count || 1))
                : "";
            return <details key={itemType} className="settings-import-history-category">
            <summary>
              <span>
                {text.categories[itemType] || itemType} ({results.length})
                {attentionBadge ? <small data-category-attention={itemType} style={{ marginLeft: 8, color: "var(--state-warning)" }}>{attentionBadge}</small> : null}
              </span>
              <span>{Object.entries(text.status).map(([status, label]) => { const count = results.filter(result => result.status === status).length; return count ? `${label}：${count}` : ""; }).filter(Boolean).join(" · ")}</span>
            </summary>
            <div className="settings-import-history-items">
              {results.map((result, index) => {
                const action = renderHistoryItemAction(history, result);
                return <div key={`${result.id}:${index}`} className="settings-import-history-item">
                  <div className="settings-import-history-item-copy">
                    <strong>{text.status[result.status]} · {result.title}</strong>
                    <br />
                    <span>{result.message || shortSourceName(result.target_path)}</span>
                  </div>
                  {action}
                </div>;
              })}
              {itemType === "hooks" && results.some(result => result.status === "success") && (
                <div className="settings-import-history-footer">
                  <span>{text.reviewHooks}</span>
                  <button type="button" className="settings-action-button" onClick={() => openSettings("hooks")}>{text.openHooksSettings}</button>
                </div>
              )}
            </div>
          </details>; })}
          {history.setup_errors?.map((message, index) => <p key={`setup-${index}`} role="alert">{message}</p>)}
        </div>
      </details>;
    })}</div>{historyOpenError && <p className="settings-import-error" role="alert">{historyOpenError}</p>}{!showAllHistory && stateHistory.length > 3 && <button type="button" className="settings-action-button" onClick={() => setShowAllHistory(true)}>{text.viewMore}</button>}</section>}
    {active && selection && selectionDialog}
    {resultDialog}
    {active && customize && syncState && (() => {
      const allCategoriesOrder = Object.keys(text.categories) as ItemType[];
      const connectedSet = new Set(Array.isArray(state?.connected_provider_ids) ? state.connected_provider_ids : []);
      const present = new Set<ItemType>(Array.isArray(state?.item_types) ? state.item_types : []);
      for (const item of detection?.items ?? []) {
        if (connectedSet.has(item.provider_id) && allCategoriesOrder.includes(item.item_type)) {
          present.add(item.item_type);
        }
      }
      if (!syncState.sync_all_categories) {
        for (const kind of syncItemTypes) {
          if (allCategoriesOrder.includes(kind)) present.add(kind);
        }
      }
      const derivedItemTypes = allCategoriesOrder.filter(kind => present.has(kind));
      return <SyncSelectionDialog text={text} itemTypes={derivedItemTypes.length > 0 ? derivedItemTypes : allCategoriesOrder} selected={syncItemTypes} initialAllCategories={syncState.sync_all_categories ?? false} busy={syncSaving} error={syncError} onChange={() => setSyncError("")} onClose={() => setCustomize(false)} onSave={(types, all) => void saveSync(syncState.enabled, types, all)} />;
    })()}
    {showBackupSection && (
      <section className="settings-group">
        <div className="settings-card">
          <details
            className="settings-import-history"
            open={showBackupSection || undefined}
            onToggle={(event) => {
              if ((event.currentTarget as HTMLDetailsElement).open) setBackupExpanded(true);
            }}
          >
            <summary>
              <span>{text.backupSectionTitle}</span>
              <span>{text.backupSectionHint}</span>
            </summary>
            {(backupExpanded || showBackupSection) && (
              <Suspense fallback={null}>
                <LazyMigrationSettings />
              </Suspense>
            )}
          </details>
        </div>
      </section>
    )}
  </div>;
}

const TOOL_CATEGORIES: ItemType[] = ["settings", "instructions", "skills", "plugins", "mcp", "agents", "hooks", "commands", "memory"];
const CATEGORY_ICONS = { settings: Braces, instructions: BookOpen, skills: Layers, plugins: AtSign, mcp: Braces, agents: Bot, hooks: Workflow, commands: Terminal, memory: BookOpen };

function ImportSelectionDialog({ text, providers, preselectedProvider, detection, loading, error, busy, onClose, onRetry, onImport }: {
  text: typeof EN; providers: { id: string; name: string }[]; preselectedProvider?: string; detection?: Detection;
  loading: boolean; error: string; busy: boolean; onClose: () => void; onRetry: () => void; onImport: (ids: string[]) => Promise<void>;
}) {
  const [step, setStep] = useState<"providers" | "items">("providers");
  const [chosenProviders, setChosenProviders] = useState(() => new Set(preselectedProvider ? [preselectedProvider] : providers.filter(provider => (detection?.items ?? []).some(item => item.provider_id === provider.id && item.supported)).map(provider => provider.id)));
  const [selected, setSelected] = useState(() => new Set(detection?.items.filter(item => item.supported).map(item => item.id)));
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const toolsId = useId();
  const items = detection?.items.filter(item => chosenProviders.has(item.provider_id)) || [];
  const tools = items.filter(item => !item.workspace_root && TOOL_CATEGORIES.includes(item.item_type));
  const projects = items.filter(item => item.item_type === "projects" || Boolean(item.workspace_root) && item.item_type !== "sessions");
  const chats = items.filter(item => item.item_type === "sessions");
  const projectRoots = [...new Set(projects.map(item => item.workspace_root))];
  const chosenItems = items.filter(item => selected.has(item.id));
  const disabled = busy;
  const toggle = (group: Item[], enabled: boolean) => setSelected(current => {
    const next = new Set(current);
    for (const item of group.filter(item => item.supported)) enabled ? next.add(item.id) : next.delete(item.id);
    return next;
  });
  const paths = (group: Item[]) => group.map(item => `${item.title}\n${item.source_path} → ${item.target_path}${item.reason ? `\n${item.reason}` : ""}`).join("\n\n");
  const info = (title: string, content: string) => <Tip content={<span className="settings-import-tooltip">{content}</span>}><button type="button" className="settings-import-info" aria-label={`${text.info} ${title}`}><Info size={14} /></button></Tip>;
  const title = step === "providers" ? text.dialogTitle : text.review;
  const submit = async () => {
    if (step === "providers") setStep("items");
    else await onImport(chosenItems.map(item => item.id));
  };
  return createPortal(<div ref={dialog} className="mc-project-dialog-backdrop" onClick={() => { if (!busy) onClose(); }}>
    <form role="dialog" aria-modal="true" aria-label={title} className="mc-project-dialog settings-import-dialog" tabIndex={-1} onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isImeComposingEvent(event)) { event.stopPropagation(); return; }
        event.preventDefault(); event.stopPropagation(); if (!busy) onClose();
      }}
      onSubmit={event => { event.preventDefault(); void submit(); }}>
      <header><h2>{title}</h2><button type="button" className="settings-import-close" aria-label={text.close} disabled={busy} onClick={onClose}><X size={17} /></button></header>
      {step === "items" && <p className="settings-import-subtitle">{text.reviewDetail}</p>}
      {loading ? <div className="settings-import-loading" role="status"><LoaderCircle className="animate-spin" size={18} /><span>{text.checking}</span></div> : step === "providers" ? <div>
        <p className="settings-import-list-label">{text.appsFound}</p>
        <div className="settings-import-providers" role="list" aria-label={text.appsFound}>{providers.map(provider => {
          const supported = (detection?.items ?? []).some(item => item.provider_id === provider.id && item.supported);
          return <div key={provider.id} role="listitem" className="settings-import-provider"><span className="settings-import-provider-icon" data-provider={provider.id}><ImportProviderIcon provider={provider.id} /></span><span>{provider.name}</span>
            <button type="button" role="switch" className="settings-toggle" aria-label={provider.name} aria-checked={chosenProviders.has(provider.id)} data-active={chosenProviders.has(provider.id)} disabled={!supported || busy} onClick={() => setChosenProviders(current => { const next = new Set(current); next.has(provider.id) ? next.delete(provider.id) : next.add(provider.id); return next; })}><span /></button>
          </div>;
        })}</div>{providers.length === 0 && !error && <p className="settings-import-empty">{text.emptyDetail}</p>}
      </div> : <div className="settings-import-content" role="group" aria-label={text.review}>
        {tools.length > 0 && <>
          <ImportChoiceRow title={text.tools} description={text.toolsDetail} icon={<Settings size={20} />} items={tools} selected={selected} disabled={disabled} onChange={enabled => toggle(tools, enabled)}
            trailing={<button type="button" className="settings-import-disclosure" aria-label={toolsExpanded ? text.hideTools : text.showTools} aria-expanded={toolsExpanded} aria-controls={toolsId} onClick={() => setToolsExpanded(!toolsExpanded)}><ChevronDown size={16} data-expanded={toolsExpanded} /></button>} />
          {toolsExpanded && <div id={toolsId} role="group" aria-label={text.tools} className="settings-import-tools">{TOOL_CATEGORIES.map(type => {
            const group = tools.filter(item => item.item_type === type);
            if (!group.length) return null;
            const Icon = CATEGORY_ICONS[type as keyof typeof CATEGORY_ICONS];
            const shortSummary = [...new Set(group.map(item => shortSourceName(item.target_path || item.source_path)))].join("、");
            const label = text.categories[type];
            return <ImportChoiceRow key={type} title={label} count={group.length > 1 ? group.length : undefined} description={shortSummary} icon={<Icon size={19} />} items={group} selected={selected} disabled={disabled} onChange={enabled => toggle(group, enabled)} trailing={info(label, paths(group))} />;
          })}</div>}
        </>}
        {projects.length > 0 && <ImportChoiceRow title={text.categories.projects} count={projectRoots.length} description={text.projectsDetail} icon={<FolderClosed size={20} />} items={projects} selected={selected} disabled={disabled} onChange={enabled => toggle(projects, enabled)} trailing={info(text.categories.projects, paths(projects))} />}
        {chats.length > 0 && <ImportChoiceRow title={text.categories.sessions} count={chats.length} description={text.chatsDetail} icon={<MessageCircle size={20} />} items={chats} selected={selected} disabled={disabled} onChange={enabled => toggle(chats, enabled)} trailing={info(text.categories.sessions, paths(chats))} />}
      </div>}
      {error && <p className="settings-import-error" role="alert">{error}</p>}
      {step === "items" && <ImportIssuesSummary issues={detection?.issues.filter(issue => chosenProviders.has(issue.provider_id)) ?? []} text={text} isZh={text === ZH} />}
      <footer>
        <button type="button" className="settings-action-button settings-import-cancel" disabled={busy} onClick={onClose}>{text.cancel}</button>
        {error && !detection ? <button type="button" className="settings-action-button" data-primary="true" onClick={onRetry}>{text.retry}</button> : <button type="submit" className="settings-action-button" data-primary="true" disabled={loading || busy || chosenItems.length === 0}>{busy ? text.importing : step === "providers" ? text.continue : text.importTo}</button>}
      </footer>
    </form>
  </div>, document.body);
}

const IMPORTED_FILE_TYPES: ItemType[] = ["instructions", "settings", "mcp", "agents", "hooks", "commands"];
const IMPORTED_HISTORY_FILE_TYPES: ItemType[] = ["instructions", "settings", "agents", "commands"];

function ImportedFilesDialog({ text, progress, onClose, onConsumeResult }: { text: typeof EN; progress: ImportProgress; onClose: () => void; onConsumeResult: (target: ImportProgress) => void }) {
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const content = useRef<HTMLDivElement>(null);
  const [showScroll, setShowScroll] = useState(false);
  const [openError, setOpenError] = useState("");
  const running = progress.status === "running";
  const hasErrors = progress.status === "error";
  const hasImports = progress.status === "success";
  const title = running ? text.resultRunningTitle : hasErrors ? text.resultErrorTitle : hasImports ? text.resultTitle : text.resultUnchangedTitle;
  const groups = [...new Set(progress.items.map(item => item.workspace_root))].sort((left, right) => left === "" ? -1 : right === "" ? 1 : 0);
  const updateScroll = () => { const element = content.current!; setShowScroll(element.scrollHeight - element.scrollTop - element.clientHeight > 8); };
  const openImportedFile = async (item: ImportResult) => {
    const owner = progress.workspace_root ?? useAppStore.getState().workingDirectory;
    const targetProgress = progress;
    setOpenError("");
    try {
      const opened = await openManagedSettingsTarget({ kind: "import-item", importId: progress.id!, itemId: item.id, workspaceRoot: owner });
      if (opened) {
        onConsumeResult(targetProgress);
      }
    } catch (reason) {
      if (dialog.current) setOpenError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  useEffect(() => {
    const frame = requestAnimationFrame(updateScroll);
    window.addEventListener("resize", updateScroll);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("resize", updateScroll); };
  }, [progress]);
  return createPortal(<div className="mc-project-dialog-backdrop" onClick={() => { if (!running) onClose(); }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
      className="mc-project-dialog settings-import-files-dialog" onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isImeComposingEvent(event)) { event.stopPropagation(); return; }
        event.preventDefault(); event.stopPropagation(); if (!running) onClose();
      }}>
      <div className="settings-import-files-scroll"><div ref={content} className="settings-import-files-content" onScroll={updateScroll}>
        <header className="settings-import-files-heading">
          <span className="settings-import-result-icon" data-status={progress.status}>
            {running ? <LoaderCircle size={24} className="animate-spin" /> : <SettingsSourceIcon icon={hasErrors ? "importError" : hasImports ? "importSuccess" : "themeImport"} size={24} />}
          </span>
          <div><h2>{title}</h2><p>{running ? text.resultRunningSubtitle : hasErrors ? text.resultErrorSubtitle : hasImports ? text.resultSubtitle : text.resultUnchangedSubtitle}</p></div>
        </header>
        {groups.map(root => <section className="settings-import-files-group" key={root}>
          <h3>{root ? text.currentProject : text.userConfig}{root && <span>{root}</span>}</h3>
          {progress.items.filter(item => item.workspace_root === root).map(item => {
            const result = progress.results.find(result => result.id === item.id);
            return <div className="settings-import-file-result" key={item.id}>
            <div><strong>{item.title}</strong><div className="settings-import-file-path">
              {!running && result?.status === "success" && IMPORTED_FILE_TYPES.includes(item.item_type)
                ? <a href={result.target_path} onClick={event => {
                  event.preventDefault(); void openImportedFile(result);
                }}>{result.target_path}</a> : <span>{item.target_path}</span>}
            </div>{result?.message && <p>{result.message}</p>}</div>
            {running ? <span className="settings-import-file-status" aria-label={text.importing}><LoaderCircle size={16} className="animate-spin" /></span>
              : result && <span className="settings-import-file-status" data-status={result.status} aria-label={text.status[result.status]}>
                {result.status === "success" ? <SettingsSourceIcon icon="check" size={14} /> : result.status === "error" ? <SettingsSourceIcon icon="importError" size={16} /> : text.status[result.status]}
              </span>}
          </div>; })}
        </section>)}
        {progress.error && <p className="settings-import-error" role="alert">{progress.error}</p>}
        {openError && <p className="settings-import-error" role="alert">{openError}</p>}
        {progress.setup_errors?.map((error, index) => <p key={index} className="settings-import-error" role="alert">{error}</p>)}
      </div>{showScroll && <button type="button" className="settings-import-scroll-bottom" aria-label={text.scrollToBottom} onClick={() => content.current!.scrollTo({ top: content.current!.scrollHeight, behavior: programmaticScrollBehavior(useAppStore.getState()) })}><ArrowDown size={18} aria-hidden="true" /></button>}</div>
      {hasImports && <footer><button type="button" className="settings-action-button" data-primary="true" onClick={onClose}>{text.ok}</button></footer>}
    </div>
  </div>, document.body);
}

function ImportChoiceRow({ title, count, description, icon, items, selected, disabled, trailing, onChange }: {
  title: string; count?: number; description: string; icon: ReactNode; items: Item[]; selected: Set<string>; disabled: boolean; trailing?: ReactNode; onChange: (checked: boolean) => void;
}) {
  const id = useId();
  const supported = items.filter(item => item.supported);
  const checked = supported.length > 0 && supported.every(item => selected.has(item.id));
  const mixed = !checked && supported.some(item => selected.has(item.id));
  return <div className="settings-import-choice">
    <span className="settings-import-choice-icon">{icon}</span><label className="settings-import-choice-copy" htmlFor={id}><span>{title}{count !== undefined ? ` (${count})` : ""}</span><small title={description}>{description}</small></label>
    {trailing}<input id={id} type="checkbox" aria-label={title} checked={checked} aria-checked={mixed ? "mixed" : checked} ref={element => { if (element) element.indeterminate = mixed; }} disabled={disabled || supported.length === 0} onChange={event => onChange(event.target.checked)} />
  </div>;
}

function SyncSelectionDialog({ text, itemTypes, selected, initialAllCategories, busy, error, onChange, onClose, onSave }: {
  text: typeof EN; itemTypes: ItemType[]; selected: ItemType[]; initialAllCategories: boolean; busy: boolean; error: string;
  onChange: () => void; onClose: () => void; onSave: (types: ItemType[], allCategories: boolean) => void;
}) {
  const allTypes = Object.keys(text.categories) as ItemType[];
  const [types, setTypes] = useState(() => new Set(selected));
  const [allCategories, setAllCategories] = useState(initialAllCategories);
  const [showAll, setShowAll] = useState(false);
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const visibleTypes = showAll ? allTypes : (itemTypes.length > 0 ? itemTypes : allTypes);
  const hasSelection = allCategories || types.size > 0;
  return createPortal(<div ref={dialog} className="mc-project-dialog-backdrop"><form role="dialog" aria-modal="true" aria-label={text.content} className="mc-project-dialog settings-import-dialog settings-import-sync-dialog" tabIndex={-1} onKeyDown={event => { if (event.key !== "Escape" || event.defaultPrevented) return; if (isImeComposingEvent(event)) { event.stopPropagation(); return; } event.preventDefault(); event.stopPropagation(); if (!busy) onClose(); }} onSubmit={event => { event.preventDefault(); if (hasSelection && !busy) onSave(allCategories ? allTypes : Array.from(types), allCategories); }}>
    <header><h2>{text.content}</h2><p>{text.syncDescription}</p></header>
    <div className="settings-import-content settings-import-sync-categories">
      {visibleTypes.map(type => {
        const Icon = type === "sessions" ? MessageCircle : type === "projects" ? FolderClosed : CATEGORY_ICONS[type];
        return <label key={type} className="settings-import-sync-category">
          <span className="settings-import-choice-icon"><Icon size={20} /></span>
          <span className="settings-import-choice-copy">
            <span>{text.categories[type]}</span>
            {type === "commands" ? <small>{text.syncCommandHint}</small>
              : type === "plugins" ? <small>{text.syncPluginsHint}</small>
              : type === "settings" ? <small>{text.syncSettingsHint}</small> : null}
          </span>
          <input type="checkbox" disabled={busy} checked={allCategories || types.has(type)} onChange={event => {
            const next = new Set(allCategories ? visibleTypes : types);
            event.target.checked ? next.add(type) : next.delete(type);
            setTypes(next); setAllCategories(false); onChange();
          }} />
        </label>;
      })}
    </div>
    <div className="settings-import-sync-options">
      <div className="settings-import-sync-all">
        <div className="settings-import-choice-copy"><span>{text.syncAllCategories}</span><small>{text.syncAllCategoriesDetail}</small></div>
        <button type="button" role="switch" className="settings-toggle" aria-label={text.syncAllCategories} aria-checked={allCategories} data-active={allCategories} disabled={busy}
          onClick={() => { if (allCategories) setTypes(new Set(visibleTypes)); setAllCategories(!allCategories); onChange(); }}><span /></button>
      </div>
      {itemTypes.length < allTypes.length && <div className="settings-import-sync-all">
        <div className="settings-import-choice-copy"><span>{text.syncShowAll}</span><small>{text.syncShowAllDetail}</small></div>
        <button type="button" role="switch" className="settings-toggle" aria-label={text.syncShowAll} aria-checked={showAll} data-active={showAll} disabled={busy} onClick={() => setShowAll(!showAll)}><span /></button>
      </div>}
      <p className="settings-import-sync-hint">{text.syncFutureHint}</p>
      {!hasSelection && <p className="settings-import-sync-hint" role="alert">{text.syncEmptyHint}</p>}
      {error && <p className="settings-import-sync-error" role="alert">{text.syncSaveError}</p>}
      <footer><button type="button" className="settings-action-button" disabled={busy} onClick={onClose}>{text.cancel}</button><button type="submit" className="settings-action-button" data-primary="true" disabled={busy || !hasSelection}>{text.save}</button></footer>
    </div>
  </form></div>, document.body);
}

export default ImportSettingsTab;
