import { useAppStore } from "../stores";

export interface CodeMainChatVisibility {
  visible: boolean;
  auxiliarySlotId?: string;
}

/** All Code chat entry points use the same layout and focused pane. */
export function setCodeMainChatVisible(visible: boolean, options: {
  auxiliarySlotId?: string;
  preserveSplitLayout?: boolean;
  preserveFocus?: boolean;
} = {}) {
  const state = useAppStore.getState();
  const chat = state.panelSlots.find(slot => slot.kind === "chat");
  const auxiliary = state.panelSlots.find(slot => slot.id === options.auxiliarySlotId && (slot.kind === "editor" || slot.kind === "file"))
    ?? state.panelSlots.find(slot => slot.focused && (slot.kind === "editor" || slot.kind === "file"))
    ?? state.panelSlots.find(slot => slot.kind === "editor")
    ?? state.panelSlots.find(slot => slot.kind === "file");
  const maximized = state.panelSlots.find(slot => slot.maximized);
  // focusPanel transfers an existing maximization to its target. Clear it
  // before focusing so a close/open action actually restores the workspace.
  if (maximized) state.togglePanelMaximized(maximized.id);
  state.setWorkbenchLayout(visible || options.preserveSplitLayout ? "split" : "tabs");
  const target = visible ? chat : auxiliary;
  if (target && (!visible || !options.preserveFocus)) state.focusPanel(target.id);
}
