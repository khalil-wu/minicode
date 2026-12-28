import { useMemo, useState } from "react";
import { setConversationArchived } from "../chat/archive-conversation";
import { openArchivedConversationPreview, useArchivedPreviewStore } from "../chat/archived-preview-store";
import { useConversationDirectory } from "../hooks/useConversationDirectory";
import { getWebSocket } from "../hooks/useWebSocket";
import { useI18n } from "../i18n";
import { LoadingIndicator } from "../lib/codex-source-icons";
import { projectOwnsConversation } from "../lib/project-registry";
import { pushToast } from "../overlays/ToastContainer";
import { commandResultSucceeded } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import type { ConversationMeta, RecentWorkspaceProjection } from "../stores/types";
import { ArchivedSessionRow } from "./SessionRow";

const PAGE_SIZE = 50;

type ArchiveProps = {
  showProjectChats: boolean;
  projects: RecentWorkspaceProjection[];
  onNavigate?: () => void;
};

// A renderer keeps its session id across reconnects, including a switch to a
// different host. Only the same session and inventory may share a pending result.
export function SidebarArchivedChats(props: ArchiveProps) {
  const sessionId = useAppStore(() => getWebSocket()?.sessionId ?? "");
  const inventoryId = useAppStore(state => state.conversationInventoryInstanceId);
  return <ArchiveVisit key={`${sessionId}:${inventoryId}`} {...props} sessionId={sessionId} inventoryId={inventoryId} />;
}

// The archive visit owns its cursor and pending restores. The active reader and
// its directory cursor stay untouched while the user previews an archived thread.
function ArchiveVisit({ showProjectChats, projects, onNavigate, sessionId, inventoryId }: ArchiveProps & {
  sessionId: string;
  inventoryId: string | null;
}) {
  const { t, formatMessage } = useI18n();
  const conversations = useAppStore(state => state.conversations);
  const connected = useAppStore(state => state.isConnected) && Boolean(sessionId);
  const ownsVisit = () => getWebSocket()?.sessionId === sessionId
    && useAppStore.getState().conversationInventoryInstanceId === inventoryId;
  const previewId = useArchivedPreviewStore(state => state.conversation?.id);
  const directory = useConversationDirectory(true, { archived: true, sort_key: "updated_at", limit: PAGE_SIZE });
  const [expanded, setExpanded] = useState(false);
  const [restores, setRestores] = useState<Map<string, "pending" | "restored">>(() => new Map());
  const matches = useMemo(() => conversations
    .filter(item => !item.ephemeral && (item.archived || restores.has(item.id)) && item.conversationType !== "side_chat" && !item.attachedToThreadId
      && (showProjectChats || !projects.some(project => projectOwnsConversation(project, item))))
    .sort((left, right) => (right.updatedAt || "").localeCompare(left.updatedAt || "")),
    [conversations, restores, showProjectChats, projects]);
  const moreCached = !expanded && matches.length > PAGE_SIZE;
  const emptyLabel = !connected ? "sidebarElectron.archivedTasks.error"
    : showProjectChats ? "sidebarElectron.archivedTasks.empty"
    : directory.hasMore ? "sidebarElectron.archivedTasks.noMatchesYet" : "sidebarElectron.archivedTasks.noMatches";

  const restore = async (id: string) => {
    if (!connected || !ownsVisit() || restores.has(id)) return;
    setRestores(previous => new Map(previous).set(id, "pending"));
    try {
      const result = await setConversationArchived(id, false);
      if (!ownsVisit()) return;
      if (!commandResultSucceeded(result)) throw new Error(result.message);
      setRestores(previous => new Map(previous).set(id, "restored"));
      pushToast(formatMessage({ id: "settings.dataControls.archivedChats.unarchiveSuccessPlain" }), "info", undefined, {
        id: `unarchive-thread-${id}`,
        label: formatMessage({ id: "settings.dataControls.archivedChats.viewNow" }),
        onClick: () => {
          if (ownsVisit()) useAppStore.getState().requestConversationSwitch(id);
        },
      });
    } catch {
      if (!ownsVisit()) return;
      setRestores(previous => { const next = new Map(previous); next.delete(id); return next; });
      pushToast(formatMessage({ id: "settings.dataControls.archivedChats.unarchiveError" }), "error");
    }
  };
  const open = (conversation: ConversationMeta) => {
    if (restores.get(conversation.id) === "restored") useAppStore.getState().requestConversationSwitch(conversation.id);
    else void openArchivedConversationPreview(conversation);
    onNavigate?.();
  };

  return <div className="mc-sidebar-recent-list">
    {!matches.length && !directory.loading && !directory.error && <div role="status" className="mc-sidebar-archive-status">
      {formatMessage({ id: emptyLabel })}
    </div>}
    {(expanded ? matches : matches.slice(0, PAGE_SIZE)).map(item => <ArchivedSessionRow
      key={item.id} conversation={item} active={previewId === item.id} onOpen={open}
      restoring={restores.get(item.id) === "pending"}
      onRestore={connected && restores.get(item.id) !== "restored" ? restore : undefined}
    />)}
    {directory.error && <button type="button" className="mc-sidebar-more-recents" aria-label={t("重试")} onClick={directory.retry}>
      {formatMessage({ id: "sidebarElectron.archivedTasks.error" })} <span>{t("重试")}</span>
    </button>}
    {!directory.error && (moreCached || directory.hasMore) && <button type="button" className="mc-sidebar-more-recents"
      disabled={directory.loading} onClick={() => { setExpanded(true); if (!moreCached) directory.loadMore(); }}>{t("显示更多")}</button>}
    {directory.loading && <div role="status" className="mc-sidebar-archive-status">
      <LoadingIndicator size={16} aria-hidden="true" />{formatMessage({ id: "sidebarElectron.archivedTasks.loading" })}
    </div>}
  </div>;
}
