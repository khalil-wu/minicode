import { effectiveSubagentStatus } from "./collaboration-display";
import { fromMarkdown, markdownNodeText } from "./markdown";
import { isProviderReasoningSummary } from "./provider-reasoning";
import type { SubagentState } from "../stores/types";

export type AgentDisplayStatus = "attention" | "running" | "waiting" | "completed";
export type AgentLiveStatus = "working" | "usingTool" | "webSearch";
export interface AgentLink {
  id: string;
  title: string;
  identityKey: string;
}

/**
 * Ordinary UI projection for delegated work.
 *
 * Runtime diagnostics (call ids, elapsed time, tool/iteration counts, progress
 * traces and protocol milestones) deliberately stay on SubagentState and in
 * Inspector. Components consuming AgentView should only be able to render
 * information a person needs to understand or act on the delegated task.
 */
export interface AgentView {
  id: string;
  model?: string;
  provider?: string;
  reasoningEffort?: string;
  title: string;
  summary: string;
  status: AgentDisplayStatus;
  statusLabel: string;
  liveStatus?: AgentLiveStatus;
  relativeTimeLabel: string;
  startedAt?: number;
  identityKey: string;
  avatarSeed: string;
  teammateName?: string;
  teamName?: string;
  parent?: AgentLink;
  dependencies: AgentLink[];
  blockedDependencies: AgentLink[];
  children: AgentLink[];
  awaitingPlanApproval: boolean;
  cleanupPending: boolean;
  cleanupReason?: string;
  effectiveStatus: SubagentState["status"];
  hasResult: boolean;
  needsResult: boolean;
  canStop: boolean;
  executionMode: "blocking" | "background";
  activityLog: string[];
  resultContent?: string;
  resultError?: string;
}

/** Native ZpsE.oE: display the path's task name without changing its identity. */
export const agentPathDisplayName = (path: string): string | null => {
  const leaf = path.split("/").map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== "root").at(-1);
  if (leaf == null) return null;
  const name = leaf.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  return name.length === 0 ? null : name[0].toUpperCase() + name.slice(1);
};

const titleFor = (agent: SubagentState): string => {
  const pathName = agent.sourceSpawnVersion === "v2" && agent.agentPath
    ? agentPathDisplayName(agent.agentPath) : null;
  return pathName || String(agent.displayName || agent.teammateName || agent.objective || agent.summary || "").trim() || "子任务";
};

const displayStatus = (agent: SubagentState): AgentDisplayStatus => {
  if (agent.cleanupPending) return "attention";
  if (isLiveAgent(agent) && agent.awaitingPlanApproval) return "attention";
  if (isLiveAgent(agent) && agent.needsInput) return "attention";
  if (isLiveAgent(agent) && agent.isIdle) return "waiting";
  if (agent.status === "running" && agent.startedAt === 0) return "waiting";
  switch (effectiveSubagentStatus(agent)) {
    case "error":
      return "attention";
    case "blocked":
      return agent.blockedBy?.length || String(agent.waitingOn || "").trim()
          ? "waiting"
          : "attention";
    case "running":
      return "running";
    case "pending":
      return "waiting";
    case "partial":
    case "cancelled":
      return "attention";
    default:
      return "completed";
  }
};


const WEB_SEARCH_TOOL_NAMES = new Set([
  "web__run", "web.run", "web_search", "websearch", "web_fetch", "webfetch", "open_page", "find_in_page",
]);

/** Codex 26.1218.102019 localConversation.subagentsPanel.working/usingTool/webSearch. */
const liveStatusFor = (agent: SubagentState, status: AgentDisplayStatus): AgentLiveStatus | undefined => {
  if (status !== "running") return undefined;
  if (agent.cleanupPending || agent.needsInput || agent.awaitingPlanApproval || agent.isIdle) return undefined;
  const tool = String(agent.currentTool || "").trim().toLowerCase();
  if (!tool) return "working";
  return WEB_SEARCH_TOOL_NAMES.has(tool) ? "webSearch" : "usingTool";
};

const statusLabel = (status: AgentDisplayStatus): string => {
  switch (status) {
    case "attention": return "需要处理";
    case "running": return "运行中";
    case "waiting": return "等待中";
    case "completed": return "已完成";
  }
};

const statusLabelFor = (agent: SubagentState, status: AgentDisplayStatus): string => {
  if (agent.cleanupPending) return "清理未完成";
  if (isLiveAgent(agent) && agent.awaitingPlanApproval) return "等待批准计划";
  if (isLiveAgent(agent) && agent.needsInput) return "等待你回复";
  if (isLiveAgent(agent) && agent.isIdle) return "待命";
  const effective = effectiveSubagentStatus(agent);
  if (effective === "blocked") {
    if (agent.blockedBy?.length || String(agent.waitingOn || "").trim()) return "等待中";
    return "已阻塞";
  }
  if (effective === "running") return agent.startedAt === 0 ? "正在启动" : "运行中";
  if (effective === "pending") return "等待中";
  if (effective === "done") return "已完成";
  if (effective === "partial") {
    return agent.terminationReason === "deadline_exceeded" ? "已保留结果" : "部分完成";
  }
  if (effective === "cancelled") {
    return agent.terminationInitiator === "user" ? "已停止" : "已取消";
  }
  if (effective === "error") return "失败";
  return statusLabel(status);
};

const summaryFor = (agent: SubagentState): string => {
  if (agent.cleanupPending) return String(agent.cleanupReason || "").trim() || "进程退出尚未确认，请重试停止";
  if (isLiveAgent(agent) && agent.awaitingPlanApproval) return "计划已提交，等待你审阅";
  if (isLiveAgent(agent) && agent.needsInput) {
    return String(agent.waitingOn || agent.detail || agent.summary || "").trim()
      || "需要你的输入才能继续";
  }
  if (isLiveAgent(agent) && agent.isIdle) return "当前工作已结束，可以补充下一步说明";
  const status = effectiveSubagentStatus(agent);
  const activity = String(agent.currentActivity || "").trim();
  const detail = String(agent.detail || "").trim();
  const summary = String(agent.summary || "").trim();
  const error = String(agent.resultError || "").trim();
  if (status === "error") return error || "执行失败";
  if (status === "partial") {
    if (agent.terminationReason === "deadline_exceeded") {
      return summary || "已保留可用结果";
    }
    return summary || "已完成部分工作";
  }
  if (status === "cancelled") return agent.terminationInitiator === "user" ? "已由你停止" : "任务已取消";
  if (status === "blocked" && agent.blockedBy?.length) return "等待前置任务完成";
  if (status === "blocked") {
    return String(agent.waitingOn || agent.currentActivity || agent.detail || agent.summary || "").trim()
      || "任务已阻塞";
  }
  if (status === "pending") return "等待启动";
  if (status === "done") return summary || activity || "任务已完成";
  return activity || detail || summary || "正在执行";
};

export const sanitizeAgentResultContent = (content?: string): string => {
  return String(content || "").trim();
};

export const sanitizeAgentResultError = (content?: string): string => {
  return String(content || "").trim();
};

const projectedResult = (agent: SubagentState, field: "resultContent" | "resultError"): string | undefined => {
  const value = field === "resultError"
    ? sanitizeAgentResultError(agent[field])
    : sanitizeAgentResultContent(agent[field]);
  return value || undefined;
};

const rank: Record<AgentDisplayStatus, number> = {
  attention: 0,
  running: 1,
  waiting: 2,
  completed: 3,
};

const isLiveAgent = (agent: SubagentState): boolean => ["pending", "running", "blocked"].includes(agent.status);

const normalizeStatusSummary = (value: string): string | undefined => {
  let text = value.replace(/^\s*(?:>\s*|#{1,6}\s+|(?:[-*+]|\d+\.)\s+)*/u, "")
    .replace(/\*/gu, "").replace(/\s+/gu, " ").trim();
  for (;;) {
    const unwrapped = text.replace(/^\*\*(.+)\*\*$/u, "$1").replace(/^__(.+)__$/u, "$1")
      .replace(/^\*(.+)\*$/u, "$1").replace(/^_(.+)_$/u, "$1").replace(/^`(.+)`$/u, "$1").trim();
    if (unwrapped === text) break;
    text = unwrapped;
  }
  text = text.replace(/^(?:i['’]m|i am)\s+/iu, "").replace(/[.!?;,:]+$/u, "").trim();
  if (!text.replace(/[*_`]/gu, "").trim()) return undefined;
  return /^\p{Lu}\p{Ll}/u.test(text) ? text[0].toLowerCase() + text.slice(1) : text;
};

/** Native I9iv → JNYD: V2 activity names are not published objectives. */
export const agentRowPreview = (agent: SubagentState): string | undefined => {
  if (agent.sourceSpawnVersion !== "v2") {
    const objective = agent.objective == null ? ""
      : markdownNodeText(fromMarkdown(agent.objective)).replace(/\s+/g, " ").trim();
    if (objective) return objective.length <= 60 ? objective : `${objective.slice(0, 59).trimEnd()}…`;
    return agent.currentActivity?.trim() || undefined;
  }
  if (agent.status !== "running" || agent.isIdle) return undefined;
  // Child journals contain admitted child turns, not the inherited model input.
  const latest = agent.transcriptMessages?.at(-1);
  if (latest?.role !== "assistant" || !latest.isStreaming) return undefined;
  for (const block of latest.blocks ?? []) {
    if (block.type !== "thinking" || !isProviderReasoningSummary(block)) continue;
    const summary = normalizeStatusSummary(block.content);
    if (summary) return summary;
  }
  return undefined;
};

const agentLink = (agent: SubagentState): AgentLink => ({
  id: agent.id,
  title: titleFor(agent),
  identityKey: agent.agentPath || agent.id,
});

/** Count exact display states; a stopped or failed task is never "running". */
export const agentStatusSummary = (views: AgentView[]): string => {
  const counts = new Map<string, number>();
  for (const view of views) counts.set(view.statusLabel, (counts.get(view.statusLabel) ?? 0) + 1);
  return [...counts].map(([label, count]) => `${count} ${label}`).join(" · ");
};

export const agentRelativeTimeLabel = (agent: SubagentState, now: number): string => {
  const timestamp = agent.lastAssistantMessageAt ?? agent.recencyAt;
  if (!timestamp || !Number.isFinite(timestamp)) return "";
  const elapsedMs = Math.max(0, now - timestamp);
  if (elapsedMs < 60_000) return "刚刚";
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `${days} 天`;
};

export function projectAgentViews(
  agents: SubagentState[],
  now = Date.now(),
): AgentView[] {
  const visibleAgents = agents.filter(
    (agent) => agent.role !== "message" && agent.role !== "workflow",
  );
  const byId = new Map<string, SubagentState>();
  const childrenByParent = new Map<string, AgentLink[]>();
  for (const agent of visibleAgents) {
    for (const id of [agent.id, agent.taskId]) {
      if (id && !byId.has(id)) byId.set(id, agent);
    }
    const parentId = agent.parentRunId;
    if (parentId) {
      const children = childrenByParent.get(parentId) ?? [];
      children.push(agentLink(agent));
      childrenByParent.set(parentId, children);
    }
  }
  const resolve = (id: string) => byId.get(id);
  const links = (ids: string[] = []) => ids.flatMap((id) => {
    const agent = resolve(id);
    return agent ? [agentLink(agent)] : [];
  });
  const childrenFor = (source: SubagentState): AgentLink[] => {
    const seen = new Set<string>();
    const collected: AgentLink[] = [];
    for (const parentKey of [source.id, source.taskId]) {
      if (!parentKey) continue;
      for (const child of childrenByParent.get(parentKey) ?? []) {
        if (child.id === source.id || seen.has(child.id)) continue;
        seen.add(child.id);
        collected.push(child);
      }
    }
    return collected;
  };
  return [...visibleAgents]
    // Native I9iv uses source conversation recency independently of lifecycle
    // completion and status observation timestamps.
    .sort((left, right) => rank[displayStatus(left)] - rank[displayStatus(right)]
      || (displayStatus(left) === "completed" ? (right.recencyAt ?? 0) - (left.recencyAt ?? 0) : 0))
    .map((source) => {
      const effectiveStatus = effectiveSubagentStatus(source);
      const executionMode = source.background ? "background" as const : "blocking" as const;
      const status = displayStatus(source);
      const projectedContent = projectedResult(source, "resultContent");
      const resultError = projectedResult(source, "resultError");
      const resultContent = projectedContent && projectedContent !== resultError
        ? projectedContent
        : undefined;
      const terminalWithoutResult = ["done", "partial", "cancelled", "error"].includes(effectiveStatus);
      const needsResult = Boolean(
        !resultContent
        && !resultError
        && (source.resultAvailable || terminalWithoutResult),
      );
      const parentId = source.parentRunId;
      const parent = parentId ? resolve(parentId) : undefined;
      const cleanupPending = Boolean(source.cleanupPending);
      const cleanupReason = cleanupPending
        ? String(source.cleanupReason || "").trim() || undefined
        : undefined;
      return {
        id: source.id,
        model: source.model,
        provider: source.provider,
        reasoningEffort: source.reasoningEffort,
        title: titleFor(source),
        summary: summaryFor(source),
        status,
        statusLabel: statusLabelFor(source, status),
        liveStatus: liveStatusFor(source, status),
        relativeTimeLabel: agentRelativeTimeLabel(source, now),
        startedAt: source.startedAt,
        identityKey: source.agentPath || source.id,
        avatarSeed: source.id,
        teammateName: source.teammateName,
        teamName: source.teamName,
        parent: parent ? agentLink(parent) : undefined,
        dependencies: links(source.dependsOn),
        blockedDependencies: links(source.blockedBy),
        children: childrenFor(source),
        awaitingPlanApproval: isLiveAgent(source) && Boolean(source.awaitingPlanApproval),
        cleanupPending,
        cleanupReason,
        effectiveStatus,
        hasResult: Boolean(resultError || resultContent || source.resultAvailable),
        needsResult,
        canStop: cleanupPending || ["pending", "running", "blocked"].includes(effectiveStatus),
        executionMode,
        activityLog: (source.activityLog ?? [])
          .map((entry) => String(entry || "").trim())
          .filter(Boolean),
        resultContent,
        resultError,
      };
    });
}

type AgentReferenceIndex = { identities: Map<string, SubagentState>; names: Map<string, SubagentState | null> };
const referenceIndexes = new WeakMap<SubagentState[], AgentReferenceIndex>();

/** Collaboration rows subscribe only to the real identities they display. */
export function agentsForReferences(agents: SubagentState[], ids: readonly string[]): SubagentState[] {
  let index = referenceIndexes.get(agents);
  if (!index) {
    index = { identities: new Map(), names: new Map() };
    for (const agent of agents) {
      if (agent.role === "message" || agent.role === "workflow") continue;
      for (const identity of [agent.id, agent.agentPath]) {
        if (identity && !index.identities.has(identity)) index.identities.set(identity, agent);
      }
      if (agent.teammateName) index.names.set(agent.teammateName, index.names.has(agent.teammateName) ? null : agent);
    }
    referenceIndexes.set(agents, index);
  }
  return ids.flatMap((id) => {
    const agent = index.identities.get(id) ?? index.names.get(id);
    return agent ? [agent] : [];
  });
}

export function projectAllAgentViews(agents: SubagentState[], now = Date.now()): AgentView[] {
  return projectAgentViews(agents, now);
}

export function visibleAgentChips(agents: SubagentState[], limit = 3): { agents: AgentView[]; hiddenCount: number } {
  const projected = projectAgentViews(agents);
  return { agents: projected.slice(0, limit), hiddenCount: Math.max(0, projected.length - limit) };
}
