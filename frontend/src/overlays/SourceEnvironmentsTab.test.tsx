/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const { fetchSettings } = vi.hoisted(() => ({ fetchSettings: vi.fn() }));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(), apiBase: () => "http://environment.test", authHeaders: () => ({}), fetchWithTimeout: fetchSettings }));
import { SourceEnvironmentsTab } from "./SourceEnvironmentsTab";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useAppStore } from "../stores";

const root = "C:/project";
const path = `${root}/.minicode/environments/environment.toml`;
let saved: { config_path: string; revision: string; environment: Record<string, unknown> | null };
let saveFailure = false;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.clearAllMocks();
  saveFailure = false;
  saved = { config_path: path, revision: "empty-revision", environment: null };
  useAppStore.setState({ workingDirectory: root, recentWorkspaces: [], projectEditTarget: null, draft: "untouched conversation draft", attachments: [] });
  fetchSettings.mockImplementation(async (input, init) => {
    const url = new URL(input);
    if (init?.method === "PUT") {
      if (url.pathname.endsWith("/selection")) return response({ selected_config_path: path });
      if (saveFailure) return response({ detail: "File changed outside MiniCode. Draft kept." }, 409);
      const body = JSON.parse(init.body);
      saved = { config_path: body.config_path, revision: "saved-revision", environment: body.environment };
      return response(saved);
    }
    if (url.searchParams.has("config_path")) return response(saved);
    if (url.searchParams.has("workspace_root")) return response({ workspace_root: root, configs: saved.environment ? [saved] : [], selected_config_path: saved.environment ? path : "", default_config_path: path, worktree_path: "" });
    return response({ projects: [{ path: root, name: "App" }] });
  });
});
afterEach(cleanup);

async function createEnvironment() {
  const create = await screen.findByRole("button", { name: "创建项目环境 App" });
  await waitFor(() => expect(create).toHaveProperty("disabled", false));
  fireEvent.click(create);
  await screen.findByRole("heading", { name: "编辑本地环境" });
}

it("opens the Source project creation chain and saves all script platforms, action metadata and the real selection", async () => {
  render(<SourceEnvironmentsTab />);
  await createEnvironment();
  fireEvent.change(screen.getByRole("textbox", { name: "设置脚本 · default" }), { target: { value: "echo source setup" } });
  fireEvent.click(within(screen.getByRole("tablist", { name: "设置脚本" })).getByRole("tab", { name: "Windows" }));
  fireEvent.change(screen.getByRole("textbox", { name: "设置脚本 · win32" }), { target: { value: "Write-Output windows" } });
  fireEvent.click(screen.getByRole("button", { name: "变量" }));
  expect(within(screen.getByRole("dialog", { name: "设置脚本环境变量" })).getByText("CODEX_WORKTREE_PATH")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "添加操作" }));
  fireEvent.change(screen.getByRole("textbox", { name: "操作名称 1" }), { target: { value: "Tests" } });
  expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByRole("textbox", { name: "操作脚本 1" }), { target: { value: "npm test" } });
  fireEvent.click(screen.getByRole("button", { name: "操作图标 1" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "测试" }));
  fireEvent.click(within(screen.getByRole("group", { name: "操作平台 1" })).getByRole("button", { name: "Windows" }));
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(fetchSettings.mock.calls.some(([url, init]) => new URL(url).pathname.endsWith("/selection") && init?.method === "PUT")).toBe(true));
  const write = fetchSettings.mock.calls.find(([url, init]) => new URL(url).pathname === "/api/settings/local-environments" && init?.method === "PUT")!;
  expect(JSON.parse(write[1].body)).toMatchObject({ workspace_root: root, config_path: path, expected_revision: "empty-revision", environment: {
    setup: { script: "echo source setup", win32: { script: "Write-Output windows" } }, actions: [{ name: "Tests", command: "npm test", icon: "test", platform: "win32" }],
  } });
  expect(useAppStore.getState().draft).toBe("untouched conversation draft");
});

it("keeps the form draft across hidden Settings and an authoritative file conflict", async () => {
  const view = render(<SourceEnvironmentsTab />);
  await createEnvironment();
  const input = screen.getByRole("textbox", { name: "设置脚本 · default" });
  fireEvent.change(input, { target: { value: "unsaved setup contents" } });
  view.rerender(<SourceEnvironmentsTab active={false} />);
  const calls = fetchSettings.mock.calls.length;
  await act(async () => {});
  expect(fetchSettings).toHaveBeenCalledTimes(calls);
  view.rerender(<SourceEnvironmentsTab active />);
  expect(screen.getByRole("textbox", { name: "设置脚本 · default" })).toHaveProperty("value", "unsaved setup contents");
  saveFailure = true;
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "此环境文件已在外部被修改。继续重新读取将放弃当前未保存的编辑。");
  expect(screen.getByRole("textbox", { name: "设置脚本 · default" })).toHaveProperty("value", "unsaved setup contents");
  expect(screen.getByRole("button", { name: "放弃编辑并重新读取" })).toBeTruthy();
  expect(fetchSettings.mock.calls.some(([url, init]) => new URL(url).pathname.endsWith("/selection") && init?.method === "PUT")).toBe(false);
});

it("shows the real project load before its empty state and opens project creation without changing drafts", async () => {
  let complete!: (response: Response) => void;
  fetchSettings.mockReturnValueOnce(new Promise<Response>(resolve => { complete = resolve; }));
  render(<SourceEnvironmentsTab />);
  expect(screen.getByRole("status").textContent).toContain("正在加载项目…");
  await act(async () => complete(response({ projects: [] })));
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByText("尚无项目。添加项目以配置本地环境。")).toBeTruthy();
  const addButtons = screen.getAllByRole("button", { name: "添加项目" });
  expect(addButtons).toHaveLength(1);
  fireEvent.click(addButtons[0]);
  expect(useAppStore.getState().projectEditTarget).toBe("create");
  expect(useAppStore.getState().draft).toBe("untouched conversation draft");
});

it("retries an actual project-list failure without making the error into an empty list", async () => {
  fetchSettings.mockRejectedValueOnce(new Error("Project registry unavailable"));
  render(<SourceEnvironmentsTab />);
  expect((await screen.findByRole("alert")).textContent).toContain("Error: Project registry unavailable");
  expect(screen.getByText("无法加载项目")).toBeTruthy();
  expect(screen.getByText("Error: Project registry unavailable")).toBeTruthy();
  expect(screen.queryByText("尚无项目。添加项目以配置本地环境。")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByRole("button", { name: "创建项目环境 App" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fetchSettings.mock.calls.filter(([url]) => !new URL(url).searchParams.has("workspace_root"))).toHaveLength(2);
});

it("surfaces per-file invalid TOML diagnostics and inherited .codex environments from the backend discovery payload", async () => {
  const brokenPath = `${root}/.minicode/environments/broken.toml`;
  const codexInherited = "C:/repo/.codex/environments/environment.toml";
  fetchSettings.mockImplementation(async (input) => {
    const url = new URL(input);
    if (url.searchParams.has("workspace_root")) {
      return response({
        workspace_root: root,
        configs: [],
        project_environments: [{
          type: "error",
          config_path: brokenPath,
          file_name: "broken.toml",
          revision: "broken-rev",
          environment: null,
          error: { code: "invalid_environment_toml", message: "Unclosed array literal in broken.toml" },
        }],
        inherited_environments: [{
          type: "success",
          config_path: codexInherited,
          file_name: "environment.toml",
          source_folder_name: "repo",
          inherited: true,
          config_dir_kind: "codex",
          revision: "codex-rev",
          environment: { version: 2, name: "Inherited Codex Env", setup: { script: "echo codex" }, cleanup: { script: "" }, actions: [] },
        }],
        selected_config_path: codexInherited,
        default_config_path: path,
        worktree_path: "",
      });
    }
    return response({ projects: [{ path: root, name: "App", owner: "khalil-wu" }] });
  });
  render(<SourceEnvironmentsTab />);
  const inherited = await screen.findByRole("button", { name: "显示继承的环境" });
  expect(inherited.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "查看来自 repo 的环境 Inherited Codex Env" })).toBeNull();
  expect(screen.getByText("khalil-wu")).toBeTruthy();
  fireEvent.click(inherited);
  expect(screen.getByRole("button", { name: "查看来自 repo 的环境 Inherited Codex Env" })).toBeTruthy();
  expect(screen.getByText("来自 repo · environment.toml")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看环境 broken.toml" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("broken.toml");
  expect(alert.textContent).toContain("Unclosed array literal in broken.toml");
  expect(screen.queryByText("Inherited Codex Env")).toBeNull();
  expect(screen.queryByText("尚未配置本地环境。")).toBeNull();
});


it("opens one environment summary, hides empty lifecycle tabs and expands multiline commands", async () => {
  saved.environment = { version: 1, name: "App environment", setup: { script: "npm install" }, cleanup: { script: "" }, actions: [{ name: "Run", command: "npm build\nnpm start", icon: "run" }] };
  render(<SourceEnvironmentsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "查看环境 App environment" }));
  await screen.findByRole("heading", { name: "App environment" });
  expect(screen.getByText("此脚本在创建工作树时运行")).toBeTruthy();
  expect(screen.queryByRole("tablist", { name: "清理脚本" })).toBeNull();
  fireEvent.click(within(screen.getByRole("tablist", { name: "设置脚本" })).getByRole("tab", { name: "Linux" }));
  expect(screen.getByText("没有平台覆盖，使用默认脚本")).toBeTruthy();
  const expand = screen.getByRole("button", { name: "Run" });
  expect(expand.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(expand);
  expect(document.getElementById(expand.getAttribute("aria-controls")!)?.textContent).toBe("npm build\nnpm start");
});

it("ignores a project-registry read that finishes after a newer visible read", async () => {
  let finish!: (value: Response) => void;
  fetchSettings.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  const view = render(<SourceEnvironmentsTab />);
  view.rerender(<SourceEnvironmentsTab active={false} />);
  view.rerender(<SourceEnvironmentsTab active />);
  await screen.findByRole("button", { name: "创建项目环境 App" });
  await act(async () => finish(response({ projects: [{ path: "C:/stale", name: "Stale" }] })));
  expect(screen.queryByText("Stale")).toBeNull();
  expect(screen.getByRole("button", { name: "创建项目环境 App" })).toBeTruthy();
});

it("ignores a hidden editor read and retains the editor draft loaded after reopening", async () => {
  let finish!: (value: Response) => void;
  const handler = fetchSettings.getMockImplementation()!;
  let delayed = true;
  fetchSettings.mockImplementation((input, init) => {
    if (new URL(input).searchParams.has("config_path") && delayed) {
      delayed = false;
      return new Promise<Response>(resolve => { finish = resolve; });
    }
    return handler(input, init);
  });
  const view = render(<SourceEnvironmentsTab />);
  const create = await screen.findByRole("button", { name: "创建项目环境 App" });
  await waitFor(() => expect(create).toHaveProperty("disabled", false));
  fireEvent.click(create);
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  view.rerender(<SourceEnvironmentsTab active={false} />);
  view.rerender(<SourceEnvironmentsTab active />);
  const reopen = await screen.findByRole("button", { name: "创建本地环境" });
  expect(reopen.getAttribute("data-primary")).toBe("true");
  fireEvent.click(reopen);
  const input = await screen.findByRole("textbox", { name: "环境名称" });
  fireEvent.change(input, { target: { value: "New draft" } });
  await act(async () => finish(response({ ...saved, environment: { version: 1, name: "Late document", setup: { script: "" }, cleanup: { script: "" }, actions: [] } })));
  expect(screen.getByRole("textbox", { name: "环境名称" })).toHaveProperty("value", "New draft");
});


it("keeps a pending save locked through hiding and reopening the editor", async () => {
  const handler = fetchSettings.getMockImplementation()!;
  let finishSave!: () => void;
  fetchSettings.mockImplementation((input, init) => {
    if (init?.method === "PUT" && !new URL(input).pathname.endsWith("/selection")) {
      return new Promise<Response>(resolve => { finishSave = () => resolve(handler(input, init)); });
    }
    return handler(input, init);
  });
  const view = render(<SourceEnvironmentsTab />);
  await createEnvironment();
  fireEvent.change(screen.getByRole("textbox", { name: "设置脚本 · default" }), { target: { value: "authored setup" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  view.rerender(<SourceEnvironmentsTab active={false} />);
  view.rerender(<SourceEnvironmentsTab active />);
  expect(screen.getByRole("textbox", { name: "设置脚本 · default" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "正在保存…" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("textbox", { name: "设置脚本 · default" })).toHaveProperty("value", "authored setup");
  await act(async () => finishSave());
  await screen.findByRole("button", { name: "编辑环境 App" });
  expect(fetchSettings.mock.calls.filter(([input, init]) => init?.method === "PUT" && !new URL(input).pathname.endsWith("/selection"))).toHaveLength(1);
  expect(useAppStore.getState().draft).toBe("untouched conversation draft");
});

it("FE-LOCAL-ENVIRONMENT-NO-CHANGES-SAVE disables Save for unchanged saved environments and re-enables on edits", async () => {
  saved = {
    config_path: path,
    revision: "rev-1",
    environment: { version: 1, name: "Existing Env", setup: { script: "npm ci" }, cleanup: { script: "echo clean" }, actions: [] },
  };
  render(<SourceEnvironmentsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "查看环境 Existing Env" }));
  fireEvent.click(await screen.findByRole("button", { name: "编辑环境 Existing Env" }));
  const saveButton = await screen.findByRole("button", { name: "保存" }) as HTMLButtonElement;
  expect(saveButton.disabled).toBe(true);
  expect(saveButton.title).toBe("没有可保存更改");
  expect(screen.getByRole("status").textContent).toBe("没有可保存更改");

  const nameInput = screen.getByRole("textbox", { name: "环境名称" }) as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "Existing Env Modified" } });
  expect(saveButton.disabled).toBe(false);
  expect(screen.queryByText("没有可保存更改")).toBeNull();

  // Switching script tabs and reverting to original value disables Save again
  fireEvent.click(within(screen.getByRole("tablist", { name: "设置脚本" })).getByRole("tab", { name: "Linux" }));
  fireEvent.change(nameInput, { target: { value: "Existing Env" } });
  expect(saveButton.disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("没有可保存更改");
});

it("FE-LOCAL-ENVIRONMENT-UNSAVED-NAVIGATION confirms before leaving dirty edits on both breadcrumbs and discards cleanly", async () => {
  saved = {
    config_path: path,
    revision: "rev-1",
    environment: { version: 1, name: "Saved Env", setup: { script: "echo saved setup" }, cleanup: { script: "" }, actions: [] },
  };
  const view = render(<SourceEnvironmentsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "查看环境 Saved Env" }));
  fireEvent.click(await screen.findByRole("button", { name: "编辑环境 Saved Env" }));
  await screen.findByRole("heading", { name: "编辑本地环境" });

  // Unchanged navigation leaves immediately without dialog
  fireEvent.click(within(screen.getByRole("navigation", { name: "设置导航" })).getByRole("button", { name: "App" }));
  await screen.findByRole("button", { name: "编辑环境 Saved Env" });

  // Edit name and setup script, then click project breadcrumb -> keep editing retains draft
  fireEvent.click(screen.getByRole("button", { name: "编辑环境 Saved Env" }));
  await screen.findByRole("heading", { name: "编辑本地环境" });
  fireEvent.change(screen.getByRole("textbox", { name: "环境名称" }), { target: { value: "Unsaved Env" } });
  fireEvent.change(screen.getByRole("textbox", { name: "设置脚本 · default" }), { target: { value: "echo unsaved" } });
  fireEvent.click(within(screen.getByRole("navigation", { name: "设置导航" })).getByRole("button", { name: "App" }));
  const confirmKeep = await screen.findByRole("dialog", { name: "放弃更改？" });
  fireEvent.click(within(confirmKeep).getByRole("button", { name: "继续编辑" }));
  expect(screen.queryByRole("dialog", { name: "放弃更改？" })).toBeNull();
  expect((screen.getByRole("textbox", { name: "环境名称" }) as HTMLInputElement).value).toBe("Unsaved Env");
  expect((screen.getByRole("textbox", { name: "设置脚本 · default" }) as HTMLTextAreaElement).value).toBe("echo unsaved");

  // Click root "环境" breadcrumb -> Escape closes confirm and keeps editor open
  fireEvent.click(within(screen.getByRole("navigation", { name: "设置导航" })).getByRole("button", { name: "环境" }));
  const confirmEsc = await screen.findByRole("dialog", { name: "放弃更改？" });
  fireEvent.keyDown(confirmEsc, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "放弃更改？" })).toBeNull();
  expect((screen.getByRole("textbox", { name: "环境名称" }) as HTMLInputElement).value).toBe("Unsaved Env");

  // Confirm discard -> returns to projects list, and reopening reloads persisted disk values
  fireEvent.click(within(screen.getByRole("navigation", { name: "设置导航" })).getByRole("button", { name: "环境" }));
  const confirmDiscard = await screen.findByRole("dialog", { name: "放弃更改？" });
  fireEvent.click(within(confirmDiscard).getByRole("button", { name: "放弃更改" }));
  await screen.findByRole("button", { name: "查看环境 Saved Env" });
  view.rerender(<SourceEnvironmentsTab active />);
  fireEvent.click(await screen.findByRole("button", { name: "查看环境 Saved Env" }));
  fireEvent.click(await screen.findByRole("button", { name: "编辑环境 Saved Env" }));
  expect((await screen.findByRole("textbox", { name: "环境名称" }) as HTMLInputElement).value).toBe("Saved Env");
  expect((screen.getByRole("textbox", { name: "设置脚本 · default" }) as HTMLTextAreaElement).value).toBe("echo saved setup");
});

it("FE-LOCAL-ENVIRONMENT-CONFLICT-RECOVERY exposes reload action on 409 conflict and submits new revision afterwards", async () => {
  saved = {
    config_path: path,
    revision: "rev-initial",
    environment: { version: 1, name: "Env Disk", setup: { script: "echo v1" }, cleanup: { script: "" }, actions: [] },
  };
  const view = render(<SourceEnvironmentsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "查看环境 Env Disk" }));
  fireEvent.click(await screen.findByRole("button", { name: "编辑环境 Env Disk" }));
  const nameInput = await screen.findByRole("textbox", { name: "环境名称" }) as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "Env Local Conflict Draft" } });

  // External disk modification happens before Save
  saved = {
    config_path: path,
    revision: "rev-external-2",
    environment: { version: 1, name: "Env External Disk", setup: { script: "echo external" }, cleanup: { script: "" }, actions: [] },
  };
  saveFailure = true;
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect((await screen.findByRole("alert")).textContent).toBe("此环境文件已在外部被修改。继续重新读取将放弃当前未保存的编辑。");
  expect(nameInput.value).toBe("Env Local Conflict Draft");
  const reloadBtn = screen.getByRole("button", { name: "放弃编辑并重新读取" });
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();

  // Conflict state and draft persist across hiding/reopening Settings
  view.rerender(<SourceEnvironmentsTab active={false} />);
  view.rerender(<SourceEnvironmentsTab active />);
  expect((screen.getByRole("textbox", { name: "环境名称" }) as HTMLInputElement).value).toBe("Env Local Conflict Draft");
  expect(screen.getByRole("button", { name: "放弃编辑并重新读取" })).toBeTruthy();

  // Explicit discard/reload fetches new disk document + revision without leaving editor
  saveFailure = false;
  fireEvent.click(screen.getByRole("button", { name: "放弃编辑并重新读取" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "环境名称" }) as HTMLInputElement).value).toBe("Env External Disk"));
  expect((screen.getByRole("textbox", { name: "设置脚本 · default" }) as HTMLTextAreaElement).value).toBe("echo external");
  const saveAfterReload = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
  expect(saveAfterReload.disabled).toBe(true);

  fireEvent.change(screen.getByRole("textbox", { name: "环境名称" }), { target: { value: "Env Merged V3" } });
  expect(saveAfterReload.disabled).toBe(false);
  fireEvent.click(saveAfterReload);
  await screen.findByRole("heading", { name: "Env Merged V3" });
  const puts = fetchSettings.mock.calls.filter(([input, init]) => init?.method === "PUT" && !new URL(input).pathname.endsWith("/selection"));
  expect(puts).toHaveLength(2);
  expect(JSON.parse(puts[1][1].body)).toMatchObject({ expected_revision: "rev-external-2", environment: { name: "Env Merged V3" } });
});

it("guards script variables popover Escape against IME, defaultPrevented, and active modal traps, and restores trigger focus from body", async () => {
  function TrapModal() {
    const ref = useFocusTrap(true);
    return (
      <div ref={ref} role="dialog" aria-modal="true" aria-label="External modal" tabIndex={-1}>
        <input aria-label="Trap input" />
      </div>
    );
  }
  const view = render(<SourceEnvironmentsTab />);
  await createEnvironment();
  const textarea = screen.getByRole("textbox", { name: "设置脚本 · default" });
  const varsButton = screen.getByRole("button", { name: "变量" });
  fireEvent.click(varsButton);
  expect(screen.getByRole("dialog", { name: "设置脚本环境变量" })).toBeTruthy();

  // IME composing Escape inside editor must not close popover or bubble to document
  const docSpy = vi.fn();
  document.addEventListener("keydown", docSpy);
  try {
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "Escape", isComposing: true });
    fireEvent.keyDown(textarea, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "设置脚本环境变量" })).toBeTruthy();
    expect(docSpy).not.toHaveBeenCalled();

    // defaultPrevented Escape must not close popover
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { textarea.dispatchEvent(prevented); });
    expect(screen.getByRole("dialog", { name: "设置脚本环境变量" })).toBeTruthy();

    // Active modal trap suppresses capture Escape from outside the editor
    view.rerender(
      <>
        <SourceEnvironmentsTab />
        <TrapModal />
      </>,
    );
    const trapInput = screen.getByLabelText("Trap input");
    trapInput.focus();
    fireEvent.keyDown(trapInput, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "设置脚本环境变量" })).toBeTruthy();

    // Closing from textarea keeps focus in textarea
    view.rerender(<SourceEnvironmentsTab />);
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "设置脚本环境变量" })).toBeNull();
    expect(document.activeElement).toBe(textarea);

    // Closing from document.body restores focus to varsButton
    fireEvent.click(varsButton);
    expect(screen.getByRole("dialog", { name: "设置脚本环境变量" })).toBeTruthy();
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "设置脚本环境变量" })).toBeNull();
    expect(document.activeElement).toBe(varsButton);
  } finally {
    document.removeEventListener("keydown", docSpy);
  }
});
