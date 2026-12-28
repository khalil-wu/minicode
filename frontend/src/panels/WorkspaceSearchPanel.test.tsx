/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { WorkspaceSearchPanel } from "./WorkspaceSearchPanel";
import { searchWorkspaceText } from "../protocol/workspace-search";
import { applyWorkspaceBufferEdits } from "./apply-workspace-buffer-edits";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";

vi.hoisted(() => Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../protocol/workspace-search", async (original) => ({ ...await original<typeof import("../protocol/workspace-search")>(), searchWorkspaceText: vi.fn() }));
vi.mock("./apply-workspace-buffer-edits", async (original) => ({ ...await original<typeof import("./apply-workspace-buffer-edits")>(), applyWorkspaceBufferEdits: vi.fn(async () => {}) }));
vi.mock("./monaco-editor-features", () => ({ loadMiniCodeEditorFeatures: vi.fn(async () => {}) }));
vi.mock("@monaco-editor/react", () => ({ loader: { config: vi.fn() }, DiffEditor: ({ original, modified }: { original: string; modified: string }) => <div aria-label="只读实际差异"><del>{original}</del><ins>{modified}</ins></div> }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const content = "😀 foo\r\nfoo\r\n";
const match = (id: string, offset: number, line: number, column: number) => ({ id, offset, length: 3, line, column, end_line: line, end_column: column + 3, text: "foo", snippet: "foo", groups: [], named_groups: {} });

describe("project search and selected replacement UI", () => {
  it("invalidates a pending query before a late result can enable replacement", async () => {
    const workspace = "/search-query-invalidation";
    useAppStore.setState({ workingDirectory: workspace, editorTabs: [] });
    let finish!: (value: Awaited<ReturnType<typeof searchWorkspaceText>>) => void;
    vi.mocked(searchWorkspaceText).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<WorkspaceSearchPanel />);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索项目内容" }), { target: { value: "foo" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索", exact: true }));
    const signal = vi.mocked(searchWorkspaceText).mock.calls[0][3]!;
    fireEvent.change(screen.getByRole("textbox", { name: "搜索项目内容" }), { target: { value: "bar" } });
    expect(signal.aborted).toBe(true);
    finish({ workspace_root: workspace, files: [], match_count: 7, truncated: false, issues: [] });
    await waitFor(() => expect(screen.getByRole("button", { name: "搜索", exact: true }).hasAttribute("disabled")).toBe(false));
    expect(screen.queryByText(/已显示 7/)).toBeNull();
    expect(screen.getByRole("button", { name: /预览选中替换/ }).hasAttribute("disabled")).toBe(true);
  });
  it("searches live buffers, reveals an exact UTF-16 range, previews outside sidebar containment and invalidates applied results", async () => {
    const workspace = "/search-panel-selection";
    useAppStore.setState({ workingDirectory: workspace, appMode: "code", panelSlots: [{ id: "editor", kind: "editor", focused: true }], editorTabs: [
      { id: "existing", path: "src/main.ts", content, original: "disk baseline", contentHash: "disk-hash", loading: false },
    ], activeTabPath: "src/main.ts", activeEditorPath: "src/main.ts", editorOpenRequests: [] });
    vi.mocked(searchWorkspaceText).mockResolvedValue({ workspace_root: workspace, match_count: 2, truncated: false, issues: [], files: [
      { path: "src/main.ts", content, original: "disk baseline", content_hash: "disk-hash", size_bytes: 16, read_only: false, from_buffer: true, matches: [match("m1", 3, 1, 4), match("m2", 8, 2, 1)] },
    ] });
    const mounted = render(<div style={{ contain: "layout paint", overflow: "hidden", width: 240 }}><WorkspaceSearchPanel /></div>);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索项目内容" }), { target: { value: "foo" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索", exact: true }));
    await screen.findByText(/已显示 2 处匹配/);
    expect(vi.mocked(searchWorkspaceText).mock.calls[0][2]).toEqual([{ path: "src/main.ts", content, original: "disk baseline", content_hash: "disk-hash", read_only: false }]);
    // Default browse mode hides selection checkboxes and highlights matched keywords
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(mounted.container.querySelectorAll("mark.workspace-search-highlight").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /1:4/ }));
    expect(useAppStore.getState().editorOpenRequests.at(-1)).toMatchObject({ path: "src/main.ts", line: 1, column: 4, endLine: 1, endColumn: 7 });
    fireEvent.click(screen.getByText("替换", { selector: "summary" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 src/main.ts 第2行第1列" }));
    fireEvent.change(screen.getByRole("textbox", { name: "替换为" }), { target: { value: "bar" } });
    fireEvent.click(screen.getByRole("button", { name: /预览选中替换/ }));
    const dialog = await screen.findByRole("dialog", { name: "项目替换预览" });
    expect(mounted.container.contains(dialog)).toBe(false);
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    fireEvent.click(screen.getByRole("button", { name: "应用到编辑缓冲区" }));
    await waitFor(() => expect(applyWorkspaceBufferEdits).toHaveBeenCalledOnce());
    expect(vi.mocked(applyWorkspaceBufferEdits).mock.calls[0][1][0]).toMatchObject({ before: content, after: "😀 bar\r\nfoo\r\n", edits: [{ offset: 3, length: 3, text: "bar" }] });
    await waitFor(() => expect(screen.queryByText(/已显示 2 处匹配/)).toBeNull());
    mounted.unmount();
    render(<WorkspaceSearchPanel />);
    expect((screen.getByRole("textbox", { name: "搜索项目内容" }) as HTMLInputElement).value).toBe("foo");
    fireEvent.click(screen.getByText("替换", { selector: "summary" }));
    expect((screen.getByRole("textbox", { name: "替换为" }) as HTMLInputElement).value).toBe("bar");
    expect(screen.queryByRole("button", { name: /1:4/ })).toBeNull();
    expect((screen.getByRole("button", { name: /预览选中替换/ }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("shows truncated results as only displayed matches and keeps closed-panel query options", async () => {
    useAppStore.setState({ workingDirectory: "/search-panel-truncated", editorTabs: [], activeTabPath: null, activeEditorPath: null });
    vi.mocked(searchWorkspaceText).mockResolvedValue({ workspace_root: "/search-panel-truncated", files: [], match_count: 1000, truncated: true, issues: [] });
    const first = render(<WorkspaceSearchPanel />);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索项目内容" }), { target: { value: "foo" } });
    fireEvent.click(screen.getByRole("button", { name: "全词匹配" }));
    fireEvent.click(screen.getByRole("button", { name: "搜索", exact: true }));
    await screen.findByText(/结果已截断，仅可替换显示的匹配/);
    first.unmount();
    render(<WorkspaceSearchPanel />);
    expect(screen.getByRole("button", { name: "全词匹配" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("displays literal named-capture regex replacement help without HTML entities in Chinese and English and applies named-group replacements", async () => {
    const unicodeContent = "😀中文 needle-一\r\nsecond needle-二\r\n";
    useAppStore.setState({
      workingDirectory: "/search-regex-help",
      editorTabs: [{ id: "u1", path: "src/unicode.txt", content: unicodeContent, original: unicodeContent, contentHash: "h1", loading: false }],
      activeTabPath: "src/unicode.txt",
      activeEditorPath: "src/unicode.txt",
    });
    const view = render(<LanguageProvider locale="zh-CN"><WorkspaceSearchPanel /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "正则表达式" }));
    fireEvent.click(screen.getByText("替换", { selector: "summary" }));
    const zhHelp = view.container.querySelector(".workspace-search-replace small")?.textContent ?? "";
    expect(zhHelp).toBe("支持 $1、$&、$<名称> 和 \\n");
    expect(zhHelp).not.toContain("&lt;");
    expect(zhHelp).not.toContain("&gt;");

    view.rerender(<LanguageProvider locale="en-US"><WorkspaceSearchPanel /></LanguageProvider>);
    const enHelp = view.container.querySelector(".workspace-search-replace small")?.textContent ?? "";
    expect(enHelp).toBe("Supports $1, $&, $<name>, and \\n");
    expect(enHelp).not.toContain("&lt;");
    expect(enHelp).not.toContain("&gt;");

    // Switch back to zh-CN and follow the help syntax ($<name>-$1-\n) against real match captures
    view.rerender(<LanguageProvider locale="zh-CN"><WorkspaceSearchPanel /></LanguageProvider>);
    const firstStart = unicodeContent.indexOf("needle-一");
    const firstWordStart = firstStart + "needle-".length;
    const secondStart = unicodeContent.indexOf("needle-二");
    const secondWordStart = secondStart + "needle-".length;
    vi.mocked(searchWorkspaceText).mockResolvedValueOnce({
      workspace_root: "/search-regex-help",
      match_count: 2,
      truncated: false,
      issues: [],
      files: [{
        path: "src/unicode.txt",
        content: unicodeContent,
        original: unicodeContent,
        content_hash: "h1",
        size_bytes: unicodeContent.length,
        read_only: false,
        from_buffer: true,
        matches: [
          {
            id: "u-m1", offset: firstStart, length: "needle-一".length, line: 1, column: 4, end_line: 1, end_column: 12,
            snippet: "😀中文 needle-一",
            groups: [{ offset: firstWordStart, length: 1 }],
            named_groups: { word: { offset: firstWordStart, length: 1 } },
          },
          {
            id: "u-m2", offset: secondStart, length: "needle-二".length, line: 2, column: 8, end_line: 2, end_column: 16,
            snippet: "second needle-二",
            groups: [{ offset: secondWordStart, length: 1 }],
            named_groups: { word: { offset: secondWordStart, length: 1 } },
          },
        ],
      }],
    });
    fireEvent.change(screen.getByRole("textbox", { name: "搜索项目内容" }), { target: { value: "needle-(?P<word>.)" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索", exact: true }));
    await screen.findByText(/已显示 2 处匹配/);
    fireEvent.change(screen.getByRole("textbox", { name: "替换为" }), { target: { value: "$<word>-$1-\\n" } });
    fireEvent.click(screen.getByRole("button", { name: /预览选中替换/ }));
    await screen.findByRole("dialog", { name: "项目替换预览" });
    fireEvent.click(screen.getByRole("button", { name: "应用到编辑缓冲区" }));
    await waitFor(() => expect(applyWorkspaceBufferEdits).toHaveBeenCalledOnce());
    expect(vi.mocked(applyWorkspaceBufferEdits).mock.calls[0][1][0].after).toBe("😀中文 一-一-\r\n\r\nsecond 二-二-\r\n\r\n");
  });

  it("keeps match toggles inline with the query input and collapses include/exclude details on demand", () => {
    useAppStore.setState({ workingDirectory: "/search-details-collapse", editorTabs: [], activeTabPath: null, activeEditorPath: null });
    const view = render(<WorkspaceSearchPanel />);
    const queryBox = view.container.querySelector(".workspace-search-input");
    expect(queryBox?.contains(screen.getByRole("textbox", { name: "搜索项目内容" }))).toBe(true);
    expect(queryBox?.contains(screen.getByRole("button", { name: "区分大小写" }))).toBe(true);
    expect(queryBox?.contains(screen.getByRole("button", { name: "全词匹配" }))).toBe(true);
    expect(queryBox?.contains(screen.getByRole("button", { name: "正则表达式" }))).toBe(true);

    // Include/exclude inputs stay collapsed until requested
    const detailsToggle = screen.getByRole("button", { name: "切换搜索详情" });
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("textbox", { name: "包含文件" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "排除文件" })).toBeNull();

    fireEvent.click(detailsToggle);
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("true");
    const includeInput = screen.getByRole("textbox", { name: "包含文件" });
    expect(screen.getByRole("textbox", { name: "排除文件" })).toBeTruthy();

    // Non-empty include keeps details visible across remounts
    fireEvent.change(includeInput, { target: { value: "src/**" } });
    view.unmount();
    render(<WorkspaceSearchPanel />);
    expect((screen.getByRole("textbox", { name: "包含文件" }) as HTMLInputElement).value).toBe("src/**");
  });

  it("overrides nested query input border/padding with higher specificity and excludes it from global focus-visible border overrides", () => {
    const searchCss = readFileSync(path.resolve(__dirname, "WorkspaceSearchPanel.css"), "utf8");
    const polishCss = readFileSync(path.resolve(__dirname, "../styles/ui-polish.css"), "utf8");
    expect(searchCss).toContain(".workspace-search-form .workspace-search-input input:not([type=checkbox])");
    expect(searchCss).toContain("height:26px; min-height:26px;");
    expect(searchCss).toContain(".workspace-search-input:focus-within");
    expect(polishCss).toContain(".workspace-search-input input,");
  });

  it("W8ED-07: collapses/expands all result files and dismisses individual matches or files cleanly", async () => {
    const workspace = "/search-w8ed07";
    useAppStore.setState({ workingDirectory: workspace, editorTabs: [], activeTabPath: null, activeEditorPath: null });
    vi.mocked(searchWorkspaceText).mockResolvedValueOnce({
      workspace_root: workspace,
      match_count: 3,
      truncated: false,
      issues: [],
      files: [
        {
          path: "src/a.ts",
          content: "foo one\nfoo two\n",
          original: "foo one\nfoo two\n",
          content_hash: "h1",
          size_bytes: 16,
          read_only: false,
          from_buffer: false,
          matches: [match("a1", 0, 1, 1), match("a2", 8, 2, 1)],
        },
        {
          path: "src/b.ts",
          content: "foo three\n",
          original: "foo three\n",
          content_hash: "h2",
          size_bytes: 10,
          read_only: false,
          from_buffer: false,
          matches: [match("b1", 0, 1, 1)],
        },
      ],
    });

    render(<LanguageProvider locale="zh-CN"><WorkspaceSearchPanel /></LanguageProvider>);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索项目内容" }), { target: { value: "foo" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索", exact: true }));
    await screen.findByText(/已显示 3 处匹配/);

    // Collapse All hides all match rows, Expand All restores them
    fireEvent.click(screen.getByRole("button", { name: "折叠全部结果" }));
    expect(screen.queryByRole("button", { name: /1:1/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开全部结果" }));
    expect(screen.getAllByRole("button", { name: /1:1/ }).length).toBe(2);

    // Dismiss one match in src/a.ts -> match count drops from 3 to 2
    fireEvent.click(screen.getByRole("button", { name: "忽略 src/a.ts:1" }));
    expect(screen.getByText(/已显示 2 处匹配/)).toBeTruthy();

    // Dismiss entire src/b.ts -> only 1 match in 1 file remains
    fireEvent.click(screen.getByRole("button", { name: "忽略 src/b.ts" }));
    expect(screen.getByText(/已显示 1 处匹配/)).toBeTruthy();
    expect(screen.queryByText("b.ts")).toBeNull();
  });
});
