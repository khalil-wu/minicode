import { useI18n } from "../i18n";
import { memo, useRef, useState } from "react";
import type { Ref } from "react";
import type { DraggableAttributes } from "@dnd-kit/core";
import { Archive, CircleAlert, GitBranch, MoreHorizontal, RotateCcw } from "../lib/icons";
import type { ConversationMeta } from "../stores/types";
import { LoadingIndicator } from "../lib/codex-source-icons";
import { ThreadPullRequestBadge, type LinkedPullRequest } from "./ThreadPullRequestBadge";
import { IconAction, ConversationMenu, threadMenuIcon } from "./sidebarComponents";
import { canOpenThreadWindow, openThreadWindow, threadWindowModifier } from "./threadWindowActions";
import { SidebarMarqueeText } from "./SidebarMarqueeText";
import {
  sessionRowStyle,
  sessionMainButtonStyle,
  sessionTitleStyle,
  renameInputStyle,
} from "./sidebarStyles";

export type SessionRowWaitingKind = "approval" | "input" | "review";

export type SessionRowProps = {
  conversation: ConversationMeta;
  rowId?: string;
  sessionStatus: "running" | "waiting" | "idle" | "error";
  active: boolean;
  deleting?: boolean;
  menuOpen: boolean;
  renaming: boolean;
  renameValue: string;
  waitingLabel: string | null;
  waitingKind?: SessionRowWaitingKind | null;
  waitingProgress?: number | null;
  hasError?: boolean;
  hasDotUnread?: boolean;
  onSwitch: (id: string, rowId: string) => void;
  onSetMenuFor: (id: string | null) => void;
  onStartRename: (id: string, title: string, rowId?: string) => void;
  onRenameFromMenu?: (id: string, title: string, rowId?: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onSetRenameValue: (value: string) => void;
  onArchive: (id: string, archived: boolean) => void;
  onCopyLink: (id: string) => void;
  onCopyMarkdown: (id: string) => void;
  onHandoff: (id: string, target: "local" | "worktree") => void;
  onCopy: (path?: string) => void;
  onPin: (id: string, pinned: boolean) => void;
  onReadState: (id: string, hasUnreadTurn: boolean, expectedRevision: string) => void;
  onProjectChange: (id: string, projectId: string) => void;
  currentProject: string;
  projectOptions: { id: string; name: string }[];
  sectionOptions?: { id: string; name: string }[];
  currentSection?: string;
  onSectionChange?: (id: string, sectionId: string | null) => void;
  onNewSection?: (id: string) => void;
  pullRequest?: LinkedPullRequest | null;
  treeDepth?: number;
  dragActivatorRef?: Ref<HTMLButtonElement>;
  dragAttributes?: DraggableAttributes;
};

const SessionRowComponent = ({
  conversation,
  rowId,
  sessionStatus,
  active,
  deleting,
  menuOpen,
  renaming,
  renameValue,
  waitingLabel,
  waitingKind,
  waitingProgress,
  hasError,
  hasDotUnread,
  onSwitch,
  onSetMenuFor,
  onStartRename,
  onRenameFromMenu,
  onCommitRename,
  onCancelRename,
  onSetRenameValue,
  onArchive,
  onCopyLink,
  onCopyMarkdown,
  onHandoff,
  onCopy,
  onPin, onReadState, onProjectChange, currentProject, projectOptions,
  sectionOptions, currentSection, onSectionChange, onNewSection, pullRequest,
  treeDepth = 0,
  dragActivatorRef, dragAttributes,
}: SessionRowProps) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const c = conversation;
  const resolvedWaitingKind: SessionRowWaitingKind = waitingKind
    ?? (waitingLabel && /批准|approval|approve|permission/i.test(waitingLabel)
      ? "approval"
      : waitingLabel && /审阅|review/i.test(waitingLabel)
        ? "review"
        : "input");
  const waitingPillLabel = resolvedWaitingKind === "approval"
    ? (isEn ? "Needs approval" : "待批准")
    : resolvedWaitingKind === "review"
      ? (isEn ? "Needs review" : "待审阅")
      : (isEn ? "Needs input" : "待输入");
  const clampedWaitingProgress = typeof waitingProgress === "number" && Number.isFinite(waitingProgress)
    ? Math.max(0, Math.min(1, waitingProgress))
    : null;
  const showErrorIndicator = !deleting && (sessionStatus === "error" || Boolean(hasError));
  const rowRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const [contextInvocation, setContextInvocation] = useState<{ position: { x: number; y: number }; target: HTMLButtonElement } | null>(null);
  const presentationId = rowId || c.id;
  const menuId = `conversation-actions-${presentationId}`;
  return (
    <div
      ref={rowRef}
      className="session-row-hover"
      data-session-row="true"
      data-session-presentation={presentationId}
      data-active={active || undefined}
      data-unread={c.hasUnreadTurn && !active || undefined}
      data-menu-open={menuOpen || undefined}
      onContextMenu={event => {
        if (renaming || deleting) return;
        event.preventDefault(); event.stopPropagation();
        const target = rowRef.current!.querySelector<HTMLButtonElement>(":scope > button")!;
        setContextInvocation({ position: { x: event.clientX, y: event.clientY }, target });
        onSetMenuFor(presentationId);
      }}
      onKeyDown={event => {
        if (renaming || deleting || event.nativeEvent.isComposing || event.keyCode === 229
          || !(event.key === "ContextMenu" || event.key === "F10" && event.shiftKey)) return;
        event.preventDefault(); event.stopPropagation();
        const target = rowRef.current!.querySelector<HTMLButtonElement>(":scope > button")!;
        const bounds = target.getBoundingClientRect();
        setContextInvocation({ position: { x: bounds.left, y: bounds.bottom + 4 }, target });
        onSetMenuFor(presentationId);
      }}
      style={{
        ...sessionRowStyle,
        paddingLeft: `calc(var(--conversation-row-indent, 32px) + ${Math.min(treeDepth, 6) * 16}px)`,
        borderColor: "transparent",
        background: active ? "var(--surface-active)" : "transparent",
        opacity: c.archived || deleting ? 0.6 : 1,
      }}
    >
      {renaming ? (
        <div style={sessionMainButtonStyle}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <input
              autoFocus
              value={renameValue}
              aria-label={tr("重命名 {name}", { name: c.title })}
              onChange={(e) => onSetRenameValue(e.target.value)}
              onBlur={onCommitRename}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  onCommitRename();
                  queueMicrotask(() => rowRef.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true }));
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelRename();
                  queueMicrotask(() => rowRef.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true }));
                }
              }}
              style={renameInputStyle}
            />
          </div>
        </div>
      ) : (
        <button
          type="button"
          aria-current={active ? "page" : undefined}
          ref={dragActivatorRef}
          {...dragAttributes}
          disabled={c.archived || deleting}
          onClick={event => {
            if (canOpenThreadWindow(c) && threadWindowModifier(event)) {
              event.preventDefault(); event.stopPropagation();
              void openThreadWindow(c.id);
            } else onSwitch(c.id, presentationId);
          }}
          style={sessionMainButtonStyle}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <SidebarMarqueeText key={c.title}
              onDoubleClick={(e) => { e.stopPropagation(); onStartRename(c.id, c.title, presentationId); }}
              style={sessionTitleStyle}
            >
              {c.title}
              {c.branchKind === "context_fork" && (
                <span
                  title={tr("上下文分支")}
                  aria-label={tr("上下文分支")}
                  style={{ display: "inline-flex", marginLeft: 6, color: "var(--text-muted)", verticalAlign: "-2px" }}
                >
                  <GitBranch size={14} />
                </span>
              )}
              {c.branchKind === "clone" && (
                <span title={tr("会话副本")} aria-label={tr("会话副本")} style={{ marginLeft: 6, color: "var(--text-muted)", fontSize: "var(--text-3xs)" }}>
                  {tr("副本")}</span>
              )}
              {c.mergedIntoConversationId && (
                <span title={tr("已合并")} aria-label={tr("已合并")} style={{ marginLeft: 6, color: "var(--state-success)", fontSize: "var(--text-3xs)" }}>
                  {tr("已合并")}</span>
              )}
            </SidebarMarqueeText>
          </div>
        </button>
      )}

      {!deleting && pullRequest && <ThreadPullRequestBadge pr={pullRequest} />}
      {!deleting && sessionStatus === "running" && (
        <LoadingIndicator
          size={16}
          className="session-status-spinner mc-session-status-icon"
          aria-label={tr("任务运行中")}
        />
      )}
      {!deleting && sessionStatus === "waiting" && (
        <span
          className="mc-session-status-pill"
          data-waiting-kind={resolvedWaitingKind}
          role="status"
          aria-label={waitingLabel || waitingPillLabel}
          title={waitingLabel || waitingPillLabel}
        >
          {clampedWaitingProgress !== null && (
            <span
              className="mc-session-status-pill-progress"
              style={{ transform: `scaleX(${clampedWaitingProgress})` }}
              aria-hidden="true"
            />
          )}
          <span className="mc-session-status-pill-label">{waitingPillLabel}</span>
          {waitingLabel && waitingLabel !== waitingPillLabel && <span className="sr-only">{waitingLabel}</span>}
        </span>
      )}
      {showErrorIndicator && (
        <CircleAlert
          size={14}
          className="mc-session-status-icon mc-session-status-error"
          aria-label={isEn ? "Error" : "执行失败"}
        />
      )}

      {(c.hasUnreadTurn || hasDotUnread) && !active && !deleting && (
        <span
          className="mc-session-unread-dot"
          data-dot-notification={hasDotUnread && !c.hasUnreadTurn ? "true" : undefined}
          aria-label={tr("未读")}
        />
      )}
      {!deleting && <span className="session-row-archive">
        <IconAction
          hasPopup={false}
          label={tr(c.archived ? "取消归档" : "归档")}
          onClick={event => { event.stopPropagation(); onArchive(c.id, !c.archived); }}
        >
          {c.archived ? <RotateCcw size={14} /> : <Archive size={14} />}
        </IconAction>
      </span>}
      {!deleting && <span className="session-row-pin">
        <IconAction hasPopup={false} label={tr(c.pinned ? "取消固定" : "固定")} onClick={event => { event.stopPropagation(); onPin(c.id, !c.pinned); }}>
          {threadMenuIcon(c.pinned ? "pin-row-filled" : "pin-row")}
        </IconAction>
      </span>}
      <span className="session-row-actions" data-open={menuOpen || undefined}>
        <IconAction
          label={tr("会话操作")}
          buttonRef={menuButtonRef}
          expanded={menuOpen}
          controls={menuOpen ? menuId : undefined}
          disabled={deleting}
          onClick={(e) => { e.stopPropagation(); setContextInvocation(null); onSetMenuFor(menuOpen ? null : presentationId); }}
        >
          <MoreHorizontal size={14} />
        </IconAction>
      </span>
      {!deleting && menuOpen && (
        <ConversationMenu
          anchor={contextInvocation?.target ?? menuButtonRef.current}
          position={contextInvocation?.position}
          menuId={menuId}
          conversationId={c.id}
          workspaceRoot={c.executionCwd || c.worktreePath || c.workspaceRoot}
          conversationType={c.conversationType}
          environment={c.environment}
          archived={Boolean(c.archived)}
          isIsolated={Boolean(c.gitIsolated)}
          canCopy={Boolean(c.executionCwd || c.worktreePath || c.workspaceRoot)}
          canHandoff={Boolean(c.gitBranch || c.gitIsolated || c.worktreePath)}
          pinned={c.pinned} hasUnreadTurn={c.hasUnreadTurn} currentProject={currentProject} projectOptions={projectOptions}
          onPin={() => onPin(c.id, !c.pinned)}
          onReadState={c.readState ? () => onReadState(c.id, !c.hasUnreadTurn, c.readState!.revision) : undefined}
          onProjectChange={projectId => onProjectChange(c.id, projectId)}
          sectionOptions={sectionOptions} currentSection={currentSection}
          onSectionChange={sectionId => onSectionChange?.(c.id, sectionId)} onNewSection={onNewSection ? () => onNewSection(c.id) : undefined}
          onRename={() => (onRenameFromMenu ?? onStartRename)(c.id, c.title, presentationId)}
          onCopyLink={() => onCopyLink(c.id)}
          onCopyMarkdown={() => onCopyMarkdown(c.id)}
          onCopy={() => onCopy(c.executionCwd || c.worktreePath || c.workspaceRoot)}
          onHandoff={() => onHandoff(c.id, c.gitIsolated ? "local" : "worktree")}
          onArchive={() => onArchive(c.id, !c.archived)}
          onClose={() => onSetMenuFor(null)}
        />
      )}
    </div>
  );
};

SessionRowComponent.displayName = "SessionRow";

export const SessionRow = memo(SessionRowComponent);
