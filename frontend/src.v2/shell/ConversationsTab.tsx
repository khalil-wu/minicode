import { useI18n } from "../i18n";
import { cloneElement, lazy, memo, Suspense, type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  Archive,
  Folder,
  FolderOpen,
  Globe,
  Laptop,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Settings,
  SquarePen,
  Volume2,
  VolumeX,
  X,
} from "../lib/icons";
import { desktop, type RemoteDesktopConnection } from "../desktop/runtime";
import { dictationController } from "../composer/dictation-controller";
import { startExtendedConversationDraft } from "../stores/conversation-drafts";
import { projectSourceFolders } from "../lib/project-registry";
import { getGlobalBrowserMediaActivities, subscribeGlobalBrowserMediaActivities, type BrowserMediaActivityEntry } from "../stores/browser-workbench";

const SidebarProjectHoverCard = lazy(() =>
  import("./SidebarSecondaryOverlays").then((m) => ({ default: m.SidebarProjectHoverCard })),
);
const SidebarRemoteHostEditorModal = lazy(() =>
  import("./SidebarSecondaryOverlays").then((m) => ({ default: m.SidebarRemoteHostEditorModal })),
);
import { useAppStore } from "../stores";
import type { AgentProgressEntry, AppStore, ChatMessage, ConversationMeta } from "../stores/types";
import type { ClientCommand, CommandResultEvent } from "../protocol/events";
import { showConfirm, showPrompt } from "../overlays/DialogService";
import { copyText } from "../lib/clipboard";
import * as wsOutbox from "../protocol/ws-outbox";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { runtimePendingUserActionLabels } from "../lib/runtime-session";
import { SessionRow, type SessionRowWaitingKind } from "./SessionRow";
import { useProcessDisclosure } from "../agent-loop/components/useProcessDisclosure";
import { useThreadPullRequestStatuses } from "./ThreadPullRequestBadge";
import { PinnedConversationList } from "./PinnedConversationList";
import { PinnedWorkspaceFiles } from "./WorkspaceFileTabs";
import { SidebarSortableList, type SidebarDragBinding } from "./SidebarSortableList";
import { SidebarSortMenu, type SidebarOrganizeMode, type SidebarSortMode } from "./SidebarSortMenu";
import { orderSidebarItems } from "./sidebarOrder";
import {
  sessionListWrapStyle,
} from "./sidebarStyles";
import { isConversationRunning } from "./sessionStatus";
import { readableToolLabel } from "../chat/toolDisplayName";
import { pushToast } from "../overlays/ToastContainer";
import { safeJsonParse } from "../lib/safe-parse";
import { ProjectContextMenu } from "../workspace/ProjectContextMenu";
import { projectExecutionRoot, projectOwnsWorkspace } from "../lib/project-registry";
import { ProjectMarkerIcon } from "../components/ProjectMarker";
import { fromMarkdown, markdownNodeText } from "../lib/markdown";
import { setConversationArchived } from "../chat/archiveConversation";
import { useDotUnreadConversationIds } from "../chat/completionNotifications";
import { dispatchQueuedMessageHistory, recordAppUndo } from "../composer/queued-message-undo";
import { executeArchiveWithUndo, executePinWithUndo } from "../lib/thread-undo";
import { EraserBadge } from "../lib/codex-source-icons";
import { ActivityViewOptions, readActivityViewOptions, writeActivityViewOptions, type ActivityViewOptionsState } from "./ActivityViewOptions";
import { getWebSocket } from "../hooks/useWebSocket";
import { useSidebarSections, type SidebarSection } from "../protocol/thread-metadata";
import { SidebarSectionFrame, SidebarSections } from "./SidebarSections";
import { SidebarMarqueeText } from "./SidebarMarqueeText";
import { handoffConversationWorktree } from "../lib/handoff-worktree";
import { fetchConversationDirectory, publishDirectoryPage } from "../protocol/conversation-directory";
import { formatThreadReadStateError, setThreadReadState } from "../chat/threadReadState";
import { toConversationMeta } from "../chat/sessionEvents";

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

const REMOTE_HOST_APPEARANCE_KEY = "minicode:remote-host-appearance:v1";
const REMOTE_HOST_COLOR_SWATCHES = ["#339cff", "#40c977", "#f59e0b", "#ef4444", "#a855f7", "#ec4899", "#14b8a6", "#64748b"] as const;
const ARCHIVE_SUGGESTION_WINDOW_MS = 120_000;
const ARCHIVE_SUGGESTION_THRESHOLD = 3;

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
    if (conv.archived) continue;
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
  activityView: activityViewProp = false,
  onExitActivityView,
  onAttentionChange,
}: {
  conversationId: string;
  onNavigate?: () => void;
  onSetConfirmDialog: (dialog: { title: string; message: string; confirmLabel: string; danger?: boolean; onConfirm: () => void }) => void;
  showRecent?: boolean;
  activityView?: boolean;
  onExitActivityView?: () => void;
  onAttentionChange?: (needsAttention: boolean) => void;
}) {
  const { t: tr, locale } = useI18n();
  const [localActivityOverride, setLocalActivityOverride] = useState<boolean | null>(null);
  useEffect(() => {
    setLocalActivityOverride(null);
  }, [activityViewProp]);
  const activityView = localActivityOverride ?? activityViewProp;
  useEffect(() => {
    const onToggleActivity = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      setLocalActivityOverride((prev) => !(prev ?? activityViewProp));
    };
    window.addEventListener("sidebar:toggle-activity-view", onToggleActivity);
    return () => window.removeEventListener("sidebar:toggle-activity-view", onToggleActivity);
  }, [activityViewProp]);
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
  const conversations = useAppStore((s) => s.conversations);
  const directory = useAppStore(s => s.conversationDirectory);
  const [loadingDirectory, setLoadingDirectory] = useState<string | null>(null);
  const pinnedConversationIds = useAppStore((s) => s.pinnedConversationIds);
  const hasPinnedFiles = useAppStore(s => s.workspaceFileTabs.some(tab => tab.pinned));
  const pinnedConversationSortMode = useAppStore((s) => s.pinnedConversationSortMode);
  const sidebarOrder = useAppStore((s) => s.sidebarOrder);
  const [pendingSortMode, setPendingSortMode] = useState<{ mode: SidebarSortMode } | null>(null);
  const sidebarSortMode: SidebarSortMode = pendingSortMode?.mode ?? sidebarOrder?.sort_mode ?? "updated_at";
  const [organizeMode, setOrganizeMode] = useState<SidebarOrganizeMode>(() => {
    try {
      const saved = localStorage.getItem("minicode.sidebar.organizeMode");
      if (saved === "list" || saved === "connection" || saved === "project") return saved;
      return "project";
    } catch {
      return "project";
    }
  });
  const [remoteHostAppearances, setRemoteHostAppearances] = useState<Record<string, RemoteHostAppearance>>(readRemoteHostAppearances);
  const [editingRemoteHost, setEditingRemoteHost] = useState<{ hostKey: string; label: string; color: string } | null>(null);
  const [browserMediaEntries, setBrowserMediaEntries] = useState<BrowserMediaActivityEntry[]>(getGlobalBrowserMediaActivities);
  const [browserMediaOpen, setBrowserMediaOpen] = useState(false);
  useEffect(() => subscribeGlobalBrowserMediaActivities(() => {
    setBrowserMediaEntries(getGlobalBrowserMediaActivities());
  }), []);
  const [projectHoverCard, setProjectHoverCard] = useState<{ projectKey: string; path: string; left: number; top: number } | null>(null);
  const [projectHoverRenaming, setProjectHoverRenaming] = useState(false);
  const [projectHoverRenameValue, setProjectHoverRenameValue] = useState("");
  const projectHoverTimerRef = useRef<number | null>(null);
  const projectHoverCloseTimerRef = useRef<number | null>(null);
  const archiveStreakRef = useRef<{ groupKey: string; groupLabel: string; timestamps: number[] }>({ groupKey: "", groupLabel: "", timestamps: [] });
  const [archiveSuggestion, setArchiveSuggestion] = useState<{ groupKey: string; groupLabel: string; remainingIds: string[] } | null>(null);
  const selectOrganizeMode = useCallback((mode: SidebarOrganizeMode) => {
    setOrganizeMode(mode);
    try {
      localStorage.setItem("minicode.sidebar.organizeMode", mode);
    } catch { /* Storage can be unavailable in hardened renderer contexts. */ }
  }, []);
  const recentWorkspaces = useAppStore((s) => s.recentWorkspaces);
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
  const [workspaceMenu, setWorkspaceMenu] = useState<{ path: string; x: number; y: number; anchor?: HTMLElement } | null>(null);
  const { sections, mutate: mutateSections } = useSidebarSections();
  const dotUnreadConversationIds = useDotUnreadConversationIds();
  const sectionByThread = useMemo(() => new Map(sections.flatMap(section => section.item_keys.filter(key => key.startsWith("thread:")).map(key => [key.slice(7), section.id] as const))), [sections]);
  const sectionProjectKeys = useMemo(() => new Set(sections.flatMap(section => section.item_keys.filter(key => key.startsWith("project:")).map(key => workspaceGroupIdentity(key.slice(8))))), [sections]);
  const sectionAction = useCallback(async (path: string, body?: unknown, method?: string) => {
    try { return await mutateSections(path, body, method); }
    catch (error) { pushToast(String(error), "error"); return undefined; }
  }, [mutateSections]);
  const undoActionToast = useCallback((id: string) => ({
    id,
    label: locale === "en-US" ? "Undo" : "撤销",
    onClick: () => { dispatchQueuedMessageHistory("undo"); },
  }), [locale]);
  const editSection = useCallback(async (section?: SidebarSection, threadId?: string) => {
    const name = await showPrompt({ title: tr(section ? "编辑分组" : "新建分组"), message: tr("按你的方式组织聊天和项目"),
      defaultValue: section?.name ?? "", placeholder: tr("分组名称"), allowEmpty: !section,
      confirmLabel: tr(section ? "保存" : "创建分组") });
    if (name === null) return;
    const isEn = locale === "en-US";
    const resolvedName = name.trim() || tr("新建分组");
    try {
      const previousSectionId = threadId ? (sectionByThread.get(threadId) ?? null) : null;
      const result = await mutateSections<{ section: SidebarSection }>(section ? `/sections/${section.id}` : "/sections",
        { name: resolvedName, ...(!section && threadId && previousSectionId
          ? { after_section_id: previousSectionId } : {}) }, section ? "PATCH" : "POST");
      if (threadId) await mutateSections("/sections/move", { kind: "thread", id: threadId, section_id: result.section.id });
      if (section) {
        const previousName = section.name;
        if (previousName !== resolvedName) {
          recordAppUndo({
            ownerId: `section:rename:${section.id}`,
            expiresAfterMs: 60_000,
            switchToOwnerOnRestore: false,
            undoToast: isEn ? `Restored section "${previousName}"` : `已恢复分组名称「${previousName}」`,
            redoToast: isEn ? `Renamed section to "${resolvedName}"` : `已重命名分组为「${resolvedName}」`,
            undo: async () => { await mutateSections(`/sections/${section.id}`, { name: previousName }, "PATCH"); },
            redo: async () => { await mutateSections(`/sections/${section.id}`, { name: resolvedName }, "PATCH"); },
          });
        }
      } else if (result?.section?.id) {
        let currentSectionId = result.section.id;
        const afterSectionId = threadId && previousSectionId ? previousSectionId : undefined;
        recordAppUndo({
          ownerId: `section:create:${currentSectionId}`,
          expiresAfterMs: 60_000,
          switchToOwnerOnRestore: false,
          undoToast: isEn ? `Removed section "${resolvedName}"` : `已撤销新建分组「${resolvedName}」`,
          redoToast: isEn ? `Recreated section "${resolvedName}"` : `已重新创建分组「${resolvedName}」`,
          undo: async () => {
            if (threadId) {
              await mutateSections("/sections/move", { kind: "thread", id: threadId, section_id: previousSectionId });
            }
            await mutateSections(`/sections/${currentSectionId}`, undefined, "DELETE");
          },
          redo: async () => {
            const recreated = await mutateSections<{ section: SidebarSection }>("/sections", {
              name: resolvedName,
              ...(afterSectionId ? { after_section_id: afterSectionId } : {}),
            }, "POST");
            currentSectionId = recreated.section.id;
            if (threadId) {
              await mutateSections("/sections/move", { kind: "thread", id: threadId, section_id: currentSectionId });
            }
          },
        });
      }
    } catch (error) { pushToast(String(error), "error"); }
  }, [locale, mutateSections, sectionByThread, tr]);
  const removeSection = useCallback(async (id: string) => {
    const index = sections.findIndex(item => item.id === id);
    const snapshot = index >= 0 ? sections[index] : null;
    const afterSectionId = index > 0 ? sections[index - 1]?.id ?? null : null;
    const removed = await sectionAction(`/sections/${id}`, undefined, "DELETE");
    if (removed === undefined || !snapshot) return;
    const isEn = locale === "en-US";
    let restoredSectionId: string | null = null;
    recordAppUndo({
      ownerId: `section:delete:${snapshot.id}`,
      expiresAfterMs: 60_000,
      switchToOwnerOnRestore: false,
      undoToast: isEn ? `Restored section "${snapshot.name}"` : `已恢复分组「${snapshot.name}」`,
      redoToast: isEn ? `Removed section "${snapshot.name}"` : `已重新移除分组「${snapshot.name}」`,
      undo: async () => {
        const created = await mutateSections<{ section: SidebarSection }>("/sections", {
          name: snapshot.name,
          ...(snapshot.appearance ? { appearance: snapshot.appearance } : {}),
          ...(afterSectionId ? { after_section_id: afterSectionId } : {}),
        }, "POST");
        restoredSectionId = created.section.id;
        for (const itemKey of snapshot.item_keys) {
          if (itemKey.startsWith("thread:")) {
            await mutateSections("/sections/move", { kind: "thread", id: itemKey.slice(7), section_id: restoredSectionId });
          } else if (itemKey.startsWith("project:")) {
            await mutateSections("/sections/move", { kind: "project", id: itemKey.slice(8), section_id: restoredSectionId });
          }
        }
      },
      redo: async () => {
        if (!restoredSectionId) return;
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
  }, [locale, mutateSections, sectionAction, sections, undoActionToast]);
  const moveToSection = useCallback((id: string, sectionId: string | null) => {
    const previousSectionId = sectionByThread.get(id) ?? null;
    if (previousSectionId === sectionId) return;
    const previousSection = previousSectionId ? sections.find(item => item.id === previousSectionId) : undefined;
    const itemKey = `thread:${id}`;
    const prevIdx = previousSection ? previousSection.item_keys.indexOf(itemKey) : -1;
    const previousBeforeKey = prevIdx >= 0 ? (previousSection?.item_keys[prevIdx + 1] ?? null) : null;
    const isEn = locale === "en-US";
    void sectionAction("/sections/move", { kind: "thread", id, section_id: sectionId }).then(result => {
      if (result === undefined) return;
      recordAppUndo({
        ownerId: `section:move:${id}`,
        expiresAfterMs: 60_000,
        switchToOwnerOnRestore: false,
        undoToast: isEn ? "Restored chat section" : "已恢复聊天分组",
        redoToast: isEn ? "Moved chat back to section" : "已重新移动聊天分组",
        undo: async () => {
          await mutateSections("/sections/move", {
            kind: "thread",
            id,
            section_id: previousSectionId,
            ...(previousSectionId && previousBeforeKey ? { before_item_key: previousBeforeKey } : {}),
          });
        },
        redo: async () => {
          await mutateSections("/sections/move", { kind: "thread", id, section_id: sectionId });
        },
      });
    });
  }, [locale, mutateSections, sectionAction, sectionByThread, sections]);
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
  const createSectionForThread = useCallback((id: string) => { void editSection(undefined, id); }, [editSection]);

  useEffect(() => {
    if (isConnected) wsOutbox.sendClientCommand({ type: "workspace.recent" });
  }, [isConnected]);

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

  // Codex marks the activity toggle when another chat is unread, waiting for a reply, or errored.
  const needsAttention = enrichedConversations.some(conversation => !conversation.archived && conversation.id !== conversationId
    && (conversation.hasUnreadTurn || conversation.sessionStatus === "waiting" || conversation.rowSessionStatus === "error"));
  useEffect(() => { onAttentionChange?.(needsAttention); }, [needsAttention, onAttentionChange]);
  const filtered = useMemo(() => enrichedConversations.filter((conversation) => !conversation.archived && !conversation.attachedToThreadId), [enrichedConversations]);
  const sidebarProjects = useMemo(() => recentWorkspaces.filter(project => project.pinned !== false
    || sectionProjectKeys.has(workspaceGroupIdentity(project.path))), [recentWorkspaces, sectionProjectKeys]);

  // Legacy chats have no explicit project id. Resolve their source-folder
  // membership once for every occurrence, including pinned and recent rows.
  const projectConversations = useMemo(() => filtered.map(conversation => {
      if (conversation.projectId !== undefined && conversation.projectId !== null) return conversation;
      const rawRoot = conversation.workspaceRoot || conversation.worktreePath || "";
      const canonical = rawRoot ? canonicalWorkspacePath(rawRoot) : "";
      const project = recentWorkspaces.find(project => project.named && (
        projectOwnsWorkspace(project, rawRoot)
        || (canonical !== rawRoot && projectOwnsWorkspace(project, canonical))
      ));
      return project ? { ...conversation, projectId: project.path } : conversation;
    }), [filtered, recentWorkspaces]);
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
  const projectGroups = useMemo(() => new Map([...allProjectGroups].filter(([, group]) => !sectionProjectKeys.has(workspaceGroupIdentity(group.path)))), [allProjectGroups, sectionProjectKeys]);
  const compareConversationsBySortMode = useCallback((left: ConversationMeta, right: ConversationMeta) => {
    if (sidebarSortMode === "created_at") {
      return (right.createdAt || right.updatedAt || "").localeCompare(left.createdAt || left.updatedAt || "");
    }
    return (right.updatedAt || "").localeCompare(left.updatedAt || "");
  }, [sidebarSortMode]);
  const allOrderedProjectGroups = useMemo(() => (
    orderSidebarItems(Array.from(allProjectGroups.entries(), ([projectKey, group]) => ({
      projectKey,
      group,
      conversations: sidebarSortMode === "manual"
        ? orderSidebarItems(orderConversationTree(group.items), sidebarOrder?.project_thread_orders[projectKey] ?? [], item => item.id)
        : orderConversationTree([...group.items].sort(compareConversationsBySortMode)),
    })), sidebarOrder?.project_order ?? [], item => item.projectKey)
  ), [allProjectGroups, sidebarOrder, sidebarSortMode, compareConversationsBySortMode]);
  const orderedProjectGroups = useMemo(() => allOrderedProjectGroups.filter(({ projectKey }) => !sectionProjectKeys.has(projectKey)), [allOrderedProjectGroups, sectionProjectKeys]);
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
  const recentConversations = useMemo(() => {
    const recent = filtered.filter(conversation => !conversation.pinned && !sectionByThread.has(conversation.id)).sort(compareConversationsBySortMode);
    return (sidebarSortMode === "manual" ? orderSidebarItems(recent, sidebarOrder?.recent_thread_ids ?? [], item => item.id) : recent)
      .slice(0, recentLimit).map((conversation) => ({ ...conversation, treeDepth: 0 }));
  }, [filtered, recentLimit, sidebarOrder, sidebarSortMode, sectionByThread, compareConversationsBySortMode]);
  const [activityOptions, setActivityOptions] = useState(readActivityViewOptions);
  // Codex keeps an activity snapshot: chats that were priority stay there after being read
  // until "清除已读聊天" (or reopening the view) drops the ones that no longer need attention.
  const needsPriority = (conversation: { sessionStatus?: string; rowSessionStatus?: string; hasUnreadTurn?: boolean }) =>
    conversation.sessionStatus !== "idle" || conversation.rowSessionStatus === "error" || Boolean(conversation.hasUnreadTurn);
  const livePriorityKey = activityView ? filtered.filter(needsPriority).map(conversation => conversation.id).join("\n") : "";
  const [retainedPriority, setRetainedPriority] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const live = livePriorityKey ? livePriorityKey.split("\n") : [];
    if (!activityView) setRetainedPriority(previous => previous.size ? new Set() : previous);
    else setRetainedPriority(previous => live.every(id => previous.has(id)) ? previous : new Set([...previous, ...live]));
  }, [activityView, livePriorityKey]);
  const changeActivityOptions = useCallback((options: ActivityViewOptionsState) => {
    writeActivityViewOptions(options);
    setActivityOptions(options);
  }, []);
  const { activityGroups, activityPriority } = useMemo(() => {
    if (!activityView) return { activityGroups: [], activityPriority: [] };
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    type ActivityGroup = { key: string; label: string; items: TreeConversation[] };
    const priorityGroup: ActivityGroup = { key: "priority", label: tr("优先事项"), items: [] };
    const pinnedGroup: ActivityGroup = { key: "pinned", label: tr("已置顶"), items: [] };
    const todayGroup: ActivityGroup = { key: "today", label: tr("今天"), items: [] };
    const yesterdayGroup: ActivityGroup = { key: "yesterday", label: tr("昨天"), items: [] };
    const earlierGroup: ActivityGroup = { key: "earlier", label: tr("更早"), items: [] };
    const pinnedInActivity = (conversation: { pinned?: boolean }) => activityOptions.pinned && Boolean(conversation.pinned);
    // Codex priority: unread, running or waiting for a reply; pinned items move to the pinned section when enabled.
    const priority = (conversation: { id: string; sessionStatus?: string; hasUnreadTurn?: boolean; pinned?: boolean }) =>
      activityOptions.priority
      && !pinnedInActivity(conversation)
      && (needsPriority(conversation) || retainedPriority.has(conversation.id));
    const ordered = filtered.filter(conversation => activityOptions.scheduled || conversation.threadSource !== "automation").sort((a, b) =>
      Number(priority(b)) - Number(priority(a))
      || Number(pinnedInActivity(b)) - Number(pinnedInActivity(a))
      || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    const fullPriority = ordered
      .filter(priority)
      .map((conversation) => ({ ...conversation, treeDepth: 0 }));
    const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" });
    const weekStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6).getTime();
    const days = new Map<string, ActivityGroup>();
    for (const conversation of ordered.slice(0, recentLimit)) {
      const item = { ...conversation, treeDepth: 0 };
      const updated = new Date(conversation.updatedAt);
      const date = updated.toDateString();
      if (pinnedInActivity(conversation)) pinnedGroup.items.push(item);
      else if (priority(conversation)) priorityGroup.items.push(item);
      else if (date === today.toDateString()) todayGroup.items.push(item);
      else if (date === yesterday.toDateString()) yesterdayGroup.items.push(item);
      else if (updated.getTime() >= weekStart) {
        if (!days.has(date)) days.set(date, { key: `day:${date}`, label: weekday.format(updated), items: [] });
        days.get(date)!.items.push(item);
      } else earlierGroup.items.push(item);
    }
    return {
      activityGroups: [priorityGroup, pinnedGroup, todayGroup, yesterdayGroup, ...days.values(), earlierGroup].filter((group) => group.items.length > 0),
      activityPriority: fullPriority,
    };
  }, [activityView, filtered, recentLimit, tr, locale, activityOptions, retainedPriority]);
  const activityUnread = activityPriority.filter(conversation => conversation.hasUnreadTurn && conversation.readState);
  const hasReadPriority = activityPriority.some(conversation => !needsPriority(conversation));
  const archivePriorityChats = async () => {
    const targetIds = activityPriority.map(conversation => conversation.id);
    const count = targetIds.length;
    if (!count) return;
    const hasRunningPriorityTargets = () => {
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
      return targetIds.some(id => activePromptIds.has(id) || isConversationRunning({
        conversationId: id,
        activeConversationId: live.conversationId,
        activeIsStreaming: live.isStreaming,
        conversationStreaming: live.conversationStreaming,
      }));
    };
    const confirmOptionsFor = (runningNow: boolean) => (runningNow
      ? { title: tr("停止并归档 {count} 个聊天？", { count }), message: tr("归档会停止所有正在进行的工作。你可以稍后在设置中恢复已归档的聊天。"),
        confirmLabel: tr("停止并归档"), danger: true }
      : { title: tr("要归档 {count} 个优先聊天吗？", { count }), message: tr("最近的聊天不会被归档"), confirmLabel: tr("归档") });
    let confirmedRunning = hasRunningPriorityTargets();
    while (true) {
      const confirmed = await showConfirm({
        ...confirmOptionsFor(confirmedRunning),
        subscribe: listener => useAppStore.subscribe(listener),
        resolveOptions: () => {
          if (hasRunningPriorityTargets()) confirmedRunning = true;
          return confirmOptionsFor(confirmedRunning);
        },
      });
      if (!confirmed) return;
      if (!confirmedRunning && hasRunningPriorityTargets()) {
        confirmedRunning = true;
        continue;
      }
      break;
    }
    const results = await Promise.all(targetIds.map(id => setConversationArchived(id, true)
      .then(result => ({ id, ok: wsOutbox.commandResultSucceeded(result) }), () => ({ id, ok: false }))));
    const archivedIds = results.filter(item => item.ok).map(item => item.id);
    const archived = archivedIds.length;
    const isEn = locale === "en-US";
    if (archivedIds.length > 0) {
      recordAppUndo({
        ownerId: `batch-archive:priority:${archivedIds[0]}`,
        expiresAfterMs: 60_000,
        switchToOwnerOnRestore: false,
        undoToast: isEn ? `Restored ${archivedIds.length} archived chats` : `已恢复 ${archivedIds.length} 个已归档聊天`,
        redoToast: isEn ? `Re-archived ${archivedIds.length} chats` : `已重新归档 ${archivedIds.length} 个聊天`,
        undo: async () => {
          const restored = await Promise.all(archivedIds.map(id => setConversationArchived(id, false)
            .then(res => wsOutbox.commandResultSucceeded(res), () => false)));
          if (restored.some(ok => !ok)) {
            throw new Error(tr("无法取消归档聊天，请重试。"));
          }
        },
        redo: async () => {
          const rearchived = await Promise.all(archivedIds.map(id => setConversationArchived(id, true)
            .then(res => wsOutbox.commandResultSucceeded(res), () => false)));
          if (rearchived.some(ok => !ok)) {
            throw new Error(tr("聊天操作未完成，请重试。"));
          }
        },
      });
    }
    const toastAction = archivedIds.length > 0 ? undoActionToast("undo-priority-archive") : undefined;
    if (archived === count) pushToast(tr("已归档 {count} 个优先聊天", { count: archived }), "success", 5000, toastAction);
    else pushToast(tr("已归档 {successCount} 个优先聊天；{failedCount} 个无法归档", { successCount: archived, failedCount: count - archived }), "warning", 5000, toastAction);
  };
  const conversationsById = useMemo(
    () => new Map(conversations.map((conversation) => [conversation.id, conversation])),
    [conversations],
  );
  const visibleRows = useMemo(() => activityView
    ? activityGroups.flatMap(group => group.items.map(item => ({ id: item.id, rowId: `activity-${group.key}:${item.id}` })))
    : [
      ...sections.flatMap(section => collapsedGroups.has(`section:${section.id}`) ? [] : section.item_keys.flatMap(key => {
        if (key.startsWith("thread:")) return filtered.some(item => item.id === key.slice(7)) ? [{ id: key.slice(7), rowId: `section-${section.id}:${key.slice(7)}` }] : [];
        const project = allOrderedProjectGroups.find(group => group.projectKey === workspaceGroupIdentity(key.slice(8)));
        return project && !collapsedGroups.has(project.projectKey)
          ? (expandedProjects.has(project.projectKey) ? project.conversations : project.conversations.slice(0, 5))
            .map(item => ({ id: item.id, rowId: `project:${item.id}` })) : [];
      })),
      ...(!pinnedCollapsed ? pinnedConversations.map(item => ({ id: item.id, rowId: `pinned:${item.id}` })) : []),
      ...orderedProjectGroups.filter(group => !projectsCollapsed && !collapsedGroups.has(group.projectKey)).flatMap(group =>
        (expandedProjects.has(group.projectKey) ? group.conversations : group.conversations.slice(0, 5)).map(item => ({ id: item.id, rowId: `project:${item.id}` }))),
      ...(showRecent && !recentsCollapsed ? recentConversations.map(item => ({ id: item.id, rowId: `recent:${item.id}` })) : []),
    ], [activityView, activityGroups, sections, collapsedGroups, filtered, allOrderedProjectGroups, expandedProjects,
      pinnedConversations, orderedProjectGroups, showRecent, recentConversations, projectsCollapsed, recentsCollapsed, pinnedCollapsed]);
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
  // A thread can be listed under its project and Recents. Selection routes
  // to the occurrence that opened it (sidebarThreadLocationId).
  // A new/restored thread starts in its visible project row, or in Recents.
  const selectedConversationId = conversationIdRef.current;
  const visibleProject = !activityView && allOrderedProjectGroups.some(({ projectKey, conversations: projectConversations }) =>
    (sectionProjectKeys.has(projectKey) || !projectsCollapsed)
    && !sections.some(section => collapsedGroups.has(`section:${section.id}`)
      && section.item_keys.some(key => key.startsWith("project:") && workspaceGroupIdentity(key.slice(8)) === projectKey))
    && !collapsedGroups.has(projectKey)
    && (expandedProjects.has(projectKey) ? projectConversations : projectConversations.slice(0, 5))
      .some((item) => item.id === selectedConversationId));
  const defaultSelectedRowId = activityView
    ? activityGroups.flatMap((group) => group.items.some((item) => item.id === selectedConversationId)
      ? [`activity-${group.key}:${selectedConversationId}`] : [])[0] ?? null
    : sectionByThread.has(selectedConversationId) ? `section-${sectionByThread.get(selectedConversationId)}:${selectedConversationId}`
      : !pinnedCollapsed && pinnedConversations.some(item => item.id === selectedConversationId) ? `pinned:${selectedConversationId}`
      : visibleProject ? `project:${selectedConversationId}`
      : showRecent && !recentsCollapsed && recentConversations.some((item) => item.id === selectedConversationId) ? `recent:${selectedConversationId}` : null;
  selectedRowIdRef.current = selectedRow?.conversationId === selectedConversationId && !activityView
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

  const archiveConversation = useCallback(async (id: string, archived: boolean) => {
    const state = useAppStore.getState();
    const owner = state.conversations.find((conversation) => conversation.id === id)!;
    const running = owner.sessionStatus === "running" || owner.sessionStatus === "waiting" || isConversationRunning({
      conversationId: id, activeConversationId: state.conversationId, activeIsStreaming: state.isStreaming,
      conversationStreaming: state.conversationStreaming,
    });
    if (archived && running && !await showConfirm({ title: tr("停止并归档此聊天？"),
      message: tr("归档会停止所有正在进行的工作。你可以稍后在设置中恢复该聊天。"), confirmLabel: tr("停止并归档"), danger: true })) return;
    try {
      if (archived) {
        await executeArchiveWithUndo({
          conversationId: id,
          archiveCommand: setConversationArchived,
          isSucceeded: wsOutbox.commandResultSucceeded,
          onError: (message) => pushToast(message, "error", 6000),
        });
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
            .filter(conv => !conv.archived && !conv.pinned && conv.id !== id && (groupKey === "recent" ? !conversationWorkspacePath(conv) : workspaceGroupIdentity(conversationWorkspacePath(conv)) === groupKey))
            .map(conv => conv.id);
          if (remaining.length > 0) {
            setArchiveSuggestion({ groupKey, groupLabel, remainingIds: remaining });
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
  }, [locale, tr]);

  const forkConversation = useCallback(async (id: string) => {
    const isEn = locale === "en-US";
    try {
      const current = useAppStore.getState();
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
      if (forkedId && forkedId !== id) {
        requestConversationSwitch(forkedId);
      }
      pushToast(isEn ? "Branched chat" : "已创建分支聊天", "success");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : (isEn ? "Failed to branch chat." : "分支聊天失败。"), "error", 6000);
    }
  }, [locale, requestConversationSwitch]);

  const deleteConversation = useCallback(async (id: string) => {
    const isEn = locale === "en-US";
    const state = useAppStore.getState();
    const target = state.conversations.find((c) => c.id === id);
    if (!target) return;
    const attachedSideChats = Object.values(state.sideChats ?? {}).filter(
      (sc) => sc && sc.parentConversationId === id,
    );
    const attachedChildren = state.conversations.filter(
      (c) => c.id !== id && c.parentConversationId === id,
    );
    const attachedSubagents = state.conversationId === id
      ? state.subagents
      : (state.conversationAgentStates[id]?.subagents ?? []);
    const sideCount = attachedSideChats.length + attachedChildren.filter(c => c.conversationType === "side_chat").length;
    const subagentCount = attachedSubagents.length + attachedChildren.filter(c => c.conversationType !== "side_chat").length;
    const cascadeNote = (sideCount > 0 || subagentCount > 0)
      ? (isEn
          ? `\n\nThis will also permanently delete ${subagentCount} attached subagent(s) and ${sideCount} side chat(s).`
          : `\n\n此操作还会一并永久删除关联的 ${subagentCount} 个子代理记录与 ${sideCount} 个侧边聊天。`)
      : "";
    const confirmed = await showConfirm({
      title: isEn ? `Delete "${target.title}"?` : `永久删除「${target.title}」？`,
      message: (isEn
        ? "This permanently deletes this chat and cannot be undone."
        : "这会永久删除此聊天且无法恢复。") + cascadeNote,
      confirmLabel: tr("删除"),
      danger: true,
    });
    if (!confirmed) return;
    try {
      const result = await wsOutbox.sendClientCommandAwaitResult(
        {
          type: "conversation.delete",
          conversation_id: id,
          cleanup_worktree: Boolean(target.gitIsolated),
        },
        "conversation.delete",
      );
      if (!wsOutbox.commandResultSucceeded(result)) {
        pushToast(result.message || (isEn ? "Failed to delete chat." : "删除聊天失败。"), "error", 6000);
        return;
      }
      const partialFailed = Boolean(
        result.data?.attached_deletion_incomplete
        || (Array.isArray(result.data?.failed_attached_ids) && result.data.failed_attached_ids.length > 0),
      );
      if (partialFailed) {
        pushToast(
          isEn
            ? "Main chat deleted, but some attached subagent or side chat records could not be deleted. Refresh or clean them up manually."
            : "主聊天已删除，但部分关联子代理或侧边聊天未能完全删除（attachedThreadDeletionIncomplete），请刷新后检查清理。",
          "warning",
          7000,
        );
      } else {
        pushToast(isEn ? "Chat deleted" : "已永久删除聊天", "success");
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : (isEn ? "Failed to delete chat." : "删除聊天失败。"), "error", 6000);
    }
  }, [locale, tr]);

  const copyConversationFullPath = useCallback((id: string) => {
    const target = conversationsRef.current.find((c) => c.id === id);
    const root = target?.executionCwd || target?.worktreePath || target?.workspaceRoot || "";
    const fullPath = root ? `${root.replace(/[\\/]+$/, "")}/${id}` : id;
    setMenuFor(null);
    void copyText(fullPath, locale === "en-US" ? "Conversation path" : "对话路径", locale === "en-US" ? "Copied conversation path" : "已复制对话路径");
  }, [locale]);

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
    const sessionId = getWebSocket()?.sessionId;
    if (!cursor || !sessionId || loadingDirectory !== null) return;
    setLoadingDirectory(scope);
    try {
      const page = await fetchConversationDirectory({ cursor, limit: 25,
        sidebar_scope: projectKey === undefined ? "recent" : "project", sidebar_project: projectKey }, sessionId);
      if (publishDirectoryPage(page, sessionId, { projectKey })) {
        if (projectKey === undefined) setRecentLimit(count => count + 25);
        else setExpandedProjects(current => new Set([...current, projectKey]));
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally { setLoadingDirectory(null); }
  };
  const showMoreRecent = () => {
    if (directory?.nextCursor) void loadDirectoryPage();
    else setRecentLimit(count => count + 20);
  };
  const addProject = async () => {
    useAppStore.setState({ projectEditTarget: "create" });
    onNavigateRef.current?.();
  };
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
  const setReadState = useCallback((id: string, hasUnreadTurn: boolean, expectedRevision: string) => {
    void setThreadReadState(id, hasUnreadTurn, expectedRevision).then(result => {
      if (!wsOutbox.commandResultSucceeded(result)) pushToast(formatThreadReadStateError(result, tr), "error");
    }).catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"));
  }, [tr]);
  const setProject = useCallback((id: string, projectId: string) => {
    const state = useAppStore.getState();
    const conversation = state.conversations.find((item) => item.id === id);
    const targetKey = projectId ? canonicalWorkspacePath(projectId) : "";
    const targetProject = targetKey
      ? state.recentWorkspaces.find((workspace) => canonicalWorkspacePath(workspace.path) === targetKey)
      : undefined;
    const currentWorkspace = conversation?.workspaceRoot || "";
    const sameProject = Boolean(
      projectId
      && targetProject
      && currentWorkspace
      && projectOwnsWorkspace(targetProject, currentWorkspace),
    );
    if (projectId && !sameProject) {
      const isEn = locale === "en-US";
      const sourceLabel = currentWorkspace ? workspaceDisplayName(currentWorkspace) : (isEn ? "No project" : "未关联项目");
      const targetLabel = targetProject?.name || workspaceDisplayName(projectId) || projectId;
      const folderCount = targetProject?.sourceFolders?.length || 1;
      void showConfirm({
        title: isEn ? "Move conversation to project?" : "将对话移至项目？",
        message: isEn
          ? `Move "${conversation?.title || id}" from "${sourceLabel}" to project "${targetLabel}"? (${projectId}, ${folderCount} source folder(s))\n\nModels and tools in this conversation will gain read/write and configuration access (AGENTS.md, rules, hooks) to the target project.`
          : `确认将「${conversation?.title || id}」从「${sourceLabel}」移至项目「${targetLabel}」？（目标路径：${projectId}，共 ${folderCount} 个来源文件夹）\n\n移入后，此对话中的模型与工具将获得目标项目目录的读写与配置访问权限（包括项目 AGENTS.md、规则与钩子）。`,
        confirmLabel: isEn ? "Move to project" : "移至项目",
        cancelLabel: tr("取消"),
      }).then((confirmed) => {
        if (!confirmed) return;
        void runMenuCommand({ type: "conversation.project.set", conversation_id: id, project_id: projectId });
      });
      return;
    }
    void runMenuCommand({ type: "conversation.project.set", conversation_id: id, project_id: projectId });
  }, [locale, tr]);
  const copyConversationMarkdown = useCallback(async (id: string) => {
    const state = useAppStore.getState();
    const owner = state.conversations.find((conversation) => conversation.id === id)!;
    const captured = { id: owner.id, title: owner.title, workspaceRoot: owner.executionCwd || owner.worktreePath || owner.workspaceRoot || "",
      messages: state.getVisibleMessages(owner.id), historyPage: state.conversationHistoryPages[owner.id],
      sessionId: getWebSocket()?.sessionId ?? "", messageCount: owner.messageCount };
    try {
      const { loadConversationMarkdown } = await import("../chat/conversationMarkdown");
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
      conversation={conversationsById.get(conversation.id) ?? conversation}
      sessionStatus={conversation.rowSessionStatus}
      active={`${scene}:${conversation.id}` === selectedRowIdRef.current}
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
      onCopyPath={copyConversationFullPath}
      onPin={setPinned} onReadState={setReadState} onProjectChange={setProject}
      projectOptions={projectOptions}
      sectionOptions={sections} currentSection={sectionByThread.get(conversation.id)} onSectionChange={moveToSection}
      onNewSection={createSectionForThread}
      pullRequest={pullRequestStatuses[conversation.id]?.pr}
      pullRequestStatus={pullRequestStatuses[conversation.id] ?? null}
      currentProject={projectMemberships.get(conversation.id) ?? ""}
      projectName={projectNameById.get(projectMemberships.get(conversation.id) ?? "")}
      projectAppearance={projectAppearanceById.get(projectMemberships.get(conversation.id) ?? "") ?? null}
      treeDepth={conversation.treeDepth}
    />
  ), [
    archiveConversation,
    forkConversation,
    deleteConversation,
    copyConversationFullPath,
    cancelRename,
    copyConversationLink,
    copyConversationMarkdown,
    commitRename,
    conversationsById,
    copyConversationPath,
    handleRenameValueChange,
    handleSwitch,
    handoffWorktree,
    menuFor,
    renameValue,
    renaming,
    renamingRow,
    renameConversationFromMenu,
    renameConversationInline,
    startRename,
    setPinned, setReadState, setProject, projectOptions, projectMemberships, projectNameById, projectAppearanceById, sections, sectionByThread, pullRequestStatuses,
    moveToSection, createSectionForThread, dotUnreadConversationIds, dictationRowBadgeKey,
  ]);

  const selectSortMode = async (mode: SidebarSortMode) => {
    const pending = { mode };
    setPendingSortMode(pending);
    try {
      await runMenuCommand({ type: "sidebar.sort.set", mode,
        project_thread_seeds: Object.fromEntries(orderedProjectGroups.slice(0, 5).map(({ group, conversations: items }) =>
          [group.path, items.slice(0, 5).map(item => item.id)])) });
    } finally { setPendingSortMode(current => current === pending ? null : current); }
  };
  const renderSortableThreads = (items: TreeConversation[], scope: "project" | "recent", projectId?: string) => {
    const projectKey = projectId === undefined ? undefined : workspaceGroupIdentity(projectId);
    const cursor = projectKey === undefined ? directory?.nextCursor : directory?.projectCursors[projectKey];
    const ariaLabel = scope === "project" ? tr("项目中的聊天") : tr("最近聊天");
    if (items.length === 0 && !cursor && loadingDirectory !== (projectKey ?? "recent")) {
      if (scope === "project") return null;
      return <div role="list" aria-label={ariaLabel}>
        <div role="listitem" style={sidebarEmptyRowStyle}>{tr("暂无聊天")}</div>
      </div>;
    }
    const byId = new Map(items.map(item => [item.id, item]));
    return <SidebarSortableList identifiers={items.map(item => item.id)} scope={scope}
      virtualize retainedIds={menuFor ? [menuFor.slice(menuFor.indexOf(":") + 1)] : []}
      ariaLabel={ariaLabel}
      disabled={sidebarSortMode !== "manual" || pendingSortMode !== null} renamingId={renaming}
      renderRow={(identifier, binding) => cloneElement(renderSessionRow(byId.get(identifier)!, scope), binding)}
      renderOverlay={identifier => renderSessionRow(byId.get(identifier)!, `${scope}-overlay`)}
      onDragStart={() => setMenuFor(null)} onReorder={async (movedId, beforeId, visibleIds) => Boolean(await runMenuCommand({
        type: projectId === undefined ? "sidebar.recent.reorder" : "sidebar.project.thread.reorder",
        ...(projectId === undefined ? {} : { project_id: projectId }),
        moved_conversation_id: movedId, before_conversation_id: beforeId, visible_conversation_ids: visibleIds,
      }))} />;
  };
  const projectExpanded = (projectKey: string, _group: WorkspaceConversationGroup) => !collapsedGroups.has(projectKey);
  const scheduleProjectHoverOpen = (projectKey: string, path: string, el: HTMLElement) => {
    if (projectHoverCloseTimerRef.current !== null) {
      window.clearTimeout(projectHoverCloseTimerRef.current);
      projectHoverCloseTimerRef.current = null;
    }
    if (projectHoverTimerRef.current !== null) window.clearTimeout(projectHoverTimerRef.current);
    projectHoverTimerRef.current = window.setTimeout(() => {
      projectHoverTimerRef.current = null;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const left = Math.max(8, Math.min(rect.right + 8, vw - 296));
      const top = Math.max(8, Math.min(rect.top, vh - 210));
      setProjectHoverRenaming(false);
      setProjectHoverCard({ projectKey, path, left, top });
    }, 350);
  };
  const scheduleProjectHoverClose = () => {
    if (projectHoverTimerRef.current !== null) {
      window.clearTimeout(projectHoverTimerRef.current);
      projectHoverTimerRef.current = null;
    }
    if (projectHoverCloseTimerRef.current !== null) window.clearTimeout(projectHoverCloseTimerRef.current);
    projectHoverCloseTimerRef.current = window.setTimeout(() => {
      projectHoverCloseTimerRef.current = null;
      setProjectHoverCard(null);
      setProjectHoverRenaming(false);
    }, 150);
  };
  const keepProjectHoverOpen = () => {
    if (projectHoverCloseTimerRef.current !== null) {
      window.clearTimeout(projectHoverCloseTimerRef.current);
      projectHoverCloseTimerRef.current = null;
    }
  };
  const renderWorkspaceHeader = (projectKey: string, group: WorkspaceConversationGroup, binding?: SidebarDragBinding, overlay = false) => (
    <div className="mc-workspace-group-header" data-active={!(pendingConversationSwitchId || conversationId) && workspaceGroupIdentity(group.path) === workspaceGroupIdentity(workingDirectory) ? "true" : undefined}
      onMouseEnter={overlay ? undefined : event => scheduleProjectHoverOpen(projectKey, group.path, event.currentTarget)}
      onMouseLeave={overlay ? undefined : scheduleProjectHoverClose}
      onContextMenu={overlay ? undefined : event => { event.preventDefault(); setProjectHoverCard(null); setWorkspaceMenu({ path: group.path, x: event.clientX, y: event.clientY }); }}>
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
      <button type="button" className="mc-workspace-menu" aria-label={tr("项目操作：{name}", { name: group.label })}
        title={tr("项目操作：{name}", { name: group.label })} aria-haspopup="menu" aria-expanded={workspaceMenu?.path === group.path}
        onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setWorkspaceMenu(workspaceMenu?.path === group.path ? null : { path: group.path, x: bounds.left, y: bounds.bottom + 4, anchor: event.currentTarget });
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
    const identifiers = new Set(section.item_keys.flatMap(key => key.startsWith("thread:")
      ? filtered.some(item => item.id === key.slice(7)) ? [key.slice(7)] : []
      : allProjectGroups.get(workspaceGroupIdentity(key.slice(8)))?.items.map(item => item.id) ?? []));
    const captured = new Map<string, ConversationMeta>(filtered.filter(item => identifiers.has(item.id)).map(item => [item.id, item]));
    if (directory) {
      const sessionId = getWebSocket()!.sessionId;
      for (const key of section.item_keys.filter(item => item.startsWith("project:"))) {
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
  const projectGroupsById = new Map(orderedProjectGroups.map(group => [group.projectKey, group]));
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
          color: custom?.color || (isRemote ? "#339cff" : "#40c977"),
          status: remoteStatus,
          disconnectReason: matchedConn?.disconnectReason,
          workspaceRoot: itemWorkspaceRoot || undefined,
          items: [{ ...item, treeDepth: 0 }],
        });
      }
    }
    return [...grouped.values()].sort((a, b) => Number(a.isRemote) - Number(b.isRemote) || a.label.localeCompare(b.label));
  }, [organizeMode, filtered, remoteHostAppearances, remoteConnections, locale, isConnected]);
  const isEn = locale === "en-US";

  return (
    <>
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
      {archiveSuggestion && archiveSuggestion.remainingIds.length > 0 && (
        <div
          role="status"
          data-testid="sidebar-archive-suggestion"
          style={{
            margin: "4px 8px",
            padding: "8px 10px",
            borderRadius: "var(--radius-md)",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-soft)",
            display: "grid",
            gap: 6,
            fontSize: "var(--text-xs)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span>
              {isEn
                ? `Archive the remaining ${archiveSuggestion.remainingIds.length} chats in "${archiveSuggestion.groupLabel}"?`
                : `是否归档「${archiveSuggestion.groupLabel}」中其余 ${archiveSuggestion.remainingIds.length} 个聊天？`}
            </span>
            <button type="button" className="mc-icon-button mc-icon-button-compact" aria-label={tr("关闭")} onClick={() => setArchiveSuggestion(null)}>
              <X size={12} />
            </button>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn-secondary"
              style={{ fontSize: "var(--text-xs)", padding: "3px 8px" }}
              onClick={() => {
                const suggestion = archiveSuggestion;
                setArchiveSuggestion(null);
                void (async () => {
                  let archivedCount = 0;
                  for (const id of suggestion.remainingIds) {
                    const res = await setConversationArchived(id, true);
                    if (wsOutbox.commandResultSucceeded(res)) archivedCount += 1;
                  }
                  if (archivedCount > 0) {
                    pushToast(
                      isEn ? `Archived ${archivedCount} remaining chats` : `已批量归档其余 ${archivedCount} 个聊天`,
                      "success",
                    );
                  }
                })();
              }}
            >
              <Archive size={12} aria-hidden="true" />
              <span>{isEn ? "Archive all remaining" : "全部归档"}</span>
            </button>
          </div>
        </div>
      )}
      {activityView && <div className="mc-sidebar-project-heading mc-sidebar-activity-heading" data-testid="sidebar-activity-heading">
        <span className="mc-sidebar-project-label">{tr("活动")}</span>
        <ActivityViewOptions options={activityOptions} onChange={changeActivityOptions}
          canMarkAllRead={activityUnread.length > 0} canArchive={activityPriority.length > 0}
          onMarkAllRead={() => { for (const conversation of activityUnread) setReadState(conversation.id, false, conversation.readState!.revision); }}
          onArchive={() => { void archivePriorityChats(); }} />
        {hasReadPriority && <button type="button" className="btn-ghost mc-icon-button mc-sidebar-activity-options" aria-label={tr("清除已读聊天")}
          title={tr("清除已读聊天")} onClick={() => setRetainedPriority(new Set(livePriorityKey ? livePriorityKey.split("\n") : []))}>
          <EraserBadge size={16} aria-hidden="true" /></button>}
        <button
          type="button"
          className="btn-ghost mc-icon-button mc-sidebar-activity-options"
          data-testid="sidebar-activity-exit"
          aria-label={isEn ? "Reset activity filter" : "退出活动过滤"}
          title={isEn ? "Reset activity filter" : "退出活动过滤"}
          onClick={() => {
            if (onExitActivityView) onExitActivityView();
            else setLocalActivityOverride(false);
          }}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>}
      <div
        ref={listRef}
        data-testid="conversation-list"
        data-sidebar-scroll
        style={sessionListWrapStyle}
        onScroll={handleConversationListScroll}
      >
        {!activityView && <SidebarSections sections={sections} collapsed={collapsedGroups} onToggle={toggleGroup}
          onNew={() => { void editSection(); }} onEdit={section => { void editSection(section); }}
          onRemove={id => { void removeSection(id); }}
          onRead={section => { void sectionThreads(section).then(threads => {
            for (const thread of threads) if (thread.readState) setReadState(thread.id, false, thread.readState.revision);
          })
            .catch(error => pushToast(error instanceof Error ? error.message : String(error), "error")); }}
          onArchive={section => { void (async () => {
            if (!await showConfirm({ title: tr("归档分组中的聊天？"), message: section.name, confirmLabel: tr("归档") })) return;
            const archivedIds: string[] = [];
            for (const thread of await sectionThreads(section)) {
              const result = await setConversationArchived(thread.id, true);
              if (!wsOutbox.commandResultSucceeded(result)) throw new Error(result.message);
              archivedIds.push(thread.id);
            }
            if (archivedIds.length > 0) {
              const isEn = locale === "en-US";
              recordAppUndo({
                ownerId: `batch-archive:section:${section.id}`,
                expiresAfterMs: 60_000,
                switchToOwnerOnRestore: false,
                undoToast: isEn ? `Restored ${archivedIds.length} archived chats` : `已恢复 ${archivedIds.length} 个已归档聊天`,
                redoToast: isEn ? `Re-archived ${archivedIds.length} chats` : `已重新归档 ${archivedIds.length} 个聊天`,
                undo: async () => {
                  const restored = await Promise.all(archivedIds.map(id => setConversationArchived(id, false)
                    .then(res => wsOutbox.commandResultSucceeded(res), () => false)));
                  if (restored.some(ok => !ok)) throw new Error(tr("无法取消归档聊天，请重试。"));
                },
                redo: async () => {
                  const rearchived = await Promise.all(archivedIds.map(id => setConversationArchived(id, true)
                    .then(res => wsOutbox.commandResultSucceeded(res), () => false)));
                  if (rearchived.some(ok => !ok)) throw new Error(tr("聊天操作未完成，请重试。"));
                },
              });
              pushToast(
                isEn ? `Archived ${archivedIds.length} chats from "${section.name}"` : `已归档「${section.name}」中的 ${archivedIds.length} 个聊天`,
                "success",
                5000,
                undoActionToast(`undo-section-archive-${section.id}`),
              );
            }
          })().catch(error => pushToast(String(error), "error")); }}
          onNewChat={section => {
            startConversationDraft({ bindWorkspace: false, appMode: "cowork", sidebarSectionId: section.id });
          }}
          visibleItemKeys={section => section.item_keys.filter(key => key.startsWith("thread:")
            ? filtered.some(item => item.id === key.slice(7))
            : organizeMode !== "list" && [...allProjectGroups.values()].some(group => workspaceGroupIdentity(group.path) === workspaceGroupIdentity(key.slice(8))))}
          renderItem={(section, key, binding) => {
            if (key.startsWith("thread:")) {
              const item = filtered.find(conversation => conversation.id === key.slice(7));
              return item ? cloneElement(renderSessionRow({ ...item, treeDepth: 0 }, `section-${section.id}`), binding) : null;
            }
            if (organizeMode === "list") return null;
            const match = allOrderedProjectGroups.find(item => item.projectKey === workspaceGroupIdentity(key.slice(8)));
            return match ? renderWorkspaceGroup(match.projectKey, match.group, match.conversations, binding) : null;
          }} onReorder={async (section, moved, before, visible) => (await sectionAction("/sections/reorder", {
            section_id: section?.id ?? null, moved_id: moved, before_id: before, visible_ids: visible,
          })) !== undefined} onMoveAcrossSections={moveItemAcrossSections} />}
        {activityView && filtered.length === 0 && <div className="mc-sidebar-activity-empty">{tr("暂无需要关注的聊天")}</div>}
        {!activityView && (pinnedConversations.length > 0 || hasPinnedFiles) && <SidebarSectionFrame label={tr("已固定")} className="mc-sidebar-pinned"
          collapsed={pinnedCollapsed} onToggle={() => toggleGroup("builtin:pinned")}>
          <PinnedWorkspaceFiles />
          <PinnedConversationList conversations={pinnedConversations} renderRow={renderSessionRow} renamingId={renaming}
            retainedIds={menuFor ? [menuFor.slice(menuFor.indexOf(":") + 1)] : []}
            onDragStart={() => setMenuFor(null)} onReorder={async (movedId, beforeId, visibleIds) => Boolean(await runMenuCommand({
              type: "conversation.pin.reorder", moved_conversation_id: movedId, before_conversation_id: beforeId, visible_conversation_ids: visibleIds,
            }))} />
        </SidebarSectionFrame>}
        {!activityView && organizeMode === "project" && <SidebarSectionFrame label={tr("项目")} collapsed={projectsCollapsed}
          onToggle={() => toggleGroup("builtin:projects")} actions={<>
            <SidebarSortMenu section="projects" mode={sidebarSortMode} onSelect={mode => { void selectSortMode(mode); }} organizeMode={organizeMode} onSelectOrganize={selectOrganizeMode} onNewSection={() => { void editSection(); }} />
            <button type="button" className="btn-ghost mc-icon-button mc-sidebar-project-add"
              aria-label={tr("添加项目")} title={tr("添加项目")} onClick={() => void addProject()}><Plus size={16} aria-hidden="true" /></button>
          </>}>
        {orderedProjectGroups.length === 0
          ? <div role="list" aria-label={tr("项目顺序")}><div role="listitem" style={sidebarEmptyRowStyle}>{tr("暂无项目")}</div></div>
          : <SidebarSortableList identifiers={orderedProjectGroups.map(item => item.projectKey)} scope="projects" ariaLabel={tr("项目顺序")}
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
          }} />}
        </SidebarSectionFrame>}


        {!activityView && organizeMode === "connection" && <SidebarSectionFrame label={isEn ? "Remote hosts" : "远程主机"} collapsed={projectsCollapsed}
          onToggle={() => toggleGroup("builtin:projects")} actions={<>
            <SidebarSortMenu section="projects" mode={sidebarSortMode} onSelect={mode => { void selectSortMode(mode); }} organizeMode={organizeMode} onSelectOrganize={selectOrganizeMode} onNewSection={() => { void editSection(); }} />
            <button type="button" className="btn-ghost mc-icon-button mc-sidebar-project-add"
              aria-label={tr("添加项目")} title={tr("添加项目")} onClick={() => void addProject()}><Plus size={16} aria-hidden="true" /></button>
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

        {activityView && activityGroups.map((group) => <section key={group.key} aria-label={group.label} className="mc-sidebar-activity-group">
          <div className="mc-sidebar-project-heading"><span className="mc-sidebar-project-label">{group.label}</span></div>
          {group.items.map((conversation) => {
            return <div key={conversation.id} className="mc-sidebar-activity-task">
              {renderSessionRow(conversation, `activity-${group.key}`)}
              <ActivitySummary summary={conversation.summary} />
            </div>;
          })}
        </section>)}
        {activityView && (filtered.length > recentLimit || directory?.nextCursor) && <button type="button" className="mc-sidebar-more-recents" disabled={loadingDirectory === "recent"} onClick={showMoreRecent}>{tr("显示更多")}</button>}
        {!activityView && (showRecent || organizeMode === "list") && <SidebarSectionFrame label={tr("最近")} className="mc-sidebar-recents"
          collapsed={recentsCollapsed} onToggle={() => toggleGroup("builtin:recents")}
          actions={<>
            <SidebarSortMenu section="chats" mode={sidebarSortMode} onSelect={mode => { void selectSortMode(mode); }} organizeMode={organizeMode} onSelectOrganize={selectOrganizeMode} onNewSection={() => { void editSection(); }} />
            {organizeMode === "list" && (
              <button type="button" className="btn-ghost mc-icon-button mc-sidebar-project-add"
                aria-label={tr("添加项目")} title={tr("添加项目")} onClick={() => void addProject()}><Plus size={16} aria-hidden="true" /></button>
            )}
          </>}>
          <div className="mc-sidebar-recent-list">{renderSortableThreads(recentConversations, "recent")}</div>
          {(filtered.filter(conversation => !conversation.pinned).length > recentLimit || directory?.nextCursor) && <button type="button" className="mc-sidebar-more-recents" disabled={loadingDirectory === "recent"} onClick={showMoreRecent}>{tr("显示更多")}</button>}
        </SidebarSectionFrame>}
      </div>
      {workspaceMenu && workspaceMenuGroup && <ProjectContextMenu path={workspaceMenu.path} chats={workspaceMenuGroup.items} loadAllChats={() => loadProjectThreads(workspaceMenu.path)} position={workspaceMenu} anchor={workspaceMenu.anchor} onClose={() => setWorkspaceMenu(null)} />}
      {projectHoverCard && !workspaceMenu && (() => {
        const group = allProjectGroups.get(projectHoverCard.projectKey);
        const project = recentWorkspaces.find(w => w.path === projectHoverCard.path);
        if (!group) return null;
        const activeCount = group.items.filter(item => item.rowSessionStatus === "running").length;
        const waitingCount = group.items.filter(item => item.rowSessionStatus === "waiting").length;
        const unreadCount = group.items.filter(item => item.hasUnreadTurn || dotUnreadConversationIds.has(item.id)).length;
        const folders = project ? projectSourceFolders(project) : [group.path];
        return (
          <Suspense fallback={null}>
            <SidebarProjectHoverCard
              left={projectHoverCard.left}
              top={projectHoverCard.top}
              label={group.label}
              path={group.path}
              totalCount={group.items.length}
              activeCount={activeCount}
              unreadCount={unreadCount}
              waitingCount={waitingCount}
              primaryFolder={folders[0]}
              pinned={project?.pinned !== false}
              renaming={projectHoverRenaming}
              renameValue={projectHoverRenameValue}
              onRenameValueChange={setProjectHoverRenameValue}
              onStartRename={() => { setProjectHoverRenameValue(group.label); setProjectHoverRenaming(true); }}
              onCancelRename={() => setProjectHoverRenaming(false)}
              onKeepOpen={keepProjectHoverOpen}
              onScheduleClose={scheduleProjectHoverClose}
              onClose={() => setProjectHoverCard(null)}
            />
          </Suspense>
        );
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
