import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { Check, Pin, X } from "../lib/icons";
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
  pinned,
  renaming,
  renameValue,
  onRenameValueChange,
  onStartRename,
  onCancelRename,
  onKeepOpen,
  onScheduleClose,
  onClose,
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
  pinned: boolean;
  renaming: boolean;
  renameValue: string;
  onRenameValueChange: (value: string) => void;
  onStartRename: () => void;
  onCancelRename: () => void;
  onKeepOpen: () => void;
  onScheduleClose: () => void;
  onClose: () => void;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      role="region"
      data-testid="project-hover-card"
      aria-label={label}
      className="mc-task-hover-card"
      style={{ position: "fixed", left, top, width: 280, zIndex: "var(--z-popover)" as unknown as number }}
      onMouseEnter={onKeepOpen}
      onMouseLeave={onScheduleClose}
      onClick={(event) => event.stopPropagation()}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginBottom: 6 }}>
        {renaming ? (
          <form
            style={{ display: "flex", alignItems: "center", gap: 4, flex: 1 }}
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = renameValue.trim();
              onCancelRename();
              if (trimmed && trimmed !== label) {
                void saveProject({ path, name: trimmed }).catch((err) => pushToast(String(err), "error"));
              }
            }}
          >
            <input
              autoFocus
              aria-label={isEn ? "Project name" : "项目名称"}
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
              style={{ flex: 1, minWidth: 0, fontSize: "var(--text-xs)", padding: "2px 6px", borderRadius: 4, border: "1px solid var(--focus-ring)", background: "var(--surface-base)", color: "var(--text-primary)" }}
            />
            <button type="submit" className="mc-icon-button mc-icon-button-compact" aria-label={tr("保存")}><Check size={12} /></button>
          </form>
        ) : (
          <button
            type="button"
            className="mc-task-hover-card-title-btn"
            title={isEn ? "Click to rename project" : "点击重命名项目"}
            onClick={onStartRename}
            style={{ fontWeight: "var(--fw-semibold)", fontSize: "var(--text-sm)", textAlign: "left", background: "transparent", border: 0, color: "var(--text-primary)", cursor: "pointer", padding: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {label}
          </button>
        )}
        <span style={{ fontSize: "11px", color: "var(--text-muted)", flexShrink: 0 }}>
          {isEn ? `${totalCount} chats` : `${totalCount} 个聊天`}
        </span>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: "11px", color: "var(--text-secondary)", marginBottom: 8 }}>
        <span>{isEn ? `Active: ${activeCount}` : `活跃 ${activeCount}`}</span>
        <span>{isEn ? `Unread: ${unreadCount}` : `未读 ${unreadCount}`}</span>
        <span>{isEn ? `Waiting: ${waitingCount}` : `待审批 ${waitingCount}`}</span>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {isDesktop() && primaryFolder && (
          <button type="button" className="btn-ghost" style={{ fontSize: "11px", padding: "3px 6px" }} onClick={() => {
            onClose();
            void desktop()?.openPreferredPath(primaryFolder, undefined, { targetId: "fileManager", workspaceRoot: primaryFolder }).catch((err) => pushToast(String(err), "error"));
          }}>
            {isEn ? "Open folder" : "打开目录"}
          </button>
        )}
        <button type="button" className="btn-ghost" style={{ fontSize: "11px", padding: "3px 6px" }} onClick={() => {
          setProjectPinned(path, !pinned, formatMessage);
        }}>
          <Pin size={11} aria-hidden="true" />
          <span>{pinned ? tr("取消固定") : tr("固定")}</span>
        </button>
        <button type="button" className="btn-ghost" style={{ fontSize: "11px", padding: "3px 6px" }} onClick={() => {
          onClose();
          useAppStore.setState({ projectEditTarget: path });
        }}>
          {tr("编辑")}
        </button>
        <button type="button" className="btn-ghost" style={{ fontSize: "11px", padding: "3px 6px" }} onClick={() => {
          onClose();
          openSettings("connections");
        }}>
          {isEn ? "Remote" : "远程连接"}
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
