import { useI18n } from "../i18n";
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Folder, MoreHorizontal } from "../lib/icons";
import { conversationMenuIcons } from "./ConversationMenuIcons";
import { MenuControlSourceIcon } from "../lib/menu-control-source-icons";
import { Tip } from "../components/Tooltip";
import { ContextMenu } from "../components/ContextMenu";
import { useThreadOrganization } from "./ThreadOrganization";
import { threadOrganizationItems } from "./thread-organization-items";
import "./SidebarSectionMenu.css";
import { useAppStore } from "../stores";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { copyText } from "../lib/clipboard";
import { handoffConversationWorktree } from "../lib/handoff-worktree";
import { canOpenThreadWindow, openThreadWindow } from "./thread-window-actions";
import { useWorkspaceOpenMenu } from "./useWorkspaceOpenMenu";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { captureThreadActionOwner, executeThreadAction, type ThreadActionId, type ThreadActionOwner } from "../lib/thread-actions";
import { loadThreadAutomations, openThreadAutomationEditor } from "../lib/automations-navigation";
import { heartbeatRendererFactsForConversation, projectHeartbeatRendererEligibility } from "../chat/heartbeat-renderer-state";
import { canUpdateThreadReadState, formatThreadReadStateError, setThreadReadState } from "../chat/thread-read-state";
import type { ScheduledTaskEntry } from "../stores/types";
import "./ShellMenus.css";

type MenuOwner = ThreadActionOwner;
// 49173 WflE.U (509236@14563700) and HklR.t (182679@1098758):
// only the title uses menu-local letters, scoped to each open level.
const titleShortcuts = {
  archiveThread: "A", copyDeeplink: "L", copyConversationMarkdown: "M", copyWorkingDirectory: "D",
  markThreadUnread: "U", openThreadInNewWindow: "W", openSideChat: "S", toggleThreadPin: "P", renameThread: "R",
} as const;

const sourceIcon = (name: "copy" | "fork" | "local" | "worktree" | "new-chat" | "rename" | "archive" | "new-window" | "pin" | "unpin" | "scheduled-task") => <span aria-hidden="true" style={{
  width: 16, height: 16, background: "currentColor", mask: `url(${import.meta.env.BASE_URL}apps/thread-${name}.svg) center / contain no-repeat`,
}} />;

// kh2y.q only shows a bottom tooltip when the title itself overflows.
function ThreadTitleLabel({ title, menuOpen }: { title: string; menuOpen: boolean }) {
  const [overflowing, setOverflowing] = useState(false);
  return <Tip side="bottom" content={overflowing && !menuOpen ? title : null}>
    <span className="mc-header-thread-title-text" dir="auto"
      onPointerEnter={({ currentTarget }) => setOverflowing(currentTarget.scrollWidth > currentTarget.clientWidth)}>{title}</span>
  </Tip>;
}

/** Header actions capture the selected conversation, just like sidebar actions. */
export function ChatActionsButton({ title, projectName, projectIcon }: { title?: string; projectName?: string; projectIcon?: ReactNode }) {
  const menuId = useId();
  const organization = useThreadOrganization();
  const { t: tr, formatMessage, locale } = useI18n();
  const conversationId = useAppStore((state) => state.conversationId);
  const conversation = useAppStore((state) => state.conversations.find((item) => item.id === state.conversationId));
  const pendingOwner = useAppStore((state) => state.pendingConversationSwitchId);
  const workspaceRoot = useAppStore((state) => state.workingDirectory);
  const appMode = useAppStore((state) => state.appMode);
  const shortcutBindings = useAppStore((state) => state.shortcutBindings);
  const conversationRunning = useAppStore(state => Boolean(conversation?.sessionStatus === "running" || conversation?.sessionStatus === "waiting"
    || state.conversationStreaming[conversationId || ""] || state.isStreaming));
  const [menu, setMenu] = useState<{ owner: MenuOwner; anchor: HTMLButtonElement; focusFirst: boolean; position: { x: number; y: number } } | null>(null);
  const [busy, setBusy] = useState(false);
  const [automationInventory, setAutomationInventory] = useState<{ ownerId: string; state: "loading" | "ready" | "error"; tasks: ScheduledTaskEntry[]; error?: string } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useEffect(closeMenu, [conversationId, pendingOwner, workspaceRoot, appMode, closeMenu]);

  const runThreadAction = async (action: ThreadActionId, owner: MenuOwner) => {
    if (action === "copyDeeplink" || action === "copyWorkingDirectory" || action === "openSideChat") {
      await executeThreadAction(action, owner);
      return;
    }
    setBusy(true);
    try { await executeThreadAction(action, owner); }
    finally { setBusy(false); }
  };
  const copyMarkdown = async (owner: MenuOwner) => {
    const captured = { ...owner };
    try {
      const { loadConversationMarkdown } = await import("../chat/conversation-markdown");
      const markdown = await loadConversationMarkdown(captured);
      if (markdown !== null) await copyText(markdown, tr("复制为 Markdown"));
    }
    catch (error) { pushToast(error instanceof Error ? error.message : String(error), "error"); }
  };
  const fork = async (owner: MenuOwner, useWorktree: boolean) => {
    setBusy(true);
    try {
      const result = await sendClientCommandAwaitResult({
        type: "context.fork",
        conversation_id: owner.id,
        ...(owner.forkWorkspaceRoot ? { workspace_root: owner.forkWorkspaceRoot } : {}),
        message_id: owner.messages.at(-1)!.id,
        create_branch: true,
        activate: true,
      }, "context.fork");
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || tr("聊天操作未完成，请重试。"), "error");
        return;
      }
      if (useWorktree && result.data?.branch_created === true && !result.data?.superseded) {
        const branchId = String(result.data?.branch_conversation_id || "").trim();
        if (branchId && branchId !== owner.id) {
          await handoffConversationWorktree(branchId, `${owner.title || tr("新聊天")} · ${tr("分支")}`, "worktree");
        }
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };
  const owner = useMemo(() => menu && conversation?.id === menu.owner.id ? {
    ...menu.owner, title: conversation.title, pinned: Boolean(conversation.pinned), archived: Boolean(conversation.archived), isRunning: conversationRunning,
  } : undefined, [menu, conversation, conversationRunning]);
  const automationEligibility = useAppStore(state => {
    if (!owner) return null;
    const facts = heartbeatRendererFactsForConversation(state, owner.id, !state.isConnected, true);
    if (!facts) return "missing_conversation";
    facts.supportedHost = !owner.environment || owner.environment === "local";
    return projectHeartbeatRendererEligibility(facts).reason ?? "eligible";
  });
  const canLoadAutomations = Boolean(owner && !owner.archived && owner.workspaceRoot && (!owner.environment || owner.environment === "local"));
  useEffect(() => {
    const lookupOwner = menu?.owner;
    if (!lookupOwner || !canLoadAutomations) { setAutomationInventory(null); return; }
    let current = true;
    const request = loadThreadAutomations(lookupOwner);
    setAutomationInventory({ ownerId: lookupOwner.id, state: "loading", tasks: [] });
    void request.then(tasks => { if (current) setAutomationInventory({ ownerId: lookupOwner.id, state: "ready", tasks }); })
      .catch(error => { if (current) setAutomationInventory({ ownerId: lookupOwner.id, state: "error", tasks: [], error: error instanceof Error ? error.message : String(error) }); });
    return () => { current = false; };
  }, [menu, canLoadAutomations]);
  const inventory = automationInventory?.ownerId === owner?.id ? automationInventory : null;
  // 49173, 509236.6d399853fc.js Z14h@10336581 → LJc3.B@4851340.
  // Title menus expose only the current thread's active or paused heartbeat.
  const existingAutomation = inventory?.tasks.find(task => task.kind === "heartbeat" && task.conversation_id === owner?.id);
  const canAddAutomation = title === undefined && (automationEligibility === "eligible"
    || automationEligibility === "turn_in_progress" || automationEligibility === "resuming");
  const showAutomation = canLoadAutomations && (existingAutomation || canAddAutomation);
  const automationLoading = inventory?.state !== "ready" || (!existingAutomation && automationEligibility === "resuming");
  const workspaceItems = useWorkspaceOpenMenu(owner && (!owner.environment || owner.environment === "local") ? owner.workspaceRoot : undefined, Boolean(menu));
  const shortcut = (action: keyof typeof titleShortcuts) => title === undefined
    ? { shortcut: formatShortcutForDisplay(shortcutBindings[action]) }
    : { shortcut: titleShortcuts[action], menuShortcut: titleShortcuts[action] };
  const windowItems = [
    ...(owner && canOpenThreadWindow(owner) ? [{ id: "new-window", label: tr("在新窗口中打开"), icon: sourceIcon("new-window"), ...shortcut("openThreadInNewWindow"), onClick: () => void openThreadWindow(owner.id) }] : []),
    ...workspaceItems,
  ];
  // 49173, 663000@21543 → HklR.t → G6yb. The normal chat title
  // requests compact width. The overflow menu keeps its available width.
  const menuStyle = {
    maxWidth: title === undefined ? "calc(100vw - 16px)" : "min(282px, calc(100vw - 16px))",
    maxHeight: "calc(100dvh - 16px)",
  };
  const trigger = (
    <button
      type="button"
      className={title === undefined ? "btn-ghost mc-icon-button" : "mc-header-thread-title"}
      aria-label={title === undefined ? tr("聊天操作") : undefined}
      title={title === undefined ? tr("聊天操作") : undefined}
      aria-description={title !== undefined && projectName
        ? formatMessage({ id: "localConversation.header.project" }, { projectName }) : undefined}
      aria-haspopup="menu"
      aria-controls={menu ? menuId : undefined}
      aria-expanded={Boolean(menu)}
      disabled={!conversation || Boolean(pendingOwner) || busy}
      onKeyDown={event => {
        if (title === undefined || event.key !== "ArrowDown" || event.repeat || menu) return;
        event.preventDefault();
        event.currentTarget.click();
      }}
      onClick={(event) => {
        if (menu) { closeMenu(); return; }
        const requestedOwner = captureThreadActionOwner();
        if (!requestedOwner) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const x = title === undefined ? rect.right - 228 : rect.left;
        setMenu({ position: { x, y: rect.bottom + 6 }, owner: requestedOwner, anchor: event.currentTarget,
          focusFirst: title !== undefined && event.detail === 0 });
      }}
    >
      {title === undefined ? <MoreHorizontal size={16} aria-hidden="true" /> : <>
        {projectName && <Tip content={menu ? null : projectName}>
          <span className="mc-header-thread-project" aria-hidden="true">{projectIcon ?? <Folder size={16} />}</span>
        </Tip>}
        <ThreadTitleLabel title={title} menuOpen={Boolean(menu)} />
        <span className="mc-header-thread-chevron" aria-hidden="true"><MenuControlSourceIcon icon="chevronDownSmall" size={12} /></span>
      </>}
    </button>
  );

  if (!menu || !owner || owner.id !== conversationId || pendingOwner) return trigger;

  // 49173 Z14h → Z3nV.j (509236.6d399853fc.js@14401579): a chat title
  // groups Pin, Rename and Copy ahead of the remaining commands.
  const rename = owner.archived ? [] : [{
    id: "rename", label: tr("重命名"), icon: sourceIcon("rename"), ...shortcut("renameThread"),
    onClick: () => void runThreadAction("renameThread", owner),
  }];
  const pin = owner.archived || owner.conversationType === "side_chat" ? [] : [{
    id: "pin", label: formatMessage({ id: owner.pinned ? "sidebarElectron.unpinThreadShort" : "sidebarElectron.pinThreadShort" }),
    icon: sourceIcon(owner.pinned ? "unpin" : "pin"), ...shortcut("toggleThreadPin"),
    onClick: () => void runThreadAction("toggleThreadPin", owner),
  }];
  const copy = { id: "copy", label: tr("复制"), icon: sourceIcon("copy"), submenu: [
    { id: "copy-deeplink", label: tr("复制深度链接"), icon: sourceIcon("copy"), ...shortcut("copyDeeplink"), onClick: () => void runThreadAction("copyDeeplink", owner) },
    { id: "copy-markdown", label: tr("复制为 Markdown"), icon: sourceIcon("copy"), ...shortcut("copyConversationMarkdown"), onClick: () => void copyMarkdown(owner) },
    { id: "copy-workdir", label: tr("复制工作目录"), icon: sourceIcon("copy"), ...shortcut("copyWorkingDirectory"), disabled: !owner.workspaceRoot, onClick: () => void runThreadAction("copyWorkingDirectory", owner) },
  ] };
  const primary = title === undefined ? [...rename, ...pin] : [...pin, ...rename, copy];
  // 49173 Z14h (509236@10338485): the single-thread organization group
  // keeps the current project's name and uses the same guarded writes as the sidebar.
  const placement = title !== undefined && !owner.archived ? organization?.captureOrganization([owner.id]) : null;
  const organizationActions = placement ? threadOrganizationItems({
    ...placement.actions,
    currentProject: placement.actions.canRemoveProject ? placement.currentProject : "",
    projectOptions: organization?.projectOptions,
  }, formatMessage) : [];
  // Z14h (509236@10335192) includes the read toggle on chat titles.
  // Keep the revision of the item the user saw, as the sidebar row does.
  const readActions = title !== undefined && conversation && !owner.archived && canUpdateThreadReadState(conversation) ? [{
    id: "toggle-read", label: formatMessage({ id: conversation.hasUnreadTurn ? "sidebarElectron.markThreadRead" : "sidebarElectron.markThreadUnread" }),
    icon: conversationMenuIcons.read, ...shortcut("markThreadUnread"),
    onClick: () => {
      const unread = !conversation.hasUnreadTurn;
      void setThreadReadState(owner.id, unread, conversation.readState?.revision).then(result => {
        if (!commandResultSucceeded(result)) pushToast(formatThreadReadStateError(result, tr, { unread, locale }), "error");
      }).catch(() => pushToast(formatThreadReadStateError({}, tr, { unread, locale }), "error"));
    },
  }] : [];

  return <>
    {trigger}
    <ContextMenu id={menuId} focusFirst={menu.focusFirst} className="mc-chat-actions-menu" ariaLabel={title === undefined ? tr("聊天操作") : title} position={menu.position} anchor={menu.anchor} returnFocusTo={menu.anchor}
      align={title === undefined ? "end" : "start"} compactDropdown={menu.focusFirst ? "keyboard" : "pointer"}
      menuFlyouts style={menuStyle} onClose={closeMenu} items={[
      ...primary,
      ...(!owner.archived ? [
        { id: "sep-primary", label: "", separator: true },
        ...readActions, ...organizationActions,
        ...(readActions.length || organizationActions.length ? [{ id: "sep-read", label: "", separator: true }] : []),
        { id: "side-chat", label: formatMessage({ id: "threadHeader.openSideChat" }), icon: sourceIcon("new-chat"), ...shortcut("openSideChat"), onClick: () => void runThreadAction("openSideChat", owner) },
        ...(owner.messages.length ? [{ id: "fork", label: appMode === "cowork" ? tr("继续") : tr("分叉"), icon: sourceIcon("fork"), submenu: [
          { id: "fork-same", label: appMode === "cowork" ? (owner.isWorktree ? tr("在同一工作树中继续") : tr("在新聊天中继续")) : (owner.isWorktree ? tr("在同一工作树中创建聊天分支") : tr("创建聊天分支")),
            icon: sourceIcon(owner.isWorktree ? "worktree" : "local"), onClick: () => void fork(owner, false) },
          ...(owner.isGitRepo ? [{ id: "fork-worktree", label: appMode === "cowork" ? tr("在新工作树中继续") : tr("在新工作树中创建聊天分支"), icon: sourceIcon("worktree"), onClick: () => void fork(owner, true) }] : []),
        ] }] : []),
        ...(showAutomation ? [{ id: "scheduled-task", label: inventory?.state === "error"
          ? formatMessage({ id: "threadHeader.scheduledTaskUnavailable", defaultMessage: "Scheduled task unavailable" })
          : automationLoading
            ? formatMessage({ id: "threadHeader.loadingScheduledTask", defaultMessage: "Loading scheduled task…" })
            : existingAutomation
              ? formatMessage({ id: "sidebarElectron.editAutomation", defaultMessage: "Edit scheduled task" })
              : formatMessage({ id: "sidebarElectron.addAutomation", defaultMessage: "Add scheduled task…" }),
          icon: sourceIcon("scheduled-task"), disabled: automationLoading || (!existingAutomation && automationEligibility !== "eligible"),
          tooltip: inventory?.error, onClick: () => openThreadAutomationEditor(owner, existingAutomation) }] : []),
      ] : []),
      ...(title === undefined ? [
        ...(!owner.archived ? [{ id: "sep-copy", label: "", separator: true }] : []),
        copy,
      ] : []),
      ...(windowItems.length ? [{ id: "sep-window", label: "", separator: true }, ...windowItems] : []),
      ...(!owner.archived ? [
        { id: "sep-danger", label: "", separator: true },
        { id: "archive", label: tr("归档"), icon: sourceIcon("archive"), ...shortcut("archiveThread"), onClick: () => void runThreadAction("archiveThread", owner) },
        { id: "delete", label: tr("删除"), icon: conversationMenuIcons.delete, danger: true, onClick: () => void runThreadAction("deleteChat", owner) },
      ] : []),
    ]} />
  </>;
}
