/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { SkillsMarketplace } from "./SkillsMarketplace";
import { sendClientCommand } from "../protocol/ws-outbox";
import { pushToast } from "./ToastContainer";
import { showConfirm } from "./DialogService";
import { useSkillSettings } from "./useSkillSettings";
import { handleCommandCatalogEvent } from "../chat/command-catalog-events";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../protocol/api", async original => ({
  ...await original<typeof import("../protocol/api")>(),
  apiBase: () => "http://test.local", authHeaders: (headers?: HeadersInit) => headers ?? {},
  LONG_HTTP_TIMEOUT_MS: 300_000, fetchWithTimeout: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
  errorMessageFromResponseText: (text: string, fallback: string) => text || fallback,
  pluginAssetResourceUrlWithToken: () => "",
  fetchDraftModelSelection: vi.fn(async (workspaceRoot: string) => ({ current_model: "fixture-model", model: "fixture-model", provider: "custom",
    available_models: ["fixture-model"], models_source: "configured", available_permission_modes: ["auto"],
    config_version: "fixture", config_cwd: workspaceRoot, feature_flags: {}, composer_commands: [] })),
}));
vi.mock("../desktop/runtime", () => ({ desktop: () => undefined, isDesktop: () => false, runtime: () => undefined, pickDirectory: vi.fn() }));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("./DialogService", () => ({ showAlert: vi.fn(), showConfirm: vi.fn(async () => true), showPrompt: vi.fn(async () => "C:/skills/local") }));

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const catalog = { skills: [{ name: "remote-review", title: "Remote Review", description: "Review repositories", shortDescription: "Review code", installed: false }], source_status: { openai_skills: { ok: true } } };

const docs = { name: "docs", display_name: "文档处理", description: "处理文档", source_level: "user", path: "C:/skills/docs/SKILL.md", default_prompt: "Use the document workflow" };
const internal = { name: "internal", display_name: "内部技能", description: "模型调用", source_level: "builtin", user_invocable: false, path: "C:/skills/internal/SKILL.md" };
let docsEnabled = true;
let docsInstalled = true;
const settingsPayload = (root = "C:/marketplace") => ({ skills: [...(docsInstalled ? [{ ...docs, enabled: docsEnabled, uninstall_name: "docs" }] : []), { ...internal, enabled: true }], plugin_skills: [], available_skills: docsInstalled && docsEnabled ? [docs, internal] : [internal], workspace_root: root });
const rawSkill = "---\nname: docs\ndescription: Actual document workflow\n---\n# Document workflow\n\nFull original Skill instructions.\n";
const duplicateImport = { detail: { resolution: "UPDATE_EXISTING", skill_name: "docs-extra", revision: "a".repeat(64) } };
const openSkill = async (name: string) => fireEvent.click((await screen.findAllByRole("button", { name: `查看技能详情 ${name}` }))[0]);
const openPublic = () => {
  fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
  fireEvent.click(screen.getByRole("menuitem", { name: "浏览公开技能" }));
};

describe("Plugins and skills workspace", () => {
  beforeEach(() => {
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills", skillsMarketplaceReturnTarget: "app", settingsOpen: false,
      leftSidebarWidth: 0, workingDirectory: "C:/marketplace", conversationId: "catalog-owner", activeConversationDraftId: null, draft: "Keep draft", availableSkills: [docs, internal],
      marketplaceSkills: [], selectedSkills: [], conversationWorkbenchStates: {}, conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {} });
    docsEnabled = true; docsInstalled = true;
    vi.mocked(sendClientCommand).mockImplementation(command => {
      if (command.type === "skills.list") {
        const store = useAppStore.getState(), root = command.workspace_root ?? store.workingDirectory;
        handleCommandCatalogEvent({ type: "skills.list", conversation_id: command.conversation_id ?? store.conversationId ?? "",
          workspace_root: root, skills: settingsPayload(root).available_skills });
      }
      return true;
    });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/skills/docs" && init?.method === "DELETE") { docsInstalled = false; return Promise.resolve(json({ removed: true })); }
      if (url.pathname === "/api/skills/settings") {
        if (init?.method === "PUT") docsEnabled = JSON.parse(String(init.body)).enabled;
        return Promise.resolve(json(settingsPayload(url.searchParams.get("workspace_root") || "C:/marketplace")));
      }
      if (url.pathname === "/api/skills/detail") return Promise.resolve(json({ ...docs, enabled: docsEnabled, content: "# Document workflow\n\nFull original Skill instructions.", raw_content: rawSkill }));
      if (url.pathname === "/api/skills/marketplace/remote-review") return Promise.resolve(json({ content: "# Remote Review\n\nRead the real review instructions.", raw_content: "---\nname: remote-review\n---\nRead the real review instructions." }));
      if (String(input).includes("/api/plugins/marketplaces")) return Promise.resolve(json({ marketplaces: [] }));
      if (String(input).split("?")[0].endsWith("/api/plugins")) return Promise.resolve(json({ plugins: [] }));
      return Promise.resolve(json(catalog));
    }));
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); localStorage.removeItem("minicode.skillCreatorPrefillShown"); });

  it("copies the complete Skill from its row and only reports success after the clipboard accepts it", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("Permission denied")).mockResolvedValueOnce(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      render(<SkillsMarketplace />);
      const copy = async () => {
        fireEvent.click((await screen.findAllByRole("button", { name: "更多操作 文档处理" }))[0]);
        fireEvent.click(screen.getByRole("menuitem", { name: "复制 Markdown" }));
      };
      await copy();
      await waitFor(() => expect(pushToast).toHaveBeenCalledWith("复制SKILL.md失败：Permission denied", "error", 3000));
      expect(pushToast).toHaveBeenCalledTimes(1);
      await copy();
      await waitFor(() => expect(pushToast).toHaveBeenCalledWith("已复制 SKILL.md", "success", 2000));
      expect(pushToast).toHaveBeenCalledTimes(2);
      expect(writeText.mock.calls).toEqual([[rawSkill], [rawSkill]]);
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("renders the sidebar-compatible page and authentic local source filters", async () => {
    render(<SkillsMarketplace />);
    expect(screen.getByRole("main", { name: "插件与技能" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await within(screen.getByRole("region", { name: "已安装技能" })).findByText("文档处理")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "个人", exact: true }));
    expect(within(screen.getByRole("region", { name: "个人技能" })).getByText("文档处理")).toBeTruthy();
  });
  it("UI13-06: always renders the Recommended tab and auto-loads the public directory on entry", async () => {
    render(<SkillsMarketplace />);
    expect(screen.getByRole("button", { name: "推荐", exact: true })).toBeTruthy();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/api/skills/marketplace"), expect.anything()));
    expect(await screen.findByRole("button", { name: "安装技能 remote-review" })).toBeTruthy();
  });
  it("retires an in-flight public catalog read when the page hides", async () => {
    let finish!: (value: Response) => void;
    let catalogReads = 0;
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/skills/marketplace") {
        catalogReads++;
        return catalogReads === 1 ? new Promise<Response>(resolve => { finish = resolve; }) : Promise.resolve(json(catalog));
      }
      return originalFetch(input, init);
    }));
    render(<SkillsMarketplace />);
    await screen.findAllByRole("button", { name: "查看技能详情 docs" });
    const signal = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/api/skills/marketplace"))![1]!.signal as AbortSignal;
    act(() => useAppStore.setState({ skillsMarketplaceOpen: false }));
    expect(signal.aborted).toBe(true);
    await act(async () => finish(json({ ...catalog, skills: [{ ...catalog.skills[0], name: "obsolete" }] })));
    expect(useAppStore.getState().marketplaceSkills).toEqual([]);
    act(() => useAppStore.setState({ skillsMarketplaceOpen: true }));
    await screen.findByRole("button", { name: "安装技能 remote-review" });
    expect(catalogReads).toBe(2);
  });
  it("opens complete row details and keeps the Add menu state separate from row actions", async () => {
    render(<SkillsMarketplace />);
    await openSkill("docs");
    const detail = screen.getByRole("dialog", { name: "文档处理" });
    expect(await within(detail).findByText("Full original Skill instructions.")).toBeTruthy();
    fireEvent.click(within(detail).getByRole("button", { name: "关闭技能详情" }));
    expect(screen.getByRole("button", { name: "添加", exact: true }).getAttribute("aria-expanded")).toBe("false");
  });
  it("keeps Escape scoped to the skill detail when a dismissed notification leaves focus on the document", async () => {
    render(<SkillsMarketplace />);
    await openSkill("docs");
    const detail = screen.getByRole("dialog", { name: "文档处理" });
    fireEvent.click(within(detail).getByRole("button", { name: "更多操作" }));
    expect(await screen.findByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(detail, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "文档处理" })).toBe(detail);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  });

  it("takes a selected skill to the composer even when opened from settings over a maximized editor", async () => {
    useAppStore.setState({ skillsMarketplaceReturnTarget: "settings", panelSlots: [
      { id: "chat", kind: "chat", focused: false }, { id: "editor", kind: "editor", focused: true, maximized: true },
    ] });
    const focus = vi.fn();
    window.addEventListener("composer:focus", focus, { once: true });
    render(<SkillsMarketplace />);
    await openSkill("docs");
    fireEvent.click(screen.getByRole("button", { name: "立即试用" }));
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(false);
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().selectedSkills[0].name).toBe("docs");
    expect(useAppStore.getState().conversationWorkbenchStates["catalog-owner"].draft).toBe("Keep draft");
    expect(useAppStore.getState().panelSlots.find((slot) => slot.id === "chat")?.focused).toBe(true);
    expect(useAppStore.getState().panelSlots.some((slot) => slot.maximized)).toBe(false);
    await waitFor(() => expect(focus).toHaveBeenCalledOnce());
  });
  it("displays the remote catalog and installs through the real skill API contract", async () => {
    render(<SkillsMarketplace />);
    openPublic();
    fireEvent.click(await screen.findByRole("button", { name: "安装技能 remote-review" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/skills/install", expect.objectContaining({ method: "POST", body: JSON.stringify({ skill_name: "remote-review" }) })));
    expect(sendClientCommand).toHaveBeenCalledWith(expect.objectContaining({ type: "skills.list" }), { silent: true });
  });
  it("opens the public Skill's actual instructions before installation", async () => {
    render(<SkillsMarketplace />);
    openPublic();
    fireEvent.click(await screen.findByRole("button", { name: "查看公开技能详情 remote-review" }));
    const detail = screen.getByRole("dialog", { name: "Remote Review" });
    expect(await within(detail).findByText("Read the real review instructions.")).toBeTruthy();
    const title = within(detail).getByRole("heading", { level: 2, name: "Remote Review" });
    expect(within(detail).getByText("Review code")).toBeTruthy();
    expect(within(title).getByText("Skill")).toBeTruthy();
    expect(within(title).queryByText("已禁用")).toBeNull();
    expect(within(detail).queryByRole("switch")).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "安装", exact: true }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/skills/install", expect.objectContaining({ method: "POST", body: JSON.stringify({ skill_name: "remote-review" }) })));
  });
  it("keeps installed skills usable when the public catalog fails", async () => {
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => String(input).includes("/api/skills/marketplace") ? Promise.resolve(json({ detail: "offline" }, 503)) : originalFetch(input, init)));
    render(<SkillsMarketplace />);
    openPublic();
    await screen.findByRole("alert");
    await openSkill("docs");
    fireEvent.click(screen.getByRole("button", { name: "立即试用" }));
    expect(useAppStore.getState().selectedSkills).toEqual([expect.objectContaining({ name: "docs", path: "C:/skills/docs/SKILL.md" })]);
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(false);
  });
  it("honors user_invocable and removes only personal skills", async () => {
    render(<SkillsMarketplace />);
    await openSkill("internal");
    expect((screen.getByRole("button", { name: "立即试用" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "卸载", exact: true })).toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
    await openSkill("docs");
    fireEvent.click(screen.getByRole("button", { name: "卸载", exact: true }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/skills/docs", expect.objectContaining({ method: "DELETE" })));
  });

  it("uninstalls owned Skill details by the backend directory identity and clears catalog installation state", async () => {
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === "DELETE") { docsInstalled = false; return Promise.resolve(json({ removed: true })); }
      if (url.pathname === "/api/skills/settings") return Promise.resolve(json({ ...settingsPayload(),
        skills: docsInstalled ? [{ ...docs, enabled: true, uninstall_name: "actual-directory" }] : [] }));
      return originalFetch(input, init);
    }));
    useAppStore.setState({ marketplaceSkills: [{ name: "actual-directory", title: "Actual directory", description: "Installed workflow", triggers: [], installed: true }] });
    render(<SkillsMarketplace />);
    await openSkill("docs");
    const dialog = screen.getByRole("dialog", { name: "文档处理" });
    await within(dialog).findByText("Full original Skill instructions.");
    fireEvent.click(await within(dialog).findByRole("button", { name: "卸载", exact: true }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/skills/actual-directory", expect.objectContaining({ method: "DELETE" })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "查看技能详情 docs" })).toBeNull();
    expect(pushToast).toHaveBeenCalledWith("文档处理 技能已卸载", "success");
    expect(useAppStore.getState().marketplaceSkills[0].installed).toBe(false);
    expect(useAppStore.getState().availableSkills.map(skill => skill.name)).toEqual(["internal"]);
    expect(useAppStore.getState().draft).toBe("Keep draft");
  });

  it("keeps external user roots readable without Uninstall in either the detail or row menu", async () => {
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/skills/settings"
      ? Promise.resolve(json({ ...settingsPayload(), skills: [{ ...docs, enabled: true, uninstall_name: null }] })) : originalFetch(input, init)));
    render(<SkillsMarketplace />);
    await openSkill("docs");
    const dialog = screen.getByRole("dialog", { name: "文档处理" });
    await within(dialog).findByText("Full original Skill instructions.");
    expect(within(dialog).queryByRole("button", { name: "卸载", exact: true })).toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" });
  });
  it("keeps Add open through the opening pointer click and toggles it on the next press", async () => {
    render(<SkillsMarketplace />);
    await screen.findAllByRole("button", { name: "查看技能详情 docs" });
    const add = screen.getByRole("button", { name: "添加", exact: true });
    fireEvent.pointerDown(add, { button: 2 });
    fireEvent.pointerDown(add, { button: 0, ctrlKey: true });
    expect(screen.queryByRole("menu")).toBeNull();

    // A real pointer sequence opens before click. A click-only test misses the window dismissal.
    expect(fireEvent.pointerDown(add, { button: 0 })).toBe(false);
    const menu = screen.getByRole("menu", { name: "添加" });
    expect(document.activeElement).toBe(menu);
    expect(add.getAttribute("aria-controls")).toBe(menu.id);
    fireEvent.pointerUp(add);
    fireEvent.click(add, { detail: 1 });
    expect(add.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menu")).toBe(menu);

    fireEvent.pointerDown(add, { button: 0 });
    fireEvent.pointerUp(add);
    fireEvent.click(add, { detail: 1 });
    expect(add.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  });

  it("opens all three Skills actions from the compact Add disclosure icon", async () => {
    render(<SkillsMarketplace />);
    await screen.findAllByRole("button", { name: "查看技能详情 docs" });
    const add = screen.getByRole("button", { name: "添加", exact: true });
    const icon = add.querySelector("svg")!;
    expect(icon.getAttribute("data-source-icon")).toBe("appearance-disclosure-down-16");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    fireEvent.pointerDown(icon, { button: 0 });
    fireEvent.pointerUp(icon);
    fireEvent.click(icon, { detail: 1 });
    const menu = screen.getByRole("menu", { name: "添加" });
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual([
      "创建技能", "导入本地技能", "浏览公开技能",
    ]);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(document.activeElement).toBe(add);
  });

  it.each(["Enter", " ", "ArrowDown"])("opens Add with %j, skips disabled creation and restores focus on Escape", async key => {
    render(<SkillsMarketplace />);
    await screen.findAllByRole("button", { name: "查看技能详情 docs" });
    const add = screen.getByRole("button", { name: "添加", exact: true });
    add.focus();
    fireEvent.keyDown(add, { key, isComposing: true });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(fireEvent.keyDown(add, { key })).toBe(false);
    const first = screen.getByRole("menuitem", { name: "导入本地技能" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    const last = screen.getByRole("menuitem", { name: "浏览公开技能" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(add);
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  });

  it("dismisses Add on an outside click and forgets the menu when switching away from Skills", async () => {
    render(<SkillsMarketplace />);
    await screen.findAllByRole("button", { name: "查看技能详情 docs" });
    const add = screen.getByRole("button", { name: "添加", exact: true });
    fireEvent.click(add);
    fireEvent.click(screen.getByRole("textbox", { name: "搜索技能" }));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(add);
    expect(screen.getByRole("menu")).toBeTruthy();
    act(() => useAppStore.setState({ skillsMarketplaceTab: "plugins" }));
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => useAppStore.setState({ skillsMarketplaceTab: "skills" }));
    expect(add.getAttribute("aria-expanded")).toBe("false");
  });

  it("supports the add menu and web-host local imports", async () => {
    render(<SkillsMarketplace />);
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    expect(screen.queryByRole("menuitem", { name: "录制技能" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "导入本地技能" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/skills/import", expect.objectContaining({ body: JSON.stringify({ source_path: "C:/skills/local" }) })));
  });
  it.each(["cancel", "legacy", "changed", "switch tabs"])("never deletes a skill on an import conflict (%s)", async scenario => {
    const originalFetch = fetch;
    let imports = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/api/skills/import")) return originalFetch(input, init);
      imports++;
      if (scenario === "legacy") return Promise.resolve(new Response("Skill 'docs' already exists", { status: 409 }));
      return Promise.resolve(imports === 1 ? json(duplicateImport, 409) : new Response("Skill changed", { status: 409 }));
    }));
    if (scenario === "cancel") vi.mocked(showConfirm).mockResolvedValueOnce(false);
    if (scenario === "switch tabs") vi.mocked(showConfirm).mockImplementationOnce(async () => {
      useAppStore.setState({ skillsMarketplaceTab: "plugins" });
      return true;
    });
    render(<SkillsMarketplace />);
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "导入本地技能" }));
    if (scenario === "legacy" || scenario === "changed") {
      await waitFor(() => expect(pushToast).toHaveBeenCalledWith(scenario === "legacy" ? "Skill 'docs' already exists" : "Skill changed", "error"));
    } else await waitFor(() => expect(showConfirm).toHaveBeenCalled());
    expect(imports).toBe(scenario === "changed" ? 2 : 1);
    expect(showConfirm).toHaveBeenCalledTimes(scenario === "legacy" ? 0 : 1);
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    expect(pushToast).not.toHaveBeenCalledWith("已导入本地技能", "success");
  });
  it("preserves query and an in-flight installation across tab switches and page hiding", async () => {
    let finish!: (response: Response) => void;
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("/api/skills/install")
      ? new Promise<Response>(resolve => { finish = resolve; }) : originalFetch(input, init)));
    render(<SkillsMarketplace />);
    openPublic();
    const install = await screen.findByRole("button", { name: "安装技能 remote-review" });
    fireEvent.change(screen.getByRole("textbox", { name: "搜索技能" }), { target: { value: "Review" } });
    fireEvent.click(install);
    fireEvent.click(screen.getByRole("tab", { name: "插件", exact: true }));
    act(() => useAppStore.setState({ skillsMarketplaceOpen: false }));
    await act(async () => finish(json({ installed: true })));
    expect(pushToast).toHaveBeenCalledWith("已安装技能：remote-review", "success");
    act(() => useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills" }));
    expect((screen.getByRole("textbox", { name: "搜索技能" }) as HTMLInputElement).value).toBe("Review");
  });
  it("navigates product tabs with arrows and returns to the correct settings page", () => {
    useAppStore.setState({ skillsMarketplaceReturnTarget: "settings" });
    render(<SkillsMarketplace />);
    fireEvent.keyDown(screen.getByRole("tab", { name: "技能", exact: true }), { key: "ArrowLeft" });
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
    fireEvent.click(screen.getByRole("button", { name: "返回插件设置" }));
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(useAppStore.getState().settingsTab).toBe("plugins");
  });

  it("keeps the installed overview while filtering the source group", async () => {
    render(<SkillsMarketplace />);
    expect(await within(screen.getByRole("region", { name: "已安装技能" })).findByRole("button", { name: "查看技能详情 internal" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "系统", exact: true }));
    expect(within(screen.getByRole("region", { name: "系统技能" })).getByRole("button", { name: "查看技能详情 internal" })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "已安装技能" })).getByRole("button", { name: "查看技能详情 docs" })).toBeTruthy();
  });

  it("uses the directory inventory for a new draft and expands the overview and project group independently", async () => {
    const project = Array.from({ length: 8 }, (_, index) => ({ name: `project-${index}`, display_name: `Project ${index}`,
      description: `Project workflow ${index}`, path: `C:/Other/.agents/skills/${index}/SKILL.md`, source_level: "workspace", enabled: true,
      catalog_scope: { workspace_root: "C:/Other", group_id: "C:/Other", group_name: "Other" } }));
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/skills/settings"
      ? Promise.resolve(json({ ...settingsPayload(), skills: [...settingsPayload().skills, ...project] })) : originalFetch(input, init)));
    useAppStore.setState({ activeConversationDraftId: "new-draft", availableSkills: [] });
    render(<SkillsMarketplace />);
    const overview = screen.getByRole("region", { name: "已安装技能" });
    await within(overview).findByRole("button", { name: "查看技能详情 project-0" });
    expect(within(overview).getAllByRole("article")).toHaveLength(6);
    fireEvent.click(within(overview).getByRole("button", { name: /^查看(?!技能详情)/ }));
    expect(within(overview).getAllByRole("article")).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "Other", exact: true }));
    const group = screen.getByRole("region", { name: "Other技能" });
    expect(within(group).getAllByRole("article")).toHaveLength(6);
    fireEvent.click(within(group).getByRole("button", { name: /^查看(?!技能详情)/ }));
    expect(within(group).getAllByRole("article")).toHaveLength(8);
    expect(within(overview).getAllByRole("article")).toHaveLength(10);
  });

  it("opens a new skill creation draft while retaining the original draft", async () => {
    const creator = { name: "skill-creator", description: "Create a skill", source_level: "builtin", enabled: true,
      path: "C:/builtin/skill-creator/SKILL.md" };
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/skills/settings"
      ? Promise.resolve(json({ ...settingsPayload(), skills: [...settingsPayload().skills, creator] })) : originalFetch(input, init)));
    useAppStore.setState({ conversationId: null, activeConversationDraftId: null, draft: "", appMode: "code" });
    const oldId = useAppStore.getState().startConversationDraft({ workspaceRoot: "C:/marketplace", bindWorkspace: true, appMode: "code" });
    useAppStore.getState().setDraft("Do not replace this draft");
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills" });
    render(<SkillsMarketplace />);
    await screen.findAllByRole("button", { name: "查看技能详情 skill-creator" });
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "创建技能" }));
    const state = useAppStore.getState();
    expect(state.activeConversationDraftId).not.toBe(oldId);
    expect(state.selectedSkills).toEqual([expect.objectContaining({ name: "skill-creator", path: creator.path })]);
    expect(state.draft).toBe("help me create a skill");
    expect(vi.mocked(sendClientCommand).mock.calls.some(([command]) => command.type === "user_message")).toBe(false);
    act(() => useAppStore.getState().selectConversationDraft(oldId));
    expect(useAppStore.getState().draft).toBe("Do not replace this draft");
  });

  it("reads and toggles another project's skill using that project's scope", async () => {
    let enabled = false;
    const project = { name: "other-review", description: "Other project", source_level: "workspace", enabled,
      path: "C:/Other/.agents/skills/review/SKILL.md", catalog_scope: { workspace_root: "C:/Other", group_id: "C:/Other", group_name: "Other" } };
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/skills/detail") {
        expect(url.searchParams.get("workspace_root")).toBe("C:/Other");
        return Promise.resolve(json({ content: "Other instructions", raw_content: "Other instructions" }));
      }
      if (url.pathname === "/api/skills/settings") {
        if (init?.method === "PUT") {
          expect(JSON.parse(String(init.body))).toEqual({ path: project.path, enabled: true, workspace_root: "C:/Other" });
          enabled = true;
        }
        return Promise.resolve(json({ ...settingsPayload(), skills: [...settingsPayload().skills, { ...project, enabled }] }));
      }
      return originalFetch(input, init);
    }));
    render(<SkillsMarketplace />);
    await openSkill("other-review");
    const detail = screen.getByRole("dialog", { name: "other-review" });
    await within(detail).findByText("Other instructions");
    fireEvent.click(within(detail).getByRole("switch", { name: "启用 other-review" }));
    await waitFor(() => expect(within(detail).getByRole("switch", { name: "停用 other-review" })).toBeTruthy());
    expect(useAppStore.getState().draft).toBe("Keep draft");
  });

  it("opens the complete installed Skill body and keeps list filters", async () => {
    render(<SkillsMarketplace />);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索技能" }), { target: { value: "文档" } });
    fireEvent.click(await screen.findByRole("button", { name: "查看技能详情 docs" }));
    const detail = screen.getByRole("dialog", { name: "文档处理" });
    expect(await within(detail).findByText("Full original Skill instructions.")).toBeTruthy();
    expect(within(detail).getByRole("button", { name: "立即试用" })).toBeTruthy();
    expect(within(detail).getByRole("button", { name: "更多操作" })).toBeTruthy();
    fireEvent.keyDown(detail, { key: "Escape" });
    expect(screen.getByRole("textbox", { name: "搜索技能" })).toHaveProperty("value", "文档");
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  });

  it("keeps a disabled installed user Skill readable and re-enableable before Try now", async () => {
    docsEnabled = false;
    useAppStore.setState({ availableSkills: [internal] });
    render(<SkillsMarketplace />);
    await openSkill("docs");
    const detail = screen.getByRole("dialog", { name: "文档处理" });
    expect(await within(detail).findByText("Full original Skill instructions.")).toBeTruthy();
    const title = within(detail).getByRole("heading", { level: 2, name: "文档处理" });
    expect(Array.from(title.children, child => child.textContent)).toEqual(["文档处理", "已禁用", "Skill"]);
    expect((within(detail).getByRole("button", { name: "立即试用" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(detail).getByRole("switch", { name: "启用 文档处理" }));
    await waitFor(() => expect((within(detail).getByRole("button", { name: "立即试用" }) as HTMLButtonElement).disabled).toBe(false));
    expect(Array.from(title.children, child => child.textContent)).toEqual(["文档处理", "Skill"]);
    expect(pushToast).toHaveBeenCalledWith("文档处理 技能已启用", "success");
    fireEvent.click(within(detail).getByRole("button", { name: "立即试用" }));
    expect(useAppStore.getState().selectedSkills).toMatchObject([{ name: "docs", path: docs.path }]);
    expect(useAppStore.getState().draft).toBe("Use the document workflow");
    expect(useAppStore.getState().conversationWorkbenchStates["catalog-owner"].draft).toBe("Keep draft");
    expect(vi.mocked(sendClientCommand).mock.calls.some(([command]) => command.type === "user_message")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the card summary as the catalog description when the full instructions arrive", async () => {
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname !== "/api/skills/settings") return originalFetch(input, init);
      const payload = settingsPayload();
      return Promise.resolve(json({ ...payload, skills: [{ ...docs, enabled: true, short_description: "文档摘要" }] }));
    }));
    render(<SkillsMarketplace />);
    await openSkill("docs");
    const detail = screen.getByRole("dialog", { name: "文档处理" });
    await within(detail).findByText("Full original Skill instructions.");
    expect(screen.getByRole("dialog", { name: "文档处理", description: "文档摘要" })).toBe(detail);
  });

  it("localizes the disabled badge without changing the catalog heading's accessible name", async () => {
    docsEnabled = false;
    render(<LanguageProvider locale="en-US"><SkillsMarketplace /></LanguageProvider>);
    fireEvent.click((await screen.findAllByRole("button", { name: "View skill details docs" }))[0]);
    const dialog = screen.getByRole("dialog", { name: "文档处理" });
    const title = within(dialog).getByRole("heading", { name: "文档处理", level: 2 });
    expect(within(title).getByText("Disabled")).toBeTruthy();
    expect(within(title).getByText("Skill")).toBeTruthy();
  });

  it.each([true, false])("reports a disabled Skill only after verifying the refreshed inventory (applied=%s)", async applied => {
    const originalFetch = fetch;
    let finish!: () => void;
    let committed = false;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname !== "/api/skills/settings") return originalFetch(input, init);
      if (init?.method === "PUT") { committed = true; return Promise.resolve(json({})); }
      if (!committed) return originalFetch(input, init);
      return new Promise<Response>(resolve => { finish = () => { docsEnabled = !applied; resolve(json(settingsPayload())); }; });
    }));
    render(<SkillsMarketplace />);
    fireEvent.click((await screen.findAllByRole("switch", { name: "停用 文档处理" }))[0]);
    await waitFor(() => expect(finish).toBeDefined());
    expect(pushToast).not.toHaveBeenCalled();
    await act(async () => finish());
    if (applied) expect(pushToast).toHaveBeenCalledWith("文档处理 技能已禁用", "success");
    else expect(pushToast).toHaveBeenCalledWith("技能设置已保存，但当前配置尚未生效。", "warning");
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it.each(["install", "import"] as const)("rebuilds both current consumers after a pending global %s and holds the button through its real read", async kind => {
    let finishWrite!: (value: Response) => void;
    let committed = false, writes = 0;
    const finishReads: ((value: Response) => void)[] = [];
    const reads: string[] = [];
    const installed = { name: "remote-review", description: "Installed instructions", path: "C:/skills/remote-review/SKILL.md", source_level: "user", enabled: true, uninstall_name: "remote-review" };
    const currentPayload = (root: string) => ({ ...settingsPayload(root),
      skills: [...settingsPayload(root).skills, ...(committed ? [installed] : [])],
      available_skills: [...settingsPayload(root).available_skills, ...(committed ? [installed] : []), { name: root + "-local", description: "Current project", path: root + "/local/SKILL.md" }] });
    vi.mocked(sendClientCommand).mockImplementation(command => {
      if (command.type === "skills.list") {
        const store = useAppStore.getState(), root = command.workspace_root ?? store.workingDirectory;
        handleCommandCatalogEvent({ type: "skills.list", conversation_id: command.conversation_id ?? store.conversationId ?? "",
          workspace_root: root, skills: currentPayload(root).available_skills });
      }
      return true;
    });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === "POST" && url.pathname === `/api/skills/${kind}`) { writes++; return new Promise<Response>(resolve => { finishWrite = resolve; }); }
      if (url.pathname === "/api/skills/settings") {
        const root = url.searchParams.get("workspace_root")!; reads.push(root);
        return committed ? new Promise<Response>(resolve => finishReads.push(resolve)) : Promise.resolve(json(currentPayload(root)));
      }
      if (url.pathname === "/api/skills/marketplace") return Promise.resolve(json({ ...catalog, skills: catalog.skills.map(skill => ({ ...skill, installed: committed })) }));
      if (url.pathname === "/api/plugins/marketplaces") return Promise.resolve(json({ marketplaces: [] }));
      if (url.pathname === "/api/plugins") return Promise.resolve(json({ plugins: [] }));
      return Promise.resolve(json({}));
    }));
    render(<SkillsMarketplace />);
    const sibling = renderHook(() => useSkillSettings(true));
    await waitFor(() => expect(sibling.result.current.skills).toHaveLength(2));
    let button: HTMLElement;
    if (kind === "install") {
      openPublic();
      button = await screen.findByRole("button", { name: "安装技能 remote-review" });
      fireEvent.click(button);
    } else {
      button = screen.getByRole("button", { name: "添加", exact: true });
      fireEvent.click(button); fireEvent.click(screen.getByRole("menuitem", { name: "导入本地技能" }));
    }
    await waitFor(() => expect(writes).toBe(1));
    act(() => useAppStore.setState({ workingDirectory: "C:/B", conversationId: "catalog-b" }));
    await waitFor(() => expect(reads.filter(root => root === "C:/B")).toHaveLength(2));
    const aReads = reads.filter(root => root === "C:/marketplace").length;
    committed = true;
    await act(async () => finishWrite(json({ installed: true })));
    await waitFor(() => expect(finishReads).toHaveLength(2));
    expect(button).toHaveProperty("disabled", true);
    fireEvent.click(button); expect(writes).toBe(1);
    await act(async () => { for (const finish of finishReads) finish(json(currentPayload("C:/B"))); });
    await waitFor(() => expect(sibling.result.current.skills.some(skill => skill.path === installed.path)).toBe(true));
    expect((await screen.findAllByRole("button", { name: "查看技能详情 remote-review" })).length).toBeGreaterThan(0);
    expect(reads.filter(root => root === "C:/B")).toHaveLength(4);
    expect(reads.filter(root => root === "C:/marketplace")).toHaveLength(aReads);
    expect(useAppStore.getState().availableSkills.some(skill => skill.name === "C:/B-local")).toBe(true);
    expect(useAppStore.getState().draft).toBe("Keep draft");
    expect(vi.mocked(sendClientCommand).mock.calls.filter(([command]) => command.type === "skills.list" && command.workspace_root === "C:/B")).toHaveLength(1);
    expect(writes).toBe(1);
  });

  it("localizes SkillsMarketplace controls in English and updates open menus, expand toggles, and errors dynamically on locale switch while retaining state", async () => {
    const manySkills = Array.from({ length: 8 }, (_, index) => ({
      name: `skill-${index + 1}`,
      display_name: `RawSkill ${index + 1}`,
      description: `Upstream original description ${index + 1}`,
      source_level: index === 0 ? "user" : "builtin",
      path: `C:/skills/skill-${index + 1}/SKILL.md`,
      enabled: index !== 0,
    }));
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/skills/settings") {
        return Promise.resolve(json({
          skills: manySkills,
          plugin_skills: [],
          available_skills: manySkills,
          workspace_root: "C:/marketplace",
        }));
      }
      if (url.pathname === "/api/skills/marketplace") {
        return Promise.resolve(json({
          skills: [{ name: "remote-review", title: "Remote Review", description: "Vendor review prose", installed: false }],
          source_status: { openai_skills: { ok: false, error: "upstream 503" } },
        }));
      }
      return originalFetch(input, init);
    }));

    const view = render(<LanguageProvider locale="en-US"><SkillsMarketplace /></LanguageProvider>);
    expect(screen.getByRole("main", { name: "Plugins and skills" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Skills", exact: true })).toBeTruthy();
    expect(screen.getByText("Extend MiniCode with task-specific skills")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Search skills" }).getAttribute("placeholder")).toBe("Search skills");
    expect(screen.getByRole("button", { name: "Refresh skills" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skill settings" })).toBeTruthy();
    expect((await screen.findAllByText("Disabled")).length).toBeGreaterThanOrEqual(1);
    const installedRegion = screen.getByRole("region", { name: "Installed skills" });
    const personalRegion = screen.getByRole("region", { name: "Personal skills" });
    expect(installedRegion.textContent).toContain("Disabled");
    expect(installedRegion.textContent).toContain("RawSkill 1");
    expect(installedRegion.textContent).toContain("Upstream original description 1");
    expect(personalRegion.textContent).toContain("RawSkill 1");

    fireEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    expect(screen.getByRole("menuitem", { name: "Create skill" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Import local skill" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Browse public skills" })).toBeTruthy();

    // Open menu updates immediately across locale switches while retaining open state and draft.
    view.rerender(<LanguageProvider locale="zh-CN"><SkillsMarketplace /></LanguageProvider>);
    expect(screen.getByRole("main", { name: "插件与技能" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "技能", exact: true })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "创建技能" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "浏览公开技能" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "浏览公开技能" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("OpenAI 技能目录暂不可用：upstream 503"));
    expect(screen.getByRole("button", { name: "安装技能 remote-review" }).textContent).toBe("安装");

    fireEvent.change(screen.getByRole("textbox", { name: "搜索技能" }), { target: { value: "RawSkill" } });
    view.rerender(<LanguageProvider locale="en-US"><SkillsMarketplace /></LanguageProvider>);
    expect((screen.getByRole("textbox", { name: "Search skills" }) as HTMLInputElement).value).toBe("RawSkill");
    expect(screen.getByRole("region", { name: "Skill search results" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Public skills" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("OpenAI skill directory is temporarily unavailable: upstream 503");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Install skill remote-review" }).textContent).toBe("Install");
    const expandButton = screen.getByRole("button", { name: /See RawSkill 7, RawSkill 8/ });
    fireEvent.click(expandButton);
    expect(screen.getByRole("button", { name: "Collapse" })).toBeTruthy();
    view.rerender(<LanguageProvider locale="zh-CN"><SkillsMarketplace /></LanguageProvider>);
    expect(screen.getByRole("button", { name: "收起" })).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("Keep draft");
  });

  it("UI13-06 & W11UI-27: renders inline switches/menus, keeps scope tabs during search with clear button, surfaces SKILL.md errors & shadowed conflicts, and confirms 409 import overwrite", async () => {
    const workspaceDocs = {
      ...docs,
      source_level: "workspace",
      path: "C:/project/.minicode/skills/docs/SKILL.md",
      catalog_scope: { workspace_root: "C:/project", group_id: "proj-a", group_name: "Project A" },
    };
    let importCalls = 0;
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/skills/settings") {
        return Promise.resolve(json({
          skills: [
            { ...workspaceDocs, enabled: true },
            { ...docs, enabled: true, uninstall_name: "docs" },
          ],
          plugin_skills: [],
          available_skills: [workspaceDocs],
          workspace_root: "C:/project",
          errors: [{ path: "C:/project/.minicode/skills/broken/SKILL.md", message: "Invalid YAML frontmatter" }],
        }));
      }
      if (url.pathname === "/api/skills/import" && init?.method === "POST") {
        importCalls += 1;
        if (importCalls === 1) return Promise.resolve(json(duplicateImport, 409));
        return Promise.resolve(json({ imported: true }));
      }
      return originalFetch(input, init);
    }));

    render(<SkillsMarketplace />);
    expect(await screen.findByTestId("skills-discovery-errors")).toBeTruthy();
    expect(screen.getByTestId("skills-discovery-errors").textContent).toContain("Invalid YAML frontmatter");
    expect(screen.getByTestId("skills-shadowed-conflicts")).toBeTruthy();
    expect(screen.getAllByTestId("skill-override-badge-docs").length).toBeGreaterThan(0);

    // Inline switch & overflow menu exist on installed skill cards
    expect(screen.getAllByRole("switch", { name: /停用 文档处理/ }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole("button", { name: /更多操作 文档处理/ })[0]);
    expect(screen.getByRole("menuitem", { name: /复制 Markdown/ })).toBeTruthy();

    // Search keeps scope tabs mounted and provides one-click Clear
    const search = screen.getByRole("textbox", { name: "搜索技能" }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "docs" } });
    expect(screen.getByRole("group", { name: "技能来源" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("skills-search-clear"));
    expect(search.value).toBe("");

    // 409 conflict on local import prompts overwrite confirmation and retries
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "导入本地技能" }));
    await waitFor(() => expect(importCalls).toBe(2));
    expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("“docs-extra”"), danger: true }));
    expect(fetch).toHaveBeenCalledWith("http://test.local/api/skills/import", expect.objectContaining({
      method: "POST", body: JSON.stringify({ source_path: "C:/skills/local", expected_revision: duplicateImport.detail.revision }),
    }));
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  });

  it("keeps the return-to-settings button visible when left sidebar is open and returns to the original settings tab without losing draft state", () => {
    useAppStore.setState({
      leftSidebarWidth: 275,
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "plugins",
      skillsMarketplaceReturnTarget: "settings",
      skillsMarketplaceReturnSettingsTab: "skills",
      settingsOpen: false,
      draft: "Keep settings draft",
    });
    render(<SkillsMarketplace />);
    const main = screen.getByRole("main", { name: "插件与技能" });
    const header = main.querySelector("header.skills-workspace-toolbar") as HTMLElement;
    const returnButton = screen.getByTestId("skills-return-to-settings");
    expect(main.getAttribute("data-sidebar-visible")).toBe("true");
    expect(main.getAttribute("data-return-to-settings")).toBe("true");
    expect(header.hidden).toBe(false);
    expect(returnButton.hidden).toBe(false);
    expect(returnButton.getAttribute("aria-label")).toBe("返回技能设置");
    expect(returnButton.textContent).toContain("返回技能设置");

    fireEvent.click(returnButton);
    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      settingsOpen: true,
      settingsTab: "skills",
      draft: "Keep settings draft",
    });
  });
});
