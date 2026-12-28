/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { FooterRow, loadComposerAddMenu, loadModelPickerMenu } from "./FooterRow";
import { useAppStore } from "../stores";
import { composerDraftOf } from "../stores/composer-drafts";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import type { ConversationDraftContext } from "../stores/types";

beforeAll(async () => {
  await Promise.all([loadComposerAddMenu(), loadModelPickerMenu()]);
});
// These cases exercise the supported literal-input mode. Rich editing has its own document/IME suite.
beforeEach(() => useAppStore.setState({ composerPlainTextMode: true, composerDraftsReady: true }));
vi.mock("./RichComposerEditor", async load => {
  const actual = await load<typeof import("./RichComposerEditor")>();
  const { LiteralComposerEditor } = await import("../../tests/support/literal-composer-editor");
  const { forwardRef } = await import("react");
  return { ...actual, RichComposerEditor: forwardRef<import("./RichComposerEditor").ComposerInputHandle,
    React.ComponentProps<typeof actual.RichComposerEditor>>((props, ref) => remote.actualEditor
      ? <actual.RichComposerEditor {...props} ref={ref} />
      : <LiteralComposerEditor {...props} ref={ref as React.Ref<HTMLTextAreaElement>} />) };
});

import { sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { ComposerTextarea } from "./ComposerTextarea";
import { pluginAssetResourceUrlWithToken } from "../protocol/api";
import { Composer } from "./Composer";
import { EditorView } from "prosemirror-view";
import { TextSelection } from "prosemirror-state";
import { documentPosition } from "./rich-composer-document";
import { __clearMentionFileCacheForTests } from "./mention-cache";
import { composerSuggestionMatcher, rankComposerSuggestions } from "./composer-suggestion-match";
import { LanguageProvider } from "../i18n";
import { CodeSourceThemeContext } from "../shell/code-source-theme";
import { PanelVisibilityContext } from "../shell/panel-visibility";
const remote = vi.hoisted(() => ({ pick: vi.fn(), upload: vi.fn(), list: vi.fn(), desktop: false, nativePick: vi.fn(), addPicked: vi.fn(),
  actualEditor: false, tree: vi.fn(), search: vi.fn(), audioUpload: vi.fn() }));

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => null }));
vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(async (command) => ({
    type: "command.result", command: command.type, status: "ok", client_command_id: command.client_command_id,
    data: { conversation_id: command.conversation_id, agent_mode: command.agent_mode, revision: 1 },
  })),
  commandResultSucceeded: () => true,
}));
vi.mock("../overlays/DialogService", () => ({ showPrompt: vi.fn() }));
vi.mock("../desktop/runtime", () => {
  const nativeDesktop = { attachments: { pickFiles: remote.nativePick }, appshots: { capture: vi.fn() }, preferences: {
    get: async () => null, onChanged: () => () => {},
  } };
  return { runtime: () => (typeof window !== "undefined" ? window.__MINICODE_RUNTIME__ : undefined),
    isDesktop: () => remote.desktop, desktop: () => remote.desktop ? nativeDesktop : undefined,
    pickDirectory: vi.fn(), remoteDirectoryEntries: remote.list,
    fsListTree: vi.fn(async () => ({ files: [] })), fsSearchFiles: vi.fn(async () => ({ files: [] })) };
});
vi.mock("../protocol/workspace", () => ({
  listWorkspaceTree: remote.tree, searchWorkspaceFiles: remote.search,
}));
vi.mock("../overlays/RemoteFilePicker", () => ({ showRemoteFilePicker: remote.pick }));
vi.mock("./uploads", async load => {
  const actual = await load<typeof import("./uploads")>();
  return { uploadComposerFiles: remote.audioUpload, captureComposerOwner: actual.captureComposerOwner,
    findComposerAttachment: actual.findComposerAttachment, uploadComposerRemoteFiles: remote.upload,
    addPickedComposerAttachments: remote.addPicked };
});

beforeEach(() => {
  remote.pick.mockReset(); remote.upload.mockReset(); remote.list.mockReset();
  remote.audioUpload.mockReset().mockReturnValue(() => {});
  remote.desktop = false; remote.nativePick.mockReset(); remote.addPicked.mockReset();
  remote.actualEditor = false;
  remote.tree.mockReset().mockResolvedValue({ children: [] }); remote.search.mockReset().mockResolvedValue([]);
  __clearMentionFileCacheForTests();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({plugins:[
    {id:"notes@personal",name:"notes",displayName:"Notes",marketplace:"personal",enabled:true},
    {id:"disabled@personal",name:"disabled",marketplace:"personal",enabled:false},
  ]}),{status:200})));
  useAppStore.setState({ conversationId:"menu-owner", workingDirectory:"C:/menu-project", draft:"Keep this draft", selectedMentions:[],
    pendingPermissionModeChanges:{}, pendingAgentModeChanges:{}, latestAgentModeCommandIds:{}, conversationWorkbenchStates:{},
    pendingConversationSwitchId:null, permissionMode:"auto", agentMode:"build", runtimeCapabilities:null, availableModels:[], currentModel:"", contextUsage:null,
    pendingApproval:null, approvalQueue:[], activeGoal:null, prMonitor:null, prStatusIssue:null });
  useAppStore.setState({ goalMode: false });
});
afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const bindRemote = () => {
  window.__MINICODE_RUNTIME__ = { remoteHost: { id: "ssh-owner", displayName: "Remote", kind: "ssh", platform: "linux", home: "/home/dev", generation: "generation-1" } };
  useAppStore.setState({ conversationId: "remote-chat", workingDirectory: "/srv/project", draft: "Keep remote draft" });
};

it("opens one native mixed picker and keeps the draft separate from picked attachments", async () => {
  remote.desktop = true;
  const picked = [{ kind: "file", name: "keep.bin", path: "/project/keep.bin", bytes: new Uint8Array([0, 127, 255]), lastModified: 42 },
    { kind: "folder", name: "assets", path: "/project/assets/" }];
  remote.nativePick.mockResolvedValue(picked);
  const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
  const webPicker = vi.fn(); view.container.querySelector('input[type="file"]')!.addEventListener("click", webPicker);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
  await waitFor(() => expect(remote.addPicked).toHaveBeenCalledWith(picked));
  expect(remote.nativePick).toHaveBeenCalledOnce();
  expect(webPicker).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it("keeps attachments and rich text intact when the native picker is cancelled", async () => {
  remote.desktop = true; remote.nativePick.mockResolvedValue([]);
  const attachments = [{ id: "existing", name: "existing.txt", type: "text/plain", size: 2, status: "ready" as const }];
  const richDraft = { markdown: "**Keep this draft**", plainTextMode: false, document: { type: "doc", content: [] } };
  useAppStore.setState({ attachments, richDraft });
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
  await act(async () => {});
  expect(remote.addPicked).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ draft: "Keep this draft", attachments, richDraft });
});

it("rejects a retired native picker after A-to-B-to-A without retiring the newer one", async () => {
  remote.desktop = true;
  let finishOld!: (paths: unknown[]) => void, finishNew!: (paths: unknown[]) => void;
  remote.nativePick.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  const pick = () => {
    fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
  };
  pick();
  act(() => { useAppStore.setState({ conversationId: "other" }); useAppStore.setState({ conversationId: "menu-owner", draft: "newer draft" }); });
  pick();
  await act(async () => { finishOld([{ kind: "folder", name: "stale", path: "/project/stale/" }]); });
  expect(remote.addPicked).not.toHaveBeenCalled();
  const newer = [{ kind: "folder", name: "newer", path: "/project/newer/" }];
  await act(async () => { finishNew(newer); });
  expect(remote.addPicked).toHaveBeenCalledExactlyOnceWith(newer);
  expect(useAppStore.getState().draft).toBe("newer draft");
});

it.each(["workspace", "draft"])("discards native selection after its %s owner changes", async change => {
  remote.desktop = true;
  let finish!: (paths: unknown[]) => void;
  remote.nativePick.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
  act(() => useAppStore.setState(change === "workspace" ? { workingDirectory: "C:/another", draft: "owner draft" }
    : { activeConversationDraftId: "another-draft", draft: "owner draft" }));
  await act(async () => { finish([{ kind: "folder", name: "stale", path: "/project/stale/" }]); });
  expect(remote.addPicked).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("owner draft");
});

it("exposes the source remote action only in a remote window and lists files on its original host", async () => {
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  expect(screen.queryByRole("menuitem", { name: "添加远程文件" })).toBeNull();
  cleanup(); bindRemote();
  remote.pick.mockResolvedValue(["/outside/报告.txt", "/srv/image.png"]);
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "添加远程文件" }));
  await waitFor(() => expect(remote.upload).toHaveBeenCalledWith(["/outside/报告.txt", "/srv/image.png"]));
  expect(remote.pick).toHaveBeenCalledWith(expect.objectContaining({ initialDirectoryPath: "/srv/project", platform: "linux", signal: expect.any(AbortSignal) }));
  await remote.pick.mock.calls[0][0].listDirectory("/outside");
  expect(remote.list).toHaveBeenCalledWith("/outside", false);
  expect(useAppStore.getState().draft).toBe("Keep remote draft");
});

it("retires the real remote picker across an A-to-B-to-A change", async () => {
  let finish!: (paths: string[] | null) => void;
  bindRemote();
  remote.pick.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "添加远程文件" }));
  await waitFor(() => expect(remote.pick).toHaveBeenCalledOnce());
  act(() => { useAppStore.setState({ conversationId: "other" }); useAppStore.setState({ conversationId: "remote-chat", draft: "newer draft" }); });
  expect(remote.pick.mock.calls[0][0].signal.aborted).toBe(true);
  await act(async () => { finish(["/outside/stale.txt"]); });
  expect(remote.upload).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("newer draft");
});

it("keeps a newer local picker active after an aborted remote chooser settles", async () => {
  let finish!: (paths: string[] | null) => void;
  bindRemote();
  remote.pick.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "添加远程文件" }));
  await waitFor(() => expect(remote.pick).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
  await act(async () => { finish(null); });
  const file = new File(["newer local file"], "local.txt", { type: "text/plain" });
  fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [file] } });
  expect((await import("./uploads")).uploadComposerFiles).toHaveBeenCalledWith([file]);
  expect(remote.upload).not.toHaveBeenCalled();
});

it("adds the actual plugin registration to context without replacing a draft", async () => {
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button",{name:"添加文件等内容"}));
  const plugin=await screen.findByRole("menuitem",{name:/^Notes(?:\s|$)/});
  expect(screen.queryByRole("menuitem",{name:"disabled"})).toBeNull();
  fireEvent.click(plugin);
  expect(useAppStore.getState().selectedMentions).toMatchObject([{kind:"plugin",configName:"notes@personal",path:"plugin://notes@personal"}]);
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it("uses the same declared composer icon and full selection metadata in the add menu", async () => {
  const plugin = { id: "computer-use@runtime", name: "figma", displayName: "电脑", marketplace: "runtime", enabled: true,
    path: "C:/plugins/computer-use", iconVariant: "composer", iconVariants: ["composer", "logo", "logo-dark"] };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [plugin] })));
  useAppStore.setState({ resolvedTheme: "dark" });
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  const item = await screen.findByRole("menuitem", { name: /^电脑(?:\s|$)/ });
  expect(item.querySelector("img")?.getAttribute("src")).toBe(pluginAssetResourceUrlWithToken(plugin.path, "composer", undefined, "C:/menu-project"));
  fireEvent.click(item);
  expect(useAppStore.getState().selectedMentions).toMatchObject([{ name: "电脑", configName: plugin.id, pluginPath: plugin.path, iconVariant: "composer" }]);
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it("enters the source goal composer mode without replacing the original draft or opening a prompt", async () => {
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button",{name:"添加文件等内容"}));
  fireEvent.click(screen.getByRole("menuitem",{name:/^目标/}));
  expect(useAppStore.getState().goalMode).toBe(true);
  expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({type:"conversation.goal.set"}));
  expect(screen.getByRole("button",{name:"清除目标"})).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it("selects conversational plan mode independently of the permission profile", async () => {
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button",{name:"添加文件等内容"}));
  fireEvent.click(screen.getByRole("menuitem",{name:/^计划模式/}));
  expect(useAppStore.getState().agentMode).toBe("plan");
  expect(useAppStore.getState().permissionMode).toBe("auto");
  expect(screen.getByRole("button",{name:"关闭计划模式"})).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("Keep this draft");
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type:"conversation.agent_mode.set", conversation_id:"menu-owner", agent_mode:"plan",
  }),"conversation.agent_mode.set");
  await waitFor(()=>expect(useAppStore.getState().pendingAgentModeChanges).toEqual({}));
});

it("opens the real file picker directly without adding another file-and-folder submenu",()=>{
  const files = vi.fn(), close = vi.fn();
  render(<ComposerAddMenu workspaceRoot="C:/menu-project" planMode={false} planAvailable showGoal goalAvailable onFiles={files} onGoal={vi.fn()} onPlan={vi.fn()} onPlugin={vi.fn()} onClose={close} />);
  fireEvent.click(screen.getByRole("menuitem",{name:"文件和文件夹"}));
  expect(files).toHaveBeenCalledOnce();
  expect(screen.queryByRole("menuitem", { name: "引用文件夹" })).toBeNull();
  expect(screen.queryByRole("button", { name: "管理插件" })).toBeNull();
  expect(close).toHaveBeenCalledOnce();
});

it("can leave conversational plan mode while retaining full access",async()=>{
  useAppStore.setState({permissionMode:"bypass",agentMode:"plan"});
  render(<FooterRow sendState="idle" onSend={()=>{}} />);
  fireEvent.click(screen.getByRole("button",{name:"添加文件等内容"}));
  const planMenuItem = screen.getByRole("menuitem",{name:/^计划模式/});
  expect(planMenuItem.textContent).toContain("关闭计划模式");
  fireEvent.click(planMenuItem);
  expect(useAppStore.getState().agentMode).toBe("build");
  expect(useAppStore.getState().permissionMode).toBe("bypass");
  await waitFor(()=>expect(useAppStore.getState().pendingAgentModeChanges).toEqual({}));
});

it("opens the real add menu from a source-card request",()=>{
  render(<><ComposerTextarea value="Keep this draft" onChange={() => {}} onSubmit={() => {}} /><FooterRow sendState="idle" onSend={()=>{}} /></>);
  act(()=>window.dispatchEvent(new Event("composer:open-add-menu")));
  expect(screen.getByRole("menu",{name:"添加内容"})).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole("textbox"));
  expect(screen.getByRole("menuitem",{name:"文件和文件夹"}).getAttribute("data-highlighted")).toBe("true");
});

it.each([
  ["zh-CN", "draw", "绘图", "绘制草图"],
  ["en-US", "drawing", "Sketch", "Draw a sketch"],
] as const)("renders the registered Sketch action and alias in %s", async (locale, query, label, description) => {
  const onSketch = vi.fn(), onClose = vi.fn();
  render(<LanguageProvider locale={locale}><ComposerAddMenu workspaceRoot="C:/menu-project" planMode={false} planAvailable
    showGoal={false} goalAvailable={false} query={query} onFiles={vi.fn()} onSketch={onSketch}
    onGoal={vi.fn()} onPlan={vi.fn()} onPlugin={vi.fn()} onClose={onClose} /></LanguageProvider>);
  const sketch = await screen.findByRole("menuitem", { name: `${label} ${description}` });
  expect(sketch.getAttribute("data-add-menu-item")).toBe("sketch");
  expect(screen.getAllByRole("menuitem")).toEqual([sketch]);
  fireEvent.keyDown(window, { key: "Enter" });
  expect(onSketch).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledWith(false);
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it("dispatches the actual Sketch composer event from FooterRow", async () => {
  const openSketch = vi.fn();
  window.addEventListener("composer:open-sketch", openSketch);
  try {
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "绘图 绘制草图" }));
    expect(openSketch).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(useAppStore.getState().draft).toBe("Keep this draft");
  } finally {
    window.removeEventListener("composer:open-sketch", openSketch);
  }
});

it("keeps composer focus while suggestion arrows loop and Enter activates the highlighted action", async () => {
  const submit = vi.fn();
  const view = render(<><ComposerTextarea value="Keep this draft" onChange={() => {}} onSubmit={submit} /><FooterRow sendState="idle" onSend={submit} /></>);
  const composer = screen.getByRole("textbox");
  const trigger = screen.getByRole("button", { name: "添加文件等内容" });
  expect(fireEvent.mouseDown(trigger)).toBe(false);
  fireEvent.click(trigger);
  const first = screen.getByRole("menuitem", { name: "文件和文件夹" });
  await screen.findByRole("menuitem", { name: /Notes/ });
  expect(view.container.contains(screen.getByRole("menu"))).toBe(true);
  expect(screen.getByRole("menu").parentElement?.style.position).toBe("absolute");
  const last = screen.getAllByRole("menuitem").filter(item => !(item as HTMLButtonElement).disabled).at(-1)!;
  expect(document.activeElement).toBe(composer);
  expect(fireEvent.keyDown(composer, { key: "ArrowUp" })).toBe(false);
  expect(last.getAttribute("data-highlighted")).toBe("true");
  expect(fireEvent.keyDown(composer, { key: "ArrowDown" })).toBe(false);
  expect(first.getAttribute("data-highlighted")).toBe("true");
  for (const event of [{ key: "Home" }, { key: "End" }, { key: "Tab" }, { key: "Tab", shiftKey: true }]) {
    expect(fireEvent.keyDown(composer, event)).toBe(true);
    expect(document.activeElement).toBe(composer);
    expect(first.getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByRole("menu", { name: "添加内容" })).toBeTruthy();
  }
  const filePicker = vi.fn();
  view.container.querySelector('input[type="file"]')!.addEventListener("click", filePicker);
  expect(fireEvent.keyDown(composer, { key: "Enter" })).toBe(false);
  expect(filePicker).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(trigger);
  expect(fireEvent.keyDown(composer, { key: "Escape" })).toBe(false);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(composer);
  expect(useAppStore.getState().draft).toBe("Keep this draft");
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
});

it("keeps Code add actions within the viewport while retaining the originating editor, draft and theme", async () => {
  const viewport = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 1440, height: 900 });
  vi.stubGlobal("visualViewport", viewport);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(409);
  const submit = vi.fn();
  const pane = (visible: boolean, colorScheme: string) => <PanelVisibilityContext.Provider value={visible}>
    <CodeSourceThemeContext.Provider value={{ colorScheme }}>
      <div data-source-code-chat="true"><div className="composer-container">
        <ComposerTextarea value="Keep this draft" onChange={() => {}} onSubmit={submit} />
        <FooterRow sendState="idle" onSend={submit} />
      </div></div>
      <div className="composer-container"><textarea aria-label="Other composer" data-composer-input /></div>
    </CodeSourceThemeContext.Provider>
  </PanelVisibilityContext.Provider>;
  const view = render(pane(true, "dark"));
  const composer = view.container.querySelector('[data-source-code-chat] textarea')!;
  const trigger = screen.getByRole("button", { name: "添加文件等内容" });
  const bounds = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(1297, 820, 28, 28));
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "添加内容" });
  const popup = menu.parentElement!;
  expect(popup.parentElement?.parentElement).toBe(document.body);
  expect(popup.parentElement?.style.colorScheme).toBe("dark");
  expect([popup.style.position, popup.style.left, popup.style.top, popup.style.maxWidth, popup.style.maxHeight])
    .toEqual(["fixed", "1148px", "516px", "280px", "296px"]);
  expect(menu.dataset.placement).toBe("above");
  await screen.findByRole("menuitem", { name: /Notes/ });
  const last = screen.getAllByRole("menuitem").filter(item => !item.matches(":disabled")).at(-1)!;
  expect(document.activeElement).toBe(composer);
  expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "Other composer" }), { key: "ArrowUp" })).toBe(true);
  expect(last.dataset.highlighted).toBeUndefined();
  expect(fireEvent.keyDown(composer, { key: "ArrowUp" })).toBe(false);
  expect(last.dataset.highlighted).toBe("true");
  expect(fireEvent.keyDown(composer, { key: "ArrowDown" })).toBe(false);
  expect(screen.getByRole("menuitem", { name: "文件和文件夹" }).dataset.highlighted).toBe("true");
  bounds.mockReturnValue(new DOMRect(52, 35, 28, 28));
  Object.assign(viewport, { width: 230, height: 265, offsetLeft: 20, offsetTop: 10 });
  act(() => { viewport.dispatchEvent(new Event("resize")); });
  expect([popup.style.left, popup.style.top, popup.style.maxWidth, popup.style.maxHeight]).toEqual(["32px", "71px", "206px", "192px"]);
  expect(menu.dataset.placement).toBe("below");
  view.rerender(pane(true, "light"));
  expect(screen.getByRole("menu")).toBe(menu);
  expect(popup.parentElement?.style.colorScheme).toBe("light");
  expect(fireEvent.keyDown(composer, { key: "Escape" })).toBe(false);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(composer);
  fireEvent.click(trigger);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(trigger);
  view.rerender(pane(false, "light"));
  expect(screen.queryByRole("menu")).toBeNull();
  view.rerender(pane(true, "light"));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  const plan = screen.getByRole("menuitem", { name: /^计划模式/ });
  expect(fireEvent.mouseDown(plan)).toBe(false);
  expect(plan.isConnected).toBe(true);
  fireEvent.click(plan);
  await waitFor(() => expect(useAppStore.getState().pendingAgentModeChanges).toEqual({}));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ agentMode: "plan", permissionMode: "auto", draft: "Keep this draft" });
  expect(submit).not.toHaveBeenCalled();
});

it("skips disabled actions and leaves typing and Space to the composer rather than menu typeahead", async () => {
  const plan = vi.fn(), close = vi.fn();
  render(<ComposerAddMenu workspaceRoot="C:/menu-project" planMode={false} planAvailable showGoal goalAvailable={false}
    onFiles={vi.fn()} onGoal={vi.fn()} onPlan={plan} onPlugin={vi.fn()} onClose={close} />);
  await screen.findByRole("menuitem", { name: /Notes/ });
  const first = screen.getByRole("menuitem", { name: "文件和文件夹" }), item = screen.getByRole("menuitem", { name: /^计划模式/ });
  for (const key of ["p", "l", "a", "n", " ", "m"]) expect(fireEvent.keyDown(window, { key })).toBe(true);
  expect(first.getAttribute("data-highlighted")).toBe("true");
  expect(plan).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  for (let index = 0; index < screen.getAllByRole("menuitem").length && item.getAttribute("data-highlighted") !== "true"; index++) {
    fireEvent.keyDown(window, { key: "ArrowDown" });
  }
  expect(item.getAttribute("data-highlighted")).toBe("true");
  fireEvent.keyDown(window, { key: "Enter" });
  expect(plan).toHaveBeenCalledOnce();
  // Focus is restored before the action; delayed teardown must not reclaim it.
  expect(close).toHaveBeenCalledWith(false);
});

it("preserves outside focus and closes stale add controls while switching conversation owners", () => {
  render(<><ComposerTextarea value="Keep this draft" onChange={() => {}} onSubmit={() => {}} /><FooterRow sendState="idle" onSend={() => {}} /><button>Outside target</button></>);
  const trigger = screen.getByRole("button", { name: "添加文件等内容" }), outside = screen.getByRole("button", { name: "Outside target" });
  fireEvent.click(trigger);
  act(() => outside.focus());
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(outside);
  fireEvent.click(trigger);
  act(() => useAppStore.setState({ pendingConversationSwitchId: "next-owner" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect((trigger as HTMLButtonElement).disabled).toBe(true);
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it.each(["client", "canonical", "submitting"] as const)("disables plan/goal mouse and keyboard actions for the existing %s lock and enables them when it clears", async phase => {
  const context = { id: "mode-draft", workspaceRoot: "C:/menu-project", bindWorkspace: true, appMode: "cowork" as const,
    permissionMode: "confirm" as const, permissionEdited: false, modelSelection: { mode: "default" as const },
    selectionLoading: false, selectionError: null, materializing: phase !== "submitting",
    ...(phase === "canonical" ? { conversationId: "menu-owner", adopted: true } : {}) };
  useAppStore.setState({ conversationId: phase === "client" ? null : "menu-owner", activeConversationDraftId: phase === "client" ? context.id : null,
    conversationDrafts: phase === "submitting" ? {} : { [context.id]: context }, agentMode: "build", goalMode: true,
    runtimeCapabilities: { feature_flags: { goals: { enabled: true } } } });
  const view = render(<FooterRow submitting={phase === "submitting"} sendState="idle" onSend={() => {}} />);
  const clearGoal = screen.getByRole("button", { name: "清除目标" }) as HTMLButtonElement;
  expect(clearGoal.disabled).toBe(true); fireEvent.click(clearGoal); expect(useAppStore.getState().goalMode).toBe(true);
  act(() => useAppStore.setState({ goalMode: false, agentMode: "plan" }));
  expect((screen.getByRole("button", { name: "关闭计划模式" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  const plan = screen.getByRole("menuitem", { name: /^计划模式/ }) as HTMLButtonElement;
  const goal = screen.getByRole("menuitem", { name: /^目标/ }) as HTMLButtonElement;
  expect(plan.disabled).toBe(true); expect(goal.disabled).toBe(true);
  const plugin = await screen.findByRole("menuitem", { name: /Notes/ });
  for (let index = 0; index < screen.getAllByRole("menuitem").length && plugin.getAttribute("data-highlighted") !== "true"; index++) {
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(plan.getAttribute("aria-current")).toBeNull(); expect(goal.getAttribute("aria-current")).toBeNull();
  }
  expect(plugin.getAttribute("data-highlighted")).toBe("true");
  expect(plan.getAttribute("aria-current")).toBeNull(); expect(goal.getAttribute("aria-current")).toBeNull();
  fireEvent.click(plan); fireEvent.click(goal);
  expect(useAppStore.getState()).toMatchObject({ agentMode: "plan", goalMode: false, draft: "Keep this draft" });
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ conversationDrafts: phase === "submitting" ? {} : { [context.id]: { ...context, materializing: false } } }));
  view.rerender(<FooterRow submitting={false} sendState="idle" onSend={() => {}} />);
  expect(plan.disabled).toBe(false); expect(goal.disabled).toBe(false);
  expect((screen.getByRole("button", { name: "关闭计划模式" }) as HTMLButtonElement).disabled).toBe(false);
});

it("omits the plugin section heading when no plugin is enabled", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({plugins:[
    {id:"disabled@personal",name:"disabled",marketplace:"personal",enabled:false},
  ]}),{status:200})));
  render(<ComposerAddMenu workspaceRoot="C:/menu-project" planMode={false} planAvailable showGoal goalAvailable onFiles={vi.fn()} onGoal={vi.fn()} onPlan={vi.fn()} onPlugin={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(screen.getByRole("menuitem", { name: /文件和文件夹/ })).toBeTruthy();
  expect(screen.queryByText("插件")).toBeNull();
});

// Unlike the literal workflow fixtures above, these cases use Composer → FooterRow
// → MenuOverlay and the actual ProseMirror transaction/selection implementation.
const queryComposer = (draft: string, appMode: "code" | "cowork" = "code", codePane = false) => {
  remote.actualEditor = true;
  const rect = new DOMRect(0, 0, 640, 90);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  const dispatch = vi.spyOn(EditorView.prototype, "dispatch");
  useAppStore.setState({ composerPlainTextMode: false, draft, richDraft: undefined, appMode,
    isConnected: true, isStreaming: false, runtimeSession: null, messages: [], conversations: [],
    selectedSkills: [], availableSkills: [], attachments: [], quotedMessage: null,
    slashPanelOpen: false, mentionPanelOpen: false, slashCommands: [], sendShortcut: "enter",
    pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [] });
  render(codePane ? <div data-source-code-chat="true"><Composer /></div> : <Composer />);
  const input = screen.getByRole("textbox", { name: "消息输入" });
  const view = dispatch.mock.contexts.find(candidate => candidate.dom === input)!;
  expect(view).toBeInstanceOf(EditorView);
  const caret = (start: number, end = start) => act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,
    documentPosition(view.state.doc, start, false), documentPosition(view.state.doc, end, false)))));
  const insert = (text: string) => act(() => view.dispatch(view.state.tr.insertText(text)));
  const open = () => {
    const trigger = screen.getByRole("button", { name: "添加文件等内容" });
    fireEvent.mouseDown(trigger); fireEvent.click(trigger);
    expect(document.activeElement).toBe(input);
    return screen.getByRole("menu", { name: "添加内容" });
  };
  return { input, view, caret, insert, open };
};

const installSketchExport = () => {
  const exports: Array<(blob: Blob | null) => void> = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(),
    lineTo: vi.fn(), stroke: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => { exports.push(callback); });
  useAppStore.setState({ activeConversationDraftId: null, conversationDrafts: {} });
  const open = async () => {
    const trigger = screen.getByRole("button", { name: "添加文件等内容" });
    fireEvent.mouseDown(trigger); fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "绘图 绘制草图" }));
    const modal = await screen.findByTestId("composer-sketch-modal");
    fireEvent.pointerDown(modal.querySelector("canvas")!, { clientX: 20, clientY: 20, pointerId: 1 });
    fireEvent.pointerUp(modal.querySelector("canvas")!);
    return modal;
  };
  const attach = () => fireEvent.click(screen.getByRole("button", { name: "附加 草图.png" }));
  const finish = (index = 0, blob: Blob | null = new Blob(["sketch bytes"], { type: "image/png" })) =>
    act(() => exports[index](blob));
  return { exports, open, attach, finish };
};

it("attaches the actual Sketch export through the captured composer upload owner", async () => {
  const sketch = installSketchExport();
  queryComposer("Keep this draft"); await sketch.open(); sketch.attach();
  expect(remote.audioUpload).not.toHaveBeenCalled();
  sketch.finish();
  expect(remote.audioUpload).toHaveBeenCalledOnce();
  expect(remote.audioUpload.mock.calls[0][0][0]).toMatchObject({ name: "草图.png", type: "image/png", size: 12 });
  expect(remote.audioUpload.mock.calls[0].slice(1)).toEqual([undefined,
    { conversationId: "menu-owner", draftId: null, workspaceRoot: "C:/menu-project" }]);
  expect(screen.queryByTestId("composer-sketch-modal")).toBeNull();
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it("rejects a pending Sketch export after navigating to a successor chat", async () => {
  const sketch = installSketchExport();
  queryComposer("Original draft"); await sketch.open(); sketch.attach();
  act(() => useAppStore.setState({ conversationId: "next-sketch-owner", draft: "New owner draft" }));
  sketch.finish();
  expect(remote.audioUpload).not.toHaveBeenCalled();
  expect(screen.queryByTestId("composer-sketch-modal")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ draft: "New owner draft", attachments: [] });
});

it.each([
  { conversationId: "next-sketch-owner" }, { workingDirectory: "C:/next-sketch-project" },
  { activeConversationDraftId: "next-sketch-draft" }, { pendingConversationSwitchId: "next-sketch-owner" },
])("retires Sketch export across a switch and return: %j", async patch => {
  const sketch = installSketchExport();
  queryComposer("Original draft"); await sketch.open(); sketch.attach();
  act(() => {
    useAppStore.setState(patch);
    useAppStore.setState({ conversationId: "menu-owner", workingDirectory: "C:/menu-project", activeConversationDraftId: null,
      pendingConversationSwitchId: null, draft: "Returned draft" });
  });
  sketch.finish();
  expect(remote.audioUpload).not.toHaveBeenCalled();
  expect(screen.queryByTestId("composer-sketch-modal")).toBeNull();
  expect(useAppStore.getState().draft).toBe("Returned draft");
});

it("keeps a successor Sketch modal open when an old export callback arrives", async () => {
  const sketch = installSketchExport();
  queryComposer("Original draft"); await sketch.open(); sketch.attach();
  act(() => useAppStore.setState({ conversationId: "next-sketch-owner", draft: "New owner draft" }));
  const successor = await sketch.open();
  sketch.finish();
  expect(remote.audioUpload).not.toHaveBeenCalled();
  expect(screen.getByTestId("composer-sketch-modal")).toBe(successor);
  sketch.attach(); sketch.finish(1);
  expect(remote.audioUpload).toHaveBeenCalledOnce();
  expect(remote.audioUpload.mock.calls[0][2].conversationId).toBe("next-sketch-owner");
  expect(screen.queryByTestId("composer-sketch-modal")).toBeNull();
  expect(useAppStore.getState().draft).toBe("New owner draft");
});

it.each(["cancel", "unmount"] as const)("ignores a Sketch export callback after %s", async action => {
  const sketch = installSketchExport();
  queryComposer("Keep this draft"); await sketch.open(); sketch.attach();
  if (action === "cancel") fireEvent.click(screen.getByRole("button", { name: "取消" }));
  else cleanup();
  sketch.finish();
  expect(remote.audioUpload).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it("keeps a Sketch export valid while its own draft materializes into its conversation", async () => {
  const sketch = installSketchExport();
  const draftId = "sketch-draft";
  const context: ConversationDraftContext = { id: draftId, workspaceRoot: "C:/menu-project", bindWorkspace: true, appMode: "code",
    permissionMode: "confirm", permissionEdited: false, selectionLoading: false, selectionError: null, modelSelection: { mode: "default" } };
  useAppStore.setState({ conversationId: null, activeConversationDraftId: draftId, conversationDrafts: { [draftId]: context } });
  queryComposer("Draft sketch"); const modal = await sketch.open(); sketch.attach();
  act(() => useAppStore.setState({ conversationDrafts: { [draftId]: { ...context, conversationId: "sketch-created", materializing: true } },
    pendingConversationSwitchId: "sketch-created" }));
  act(() => useAppStore.setState({ conversationId: "sketch-created", activeConversationDraftId: null, pendingConversationSwitchId: null,
    conversationDrafts: { [draftId]: { ...context, conversationId: "sketch-created", adopted: true, materializing: false } } }));
  expect(screen.getByTestId("composer-sketch-modal")).toBe(modal);
  sketch.finish();
  expect(remote.audioUpload).toHaveBeenCalledOnce();
  expect(remote.audioUpload.mock.calls[0].slice(1)).toEqual([undefined,
    { conversationId: "", draftId, workspaceRoot: "C:/menu-project" }]);
  expect(useAppStore.getState().draft).toBe("Draft sketch");
});

const installAudioRecorder = (deferStop = false) => {
  const stopTrack = vi.fn();
  const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
  const getUserMedia = vi.fn(async () => stream);
  const recorders: Recorder[] = [];
  vi.stubGlobal("navigator", { language: navigator.language, userAgent: navigator.userAgent, platform: navigator.platform,
    mediaDevices: { getUserMedia } });
  class Recorder {
    static isTypeSupported() { return true; }
    state = "inactive";
    ondataavailable?: ((event: { data: Blob }) => void) | null;
    onstop?: (() => void) | null;
    constructor() { recorders.push(this); }
    start() { this.state = "recording"; }
    finish() {
      this.ondataavailable?.({ data: new Blob(["recorded audio"], { type: "audio/webm" }) });
      this.onstop?.();
    }
    stop = vi.fn(() => {
      this.state = "inactive";
      if (!deferStop) this.finish();
    });
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  useAppStore.setState({ activeConversationDraftId: null, conversationDrafts: {} });
  return { getUserMedia, stopTrack, stream, recorders };
};

it("records from the source Audio menu action and attaches the recording through the existing composer", async () => {
  const { getUserMedia, stopTrack } = installAudioRecorder();
  remote.desktop = true;
  const { open } = queryComposer("Keep this draft");
  const menu = open();
  const audio = screen.getByRole("menuitem", { name: /^音频/ });
  expect([...menu.querySelectorAll("[data-add-menu-item]")].slice(0, 3).map(item => item.getAttribute("data-add-menu-item")))
    .toEqual(["files", "audio", "appshot"]);
  expect(audio.querySelector("svg")?.getAttribute("data-source-icon")).toBe("wavelength-light-20");
  expect(getUserMedia).not.toHaveBeenCalled();
  fireEvent.click(audio);
  expect(screen.queryByRole("menu", { name: "添加内容" })).toBeNull();
  await screen.findByTestId("composer-audio-recording-bar");
  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({ audio: true });
  fireEvent.click(screen.getByRole("button", { name: "完成并附加" }));
  const upload = (await import("./uploads")).uploadComposerFiles;
  await waitFor(() => expect(upload).toHaveBeenCalledOnce());
  expect(vi.mocked(upload).mock.calls[0][0][0]).toMatchObject({ name: "录音.webm", type: "audio/webm", size: 14 });
  expect(vi.mocked(upload).mock.calls[0].slice(1)).toEqual([undefined,
    { conversationId: "menu-owner", draftId: null, workspaceRoot: "C:/menu-project" }]);
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(useAppStore.getState().draft).toBe("Keep this draft");
});

it.each([
  { conversationId: "next-owner" },
  { workingDirectory: "C:/next-project" },
  { activeConversationDraftId: "next-draft" },
  { pendingConversationSwitchId: "next-owner" },
])("discards a microphone result after an owner switch and return: %j", async patch => {
  const { getUserMedia, stopTrack, stream, recorders } = installAudioRecorder();
  let resolve!: (stream: MediaStream) => void;
  getUserMedia.mockReturnValue(new Promise(done => { resolve = done; }));
  const { open } = queryComposer("Keep this draft");
  open(); fireEvent.click(screen.getByRole("menuitem", { name: /^音频/ }));
  act(() => {
    useAppStore.setState(patch);
    useAppStore.setState({ conversationId: "menu-owner", workingDirectory: "C:/menu-project",
      activeConversationDraftId: null, pendingConversationSwitchId: null });
  });
  await act(async () => { resolve(stream); });
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(recorders).toHaveLength(0);
  expect(remote.audioUpload).not.toHaveBeenCalled();
  expect(screen.queryByTestId("composer-audio-recording-bar")).toBeNull();
});

it.each([false, true])("stops capture and rejects late recording callbacks after switching chats (finish requested: %s)", async finishRequested => {
  const { stopTrack, recorders } = installAudioRecorder(true);
  const { open } = queryComposer("Keep this draft");
  open(); fireEvent.click(screen.getByRole("menuitem", { name: /^音频/ }));
  await screen.findByTestId("composer-audio-recording-bar");
  const recorder = recorders[0];
  const ondataavailable = recorder.ondataavailable!;
  const onstop = recorder.onstop!;
  if (finishRequested) fireEvent.click(screen.getByRole("button", { name: "完成并附加" }));
  act(() => useAppStore.setState({ conversationId: "next-owner", draft: "New owner draft" }));
  expect(recorder.stop).toHaveBeenCalledOnce();
  expect(stopTrack).toHaveBeenCalledOnce();
  await act(async () => {
    ondataavailable({ data: new Blob(["late audio"]) });
    onstop();
  });
  expect(remote.audioUpload).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ draft: "New owner draft", attachments: [] });
  expect(screen.queryByTestId("composer-audio-recording-bar")).toBeNull();
});

it("keeps the new chat recording intact when callbacks from the previous recording arrive", async () => {
  const { recorders } = installAudioRecorder(true);
  const { open } = queryComposer("Original draft");
  open(); fireEvent.click(screen.getByRole("menuitem", { name: /^音频/ }));
  await screen.findByTestId("composer-audio-recording-bar");
  const staleData = recorders[0].ondataavailable!;
  const staleStop = recorders[0].onstop!;
  act(() => useAppStore.setState({ conversationId: "next-owner", draft: "New owner draft" }));
  const trigger = screen.getByRole("button", { name: "添加文件等内容" });
  fireEvent.mouseDown(trigger); fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: /^音频/ }));
  await screen.findByTestId("composer-audio-recording-bar");
  act(() => { staleData({ data: new Blob(["old chat bytes"]) }); staleStop(); });
  expect(screen.getByTestId("composer-audio-recording-bar")).toBeTruthy();
  expect(recorders[1].state).toBe("recording");
  expect(remote.audioUpload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "完成并附加" }));
  act(() => recorders[1].finish());
  expect(remote.audioUpload).toHaveBeenCalledOnce();
  expect(remote.audioUpload.mock.calls[0][0][0]).toMatchObject({ size: 14, type: "audio/webm" });
  expect(remote.audioUpload.mock.calls[0][2].conversationId).toBe("next-owner");
  expect(useAppStore.getState().draft).toBe("New owner draft");
});

it("cancels a pending audio upload on navigation and removes only its captured attachment", async () => {
  installAudioRecorder();
  const cancel = vi.fn();
  remote.audioUpload.mockImplementation((files, _side, owner) => {
    useAppStore.getState().addAttachment({ id: "recorded-upload", name: files[0].name, type: files[0].type,
      size: files[0].size, status: "uploading", conversationId: owner.conversationId, workspaceRoot: owner.workspaceRoot });
    return cancel;
  });
  const { open } = queryComposer("Keep this draft");
  open(); fireEvent.click(screen.getByRole("menuitem", { name: /^音频/ }));
  await screen.findByTestId("composer-audio-recording-bar");
  fireEvent.click(screen.getByRole("button", { name: "完成并附加" }));
  const saved = { ...emptyConversationWorkbenchState(), ...composerDraftOf(useAppStore.getState()) };
  const unrelated = { id: "unrelated", name: "keep.txt", type: "text/plain", size: 4, status: "ready" as const };
  act(() => useAppStore.setState({ conversationId: "next-owner", draft: "New owner draft", attachments: [unrelated],
    conversationWorkbenchStates: { "menu-owner": saved } }));
  expect(cancel).toHaveBeenCalledOnce();
  expect(useAppStore.getState().attachments).toEqual([unrelated]);
  expect(useAppStore.getState().conversationWorkbenchStates["menu-owner"].attachments).toEqual([]);
  expect(useAppStore.getState().draft).toBe("New owner draft");
});

it("retains an audio upload while its captured draft materializes and preserves the completed attachment on later navigation", async () => {
  installAudioRecorder();
  const cancel = vi.fn();
  remote.audioUpload.mockImplementation((files, _side, owner) => {
    useAppStore.getState().addAttachment({ id: "draft-audio", name: files[0].name, type: files[0].type,
      size: files[0].size, status: "uploading", draftId: owner.draftId, workspaceRoot: owner.workspaceRoot });
    return cancel;
  });
  const draftContext: ConversationDraftContext = { id: "audio-draft", workspaceRoot: "C:/menu-project", bindWorkspace: true,
    appMode: "code", permissionMode: "auto", permissionEdited: false, modelSelection: { mode: "default" },
    selectionLoading: false, selectionError: null };
  useAppStore.setState({ conversationId: null, activeConversationDraftId: "audio-draft",
    conversationDrafts: { "audio-draft": draftContext } });
  const { open } = queryComposer("Keep this draft");
  open(); fireEvent.click(screen.getByRole("menuitem", { name: /^音频/ }));
  await screen.findByTestId("composer-audio-recording-bar");
  fireEvent.click(screen.getByRole("button", { name: "完成并附加" }));
  expect(remote.audioUpload.mock.calls[0][2]).toEqual({ conversationId: "", draftId: "audio-draft", workspaceRoot: "C:/menu-project" });
  act(() => useAppStore.setState({ conversationDrafts: { "audio-draft": { ...draftContext, conversationId: "materialized-audio" } },
    pendingConversationSwitchId: "materialized-audio" }));
  expect(cancel).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ conversationId: "materialized-audio", activeConversationDraftId: null,
    pendingConversationSwitchId: null }));
  act(() => useAppStore.getState().updateAttachment("draft-audio", { status: "ready", conversationId: "materialized-audio" }));
  const saved = { ...emptyConversationWorkbenchState(), ...composerDraftOf(useAppStore.getState()) };
  act(() => useAppStore.setState({ conversationId: "next-owner", attachments: [],
    conversationWorkbenchStates: { "materialized-audio": saved } }));
  expect(cancel).not.toHaveBeenCalled();
  expect(useAppStore.getState().conversationWorkbenchStates["materialized-audio"].attachments)
    .toEqual([expect.objectContaining({ id: "draft-audio", status: "ready", conversationId: "materialized-audio" })]);
});

it.each(["unsupported", "minimal"])("omits Audio when the existing recorder is %s", mode => {
  vi.stubGlobal("navigator", { language: navigator.language, userAgent: navigator.userAgent, platform: navigator.platform,
    mediaDevices: { getUserMedia: vi.fn() } });
  vi.stubGlobal("MediaRecorder", mode === "unsupported" ? undefined : class Recorder {});
  render(<FooterRow minimal={mode === "minimal"} sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  expect(screen.queryByRole("menuitem", { name: /^音频/ })).toBeNull();
});

it("keeps the Code popup mounted through document mousedown and clears only the chosen real editor query", async () => {
  const draft = "prefix untouched";
  const { input, open, caret, insert } = queryComposer(draft, "code", true);
  caret(7);
  const menu = open();
  expect(menu.closest(".composer-container")).toBeNull();
  insert("计划");
  expect(menu.dataset.query).toBe("计划");
  const plan = screen.getByRole("menuitem", { name: /^计划模式/ });
  expect(fireEvent.mouseDown(plan)).toBe(false);
  expect(plan.isConnected).toBe(true);
  expect(document.activeElement).toBe(input);
  fireEvent.click(plan);
  await waitFor(() => expect(useAppStore.getState().pendingAgentModeChanges).toEqual({}));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ agentMode: "plan", draft });
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.agent_mode.set", conversation_id: "menu-owner", agent_mode: "plan",
  }), "conversation.agent_mode.set");
  open();
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().draft).toBe(draft);
});

it.each(["code", "cowork"] as const)("filters a real %s synthetic query without deleting the collapsed original selection, then clears only the chosen action range", async mode => {
  const original = "prefix untouched suffix";
  const { input, view, caret, insert, open } = queryComposer(original, mode);
  caret(7, 16);
  const menu = open();
  expect(view.state.selection.empty).toBe(true);
  expect(view.state.selection.from).toBe(documentPosition(view.state.doc, 7, false));
  expect(useAppStore.getState().draft).toBe(original);
  insert("计划");
  expect(menu.getAttribute("data-query")).toBe("计划");
  expect(screen.getAllByRole("menuitem").map(item => item.getAttribute("data-add-menu-item"))).toEqual(["plan"]);
  expect(useAppStore.getState().draft).toBe("prefix 计划untouched suffix");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().draft).toBe(original);
  expect(useAppStore.getState().agentMode).toBe("plan");
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.agent_mode.set", conversation_id: "menu-owner", agent_mode: "plan",
  }), "conversation.agent_mode.set");
});

it("maps synthetic anchors through earlier edits, extends to a forward caret, and closes before the anchor without altering text", () => {
  const { view, caret, insert, open } = queryComposer("prefix  suffix");
  caret(7); const menu = open(); insert("Plan");
  expect(menu.getAttribute("data-query")).toBe("Plan");
  act(() => view.dispatch(view.state.tr.insertText("AA", 1, 1)));
  expect(menu.getAttribute("data-query")).toBe("Plan");
  expect(useAppStore.getState().draft).toBe("AAprefix Plan suffix");
  caret("AAprefix Plan suffix".length);
  expect(menu.getAttribute("data-query")).toBe("Plan suffix");
  caret(8);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().draft).toBe("AAprefix Plan suffix");
});

it.each(["/previous", "$previous", "@previous"])("keeps a synthetic query opened after the older %s token", prefix => {
  const { insert, open } = queryComposer(prefix);
  const menu = open(); insert("Z");
  expect(menu.getAttribute("data-query")).toBe("Z");
  expect(screen.getByRole("menu", { name: "添加内容" })).toBe(menu);
  expect(useAppStore.getState().draft).toBe(`${prefix}Z`);
});

it.each(["newline", "selection"])("retires the real synthetic range after a %s transaction and keeps the authored draft", mode => {
  const { view, caret, insert, open } = queryComposer("keep ");
  open(); insert("query");
  if (mode === "newline") act(() => view.dispatch(view.state.tr.split(view.state.selection.from)));
  else caret(0, 1);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().draft).toBe(mode === "newline" ? "keep query\n" : "keep query");
});

it("restores empty suggestions after deletion and never executes a stale first action for zero results or IME Enter", async () => {
  const { input, view, insert, open } = queryComposer("keep ");
  const menu = open(); insert("计划");
  expect(screen.getAllByRole("menuitem").map(item => item.getAttribute("data-add-menu-item"))).toEqual(["plan"]);
  act(() => view.dispatch(view.state.tr.delete(view.state.selection.from - 2, view.state.selection.from)));
  expect(menu.getAttribute("data-query")).toBe("");
  expect(screen.getByRole("menuitem", { name: "文件和文件夹" })).toBeTruthy();
  insert("zz-no-matching-source");
  await screen.findByText("未找到文件或插件");
  expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  const draft = useAppStore.getState().draft;
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
  expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
  expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "user_message" }));
  expect(useAppStore.getState().draft).toBe(draft);
  fireEvent.compositionStart(input);
  expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 })).toBe(true);
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().draft).toBe(draft);
  expect(document.activeElement).toBe(input);
});

it("queries the current workspace and replaces the synthetic file range with one structured reference while retaining suffix and line anchors", async () => {
  remote.search.mockResolvedValue([{ name: "输入.ts", path: "C:/menu-project/src/输入.ts", kind: "file" }]);
  const { input, view, caret, insert, open } = queryComposer("review  after");
  caret(7); open(); insert("输入#L4-L8");
  const item = await screen.findByRole("menuitem", { name: /输入\.ts/ });
  expect(remote.search).toHaveBeenCalledWith("C:/menu-project", "输入", 10, "all");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(item.isConnected).toBe(false);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().selectedMentions).toMatchObject([{ kind: "file", path: "C:/menu-project/src/输入.ts#4-8",
    workspaceRoot: "C:/menu-project" }]);
  expect(input.querySelector("p")!.textContent).toBe("review 输入.ts#4-8  after");
  expect(view.state.doc.firstChild!.content.content.filter(node => node.type.name === "context_mention")).toHaveLength(1);
  expect(useAppStore.getState().draft).toContain("[输入.ts#4-8](C:/menu-project/src/输入.ts#4-8)");
});

it("retires synthetic context immediately across A-to-B-to-A and ignores an older file-source response", async () => {
  let finish!: (value: Array<{ name: string; path: string; kind: string }>) => void;
  remote.search.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { input, insert, open } = queryComposer("keep ");
  open(); insert("owned-file");
  await waitFor(() => expect(remote.search).toHaveBeenCalledOnce());
  act(() => {
    useAppStore.setState({ conversationId: "other" });
    useAppStore.setState({ conversationId: "menu-owner" });
  });
  expect(screen.queryByRole("menu")).toBeNull();
  await act(async () => finish([{ name: "stale.txt", path: "C:/menu-project/owned-file/stale.txt", kind: "file" }]));
  expect(screen.queryByRole("menuitem", { name: /stale/ })).toBeNull();
  expect(useAppStore.getState().selectedMentions).toEqual([]);
  expect(useAppStore.getState().draft).toBe("keep owned-file");
  expect(document.activeElement).toBe(input);
});

it("invalidates the old query before a new source result arrives and reuses the current workspace query cache", async () => {
  let finishOld!: (value: Array<{ name: string; path: string; kind: string }>) => void;
  remote.search.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValueOnce([{ name: "current.txt", path: "C:/menu-project/current-query/current.txt", kind: "file" }]);
  const { input, view, insert, open } = queryComposer("keep ");
  const menu = open(); insert("first-query");
  expect(remote.search).not.toHaveBeenCalled();
  await waitFor(() => expect(remote.search).toHaveBeenCalledOnce());
  act(() => view.dispatch(view.state.tr.insertText("current-query", 6, view.state.selection.from)));
  expect(menu.getAttribute("data-query")).toBe("current-query");
  await screen.findByRole("menuitem", { name: /current\.txt/ });
  // Both queries match the stale path, so filtering alone cannot hide a late response.
  await act(async () => finishOld([{ name: "stale.txt", path: "C:/menu-project/first-query/current-query/stale.txt", kind: "file" }]));
  expect(screen.getByRole("menuitem", { name: /current\.txt/ })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /stale\.txt/ })).toBeNull();
  expect(remote.search).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(input, { key: "Escape" });
  act(() => view.dispatch(view.state.tr.delete(6, view.state.selection.from)));
  open(); insert("current-query");
  await screen.findByRole("menuitem", { name: /current\.txt/ });
  expect(remote.search).toHaveBeenCalledTimes(2);
});

it("preserves the highlighted work action by key when an asynchronous plugin section changes its index", async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(url => String(url).includes("/api/plugins")
    ? new Promise<Response>(resolve => { finish = resolve; }) : Promise.resolve(Response.json({ plugins: [] }))));
  const { input, open } = queryComposer("keep ", "cowork");
  open();
  const plan = screen.getByRole("menuitem", { name: /^计划模式/ });
  fireEvent.mouseMove(plan);
  expect(plan.getAttribute("data-highlighted")).toBe("true");
  await act(async () => finish(Response.json({ plugins: [{ id: "notes@personal", name: "notes", displayName: "Notes", enabled: true }] })));
  await screen.findByRole("menuitem", { name: /^Notes/ });
  expect(plan.getAttribute("data-highlighted")).toBe("true");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(useAppStore.getState().agentMode).toBe("plan");
  expect(useAppStore.getState().selectedMentions).toEqual([]);
});

it.each([
  ["tsts", "tests.ts", 0], ["fb", "FooBar.ts", 109891], ["fBar", "foo_bar", 110013],
  ["src/main", "main.ts", 110023], ["src/main", "src/main.ts", 110029],
  ["src\\main", "src/other-main.ts", 109803], ["计划", "计划模式", 110026],
] as const)("matches the sealed native iiZm score for %s / %s", (query, name, score) => {
  expect(composerSuggestionMatcher(query)(name)).toBe(score);
});

it("keeps code and work native source ordering distinct, including work plugin actions and exact query matches", () => {
  const item = (key: string, label: string) => ({ key, label, value: key });
  const sections = [{ id: "plugins", items: [item("plugin:p", "Notes")] },
    { id: "files", queryMatchMode: "source-ranked" as const, items: [item("file:server", "server-ranked.ts")] }];
  const actions = [item("context-action:pick-local-files", "文件和文件夹"), item("command:plan", "计划模式"),
    item("command:sketch", "Sketch")];
  const keys = (mode: "code" | "work", query = "") => rankComposerSuggestions(sections, query, actions, mode)
    .flatMap(section => section.items.map(entry => entry.key));
  expect(keys("code")).toEqual(["context-action:pick-local-files", "command:plan", "command:sketch", "plugin:p", "file:server"]);
  expect(keys("work")).toEqual(["context-action:pick-local-files", "command:sketch", "plugin:p", "command:plan", "file:server"]);
  expect(keys("work", "计划模式")).toEqual(["command:plan", "file:server"]);
});

it("aligns en-US labels, descriptions, and canonical PAWn keys with webview.asar v26.1218.51550", () => {
  render(<LanguageProvider locale="en-US">
    <ComposerAddMenu workspaceRoot="C:/menu-project" planMode={false} planAvailable showGoal goalAvailable
      onFiles={vi.fn()} onCaptureAppshot={vi.fn()} onGoal={vi.fn()} onPlan={vi.fn()} onPlugin={vi.fn()} onClose={vi.fn()} />
  </LanguageProvider>);
  expect(screen.getByRole("menuitem", { name: /^Attach appshot/ })).toBeTruthy();
  const project = screen.getByRole("menuitem", { name: /^Work in a project/ });
  expect(project.textContent).toContain("Choose project for new chats");
  const goal = screen.getByRole("menuitem", { name: /^Goal/ });
  expect(goal.textContent).toContain("Set a goal to keep pursuing");
  expect(screen.getByRole("menuitem", { name: /^Plan mode/ })).toBeTruthy();
  const recordSkill = screen.getByRole("menuitem", { name: "Record a skill" });
  expect(recordSkill).toBeTruthy();
  expect(recordSkill.querySelector(".composer-menu-detail")).toBeNull();
});

it("places Work in a project into the Work primary section using the canonical command:project key", () => {
  const item = (key: string, label: string) => ({ key, label, value: key });
  const actions = [
    item("context-action:pick-local-files", "Files and folders"),
    item("context-action:capture-appshot", "Attach appshot"),
    item("command:project", "Work in a project"),
    item("command:plan-mode", "Plan mode"),
    item("context-action:record-skill", "Record a skill"),
  ];
  const sections = rankComposerSuggestions([], "", actions, "work");
  expect(sections[0].id).toBe("chatgpt-primary");
  expect(sections[0].items.map(entry => entry.key)).toEqual([
    "context-action:pick-local-files",
    "command:project",
  ]);
});
