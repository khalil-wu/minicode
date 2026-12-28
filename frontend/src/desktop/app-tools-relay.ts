import { desktop, ptySnapshot, type AppToolsRequest } from "./runtime";
import { useAppStore } from "../stores";
import { openSettings } from "../lib/settings-navigation";
import type { SettingsTab } from "../stores/types";
import { openCodeReview } from "../lib/code-review-navigation";
import { openFeedbackDiagnosticsModal } from "../lib/feedback-diagnostics-navigation";
import { openArtifactEditor } from "../lib/artifact-editor-navigation";
import {
  focusWorkspaceTabByIndex,
  listFocusableWorkspaceTabs,
  openWorkspaceReviewTab,
  toggleWorkspaceReviewTab,
  toggleWorkspaceTabsOverview,
} from "./workspace-tabs-bridge";
import { addThreadReference } from "../lib/thread-references";

export interface AppToolsRelayError {
  code: string;
  message: string;
}

class RelayToolError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

const VALID_SETTINGS_TABS = new Set<SettingsTab>([
  "general",
  "import",
  "notifications",
  "storage",
  "config",
  "hooks",
  "codeReview",
  "worktrees",
  "voice",
  "appearance",
  "personalization",
  "pets",
  "shortcuts",
  "provider",
  "plugins",
  "fileTypeHandlers",
  "marketplace",
  "skills",
  "connectors",
  "computerUse",
  "appshots",
  "connections",
  "browser",
  "scheduler",
  "workspaceGit",
  "features",
  "advanced",
  "archived",
]);

const VALID_RIGHT_PANELS = new Set(["diff", "tasks", "preview", "sidechat", "subagents", "browser"]);

const inFlightRequests = new Set<string>();
let syncDispatchDepth = 0;
const MAX_SYNC_REENTRANCY = 4;
const MAX_CONCURRENT_RELAYS = 32;

export const SUPPORTED_RELAY_TOOLS = [
  "list_threads",
  "get_active_thread",
  "switch_thread",
  "get_workspace_state",
  "list_tabs",
  "focus_tab",
  "toggle_workspace_tabs",
  "open_review_tab",
  "toggle_review_tab",
  "open_code_review",
  "open_settings",
  "open_panel",
  "open_feedback",
  "open_artifact_editor",
  "set_composer_draft",
  "add_thread_reference",
  "read_thread_terminal",
] as const;

function asSafeString(value: unknown, maxLen = 240): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

export async function executeAppToolRequest(request: AppToolsRequest): Promise<unknown> {
  const tool = asSafeString(request?.tool, 120);
  if (!tool) {
    throw new RelayToolError("Tool name is required.", "ERR_INVALID_ARGS");
  }
  const args = request.args && typeof request.args === "object" ? request.args : {};
  const state = useAppStore.getState();

  switch (tool) {
    case "read_thread_terminal": {
      // Source: ugrQ.QO (710843.f4148803f3.js), with
      // sa2M.getSnapshotForConversation and V3rO's client/thread mapping.
      const failure = (text: string) => ({ contentItems: [{ type: "inputText", text }], success: false });
      if (Object.keys(args).length > 0) return failure("read_thread_terminal takes no arguments.");
      try {
        const meta = request.meta ?? {};
        const turnMeta = meta["x-codex-turn-metadata"];
        const turn = turnMeta && typeof turnMeta === "object" ? turnMeta as Record<string, unknown> : {};
        const caller = asSafeString(meta["openai/threadId"] ?? meta["openai/thread_id"]
          ?? meta.codexThreadId ?? meta.codex_thread_id ?? meta.threadId ?? meta.thread_id
          ?? turn.thread_id ?? turn.session_id ?? meta.conversation_id ?? meta.session_id, 160);
        if (!caller) return failure("No app terminal session is attached to this thread yet.");
        const draft = state.conversationDrafts[caller]
          ?? Object.values(state.conversationDrafts).find(item => item.conversationId === caller);
        const owner = draft?.conversationId ?? caller;
        const live = state.conversationId === owner || (draft != null && state.activeConversationDraftId === draft.id);
        const workbench = live ? state : state.conversationWorkbenchStates[owner];
        const sessionId = workbench?.activeTerminalSessionId;
        const session = workbench?.terminalSessions?.find(item => item.id === sessionId && item.conversationId === owner);
        if (!session) return failure("No app terminal session is attached to this thread yet.");
        const snapshot = await ptySnapshot(session.id, owner, 16_000);
        if (!snapshot) return failure("No app terminal session is attached to this thread yet.");
        const lines = ["App terminal snapshot for this thread:", `cwd: ${snapshot.cwd}`, `shell: ${snapshot.shell}`,
          snapshot.truncated ? "note: output is truncated to the latest terminal buffer kept by the app." : null,
          "```text", snapshot.output || "[terminal has no output yet]", "```"].filter(line => line !== null);
        return { contentItems: [{ type: "inputText", text: lines.join("\n") }], success: true };
      } catch {
        return failure("Failed to read the app terminal for this thread.");
      }
    }
    case "list_threads": {
      const includeArchived = Boolean(args.includeArchived);
      const limitRaw = Number(args.limit);
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
      const threads = state.conversations
        .filter((conv) => includeArchived || !conv.archived)
        .slice(0, limit)
        .map((conv) => ({
          id: conv.id,
          title: conv.title || "",
          workspaceRoot: conv.workspaceRoot || "",
          pinned: Boolean(conv.pinned),
          archived: Boolean(conv.archived),
          active: conv.id === state.conversationId,
          updatedAt: conv.updatedAt,
        }));
      return {
        activeConversationId: state.conversationId,
        count: threads.length,
        threads,
      };
    }

    case "get_active_thread": {
      const active = state.conversations.find((c) => c.id === state.conversationId) || null;
      return {
        conversationId: state.conversationId,
        draftId: state.activeConversationDraftId,
        title: active?.title || null,
        workingDirectory: state.workingDirectory,
        isStreaming: state.isStreaming,
        messageCount: state.messages.length,
        model: state.currentModel,
        appMode: state.appMode,
      };
    }

    case "switch_thread": {
      const threadId = asSafeString(args.threadId ?? args.conversationId ?? args.id, 160);
      if (!threadId) {
        throw new RelayToolError("switch_thread requires threadId or conversationId.", "ERR_INVALID_ARGS");
      }
      const exists = state.conversations.some((conv) => conv.id === threadId);
      if (!exists) {
        throw new RelayToolError(`Thread '${threadId}' was not found in the active window.`, "ERR_THREAD_NOT_FOUND");
      }
      state.requestConversationSwitch(threadId);
      return { switched: true, threadId };
    }

    case "get_workspace_state": {
      return {
        appMode: state.appMode,
        workingDirectory: state.workingDirectory,
        conversationId: state.conversationId,
        activeTabPath: state.activeTabPath,
        openTabsCount: state.editorTabs.length,
        workspaceFileTabsCount: state.workspaceFileTabs.length,
        rightPanelOpen: state.rightPanelOpen,
        rightStackTab: state.rightStackTab,
        isConnected: state.isConnected,
        isStreaming: state.isStreaming,
      };
    }

    case "list_tabs": {
      const tabs = listFocusableWorkspaceTabs().map((tab) => ({
        id: tab.id,
        index: tab.index,
        kind: tab.kind,
        title: tab.title,
        subtitle: tab.subtitle ?? "",
        active: tab.active,
      }));
      return { count: tabs.length, tabs };
    }

    case "focus_tab": {
      const index = Number(args.index);
      if (!Number.isInteger(index) || index < 1 || index > 9) {
        throw new RelayToolError("focus_tab requires an integer index between 1 and 9.", "ERR_INVALID_ARGS");
      }
      const focused = focusWorkspaceTabByIndex(index);
      if (!focused) {
        throw new RelayToolError(`No workspace tab exists at index ${index}.`, "ERR_TAB_NOT_FOUND");
      }
      return { focused: true, index };
    }

    case "toggle_workspace_tabs": {
      const open = toggleWorkspaceTabsOverview();
      return { open };
    }

    case "open_review_tab": {
      openWorkspaceReviewTab();
      return { opened: true, rightStackTab: "diff" };
    }

    case "toggle_review_tab": {
      toggleWorkspaceReviewTab();
      const next = useAppStore.getState();
      return { rightPanelOpen: next.rightPanelOpen, rightStackTab: next.rightStackTab };
    }

    case "open_code_review": {
      const prNumberRaw = args.prNumber ?? args.number;
      const prNumber = prNumberRaw !== undefined ? Number(prNumberRaw) : undefined;
      if (prNumber !== undefined && (!Number.isInteger(prNumber) || prNumber <= 0)) {
        throw new RelayToolError("open_code_review prNumber must be a positive integer.", "ERR_INVALID_ARGS");
      }
      openCodeReview(prNumber ? { initialNumber: prNumber } : undefined);
      return { opened: true, ...(prNumber ? { prNumber } : {}) };
    }

    case "open_settings": {
      const requestedTab = asSafeString(args.tab, 64) as SettingsTab;
      if (requestedTab && !VALID_SETTINGS_TABS.has(requestedTab)) {
        throw new RelayToolError(`Unsupported settings tab '${requestedTab}'.`, "ERR_INVALID_ARGS");
      }
      openSettings(requestedTab || "general");
      return { opened: true, tab: requestedTab || "general" };
    }

    case "open_panel": {
      const panel = asSafeString(args.panel, 64);
      if (!panel || !VALID_RIGHT_PANELS.has(panel)) {
        throw new RelayToolError(
          `open_panel requires a valid panel (${Array.from(VALID_RIGHT_PANELS).join(", ")}).`,
          "ERR_INVALID_ARGS",
        );
      }
      state.setRightStackTab(panel as typeof state.rightStackTab);
      if (!useAppStore.getState().rightPanelOpen) {
        useAppStore.setState({ rightPanelOpen: true });
      }
      return { opened: true, panel };
    }

    case "open_feedback": {
      const summary = asSafeString(args.summary, 400);
      openFeedbackDiagnosticsModal({ summary: summary || undefined });
      return { opened: true };
    }

    case "open_artifact_editor": {
      const artifactType = asSafeString(args.artifactType ?? args.type, 32);
      if (artifactType !== "spreadsheet" && artifactType !== "presentation") {
        throw new RelayToolError(
          "open_artifact_editor requires artifactType of 'spreadsheet' or 'presentation'.",
          "ERR_INVALID_ARGS",
        );
      }
      openArtifactEditor({
        artifactType,
        sessionId: asSafeString(args.sessionId, 160) || null,
        filePath: asSafeString(args.filePath, 500) || null,
        title: asSafeString(args.title, 200) || undefined,
      });
      return { opened: true, artifactType };
    }

    case "set_composer_draft": {
      if (typeof args.text !== "string") {
        throw new RelayToolError("set_composer_draft requires a string text argument.", "ERR_INVALID_ARGS");
      }
      const nextText = args.append ? `${state.draft}${args.text}` : args.text;
      state.setDraft(nextText);
      return { updated: true, length: nextText.length };
    }

    case "add_thread_reference": {
      const threadId = asSafeString(args.threadId ?? args.conversationId, 160);
      if (!threadId) {
        throw new RelayToolError("add_thread_reference requires threadId.", "ERR_INVALID_ARGS");
      }
      const ownerKey = state.conversationId || state.activeConversationDraftId || "draft:default";
      const conv = state.conversations.find((c) => c.id === threadId);
      const added = addThreadReference(
        ownerKey,
        {
          threadId,
          hostId: asSafeString(args.hostId, 80) || "local",
          title: asSafeString(args.title, 200) || conv?.title || threadId,
          workspaceRoot: conv?.workspaceRoot || undefined,
          source: "picker",
        },
        state.conversationId,
      );
      return { added, threadId };
    }

    default:
      throw new RelayToolError(
        `Unsupported renderer app tool '${tool}'. Supported tools: ${SUPPORTED_RELAY_TOOLS.join(", ")}`,
        "ERR_UNSUPPORTED_TOOL",
      );
  }
}

export async function dispatchAppToolRelayRequest(
  request: AppToolsRequest,
  respondFn?: (payload: {
    requestId: string;
    ok: boolean;
    result?: unknown;
    error?: AppToolsRelayError;
  }) => Promise<boolean> | boolean,
): Promise<boolean> {
  const respond = respondFn ?? ((payload) => desktop()?.appTools?.respond?.(payload) ?? Promise.resolve(false));
  const requestId = typeof request?.requestId === "string" ? request.requestId.trim() : "";
  if (!requestId) {
    return false;
  }
  if (
    inFlightRequests.has(requestId)
    || syncDispatchDepth >= MAX_SYNC_REENTRANCY
    || inFlightRequests.size >= MAX_CONCURRENT_RELAYS
  ) {
    await respond({
      requestId,
      ok: false,
      error: {
        code: "ERR_REENTRANT_RELAY",
        message: "Rejected re-entrant, duplicate, or overloaded app-tools relay request.",
      },
    });
    return false;
  }

  inFlightRequests.add(requestId);
  syncDispatchDepth += 1;
  let executionPromise: Promise<unknown>;
  try {
    executionPromise = executeAppToolRequest(request);
  } finally {
    syncDispatchDepth = Math.max(0, syncDispatchDepth - 1);
  }

  try {
    const result = await executionPromise;
    await respond({ requestId, ok: true, result });
    return true;
  } catch (err) {
    const code = err instanceof RelayToolError ? err.code : "ERR_RELAY_EXECUTION";
    const message = err instanceof Error ? err.message : String(err);
    await respond({
      requestId,
      ok: false,
      error: { code, message },
    });
    return false;
  } finally {
    inFlightRequests.delete(requestId);
  }
}

export function attachAppToolsRelay(): () => void {
  const api = desktop()?.appTools;
  if (!api || typeof api.onRequest !== "function") {
    return () => {};
  }
  const unsubscribe = api.onRequest((request) => {
    void dispatchAppToolRelayRequest(request, (payload) => api.respond(payload));
  });
  return () => {
    if (typeof unsubscribe === "function") unsubscribe();
  };
}
