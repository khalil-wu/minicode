import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../i18n";
import { mountDialog } from "../overlays/DialogService";
import { SidebarCompactDialog } from "./SidebarCompactDialog";
import "./TabCloseConfirmationDialog.css";

// Codex Desktop 40556, webview/assets/async/626374.3e9b848ef2.js, vd6J.
function TabCloseConfirmationDialog({ pinnedTitle, onResult }: {
  pinnedTitle?: string;
  onResult: (confirmed: boolean) => void;
}) {
  const { formatMessage } = useI18n();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const all = pinnedTitle == null;
  const cancel = () => onResult(false);
  return <SidebarCompactDialog dialogRef={dialogRef} onClose={cancel}
    title={formatMessage({ id: all ? "codex.tabs.closeAll.title" : "codex.tabs.closePinned.title" })}
    subtitle={all ? formatMessage({ id: "codex.tabs.closeAll.description" })
      : formatMessage({ id: "codex.tabs.closePinned.description" }, { title: pinnedTitle })}
    onSubmit={event => { event.preventDefault(); onResult(true); }}
    actions={<>
      <button type="button" autoFocus className="mc-sidebar-compact-button mc-dialog-btn" data-variant="ghost" onClick={cancel}>
        {formatMessage({ id: all ? "codex.tabs.closeAll.cancel" : "codex.tabs.closePinned.cancel" })}
      </button>
      <button type="submit" className="mc-sidebar-compact-button mc-dialog-btn" data-variant="danger">
        {formatMessage({ id: all ? "codex.tabs.closeAll.confirm" : "codex.tabs.closePinned.confirm" })}
      </button>
    </>} />;
}

export function showTabCloseConfirmation(pinnedTitle?: string): Promise<boolean> {
  return mountDialog<boolean>(finish => <TabCloseConfirmationDialog pinnedTitle={pinnedTitle} onResult={finish} />);
}
