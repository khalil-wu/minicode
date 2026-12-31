// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  activate: vi.fn(),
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

beforeEach(() => {
  vi.clearAllMocks();
  projects = [];
  failCreate = false;
  mocks.activate.mockImplementation(async (path: string) => path);
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.trustDialog.mockResolvedValue("trust");
  mocks.trustWorkspace.mockImplementation(async (path: string) => path);
  mocks.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method || "GET";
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
    expect(selectAll.indeterminate).toBe(true);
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
    expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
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
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ name: "New project", source_folders: [], appearance: null });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape and outside pointer, and never opens a second picker on cancel", async () => {
    const complete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    const trigger = screen.getByTestId("onboarding-add-project");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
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
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("onboarding-use-existing-folder"));
    await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
    expect(mocks.pickDirectory).toHaveBeenCalledOnce();
    expect(mocks.fallbackPicker).not.toHaveBeenCalled();
    expect(mocks.trustDialog).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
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
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("adds an existing folder and auto-continues when no projects existed", async () => {
    mocks.pickDirectory.mockResolvedValue("/picked/folder");
    const onComplete = renderOnboarding();
    await screen.findByTestId("onboarding-empty");
    fireEvent.click(screen.getByTestId("onboarding-add-project"));
    fireEvent.click(screen.getByTestId("onboarding-use-existing-folder"));
    await waitFor(() => expect(mocks.activate).toHaveBeenCalledWith("/picked/folder", "cowork"));
    expect(mocks.trustDialog).toHaveBeenCalledWith({ folderPath: "/picked/folder" });
    expect(mocks.trustWorkspace).toHaveBeenCalledExactlyOnceWith("/picked/folder", { consent: true });
    const post = mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      name: "folder",
      source_folders: ["/picked/folder"],
      appearance: null,
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("surfaces onboarding.workspace.consentError when the selected folder cannot be trusted", async () => {
    mocks.pickDirectory.mockResolvedValue("/picked/folder");
    mocks.trustWorkspace.mockResolvedValue(null);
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
    mocks.pickDirectory.mockResolvedValue("/picked/folder");
    const onComplete = renderOnboarding();
    await screen.findByTestId("onboarding-project-option:/work/a");
    fireEvent.click(screen.getByTestId("onboarding-add-project"));
    fireEvent.click(screen.getByTestId("onboarding-use-existing-folder"));
    await screen.findByTestId("onboarding-project-option:/picked/folder");
    // Existing roots prevent auto-continue.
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
