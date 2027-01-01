/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposerTip } from "./ComposerTip";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { resolveComposerTip } from "./composer-tips";
import { closeAutomations, getAutomationDeepLinkIntent, openAutomations, publishSchedulerChange } from "../lib/automations-navigation";

const schedule = vi.hoisted(() => vi.fn());
vi.mock("../protocol/ws-outbox", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: schedule,
}));

const openSettingsMock = vi.fn();
const publishPluginDeepLinkMock = vi.fn();
const visitNavigationRootMock = vi.fn();

vi.mock("../lib/settings-navigation", () => ({
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
  publishPluginDeepLink: (...args: unknown[]) => publishPluginDeepLinkMock(...args),
}));
vi.mock("../lib/page-navigation", () => ({
  visitNavigationRoot: (...args: unknown[]) => visitNavigationRootMock(...args),
}));

const suggestion = (id: string) => ({
  beacon: { beacon_id: "codex_composer_tip_" + id.replaceAll("-", "_"), ui_info: { type: "beacon_banner_info" } },
  eventMetadata: { conversationId: "thread", messageId: "answer" },
});

const offer = (id: string) => act(() => {
  useAppStore.setState({ inConversationBeacon: suggestion(id) });
});

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [] })));
  openSettingsMock.mockReset();
  publishPluginDeepLinkMock.mockReset();
  visitNavigationRootMock.mockReset().mockImplementation(root => { if (root === "automations") openAutomations(); });
  schedule.mockReset().mockResolvedValue({ type: "command.result", level: "success", data: { tasks: [] } });
  useAppStore.setState({
    conversationId: "thread",
    workingDirectory: "/one",
    availableSkills: [],
    composerDraftsReady: true,
    activeConversationDraftId: null,
    pendingConversationSwitchId: null,
    isConnected: true,
    isStreaming: false,
    messages: [{ role: "assistant", id: "answer", content: "OK", timestamp: 1 }],
    inConversationBeacon: undefined,
    workbenchPreferences: { ...defaultWorkbenchPreferences },
    skillsMarketplaceOpen: false,
    skillsMarketplaceTab: "plugins",
    skillsMarketplaceSelectedPluginId: null,
    skillsMarketplaceSelectedCategoryId: null,
    settingsOpen: false,
    modelsOpen: false,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  closeAutomations();
});

it("reserves no space on home, during loading, or without a matching in-conversation banner", () => {
  const { container } = render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
  expect(container.innerHTML).toBe("");
  act(() => { useAppStore.setState({ messages: [], conversationId: null }); });
  offer("web-search");
  expect(container.innerHTML).toBe("");
  act(() => { useAppStore.setState({ conversationId: "thread", draft: "search web" }); });
  expect(container.innerHTML).toBe("");
  act(() => { useAppStore.setState({ messages: [{ id: "answer", role: "assistant", content: "OK", timestamp: 1 }], isStreaming: true }); });
  expect(container.innerHTML).toBe("");
  act(() => { useAppStore.setState({ isStreaming: false, pendingConversationSwitchId: "next" }); });
  expect(container.innerHTML).toBe("");
});

it("checks placement, id, conversation and message ownership including persistent banners", () => {
  const web = suggestion("web-search");
  expect(resolveComposerTip(web, "other", "answer")).toBeNull();
  expect(resolveComposerTip(web, "thread", "new")).toBeNull();
  expect(resolveComposerTip(suggestion("unknown"), "thread", "answer")).toBeNull();
  expect(resolveComposerTip({ ...web, beacon: { ...web.beacon, ui_info: { type: "beacon_modal_info" } } }, "thread", "answer")).toBeNull();
  expect(resolveComposerTip({ ...web, beacon: { ...web.beacon, ui_info: { ...web.beacon.ui_info, dismiss_variant: "persistent" } } }, "thread", "new")?.id).toBe("web-search");
});

it("reveals the dismiss action on keyboard focus with the same flush ring as Web search", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(resolve(__dirname, "ComposerTip.css"), "utf8");
  document.head.appendChild(style);
  try {
    offer("web-search");
    const onPrefill = vi.fn();
    render(<div id="root"><ComposerTip wideMode={false} onPrefill={onPrefill} /></div>);
    const search = screen.getByTestId("composer-tip-action");
    const dismiss = screen.getByTestId("composer-tip-dismiss");
    expect(getComputedStyle(dismiss).opacity).toBe("0");
    fireEvent.keyDown(document, { key: "Tab" });
    for (const button of [search, dismiss]) {
      button.focus();
      expect(document.activeElement).toBe(button);
      // jsdom caches the hidden button's computed declaration across focus().
      // Reattach the unmodified sheet to force a fresh :focus-visible match.
      style.remove();
      document.head.appendChild(style);
      expect(getComputedStyle(button).outlineOffset).toMatch(/^0(px)?$/);
    }
    expect(getComputedStyle(dismiss).opacity).toBe("1");
    expect(getComputedStyle(dismiss).pointerEvents).toBe("auto");
    fireEvent.click(dismiss);
    expect(onPrefill).not.toHaveBeenCalled();
    expect(screen.queryByTestId("composer-tip")).toBeNull();
  } finally {
    style.remove();
  }
});

it("renders the offered Codex composer tip and hides all tips when showEducationalTips is off", () => {
  offer("web-search");
  const onPrefill = vi.fn();
  const { rerender } = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  const tip = screen.getByTestId("composer-tip");
  expect(tip.getAttribute("role")).toBe("status");
  expect(tip.getAttribute("data-tip-id")).toBe("web-search");
  expect(tip.textContent).toContain("提示");
  expect(tip.textContent).toContain("搜索网络，将最新信息融入你的工作。");
  expect(screen.getByTestId("composer-tip-action").textContent).toBe("搜索网页");
  expect(screen.getByTestId("composer-tip-dismiss").getAttribute("aria-label")).toBe("关闭提示");

  useAppStore.getState().setWorkbenchPreferences({ showEducationalTips: false });
  rerender(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();

  useAppStore.getState().setWorkbenchPreferences({ showEducationalTips: true });
  rerender(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("web-search");
});

it("waits for draft hydration and will not consume a replacement offer on a stale click", () => {
  offer("web-search");
  useAppStore.setState({ composerDraftsReady: false });
  const onPrefill = vi.fn();
  render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  act(() => { useAppStore.setState({ composerDraftsReady: true }); });
  const action = screen.getByTestId("composer-tip-action");
  const replacement = suggestion("web-search");
  act(() => {
    useAppStore.setState({ inConversationBeacon: replacement });
    action.click();
  });
  expect(onPrefill).not.toHaveBeenCalled();
  expect(useAppStore.getState().inConversationBeacon).toBe(replacement);
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(onPrefill).toHaveBeenCalledTimes(1);
});

it("prefills and consumes just the offered instance across mounts, allowing a new offer of the same tip", () => {
  offer("web-search");
  const onPrefill = vi.fn();
  const { unmount } = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(onPrefill).toHaveBeenCalledWith("搜索网络，查找与此工作相关的最新信息。");
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  offer("skills");
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("skills");
  expect(localStorage.getItem("minicode.composer-tips.dismissed.v1")).toBeNull();

  fireEvent.click(screen.getByTestId("composer-tip-dismiss"));
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  expect(useAppStore.getState().inConversationBeacon).toBeUndefined();
  offer("web-search");
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("web-search");
  fireEvent.click(screen.getByTestId("composer-tip-dismiss"));
  expect(onPrefill).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().inConversationBeacon).toBeUndefined();
  offer("steering");
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("steering");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(onPrefill).toHaveBeenLastCalledWith("按以下方式调整当前方法：");
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  offer("plan-mode");
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("plan-mode");

  unmount();
  render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("plan-mode");
});

it("only offers a first schedule for a confirmed empty global directory and ignores stale replies", async () => {
  let release!: () => void;
  schedule.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ level: "success", data: { tasks: [] } });
  })).mockResolvedValueOnce({ level: "success", data: { tasks: [{ id: "other", workspace_root: "elsewhere" }] } })
    .mockResolvedValueOnce({ level: "error", data: { tasks: [] } })
    .mockRejectedValueOnce(new Error("offline"));
  offer("scheduled-tasks");
  render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
  expect(schedule).toHaveBeenCalledWith({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list", { silent: true });
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await act(async () => publishSchedulerChange());
  await act(async () => release());
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  for (let i = 0; i < 2; i++) {
    await act(async () => publishSchedulerChange());
    expect(screen.queryByTestId("composer-tip")).toBeNull();
  }
  act(() => useAppStore.setState({ isConnected: false }));
  expect(schedule).toHaveBeenCalledTimes(4);
  await act(async () => useAppStore.setState({ isConnected: true }));
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("scheduled-tasks");
  act(() => useAppStore.setState({ isConnected: false }));
  expect(screen.queryByTestId("composer-tip")).toBeNull();
});

it.each([
  ["morning-briefing", "从已连接的应用获取晨间简报。"],
  ["recurring-work", "将重复请求转为定时任务，以节省时间。"],
])("opens the create route for %s even if other tasks exist", (id, text) => {
  offer(id);
  render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
  expect(screen.getByTestId("composer-tip").textContent).toContain(text);
  expect(schedule).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(visitNavigationRootMock).toHaveBeenCalledWith("automations");
  expect(getAutomationDeepLinkIntent()).toEqual({ create: true });
});

it.each([
  ["documents", "将这项内容整理成我可以下载和分享的文档。"],
  ["spreadsheets", "将这项工作整理成一份包含有序数据、公式和后续步骤的电子表格。"],
  ["presentations", "将这些笔记和研究资料整理成演示文稿。"],
])("prefills %s with an enabled skill from the active catalog", (id, text) => {
  const onPrefill = vi.fn();
  const skill = { name: id.toUpperCase(), path: "/one/" + id + "/SKILL.md", description: "A local skill" };
  offer(id);
  render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  act(() => useAppStore.setState({ availableSkills: [{ ...skill, user_invocable: false }, { ...skill, plugin_enabled: false }] }));
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  act(() => useAppStore.setState({ availableSkills: [skill] }));
  const old = screen.getByTestId("composer-tip-action");
  act(() => {
    useAppStore.setState({ availableSkills: [] });
    old.click();
  });
  expect(onPrefill).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ availableSkills: [skill] }));
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(onPrefill).toHaveBeenCalledWith(text, expect.objectContaining({ kind: "skill", path: skill.path, name: skill.name }));
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByTestId("composer-tip")).toBeNull();
});

it("requires the enabled Sites plugin from this root, never a matching name or the previous scope", async () => {
  const onPrefill = vi.fn();
  const sites = { id: "sites@openai-curated-remote", name: "sites", path: "/one/plugins/sites", enabled: true };
  let resolveOld!: (r: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce(Response.json({ plugins: [{ ...sites, enabled: false }, { ...sites, id: "sites@elsewhere" }] }))
    .mockResolvedValueOnce(Response.json({ plugins: [{ ...sites, path: "/three/sites" }] }));
  offer("sites");
  render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await act(async () => useAppStore.setState({ workingDirectory: "/two" }));
  await act(async () => resolveOld(Response.json({ plugins: [sites] })));
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await act(async () => useAppStore.setState({ workingDirectory: "/three" }));
  fireEvent.click(await screen.findByTestId("composer-tip-action"));
  expect(onPrefill).toHaveBeenCalledWith("根据这个想法创建网站：", expect.objectContaining({
    kind: "plugin", path: "plugin://sites@openai-curated-remote", pluginPath: "/three/sites",
  }));
});

it("waits for plugin inventory and suppresses computer setup for an enabled plugin or a failed read", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ plugins: [{ name: "computer-use", enabled: true }] }))
    .mockRejectedValueOnce(new Error("offline"));
  offer("computer-use");
  await act(async () => { render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />); });
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await act(async () => useAppStore.setState({ workingDirectory: "/two" }));
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await act(async () => useAppStore.setState({ workingDirectory: "/three" }));
  expect(await screen.findByTestId("composer-tip")).toBeTruthy();
});

it.each([["google-drive", "Google Drive"], ["gmail", "Gmail"], ["calendar", "Calendar"]])(
  "opens %s as a local plugin search, clearing the previous detail without installing anything", (id, search) => {
    offer(id);
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills", skillsMarketplaceSelectedPluginId: "old", skillsMarketplaceSelectedCategoryId: "local" });
    render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
    fireEvent.click(screen.getByTestId("composer-tip-action"));
    expect(publishPluginDeepLinkMock).toHaveBeenCalledWith({ action: "open", search });
    expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins", skillsMarketplaceSelectedPluginId: null, skillsMarketplaceSelectedCategoryId: null });
  },
);

it("offers work mode only in Chat and keeps the project context when opening a new draft", () => {
  const { appMode, startConversationDraft, conversations } = useAppStore.getState();
  const start = vi.fn(() => "next");
  try {
    useAppStore.setState({ appMode: "cowork", conversations: [], startConversationDraft: start });
    offer("work-mode");
    render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
    expect(screen.queryByTestId("composer-tip")).toBeNull();
    act(() => useAppStore.setState({ appMode: "code" }));
    expect(screen.queryByTestId("composer-tip")).toBeNull();
    act(() => useAppStore.setState({ appMode: "chat" }));
    fireEvent.click(screen.getByTestId("composer-tip-action"));
    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(start).toHaveBeenCalledWith({ appMode: "cowork", workspaceRoot: "/one", bindWorkspace: true });
  } finally {
    act(() => useAppStore.setState({ appMode, startConversationDraft, conversations }));
  }
});

it("checks notification permission on offer and focus without prompting, dropping obsolete replies", async () => {
  let resolveFirst!: (status: string) => void;
  const permission = vi.fn().mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
    .mockResolvedValueOnce("not-determined").mockResolvedValueOnce("disabled")
    .mockResolvedValueOnce("enabled").mockResolvedValueOnce("disabled");
  const open = vi.fn().mockRejectedValue(new Error("settings unavailable"));
  vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: {
    getNotificationPermissionStatus: permission, openNotificationSettings: open,
  } });
  render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
  expect(permission).not.toHaveBeenCalled();
  offer("notifications");
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  const refocus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
  await refocus();
  await act(async () => resolveFirst("disabled"));
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await refocus();
  expect(screen.getByTestId("composer-tip-action").textContent).toBe("启用通知");
  await refocus();
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await refocus();
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(open).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  await refocus();
  expect(permission).toHaveBeenCalledTimes(5);
});

it("waits for all browsers, respects installed extensions and refreshes after five seconds", async () => {
  let done!: (reply: object) => void;
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const getExtensionStatus = vi.fn(async ({ browserFamily }) => {
    if (browserFamily === "edge") throw new Error("browser unavailable");
    if (browserFamily === "brave") return new Promise(resolve => { done = resolve; });
    return { installedExtensionId: null };
  });
  vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: { chromiumBrowser: { getExtensionStatus } } });
  try {
    render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
    expect(getExtensionStatus).not.toHaveBeenCalled();
    offer("browser-use");
    expect(getExtensionStatus.mock.calls.map(([request]) => request.browserFamily))
      .toEqual(["chrome", "edge", "brave", "opera", "vivaldi"]);
    await act(async () => {});
    expect(screen.queryByTestId("composer-tip")).toBeNull();
    await act(async () => done({ installedExtensionId: "installed" }));
    expect(screen.queryByTestId("composer-tip")).toBeNull();
    now += 4999;
    fireEvent.focus(window);
    expect(getExtensionStatus).toHaveBeenCalledTimes(5);
    now++;
    fireEvent.focus(window);
    expect(getExtensionStatus).toHaveBeenCalledTimes(10);
    await act(async () => done({ installedExtensionId: null }));
    expect(screen.getByTestId("composer-tip-action").textContent).toBe("安装扩展程序");
    fireEvent.click(screen.getByTestId("composer-tip-action"));
    expect(openSettingsMock).toHaveBeenCalledWith("computerUse");
    expect(screen.queryByTestId("composer-tip")).toBeNull();
  } finally { clock.mockRestore(); }
});

it("never reuses a desktop query from another offer or offers unavailable system settings", async () => {
  let done!: (reply: string) => void;
  const permission = vi.fn().mockImplementationOnce(() => new Promise(resolve => { done = resolve; }))
    .mockResolvedValueOnce("enabled");
  const desktop = { getNotificationPermissionStatus: permission, openNotificationSettings: vi.fn() };
  vi.stubGlobal("__MINICODE_RUNTIME__", { desktop });
  render(<ComposerTip wideMode={false} onPrefill={vi.fn()} />);
  offer("notifications");
  offer("notifications");
  await act(async () => done("disabled"));
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  offer("browser-use");
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: { ...desktop, notificationPermissionsSupported: false } });
  offer("notifications");
  expect(permission).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
});

it("shows voice only while the owning composer exposes a realtime start action", () => {
  const start = vi.fn(), prefill = vi.fn();
  offer("voice-chat");
  const { rerender } = render(<ComposerTip wideMode={false} onPrefill={prefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  rerender(<ComposerTip wideMode={false} onPrefill={prefill} onStartVoice={start} />);
  expect(screen.getByTestId("composer-tip-action").textContent).toBe("开始语音");
  rerender(<ComposerTip wideMode={false} onPrefill={prefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
  expect(start).not.toHaveBeenCalled();
  rerender(<ComposerTip wideMode={false} onPrefill={prefill} onStartVoice={start} />);
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(start).toHaveBeenCalledTimes(1);
  expect(prefill).not.toHaveBeenCalled();
  expect(screen.queryByTestId("composer-tip")).toBeNull();
});

it("runs the skills, plugins, automations and computer-use tip actions", async () => {
  const onPrefill = vi.fn();
  offer("skills");
  const skillsView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("skills");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  expect(useAppStore.getState().skillsMarketplaceTab).toBe("skills");
  skillsView.unmount();

  offer("plugins");
  useAppStore.setState({ skillsMarketplaceOpen: false, skillsMarketplaceTab: "skills" });
  const pluginsView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("plugins");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
  pluginsView.unmount();

  offer("scheduled-tasks");
  const automationsView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect((await screen.findByTestId("composer-tip")).getAttribute("data-tip-id")).toBe("scheduled-tasks");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(getAutomationDeepLinkIntent()).toEqual({ create: true });
  expect(visitNavigationRootMock).toHaveBeenCalledWith("automations");
  automationsView.unmount();

  offer("computer-use");
  const computerUseView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect((await screen.findByTestId("composer-tip")).getAttribute("data-tip-id")).toBe("computer-use");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(openSettingsMock).toHaveBeenCalledWith("computerUse");
  computerUseView.unmount();

  expect(useAppStore.getState().inConversationBeacon).toBeUndefined();
  render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
});
