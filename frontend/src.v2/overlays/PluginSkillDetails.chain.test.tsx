/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginsTab } from "./PluginsTab";
import { useAppStore } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { sendClientCommand } from "../protocol/ws-outbox";
import { pushToast } from "./ToastContainer";
import { handleCommandCatalogEvent } from "../chat/commandCatalogEvents";

vi.mock("../protocol/api", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/api")>(),
  apiBase: () => "http://test.local", authHeaders: (headers?: HeadersInit) => headers ?? {},
  fetchWithTimeout: (url: string, init?: RequestInit) => fetch(url, init),
  errorMessageFromResponseText: (text: string) => text,
}));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

const path = "C:/plugins/notes/skills/review/SKILL.md";
const skill = { name: "notes:review", display_name: "Review notes", description: "Read complete notes", source_level: "plugin", path, enabled: true };
const otherSkill = { ...skill, path: "C:/plugins/other/skills/review/SKILL.md", display_name: "Other plugin skill" };
const plugin = { id: "notes@local", name: "notes", displayName: "Notes", enabled: true, path: "C:/plugins/notes", skill_count: 1, mcp_server_count: 0 };
const markdownBody = "# Review notes\n\n## Complete instructions\n\nRead **every** section.\n\nFinal body paragraph.";
const rawMarkdown = `---\r\nname: notes:review\r\ndescription: Original source description\r\ncustom: preserve-this\r\n---\r\n${markdownBody.replace(/\n/g, "\r\n")}\r\n`;
const response = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
const originalRuntime = window.__MINICODE_RUNTIME__;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
let enabled: boolean;
let bodyError: boolean;
let toggleError: boolean;
let skillPrompt: string;
const settings = (workspaceRoot = "C:/project") => ({ skills: [], plugin_skills: [{ ...skill, enabled, default_prompt: skillPrompt }, otherSkill], available_skills: enabled ? [skill, otherSkill] : [otherSkill], workspace_root: workspaceRoot });

beforeEach(() => {
  enabled = true; bodyError = false; toggleError = false; skillPrompt = "";
  delete window.__MINICODE_RUNTIME__;
  useSettingsHostStore.setState({ selectedHostId: "local", hosts: [{ id: "local", displayName: "Local", kind: "local" }], error: "" });
  vi.clearAllMocks();
  vi.mocked(sendClientCommand).mockImplementation(command => {
    if (command.type === "skills.list") handleCommandCatalogEvent({ type: "skills.list", conversation_id: command.conversation_id || "",
      workspace_root: command.workspace_root || "", skills: settings(command.workspace_root).available_skills });
    return true;
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  useAppStore.setState({ workingDirectory: "C:/project", conversationId: "owner", activeConversationDraftId: null, draft: "Keep draft", selectedSkills: [], selectedMentions: [],
    availableSkills: [skill, otherSkill], attachments: [{ id: "keep", name: "Keep.png", type: "image/png", size: 12, status: "ready", dataUrl: "data:image/png;base64,AA==" }],
    mcpServers: [], panelSlots: [{ id: "chat", kind: "chat", label: "Chat", focused: true }], settingsOpen: true, skillsMarketplaceOpen: true });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/plugins/marketplaces") return response({ marketplaces: [] });
    if (url.pathname === "/api/plugins") return response({ plugins: [plugin] });
    if (url.pathname === "/api/skills/settings") {
      if (init?.method === "PUT") {
        if (toggleError) return new Response("Actual configuration veto", { status: 400 });
        const body = JSON.parse(String(init.body));
        expect(body.path).toBe(path);
        expect(body.workspace_root).toBe("C:/project");
        enabled = body.enabled;
      }
      return response(settings(url.searchParams.get("workspace_root") || "C:/project"));
    }
    if (url.pathname === "/api/skills/detail") {
      expect(url.searchParams.get("skill_path")).toBe(path);
      expect(url.searchParams.get("workspace_root")).toBe("C:/project");
      return bodyError ? new Response("Actual Skill read failure", { status: 404 }) : response({ ...skill, content: markdownBody, raw_content: rawMarkdown });
    }
    throw new Error(`Unexpected request: ${url}`);
  }));
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals();
  if (originalRuntime) window.__MINICODE_RUNTIME__ = originalRuntime;
  else delete window.__MINICODE_RUNTIME__;
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

const openPlugin = async () => {
  render(<PluginsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 notes@local" }));
  await screen.findByRole("button", { name: "查看技能详情 notes:review" });
};

const openSkill = async () => {
  await openPlugin();
  fireEvent.click(screen.getByRole("button", { name: "查看技能详情 notes:review" }));
  return screen.findByRole("dialog", { name: "Review notes" });
};

it("keeps the uninstalled plugin's skill preview title free of installed state and type labels", async () => {
  const entry = { id: "notes@team", name: "notes", skill_summaries: [{ name: "review", displayName: "Review notes" }] };
  const originalFetch = fetch;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/plugins/marketplaces") return response({ marketplaces: [{ name: "team", status: "ready", source: {}, plugins: [entry] }] });
    if (url.pathname === "/api/plugins") return response({ plugins: [] });
    if (url.pathname === "/api/plugins/catalog/skill-detail") return response({ content: markdownBody, raw_content: rawMarkdown });
    return originalFetch(input, init);
  }));
  render(<PluginsTab catalog />);
  fireEvent.click(screen.getByRole("tab", { name: "个人" }));
  fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 notes@team" }));
  fireEvent.click(await screen.findByRole("button", { name: "查看技能详情 review" }));
  const dialog = screen.getByRole("dialog", { name: "Review notes" });
  await within(dialog).findByText("Final body paragraph.");
  expect(within(dialog).getByRole("heading", { level: 2, name: "Review notes" }).textContent).toBe("Review notes");
  expect(within(dialog).queryByRole("switch")).toBeNull();
});

it("opens exact Skill contents and keeps disabled entries visible, readable and re-enableable", async () => {
  await openPlugin();
  expect(screen.queryByText("Other plugin skill")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "查看技能详情 notes:review" }));
  const dialog = await screen.findByRole("dialog", { name: "Review notes" });
  expect(await within(dialog).findByRole("heading", { name: "Complete instructions" })).toBeTruthy();
  expect(within(dialog).getByText("Final body paragraph.")).toBeTruthy();
  expect(within(dialog).queryByRole("button", { name: "卸载", exact: true })).toBeNull();
  expect(within(dialog).getAllByRole("heading", { name: "Review notes" }).length).toBe(1);
  fireEvent.click(within(dialog).getByRole("switch", { name: "停用 Review notes" }));
  await within(dialog).findByRole("switch", { name: "启用 Review notes" });
  expect(screen.getByRole("button", { name: "查看技能详情 notes:review" })).toBeTruthy();
  expect((within(dialog).getByRole("button", { name: "立即试用" }) as HTMLButtonElement).disabled).toBe(true);
  expect(useAppStore.getState().availableSkills.some(item => item.path === path)).toBe(false);
  expect(within(dialog).getByText("Final body paragraph.")).toBeTruthy();
  await waitFor(() => expect(within(dialog).getByRole("switch", { name: "启用 Review notes" })).toHaveProperty("disabled", false));
  fireEvent.click(within(dialog).getByRole("switch", { name: "启用 Review notes" }));
  await within(dialog).findByRole("switch", { name: "停用 Review notes" });
  fireEvent.click(within(dialog).getByRole("button", { name: "立即试用" }));
  expect(useAppStore.getState().selectedSkills).toMatchObject([{ name: "notes:review", path }]);
  expect(useAppStore.getState().draft).toBe("");
  expect(useAppStore.getState().attachments).toEqual([]);
  expect(useAppStore.getState().conversationWorkbenchStates["owner"].draft).toBe("Keep draft");
  expect(useAppStore.getState().conversationWorkbenchStates["owner"].attachments[0].name).toBe("Keep.png");
  expect(useAppStore.getState().conversationId).toBeNull();
  expect(useAppStore.getState().skillsMarketplaceOpen).toBe(false);
  expect(sendClientCommand).toHaveBeenCalledTimes(2);
  expect(vi.mocked(sendClientCommand).mock.calls.every(([command]) => command.type === "skills.list")).toBe(true);
});

it("shows actual read failures and retries the same registered Skill", async () => {
  bodyError = true;
  await openPlugin();
  fireEvent.click(screen.getByRole("button", { name: "查看技能详情 notes:review" }));
  const dialog = await screen.findByRole("dialog", { name: "Review notes" });
  expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Actual Skill read failure重试");
  fireEvent.click(within(dialog).getByRole("button", { name: "更多操作" }));
  expect((screen.getByRole("menuitem", { name: "复制 Markdown" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.getByRole("dialog", { name: "Review notes" })).toBeTruthy();
  bodyError = false;
  fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
  expect(await within(dialog).findByText("Final body paragraph.")).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("region", { name: "插件详情" })).toBeTruthy();
});

it("prefills the Skill's actual default prompt with its exact selection without submitting", async () => {
  skillPrompt = "  Review the full notes  ";
  await openPlugin();
  fireEvent.click(screen.getByRole("button", { name: "查看技能详情 notes:review" }));
  const dialog = await screen.findByRole("dialog", { name: "Review notes" });
  fireEvent.click(within(dialog).getByRole("button", { name: "立即试用" }));
  expect(useAppStore.getState().draft).toBe("Review the full notes");
  expect(useAppStore.getState().conversationWorkbenchStates["owner"].draft).toBe("Keep draft");
  expect(useAppStore.getState().selectedSkills).toMatchObject([{ name: "notes:review", path }]);
  expect(sendClientCommand).not.toHaveBeenCalled();
});

it("keeps the Skill reference already present in its default prompt without adding another selection", async () => {
  skillPrompt = `Review [$notes:review](${path}) carefully.`;
  await openPlugin();
  fireEvent.click(screen.getByRole("button", { name: "查看技能详情 notes:review" }));
  const dialog = await screen.findByRole("dialog", { name: "Review notes" });
  fireEvent.click(within(dialog).getByRole("button", { name: "立即试用" }));
  expect(useAppStore.getState().draft).toBe(skillPrompt);
  expect(useAppStore.getState().conversationWorkbenchStates["owner"].draft).toBe("Keep draft");
  expect(useAppStore.getState().selectedSkills).toEqual([]);
  expect(sendClientCommand).not.toHaveBeenCalled();
});

it("keeps the effective switch state after a real configuration failure", async () => {
  toggleError = true;
  await openPlugin();
  fireEvent.click(screen.getByRole("switch", { name: "停用 Review notes" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Actual configuration veto", "error"));
  expect(screen.getByRole("switch", { name: "停用 Review notes" }).getAttribute("aria-checked")).toBe("true");
  expect(useAppStore.getState().availableSkills.some(item => item.path === path)).toBe(true);
});

it("can try a plugin without starter prompts by prefilling its exact mention and keeping the draft", async () => {
  await openPlugin();
  fireEvent.click(screen.getByRole("button", { name: "立即试用" }));
  expect(useAppStore.getState().selectedMentions).toMatchObject([{ kind: "plugin", configName: "notes@local", path: "plugin://notes@local" }]);
  expect(useAppStore.getState().draft).toBe("Keep draft");
  expect(useAppStore.getState().conversationId).toBe("owner");
  expect(sendClientCommand).not.toHaveBeenCalled();
});

it("prefills the first nonblank plugin prompt and renders only real starter prompts", async () => {
  const originalFetch = fetch;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/plugins"
    ? Promise.resolve(response({ plugins: [{ ...plugin, defaultPrompt: ["   ", "  Summarize notes  ", "Ask followups"] }] })) : originalFetch(input, init)));
  await openPlugin();
  expect(screen.getByRole("button", { name: "Summarize notes" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Ask followups" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "立即试用" }));
  expect(useAppStore.getState().draft).toBe("Keep draft\nSummarize notes");
  expect(useAppStore.getState().selectedMentions).toMatchObject([{ kind: "plugin", configName: "notes@local" }]);
  expect(sendClientCommand).not.toHaveBeenCalled();
});

it("reads the current scoped catalog after a prior workspace's global Skill mutation", async () => {
  await openPlugin();
  const originalFetch = fetch;
  let finish!: (response: Response) => void;
  const currentSkill = { name: "current", path: "C:/current/SKILL.md", description: "Current workspace" };
  vi.mocked(sendClientCommand).mockImplementation(command => {
    if (command.type === "skills.list") handleCommandCatalogEvent({ type: "skills.list", conversation_id: command.conversation_id || "",
      workspace_root: command.workspace_root || "", skills: [...settings(command.workspace_root).available_skills, currentSkill] });
    return true;
  });
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") return new Promise<Response>(resolve => { finish = resolve; });
    const url = new URL(String(input));
    if (url.pathname === "/api/skills/settings" && url.searchParams.get("workspace_root") === "C:/other") {
      const current = settings("C:/other");
      return Promise.resolve(response({ ...current, available_skills: [...current.available_skills, currentSkill] }));
    }
    return originalFetch(input, init);
  }));
  fireEvent.click(screen.getByRole("switch", { name: "停用 Review notes" }));
  act(() => useAppStore.setState({ workingDirectory: "C:/other", conversationId: "current-owner", availableSkills: [currentSkill] }));
  enabled = false;
  await act(async () => finish(response(settings())));
  await waitFor(() => expect(useAppStore.getState().availableSkills.some(item => item.path === otherSkill.path)).toBe(true));
  expect(useAppStore.getState().availableSkills.some(item => item.path === path)).toBe(false);
  expect(useAppStore.getState().availableSkills.some(item => item.path === currentSkill.path)).toBe(true);
});

it("shows the Source More actions and copies the original Markdown with its frontmatter", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const dialog = await openSkill();
  await within(dialog).findByText("Final body paragraph.");
  fireEvent.click(within(dialog).getByRole("button", { name: "更多操作" }));
  expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["打开", "在文件资源管理器中显示", "复制 Markdown"]);
  expect((screen.getByRole("menuitem", { name: "打开" }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByRole("menuitem", { name: "复制路径" })).toBeNull();
  expect((screen.getByRole("menuitem", { name: "在文件资源管理器中显示" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("menuitem", { name: "复制 Markdown" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(rawMarkdown));
  expect(pushToast).toHaveBeenCalledWith("已复制 SKILL.md", "success", 2000);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.getByRole("dialog", { name: "Review notes" })).toBeTruthy();
});

it("opens the exact registered Skill in the original conversation's side panel and keeps drafts and editor mode", async () => {
  const editorTabs = [{ id: "unsaved", path: "C:/project/unsaved.ts", content: "unsaved buffer", original: "old", loading: false }];
  useAppStore.setState({ appMode: "cowork", editorTabs, previewArtifact: null, conversationWorkbenchStates: {} });
  const dialog = await openSkill();
  fireEvent.click(within(dialog).getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "打开" }));
  await waitFor(() => expect(useAppStore.getState().previewArtifact?.content).toBe(rawMarkdown));
  const state = useAppStore.getState();
  expect(state.previewArtifact).toMatchObject({ source: "skill", sourcePath: path, workspaceRoot: "C:/project", loading: false });
  expect(state.conversationWorkbenchStates.owner.previewArtifact?.content).toBe(rawMarkdown);
  expect(state.rightPanelOpen).toBe(true);
  expect(state.rightStackTab).toBe("preview");
  expect(state.workingDirectory).toBe("C:/project");
  expect(state.conversationId).toBe("owner");
  expect(state.appMode).toBe("cowork");
  expect(state.editorTabs).toEqual(editorTabs);
  expect(state.draft).toBe("Keep draft");
  expect(state.attachments[0].name).toBe("Keep.png");
  expect(state.settingsOpen).toBe(false);
  expect(state.skillsMarketplaceOpen).toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(sendClientCommand).not.toHaveBeenCalled();
});

it.each([
  ["darwin", "在 Finder 中显示"],
  ["linux", "在文件管理器中显示"],
  ["win32", "在文件资源管理器中显示"],
  [undefined, "在文件资源管理器中显示"],
])("reveals the registered Skill through the %s native catalog bridge without closing its detail", async (platform, label) => {
  const reveal = vi.fn(async () => true);
  window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { isDesktop: true, platform }, skills: { reveal } } } as never;
  const dialog = await openSkill();
  fireEvent.click(within(dialog).getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: label }));
  await waitFor(() => expect(reveal).toHaveBeenCalledWith({ path, workspaceRoot: "C:/project" }));
  expect(screen.getByRole("dialog", { name: "Review notes" })).toBeTruthy();
  expect(useAppStore.getState().workingDirectory).toBe("C:/project");
});

it("surfaces the native catalog rejection and keeps remote-host reveal disabled", async () => {
  const reveal = vi.fn(async () => { throw new Error("Skill is no longer registered"); });
  window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { isDesktop: true }, skills: { reveal } } } as never;
  const dialog = await openSkill();
  fireEvent.click(within(dialog).getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "在文件资源管理器中显示" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Skill is no longer registered", "error"));
  expect(screen.getByRole("dialog", { name: "Review notes" })).toBeTruthy();
  act(() => {
    const remoteHost = { id: "remote", displayName: "Remote", kind: "ssh" as const };
    window.__MINICODE_RUNTIME__ = { ...window.__MINICODE_RUNTIME__, remoteHost } as never;
    useSettingsHostStore.setState({ selectedHostId: "remote", hosts: [{ id: "local", displayName: "Local", kind: "local" }, remoteHost], error: "" });
    useAppStore.setState({ resolvedTheme: useAppStore.getState().resolvedTheme === "dark" ? "light" : "dark" });
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "更多操作" }));
  expect((screen.getByRole("menuitem", { name: "打开" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("menuitem", { name: "在文件资源管理器中显示" }) as HTMLButtonElement).disabled).toBe(true);
});

it("retains clipboard failures as errors without claiming that Markdown was copied", async () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => { throw new Error("Clipboard permission denied"); }) } });
  const dialog = await openSkill();
  await within(dialog).findByText("Final body paragraph.");
  fireEvent.click(within(dialog).getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "复制 Markdown" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("复制SKILL.md失败：Clipboard permission denied", "error", 3000));
  expect(pushToast).not.toHaveBeenCalledWith("已复制 SKILL.md", "success", 2000);
});

it("reads a disabled plugin's real Skill inventory without exposing invocation or enable controls", async () => {
  const originalFetch = fetch;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/plugins"
    ? Promise.resolve(response({ plugins: [{ ...plugin, enabled: false }] })) : originalFetch(input, init)));
  await openPlugin();
  expect(screen.queryByRole("switch", { name: "停用 Review notes" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "查看技能详情 notes:review" }));
  const dialog = screen.getByRole("dialog", { name: "Review notes" });
  expect(await within(dialog).findByText("Final body paragraph.")).toBeTruthy();
  expect(within(dialog).queryByRole("button", { name: "立即试用" })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "卸载", exact: true })).toBeNull();
  expect(within(dialog).queryByRole("switch")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "更多操作" })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭", exact: true }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("loads and renders the actual inventory even when the declared plugin count is zero", async () => {
  const originalFetch = fetch;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/plugins"
    ? Promise.resolve(response({ plugins: [{ ...plugin, skill_count: 0 }] })) : originalFetch(input, init)));
  await openPlugin();
  expect(screen.getByRole("button", { name: "查看技能详情 notes:review" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "技能" }).textContent).toContain("技能 · 1");
});

it("renders declared local plugin information and follows its real website action", async () => {
  const originalFetch = fetch;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/plugins"
    ? Promise.resolve(response({ plugins: [{ ...plugin, developerName: "Local author", category: "Productivity", version: "1.2.3", capabilities: ["Read", "Write"],
      websiteUrl: "https://docs.example/", privacyPolicyUrl: "https://docs.example/privacy", termsOfServiceUrl: "https://docs.example/terms" }] })) : originalFetch(input, init)));
  const open = vi.spyOn(window, "open").mockImplementation(() => ({} as Window));
  try {
    await openPlugin();
    const info = screen.getByRole("region", { name: "信息" });
    expect(info.textContent).toContain("Read, Write");
    expect(info.textContent).toContain("Productivity");
    expect(info.textContent).toContain("Local author");
    expect(info.textContent).toContain("1.2.3");
    expect(within(info).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
      "https://docs.example/", "https://docs.example/privacy", "https://docs.example/terms",
    ]);
    fireEvent.click(within(info).getByRole("link", { name: "https://docs.example/" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://docs.example/", "_blank", "noopener,noreferrer"));
    expect(within(info).queryByText("安装范围")).toBeNull();
  } finally { open.mockRestore(); }
});

it("FE-SKILL-PREVIEW-MARKDOWN-PROSE-SCOPE: scopes SkillDetailsDialog Markdown with skill-sized prose rules", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const sourceRoot = resolve(process.cwd(), "src.v2");
  const cellsCss = readFileSync(resolve(sourceRoot, "chat/cells/cells.css"), "utf8");
  const proseStart = cellsCss.indexOf(".md-prose {");
  expect(proseStart).toBeGreaterThan(-1);
  const style = document.createElement("style");
  style.textContent = `${cellsCss.slice(proseStart)}\n${readFileSync(resolve(sourceRoot, "overlays/SkillDetailsDialog.css"), "utf8")}`
    .replace(/@media\s*\(hover:\s*hover\)/g, "@media not all")
    .replace(/:hover\b/g, "[data-css-hover]")
    .replace(/[^\n]*:nth-(?:last-)?child\([^)]*\)[^\n]*\{[^}]*\}/g, "");
  document.head.appendChild(style);

  const skillMarkdown = [
    "# Review notes",
    "",
    "# Body Title",
    "",
    "## Skill Section",
    "",
    "Paragraph with `inlineSkillCode`.",
    "",
    "- First bullet",
    "- Second bullet",
    "",
    "> Skill quote block",
    "",
    "| Left column | Right column |",
    "| --- | --- |",
    "| alpha | beta |",
  ].join("\n");

  const originalFetch = fetch;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(input)).pathname === "/api/skills/detail"
      ? Promise.resolve(response({ ...skill, content: skillMarkdown, raw_content: skillMarkdown }))
      : originalFetch(input, init)));

  try {
    const dialog = await openSkill();
    const h1 = await within(dialog).findByRole("heading", { level: 1, name: "Body Title" });
    const h2 = await within(dialog).findByRole("heading", { level: 2, name: "Skill Section" });
    const bodyContainer = h2.closest(".skill-details-body") as HTMLElement | null;
    expect(bodyContainer).toBeTruthy();
    expect(bodyContainer!.classList.contains("md-prose")).toBe(true);

    const ul = bodyContainer!.querySelector("ul.md-unordered-list")!;
    const th = bodyContainer!.querySelector("th.md-table-header-cell")!;
    const quote = bodyContainer!.querySelector("blockquote")!;
    const code = bodyContainer!.querySelector("p code")!;
    expect(ul).toBeTruthy();
    expect(th).toBeTruthy();
    expect(quote.textContent).toContain("Skill quote block");
    expect(code.textContent).toBe("inlineSkillCode");

    const h1Style = getComputedStyle(h1);
    const h2Style = getComputedStyle(h2);
    const ulStyle = getComputedStyle(ul);
    const thStyle = getComputedStyle(th);
    // Aligns with Codex Electron heading-base (18px / 1.33) for h1 and text-sm (13px / calc(1.25 / 0.875)) for h2.
    expect(h1Style.fontSize).toBe("18px");
    expect(h1Style.lineHeight).toBe("1.33");
    expect(h1Style.fontWeight).toBe("var(--fw-semibold)");
    expect(h1Style.marginTop).toBe("16px");
    expect(h1Style.marginBottom).toBe("8px");
    expect(h2Style.fontSize).toBe("var(--text-sm)");
    expect(h2Style.lineHeight).toMatch(/^calc\((?:1\.25\s*\/\s*0?\.875|1\.42857\d*)\)$/);
    expect(h2Style.fontWeight).toBe("var(--fw-semibold)");
    expect(h2Style.marginTop).toBe("12px");
    expect(h2Style.marginBottom).toBe("6px");
    expect(ulStyle.listStyleType).toBe("disc");
    expect(thStyle.fontWeight).toBe("var(--fw-semibold)");
    expect(thStyle.color).toBe("var(--text-primary)");
    expect(useAppStore.getState().draft).toBe("Keep draft");
  } finally {
    style.remove();
  }
});
