/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "../stores";
import { closeAutomations, getAutomationsPageState, openAutomations } from "../lib/automations-navigation";
import { closeCodeReview, getCodeReviewRoute, openCodeReview } from "../lib/code-review-navigation";
import { runExtendedShortcutAction } from "../hooks/extended-shortcut-actions";
import { ensureCodePanelSlots } from "../stores/shared-helpers";
import { selectWorkbenchAppMode } from "./workbench-mode-switch";

const initial = useAppStore.getState();

describe("selectWorkbenchAppMode", () => {
  beforeEach(() => {
    useAppStore.setState({
      ...initial,
      appMode: "cowork",
      modelsOpen: true,
      skillsMarketplaceOpen: true,
      projectsOpen: true,
      rightPanelOpen: true,
      rightPanelExpanded: true,
      workbenchLayout: "split",
      panelSlots: ensureCodePanelSlots(initial.panelSlots),
      codeModeAutoCollapsedLeftSidebar: false,
    }, true);
    openAutomations();
    openCodeReview();
  });
  afterEach(() => {
    closeAutomations();
    closeCodeReview();
    useAppStore.setState(initial, true);
  });

  it("closes mode-specific pages and panels when switching to cowork", () => {
    expect(getAutomationsPageState().open).toBe(true);
    expect(getCodeReviewRoute().open).toBe(true);

    selectWorkbenchAppMode("cowork");

    expect(getAutomationsPageState().open).toBe(false);
    expect(getCodeReviewRoute().open).toBe(false);
    const state = useAppStore.getState();
    expect(state.appMode).toBe("cowork");
    expect(state.modelsOpen).toBe(false);
    expect(state.skillsMarketplaceOpen).toBe(false);
    expect(state.projectsOpen).toBe(false);
  });

  it("closes pages and collapses the right panel when entering code mode", () => {
    selectWorkbenchAppMode("code");

    expect(getAutomationsPageState().open).toBe(false);
    expect(getCodeReviewRoute().open).toBe(false);
    const state = useAppStore.getState();
    expect(state.appMode).toBe("code");
    expect(state.rightPanelOpen).toBe(false);
    expect(state.rightPanelExpanded).toBe(false);
    expect(state.projectsOpen).toBe(false);
    expect(state.panelSlots.find(slot => slot.focused)?.kind).toBe("editor");
  });

  it("handles the chat mode through the same transition", () => {
    selectWorkbenchAppMode("chat");

    expect(getAutomationsPageState().open).toBe(false);
    expect(getCodeReviewRoute().open).toBe(false);
    const state = useAppStore.getState();
    expect(state.appMode).toBe("chat");
    expect(state.modelsOpen).toBe(false);
    expect(state.skillsMarketplaceOpen).toBe(false);
    expect(state.projectsOpen).toBe(false);
  });

  it("routes switchToMode shortcuts through the shared transition", () => {
    openAutomations();
    openCodeReview();
    useAppStore.setState({ modelsOpen: true, projectsOpen: true });

    expect(runExtendedShortcutAction("switchToMode2", () => [])).toBe(true);

    expect(getAutomationsPageState().open).toBe(false);
    expect(getCodeReviewRoute().open).toBe(false);
    const state = useAppStore.getState();
    expect(state.appMode).toBe("code");
    expect(state.modelsOpen).toBe(false);
    expect(state.projectsOpen).toBe(false);
    expect(state.rightPanelOpen).toBe(false);
  });
});
