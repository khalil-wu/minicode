import type { CollaborationAgentCodexState, CollaborationCodexAction, CollaborationCodexStatus } from "./cell-types";

/** Structured translation call compatible with i18n useI18n().formatMessage. */
export type SourceMessageFormatter = (
  descriptor: { id: string; defaultMessage?: string },
  values?: Record<string, string | number>,
) => string;

type ActionStatus = Exclude<CollaborationCodexStatus, "interrupted">;

type CopyEntry = readonly [key: string, defaultMessage: string];
type StatusTable = Readonly<Record<ActionStatus, CopyEntry>>;

const PREFIX = "localConversation.multiAgentAction.";

const header = (suffix: string, entries: Record<ActionStatus, CopyEntry>): StatusTable => ({
  inProgress: [`${PREFIX}header.${suffix}.inProgress`, entries.inProgress[1]],
  completed: [`${PREFIX}header.${suffix}.completed`, entries.completed[1]],
  failed: [`${PREFIX}header.${suffix}.failed`, entries.failed[1]],
});

const table = (suffix: string, entries: Record<ActionStatus, CopyEntry>): StatusTable => ({
  inProgress: [`${PREFIX}${suffix}.inProgress`, entries.inProgress[1]],
  completed: [`${PREFIX}${suffix}.completed`, entries.completed[1]],
  failed: [`${PREFIX}${suffix}.failed`, entries.failed[1]],
});

const HEADER_SEND_INPUT = header("sendInput", {
  inProgress: ["", "Messaging"],
  completed: ["", "Messaged"],
  failed: ["", "Failed to message"],
});

const HEADER_TABLES: Readonly<Record<CollaborationCodexAction, StatusTable>> = {
  spawnAgent: header("spawn", {
    inProgress: ["", "Creating"],
    completed: ["", "Created"],
    failed: ["", "Failed to create"],
  }),
  sendInput: HEADER_SEND_INPUT,
  sendMessage: HEADER_SEND_INPUT,
  followupTask: HEADER_SEND_INPUT,
  resumeAgent: header("resume", {
    inProgress: ["", "Resuming"],
    completed: ["", "Resumed"],
    failed: ["", "Failed to resume"],
  }),
  closeAgent: header("close", {
    inProgress: ["", "Closing"],
    completed: ["", "Closed"],
    failed: ["", "Failed to close"],
  }),
  wait: table("wait", {
    inProgress: ["", "Waiting for"],
    completed: ["", "Waited for"],
    failed: ["", "Failed to wait for"],
  }),
  interruptAgent: table("interrupt", {
    inProgress: ["", "Interrupting"],
    completed: ["", "Interrupted"],
    failed: ["", "Failed to interrupt"],
  }),
  listAgents: table("list", {
    inProgress: ["", "Listing"],
    completed: ["", "Listed"],
    failed: ["", "Failed to list"],
  }),
};

const ROW_SEND_INPUT = table("rowAction.sendInput", {
  inProgress: ["", "Messaging"],
  completed: ["", "Messaged"],
  failed: ["", "Failed messaging"],
});

const ROW_TABLES: Readonly<Record<CollaborationCodexAction, StatusTable>> = {
  spawnAgent: table("rowAction.spawn", {
    inProgress: ["", "Creating"],
    completed: ["", "Created"],
    failed: ["", "Failed creating"],
  }),
  sendInput: ROW_SEND_INPUT,
  sendMessage: ROW_SEND_INPUT,
  followupTask: ROW_SEND_INPUT,
  resumeAgent: table("rowAction.resume", {
    inProgress: ["", "Resuming"],
    completed: ["", "Resumed"],
    failed: ["", "Failed resuming"],
  }),
  closeAgent: table("rowAction.close", {
    inProgress: ["", "Closing"],
    completed: ["", "Closed"],
    failed: ["", "Failed closing"],
  }),
  wait: HEADER_TABLES.wait,
  interruptAgent: HEADER_TABLES.interruptAgent,
  listAgents: HEADER_TABLES.listAgents,
};

const AGENT_STATE_MESSAGES: Readonly<Record<CollaborationAgentCodexState, CopyEntry>> = {
  pendingInit: [`${PREFIX}agentState.pendingInit`, "pending init"],
  running: [`${PREFIX}agentState.running`, "running"],
  interrupted: [`${PREFIX}agentState.interrupted`, "interrupted"],
  shutdown: [`${PREFIX}agentState.shutdown`, "shutdown"],
  completed: [`${PREFIX}agentState.completed`, "completed"],
  errored: [`${PREFIX}agentState.errored`, "errored"],
  notFound: [`${PREFIX}agentState.notFound`, "not found"],
};

const INTERRUPTED_MESSAGE: CopyEntry = [`${PREFIX}action.interrupted`, "Interrupted"];
const WAIT_UNKNOWN_FAILED: CopyEntry = [`${PREFIX}wait.unknown.failed`, "Failed to wait"];

/** Codex suppresses the per-agent state suffix for close/resume actions. */
const SUPPRESSES_STATE_SUFFIX: ReadonlySet<CollaborationCodexAction> = new Set(["closeAgent", "resumeAgent"]);

export function multiAgentActionStatusFromRecord(status: string): CollaborationCodexStatus {
  if (status === "running" || status === "pending") return "inProgress";
  if (status === "success") return "completed";
  if (status === "cancelled") return "interrupted";
  return "failed";
}

export function multiAgentActionHeaderText(
  formatMessage: SourceMessageFormatter,
  kind: CollaborationCodexAction,
  status: CollaborationCodexStatus,
  count: number,
): string {
  const actionLabel = status === "interrupted"
    ? formatMessage({ id: INTERRUPTED_MESSAGE[0], defaultMessage: INTERRUPTED_MESSAGE[1] })
    : kind === "wait" && status === "failed" && count === 0
      ? formatMessage({ id: WAIT_UNKNOWN_FAILED[0], defaultMessage: WAIT_UNKNOWN_FAILED[1] })
      : (() => {
          const [id, defaultMessage] = HEADER_TABLES[kind][status];
          return formatMessage({ id, defaultMessage });
        })();
  const countLabel = count > 0
    ? formatMessage(
        { id: `${PREFIX}header.count`, defaultMessage: " {count, plural, one {an agent} other {# agents}}" },
        { count },
      )
    : "";
  return `${actionLabel}${countLabel}`;
}

export function multiAgentActionRowActionText(
  formatMessage: SourceMessageFormatter,
  kind: CollaborationCodexAction,
  status: CollaborationCodexStatus,
): string {
  if (status === "interrupted") {
    return formatMessage({ id: INTERRUPTED_MESSAGE[0], defaultMessage: INTERRUPTED_MESSAGE[1] });
  }
  const [id, defaultMessage] = ROW_TABLES[kind][status];
  return formatMessage({ id, defaultMessage });
}

export function multiAgentAgentStateText(
  formatMessage: SourceMessageFormatter,
  state: CollaborationAgentCodexState,
): string {
  const [id, defaultMessage] = AGENT_STATE_MESSAGES[state] ?? AGENT_STATE_MESSAGES.notFound;
  return formatMessage({ id, defaultMessage });
}

export function multiAgentActionRowStateSuffix(
  formatMessage: SourceMessageFormatter,
  kind: CollaborationCodexAction,
  state?: CollaborationAgentCodexState,
  message?: string,
): string {
  if (SUPPRESSES_STATE_SUFFIX.has(kind) || !state) return "";
  const label = multiAgentAgentStateText(formatMessage, state);
  const detail = String(message ?? "").trim();
  return detail.length > 0 ? ` (${label}: ${detail})` : ` (${label})`;
}

/**
 * Codex `source_agent_status` values use snake_case keys and a tagged
 * completed/errored object; normalize them to the multiAgentAction.agentState
 * vocabulary.
 */
export function normalizeCodexAgentState(raw: unknown): { state: CollaborationAgentCodexState; message?: string } | undefined {
  if (typeof raw === "string") {
    const value = raw.trim();
    switch (value) {
      case "pending_init":
      case "pendingInit":
        return { state: "pendingInit" };
      case "running":
        return { state: "running" };
      case "interrupted":
        return { state: "interrupted" };
      case "shutdown":
        return { state: "shutdown" };
      case "not_found":
      case "notFound":
        return { state: "notFound" };
      case "completed":
        return { state: "completed" };
      case "errored":
        return { state: "errored" };
      default:
        return undefined;
    }
  }
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if ("completed" in record) {
      const message = typeof record.completed === "string" ? record.completed : "";
      return { state: "completed", ...(message ? { message } : {}) };
    }
    if ("errored" in record) {
      const message = typeof record.errored === "string" ? record.errored : "";
      return { state: "errored", ...(message ? { message } : {}) };
    }
  }
  return undefined;
}

/** Parse a `list_agents` JSON receipt (`{ agents: [{ agent_name, agent_status }] }`). */
export function parseListedAgents(raw: string): Array<{ name: string; state?: CollaborationAgentCodexState; message?: string }> {
  const text = raw.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return []; }
  }
  if (!parsed || typeof parsed !== "object") return [];
  const agents = (parsed as { agents?: unknown }).agents;
  if (!Array.isArray(agents)) return [];
  const result: Array<{ name: string; state?: CollaborationAgentCodexState; message?: string }> = [];
  for (const item of agents) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.agent_name === "string"
      ? record.agent_name
      : typeof record.agentName === "string" ? record.agentName : "";
    if (!name.trim()) continue;
    const normalized = normalizeCodexAgentState(record.agent_status ?? record.agentStatus);
    result.push({ name: name.trim(), ...(normalized ? { state: normalized.state, ...(normalized.message ? { message: normalized.message } : {}) } : {}) });
  }
  return result;
}

