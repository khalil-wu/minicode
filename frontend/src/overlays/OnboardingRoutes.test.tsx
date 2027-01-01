// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  validate: vi.fn(),
  activate: vi.fn(),
  desktop: vi.fn(),
  pickSources: vi.fn(),
  clearSources: vi.fn(),
  confirmSources: vi.fn(),
  pickDirectory: vi.fn(),
  fallbackPicker: vi.fn(),
  trustWorkspace: vi.fn(),
  trustDialog: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../protocol/api", async load => ({
  ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://onboarding.test",
  authHeaders: () => ({}),
  fetchWithTimeout: mocks.fetch,
}));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  desktop: mocks.desktop,
  pickProjectSourceFolders: mocks.pickSources,
  clearProjectSourceFolders: mocks.clearSources,
  pickWorkspaceDirectory: mocks.pickDirectory,
  pickDirectory: mocks.fallbackPicker,
  trustWorkspace: mocks.trustWorkspace,
}));
vi.mock("../workspace/open-workspace-folder", () => ({ activateWorkspaceFolder: mocks.activate }));
vi.mock("../workspace/FolderTrustDialog", () => ({
  showFolderTrustDialog: mocks.trustDialog,
  restrictedTrustMessage: (path: string) => `restricted:${path}`,
}));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));

import { LanguageProvider } from "../i18n";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { OnboardingRoutes } from "./OnboardingRoutes";

type Payload = { path: string; name: string; project_type: string; last_opened: number; source_folders: string[]; pinned: boolean; named: boolean; managed_workspace_root?: string };

let projects: Payload[];
let failCreate: boolean;
const trusted = new Set<string>();
const restricted = new Set<string>();

beforeEach(() => {
  vi.clearAllMocks();
  projects = [];
  failCreate = false;
  trusted.clear();
  restricted.clear();
  mocks.desktop.mockReturnValue({ platformInfo: { platform: "darwin" }, projectSources: { confirm: mocks.confirmSources } });
  mocks.pickSources.mockResolvedValue([]);
  mocks.confirmSources.mockImplementation(async (folders: string[]) => {
    for (const folder of folders) trusted.add(folder);
    return true;
  });
  mocks.activate.mockImplementation(async (path: string) => path);
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.trustDialog.mockResolvedValue("trust");
  mocks.trustWorkspace.mockImplementation(async (path: string) => path);
  mocks.validate.mockImplementation(async (path: string) => Response.json({ valid: true, normalized_path: path }));
  mocks.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method || "GET";
    if (url.pathname === "/api/workspace/validate" && method === "POST") {
      return mocks.validate(JSON.parse(String(init?.body)).path, init?.signal);
    }
    if (url.pathname === "/api/workspace/trust-state" && method === "GET") {
      const path = url.searchParams.get("path")!;
      return Response.json({ path, trusted: trusted.has(path), trustLevel: restricted.has(path) ? "untrusted" : null });
    }
    if (url.pathname === "/api/projects" && method === "GET") {
      return Response.json({ projects });
    }
    if (url.pathname === "/api/projects" && method === "POST") {
      if (failCreate) return Response.json({ detail: "workspace create failed" }, { status: 500 });
      const body = JSON.parse(String(init?.body ?? "{}"));
      const managed = !body.source_folders?.length;
      const project: Payload = {
        path: managed ? `/managed/${projects.length + 1}/workspace` : body.source_folders[0],
        name: body.name,
        project_type: "project",
        last_opened: 1,
        source_folders: body.source_folders ?? [],
        pinned: true,
        named: true,
        ...(managed ? { managed_workspace_root: `/managed/${projects.length + 1}/workspace` } : {}),
      };
      projects = [...projects, project];
      return Response.json({ project, projects });
    }
    return Response.json({ detail: `unexpected ${method} ${url.pathname}` }, { status: 404 });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const renderOnboarding = (onComplete = vi.fn()) => {
  render(
    <LanguageProvider locale="zh-CN">
      <OnboardingRoutes initialStep="select-workspace" onComplete={onComplete} />
    </LanguageProvider>,
  );
  return onComplete;
};

const pickFolder = () => {
  fireEvent.click(screen.getByTestId("onboarding-add-project"));
  fireEvent.click(screen.getByTestId("onboarding-use-existing-folder"));
};
const existingProject: Payload = {
  path: "/work/a", name: "Alpha", project_type: "project", last_opened: 2, source_folders: ["/work/a"], pinned: true, named: true,
};
const createCalls = () => mocks.fetch.mock.calls.filter(([url, init]) =>
  init?.method === "POST" && new URL(String(url)).pathname === "/api/projects");

describe("OnboardingRoutes Codex SelectWorkspacePage", () => {
  it("lists available projects, supports select-all and single selection, and continues into the chosen project", async () => {
    projects = [
      { path: "/work/b", name: "Beta", project_type: "project", last_opened: 1, source_folders: ["/work/b"], pinned: true, named: true },
      { path: "/work/a", name: "Alpha", project_type: "project", last_opened: 2, source_folders: ["/work/a"], pinned: true, named: true },
    ];
    const onComplete = renderOnboarding();
    expect(screen.getByRole("heading", { name: "选择项目" })).toBeTruthy();
    expect(screen.getByText("ChatGPT 将能够在选定文件夹中编辑文件和运行命令")).toBeTruthy();
    expect(await screen.findByTestId("onboarding-project-option:/work/a")).toBeTruthy();
    await screen.findByTestId("onboarding-project-option:/work/b");

    const continueButton = screen.getByTestId("onboarding-continue") as HTMLButtonElement;
    expect(continueButton.disabled).toBe(true);

    const alpha = screen.getByTestId("onboarding-project-option:/work/a").querySelector("input") as HTMLInputElement;
    fireEvent.click(alpha);
    expect(continueButton.disabled).toBe(false);
    const selectAll = screen.getByRole("checkbox", { name: "选择全部" }) as HTMLInputElement;
    // 49173 n0AJ.K passes false to the select-all checkbox for a partial selection.
    expect(selectAll.indeterminate).toBe(false);
    expect(selectAll.checked).toBe(false);

    fireEvent.click(selectAll);
    expect(selectAll.checked).toBe(true);
    expect((screen.getByTestId("onboarding-project-option:/work/b").querySelector("input") as HTMLInputElement).checked).toBe(true);

    // Uncheck all, then select only Beta and continue.
    fireEvent.click(selectAll);
    fireEvent.click(screen.getByTestId("onboarding-project-option:/work/b").querySelector("input")!);
    fireEvent.click(continueButton);
    await waitFor(() => expect(mocks.activate).toHaveBeenCalledWith("/work/b", "cowork"));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(mocks.validate).toHaveBeenCalledTimes(2);
    expect(createCalls()).toHaveLength(0);
  });

  it("hides only confirmed missing execution roots and keeps unavailable checks selectable", async () => {
    const roots = ["/missing", "/kept", "/file", "/offline", "/denied", "/different", "/kept"];
    projects = roots.map((root, index) => ({
      ...existingProject, path: `/registered/${index}`, name: root, source_folders: [root],
    }));
    mocks.validate.mockImplementation(async (path: string) => {
      if (path === "/offline") throw new Error("offline");
      if (path === "/denied") return new Response(null, { status: 401 });
      if (path === "/file") return Response.json({ valid: false, normalized_path: path, error: "不是目录" });
      if (path === "/kept") return Response.json({ valid: true, normalized_path: path });
      return Response.json({ valid: false, normalized_path: "/missing", error: "路径不存在" });
    });
    renderOnboarding();
    await waitFor(() => expect(screen.queryByTestId("onboarding-loading")).toBeNull());
    expect(mocks.validate).toHaveBeenCalledTimes(6);
    expect(screen.queryByTestId("onboarding-project-option:/missing")).toBeNull();
    for (const root of roots.slice(1)) expect(screen.getByTestId(`onboarding-project-option:${root}`)).toBeTruthy();
    fireEvent.click(screen.getByText("选择全部"));
    expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(6);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(mocks.trustWorkspace).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
  });

  it("retains a missing registration when its folder is explicitly picked again", async () => {
    projects = [existingProject];
    mocks.validate.mockResolvedValueOnce(Response.json({ valid: false, normalized_path: "/work/a", error: "路径不存在" }));
    mocks.pickSources.mockResolvedValueOnce(["/work/a"]);
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    pickFolder();
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/work/a", "cowork");
    expect(mocks.validate).toHaveBeenCalledTimes(1);
    expect(createCalls()).toHaveLength(0);
  });

  it("does not probe relative paths, network shares or projects on a remote host", async () => {
    projects = ["../relative", "//server/share", String.raw`\\server\share`, "ssh://host/work"].map(path => ({
      ...existingProject, path, source_folders: [path],
    }));
    renderOnboarding();
    await waitFor(() => expect(screen.queryByTestId("onboarding-loading")).toBeNull());
    expect(mocks.validate).not.toHaveBeenCalled();
    cleanup();
    vi.stubGlobal("__MINICODE_RUNTIME__", { remoteHost: { home: "/remote" } });
    projects = [existingProject];
    renderOnboarding();
    await screen.findByTestId("onboarding-project-option:/work/a");
    expect(mocks.validate).not.toHaveBeenCalled();
  });

  it("keeps a new native selection when an older missing result arrives later", async () => {
    projects = [existingProject];
    let reply!: (response: Response) => void;
    mocks.validate.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve; }));
    mocks.pickSources.mockResolvedValueOnce(["/work/a"]);
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-project-option:/work/a");
    expect(screen.getByTestId("onboarding-add-project")).toHaveProperty("disabled", false);
    pickFolder();
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Alpha /work/a" })).toHaveProperty("checked", true));
    const proceed = screen.getByTestId("onboarding-continue");
    expect(proceed).toHaveProperty("disabled", true);
    await act(async () => reply(Response.json({ valid: false, normalized_path: "/work/a", error: "路径不存在" })));
    expect(proceed).toHaveProperty("disabled", false);
    fireEvent.click(proceed);
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/work/a", "cowork");
    expect(createCalls()).toHaveLength(0);
  });

  it("shares a single time budget across checks and keeps late or unchecked roots", async () => {
    projects = Array.from({ length: 8 }, (_, index) => ({
      ...existingProject, path: `/work/${index}`, source_folders: [`/work/${index}`],
    }));
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      mocks.validate.mockImplementation(async (path: string) => {
        now += 6000;
        return Response.json({ valid: false, normalized_path: path, error: "路径不存在" });
      });
      renderOnboarding();
      await waitFor(() => expect(screen.queryByTestId("onboarding-loading")).toBeNull());
      expect(mocks.validate).toHaveBeenCalledTimes(1);
      expect(screen.getAllByRole("checkbox")).toHaveLength(9);
      expect(screen.getByRole("checkbox", { name: "选择全部" })).toHaveProperty("disabled", false);
    } finally {
      clock.mockRestore();
    }
  });

  it("bounds outstanding checks, disables placeholder rows and aborts the queue on unmount", async () => {
    projects = Array.from({ length: 9 }, (_, index) => ({
      ...existingProject, path: `/work/${index}`, source_folders: [`/work/${index}`],
    }));
    const finish: Array<() => void> = [];
    mocks.validate.mockImplementation((path: string) => new Promise<Response>(resolve => {
      finish.push(() => resolve(Response.json({ valid: true, normalized_path: path })));
    }));
    const complete = renderOnboarding();
    await waitFor(() => expect(mocks.validate).toHaveBeenCalledTimes(4));
    expect(screen.getByRole("list").getAttribute("aria-busy")).toBe("true");
    expect(screen.getAllByRole("checkbox").every(box => (box as HTMLInputElement).disabled)).toBe(true);
    await act(async () => finish[2]());
    expect(mocks.validate).toHaveBeenCalledTimes(5);
    cleanup();
    expect(mocks.validate.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
    await act(async () => { finish.forEach(resolve => resolve()); });
    expect(mocks.validate).toHaveBeenCalledTimes(5);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("links project labels and descriptions to distinct checkboxes and paints only the checked marks", async () => {
    projects = [existingProject, { ...existingProject, path: "/work/b", source_folders: ["/work/b"] }];
    renderOnboarding();
    const first = await screen.findByTestId("onboarding-project-option:/work/a");
    const second = screen.getByTestId("onboarding-project-option:/work/b");
    const list = screen.getByRole("list");
    const mark = 'svg[data-source-icon="checkmark-lg-bold-12"]';
    expect(list.querySelectorAll(mark)).toHaveLength(0);
    const all = screen.getByRole("checkbox", { name: "选择全部" });
    const alpha = screen.getByRole("checkbox", { name: "Alpha /work/a" });
    const beta = screen.getByRole("checkbox", { name: "Alpha /work/b" });
    expect(first.querySelector("label")?.htmlFor).toBe(alpha.id);
    expect(second.querySelector("label")?.htmlFor).toBe(beta.id);
    fireEvent.click(screen.getByText("/work/b"));
    expect(beta).toHaveProperty("checked", true);
    expect(alpha).toHaveProperty("checked", false);
    expect(all).toHaveProperty("checked", false);
    expect(second.querySelector(mark)?.getAttribute("width")).toBe("12");
    fireEvent.click(first.querySelector("label")!);
    expect(all).toHaveProperty("checked", true);
    expect(list.querySelectorAll(mark)).toHaveLength(3);
    fireEvent.click(screen.getByText("选择全部"));
    expect(list.querySelectorAll(mark)).toHaveLength(0);
    expect(screen.getByTestId("onboarding-continue")).toHaveProperty("disabled", true);
  });

  it("displays Windows drive and UNC roots without the extended prefix, retaining the original activation path", async () => {
    const drive = String.raw`\\?\C:\Projects\Alpha`;
    const unc = String.raw`\\?\UNC\server\share\Beta`;
    projects = [
      { ...existingProject, path: drive, source_folders: [drive] },
      { ...existingProject, path: unc, name: "Beta", source_folders: [unc] },
    ];
    const complete = renderOnboarding();
    expect(await screen.findByText(String.raw`C:\Projects\Alpha`)).toBeTruthy();
    fireEvent.click(screen.getByText(String.raw`\\server\share\Beta`));
    fireEvent.click(screen.getByTestId("onboarding-continue"));
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith(unc, "cowork");
    expect(createCalls()).toHaveLength(0);
  });

  it("keeps the list interactive while preventing a second continuation or skip", async () => {
    projects = [existingProject];
    let cancel!: () => void;
    mocks.activate.mockReturnValueOnce(new Promise<null>(resolve => { cancel = () => resolve(null); }));
    const complete = renderOnboarding();
    fireEvent.click(await screen.findByText("Alpha"));
    const proceed = screen.getByTestId("onboarding-continue");
    fireEvent.click(proceed);
    expect(proceed.getAttribute("aria-busy")).toBe("true");
    expect(proceed).toHaveProperty("disabled", true);
    expect(screen.getByTestId("onboarding-skip")).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByText("选择全部"));
    expect(screen.getByRole("checkbox", { name: "Alpha /work/a" })).toHaveProperty("checked", false);
    await act(async () => cancel());
    expect(proceed.hasAttribute("aria-busy")).toBe(false);
    expect(proceed).toHaveProperty("disabled", true);
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/work/a", "cowork");
    expect(complete).not.toHaveBeenCalled();
  });

  it("retains the current selection after the remote picker is cancelled", async () => {
    vi.stubGlobal("__MINICODE_RUNTIME__", { remoteHost: { home: "/remote" } });
    projects = [existingProject];
    const complete = renderOnboarding();
    fireEvent.click(await screen.findByText("Alpha"));
    const add = screen.getByTestId("onboarding-add-project");
    expect(add.hasAttribute("aria-haspopup")).toBe(false);
    expect(screen.queryByTestId("onboarding-skip")).toBeNull();
    fireEvent.click(add);
    await waitFor(() => expect(add).toHaveProperty("disabled", false));
    expect(mocks.fallbackPicker).toHaveBeenCalledOnce();
    expect(mocks.pickSources).not.toHaveBeenCalled();
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "选择全部" })).toHaveProperty("checked", true);
    fireEvent.click(screen.getByTestId("onboarding-continue"));
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/work/a", "cowork");
  });

  it("shows the empty state and creates a new project on Skip with Codex error copy on failure", async () => {
    const onComplete = renderOnboarding();
    const empty = await screen.findByTestId("onboarding-empty");
    expect(empty.querySelector("svg[viewBox='0 0 20 20']")).toBeTruthy();
    expect(screen.queryByText("添加项目以继续。")).toBeNull();
    expect(screen.queryByTestId("onboarding-continue")).toBeNull();
    expect(screen.getByRole("main").contains(empty)).toBe(true);
    fireEvent.click(screen.getByTestId("onboarding-add-project"));
    expect(screen.getByRole("menuitem", { name: "新建空白项目" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "使用现有文件夹" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("onboarding-add-project"));

    failCreate = true;
    fireEvent.click(screen.getByTestId("onboarding-skip"));
    expect(await screen.findByTestId("onboarding-skip-error")).toHaveProperty("textContent", "无法创建新项目：workspace create failed");
    expect(onComplete).not.toHaveBeenCalled();

    failCreate = false;
    fireEvent.click(screen.getByTestId("onboarding-skip"));
    await waitFor(() => expect(mocks.activate).toHaveBeenCalledWith("/managed/1/workspace", "cowork"));
    const post = mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ name: "New project", source_folders: [], appearance: null, initialize_git_repository: true });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("toggles on primary press only once and still accepts non-pointer clicks", async () => {
    renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    const trigger = screen.getByTestId("onboarding-add-project");
    const primary = { pointerType: "mouse", button: 0 };
    fireEvent.pointerDown(trigger, { ...primary, button: 2 });
    fireEvent.pointerDown(trigger, { ...primary, ctrlKey: true });
    fireEvent.click(trigger, { detail: 1, ctrlKey: true });
    expect(screen.queryByRole("menu")).toBeNull();

    expect(fireEvent.pointerDown(trigger, primary)).toBe(false);
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(menu);
    fireEvent.pointerUp(trigger, primary);
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.getByRole("menu")).toBe(menu);

    fireEvent.pointerDown(trigger, primary);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.pointerUp(trigger, primary);
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();

    act(() => trigger.click());
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    expect(mocks.pickSources).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
  });

  it("opens onto the menu without a selection and keeps navigation within its boundaries", async () => {
    renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    const trigger = screen.getByTestId("onboarding-add-project");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(screen.queryByRole("menu")).toBeNull();
    for (const key of ["Enter", " ", "ArrowDown"]) {
      expect(fireEvent.keyDown(trigger, { key })).toBe(false);
      const menu = screen.getByRole("menu");
      const [first, last] = screen.getAllByRole("menuitem");
      expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
      expect(document.activeElement).toBe(menu);
      expect(fireEvent.keyDown(menu, { key: "Tab" })).toBe(false);
      expect(document.activeElement).toBe(menu);
      fireEvent.keyDown(menu, { key: "ArrowUp" });
      expect(document.activeElement).toBe(last);
      fireEvent.keyDown(last, { key: "ArrowDown" });
      expect(document.activeElement).toBe(last);
      fireEvent.keyDown(last, { key: "PageUp" });
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: "ArrowUp" });
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: "End" });
      expect(document.activeElement).toBe(last);
      fireEvent.keyDown(last, { key: "Home" });
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: "PageDown" });
      expect(document.activeElement).toBe(last);
      expect(fireEvent.keyDown(last, { key: "Tab", shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(last);
      fireEvent.keyDown(last, { key: "Escape" });
      expect(document.activeElement).toBe(trigger);
      expect(trigger.hasAttribute("aria-controls")).toBe(false);
    }
    expect(mocks.pickSources).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
  });

  it("moves focus with the mouse and resets menu search when reopened", async () => {
    renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    const trigger = screen.getByTestId("onboarding-add-project");
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    const [first, last] = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(menu);
    fireEvent.pointerMove(last, { pointerType: "touch" });
    expect(document.activeElement).toBe(menu);
    fireEvent.pointerMove(last, { pointerType: "mouse" });
    expect(document.activeElement).toBe(last);
    fireEvent.pointerOut(last, { pointerType: "mouse", relatedTarget: menu });
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "新" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Escape" });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "使" });
    expect(document.activeElement).toBe(screen.getByTestId("onboarding-use-existing-folder"));
  });

  it("closes on Escape and outside pointer, and never opens a second picker on cancel", async () => {
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    const trigger = screen.getByTestId("onboarding-add-project");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    const first = await screen.findByRole("menuitem", { name: "新建空白项目" });
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("onboarding-use-existing-folder"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    let cancel!: (folders: string[]) => void;
    mocks.pickSources.mockReturnValueOnce(new Promise<string[]>(done => { cancel = done; }));
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
    fireEvent.keyDown(screen.getByTestId("onboarding-use-existing-folder"), { key: "Enter" });
    expect(trigger).toHaveProperty("disabled", true);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => cancel([]));
    await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.keyDown(trigger, { key: " " });
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    expect(mocks.pickSources).toHaveBeenCalledExactlyOnceWith({ allowMultiple: false });
    expect(mocks.pickDirectory).not.toHaveBeenCalled();
    expect(mocks.fallbackPicker).not.toHaveBeenCalled();
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("repositions an open project menu above the trigger when space below runs out", async () => {
    renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    const trigger = screen.getByTestId("onboarding-add-project");
    let top = 120;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => new DOMRect(75, top, 330, 40));
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu.dataset.side).toBe("bottom");
    expect(menu.style.maxHeight).toBe(window.innerHeight - 172 + "px");
    top = window.innerHeight - 46;
    fireEvent.resize(window);
    expect(menu.dataset.side).toBe("top");
    expect(menu.style.maxHeight).toBe(top - 12 + "px");
    top = 120;
    fireEvent.scroll(window);
    expect(menu.dataset.side).toBe("bottom");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });

  it("retries activation without creating a duplicate project", async () => {
    mocks.activate.mockResolvedValueOnce(null);
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    fireEvent.click(screen.getByTestId("onboarding-skip"));
    await screen.findByTestId("onboarding-skip-error");
    fireEvent.click(screen.getByTestId("onboarding-skip"));
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(mocks.activate).toHaveBeenCalledTimes(2);
  });

  it("starts from scratch from the Add project menu like Codex skipOnboarding", async () => {
    const onComplete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    fireEvent.click(screen.getByTestId("onboarding-add-project"));
    fireEvent.click(screen.getByTestId("onboarding-start-from-scratch"));
    await waitFor(() => expect(mocks.activate).toHaveBeenCalledWith("/managed/1/workspace", "cowork"));
    expect(JSON.parse(String(createCalls()[0][1].body))).toMatchObject({ source_folders: [], initialize_git_repository: true });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("clears a stale creation error on picker cancellation, an individual toggle or select all", async () => {
    projects = [existingProject];
    failCreate = true;
    renderOnboarding();
    const option = await screen.findByTestId("onboarding-project-option:/work/a");
    const failSkip = async () => {
      fireEvent.click(screen.getByTestId("onboarding-skip"));
      await screen.findByTestId("onboarding-skip-error");
    };
    await failSkip();
    pickFolder();
    await waitFor(() => expect(screen.getByTestId("onboarding-add-project")).toHaveProperty("disabled", false));
    expect(screen.queryByRole("alert")).toBeNull();
    await failSkip();
    fireEvent.click(option.querySelector("input")!);
    expect(screen.queryByRole("alert")).toBeNull();
    await failSkip();
    fireEvent.click(screen.getByRole("checkbox", { name: "选择全部" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("treats a declined first-folder authorization as cancellation and retries only on Continue", async () => {
    mocks.pickSources.mockResolvedValue(["/picked/folder"]);
    mocks.trustDialog.mockResolvedValueOnce("cancel");
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    pickFolder();
    await waitFor(() => expect(mocks.trustDialog).toHaveBeenCalledTimes(1));
    const proceed = screen.getByTestId("onboarding-continue");
    await waitFor(() => expect(proceed).toHaveProperty("disabled", false));
    expect(screen.getByTestId("onboarding-project-option:/picked/folder").querySelector("input")).toHaveProperty("checked", true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();
    fireEvent.click(proceed);
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.trustDialog).toHaveBeenCalledTimes(2);
    expect(createCalls()).toHaveLength(1);
  });

  it("collects individually picked roots for one approval and writes no grants if the restricted group cancels", async () => {
    projects = [existingProject];
    restricted.add("/picked/c");
    mocks.trustDialog.mockResolvedValueOnce("trust").mockResolvedValueOnce("cancel");
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-project-option:/work/a");
    for (const path of ["/picked/b", "/picked/a", "/picked/c"]) {
      mocks.pickSources.mockResolvedValueOnce([path]);
      pickFolder();
      await screen.findByTestId(`onboarding-project-option:${path}`);
    }
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    const proceed = screen.getByTestId("onboarding-continue");
    fireEvent.click(proceed);
    await waitFor(() => expect(proceed).toHaveProperty("disabled", false));
    expect(mocks.trustDialog).toHaveBeenNthCalledWith(1, { folders: ["/picked/a", "/picked/b"], explicitlyUntrusted: false });
    expect(mocks.trustDialog).toHaveBeenNthCalledWith(2, { folders: ["/picked/c"], explicitlyUntrusted: true });
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByTestId("onboarding-project-option:/picked/c").querySelector("input")!);
    fireEvent.click(proceed);
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.confirmSources).toHaveBeenCalledExactlyOnceWith(["/picked/a", "/picked/b"]);
    expect(createCalls()).toHaveLength(2);
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/picked/a", "cowork");
  });

  it("reuses a registered project but waits for workspace.set to authorize activation", async () => {
    projects = [existingProject];
    mocks.pickSources.mockResolvedValue(["/work/a"]);
    mocks.activate.mockResolvedValueOnce(null);
    const complete = renderOnboarding();
    const option = await screen.findByTestId("onboarding-project-option:/work/a");
    pickFolder();
    await waitFor(() => expect(option.querySelector("input")).toHaveProperty("checked", true));
    const proceed = screen.getByTestId("onboarding-continue");
    fireEvent.click(proceed);
    await waitFor(() => expect(proceed).toHaveProperty("disabled", false));
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/work/a", "cowork");
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(proceed);
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
  });

  it("does not repeat an existing backend trust grant or duplicate a saved project on activation retry", async () => {
    trusted.add("/picked/folder");
    mocks.pickSources.mockResolvedValue(["/picked/folder"]);
    mocks.activate.mockResolvedValueOnce(null);
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    pickFolder();
    await waitFor(() => expect(mocks.activate).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("onboarding-continue"));
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(1);
  });

  it("clears pending native sources on unmount and ignores a late picker result", async () => {
    let resolve!: (folders: string[]) => void;
    mocks.pickSources.mockReturnValueOnce(new Promise<string[]>(done => { resolve = done; }));
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    pickFolder();
    cleanup();
    expect(mocks.clearSources).toHaveBeenCalledOnce();
    await act(async () => resolve(["/picked/folder"]));
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();
  });

  it("retains the remote picker and its explicit permission step without the local menu", async () => {
    vi.stubGlobal("__MINICODE_RUNTIME__", { remoteHost: { home: "/remote" } });
    mocks.fallbackPicker.mockResolvedValueOnce("/remote/folder");
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    expect(screen.queryByTestId("onboarding-skip")).toBeNull();
    const trigger = screen.getByTestId("onboarding-add-project");
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mocks.fallbackPicker).not.toHaveBeenCalled();
    fireEvent.click(trigger, { detail: 1 });
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.pickSources).not.toHaveBeenCalled();
    expect(mocks.trustDialog).toHaveBeenCalledExactlyOnceWith({ folderPath: "/remote/folder" });
    expect(mocks.trustWorkspace).toHaveBeenCalledExactlyOnceWith("/remote/folder", { consent: true });
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/remote/folder", "cowork");
    cleanup();
    expect(mocks.clearSources).not.toHaveBeenCalled();
  });

  it("offers Add project while loading and auto-continues only after an empty registry settles", async () => {
    let respond!: (result: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(done => { respond = done; }));
    mocks.pickSources.mockResolvedValueOnce(["/picked/folder"]);
    const complete = renderOnboarding();
    const loading = screen.getByRole("status");
    expect(loading.textContent).toContain("正在加载项目…");
    expect(loading.querySelector("[data-loading-indicator] svg")).toBeTruthy();
    expect(screen.getByText("添加项目以继续。")).toBeTruthy();
    expect(screen.getByTestId("onboarding-add-project")).toHaveProperty("disabled", false);
    expect(screen.getByTestId("onboarding-continue")).toHaveProperty("disabled", true);
    pickFolder();
    const row = await screen.findByTestId("onboarding-project-option:/picked/folder");
    expect(row.querySelector("input")).toHaveProperty("checked", true);
    expect(row.querySelector("input")).toHaveProperty("disabled", true);
    expect(screen.queryByText("添加项目以继续。")).toBeNull();
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
    await act(async () => respond(Response.json({ projects: [] })));
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.confirmSources).toHaveBeenCalledExactlyOnceWith(["/picked/folder"]);
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/picked/folder", "cowork");
    expect(createCalls()).toHaveLength(1);
  });

  it.each(["picker-first", "registry-first"])("retains a folder picked during load without bypassing Continue (%s)", async order => {
    let respond!: (result: Response) => void;
    let pick!: (folders: string[]) => void;
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(done => { respond = done; }));
    mocks.pickSources.mockReturnValueOnce(new Promise<string[]>(done => { pick = done; }));
    const complete = renderOnboarding();
    pickFolder();
    expect(mocks.pickSources).toHaveBeenCalledExactlyOnceWith({ allowMultiple: false });
    const registry = () => respond(Response.json({ projects: [existingProject] }));
    const folder = () => pick(["/picked/folder"]);
    await act(async () => (order === "picker-first" ? folder() : registry()));
    await act(async () => (order === "picker-first" ? registry() : folder()));
    await waitFor(() => expect(screen.queryByTestId("onboarding-loading")).toBeNull());
    expect(screen.getByRole("checkbox", { name: "Alpha /work/a" })).toHaveProperty("checked", false);
    expect(screen.getByTestId("onboarding-project-option:/picked/folder").querySelector("input")).toHaveProperty("checked", true);
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
    fireEvent.click(screen.getByTestId("onboarding-continue"));
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/picked/folder", "cowork");
  });

  it("resolves a late registration of a picked secondary folder to one existing project", async () => {
    let respond!: (result: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(done => { respond = done; }));
    mocks.pickSources.mockResolvedValueOnce(["/work/secondary"]);
    const complete = renderOnboarding();
    pickFolder();
    await screen.findByTestId("onboarding-project-option:/work/secondary");
    await act(async () => respond(Response.json({ projects: [
      { ...existingProject, source_folders: ["/work/a", "/work/secondary"] },
    ] })));
    await waitFor(() => expect(screen.queryByTestId("onboarding-loading")).toBeNull());
    expect(screen.queryByTestId("onboarding-project-option:/work/secondary")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Alpha /work/a" })).toHaveProperty("checked", true);
    expect(mocks.activate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("onboarding-continue"));
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("/work/a", "cowork");
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(createCalls()).toHaveLength(0);
  });

  it("adds an existing folder and auto-continues when no projects existed", async () => {
    mocks.pickSources.mockResolvedValue(["/picked/folder"]);
    const onComplete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    fireEvent.click(screen.getByTestId("onboarding-add-project"));
    fireEvent.click(screen.getByTestId("onboarding-use-existing-folder"));
    await waitFor(() => expect(mocks.activate).toHaveBeenCalledWith("/picked/folder", "cowork"));
    expect(mocks.trustDialog).toHaveBeenCalledExactlyOnceWith({ folders: ["/picked/folder"], explicitlyUntrusted: false });
    expect(mocks.confirmSources).toHaveBeenCalledExactlyOnceWith(["/picked/folder"]);
    expect(mocks.trustWorkspace).not.toHaveBeenCalled();
    const post = mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      name: "folder",
      source_folders: ["/picked/folder"],
      appearance: null,
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("surfaces onboarding.workspace.consentError when the selected folder cannot be trusted", async () => {
    mocks.pickSources.mockResolvedValue(["/picked/folder"]);
    mocks.confirmSources.mockResolvedValue(false);
    const onComplete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    fireEvent.click(screen.getByTestId("onboarding-add-project"));
    fireEvent.click(screen.getByTestId("onboarding-use-existing-folder"));
    expect(await screen.findByTestId("onboarding-consent-error")).toHaveProperty("textContent", "无法添加所选文件夹");
    expect(mocks.toast).toHaveBeenCalledWith("无法添加所选文件夹", "error", 4500);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("keeps a picked folder selected when Continue fails and shows consentError", async () => {
    projects = [
      { path: "/work/a", name: "Alpha", project_type: "project", last_opened: 2, source_folders: ["/work/a"], pinned: true, named: true },
    ];
    mocks.pickSources.mockResolvedValue(["/picked/folder"]);
    const onComplete = renderOnboarding();
    await screen.findByTestId("onboarding-project-option:/work/a");
    fireEvent.click(screen.getByTestId("onboarding-add-project"));
    fireEvent.click(screen.getByTestId("onboarding-use-existing-folder"));
    await screen.findByTestId("onboarding-project-option:/picked/folder");
    // Existing roots prevent auto-continue.
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(mocks.activate).not.toHaveBeenCalled();
    failCreate = true;
    fireEvent.click(screen.getByTestId("onboarding-continue"));
    expect(await screen.findByTestId("onboarding-consent-error")).toHaveProperty("textContent", "无法添加所选文件夹");
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("workspace create failed"), "error", 4500);
    expect(onComplete).not.toHaveBeenCalled();
    expect(screen.getByTestId("onboarding-project-option:/picked/folder").querySelector("input")).toHaveProperty("checked", true);
  });

  it("opens via minicode onboarding route state and closes it through onComplete", async () => {
    useStandaloneRouteStore.getState().openOnboarding("select-workspace");
    expect(useStandaloneRouteStore.getState().activeRoute).toEqual({ kind: "onboarding", step: "select-workspace" });
    const onComplete = vi.fn(() => useStandaloneRouteStore.getState().closeStandaloneRoute());
    renderOnboarding(onComplete);
    await screen.findByTestId("onboarding-empty");
    failCreate = false;
    fireEvent.click(screen.getByTestId("onboarding-skip"));
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(useStandaloneRouteStore.getState().activeRoute).toBeNull();
  });
});
