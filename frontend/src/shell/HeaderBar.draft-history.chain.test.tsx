/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HeaderBar } from "./HeaderBar";
import { MainSlots } from "./MainSlots";
import { startExtendedConversationDraft } from "../stores/conversation-drafts";
import { ToastContainer } from "../overlays/ToastContainer";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { emptyComposerDraft, flushComposerDrafts } from "../stores/composer-drafts";
import { handleSessionEvent } from "../chat/session-events";
import { sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import type { ServerEvent } from "../protocol/events";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import { richComposerSchema as schema, richDocumentState } from "../composer/rich-composer-document";
import { SidebarLeft } from "./SidebarLeft";
import { visitNavigationRoot } from "../lib/page-navigation";
import { closeAutomations, getAutomationsPageState } from "../lib/automations-navigation";
import { publishWorkbenchEditorStatus } from "./workbench-status-store";
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), fetchDraftModelSelection: vi.fn(async () => ({
  current_model: "fixture", available_models: ["fixture"], available_permission_modes: ["confirm"], feature_flags: {}, composer_commands: [],
})) }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: vi.fn(() => true), sendClientCommandAwaitResult: vi.fn() }));
const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as never;
beforeEach(async () => {
  closeAutomations();
  await waitComposerDraftRecovery(); vi.clearAllMocks(); localStorage.clear();
  useAppStore.setState({ leftSidebarWidth: 280, leftSidebarExpandedWidth: 280, pageNavigation: { activeRoot: "home", roots: {}, pending: null }, ...emptyComposerDraft(), conversationId: "A", activeConversationDraftId: null, conversationDrafts: {},
    homeConversationDraftIds: {}, conversations: [{ id: "A", title: "A", workspaceRoot: "C:/project" }, { id: "B", title: "B", workspaceRoot: "C:/project" }],
    messages: [], conversationMessages: {}, conversationStreaming: {}, conversationWorkbenchStates: {}, workspaceComposerDrafts: {},
    conversationAgentStates: {}, pendingConversationSwitchId: null, pendingConversationCreateId: null, workingDirectory: "C:/project",
    runtimeSession: null, editorTabs: [], activeTabPath: null, activeEditorPath: null, isConnected: true, composerDraftsReady: true,
    appMode: "cowork", settingsOpen: false, settingsTab: "general", browserSettingsSection: "general", projectsOpen: false,
    skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceSelectedPluginId: null,
    skillsMarketplaceSelectedCategoryId: null });
});
afterEach(async () => { cleanup(); await flushComposerDrafts(); });

it("uses plugin page history from buttons and navigation shortcuts while editor history remains available", () => {
  act(() => useAppStore.getState().setAppMode("code"));
  navigation();
  const onEditorBack = vi.fn();
  const onEditorForward = vi.fn();
  window.addEventListener("editor:navigate-back", onEditorBack);
  window.addEventListener("editor:navigate-forward", onEditorForward);
  act(() => publishWorkbenchEditorStatus({ fileName: "app.ts", filePath: "C:/project/app.ts", dirty: true, readOnly: false,
    cursorText: "Ln 1, Col 1", canGoToLine: true, canGoBack: true, canGoForward: true, indentLabel: "Spaces: 2",
    encoding: "UTF-8", eol: "LF", languageLabel: "TypeScript", saveStatus: "idle", errorCount: 0, warningCount: 0,
    predictionLabel: "", predictionPending: false, predictionError: false }));
  try {
    act(() => visitNavigationRoot("plugins"));
    act(() => useAppStore.setState({ skillsMarketplaceSelectedPluginId: "real-plugin" }));
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "前进" }));
    expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBe("real-plugin");
    act(() => window.dispatchEvent(new Event("navigate-back")));
    expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBeNull();
    act(() => window.dispatchEvent(new Event("navigate-forward")));
    expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBe("real-plugin");
    expect(onEditorBack).not.toHaveBeenCalled();
    expect(onEditorForward).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("editor:navigate-back", onEditorBack);
    window.removeEventListener("editor:navigate-forward", onEditorForward);
    act(() => publishWorkbenchEditorStatus(null));
  }
});

function DraftInput() {
  const draft = useAppStore(state => state.draft);
  const document = useAppStore(state => state.richDraft);
  const owner = useAppStore(state => state.activeConversationDraftId || state.conversationId || "");
  return <ComposerTextarea rich documentKey={owner} value={draft} richDocument={document}
    onChange={(value, _selection, rich) => useAppStore.getState().setDraft(value, rich)} onSubmit={() => {}} />;
}

it("returns through actual Back/Forward to an independent same-project draft with its original rich selection and file", async () => {
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  render(<><HeaderBar leftPanelAvailable={false} leftPanelOpen={false} rightPanelAvailable={false} rightPanelOpen={false}
    onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} /><DraftInput /></>);
  let old = "", next = "";
  await act(async () => { old = useAppStore.getState().startConversationDraft({ workspaceRoot: "C:/project", bindWorkspace: true }); });
  const reference = { kind: "plugin" as const, name: "电脑", configName: "computer-use@runtime", path: "plugin://computer-use@runtime", pluginPath: "C:/plugins/computer-use", iconVariant: "composer" as const };
  const saved = { ...richDocumentState(schema.node("doc", null, schema.node("paragraph", null, [schema.text("prefix "), schema.nodes.context_mention.create({ reference }), schema.text(" tail")]))),
    selection: { start: 7, end: 7 } };
  const file = new File(["unsaved original bytes"], "original.txt", { type: "text/plain" });
  const attachment = { id: "original-file", name: file.name, type: file.type, size: file.size, localFile: file, status: "ready" as const };
  act(() => useAppStore.setState({ draft: saved.markdown, richDraft: saved, selectedMentions: [reference], attachments: [attachment] }));
  await act(async () => { next = useAppStore.getState().startConversationDraft({ workspaceRoot: "C:/project", bindWorkspace: true, forceNew: true }); });
  expect(next).not.toBe(old);
  expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: next, draft: "", selectedMentions: [], selectedSkills: [], attachments: [] });
  act(() => useAppStore.getState().setDraft("help me create a skill"));
  fireEvent.click(screen.getByRole("button", { name: /后退|previous/i }));
  expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: old, draft: saved.markdown, richDraft: saved, selectedMentions: [reference] });
  expect(useAppStore.getState().attachments[0].localFile).toBe(file);
  expect(window.getSelection()!.anchorOffset).toBe(7);
  fireEvent.click(screen.getByRole("button", { name: /前进|next/i }));
  expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: next, draft: "help me create a skill", attachments: [] });
  expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "user_message" }));
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
});

it("returns to an authored local draft and forwards to a real conversation through its causal switch, with zero create", async () => {
  render(<HeaderBar leftPanelAvailable={false} leftPanelOpen={false} rightPanelAvailable={false} rightPanelOpen={false}
    onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />);
  let draft = "";
  await act(async () => { draft = useAppStore.getState().startConversationDraft({ workspaceRoot: "C:/project", bindWorkspace: true }); });
  act(() => useAppStore.getState().setDraft("keep this history draft"));
  act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "B" }));
  fireEvent.click(screen.getByRole("button", { name: /后退|previous/i }));
  expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: draft, conversationId: null, draft: "keep this history draft" });
  fireEvent.click(screen.getByRole("button", { name: /前进|next/i }));
  const command = vi.mocked(sendClientCommand).mock.calls.find(([command]) => command.type === "conversation.switch")![0];
  expect(command).toMatchObject({ type: "conversation.switch", conversation_id: "B" });
  expect(useAppStore.getState().pendingConversationSwitchId).toBe("B");
  act(() => handleSessionEvent({ type: "conversation.switched", conversation_id: "B", client_command_id: command.client_command_id,
    client_command_type: "conversation.switch", conversation: { id: "B", title: "B", workspace_root: "C:/project", messages: [] } } as ServerEvent, buffers));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "B", activeConversationDraftId: null, pendingConversationSwitchId: null });
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
});

it("localizes the empty title while leaving stored names and nonempty threads untouched", async () => {
  const conversation = { id: "A", title: "New chat", messageCount: 0, updatedAt: "today" };
  useAppStore.setState({ conversations: [conversation] });
  const { container } = render(<HeaderBar nativeTitlebar showConversationTitle leftPanelAvailable leftPanelOpen
    rightPanelAvailable rightPanelOpen onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />);
  const label = () => container.querySelector(".mc-header-thread-title-text")?.textContent;
  expect(label()).toBe("新聊天");
  await waitFor(() => expect(container.querySelector("button.mc-header-thread-title")?.textContent).toBe("新聊天"));
  expect(useAppStore.getState().conversations[0].title).toBe("New chat");
  act(() => useAppStore.setState({ conversations: [{ ...conversation, messageCount: 1 }] }));
  expect(label()).toBe("New chat");
  act(() => useAppStore.setState({ conversations: [{ ...conversation, title: "Custom name" }] }));
  expect(label()).toBe("Custom name");
});

it("opens the native title menu from the keyboard and restores focus on Escape", async () => {
  const { container } = render(
    <HeaderBar nativeTitlebar showConversationTitle leftPanelAvailable leftPanelOpen rightPanelAvailable rightPanelOpen
      onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />,
  );
  const trigger = await screen.findByRole("button", { name: "A", exact: true });
  expect(container.querySelectorAll(".mc-header-thread-title")).toHaveLength(1);
  expect(trigger.querySelector(".mc-header-thread-title-text")?.textContent).toBe("A");
  expect(trigger.querySelector(".mc-header-thread-chevron")).toBeTruthy();
  expect(trigger.querySelector(".mc-header-thread-project")).toBeTruthy();
  expect(trigger.getAttribute("aria-description")).toBe("项目：project");
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  expect(screen.queryByRole("button", { name: "聊天操作" })).toBeNull();
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const menu = await screen.findByRole("menu", { name: "A" });
  expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "置顶", exact: true }));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "重命名" }));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "复制", exact: true }));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
});

function navigation() {
  render(<><HeaderBar leftPanelAvailable leftPanelOpen rightPanelAvailable={false} rightPanelOpen={false}
    onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} /><SidebarLeft /></>);
  return { back: screen.getByRole("button", { name: "后退" }), forward: screen.getByRole("button", { name: "前进" }) };
}

it("keeps native history on the active settings owner and lets the instructions editor guard Back", () => {
  navigation();
  act(() => { useAppStore.getState().setDraft("unsent"); useAppStore.getState().toggleSettings(); });
  act(() => useAppStore.getState().setSettingsTab("personalization"));
  act(() => useAppStore.getState().setSettingsTab("pets"));
  const back = () => act(() => window.dispatchEvent(new Event("navigate-back")));
  const forward = () => act(() => window.dispatchEvent(new Event("navigate-forward")));
  const dialog = render(<div role="dialog" aria-modal="true"><button>Cancel</button></div>);
  back();
  expect(useAppStore.getState().settingsTab).toBe("pets");
  dialog.unmount();
  const recording = render(<button data-shortcut-recording="true">Record</button>);
  back();
  expect(useAppStore.getState().settingsTab).toBe("pets");
  recording.unmount();
  back();
  expect(useAppStore.getState().settingsTab).toBe("personalization");
  const onBack = vi.fn();
  const editor = (hidden: boolean) => <main className="settings-workspace">
    <div className="settings-tab-pane" hidden={hidden}><section className="personalization-instructions-page">
      <button className="personalization-back" onClick={onBack}>Guard Back</button>
    </section></div>
  </main>;
  const instructions = render(editor(false));
  back();
  expect(onBack).toHaveBeenCalledOnce();
  forward();
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "personalization", draft: "unsent" });
  instructions.rerender(editor(true));
  forward();
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "pets", draft: "unsent" });
});

it("visits settings and catalog pages in the active root and preserves the chat draft through Back/Forward", () => {
  const { back, forward } = navigation();
  act(() => { useAppStore.getState().setDraft("unsent in A"); useAppStore.getState().toggleSettings(); });
  expect(back.hasAttribute("disabled")).toBe(false);
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, conversationId: "A", draft: "unsent in A" });
  fireEvent.click(forward);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general" });
  act(() => useAppStore.getState().setSettingsTab("skills"));
  act(() => useAppStore.getState().toggleSkillsMarketplace("settings", "plugins"));
  expect(useAppStore.getState().pageNavigation.activeRoot).toBe("home");
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "skills", skillsMarketplaceOpen: false });
  fireEvent.click(forward);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, skillsMarketplaceOpen: true, skillsMarketplaceReturnTarget: "settings" });
  expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch" }));
});

it("opens Scheduled on the first click after New Chat and Projects, keeping the draft on Home", async () => {
  localStorage.setItem("minicode.sidebar.organizeMode", "list");
  navigation();
  const click = (name: string) => fireEvent.click(screen.getAllByRole("button", { name, exact: true })[0]);
  click("更多");
  fireEvent.click(screen.getByRole("menuitem", { name: "定时任务" }));
  expect(getAutomationsPageState().open).toBe(true);
  await act(async () => { click("新聊天"); });
  const id = useAppStore.getState().activeConversationDraftId;
  expect(id).toBeTruthy();
  act(() => useAppStore.getState().setDraft("Keep the scheduled page separate"));
  click("项目");
  expect(useAppStore.getState().projectsOpen).toBe(true);
  click("更多");
  fireEvent.click(screen.getByRole("menuitem", { name: "定时任务" }));
  expect(getAutomationsPageState().open).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ projectsOpen: false, pageNavigation: {
    activeRoot: "automations", pending: null, roots: { automations: { entries: [{ kind: "automations" }], index: 0 } },
  } });
  act(() => visitNavigationRoot("home"));
  expect(getAutomationsPageState().open).toBe(false);
  expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: id, draft: "Keep the scheduled page separate" });
});

it.each(["draft", "conversation"])("resumes the plugin tab after returning to the same %s and visiting Projects", async kind => {
  localStorage.setItem("minicode.sidebar.organizeMode", "list");
  const { back, forward } = navigation();
  const click = (name: string) => fireEvent.click(screen.getAllByRole("button", { name, exact: true })[0]);
  if (kind === "draft") await act(async () => { click("新聊天"); });
  act(() => useAppStore.getState().setDraft("unsent before catalog"));
  const { activeConversationDraftId, conversationId } = useAppStore.getState();
  click("插件");
  click("技能");
  click("返回应用");
  expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: false, activeConversationDraftId, conversationId,
    draft: "unsent before catalog", pageNavigation: { activeRoot: "home" } });
  click("项目");
  click("插件");
  expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills", projectsOpen: false });
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins" });
  fireEvent.click(forward);
  expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills" });
});

it("resumes independent root histories including settings and plugin detail routes", () => {
  const { back, forward } = navigation();
  act(() => useAppStore.getState().toggleSettings());
  act(() => visitNavigationRoot("plugins"));
  expect(back.hasAttribute("disabled")).toBe(true);
  act(() => useAppStore.setState({ skillsMarketplaceSelectedPluginId: "real-plugin" }));
  expect(back.hasAttribute("disabled")).toBe(false);
  fireEvent.click(back);
  expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBeNull();
  act(() => visitNavigationRoot("home"));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, skillsMarketplaceOpen: false });
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, conversationId: "A" });
  act(() => visitNavigationRoot("plugins"));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, skillsMarketplaceOpen: true, skillsMarketplaceSelectedPluginId: null });
  expect(back.hasAttribute("disabled")).toBe(true);
  fireEvent.click(forward);
  expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBe("real-plugin");
});

it("waits for a real conversation ACK and retains history after a rejected switch", () => {
  const { back, forward } = navigation();
  act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "B" }));
  act(() => useAppStore.getState().toggleSettings());
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, conversationId: "B" });
  fireEvent.click(back);
  expect(useAppStore.getState().pendingConversationSwitchId).toBe("A");
  expect(back.hasAttribute("disabled")).toBe(true);
  expect(forward.hasAttribute("disabled")).toBe(true);
  act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
  expect(useAppStore.getState().conversationId).toBe("B");
  fireEvent.click(forward);
  expect(useAppStore.getState().settingsOpen).toBe(true);
  fireEvent.click(back);
  fireEvent.click(back);
  const command = vi.mocked(sendClientCommand).mock.calls.filter(([command]) => command.type === "conversation.switch").at(-1)![0];
  act(() => handleSessionEvent({ type: "conversation.switched", conversation_id: "A", client_command_id: command.client_command_id,
    client_command_type: "conversation.switch", conversation: { id: "A", title: "A", workspace_root: "C:/project", messages: [] } } as ServerEvent, buffers));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "A", pendingConversationSwitchId: null });
  expect(back.hasAttribute("disabled")).toBe(true);
  expect(forward.hasAttribute("disabled")).toBe(false);
});

it("keeps a normal conversation visit inside its active root", () => {
  const { back } = navigation();
  fireEvent.click(screen.getByRole("button", { name: "插件", exact: true }));
  act(() => {
    useAppStore.setState({ skillsMarketplaceOpen: false });
    useAppStore.getState().applyConversationSwitched({ conversationId: "B" });
  });
  expect(useAppStore.getState().pageNavigation.activeRoot).toBe("plugins");
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: true, conversationId: "B" });
  act(() => visitNavigationRoot("home"));
  expect(useAppStore.getState().pendingConversationSwitchId).toBe("A");
});

it("reselects Home from settings by restoring the recent Home target, then opens the draft landing from a chat", async () => {
  const { back, forward } = navigation();
  act(() => useAppStore.getState().setDraft("original A draft"));
  act(() => useAppStore.getState().toggleSettings());
  act(() => visitNavigationRoot("home"));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, conversationId: "A", draft: "original A draft" });
  expect(back).toHaveProperty("disabled", true);
  expect(forward).toHaveProperty("disabled", false);
  fireEvent.click(forward);
  expect(useAppStore.getState().settingsOpen).toBe(true);
  act(() => visitNavigationRoot("home"));
  await act(async () => { visitNavigationRoot("home"); });
  expect(useAppStore.getState().activeConversationDraftId).toBeTruthy();
  expect(useAppStore.getState().conversationWorkbenchStates.A.draft).toBe("original A draft");
});

it("records first root departure and expires the separate area target after eight minutes", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  try {
    navigation();
    fireEvent.click(screen.getByRole("button", { name: "插件", exact: true }));
    expect(useAppStore.getState().pageNavigation.areas?.home?.departedAt).toBe(1_000);
    expect(useAppStore.getState().pageNavigation.areas?.plugins?.departedAt).toBeNull();
    act(() => visitNavigationRoot("home"));
    act(() => useAppStore.getState().toggleSettings());
    clock.mockReturnValue(481_000);
    await act(async () => { visitNavigationRoot("home"); });
    expect(useAppStore.getState().activeConversationDraftId).toBeTruthy();
    expect(useAppStore.getState().settingsOpen).toBe(false);
  } finally { clock.mockRestore(); }
});

it("restores an initially empty Home as a local draft after another root visits a conversation", async () => {
  useAppStore.setState({ conversationId: null });
  navigation();
  fireEvent.click(screen.getByRole("button", { name: "插件", exact: true }));
  act(() => {
    useAppStore.setState({ skillsMarketplaceOpen: false,
      conversations: [{ id: "B", title: "B", workspaceRoot: "C:/other-project" }] });
    useAppStore.getState().applyConversationSwitched({ conversationId: "B" });
    useAppStore.setState({ workingDirectory: "C:/other-project" });
  });
  await act(async () => { visitNavigationRoot("home"); });
  expect(useAppStore.getState()).toMatchObject({ conversationId: null, pageNavigation: { activeRoot: "home", pending: null } });
  expect(useAppStore.getState().activeConversationDraftId).toBeTruthy();
  const state = useAppStore.getState();
  expect(state.conversationDrafts[state.activeConversationDraftId!].workspaceRoot).toBe("C:/project");
});

it("FE-CODE-SETTINGS-BACK-EXITS-WORKSPACE: keeps Code mode, collapsed left sidebar, dirty editor state, and draft when returning from settings via Back", () => {
  const dirtyTab = {
    id: "tab-app",
    owner: { scopeId: "conversation:A", conversationId: "A", workspaceRoot: "C:/project" },
    pane: "right" as const,
    open: true,
    path: "C:/project/src/app.ts",
    name: "app.ts",
    language: "typescript",
    content: "export const updated = true;\n",
    savedContent: "export const updated = false;\n",
    dirty: true,
    viewState: { line: 1, column: 12 },
  };
  useAppStore.setState({
    leftSidebarWidth: 280,
    leftSidebarExpandedWidth: 280,
    rightPanelOpen: true,
    rightSidebarWidth: 420,
    editorTabs: [dirtyTab as never],
    activeTabPath: dirtyTab.path,
    activeEditorPath: dirtyTab.path,
    draft: "keep code draft",
  });
  act(() => useAppStore.getState().setAppMode("code"));
  expect(useAppStore.getState()).toMatchObject({
    appMode: "code",
    leftSidebarWidth: 0,
    codeModeAutoCollapsedLeftSidebar: true,
  });

  navigation();
  const back = () => screen.getByRole("button", { name: "后退" });
  const forward = () => screen.getByRole("button", { name: "前进" });

  // 1. Open Settings in Code mode -> click the visible Back without changing settings: preserves Code mode and auto-collapsed sidebar
  act(() => useAppStore.getState().toggleSettings());
  expect(useAppStore.getState().settingsOpen).toBe(true);
  fireEvent.click(back());
  expect(useAppStore.getState()).toMatchObject({
    settingsOpen: false,
    conversationId: "A",
    workingDirectory: "C:/project",
    appMode: "code",
    leftSidebarWidth: 0,
    codeModeAutoCollapsedLeftSidebar: true,
    rightSidebarWidth: 420,
    draft: "keep code draft",
    activeTabPath: dirtyTab.path,
  });
  expect(useAppStore.getState().panelSlots.some((s) => s.kind === "editor")).toBe(true);
  expect(useAppStore.getState().panelSlots.some((s) => s.kind === "chat")).toBe(true);
  expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: dirtyTab.content, dirty: true });
  expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch" }));

  // 2. Forward back into Settings, change an ordinary preference on the current tab, then Back: still keeps Code mode & dirty state
  fireEvent.click(forward());
  expect(useAppStore.getState().settingsOpen).toBe(true);
  act(() => {
    useAppStore.getState().setThemeMode("light");
  });
  fireEvent.click(back());
  expect(useAppStore.getState()).toMatchObject({
    settingsOpen: false,
    conversationId: "A",
    appMode: "code",
    leftSidebarWidth: 0,
    draft: "keep code draft",
    themeMode: "light",
  });
  expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch" }));

  // Multi-tab settings hop (general -> appearance) then Back twice also preserves Code mode
  fireEvent.click(forward());
  act(() => {
    useAppStore.getState().setSettingsTab("appearance");
  });
  fireEvent.click(back());
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general", appMode: "code" });
  fireEvent.click(back());
  expect(useAppStore.getState()).toMatchObject({
    settingsOpen: false,
    conversationId: "A",
    appMode: "code",
    leftSidebarWidth: 0,
    draft: "keep code draft",
  });

  // 3. Cowork control: opening settings in cowork and clicking Back stays cowork
  act(() => useAppStore.getState().setAppMode("cowork"));
  act(() => useAppStore.getState().toggleSettings());
  fireEvent.click(back());
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, appMode: "cowork", conversationId: "A" });

  // 4. Cross-conversation switch from Code mode still transitions to cowork and dispatches conversation.switch
  act(() => useAppStore.getState().setAppMode("code"));
  expect(useAppStore.getState().appMode).toBe("code");
  act(() => useAppStore.getState().requestConversationSwitch("B"));
  expect(useAppStore.getState().appMode).toBe("cowork");
  expect(sendClientCommand).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch", conversation_id: "B" }));
});

it("uses the temporary indicator in native and document titles through pending switches and adoption", () => {
  const { container } = render(<HeaderBar nativeTitlebar showConversationTitle leftPanelAvailable leftPanelOpen
    rightPanelAvailable rightPanelOpen onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />);
  act(() => useAppStore.setState(state => ({ pendingConversationSwitchId: "temp", conversations: [
    ...state.conversations, { id: "temp", title: "Private prompt", workspaceRoot: "C:/project", ephemeral: true },
  ] })));
  const indicator = () => container.querySelector(".mc-header-thread-title .mc-temporary-chat-indicator");
  expect(indicator()?.textContent).toBe("临时聊天");
  expect(indicator()?.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 20 20");
  expect(container.querySelector(".mc-header-thread-project")).toBeNull();
  expect(container.innerHTML).not.toContain("Private prompt");
  expect(document.title).toBe("临时聊天 — MiniCode");
  act(() => useAppStore.setState({ conversationId: "temp", pendingConversationSwitchId: null }));
  expect(indicator()?.textContent).toBe("临时聊天");
  expect(document.title).not.toContain("Private prompt");
  act(() => useAppStore.setState({ pendingConversationSwitchId: "B" }));
  expect(indicator()).toBeNull();
  expect(container.querySelector(".mc-header-thread-title-text")?.textContent).toBe("B");
  expect(document.title).toBe("B — project — MiniCode");
});

it("restores the exact ordinary draft on closing a temporary draft and replaces only the temporary history entry", async () => {
  const ordinary = useAppStore.getState().startConversationDraft({ workspaceRoot: "C:/project", sidebarSectionId: "saved" });
  useAppStore.getState().setDraft("original prompt");
  const target = document.createElement("div"); document.body.append(target);
  try {
    render(<><HeaderBar nativeTitlebar showConversationTitle leftPanelAvailable leftPanelOpen
      rightPanelAvailable rightPanelOpen={false} onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />
      <MainSlots titlebarActions={target} /><ToastContainer /></>);
    expect(screen.queryByRole("button", { name: "关闭临时聊天" })).toBeNull();
    let temporary = "";
    await act(async () => { temporary = startExtendedConversationDraft({ workspaceRoot: "C:/project", ephemeral: true }); });
    act(() => useAppStore.getState().setDraft("unsent temporary"));
    const close = () => screen.getByRole("button", { name: "关闭临时聊天" });
    expect(target.contains(close())).toBe(true);
    expect(close().querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 16 16");
    act(() => window.dispatchEvent(new Event("navigate-back")));
    expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: ordinary, draft: "original prompt" });
    act(() => window.dispatchEvent(new Event("navigate-forward")));
    expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: temporary, draft: "unsent temporary" });
    act(() => useAppStore.getState().toggleSettings());
    act(() => window.dispatchEvent(new Event("navigate-back")));
    expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: temporary, draft: "unsent temporary", settingsOpen: false });
    act(() => useAppStore.setState({ attachments: [{ id: "image", type: "image/png", status: "ready", size: 1, name: "demo.png" }] }));
    fireEvent.click(close());
    expect(screen.getByText("切换前，请先发送或移除附件")).toBeTruthy();
    expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: temporary, draft: "unsent temporary", attachments: [{ id: "image" }] });
    act(() => useAppStore.setState({ attachments: [] }));
    await act(async () => { fireEvent.click(close()); });
    expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: ordinary, draft: "original prompt" });
    expect(screen.queryByRole("button", { name: "关闭临时聊天" })).toBeNull();
    const home = useAppStore.getState().pageNavigation.roots.home!;
    expect(home.entries.map(entry => entry.kind)).toEqual(["draft", "settings"]);
    expect(home.index).toBe(0);
    act(() => window.dispatchEvent(new Event("navigate-forward")));
    expect(useAppStore.getState().settingsOpen).toBe(true);
    act(() => window.dispatchEvent(new Event("navigate-back")));
    expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: ordinary, draft: "original prompt" });
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  } finally { target.remove(); }
});

it("blocks a pending temporary submission and opens a clean ordinary draft when the preceding project differs", async () => {
  const previous = useAppStore.getState().startConversationDraft({ workspaceRoot: "C:/project" });
  useAppStore.getState().setDraft("keep other project");
  render(<><HeaderBar leftPanelAvailable leftPanelOpen rightPanelAvailable rightPanelOpen={false}
    onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} /><MainSlots /></>);
  let id = "";
  await act(async () => { id = startExtendedConversationDraft({ workspaceRoot: "C:/second", ephemeral: true }); });
  const button = screen.getByRole("button", { name: "关闭临时聊天" }) as HTMLButtonElement;
  const setBusy = (materializing: boolean) => act(() => useAppStore.setState(state => ({ conversationDrafts: {
    ...state.conversationDrafts, [id]: { ...state.conversationDrafts[id], materializing },
  } })));
  act(() => useAppStore.getState().setDraft("private"));
  setBusy(true);
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(useAppStore.getState().activeConversationDraftId).toBe(id);
  setBusy(false);
  await act(async () => { fireEvent.click(button); });
  const state = useAppStore.getState();
  expect(state).toMatchObject({ workingDirectory: "C:/second", draft: "" });
  expect(state.conversationDrafts[state.activeConversationDraftId!].ephemeral).toBeFalsy();
  expect(state.pageNavigation.roots.home?.entries).toEqual([
    { kind: "draft", id: previous }, { kind: "draft", id: state.activeConversationDraftId },
  ]);
  act(() => window.dispatchEvent(new Event("navigate-back")));
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "C:/project", draft: "keep other project" });
});
