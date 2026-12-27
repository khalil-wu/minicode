import { useId } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import { ShortcutsTab } from "./ShortcutsTab";
import "./KeyboardShortcutsHelp.css";

// 323384.fwVb.eh passes a dialog to the same catalog and controls as settings.
export const KeyboardShortcutsHelp = () => {
  const { formatMessage } = useI18n();
  const title = useId();
  const open = useAppStore(state => state.shortcutsHelpOpen);
  const close = useAppStore(state => state.toggleShortcutsHelp);
  const dialogRef = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  if (!open) return null;

  return <div className="overlay-backdrop mc-shortcuts-help-backdrop" onClick={close}>
    <div ref={dialogRef} className="mc-shortcuts-help-dialog" role="dialog" aria-modal="true" aria-labelledby={title}
      tabIndex={-1} onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event)) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      <h2 id={title}>{formatMessage({ id: "settings.nav.keyboard-shortcuts" })}</h2>
      <ShortcutsTab readOnly />
      <button type="button" className="mc-shortcuts-help-close" aria-label={formatMessage({ id: "codex.dialog.closeButton" })} onClick={close}>
        <SettingsHotkeySourceIcon icon="close" />
      </button>
    </div>
  </div>;
};
