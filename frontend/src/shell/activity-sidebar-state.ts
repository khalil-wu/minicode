import { translate, type Translate } from "../i18n";
import { collectConversationSources } from "../chat/conversation-sources";
import { getContentBlocks, getToolCallsFromMessage } from "../lib/content-blocks";
import { hasVisiblePlanSteps, planStepProgressStatus } from "../lib/plan-visibility";
import { isProviderRequestProgress, isProviderStreamError, providerProgressLabel } from "../lib/provider-progress";
import { previewUrlsShareOrigin } from "../lib/preview-projection";
import { mediaTypeForPath } from "../lib/media-types";
import {
  artifactFallbackLabel as projectionArtifactFallbackLabel,
  artifactMediaTypeForProjection,
  artifactSummaryForRecord,
  canonicalArtifactKind,
  cleanArtifactLabel,
  normalizeArtifactPreview,
  isExecutionResultArtifact,
} from "../lib/artifact-projection";
import type {
  AgentProgressEntry,
  ArtifactContentState,
  ArtifactPreview,
  BackgroundTaskEntry,
  BrowserAnnotation,
  ChatMessage,
  ContextUsage,
  ConversationGoal,
  MessageAttachmentRef,
  PlanState,
  PreviewLaunchProcessInfo,
  PreviewServerInfo,
  PreviewVerificationInfo,
  ReplyAttachmentMeta,
  ScheduledTaskEntry,
  ScheduledTaskRunEntry,
  SubagentState,
  TerminalSessionInfo,
  TerminalSnapshotInfo,
  TodoItem,
  WorkspaceGitState,
} from "../stores/types";

export type ActivityProgressStatus = "pending" | "running" | "completed" | "failed";

export interface ActivityProgressItem {
  id: string;
  label: string;
  detail?: string;
  status: ActivityProgressStatus;
  retryAttempt?: number;
  maxRetries?: number;
  providerState?: AgentProgressEntry["providerState"];
}

export interface ActivityOutputItem {
  id: string;
  label: string;
  kind: string;
  detail?: string;
  artifactId?: string;
  url?: string;
  path?: string;
  mediaType?: string;
}

export interface ActivityBrowserItem {
  id: string;
  label: string;
  url: string;
  host: string;
  detail?: string;
  status: "idle" | "running" | "verified" | "failed";
}

export interface ActivityBrowserAnnotationItem {
  id: string;
  label: string;
  url: string;
  host: string;
  note: string;
  selector?: string;
  xPercent?: number;
  yPercent?: number;
  title?: string;
  detail?: string;
  createdAt: number;
  screenshotDetail?: string;
}

export interface ActivitySourceItem {
  id: string;
  kind: "web" | "file";
  label: string;
  title?: string;
  url?: string;
  path?: string;
  host?: string;
  messageId?: string;
}

export interface ActivitySummaryItem {
  id: string;
  label: string;
  detail?: string;
  kind: "goal" | "context";
  status?: "running" | "completed" | "failed" | "info";
}

export interface ActivityWorkspaceItem {
  id: string;
  label: string;
  detail?: string;
  kind: "branch" | "worktree" | "workspace";
  path?: string;
  status?: "running" | "completed" | "failed" | "info";
}

export interface ActivityAttachmentItem {
  id: string;
  messageId: string;
  label: string;
  kind: "image" | "document" | "file";
  detail?: string;
  artifactId?: string;
  docId?: string;
  path?: string;
  mediaType?: string;
}

export interface RuntimeItem {
  id: string;
  label: string;
  kind: "terminal" | "background-command" | "preview" | "agent" | "automation";
  detail?: string;
  status: "running" | "stalled" | "completed" | "failed" | "cancelled" | "idle" | "unknown" | "cleanup_pending";
  terminalId?: string;
  automationId?: string;
  previewId?: string;
  agentId?: string;
  backgroundCommandId?: string;
  startedAt?: number;
  attention?: boolean;
}

export type ActivityRunItem = RuntimeItem;

export interface ActivitySidebarState {
  hasConversation: boolean;
  summary: ActivitySummaryItem[];
  workspace: ActivityWorkspaceItem[];
  progress: ActivityProgressItem[];
  output: ActivityOutputItem[];
  browser: ActivityBrowserItem[];
  sources: ActivitySourceItem[];
  attachments: ActivityAttachmentItem[];
  runs: ActivityRunItem[];
  browserAnnotations: ActivityBrowserAnnotationItem[];
  isEmpty: boolean;
}

export interface ActivitySidebarStateInput {
  conversationId: string | null;
  messages: ChatMessage[];
  todos: TodoItem[];
  plan: PlanState | null;
  isStreaming?: boolean;
  agentProgress: AgentProgressEntry[];
  activeGoal?: ConversationGoal | null;
  contextUsage?: ContextUsage | null;
  currentModel?: string;
  currentProvider?: string;
  workspaceGit?: WorkspaceGitState | null;
  workingDirectory?: string;
  livePreviewUrl: string | null;
  previewArtifact: ArtifactContentState | null;
  previewVerification: PreviewVerificationInfo | null;
  previewServers: PreviewServerInfo[];
  previewLaunchProcesses: PreviewLaunchProcessInfo[];
  terminalSnapshots?: Record<string, TerminalSnapshotInfo>;
  terminalSessions?: TerminalSessionInfo[];
  activeTerminalSessionId?: string | null;
  backgroundTasks?: BackgroundTaskEntry[];
  subagents?: SubagentState[];
  scheduledTasks?: ScheduledTaskEntry[];
  scheduledTaskRuns?: ScheduledTaskRunEntry[];
  browserAnnotations?: BrowserAnnotation[];
  translate?: Translate;
}

const defaultTranslate: Translate = (key, values) => translate("zh-CN", key, values);

export function buildActivitySidebarState(input: ActivitySidebarStateInput): ActivitySidebarState {
  if (!input.conversationId) {
    return emptyState(false);
  }
  const tr = input.translate ?? defaultTranslate;

  const summary = buildSummary(input, tr);
  const workspace = buildWorkspace(input);
  const progress = buildProgress(input, tr);
  const output = buildOutput(input.messages, input.previewArtifact, tr);
  const browser = buildBrowser(input, tr);
  const sources = buildSources(input.messages);
  const attachments = buildAttachments(input.messages, tr);
  const runs = buildRuns(input, tr);
  const browserAnnotations = buildBrowserAnnotations(input);

  return {
    hasConversation: true,
    summary,
    workspace,
    progress,
    output,
    browser,
    sources,
    attachments,
    runs,
    browserAnnotations,
    isEmpty: summary.length === 0 &&
      workspace.length === 0 &&
      progress.length === 0 &&
      output.length === 0 &&
      browser.length === 0 &&
      sources.length === 0 &&
      attachments.length === 0 &&
      runs.length === 0 &&
      browserAnnotations.length === 0,
  };
}

function emptyState(hasConversation: boolean): ActivitySidebarState {
  return {
    hasConversation,
    summary: [],
    workspace: [],
    progress: [],
    output: [],
    browser: [],
    sources: [],
    attachments: [],
    runs: [],
    browserAnnotations: [],
    isEmpty: true,
  };
}

function buildSummary(input: ActivitySidebarStateInput, tr: Translate = defaultTranslate): ActivitySummaryItem[] {
  const items: ActivitySummaryItem[] = [];

  if (input.activeGoal?.text) {
    items.push({
      id: "goal",
      label: input.activeGoal.text,
      detail: input.activeGoal.status === "paused" ? tr("已暂停的目标") : tr("进行中的目标"),
      kind: "goal",
      status: input.activeGoal.status === "paused" ? "info" : "running",
    });
  }

  if (input.contextUsage) {
    const percent = input.contextUsage.limit > 0
      ? Math.round((input.contextUsage.used / input.contextUsage.limit) * 100)
      : 0;
    items.push({
      id: "context",
      label: `${formatNumber(input.contextUsage.used)} / ${formatNumber(input.contextUsage.limit)} tokens`,
      detail: input.contextUsage.compactSummary || tr("上下文已使用 {percent}%", { percent }),
      kind: "context",
      status: percent >= 90 ? "failed" : percent >= 75 ? "running" : "info",
    });
  }

  return items;
}

function buildWorkspace(input: ActivitySidebarStateInput): ActivityWorkspaceItem[] {
  const items: ActivityWorkspaceItem[] = [];
  const git = input.workspaceGit;

  if (git?.branch) {
    items.push({
      id: "branch",
      label: git.branch,
      detail: "Git branch",
      kind: "branch",
      status: "info",
    });
  }

  if (git) {
    const nonGitWorkspace = isNonGitWorkspaceError(git.error);
    items.push({
      id: "worktree",
      label: git.isWorktree ? "Isolated worktree" : "Main workspace",
      detail: git.worktreeCount || git.isolatedCount
        ? `${git.worktreeCount ?? 0} worktrees, ${git.isolatedCount ?? 0} isolated`
        : nonGitWorkspace
          ? git.currentPath || "Local folder"
          : git.error || git.currentPath,
      kind: "worktree",
      path: git.currentPath,
      status: git.error && !nonGitWorkspace ? "failed" : git.isWorktree ? "running" : "info",
    });
  } else if (input.workingDirectory) {
    items.push({
      id: "workspace",
      label: basename(input.workingDirectory),
      detail: input.workingDirectory,
      kind: "workspace",
      path: input.workingDirectory,
      status: "info",
    });
  }

  return items;
}

function buildProgress(input: ActivitySidebarStateInput, tr: Translate = defaultTranslate): ActivityProgressItem[] {
  const progress: ActivityProgressItem[] = [];

  if (input.todos.length > 0) {
    const currentTodo =
      input.todos.find((todo) => todo.status === "blocked") ||
      input.todos.find((todo) => todo.status === "in_progress") ||
      input.todos.find((todo) => todo.status === "pending");
    if (currentTodo) {
      progress.push({
        id: currentTodo.id,
        label: currentTodo.status === "in_progress" && currentTodo.activeForm ? currentTodo.activeForm : currentTodo.content,
        detail: currentTodo.status === "blocked" ? "Needs attention" : undefined,
        status: todoStatus(currentTodo.status, Boolean(input.isStreaming)),
      });
    }
  } else if (hasVisiblePlanSteps(input.plan)) {
    const currentStep = input.plan.plan.find((step) => step.status === "in_progress")
      || input.plan.plan.find((step) => step.status === "pending");
    if (currentStep) {
      progress.push({
        id: `plan-step-${input.plan.plan.indexOf(currentStep)}`,
        label: currentStep.step,
        status: planStepProgressStatus(currentStep, Boolean(input.isStreaming)),
      });
    }
  }

  const conversationKey = input.conversationId?.trim();
  const scopedProgress = input.agentProgress
    .filter((entry) => Boolean(conversationKey)
      && entry.conversationId === conversationKey
      && entry.visibility !== "debug"
      && !isProviderRequestProgress(entry)
      && !isProviderStreamError(entry));
  const compactProgress = serializeMainAgentProgress(
    scopedProgress.slice(-8),
  ).slice(-4);

  for (const entry of compactProgress) {
    // Provider retry rows have typed terminal states as well as the running
    // reconnect ladder. Keep this label identical to the transcript timeline.
    const label = providerProgressLabel(entry) || (
      entry.id.startsWith("provider:")
        ? entry.message || entry.summary || entry.label || ""
        : entry.summary || entry.message || entry.label || ""
    );
    if (!label.trim()) continue;
    progress.push({
      id: entry.id,
      label,
      detail: formatProgressDetail(entry.detail, tr),
      status: progressStatus(entry.status, Boolean(input.isStreaming)),
      ...(typeof entry.retryAttempt === "number" ? { retryAttempt: entry.retryAttempt } : {}),
      ...(typeof entry.maxRetries === "number" ? { maxRetries: entry.maxRetries } : {}),
      ...(entry.providerState ? { providerState: entry.providerState } : {}),
    });
  }

  return dedupeBy(progress, (item) => item.id);
}

function formatProgressDetail(detail?: string, tr: Translate = defaultTranslate): string | undefined {
  const value = String(detail || "").trim();
  if (!value) return undefined;
  return value
    .replace(/duration_ms=(\d+)/gi, (_, raw: string) => `${formatDuration(Number(raw), tr)}`)
    .replace(/provider_wait_ms=(\d+)/gi, (_, raw: string) => `${formatDuration(Number(raw), tr)}`)
    .replace(/waiting_on=/gi, tr("等待："))
    .replace(/blocking_reason=/gi, tr("原因："));
}

function formatDuration(durationMs: number, tr: Translate = defaultTranslate): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1000) return tr("{ms} 毫秒", { ms: Math.round(durationMs) });
  const seconds = durationMs / 1000;
  return tr("{seconds} 秒", { seconds: seconds >= 10 ? Math.round(seconds) : seconds.toFixed(1) });
}

function serializeMainAgentProgress(entries: AgentProgressEntry[]): AgentProgressEntry[] {
  let lastRunningIndex = -1;
  entries.forEach((entry, index) => {
    if (entry.status === "running" && !entry.id.startsWith("provider:")) lastRunningIndex = index;
  });
  if (lastRunningIndex < 0) return entries;
  return entries.map((entry, index) =>
    index < lastRunningIndex && entry.status === "running" && !entry.id.startsWith("provider:")
      ? { ...entry, status: "completed" }
      : entry,
  );
}

export function buildOutput(messages: ChatMessage[], previewArtifact: ArtifactContentState | null, tr: Translate = defaultTranslate): ActivityOutputItem[] {
  const items: ActivityOutputItem[] = [];
  const indexes = new Map<string, number>();
  const internalResults = new Set(messages.flatMap(message => getToolCallsFromMessage(message)
    .filter(isExecutionResultArtifact).map(record => record.artifactId)));

  const upsert = (item: ActivityOutputItem): void => {
    const id = String(item.artifactId || item.id || "").trim();
    if (!id) return;
    const existingIndex = indexes.get(id);
    if (existingIndex === undefined) {
      indexes.set(id, items.length);
      items.push({ ...item, id });
      return;
    }
    items[existingIndex] = mergeOutputItems(items[existingIndex], { ...item, id });
  };

  for (const message of messages) {
    for (const artifact of message.artifacts ?? []) {
      if (internalResults.has(artifact.artifactId)) continue;
      upsert(outputFromArtifact(artifact));
    }
    // Tool-owned artifacts (notably browser screenshots) are kept on the
    // tool record rather than assistant message.artifacts. Project metadata
    // through the same canonical path as persisted message artifacts.
    for (const record of getToolCallsFromMessage(message)) {
      const item = outputFromToolRecord(record);
      if (item) upsert(item);
      for (const file of record.outputFiles ?? []) {
        upsert(outputFromReplyFile({ ...file, isImage: Boolean(file.isImage) }, tr));
      }
    }
    for (const outputFile of message.replyAttachments ?? []) {
      upsert(outputFromReplyFile(outputFile, tr));
    }
  }

  const previewId = String(previewArtifact?.artifactId || "").trim();
  if (previewArtifact && previewId
    && !internalResults.has(previewId)
    && previewArtifact.source !== "attachment"
    && previewArtifact.source !== "local"
    && (previewArtifact.source !== "workspace" || indexes.has(previewId))) {
    const existingIndex = indexes.get(previewId);
    const previewItem = previewArtifact.source === "workspace" && existingIndex !== undefined
      ? { ...items[existingIndex], url: previewArtifact.url }
      : outputFromPreviewArtifact(previewArtifact, previewId);
    if (existingIndex === undefined) {
      indexes.set(previewId, items.length);
      items.push(previewItem);
    } else {
      const merged = mergeOutputItems(items[existingIndex], previewItem);
      items.splice(existingIndex, 1);
      // The preview is the most recent user-visible output. It must be moved
      // before the cap is applied, otherwise slice(-12) can discard it.
      items.push(merged);
    }
  }

  return items.slice(-12).reverse();
}

function buildBrowser(input: ActivitySidebarStateInput, tr: Translate = defaultTranslate): ActivityBrowserItem[] {
  if (!input.livePreviewUrl) return [];
  const url = input.livePreviewUrl;
  const server = input.previewServers.find((item) => previewUrlsShareOrigin(item.url, url));
  const process = input.previewLaunchProcesses.find((item) => previewUrlsShareOrigin(item.url, url));
  const verification = input.previewVerification?.url === url ? input.previewVerification : null;
  const status: ActivityBrowserItem["status"] = verification
    ? verification.ok ? "verified" : "failed"
    : process && ["crashed", "unhealthy"].includes(process.status)
      ? "failed"
      : process && ["starting", "running", "ready", "stopping"].includes(process.status)
        ? "running"
        : "idle";
  const detail = verification
    ? verification.ok
      ? `${verification.status_code ?? "OK"} in ${verification.elapsed_ms}ms`
      : verification.error || `Failed${verification.status_code ? ` (${verification.status_code})` : ""}`
    : process
      ? process.status === "stopping"
        ? tr("正在停止")
        : process.cleanup_pending ? tr("清理未完成，请重试停止") : process.status
      : server?.framework;

  return [{
    id: "live-preview",
    label: server?.name || process?.name || "Live preview",
    url,
    host: hostLabel(url),
    detail,
    status,
  }];
}

function buildBrowserAnnotations(input: ActivitySidebarStateInput): ActivityBrowserAnnotationItem[] {
  return (input.browserAnnotations ?? [])
    .slice(0, 10)
    .map((annotation) => {
      const coordinateLabel = browserAnnotationCoordinateLabel(annotation);
      const screenshotDetail = annotation.screenshotCapturedAt
        ? [
            `screenshot ${new Date(annotation.screenshotCapturedAt).toLocaleTimeString()}`,
            annotation.screenshotWidth && annotation.screenshotHeight
              ? `${annotation.screenshotWidth}x${annotation.screenshotHeight}`
              : "",
            coordinateLabel,
          ].filter(Boolean).join(" - ")
        : undefined;
      return {
        id: annotation.id,
        label: annotation.selector || coordinateLabel || annotation.title || "Page note",
        url: annotation.url,
        host: hostLabel(annotation.url),
        note: annotation.note,
        selector: annotation.selector,
        xPercent: annotation.xPercent,
        yPercent: annotation.yPercent,
        title: annotation.title,
        detail: annotation.title || annotation.url,
        createdAt: annotation.createdAt,
        screenshotDetail,
      };
    });
}

function browserAnnotationCoordinateLabel(annotation: Pick<BrowserAnnotation, "xPercent" | "yPercent">): string | undefined {
  const { xPercent, yPercent } = annotation;
  if (typeof xPercent !== "number" || typeof yPercent !== "number") return undefined;
  if (!Number.isFinite(xPercent) || !Number.isFinite(yPercent)) return undefined;
  // BrowserPanel persists normalized [0, 1] viewport ratios; preserve legacy 0..100 values if encountered.
  const toPercent = (value: number): number => Math.round(value >= 0 && value <= 1 ? value * 100 : value);
  return `Point ${toPercent(xPercent)}%, ${toPercent(yPercent)}%`;
}

function buildSources(messages: ChatMessage[]): ActivitySourceItem[] {
  return collectConversationSources(messages).map((source) => ({
    id: source.id, kind: "web", label: source.label, title: source.label,
    url: source.url, host: source.detail, messageId: source.messageId,
  }));
}

function buildAttachments(messages: ChatMessage[], tr: Translate = defaultTranslate): ActivityAttachmentItem[] {
  const items: ActivityAttachmentItem[] = [];
  const seen = new Set<string>();

  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const attachment of message.attachmentRefs ?? []) {
      const id = attachment.artifactId || attachment.docId || attachment.id || `${message.id}:${attachment.name}`;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(attachmentFromRef(message.id, attachment, tr));
    }
  }

  return items.slice(-12).reverse();
}

function buildRuns(input: ActivitySidebarStateInput, tr: Translate = defaultTranslate): ActivityRunItem[] {
  const items: ActivityRunItem[] = [];
  if ((input.terminalSessions ?? []).length === 0 && input.activeTerminalSessionId) {
    const snapshot = input.terminalSnapshots?.[input.activeTerminalSessionId];
    if (snapshot && snapshot.conversationId === input.conversationId) items.push({
      id: `terminal:${snapshot.id}`,
      terminalId: snapshot.id,
      kind: "terminal",
      label: snapshot.shell || "Terminal",
      detail: terminalDetail(snapshot, tr),
      status: terminalOutcome(snapshot),
      attention: Boolean(snapshot.cleanupPending) || snapshot.status === "exited" && snapshot.exitCode !== 0,
    });
  }
  for (const session of input.terminalSessions ?? []) {
    if (session.conversationId !== input.conversationId) continue;
    const snapshot = input.terminalSnapshots?.[session.id];
    items.push({
      id: `terminal:${session.id}`,
      terminalId: session.id,
      kind: "terminal",
      label: session.shell || "Terminal",
      detail: snapshot ? terminalDetail(snapshot, tr) : session.cwd,
      status: terminalOutcome(session),
      startedAt: session.createdAt,
      attention: Boolean(session.cleanupPending) || session.status === "exited" && session.exitCode !== 0,
    });
  }

  for (const task of input.backgroundTasks ?? []) {
    if (task.conversationId !== input.conversationId) {
      continue;
    }
    items.push({
      id: `background:${task.id}`,
      backgroundCommandId: task.id,
      kind: "background-command",
      label: cleanDisplayText(task.command) || "Background command",
      detail: backgroundTaskDetail(task, tr),
      status: task.cleanupPending ? "cleanup_pending" : task.status,
      startedAt: task.timestamp,
      attention: Boolean(task.cleanupPending) || task.status === "failed" || task.status === "stalled",
    });
  }

  for (const subagent of input.subagents ?? []) {
    if (subagent.role === "message" || subagent.role === "workflow") continue;
    const status = subagentRunOutcome(subagent);
    const label = cleanDisplayText(
      subagent.displayName || subagent.teammateName || subagent.objective || subagent.role || "",
    ) || tr("子智能体");
    const rawDetail = subagent.cleanupPending
      ? (subagent.cleanupReason
        ? tr("清理未完成 · {reason}", { reason: subagent.cleanupReason })
        : tr("清理未完成，进程退出尚未确认"))
      : subagent.currentActivity || subagent.waitingOn || subagent.summary || subagent.objective || undefined;
    const detail = rawDetail ? compactRuntimeDetail(rawDetail) : undefined;
    items.push({
      id: `agent:${subagent.id}`,
      agentId: subagent.id,
      kind: "agent",
      label,
      detail,
      status,
      startedAt: subagent.startedAt ?? subagent.acceptedAt ?? subagent.lastProgressAt,
      attention: Boolean(
        subagent.cleanupPending
        || subagent.awaitingPlanApproval
        || subagent.needsInput
        || status === "failed",
      ),
    });
  }

  for (const process of input.previewLaunchProcesses ?? []) {
    const running = ["starting", "running", "ready", "stopping"].includes(process.status);
    items.push({
      id: `preview:${process.id}`,
      previewId: process.id,
      kind: "preview",
      label: process.name || "Preview",
      detail: process.status === "stopping"
        ? tr("正在停止")
        : process.cleanup_pending ? tr("清理未完成，请重试停止") : process.url || process.command,
      status: process.cleanup_pending ? "cleanup_pending" : running ? "running" : process.status === "exited" ? "completed" : "failed",
      attention: Boolean(process.cleanup_pending) || process.status === "crashed" || process.status === "unhealthy",
    });
  }

  for (const task of input.scheduledTasks ?? []) {
    items.push({
      id: `automation:${task.id}`,
      automationId: task.id,
      kind: "automation",
      label: cleanDisplayText(task.name) || "Automation",
      detail: task.schedule || task.prompt,
      status: task.enabled ? "idle" : "completed",
    });
  }

  for (const run of input.scheduledTaskRuns ?? []) {
    const task = (input.scheduledTasks ?? []).find((candidate) => candidate.id === run.task_id);
    const running = run.status === "pending" || run.status === "running";
    items.push({
      id: `automation-run:${run.id}`,
      automationId: run.task_id,
      kind: "automation",
      label: cleanDisplayText(task?.name || tr("计划任务")),
      detail: cleanDisplayText(run.error || run.result_summary || tr("定时执行")),
      status: running ? "running" : run.status === "completed" ? "completed" : "failed",
      startedAt: Date.parse(run.started_at || run.scheduled_at) || undefined,
      attention: run.status === "failed" || run.status === "cancelled",
    });
  }

  return items
    .sort((a, b) => Number(isActiveRuntimeStatus(b.status)) - Number(isActiveRuntimeStatus(a.status)) || Number(b.attention) - Number(a.attention) || runtimeKindOrder(a.kind) - runtimeKindOrder(b.kind) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .slice(0, 16);
}

const isActiveRuntimeStatus = (status: ActivityRunItem["status"]): boolean =>
  status === "running" || status === "stalled" || status === "cleanup_pending";

function terminalOutcome(session: TerminalSessionInfo | TerminalSnapshotInfo): ActivityRunItem["status"] {
  if (session.cleanupPending) return "cleanup_pending";
  if (session.status !== "exited") return "running";
  if (session.exitCode === 0) return "completed";
  if (session.exitCode != null) return "failed";
  return "unknown";
}

function subagentRunOutcome(subagent: SubagentState): ActivityRunItem["status"] {
  if (subagent.cleanupPending) return "cleanup_pending";
  switch (subagent.status) {
    case "done":
    case "partial":
      return "completed";
    case "error":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "stalled";
    case "pending":
    case "running":
    default:
      return subagent.isIdle ? "idle" : "running";
  }
}

function backgroundTaskDetail(task: BackgroundTaskEntry, tr: Translate = defaultTranslate): string | undefined {
  if (task.cleanupPending) return task.cleanupReason ? tr("清理未完成 · {reason}", { reason: task.cleanupReason }) : tr("清理未完成，进程退出尚未确认");
  if (task.status === "stalled") {
    const prompt = compactRuntimeDetail(task.stalledTail || task.stalledAdvice || tr("可能正在等待交互输入"));
    return prompt ? tr("等待输入 · {prompt}", { prompt }) : tr("等待输入");
  }
  if (task.status === "failed" && task.outputPreview) {
    const output = compactRuntimeDetail(task.outputPreview);
    if (output) return task.exitCode == null ? output : `exit ${task.exitCode} · ${output}`;
  }
  const details = [
    task.exitCode == null ? "" : `exit ${task.exitCode}`,
    task.duration == null ? "" : tr("{seconds} 秒", { seconds: task.duration.toFixed(1).replace(/\.0$/, "") }),
  ].filter(Boolean);
  return details.join(" · ") || undefined;
}

function compactRuntimeDetail(value: string): string {
  const singleLine = cleanDisplayText(value).replace(/\s+/g, " ");
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
}

const runtimeKindOrder = (kind: ActivityRunItem["kind"]): number =>
  ({ terminal: 0, agent: 1, preview: 2, "background-command": 3, automation: 4 })[kind];


function isNonGitWorkspaceError(error?: string): boolean {
  if (!error) return false;
  return /not\s+(?:a\s+)?git\s+(?:repository|repo)|outside\s+(?:a\s+)?git\s+(?:repository|repo)/i.test(error);
}

function stringArg(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return isPlaceholderText(trimmed) ? "" : trimmed;
}

function pathArg(value: unknown): string {
  const candidate = stringArg(value);
  if (!candidate) return "";
  if (/^(?:\$?null|undefined|none|nil)$/i.test(candidate)) return "";
  return candidate;
}

function attachmentFromRef(messageId: string, attachment: MessageAttachmentRef, tr: Translate = defaultTranslate): ActivityAttachmentItem {
  const fallback = tr("附件");
  return {
    id: attachment.artifactId || attachment.docId || attachment.id || `${messageId}:${cleanDisplayText(attachment.name) || fallback}`,
    messageId,
    label: cleanDisplayText(attachment.name) || fallback,
    kind: attachment.kind,
    detail: attachment.mediaType || sizeLabel(attachment.sizeBytes),
    artifactId: attachment.artifactId,
    docId: attachment.docId,
    mediaType: attachment.mediaType,
  };
}

function outputFromReplyFile(attachment: ReplyAttachmentMeta, tr: Translate = defaultTranslate): ActivityOutputItem {
  const mediaType = mediaTypeForPath(attachment.path);
  const kind = canonicalArtifactKind(attachment.isImage ? "image" : "file", mediaType);
  return {
    id: `workspace:${attachment.path}`,
    label: cleanDisplayText(basename(attachment.path)) || tr("生成文件"),
    kind,
    detail: sizeLabel(attachment.size),
    path: attachment.path,
    mediaType,
  };
}

function terminalDetail(snapshot: TerminalSnapshotInfo, tr: Translate = defaultTranslate): string {
  if (snapshot.cleanupPending) return snapshot.cleanupReason ? tr("清理未完成 · {reason}", { reason: snapshot.cleanupReason }) : tr("清理未完成，进程退出尚未确认");
  const output = snapshot.truncated ? "truncated" : `${snapshot.outputChars ?? snapshot.output.length} chars`;
  return [snapshot.cwd, snapshot.status || "running", output].filter(Boolean).join(" - ");
}

function basename(path: string): string {
  return path.replace(/\\/g, "/").split("/").pop() || path;
}

function outputFromArtifact(artifact: ArtifactPreview): ActivityOutputItem {
  const normalized = normalizeArtifactPreview(artifact);
  const artifactId = normalized.artifactId.trim();
  const kind = canonicalArtifactKind(normalized.kind, normalized.mediaType);
  const mediaType = artifactMediaTypeForProjection(normalized.mediaType, kind);
  const label = cleanDisplayText(normalized.summary) || projectionArtifactFallbackLabel(kind, mediaType);
  const path = kind === "file" ? pathArg(cleanDisplayText(normalized.summary)) : "";
  return {
    id: artifactId,
    label,
    kind,
    detail: mediaType || sizeLabel(normalized.bytes),
    artifactId,
    url: normalized.url,
    mediaType,
    path: path || undefined,
  };
}

function outputFromToolRecord(record: ReturnType<typeof getToolCallsFromMessage>[number]): ActivityOutputItem | null {
  if (isExecutionResultArtifact(record)) return null;
  const artifactId = String(record.artifactId || "").trim();
  if (!artifactId) return null;
  const kind = canonicalArtifactKind(record.artifactKind, record.artifactMediaType, record);
  const mediaType = artifactMediaTypeForProjection(record.artifactMediaType, kind);
  const label = cleanDisplayText(artifactSummaryForRecord(record)) || projectionArtifactFallbackLabel(kind, mediaType);
  return {
    id: artifactId,
    label,
    kind,
    detail: mediaType || sizeLabel(record.artifactBytes),
    artifactId,
    mediaType,
  };
}

function outputFromPreviewArtifact(artifact: ArtifactContentState, artifactId: string): ActivityOutputItem {
  const kind = canonicalArtifactKind(artifact.kind, artifact.mediaType);
  const mediaType = artifactMediaTypeForProjection(artifact.mediaType, kind);
  return {
    id: artifactId,
    label: cleanDisplayText(artifact.name) || projectionArtifactFallbackLabel(kind, mediaType),
    kind,
    detail: mediaType,
    artifactId,
    url: artifact.url,
    mediaType,
  };
}

function mergeOutputItems(existing: ActivityOutputItem, incoming: ActivityOutputItem): ActivityOutputItem {
  const kind = existing.kind === "image" || incoming.kind === "image"
    ? "image"
    : existing.kind === "file" && incoming.kind !== "file"
      ? incoming.kind
      : existing.kind;
  return {
    ...existing,
    id: existing.id || incoming.id,
    artifactId: existing.artifactId || incoming.artifactId,
    label: isPlaceholderOutputLabel(existing.label) ? incoming.label : existing.label,
    kind,
    detail: incoming.detail || existing.detail,
    url: incoming.url || existing.url,
    path: existing.path || incoming.path,
    mediaType: incoming.kind === "image"
      ? incoming.mediaType || existing.mediaType
      : existing.mediaType || incoming.mediaType,
  };
}

function isPlaceholderOutputLabel(value: string): boolean {
  const label = cleanDisplayText(value);
  return !label || label === "未命名产物" || label === "生成文件" || label === "生成图片";
}

function cleanDisplayText(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return isPlaceholderText(trimmed) ? "" : trimmed;
}

function isPlaceholderText(value: string): boolean {
  return /^(?:\$?null|undefined|none|nil)$/i.test(value.trim());
}

function todoStatus(status: TodoItem["status"], isLive: boolean): ActivityProgressStatus {
  if (status === "completed") return "completed";
  if (status === "in_progress") return isLive ? "running" : "pending";
  if (status === "blocked") return "failed";
  return "pending";
}

function progressStatus(status: AgentProgressEntry["status"], isLive: boolean): ActivityProgressStatus {
  if (status === "completed" || status === "info") return "completed";
  if (status === "running") return isLive ? "running" : "pending";
  return "failed";
}

function hostLabel(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function sizeLabel(bytes?: number): string | undefined {
  if (!bytes) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString() : "0";
}

function dedupeBy<T>(items: T[], keyForItem: (item: T) => string): T[] {
  const seen = new Set<string>();
  const output: T[] = [];
  for (const item of items) {
    const key = keyForItem(item);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(item);
  }
  return output;
}
