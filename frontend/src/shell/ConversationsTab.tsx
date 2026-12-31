import { useI18n } from "../i18n";
import { cloneElement, lazy, memo, Suspense, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  Folder,
  FolderOpen,
  Globe,
  Laptop,
  LoaderCircle,
  MoreHorizontal,
  RefreshCw,
  Settings,
  SquarePen,
  Volume2,
  VolumeX,
} from "../lib/icons";
import { desktop, type RemoteDesktopConnection } from "../desktop/runtime";
import { dictationController } from "../composer/dictation-controller";
import { startExtendedConversationDraft } from "../stores/conversation-drafts";
import { getGlobalBrowserMediaActivities, subscribeGlobalBrowserMediaActivities, type BrowserMediaActivityEntry } from "../stores/browser-workbench";

const SidebarRemoteHostEditorModal = lazy(() =>
  import("./SidebarSecondaryOverlays").then((m) => ({ default: m.SidebarRemoteHostEditorModal })),
);
import { useAppStore } from "../stores";
import type { AgentProgressEntry, AppStore, ChatMessage, ConversationMeta } from "../stores/types";
import type { ClientCommand, CommandResultEvent } from "../protocol/events";
import { showConfirm, showPrompt } from "../overlays/DialogService";
import { showSidebarRenameDialog } from "./SidebarRenameDialog";
import { copyText } from "../lib/clipboard";
import * as wsOutbox from "../protocol/ws-outbox";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { runtimePendingUserActionLabels } from "../lib/runtime-session";
import { SessionRow, type SessionRowWaitingKind } from "./SessionRow";
import type { SelectedChatMenu } from "./ConversationMenu";
import { useProcessDisclosure } from "../agent-loop/components/useProcessDisclosure";
import { useThreadPullRequestStatuses } from "./ThreadPullRequestBadge";
import { PinnedConversationList } from "./PinnedConversationList";
import { PinnedContentTabs, usePinnedContentTabs } from "./PinnedContentTabs";
import { SidebarSortableList, type SidebarDragBinding } from "./SidebarSortableList";
import { SidebarThreadDragPreview } from "./SidebarDragOverlay";
import { SidebarThreadSelection, useSidebarThreadSelection } from "./sidebar-thread-drag";
import { SourceNavigationAddProject } from "../components/SourceNavigationButton";
import { SidebarNewChatIcon } from "./SidebarNewChatIcon";
import { SidebarProjectHoverCard } from "./SidebarSecondaryOverlays";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { SidebarSortMenu, type SidebarOrganizeMode, type SidebarSortContext, type SidebarSortMode } from "./SidebarSortMenu";
import { orderSidebarItems } from "./sidebar-order";
import {
  sessionListWrapStyle,
} from "./sidebar-styles";
import { isConversationRunning } from "./session-status";
import { readableToolLabel } from "../chat/tool-display-name";
import { pushToast } from "../overlays/ToastContainer";
import { safeJsonParse } from "../lib/safe-parse";
import { ProjectContextMenu } from "../workspace/ProjectContextMenu";
import { projectSectionPlacement, restoreProjectPlacement } from "../lib/project-pin";
import { projectExecutionRoot, projectOwnsConversation, projectOwnsWorkspace, projectWorkspaceRoots, selectedWorkspaceProject } from "../lib/project-registry";
import { ProjectMarkerIcon } from "../components/ProjectMarker";
import { fromMarkdown, markdownNodeText } from "../lib/markdown";
import { setConversationArchived } from "../chat/archive-conversation";
import { useArchivedPreviewStore } from "../chat/archived-preview-store";
import { SidebarArchivedChats } from "./SidebarArchivedChats";
import { useDotUnreadConversationIds } from "../chat/completion-notifications";
import { dispatchQueuedMessageHistory, recordAppUndo } from "../composer/queued-message-undo";
import { executePinWithUndo } from "../lib/thread-undo";
import { archiveSchedules, archiveScope, archiveThreadWithConfirmation, watchArchiveSchedules } from "../lib/archive-confirmation";
import { archiveChatGroup } from "../lib/archive-chat-group";
import { ActivityViewOptions, readActivityViewOptions, writeActivityViewOptions, type ActivityViewOptionsState } from "./ActivityViewOptions";
import { getWebSocket } from "../hooks/useWebSocket";
import { useSidebarSections, type SidebarSection } from "../protocol/thread-metadata";
import { sidebarSectionAttributes, SidebarSectionFrame, SidebarSectionToggle, SidebarSections } from "./SidebarSections";
import { SidebarMarqueeText } from "./SidebarMarqueeText";
import { handoffConversationWorktree } from "../lib/handoff-worktree";
import { fetchConversationDirectory, publishDirectoryPage } from "../protocol/conversation-directory";
import { canUpdateThreadReadState, formatThreadReadStateError, setThreadReadState } from "../chat/thread-read-state";
import { toConversationMeta } from "../chat/session-events";
import { currentSettingsHost } from "../protocol/settings-host";
import { deleteDialogOptions, isSidebarDeletePending, selectedChatDeletion } from "./sidebar-thread-deletion";

// The menu invocation owns its reply even after the reader changes chats.
const runMenuCommand = async (command: ClientCommand): Promise<CommandResultEvent | undefined> => {
  try {
    const result = await wsOutbox.sendClientCommandAwaitResult(command, command.type, {
      silent: true, timeoutMs: command.type.startsWith("conversation.worktree.") ? wsOutbox.LONG_COMMAND_RESULT_TIMEOUT_MS : undefined,
    });
    if (!wsOutbox.commandResultSucceeded(result)) {
      pushToast(result.message, "error", 6000);
      return;
    }
    return result;
  } catch (error) {
    pushToast(error instanceof Error ? error.message : String(error), "error", 6000);
  }
};

// Pe47.e4, L23R.P and cBUX.Q use pN9j.o. Each group starts only after the
// previous one succeeds. Only the original action absorbs per-row failures.
const ARCHIVE_BATCH_SIZE = 8;
async function runArchiveBatches(ids: readonly string[], execute: (id: string) => Promise<void>) {
  for (let offset = 0; offset < ids.length; offset += ARCHIVE_BATCH_SIZE) {
    await Promise.all(ids.slice(offset, offset + ARCHIVE_BATCH_SIZE).map(execute));
  }
}

type SelectedChats = {
  ids: string[];
  isCurrent: () => boolean;
  ownsThread: (id: string, live: ConversationMeta | undefined) => boolean;
};

function captureSelectedChats(ids: string[]) {
  const { conversations, conversationId, workingDirectory } = useAppStore.getState();
  const scope = archiveScope();
  const members = new Set(ids);
  const byId = new Map(conversations.filter(chat => members.has(chat.id)).map(chat => [chat.id, chat]));
  const threads = ids.flatMap(id => byId.get(id) ?? []);
  if (threads.length !== ids.length || !conversationId || !ids.includes(conversationId)) return;
  const ownsThread = (id: string, live: ConversationMeta | undefined) => {
    const initial = byId.get(id);
    return !!initial && !!live && !live.ephemeral && live.conversationType !== "side_chat" && !live.attachedToThreadId
      && initial.workspaceRoot === live.workspaceRoot && initial.projectId === live.projectId
      && initial.worktreePath === live.worktreePath && initial.executionCwd === live.executionCwd
      && initial.environment === live.environment;
  };
  let latest = conversations;
  let valid = threads.every(thread => ownsThread(thread.id, thread) && !thread.archived);
  const ownsContext = () => {
    const state = useAppStore.getState();
    return scope === archiveScope() && state.conversationId === conversationId && !state.pendingConversationSwitchId
      && !state.pendingConversationCreateId && state.workingDirectory === workingDirectory;
  };
  const isCurrent = () => {
    const state = useAppStore.getState();
    if (!ownsContext()) valid = false;
    if (valid && latest !== state.conversations) {
      latest = state.conversations;
      const current = latest.filter(chat => members.has(chat.id));
      valid = current.length === ids.length && current.every(thread => ownsThread(thread.id, thread) && !thread.archived);
    }
    return valid;
  };
  if (isCurrent()) return { threads, ids, isCurrent, ownsThread, ownsContext };
}

const REMOTE_HOST_APPEARANCE_KEY = "minicode:remote-host-appearance:v1";
const REMOTE_HOST_COLOR_SWATCHES = [
  "var(--accent-primary)",
  "var(--state-success)",
  "var(--state-warning)",
  "var(--state-danger)",
  "var(--app-color-accent-purple)",
  "var(--agent-identity-rose)",
  "var(--agent-identity-teal)",
  "var(--text-muted)",
] as const;
const ARCHIVE_SUGGESTION_WINDOW_MS = 120_000;
const ARCHIVE_SUGGESTION_THRESHOLD = 3;
const SHOW_PROJECT_CHATS_STORAGE_KEY = "minicode.sidebar.showProjectChatsInRecents";

function readShowProjectChatsInRecents(): boolean {
  try { return localStorage.getItem(SHOW_PROJECT_CHATS_STORAGE_KEY) !== "false"; }
  catch { return true; }
}

// 509236 O9OD.j / C / P: local Recents display preferences.
const SHOW_SCHEDULED_RUNS_STORAGE_KEY = "sidebar-show-scheduled-runs";
const RECENTS_VISIBLE_SECTIONS_STORAGE_KEY = "sidebar-visible-recents-sections";
interface RecentsVisibleSections {
  pinned: boolean;
  projects: boolean;
  hiddenSections: string[];
}
function readShowScheduledRuns(): boolean {
  try { return localStorage.getItem(SHOW_SCHEDULED_RUNS_STORAGE_KEY) !== "false"; }
  catch { return true; }
}
function readRecentsVisibleSections(): RecentsVisibleSections {
  try {
    const parsed = safeJsonParse<unknown>(localStorage.getItem(RECENTS_VISIBLE_SECTIONS_STORAGE_KEY) || "", {});
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const raw = parsed as { pinned?: unknown; projects?: unknown; hiddenSections?: unknown };
      return {
        pinned: raw.pinned !== false,
        projects: raw.projects !== false,
        hiddenSections: Array.isArray(raw.hiddenSections)
          ? raw.hiddenSections.filter((id): id is string => typeof id === "string")
          : [],
      };
    }
  } catch { /* Keep defaults when storage is unavailable. */ }
  return { pinned: true, projects: true, hiddenSections: [] };
}

interface RemoteHostAppearance {
  label?: string;
  color?: string;
}

function readRemoteHostAppearances(): Record<string, RemoteHostAppearance> {
  try {
    const raw = localStorage.getItem(REMOTE_HOST_APPEARANCE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed as Record<string, RemoteHostAppearance> : {};
  } catch {
    return {};
  }
}

function writeRemoteHostAppearances(next: Record<string, RemoteHostAppearance>) {
  try {
    localStorage.setItem(REMOTE_HOST_APPEARANCE_KEY, JSON.stringify(next));
  } catch { /* ignore */ }
}

function resolveConversationHostKey(conversation: ConversationMeta): { hostKey: string; defaultLabel: string; isRemote: boolean } {
  const env = String(conversation.environment || "").trim();
  const root = String(conversation.executionCwd || conversation.workspaceRoot || "").trim();
  if (env && env !== "local" && env !== "worktree") {
    return { hostKey: `remote:${env}`, defaultLabel: env, isRemote: true };
  }
  const sshMatch = root.match(/^(?:ssh:\/\/|remote:\/\/)([^/]+)/i);
  if (sshMatch?.[1]) {
    return { hostKey: `remote:${sshMatch[1]}`, defaultLabel: sshMatch[1], isRemote: true };
  }
  return { hostKey: "local", defaultLabel: "Local", isRemote: false };
}

const PROJECT_HOVER_OPEN_DELAY_MS = 350;
const PROJECT_HOVER_CLOSE_DELAY_MS = 150;
const PROJECT_HOVER_CARD_WIDTH = 320;
const PROJECT_HOVER_CARD_MARGIN = 8;
const CONVERSATION_UI_STATE_KEY = "minicode.sidebar.conversations.state";
const CONVERSATION_UI_PERSIST_DELAY_MS = 140;

const activitySummaryText = (summary?: string): string => {
  if (!summary) return "";
  // build_conversation_summary publishes role-delimited segments. Prefer the
  // latest real assistant segment; other summaries retain their own content.
  const segments = summary.split(/(?:^|\s+\|\s+)(?=(?:User|Assistant):\s)/);
  const assistant = [...segments].reverse().find((segment) => segment.startsWith("Assistant:"));
  const content = assistant ? assistant.slice("Assistant:".length) : summary.replace(/^User:\s*/, "");
  return markdownNodeText(fromMarkdown(content)).replace(/\s+/g, " ").trim();
};

const ActivitySummary = memo(({ summary }: { summary?: string }) => {
  const text = activitySummaryText(summary);
  return text ? <p className="mc-sidebar-activity-summary">{text}</p> : null;
});
ActivitySummary.displayName = "ActivitySummary";

type ConversationUiState = {
  collapsedGroups: Set<string>;
  scrollTop: number;
};

const readConversationUiState = () => {
  try {
    const parsed = safeJsonParse<unknown>(localStorage.getItem(CONVERSATION_UI_STATE_KEY) || "{}", {});
    const value = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as { collapsedGroups?: unknown; scrollTop?: unknown }
      : {};
    return {
      collapsedGroups: new Set<string>(Array.isArray(value.collapsedGroups) ? value.collapsedGroups : []),
      scrollTop: typeof value.scrollTop === "number" ? value.scrollTop : 0,
    };
  } catch {
    return { collapsedGroups: new Set<string>(), scrollTop: 0 };
  }
};

const WAITING_EXPIRY_WINDOW_MS = 300_000;

const conversationHasTerminalError = (
  messages: readonly ChatMessage[] | undefined,
  progress: readonly AgentProgressEntry[] | undefined,
): boolean => {
  if (messages && messages.length > 0) {
    const last = messages[messages.length - 1];
    if (last.terminalStatus === "failed" || last.deliveryStatus === "failed" || Boolean(last.failureMessage)) {
      return true;
    }
  }
  if (progress && progress.length > 0) {
    const lastProgress = progress[progress.length - 1];
    if (lastProgress.status === "failed") return true;
  }
  return false;
};

const failedConversationKeySelector = (s: AppStore): string => {
  const ids: string[] = [];
  for (const conv of s.conversations) {
    if (conv.ephemeral || conv.archived) continue;
    const explicitError = (conv.sessionStatus as string | undefined) === "error";
    const msgs = conv.id === s.conversationId ? s.messages : s.conversationMessages[conv.id];
    const prog = conv.id === s.conversationId ? s.agentProgress : s.conversationAgentStates[conv.id]?.agentProgress;
    if (explicitError || conversationHasTerminalError(msgs, prog)) {
      ids.push(conv.id);
    }
  }
  return ids.join("\n");
};

const computeWaitingExpiryProgress = (expiresAt: number | undefined, nowMs: number): number | null => {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  const expiresMs = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
  const remaining = expiresMs - nowMs;
  if (remaining <= 0) return 0;
  return Math.max(0.05, Math.min(1, remaining / WAITING_EXPIRY_WINDOW_MS));
};

export type EnrichedConversation = ConversationMeta & {
  sessionStatus: "running" | "waiting" | "idle";
  rowSessionStatus: "running" | "waiting" | "idle" | "error";
  waitingLabel: string | null;
  waitingKind: SessionRowWaitingKind | null;
  waitingProgress: number | null;
  hasError: boolean;
};

// GX41.O orders the initial priority snapshot before the activity view holds it.
function attentionRank(conversation: EnrichedConversation) {
  if (conversation.sessionStatus === "waiting" || conversation.rowSessionStatus === "error") return 0;
  if (conversation.hasUnreadTurn) return 1;
  return conversation.sessionStatus === "running" ? 2 : 3;
}

const ACTIVITY_PAGE_SIZE = 10;

async function appendDirectoryPage(cursor: string, limit: number, projectKey?: string, signal?: AbortSignal) {
  const sessionId = getWebSocket()?.sessionId;
  if (!sessionId) return false;
  try {
    const page = await fetchConversationDirectory({ cursor, limit,
      sidebar_scope: projectKey === undefined ? "recent" : "project", sidebar_project: projectKey }, sessionId, signal);
    const current = useAppStore.getState().conversationDirectory;
    const pending = projectKey === undefined ? current?.nextCursor : current?.projectCursors[projectKey];
    if (signal?.aborted || page.next_cursor === cursor || pending !== cursor) return false;
    return publishDirectoryPage(page, sessionId, { projectKey });
  } catch (error) {
    if (!signal?.aborted) pushToast(error instanceof Error ? error.message : String(error), "error");
    return false;
  }
}

/** eIBB.D observes a one-pixel tail once per visible page. Keep ownership of
 * the in-flight directory read here so leaving the view aborts the request. */
function ActivityListEnd({ onLoad }: { onLoad: (signal: AbortSignal) => Promise<boolean> }) {
  const { t } = useI18n();
  const target = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = target.current;
    if (!element || failed) return;
    setLoading(false);
    const controller = new AbortController();
    let requested = false;
    const load = async () => {
      if (requested || controller.signal.aborted) return;
      requested = true;
      setLoading(true);
      const success = await onLoad(controller.signal);
      if (!controller.signal.aborted) {
        setLoading(false);
        setFailed(!success);
      }
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer?.disconnect();
        void load();
      }
    });
    if (observer) observer.observe(element);
    else void load();
    return () => { controller.abort(); observer?.disconnect(); };
  }, [failed, onLoad]);
  if (failed) return <button type="button" className="mc-sidebar-more-recents" onClick={() => setFailed(false)}>{t("重试")}</button>;
  return <div ref={target} className="mc-sidebar-activity-next" role="status" aria-busy={loading}>
    {loading && <LoaderCircle size={12} className="session-status-spinner" aria-hidden="true" />}
  </div>;
}

export interface WorkspaceConversationGroup {
  path: string;
  baseLabel: string;
  label: string;
  items: EnrichedConversation[];
}

export interface TreeConversation extends EnrichedConversation {
  treeDepth: number;
}

/** Stable parent-first ordering used by both workspace and ordinary session lists. */
export const orderConversationTree = (items: EnrichedConversation[]): TreeConversation[] => {
  const byId = new Map(items.map((item) => [item.id, item]));
  const children = new Map<string, EnrichedConversation[]>();
  for (const item of items) {
    const parent = item.parentConversationId;
    if (!parent || !byId.has(parent)) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(item);
    children.set(parent, siblings);
  }
  const ordered: TreeConversation[] = [];
  const visited = new Set<string>();
  const visit = (item: EnrichedConversation, depth: number) => {
    if (visited.has(item.id)) return;
    visited.add(item.id);
    ordered.push({ ...item, treeDepth: depth });
    for (const child of children.get(item.id) ?? []) visit(child, Math.min(depth + 1, 6));
  };
  for (const item of items) {
    if (!item.parentConversationId || !byId.has(item.parentConversationId)) visit(item, 0);
  }
  // Cyclic or otherwise malformed metadata must remain visible, never vanish.
  for (const item of items) visit(item, 0);
  return ordered;
};

const conversationWorkspacePath = (conversation: Pick<ConversationMeta, "workspaceRoot" | "worktreePath" | "projectId">): string => {
  if (conversation.projectId !== undefined && conversation.projectId !== null) return conversation.projectId;
  const worktree = conversation.worktreePath?.trim();
  if (worktree) return worktree;
  return conversation.workspaceRoot?.trim() || "";
};

export const isWorkspaceConversation = (conversation: Pick<ConversationMeta, "workspaceRoot" | "worktreePath" | "projectId">): boolean =>
  Boolean(conversationWorkspacePath(conversation));

const workspaceGroupIdentity = (path: string | null | undefined): string => {
  const canonical = canonicalWorkspacePath(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!canonical) return "__computer__";
  const windowsStyle = /^[A-Za-z]:\//.test(canonical) || canonical.startsWith("//");
  return windowsStyle ? canonical.toLowerCase() : canonical;
};

const workspacePathParts = (path: string | null | undefined): string[] => {
  const canonical = canonicalWorkspacePath(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return canonical.split("/").filter(Boolean);
};

export function groupByWorkspace(conversations: (ConversationMeta & { sessionStatus: string })[], openedPaths: string[] = [], names = new Map<string, string>()): Map<string, WorkspaceConversationGroup> {
  const groups = new Map<string, WorkspaceConversationGroup>();
  const addWorkspace = (basePath: string) => {
    const key = workspaceGroupIdentity(basePath);
    if (!groups.has(key)) {
      const label = names.get(key) || workspaceDisplayName(canonicalWorkspacePath(basePath), "Computer");
      groups.set(key, { path: basePath, baseLabel: label, label, items: [] });
    }
    return groups.get(key)!;
  };
  for (const path of openedPaths) addWorkspace(path);
  for (const c of conversations) {
    addWorkspace(conversationWorkspacePath(c)).items.push(c as EnrichedConversation);
  }

  const groupsByLabel = new Map<string, Array<[string, WorkspaceConversationGroup]>>();
  for (const entry of groups) {
    const sameLabel = groupsByLabel.get(entry[1].baseLabel);
    if (sameLabel) sameLabel.push(entry);
    else groupsByLabel.set(entry[1].baseLabel, [entry]);
  }
  for (const duplicates of groupsByLabel.values()) {
    if (duplicates.length < 2) continue;
    const candidates = duplicates.map(([key, group]) => ({ key, group, parents: workspacePathParts(group.path).slice(0, -1) }));
    const unresolved = new Set(candidates.map(({ key, group }) => {
      group.label = `${group.baseLabel} — ${key}`;
      return key;
    }));
    const maxDepth = Math.max(...candidates.map(candidate => candidate.parents.length));
    // Resolve shortest unique parent suffixes together instead of comparing
    // and reparsing every pair of same-named projects on each sidebar update.
    for (let depth = 1; depth <= maxDepth && unresolved.size; depth += 1) {
      const qualifiers = candidates.map(candidate => candidate.parents.slice(-depth).join("/"));
      const counts = new Map<string, number>();
      for (const qualifier of qualifiers) counts.set(qualifier, (counts.get(qualifier) ?? 0) + 1);
      candidates.forEach(({ key, group, parents }, index) => {
        if (unresolved.has(key) && depth <= parents.length && counts.get(qualifiers[index]) === 1) {
          group.label = `${group.baseLabel} — ${qualifiers[index]}`;
          unresolved.delete(key);
        }
      });
    }
  }
  return groups;
}

export const ConversationsTab = memo(function ConversationsTab({
  conversationId,
  onNavigate,
  onSetConfirmDialog,
  showRecent = true,
  activityView = false,
  onAttentionChange,
  projectActionsHost,
  onProjectNavigationChange,
}: {
  conversationId: string;
  onNavigate?: () => void;
  onSetConfirmDialog: (dialog: { title: string; message: string; confirmLabel: string; danger?: boolean; onConfirm: () => void }) => void;
  showRecent?: boolean;
  activityView?: boolean;
  onAttentionChange?: (needsAttention: boolean) => void;
  projectActionsHost?: HTMLElement | null;
  onProjectNavigationChange?: (visible: boolean) => void;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const [remoteConnections, setRemoteConnections] = useState<RemoteDesktopConnection[]>([]);
  const dictationRowBadgeKey = useSyncExternalStore(
    dictationController.subscribe,
    () => {
      const snap = dictationController.getSnapshot();
      if (!snap.activeConversationId || snap.phase === "idle") return "";
      const status = snap.phase === "recording" || snap.phase === "checking"
        ? "recording"
        : snap.phase === "transcribing"
          ? "transcribing"
          : "error";
      return `${snap.activeConversationId}:${status}`;
    },
  );
  useEffect(() => {
    const api = desktop()?.connections;
    if (!api) return;
    let active = true;
    void api.list().then((items) => {
      if (active && Array.isArray(items)) setRemoteConnections(items);
    }).catch(() => {});
    const unsubscribe = api.onChanged?.((items) => {
      if (active && Array.isArray(items)) setRemoteConnections(items);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);
  const inventory = useAppStore((s) => s.conversations);
  const conversations = useMemo(() => inventory.filter(item => !item.ephemeral && item.conversationType !== "side_chat"), [inventory]);
  const directory = useAppStore(s => s.conversationDirectory);
  const [loadingDirectory, setLoadingDirectory] = useState<string | null>(null);
  const pinnedConversationIds = useAppStore((s) => s.pinnedConversationIds);
  const hasPinnedContentTabs = usePinnedContentTabs().length > 0;
  const pinnedConversationSortMode = useAppStore((s) => s.pinnedConversationSortMode);
  const pinnedMenu = useRef<SidebarSortContext>(null);
  // SQLite preview rows have no sort preference until the first inventory arrives.
  const awaitingInventory = useAppStore(s => !s.conversationInventoryInstanceId && s.conversationInventoryRevision === 0);
  const sidebarOrder = useAppStore((s) => s.sidebarOrder);
  const [pendingSortMode, setPendingSortMode] = useState<{ scope: "projects" | "chats"; mode: SidebarSortMode } | null>(null);
  const [pendingSectionSort, setPendingSectionSort] = useState<{ sectionId: string; mode: SidebarSortMode } | null>(null);
  // 509236 flat-project-sidebar-preferences-v1 keeps chatSortMode and
  // projectSortMode independently; older snapshots only carry sort_mode.
  const legacySidebarSortMode: SidebarSortMode = sidebarOrder?.sort_mode ?? "updated_at";
  const chatSortMode: SidebarSortMode = pendingSortMode?.scope === "chats" ? pendingSortMode.mode
    : sidebarOrder?.chat_sort_mode ?? legacySidebarSortMode;
  const projectSortMode: SidebarSortMode = pendingSortMode?.scope === "projects" ? pendingSortMode.mode
    : sidebarOrder?.project_sort_mode ?? legacySidebarSortMode;
  const sectionSortModeFor = useCallback((sectionId: string): SidebarSortMode => (
    pendingSectionSort?.sectionId === sectionId ? pendingSectionSort.mode
      : sidebarOrder?.section_sort_modes?.[sectionId] ?? "manual"
  ), [pendingSectionSort, sidebarOrder?.section_sort_modes]);
  const [organizeMode, setOrganizeMode] = useState<SidebarOrganizeMode>(() => {
    try {
      const saved = localStorage.getItem("minicode.sidebar.organizeMode");
      if (saved === "list" || saved === "connection" || saved === "project") return saved;
      return "project";
    } catch {
      return "project";
    }
  });
  useLayoutEffect(() => {
    onProjectNavigationChange?.(organizeMode !== "project");
  }, [organizeMode, onProjectNavigationChange]);
  const [showArchivedChats, setShowArchivedChats] = useState(false);
  const archivedPreviewId = useArchivedPreviewStore(state => state.conversation?.id);
  const [showProjectChats, setShowProjectChats] = useState(readShowProjectChatsInRecents);
  const toggleProjectChats = () => {
    const next = !showProjectChats;
    setShowProjectChats(next);
    try { localStorage.setItem(SHOW_PROJECT_CHATS_STORAGE_KEY, String(next)); }
    catch { /* Keep the in-memory preference if storage is unavailable. */ }
  };
  const [showScheduledRuns, setShowScheduledRuns] = useState(readShowScheduledRuns);
  const toggleScheduledRuns = () => {
    const next = !showScheduledRuns;
    setShowScheduledRuns(next);
    try { localStorage.setItem(SHOW_SCHEDULED_RUNS_STORAGE_KEY, String(next)); }
    catch { /* Keep the in-memory preference if storage is unavailable. */ }
  };
  const [recentsVisibleSections, setRecentsVisibleSections] = useState(readRecentsVisibleSections);
  const persistRecentsVisibleSections = (next: RecentsVisibleSections) => {
    setRecentsVisibleSections(next);
    try { localStorage.setItem(RECENTS_VISIBLE_SECTIONS_STORAGE_KEY, JSON.stringify(next)); }
    catch { /* Keep the in-memory preference if storage is unavailable. */ }
  };
  const toggleRecentsSection = (key: "pinned" | "projects") => {
    persistRecentsVisibleSections({ ...recentsVisibleSections, [key]: !recentsVisibleSections[key] });
  };
  const toggleCustomSectionVisible = (sectionId: string) => {
    const hidden = new Set(recentsVisibleSections.hiddenSections);
    if (hidden.has(sectionId)) hidden.delete(sectionId);
    else hidden.add(sectionId);
    persistRecentsVisibleSections({ ...recentsVisibleSections, hiddenSections: [...hidden] });
  };
  const [remoteHostAppearances, setRemoteHostAppearances] = useState<Record<string, RemoteHostAppearance>>(readRemoteHostAppearances);
  const [editingRemoteHost, setEditingRemoteHost] = useState<{ hostKey: string; label: string; color: string } | null>(null);
  const [browserMediaEntries, setBrowserMediaEntries] = useState<BrowserMediaActivityEntry[]>(getGlobalBrowserMediaActivities);
  const [browserMediaOpen, setBrowserMediaOpen] = useState(false);
  useEffect(() => subscribeGlobalBrowserMediaActivities(() => {
    setBrowserMediaEntries(getGlobalBrowserMediaActivities());
  }), []);
  const archiveStreakRef = useRef<{ groupKey: string; groupLabel: string; timestamps: number[] }>({ groupKey: "", groupLabel: "", timestamps: [] });
  const projectOptionsTrigger = useRef<HTMLButtonElement>(null);
  const restoreOptionsFocus = useRef(false);
  useLayoutEffect(() => {
    if (restoreOptionsFocus.current && document.activeElement === document.body) {
      projectOptionsTrigger.current?.focus({ preventScroll: true });
    }
    restoreOptionsFocus.current = false;
  }, [organizeMode]);
  const selectOrganizeMode = useCallback((mode: SidebarOrganizeMode) => {
    // Keyboard selection focuses the old trigger just before its row unmounts.
    restoreOptionsFocus.current = Boolean(document.activeElement?.matches(".mc-sidebar-sort-trigger"));
    setOrganizeMode(mode);
    try {
      localStorage.setItem("minicode.sidebar.organizeMode", mode);
    } catch { /* Storage can be unavailable in hardened renderer contexts. */ }
  }, []);
  const recentWorkspaces = useAppStore((s) => s.recentWorkspaces);
  const recentWorkspacesStatus = useAppStore((s) => s.recentWorkspacesStatus);
  const recentWorkspacesError = useAppStore((s) => s.recentWorkspacesError);
  const connectionPhase = useAppStore((s) => s.connectionPhase);
  const connectionError = useAppStore((s) => s.connectionError);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const isConnected = useAppStore((s) => s.isConnected);
  const isStreaming = useAppStore((s) => s.isStreaming);
  const conversationStreaming = useAppStore((s) => s.conversationStreaming);
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const requestConversationSwitch = useAppStore((s) => s.requestConversationSwitch);
  const pendingApproval = useAppStore((s) => s.pendingApproval);
  const approvalQueue = useAppStore((s) => s.approvalQueue);
  const pendingDiffReview = useAppStore((s) => s.pendingDiffReview);
  const diffReviewQueue = useAppStore((s) => s.diffReviewQueue);
  const pendingAskUser = useAppStore((s) => s.pendingAskUser);
  const askUserQueue = useAppStore((s) => s.askUserQueue);
  const runtimeWaitingLabels = useAppStore(useShallow((s) => runtimePendingUserActionLabels(s.runtimeSession)));
  const failedConversationKey = useAppStore(failedConversationKeySelector);
  const failedConversationIds = useMemo(
    () => new Set(failedConversationKey ? failedConversationKey.split("\n") : []),
    [failedConversationKey],
  );
  const startConversationDraft = useAppStore((s) => s.startConversationDraft);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renamingRow, setRenamingRow] = useState<string | null>(null);
  const [recentLimit, setRecentLimit] = useState(20);
  const [activityLimit, setActivityLimit] = useState(ACTIVITY_PAGE_SIZE);
  useEffect(() => { if (!activityView) setActivityLimit(ACTIVITY_PAGE_SIZE); }, [activityView]);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  const [renameValue, setRenameValue] = useState("");
  const initialUiState = useMemo(readConversationUiState, []);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(initialUiState.collapsedGroups);
  const projectsCollapsed = collapsedGroups.has("builtin:projects");
  const recentsCollapsed = collapsedGroups.has("builtin:recents");
  const pinnedCollapsed = collapsedGroups.has("builtin:pinned");
  const listRef = useRef<HTMLDivElement | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [selectedRow, setSelectedRow] = useState<{ conversationId: string; rowId: string } | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<{ path: string; x: number; y: number; anchor?: HTMLElement; contextAnchor?: HTMLElement; method?: "keyboard" | "pointer"; focusLast?: boolean } | null>(null);
  const [projectHoverCard, setProjectHoverCard] = useState<{ projectKey: string; left: number; top: number } | null>(null);
  const [projectCardRenaming, setProjectCardRenaming] = useState(false);
  const [projectCardRenameValue, setProjectCardRenameValue] = useState("");
  const projectHoverCardRef = useRef<HTMLDivElement | null>(null);
  const projectHoverAnchorRef = useRef<HTMLElement | null>(null);
  const projectHoverOpenTimerRef = useRef<number | null>(null);
  const projectHoverCloseTimerRef = useRef<number | null>(null);
  const projectHoverPointerInsideRef = useRef(false);
  const projectCardRenamingRef = useRef(false);
  projectCardRenamingRef.current = projectCardRenaming;
  const { sections: rawSections, mutate: mutateSections } = useSidebarSections();
  const sections = useMemo<SidebarSection[]>(
    () => (Array.isArray(rawSections) ? rawSections : [])
      .filter((section): section is SidebarSection => Boolean(section && typeof section === "object"))
      .map(section => (Array.isArray(section.item_keys) ? section : { ...section, item_keys: [] })),
    [rawSections],
  );
  const dotUnreadConversationIds = useDotUnreadConversationIds();
  const sectionByThread = useMemo(() => new Map(sections.flatMap(section => (Array.isArray(section.item_keys) ? section.item_keys : []).filter(key => key.startsWith("thread:")).map(key => [key.slice(7), section.id] as const))), [sections]);
  const sectionProjectKeys = useMemo(() => new Set(sections.flatMap(section => (Array.isArray(section.item_keys) ? section.item_keys : []).filter(key => key.startsWith("project:")).map(key => workspaceGroupIdentity(key.slice(8))))), [sections]);
  const sectionAction = useCallback(async (path: string, body?: unknown, method?: string) => {
    try { return await mutateSections(path, body, method); }
    catch (error) { pushToast(String(error), "error"); return undefined; }
  }, [mutateSections]);
  const undoActionToast = useCallback((id: string) => ({
    id,
    label: locale === "en-US" ? "Undo" : "撤销",
    onClick: () => { dispatchQueuedMessageHistory("undo"); },
  }), [locale]);
  const currentSections = useRef(sectionByThread);
  useLayoutEffect(() => { currentSections.current = sectionByThread; }, [sectionByThread]);
  const assertSectionOwner = useCallback((sessionId: string) => {
    if (getWebSocket()?.sessionId !== sessionId) throw new Error(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
  }, [tr]);
  // Each move prepends. Undo replays the successful writes backwards, so an
  // anchor already moved by an earlier write is not available at restore time.
  const previousPlacements = useCallback((ids: string[]) => {
    if (!ids.length) return [];
    const { pinnedConversationIds, conversations } = useAppStore.getState();
    const pinned = new Set(conversations.filter(c => c.pinned).map(c => c.id));
    const pinnedKeys = pinnedConversationIds.map(id => `thread:${id}`);
    const moved = new Set<string>();
    return ids.map(id => {
      const sectionId = sectionByThread.get(id) ?? (pinned.has(id) ? "pinned" : null);
      const keys = sectionId === "pinned" ? pinnedKeys : sections.find(section => section.id === sectionId)?.item_keys;
      const key = `thread:${id}`;
      const index = keys?.indexOf(key) ?? -1;
      const next = index < 0 ? undefined : keys?.slice(index + 1).find(item => !moved.has(item));
      moved.add(key);
      return { kind: "thread", id, section_id: sectionId, ...(next ? { before_item_key: next } : sectionId ? { append: true } : {}) };
    });
  }, [sectionByThread, sections]);
  const editSection = useCallback(async ({ section, threadIds = [], projectPath, beforeSectionId, isCurrent }: {
    section?: SidebarSection; threadIds?: string[]; projectPath?: string; beforeSectionId?: string; isCurrent?: () => boolean;
  } = {}) => {
    const rowSessionId = getWebSocket()?.sessionId;
    if (!rowSessionId || (isCurrent && !isCurrent())) return;
    await showSidebarRenameDialog({
      initialValue: section?.name ?? "", trimOnSave: true, requireNonEmpty: Boolean(section),
      messages: {
        title: { id: section ? "sidebarElectron.customSections.editTitle" : "sidebarElectron.customSections.createTitle" },
        subtitle: { id: "sidebarElectron.customSections.dialogSubtitle" },
        placeholder: { id: "sidebarElectron.customSections.namePlaceholder" },
        ariaLabel: { id: "sidebarElectron.customSections.nameAriaLabel" },
        submit: { id: section ? "sidebarElectron.customSections.save" : "sidebarElectron.customSections.create" },
      },
      onSave: async name => {
        if (getWebSocket()?.sessionId !== rowSessionId || (isCurrent && !isCurrent())) return Boolean(section);
        const resolvedName = name || formatMessage({ id: "sidebarElectron.customSections.defaultName" });
        if (section?.name === resolvedName) return true;
        const previous = previousPlacements(threadIds);
        const parent = threadIds.length ? sectionByThread.get(threadIds[0]) : undefined;
        // 509236.gmqe.A places the new section after its source and moves the
        // whole selection in one write. Restore project membership before deletion.
        const project = projectPath ? useAppStore.getState().recentWorkspaces.find(item => item.path === projectPath) : undefined;
        if (projectPath && !project) return false;
        const placement = project && projectSectionPlacement(project.path, sections);
        const previousSectionId = placement?.section.id ?? (parent && threadIds.every(id => sectionByThread.get(id) === parent) ? parent : null);
        const keys = project ? [`project:${project.path}`] : threadIds.map(id => `thread:${id}`);
        // pJ → CjgN.Cq → jFzS.Jn places a new section before the invoking heading.
        const createPath = beforeSectionId ? `/sections?before_section_id=${encodeURIComponent(beforeSectionId)}` : "/sections";
        const body = {
          name: resolvedName,
          ...(!section && keys.length ? { item_keys: keys } : {}),
          ...(!section && previousSectionId ? { after_section_id: previousSectionId } : {}),
        };
        const result = await mutateSections<{ section: SidebarSection }>(section ? `/sections/${section.id}` : createPath,
          body, section ? "PATCH" : "POST");
        if (getWebSocket()?.sessionId !== rowSessionId) return true;
        if (section) {
          const previousName = section.name;
          if (previousName !== resolvedName) {
            recordAppUndo({
              ownerId: `section:rename:${section.id}`,
              expiresAfterMs: 60_000,
              switchToOwnerOnRestore: false,
              undoToast: formatMessage({ id: "appUndo.sidebarSectionUpdated" }),
              redoToast: null,
              undo: async () => { await mutateSections(`/sections/${section.id}`, { name: previousName }, "PATCH"); },
              redo: async () => { await mutateSections(`/sections/${section.id}`, { name: resolvedName }, "PATCH"); },
            });
          }
        } else if (result?.section?.id) {
          let currentSectionId = result.section.id;
          recordAppUndo({
            ownerId: `section:create:${currentSectionId}`,
            expiresAfterMs: 60_000,
            switchToOwnerOnRestore: false,
            undoToast: formatMessage({ id: "appUndo.sidebarSectionCreated" }),
            redoToast: null,
            undo: async () => {
              if (project) {
                assertSectionOwner(rowSessionId);
                const destination = placement ? restoreProjectPlacement(placement)
                  : { section_id: project.pinned === true ? "pinned" : null };
                await mutateSections("/sections/move", { kind: "project", id: project.path, ...destination });
              }
              for (const placement of [...previous].reverse()) {
                assertSectionOwner(rowSessionId);
                await mutateSections("/sections/move", placement);
              }
              assertSectionOwner(rowSessionId);
              await mutateSections(`/sections/${currentSectionId}`, undefined, "DELETE");
            },
            redo: async () => {
              assertSectionOwner(rowSessionId);
              const recreated = await mutateSections<{ section: SidebarSection }>(createPath, body, "POST");
              currentSectionId = recreated.section.id;
            },
          });
        }
        return true;
      },
    });
  }, [assertSectionOwner, formatMessage, mutateSections, previousPlacements, sectionByThread, sections]);
  const removeSection = useCallback(async (id: string) => {
    const sessionId = getWebSocket()?.sessionId;
    if (!sessionId) return;
    const index = sections.findIndex(item => item.id === id);
    const snapshot = index >= 0 ? sections[index] : null;
    const afterSectionId = index > 0 ? sections[index - 1]?.id ?? null : null;
    const removed = await sectionAction(`/sections/${id}`, undefined, "DELETE");
    if (removed === undefined || !snapshot) return;
    // Desktop 40556 pJ → jFzS.HW → JpbF.pA / jVb3.Kb restores the original
    // logical ID, position and ordered itemKeys together. Individual moves prepend.
    const placement = new URLSearchParams({ logical_section_id: snapshot.id });
    if (index === 0 && sections[1]) placement.set("before_section_id", sections[1].id);
    const isEn = locale === "en-US";
    let restoredSectionId: string | null = null;
    recordAppUndo({
      ownerId: `section:delete:${snapshot.id}`,
      expiresAfterMs: 60_000,
      switchToOwnerOnRestore: false,
      undoToast: isEn ? `Restored section "${snapshot.name}"` : `已恢复分组「${snapshot.name}」`,
      redoToast: isEn ? `Removed section "${snapshot.name}"` : `已重新移除分组「${snapshot.name}」`,
      undo: async () => {
        assertSectionOwner(sessionId);
        const created = await mutateSections<{ section: SidebarSection }>(`/sections?${placement}`, {
          name: snapshot.name,
          item_keys: snapshot.item_keys,
          ...(snapshot.appearance ? { appearance: snapshot.appearance } : {}),
          ...(afterSectionId ? { after_section_id: afterSectionId } : {}),
        }, "POST");
        restoredSectionId = created.section.id;
      },
      redo: async () => {
        if (!restoredSectionId) return;
        assertSectionOwner(sessionId);
        await mutateSections(`/sections/${restoredSectionId}`, undefined, "DELETE");
        restoredSectionId = null;
      },
    });
    pushToast(
      isEn ? `Removed section "${snapshot.name}"` : `已移除分组「${snapshot.name}」`,
      "info",
      5000,
      undoActionToast(`section-remove-${snapshot.id}`),
    );
  }, [assertSectionOwner, locale, mutateSections, sectionAction, sections, undoActionToast]);
  const moveChatsToSection = useCallback(async (ids: string[], sectionId: string | null, isCurrent?: (id: string) => boolean) => {
    const sessionId = getWebSocket()?.sessionId;
    if (!sessionId) return;
    const isEn = locale === "en-US";
    // gmqe.R removes in selection order and adds in reverse to preserve visual order.
    const changes = ids.filter(id => (sectionByThread.get(id) ?? null) !== sectionId);
    for (const previous of previousPlacements(sectionId ? changes.reverse() : changes)) {
      const { id } = previous;
      if (getWebSocket()?.sessionId !== sessionId || (isCurrent && !isCurrent(id))) return;
      const move = { kind: "thread", id, section_id: sectionId };
      const result = await sectionAction("/sections/move", move);
      if (result === undefined || getWebSocket()?.sessionId !== sessionId) return;
      recordAppUndo({
        ownerId: `section:move:${id}`,
        expiresAfterMs: 60_000,
        switchToOwnerOnRestore: false,
        undoToast: isEn ? "Restored chat section" : "已恢复聊天分组",
        redoToast: isEn ? "Moved chat back to section" : "已重新移动聊天分组",
        undo: async () => {
          assertSectionOwner(sessionId);
          await mutateSections("/sections/move", previous);
        },
        redo: async () => {
          assertSectionOwner(sessionId);
          await mutateSections("/sections/move", move);
        },
      });
    }
  }, [assertSectionOwner, locale, mutateSections, previousPlacements, sectionAction, sectionByThread]);
  const moveToSection = useCallback((id: string, sectionId: string | null) => {
    void moveChatsToSection([id], sectionId);
  }, [moveChatsToSection]);
  const moveItemAcrossSections = useCallback(async (
    movedKey: string,
    fromSectionId: string,
    toSectionId: string,
    beforeKey: string | null,
  ): Promise<boolean> => {
    const kind = movedKey.startsWith("project:") ? "project" : movedKey.startsWith("thread:") ? "thread" : null;
    if (!kind) return false;
    const rawId = kind === "project" ? movedKey.slice(8) : movedKey.slice(7);
    const sourceSection = sections.find(item => item.id === fromSectionId);
    const prevIdx = sourceSection ? sourceSection.item_keys.indexOf(movedKey) : -1;
    const previousBeforeKey = prevIdx >= 0 ? (sourceSection?.item_keys[prevIdx + 1] ?? null) : null;
    const targetPayload = {
      kind,
      id: rawId,
      section_id: toSectionId,
      ...(beforeKey ? { before_item_key: beforeKey } : {}),
    };
    const result = await sectionAction("/sections/move", targetPayload);
    if (result === undefined) return false;
    const isEn = locale === "en-US";
    recordAppUndo({
      ownerId: `section:dnd:${movedKey}`,
      expiresAfterMs: 60_000,
      switchToOwnerOnRestore: false,
      undoToast: isEn ? "Restored previous section" : "已撤销跨分组移动",
      redoToast: isEn ? "Moved item back across sections" : "已重新跨分组移动",
      undo: async () => {
        await mutateSections("/sections/move", {
          kind,
          id: rawId,
          section_id: fromSectionId,
          ...(previousBeforeKey ? { before_item_key: previousBeforeKey } : {}),
        });
      },
      redo: async () => {
        await mutateSections("/sections/move", targetPayload);
      },
    });
    return true;
  }, [locale, mutateSections, sectionAction, sections]);
  const createSectionForThread = useCallback((threadId: string) => { void editSection({ threadIds: [threadId] }); }, [editSection]);

  const collapsedGroupsRef = useRef(collapsedGroups);
  const pendingUiStateRef = useRef<ConversationUiState>({
    collapsedGroups: initialUiState.collapsedGroups,
    scrollTop: initialUiState.scrollTop,
  });
  const persistUiStateTimerRef = useRef<number | null>(null);
  const pendingUiStateDirtyRef = useRef(false);
  collapsedGroupsRef.current = collapsedGroups;

  const persistPendingConversationUiState = useCallback(() => {
    if (!pendingUiStateDirtyRef.current) return;
    pendingUiStateDirtyRef.current = false;
    const snapshot = pendingUiStateRef.current;
    try {
      localStorage.setItem(CONVERSATION_UI_STATE_KEY, JSON.stringify({
        collapsedGroups: Array.from(snapshot.collapsedGroups),
        scrollTop: snapshot.scrollTop,
      }));
    } catch { /* Storage can be unavailable in hardened renderer contexts. */ }
  }, []);

  const scheduleConversationUiStatePersist = useCallback((
    nextCollapsedGroups: Set<string>,
    scrollTop: number,
  ) => {
    pendingUiStateRef.current = {
      collapsedGroups: nextCollapsedGroups,
      scrollTop,
    };
    pendingUiStateDirtyRef.current = true;
    if (persistUiStateTimerRef.current !== null) {
      window.clearTimeout(persistUiStateTimerRef.current);
    }
    persistUiStateTimerRef.current = window.setTimeout(() => {
      persistUiStateTimerRef.current = null;
      persistPendingConversationUiState();
    }, CONVERSATION_UI_PERSIST_DELAY_MS);
  }, [persistPendingConversationUiState]);

  const handleConversationListScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    scheduleConversationUiStatePersist(collapsedGroupsRef.current, event.currentTarget.scrollTop);
  }, [scheduleConversationUiStatePersist]);

  const waitingInfoByConversation = useMemo(() => {
    const info = new Map<string, { label: string; kind: SessionRowWaitingKind; progress: number | null; hasError: boolean }>();
    const nowMs = Date.now();
    for (const prompt of [pendingApproval, ...approvalQueue]) {
      const id = prompt?.conversationId?.trim();
      if (id && !info.has(id)) {
        info.set(id, {
          label: tr("等待批准 {tool}", { tool: readableToolLabel(prompt?.toolName || "") }),
          kind: "approval",
          progress: computeWaitingExpiryProgress(prompt?.expiresAt, nowMs),
          hasError: prompt?.status === "error" || Boolean(prompt?.error),
        });
      }
    }
    for (const prompt of [pendingAskUser, ...askUserQueue]) {
      const id = prompt?.conversationId?.trim();
      if (id && !info.has(id)) {
        info.set(id, {
          label: tr("等待回复"),
          kind: "input",
          progress: computeWaitingExpiryProgress(prompt?.expiresAt, nowMs),
          hasError: prompt?.status === "error" || Boolean(prompt?.error),
        });
      }
    }
    for (const prompt of [pendingDiffReview, ...diffReviewQueue]) {
      const id = prompt?.conversationId?.trim();
      if (id && !info.has(id)) {
        info.set(id, {
          label: tr("等待审阅"),
          kind: "review",
          progress: computeWaitingExpiryProgress(prompt?.expiresAt, nowMs),
          hasError: prompt?.reviewState?.status === "error" || Boolean(prompt?.reviewState?.error),
        });
      }
    }
    return info;
  }, [pendingAskUser, askUserQueue, pendingDiffReview, diffReviewQueue, pendingApproval, approvalQueue, tr]);

  const enrichedConversations = useMemo(() => {
    return conversations.map((conversation) => {
      const directWaiting = waitingInfoByConversation.get(conversation.id);
      const waitingLabel = directWaiting?.label
        ?? runtimeWaitingLabels.get(conversation.id) ?? runtimeWaitingLabels.get("") ?? null;
      const waitingKind: SessionRowWaitingKind | null = directWaiting?.kind
        ?? (waitingLabel
          ? (/批准|approval|approve|permission/i.test(waitingLabel)
            ? "approval"
            : /审阅|review/i.test(waitingLabel) ? "review" : "input")
          : null);
      const waitingProgress = directWaiting?.progress ?? null;
      const isRunning = isConversationRunning({
        conversationId: conversation.id,
        activeConversationId: conversationId,
        activeIsStreaming: isStreaming,
        conversationStreaming,
      });
      const hasTerminalError = failedConversationIds.has(conversation.id);
      let sessionStatus: EnrichedConversation["sessionStatus"] = "idle";
      if (waitingLabel) {
        sessionStatus = "waiting";
      } else if (isRunning) {
        sessionStatus = "running";
      }
      const rowSessionStatus: EnrichedConversation["rowSessionStatus"] =
        sessionStatus === "idle" && hasTerminalError ? "error" : sessionStatus;
      const hasError = Boolean(directWaiting?.hasError) || (!isRunning && hasTerminalError);
      return {
        ...conversation,
        waitingLabel,
        waitingKind,
        waitingProgress,
        hasError,
        sessionStatus,
        rowSessionStatus,
      };
    });
  }, [conversations, conversationId, isStreaming, conversationStreaming, waitingInfoByConversation, runtimeWaitingLabels, failedConversationIds]);

  const filtered = useMemo(() => enrichedConversations.filter((conversation) => !conversation.archived && !conversation.attachedToThreadId), [enrichedConversations]);
  const [activityOptions, setActivityOptions] = useState(readActivityViewOptions);
  const activityCandidates = useMemo(() => activityOptions.scheduled ? filtered : filtered.filter(item => item.threadSource !== "automation"),
    [filtered, activityOptions.scheduled]);
  // The bell uses the same source filter as the list. Running alone does not badge the bell.
  const needsAttention = activityCandidates.some(item => item.id !== conversationId && attentionRank(item) < 2);
  useEffect(() => { onAttentionChange?.(needsAttention); }, [needsAttention, onAttentionChange]);
  // 49173 MnrL.X retains empty projects. JFmp.$ / jZmj.C splits explicit
  // PINNED_PROJECT_IDS from the registered projects instead of hiding unpinned ones.
  const sidebarProjects = recentWorkspaces;
  const pinnedProjectKeys = useMemo(() => new Set(sidebarProjects
    .filter(project => project.pinned === true)
    .map(project => workspaceGroupIdentity(project.path))), [sidebarProjects]);

  // Legacy chats have no explicit project id. Resolve their source-folder
  // membership once for every occurrence, including pinned and recent rows.
  const resolveProject = useCallback(<T extends ConversationMeta,>(conversation: T) => {
    if (conversation.projectId !== undefined && conversation.projectId !== null) return conversation;
    const rawRoot = conversation.workspaceRoot || conversation.worktreePath || "";
    const canonical = rawRoot ? canonicalWorkspacePath(rawRoot) : "";
    const project = recentWorkspaces.find(project => project.named && (
      projectOwnsWorkspace(project, rawRoot)
      || (canonical !== rawRoot && projectOwnsWorkspace(project, canonical))
    ));
    return project ? { ...conversation, projectId: project.path } : conversation;
  }, [recentWorkspaces]);
  const projectConversations = useMemo(() => filtered.map(resolveProject), [filtered, resolveProject]);
  const projectMemberships = useMemo(() => new Map(projectConversations.map(conversation => {
    const path = conversationWorkspacePath(conversation);
    return [conversation.id, path ? workspaceGroupIdentity(path) : ""];
  })), [projectConversations]);
  const workspaceConversations = useMemo(() => {
    const opened = new Set(sidebarProjects.map((workspace) => workspaceGroupIdentity(workspace.path)));
    return projectConversations.filter((conversation) => !conversation.pinned && !sectionByThread.has(conversation.id) && isWorkspaceConversation(conversation)
      && opened.has(workspaceGroupIdentity(conversationWorkspacePath(conversation))));
  }, [projectConversations, sidebarProjects, sectionByThread]);
  const allProjectGroups = useMemo(() => groupByWorkspace(workspaceConversations, sidebarProjects.map((workspace) => workspace.path),
    new Map(recentWorkspaces.filter(project => project.named).map(project => [workspaceGroupIdentity(project.path), project.name]))), [workspaceConversations, sidebarProjects, recentWorkspaces]);
  const compareConversationsBySortMode = useCallback((left: ConversationMeta, right: ConversationMeta) => {
    return (right.updatedAt || "").localeCompare(left.updatedAt || "");
  }, []);
  const allOrderedProjectGroups = useMemo(() => (
    orderSidebarItems(Array.from(allProjectGroups.entries(), ([projectKey, group]) => ({
      projectKey,
      group,
      conversations: projectSortMode === "manual"
        ? orderSidebarItems(orderConversationTree(group.items), sidebarOrder?.project_thread_orders[projectKey] ?? [], item => item.id)
        : orderConversationTree([...group.items].sort(compareConversationsBySortMode)),
    })), sidebarOrder?.project_order ?? [], item => item.projectKey)
  ), [allProjectGroups, sidebarOrder, projectSortMode, compareConversationsBySortMode]);
  const { orderedProjectGroups, pinnedProjectGroups } = useMemo(() => {
    const ordinary: typeof allOrderedProjectGroups = [];
    const pinned: typeof allOrderedProjectGroups = [];
    for (const project of allOrderedProjectGroups) {
      if (sectionProjectKeys.has(project.projectKey)) continue;
      (pinnedProjectKeys.has(project.projectKey) ? pinned : ordinary).push(project);
    }
    return { orderedProjectGroups: ordinary, pinnedProjectGroups: pinned };
  }, [allOrderedProjectGroups, sectionProjectKeys, pinnedProjectKeys]);
  const pinnedConversations = useMemo(() => {
    const positions = new Map(pinnedConversationIds.map((identifier, index) => [identifier, index]));
    return filtered.filter(conversation => conversation.pinned)
      .sort((left, right) => pinnedConversationSortMode === "updated_at"
        ? (right.updatedAt || "").localeCompare(left.updatedAt || "")
        : (positions.get(left.id) ?? pinnedConversationIds.length) - (positions.get(right.id) ?? pinnedConversationIds.length)
          || (left.pinnedAt || "").localeCompare(right.pinnedAt || ""))
      .map(conversation => ({ ...conversation, treeDepth: 0 }));
  }, [filtered, pinnedConversationIds, pinnedConversationSortMode]);
  const projectOptions = useMemo(() => {
    const groups = groupByWorkspace([], recentWorkspaces.map(workspace => workspace.path));
    return recentWorkspaces.map(workspace => ({ id: workspaceGroupIdentity(workspace.path),
      name: workspace.named ? workspace.name : groups.get(workspaceGroupIdentity(workspace.path))!.label }));
  }, [recentWorkspaces]);
  const projectNameById = useMemo(
    () => new Map(projectOptions.map((item) => [item.id, item.name])),
    [projectOptions],
  );
  const projectAppearanceById = useMemo(
    () => new Map(recentWorkspaces.map((workspace) => [workspaceGroupIdentity(workspace.path), workspace.appearance ?? null])),
    [recentWorkspaces],
  );
  const projectDisplayedThreadIds = useMemo(() => {
    if (organizeMode !== "project" || showProjectChats || !recentsVisibleSections.projects) return new Set<string>();
    const ids = new Set<string>();
    for (const group of allProjectGroups.values()) {
      for (const item of group.items) ids.add(item.id);
    }
    return ids;
  }, [organizeMode, showProjectChats, recentsVisibleSections.projects, allProjectGroups]);
  const recentCandidates = useMemo(() => filtered
      .filter(conversation => !conversation.pinned && !sectionByThread.has(conversation.id) && !projectDisplayedThreadIds.has(conversation.id)
        && (showScheduledRuns || conversation.threadSource !== "automation"))
      .sort(compareConversationsBySortMode),
    [filtered, sectionByThread, projectDisplayedThreadIds, compareConversationsBySortMode, showScheduledRuns]);
  const recentConversations = useMemo(() => (chatSortMode === "manual"
    ? orderSidebarItems(recentCandidates, sidebarOrder?.recent_thread_ids ?? [], item => item.id) : recentCandidates)
    .slice(0, recentLimit).map((conversation) => ({ ...conversation, treeDepth: 0 })),
    [recentCandidates, recentLimit, sidebarOrder, chatSortMode]);
  // Pe47.tt takes six local days off the start of the activation day, including across DST changes.
  const activityWeekStart = useMemo(() => {
    if (!activityView) return null;
    const opened = new Date();
    return new Date(opened.getFullYear(), opened.getMonth(), opened.getDate() - 6).getTime();
  }, [activityView]);
  const livePriorityIds = useMemo(() => !activityView ? [] : activityCandidates
    .filter(item => attentionRank(item) < 3)
    .sort((a, b) => attentionRank(a) - attentionRank(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .map(item => item.id), [activityView, activityCandidates]);
  // Pe47.eZ keeps held priority chats in place until refresh or leaving activity.
  const [retainedPriority, setRetainedPriority] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingArchives, setPendingArchives] = useState<ReadonlySet<string>>(() => new Set());
  // Hide only dispatched rows. Their held positions survive out-of-order failures.
  const markArchivePending = useCallback((id: string, pending: boolean) => setPendingArchives(previous => {
    const next = new Set(previous);
    if (pending) next.add(id);
    else next.delete(id);
    return next;
  }), []);
  useEffect(() => {
    if (!activityView) setRetainedPriority(previous => previous.size ? new Set() : previous);
    else setRetainedPriority(previous => livePriorityIds.every(id => previous.has(id)) ? previous : new Set([...previous, ...livePriorityIds]));
  }, [activityView, livePriorityIds]);
  const refreshActivity = () => setRetainedPriority(new Set(livePriorityIds));
  const changeActivityOptions = useCallback((options: ActivityViewOptionsState) => {
    writeActivityViewOptions(options);
    setActivityOptions(options);
  }, []);
  const { activityGroups, activityPriority, activityCount } = useMemo(() => {
    if (activityWeekStart === null) return { activityGroups: [], activityPriority: [], activityCount: 0 };
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    type ActivityGroup = { key: string; label: string; items: TreeConversation[] };
    const priorityGroup: ActivityGroup = { key: "priority", label: tr("优先事项"), items: [] };
    const pinnedGroup: ActivityGroup = { key: "pinned", label: formatMessage({ id: "sidebarElectron.pinnedThreads" }), items: [] };
    const todayGroup: ActivityGroup = { key: "today", label: formatMessage({ id: "sidebarElectron.priorityThreads.recent.today" }), items: [] };
    const yesterdayGroup: ActivityGroup = { key: "yesterday", label: formatMessage({ id: "sidebarElectron.priorityThreads.recent.yesterday" }), items: [] };
    const snapshot = new Set([...retainedPriority, ...livePriorityIds]);
    const priorityOrder = new Map([...snapshot].map((id, index) => [id, index]));
    // Pe47.eG/tn use the shared pinned order and remove pins from the other groups.
    const pins = activityOptions.pinned ? pinnedConversations.filter(item => activityOptions.scheduled || item.threadSource !== "automation") : [];
    const fullPriority: EnrichedConversation[] = [];
    const recent: EnrichedConversation[] = [];
    for (const item of activityCandidates) {
      if (pendingArchives.has(item.id) || activityOptions.pinned && item.pinned) continue;
      if (activityOptions.priority && snapshot.has(item.id)) fullPriority.push(item);
      else if (snapshot.has(item.id) || Date.parse(item.updatedAt) >= activityWeekStart) recent.push(item);
    }
    fullPriority.sort((a, b) => priorityOrder.get(a.id)! - priorityOrder.get(b.id)!);
    recent.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    // Pe47.eB counts only expanded pins against the page and keyboard navigation.
    priorityGroup.items = fullPriority.slice(0, activityLimit).map(item => ({ ...item, treeDepth: 0 }));
    const afterPriority = activityLimit - priorityGroup.items.length;
    if (!pinnedCollapsed) pinnedGroup.items = pins.slice(0, afterPriority);
    const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" });
    const days = new Map<string, ActivityGroup>();
    for (const conversation of recent.slice(0, afterPriority - pinnedGroup.items.length)) {
      const item = { ...conversation, treeDepth: 0 };
      const updated = new Date(conversation.updatedAt);
      const date = updated.toDateString();
      if (date === today.toDateString()) todayGroup.items.push(item);
      else if (date === yesterday.toDateString()) yesterdayGroup.items.push(item);
      else if (Number.isFinite(updated.getTime())) {
        if (!days.has(date)) days.set(date, { key: `day:${date}`, label: weekday.format(updated), items: [] });
        days.get(date)!.items.push(item);
      }
    }
    // Pe47.eB keeps an enabled Priority section even with no attention items.
    // RSO8.mQ leaves the options on Today if no other section is visible.
    const groups = [todayGroup, yesterdayGroup, ...days.values()].filter(group => group.items.length > 0);
    const showPinned = pinnedCollapsed ? pins.length > 0 : pinnedGroup.items.length > 0;
    if (activityOptions.pinned && (hasPinnedContentTabs || showPinned)) groups.unshift(pinnedGroup);
    if (activityOptions.priority) groups.unshift(priorityGroup);
    if (!groups.length) groups.push(todayGroup);
    return {
      activityGroups: groups,
      activityPriority: fullPriority,
      activityCount: fullPriority.length + (pinnedCollapsed ? 0 : pins.length) + recent.length,
    };
  }, [activityWeekStart, activityCandidates, activityLimit, tr, formatMessage, locale, activityOptions, retainedPriority, pendingArchives, livePriorityIds,
    pinnedConversations, pinnedCollapsed, hasPinnedContentTabs]);
  const activityUnread = activityPriority.filter(conversation => conversation.hasUnreadTurn && canUpdateThreadReadState(conversation));
  const hasReadPriority = activityPriority.some(conversation => attentionRank(conversation) === 3);
  const archiveChats = useCallback(async (group: SelectedChats | { priority: readonly ConversationMeta[] }) => {
    const selected = "priority" in group ? undefined : group;
    const targetIds = "priority" in group ? group.priority.map(conversation => conversation.id) : group.ids;
    const scope = archiveScope();
    const count = targetIds.length;
    if (!count || selected && !selected.isCurrent()) return;
    const hasRunningTargets = () => {
      const live = useAppStore.getState();
      const activePromptIds = new Set<string>();
      for (const prompt of [live.pendingAskUser, ...live.askUserQueue, live.pendingDiffReview, ...live.diffReviewQueue, live.pendingApproval, ...live.approvalQueue]) {
        const id = prompt?.conversationId?.trim();
        if (id) activePromptIds.add(id);
      }
      for (const item of live.runtimeSession?.pending_approvals ?? []) {
        const id = String(item?.conversation_id || "").trim();
        if (id) activePromptIds.add(id);
      }
      for (const thread of live.conversations) {
        if (thread.sessionStatus === "running" || thread.sessionStatus === "waiting" || live.conversationHydration[thread.id]?.isHydrating) {
          activePromptIds.add(thread.id);
        }
      }
      return targetIds.some(id => activePromptIds.has(id) || isConversationRunning({
        conversationId: id,
        activeConversationId: live.conversationId,
        activeIsStreaming: live.isStreaming,
        conversationStreaming: live.conversationStreaming,
      }));
    };
    const archivedIds: string[] = [];
    let started = false;
    const hasTargetSchedules = () => {
      const inventory = archiveSchedules();
      return inventory && targetIds.some(id => inventory.has(id));
    };
    let hasSchedules = isConnected ? hasTargetSchedules() : false;
    const subscribe = (listener: () => void) => watchArchiveSchedules(() => {
      if (!started) listener();
    });
    const checkOwner = (id: string, restoring = false) => {
      const current = useAppStore.getState().conversations.find(thread => thread.id === id);
      if (scope !== archiveScope() || selected && (!restoring || current) && !selected.ownsThread(id, current)) {
        throw new Error(tr("聊天操作未完成，请重试。"));
      }
    };
    const archive = async (id: string, goHome = false) => {
      checkOwner(id);
      markArchivePending(id, true);
      try {
        const result = await setConversationArchived(id, true, goHome ? "home" : undefined);
        if (!wsOutbox.commandResultSucceeded(result)) throw new Error(result.message);
      } finally {
        markArchivePending(id, false);
      }
    };
    // RSO8.l_ and m5nC.r keep the original count and the modal until the
    // entire archive operation settles, including out-of-order failures.
    const confirmOptionsFor = (runningNow: boolean, scheduledNow: boolean | null) => {
      const recent = formatMessage({ id: selected ? "sidebarElectron.archiveSelectedThreads.confirmSubtitle"
        : "sidebarElectron.priorityThreads.archiveConfirmationDescription" });
      const subtitle = runningNow
        ? formatMessage({ id: scheduledNow ? "sidebarElectron.archiveProjectThreads.confirmRunningScheduledSubtitle"
          : "sidebarElectron.archiveProjectThreads.confirmRunningSubtitle" }, { count })
        : scheduledNow ? formatMessage({ id: "sidebarElectron.archiveSelectedThreads.removeSchedulesWarning" }) : recent;
      const note = scheduledNow === null
        ? formatMessage({ id: "sidebarElectron.archiveSelectedThreads.possibleSchedulesWarning" })
        : !selected && scheduledNow && !runningNow ? recent : undefined;
      return {
        variant: "priority-archive" as const,
        pendingLabel: formatMessage({ id: "sidebarElectron.archiveProjectThreads.archiving" }),
        title: formatMessage({ id: runningNow ? "sidebarElectron.archiveProjectThreads.confirmRunningTitle"
          : !selected ? "sidebarElectron.priorityThreads.archiveConfirmationTitle"
          : scheduledNow ? "sidebarElectron.archiveSelectedThreads.confirmScheduledTitle" : "sidebarElectron.archiveProjectThreads.confirmTitle" }, { count }),
        message: note ? <>{subtitle}<span style={{ display: "block" }}>{note}</span></> : subtitle,
        confirmLabel: formatMessage({ id: runningNow ? "sidebarElectron.archiveProjectThreads.confirmRunning"
          : scheduledNow ? "sidebarElectron.archiveSelectedThreads.confirmScheduled"
          : selected ? "sidebarElectron.archiveProjectThreads.confirm" : "sidebarElectron.priorityThreads.archiveConfirm" }),
        danger: runningNow,
        onConfirm: async () => {
          if (selected && !selected.isCurrent() || !runningNow && hasRunningTargets()) return;
          if (scheduledNow === false && hasSchedules !== false) return false;
          started = true;
          const active = useAppStore.getState().conversationId;
          await runArchiveBatches(targetIds, async id => {
            // RSO8.l_ opens a new chat only on the original archive. A newer
            // navigation can supersede this reader while earlier groups settle.
            const live = useAppStore.getState();
            try {
              await archive(id, id === active && id === live.conversationId && !live.pendingConversationSwitchId);
              archivedIds.push(id); // cBUX.Q records undo callbacks in completion order.
            } catch {
              // A transport or command failure only affects this row.
            }
          });
        },
      };
    };
    let confirmedRunning = hasRunningTargets();
    while (true) {
      const confirmed = await showConfirm({
        ...confirmOptionsFor(confirmedRunning, hasSchedules),
        subscribe,
        resolveOptions: () => {
          if (!started && selected && !selected.isCurrent()) return null;
          if (!started) hasSchedules = hasTargetSchedules();
          if (hasRunningTargets()) confirmedRunning = true;
          return confirmOptionsFor(confirmedRunning, hasSchedules);
        },
      });
      if (!confirmed) return;
      if (started) break;
      if (selected && !selected.isCurrent()) return;
      confirmedRunning = true;
    }
    if (scope !== archiveScope()) return;
    const archived = archivedIds.length;
    if (archivedIds.length > 0) {
      recordAppUndo({
        ownerId: `batch-archive:${selected ? "selected" : "priority"}:${archivedIds[0]}`,
        expiresAfterMs: 60_000,
        switchToOwnerOnRestore: false,
        undoToast: tr("聊天已恢复"),
        redoToast: null,
        undo: async () => {
          try {
            await runArchiveBatches(archivedIds, async id => {
              checkOwner(id, true);
              const result = await setConversationArchived(id, false, undefined, { restorePin: true });
              if (!wsOutbox.commandResultSucceeded(result)) throw new Error(result.message);
            });
          } catch {
            throw new Error(tr("未成功恢复已归档的聊天"));
          }
        },
        redo: async () => {
          try {
            await runArchiveBatches(archivedIds, id => archive(id));
          } catch {
            throw new Error(tr("归档聊天未成功"));
          }
        },
      });
    }
    const toastAction = archivedIds.length > 0 ? undoActionToast(selected ? "undo-selected-archive" : "undo-priority-archive") : undefined;
    if (selected) {
      const message = archived === count ? formatMessage({ id: "sidebarElectron.archiveProjectThreads.success" }, { count })
        : archived ? formatMessage({ id: "sidebarElectron.archiveSelectedThreads.partialError" }, { successCount: archived, failedCount: count - archived })
        : formatMessage({ id: "sidebarElectron.archiveSelectedThreads.error" });
      pushToast(message, archived === count ? "success" : "error", 5000, toastAction);
    } else if (archived === count) pushToast(tr("已归档 {count} 个优先聊天", { count: archived }), "success", 5000, toastAction);
    else pushToast(tr("已归档 {successCount} 个优先聊天；{failedCount} 个无法归档", { successCount: archived, failedCount: count - archived }), "error", 5000, toastAction);
  }, [formatMessage, isConnected, markArchivePending, tr, undoActionToast]);
  const conversationsById = useMemo(
    () => new Map(conversations.map((conversation) => [conversation.id, conversation])),
    [conversations],
  );
  const listMode = organizeMode === "list";
  const showsRecents = showRecent || listMode;
  const visibleRows = useMemo(() => activityView
    ? activityGroups.flatMap(group => group.items.map(item => ({ id: item.id, rowId: `activity-${group.key}:${item.id}` })))
    : [
      ...sections.flatMap(section => collapsedGroups.has(`section:${section.id}`) ? [] : section.item_keys.flatMap(key => {
        if (key.startsWith("thread:")) return filtered.some(item => item.id === key.slice(7)) ? [{ id: key.slice(7), rowId: `section-${section.id}:${key.slice(7)}` }] : [];
        if (listMode) return [];
        const project = allOrderedProjectGroups.find(group => group.projectKey === workspaceGroupIdentity(key.slice(8)));
        return project && !collapsedGroups.has(project.projectKey)
          ? (expandedProjects.has(project.projectKey) ? project.conversations : project.conversations.slice(0, 5))
            .map(item => ({ id: item.id, rowId: `project:${item.id}` })) : [];
      })),
      ...(!pinnedCollapsed ? pinnedConversations.map(item => ({ id: item.id, rowId: `pinned:${item.id}` })) : []),
      ...pinnedProjectGroups.filter(group => !pinnedCollapsed && !collapsedGroups.has(group.projectKey)).flatMap(group =>
        (expandedProjects.has(group.projectKey) ? group.conversations : group.conversations.slice(0, 5)).map(item => ({ id: item.id, rowId: `project:${item.id}` }))),
      ...orderedProjectGroups.filter(group => organizeMode === "project" && !projectsCollapsed && !collapsedGroups.has(group.projectKey)).flatMap(group =>
        (expandedProjects.has(group.projectKey) ? group.conversations : group.conversations.slice(0, 5)).map(item => ({ id: item.id, rowId: `project:${item.id}` }))),
      ...(showsRecents && !recentsCollapsed && !showArchivedChats ? recentConversations.map(item => ({ id: item.id, rowId: `recent:${item.id}` })) : []),
    ], [activityView, activityGroups, sections, collapsedGroups, filtered, allOrderedProjectGroups, expandedProjects,
      listMode, organizeMode, pinnedConversations, pinnedProjectGroups, orderedProjectGroups, showsRecents, showArchivedChats, recentConversations, projectsCollapsed, recentsCollapsed, pinnedCollapsed]);
  const pullRequestStatuses = useThreadPullRequestStatuses(visibleRows.map(row => conversationsById.get(row.id)!), isConnected);
  const conversationsRef = useRef(conversations);
  // Read the active id through a ref so switching chats does not recreate the
  // row renderer and force every session row to rerender.
  const conversationIdRef = useRef(conversationId);
  const selectedRowIdRef = useRef<string | null>(null);
  const renameStateRef = useRef({ renaming, renameValue });
  const onNavigateRef = useRef(onNavigate);
  conversationsRef.current = conversations;
  conversationIdRef.current = pendingConversationSwitchId || conversationId;
  // Prefer the row that opened the chat while it remains visible. A new or
  // restored chat starts in its project row or in Recents.
  const selectedConversationId = conversationIdRef.current;
  const threadSelection = useSidebarThreadSelection(archivedPreviewId ? null : selectedConversationId, conversationsById);
  const visibleProject = !activityView && visibleRows.some(row => row.rowId === `project:${selectedConversationId}`);
  const defaultSelectedRowId = activityView
    ? activityGroups.flatMap((group) => group.items.some((item) => item.id === selectedConversationId)
      ? [`activity-${group.key}:${selectedConversationId}`] : [])[0] ?? null
    : sectionByThread.has(selectedConversationId) ? `section-${sectionByThread.get(selectedConversationId)}:${selectedConversationId}`
      : !pinnedCollapsed && pinnedConversations.some(item => item.id === selectedConversationId) ? `pinned:${selectedConversationId}`
      : visibleProject ? `project:${selectedConversationId}`
      : showsRecents && !recentsCollapsed && !showArchivedChats && recentConversations.some((item) => item.id === selectedConversationId) ? `recent:${selectedConversationId}` : null;
  selectedRowIdRef.current = selectedRow?.conversationId === selectedConversationId && !activityView
    && visibleRows.some((row) => row.rowId === selectedRow.rowId)
    && (pinnedConversations.some(item => item.id === selectedConversationId) ? selectedRow.rowId.startsWith("pinned:")
      : selectedRow.rowId.startsWith("project:") || selectedRow.rowId.startsWith("recent:") || selectedRow.rowId.startsWith("section-"))
    ? selectedRow.rowId : defaultSelectedRowId;
  renameStateRef.current = { renaming, renameValue };
  onNavigateRef.current = onNavigate;

  useEffect(() => {
    setSelectedRow((previous) => previous?.conversationId === selectedConversationId ? previous : null);
  }, [selectedConversationId]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = initialUiState.scrollTop;
  }, [initialUiState.scrollTop]);

  useEffect(() => () => {
    if (persistUiStateTimerRef.current !== null) {
      window.clearTimeout(persistUiStateTimerRef.current);
      persistUiStateTimerRef.current = null;
    }
    persistPendingConversationUiState();
  }, [persistPendingConversationUiState]);

  const showArchiveSuggestion = useCallback((suggestion: { groupKey: string; groupLabel: string }) => {
    const inGroup = (conv: ConversationMeta) => !conv.ephemeral && !conv.archived && !conv.pinned
      && conv.conversationType !== "side_chat" && !conv.attachedToThreadId
      && (suggestion.groupKey === "recent"
        ? !conversationWorkspacePath(conv)
        : workspaceGroupIdentity(conversationWorkspacePath(conv)) === suggestion.groupKey);
    // 657527.841353d60c.js suggestSidebarGroupArchive: Review reloads every
    // chat of the group from the directory (following the sidebar cursors)
    // before opening the confirmation, so chats beyond the loaded pages are
    // covered and a failed load only reports archiveSuggestion.loadError.
    const loadRemainingIds = async (): Promise<string[]> => {
      const directory = useAppStore.getState().conversationDirectory;
      const projectKey = suggestion.groupKey === "recent" ? undefined : suggestion.groupKey;
      let cursor = directory ? (projectKey === undefined ? directory.nextCursor : directory.projectCursors[projectKey] ?? null) : null;
      const loaded = new Map<string, ConversationMeta>();
      if (cursor) {
        const sessionId = getWebSocket()?.sessionId;
        if (!sessionId) throw new Error(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
        const seen = new Set<string>();
        while (cursor) {
          if (seen.has(cursor)) throw new Error("Sidebar history did not finish loading");
          seen.add(cursor);
          const page = await fetchConversationDirectory({
            sidebar_scope: projectKey === undefined ? "recent" : "project",
            ...(projectKey === undefined ? {} : { sidebar_project: projectKey }),
            cursor,
            limit: 100,
          }, sessionId);
          if (getWebSocket()?.sessionId !== sessionId) throw new Error(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
          for (const item of page.data) loaded.set(item.id, toConversationMeta(item));
          cursor = page.next_cursor;
        }
      }
      const merged = new Map(useAppStore.getState().conversations.map(conv => [conv.id, conv] as const));
      for (const [id, conv] of loaded) merged.set(id, conv);
      return [...merged.values()].filter(inGroup).map(conv => conv.id);
    };
    // 657527.841353d60c.js: info toast with a Review action; the archive
    // confirmation opens only after the user reviews it.
    pushToast(
      formatMessage({ id: "sidebarElectron.archiveSuggestion.offer", defaultMessage: "Archive the remaining chats in {groupName}?" }, { groupName: suggestion.groupLabel }),
      "info",
      6000,
      {
        id: "sidebar-archive-suggestion",
        label: formatMessage({ id: "sidebarElectron.archiveSuggestion.review", defaultMessage: "Review" }),
        onClick: () => {
          void (async () => {
            try {
              const ids = await loadRemainingIds();
              if (!ids.length) return;
              await archiveChatGroup({ kind: "suggestion", label: suggestion.groupLabel, ids, suggested: true }, {
                isConnected: useAppStore.getState().isConnected,
              });
            } catch {
              pushToast(formatMessage({ id: "sidebarElectron.archiveSuggestion.loadError", defaultMessage: "Couldn't load all chats in {groupName}" }, { groupName: suggestion.groupLabel }), "error");
            }
          })();
        },
      },
    );
  }, [formatMessage, tr]);

  const archiveConversation = useCallback(async (id: string, archived: boolean) => {
    const state = useAppStore.getState();
    const owner = state.conversations.find((conversation) => conversation.id === id);
    if (!owner) return;
    try {
      if (archived) {
        if (!await archiveThreadWithConfirmation(id, message => pushToast(message, "error", 6000))) return;
        // W11UI-18: Track consecutive archives in the same project/group (>= 3 within 2 min)
        const groupPath = conversationWorkspacePath(owner);
        const groupKey = groupPath ? workspaceGroupIdentity(groupPath) : "recent";
        const groupLabel = groupPath
          ? (state.recentWorkspaces.find(w => workspaceGroupIdentity(w.path) === groupKey)?.name || workspaceDisplayName(groupPath))
          : (locale === "en-US" ? "Recents" : "最近");
        const now = Date.now();
        const prevStreak = archiveStreakRef.current;
        const freshTimes = prevStreak.groupKey === groupKey
          ? prevStreak.timestamps.filter(ts => now - ts <= ARCHIVE_SUGGESTION_WINDOW_MS)
          : [];
        freshTimes.push(now);
        archiveStreakRef.current = { groupKey, groupLabel, timestamps: freshTimes };
        if (freshTimes.length >= ARCHIVE_SUGGESTION_THRESHOLD) {
          const remaining = state.conversations
            .filter(conv => !conv.ephemeral && !conv.archived && !conv.pinned && conv.id !== id && (groupKey === "recent" ? !conversationWorkspacePath(conv) : workspaceGroupIdentity(conversationWorkspacePath(conv)) === groupKey))
            .map(conv => conv.id);
          if (remaining.length > 0) {
            archiveStreakRef.current = { groupKey, groupLabel, timestamps: [] };
            showArchiveSuggestion({ groupKey, groupLabel });
          }
        }
      } else {
        const result = await setConversationArchived(id, archived);
        if (!wsOutbox.commandResultSucceeded(result)) {
          pushToast(result.message || "Unable to update the conversation archive state.", "error", 6000);
        }
      }
    } catch (error) {
      pushToast(
        error instanceof Error ? error.message : "Unable to update the conversation archive state.",
        "error",
        6000,
      );
    }
  }, [locale, tr, showArchiveSuggestion]);

  const forkConversation = useCallback(async (id: string, target?: "worktree") => {
    const isEn = locale === "en-US";
    try {
      const current = useAppStore.getState();
      const source = current.conversations.find(chat => chat.id === id);
      if (!source || source.ephemeral || source.archived || source.conversationType === "side_chat" || source.attachedToThreadId) return;
      const session = getWebSocket()?.sessionId;
      if (current.conversationId !== id || current.pendingConversationSwitchId) {
        requestConversationSwitch(id);
        const switched = await new Promise<boolean>((resolve) => {
          const checkReady = (s: AppStore) => s.conversationId === id && !s.pendingConversationSwitchId;
          if (checkReady(useAppStore.getState())) {
            resolve(true);
            return;
          }
          let done = false;
          const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            window.clearTimeout(timer);
            unsubscribe();
            resolve(ok);
          };
          const timer = window.setTimeout(() => finish(false), 8000);
          const unsubscribe = useAppStore.subscribe((next) => {
            if (checkReady(next)) {
              finish(true);
            } else if (next.pendingConversationSwitchId && next.pendingConversationSwitchId !== id) {
              finish(false);
            }
          });
        });
        if (!switched) {
          pushToast(
            isEn ? "Unable to switch to that chat before branching. Please try again." : "切换目标聊天未完成，无法创建分支聊天，请重试。",
            "error",
            6000,
          );
          return;
        }
      }
      if (session !== getWebSocket()?.sessionId) return;
      const result = await wsOutbox.sendClientCommandAwaitResult(
        { type: "context.fork", conversation_id: id, create_branch: true, activate: true },
        "context.fork",
      );
      if (!wsOutbox.commandResultSucceeded(result)) {
        pushToast(result.message || (isEn ? "Failed to branch chat." : "分支聊天失败。"), "error", 6000);
        return;
      }
      const forkedId = typeof result.data?.branch_conversation_id === "string"
        ? result.data.branch_conversation_id
        : typeof result.data?.conversation_id === "string"
          ? result.data.conversation_id
          : typeof result.data?.forked_conversation_id === "string"
            ? result.data.forked_conversation_id
            : "";
      const latest = useAppStore.getState();
      if (result.data?.superseded || session !== getWebSocket()?.sessionId
        || (latest.conversationId !== id && latest.conversationId !== forkedId)
        || (latest.pendingConversationSwitchId && latest.pendingConversationSwitchId !== forkedId)) return;
      if (target === "worktree" && (!forkedId || forkedId === id || result.data?.branch_created !== true || result.data.branch_conversation_id !== forkedId)) {
        pushToast(isEn ? "Failed to branch chat." : "分支聊天失败。", "error", 6000);
        return;
      }
      if (forkedId && forkedId !== id && latest.conversationId !== forkedId && !latest.pendingConversationSwitchId) {
        requestConversationSwitch(forkedId);
      }
      if (target === "worktree") {
        await handoffConversationWorktree(forkedId, `${source.title || tr("新聊天")} · ${tr("分支")}`, "worktree");
        return;
      }
      pushToast(isEn ? "Branched chat" : "已创建分支聊天", "success");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : (isEn ? "Failed to branch chat." : "分支聊天失败。"), "error", 6000);
    }
  }, [locale, requestConversationSwitch, tr]);

  const deleteConversation = useCallback(async (id: string) => {
    const isEn = locale === "en-US";
    const target = useAppStore.getState().conversations.find((conversation) => conversation.id === id);
    if (!target || isSidebarDeletePending(id)) return;
    const failureMessage = formatMessage({ id: "sidebarElectron.deleteThreadDialog.error" });
    let deletionWarning: string | undefined;
    const confirmed = await showConfirm({
      ...deleteDialogOptions(1),
      onConfirm: async () => {
        if (isSidebarDeletePending(id)) return false;
        try {
          const result = await wsOutbox.sendClientCommandAwaitResult({
            type: "conversation.delete",
            conversation_id: id,
            cleanup_worktree: Boolean(target.gitIsolated),
          }, "conversation.delete");
          const deleted = result.data?.deleted;
          if (!wsOutbox.commandResultSucceeded(result) || deleted === false || (result.level === "warning" && deleted !== true)) {
            pushToast(result.message || failureMessage, "error", 6000);
            return false;
          }
          if (result.data?.attached_deletion_incomplete
            || (Array.isArray(result.data?.failed_attached_ids) && result.data.failed_attached_ids.length > 0)) {
            deletionWarning = isEn
              ? "The chat was deleted, but some attached chats could not be deleted."
              : "聊天已删除，但部分关联聊天未能删除。";
          } else if (result.level === "warning") {
            deletionWarning = result.message;
          }
        } catch (error) {
          pushToast(error instanceof Error ? error.message : failureMessage, "error", 6000);
          return false;
        }
      },
    });
    if (!confirmed) return;
    if (deletionWarning) pushToast(deletionWarning, "warning", 7000);
    else pushToast(formatMessage({ id: "sidebarElectron.deleteThreadDialog.success" }), "success");
  }, [formatMessage, locale]);

  const handleSwitch = useCallback((id: string, rowId: string) => {
    setMenuFor(null);
    setSelectedRow({ conversationId: id, rowId });
    requestConversationSwitch(id);
    onNavigateRef.current?.();
  }, [requestConversationSwitch]);

  useEffect(() => {
    const select = (event: Event) => {
      const { index, conversationId: owner } = (event as CustomEvent<{ index: number; conversationId: string | null }>).detail;
      if (useAppStore.getState().conversationId !== owner) return;
      const seen = new Set<string>();
      const target = visibleRows.filter(row => { if (seen.has(row.id)) return false; seen.add(row.id); return true; })[index];
      if (target) handleSwitch(target.id, target.rowId);
    };
    window.addEventListener("select-numbered-chat", select);
    return () => window.removeEventListener("select-numbered-chat", select);
  }, [visibleRows, handleSwitch]);

  const handoffWorktree = useCallback(async (id: string, target: "local" | "worktree") => {
    const taskName = conversationsRef.current.find(conversation => conversation.id === id)?.title || id;
    await handoffConversationWorktree(id, taskName, target);
  }, []);
  const copyConversationPath = useCallback((path?: string) => {
    if (!path) return;
    setMenuFor(null);
    void copyText(path, tr("工作区路径"), tr("已复制工作区路径"));
  }, [tr]);
  const startRename = useCallback((id: string, currentTitle: string, rowId = id) => {
    renameStateRef.current = { renaming: id, renameValue: currentTitle };
    setRenaming(id);
    setRenamingRow(rowId);
    setRenameValue(currentTitle);
  }, []);
  const handleRenameValueChange = useCallback((value: string) => {
    renameStateRef.current = { ...renameStateRef.current, renameValue: value };
    setRenameValue(value);
  }, []);
  const cancelRename = useCallback(() => {
    renameStateRef.current = { ...renameStateRef.current, renaming: null };
    setRenaming(null);
  }, []);
  const renameConversationFromMenu = useCallback(async (id: string, currentTitle: string) => {
    const title = await showPrompt({
      title: tr("重命名聊天"),
      message: tr("聊天名称"),
      defaultValue: currentTitle,
      confirmLabel: tr("保存"),
      allowEmpty: true,
    });
    if (title === null || title === currentTitle) return;
    try {
      const result = await wsOutbox.sendClientCommandAwaitResult({
        type: "conversation.rename",
        conversation_id: id,
        title,
      }, "conversation.rename");
      if (!wsOutbox.commandResultSucceeded(result)) {
        pushToast(result.message || "Unable to rename the conversation.", "error", 6000);
      }
    } catch (error) {
      pushToast(
        error instanceof Error ? error.message : "Unable to rename the conversation.",
        "error",
        6000,
      );
    }
  }, [tr]);
  const renameConversationInline = useCallback(async (id: string, title: string) => {
    try {
      const result = await wsOutbox.sendClientCommandAwaitResult({
        type: "conversation.rename",
        conversation_id: id,
        title,
      }, "conversation.rename");
      if (!wsOutbox.commandResultSucceeded(result)) {
        pushToast(result.message || "Unable to rename the conversation.", "error", 6000);
      }
    } catch (error) {
      pushToast(
        error instanceof Error ? error.message : "Unable to rename the conversation.",
        "error",
        6000,
      );
    }
  }, []);
  const commitRename = useCallback(() => {
    const current = renameStateRef.current;
    const title = current.renameValue;
    if (!current.renaming) return;
    const renamedConversationId = current.renaming;
    renameStateRef.current = { ...current, renaming: null };
    setRenaming(null);
    void wsOutbox.sendClientCommandAwaitResult({
      type: "conversation.rename",
      conversation_id: renamedConversationId,
      title,
    }, "conversation.rename").then((result) => {
      if (!wsOutbox.commandResultSucceeded(result)) {
        pushToast(result.message || "Unable to rename the conversation.", "error", 6000);
      }
    }).catch((error) => {
      pushToast(
        error instanceof Error ? error.message : "Unable to rename the conversation.",
        "error",
        6000,
      );
    });
  }, [cancelRename]);

  const toggleGroup = useCallback((key: string) => {
    const next = new Set(collapsedGroupsRef.current);
    next.has(key) ? next.delete(key) : next.add(key);
    collapsedGroupsRef.current = next;
    setCollapsedGroups(next);
    scheduleConversationUiStatePersist(next, listRef.current?.scrollTop ?? 0);
  }, [scheduleConversationUiStatePersist]);
  const setGroupsCollapsed = useCallback((keys: readonly string[], collapsed: boolean) => {
    const next = new Set(collapsedGroupsRef.current);
    for (const key of keys) {
      if (collapsed) next.add(key);
      else next.delete(key);
    }
    collapsedGroupsRef.current = next;
    setCollapsedGroups(next);
    scheduleConversationUiStatePersist(next, listRef.current?.scrollTop ?? 0);
  }, [scheduleConversationUiStatePersist]);
  const toggleProjectExpansion = useCallback((key: string) => {
    setExpandedProjects((current) => {
      const next = new Set(current);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  }, []);
  const loadDirectoryPage = async (projectKey?: string) => {
    const scope = projectKey ?? "recent";
    const cursor = projectKey === undefined ? directory?.nextCursor : directory?.projectCursors[projectKey];
    if (!cursor || loadingDirectory !== null) return;
    setLoadingDirectory(scope);
    try {
      if (await appendDirectoryPage(cursor, 25, projectKey)) {
        if (projectKey === undefined) setRecentLimit(count => count + 25);
        else setExpandedProjects(current => new Set([...current, projectKey]));
      }
    } finally { setLoadingDirectory(null); }
  };
  const activityCursor = directory?.nextCursor;
  const loadMoreActivity = useCallback(async (signal: AbortSignal) => {
    const nextLimit = activityLimit + ACTIVITY_PAGE_SIZE;
    if (activityCount < nextLimit && activityCursor) {
      if (!await appendDirectoryPage(activityCursor, ACTIVITY_PAGE_SIZE, undefined, signal) || signal.aborted) return false;
    }
    setActivityLimit(nextLimit);
    return true;
  }, [activityCount, activityCursor, activityLimit]);
  const showMoreRecent = () => {
    if (directory?.nextCursor) void loadDirectoryPage();
    else setRecentLimit(count => count + 20);
  };
  const addProjectLabel = formatMessage({ id: "sidebarElectron.addGenericWorkspaceRoot" });
  const projectlessChatButton = (sidebarSectionId?: "pinned") => {
    const label = formatMessage({ id: sidebarSectionId ? "sidebarElectron.pinnedThreads.newChat" : "sidebarElectron.newChatOutsideProject" });
    return <button type="button" className="mc-icon-button mc-sidebar-projectless-chat"
      aria-label={label} title={label} onClick={() => {
        startConversationDraft({ appMode: "cowork", bindWorkspace: false, sidebarSectionId });
        onNavigateRef.current?.();
      }}><SidebarNewChatIcon compact /></button>;
  };
  const addProjectButton = <button type="button" className="mc-icon-button mc-sidebar-project-add"
    aria-label={addProjectLabel} title={addProjectLabel} aria-haspopup="dialog" data-app-action-sidebar-project-create=""
    onClick={() => {
      useAppStore.setState({ projectEditTarget: "create" });
      onNavigateRef.current?.();
    }}><SourceNavigationAddProject aria-hidden="true" /></button>;
  // BwGo.tA keeps the two project actions in the navigation row when projects
  // aren't grouped below it. Keep a single owner for grouping and creation.
  // 946952 cS project hover card wiring: delayed open, hover-out grace,
  // keep open while interacting or renaming, close on Escape/scroll/resize.
  const clearProjectHoverTimers = () => {
    if (projectHoverOpenTimerRef.current !== null) {
      window.clearTimeout(projectHoverOpenTimerRef.current);
      projectHoverOpenTimerRef.current = null;
    }
    if (projectHoverCloseTimerRef.current !== null) {
      window.clearTimeout(projectHoverCloseTimerRef.current);
      projectHoverCloseTimerRef.current = null;
    }
  };
  const closeProjectHoverCard = () => {
    clearProjectHoverTimers();
    projectHoverPointerInsideRef.current = false;
    projectCardRenamingRef.current = false;
    setProjectHoverCard(null);
    setProjectCardRenaming(false);
  };
  const computeProjectHoverPosition = (anchor: HTMLElement, measuredWidth?: number, measuredHeight?: number, requireVisible = false) => {
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1280;
    const viewportHeight = window.innerHeight || 800;
    if (requireVisible && (rect.bottom <= 0 || rect.top >= viewportHeight || rect.right <= 0 || rect.left >= viewportWidth)) return null;
    const cardWidth = measuredWidth && measuredWidth > 0
      ? Math.min(measuredWidth, Math.max(200, viewportWidth - PROJECT_HOVER_CARD_MARGIN * 2))
      : Math.min(PROJECT_HOVER_CARD_WIDTH, Math.max(200, viewportWidth - PROJECT_HOVER_CARD_MARGIN * 2));
    const cardHeight = measuredHeight && measuredHeight > 0 ? measuredHeight : 200;
    const preferRight = rect.right + PROJECT_HOVER_CARD_MARGIN;
    const rawLeft = preferRight + cardWidth <= viewportWidth - PROJECT_HOVER_CARD_MARGIN
      ? preferRight
      : rect.left - cardWidth - PROJECT_HOVER_CARD_MARGIN;
    const left = Math.max(PROJECT_HOVER_CARD_MARGIN, Math.min(rawLeft, viewportWidth - cardWidth - PROJECT_HOVER_CARD_MARGIN));
    const top = Math.max(PROJECT_HOVER_CARD_MARGIN, Math.min(rect.top - 4, viewportHeight - cardHeight - PROJECT_HOVER_CARD_MARGIN));
    return { left, top };
  };
  const scheduleProjectHoverOpen = (projectKey: string, anchor: HTMLElement) => {
    if (workspaceMenu || menuFor || projectCardRenamingRef.current) return;
    projectHoverPointerInsideRef.current = true;
    projectHoverAnchorRef.current = anchor;
    if (projectHoverCloseTimerRef.current !== null) {
      window.clearTimeout(projectHoverCloseTimerRef.current);
      projectHoverCloseTimerRef.current = null;
    }
    if (projectHoverCard?.projectKey === projectKey) return;
    if (projectHoverOpenTimerRef.current !== null) window.clearTimeout(projectHoverOpenTimerRef.current);
    projectHoverOpenTimerRef.current = window.setTimeout(() => {
      projectHoverOpenTimerRef.current = null;
      if (!projectHoverPointerInsideRef.current) return;
      const node = projectHoverAnchorRef.current;
      if (!node || !node.isConnected) return;
      const position = computeProjectHoverPosition(node);
      if (position) setProjectHoverCard({ projectKey, ...position });
    }, PROJECT_HOVER_OPEN_DELAY_MS);
  };
  const scheduleProjectHoverClose = () => {
    projectHoverPointerInsideRef.current = false;
    if (projectHoverOpenTimerRef.current !== null) {
      window.clearTimeout(projectHoverOpenTimerRef.current);
      projectHoverOpenTimerRef.current = null;
    }
    if (projectCardRenamingRef.current) return;
    if (projectHoverCloseTimerRef.current !== null) window.clearTimeout(projectHoverCloseTimerRef.current);
    projectHoverCloseTimerRef.current = window.setTimeout(() => {
      projectHoverCloseTimerRef.current = null;
      if (!projectCardRenamingRef.current && !projectHoverPointerInsideRef.current) {
        setProjectHoverCard(null);
      }
    }, PROJECT_HOVER_CLOSE_DELAY_MS);
  };
  const keepProjectHoverOpen = () => {
    projectHoverPointerInsideRef.current = true;
    if (projectHoverCloseTimerRef.current !== null) {
      window.clearTimeout(projectHoverCloseTimerRef.current);
      projectHoverCloseTimerRef.current = null;
    }
  };
  useEffect(() => () => clearProjectHoverTimers(), []);
  useEffect(() => {
    if (workspaceMenu || menuFor) closeProjectHoverCard();
  }, [workspaceMenu, menuFor]);
  useLayoutEffect(() => {
    if (!projectHoverCard) return;
    const anchor = projectHoverAnchorRef.current;
    const card = projectHoverCardRef.current;
    if (!anchor || !card) return;
    const rect = card.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;
    const clamped = computeProjectHoverPosition(anchor, rect.width, rect.height);
    if (!clamped) return;
    setProjectHoverCard(current => current && Math.abs(current.left - clamped.left) < 0.5 && Math.abs(current.top - clamped.top) < 0.5
      ? current : { ...current!, ...clamped });
  }, [projectHoverCard]);
  useEffect(() => {
    if (!projectHoverCard) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || projectCardRenamingRef.current) return;
      closeProjectHoverCard();
    };
    const onViewportChange = (event: Event) => {
      if (event.type === "scroll" && event.target instanceof Node && projectHoverCardRef.current?.contains(event.target)) return;
      if (!projectCardRenamingRef.current) {
        closeProjectHoverCard();
        return;
      }
      const anchor = projectHoverAnchorRef.current;
      if (!anchor) {
        closeProjectHoverCard();
        return;
      }
      const rect = projectHoverCardRef.current?.getBoundingClientRect();
      const next = computeProjectHoverPosition(anchor, rect?.width, rect?.height, true);
      if (!next) {
        closeProjectHoverCard();
        return;
      }
      setProjectHoverCard(current => current && Math.abs(current.left - next.left) < 0.5 && Math.abs(current.top - next.top) < 0.5
        ? current : { ...current!, ...next });
    };
    document.addEventListener("keydown", onEscape);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    return () => {
      document.removeEventListener("keydown", onEscape);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [projectHoverCard !== null]);

  const projectGroupKeys = [...pinnedProjectGroups, ...orderedProjectGroups].map(project => project.projectKey);
  const projectCollapseAction = projectGroupKeys.length === 0 ? null : {
    expanded: projectGroupKeys.some(key => !collapsedGroups.has(key)),
    label: projectGroupKeys.some(key => !collapsedGroups.has(key))
      ? formatMessage({ id: "sidebar.projects.collapseAll", defaultMessage: "Collapse all projects" })
      : formatMessage({ id: "sidebar.projects.expandAll", defaultMessage: "Expand all projects" }),
    onClick: () => setGroupsCollapsed(projectGroupKeys, projectGroupKeys.some(key => !collapsedGroups.has(key))),
  };
  const renderProjectOptions = (organizeOnly = false) => <SidebarSortMenu section="projects"
    triggerRef={projectOptionsTrigger} organizeOnly={organizeOnly} mode={projectSortMode}
    collapseAction={projectCollapseAction}
    onSelect={mode => { void selectSortMode("projects", mode); }} organizeMode={organizeMode} onSelectOrganize={selectOrganizeMode} />;
  const copyConversationLink = useCallback((id: string) => {
    void copyText(`minicode://conversation?conversation_id=${encodeURIComponent(id)}`, tr("复制深度链接"));
  }, [tr]);
  const setPinned = useCallback((id: string, pinned: boolean) => {
    void executePinWithUndo({
      conversationId: id,
      pinned,
      sendPinCommand: (command) => wsOutbox.sendClientCommandAwaitResult(command, command.type, { silent: true }),
      isSucceeded: wsOutbox.commandResultSucceeded,
      onError: (message) => pushToast(message, "error", 6000),
    }).catch((error) => {
      pushToast(error instanceof Error ? error.message : String(error), "error", 6000);
    });
  }, []);
  const setReadState = useCallback((id: string, hasUnreadTurn: boolean, expectedRevision?: string) => {
    void setThreadReadState(id, hasUnreadTurn, expectedRevision).then(result => {
      if (!wsOutbox.commandResultSucceeded(result)) pushToast(formatThreadReadStateError(result, tr), "error");
    }).catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"));
  }, [tr]);
  const moveToProject = useCallback(async (threads: ConversationMeta[], projectId: string,
    selected?: NonNullable<ReturnType<typeof captureSelectedChats>>) => {
    // d8d7.i checks all missing sources before moving anything. Assignment in
    // MiniCode only changes membership. It never grants access to a folder.
    const target = projectId ? recentWorkspaces.find(project => workspaceGroupIdentity(project.path) === projectId) : undefined;
    if (projectId && !target) return;
    const projectSources = (projects: typeof recentWorkspaces) => JSON.stringify(projects.map(project => [
      project.path, project.name, project.named, project.sourceFolders, project.managedWorkspaceRoot,
    ]));
    const sources = projectSources(recentWorkspaces);
    const sameProjects = () => {
      const live = useAppStore.getState().recentWorkspaces;
      return live === recentWorkspaces || projectSources(live) === sources;
    };
    const current = () => (!selected || selected.isCurrent()) && sameProjects();
    if (!threads.length || !current()) return;
    const missing = target ? threads.filter(chat => !chat.workspaceRoot || !projectOwnsWorkspace(target, chat.workspaceRoot)) : [];
    if (missing.length) {
      const isEn = locale === "en-US";
      const targetLabel = target?.name || workspaceDisplayName(projectId) || projectId;
      const folderCount = target?.sourceFolders?.length || 1;
      const title = threads.map(chat => chat.title || chat.id).join(isEn ? ", " : "、");
      const sourceLabel = [...new Set(threads.map(chat => chat.workspaceRoot ? workspaceDisplayName(chat.workspaceRoot)
        : (isEn ? "No project" : "未关联项目")))].join(isEn ? ", " : "、");
      const prompt = {
        title: isEn ? "Move conversation to project?" : "将对话移至项目？",
        message: isEn
          ? `Move "${title}" from "${sourceLabel}" to project "${targetLabel}"? (${projectId}, ${folderCount} source folder(s))`
          : `确认将「${title}」从「${sourceLabel}」移至项目「${targetLabel}」？（${projectId}，共 ${folderCount} 个来源文件夹）`,
        confirmLabel: isEn ? "Move to project" : "移至项目",
        cancelLabel: tr("取消"),
      };
      const confirmed = await showConfirm({ ...prompt, subscribe: useAppStore.subscribe, resolveOptions: () => current() ? prompt : null });
      if (!confirmed || !current()) return;
    }
    // The repository prepends each destination item. Removal keeps list order.
    for (const { id } of projectId ? [...threads].reverse() : threads) {
      // Earlier receipts can already have changed the assigned rows. Only
      // validate the owner and the original item still awaiting its write.
      const live = useAppStore.getState().conversations.find(chat => chat.id === id);
      if (!live || live.archived || !sameProjects() || (selected && (!selected.ownsContext() || !selected.ownsThread(id, live)))) return;
      if (!await runMenuCommand({ type: "conversation.project.set", conversation_id: id, project_id: projectId })) return;
    }
  }, [locale, recentWorkspaces, tr]);
  const setProject = useCallback((id: string, projectId: string) => {
    const thread = useAppStore.getState().conversations.find(item => item.id === id);
    if (thread) void moveToProject([thread], projectId);
  }, [moveToProject]);
  const getSelectedMenu = useCallback((ids: string[], target: ConversationMeta): SelectedChatMenu | undefined => {
    const selected = captureSelectedChats(ids);
    if (!selected) return;
    const { threads, isCurrent } = selected;
    const pinned = !!target.pinned, hasUnreadTurn = !!target.hasUnreadTurn;
    const local = currentSettingsHost().kind === "local" && threads.every(chat => (chat.environment ?? "local") === "local");
    const memberships = new Map(threads.map(chat => {
      const path = conversationWorkspacePath(resolveProject(chat));
      return [chat.id, path ? workspaceGroupIdentity(path) : ""];
    }));
    const membership = (chat: ConversationMeta) => memberships.get(chat.id) ?? "";
    const targets = local ? projectOptions.filter(project => threads.some(chat => membership(chat) !== project.id)) : [];
    const canRemoveProject = local && threads.every(chat => projectNameById.has(membership(chat)));
    const canMoveSection = isConnected && !!getWebSocket()?.sessionId;
    const firstSection = sectionByThread.get(ids[0]);
    const sameSection = (id: string) => sectionByThread.get(id) === currentSections.current.get(id);
    const canMove = (id: string) => isCurrent() && sameSection(id) && useAppStore.getState().isConnected;
    // h95v.n / w use the clicked row's operation, not a per-row toggle.
    return {
      ids, isCurrent, pinned, hasUnreadTurn,
      sectionOptions: sections,
      currentSection: ids.every(id => sectionByThread.get(id) === firstSection) ? firstSection : undefined,
      canRemoveFromSection: ids.some(id => sectionByThread.has(id)),
      onSectionChange: canMoveSection ? sectionId => {
        if (ids.every(canMove)) void moveChatsToSection(ids, sectionId, canMove);
      } : undefined,
      onNewSection: canMoveSection ? () => { void editSection({ threadIds: ids, isCurrent: () => ids.every(canMove) }); } : undefined,
      projectOptions: targets, canRemoveProject,
      onProjectChange: local ? projectId => {
        if (projectId ? !targets.some(option => option.id === projectId) : !canRemoveProject) return;
        void moveToProject(threads.filter(chat => membership(chat) !== projectId), projectId, selected);
      } : undefined,
      onPin: () => {
        if (!isCurrent()) return;
        for (const thread of threads) if (!!thread.pinned === pinned) setPinned(thread.id, !pinned);
      },
      onReadState: threads.every(canUpdateThreadReadState) ? () => {
        if (!isCurrent()) return;
        for (const thread of threads) setReadState(thread.id, !hasUnreadTurn, thread.readState?.revision);
      } : undefined,
      onArchive: () => { void archiveChats(selected); },
      onDelete: local ? selectedChatDeletion(selected) : undefined,
    };
  }, [archiveChats, editSection, isConnected, moveChatsToSection, moveToProject, resolveProject, projectNameById, projectOptions,
    sectionByThread, sections, setPinned, setReadState]);
  const copyConversationMarkdown = useCallback(async (id: string) => {
    const state = useAppStore.getState();
    const owner = state.conversations.find((conversation) => conversation.id === id)!;
    const captured = { id: owner.id, title: owner.title, workspaceRoot: owner.executionCwd || owner.worktreePath || owner.workspaceRoot || "",
      messages: state.getVisibleMessages(owner.id), historyPage: state.conversationHistoryPages[owner.id],
      sessionId: getWebSocket()?.sessionId ?? "", messageCount: owner.messageCount };
    try {
      const { loadConversationMarkdown } = await import("../chat/conversation-markdown");
      const markdown = await loadConversationMarkdown(captured);
      if (markdown !== null) await copyText(markdown, tr("复制为 Markdown"));
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [tr]);

  const startWorkspaceConversation = (projectKey: string, group: WorkspaceConversationGroup) => {
    const project = recentWorkspaces.find(project => project.path === group.path);
    const workspaceRoot = project ? projectExecutionRoot(project) : group.path;
    if (!workspaceRoot) return;
    if (collapsedGroupsRef.current.has(projectKey)) {
      const next = new Set(collapsedGroupsRef.current);
      next.delete(projectKey);
      collapsedGroupsRef.current = next;
      setCollapsedGroups(next);
      scheduleConversationUiStatePersist(next, listRef.current?.scrollTop ?? 0);
    }
    startConversationDraft({ bindWorkspace: true, workspaceRoot, appMode: "cowork" });
    onNavigate?.();
  };

  const renderSessionRow = useCallback((conversation: TreeConversation, scene = "project") => (
    <SessionRow
      key={`${scene}:${conversation.id}`}
      rowId={`${scene}:${conversation.id}`}
      recentRow={scene === "recent" && chatSortMode === "updated_at"
        && (conversation.environment ?? "local") === "local" && !pullRequestStatuses[conversation.id]?.pr}
      conversation={conversationsById.get(conversation.id) ?? conversation}
      sessionStatus={conversation.rowSessionStatus}
      active={`${scene}:${conversation.id}` === selectedRowIdRef.current && !archivedPreviewId}
      menuOpen={menuFor === `${scene}:${conversation.id}`}
      renaming={renaming === conversation.id && renamingRow === `${scene}:${conversation.id}`}
      renameValue={renaming === conversation.id ? renameValue : ""}
      waitingLabel={conversation.waitingLabel}
      waitingKind={conversation.waitingKind}
      waitingProgress={conversation.waitingProgress}
      hasError={conversation.hasError}
      hasDotUnread={dotUnreadConversationIds.has(conversation.id)}
      dictationPhase={
        dictationRowBadgeKey.startsWith(`${conversation.id}:`)
          ? (dictationRowBadgeKey.slice(conversation.id.length + 1) as "recording" | "transcribing" | "error")
          : null
      }
      onSwitch={handleSwitch}
      onSetMenuFor={setMenuFor}
      getSelectedMenu={getSelectedMenu}
      onStartRename={startRename}
      onInlineRename={renameConversationInline}
      onRenameFromMenu={renameConversationFromMenu}
      onCommitRename={commitRename}
      onCancelRename={cancelRename}
      onSetRenameValue={handleRenameValueChange}
      onArchive={archiveConversation}
      onFork={forkConversation}
      onDelete={deleteConversation}
      onCopyLink={copyConversationLink}
      onCopyMarkdown={copyConversationMarkdown}
      onHandoff={handoffWorktree}
      onCopy={copyConversationPath}
      onPin={setPinned} onReadState={setReadState} onProjectChange={setProject}
      projectOptions={projectOptions}
      sectionOptions={sections} currentSection={sectionByThread.get(conversation.id)} onSectionChange={moveToSection}
      onNewSection={isConnected ? createSectionForThread : undefined}
      pullRequest={pullRequestStatuses[conversation.id]?.pr}
      pullRequestStatus={pullRequestStatuses[conversation.id] ?? null}
      currentProject={projectMemberships.get(conversation.id) ?? ""}
      projectName={projectNameById.get(projectMemberships.get(conversation.id) ?? "")}
      projectAppearance={projectAppearanceById.get(projectMemberships.get(conversation.id) ?? "") ?? null}
      treeDepth={conversation.treeDepth}
    />
  ), [
    archiveConversation,
    archivedPreviewId,
    forkConversation,
    deleteConversation,
    cancelRename,
    copyConversationLink,
    copyConversationMarkdown,
    commitRename,
    conversationsById,
    chatSortMode,
    copyConversationPath,
    handleRenameValueChange,
    handleSwitch,
    getSelectedMenu,
    handoffWorktree,
    menuFor,
    renameValue,
    renaming,
    renamingRow,
    renameConversationFromMenu,
    renameConversationInline,
    startRename,
    setPinned, setReadState, setProject, projectOptions, projectMemberships, projectNameById, projectAppearanceById, sections, sectionByThread, pullRequestStatuses,
    moveToSection, createSectionForThread, isConnected, dotUnreadConversationIds, dictationRowBadgeKey,
  ]);

  // 946952 project list state: an error row with Retry replaces the empty
  // placeholder, and loading exposes aria-busy instead of "No projects".
  const projectsListLoading = recentWorkspacesStatus === "loading"
    || (!isConnected && recentWorkspacesStatus === "idle" && (connectionPhase === "connecting" || connectionPhase === "reconnecting"));
  const projectsListError = recentWorkspacesStatus === "error"
    || (!isConnected && Boolean(connectionError) && recentWorkspaces.length === 0);
  const retryProjectsList = () => {
    if (projectsListLoading) return;
    useAppStore.getState().setRecentWorkspacesStatus("loading");
    wsOutbox.sendClientCommand({ type: "workspace.recent" }, { silent: true });
  };
  const selectSortMode = async (scope: "projects" | "chats", mode: SidebarSortMode) => {
    const pending = { scope, mode };
    setPendingSortMode(pending);
    try {
      await runMenuCommand(scope === "projects"
        ? { type: "sidebar.sort.set", scope: "projects", mode,
            project_thread_seeds: Object.fromEntries([...pinnedProjectGroups, ...orderedProjectGroups].slice(0, 5).map(({ group, conversations: items }) =>
              [group.path, items.slice(0, 5).map(item => item.id)])) }
        : { type: "sidebar.sort.set", scope: "chats", mode });
    } finally { setPendingSortMode(current => current === pending ? null : current); }
  };
  const selectSectionSortMode = async (sectionId: string, mode: SidebarSortMode) => {
    const pending = { sectionId, mode };
    setPendingSectionSort(pending);
    try {
      await runMenuCommand({ type: "sidebar.sort.set", scope: "section", section_id: sectionId, mode });
    } finally { setPendingSectionSort(current => current === pending ? null : current); }
  };
  const renderActivityTask = (conversation: TreeConversation, group: string, binding?: SidebarDragBinding) => {
    const row = renderSessionRow(conversation, `activity-${group}`);
    return <div key={conversation.id} className="mc-sidebar-activity-task">
      {binding ? cloneElement(row, binding) : row}
      <ActivitySummary summary={conversation.summary} />
    </div>;
  };
  const renderPinnedRows = (items: TreeConversation[]) => <>
    <PinnedContentTabs />
    <PinnedConversationList conversations={items} renamingId={renaming}
      renderRow={(conversation, binding) => activityView ? renderActivityTask(conversation, "pinned", binding)
        : cloneElement(renderSessionRow(conversation, "pinned"), binding)}
      retainedIds={menuFor ? [menuFor.slice(menuFor.indexOf(":") + 1)] : []}
      onDragStart={() => setMenuFor(null)} onReorder={async (movedId, beforeId, visibleIds) => Boolean(await runMenuCommand({
        type: "conversation.pin.reorder", moved_conversation_id: movedId, before_conversation_id: beforeId, visible_conversation_ids: visibleIds,
      }))} />
  </>;
  const renderSortableThreads = (items: TreeConversation[], scope: "project" | "recent", projectId?: string) => {
    const projectKey = projectId === undefined ? undefined : workspaceGroupIdentity(projectId);
    const cursor = projectKey === undefined ? directory?.nextCursor : directory?.projectCursors[projectKey];
    const ariaLabel = scope === "project" ? tr("项目中的聊天") : tr("最近聊天");
    if (items.length === 0 && !cursor && loadingDirectory !== (projectKey ?? "recent")) {
      if (scope === "project") return <div role="list" aria-label={ariaLabel}>
        <div role="listitem" className="mc-workspace-empty">{tr("暂无聊天")}</div>
      </div>;
      return <div role="list" aria-label={ariaLabel}>
        <div role="listitem" style={sidebarEmptyRowStyle}>{tr("暂无聊天")}</div>
      </div>;
    }
    const byId = new Map(items.map(item => [item.id, item]));
    return <SidebarSortableList identifiers={items.map(item => item.id)} scope={scope}
      virtualize retainedIds={menuFor ? [menuFor.slice(menuFor.indexOf(":") + 1)] : []}
      ariaLabel={ariaLabel}
      reorderDisabled={(scope === "project" ? projectSortMode : chatSortMode) !== "manual" || pendingSortMode !== null} renamingId={renaming}
      renderRow={(identifier, binding) => cloneElement(renderSessionRow(byId.get(identifier)!, scope), binding)}
      renderOverlay={identifier => <SidebarThreadDragPreview title={byId.get(identifier)!.title} />}
      onDragStart={() => setMenuFor(null)} onReorder={async (movedId, beforeId, visibleIds) => Boolean(await runMenuCommand({
        type: projectId === undefined ? "sidebar.recent.reorder" : "sidebar.project.thread.reorder",
        ...(projectId === undefined ? {} : { project_id: projectId }),
        moved_conversation_id: movedId, before_conversation_id: beforeId, visible_conversation_ids: visibleIds,
      }))} />;
  };
  const activeProjectKey = useMemo(() => pendingConversationSwitchId || conversationId || !workingDirectory ? null
    : workspaceGroupIdentity(selectedWorkspaceProject(recentWorkspaces, workingDirectory, workingDirectory)?.path ?? workingDirectory),
  [recentWorkspaces, pendingConversationSwitchId, conversationId, workingDirectory]);
  const projectExpanded = (projectKey: string, _group: WorkspaceConversationGroup) => !collapsedGroups.has(projectKey);
  const renderWorkspaceHeader = (projectKey: string, group: WorkspaceConversationGroup, binding?: SidebarDragBinding, overlay = false) => (
    <div className="mc-workspace-group-header" data-active={projectKey === activeProjectKey ? "true" : undefined}
      onPointerEnter={overlay ? undefined : event => scheduleProjectHoverOpen(projectKey, event.currentTarget)}
      onPointerLeave={overlay ? undefined : scheduleProjectHoverClose}
      onMouseEnter={overlay ? undefined : event => scheduleProjectHoverOpen(projectKey, event.currentTarget)}
      onMouseLeave={overlay ? undefined : scheduleProjectHoverClose}
      onContextMenu={overlay ? undefined : event => {
        event.preventDefault();
        const contextAnchor = event.currentTarget.querySelector<HTMLElement>(".mc-workspace-group-toggle") ?? event.currentTarget;
        setWorkspaceMenu({ path: group.path, x: event.clientX, y: event.clientY, contextAnchor });
      }}
      onKeyDown={overlay ? undefined : event => {
        if (event.defaultPrevented || !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return;
        event.preventDefault();
        event.stopPropagation();
        const contextAnchor = event.target instanceof HTMLElement ? event.target : event.currentTarget;
        const bounds = contextAnchor.getBoundingClientRect();
        setWorkspaceMenu({ path: group.path, x: bounds.left, y: bounds.bottom, contextAnchor });
      }}>
      <button type="button" ref={binding?.dragActivatorRef} {...binding?.dragAttributes} aria-label={group.label}
        aria-expanded={projectExpanded(projectKey, group)} onClick={() => toggleGroup(projectKey)}
        className="mc-workspace-group-toggle" style={taskSectionHeaderStyle}>
        <span className="mc-workspace-folder-icon" aria-hidden="true">{recentWorkspaces.find(project => project.path === group.path)?.appearance
          ? <ProjectMarkerIcon appearance={recentWorkspaces.find(project => project.path === group.path)!.appearance} size={16} /> : !projectExpanded(projectKey, group)
          ? <Folder className="mc-workspace-folder-glyph" size={16} data-testid={`workspace-folder-closed-${projectKey}`} />
          : <FolderOpen className="mc-workspace-folder-glyph" size={16} data-testid={`workspace-folder-open-${projectKey}`} />}</span>
        <SidebarMarqueeText key={group.label} className="mc-workspace-label" title={group.path}>{group.label}</SidebarMarqueeText>
      </button>
      {!overlay && <div className="mc-workspace-actions" data-menu-open={workspaceMenu?.path === group.path || undefined}>
      <button type="button" className="mc-workspace-menu" aria-label={formatMessage({ id: "sidebarElectron.workspaceOptions" }, { folder: group.label })}
        aria-haspopup="menu" aria-expanded={workspaceMenu?.path === group.path}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.defaultPrevented || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
          event.preventDefault();
          event.stopPropagation();
          const bounds = event.currentTarget.getBoundingClientRect();
          setWorkspaceMenu({ path: group.path, x: bounds.left, y: bounds.bottom + 4, anchor: event.currentTarget,
            method: "keyboard", focusLast: event.key === "ArrowUp" });
        }}
        onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setWorkspaceMenu(workspaceMenu?.path === group.path ? null : { path: group.path, x: bounds.left, y: bounds.bottom + 4, anchor: event.currentTarget,
            method: event.detail === 0 ? "keyboard" : "pointer" });
        }}><MoreHorizontal size={14} aria-hidden="true" /></button>
      <button type="button" className="mc-workspace-new-session" aria-label={tr("在 {name} 中新建任务", { name: group.label })}
        title={tr("在 {name} 中新建任务", { name: group.label })} data-testid={`workspace-new-session-${projectKey}`}
        onClick={() => startWorkspaceConversation(projectKey, group)}><SquarePen size={14} aria-hidden="true" /></button>
      </div>}
    </div>
  );
  const renderWorkspaceGroup = (projectKey: string, group: WorkspaceConversationGroup, orderedConversations: TreeConversation[], binding?: SidebarDragBinding) => (
    <section aria-label={tr("工作区 {name}", { name: group.label })} style={taskSectionStyle}>
      {renderWorkspaceHeader(projectKey, group, binding)}
      <WorkspaceGroupBody expanded={projectExpanded(projectKey, group)}>
          {renderSortableThreads(expandedProjects.has(projectKey) ? orderedConversations : orderedConversations.slice(0, 5), "project", group.path)}
          {(orderedConversations.length > 5 || directory?.projectCursors[projectKey]) && <button type="button" className="mc-sidebar-more-recents mc-sidebar-more-project-sessions"
            disabled={loadingDirectory === projectKey} aria-expanded={expandedProjects.has(projectKey)}
            onClick={() => directory?.projectCursors[projectKey] ? void loadDirectoryPage(projectKey) : toggleProjectExpansion(projectKey)}>
            {expandedProjects.has(projectKey) && !directory?.projectCursors[projectKey] ? tr("收起") : tr("展开显示")}</button>}
      </WorkspaceGroupBody>
    </section>
  );
  const sectionThreads = async (section: SidebarSection) => {
    const itemKeys = Array.isArray(section.item_keys) ? section.item_keys : [];
    const identifiers = new Set(itemKeys.flatMap(key => key.startsWith("thread:")
      ? filtered.some(item => item.id === key.slice(7)) ? [key.slice(7)] : []
      : allProjectGroups.get(workspaceGroupIdentity(key.slice(8)))?.items.map(item => item.id) ?? []));
    const captured = new Map<string, ConversationMeta>(filtered.filter(item => identifiers.has(item.id)).map(item => [item.id, item]));
    if (directory) {
      const sessionId = getWebSocket()!.sessionId;
      for (const key of itemKeys.filter(item => item.startsWith("project:"))) {
        let cursor: string | null = null;
        do {
          const page = await fetchConversationDirectory({ sidebar_scope: "project", sidebar_project: workspaceGroupIdentity(key.slice(8)),
            limit: 100, cursor }, sessionId);
          if (getWebSocket()?.sessionId !== sessionId) throw new Error(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
          for (const item of page.data) captured.set(item.id, toConversationMeta(item));
          cursor = page.next_cursor;
        } while (cursor);
      }
    }
    return [...captured.values()];
  };
  const loadProjectThreads = useCallback(async (projectPath: string): Promise<ConversationMeta[]> => {
    const projectKey = workspaceGroupIdentity(projectPath);
    const group = allProjectGroups.get(projectKey);
    const captured = new Map<string, ConversationMeta>((group?.items ?? []).map(item => [item.id, item]));
    if (directory?.projectCursors[projectKey]) {
      const sessionId = getWebSocket()?.sessionId;
      if (!sessionId) throw new Error(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
      let cursor: string | null = directory.projectCursors[projectKey] ?? null;
      while (cursor) {
        const page = await fetchConversationDirectory({
          sidebar_scope: "project",
          sidebar_project: projectKey,
          limit: 100,
          cursor,
        }, sessionId);
        if (getWebSocket()?.sessionId !== sessionId) throw new Error(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
        for (const item of page.data) captured.set(item.id, toConversationMeta(item));
        cursor = page.next_cursor;
      }
    }
    return [...captured.values()];
  }, [allProjectGroups, directory, tr]);
  const projectGroupsById = new Map(allOrderedProjectGroups.map(group => [group.projectKey, group]));
  const renderProjectList = (groups: typeof allOrderedProjectGroups, label: string) => (
    <SidebarSortableList identifiers={groups.map(item => item.projectKey)} scope="projects" ariaLabel={label}
      onDragStart={() => { setMenuFor(null); setWorkspaceMenu(null); }}
      onReorder={async (movedId, beforeId, visibleIds) => Boolean(await runMenuCommand({ type: "sidebar.project.reorder",
        moved_project_id: projectGroupsById.get(movedId)!.group.path,
        before_project_id: beforeId === null ? null : projectGroupsById.get(beforeId)!.group.path,
        visible_project_ids: visibleIds.map(identifier => projectGroupsById.get(identifier)!.group.path),
      }))}
      renderOverlay={identifier => {
        const { projectKey, group } = projectGroupsById.get(identifier)!;
        return renderWorkspaceHeader(projectKey, group, undefined, true);
      }} renderRow={(identifier, binding) => {
        const { projectKey, group, conversations: orderedConversations } = projectGroupsById.get(identifier)!;
        return renderWorkspaceGroup(projectKey, group, orderedConversations, binding);
      }} />
  );
  const workspaceMenuGroup = workspaceMenu && allProjectGroups.get(workspaceGroupIdentity(workspaceMenu.path));
  const connectionGroups = useMemo(() => {
    if (organizeMode !== "connection") return [];
    type RemoteHostStatus = "connected" | "connecting" | "disconnected" | "ssh_authentication_paused" | "error";
    const activeRuntimeHost = window.__MINICODE_RUNTIME__?.remoteHost;
    const matchConnection = (hostKey: string, defaultLabel: string): RemoteDesktopConnection | undefined => {
      const rawId = hostKey.replace(/^remote:/, "").toLowerCase();
      const rawLabel = defaultLabel.toLowerCase();
      return remoteConnections.find((conn) =>
        conn.id.toLowerCase() === rawId
        || conn.displayName.toLowerCase() === rawLabel
        || (conn.alias && conn.alias.toLowerCase() === rawId)
        || (conn.sshHost && conn.sshHost.toLowerCase() === rawId)
        || (conn.distribution && conn.distribution.toLowerCase() === rawId),
      );
    };
    const grouped = new Map<string, {
      hostKey: string;
      connectionId?: string;
      label: string;
      isRemote: boolean;
      color: string;
      status: RemoteHostStatus | null;
      disconnectReason?: string | null;
      workspaceRoot?: string;
      items: TreeConversation[];
    }>();
    for (const item of filtered) {
      const { hostKey, defaultLabel, isRemote } = resolveConversationHostKey(item);
      const custom = remoteHostAppearances[hostKey];
      const existing = grouped.get(hostKey);
      const itemWorkspaceRoot = conversationWorkspacePath(item);
      if (existing) {
        existing.items.push({ ...item, treeDepth: 0 });
        if (!existing.workspaceRoot && itemWorkspaceRoot) existing.workspaceRoot = itemWorkspaceRoot;
      } else {
        const matchedConn = isRemote ? matchConnection(hostKey, defaultLabel) : undefined;
        const isCurrentRuntimeRemote = Boolean(
          isRemote && activeRuntimeHost && (
            activeRuntimeHost.id === matchedConn?.id
            || activeRuntimeHost.id === hostKey.replace(/^remote:/, "")
            || activeRuntimeHost.displayName === defaultLabel
          ),
        );
        const remoteStatus: RemoteHostStatus | null = !isRemote
          ? null
          : matchedConn?.status
            ? matchedConn.status
            : isCurrentRuntimeRemote
              ? (isConnected ? "connected" : "disconnected")
              : "disconnected";
        grouped.set(hostKey, {
          hostKey,
          connectionId: matchedConn?.id || (isCurrentRuntimeRemote ? activeRuntimeHost?.id : undefined),
          label: custom?.label?.trim() || matchedConn?.displayName || (isRemote ? defaultLabel : (locale === "en-US" ? "Local" : "本机")),
          isRemote,
          color: custom?.color || (isRemote ? "var(--accent-primary)" : "var(--state-success)"),
          status: remoteStatus,
          disconnectReason: matchedConn?.disconnectReason,
          workspaceRoot: itemWorkspaceRoot || undefined,
          items: [{ ...item, treeDepth: 0 }],
        });
      }
    }
    return [...grouped.values()].sort((a, b) => Number(a.isRemote) - Number(b.isRemote) || a.label.localeCompare(b.label));
  }, [organizeMode, filtered, remoteHostAppearances, remoteConnections, locale, isConnected]);
  const connectionGroupKeys = connectionGroups.map(group => `host:${group.hostKey}`);
  const connectionCollapseAction = connectionGroupKeys.length === 0 ? null : {
    expanded: connectionGroupKeys.some(key => !collapsedGroups.has(key)),
    label: connectionGroupKeys.some(key => !collapsedGroups.has(key))
      ? formatMessage({ id: "sidebar.connections.collapseAll", defaultMessage: "Collapse all connections" })
      : formatMessage({ id: "sidebar.connections.expandAll", defaultMessage: "Expand all connections" }),
    onClick: () => setGroupsCollapsed(connectionGroupKeys, connectionGroupKeys.some(key => !collapsedGroups.has(key))),
  };
  const visibleSections = useMemo(
    () => sections.filter(section => !recentsVisibleSections.hiddenSections.includes(section.id)),
    [sections, recentsVisibleSections.hiddenSections],
  );
  const isEn = locale === "en-US";
  // 509236 bQS8 sorts a custom section's chats by recency when its own
  // sidebar-custom-section-sort preference is updated_at (default manual).
  const sectionVisibleItemKeys = (section: SidebarSection) => {
    const keys = (Array.isArray(section.item_keys) ? section.item_keys : []).filter(key => key.startsWith("thread:")
      ? filtered.some(item => item.id === key.slice(7))
      : organizeMode !== "list" && [...allProjectGroups.values()].some(group => workspaceGroupIdentity(group.path) === workspaceGroupIdentity(key.slice(8))));
    if (sectionSortModeFor(section.id) !== "updated_at") return keys;
    const recencyOf = (key: string): number | undefined => {
      if (key.startsWith("thread:")) {
        const item = filtered.find(conversation => conversation.id === key.slice(7));
        const value = item ? Date.parse(item.updatedAt || "") : Number.NaN;
        return Number.isFinite(value) ? value : undefined;
      }
      if (key.startsWith("project:")) {
        const identity = workspaceGroupIdentity(key.slice(8));
        let latest: number | undefined;
        for (const item of filtered) {
          if (workspaceGroupIdentity(conversationWorkspacePath(item)) !== identity) continue;
          const value = Date.parse(item.updatedAt || "");
          if (Number.isFinite(value) && (latest === undefined || value > latest)) latest = value;
        }
        return latest;
      }
      return undefined;
    };
    const recency = new Map(keys.map(key => [key, recencyOf(key)]));
    return [...keys].sort((left, right) => {
      const a = recency.get(left);
      const b = recency.get(right);
      if (a === undefined && b === undefined) return 0;
      if (a === undefined) return 1;
      if (b === undefined) return -1;
      return b - a;
    });
  };

  return (
    <>
      {projectActionsHost && organizeMode !== "project" && createPortal(<>
        {renderProjectOptions(true)}
        {addProjectButton}
      </>, projectActionsHost)}
      {browserMediaEntries.length > 0 && (
        <div style={{ position: "relative", padding: "4px 8px 2px" }}>
          <button
            type="button"
            className="btn-ghost"
            data-testid="sidebar-browser-media-badge"
            aria-expanded={browserMediaOpen}
            onClick={() => setBrowserMediaOpen(open => !open)}
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              padding: "4px 8px",
              borderRadius: "var(--radius-md)",
              background: "var(--surface-soft)",
              fontSize: "var(--text-xs)",
              color: "var(--text-primary)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <Volume2 size={13} aria-hidden="true" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {isEn
                  ? `${browserMediaEntries.length} active browser media tab(s)`
                  : `${browserMediaEntries.length} 个后台浏览器媒体活动`}
              </span>
            </span>
          </button>
          {browserMediaOpen && (
            <div
              role="region"
              aria-label={isEn ? "Active browser media tabs" : "活跃浏览器媒体标签页"}
              style={{
                marginTop: 4,
                padding: 4,
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-raised)",
                display: "grid",
                gap: 2,
              }}
            >
              {browserMediaEntries.map((entry) => (
                <div key={`${entry.conversationId}:${entry.tabId}`} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ flex: 1, minWidth: 0, justifyContent: "flex-start", fontSize: "var(--text-xs)", padding: "4px 6px" }}
                    onClick={() => {
                      setBrowserMediaOpen(false);
                      if (entry.conversationId && entry.conversationId !== "__global__") {
                        requestConversationSwitch(entry.conversationId);
                      }
                      useAppStore.getState().setRightStackTab("browser");
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.title}</span>
                  </button>
                  <button
                    type="button"
                    className="mc-icon-button mc-icon-button-compact"
                    aria-label={entry.muted ? (isEn ? "Unmute tab" : "取消静音") : (isEn ? "Mute tab" : "静音")}
                    title={entry.muted ? (isEn ? "Unmute tab" : "取消静音") : (isEn ? "Mute tab" : "静音")}
                    onClick={() => window.dispatchEvent(new CustomEvent("browser:mute-media-tab", { detail: { tabId: entry.tabId } }))}
                  >
                    {entry.muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <SidebarThreadSelection.Provider value={threadSelection.selection}>
      <div
        ref={listRef}
        data-testid="conversation-list"
        data-sidebar-scroll
        onClickCapture={threadSelection.onClickCapture}
        style={sessionListWrapStyle}
        onScroll={handleConversationListScroll}
      >
        {!activityView && <SidebarSections sections={visibleSections} collapsed={collapsedGroups} onToggle={toggleGroup}
          onNew={beforeSectionId => { void editSection({ beforeSectionId }); }} onEdit={section => { void editSection({ section }); }}
          onRemove={id => { void removeSection(id); }}
          onRead={section => { void sectionThreads(section).then(threads => {
            for (const thread of threads) if (canUpdateThreadReadState(thread)) setReadState(thread.id, false, thread.readState?.revision);
          })
            .catch(error => pushToast(error instanceof Error ? error.message : String(error), "error")); }}
          onArchive={section => { void (async () => {
            try {
              const threads = await sectionThreads(section);
              const ids = threads
                .filter(thread => !thread.archived && thread.conversationType !== "side_chat" && !thread.attachedToThreadId)
                .map(thread => thread.id);
              if (ids.length === 0) return;
              await archiveChatGroup({ kind: "section", label: section.name, ids }, {
                isConnected: useAppStore.getState().isConnected,
                markPending: markArchivePending,
              });
            } catch (error) {
              pushToast(error instanceof Error ? error.message : String(error), "error");
            }
          })(); }}
          onNewChat={section => {
            startConversationDraft({ bindWorkspace: false, appMode: "cowork", sidebarSectionId: section.id });
          }}
          sectionSortMode={sectionSortModeFor}
          onSortChange={(section, mode) => { void selectSectionSortMode(section.id, mode); }}
          visibleItemKeys={sectionVisibleItemKeys}
          renderItem={(section, key, binding) => {
            if (key.startsWith("thread:")) {
              const item = filtered.find(conversation => conversation.id === key.slice(7));
              if (!item) return null;
              if (!binding) return <SidebarThreadDragPreview title={item.title} />;
              return cloneElement(renderSessionRow({ ...item, treeDepth: 0 }, `section-${section.id}`), {
                ...binding, onRemoveFromSection: () => moveToSection(item.id, null),
              });
            }
            if (organizeMode === "list") return null;
            const match = allOrderedProjectGroups.find(item => item.projectKey === workspaceGroupIdentity(key.slice(8)));
            return match ? renderWorkspaceGroup(match.projectKey, match.group, match.conversations, binding) : null;
          }} onReorder={async (section, moved, before, visible) => (await sectionAction("/sections/reorder", {
            section_id: section?.id ?? null, moved_id: moved, before_id: before, visible_ids: visible,
          })) !== undefined} onMoveAcrossSections={moveItemAcrossSections} />}
        {!activityView && recentsVisibleSections.pinned && (pinnedConversations.length > 0 || pinnedProjectGroups.length > 0 || hasPinnedContentTabs) && <SidebarSectionFrame heading="Pinned"
          label={formatMessage({ id: "sidebarElectron.pinnedThreads" })} className="mc-sidebar-pinned"
          collapsed={pinnedCollapsed} onToggle={() => toggleGroup("builtin:pinned")}
          onContextMenu={event => pinnedMenu.current?.(event)}
          actions={awaitingInventory && pinnedConversations.length > 0 ? null : <>
            {pinnedConversations.length > 0 && <SidebarSortMenu section="pinned" contextRef={pinnedMenu} mode={pinnedConversationSortMode}
              onSelect={mode => { void runMenuCommand({ type: "sidebar.sort.set", scope: "pinned", mode }); }} />}
            {projectlessChatButton("pinned")}
          </>}>
          {renderPinnedRows(pinnedConversations)}
          {pinnedProjectGroups.length > 0 && renderProjectList(pinnedProjectGroups, formatMessage({ id: "sidebarElectron.pinnedThreads" }))}
        </SidebarSectionFrame>}
        {!activityView && organizeMode === "project" && recentsVisibleSections.projects && <SidebarSectionFrame heading="Projects"
          label={formatMessage({ id: "sidebarElectron.projectsNavLink" })} collapsed={projectsCollapsed}
          onToggle={() => toggleGroup("builtin:projects")} actions={<>
            {renderProjectOptions()}
            {addProjectButton}
          </>}>
        {projectsListError && (
          <div role="status" aria-busy={projectsListLoading} className="mc-sidebar-projects-status" data-testid="sidebar-projects-error">
            <span>{formatMessage({ id: "sidebarElectron.projectsError", defaultMessage: "Can’t load projects" })}</span>
            <button type="button" className="btn-ghost mc-sidebar-projects-retry" disabled={projectsListLoading}
              data-testid="sidebar-projects-retry" onClick={retryProjectsList}>
              {formatMessage({ id: "sidebarElectron.projectsRetry", defaultMessage: "Retry" })}
            </button>
          </div>
        )}
        {orderedProjectGroups.length === 0
          ? projectsListError ? null : projectsListLoading
            ? <div role="status" aria-busy="true" className="mc-sidebar-projects-status" data-testid="sidebar-projects-loading">
                <LoaderCircle size={12} aria-hidden="true" />{tr("正在加载项目…")}
              </div>
            : <div role="list" aria-label={tr("项目顺序")}><div role="listitem" style={sidebarEmptyRowStyle}>{tr("暂无项目")}</div></div>
          : renderProjectList(orderedProjectGroups, tr("项目顺序"))}
        </SidebarSectionFrame>}


        {!activityView && organizeMode === "connection" && <SidebarSectionFrame heading="Connections"
          label={formatMessage({ id: "sidebarElectron.connectionsNavLink" })} collapsed={projectsCollapsed}
          onToggle={() => toggleGroup("builtin:projects")} actions={<>
            <SidebarSortMenu section="connections" mode={chatSortMode} onSelect={mode => { void selectSortMode("chats", mode); }}
              collapseAction={connectionCollapseAction}
              organizeMode={organizeMode} onSelectOrganize={selectOrganizeMode} />
            {!projectActionsHost && addProjectButton}
          </>}>
          {connectionGroups.map((hostGroup) => {
            const hostCollapsed = collapsedGroups.has(`host:${hostGroup.hostKey}`);
            const remoteDisconnected = hostGroup.isRemote && hostGroup.status !== null && hostGroup.status !== "connected" && hostGroup.status !== "connecting";
            const remoteStatusLabel = hostGroup.status === "connected"
              ? (isEn ? "Connected" : "已连接")
              : hostGroup.status === "connecting"
                ? (isEn ? "Connecting…" : "连接中…")
                : hostGroup.status === "ssh_authentication_paused"
                  ? (isEn ? "Auth required" : "等待认证")
                  : hostGroup.status === "error"
                    ? (isEn ? "Error" : "异常")
                    : (isEn ? "Disconnected" : "已断开");
            const remoteStatusColor = hostGroup.status === "connected"
              ? "var(--state-success)"
              : hostGroup.status === "error"
                ? "var(--state-danger)"
                : "var(--state-warning)";
            return (
              <section key={hostGroup.hostKey} aria-label={hostGroup.label} style={taskSectionStyle} data-testid={`connection-group-${hostGroup.hostKey}`}>
                <div className="mc-workspace-group-header">
                  <button type="button" className="mc-workspace-group-toggle" style={taskSectionHeaderStyle} aria-expanded={!hostCollapsed} onClick={() => toggleGroup(`host:${hostGroup.hostKey}`)}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: hostGroup.color, flexShrink: 0 }} />
                      {hostGroup.isRemote ? <Globe size={14} aria-hidden="true" /> : <Laptop size={14} aria-hidden="true" />}
                      <span className="mc-workspace-label">{hostGroup.label}</span>
                    </span>
                    {hostGroup.isRemote && hostGroup.status && (
                      <span
                        data-testid={`connection-status-${hostGroup.hostKey}`}
                        title={hostGroup.disconnectReason || undefined}
                        style={{ marginLeft: "auto", fontSize: "10px", color: remoteStatusColor, paddingRight: 4 }}
                      >
                        {remoteStatusLabel}
                      </span>
                    )}
                  </button>
                  <div className="mc-workspace-actions">
                    {remoteDisconnected && (
                      <button
                        type="button"
                        className="mc-workspace-menu"
                        data-testid={`reconnect-host-${hostGroup.hostKey}`}
                        aria-label={isEn ? `Reconnect ${hostGroup.label}` : `重连 ${hostGroup.label}`}
                        title={isEn ? `Reconnect ${hostGroup.label}` : `重连 ${hostGroup.label}`}
                        onClick={() => {
                          const connApi = desktop()?.connections;
                          if (hostGroup.connectionId && connApi?.connect) {
                            void connApi.connect(hostGroup.connectionId).catch((err) => {
                              pushToast(err instanceof Error ? err.message : String(err), "error");
                            });
                          } else {
                            (getWebSocket() as { reconnect?: () => void } | null)?.reconnect?.();
                          }
                        }}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="mc-workspace-menu"
                      aria-label={isEn ? `Edit host ${hostGroup.label}` : `编辑主机 ${hostGroup.label}`}
                      title={isEn ? "Edit host name & color" : "编辑主机名称与配色"}
                      onClick={() => setEditingRemoteHost({ hostKey: hostGroup.hostKey, label: hostGroup.label, color: hostGroup.color })}
                    >
                      <Settings size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="mc-workspace-new-session"
                      aria-label={isEn ? `New chat on ${hostGroup.label}` : `在 ${hostGroup.label} 新建聊天`}
                      onClick={() => {
                        const activeRuntimeHostId = window.__MINICODE_RUNTIME__?.remoteHost?.id;
                        const connApi = desktop()?.connections;
                        if (hostGroup.isRemote && hostGroup.connectionId && hostGroup.connectionId !== activeRuntimeHostId && connApi?.open) {
                          void connApi.open(hostGroup.connectionId).catch((err) => {
                            pushToast(err instanceof Error ? err.message : String(err), "error");
                          });
                        }
                        startExtendedConversationDraft({
                          bindWorkspace: Boolean(hostGroup.workspaceRoot),
                          ...(hostGroup.workspaceRoot ? { workspaceRoot: hostGroup.workspaceRoot } : {}),
                          appMode: "cowork",
                          ...(hostGroup.isRemote ? { remoteHostId: hostGroup.connectionId || hostGroup.hostKey.replace(/^remote:/, "") } : {}),
                        });
                        onNavigate?.();
                      }}
                    >
                      <SquarePen size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <WorkspaceGroupBody expanded={!hostCollapsed}>
                  <div className="mc-sidebar-recent-list">
                    {hostGroup.items.map(item => renderSessionRow(item, `host-${hostGroup.hostKey}`))}
                  </div>
                </WorkspaceGroupBody>
              </section>
            );
          })}
        </SidebarSectionFrame>}

        {activityView && <div className="mc-sidebar-activity-list">
          {activityGroups.map((group, index) => (
            // Keep one menu owner through display changes, even if the first group changes.
            <section key={index === 0 ? "activity-first" : group.key} aria-label={group.label} className="mc-sidebar-activity-group"
              {...group.key === "pinned" && sidebarSectionAttributes("Pinned", pinnedCollapsed)}>
              <div className="mc-sidebar-activity-heading" data-sidebar-sticky-heading="true"
                data-testid={index === 0 ? "sidebar-activity-heading" : undefined}>
                {group.key === "pinned"
                  ? <SidebarSectionToggle label={group.label} collapsed={pinnedCollapsed} onToggle={() => toggleGroup("builtin:pinned")} />
                  : <span className="mc-sidebar-project-label">{group.label}</span>}
                {index === 0 && <ActivityViewOptions options={activityOptions} onChange={changeActivityOptions} onRefresh={refreshActivity}
                  hasReadPriority={hasReadPriority} canMarkAllRead={activityUnread.length > 0} canArchive={activityPriority.length > 0 && pendingArchives.size === 0}
                  onMarkAllRead={() => { for (const conversation of activityUnread) setReadState(conversation.id, false, conversation.readState?.revision); }}
                  onArchive={() => { void archiveChats({ priority: activityPriority }); }} />}
              </div>
              <div className="mc-sidebar-activity-content" key={group.key}>
                <div className="mc-sidebar-activity-clip"><div className="mc-sidebar-activity-rows">
                  {group.key === "priority" && !group.items.length && <div className="mc-sidebar-activity-empty">{tr("暂无需要关注的聊天")}</div>}
                  {group.key === "pinned" ? !pinnedCollapsed && renderPinnedRows(group.items)
                    : group.items.map(conversation => renderActivityTask(conversation, group.key))}
                </div></div>
              </div>
            </section>
          ))}
          {loadingDirectory === null && (activityCount > activityLimit || activityCursor) &&
            <ActivityListEnd key={activityLimit + ":" + (activityCursor ?? "")} onLoad={loadMoreActivity} />}
        </div>}
        {!activityView && showsRecents && <SidebarSectionFrame heading={showArchivedChats ? "Archived" : "Recents"}
          label={formatMessage({ id: showArchivedChats ? "sidebar.recents.filterArchived" : "sidebarElectron.chatGptWork.recents" })}
          className="mc-sidebar-recents"
          collapsed={recentsCollapsed} onToggle={() => toggleGroup("builtin:recents")}
          actions={<>
            <SidebarSortMenu section="chats" mode={chatSortMode} onSelect={mode => { void selectSortMode("chats", mode); }} organizeMode={organizeMode} onSelectOrganize={selectOrganizeMode}
              showProjectChats={showProjectChats} onToggleProjectChats={toggleProjectChats}
              showArchivedChats={showArchivedChats} onToggleArchivedChats={() => setShowArchivedChats(current => !current)}
              showScheduledRuns={showScheduledRuns} onToggleScheduledRuns={toggleScheduledRuns}
              visibleSections={recentsVisibleSections} customSections={sections.map(section => ({ id: section.id, name: section.name }))}
              onToggleSection={toggleRecentsSection} onToggleCustomSection={toggleCustomSectionVisible}
              onNewSection={() => { void editSection(); }} />
            {!projectActionsHost && organizeMode === "list" && addProjectButton}
            {projectlessChatButton()}
          </>}>
          {showArchivedChats ? <SidebarArchivedChats
            showProjectChats={organizeMode !== "project" || showProjectChats}
            projects={sidebarProjects}
            onNavigate={onNavigate}
          /> : <>
            <div className="mc-sidebar-recent-list">{renderSortableThreads(recentConversations, "recent")}</div>
            {(recentCandidates.length > recentLimit || directory?.nextCursor) && <button type="button" className="mc-sidebar-more-recents" disabled={loadingDirectory === "recent"} onClick={showMoreRecent}>{tr("显示更多")}</button>}
          </>}
        </SidebarSectionFrame>}
      </div>
      </SidebarThreadSelection.Provider>
      {workspaceMenu && workspaceMenuGroup && <ProjectContextMenu path={workspaceMenu.path} chats={workspaceMenuGroup.items}
        loadAllChats={() => loadProjectThreads(workspaceMenu.path)} position={workspaceMenu} anchor={workspaceMenu.anchor}
        contextAnchor={workspaceMenu.contextAnchor} openMethod={workspaceMenu.method} focusLast={workspaceMenu.focusLast} onClose={() => setWorkspaceMenu(null)}
        sections={sections}
        onSectionChange={sectionId => { void sectionAction("/sections/move", { kind: "project", id: workspaceMenu.path, section_id: sectionId }); }}
        onNewSection={() => { void editSection({ projectPath: workspaceMenu.path }); }} />}
      {projectHoverCard && (() => {
        const projectHoverKey = projectHoverCard.projectKey;
        const hoverGroup = allProjectGroups.get(projectHoverKey);
        if (!hoverGroup) return null;
        const hoverProject = recentWorkspaces.find(item => workspaceGroupIdentity(item.path) === projectHoverKey);
        const hoverConversations = projectConversations.filter(conversation => (
          (hoverProject && projectOwnsConversation(hoverProject, conversation))
          || projectMemberships.get(conversation.id) === projectHoverKey
        ));
        const hoverActiveCount = hoverConversations.filter(conversation => isConversationRunning({
          conversationId: conversation.id,
          activeConversationId: conversationId,
          activeIsStreaming: isStreaming,
          conversationStreaming,
        })).length;
        const hoverUnreadCount = hoverConversations.filter(conversation => conversation.hasUnreadTurn).length;
        const hoverWaitingCount = hoverConversations.filter(conversation => conversation.sessionStatus === "waiting").length;
        const hoverPrimaryFolder = hoverProject ? projectExecutionRoot(hoverProject) : hoverGroup.path;
        const hoverSourceFolders = hoverProject ? projectWorkspaceRoots(hoverProject) : [hoverGroup.path];
        return <SidebarProjectHoverCard
          cardRef={projectHoverCardRef}
          left={projectHoverCard.left}
          top={projectHoverCard.top}
          label={hoverGroup.label}
          path={hoverGroup.path}
          totalCount={hoverConversations.length}
          activeCount={hoverActiveCount}
          unreadCount={hoverUnreadCount}
          waitingCount={hoverWaitingCount}
          primaryFolder={hoverPrimaryFolder}
          sourceFolders={hoverSourceFolders}
          canRename={Boolean(hoverProject?.named)}
          pinned={pinnedProjectKeys.has(projectHoverKey)}
          renaming={projectCardRenaming}
          renameValue={projectCardRenameValue}
          onRenameValueChange={setProjectCardRenameValue}
          onStartRename={() => {
            keepProjectHoverOpen();
            setProjectCardRenameValue(hoverGroup.label);
            projectCardRenamingRef.current = true;
            setProjectCardRenaming(true);
          }}
          onCancelRename={() => {
            setProjectCardRenameValue(hoverGroup.label);
            projectCardRenamingRef.current = false;
            setProjectCardRenaming(false);
          }}
          onKeepOpen={keepProjectHoverOpen}
          onScheduleClose={scheduleProjectHoverClose}
          onClose={closeProjectHoverCard}
        />;
      })()}
      {editingRemoteHost && (
        <Suspense fallback={null}>
          <SidebarRemoteHostEditorModal
            hostKey={editingRemoteHost.hostKey}
            label={editingRemoteHost.label}
            color={editingRemoteHost.color}
            swatches={REMOTE_HOST_COLOR_SWATCHES}
            onLabelChange={(label) => setEditingRemoteHost({ ...editingRemoteHost, label })}
            onColorChange={(color) => setEditingRemoteHost({ ...editingRemoteHost, color })}
            onClose={() => setEditingRemoteHost(null)}
            onSave={() => {
              const next = {
                ...remoteHostAppearances,
                [editingRemoteHost.hostKey]: {
                  label: editingRemoteHost.label.trim() || editingRemoteHost.hostKey,
                  color: editingRemoteHost.color,
                },
              };
              setRemoteHostAppearances(next);
              writeRemoteHostAppearances(next);
              setEditingRemoteHost(null);
              pushToast(isEn ? "Updated remote host appearance" : "已更新远程主机名称与识别色", "success");
            }}
          />
        </Suspense>
      )}
    </>
  );
});

const taskSectionStyle: React.CSSProperties = {
  display: "grid",
  gap: 1,
  minWidth: 0,
};

const taskSectionHeaderStyle: React.CSSProperties = {
  width: "100%",
  minHeight: "var(--mc-sidebar-row-height)",
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "0 0 0 8px",
  border: 0,
  borderRadius: "var(--radius-sm, 6px)",
  background: "transparent",
  color: "var(--text-primary)",
  cursor: "pointer",
  fontFamily: "var(--font-ui)",
  fontSize: "calc(14px * var(--app-text-scale))",
  fontWeight: "var(--font-ui-weight)",
  lineHeight: 1.5,
  textAlign: "left",
};

const taskSectionBodyStyle: React.CSSProperties = {
  display: "grid",
  gap: 1,
  minWidth: 0,
  paddingLeft: 0,
};

const sidebarEmptyRowStyle: React.CSSProperties = {
  padding: "8px",
  fontFamily: "var(--font-ui)",
  fontSize: "var(--text-sm)",
  lineHeight: 1.5,
  color: "var(--text-muted)",
  opacity: 0.5,
};

function WorkspaceGroupBody({ expanded, children }: { expanded: boolean; children: ReactNode }) {
  const { mounted, element } = useProcessDisclosure(expanded);
  return mounted ? <div ref={element} className="mc-workspace-group-body">
    <div className="mc-workspace-group-body-inner" style={taskSectionBodyStyle}>{children}</div>
  </div> : null;
}
