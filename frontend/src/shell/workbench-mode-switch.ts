import { closeAutomations } from "../lib/automations-navigation";
import { closeCodeReview } from "../lib/code-review-navigation";
import { useAppStore } from "../stores";
import { setCodeMainChatVisible } from "./code-main-chat";

export type WorkbenchAppMode = "cowork" | "code" | "chat";

/**
 * 946952 RSO8/switchToMode and the sidebar/header mode pickers share one
 * transition: close workspace-level pages that only belong to the old mode,
 * then apply the mode-specific layout and focus rules.
 */
export function selectWorkbenchAppMode(mode: WorkbenchAppMode): void {
  closeAutomations();
  closeCodeReview();
  useAppStore.setState({
    modelsOpen: false,
    skillsMarketplaceOpen: false,
    skillsMarketplaceReturnTarget: "app",
    skillsMarketplaceReturnSettingsTab: null,
    projectsOpen: false,
  });
  const state = useAppStore.getState();
  const wasCode = state.appMode === "code";
  state.setAppMode(mode);
  if (mode === "code") {
    if (!wasCode && useAppStore.getState().rightPanelOpen) {
      useAppStore.setState({ rightPanelOpen: false, rightPanelExpanded: false });
    }
    const nextState = useAppStore.getState();
    if (!wasCode && nextState.workbenchLayout === "tabs") {
      setCodeMainChatVisible(true, { preserveFocus: true });
    }
    if (!wasCode || !nextState.panelSlots.some((slot) => slot.maximized)) {
      const editor = useAppStore.getState().panelSlots.find((slot) => slot.kind === "editor");
      if (editor) useAppStore.getState().focusPanel(editor.id);
    }
  }
}
