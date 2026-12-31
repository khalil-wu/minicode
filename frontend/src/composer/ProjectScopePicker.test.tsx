/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { emptyComposerDraft } from "../stores/composer-drafts";
import { fetchDraftModelSelection, type DraftModelSelection } from "../protocol/api";
import { activateWorkspaceFolder, openWorkspaceFolder } from "../workspace/open-workspace-folder";
import { isDesktop } from "../desktop/runtime";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { MessageList } from "../chat/MessageList";
import { useCodeSidebarStore } from "../shell/code-sidebar-store";
import { ProjectScopePicker } from "./ProjectScopePicker";
import { LanguageProvider } from "../i18n";
vi.mock("../workspace/open-workspace-folder",()=>({activateWorkspaceFolder:vi.fn(async()=>"C:/selected"),openWorkspaceFolder:vi.fn()}));
vi.mock("../desktop/runtime",async()=>({...await vi.importActual<typeof import("../desktop/runtime")>("../desktop/runtime"),isDesktop:vi.fn(()=>true)}));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), fetchDraftModelSelection: vi.fn() }));
const originalCreate = useAppStore.getState().createConversation;
const originalStartDraft = useAppStore.getState().startConversationDraft;
const originalRuntime = window.__MINICODE_RUNTIME__;
const restoreGeometry: Array<() => void> = [];
const setViewportProperty = (key: "innerWidth" | "innerHeight" | "visualViewport", value: unknown) => {
  const previous = Object.getOwnPropertyDescriptor(window, key);
  Object.defineProperty(window, key, { configurable: true, writable: true, value });
  restoreGeometry.push(() => { if (previous) Object.defineProperty(window, key, previous); else delete (window as unknown as Record<string, unknown>)[key]; });
};
const projectRect = (rect: { left: number; top: number; width: number; height: number }) => ({
  ...rect, x: rect.left, y: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height, toJSON: () => rect,
}) as DOMRect;
const installProjectGeometry = (width = 520, height = 720) => {
  const anchor = { left: 128, top: 600, width: 104, height: 28 };
  setViewportProperty("innerWidth", width); setViewportProperty("innerHeight", height); setViewportProperty("visualViewport", undefined);
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    if (this.matches(".composer-project-trigger")) return projectRect(anchor);
    return originalRect.call(this);
  });
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!.get!;
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function () {
    return this.matches(".composer-project-menu") ? Math.min(260, window.innerWidth - 16) : originalWidth.call(this);
  });
  const originalHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!;
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function () {
    return this.matches(".composer-project-menu") ? 220 : originalHeight.call(this);
  });
  return anchor;
};
const selection = (workspaceRoot: string): DraftModelSelection => ({
  provider: "custom", current_model: "fixture", model: "fixture", available_models: ["fixture"], models_source: "configured",
  available_permission_modes: ["confirm", "auto", "bypass"], feature_flags: {}, composer_commands: [],
  config_version: "fixture", config_cwd: workspaceRoot,
});
const expectActiveProject = (option: HTMLElement) => {
  const input = screen.getByRole("combobox", { name: "搜索项目" });
  const list = screen.getByRole("listbox");
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute("aria-controls")).toBe(list.id);
  expect(input.getAttribute("aria-activedescendant")).toBe(option.id);
  expect(option.getAttribute("aria-selected")).toBe("true");
  expect(within(list).getAllByRole("option", { selected: true })).toHaveLength(1);
};
beforeEach(async () => {
  await waitComposerDraftRecovery();
  window.__MINICODE_RUNTIME__ = originalRuntime;
  vi.mocked(isDesktop).mockReturnValue(true);
  vi.mocked(fetchDraftModelSelection).mockImplementation(async workspaceRoot => selection(workspaceRoot));
  useAppStore.setState({
    ...emptyComposerDraft(), createConversation: originalCreate, startConversationDraft: originalStartDraft,
    appMode: "code", workspaceGit: null, conversations: [], conversationId: "scope-owner", activeConversationDraftId: null,
    conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {}, conversationWorkbenchStates: {},
    conversationAgentStates: {}, conversationMessages: {}, conversationStreaming: {}, sideChats: {}, messages: [],
    pendingConversationSwitchId: null, pendingConversationCreateId: null, editorTabs: [], activeTabPath: null, activeEditorPath: null,
    workingDirectory: "C:/first", draft: "Preserve this task", recentWorkspaces: [{ path: "C:/first" }, { path: "C:/selected" }],
  });
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.clearAllMocks();restoreGeometry.splice(0).reverse().forEach(restore => restore());window.__MINICODE_RUNTIME__=originalRuntime;useAppStore.setState({createConversation:originalCreate,startConversationDraft:originalStartDraft});});

it("uses the named project's current source after its original identity folder was removed",()=>{
  useAppStore.setState({workingDirectory:"C:/first",recentWorkspaces:[{path:"C:/first",name:"Named research",sourceFolders:["C:/replacement"],named:true}]});
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button",{name:"选择项目"}));
  fireEvent.change(screen.getByRole("combobox",{name:"搜索项目"}),{target:{value:"Named research"}});
  fireEvent.click(screen.getByRole("option",{name:"Named research"}));
  expect(activateWorkspaceFolder).toHaveBeenCalledExactlyOnceWith("C:/replacement","cowork");
  expect(useAppStore.getState()).toMatchObject({conversationId:"scope-owner",workingDirectory:"C:/first",draft:"Preserve this task"});
});

it("opens a zero-source project's managed root and keeps its actual source list empty",()=>{
  useAppStore.setState({recentWorkspaces:[{path:"C:/stable-id",name:"Managed research",sourceFolders:[],managedWorkspaceRoot:"C:/app-data/projects/id/workspace",named:true}]});
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button",{name:"选择项目"}));
  fireEvent.click(screen.getByRole("option",{name:"Managed research"}));
  expect(activateWorkspaceFolder).toHaveBeenCalledExactlyOnceWith("C:/app-data/projects/id/workspace","cowork");
  expect(useAppStore.getState().recentWorkspaces[0].sourceFolders).toEqual([]);
});

it("retains a selected secondary source instead of switching an already selected project to its first source",()=>{
  useAppStore.setState({workingDirectory:"C:/second",recentWorkspaces:[{path:"C:/first",name:"Multi-source",sourceFolders:["C:/first","C:/second"],named:true}]});
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button",{name:"选择项目"}));
  const selected=screen.getByRole("option",{name:"Multi-source"});
  expect(selected.querySelector(".composer-project-selected")).not.toBeNull();
  fireEvent.click(selected);
  expect(activateWorkspaceFolder).not.toHaveBeenCalled();
});
it("selects a registered project through workspace activation without editing the composer",()=>{
  useAppStore.setState({workingDirectory:"C:/first",draft:"Preserve this task",recentWorkspaces:[{path:"C:/first"},{path:"C:/selected"}]});
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button",{name:"选择项目"}));
  fireEvent.change(screen.getByRole("combobox",{name:"搜索项目"}),{target:{value:"selected"}});
  fireEvent.click(screen.getByRole("option",{name:"selected"}));
  expect(activateWorkspaceFolder).toHaveBeenCalledWith("C:/selected","cowork");
  expect(useAppStore.getState().draft).toBe("Preserve this task");
});

it("keeps a projectless task's execution directory out of project selection",()=>{
  useAppStore.setState({workingDirectory:"C:/tasks/build-a",conversations:[{
    id:"scope-owner",title:"Task",updatedAt:"2026-10-13",workspaceRoot:"",worktreePath:"",executionCwd:"C:/tasks/build-a",
  }]});
  render(<ProjectScopePicker />);
  expect(screen.getByRole("button",{name:"选择项目"}).textContent).toBe("选择项目");
  expect(screen.queryByText("build-a")).toBeNull();
  expect(screen.queryByText("本地")).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"选择项目"}));
  expect(screen.getByRole("option",{name:"不在项目中工作"}).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("option",{name:"first"}).querySelector(".composer-project-selected")).toBeNull();
  expect(useAppStore.getState().workingDirectory).toBe("C:/tasks/build-a");
  expect(useAppStore.getState().draft).toBe("Preserve this task");
});

it("opens from the home project title and shows the selected project check",()=>{
  render(<ProjectScopePicker />);
  act(()=>window.dispatchEvent(new CustomEvent("composer:open-project-picker")));
  const current = screen.getByRole("option",{name:"first"});
  expectActiveProject(current);
  expect(current.querySelector(".composer-project-selected")).not.toBeNull();
  const search = screen.getByRole("combobox", { name: "搜索项目" });
  fireEvent.keyDown(search, { key: "ArrowDown" });
  expectActiveProject(screen.getByRole("option", { name: "selected" }));
  expect(current.querySelector(".composer-project-selected")).not.toBeNull();
  fireEvent.keyDown(search, { key: "ArrowUp" });
  expectActiveProject(current);
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button",{name:"选择项目"}));
});

it("ranks project labels, searches roots only for path queries and keeps keyboard focus during pointer moves", () => {
  useAppStore.setState({ recentWorkspaces: [
    { path: "/MiniCode/Notes", name: "Notes", sourceFolders: ["/MiniCode/Notes", "/archive/secondary"] },
    { path: "/MiniCode/Project", name: "The MiniCode project" },
    { path: "/MiniCode/current", name: "MiniCode" },
    { path: "/MiniCode/research", name: "Cafe\u0301" },
  ] });
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
  const search = screen.getByRole("combobox", { name: "搜索项目" });
  expect(search.parentElement?.querySelector('svg[data-source-icon="magnifying-glass-md-light-16"]')).toBeTruthy();
  fireEvent.change(search, { target: { value: "  mini " } });
  expect(screen.queryByRole("option", { name: "Notes" })).toBeNull();
  expectActiveProject(screen.getByRole("option", { name: "MiniCode" }));
  const other = screen.getByRole("option", { name: "The MiniCode project" });
  fireEvent.pointerMove(other);
  expectActiveProject(other);
  fireEvent.change(search, { target: { value: "/archive/secondary" } });
  expectActiveProject(screen.getByRole("option", { name: "Notes" }));
  fireEvent.change(search, { target: { value: "Café" } });
  expectActiveProject(screen.getByRole("option", { name: "Cafe\u0301" }));
});

it("does not execute project actions for unmatched Enter unless the user navigates explicitly", () => {
  const create = vi.fn(async () => true);
  useAppStore.setState({ startConversationDraft: create, projectEditTarget: null });
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
  const search = screen.getByRole("combobox", { name: "搜索项目" });
  fireEvent.change(search, { target: { value: "missing-project" } });
  expect(screen.getByText("未找到项目")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(useAppStore.getState().projectEditTarget).toBeNull();
  expectActiveProject(screen.getByRole("option", { name: "新建项目" }));
  for (const key of ["j", "k", "n", "p"]) {
    fireEvent.keyDown(search, { key, ctrlKey: true });
    expectActiveProject(screen.getByRole("option", { name: ["j", "n"].includes(key) ? "不在项目中工作" : "新建项目" }));
  }
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(create).toHaveBeenCalledWith({ bindWorkspace: false, appMode: "cowork" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("opens named project creation and starts a projectless conversation without editing the original draft",()=>{
  const create = vi.fn(async()=>true);
  useAppStore.setState({startConversationDraft:create});
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button",{name:"选择项目"}));
  const createBtn = screen.getByRole("option",{name:"新建项目"});
  expect(createBtn.querySelector('svg[data-source-icon="plus-md-light-16"]')).toBeTruthy();
  fireEvent.click(createBtn);
  expect(useAppStore.getState().projectEditTarget).toBe("create");
  expect(openWorkspaceFolder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:"选择项目"}));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("option",{name:"不在项目中工作"}));
  expect(create).toHaveBeenCalledWith({bindWorkspace:false,appMode:"cowork"});
  expect(useAppStore.getState().draft).toBe("Preserve this task");
});

it("shows only branch metadata for the selected workspace and opens its Git workspace",()=>{
  useAppStore.setState({appMode:"code",workspaceGit:{branch:"feature/scope",currentPath:"c:/FIRST",isWorktree:false}});
  useCodeSidebarStore.setState({activeView:"files"});
  render(<ProjectScopePicker />);
  expect(screen.getByText("本地")).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"查看分支 feature/scope"}));
  // W10FW2-07: routes to Code Source Control sidebar rather than removed BottomDock "git" tab.
  expect(useCodeSidebarStore.getState().activeView).toBe("git");
  expect(useAppStore.getState().activeBottomTab).not.toBe("git");
  act(()=>useAppStore.setState({workspaceGit:{branch:"foreign",currentPath:"C:/other",isWorktree:false}}));
  expect(screen.queryByRole("button",{name:/查看分支/})).toBeNull();
});

it("omits a local desktop claim in a browser and reads matching persisted thread Git metadata",()=>{
  vi.mocked(isDesktop).mockReturnValue(false);
  useAppStore.setState({conversations:[{id:"scope-owner",title:"scope",updatedAt:"2026-10-12",workspaceRoot:"C:/first",gitBranch:"recorded-branch"}]});
  render(<ProjectScopePicker />);
  expect(screen.queryByText("本地")).toBeNull();
  expect(screen.getByRole("button",{name:"查看分支 recorded-branch"})).toBeTruthy();
  act(()=>useAppStore.setState({workingDirectory:""}));
  expect(screen.queryByRole("button",{name:/查看分支/})).toBeNull();
  vi.mocked(isDesktop).mockReturnValue(true);
});

it("describes the selected project and anchors its menu to the capsule after the local cowork location", () => {
  useAppStore.setState({ appMode: "cowork", conversationId: null, recentWorkspaces: [{ path: "C:/first", name: "较长的中文项目名称" }] });
  const { container } = render(<ProjectScopePicker />);
  const trigger = screen.getByRole("button", { name: "选择项目" });
  expect(document.getElementById(trigger.getAttribute("aria-describedby")!)?.textContent).toBe("较长的中文项目名称");
  expect(trigger.querySelector('[data-clear-selector-icon]')?.getAttribute("width")).toBe("16");
  expect(trigger.getAttribute("data-composer-navigation-target")).toBe("workspace-project");
  const location = container.querySelector(".composer-scope-location")!;
  const wrapper = trigger.parentElement!;
  expect(location.parentElement?.firstElementChild).toBe(location);
  expect(location.nextElementSibling).toBe(wrapper);
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog").parentElement).toBe(document.body);
  expect(screen.getByRole("dialog").id).toBe(trigger.getAttribute("aria-controls"));
  const search = screen.getByRole("combobox", { name: "搜索项目" });
  fireEvent.keyDown(search, { key: "ArrowUp" });
  const selected = within(screen.getByRole("dialog")).getByRole("option", { name: "较长的中文项目名称" });
  expectActiveProject(selected);
  expect(selected.querySelector(".composer-project-selected")).not.toBeNull();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
});

it("clears through a separate named control without opening the picker or replacing the current draft", () => {
  const startDraft = vi.fn(() => "projectless-draft");
  useAppStore.setState({ startConversationDraft: startDraft, appMode: "cowork", conversationId: null });
  const projects = useAppStore.getState().recentWorkspaces;
  const { container } = render(<ProjectScopePicker />);
  const trigger = screen.getByRole("button", { name: "选择项目" });
  const clear = screen.getByRole("button", { name: "不在项目中工作" });
  const wrapper = container.querySelector(".composer-project-trigger-wrapper")!;
  expect(trigger.contains(clear)).toBe(false);
  expect(clear.tabIndex).toBe(-1);
  expect(clear.getAttribute("data-clear-selector-button")).toBe("");
  fireEvent.pointerEnter(wrapper, { pointerType: "mouse" });
  fireEvent.pointerDown(clear, { pointerType: "mouse" });
  expect(wrapper.hasAttribute("data-clear-selector-available")).toBe(true);
  fireEvent.click(clear);
  expect(startDraft).toHaveBeenCalledExactlyOnceWith({ bindWorkspace: false, appMode: "cowork" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(useAppStore.getState().draft).toBe("Preserve this task");
  expect(useAppStore.getState().recentWorkspaces).toEqual(projects);
});

it("suppresses clear after a trigger pointer-down and while the menu is open, restoring it after pointer leave", () => {
  const startDraft = vi.fn(() => "projectless-draft");
  useAppStore.setState({ startConversationDraft: startDraft });
  const { container } = render(<ProjectScopePicker />);
  const wrapper = container.querySelector(".composer-project-trigger-wrapper")!;
  const trigger = screen.getByRole("button", { name: "选择项目" });
  const clear = screen.getByRole("button", { name: "不在项目中工作" }) as HTMLButtonElement;
  expect(clear.disabled).toBe(false);
  fireEvent.pointerDown(trigger, { pointerType: "mouse" });
  expect(clear.disabled).toBe(true);
  expect(wrapper.hasAttribute("data-clear-selector-available")).toBe(false);
  fireEvent.click(clear);
  expect(startDraft).not.toHaveBeenCalled();
  fireEvent.pointerLeave(wrapper, { pointerType: "mouse" });
  expect(clear.disabled).toBe(false);
  fireEvent.click(trigger);
  expect(clear.disabled).toBe(true);
  fireEvent.pointerEnter(wrapper, { pointerType: "mouse" });
  expect(clear.disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole("combobox", { name: "搜索项目" }), { key: "Escape" });
  expect(clear.disabled).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it("shows the native clear label tooltip only while the independent clear action is available", async () => {
  render(<ProjectScopePicker />);
  const clear = screen.getByRole("button", { name: "不在项目中工作" });
  fireEvent.pointerEnter(clear.parentElement!, { pointerType: "mouse", buttons: 0 });
  await waitFor(() => expect(document.querySelector(".mc-tip-bubble")?.textContent).toBe("不在项目中工作"));
  fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
  expect(document.querySelector(".mc-tip-bubble")).toBeNull();
  fireEvent.pointerEnter(clear.parentElement!, { pointerType: "mouse", buttons: 0 });
  expect(document.querySelector(".mc-tip-bubble")).toBeNull();
});

it("opens the source local location menu before the project when a new cowork task is projectless", () => {
  useAppStore.setState({ appMode: "cowork", conversationId: null, workingDirectory: "" });
  const { container } = render(<ProjectScopePicker />);
  const location = container.querySelector(".composer-scope-location") as HTMLElement;
  expect(location.textContent).toBe("此计算机");
  expect(location.tagName).toBe("BUTTON");
  expect(location.getAttribute("aria-label")).toBe("位置");
  expect(location.getAttribute("aria-haspopup")).toBe("menu");
  expect(location.getAttribute("aria-expanded")).toBe("false");
  expect(location.nextElementSibling?.contains(screen.getByRole("button", { name: "选择项目" }))).toBe(true);
  expect(screen.queryByRole("button", { name: "不在项目中工作" })).toBeNull();
  fireEvent.pointerDown(location, { button: 0, ctrlKey: false });
  expect(screen.getByRole("menu").closest(".work-location-popper")?.parentElement).toBe(document.body);
  expect(screen.getByRole("textbox", { name: "搜索位置" }).getAttribute("placeholder")).toBe("工作位置");
  expect(screen.getByRole("menuitem", { name: "此计算机" })).toBeTruthy();
  expect(location.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(within(screen.getByRole("dialog")).getByRole("option", { name: "不在项目中工作" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.pointerDown(location, { button: 0, ctrlKey: false });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("menu")).toBeTruthy();
});

it("opens the source local location menu from the environment picker shortcut", () => {
  useAppStore.setState({ appMode: "cowork", conversationId: null, workingDirectory: "" });
  const { container } = render(<ProjectScopePicker />);
  const location = container.querySelector(".composer-scope-location") as HTMLElement;
  expect(screen.queryByRole("menu")).toBeNull();
  act(() => window.dispatchEvent(new CustomEvent("composer:open-environment-picker")));
  expect(screen.getByRole("menu").closest(".work-location-popper")?.parentElement).toBe(document.body);
  expect(screen.getByRole("menuitem", { name: "此计算机" })).toBeTruthy();
  expect(location.getAttribute("aria-expanded")).toBe("true");
});

it("opens the execution target menu from the environment picker shortcut when a workspace is bound", () => {
  useAppStore.setState({ appMode: "code", workingDirectory: "C:/first" });
  render(<ProjectScopePicker />);
  act(() => window.dispatchEvent(new CustomEvent("composer:open-environment-picker")));
  expect(screen.getByRole("dialog", { name: "选择执行目标" })).toBeTruthy();
});

it.each([
  { locale: "zh-CN" as const, label: "位置", search: "搜索位置", local: "此计算机", match: "  此  " },
  { locale: "en-US" as const, label: "Location", search: "Search locations", local: "This computer", match: "  THIS  " },
])("preserves source location search and first/last item keyboard focus in $locale", ({ locale, label, search, local, match }) => {
  useAppStore.setState({ appMode: "cowork", conversationId: null, workingDirectory: "" });
  render(<LanguageProvider locale={locale}><ProjectScopePicker /></LanguageProvider>);
  const location = screen.getByRole("button", { name: label });
  fireEvent.pointerDown(location, { button: 0, ctrlKey: false });
  const input = screen.getByRole("textbox", { name: search }) as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: match } });
  const row = screen.getByRole("menuitem", { name: local });
  expect(row.closest(".work-location-section")?.getAttribute("data-search-space")).toBe("fixed");
  fireEvent.pointerMove(row, { pointerType: "mouse" });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "a", metaKey: true });
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, match.length]);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(document.activeElement).toBe(row);
  fireEvent.keyDown(row, { key: "ArrowUp" });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(fireEvent.keyDown(row, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(row);
  expect(fireEvent.keyDown(row, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(row, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(location);
  fireEvent.keyDown(location, { key: "ArrowDown" });
  const reopened = screen.getByRole("textbox", { name: search });
  expect((reopened as HTMLInputElement).value).toBe("");
  fireEvent.change(reopened, { target: { value: "does-not-match" } });
  expect(screen.queryByRole("menuitem")).toBeNull();
  fireEvent.keyDown(reopened, { key: "ArrowDown" });
  expect(document.activeElement).toBe(reopened);
  fireEvent.keyDown(reopened, { key: "Escape" });
  fireEvent.pointerDown(location, { button: 0, ctrlKey: false });
  fireEvent.keyDown(screen.getByRole("textbox", { name: search }), { key: "ArrowDown" });
  fireEvent.keyDown(screen.getByRole("menuitem", { name: local }), { key: "Enter" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(location);
});

it("dismisses source nonmodal location focus through its guards and releases them on close", () => {
  useAppStore.setState({ appMode: "cowork", conversationId: null, workingDirectory: "" });
  const { unmount } = render(<ProjectScopePicker />);
  const location = screen.getByRole("button", { name: "位置" });
  expect(document.querySelectorAll("[data-radix-focus-guard]")).toHaveLength(0);
  fireEvent.pointerDown(location, { button: 0, ctrlKey: true });
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.keyDown(location, { key: "Enter" });
  const guards = document.querySelectorAll<HTMLSpanElement>("[data-radix-focus-guard]");
  expect(guards).toHaveLength(2);
  expect(guards[1].tabIndex).toBe(0);
  act(() => { guards[1].focus(); });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.querySelectorAll("[data-radix-focus-guard]")).toHaveLength(0);
  expect(document.activeElement).toBe(document.body);
  fireEvent.keyDown(location, { key: " " });
  act(() => { location.focus(); });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(location);
  fireEvent.keyDown(location, { key: "ArrowDown" });
  expect(screen.getByRole("menu")).toBeTruthy();
  unmount();
  expect(document.querySelectorAll("[data-radix-focus-guard]")).toHaveLength(0);
});

it("keeps the same projectless draft owner through location open, search, cancel and local selection", () => {
  useAppStore.setState({ appMode: "cowork", conversationId: null, workingDirectory: "" });
  const draftId = originalStartDraft({ bindWorkspace: false, appMode: "cowork" });
  const startDraft = vi.fn(() => "unexpected-location-owner"), create = vi.fn(async () => true);
  useAppStore.setState({ draft: "Keep this location task", startConversationDraft: startDraft, createConversation: create });
  const before = useAppStore.getState();
  const { container } = render(<ProjectScopePicker />);
  const location = screen.getByRole("button", { name: "位置" });
  fireEvent.pointerDown(location, { button: 0, ctrlKey: false });
  fireEvent.change(screen.getByRole("textbox", { name: "搜索位置" }), { target: { value: "计算机" } });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "搜索位置" }), { key: "Escape" });
  fireEvent.pointerDown(location, { button: 0, ctrlKey: false });
  fireEvent.pointerDown(container, { pointerType: "mouse" });
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.pointerDown(location, { button: 0, ctrlKey: false });
  fireEvent.click(screen.getByRole("menuitem", { name: "此计算机" }));
  const after = useAppStore.getState();
  expect(after.activeConversationDraftId).toBe(draftId);
  expect(after).toMatchObject({ conversationId: null, workingDirectory: "", appMode: "cowork", draft: "Keep this location task" });
  expect(after.conversationDrafts).toEqual(before.conversationDrafts);
  expect(after.homeConversationDraftIds).toEqual(before.homeConversationDraftIds);
  expect(after.recentWorkspaces).toEqual(before.recentWorkspaces);
  expect(startDraft).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(activateWorkspaceFolder).not.toHaveBeenCalled();
  expect(openWorkspaceFolder).not.toHaveBeenCalled();
});

it.each(["code", "cowork"] as const)("keeps the existing %s thread location branch separate from a new local cowork chat", appMode => {
  useAppStore.setState({ appMode, conversationId: "scope-owner" });
  const { container } = render(<ProjectScopePicker />);
  const location = container.querySelector(".composer-scope-location")!;
  expect(location.textContent).toBe("本地");
  expect(location.previousElementSibling?.contains(screen.getByRole("button", { name: "选择项目" }))).toBe(true);
  expect(screen.queryByText("此计算机")).toBeNull();
});

it("retains a matching worktree branch and ignores a foreign worktree when choosing the local home label", () => {
  useAppStore.setState({ appMode: "cowork", conversationId: null, workspaceGit: { currentPath: "c:/FIRST", isWorktree: true } });
  const { container } = render(<ProjectScopePicker />);
  expect(container.querySelector(".composer-scope-location")?.textContent).toBe("工作树");
  expect(screen.queryByText("此计算机")).toBeNull();
  act(() => useAppStore.setState({ workspaceGit: { currentPath: "C:/foreign", isWorktree: true } }));
  expect(container.querySelector(".composer-scope-location")?.textContent).toBe("此计算机");
});

it("uses persisted matching worktree metadata without rewriting it as a new cowork local target", () => {
  useAppStore.setState({ appMode: "cowork", workingDirectory: "C:/worktree", workspaceGit: null, conversations: [{
    id: "scope-owner", title: "Worktree", updatedAt: "2026-11-26", workspaceRoot: "C:/first", worktreePath: "c:/WORKTREE",
    projectId: "C:/first", gitBranch: "feature/worktree",
  }] });
  const { container } = render(<ProjectScopePicker />);
  expect(container.querySelector(".composer-scope-location")?.textContent).toBe("工作树");
  expect(screen.queryByText("此计算机")).toBeNull();
  expect(screen.getByRole("button", { name: "查看分支 feature/worktree" })).toBeTruthy();
});

it.each(["code", "cowork"] as const)("does not label a remote %s host as local execution", appMode => {
  window.__MINICODE_RUNTIME__ = { ...originalRuntime, remoteHost: {
    id: "u7-remote", displayName: "Remote lab", kind: "ssh", platform: "linux", home: "/home/lab", generation: "1",
  } };
  useAppStore.setState({ appMode, conversationId: null, workingDirectory: "/home/lab/project", recentWorkspaces: [{ path: "/home/lab/project" }] });
  const { container } = render(<ProjectScopePicker />);
  expect(container.querySelector(".composer-scope-location")).toBeNull();
  expect(screen.getByRole("button", { name: "选择项目" }).textContent).toBe("project");
  expect(screen.queryByRole("button", { name: "此计算机" })).toBeNull();
});

it("does not claim a local cowork execution location in a browser", () => {
  vi.mocked(isDesktop).mockReturnValue(false);
  useAppStore.setState({ appMode: "cowork", conversationId: null, workingDirectory: "" });
  const { container } = render(<ProjectScopePicker />);
  expect(container.querySelector(".composer-scope-location")).toBeNull();
});

it("keeps IME Escape and navigation inside project search instead of dismissing or choosing a project", () => {
  render(<ProjectScopePicker />);
  fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
  const search = screen.getByRole("combobox", { name: "搜索项目" });
  fireEvent.keyDown(search, { key: "Escape", isComposing: true });
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.keyDown(search, { key: "ArrowDown", keyCode: 229 });
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: "Enter", keyCode: 229 });
  expectActiveProject(screen.getByRole("option", { name: "first" }));
  fireEvent.keyDown(search, { key: "ArrowDown" });
  expectActiveProject(screen.getByRole("option", { name: "selected" }));
});

it("retains the real project and projectless draft owners through clear, project return and clear again", async () => {
  useAppStore.setState({ appMode: "cowork", conversationId: null });
  const projectId = useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: "C:/first", appMode: "cowork" });
  await waitFor(() => expect(useAppStore.getState().conversationDrafts[projectId].selectionLoading).toBe(false));
  expect(useAppStore.getState().draft).toBe("Preserve this task");
  const projects = useAppStore.getState().recentWorkspaces;
  const { container } = render(<ProjectScopePicker />);
  fireEvent.pointerEnter(container.querySelector(".composer-project-trigger-wrapper")!, { pointerType: "mouse" });
  fireEvent.click(screen.getByRole("button", { name: "不在项目中工作" }));
  const projectlessId = useAppStore.getState().activeConversationDraftId!;
  expect(projectlessId).not.toBe(projectId);
  expect(useAppStore.getState()).toMatchObject({ conversationId: null, workingDirectory: "", appMode: "cowork" });
  expect(useAppStore.getState().workspaceComposerDrafts[projectId].draft).toBe("Preserve this task");
  expect(useAppStore.getState().recentWorkspaces).toEqual(projects);
  await waitFor(() => expect(useAppStore.getState().conversationDrafts[projectlessId].selectionLoading).toBe(false));
  act(() => useAppStore.getState().setDraft("Independent projectless draft"));
  fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("option", { name: "first" }));
  expect(useAppStore.getState().activeConversationDraftId).toBe(projectId);
  expect(useAppStore.getState().draft).toBe("Preserve this task");
  expect(useAppStore.getState().workspaceComposerDrafts[projectlessId].draft).toBe("Independent projectless draft");
  expect(activateWorkspaceFolder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "不在项目中工作" }));
  expect(useAppStore.getState().activeConversationDraftId).toBe(projectlessId);
  expect(useAppStore.getState().draft).toBe("Independent projectless draft");
  expect(useAppStore.getState().workingDirectory).toBe("");
  expect(container.querySelector(".composer-project-scope")?.firstElementChild?.textContent).toBe("此计算机");
});

it.each([300, 280, 240])("portals the project menu past a clipping pane and keeps it in a %ipx viewport", viewportWidth => {
  installProjectGeometry(viewportWidth, 680);
  const { container } = render(<div style={{ width: "280px", overflow: "hidden" }}><ProjectScopePicker /></div>);
  const trigger = screen.getByRole("button", { name: "选择项目" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog");
  expect(container.contains(dialog)).toBe(false);
  expect(dialog.parentElement).toBe(document.body);
  expect(dialog.style.position).toBe("fixed");
  expect(dialog.style.bottom).toBe("auto");
  expect(dialog.style.right).toBe("auto");
  expect(dialog.style.maxWidth).toBe(`${viewportWidth - 16}px`);
  expect(dialog.style.minWidth).toBe(`${Math.min(260, viewportWidth - 16)}px`);
  const left = Number.parseFloat(dialog.style.left);
  expect(left).toBeGreaterThanOrEqual(6);
  expect(left + Math.min(260, viewportWidth - 16)).toBeLessThanOrEqual(viewportWidth - 6);
  expect(dialog.style.top).toBe("375px");
  expect(dialog.getAttribute("data-side")).toBe("top");
  expect(dialog.style.getPropertyValue("--mc-menu-origin")).toBe("bottom left");
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "搜索项目" }));
  expect(useAppStore.getState().draft).toBe("Preserve this task");
});

it("keeps search, the active keyboard option and outside dismissal inside the portaled surface", () => {
  installProjectGeometry();
  render(<div style={{ overflow: "hidden" }}><ProjectScopePicker /><button type="button">Other control</button></div>);
  const trigger = screen.getByRole("button", { name: "选择项目" });
  fireEvent.click(trigger);
  const search = screen.getByRole("combobox", { name: "搜索项目" });
  fireEvent.mouseDown(search);
  fireEvent.change(search, { target: { value: "selected" } });
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Home" });
  const result = within(screen.getByRole("dialog")).getByRole("option", { name: "selected" });
  expectActiveProject(result);
  fireEvent.mouseDown(result);
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.keyDown(search, { key: "End" });
  expectActiveProject(within(screen.getByRole("dialog")).getByRole("option", { name: "不在项目中工作" }));
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expectActiveProject(result);
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  const other = screen.getByRole("button", { name: "Other control" });
  act(() => other.focus()); fireEvent.mouseDown(other);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(other);
  expect(activateWorkspaceFolder).not.toHaveBeenCalled();
});

it("follows its actual capsule on ancestor scrolling, resize and observed pane layout changes", () => {
  const anchor = installProjectGeometry();
  const focusVisibility: string[] = [];
  const originalFocus = HTMLInputElement.prototype.focus;
  const focus = vi.spyOn(HTMLInputElement.prototype, "focus").mockImplementation(function (this: HTMLInputElement, options) {
    // jsdom cannot enforce hidden-element focusability; verify the timing here,
    // and let the Chromium audit verify actual keyboard focus and Escape.
    focusVisibility.push(this.closest<HTMLElement>(".composer-project-menu")?.style.visibility ?? "missing");
    originalFocus.call(this, options);
  });
  const observed: Element[] = [];
  const disconnect = vi.fn();
  let notify = () => {};
  const previousObserver = globalThis.ResizeObserver;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { notify = () => callback([], this as unknown as ResizeObserver); }
    observe(element: Element) { observed.push(element); }
    disconnect() { disconnect(); }
  });
  restoreGeometry.push(() => { globalThis.ResizeObserver = previousObserver; });
  const view = render(<div data-testid="scroll-host"><ProjectScopePicker /></div>);
  const trigger = screen.getByRole("button", { name: "选择项目" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog");
  const search = screen.getByRole("combobox", { name: "搜索项目" });
  expect(document.activeElement).toBe(search);
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  expect(focusVisibility).toEqual([""]);
  fireEvent.change(search, { target: { value: "first" } });
  fireEvent.keyDown(search, { key: "Home" });
  const result = within(dialog).getByRole("option", { name: "first" });
  expectActiveProject(result);
  expect(observed).toContain(trigger);
  expect(observed).toContain(dialog);
  expect(observed).toContain(trigger.closest(".composer-project-scope"));
  expect(dialog.style.left).toBe("128px");
  anchor.left = 80; anchor.top = 520;
  fireEvent.scroll(screen.getByTestId("scroll-host"));
  expect(dialog.style.left).toBe("80px");
  expect(dialog.style.top).toBe("295px");
  setViewportProperty("innerWidth", 280);
  fireEvent.resize(window);
  expect(dialog.style.left).toBe("14px");
  expect(dialog.style.maxWidth).toBe("264px");
  anchor.left = 10; anchor.top = 80;
  act(() => notify());
  expect(dialog.style.left).toBe("10px");
  expect(dialog.style.top).toBe("113px");
  expect(dialog.getAttribute("data-side")).toBe("bottom");
  expect(dialog.style.getPropertyValue("--mc-menu-origin")).toBe("top left");
  expect((search as HTMLInputElement).value).toBe("first");
  expectActiveProject(result);
  expect(focus).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it("uses the visual viewport boundary and native explicit overlay side without moving the draft owner", () => {
  const anchor = installProjectGeometry(960, 720);
  anchor.left = 320; anchor.top = 160;
  const viewport = Object.assign(new EventTarget(), { offsetLeft: 24, offsetTop: 40, width: 280, height: 480 });
  setViewportProperty("visualViewport", viewport);
  render(<div data-dropdown-overlay-side="bottom"><ProjectScopePicker /></div>);
  fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.style.left).toBe("38px");
  expect(dialog.style.top).toBe("193px");
  expect(dialog.style.maxWidth).toBe("264px");
  expect(dialog.getAttribute("data-side")).toBe("bottom");
  viewport.offsetLeft = 10; viewport.width = 240;
  act(() => viewport.dispatchEvent(new Event("resize")));
  expect(dialog.style.left).toBe("20px");
  expect(dialog.style.minWidth).toBe("224px");
  expect(dialog.style.maxWidth).toBe("224px");
  expect(useAppStore.getState()).toMatchObject({ conversationId: "scope-owner", draft: "Preserve this task" });
});

it("closes the body portal when its retained owner hides and ignores hidden open commands", () => {
  const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={visible}><ProjectScopePicker /><button type="button">Next panel</button></PanelVisibilityContext.Provider>;
  const view = render(panel(true));
  const trigger = screen.getByRole("button", { name: "选择项目" });
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog")).toBeTruthy();
  const nextPanel = screen.getByRole("button", { name: "Next panel" });
  act(() => nextPanel.focus());
  view.rerender(panel(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(nextPanel);
  act(() => window.dispatchEvent(new CustomEvent("composer:open-project-picker")));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(panel(true));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => window.dispatchEvent(new CustomEvent("composer:open-project-picker")));
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "搜索项目" }));
  expect(useAppStore.getState().draft).toBe("Preserve this task");
});

it("FE-HOME-PROJECT-TITLE-TRIGGER & FE-HOME-PROJECT-TITLE-LABEL: uses the home project title as an independent center-aligned picker and displays registered project names even for managed workspace paths", async () => {
  const alphaRoot = "/data/projects/alpha-uuid/workspace";
  const betaRoot = "/data/projects/beta-uuid/workspace";
  const alphaProject = { path: "/projects/alpha-id", name: "Audit Alpha Named Project", sourceFolders: [] as string[], managedWorkspaceRoot: alphaRoot, named: true };
  const betaProject = { path: "/projects/beta-id", name: "Audit Beta Named Project", sourceFolders: [] as string[], managedWorkspaceRoot: betaRoot, named: true };

  const previousMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({ matches: false, media: "", onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
  });
  restoreGeometry.push(() => {
    if (previousMatchMedia) Object.defineProperty(window, "matchMedia", previousMatchMedia);
    else delete (window as unknown as Record<string, unknown>).matchMedia;
  });

  const composerAnchor = { left: 128, top: 600, width: 104, height: 28 };
  const heroAnchor = { left: 650, top: 200, width: 120, height: 34 };
  setViewportProperty("innerWidth", 1200);
  setViewportProperty("innerHeight", 800);
  setViewportProperty("visualViewport", undefined);
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    if (this.matches(".composer-project-trigger")) return projectRect(composerAnchor);
    if (this.matches(".workbench-empty-project")) return projectRect(heroAnchor);
    return originalRect.call(this);
  });
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!.get!;
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function () {
    return this.matches(".composer-project-menu") ? Math.min(260, window.innerWidth - 16) : originalWidth.call(this);
  });
  const originalHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!;
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function () {
    return this.matches(".composer-project-menu") ? 220 : originalHeight.call(this);
  });

  useAppStore.setState({
    appMode: "cowork",
    conversationId: null,
    activeConversationDraftId: null,
    messages: [],
    conversations: [],
    recentWorkspaces: [alphaProject, betaProject],
  });
  act(() => {
    useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: alphaRoot, appMode: "cowork" });
  });
  act(() => {
    useAppStore.setState({ draft: "Alpha unsent draft" });
  });

  const renderHome = (visible = true) => (
    <PanelVisibilityContext.Provider value={visible}>
      <MessageList />
      <div className="composer-container">
        <textarea data-composer-input="" aria-label="Composer input" />
        <ProjectScopePicker />
      </div>
      <button type="button">Outside target</button>
    </PanelVisibilityContext.Provider>
  );

  const view = render(renderHome(true));
  const titleBtn = () => within(screen.getByRole("heading", { level: 1 })).getByRole("button");
  const composerTrigger = () => screen.getByRole("button", { name: "选择项目" });

  // Shows registered project name instead of "workspace" for managed path.
  expect(titleBtn().textContent).toBe("Audit Alpha Named Project");
  expect(titleBtn().className).toContain("workbench-empty-project");
  expect(titleBtn().getAttribute("aria-expanded")).toBe("false");
  expect(titleBtn().getAttribute("aria-haspopup")).toBe("dialog");
  expect(titleBtn().getAttribute("aria-controls")).toBeNull();
  expect(document.getElementById(composerTrigger().getAttribute("aria-describedby")!)?.textContent).toBe("Audit Alpha Named Project");

  // First click opens hero-anchored center-aligned menu; capsule trigger stays closed.
  fireEvent.click(titleBtn());
  let dialog = screen.getByRole("dialog", { name: "选择项目" });
  expect(titleBtn().getAttribute("aria-expanded")).toBe("true");
  expect(titleBtn().getAttribute("aria-controls")).toBe(dialog.id);
  expect(composerTrigger().getAttribute("aria-expanded")).toBe("false");
  expect(composerTrigger().getAttribute("aria-controls")).toBeNull();
  expect(dialog.getAttribute("data-side")).toBe("bottom");
  expect(dialog.style.left).toBe("580px"); // 650 + (120 - 260) / 2
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "搜索项目" }));

  // Narrow viewport resize clamps hero menu within viewport collisions and stays anchored.
  setViewportProperty("innerWidth", 300);
  heroAnchor.left = 200;
  act(() => window.dispatchEvent(new Event("resize")));
  expect(dialog.style.left).toBe("34px"); // 300 - 260 - 6

  setViewportProperty("innerWidth", 1200);
  heroAnchor.left = 650;
  act(() => window.dispatchEvent(new Event("resize")));
  expect(dialog.style.left).toBe("580px");

  // Second click on same title button closes the menu.
  fireEvent.click(titleBtn());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(titleBtn().getAttribute("aria-expanded")).toBe("false");
  expect(titleBtn().getAttribute("aria-controls")).toBeNull();

  // Reopen via title and press Escape -> returns focus to the title button, NOT the composer capsule.
  fireEvent.click(titleBtn());
  fireEvent.keyDown(screen.getByRole("combobox", { name: "搜索项目" }), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(titleBtn());

  // Reopen via title and click outside -> closes without stealing focus from external target.
  fireEvent.click(titleBtn());
  const outsideBtn = screen.getByRole("button", { name: "Outside target" });
  outsideBtn.focus();
  fireEvent.mouseDown(outsideBtn);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(outsideBtn);

  // Composer capsule keeps start alignment independently when opened.
  fireEvent.click(composerTrigger());
  dialog = screen.getByRole("dialog", { name: "选择项目" });
  expect(composerTrigger().getAttribute("aria-expanded")).toBe("true");
  expect(titleBtn().getAttribute("aria-expanded")).toBe("false");
  expect(dialog.style.left).toBe("128px");
  fireEvent.keyDown(screen.getByRole("combobox", { name: "搜索项目" }), { key: "Escape" });
  expect(document.activeElement).toBe(composerTrigger());

  // Selecting Beta from hero title switches project, updates hero title to Beta name, focuses composer input, and isolates drafts.
  fireEvent.click(titleBtn());
  fireEvent.change(screen.getByRole("combobox", { name: "搜索项目" }), { target: { value: "Beta" } });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("option", { name: "Audit Beta Named Project" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  const betaTitleBtn = titleBtn();
  expect(betaTitleBtn.textContent).toBe("Audit Beta Named Project");
  expect(betaTitleBtn.className).toContain("workbench-empty-project");
  expect(useAppStore.getState().workingDirectory).toBe(betaRoot);
  expect(document.activeElement).toBe(screen.getByLabelText("Composer input"));
  expect(useAppStore.getState().draft).toBe("");
  act(() => {
    useAppStore.setState({ draft: "Beta unsent draft" });
  });

  // Switching back to Alpha via hero title restores Alpha label and Alpha's unsent draft.
  fireEvent.click(betaTitleBtn);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("option", { name: "Audit Alpha Named Project" }));
  expect(titleBtn().textContent).toBe("Audit Alpha Named Project");
  expect(titleBtn().className).toContain("workbench-empty-project");
  expect(useAppStore.getState().workingDirectory).toBe(alphaRoot);
  expect(useAppStore.getState().draft).toBe("Alpha unsent draft");

  // Hiding panel while hero picker is open closes body portal cleanly.
  fireEvent.click(titleBtn());
  expect(screen.getByRole("dialog")).toBeTruthy();
  view.rerender(renderHome(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(renderHome(true));
  expect(screen.queryByRole("dialog")).toBeNull();

  // Renaming, whitespace-only name fallback to basename, multi-source project name, and projectless title fallback.
  act(() => {
    useAppStore.setState({
      recentWorkspaces: [
        { ...alphaProject, name: "  Renamed Alpha  " },
        { path: "/custom/fallback-dir", name: "   ", sourceFolders: ["/custom/fallback-dir"], named: true },
        { path: "/multi/source-id", name: "Multi Source Display", sourceFolders: ["/multi/one", "/multi/two"], named: true },
      ],
    });
  });
  expect(screen.getByRole("button", { name: "Renamed Alpha" }).className).toContain("workbench-empty-project");

  act(() => {
    useAppStore.setState({ workingDirectory: "/custom/fallback-dir" });
  });
  expect(screen.getByRole("button", { name: "fallback-dir" }).className).toContain("workbench-empty-project");

  act(() => {
    useAppStore.setState({ workingDirectory: "/multi/two" });
  });
  expect(screen.getByRole("button", { name: "Multi Source Display" }).className).toContain("workbench-empty-project");

  act(() => {
    useAppStore.setState({ workingDirectory: "" });
  });
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("我们要构建什么？");
});

it("UI13-04: upgrades workspace location badge into an interactive Local/Worktree execution target switcher with base branch & error fallback", async () => {
  const workspaceProto = await import("../protocol/workspace");
  const outbox = await import("../protocol/ws-outbox");
  const fetchWtSpy = vi.spyOn(workspaceProto, "fetchWorkspaceGitWorktree").mockResolvedValue({
    is_git_repo: true,
    is_worktree: false,
    current_branch: "main",
    main_repo_path: "C:/first",
    current_path: "C:/first",
    worktrees: [
      { path: "C:/first", branch: "main", is_current: true, is_main: true },
      { path: "C:/worktrees/feat-a", branch: "feat/a", is_current: false, is_main: false },
    ],
  });
  const awaitCmdSpy = vi.spyOn(outbox, "sendClientCommandAwaitResult").mockResolvedValue({
    type: "command.result",
    command: "conversation.create",
    level: "error",
    message: "Git worktree lock busy",
    data: {},
  });

  try {
    useAppStore.setState({
      appMode: "code",
      conversationId: null,
      workingDirectory: "C:/first",
      workspaceGit: { branch: "main", isWorktree: false, currentPath: "C:/first" },
    });

    const { container } = render(<ProjectScopePicker />);
    const locationBtn = container.querySelector<HTMLButtonElement>("button.composer-scope-location");
    expect(locationBtn).toBeTruthy();
    expect(locationBtn?.getAttribute("aria-haspopup")).toBe("dialog");

    fireEvent.click(locationBtn!);
    const menu = await screen.findByTestId("execution-target-menu");
    await waitFor(() => expect(fetchWtSpy).toHaveBeenCalledWith("C:/first"));
    expect(within(menu).getByLabelText("起始基线分支")).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "feat/a" })).toBeTruthy();

    fireEvent.click(within(menu).getByRole("button", { name: "新建隔离 Worktree" }));
    await waitFor(() => expect(awaitCmdSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "conversation.create",
        git_isolated: true,
        workspace_root: "C:/first",
        base_branch: "main",
      }),
      "conversation.create",
      expect.any(Object),
    ));

    const errorBanner = await waitFor(() => menu.querySelector('[data-worktree-error="true"]'));
    expect(errorBanner?.textContent).toContain("Git worktree lock busy");
    fireEvent.click(within(menu).getByRole("button", { name: "改用本地工作区" }));
    expect(screen.queryByTestId("execution-target-menu")).toBeNull();
  } finally {
    fetchWtSpy.mockRestore();
    awaitCmdSpy.mockRestore();
  }
});

it("W10FW3-07: reports error when switchWorkspaceGitWorktree returns null, keeps popover open on handoff error, and hands off isolated threads to local even when worktreeInfo is null", async () => {
  const workspaceProto = await import("../protocol/workspace");
  const handoffMod = await import("../lib/handoff-worktree");
  const fetchWtSpy = vi.spyOn(workspaceProto, "fetchWorkspaceGitWorktree");
  const switchWtSpy = vi.spyOn(workspaceProto, "switchWorkspaceGitWorktree");
  const handoffSpy = vi.spyOn(handoffMod, "handoffConversationWorktree");

  try {
    // 1. switchWorkspaceGitWorktree returning null surfaces error and does NOT call activateWorkspaceFolder
    fetchWtSpy.mockResolvedValueOnce({
      is_git_repo: true,
      is_worktree: false,
      current_branch: "main",
      main_repo_path: "C:/first",
      current_path: "C:/first",
      worktrees: [
        { path: "C:/first", branch: "main", is_current: true, is_main: true },
        { path: "C:/worktrees/feat-null", branch: "feat/null", is_current: false, is_main: false },
      ],
    });
    switchWtSpy.mockResolvedValueOnce(null);
    useAppStore.setState({
      appMode: "code",
      conversationId: null,
      workingDirectory: "C:/first",
      workspaceGit: { branch: "main", isWorktree: false, currentPath: "C:/first" },
    });

    const view1 = render(<ProjectScopePicker />);
    fireEvent.click(view1.container.querySelector("button.composer-scope-location")!);
    const menu1 = await screen.findByTestId("execution-target-menu");
    fireEvent.click(await within(menu1).findByRole("button", { name: "feat/null" }));
    await waitFor(() => expect(menu1.querySelector('[data-worktree-error="true"]')).toBeTruthy());
    expect(activateWorkspaceFolder).not.toHaveBeenCalled();
    view1.unmount();

    // 2. Isolated conversation with worktreeInfo === null still calls handoffConversationWorktree(..., "local", { throwOnError: true })
    //    and keeps execution-target-menu open to show error when handoff throws
    fetchWtSpy.mockResolvedValueOnce(null);
    handoffSpy.mockRejectedValueOnce(new Error("Dirty worktree conflict"));
    useAppStore.setState({
      appMode: "code",
      conversationId: "conv-isolated-wt",
      workingDirectory: "C:/worktrees/wt-1",
      workspaceGit: null,
      conversations: [{
        id: "conv-isolated-wt",
        title: "Isolated Task",
        updatedAt: "",
        workspaceRoot: "C:/first",
        worktreePath: "C:/worktrees/wt-1",
        gitIsolated: true,
      }],
    });

    const view2 = render(<ProjectScopePicker />);
    fireEvent.click(view2.container.querySelector("button.composer-scope-location")!);
    const menu2 = await screen.findByTestId("execution-target-menu");
    fireEvent.click(within(menu2).getByRole("button", { name: /本地工作区/ }));
    await waitFor(() => expect(handoffSpy).toHaveBeenCalledWith(
      "conv-isolated-wt",
      "Isolated Task",
      "local",
      { throwOnError: true },
    ));
    expect(screen.getByTestId("execution-target-menu")).toBeTruthy();
    const handoffErr = await waitFor(() => menu2.querySelector('[data-worktree-error="true"]'));
    expect(handoffErr?.textContent).toContain("Dirty worktree conflict");
    view2.unmount();
  } finally {
    fetchWtSpy.mockRestore();
    switchWtSpy.mockRestore();
    handoffSpy.mockRestore();
  }
});

it("guards Escape layering on ProjectScopePicker project menu and execution-target menu", async () => {
  const { useFocusTrap } = await import("../hooks/useFocusTrap");
  function ModalTrap() {
    const ref = useFocusTrap(true);
    return <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Mock modal"><button type="button">Modal btn</button></div>;
  }
  useAppStore.setState({
    appMode: "code",
    conversationId: "conv-esc-wt",
    workingDirectory: "C:/first",
    workspaceGit: { currentPath: "C:/first", branch: "main", isWorktree: false } as never,
    recentWorkspaces: [{ path: "C:/first", name: "First" }],
  });
  const parentSpy = vi.fn();
  const view = render(
    <div onKeyDown={parentSpy}>
      <input aria-label="External input" />
      <ProjectScopePicker />
    </div>,
  );
  const trigger = screen.getByRole("button", { name: "选择项目" });
  fireEvent.click(trigger);
  const projectDialog = screen.getByRole("dialog", { name: "选择项目" });
  const searchInput = within(projectDialog).getByRole("combobox", { name: "搜索项目" });
  searchInput.focus();

  // IME composing Escape must not close project menu or bubble
  const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(imeEsc, "isComposing", { value: true });
  act(() => { searchInput.dispatchEvent(imeEsc); });
  expect(screen.getByRole("dialog", { name: "选择项目" })).toBeTruthy();

  // Normal Escape closes project menu and restores focus to trigger
  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "选择项目" })).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Now check execution-target-menu global Escape layering
  const locTrigger = view.container.querySelector("button.composer-scope-location") as HTMLButtonElement;
  const ext = screen.getByLabelText("External input");
  fireEvent.click(locTrigger);
  const targetMenu = await screen.findByTestId("execution-target-menu");

  // External editable Escape must not close execution target menu
  ext.focus();
  fireEvent.keyDown(ext, { key: "Escape" });
  expect(screen.getByTestId("execution-target-menu")).toBeTruthy();

  // IME composing Escape ignored
  locTrigger.focus();
  fireEvent.keyDown(targetMenu, { key: "Escape", isComposing: true });
  expect(screen.getByTestId("execution-target-menu")).toBeTruthy();

  // Modal trap active -> Escape ignored
  view.rerender(
    <div onKeyDown={parentSpy}>
      <input aria-label="External input" />
      <ProjectScopePicker />
      <ModalTrap />
    </div>,
  );
  fireEvent.keyDown(targetMenu, { key: "Escape" });
  expect(screen.getByTestId("execution-target-menu")).toBeTruthy();

  // Without modal trap -> Escape closes and restores focus to location trigger
  view.rerender(
    <div onKeyDown={parentSpy}>
      <input aria-label="External input" />
      <ProjectScopePicker />
    </div>,
  );
  locTrigger.focus();
  const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { targetMenu.dispatchEvent(esc); });
  expect(esc.defaultPrevented).toBe(true);
  expect(screen.queryByTestId("execution-target-menu")).toBeNull();
  expect(document.activeElement).toBe(locTrigger);
});
