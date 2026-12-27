import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useSpotlightStore } from "./spotlight-store";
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
  const inertedWorkbenchChatRef = useRef<HTMLElement | null>(null);
  // Runs synchronously in commit before useFocusTrap's passive cleanup so a
  // stale #workbench-main-chat focus cannot be restored when closing while
  // workbench owns input.
  useLayoutEffect(() => {
    if (!open) return;
    return () => {
      const chat = document.getElementById("workbench-main-chat");
      if (chat && chat.dataset.inputSurface === "workbench" && !chat.inert) {
        chat.inert = true;
        inertedWorkbenchChatRef.current = chat;
      }
    };
  }, [open]);
  // Declared after useFocusTrap so its cleanup runs immediately after
  // useFocusTrap finishes restoring focus.
  useEffect(() => {
    if (!open) return;
    return () => {
      const chat = inertedWorkbenchChatRef.current;
      inertedWorkbenchChatRef.current = null;
      if (!chat || !chat.isConnected || chat.hidden) return;
      const state = useAppStore.getState();
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    };
  }, [open]);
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
