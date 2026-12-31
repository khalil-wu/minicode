import type { Ref } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { Check, Folder, Pin, Settings, X } from "../lib/icons";
import { setProjectPinned } from "../lib/project-pin";
import { saveProject } from "../lib/project-registry";
import { openSettings } from "../lib/settings-navigation";
import { desktop, isDesktop } from "../desktop/runtime";
import { useAppStore } from "../stores";
import { isImeComposingEvent, useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { pushToast } from "../overlays/ToastContainer";

export function SidebarProjectHoverCard({
  left,
  top,
  label,
  path,
  totalCount,
  activeCount,
  unreadCount,
  waitingCount,
  primaryFolder,
  sourceFolders,
  canRename = true,
  pinned,
  renaming,
  renameValue,
  onRenameValueChange,
  onStartRename,
  onCancelRename,
  onKeepOpen,
  onScheduleClose,
  onClose,
  cardRef,
  hostLabel,
  onManageConnection,
}: {
  left: number;
  top: number;
  label: string;
  path: string;
  totalCount: number;
  activeCount: number;
  unreadCount: number;
  waitingCount: number;
  primaryFolder?: string;
  sourceFolders?: readonly string[];
  canRename?: boolean;
  pinned: boolean;
  renaming: boolean;
  renameValue: string;
  onRenameValueChange: (value: string) => void;
  onStartRename: () => void;
  onCancelRename: () => void;
  onKeepOpen: () => void;
  onScheduleClose: () => void;
  onClose: () => void;
  cardRef?: Ref<HTMLDivElement>;
  hostLabel?: string;
  onManageConnection?: () => void;
}) {
  const { t: tr, formatMessage, locale } = useI18n();
  if (typeof document === "undefined") return null;

  // 946952 cS/cj project hover card: header rename + pin, recency/status
  // summary, source rows that open the folder, and Project settings action.
  const sources = (sourceFolders && sourceFolders.length > 0 ? [...sourceFolders]
    : primaryFolder ? [primaryFolder] : []).filter(Boolean);
  const displaySource = (value: string) => value.replace(/^\/Users\/[^/]+(?=\/|$)/u, "~");
  const separator = formatMessage({ id: "sidebarElectron.projectHoverCard.statusSeparator", defaultMessage: "·" });
  const summaryParts = [
    formatMessage({ id: "sidebarElectron.projectHoverCard.chatCount", defaultMessage: "{count, plural, one {# chat} other {# chats}}" }, { count: totalCount }),
    waitingCount > 0 ? formatMessage({ id: "sidebarElectron.projectHoverCard.waitingCount", defaultMessage: "{count} waiting" }, { count: waitingCount }) : null,
    unreadCount > 0 ? formatMessage({ id: "sidebarElectron.projectHoverCard.unreadCount", defaultMessage: "{count} unread" }, { count: unreadCount }) : null,
    activeCount > 0 ? formatMessage({ id: "sidebarElectron.projectHoverCard.activeCount", defaultMessage: "{count} active" }, { count: activeCount }) : null,
  ].filter((part): part is string => Boolean(part));
  const pinLabel = formatMessage({
    id: pinned ? "sidebarElectron.projectHoverCard.unpinProject" : "sidebarElectron.projectHoverCard.pinProject",
    defaultMessage: pinned ? "Unpin project" : "Pin project",
  });
  const projectSettingsLabel = formatMessage({ id: "sidebarElectron.projectHoverCard.editProject", defaultMessage: "Project settings" });
  const projectNameLabel = formatMessage({ id: "sidebarElectron.projectHoverCard.projectNameAriaLabel", defaultMessage: "Project name" });
  const renameErrorLabel = formatMessage({ id: "sidebarElectron.projectHoverCard.renameError", defaultMessage: "Failed to rename project" });
  const submitRename = () => {
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === label) {
      onCancelRename();
      return;
    }
    void saveProject({ path, name: trimmed })
      .then(() => onClose())
      .catch(() => {
        onCancelRename();
        pushToast(renameErrorLabel, "error");
      });
  };

  return createPortal(
    <div
      ref={cardRef}
      role="region"
      data-testid="project-hover-card"
      aria-label={label}
      className="mc-task-hover-card"
      style={{ position: "fixed", left, top, width: 280, zIndex: "var(--z-popover)" as unknown as number }}
      onPointerEnter={onKeepOpen}
      onPointerLeave={onScheduleClose}
      onMouseEnter={onKeepOpen}
      onMouseLeave={onScheduleClose}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="mc-task-hover-card-header">
        <div className="mc-task-hover-card-title-wrap">
          {renaming ? (
            <form
              style={{ display: "flex", alignItems: "center", gap: 4, flex: 1 }}
              onSubmit={(event) => {
                event.preventDefault();
                submitRename();
              }}
            >
              <input
                autoFocus
                className="mc-task-hover-card-title-input"
                aria-label={projectNameLabel}
                value={renameValue}
                onChange={(event) => onRenameValueChange(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposingEvent(event)) {
                    if (event.key === "Escape" || event.key === "Enter") event.stopPropagation();
                    return;
                  }
                  if (event.defaultPrevented) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    onCancelRename();
                  }
                }}
              />
              <button type="submit" className="mc-icon-button mc-icon-button-compact" aria-label={tr("保存")}><Check size={12} /></button>
            </form>
          ) : canRename ? (
            <button
              type="button"
              className="mc-task-hover-card-title-btn"
              title={locale === "en-US" ? "Click to rename project" : "点击重命名项目"}
              onClick={onStartRename}
            >
              {label}
            </button>
          ) : (
            <span className="mc-task-hover-card-title-btn" style={{ cursor: "default" }}>{label}</span>
          )}
        </div>
        <button
          type="button"
          className="mc-icon-button mc-icon-button-compact"
          aria-label={pinLabel}
          aria-pressed={pinned}
          title={pinLabel}
          onClick={() => setProjectPinned(path, !pinned, formatMessage)}
        >
          <Pin size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="mc-task-hover-card-summary" data-testid="project-hover-card-summary">
        {summaryParts.map((part, index) => (
          <span key={part}>{index > 0 && <span aria-hidden="true" className="mc-task-hover-card-status"> {separator} </span>}{part}</span>
        ))}
      </div>
      {isDesktop() && sources.length > 0 && (
        <div className="mc-task-hover-card-meta-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 2, borderTop: "1px solid var(--border-subtle)", paddingTop: 6, marginTop: 6 }}>
          {sources.map((folder) => {
            const shown = displaySource(folder);
            const openLabel = formatMessage({ id: "sidebarElectron.projectHoverCard.openSource", defaultMessage: "Open {source}" }, { source: shown });
            return (
              <button
                key={folder}
                type="button"
                className="btn-ghost"
                aria-label={openLabel}
                title={openLabel}
                style={{ justifyContent: "flex-start", gap: 6, minWidth: 0, padding: "3px 6px", fontSize: "calc(12px * var(--app-text-scale))" }}
                onClick={() => {
                  onClose();
                  void desktop()?.openPreferredPath(folder, undefined, { targetId: "fileManager", workspaceRoot: folder }).catch((err) => pushToast(String(err), "error"));
                }}
              >
                <Folder size={14} aria-hidden="true" />
                <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{shown}</span>
              </button>
            );
          })}
        </div>
      )}
      {hostLabel && onManageConnection && (
        <button
          type="button"
          className="btn-ghost"
          style={{ justifyContent: "flex-start", gap: 6, minWidth: 0, padding: "3px 6px", fontSize: "calc(12px * var(--app-text-scale))" }}
          onClick={() => {
            onClose();
            onManageConnection();
          }}
        >
          {formatMessage({ id: "sidebarElectron.projectHoverCard.manageConnectionForHost", defaultMessage: "Manage connection for {host}" }, { host: hostLabel })}
        </button>
      )}
      <div style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 4, marginTop: 6 }}>
        <button
          type="button"
          className="btn-ghost"
          aria-label={formatMessage({ id: "sidebarElectron.projectHoverCard.editProjectActionLabel", defaultMessage: "Project settings" })}
          style={{ justifyContent: "flex-start", gap: 6, minWidth: 0, padding: "3px 6px", fontSize: "calc(12px * var(--app-text-scale))" }}
          onClick={() => {
            onClose();
            useAppStore.setState({ projectEditTarget: path });
          }}
        >
          <Settings size={14} aria-hidden="true" />
          <span>{projectSettingsLabel}</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

export function SidebarRemoteHostEditorModal({
  hostKey,
  label,
  color,
  swatches,
  onLabelChange,
  onColorChange,
  onClose,
  onSave,
}: {
  hostKey: string;
  label: string;
  color: string;
  swatches: readonly string[];
  onLabelChange: (label: string) => void;
  onColorChange: (color: string) => void;
  onClose: () => void;
  onSave: () => void;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, dialogRef);
  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="mc-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <form
        className="mc-dialog-panel"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? "Edit remote host" : "编辑远程主机"}
        data-host-key={hostKey}
        style={{ width: 340, padding: 16, display: "grid", gap: 12 }}
        onSubmit={(event) => {
          event.preventDefault();
          onSave();
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h3 style={{ margin: 0, fontSize: "var(--text-base)" }}>{isEn ? "Edit remote host" : "编辑远程主机"}</h3>
          <button type="button" className="mc-icon-btn" aria-label={tr("关闭")} onClick={onClose}><X size={15} /></button>
        </div>
        <label style={{ display: "grid", gap: 4, fontSize: "var(--text-xs)" }}>
          <span>{isEn ? "Display name" : "显示名称"}</span>
          <input
            value={label}
            onChange={(event) => onLabelChange(event.target.value)}
            style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border-soft)", background: "var(--surface-base)", color: "var(--text-primary)" }}
          />
        </label>
        <div style={{ display: "grid", gap: 6, fontSize: "var(--text-xs)" }}>
          <span>{isEn ? "Accent color" : "识别配色"}</span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {swatches.map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={swatch}
                aria-pressed={color === swatch}
                onClick={() => onColorChange(swatch)}
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: "50%",
                  border: color === swatch ? "2px solid var(--text-primary)" : "1px solid var(--border-subtle)",
                  background: swatch,
                  cursor: "pointer",
                }}
              />
            ))}
          </div>
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="mc-dialog-btn" onClick={onClose}>{tr("取消")}</button>
          <button type="submit" className="mc-dialog-btn" data-primary="true">{tr("保存")}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
