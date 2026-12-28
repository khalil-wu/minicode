/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useAppStore } from "../stores";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { DEFAULT_SHORTCUT_BINDINGS } from "./keyboard-shortcuts";
import { newConversationDraftContext } from "../stores/conversation-drafts";
import { closeModelsPage, navigatePageHistory, usePageHistory, visitNavigationRoot } from "./page-navigation";
import { openModelsAccounts, openSettings } from "./settings-navigation";
import { closeAutomations } from "./automations-navigation";

function HistoryOwner() { usePageHistory(); return null; }

beforeEach(() => {
  closeAutomations();
  useAppStore.setState({ pageNavigation: { activeRoot: "home", roots: {}, pending: null },
    conversationId: "model-navigation-owner", activeConversationDraftId: null, pendingConversationSwitchId: null,
    draft: "Retain this authored draft", workingDirectory: "/model-navigation-project", appMode: "cowork",
    settingsOpen: false, settingsTab: "general", modelsOpen: false, modelsSearchTarget: null,
    projectsOpen: false, skillsMarketplaceOpen: false, commandPaletteOpen: false, shortcutsHelpOpen: false,
    quickOpenVisible: false, liveArtifactsOpen: false, agentEditorOpen: false });
});
afterEach(cleanup);

it("opens the independent models root from the legacy provider entry without changing chat ownership", () => {
  render(<HistoryOwner />);
  act(() => useAppStore.setState({ settingsOpen: true, settingsTab: "appearance" }));
  act(() => openSettings("provider"));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: true, settingsOpen: false, settingsTab: "appearance",
    conversationId: "model-navigation-owner", draft: "Retain this authored draft", workingDirectory: "/model-navigation-project",
    pageNavigation: { activeRoot: "models", pending: null } });
  act(() => openModelsAccounts("听写模型"));
  expect(useAppStore.getState().modelsSearchTarget).toBe("听写模型");
  act(() => useAppStore.getState().setModelsSearchTarget(null));
  expect(useAppStore.getState().modelsSearchTarget).toBeNull();
});

it("keeps model and ordinary settings history distinct and restores models on the rail destination", () => {
  render(<HistoryOwner />);
  act(() => openModelsAccounts());
  act(() => openSettings("general"));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, settingsOpen: true });
  act(() => navigatePageHistory(-1));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: true, settingsOpen: false, pageNavigation: { pending: null } });
  act(() => navigatePageHistory(1));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, settingsOpen: true, pageNavigation: { pending: null } });
  act(() => visitNavigationRoot("projects"));
  act(() => visitNavigationRoot("models"));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: true, settingsOpen: false, projectsOpen: false });
  const count = useAppStore.getState().pageNavigation.roots.models!.entries.length;
  act(() => visitNavigationRoot("models"));
  expect(useAppStore.getState().pageNavigation.roots.models!.entries).toHaveLength(count);
  act(() => visitNavigationRoot("home"));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, pageNavigation: { activeRoot: "home", pending: null },
    conversationId: "model-navigation-owner", draft: "Retain this authored draft" });
});

it("closes competing overlays when entering models and closes models for existing overlay actions", () => {
  render(<HistoryOwner />);
  act(() => useAppStore.setState({ commandPaletteOpen: true, quickOpenVisible: true, shortcutsHelpOpen: true,
    liveArtifactsOpen: true, agentEditorOpen: true, skillsMarketplaceOpen: true }));
  act(() => openModelsAccounts());
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: true, settingsOpen: false, commandPaletteOpen: false,
    quickOpenVisible: false, shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false, skillsMarketplaceOpen: false });
  act(() => useAppStore.getState().toggleCommandPalette());
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, commandPaletteOpen: true });
  act(() => openModelsAccounts());
  act(() => useAppStore.getState().requestFileTreeReveal("/model-navigation-project"));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, appMode: "code" });
});

it.each([
  ["k", "KeyK", "commandPaletteOpen"],
  ["/", "Slash", "shortcutsHelpOpen"],
  ["p", "KeyP", "quickOpenVisible"],
] as const)("returns control to the Home root when Mod+%s replaces Models", (key, code, open) => {
  function KeyboardOwner() { useKeyboardShortcuts(); return null; }
  useAppStore.setState({ appMode: "code", shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
  render(<><HistoryOwner /><KeyboardOwner /></>);
  act(() => openModelsAccounts());
  const roots = useAppStore.getState().pageNavigation.roots;
  fireEvent.keyDown(window, { key, code, ctrlKey: true });
  expect(useAppStore.getState()[open]).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, appMode: "code",
    draft: "Retain this authored draft", pageNavigation: { activeRoot: "home", pending: null } });
  expect(useAppStore.getState().pageNavigation.roots).toEqual(roots);
  expect(useAppStore.getState().pageNavigation.areas?.home?.departedAt).toBeNull();
});

it("uncovers a Code draft without replaying a stale Home owner or changing panel focus", () => {
  const state = useAppStore.getState();
  const draft = newConversationDraftContext(state, state.workingDirectory, true, { appMode: "code" });
  useAppStore.setState({
    appMode: "code", conversationId: null, activeConversationDraftId: draft.id, conversationDrafts: { [draft.id]: draft },
    panelSlots: [{ id: "editor", kind: "editor", focused: true }],
    pageNavigation: { activeRoot: "home", roots: { home: { entries: [{ kind: "conversation", id: "prior" }], index: 0 } }, pending: null },
  });
  // With the native Code titlebar, HeaderBar and its history hook mount again on opening Models.
  act(() => openModelsAccounts());
  render(<HistoryOwner />);
  const slots = useAppStore.getState().panelSlots;
  act(() => closeModelsPage());
  expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: draft.id, appMode: "code",
    conversationId: null, pendingConversationSwitchId: null, modelsOpen: false, draft: "Retain this authored draft",
    pageNavigation: { activeRoot: "home", pending: null } });
  expect(useAppStore.getState().panelSlots).toBe(slots);
  expect(useAppStore.getState().conversationDrafts[draft.id]).toBe(draft);
});

it("restores the saved settings page from Code and keeps forward history when settings close", () => {
  useAppStore.setState({ appMode: "code" });
  render(<HistoryOwner />);
  act(() => openSettings("appearance"));
  act(() => openModelsAccounts());
  act(() => closeModelsPage());
  expect(useAppStore.getState()).toMatchObject({ appMode: "code", settingsOpen: true, settingsTab: "appearance",
    modelsOpen: false, pageNavigation: { activeRoot: "home", pending: null } });
  act(() => useAppStore.getState().toggleSettings());
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, appMode: "code", draft: "Retain this authored draft" });
  act(() => navigatePageHistory(1));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "appearance", appMode: "code" });
});

it("keeps the explicit Home rail action in cowork mode after opening Models from Code", () => {
  useAppStore.setState({ appMode: "code" });
  render(<HistoryOwner />);
  act(() => openModelsAccounts());
  act(() => visitNavigationRoot("home"));
  expect(useAppStore.getState()).toMatchObject({ appMode: "cowork", modelsOpen: false, draft: "Retain this authored draft",
    pageNavigation: { activeRoot: "home", pending: null } });
});

it("does not redirect an in-flight conversation switch or apply a stale search intent", () => {
  useAppStore.setState({ pendingConversationSwitchId: "next-owner" });
  act(() => openModelsAccounts("听写模型"));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, modelsSearchTarget: null,
    pendingConversationSwitchId: "next-owner", conversationId: "model-navigation-owner" });
});
