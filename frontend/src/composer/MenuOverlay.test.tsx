/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef, Profiler } from "react";

const fsListTree = vi.fn();
const fsSearchFiles = vi.fn();
const listWorkspaceTree = vi.fn();
const searchWorkspaceFiles = vi.fn();
const isDesktop = vi.fn(() => true);

vi.mock("../desktop/runtime", () => ({
  desktop: () => undefined,
  runtime: () => undefined,
  isDesktop: () => isDesktop(),
  fsListTree: (path: string) => fsListTree(path),
  fsSearchFiles: (...args: unknown[]) => fsSearchFiles(...args),
}));

vi.mock("../protocol/workspace", () => ({
  listWorkspaceTree: (...args: unknown[]) => listWorkspaceTree(...args),
  searchWorkspaceFiles: (...args: unknown[]) => searchWorkspaceFiles(...args),
}));

import { useAppStore } from "../stores";
import { MenuOverlay } from "./MenuOverlay";
import { ProjectScopePicker } from "./ProjectScopePicker";
import { FooterRow } from "./FooterRow";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { applyTextScale, applyTheme } from "../stores/shared-helpers";
import { __clearMentionFileCacheForTests } from "./mention-cache";
import { pluginAssetResourceUrlWithToken } from "../protocol/api";
import { rankComposerSuggestions } from "./composer-suggestion-match";
import { LanguageProvider } from "../i18n";
import { ComposerPermissionPicker } from "./ComposerPermissionPicker";

describe("MenuOverlay mentions", () => {
  beforeEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    Element.prototype.scrollIntoView = vi.fn();
    fsListTree.mockReset();
    fsSearchFiles.mockReset();
    listWorkspaceTree.mockReset();
    searchWorkspaceFiles.mockReset().mockResolvedValue([]);
    isDesktop.mockReturnValue(true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ plugins: [] }))));
    __clearMentionFileCacheForTests();
    useAppStore.setState({
      appMode: "cowork",
      workingDirectory: "",
      conversations: [],
      selectedSkills: [],
      availableSkills: [],
      slashCommands: [],
      contextUsage: null,
    });
  });

  it.each([
    { kind: "slash" as const, filter: "/mcp", name: "MCP", description: "显示 MCP 服务器状态" },
    { kind: "skill" as const, filter: "$writer", name: "Writer", description: "Write documents" },
    { kind: "mention" as const, filter: "@helper", name: "@helper", description: "Use helper tools" },
  ])("keeps the $kind title and ordinary description in one compact row without an invented Enter hint", async ({ kind, filter, name, description }) => {
    useAppStore.setState({
      slashCommands: [{ name: "mcp", command: "mcp", label: "/mcp", type: "local", source: "builtin", description: "Inspect MCP servers" }],
      availableSkills: [{ name: "writer", display_name: "Writer", description: "Write documents" }],
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [
      { id: "helper@local", name: "helper", marketplace: "local", enabled: true, description: "Use helper tools" },
    ] })));
    render(<MenuOverlay open kind={kind} filter={filter} onSelect={vi.fn()} />);
    const title = await screen.findByText(name, { selector: ".composer-menu-name" });
    const detail = screen.getByText(description, { selector: ".composer-menu-description" });
    const option = screen.getByRole("option", { name: new RegExp(description) });
    expect(option.contains(title)).toBe(true);
    expect(option.contains(detail)).toBe(true);
    expect(screen.queryByText("Enter")).toBeNull();
  });

  it.each(["builtin", "project"] as const)("uses the actual %s /mcp command identity for its icon and retains keyboard selection", source => {
    const onSelect = vi.fn();
    useAppStore.setState({ slashCommands: [
      { name: "mcp", command: "mcp", label: "/mcp", type: source === "builtin" ? "local" : "template", source, description: "MCP command" },
      { name: "init", command: "init", label: "/init", type: "template", source: "builtin", description: "Initialize instructions" },
    ] });
    render(<MenuOverlay open kind="slash" filter="/" onSelect={onSelect} />);
    const mcp = screen.getByRole("option", { name: source === "builtin" ? /MCP 显示 MCP 服务器状态/ : /\/mcp MCP command/ });
    const init = screen.getByRole("option", { name: /初始化 创建包含 Codex 指令的 AGENTS.md 文件/ });
    expect(mcp.querySelector(source === "builtin" ? '.lucide-plug-zap' : '[data-source-icon="document-text-light-16"]')).toBeTruthy();
    expect(init.querySelector('[data-source-icon="document-text-light-16"]')).toBeTruthy();
    expect(mcp.querySelector(".lucide-command")).toBeNull();
    fireEvent.keyDown(document, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("/mcp");
  });

  it("keeps an exact invocable skill selectable until the owner's command is registered", () => {
    const select = vi.fn();
    useAppStore.setState({ slashCommands: [], availableSkills: [
      { name: "browser", description: "Compact web results" },
      { name: "compact", description: "Compact notes", path: "/notes/SKILL.md" },
    ] });
    render(<MenuOverlay open kind="slash" filter="/compact" pendingExactCommand="/compact" onSelect={select} />);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("Compact notes");
    fireEvent.keyDown(document, { key: "Enter" });
    expect(select).toHaveBeenCalledWith("skill-path:%2Fnotes%2FSKILL.md");
    act(() => useAppStore.setState({ slashCommands: [
      { name: "compact", command: "compact", label: "/compact", type: "template", source: "project", description: "Project prompt" },
    ] }));
    fireEvent.keyDown(document, { key: "Enter" });
    expect(select).toHaveBeenLastCalledWith("/compact");
  });

  it("allows deliberate skill navigation before a pending exact command is registered", () => {
    const select = vi.fn();
    useAppStore.setState({ availableSkills: [{ name: "browser", description: "Compact web results" }] });
    render(<MenuOverlay open kind="slash" filter="/compact" pendingExactCommand="/compact" onSelect={select} />);
    const skill = screen.getByRole("option");
    expect(skill.getAttribute("aria-selected")).toBe("false");
    expect(fireEvent.keyDown(document, { key: "Enter" })).toBe(true);
    expect(select).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(skill.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document, { key: "Enter" });
    expect(select).toHaveBeenCalledWith("skill-name:browser");
  });

  it("keeps a typed command selected under a stationary mouse as skills arrive", () => {
    const select = vi.fn();
    useAppStore.setState({ slashCommands: [
      { name: "compact", command: "compact", label: "/compact", type: "local", source: "builtin", description: "Compact context" },
    ] });
    render(<MenuOverlay open kind="slash" filter="/compact" onSelect={select} />);
    const command = screen.getByRole("option", { selected: true });
    act(() => useAppStore.setState({ availableSkills: [
      { name: "deep-research", display_name: "Deep Research", description: "Compact findings", source_level: "builtin" },
    ] }));
    const skill = screen.getByRole("option", { selected: false });
    const move = (el: HTMLElement, x: number, y: number) => {
      const event = new MouseEvent("mousemove", { bubbles: true });
      Object.defineProperties(event, { movementX: { value: x }, movementY: { value: y } });
      fireEvent(el, event);
    };
    fireEvent.mouseEnter(skill);
    move(skill, 0, 0);
    expect(command.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document, { key: "Enter" });
    expect(select).toHaveBeenLastCalledWith("/compact");
    move(skill, 0, 2);
    expect(skill.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document, { key: "ArrowUp" });
    move(skill, 0, 0);
    expect(command.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(skill);
    expect(select).toHaveBeenLastCalledWith("skill-name:deep-research");
  });

  it("uses the existing context ring as the builtin compact icon without a spinner, label or tooltip", () => {
    useAppStore.setState({ contextUsage: { used: 50, limit: 100 }, slashCommands: [
      { name: "compact", command: "compact", label: "/compact", type: "local", source: "builtin", description: "Compact context" },
    ] });
    render(<MenuOverlay open kind="slash" filter="/compact" onSelect={vi.fn()} />);
    const option = screen.getByRole("option", { name: /压缩 压缩此聊天的上下文（已使用 50%）/ });
    const ring = option.querySelector<SVGElement>(".mc-context-usage-glyph")!;
    const progress = ring.querySelector(".mc-context-usage-progress")!;
    expect(progress.getAttribute("stroke-dashoffset")).toBe("50");
    expect(option.querySelector('.mc-usage-ring-label, .mc-usage-details, [data-source-icon="loading-indicator-24"]')).toBeNull();
    act(() => useAppStore.setState({ contextUsage: { used: 75, limit: 100 } }));
    expect(progress.getAttribute("stroke-dashoffset")).toBe("25");
    act(() => useAppStore.setState({ contextUsage: null }));
    expect(progress.getAttribute("opacity")).toBe("0");
    expect(progress.getAttribute("stroke-dashoffset")).toBe("100");
  });

  it("keeps a project /compact prompt distinct from the builtin context ring", () => {
    useAppStore.setState({ contextUsage: { used: 50, limit: 100 }, slashCommands: [
      { name: "compact", command: "compact", label: "/compact", type: "template", source: "project", description: "Project prompt" },
    ] });
    render(<MenuOverlay open kind="slash" filter="/compact" onSelect={vi.fn()} />);
    const option = screen.getByRole("option", { name: /\/compact Project prompt/ });
    expect(option.querySelector('[data-source-icon="document-text-light-16"]')).toBeTruthy();
    expect(option.querySelector(".mc-context-usage-glyph")).toBeNull();
  });

  it("keeps the actual plugin label, stable icon descriptor and model identity through the mention picker", async () => {
    const plugin = { id: "computer-use@runtime", name: "figma", displayName: "电脑", marketplace: "runtime", enabled: true,
      path: "C:/plugins/computer-use", iconVariant: "composer", iconVariants: ["composer", "logo", "logo-dark"] };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [plugin] })));
    fsListTree.mockResolvedValue([]);
    useAppStore.setState({ workingDirectory: "C:/owner", resolvedTheme: "dark" });
    const select = vi.fn();
    render(<MenuOverlay open kind="mention" filter="@" onSelect={select} />);
    const item = await screen.findByRole("option", { name: /@电脑/ });
    expect(item.querySelector("img")?.getAttribute("src")).toBe(pluginAssetResourceUrlWithToken(plugin.path, "composer", undefined, "C:/owner"));
    fireEvent.click(item);
    expect(select).toHaveBeenCalledWith(`plugin:${encodeURIComponent(plugin.id)}`, expect.objectContaining({
      kind: "plugin", name: "电脑", configName: plugin.id, path: `plugin://${plugin.id}`, pluginPath: plugin.path, iconVariant: "composer",
    }));
  });

  it("selects an existing chat's actual title and original local deep link as URL context", async () => {
    fsListTree.mockResolvedValue([]);
    useAppStore.setState({ conversationId: "current", conversations: [{ id: "current", title: "Current" },
      { id: "other-chat", title: "继续完成 MiniCode UI 复刻", workspaceRoot: "C:/other" }] });
    const select = vi.fn();
    render(<MenuOverlay open kind="mention" filter="@复刻" onSelect={select} />);
    fireEvent.click(await screen.findByRole("option", { name: /继续完成 MiniCode UI 复刻/ }));
    expect(select).toHaveBeenCalledWith("conversation:other-chat", { kind: "url", name: "继续完成 MiniCode UI 复刻", path: "minicode://conversation?conversation_id=other-chat" });
  });

  it("localizes only the actually declared bundled Computer Use identity and preserves third-party names", async () => {
    useAppStore.setState({ workingDirectory: "C:/namespace-owner" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [
      { id: "computer-use@minicode-bundled", name: "computer-use", displayName: "Computer Use", marketplace: "minicode-bundled", enabled: true },
      { id: "computer-use@personal", name: "computer-use", displayName: "我的电脑插件", marketplace: "personal", enabled: true },
      { id: "browser@personal", name: "browser", displayName: "自定义浏览器", marketplace: "personal", enabled: true },
    ] })));
    fsListTree.mockResolvedValue([]);
    const select = vi.fn();
    render(<MenuOverlay open kind="mention" filter="@" onSelect={select} />);
    fireEvent.click(await screen.findByRole("option", { name: /@电脑/ }));
    expect(select).toHaveBeenLastCalledWith(`plugin:${encodeURIComponent("computer-use@minicode-bundled")}`, expect.objectContaining({ name: "电脑", configName: "computer-use@minicode-bundled" }));
    fireEvent.click(screen.getByRole("option", { name: /@我的电脑插件/ }));
    expect(select).toHaveBeenLastCalledWith(`plugin:${encodeURIComponent("computer-use@personal")}`, expect.objectContaining({ name: "我的电脑插件", configName: "computer-use@personal" }));
    expect(screen.getByRole("option", { name: /@自定义浏览器/ })).toBeTruthy();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not recompute a closed menu on 32 answer frames", async () => {
    useAppStore.setState({ conversationId: "menu-perf-owner", isStreaming: true,
      messages: [{ id: "menu-perf-answer", role: "assistant", content: "", timestamp: 1, isStreaming: true }] });
    let commits = 0;
    render(<Profiler id="menu-performance" onRender={() => { commits += 1; }}><MenuOverlay open={false} kind="slash" onSelect={vi.fn()} /></Profiler>);
    await act(async () => Promise.resolve());
    commits = 0;
    for (let index = 0; index < 32; index++) act(() => {
      useAppStore.getState().appendAgentMessageDelta("menu-perf-text", ` frame-${index}`, "menu-perf-owner", "menu-perf-answer");
    });
    console.info("PERF", JSON.stringify({ scenario: "closed-composer-menu", frames: 32, menuCommits: commits }));
    expect(commits).toBe(0);
  });

  it.each(["C:/foreign-owner", ""])("requests plugin enablement for its explicit owner root '%s'", async (root) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ plugins: [] })));
    vi.stubGlobal("fetch", fetchMock);
    fsListTree.mockResolvedValue([]); listWorkspaceTree.mockResolvedValue({ children: [] });
    useAppStore.setState({ workingDirectory: "C:/global-root" });
    render(<MenuOverlay open kind="mention" filter="@" workspaceRoot={root} onSelect={vi.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const query = new URL(String(fetchMock.mock.calls[0][0]), window.location.origin).searchParams;
    expect(query.has("workspace_root")).toBe(true);
    expect(query.get("workspace_root")).toBe(root);
  });

  it.each(["tree", "search"])("does not cache a %s response that arrives after the picker unmounts", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let complete!: (items: unknown[]) => void;
    const source = mode === "tree" ? fsListTree : fsSearchFiles;
    source.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    source.mockResolvedValue([{ name: "fresh.ts", path: "fresh.ts", kind: "file", isDirectory: false }]);
    useAppStore.setState({ workingDirectory: "C:/unmount-owner" });
    const filter = mode === "tree" ? "@" : "@fresh";
    const first = render(<MenuOverlay open kind="mention" filter={filter} onSelect={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(source).toHaveBeenCalledTimes(1);
    first.unmount();
    await act(async () => complete([{ name: "late.ts", path: "late.ts", kind: "file", isDirectory: false }]));
    render(<MenuOverlay open kind="mention" filter={filter} onSelect={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(source).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("option", { name: /fresh\.ts/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /late\.ts/ })).toBeNull();
  });

  it("lets IME confirm text and leaves another dialog's Enter key alone", () => {
    const select = vi.fn();
    useAppStore.setState({ slashCommands: [{ name: "help", command: "help", label: "/help", type: "local", description: "Help" }] });
    render(<><div className="composer-container"><textarea aria-label="Draft" /><MenuOverlay open kind="slash" filter="/help" onSelect={select} /></div><input aria-label="Dialog input" /></>);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), { key: "Enter", isComposing: true });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Dialog input" }), { key: "Enter" });
    expect(select).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), { key: "Enter" });
    expect(select).toHaveBeenCalledWith("/help");
  });

  it("scopes inline user-message editor menus to .user-cell-editor-shell so external inputs are never hijacked", () => {
    const select = vi.fn();
    useAppStore.setState({ slashCommands: [{ name: "help", command: "help", label: "/help", type: "local", description: "Help" }] });
    render(
      <>
        <div className="user-cell-editor-shell">
          <textarea aria-label="Inline Edit" />
          <MenuOverlay open kind="slash" filter="/help" onSelect={select} />
        </div>
        <input aria-label="External Search" />
      </>,
    );
    fireEvent.keyDown(screen.getByRole("textbox", { name: "External Search" }), { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "External Search" }), { key: "ArrowDown" });
    expect(select).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Inline Edit" }), { key: "Enter" });
    expect(select).toHaveBeenCalledWith("/help");
  });

  it("W9FDR-04: does not hijack keyboard events from external inputs even when MenuOverlay lacks a composer wrapper", () => {
    const select = vi.fn();
    useAppStore.setState({ slashCommands: [{ name: "help", command: "help", label: "/help", type: "local", description: "Help" }] });
    render(
      <>
        <div className="unwrapped-host">
          <MenuOverlay open kind="slash" filter="/help" onSelect={select} />
        </div>
        <input aria-label="Unrelated Input" />
      </>,
    );
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Unrelated Input" }), { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Unrelated Input" }), { key: "ArrowDown" });
    expect(select).not.toHaveBeenCalled();
  });

  it.each([
    { key: "Enter", shiftKey: true },
    { key: "Enter", ctrlKey: true },
    { key: "Enter", metaKey: true },
    { key: "Enter", altKey: true },
    { key: "Tab", shiftKey: true },
    { key: "Escape", shiftKey: true },
  ])("leaves modified $key gestures with the editor", (gesture) => {
    const select = vi.fn(), editorKeyDown = vi.fn();
    useAppStore.setState({ slashCommands: [{ name: "help", command: "help", label: "/help", type: "local", description: "Help" }] });
    render(<div className="composer-container"><textarea aria-label="Draft" onKeyDown={editorKeyDown} /><MenuOverlay open kind="slash" filter="/help" onSelect={select} /></div>);
    expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), gesture)).toBe(true);
    expect(editorKeyDown).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
  });

  it.each(["Enter", "Tab"])("leaves bare %s to the editor for an active empty menu without choosing an item", (key) => {
    const select = vi.fn(), editorKeyDown = vi.fn();
    render(<div className="composer-container"><textarea aria-label="Draft" onKeyDown={editorKeyDown} /><MenuOverlay open kind="skill" filter="$missing" onSelect={select} /></div>);
    expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), { key })).toBe(true);
    expect(editorKeyDown).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
  });

  it("closes an empty menu with Escape while showing Codex's No commands copy", () => {
    const select = vi.fn(), editorKeyDown = vi.fn();
    useAppStore.setState({ slashCommands: [{ name: "help", command: "help", label: "/help", type: "local", source: "builtin", description: "Help" }] });
    render(<div className="composer-container"><textarea aria-label="Draft" onKeyDown={editorKeyDown} /><MenuOverlay open kind="slash" filter="/zzzzz" onSelect={select} /></div>);
    expect(screen.getByRole("status").textContent).toBe("无命令");
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    screen.getByRole("textbox", { name: "Draft" }).dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(select).toHaveBeenCalledWith("");
    expect(editorKeyDown).not.toHaveBeenCalled();
  });

  it("does not fuzzy-select /fork or another command for a mistyped slash token", () => {
    const select = vi.fn(), editorKeyDown = vi.fn();
    useAppStore.setState({
      slashCommands: [
        { name: "fork", command: "fork", label: "/fork", type: "local", source: "builtin", description: "从当前对话分叉出新对话（支持 local / worktree）" },
        { name: "local", command: "local", label: "/local", type: "local", source: "builtin", description: "在本地运行此聊天" },
      ],
    });
    render(<div className="composer-container"><textarea aria-label="Draft" onKeyDown={editorKeyDown} /><MenuOverlay open kind="slash" filter="/foo" onSelect={select} /></div>);
    expect(screen.getByRole("status").textContent).toBe("无命令");
    expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), { key: "Enter" })).toBe(true);
    expect(editorKeyDown).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
  });

  it("selects the exact /local command and shows Codex's local copy instead of the project picker label", async () => {
    const select = vi.fn();
    useAppStore.setState({
      slashCommands: [
        { name: "fork", command: "fork", label: "/fork", type: "local", source: "builtin", description: "从当前对话分叉出新对话（支持 local / worktree）" },
        { name: "local", command: "local", label: "/local", type: "local", source: "builtin", description: "在本地运行此聊天" },
      ],
    });
    render(<div className="composer-container"><textarea aria-label="Draft" /><MenuOverlay open kind="slash" filter="/local" onSelect={select} /></div>);
    const local = screen.getByRole("option", { name: /在本地处理 在本地运行此聊天/ });
    expect(local.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), { key: "Enter" });
    expect(select).toHaveBeenCalledWith("/local");
  });

  it("leaves Enter to the editor when an @ query finds no files or plugins", async () => {
    const select = vi.fn(), editorKeyDown = vi.fn();
    fsListTree.mockResolvedValue([]);
    fsSearchFiles.mockResolvedValue([]);
    listWorkspaceTree.mockResolvedValue({ children: [] });
    searchWorkspaceFiles.mockResolvedValue([]);
    render(<div className="composer-container"><textarea aria-label="Draft" onKeyDown={editorKeyDown} /><MenuOverlay open kind="mention" filter="@zzzzzz" onSelect={select} /></div>);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("未找到文件或插件"));
    expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), { key: "Enter" })).toBe(true);
    expect(editorKeyDown).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
  });

  it("shows the Plan mode disable description while conversational plan mode is active", () => {
    useAppStore.setState({
      agentMode: "plan",
      slashCommands: [{ name: "plan", command: "plan", label: "/plan", type: "local", source: "builtin", description: "Plan" }],
    });
    render(<MenuOverlay open kind="slash" filter="/plan" onSelect={vi.fn()} />);
    expect(screen.getByRole("option", { name: /计划模式 关闭计划模式/ })).toBeTruthy();
    act(() => useAppStore.setState({ agentMode: "build" }));
    expect(screen.getByRole("option", { name: /计划模式 开启计划模式/ })).toBeTruthy();
  });

  it("keeps files available when plugins fail and supports retrying the plugin request", async () => {
    useAppStore.setState({ workingDirectory: "C:\\workspace" });
    fsListTree.mockResolvedValue([{ name: "app.ts", path: "app.ts", isDirectory: false }]);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "Plugin service unavailable" }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ plugins: [{ id: "helper@local", name: "helper", marketplace: "local", enabled: true }] })));
    vi.stubGlobal("fetch", fetchMock);
    const select = vi.fn();
    render(<MenuOverlay open kind="mention" filter="@" onSelect={select} />);

    expect((await screen.findByRole("alert")).textContent).toContain("Plugin service unavailable");
    expect(screen.getByRole("option", { name: /app\.ts/ })).toBeTruthy();
    const retry = screen.getByRole("button", { name: "重试加载插件" });
    fireEvent.keyDown(retry, { key: "Enter" });
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(retry);

    expect(await screen.findByRole("option", { name: /@helper/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fsListTree).toHaveBeenCalledTimes(1);
  });

  it("lists the active desktop workspace for an empty @ query", async () => {
    fsListTree.mockResolvedValue([
      { name: "package.json", path: "package.json", isDirectory: false },
      { name: "app", path: "app", isDirectory: true },
    ]);
    useAppStore.setState({
      workingDirectory: "C:\\projects\\build_project",
      availableSkills: [],
      slashCommands: [],
    });

    render(<MenuOverlay open kind="mention" filter="@" onSelect={() => {}} />);

    await waitFor(() => expect(fsListTree).toHaveBeenCalledWith("C:\\projects\\build_project"));
    expect(listWorkspaceTree).not.toHaveBeenCalled();
    expect(await screen.findByRole("option", { name: /package\.json/ })).toBeTruthy();
    expect(await screen.findByRole("option", { name: /app/ })).toBeTruthy();
  });

  it.each([true, false])("orders @ file-name matches before folders and path-only hits (desktop=%s)", async desktop => {
    isDesktop.mockReturnValue(desktop);
    const search = desktop ? fsSearchFiles : searchWorkspaceFiles;
    search.mockResolvedValue([
      { name: "evidence-folder", path: "evidence-folder", kind: "folder" },
      { name: "evidence-file.md", path: "evidence-file.md", kind: "file" },
      { name: "deep.md", path: "evidence-folder/deep.md", kind: "file" },
      { name: "evidence.md", path: "src/dist/evidence.md", kind: "file" },
      { name: "other.md", path: "other.md", kind: "file" },
    ]);
    const select = vi.fn();
    render(<MenuOverlay open kind="mention" workspaceRoot="/repo" filter="@evidence" onSelect={select} />);
    const rows = await screen.findAllByRole("option");
    expect(rows.map(row => row.querySelector(".composer-menu-name")?.textContent)).toEqual([
      "evidence-file.md", "evidence-folder", "deep.md",
    ]);
    expect(rows.map(row => row.querySelector("svg")?.dataset.sourceIcon)).toEqual(["document", "folder-light-16", "document"]);
    expect(rows[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(select).toHaveBeenCalledWith("folder:evidence-folder");
  });

  it.each([true, false])("ranks Code mentions by full relative path and keeps the same cached Work results (desktop=%s)", async desktop => {
    isDesktop.mockReturnValue(desktop);
    const search = desktop ? fsSearchFiles : searchWorkspaceFiles;
    search.mockResolvedValue([
      { name: "evidence-folder", path: "/repo/evidence-folder", kind: "folder" },
      { name: "evidence-file.md", path: "evidence-file.md", kind: "file" },
      { name: "deep.md", path: "evidence-folder/deep.md", kind: "file" },
    ]);
    const select = vi.fn(), complete = vi.fn();
    const menu = (filter: string) => <MenuOverlay open kind="mention" workspaceRoot="/repo" filter={filter} onSelect={select} onCompleteQuery={complete} />;
    const { rerender } = render(menu("@evidence"));
    const labels = async () => (await screen.findAllByRole("option")).map(row => row.querySelector(".composer-menu-name")?.textContent);
    expect(await labels()).toEqual(["evidence-file.md", "evidence-folder", "deep.md"]);
    act(() => useAppStore.setState({ appMode: "code" }));
    expect(await labels()).toEqual(["evidence-folder", "evidence-file.md", "deep.md"]);
    fireEvent.keyDown(document, { key: "Tab" });
    expect(complete).toHaveBeenCalledWith("evidence-folder/", "@evidence");
    expect(select).not.toHaveBeenCalled();
    rerender(menu("@./evidence"));
    expect(await labels()).toContain("deep.md");
    expect(search).toHaveBeenCalledTimes(1);
    rerender(menu("@evidence-folder/"));
    expect(await labels()).toEqual(["deep.md"]);
  });

  it.each([true, false])("completes only the highlighted directory with Tab and inserts plain files (desktop=%s)", async desktop => {
    isDesktop.mockReturnValue(desktop);
    const search = desktop ? fsSearchFiles : searchWorkspaceFiles;
    search.mockResolvedValue([
      { name: "core", path: "C:\\repo\\src\\core\\", kind: "folder" },
      { name: "core.ts", path: "src/core.ts", kind: "file" },
    ]);
    const select = vi.fn(), complete = vi.fn();
    render(<MenuOverlay open kind="mention" workspaceRoot="C:/repo" filter="@./core" onSelect={select} onCompleteQuery={complete} />);
    const rows = await screen.findAllByRole("option");
    expect(rows[0].textContent).toContain("core.ts");
    fireEvent.keyDown(document, { key: "Tab" });
    expect(select.mock.calls).toEqual([["file:src/core.ts"]]);
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    fireEvent.keyDown(document, { key: "Tab", isComposing: true });
    expect(complete).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(false);
    expect(complete.mock.calls).toEqual([["src/core/", "@./core"]]);
    expect(select).toHaveBeenCalledOnce();
    expect(screen.getByRole("tab", { name: "全部" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document, { key: "Enter" });
    expect(select).toHaveBeenLastCalledWith("folder:C:\\repo\\src\\core\\");
  });

  it("keeps the current mention category and ignores stale folders while a new query is pending or empty", async () => {
    const select = vi.fn(), complete = vi.fn();
    const requests: Array<(results: unknown[]) => void> = [];
    fsSearchFiles.mockImplementation(() => new Promise(resolve => { requests.push(resolve); }));
    const { rerender } = render(<MenuOverlay open kind="mention" workspaceRoot="/repo" filter="@src" onSelect={select} onCompleteQuery={complete} />);
    await waitFor(() => expect(fsSearchFiles).toHaveBeenCalledTimes(1));
    rerender(<MenuOverlay open kind="mention" workspaceRoot="/repo" filter="@src/missing/" onSelect={select} onCompleteQuery={complete} />);
    await act(async () => requests[0]([{ name: "src", path: "src", kind: "folder" }]));
    expect(screen.queryByRole("option")).toBeNull();
    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(true);
    await waitFor(() => expect(fsSearchFiles).toHaveBeenCalledTimes(2));
    await act(async () => requests[1]([]));
    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(true);
    expect(screen.getByRole("tab", { name: "全部" }).getAttribute("aria-selected")).toBe("true");
    expect(complete).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it.each([true, false])("searches ./ paths relative to the root and preserves stable file-name ties (desktop=%s)", async desktop => {
    isDesktop.mockReturnValue(desktop);
    const search = desktop ? fsSearchFiles : searchWorkspaceFiles;
    const paths = ["evidence-z.md", "Z/evidence-a.md", "A/evidence-a.md", "evidence-A.md", "evidence-long.md",
      "build/evidence.md", "a\\coverage\\evidence.md", "src/.next/evidence.md", ".github/evidence.md", "src/buildable/evidence.md"];
    search.mockResolvedValue(paths.map(path => ({ name: path.split(/[/\\]/).pop(), path: "C:/dist/project/" + path, kind: "file" })));
    const select = vi.fn();
    render(<MenuOverlay open kind="mention" workspaceRoot="C:/dist/project" filter="@./evidence#L2" onSelect={select} />);
    const rows = await screen.findAllByRole("option");
    expect(search).toHaveBeenCalledWith("C:/dist/project", "evidence", 10, "all");
    expect(rows.map(row => row.textContent)).toEqual([
      "evidence.md.github", "evidence.mdsrc/buildable", "evidence-A.md", "evidence-a.mdZ", "evidence-a.mdA", "evidence-z.md", "evidence-long.md",
    ]);
    fireEvent.click(rows[3]);
    expect(select).toHaveBeenCalledWith("file:C:/dist/project/Z/evidence-a.md");
  });

  it.each(["tree", "search"])("keeps the %s cache with its composer owner even in a shared workspace", async mode => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const source = mode === "tree" ? fsListTree : fsSearchFiles;
    source.mockResolvedValueOnce([{ name: "first.ts", path: "first.ts", kind: "file", isDirectory: false }])
      .mockResolvedValueOnce([{ name: "second.ts", path: "second.ts", kind: "file", isDirectory: false }]);
    useAppStore.setState({ workingDirectory: "/shared", conversationId: "first" });
    const menu = (ownerKey?: string) => <MenuOverlay open kind="mention" filter={mode === "tree" ? "@" : "@ts"} ownerKey={ownerKey} onSelect={vi.fn()} />;
    const view = render(menu());
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(screen.getByRole("option", { name: /first\.ts/ })).toBeTruthy();
    view.rerender(menu("second"));
    expect(screen.queryByRole("option", { name: /first\.ts/ })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(screen.getByRole("option", { name: /second\.ts/ })).toBeTruthy();
    view.rerender(menu());
    expect(screen.getByRole("option", { name: /first\.ts/ })).toBeTruthy();
    act(() => useAppStore.setState({ conversationId: "second" }));
    expect(screen.getByRole("option", { name: /second\.ts/ })).toBeTruthy();
    expect(source).toHaveBeenCalledTimes(2);
  });

  it("debounces and caches @ file searches while typing", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    fsSearchFiles.mockResolvedValue([
      { name: "README.md", path: "README.md", kind: "file" },
    ]);
    useAppStore.setState({
      workingDirectory: "C:\\projects\\mention-cache",
      availableSkills: [],
      slashCommands: [],
    });

    const { rerender } = render(<MenuOverlay open kind="mention" filter="@r" onSelect={() => {}} />);

    rerender(<MenuOverlay open kind="mention" filter="@re" onSelect={() => {}} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(149);
    });
    expect(fsSearchFiles).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(fsSearchFiles).toHaveBeenCalledTimes(1);
    expect(fsSearchFiles).toHaveBeenLastCalledWith("C:\\projects\\mention-cache", "re", 10, "all");
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("option", { name: /README\.md/ })).toBeTruthy();

    rerender(<MenuOverlay open={false} kind="mention" filter="@re" onSelect={() => {}} />);
    rerender(<MenuOverlay open kind="mention" filter="@re" onSelect={() => {}} />);

    expect(fsSearchFiles).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("option", { name: /README\.md/ })).toBeTruthy();
  });

  it("isolates Web mention caches by workspace and clears the old list while loading", async () => {
    isDesktop.mockReturnValue(false);
    useAppStore.setState({ workingDirectory: "C:\\project-a" });
    let resolveNext!: (value: unknown) => void;
    listWorkspaceTree.mockResolvedValueOnce({ children: [{ name: "old.ts", path: "old.ts", is_dir: false }] })
      .mockReturnValueOnce(new Promise((resolve) => { resolveNext = resolve; }));
    render(<MenuOverlay open kind="mention" filter="@" onSelect={() => {}} />);
    await screen.findByRole("option", { name: /old\.ts/ });

    act(() => useAppStore.setState({ workingDirectory: "C:\\project-b" }));

    expect(screen.queryByRole("option", { name: /old\.ts/ })).toBeNull();
    await act(async () => resolveNext({ children: [{ name: "new.ts", path: "new.ts", is_dir: false }] }));
    expect(screen.getByRole("option", { name: /new\.ts/ })).toBeTruthy();
    expect(listWorkspaceTree).toHaveBeenLastCalledWith("C:\\project-b", ".");
  });

  it("keeps a file search error visible beside matching plugin suggestions", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ plugins: [{ id: "helper@local", name: "helper", marketplace: "local", description: "Helper plugin", enabled: true }] }))));
    fsListTree.mockRejectedValueOnce(new Error("Workspace access denied"));
    useAppStore.setState({ workingDirectory: "C:\\project-a" });
    render(<MenuOverlay open kind="mention" filter="@" onSelect={() => {}} />);

    expect((await screen.findByRole("alert")).textContent).toContain("Workspace access denied");
    expect(await screen.findByRole("option", { name: /helper/i })).toBeTruthy();
    expect(screen.queryByText("未找到文件")).toBeNull();
  });

  it("lists skills for the explicit $ picker without searching files", async () => {
    useAppStore.setState({
      workingDirectory: "C:\\projects\\skill-picker",
      selectedSkills: [],
      availableSkills: [
        {
          name: "openai-docs",
          description: "Use official OpenAI documentation",
          display_name: "OpenAI Docs",
          source_level: "builtin",
          triggers: ["minicode", "docs"],
          allow_implicit_invocation: false,
          mcp_dependencies: ["docs"],
        },
      ],
      slashCommands: [],
    });

    render(<MenuOverlay open kind="skill" filter="$open" onSelect={() => {}} />);

    expect(fsListTree).not.toHaveBeenCalled();
    expect(fsSearchFiles).not.toHaveBeenCalled();
    expect(screen.getByRole("option", { name: /OpenAI Docs/ })).toBeTruthy();
    expect(screen.getByText("仅显式调用 · MCP: docs")).toBeTruthy();
    expect(screen.getByText("内置")).toBeTruthy();
  });

  it("lists installed skills after entering the singular /skill picker", async () => {
    useAppStore.setState({
      selectedSkills: [],
      availableSkills: [
        { name: "openai-docs", description: "Use official OpenAI documentation", source_level: "builtin" },
      ],
      slashCommands: [
        { name: "skill", command: "skill", label: "/skill", description: "Choose a skill", type: "local" },
      ],
    });

    render(<MenuOverlay open kind="slash" filter="/skill " onSelect={() => {}} />);

    expect(screen.getByRole("option", { name: /openai-docs/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /^\/skill/ })).toBeNull();
  });

  it("keeps a real template /skill command separate from the legacy skill argument picker", () => {
    useAppStore.setState({
      availableSkills: [{ name: "openai-docs", description: "Read documentation" }],
      slashCommands: [{ name: "skill", command: "skill", label: "/skill", type: "template", source: "project", description: "Project prompt" }],
    });
    render(<MenuOverlay open kind="slash" filter="/skill " onSelect={vi.fn()} />);
    expect(screen.getByRole("listbox").getAttribute("data-skills-picker")).toBe("false");
    expect(screen.queryByRole("option", { name: /openai-docs/ })).toBeNull();
  });

  it("prioritizes the exact /skill command over the fuzzy /skills match on Enter", async () => {
    useAppStore.setState({
      selectedSkills: [],
      availableSkills: [],
      slashCommands: [
        { name: "skills", command: "skills", label: "/skills", description: "Manage skills", type: "local" },
        { name: "skill", command: "skill", label: "/skill", description: "Choose a skill", type: "local" },
      ],
    });
    const onSelect = vi.fn();

    render(<MenuOverlay open kind="slash" filter="/skill" onSelect={onSelect} />);

    expect(screen.getByRole("option", { name: /\/skill Choose a skill/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document, { key: "Enter" });

    expect(onSelect).toHaveBeenCalledWith("/skill");
  });

  it("keeps an exact namespaced project command selected on Enter", async () => {
    useAppStore.setState({
      selectedSkills: [],
      availableSkills: [],
      slashCommands: [
        { name: "review", command: "review", label: "/review", description: "General review", type: "template" },
        { name: "review:security", command: "review:security", label: "/review:security", description: "Security review", type: "template" },
      ],
    });
    const onSelect = vi.fn();

    render(<MenuOverlay open kind="slash" filter="/review:security" onSelect={onSelect} />);

    expect(screen.getByRole("option", { name: /\/review:security Security review/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document, { key: "Enter" });

    expect(onSelect).toHaveBeenCalledWith("/review:security");
  });

  it("keeps skills discoverable in the root slash menu even with many commands", async () => {
    useAppStore.setState({
      workingDirectory: "C:\\projects\\slash-skills",
      selectedSkills: [],
      availableSkills: [
        { name: "browser", description: "Control the in-app browser", source_level: "personal" },
        { name: "openai-docs", description: "Use official OpenAI docs", source_level: "builtin" },
      ],
      slashCommands: Array.from({ length: 30 }, (_, index) => ({
        name: `cmd-${index}`,
        command: `cmd-${index}`,
        label: `/cmd-${index}`,
        description: `Command ${index}`,
        type: "protocol" as const,
      })),
    });

    render(<MenuOverlay open kind="slash" filter="/" onSelect={() => {}} />);

    expect(screen.getByText("技能")).toBeTruthy();
    expect(screen.getByRole("option", { name: /browser/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /openai-docs/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /cmd-29/ })).toBeTruthy();
  });
});


type ComposerStyleOptions = { width?: number; superellipse?: boolean };

const mountComposerApplicationStyles = async ({ width = 760, superellipse = false }: ComposerStyleOptions = {}) => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { default: postcss } = await import("postcss");
  const { default: tailwindcss } = await import("tailwindcss");
  const sourceRoot = resolve(process.cwd(), "src");
  const main = readFileSync(resolve(sourceRoot, "main.tsx"), "utf8");
  const imports = Array.from(main.matchAll(/^import\s+["']([^"']+\.css)["'];/gm), match => match[1]);
  const utility = await postcss([tailwindcss({
    content: [{ raw: '<div class="relative"></div>', extension: "html" }], corePlugins: { preflight: false },
  })]).process("@tailwind utilities;", { from: undefined });
  const style = document.createElement("style");
  // Keep actual application CSS and the generated utility in the observed
  // production order. JSDOM has no container layout or pointer hit testing;
  // select its CSSOM container branches for this fixture's declared width.
  style.textContent = imports.map(file => readFileSync(resolve(sourceRoot, file), "utf8")).join("\n") + "\n" + utility.css;
  document.head.appendChild(style);
  const projectRules = (rules: CSSRuleList): string => Array.from(rules, rule => {
    const group = rule as CSSRule & { cssRules?: CSSRuleList; conditionText?: string };
    const kind = rule.constructor.name;
    if (!group.cssRules || kind === "CSSStyleRule") return rule.cssText;
    if (kind === "CSSContainerRule") {
      const condition = group.conditionText ?? "";
      const maxWidth = condition.match(/^composer\s+\(max-width:\s*(\d+)px\)$/);
      if (maxWidth) return width <= Number(maxWidth[1]) ? projectRules(group.cssRules) : "";
    }
    if (kind === "CSSSupportsRule" && group.conditionText === "(corner-shape: superellipse(1.5))") {
      return superellipse ? projectRules(group.cssRules) : "";
    }
    const header = kind === "CSSMediaRule" && group.conditionText === "(hover: hover)"
      ? "@media all " : rule.cssText.slice(0, rule.cssText.indexOf("{"));
    return `${header}{${projectRules(group.cssRules)}}`;
  }).join("\n");
  style.textContent = projectRules(style.sheet!.cssRules)
    .replace(/:hover\b/g, "[data-css-hover]")
    .replace(/:focus-visible\b/g, "[data-css-focus-visible]");
  return style;
};

const composerComputedValue = (element: Element, property: string): string => {
  const lookup = (name: string): string => {
    for (let current: Element | null = element; current; current = current.parentElement) {
      const value = getComputedStyle(current).getPropertyValue(name).trim();
      if (value) return value;
    }
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  };
  const substitute = (source: string, seen = new Set<string>()): string => {
    let result = source;
    for (let start = result.indexOf("var("); start >= 0; start = result.indexOf("var(")) {
      let depth = 1, end = start + 4, comma = -1;
      for (; end < result.length && depth; end++) {
        if (result[end] === "(") depth++;
        else if (result[end] === ")") depth--;
        else if (result[end] === "," && depth === 1 && comma < 0) comma = end;
      }
      const name = result.slice(start + 4, comma < 0 ? end - 1 : comma).trim();
      const fallback = comma < 0 ? "" : result.slice(comma + 1, end - 1).trim();
      const value = seen.has(name) ? fallback : lookup(name) || fallback;
      const nested = substitute(value, new Set([...seen, name]));
      result = result.slice(0, start) + nested + result.slice(end);
    }
    return result;
  };
  let current: Element | null = element;
  let value = "";
  while (current && !value) {
    const candidate = getComputedStyle(current).getPropertyValue(property).trim();
    if (candidate !== "inherit" && candidate !== "unset") value = candidate;
    current = current.parentElement;
  }
  return substitute(value).trim();
};

const composerLength = (element: Element, property: string): number => {
  const value = composerComputedValue(element, property);
  const product = value.match(/^calc\(\s*([\d.]+)px\s*\*\s*([\d.]+)\s*\)$/);
  const ratio = value.match(/^calc\(\s*([\d.]+)\s*\/\s*([\d.]+)\s*\)$/);
  const unitless = value.match(/^calc\(\s*([\d.]+)\s*\)$/);
  if (unitless && property === "line-height") return Number(unitless[1]) * composerLength(element, "font-size");
  if (ratio) return Number(ratio[1]) / Number(ratio[2]) * composerLength(element, "font-size");
  return product ? Number(product[1]) * Number(product[2]) : Number.parseFloat(value);
};

const paintComposerTheme = (theme: "light" | "dark") => applyTheme(theme, {
  appearanceColors: { light: null, dark: null }, appearanceThemes: { light: null, dark: null },
});

describe("composer native surfaces after the production stylesheet chain", () => {
  let previousStore: ReturnType<typeof useAppStore.getState>;
  let previousRootStyle: string;
  let previousBodyStyle: string;
  let previousTheme: string | null;
  let previousWindowType: string | null;
  beforeEach(() => {
    previousStore = useAppStore.getState();
    previousRootStyle = document.documentElement.style.cssText;
    previousBodyStyle = document.body.style.cssText;
    previousTheme = document.documentElement.getAttribute("data-theme");
    previousWindowType = document.documentElement.getAttribute("data-minicode-window-type");
    document.documentElement.setAttribute("data-minicode-window-type", "electron");
    vi.useRealTimers();
    isDesktop.mockReturnValue(true);
    fsListTree.mockReset().mockResolvedValue([]);
    fsSearchFiles.mockReset().mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [] })));
    __clearMentionFileCacheForTests();
    useAppStore.setState({
      workingDirectory: "C:/UI-project", appMode: "cowork", conversations: [], conversationId: null,
      activeConversationDraftId: null, pendingConversationSwitchId: null, pendingConversationCreateId: null,
      composerDraftsReady: true, draft: "Unsent UI draft", workspaceGit: null, messages: [],
      recentWorkspaces: [{ path: "C:/UI-project", name: "UI 项目" }, { path: "C:/UI-long", name: "用于检查字号与宽度的长中文项目名称" }],
      selectedSkills: [], availableSkills: [], slashCommands: [], contextUsage: null, isConnected: false,
      permissionMode: "auto", agentMode: "build", isStreaming: false, reducedMotion: true,
      currentModel: "gpt-5", modelsSource: "live", availableModels: ["gpt-5"],
      runtimeSession: null, runtimeCapabilities: { permission: { available_modes: ["confirm", "auto", "bypass"] } },
      prMonitor: null, prStatusIssue: null,
    });
    paintComposerTheme("light");
    applyTextScale(1);
  });
  afterEach(() => {
    cleanup();
    useAppStore.setState(previousStore);
    document.documentElement.style.cssText = previousRootStyle;
    document.body.style.cssText = previousBodyStyle;
    for (const [name, value] of [["data-theme", previousTheme], ["data-minicode-window-type", previousWindowType]] as const) {
      if (value === null) document.documentElement.removeAttribute(name);
      else document.documentElement.setAttribute(name, value);
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["light", "dark"] as const)("uses the 28px project trigger and an independent clear slot in %s", async theme => {
    const style = await mountComposerApplicationStyles({ superellipse: true });
    paintComposerTheme(theme);
    try {
      const view = render(<div id="root"><div className="composer-container" style={{ width: 760 }}><ProjectScopePicker /></div></div>);
      const trigger = screen.getByRole("button", { name: "选择项目" });
      const wrapper = trigger.parentElement!;
      const clear = wrapper.querySelector<HTMLButtonElement>("[data-clear-selector-button]")!;
      expect(clear.getAttribute("aria-label")).toBe("不在项目中工作");
      const icon = trigger.querySelector("[data-clear-selector-icon]")!;
      expect(composerLength(trigger, "font-size")).toBe(13);
      expect(composerComputedValue(trigger, "font-weight")).toBe("430");
      expect(composerLength(trigger, "line-height")).toBe(18);
      expect(getComputedStyle(trigger).height).toBe("28px");
      expect(getComputedStyle(trigger).padding).toBe("0px 8px");
      expect(getComputedStyle(trigger).gap).toBe("6px");
      expect(getComputedStyle(trigger).maxWidth).toBe("224px");
      expect(getComputedStyle(clear).width).toBe("28px");
      expect(getComputedStyle(clear).height).toBe("28px");
      expect(getComputedStyle(clear).position).toBe("absolute");
      expect(getComputedStyle(clear.parentElement!).position).toBe("static");
      expect(getComputedStyle(clear).opacity).toBe("0");
      expect(getComputedStyle(clear).pointerEvents).toBe("none");
      wrapper.setAttribute("data-css-hover", "");
      fireEvent.pointerEnter(wrapper);
      expect(getComputedStyle(clear).opacity).toBe("1");
      expect(getComputedStyle(clear).pointerEvents).toBe("auto");
      expect(getComputedStyle(icon).opacity).toBe("0");
      expect(getComputedStyle(trigger).background).toBe("var(--composer-ghost-hover)");
      expect(composerComputedValue(trigger, "background")).toMatch(theme === "light" ? /\/\s*\.055\)/ : /\/\s*\.08\)/);
      wrapper.removeAttribute("data-css-hover");
      fireEvent.pointerLeave(wrapper);
      expect(getComputedStyle(icon).opacity).toBe("1");
      expect(getComputedStyle(clear).opacity).toBe("0");
      fireEvent.click(trigger);
      const menu = screen.getByRole("dialog", { name: "选择项目" });
      const row = screen.getByRole("option", { name: "用于检查字号与宽度的长中文项目名称" });
      expect(menu.parentElement).toBe(document.body);
      expect(getComputedStyle(menu).position).toBe("fixed");
      expect(getComputedStyle(menu).bottom).toBe("auto");
      expect(getComputedStyle(menu).right).toBe("auto");
      expect(getComputedStyle(menu).minWidth).toBe("260px");
      expect(getComputedStyle(menu).maxWidth).toBe(`${window.innerWidth - 16}px`);
      expect(composerComputedValue(menu, "backdrop-filter")).toBe("blur(8px)");
      expect(getComputedStyle(menu).borderTopWidth).toBe("0px");
      expect(composerLength(menu, "border-radius")).toBe(16);
      expect(composerLength(row, "border-radius")).toBe(12);
      expect(composerLength(row, "font-size")).toBe(13);
      expect(composerLength(row, "line-height")).toBeCloseTo(13 * 1.25 / .875, 4);
      expect(getComputedStyle(row).padding).toBe("5px 8px");
      expect(getComputedStyle(icon).opacity).toBe("1");
      expect(getComputedStyle(clear).opacity).toBe("0");
      const search = screen.getByRole("combobox", { name: "搜索项目" });
      fireEvent.keyDown(search, { key: "Home" });
      expect(document.activeElement).toBe(search);
      const focusedRow = screen.getByRole("option", { name: "UI 项目", selected: true });
      expect(search.getAttribute("aria-activedescendant")).toBe(focusedRow.id);
      expect(focusedRow.querySelector(".composer-project-selected")).not.toBeNull();
      expect(row.getAttribute("aria-selected")).toBe("false");
      focusedRow.setAttribute("data-css-focus-visible", "");
      expect(getComputedStyle(focusedRow).outline).toBe("none");
      expect(composerComputedValue(focusedRow, "background")).toMatch(theme === "light" ? /\/\s*\.055\)/ : /\/\s*\.08\)/);
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "选择项目" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(view.container.querySelectorAll(".composer-project-trigger-wrapper")).toHaveLength(1);
    } finally { style.remove(); }
  });

  it.each([
    { width: 760, host: "electron", visible: true }, { width: 475, host: "electron", visible: false },
    { width: 301, host: "web", visible: true }, { width: 300, host: "web", visible: false },
  ])("keeps the folder slot when clear is unavailable at $width px on $host", async ({ width, host, visible }) => {
    const style = await mountComposerApplicationStyles({ width });
    document.documentElement.setAttribute("data-minicode-window-type", host);
    try {
      render(<div id="root"><div className="composer-container" style={{ width }}><ProjectScopePicker /></div></div>);
      const trigger = screen.getByRole("button", { name: "选择项目" });
      const wrapper = trigger.parentElement!;
      const clear = wrapper.querySelector<HTMLButtonElement>("[data-clear-selector-button]")!;
      expect(clear.getAttribute("aria-label")).toBe("不在项目中工作");
      wrapper.setAttribute("data-css-hover", "");
      expect(getComputedStyle(clear).display === "none").toBe(!visible);
      expect(getComputedStyle(trigger.querySelector("[data-clear-selector-icon]")!).opacity).toBe(visible ? "0" : "1");
    } finally { style.remove(); }
  });

  it.each(["light", "dark"] as const)("shares 13px file/folder typography and real keyboard highlighting in %s", async theme => {
    const style = await mountComposerApplicationStyles();
    paintComposerTheme(theme);
    fsSearchFiles.mockResolvedValue([
      { name: "UI长中文文件名称.ts", path: "src/UI长中文文件名称.ts", kind: "file" },
      { name: "UI目录", path: "src/UI目录/", kind: "folder" },
    ]);
    const select = vi.fn();
    try {
      render(<div id="root"><MenuOverlay open kind="mention" filter="@UI" onSelect={select} /></div>);
      const options = await screen.findAllByRole("option");
      expect(options).toHaveLength(2);
      const header = screen.getByText("文件", { selector: ".composer-menu-section-label" });
      const menu = screen.getByRole("listbox");
      expect(menu.matches('[data-kind="mention"]')).toBe(true);
      expect(getComputedStyle(menu).backdropFilter).toBe("none");
      expect(getComputedStyle(menu).background).toBe("var(--codex-surface-elevated-secondary)");
      expect(options[0].querySelector('[data-source-icon="typescript"]')).toBeTruthy();
      expect(options[1].querySelector('[data-source-icon="folder-light-16"]')).toBeTruthy();
      expect(composerLength(options[0], "border-radius")).toBe(12);
      expect(composerLength(options[1], "border-radius")).toBe(12);
      for (const option of options) {
        expect(getComputedStyle(option).contentVisibility).toBe("auto");
        expect(getComputedStyle(option).containIntrinsicBlockSize).toBe("auto 1lh");
        expect(getComputedStyle(option).overflow).toBe("hidden");
      }
      for (const item of [...options, header]) {
        expect(composerLength(item, "font-size")).toBe(13);
        expect(composerLength(item, "line-height")).toBeCloseTo(13 * 1.25 / .875, 4);
        expect(composerComputedValue(item, "font-weight")).toBe("430");
      }
      expect(getComputedStyle(header).padding).toBe("4px 8px");
      expect(getComputedStyle(options[0]).padding).toBe("5px 8px");
      expect(getComputedStyle(options[0]).gap).toBe("6px");
      expect(options[0].querySelector("svg")?.getAttribute("width")).toBe("16");
      expect(getComputedStyle(options[0]).opacity).toBe("1");
      expect(Number(getComputedStyle(options[1]).opacity)).toBe(.75);
      fireEvent.keyDown(document, { key: "ArrowDown" });
      expect(options[1].getAttribute("aria-selected")).toBe("true");
      expect(getComputedStyle(options[1]).opacity).toBe("1");
      expect(Number(getComputedStyle(options[0]).opacity)).toBe(.75);
      applyTextScale(1.2);
      expect(composerLength(options[1], "font-size")).toBe(16);
      expect(composerLength(header, "font-size")).toBe(16);
      applyTextScale(1);
      fireEvent.keyDown(document, { key: "Enter" });
      expect(select).toHaveBeenCalledWith("folder:src/UI目录/");
      expect(fsSearchFiles).toHaveBeenCalledWith("C:/UI-project", "UI", 10, "all");
    } finally { style.remove(); }
  });

  it.each(["light", "dark"] as const)("renders the add caller as one solid suggestion surface in %s", async theme => {
    const style = await mountComposerApplicationStyles({ superellipse: true });
    paintComposerTheme(theme);
    const owner = document.createElement("textarea");
    owner.value = "Unsent UI draft";
    document.body.appendChild(owner);
    owner.focus();
    const close = vi.fn();
    try {
      render(<div id="root"><div className="composer-container"><ComposerAddMenu workspaceRoot="C:/UI-project"
        planMode={false} planAvailable showGoal goalAvailable={false} onFiles={vi.fn()} onGoal={vi.fn()} onPlan={vi.fn()}
        onPlugin={vi.fn()} onClose={close} /></div></div>);
      const menu = screen.getByRole("menu", { name: "添加内容" });
      menu.closest(".composer-container")!.prepend(owner);
      owner.focus();
      expect(menu.matches(".composer-menu-list.composer-add-menu")).toBe(true);
      expect(document.querySelectorAll(".composer-add-menu")).toHaveLength(1);
      expect(getComputedStyle(menu).position).toBe("relative");
      expect(getComputedStyle(menu.parentElement!).position).toBe("absolute");
      expect(composerComputedValue(menu, "backdrop-filter")).toBe("blur(8px)");
      expect(composerComputedValue(menu, "box-shadow")).toMatch(/0(?:px)? 8px 16px -4px/);
      expect(["0px", "medium"]).toContain(getComputedStyle(menu).borderTopWidth);
      expect(getComputedStyle(menu).borderTopStyle).toBe("none");
      expect(getComputedStyle(menu).minWidth).toBe("220px");
      expect(composerLength(menu, "border-radius")).toBe(16);
      expect(screen.queryByText("添加", { selector: ".composer-menu-section-label" })).toBeNull();
      const goal = screen.getByRole("menuitem", { name: /目标/ });
      const plan = screen.getByRole("menuitem", { name: /计划模式/ });
      for (const item of [goal, plan]) {
        expect(composerLength(item, "font-size")).toBe(13);
        expect(composerLength(item, "line-height")).toBeCloseTo(13 * 1.25 / .875, 4);
        expect(composerComputedValue(item, "font-weight")).toBe("430");
        expect(getComputedStyle(item).padding).toBe("5px 8px");
      }
      expect(Number(getComputedStyle(goal).opacity)).toBe(.5);
      expect(Number(getComputedStyle(plan).opacity)).toBe(.75);
      expect(composerLength(plan, "border-radius")).toBe(10);
      fireEvent.mouseEnter(plan);
      expect(getComputedStyle(plan).opacity).toBe("1");
      expect(getComputedStyle(plan).background).toBe("var(--composer-ghost-hover)");
      expect(composerComputedValue(plan, "background")).toMatch(theme === "light" ? /\/\s*\.055\)/ : /\/\s*\.08\)/);
      document.documentElement.style.setProperty("--app-color-background-button-secondary-hover", "rgba(12, 34, 56, 0.18)");
      expect(composerComputedValue(plan, "background").replace(/\s/g, "")).toBe("rgba(12,34,56,0.18)");
      fireEvent.keyDown(owner, { key: "Escape" });
      expect(close).toHaveBeenCalledWith(false);
      expect(owner.value).toBe("Unsent UI draft");
    } finally { owner.remove(); style.remove(); }
  });

  it.each(["light", "dark"] as const)("bounds wrapped ComposerAddMenu row buttons so long descriptions ellipsize cleanly in %s", async theme => {
    const style = await mountComposerApplicationStyles({ superellipse: true });
    paintComposerTheme(theme);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [
      {
        id: "deep-research@minicode-bundled",
        name: "deep-research",
        displayName: "Deep Research",
        shortDescription: "深度研究并生成 DOCX 文档",
        marketplace: "minicode-bundled",
        enabled: true,
      },
    ] })));
    try {
      render(
        <div id="root">
          <div className="composer-container">
            <ComposerAddMenu
              workspaceRoot="C:/UI-project"
              planMode={false}
              planAvailable
              showGoal
              goalAvailable
              onFiles={vi.fn()}
              onGoal={vi.fn()}
              onPlan={vi.fn()}
              onPlugin={vi.fn()}
              onClose={vi.fn()}
            />
          </div>
        </div>,
      );
      const menu = screen.getByRole("menu", { name: "添加内容" });
      const item = await screen.findByRole("menuitem", { name: /Deep Research/ });
      const description = item.querySelector<HTMLElement>(".composer-menu-description")!;
      const titleRow = item.querySelector<HTMLElement>(".composer-menu-name")!.parentElement!;

      expect(getComputedStyle(menu).maxWidth).toBe("min(280px, calc(100vw - 32px))");
      expect(getComputedStyle(menu).overflowX).toBe("hidden");
      expect(item.parentElement?.parentElement).toBe(menu);

      // Even though each <button className="composer-menu-item"> is wrapped in a <div>,
      // add-menu rules must constrain it to the menu width so text ellipsizes instead of clipping.
      const itemStyle = getComputedStyle(item);
      expect(itemStyle.width).toBe("100%");
      expect(itemStyle.maxWidth).toBe("100%");
      expect(itemStyle.boxSizing).toBe("border-box");
      expect(itemStyle.overflow).toBe("hidden");
      expect(itemStyle.textAlign).toBe("left");

      // Title row shrinks safely when needed and never pushes the description off-row.
      expect(titleRow.style.maxWidth).toBe("65%");
      expect(titleRow.style.flex).toBe("0 1 auto");

      const descStyle = getComputedStyle(description);
      expect(description.textContent).toBe("深度研究并生成 DOCX 文档");
      expect(descStyle.minWidth).toBe("0px");
      expect(descStyle.overflow).toBe("hidden");
      expect(descStyle.textOverflow).toBe("ellipsis");
      expect(descStyle.whiteSpace).toBe("nowrap");
      expect(descStyle.flexGrow).toBe("1");
      expect(descStyle.flexShrink).toBe("1");
      expect(["0", "0%", "0px"]).toContain(descStyle.flexBasis);

      // Hover/highlight state rules also apply to the wrapped add-menu button.
      fireEvent.mouseEnter(item);
      expect(item.getAttribute("data-highlighted")).toBe("true");
      expect(getComputedStyle(item).opacity).toBe("1");
      expect(composerComputedValue(item, "background")).toMatch(theme === "light" ? /\/\s*\.055\)/ : /\/\s*\.08\)/);
    } finally {
      style.remove();
    }
  });

  it.each([760, 480, 320])("keeps the actual permission menu anchored to the footer at $0 px after the late relative utility", async width => {
    const style = await mountComposerApplicationStyles({ width });
    try {
      render(<div id="root"><div className="composer-container" style={{ width }}><FooterRow sendState="disabled" onSend={vi.fn()} /></div></div>);
      const trigger = screen.getByRole("button", { name: "更改权限" });
      const picker = trigger.parentElement!;
      expect(picker.classList.contains("relative")).toBe(true);
      fireEvent.click(trigger);
      const menu = screen.getByRole("listbox", { name: "更改权限" });
      expect(getComputedStyle(picker).position).toBe(width <= 480 ? "static" : "relative");
      expect(getComputedStyle(trigger).height).toBe("26px");
      expect(screen.getAllByRole("option").map(option => option.getAttribute("aria-label"))).toEqual(["请求批准", "帮我批准"]);
      expect(menu.textContent).toContain("编辑外部文件和使用互联网时始终询问");
      expect(composerComputedValue(menu, "min-width")).toBe(width <= 480 ? "0px" : "320px");
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByRole("listbox", { name: "更改权限" })).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally { style.remove(); }
  });

  it("W5FE1-08: filters non-source-ranked context threads by query in work ranking context", () => {
    const sections = [
      {
        id: "threads",
        title: "聊天",
        showTitle: true,
        items: [
          { key: "thread:1", label: "Fix billing timeout", detail: "Payments", data: "1" },
          { key: "thread:2", label: "Design landing hero", detail: "Marketing", data: "2" },
        ],
      },
      {
        id: "files",
        title: "文件",
        showTitle: true,
        queryMatchMode: "source-ranked" as const,
        items: [
          { key: "file:1", label: "src/app.ts", detail: "src/app.ts", data: "src/app.ts" },
        ],
      },
    ];
    const ranked = rankComposerSuggestions(sections, "billing", [], "work", "en", false);
    const threadItems = ranked.find((section) => section.id === "threads")?.items ?? [];
    const fileItems = ranked.find((section) => section.id === "files")?.items ?? [];
    expect(threadItems.map((item) => item.key)).toEqual(["thread:1"]);
    expect(fileItems.map((item) => item.key)).toEqual(["file:1"]);

    const unmatched = rankComposerSuggestions(sections, "zzzz-no-match", [], "work", "en", false);
    expect(unmatched.find((section) => section.id === "threads")?.items ?? []).toEqual([]);
  });

  it("W14A-HOLD-06 (W11UI-13): Tab cycles mention category tabs all -> files -> threads -> all without selecting, while Enter selects", async () => {
    const onSelect = vi.fn();
    useAppStore.setState({
      workingDirectory: "/repo",
      conversations: [
        { id: "conv-tab-1", title: "Billing retry thread", updatedAt: new Date().toISOString() },
      ],
      mentionResults: [
        { name: "app.ts", path: "src/app.ts", kind: "file" },
      ],
    });
    render(<MenuOverlay open kind="mention" filter="" onSelect={onSelect} />);
    const allTab = screen.getByRole("tab", { name: "全部" });
    const filesTab = screen.getByRole("tab", { name: "文件" });
    const threadsTab = screen.getByRole("tab", { name: "聊天" });
    expect(allTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(document, { key: "Tab" });
    await waitFor(() => expect(filesTab.getAttribute("aria-selected")).toBe("true"));
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Tab" });
    await waitFor(() => expect(threadsTab.getAttribute("aria-selected")).toBe("true"));
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Tab" });
    await waitFor(() => expect(allTab.getAttribute("aria-selected")).toBe("true"));
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it.each(["light", "dark"] as const)("aligns composer send button, warning token, 480px collapse, and popover item radii in %s", async theme => {
    const style = await mountComposerApplicationStyles({ width: 760 });
    paintComposerTheme(theme);
    useAppStore.setState({
      permissionMode: "bypass",
      runtimeCapabilities: {
        permission: { available_modes: ["confirm", "auto", "bypass"] },
      } as never,
    });
    try {
      const { unmount } = render(
        <div id="root">
          <div className="composer-container" style={{ width: 760 }}>
            <FooterRow sendState="idle" onSend={vi.fn()} />
          </div>
        </div>,
      );
      const sendBtn = document.querySelector<HTMLButtonElement>(".composer-send-btn")!;
      expect(getComputedStyle(sendBtn).width).toBe("28px");
      expect(getComputedStyle(sendBtn).height).toBe("28px");
      const permBtn = screen.getByRole("button", { name: "更改权限" });
      expect(permBtn.getAttribute("data-warning")).toBe("true");
      expect(getComputedStyle(permBtn).color).toBe("var(--color-text-warning)");
      expect(getComputedStyle(document.documentElement).getPropertyValue("--color-text-warning").trim()).toBe(
        theme === "dark" ? "#e25507" : "#923b0f",
      );
      unmount();

      // At 480px, the icon-only collapse and compact 26px width apply together (no 461–480px gap).
      style.remove();
      const narrowStyle = await mountComposerApplicationStyles({ width: 475 });
      try {
        render(
          <div id="root">
            <div className="composer-container" style={{ width: 475 }}>
              <FooterRow sendState="idle" onSend={vi.fn()} />
            </div>
          </div>,
        );
        const narrowPermBtn = screen.getByRole("button", { name: "更改权限" });
        expect(getComputedStyle(narrowPermBtn).width).toBe("26px");
        expect(getComputedStyle(narrowPermBtn).paddingLeft).toBe("0px");
        expect(getComputedStyle(narrowPermBtn).gap).toBe("0px");
        const label = narrowPermBtn.querySelector(".composer-control-label")!;
        expect(getComputedStyle(label).display).toBe("none");
      } finally {
        narrowStyle.remove();
      }
    } finally {
      style.remove();
    }
  });

  it("renders verbatim upstream en-US permission descriptions, hover rule, and warning token without stale hex", async () => {
    const style = await mountComposerApplicationStyles({ width: 760 });
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const composerCss = readFileSync(resolve(process.cwd(), "src/composer/composer.css"), "utf8");
    expect(composerCss).toContain(".composer-permission-heading button:hover { color: var(--codex-text-foreground-tertiary, var(--text-secondary)); }");
    expect(composerCss).not.toContain("#c25525");
    expect(composerCss).not.toContain("#fb923c");
    try {
      const refEl = createRef<HTMLDivElement>();
      render(
        <LanguageProvider locale="en-US">
          <div id="root">
            <div className="composer-container" style={{ width: 760 }}>
              <ComposerPermissionPicker
                refEl={refEl}
                open
                setOpen={vi.fn()}
                mode="confirm"
                availableModes={["confirm", "auto", "bypass"]}
                showFullAccess
                onSelect={vi.fn()}
              />
            </div>
          </div>
        </LanguageProvider>,
      );
      const menu = screen.getByRole("listbox", { name: "Change permissions" });
      expect(menu.textContent).toContain("Always ask to edit external files and use the internet");
      expect(menu.textContent).toContain("Only ask for actions detected as potentially unsafe");
      expect(menu.textContent).toContain("Unrestricted access to the internet and any file on your computer");
      expect(Array.from(menu.querySelectorAll('[role="option"] .composer-menu-choice-icon [data-source-icon]')).map(el => el.getAttribute("data-source-icon"))).toEqual([
        "approval-hand",
        "terminal-shield-light-20",
        "shield-exclamationmark-light-20",
      ]);
      expect(screen.getByRole("button", { name: "Change permissions" }).querySelector("[data-source-icon]")?.getAttribute("data-source-icon")).toBe("hand-light-16");
      cleanup();

      for (const [mode, icon] of [["auto", "terminal-shield-light-20"], ["bypass", "shield-exclamationmark-light-20"]] as const) {
        render(
          <LanguageProvider locale="en-US">
            <ComposerPermissionPicker
              refEl={createRef<HTMLDivElement>()}
              open={false}
              setOpen={vi.fn()}
              mode={mode}
              availableModes={["confirm", "auto", "bypass"]}
              showFullAccess
              onSelect={vi.fn()}
            />
          </LanguageProvider>,
        );
        expect(screen.getByRole("button", { name: "Change permissions" }).querySelector("[data-source-icon]")?.getAttribute("data-source-icon")).toBe(icon);
        cleanup();
      }

      // Also verify Escape dismissal and focus restoration via FooterRow in en-US.
      useAppStore.setState({
        permissionMode: "confirm",
        runtimeCapabilities: {
          permission: { available_modes: ["confirm", "auto", "bypass"] },
        } as never,
      });
      render(
        <LanguageProvider locale="en-US">
          <div id="root">
            <div className="composer-container" style={{ width: 760 }}>
              <FooterRow sendState="idle" onSend={vi.fn()} />
            </div>
          </div>
        </LanguageProvider>,
      );
      const trigger = screen.getByRole("button", { name: "Change permissions" });
      fireEvent.click(trigger);
      const footerMenu = screen.getByRole("listbox", { name: "Change permissions" });
      expect(footerMenu.textContent).toContain("Always ask to edit external files and use the internet");
      expect(footerMenu.textContent).toContain("Only ask for actions detected as potentially unsafe");
      fireEvent.keyDown(footerMenu, { key: "Escape" });
      expect(screen.queryByRole("listbox", { name: "Change permissions" })).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally {
      style.remove();
    }
  });
});
