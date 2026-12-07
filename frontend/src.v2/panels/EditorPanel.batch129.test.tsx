/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EditorPanel } from "./EditorPanel";
import { EditorBreadcrumbs } from "./EditorBreadcrumbs";
import { EditorInlineEditBar } from "./EditorInlineEditBar";
import { EditorSplitPane } from "./EditorSplitPane";

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  list: vi.fn(),
  lastModel: null as import("monaco-editor/editor/editor.api.js").editor.ITextModel | null,
  lastWordWrap: undefined as string | undefined,
}));

vi.hoisted(() => {
  document.queryCommandSupported = () => false;
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { escape: (value: string) => value.replace(/[^\w-]/g, (ch) => `\\${ch}`) },
  });
  const rect = new DOMRect(0, 0, 900, 24);
  Range.prototype.getBoundingClientRect = () => rect;
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect, [Symbol.iterator]: function* () { yield rect; } }) as DOMRectList;
  HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 900 });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
    unobserve() {}
  });
});

vi.mock("./monacoTheme", () => ({ defineMiniCodeMonacoTheme() {}, miniCodeMonacoThemeName: () => "vs" }));
vi.mock("../protocol/workspace", async (load) => ({
  ...await load<typeof import("../protocol/workspace")>(),
  readWorkspaceFile: fixture.read,
  listWorkspaceTree: fixture.list,
}));
vi.mock("../desktop/runtime", async (load) => ({
  ...await load<typeof import("../desktop/runtime")>(),
  desktop: () => null,
  isDesktop: () => false,
}));

// Mirror Monaco's real ModelService._setModelOptionsForModel behavior:
// when options.tabSize / options.insertSpaces / options.detectIndentation change
// while detectIndentation is true, Monaco re-runs model.detectIndentation(...)!
vi.mock("@monaco-editor/react", async () => {
  const React = await import("react");
  const monaco = await import("monaco-editor/editor/editor.api.js");
  return {
    loader: { config() {} },
    default: function MonacoIndentSurface({ value, path, options, beforeMount, onMount }: {
      value: string;
      path: string;
      options?: { tabSize?: number; insertSpaces?: boolean; detectIndentation?: boolean; wordWrap?: string };
      beforeMount?: (api: typeof monaco) => void;
      onMount: (editor: unknown) => void;
    }) {
      fixture.lastWordWrap = options?.wordWrap;
      const element = React.useRef<HTMLDivElement>(null);
      const model = React.useMemo(() => {
        const created = monaco.editor.getModel(monaco.Uri.parse(path))
          ?? monaco.editor.createModel(value, "cpp", monaco.Uri.parse(path));
        if (options?.detectIndentation) {
          created.detectIndentation(options.insertSpaces ?? true, options.tabSize ?? 4);
        } else {
          created.updateOptions({ insertSpaces: options?.insertSpaces ?? true, tabSize: options?.tabSize ?? 4 });
        }
        return created;
      }, [path]);
      fixture.lastModel = model;
      const prevIndentOpts = React.useRef({
        tabSize: options?.tabSize,
        insertSpaces: options?.insertSpaces,
        detectIndentation: options?.detectIndentation,
      });
      React.useEffect(() => {
        const prev = prevIndentOpts.current;
        if (
          prev.tabSize !== options?.tabSize
          || prev.insertSpaces !== options?.insertSpaces
          || prev.detectIndentation !== options?.detectIndentation
        ) {
          prevIndentOpts.current = {
            tabSize: options?.tabSize,
            insertSpaces: options?.insertSpaces,
            detectIndentation: options?.detectIndentation,
          };
          if (options?.detectIndentation) {
            model.detectIndentation(options.insertSpaces ?? true, options.tabSize ?? 4);
          } else {
            model.updateOptions({
              tabSize: options?.tabSize ?? 4,
              indentSize: options?.tabSize ?? 4,
              insertSpaces: options?.insertSpaces ?? true,
            });
          }
        }
      }, [model, options?.tabSize, options?.insertSpaces, options?.detectIndentation]);

      const current = React.useRef(model);
      current.current = model;
      React.useEffect(() => {
        beforeMount?.(monaco);
        const disposals: Array<() => void> = [];
        const surface = new Proxy({
          getModel: () => current.current,
          focus: () => element.current?.focus(),
          hasTextFocus: () => document.activeElement === element.current,
          getDomNode: () => element.current,
          getPosition: () => ({ lineNumber: 1, column: 1 }),
          setPosition: () => {},
          getSelection: () => new monaco.Selection(1, 1, 1, 1),
          getSelections: () => [new monaco.Selection(1, 1, 1, 1)],
          saveViewState: () => null,
          getAction: () => null,
          addAction: () => ({ dispose() {} }),
          createDecorationsCollection: () => ({ clear() {}, set() {}, dispose() {} }),
          onDidDispose: (listener: () => void) => { disposals.push(listener); },
        }, {
          get(target, key) {
            if (key in target) return target[key as keyof typeof target];
            if (String(key).startsWith("onDid") || key === "onKeyDown") return () => ({ dispose() {} });
            return () => undefined;
          },
        });
        onMount(surface);
        return () => { disposals.forEach((dispose) => dispose()); };
      }, []);
      React.useEffect(() => () => model.dispose(), [model]);
      return <div ref={element} tabIndex={0} role="textbox" aria-label="Monaco surface">{value}</div>;
    },
  };
});

const workspaceRoot = "/tmp/editor-batch129";
const fourSpaceCpp = "int calc(int x) {\n    if (x > 0) {\n        int a = 1;\n        int b = 2;\n        return a + b + x;\n    }\n    return 0;\n}\n";

beforeEach(() => {
  fixture.lastModel = null;
  fixture.list.mockResolvedValue({ entries: [] });
  fixture.read.mockImplementation(async (path: string) => ({
    path,
    content: fourSpaceCpp,
    size: fourSpaceCpp.length,
    is_binary: false,
  }));
  clearEditorWorkspaceBufferCacheForTests();
  useAppStore.setState({
    workingDirectory: workspaceRoot,
    workbenchPreferences: { ...defaultWorkbenchPreferences, detectIndentation: true, insertSpaces: true, tabSize: 2 },
    editorTabs: [],
    activeTabPath: null,
    activeEditorPath: null,
    editorOpenRequests: [],
    activeEditorOpenRequestId: null,
  });
});

afterEach(() => {
  cleanup();
  clearEditorWorkspaceBufferCacheForTests();
  vi.restoreAllMocks();
});

describe("EditorPanel indentation override and tab context menu enablement", () => {
  it("applies explicit Tabs: 2 selection to the active Monaco model even while detectIndentation is enabled", async () => {
    act(() => {
      useAppStore.setState({
        editorTabs: [{
          id: "indent-tab",
          path: "indent.cpp",
          label: "indent.cpp",
          content: fourSpaceCpp,
          original: fourSpaceCpp,
          loading: false,
          error: null,
          readOnly: false,
          preview: false,
          pinned: false,
        }],
        activeTabPath: "indent.cpp",
        activeEditorPath: "indent.cpp",
      });
    });

    render(<EditorPanel />);

    const indentTrigger = await screen.findByRole("button", { name: /缩进模式与宽度/ });
    await waitFor(() => expect(indentTrigger.textContent).toContain("Spaces: 4"), { timeout: 5000 });
    expect(fixture.lastModel?.getOptions()).toMatchObject({ insertSpaces: true, tabSize: 4, indentSize: 4 });

    fireEvent.click(indentTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "Tabs: 2" }));

    await waitFor(() => expect(indentTrigger.textContent).toContain("Tabs: 2"));
    expect(fixture.lastModel?.getOptions()).toMatchObject({ insertSpaces: false, tabSize: 2, indentSize: 2 });
    // Existing 4-space lines are not rewritten
    expect(fixture.lastModel?.getValue()).toBe(fourSpaceCpp);
    // Global indentation preferences are preserved (per-buffer override like VS Code)
    expect(useAppStore.getState().workbenchPreferences).toMatchObject({ detectIndentation: true, insertSpaces: true, tabSize: 2 });
  });

  it("disables Keep, Close Others, and Close to the Right when inapplicable and enables them when targets exist", async () => {
    act(() => {
      useAppStore.setState({
        editorTabs: [{
          id: "single-kept",
          path: "only.cpp",
          label: "only.cpp",
          content: fourSpaceCpp,
          original: fourSpaceCpp,
          loading: false,
          error: null,
          readOnly: false,
          preview: false,
          pinned: false,
        }],
        activeTabPath: "only.cpp",
        activeEditorPath: "only.cpp",
      });
    });

    render(<EditorPanel />);

    const onlyTab = await screen.findByRole("tab", { name: /only\.cpp/ });
    fireEvent.contextMenu(onlyTab);

    const keepItem = await screen.findByRole("menuitem", { name: "保留标签" });
    const closeOthersItem = screen.getByRole("menuitem", { name: "关闭其他标签页" });
    const closeRightItem = screen.getByRole("menuitem", { name: "关闭右侧标签页" });

    expect(keepItem).toHaveProperty("disabled", true);
    expect(keepItem.getAttribute("aria-disabled")).toBe("true");
    expect(closeOthersItem).toHaveProperty("disabled", true);
    expect(closeOthersItem.getAttribute("aria-disabled")).toBe("true");
    expect(closeRightItem).toHaveProperty("disabled", true);
    expect(closeRightItem.getAttribute("aria-disabled")).toBe("true");

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // With a preview tab and another tab to the right, all three become enabled
    act(() => {
      useAppStore.setState({
        editorTabs: [
          {
            id: "preview-left",
            path: "left.cpp",
            label: "left.cpp",
            content: fourSpaceCpp,
            original: fourSpaceCpp,
            loading: false,
            error: null,
            readOnly: false,
            preview: true,
            pinned: false,
          },
          {
            id: "kept-right",
            path: "right.cpp",
            label: "right.cpp",
            content: fourSpaceCpp,
            original: fourSpaceCpp,
            loading: false,
            error: null,
            readOnly: false,
            preview: false,
            pinned: false,
          },
        ],
        activeTabPath: "left.cpp",
        activeEditorPath: "left.cpp",
      });
    });

    fireEvent.contextMenu(await screen.findByRole("tab", { name: /left\.cpp/ }));
    expect(await screen.findByRole("menuitem", { name: "保留标签" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("menuitem", { name: "关闭其他标签页" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("menuitem", { name: "关闭右侧标签页" })).toHaveProperty("disabled", false);
  });

  it("collapses secondary status controls into the overflow menu when status bar content overflows even above 460px", async () => {
    const callbacks: Array<() => void> = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe() {
        callbacks.push(this.cb);
      }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver as unknown as typeof ResizeObserver);

    let mockClientWidth = 560;
    let mockScrollWidth = 620;
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains("mc-editor-status")) return mockClientWidth;
        return origClientWidth?.get ? origClientWidth.get.call(this) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains("mc-editor-status")) return mockScrollWidth;
        return origScrollWidth?.get ? origScrollWidth.get.call(this) : 0;
      },
    });

    try {
      act(() => {
        useAppStore.setState({
          editorTabs: [{
            id: "overflow-status",
            path: "src/components/LongFeatureModuleName.tsx",
            label: "LongFeatureModuleName.tsx",
            content: fourSpaceCpp,
            original: fourSpaceCpp,
            loading: false,
            error: null,
            readOnly: false,
            preview: false,
            pinned: false,
          }],
          activeTabPath: "src/components/LongFeatureModuleName.tsx",
          activeEditorPath: "src/components/LongFeatureModuleName.tsx",
        });
      });

      render(<EditorPanel />);

      // Even at 560px (> 460px), scrollWidth 620 > clientWidth 560 triggers compact overflow mode
      const moreButton = await screen.findByRole("button", { name: "更多编辑器状态选项" });
      expect(moreButton).toBeTruthy();
      expect(document.querySelector(".mc-editor-status-left")).toBeTruthy();
      expect(document.querySelector(".mc-editor-status-right")).toBeTruthy();
      expect(document.querySelector(".mc-editor-status-right .mc-editor-status-cursor")).toBeTruthy();

      // Expanding to 660px (past 620 + 16 hysteresis) restores inline status bar
      mockClientWidth = 660;
      mockScrollWidth = 620;
      act(() => {
        callbacks.forEach((cb) => cb());
      });
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "更多编辑器状态选项" })).toBeNull();
      });
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
      if (origScrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", origScrollWidth);
      vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
    }
  });

  it("W8ED-05 & W8ED-15: disambiguates duplicate basenames in tabs, scrolls tabs horizontally on mouse wheel, and sets overflow fade attributes", async () => {
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains("mc-editor-tabs")) return 200;
        return origClientWidth?.get ? origClientWidth.get.call(this) : 900;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains("mc-editor-tabs")) return 480;
        return origScrollWidth?.get ? origScrollWidth.get.call(this) : 0;
      },
    });
    try {
      act(() => {
        useAppStore.setState({
          appMode: "code",
          editorTabs: [
            { id: "dup-a", path: "src/a/index.ts", content: "export const a = 1;", original: "export const a = 1;", loading: false },
            { id: "dup-b", path: "src/b/index.ts", content: "export const b = 2;", original: "export const b = 2;", loading: false },
          ],
          activeTabPath: "src/a/index.ts",
          activeEditorPath: "src/a/index.ts",
        });
      });

      const { container } = render(<EditorPanel />);
      const dirHints = Array.from(container.querySelectorAll(".editor-tab-dir")).map((el) => el.textContent);
      expect(dirHints).toEqual(["a", "b"]);

      const tabList = container.querySelector<HTMLElement>(".mc-editor-tabs")!;
      expect(tabList.getAttribute("data-overflow-right")).toBe("true");
      expect(tabList.getAttribute("data-overflow-left")).toBeNull();

      fireEvent.wheel(tabList, { deltaY: 120, deltaX: 0 });
      expect(tabList.scrollLeft).toBe(120);
      expect(tabList.getAttribute("data-overflow-left")).toBe("true");
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
      if (origScrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", origScrollWidth);
    }
  });

  it("W8ED-10 & W8ED-11: renders floating anchored Cmd+K bar with anchorTop and sibling symbol picker on EditorBreadcrumbs", async () => {
    const onClose = vi.fn();
    const { container } = render(
      <EditorInlineEditBar
        workingDirectory="/repo"
        filePath="src/app.ts"
        selectedText="const a = 1;"
        prefix=""
        suffix=""
        lineLabel="L1"
        anchorTop={84}
        onApply={vi.fn()}
        onClose={onClose}
      />,
    );
    const bar = container.querySelector<HTMLElement>(".mc-inline-edit-bar")!;
    expect(bar.style.getPropertyValue("--mc-inline-edit-top")).toBe("84px");
    fireEvent.keyDown(bar, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    const onSelectSymbol = vi.fn();
    render(
      <EditorBreadcrumbs
        path="src/app.ts"
        displayPath="src/app.ts"
        workspaceRoot="/repo"
        interactive
        symbols={[{ name: "alpha", line: 10, column: 1, kind: 11 }]}
        allSymbols={[
          { name: "alpha", line: 10, column: 1, kind: 11, depth: 0 },
          { name: "beta", line: 24, column: 3, kind: 5, depth: 1 },
        ]}
        onSelectSymbol={onSelectSymbol}
      />,
    );
    const symBtn = screen.getByRole("button", { name: "alpha" });
    fireEvent.click(symBtn);
    const listbox = await screen.findByRole("listbox", { name: "文档符号列表" });
    expect(listbox).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /beta/ }));
    expect(onSelectSymbol).toHaveBeenCalledWith(expect.objectContaining({ name: "beta", line: 24 }));
  });

  it("W8ED-13: centralizes --mc-code-* tokens in styles/editor-tokens.css and imports it across code surfaces", () => {
    const tokensCss = readFileSync(path.resolve(__dirname, "../styles/editor-tokens.css"), "utf8");
    const chromeCss = readFileSync(path.resolve(__dirname, "EditorChrome.css"), "utf8");
    const quickPickCss = readFileSync(path.resolve(__dirname, "../overlays/UnifiedSearchDialog.css"), "utf8");
    expect(tokensCss).toContain('.unified-search-backdrop[data-code-quick-pick="true"]');
    expect(tokensCss).toContain("--mc-code-editor-bg: #1f1f1f;");
    expect(tokensCss).toContain("--mc-code-tabs-bg: #181818;");
    expect(chromeCss).toContain('@import "../styles/editor-tokens.css";');
    expect(quickPickCss).toContain('@import "../styles/editor-tokens.css";');
  });

  it("F-W11b-3 (W10FW11B-02..05): clamps inline Cmd+K bar to viewport, sets 1.55 lineHeight/gutter/shadows, auto-closes symbol picker on focusout/unmount, and adds 22px split breadcrumbs", async () => {
    // W10FW11B-02: EditorInlineEditBar guards NaN/negative anchorTop and CSS enforces viewport max-height + scroll
    const { container: nanContainer, unmount: unmountNan } = render(
      <EditorInlineEditBar
        workingDirectory="/repo"
        filePath="src/app.ts"
        selectedText="const a = 1;"
        prefix=""
        suffix=""
        lineLabel="L1"
        anchorTop={Number.NaN}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const nanBar = nanContainer.querySelector<HTMLElement>(".mc-inline-edit-bar")!;
    expect(nanBar.style.getPropertyValue("--mc-inline-edit-top")).toBe("");
    unmountNan();

    const chromeCss = readFileSync(path.resolve(__dirname, "EditorChrome.css"), "utf8");
    const panelSrc = readFileSync(path.resolve(__dirname, "EditorPanel.tsx"), "utf8");
    const splitSrc = readFileSync(path.resolve(__dirname, "EditorSplitPane.tsx"), "utf8");
    expect(chromeCss).toContain("max-height: calc(100% - var(--mc-inline-edit-top, 12px) - 12px);");
    expect(chromeCss).toContain("overflow-y: auto;");
    expect(panelSrc).toContain("editorLayout?.getLayoutInfo?.()?.height");
    expect(panelSrc).toContain("Number.isFinite(scrolled.top) && Number.isFinite(scrolled.height)");

    // W10FW11B-03: 1.55 default lineHeightRatio + 4-char lineNumbersMinChars + scrollbar useShadows
    expect(defaultWorkbenchPreferences.lineHeightRatio).toBe(1.55);
    expect(panelSrc).toContain("lineNumbersMinChars: 4");
    expect(panelSrc).toContain("useShadows: true");
    expect(splitSrc).toContain("lineNumbersMinChars: 4");
    expect(splitSrc).toContain("useShadows: true");

    // W10FW11B-04: symbol picker scrolls active option into view and auto-closes on focusout or anchor removal
    const scrollSpy = vi.fn();
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      const outsideBtn = document.createElement("button");
      outsideBtn.textContent = "Outside";
      document.body.appendChild(outsideBtn);
      const { rerender: rerenderCrumb, unmount: unmountCrumb } = render(
        <EditorBreadcrumbs
          path="src/app.ts"
          displayPath="src/app.ts"
          workspaceRoot="/repo"
          interactive
          symbols={[{ name: "alpha", line: 10, column: 1, kind: 11 }]}
          allSymbols={[
            { name: "alpha", line: 10, column: 1, kind: 11, depth: 0 },
            { name: "beta", line: 24, column: 3, kind: 5, depth: 1 },
          ]}
          onSelectSymbol={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "alpha" }));
      const listbox = await screen.findByRole("listbox", { name: "文档符号列表" });
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
      // Blur to document.body (relatedTarget=null, no focusin) triggers delayed focusout auto-close
      act(() => {
        (document.activeElement as HTMLElement | null)?.blur();
      });
      await waitFor(() => {
        expect(screen.queryByRole("listbox", { name: "文档符号列表" })).toBeNull();
      });

      // Re-open symbol picker and remove the symbol anchor via rerender -> MutationObserver closes popup
      fireEvent.click(screen.getByRole("button", { name: "alpha" }));
      expect(await screen.findByRole("listbox", { name: "文档符号列表" })).toBeTruthy();
      expect(listbox).toBeTruthy();
      rerenderCrumb(
        <EditorBreadcrumbs
          path="src/app.ts"
          displayPath="src/app.ts"
          workspaceRoot="/repo"
          interactive
          symbols={[]}
          allSymbols={[]}
          onSelectSymbol={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(screen.queryByRole("listbox", { name: "文档符号列表" })).toBeNull();
      });
      unmountCrumb();
      outsideBtn.remove();
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }

    // W10FW11B-05 + W10FW11B-03: EditorSplitPane renders 22px breadcrumbs row aligning line 1 with left pane (35 + 22 = 57px) and passes Cursor/VS Code Monaco options
    expect(chromeCss).toContain(".mc-editor-split-breadcrumbs");
    expect(chromeCss).toContain("height: 22px;");
    const capturedSplitMonacoOptions: Array<Record<string, unknown>> = [];
    const StubSplitMonaco = (props: { options?: Record<string, unknown> }) => {
      if (props.options) capturedSplitMonacoOptions.push(props.options);
      return <div data-testid="split-monaco-stub" />;
    };
    const splitTab = {
      id: "split-1",
      path: "src/components/App.tsx",
      content: "export const App = () => null;",
      original: "export const App = () => null;",
      loading: false,
    };
    const { container: splitContainer } = render(
      <EditorSplitPane
        tabs={[splitTab]}
        secondaryTab={splitTab}
        editable
        workingDirectory="/repo"
        primaryPath="src/index.ts"
        active
        monacoTheme="vs-dark"
        codeFontSize={13}
        preferences={defaultWorkbenchPreferences}
        wordWrap={false}
        minimap={false}
        reducedMotion={false}
        MonacoEditorComponent={StubSplitMonaco as never}
        onSelectPath={vi.fn()}
        onFocus={vi.fn()}
        onSwap={vi.fn()}
        onClose={vi.fn()}
        onChangeContent={vi.fn()}
        onSaveTab={vi.fn()}
      />,
    );
    const splitBreadcrumb = splitContainer.querySelector(".mc-editor-split-breadcrumbs");
    expect(splitBreadcrumb).toBeTruthy();
    expect(splitBreadcrumb?.textContent).toContain("src");
    expect(splitBreadcrumb?.textContent).toContain("App.tsx");
    expect(capturedSplitMonacoOptions[0]).toMatchObject({
      lineHeight: Math.round(13 * 1.55),
      lineNumbersMinChars: 4,
      scrollbar: expect.objectContaining({ useShadows: true }),
      minimap: expect.objectContaining({ maxColumn: 80, showSlider: "mouseover" }),
      stickyScroll: expect.objectContaining({ maxLineCount: 5 }),
    });
  });

  it("W10VSC-06, W10VSC-08, W10VSC-10 & W5FE2-04: renders clickable empty watermark without empty tabbar, overflow/context menus, resizable split sash, Cursor defaults/shortcuts, and EditorConfig rules", async () => {
    const {
      applyEditorConfigToContent,
      cleanJsonc,
      matchEditorConfigGlob,
      parseEditorConfig,
      parseVsCodeSnippetsJsonc,
    } = await import("./workspaceEditorConfig");

    // W5FE2-04: character classes, brace DoS cap, unset override, EOL/trim/final-newline application, JSONC trailing comma + comments
    expect(matchEditorConfigGlob("*.[ch]", "main.c")).toBe(true);
    expect(matchEditorConfigGlob("*.[ch]", "main.h")).toBe(true);
    expect(matchEditorConfigGlob("*.[ch]", "main.rs")).toBe(false);
    expect(matchEditorConfigGlob("*.[!a]", "foo.b")).toBe(true);
    expect(matchEditorConfigGlob("*.[!a]", "foo.a")).toBe(false);
    // W10FW12B-04: leading ^ inside [...] is literal in EditorConfig, and malformed [z-a] never breaks valid sections
    expect(matchEditorConfigGlob("[^a].txt", "^.txt")).toBe(true);
    expect(matchEditorConfigGlob("[^a].txt", "a.txt")).toBe(true);
    expect(matchEditorConfigGlob("[^a].txt", "b.txt")).toBe(false);
    expect(() => matchEditorConfigGlob("[z-a].txt", "a.txt")).not.toThrow();
    expect(matchEditorConfigGlob("[z-a].txt", "a.txt")).toBe(false);
    // Exponential brace pattern terminates quickly without hanging
    expect(() => matchEditorConfigGlob("{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}", "aaaaaaaaaa")).not.toThrow();

    const parsedCfg = parseEditorConfig("root = true\n[*]\ntrim_trailing_whitespace = true\nend_of_line = lf\ninsert_final_newline = true\n[*.md]\ntrim_trailing_whitespace = unset\n");
    expect(parsedCfg.root).toBe(true);
    expect(parsedCfg.sections).toHaveLength(2);
    expect(applyEditorConfigToContent("const a = 1;   \r\nconst b = 2;\t", {
      endOfLine: "lf",
      trimTrailingWhitespace: true,
      insertFinalNewline: true,
    })).toBe("const a = 1;\nconst b = 2;\n");
    expect(applyEditorConfigToContent("line1\nline2\n\n", {
      endOfLine: "crlf",
      insertFinalNewline: false,
    })).toBe("line1\r\nline2");

    const jsoncSample = `{
      // leading comment
      "Log": {
        "prefix": "log",
        "body": [
          "console.log('http://example.com/*keep*/', $1);", // trailing comma before comment
        ], /* block comment before closing */
      }, // trailing comma before root close
    }`;
    expect(() => JSON.parse(cleanJsonc(jsoncSample))).not.toThrow();
    const snippets = parseVsCodeSnippetsJsonc(jsoncSample);
    expect(snippets).toHaveLength(1);
    expect(snippets[0].body).toContain("http://example.com/*keep*/");

    // W10VSC-10: VS Code / Cursor defaults
    expect(defaultWorkbenchPreferences.scrollBeyondLastLine).toBe(true);
    expect(defaultWorkbenchPreferences.wordWrap).toBe(false);

    // W10VSC-06: Empty code workbench hides 35px empty tabbar and renders clickable watermark shortcuts
    act(() => {
      useAppStore.setState({
        appMode: "code",
        editorTabs: [],
        activeTabPath: null,
        activeEditorPath: null,
        quickOpenVisible: false,
        commandPaletteOpen: false,
      });
    });
    const { container, unmount } = render(<EditorPanel />);
    expect(container.querySelector(".mc-editor-tabbar")).toBeNull();
    const watermark = screen.getByTestId("editor-empty-watermark");
    expect(watermark).toBeTruthy();
    fireEvent.click(watermark.querySelector('[data-watermark-action="quick-open"]')!);
    expect(useAppStore.getState().quickOpenVisible).toBe(true);
    unmount();

    // W10VSC-08: Tab context menu includes Reveal in Explorer, Compare with Saved, Reopen Closed Editor, and shortcuts; split sash supports drag/keyboard/double-click reset
    act(() => {
      useAppStore.setState({
        appMode: "code",
        workingDirectory: "/repo",
        editorTabs: [
          { id: "t1", path: "src/a.ts", content: "const a = 2;", original: "const a = 1;", loading: false },
          { id: "t2", path: "src/b.ts", content: "const b = 1;", original: "const b = 1;", loading: false },
        ],
        closedEditorTabs: ["src/closed.ts"],
        activeTabPath: "src/a.ts",
        activeEditorPath: "src/a.ts",
        fileTreeRevealRequests: [],
      });
    });
    render(<EditorPanel />);
    fireEvent.contextMenu(screen.getByRole("tab", { name: "a.ts" }));
    const revealItem = await screen.findByRole("menuitem", { name: "在资源管理器中定位" });
    expect(screen.getByRole("menuitem", { name: "与已保存内容对比" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /重新打开已关闭的标签/ })).toBeTruthy();
    fireEvent.click(revealItem);
    expect(useAppStore.getState().editorExplorerOpen).toBe(true);
    expect(useAppStore.getState().fileTreeRevealRequests.length).toBeGreaterThanOrEqual(1);

    // The actual native SplitView sash resizes both group hosts and resets evenly.
    fireEvent.contextMenu(screen.getByRole("tab", { name: "b.ts" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /在右侧拆分打开/ }));
    await waitFor(() => expect(document.querySelector(".mc-native-editor-grid .monaco-sash.vertical")).toBeTruthy());
    const sash = document.querySelector<HTMLElement>(".mc-native-editor-grid .monaco-sash.vertical")!;
    const primary = document.querySelector<HTMLElement>('[data-editor-group="primary"]')!;
    const secondary = document.querySelector<HTMLElement>('[data-editor-group="group-2"]')!;
    expect(primary.style.width).toBe("450px");
    expect(secondary.style.width).toBe("450px");
    fireEvent.mouseDown(sash, { button: 0, clientX: 450, clientY: 100 });
    fireEvent.mouseMove(window, { buttons: 1, clientX: 540, clientY: 100 });
    fireEvent.mouseUp(window, { button: 0, clientX: 540, clientY: 100 });
    expect(primary.style.width).toBe("540px");
    expect(secondary.style.width).toBe("360px");
    fireEvent.doubleClick(sash);
    expect(primary.style.width).toBe("450px");
    expect(secondary.style.width).toBe("450px");
  });

  it("W10FW12B-03: defaults code files to wordWrap=off while defaulting Markdown documents to wordWrap=on with per-doc toggle", async () => {
    act(() => {
      useAppStore.getState().setWorkbenchPreferences({ ...defaultWorkbenchPreferences });
      useAppStore.setState({
        appMode: "code",
        workingDirectory: "/repo",
        editorTabs: [
          { id: "code-tab", path: "src/main.ts", content: "const x = 1;", original: "const x = 1;", loading: false },
          { id: "md-tab", path: "docs/README.md", content: "# Hello\n\nLong prose paragraph.", original: "# Hello\n\nLong prose paragraph.", loading: false },
        ],
        activeTabPath: "src/main.ts",
        activeEditorPath: "src/main.ts",
      });
    });

    render(<EditorPanel />);
    await waitFor(() => expect(fixture.lastWordWrap).toBe("off"));

    // Switch to Markdown tab -> LiveMarkdownEditor defaults to wrapping=on even when code wordWrap=false
    fireEvent.click(screen.getByRole("tab", { name: "README.md" }));
    await waitFor(() => expect(document.querySelector(".cm-lineWrapping")).toBeTruthy());

    // Open toolbar menu or direct wrap button and toggle off for Markdown -> disables wrapping on Markdown without changing code preference
    const directWrapBtn = screen.queryByRole("button", { name: "自动换行" });
    if (directWrapBtn) {
      expect(directWrapBtn.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(directWrapBtn);
      expect(directWrapBtn.getAttribute("aria-pressed")).toBe("false");
    } else {
      fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
      const wrapMenuItem = await screen.findByRole("menuitemcheckbox", { name: /自动换行/ });
      expect(wrapMenuItem.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(wrapMenuItem);
    }
    await waitFor(() => expect(document.querySelector(".cm-lineWrapping")).toBeNull());
    expect(useAppStore.getState().workbenchPreferences.wordWrap).toBe(false);

    // Switching back to code tab preserves wordWrap="off", and returning to README.md preserves its per-tab off override
    fireEvent.click(screen.getByRole("tab", { name: "main.ts" }));
    await waitFor(() => expect(fixture.lastWordWrap).toBe("off"));
    fireEvent.click(screen.getByRole("tab", { name: "README.md" }));
    await waitFor(() => expect(document.querySelector(".cm-lineWrapping")).toBeNull());
  });

  it("DAP-05: isolates active debug sessions per workspace root and resets DapDebugPanel state when switching workspaces", async () => {
    const {
      clearWorkspaceDebugSession,
      getActiveDebugSession,
      setActiveDebugSession,
    } = await import("../lib/workspace-debug");
    const { DapDebugPanel } = await import("./DapDebugPanel");
    clearWorkspaceDebugSession();

    setActiveDebugSession({
      session_id: "dap-ws-a",
      workspace_root: "/ws/project-a",
      program: "app_a.py",
      status: "paused",
      stop_reason: "breakpoint",
      stop_description: "",
      exit_code: null,
      stack_frames: [{ id: 1, name: "main", path: "app_a.py", line: 10 }],
      variables: [],
      breakpoints: {},
      output: "from-A",
      error: "",
    }, "/ws/project-a");

    expect(getActiveDebugSession("/ws/project-a")?.session_id).toBe("dap-ws-a");
    expect(getActiveDebugSession("/ws/project-b")).toBeNull();

    const openFileSpy = vi.fn();
    useAppStore.setState({
      workingDirectory: "/ws/project-a",
      activeEditorPath: "/ws/project-a/app_a.py",
      openEditorFile: openFileSpy,
    });
    const view = render(<DapDebugPanel />);
    expect(screen.getByText(/paused · breakpoint/)).toBeTruthy();
    expect((screen.getByLabelText("调试脚本路径") as HTMLInputElement).value).toBe("app_a.py");

    // Switch to workspace B -> workspace A's session, paused status, output, and program MUST NOT leak
    openFileSpy.mockClear();
    act(() => {
      useAppStore.setState({
        workingDirectory: "/ws/project-b",
        activeEditorPath: "/ws/project-b/script_b.py",
      });
    });
    await waitFor(() => {
      expect(screen.queryByText(/paused · breakpoint/)).toBeNull();
      expect((screen.getByLabelText("调试脚本路径") as HTMLInputElement).value).toBe("script_b.py");
    });
    expect(openFileSpy).not.toHaveBeenCalled();
    view.unmount();
    clearWorkspaceDebugSession();
  });

  it("W6FE2-05: TerminalShellProfilePicker portals to body, flips upward near viewport bottom, and supports full menu keyboard navigation", async () => {
    const { TerminalShellProfilePicker } = await import("./TerminalShellProfilePicker");
    const onSelect = vi.fn();
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 });
    try {
      const view = render(<TerminalShellProfilePicker platform="darwin" onSelectProfile={onSelect} />);
      const trigger = screen.getByRole("button", { name: "选择终端配置" });
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(120, 360, 28, 28));

      fireEvent.keyDown(trigger, { key: "ArrowDown" });
      const menu = await screen.findByRole("menu", { name: "选择终端配置" });
      expect(menu.parentElement).toBe(document.body);
      expect(menu.getAttribute("data-placement")).toBe("top");

      const items = screen.getAllByRole("menuitem");
      expect(items.length).toBeGreaterThanOrEqual(2);
      expect(document.activeElement).toBe(items[0]);

      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(items[1]);
      fireEvent.keyDown(menu, { key: "End" });
      expect(document.activeElement).toBe(items[items.length - 1]);
      fireEvent.keyDown(menu, { key: "Home" });
      expect(document.activeElement).toBe(items[0]);
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByRole("menu", { name: "选择终端配置" })).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Reopen and select first profile
      fireEvent.click(trigger);
      const reopenedItems = await screen.findAllByRole("menuitem");
      fireEvent.click(reopenedItems[0]);
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("menu", { name: "选择终端配置" })).toBeNull();
      view.unmount();
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    }
  });

  it("W6FE2-06: useOfficialAgentSelection.select dispatches official-agents:connections-changed to keep sibling instances in sync", async () => {
    const { useOfficialAgentSelection } = await import("../hooks/useOfficialAgentSelection");
    const wsMod = await import("../hooks/useWebSocket");
    const wsSpy = vi.spyOn(wsMod, "getWebSocket").mockReturnValue({ sessionId: "sess-1" } as never);
    let currentModel = "model-a";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        currentModel = body.model;
      }
      return new Response(JSON.stringify({
        binding: { connection_id: "conn-1", provider: "codex", label: "Codex", model: currentModel },
        models: [{ id: "model-a", name: "Model A" }, { id: "model-b", name: "Model B" }],
      }), { status: 200 });
    });

    const changedEvents: Event[] = [];
    const onChanged = (ev: Event) => { changedEvents.push(ev); };
    window.addEventListener("official-agents:connections-changed", onChanged);
    useAppStore.setState({ isConnected: true, conversationId: "conv-sync", isStreaming: false, pendingConversationSwitchId: null });

    let firstSelect: ((model: string) => Promise<void>) | undefined;
    function Probe({ testId }: { testId: string }) {
      const hook = useOfficialAgentSelection(true);
      if (testId === "one") firstSelect = hook.select;
      return <div data-testid={testId}>{hook.selection?.binding?.model ?? "loading"}</div>;
    }

    try {
      render(<><Probe testId="one" /><Probe testId="two" /></>);
      await waitFor(() => {
        expect(screen.getByTestId("one").textContent).toBe("model-a");
        expect(screen.getByTestId("two").textContent).toBe("model-a");
      });
      await act(async () => { await firstSelect?.("model-b"); });
      expect(changedEvents.length).toBeGreaterThanOrEqual(1);
      await waitFor(() => {
        expect(screen.getByTestId("one").textContent).toBe("model-b");
        expect(screen.getByTestId("two").textContent).toBe("model-b");
      });
    } finally {
      window.removeEventListener("official-agents:connections-changed", onChanged);
      wsSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
