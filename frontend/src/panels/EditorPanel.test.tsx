/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { ApiError } from "../protocol/api";
import { resolve } from "node:path";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fsListTree, fsReadFileInfo, fsSearchFiles, isDesktop, registeredSettingsEditorOwner, revealPath } from "../desktop/runtime";
import { compareWriteWorkspaceFile, fetchWorkspaceGitStatus, listWorkspaceTree, readWorkspaceFile, searchWorkspaceFiles } from "../protocol/workspace";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { flushEditorDrafts } from "../stores/editor-drafts";
import * as workspaceOwnerRuntime from "../protocol/workspace-owner";
import { agentEditReviewScope, clearEditorWorkspaceBufferCacheForTests, editorStateForWorkspace, loadEditorViewState, loadPersistedEditorTabs, persistEditorTabs, persistEditorViewState } from "../stores/shared-helpers";
import { EditorPanel } from "./EditorPanel";
import type { CodeSelectionRange, EditorTab } from "../stores/types";
import { handleDiffEvent } from "../chat/diff-events";
import type { ServerEvent } from "../protocol/events";
import { defineMiniCodeMonacoTheme } from "./monaco-theme";
import { cancelInlinePrediction, hasNonEmptyEditorSelection, hasPendingInlinePrediction, registerInlinePrediction, resetInlinePredictionStateForTests, triggerInlinePrediction } from "./editor-inline-completion";
import { applyAppearanceColors, emptyAppearanceColors } from "../lib/appearance-colors";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { formatShortcutForDisplay, getDefaultShortcutBindings } from "../lib/keyboard-shortcuts";
import { nativeTextFileWorkingCopies } from "../stores/native-text-file-working-copies";
// Preload the actual Markdown fixture with the module graph, outside hook and
// user-action timers. Packaged lazy-load timing belongs to the renderer audit.
import "./LiveMarkdownEditor";

const editorMocks = vi.hoisted(() => ({
  actions: [] as Array<{ id: string; run: (editor: unknown) => void }>,
  contentWidgets: [] as Array<{ getId: () => string; getDomNode: () => HTMLElement; getPosition: () => unknown; afterRender?: (position: number | null, coordinate: unknown) => void }>,
  selectionRanges: null as CodeSelectionRange[] | null,
  gotoLineSupported: true,
  showConfirm: vi.fn(),
  showChoice: vi.fn(),
  realDialogs: false,
  editOperations: [] as string[],
  trigger: vi.fn(),
  focus: vi.fn(),
  indexState: null as { phase: "idle" | "loading" | "ready" | "partial" | "error"; sourceCount: number; issues: Array<{ path: string; message: string }> } | null,
  indexRefresh: vi.fn(),
}));

vi.mock("../overlays/DialogService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../overlays/DialogService")>();
  return {
    ...actual,
    showConfirm: (...args: Parameters<typeof actual.showConfirm>) => editorMocks.realDialogs ? actual.showConfirm(...args) : editorMocks.showConfirm(...args),
    showChoice: (...args: Parameters<typeof actual.showChoice>) => editorMocks.realDialogs ? actual.showChoice(...args) : editorMocks.showChoice(...args),
  };
});
vi.mock("./PdfAttachmentPreview", () => ({
  PdfAttachmentPreview: ({ url, name, onRetry }: { url: string; name: string; onRetry?: () => void }) => (
    <div data-testid="pdf-preview" data-url={url} aria-label={`PDF 预览 ${name}`}>{onRetry && <button onClick={onRetry}>重试 PDF 预览</button>}</div>
  ),
}));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value.replace(/[^\w-]/g, character => `\\${character}`) } });
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

vi.mock("@monaco-editor/react", async () => {
  const ReactModule = await import("react");
  const monacoApi = await import("monaco-editor/editor/editor.api.js");
  return {
    loader: { config: vi.fn() },
    default: function MockMonacoEditor({ value, path, language, keepCurrentModel, onChange, onMount, beforeMount, options }: {
      value: string;
      path: string;
      language?: string;
      keepCurrentModel?: boolean;
      onChange?: (value: string) => void;
      onMount: (editor: unknown) => void;
      beforeMount?: (monaco: unknown) => void;
      options?: {
        readOnly?: boolean;
        fontFamily?: string;
        fontSize?: number;
        lineHeight?: number;
        padding?: { top?: number; bottom?: number };
        lineNumbersMinChars?: number;
        glyphMargin?: boolean;
      };
    }) {
      const inputRef = ReactModule.useRef<HTMLTextAreaElement>(null);
      const propsRef = ReactModule.useRef({ value, path });
      propsRef.current = { value, path };
      const selections = ReactModule.useRef(new Map<string, { start: number; end: number }>());
      const listeners = ReactModule.useRef({ selection: () => {}, model: () => {}, content: () => {}, scroll: () => {} });
      const positionAt = (offset: number) => {
        const before = propsRef.current.value.slice(0, offset).split("\n");
        return { lineNumber: before.length, column: before[before.length - 1].length + 1 };
      };
      const offsetAt = (lineNumber: number, column: number) => propsRef.current.value.split("\n")
        .slice(0, lineNumber - 1).reduce((offset, line) => offset + line.length + 1, 0) + column - 1;
      ReactModule.useEffect(() => {
        const disposals: Array<() => void> = [];
        const mountedInput = inputRef.current!;
        beforeMount?.(monacoApi);
        const testEditor = {
          getContribution: vi.fn(),
          trigger: editorMocks.trigger,
          addContentWidget: (widget: { getId: () => string; getDomNode: () => HTMLElement; getPosition: () => unknown }) => {
            editorMocks.contentWidgets.push(widget);
          },
          layoutContentWidget: vi.fn(),
          removeContentWidget: (widget: { getId: () => string }) => {
            editorMocks.contentWidgets = editorMocks.contentWidgets.filter((item) => item !== widget);
          },
          saveViewState: () => {
            const input = inputRef.current;
            if (!input) return null;
            const start = positionAt(input.selectionStart);
            const end = positionAt(input.selectionEnd);
            return { selection: { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column }, scrollTop: input.scrollTop };
          },
          restoreViewState: (saved: { selection: CodeSelectionRange; scrollTop: number }) => {
            const range = saved.selection;
            inputRef.current!.setSelectionRange(offsetAt(range.startLineNumber, range.startColumn), offsetAt(range.endLineNumber, range.endColumn));
            inputRef.current!.scrollTop = saved.scrollTop;
            listeners.current.selection();
          },
          addAction: (action: { id: string; run: (editor: unknown) => void }) => {
            editorMocks.actions.push(action);
            return { dispose() {} };
          },
          getAction: (id: string) => ({ isSupported: () => id !== "editor.action.gotoLine" || editorMocks.gotoLineSupported, run: () => editorMocks.actions.find((action) => action.id === id)!.run(testEditor) }),
          focus: () => {
            editorMocks.focus(propsRef.current.path);
            mountedInput.focus();
          },
          pushUndoStop: () => editorMocks.editOperations.push("stop"),
          executeEdits: (source: string, edits: Array<{ range: CodeSelectionRange; text: string }>) => {
            editorMocks.editOperations.push(source);
            const edit = edits[0];
            onChange?.(propsRef.current.value.slice(0, offsetAt(edit.range.startLineNumber, edit.range.startColumn)) + edit.text
              + propsRef.current.value.slice(offsetAt(edit.range.endLineNumber, edit.range.endColumn)));
          },
          getSelection: () => {
            const start = positionAt(mountedInput.selectionStart);
            const end = positionAt(mountedInput.selectionEnd);
            return {
              startLineNumber: start.lineNumber,
              startColumn: start.column,
              endLineNumber: end.lineNumber,
              endColumn: end.column,
              isEmpty: () => mountedInput.selectionStart === mountedInput.selectionEnd,
              getEndPosition: () => end,
            };
          },
          getSelections: () => editorMocks.selectionRanges?.map((range) => ({ ...range, isEmpty: () => range.startLineNumber === range.endLineNumber && range.startColumn === range.endColumn })) ?? [testEditor.getSelection()],
          setSelection: (range: CodeSelectionRange) => inputRef.current!.setSelectionRange(offsetAt(range.startLineNumber, range.startColumn), offsetAt(range.endLineNumber, range.endColumn)),
          setPosition: (position: { lineNumber: number; column: number }) => {
            const offset = offsetAt(position.lineNumber, position.column);
            inputRef.current!.setSelectionRange(offset, offset);
            listeners.current.selection();
          },
          getPosition: () => {
            const before = propsRef.current.value.slice(0, mountedInput.selectionEnd).split("\n");
            return { lineNumber: before.length, column: before[before.length - 1].length + 1 };
          },
          getModel: () => ({
            uri: { path: decodeURIComponent(new URL(propsRef.current.path).pathname) },
            getValueInRange: (range: CodeSelectionRange) => propsRef.current.value.slice(offsetAt(range.startLineNumber, range.startColumn), offsetAt(range.endLineNumber, range.endColumn)),
            getLineCount: () => propsRef.current.value.split("\n").length,
            getLineMaxColumn: (line: number) => propsRef.current.value.split("\n")[line - 1].length + 1,
            getEOL: () => "\n",
          }),
          onDidChangeCursorPosition: vi.fn(),
          onDidChangeCursorSelection: (listener: () => void) => { listeners.current.selection = listener; return { dispose: vi.fn() }; },
          onDidChangeModel: (listener: () => void) => { listeners.current.model = listener; },
          onDidChangeModelContent: (listener: () => void) => { listeners.current.content = listener; },
          onDidScrollChange: (listener: () => void) => { listeners.current.scroll = listener; },
          onDidFocusEditorWidget: () => ({ dispose: vi.fn() }),
          onDidBlurEditorWidget: () => ({ dispose: vi.fn() }),
          onDidDispose: (listener: () => void) => { disposals.push(listener); return { dispose: vi.fn() }; },
        };
        onMount(testEditor);
        return () => disposals.forEach((dispose) => dispose());
      }, []);
      ReactModule.useEffect(() => {
        const selection = selections.current.get(path) ?? { start: 0, end: 0 };
        inputRef.current!.setSelectionRange(selection.start, selection.end);
        listeners.current.model();
      }, [path]);
      ReactModule.useEffect(() => { listeners.current.content(); }, [value]);
      return ReactModule.createElement("textarea", {
        ref: inputRef,
        "data-testid": "monaco-editor",
        "data-model-path": path,
        "data-language": language,
        "data-keep-current-model": String(Boolean(keepCurrentModel)),
        "data-font-family": options?.fontFamily,
        "data-font-size": options?.fontSize,
        "data-line-height": options?.lineHeight,
        "data-padding-top": options?.padding?.top,
        "data-padding-bottom": options?.padding?.bottom,
        "data-line-number-min-chars": options?.lineNumbersMinChars,
        "data-glyph-margin": String(Boolean(options?.glyphMargin)),
        value,
        readOnly: options?.readOnly,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onChange?.(event.currentTarget.value),
        onScroll: () => listeners.current.scroll(),
        onSelect: (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
          selections.current.set(path, { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd });
          listeners.current.selection();
        },
      });
    },
  };
});

vi.mock("./LiveMarkdownEditor", async () => {
  const ReactMarkdown = (await import("react-markdown")).default;
  const remarkGfm = (await import("remark-gfm")).default;
  const Monaco = (await import("@monaco-editor/react")).default;
  return {
    LiveMarkdownEditor: (props: {
      documentId: string; value: string; readOnly: boolean; textScale: number; codeFontSize: number;
      components: import("react-markdown").Components; urlTransform: (url: string) => string;
      onChange: (value: string) => void; onMount: (editor: unknown) => void;
    }) => <div className="live-markdown-editor" data-testid="live-markdown-editor" data-ui-text-scale={props.textScale} data-code-font-size={props.codeFontSize}>
      <Monaco value={props.value} path={`minicode-editor://buffer/${props.documentId}`} onChange={props.onChange} onMount={props.onMount} options={{ readOnly: props.readOnly }} />
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={props.components} urlTransform={props.urlTransform}>{props.value}</ReactMarkdown>
    </div>,
  };
});

vi.mock("monaco-editor", () => ({
  editor: {},
  languages: {},
}));

vi.mock("./monaco-runtime", async () => {
  const { URI } = await import("monaco-editor/base/common/uri.js");
  return { editor: { getModel: () => null }, languages: {}, Uri: URI, KeyMod: { Alt: 512 }, KeyCode: { Backslash: 88 } };
});
vi.mock("./monaco-theme", () => ({ defineMiniCodeMonacoTheme: vi.fn(), miniCodeMonacoThemeName: (theme: string) => `minicode-${theme}` }));
vi.mock("./useWorkspaceModelIndex", () => ({ useWorkspaceModelIndex: () => ({
  initialize: vi.fn(), retainsModel: () => false, ownsModel: () => false,
  refresh: (...args: unknown[]) => editorMocks.indexRefresh(...args),
  sourceFiles: () => [],
  status: editorMocks.indexState ?? { phase: "idle", sourceCount: 0, issues: [] },
}) }));
vi.mock("monaco-editor/languages/definitions/typescript/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/javascript/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/css/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/scss/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/less/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/html/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/markdown/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/python/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/yaml/register.js", () => ({}));
vi.mock("./monaco-language-services", async (importOriginal) => ({
  ...await importOriginal<typeof import("./monaco-language-services")>(),
  configureMiniCodeMonacoWorkers: vi.fn(),
  loadMiniCodeLanguageServices: vi.fn(async () => {}),
  registerMiniCodeEditorOpener: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock("../desktop/runtime", () => ({
  desktop: vi.fn(() => null),
  fsCompareWriteFile: vi.fn(),
  fsReadFileInfo: vi.fn(),
  fsSearchFiles: vi.fn(),
  fsListTree: vi.fn(),
  registeredSettingsEditorOwner: vi.fn(),
  trustWorkspace: vi.fn(),
  isDesktop: vi.fn(() => false),
  revealPath: vi.fn(),
}));

vi.mock("../protocol/workspace", () => ({
  compareWriteWorkspaceFile: vi.fn(),
  fetchWorkspaceGitStatus: vi.fn(),
  readWorkspaceFile: vi.fn(),
  searchWorkspaceFiles: vi.fn(),
  listWorkspaceTree: vi.fn(),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const originalRequestGitChanges = useAppStore.getState().requestGitChanges;
const settleEditorTimers = () => act(async () => {
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
});

describe("EditorPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    editorMocks.actions.length = 0;
    editorMocks.contentWidgets.length = 0;
    editorMocks.selectionRanges = null;
    editorMocks.gotoLineSupported = true;
    editorMocks.realDialogs = false;
    editorMocks.editOperations.length = 0;
    editorMocks.indexState = null;
    editorMocks.indexRefresh.mockReset();
    clearEditorWorkspaceBufferCacheForTests();
    localStorage.clear();
    vi.mocked(isDesktop).mockReturnValue(false);
    vi.mocked(fsSearchFiles).mockResolvedValue([]);
    vi.mocked(fsListTree).mockResolvedValue([]);
    vi.mocked(searchWorkspaceFiles).mockResolvedValue([]);
    vi.mocked(listWorkspaceTree).mockResolvedValue({ name: "demo", path: ".", is_dir: true, children: [] });
    vi.mocked(fetchWorkspaceGitStatus).mockResolvedValue({ is_git_repo: false, branch: "", modified: [], staged: [], untracked: [] });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    useAppStore.setState({
      appMode: "chat",
      themeMode: "dark",
      codeFontBase: 12,
      codeTextScale: 1,
      textScale: 1,
      conversationId: null,
      pendingConversationSwitchId: null,
      pendingConversationCreateId: null,
      workingDirectory: "C:\\projects\\demo",
      editorOpenRequests: [],
      activeEditorOpenRequestId: null,
      activeEditorPath: null,
      fileChanges: [],
      fileTreeRevealRequests: [],
      fileTreeVersion: 0,
      editorExplorerOpen: true,
      workspaceSearchOpen: false,
      requestGitChanges: vi.fn(),
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false, live: null },
      diffReview: null,
      rightStackTab: "preview",
      panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }],
      editorTabs: [],
      activeTabPath: null,
      sideChatOpen: false,
      sideChatPendingContext: null,
      sideChats: {},
      activeSideChatId: null,
      turnDiffs: {},
      agentEditReviewKept: {},
    });
  });

  afterEach(() => {
    for (const dialog of document.querySelectorAll(".mc-service-dialog-panel")) fireEvent.keyDown(dialog, { key: "Escape" });
    cleanup();
    useAppStore.setState({ requestGitChanges: originalRequestGitChanges });
    vi.clearAllMocks();
  });

  it.each(["src/focus.ts", "docs/focus.md"])("focuses the requested text surface only after its file loads: %s", async (path) => {
    const source = "first line\nsecond line";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(readWorkspaceFile).mockImplementationOnce(async () => {
      await gate;
      return { path, content: source, content_hash: "source" };
    });
    render(<><button>Sidebar trigger</button><EditorPanel /></>);
    const trigger = screen.getByRole("button", { name: "Sidebar trigger" });
    trigger.focus();
    act(() => useAppStore.getState().openEditorFile(path, undefined, { exact: true }));
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));
    expect(document.activeElement).toBe(trigger);
    expect(editorMocks.focus).not.toHaveBeenCalled();
    await act(async () => release());
    // The first native editor mounts after its language/module graph resolves;
    // under a full-suite worker load this can exceed Testing Library's 1s default.
    const editor = await screen.findByTestId("monaco-editor", {}, { timeout: 6000 }) as HTMLTextAreaElement;
    await waitFor(() => expect(document.activeElement).toBe(editor));
    expect([editor.value, editor.selectionStart, editor.selectionEnd]).toEqual([source, 0, 0]);
    expect(editorMocks.focus).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path, content: source, original: source, loading: false });
  });

  it("focuses loaded files while preserving each model's reading position and unsaved source", async () => {
    const first = { id: "focus-first", path: "src/first.ts", content: "first draft\nsecond line", original: "first\nsecond line", loading: false };
    const second = { id: "focus-second", path: "src/second.ts", content: "alpha\nbeta", original: "alpha\nbeta", loading: false };
    useAppStore.setState({ editorTabs: [first, second], activeTabPath: first.path, activeEditorPath: first.path });
    render(<><button>Sidebar trigger</button><EditorPanel /></>);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    const trigger = screen.getByRole("button", { name: "Sidebar trigger" });
    editor.setSelectionRange(6, 11);
    fireEvent.select(editor);
    editor.scrollTop = 90;
    fireEvent.scroll(editor);
    trigger.focus();
    act(() => useAppStore.getState().openEditorFile(second.path, undefined, { exact: true }));
    await waitFor(() => expect([editor.value, document.activeElement]).toEqual([second.content, editor]));
    editor.setSelectionRange(6, 10);
    fireEvent.select(editor);
    editor.scrollTop = 60;
    fireEvent.scroll(editor);
    trigger.focus();
    act(() => useAppStore.getState().openEditorFile(first.path, undefined, { exact: true }));
    await waitFor(() => expect([editor.value, document.activeElement]).toEqual([first.content, editor]));
    expect([editor.selectionStart, editor.selectionEnd, editor.scrollTop]).toEqual([6, 11, 90]);
    expect(useAppStore.getState().editorTabs.map((tab) => [tab.content, tab.original])).toEqual([[first.content, first.original], [second.content, second.original]]);
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(editorMocks.focus).toHaveBeenCalledTimes(2);
  });

  it.each(["src/repeated.ts", "docs/repeated.md"])("focuses repeated requests for the current file without moving its dirty selection: %s", async (path) => {
    const source = "first draft\nsecond line";
    useAppStore.setState({ editorTabs: [{ id: "focus-repeat", path, content: source, original: "first\nsecond line", loading: false }], activeTabPath: path, activeEditorPath: path });
    render(<><button>Sidebar trigger</button><EditorPanel /></>);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    const trigger = screen.getByRole("button", { name: "Sidebar trigger" });
    editor.setSelectionRange(6, 11);
    fireEvent.select(editor);
    editor.scrollTop = 80;
    fireEvent.scroll(editor);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      trigger.focus();
      act(() => useAppStore.getState().openEditorFile(path, undefined, { exact: true }));
      await waitFor(() => expect(document.activeElement).toBe(editor));
      expect([editor.value, editor.selectionStart, editor.selectionEnd, editor.scrollTop]).toEqual([source, 6, 11, 80]);
      expect(editorMocks.focus).toHaveBeenCalledTimes(attempt);
      trigger.focus();
      await settleEditorTimers();
      expect(document.activeElement).toBe(trigger);
    }
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: source, original: "first\nsecond line" });
    expect(readWorkspaceFile).not.toHaveBeenCalled();
  });

  it.each(["conversation", "workspace", "session"] as const)("cancels a pending text focus when its %s changes", async (scope) => {
    const path = "src/pending.ts";
    let sessionId = "focus-session-A";
    const owner = vi.spyOn(workspaceOwnerRuntime, "workspaceRequestOwner").mockImplementation(() => ({ session_id: sessionId, conversation_id: useAppStore.getState().conversationId ?? "" }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(readWorkspaceFile).mockImplementationOnce(async () => {
      await gate;
      return { path, content: "late source", content_hash: "late" };
    });
    useAppStore.setState({ conversationId: "focus-owner-A" });
    try {
      render(<><button>Sidebar trigger</button><EditorPanel /></>);
      const trigger = screen.getByRole("button", { name: "Sidebar trigger" });
      trigger.focus();
      act(() => useAppStore.getState().openEditorFile(path, undefined, { exact: true }));
      await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(useAppStore.getState().editorOpenRequests).toEqual([]));
      act(() => {
        if (scope === "conversation") useAppStore.setState({ conversationId: "focus-owner-B" });
        if (scope === "session") sessionId = "focus-session-B";
        if (scope === "workspace") {
          useAppStore.getState().setWorkingDirectory("C:/other");
          useAppStore.setState({ editorTabs: [{ id: "focus-other", path, content: "other workspace draft", original: "other workspace source", loading: false }], activeTabPath: path, activeEditorPath: path });
        }
      });
      await act(async () => release());
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      await settleEditorTimers();
      expect(document.activeElement).toBe(trigger);
      expect(editorMocks.focus).not.toHaveBeenCalled();
      expect(editor.value).toBe(scope === "workspace" ? "other workspace draft" : "late source");
      if (scope === "workspace") expect(useAppStore.getState().editorTabs[0].original).toBe("other workspace source");
    } finally {
      owner.mockRestore();
    }
  });

  it("lets old callbacks consume only the latest request for the same file and range", async () => {
    const path = "src/latest.ts";
    const source = "first\nsecond\nthird\nfourth";
    useAppStore.setState({ editorTabs: [{ id: "focus-latest", path, content: source, original: source, loading: false }], activeTabPath: path, activeEditorPath: path });
    render(<><button>Sidebar trigger</button><EditorPanel /></>);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    await settleEditorTimers();
    screen.getByRole("button", { name: "Sidebar trigger" }).focus();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => useAppStore.getState().openEditorFile(path, undefined, { exact: true, line: 2 }));
      await act(async () => useAppStore.getState().openEditorFile(path, undefined, { exact: true, line: 3, endLine: 4 }));
      await act(async () => vi.runOnlyPendingTimersAsync());
      expect(document.activeElement).toBe(editor);
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([source.indexOf("third"), source.length]);
      expect(editorMocks.focus).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: source, original: source });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not focus a superseded file while the newer open request is resolving", async () => {
    const path = "src/previous.ts";
    useAppStore.setState({ editorTabs: [{ id: "focus-previous", path, content: "first\nsecond", original: "first\nsecond", loading: false }], activeTabPath: path, activeEditorPath: path });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(searchWorkspaceFiles).mockImplementationOnce(async () => {
      await gate;
      return [{ name: "next.ts", path: "src/next.ts", score: 1 }];
    });
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "src/next.ts", content: "next source", content_hash: "next" });
    render(<><button>Sidebar trigger</button><EditorPanel /></>);
    await screen.findByTestId("monaco-editor");
    await settleEditorTimers();
    const trigger = screen.getByRole("button", { name: "Sidebar trigger" });
    trigger.focus();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => useAppStore.getState().openEditorFile(path, undefined, { exact: true, line: 2 }));
      await act(async () => useAppStore.getState().openEditorFile("next.ts"));
      await act(async () => vi.runOnlyPendingTimersAsync());
      expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);
      expect(editorMocks.focus).not.toHaveBeenCalled();
      expect(useAppStore.getState().activeTabPath).toBe(path);
    } finally {
      vi.useRealTimers();
    }
    await act(async () => release());
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    await waitFor(() => expect([editor.value, document.activeElement]).toEqual(["next source", editor]));
    expect(editorMocks.focus).toHaveBeenCalledTimes(1);
  });

  it("isolates chat insertion from neighboring editor input with native undo stops", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "main.ts", content: "before after", content_hash: "original" });
    useAppStore.getState().openEditorFile("main.ts", "main.ts", { exact: true });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    await waitFor(() => {
      expect(editor.value).toBe("before after");
      expect(editorMocks.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "workbench.action.chat.attachSelection" }),
        expect.objectContaining({ id: "minicode.predict" }),
      ]));
    });
    editor.setSelectionRange(7, 7);
    const event = new CustomEvent("editor:insert-text", { detail: { text: "INSERT " } });
    act(() => window.dispatchEvent(event));
    expect(editor.value).toBe("before INSERT after");
    expect(editorMocks.editOperations).toEqual(["stop", "chat-code-insert", "stop"]);
    expect(event.detail.handled).toBe(true);
  });

  it("runs native Find actions through Monaco while preserving the unsaved buffer", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "main.ts", content: "original needle", content_hash: "original" });
    useAppStore.getState().openEditorFile("main.ts", "main.ts", { exact: true });
    const view = render(<EditorPanel />);
    const input = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe("original needle"));
    fireEvent.change(input, { target: { value: "unsaved needle" } });
    const actions = ["actions.find", "editor.action.nextMatchFindAction", "editor.action.previousMatchFindAction"].map(id => ({ id, run: vi.fn() }));
    editorMocks.actions.push(...actions);
    for (const event of ["editor:find", "editor:find-next", "editor:find-previous"]) fireEvent(window, new Event(event));
    expect(actions.map(action => action.run.mock.calls.length)).toEqual([1, 1, 1]);
    expect(input.value).toBe("unsaved needle");
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "unsaved needle", original: "original needle" });
    expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    view.unmount();
    for (const event of ["editor:find", "editor:find-next", "editor:find-previous"]) fireEvent(window, new Event(event));
    expect(actions.map(action => action.run.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("reads and repairs a registered ancestor config through its session editor owner without a chat", async () => {
    const root = "C:/projects/demo/nested", path = "C:/projects/demo/.minicode/config.toml";
    const owner = { session_id: "registered-editor-session", conversation_id: "" };
    vi.mocked(isDesktop).mockReturnValue(true);
    vi.mocked(registeredSettingsEditorOwner).mockImplementation((file, workspace) => file === path && workspace === root ? owner : undefined);
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path, content: 'model_verbosity = "high"', content_hash: "before", ...owner });
    vi.mocked(compareWriteWorkspaceFile)
      .mockResolvedValueOnce({ ok: true, file: { path, content: "[", content_hash: "invalid", ...owner } })
      .mockResolvedValueOnce({ ok: true, file: { path, content: 'model_verbosity = "low"', content_hash: "repaired", ...owner } });
    useAppStore.setState({ workingDirectory: root, conversationId: null });
    useAppStore.getState().openEditorFile(path, undefined, { exact: true, preview: false });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe('model_verbosity = "high"'));
    expect(readWorkspaceFile).toHaveBeenCalledWith(path, root, undefined, owner);
    expect(fsReadFileInfo).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorTabs[0].workspaceOwner).toEqual(owner);
    fireEvent.change(editor, { target: { value: "[" } });
    act(() => window.dispatchEvent(new Event("editor:save")));
    await waitFor(() => expect(useAppStore.getState().editorTabs[0].contentHash).toBe("invalid"));
    expect(compareWriteWorkspaceFile).toHaveBeenNthCalledWith(1, path, "before", "[", root, owner);
    fireEvent.change(editor, { target: { value: 'model_verbosity = "low"' } });
    act(() => window.dispatchEvent(new Event("editor:save")));
    await waitFor(() => expect(useAppStore.getState().editorTabs[0].contentHash).toBe("repaired"));
    expect(compareWriteWorkspaceFile).toHaveBeenNthCalledWith(2, path, "invalid", 'model_verbosity = "low"', root, owner);
    expect(useAppStore.getState().conversationId).toBeNull();
  });

  it("updates the mounted Monaco palette in the same mode without replacing or saving its dirty model", async () => {
    const removeTokens = installAppThemeTokens();
    useAppStore.setState({ appearanceColors: emptyAppearanceColors() });
    useAppStore.getState().setThemeMode("light");
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "theme.ts", content: "original", content_hash: "original" });
    try {
      useAppStore.getState().openEditorFile("theme.ts", "theme.ts", { exact: true });
      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      fireEvent.change(editor, { target: { value: "unsaved source" } });
      editor.setSelectionRange(2, 5); fireEvent.select(editor);
      vi.mocked(defineMiniCodeMonacoTheme).mockClear();
      act(() => useAppStore.getState().setAppearanceColor("light", "surface", "#e7eef4"));
      expect(defineMiniCodeMonacoTheme).toHaveBeenCalledWith(expect.anything(), "light");
      expect(screen.getByTestId("monaco-editor")).toBe(editor);
      expect(editor.value).toBe("unsaved source");
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "unsaved source", original: "original" });
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    } finally {
      cleanup(); applyAppearanceColors("light", emptyAppearanceColors());
      useAppStore.setState({ appearanceColors: emptyAppearanceColors() });
      removeTokens();
    }
  });

  it("applies the exact selected code face to Monaco while retaining Codex size, model and unsaved text", async () => {
    const removeTokens = installAppThemeTokens();
    try {
      useAppStore.setState({ codeTextScale: 1, codeFontBase: 12 });
      useAppStore.getState().setThemeMode("dark");
      vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "font.ts", content: "original", content_hash: "original" });
      useAppStore.getState().openEditorFile("font.ts", "font.ts", { exact: true });
      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      fireEvent.change(editor, { target: { value: "unsaved face consumer" } });
      editor.setSelectionRange(2, 5); fireEvent.select(editor);
      await act(async () => useAppStore.getState().patchAppearanceTheme("dark", { fonts: { ui: null, content: null, code: '"Fixture Mono"',
        codeFace: { family: "Fixture Mono", fullName: "Fixture Mono Medium Oblique", postscriptName: "FixtureMono-MediumOblique" } } }));
      expect(screen.getByTestId("monaco-editor")).toBe(editor);
      expect(editor.getAttribute("data-font-family")).toContain("MiniCode selected FixtureMono-MediumOblique");
      expect(editor.getAttribute("data-font-family")).not.toContain("var(");
      expect(editor.getAttribute("data-font-size")).toBe("12");
      expect(editor.value).toBe("unsaved face consumer");
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    } finally {
      cleanup(); applyAppearanceColors("dark", emptyAppearanceColors()); removeTokens();
    }
  });

  it.each([8, 12, 14.5, 15, 24])("uses the effective %spx code size and native automatic line height without changing an unsaved model", async size => {
    const savedRoot = document.documentElement.style.cssText;
    const savedBody = document.body.style.cssText;
    try {
      vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "sized.ts", content: "first line\nsecond line", content_hash: "source" });
      useAppStore.getState().openEditorFile("sized.ts", "sized.ts", { exact: true });
      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      const model = editor.getAttribute("data-model-path");
      fireEvent.change(editor, { target: { value: "unsaved line\nsecond line" } });
      editor.setSelectionRange(2, 18); fireEvent.select(editor);
      act(() => useAppStore.getState().setCodeTextScale(size / 12));
      expect(screen.getByTestId("monaco-editor")).toBe(editor);
      expect(editor.getAttribute("data-model-path")).toBe(model);
      expect(editor.getAttribute("data-font-size")).toBe(String(size));
      expect(editor.getAttribute("data-line-height")).toBe("0");
      expect(editor.getAttribute("data-padding-top")).toBe("0");
      expect(editor.getAttribute("data-padding-bottom")).toBe("0");
      expect(editor.getAttribute("data-line-number-min-chars")).toBe("3");
      expect(editor.getAttribute("data-glyph-margin")).toBe("true");
      act(() => useAppStore.getState().setTextScale(16 / 14));
      expect(editor.getAttribute("data-font-size")).toBe(String(size));
      expect(editor.value).toBe("unsaved line\nsecond line");
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 18]);
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    } finally { document.documentElement.style.cssText = savedRoot; document.body.style.cssText = savedBody; }
  });

  it("subscribes to codeFontBase independently of the stored scale", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "base.ts", content: "const base = 1;", content_hash: "source" });
    useAppStore.getState().openEditorFile("base.ts", "base.ts", { exact: true });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor");
    act(() => useAppStore.setState({ codeFontBase: 14.5 }));
    expect(screen.getByTestId("monaco-editor")).toBe(editor);
    expect(editor.getAttribute("data-font-size")).toBe("14.5");
    expect(editor.getAttribute("data-line-height")).toBe("0");
  });

  it("passes the UI size and independent code size to Markdown while retaining its source and selection", async () => {
    const source = "# Title\n\nA paragraph";
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "sized.md", content: source, content_hash: "source" });
    useAppStore.getState().openEditorFile("sized.md", "sized.md", { exact: true });
    render(<EditorPanel />);
    const markdown = await screen.findByTestId("live-markdown-editor");
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: source + " draft" } });
    editor.setSelectionRange(3, 18); fireEvent.select(editor);
    act(() => useAppStore.setState({ textScale: 14.555 / 14, codeTextScale: 13.555 / 12 }));
    expect(screen.getByTestId("live-markdown-editor")).toBe(markdown);
    expect(Number(markdown.getAttribute("data-ui-text-scale")) * 14).toBeCloseTo(14.555, 12);
    expect(markdown.getAttribute("data-code-font-size")).toBe("13.555");
    expect(editor.value).toBe(source + " draft");
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([3, 18]);
    expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
  });

  it("recovers unsaved text and native reading position after an editor and workspace-cache restart", async () => {
    const original = "first line\nsecond line\nthird line";
    const draft = "first draft\nsecond line\nthird line";
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "main.ts", content: original, content_hash: "original" });
    useAppStore.getState().openEditorFile("main.ts", "main.ts", { exact: true });
    const first = render(<EditorPanel />);
    const input = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: draft } });
    input.setSelectionRange(14, 21);
    fireEvent.select(input);
    input.scrollTop = 140;
    fireEvent.scroll(input);
    first.unmount();
    await flushEditorDrafts();
    clearEditorWorkspaceBufferCacheForTests();
    useAppStore.setState({ editorTabs: loadPersistedEditorTabs("C:/projects/demo") });
    render(<EditorPanel />);
    const restored = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    await waitFor(() => expect(restored.value).toBe(draft));
    await waitFor(() => expect([restored.selectionStart, restored.selectionEnd, restored.scrollTop]).toEqual([14, 21, 140]));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ original, contentHash: "original", draftRestored: true });
    expect(screen.getByText("已恢复草稿")).toBeTruthy();
  });

  it("routes code toolbar search, definition and references through native editor commands", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "main.ts", content: 'const message = "MiniCode";', content_hash: "original" });
    useAppStore.getState().openEditorFile("main.ts", "main.ts", { exact: true });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    // W10FW2-06: Code workbench removes standalone duplicate Find icon and places Find inside overflow menu.
    expect(screen.queryByRole("button", { name: "查找" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^查找(?!并替换|所有引用)/ }));
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^转到定义/ }));
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^查找所有引用/ }));
    expect(editorMocks.trigger.mock.calls).toEqual([
      ["minicode.editor-action", "actions.find", {}],
      ["minicode.editor-action", "editor.action.revealDefinition", {}],
      ["minicode.editor-action", "editor.action.referenceSearch.trigger", {}],
    ]);
  });

  it("reports basename resolution failures and can open the file when the service recovers", async () => {
    vi.mocked(searchWorkspaceFiles).mockRejectedValueOnce(new Error("Search service unavailable"));
    useAppStore.getState().openEditorFile("README.md");
    render(<EditorPanel />);

    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("无法定位文件：Search service unavailable", "error", 5000));
    expect(useAppStore.getState().editorTabs).toHaveLength(0);
    vi.mocked(searchWorkspaceFiles).mockResolvedValueOnce([{ path: "docs/README.md", name: "README.md", score: 1 }]);
    vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "docs/README.md", content: "recovered file", content_hash: "recovered-hash" });

    act(() => useAppStore.getState().openEditorFile("README.md"));

    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("recovered file");
    expect(useAppStore.getState().activeTabPath).toBe("docs/README.md");
  });

  it.each([false, true])("opens exact root files without a tree scan even when basename search is unavailable (desktop=%s)", async (desktopMode) => {
    vi.mocked(isDesktop).mockReturnValue(desktopMode);
    vi.mocked(fsSearchFiles).mockImplementation(() => new Promise(() => {}));
    vi.mocked(searchWorkspaceFiles).mockImplementation(() => new Promise(() => {}));
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "entry.py", content: "root file", content_hash: "root" });
    vi.mocked(fsReadFileInfo).mockResolvedValue({ content: "root file", contentHash: "root", sizeBytes: 9 });
    useAppStore.getState().openEditorFile("entry.py", "entry.py", { exact: true, line: 2 });
    render(<EditorPanel />);

    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("root file");
    expect(useAppStore.getState().activeTabPath).toBe("entry.py");
    expect(fsSearchFiles).not.toHaveBeenCalled();
    expect(searchWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("preserves an absolute root file as an exact path through workspace normalization", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "entry.py", content: "absolute root", content_hash: "root" });
    useAppStore.getState().openEditorFile("C:\\projects\\demo\\entry.py");
    render(<EditorPanel />);
    expect((await screen.findByTestId("monaco-editor") as HTMLTextAreaElement).value).toBe("absolute root");
    expect(searchWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("uses localized guidance when Code mode has no open file", () => {
    const { container } = render(<EditorPanel />);

    expect(container.querySelector(".editor-empty-file-icon svg")).toBeTruthy();
    expect(screen.getAllByText("未打开文件").length).toBeGreaterThanOrEqual(1);
    const watermark = screen.getByTestId("editor-empty-watermark");
    const quickOpenRow = watermark.querySelector('[data-watermark-action="quick-open"]') as HTMLElement;
    expect(quickOpenRow).toBeTruthy();
    expect(quickOpenRow.textContent).toContain("转到文件");
    expect(quickOpenRow.textContent).toContain("Ctrl+P");
  });

  it("keeps the explorer query and scroll position when collapsed with no open file", async () => {
    render(<EditorPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "在树中查找文件" }));
    const query = screen.getByRole("textbox", { name: "搜索工作区文件" }) as HTMLInputElement;
    const tree = screen.getByRole("tree", { name: "文件资源管理器" });
    fireEvent.change(query, { target: { value: "readme" } });
    tree.scrollTop = 96;
    fireEvent.scroll(tree);

    const collapse = screen.getByRole("button", { name: "收起项目文件" });
    const explorer = document.getElementById(collapse.getAttribute("aria-controls")!)!;
    fireEvent.click(collapse);
    expect(explorer.style.display).toBe("none");
    expect(screen.queryByRole("textbox", { name: "搜索工作区文件" })).toBeNull();
    expect(explorer.contains(query)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "展开项目文件" }));
    expect(explorer.style.display).toBe("flex");
    expect(screen.getByRole("textbox", { name: "搜索工作区文件" })).toBe(query);
    expect(query.value).toBe("readme");
    expect(screen.getByRole("tree", { name: "文件资源管理器" })).toBe(tree);
    expect(tree.scrollTop).toBe(96);
    expect(useAppStore.getState().editorTabs).toHaveLength(0);
  });

  it("reveals a folder from collapsed content search and opens its file in the editor", async () => {
    vi.mocked(listWorkspaceTree).mockImplementation(async (_workspace, path) => path === "src"
      ? { name: "src", path: "src", is_dir: true, children: [{ name: "main.ts", path: "src/main.ts", is_dir: false }] }
      : { name: "demo", path: ".", is_dir: true, children: [{ name: "src", path: "src", is_dir: true, children: [] }] });
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "src/main.ts", content: "export const ready = true;", content_hash: "source" });
    const view = render(<EditorPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "搜索项目内容" }));
    // W10FW2-06 / W10FW2-08: Code workbench removes duplicate FolderTree explorer button from tabbar.
    expect(screen.queryByRole("button", { name: "收起项目文件" })).toBeNull();
    expect(screen.getByRole("region", { name: "项目内容搜索" })).toBeTruthy();
    act(() => useAppStore.getState().setEditorExplorerOpen(false));

    act(() => useAppStore.getState().requestFileTreeReveal("src", "folder"));

    expect(screen.queryByRole("region", { name: "项目内容搜索" })).toBeNull();
    expect(useAppStore.getState().editorExplorerOpen).toBe(true);
    await waitFor(() => expect(view.container.querySelector('[data-tree-path="src"]')?.getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(useAppStore.getState().fileTreeRevealRequests).toHaveLength(0));
    fireEvent.click(screen.getByText("main.ts", { selector: "span" }));
    expect((await screen.findByTestId("monaco-editor") as HTMLTextAreaElement).value).toBe("export const ready = true;");
    expect(useAppStore.getState().activeTabPath).toBe("src/main.ts");
    expect(listWorkspaceTree).toHaveBeenCalledWith("C:\\projects\\demo", "src");
  });

  it("opens Markdown as a single live editing surface without an edit/preview mode switch", async () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-1",
        path: "docs/README.md",
        content: "# Hello\n\n![Logo](./assets/logo.svg)",
        original: "# Hello\n\n![Logo](./assets/logo.svg)",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "docs/README.md",
    });

    render(<EditorPanel />);

    expect(await screen.findByTestId("monaco-editor")).toBeTruthy();
    expect(screen.getByTestId("live-markdown-editor")).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Markdown 视图模式" })).toBeNull();
    const path = screen.getByRole("navigation", { name: "文件路径" });
    expect(path.getAttribute("title")).toBe("docs/README.md");


    expect(screen.getByRole("heading", { name: "Hello" })).toBeTruthy();
    const image = screen.getByRole("img", { name: "Logo" });
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(image.getAttribute("src")).toContain("docs%2Fassets%2Flogo.svg");
    expect(new URL(image.getAttribute("src")!).searchParams.get("workspace_root")).toBe("C:\\projects\\demo");
  });

  it("keeps malformed percent-encoded Markdown fragments renderable in preview", async () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-2",
        path: "docs/README.md",
        content: "[Jump](#broken%fragment)\n\n## Broken%fragment",
        original: "[Jump](#broken%fragment)\n\n## Broken%fragment",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "docs/README.md",
    });

    render(<EditorPanel />);
    await screen.findByTestId("live-markdown-editor");

    expect(screen.getByRole("heading", { name: "Broken%fragment" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Jump" }).getAttribute("href")).toContain("brokenfragment");
  });

  it("renders workspace-local absolute Markdown assets through relative raw URLs", async () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-3",
        path: "docs/README.md",
        content: "# Hello\n\n![Logo](C:\\projects\\demo\\docs\\assets\\logo.svg)",
        original: "# Hello\n\n![Logo](C:\\projects\\demo\\docs\\assets\\logo.svg)",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "docs/README.md",
    });

    render(<EditorPanel />);
    await screen.findByTestId("live-markdown-editor");

    const image = screen.getByRole("img", { name: "Logo" });
    expect(image.getAttribute("src")).toContain("docs%2Fassets%2Flogo.svg");
    const url = new URL(image.getAttribute("src")!);
    expect(url.searchParams.get("path")).toBe("docs/assets/logo.svg");
    expect(url.searchParams.get("workspace_root")).toBe("C:\\projects\\demo");
  });

  it("can hide its own file tab chrome when hosted by the main work area", () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-4",
        path: "random-1.txt",
        content: "hello",
        original: "hello",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "random-1.txt",
    });

    const { container } = render(<EditorPanel chrome="minimal" />);

    expect(container.querySelector(".editor-tab")).toBeNull();
    expect(screen.getByTestId("monaco-editor")).toBeTruthy();
  });

  it("keeps oversized files as lightweight notices instead of rendering Monaco", () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-5",
        path: "data/images.md",
        content: "",
        original: "",
        loading: false,
        error: null,
        largeFile: true,
        loadWarning: "This file is 3.0 MB, which is above the 2.0 MB editor limit.",
        sizeBytes: 3 * 1024 * 1024,
      }],
      activeTabPath: "data/images.md",
    });

    render(<EditorPanel />);

    expect(screen.getByText("文件未加载到编辑器")).toBeTruthy();
    expect(screen.getByText(/above the 2\.0 MB editor limit/i)).toBeTruthy();
    expect(screen.queryByTestId("monaco-editor")).toBeNull();
    expect(screen.queryByText("预览")).toBeNull();
  });

  it("shows file load errors inside the active tab instead of rendering an empty editor", () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-6",
        path: "missing.txt",
        content: "",
        original: "",
        loading: false,
        error: "Could not read missing.txt",
        largeFile: false,
      }],
      activeTabPath: "missing.txt",
    });

    render(<EditorPanel />);

    expect(screen.getByText("无法加载文件")).toBeTruthy();
    expect(screen.getByText("Could not read missing.txt")).toBeTruthy();
    expect(screen.queryByTestId("monaco-editor")).toBeNull();
  });

  it("explains missing files without displaying the raw IPC failure and closes the stale tab", () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-missing-instructions",
        path: ".minicode/INSTRUCTIONS.md",
        content: "",
        original: "",
        loading: false,
        error: "Error invoking remote method 'minicode:fs:readFile': Error: ENOENT: no such file or directory",
        largeFile: false,
      }],
      activeTabPath: ".minicode/INSTRUCTIONS.md",
    });

    const { container } = render(<EditorPanel />);
    expect(screen.getByText("文件不存在或已移动")).toBeTruthy();
    expect((container.querySelector("details") as HTMLDetailsElement).open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "关闭标签" }));
    expect(useAppStore.getState().editorTabs).toHaveLength(0);
  });

  it("reads desktop workspace files with an absolute path even when tabs store relative paths", async () => {
    vi.mocked(isDesktop).mockReturnValue(true);
    vi.mocked(fsReadFileInfo).mockResolvedValue({
      content: "from workspace root",
      contentHash: "hash-1",
      sizeBytes: 19,
    });
    useAppStore.setState({
      editorOpenRequests: [{ id: "open-1", path: "src/app.ts" }],
      activeEditorOpenRequestId: "open-1",
      activeEditorPath: "src/app.ts",
    });

    render(<EditorPanel />);

    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("from workspace root");
    expect(fsReadFileInfo).toHaveBeenCalledWith("C:/projects/demo/src/app.ts");
  });

  it("reads an HTML script link from its owning directory through the desktop editor", async () => {
    vi.mocked(isDesktop).mockReturnValue(true);
    vi.mocked(fsReadFileInfo).mockResolvedValue({ content: "const game = {};", contentHash: "game-hash" });
    const { WorkspaceHTMLWorker } = await import("./workspace-html-service");
    const { URI } = await import("monaco-editor/base/common/uri.js");
    const { editorModelUri, registerMiniCodeEditorOpener } = await vi.importActual<typeof import("./monaco-language-services")>("./monaco-language-services");
    const owner = URI.parse(editorModelUri("mario-game/index.html", useAppStore.getState().workingDirectory));
    const worker = new WorkspaceHTMLWorker({ getMirrorModels: () => [{
      uri: owner, version: 1, getValue: () => '<script src="js/game.js"></script>',
    }] }, { languageId: "html", languageSettings: {} });
    const [link] = await worker.findDocumentLinks(owner.toString());
    let opener!: import("monaco-editor/editor/editor.api.js").editor.ICodeEditorOpener;
    const registration = registerMiniCodeEditorOpener({ editor: {
      registerEditorOpener: (handler: typeof opener) => { opener = handler; return { dispose() {} }; },
    } } as unknown as typeof import("monaco-editor/editor/editor.api.js"),
    (path, label, target) => useAppStore.getState().openEditorFile(path, label, target));
    opener.openCodeEditor({} as import("monaco-editor/editor/editor.api.js").editor.ICodeEditor, URI.parse(link.target));

    render(<EditorPanel />);

    expect((await screen.findByTestId("monaco-editor") as HTMLTextAreaElement).value).toBe("const game = {};");
    expect(useAppStore.getState().activeTabPath).toBe("mario-game/js/game.js");
    expect(fsReadFileInfo).toHaveBeenCalledExactlyOnceWith("C:/projects/demo/mario-game/js/game.js");
    registration.dispose();
  });

  it("resolves a unique basename link before opening it from the transcript", async () => {
    vi.mocked(isDesktop).mockReturnValue(true);
    vi.mocked(fsSearchFiles).mockResolvedValue([
      { name: "extract_texture_features.py", path: "TF_FGC/scripts/extract_texture_features.py", kind: "file" },
    ]);
    vi.mocked(fsReadFileInfo).mockResolvedValue({
      content: "print('resolved')",
      contentHash: "hash-resolved",
      sizeBytes: 17,
    });
    useAppStore.setState({
      editorOpenRequests: [{ id: "open-basename", path: "extract_texture_features.py" }],
      activeEditorOpenRequestId: "open-basename",
      activeEditorPath: "extract_texture_features.py",
    });

    render(<EditorPanel />);

    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("print('resolved')");
    expect(fsSearchFiles).toHaveBeenCalledWith(
      "C:\\projects\\demo",
      "extract_texture_features.py",
      50,
      "file",
    );
    expect(fsReadFileInfo).toHaveBeenCalledWith(
      "C:/projects/demo/TF_FGC/scripts/extract_texture_features.py",
    );
    expect(searchWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("opens MiniCode tool-result files as read-only editor tabs", async () => {
    vi.mocked(isDesktop).mockReturnValue(true);
    vi.mocked(fsReadFileInfo).mockResolvedValue({
      content: "persisted web result",
      contentHash: "hash-tool-result",
      sizeBytes: 20,
      readOnly: true,
    });
    const path = "C:/Users/ago/AppData/Roaming/minicode-desktop/data/tool-results/mc_web_fetch_example.txt";
    useAppStore.setState({
      editorOpenRequests: [{ id: "open-tool-result", path }],
      activeEditorOpenRequestId: "open-tool-result",
      activeEditorPath: path,
    });

    render(<EditorPanel />);

    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("persisted web result");
    expect(editor.readOnly).toBe(true);
    expect(screen.getByText("只读")).toBeTruthy();

    fireEvent.change(editor, { target: { value: "attempted edit" } });
    expect(useAppStore.getState().editorTabs.find((tab) => tab.path === path)?.content).toBe("persisted web result");
  });

  it("opens image-heavy Markdown directly in its live editable buffer", () => {
    const imageHeavyMarkdown = Array.from({ length: 90 }, (_, index) => `![image ${index}](./img-${index}.png)`).join("\n");
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-7",
        path: "data/images.md",
        content: imageHeavyMarkdown,
        original: imageHeavyMarkdown,
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "data/images.md",
    });

    render(<EditorPanel />);


    expect(screen.getByTestId("live-markdown-editor")).toBeTruthy();
    expect((screen.getByTestId("monaco-editor") as HTMLTextAreaElement).value).toBe(imageHeavyMarkdown);
    expect(screen.queryByText("已跳过 Markdown 预览")).toBeNull();
  });

  it("opens PDF files with the shared PDF.js preview in the editor pane", async () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-8",
        path: "docs/report.pdf",
        content: "",
        original: "",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "docs/report.pdf",
    });

    render(<EditorPanel />);

    const preview = await screen.findByTestId("pdf-preview");
    expect(preview.getAttribute("data-url")).toContain("docs%2Freport.pdf");
    expect(preview.getAttribute("aria-label")).toBe("PDF 预览 report.pdf");
    expect(screen.queryByTestId("monaco-editor")).toBeNull();
  });

  it("renders SVG image files directly in the editor pane", () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-9",
        path: "assets/logo.svg",
        content: "",
        original: "",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "assets/logo.svg",
    });

    render(<EditorPanel />);

    const image = screen.getByRole("img", { name: "logo.svg" });
    expect(image.getAttribute("src")).toContain("assets%2Flogo.svg");
    expect(screen.queryByTestId("monaco-editor")).toBeNull();
  });

  it("normalizes absolute PDF and SVG tab paths through the active workspace", async () => {
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-10",
        path: "C:\\projects\\demo\\assets\\logo.svg",
        content: "",
        original: "",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "C:\\projects\\demo\\assets\\logo.svg",
    });

    const { rerender } = render(<EditorPanel />);
    const image = screen.getByRole("img", { name: "logo.svg" });
    const imageUrl = new URL(image.getAttribute("src")!);
    expect(imageUrl.searchParams.get("path")).toBe("assets/logo.svg");
    expect(imageUrl.searchParams.get("workspace_root")).toBe("C:\\projects\\demo");

    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-11",
        path: "C:\\projects\\demo\\docs\\report.pdf",
        content: "",
        original: "",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "C:\\projects\\demo\\docs\\report.pdf",
    });
    rerender(<EditorPanel />);

    const frame = await screen.findByTestId("pdf-preview");
    const frameUrl = new URL(frame.getAttribute("data-url")!);
    expect(frameUrl.searchParams.get("path")).toBe("docs/report.pdf");
    expect(frameUrl.searchParams.get("workspace_root")).toBe("C:\\projects\\demo");
  });

  it("opens the active file diff from the editor status bar", () => {
    const patch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "@@ -1 +1,2 @@",
      "-old",
      "+new",
      "+line",
    ].join("\n");
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-12",
        path: "src/app.ts",
        content: "new\nline",
        original: "new\nline",
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "src/app.ts",
      gitChanges: {
        workingTree: [{ path: "src/app.ts", patch, additions: 2, deletions: 1 }],
        staged: [],
        untracked: [],
        loading: false,
        live: null,
      },
    });

    render(<EditorPanel />);

    fireEvent.click(screen.getByRole("button", { name: /Diff/i }));

    const state = useAppStore.getState();
    expect(state.rightStackTab).toBe("diff");
    expect(state.diffReview).toMatchObject({
      status: "viewing",
      mode: "view",
      selectedPath: "src/app.ts",
    });
    expect(state.diffReview?.diff).toContain("+line");
  });

  it.each(["button", "shortcut"])("routes the editor selection %s to the visible parent's side chat", async (entry) => {
    const content = "KEEP_SENTINEL\nOLD_A_SELECTION_OWNER\nOLD_B_SELECTION_OWNER\n";
    useAppStore.setState({ conversationId: "main-B", sideChatOpen: true, activeSideChatId: "side-B", draft: "main B unsent draft" });
    for (const owner of ["A", "B"]) {
      useAppStore.getState().ensureSideChat(`side-${owner}`, { workspaceRoot: "C:\\projects\\demo", permissionMode: "confirm", parentConversationId: `main-${owner}` });
      useAppStore.getState().setSideChatDraft(`side-${owner}`, `${owner} unsent draft`);
    }
    useAppStore.setState((state) => ({ editorTabs: [{ id: "owner-selection", path: "src/app.ts", content, original: content, loading: false, error: null }],
      activeTabPath: "src/app.ts", sideChats: { ...state.sideChats, "side-A": { ...state.sideChats["side-A"],
        selectedContext: { text: "OLD_A_SELECTION_OWNER", source: "src/app.ts", workspaceRoot: "C:\\projects\\demo" } } } }));
    const first = useAppStore.getState().sideChats["side-A"];
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    const selected = "OLD_B_SELECTION_OWNER";
    editor.focus();
    editor.setSelectionRange(content.indexOf(selected), content.indexOf(selected) + selected.length);
    fireEvent.select(editor);
    if (entry === "button") fireEvent.click(screen.getByRole("button", { name: /提问/ }));
    else fireEvent.keyDown(editor, { key: "K", shiftKey: true, metaKey: navigator.platform.startsWith("Mac"), ctrlKey: !navigator.platform.startsWith("Mac") });

    expect(useAppStore.getState().sideChats["side-A"]).toBe(first);
    expect(useAppStore.getState().sideChats["side-B"]).toMatchObject({ draft: "B unsent draft", parentConversationId: "main-B",
      selectedContext: { text: selected, source: "src/app.ts", workspaceRoot: "C:\\projects\\demo",
        range: { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: selected.length + 1 } } });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "main-B", activeSideChatId: "side-B", draft: "main B unsent draft" });
    expect(useAppStore.getState().sideChats["side-B"].messages).toEqual([]);
    expect(editor.value).toBe(content);
  });

  it("routes a side turn's file edits into inline review without changing the main owner or an unsaved buffer", async () => {
    const path = "src/app.ts";
    const original = "KEEP_SENTINEL\nNEW_A\nunchanged\nNEW_B\nEND_SENTINEL\n";
    const content = original + "USER_UNSAVED_LINE\n";
    const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,5 +1,5 @@\n KEEP_SENTINEL\n-OLD_A\n+NEW_A\n unchanged\n-OLD_B\n+NEW_B\n END_SENTINEL\n`;
    useAppStore.setState({ conversationId: "main-review", draft: "MAIN_UNSENT", sideChatOpen: true, activeSideChatId: "side-review",
      editorTabs: [{ id: "review-selection", path, content, original, contentHash: "before-undo", loading: false, error: null }], activeTabPath: path });
    useAppStore.getState().ensureSideChat("side-review", { workspaceRoot: "C:\\projects\\demo", permissionMode: "confirm", parentConversationId: "main-review" });
    useAppStore.getState().setSideChatDraft("side-review", "SIDE_UNSENT");
    useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, "side-review": { ...state.sideChats["side-review"], messages: [
      { id: "side-answer", role: "assistant", content: "edited", blocks: [], artifacts: [], timestamp: 1, turnId: "side-turn", terminalStatus: "completed" },
    ] } } }));
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(screen.queryByRole("toolbar", { name: "代码改动审阅" })).toBeNull();
    act(() => handleDiffEvent({ type: "turn.diff.updated", conversation_id: "side-review", thread_id: "side-review",
      message_id: "side-answer", turn_id: "side-turn", revision: 1, diff: patch } as ServerEvent));
    const bar = await screen.findByRole("toolbar", { name: "代码改动审阅" });
    expect(bar.textContent).toContain("1/2 · L2");
    expect(editor.value).toBe(content);
    expect(useAppStore.getState().turnDiffs["main-review"]).toBeUndefined();
    fireEvent.click(within(bar).getByRole("button", { name: "保留", exact: true }));
    expect(bar.textContent).toContain("1/1 · L4");
    expect(Object.keys(useAppStore.getState().agentEditReviewKept)).toEqual([
      agentEditReviewScope("C:\\projects\\demo", "side-review", "side-turn", path),
    ]);
    act(() => useAppStore.getState().setRightStackTab("preview"));
    expect(screen.getByRole("toolbar", { name: "代码改动审阅" })).toBe(bar);
    fireEvent.click(within(bar).getByRole("button", { name: "撤销", exact: true }));
    const afterUndo = content.replace("NEW_B", "OLD_B");
    expect(editor.value).toBe(afterUndo);
    expect(editorMocks.editOperations).toEqual(["stop", "agent-edit-undo", "stop"]);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: afterUndo, original });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "main-review", draft: "MAIN_UNSENT" });
    expect(useAppStore.getState().sideChats["side-review"]).toMatchObject({ draft: "SIDE_UNSENT", parentConversationId: "main-review" });
    expect(screen.queryByRole("toolbar", { name: "代码改动审阅" })).toBeNull();
    vi.mocked(compareWriteWorkspaceFile).mockResolvedValue({ ok: true, file: { content: afterUndo, content_hash: "saved-undo", size_bytes: afterUndo.length } });
    act(() => window.dispatchEvent(new Event("editor:save")));
    await waitFor(() => expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: afterUndo, original: afterUndo, contentHash: "saved-undo" }));
  });

  it("reviews the latest matching file turn of this parent while ignoring newer foreign side turns", async () => {
    const path = "src/app.ts";
    const content = "KEEP_SENTINEL\nNEW_MAIN\nmiddle\nNEW_SIDE\nmiddle2\nNEW_FOREIGN\nEND_SENTINEL\nUSER_UNSAVED_LINE\n";
    const answer = (id: string) => ({ id: `${id}-answer`, role: "assistant" as const, content: "edited", blocks: [], artifacts: [], timestamp: 1, turnId: `${id}-turn` });
    useAppStore.setState({ conversationId: "main-A", messages: [answer("main-A")], draft: "MAIN_A_UNSENT",
      editorTabs: [{ id: "shared-review", path, content, original: content, loading: false, error: null }], activeTabPath: path });
    for (const [id, parent, workspace] of [["side-A", "main-A", "C:\\projects\\demo"], ["side-B", "main-B", "C:\\projects\\demo"], ["side-other-workspace", "main-A", "C:\\other"]]) {
      useAppStore.getState().ensureSideChat(id, { workspaceRoot: workspace, permissionMode: "confirm", parentConversationId: parent });
      useAppStore.getState().setSideChatDraft(id, `${id} unsent draft`);
      useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], messages: [answer(id)] } } }));
    }
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    const emit = (id: string, line: number, marker: string, at: number, revision = 1) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(at);
      try {
        act(() => handleDiffEvent({ type: "turn.diff.updated", conversation_id: id, thread_id: id,
          message_id: `${id}-answer`, turn_id: `${id}-turn`, revision,
          diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -${line} +${line} @@\n-OLD_${marker}\n+NEW_${marker}\n`,
        } as ServerEvent));
      } finally { clock.mockRestore(); }
    };
    emit("main-A", 2, "MAIN", 10);
    expect(screen.getByRole("toolbar", { name: "代码改动审阅" }).textContent).toContain("L2");
    emit("side-A", 4, "SIDE", 20);
    expect(screen.getByRole("toolbar", { name: "代码改动审阅" }).textContent).toContain("L4");
    const ownSideDiff = useAppStore.getState().turnDiffs["side-A"];
    emit("side-B", 6, "FOREIGN", 100);
    emit("side-other-workspace", 6, "FOREIGN", 200);
    const sideBar = screen.getByRole("toolbar", { name: "代码改动审阅" });
    expect(sideBar.textContent).toContain("L4");
    fireEvent.click(within(sideBar).getByRole("button", { name: "撤销", exact: true }));
    expect(editor.value).toBe(content.replace("NEW_SIDE", "OLD_SIDE"));
    expect(useAppStore.getState().editorTabs[0].original).toBe(content);
    emit("main-A", 2, "MAIN", 30, 2);
    const mainBar = screen.getByRole("toolbar", { name: "代码改动审阅" });
    expect(mainBar.textContent).toContain("L2");
    fireEvent.click(within(mainBar).getByRole("button", { name: "全部保留", exact: true }));
    expect(Object.keys(useAppStore.getState().agentEditReviewKept)).toEqual([agentEditReviewScope("C:\\projects\\demo", "main-A", "main-A-turn", path)]);
    expect(useAppStore.getState().turnDiffs["side-A"]).toBe(ownSideDiff);
    act(() => useAppStore.setState({ conversationId: "main-B" }));
    expect(screen.getByRole("toolbar", { name: "代码改动审阅" }).textContent).toContain("L6");
    expect(editor.value).toBe(content.replace("NEW_SIDE", "OLD_SIDE"));
    expect(useAppStore.getState().sideChats["side-A"].draft).toBe("side-A unsent draft");
    expect(useAppStore.getState().sideChats["side-B"].draft).toBe("side-B unsent draft");
    expect(useAppStore.getState().draft).toBe("MAIN_A_UNSENT");
  });

  it("keeps the tab dirty when the user types while a save request is in flight", async () => {
    let resolveSave: ((value: {
      ok: true;
      file: { content: string; content_hash: string; size_bytes: number };
    }) => void) | undefined;
    vi.mocked(compareWriteWorkspaceFile).mockImplementation(() => new Promise((resolve) => {
      resolveSave = resolve;
    }));
    useAppStore.setState({
      editorTabs: [{
        id: "editor-fixture-13",
        path: "src/app.ts",
        content: "first edit",
        original: "disk baseline",
        contentHash: "hash-before",
        sizeBytes: 13,
        loading: false,
        error: null,
        largeFile: false,
      }],
      activeTabPath: "src/app.ts",
    });

    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;

    act(() => {
      window.dispatchEvent(new Event("editor:save"));
    });
    await waitFor(() => {
      expect(compareWriteWorkspaceFile).toHaveBeenCalledWith(
        "src/app.ts",
        "hash-before",
        "first edit",
        "C:\\projects\\demo",
        undefined,
      );
    });

    fireEvent.change(editor, { target: { value: "second edit while saving" } });
    await act(async () => {
      resolveSave?.({
        ok: true,
        file: { content: "first edit", content_hash: "hash-first-edit", size_bytes: 10 },
      });
      await Promise.resolve();
    });

    const tab = useAppStore.getState().editorTabs.find((item) => item.path === "src/app.ts");
    expect(tab?.content).toBe("second edit while saving");
    expect(tab?.original).toBe("first edit");
    expect(tab?.contentHash).toBe("hash-first-edit");
    expect(tab?.sizeBytes).toBe(10);
    expect(screen.getByText("10 B")).toBeTruthy();
    expect(tab?.content).not.toBe(tab?.original);
  });

  it("loads persisted tabs when workspace restoration finishes after the panel mounts", async () => {
    const workspace = "/tmp/restored-editor";
    persistEditorTabs([{ id: "editor-fixture-14", path: "saved.txt", content: "", original: "", loading: true }], workspace);
    useAppStore.setState({ workingDirectory: "" });
    vi.mocked(readWorkspaceFile).mockResolvedValueOnce({
      path: "saved.txt", content: "中文恢复", content_hash: "restored-hash", size_bytes: 12,
    });
    render(<EditorPanel />);

    act(() => useAppStore.getState().setWorkingDirectory(workspace));

    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("中文恢复");
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(readWorkspaceFile).toHaveBeenCalledWith("saved.txt", workspace, undefined, undefined);
    expect(screen.queryByText("正在加载文件...")).toBeNull();
  });

  it("does not apply an old workspace read to a restored tab with the same path", async () => {
    let resolveOld: ((value: { path: string; content: string; size_bytes: number }) => void) | undefined;
    vi.mocked(readWorkspaceFile)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ path: "same.txt", content: "new workspace", size_bytes: 13 });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-15", path: "same.txt", content: "", original: "", loading: true }],
      activeTabPath: "same.txt",
    });
    persistEditorTabs([{ id: "editor-fixture-16", path: "same.txt", content: "", original: "", loading: true }], "/tmp/other-editor");
    render(<EditorPanel />);
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));

    act(() => useAppStore.getState().setWorkingDirectory("/tmp/other-editor"));
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("new workspace");
    await act(async () => resolveOld?.({ path: "same.txt", content: "old workspace", size_bytes: 99 }));

    expect(editor.value).toBe("new workspace");
    expect(useAppStore.getState().editorTabs[0]?.sizeBytes).toBe(13);
  });

  it.each(["bytes", "characters", "lines"] as const)("applies the %s limit on reload and clears it when the file shrinks", async (limit) => {
    vi.mocked(isDesktop).mockReturnValue(true);
    const content = limit === "lines" ? "line\n".repeat(20_000)
      : limit === "characters" ? "text".repeat(250_001) : "large desktop snapshot";
    const sizeBytes = limit === "bytes" ? 3 * 1024 * 1024 : content.length;
    vi.mocked(fsReadFileInfo)
      .mockResolvedValueOnce({ content, contentHash: "large-hash", sizeBytes })
      .mockResolvedValueOnce({ content: "small", contentHash: "small-hash", sizeBytes: 5 });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-17", path: "growing.txt", content: "old", original: "old", loading: false, externalChanged: true, sizeBytes: 3 }],
      activeTabPath: "growing.txt",
    });
    render(<EditorPanel />);

    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await screen.findByText("文件未加载到编辑器");
    expect(screen.queryByTestId("monaco-editor")).toBeNull();
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({
      content: "", original: "", largeFile: true, sizeBytes, contentHash: "large-hash",
    });

    act(() => useAppStore.getState().markTabExternalChanged("growing.txt"));
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("small");
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({
      largeFile: false, loadWarning: null, sizeBytes: 5, contentHash: "small-hash", externalChanged: false,
    });
  });

  it("updates read-only metadata on reload instead of retaining the previous snapshot flags", async () => {
    vi.mocked(isDesktop).mockReturnValue(true);
    vi.mocked(fsReadFileInfo)
      .mockResolvedValueOnce({ content: "generated", contentHash: "generated-hash", sizeBytes: 9, readOnly: true })
      .mockResolvedValueOnce({ content: "editable", contentHash: "editable-hash", sizeBytes: 8, readOnly: false });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-18", path: "result.txt", content: "old", original: "old", loading: false, externalChanged: true }],
      activeTabPath: "result.txt",
    });
    render(<EditorPanel />);

    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await screen.findByText("只读");
    const editor = screen.getByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(editor.readOnly).toBe(true);
    fireEvent.change(editor, { target: { value: "not allowed" } });
    expect(useAppStore.getState().editorTabs[0]?.content).toBe("generated");

    act(() => useAppStore.getState().markTabExternalChanged("result.txt"));
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => expect(editor.value).toBe("editable"));
    expect(editor.readOnly).toBe(false);
    expect(screen.queryByText("只读")).toBeNull();
    expect(screen.getByText("8 B")).toBeTruthy();
  });

  it("shows a lightweight limit notice when an automatic reload receives HTTP 413", async () => {
    vi.mocked(readWorkspaceFile).mockRejectedValueOnce(new Error("File is too large. Max supported size is 2097152 bytes."));
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-19", path: "growing.txt", content: "old", original: "old", loading: false, sizeBytes: 3 }],
      activeTabPath: "growing.txt",
    });
    render(<EditorPanel />);

    act(() => useAppStore.setState({ fileChanges: [{ path: "growing.txt", event: "modify", sequence: 1, timestamp: 1, workspaceRoot: useAppStore.getState().workingDirectory }] }));

    await screen.findByText("文件未加载到编辑器");
    expect(screen.queryByTestId("monaco-editor")).toBeNull();
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "", original: "", largeFile: true });
    expect(useAppStore.getState().editorTabs[0]?.sizeBytes).toBeUndefined();
  });

  it("keeps edits typed while a reload is pending, including their previous metadata", async () => {
    let resolveRead: ((value: { path: string; content: string; size_bytes: number }) => void) | undefined;
    vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-20", path: "editing.txt", content: "draft", original: "old", loading: false, externalChanged: true, sizeBytes: 3 }],
      activeTabPath: "editing.txt",
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;

    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    fireEvent.change(editor, { target: { value: "new unsaved edit" } });
    await act(async () => resolveRead?.({ path: "editing.txt", content: "external", size_bytes: 8 }));

    expect(editor.value).toBe("new unsaved edit");
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ original: "old", sizeBytes: 3, externalChanged: true });
  });

  it("settles a save in its cached workspace while another workspace saves the same relative path", async () => {
    let resolveFirst!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    vi.mocked(compareWriteWorkspaceFile)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ ok: true, file: { path: "same.txt", content: "B edit", content_hash: "B saved" } });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-21", path: "same.txt", content: "A edit", original: "A disk", contentHash: "A old", loading: false }],
      activeTabPath: "same.txt",
    });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    act(() => {
      window.dispatchEvent(new Event("editor:save"));
      window.dispatchEvent(new Event("editor:save"));
    });
    expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1);

    act(() => {
      useAppStore.getState().setWorkingDirectory("C:/other");
      useAppStore.setState({
        editorTabs: [{ id: "editor-fixture-22", path: "same.txt", content: "B edit", original: "B disk", contentHash: "B old", loading: false }],
        activeTabPath: "same.txt",
      });
    });
    await act(async () => { window.dispatchEvent(new Event("editor:save")); });
    expect(compareWriteWorkspaceFile).toHaveBeenLastCalledWith("same.txt", "B old", "B edit", "C:/other", undefined);
    await act(async () => resolveFirst({ ok: true, file: { path: "same.txt", content: "A edit", content_hash: "A saved" } }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "B edit", original: "B edit", contentHash: "B saved" });

    act(() => useAppStore.getState().setWorkingDirectory("C:/projects/demo"));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "A edit", original: "A edit", contentHash: "A saved" });
  });

  it("retains a late save conflict in the originating workspace", async () => {
    let resolveSave!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-23", path: "same.txt", content: "draft", original: "disk", contentHash: "old", loading: false }],
      activeTabPath: "same.txt",
    });
    render(<EditorPanel />);
    act(() => { window.dispatchEvent(new Event("editor:save")); });
    act(() => useAppStore.getState().setWorkingDirectory("C:/other"));
    await act(async () => resolveSave({ ok: false, conflict: true, message: "Changed on disk" }));
    act(() => useAppStore.getState().setWorkingDirectory("C:/projects/demo"));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "draft", original: "disk", contentHash: "old", externalChanged: true });
    expect(screen.getByRole("button", { name: "重新加载" })).toBeTruthy();
  });

  it("loads the renamed path and discards the old pending read", async () => {
    let resolveOld!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
    vi.mocked(readWorkspaceFile)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ path: "renamed/main.ts", content: "current", content_hash: "new hash" });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-24", path: "src/main.ts", content: "", original: "", loading: true }],
      activeTabPath: "src/main.ts",
    });
    render(<EditorPanel />);
    act(() => useAppStore.getState().renameEditorPath("src", "renamed", "C:/projects/demo"));
    await waitFor(() => expect(useAppStore.getState().editorTabs[0]?.content).toBe("current"));
    await act(async () => resolveOld({ path: "src/main.ts", content: "stale", content_hash: "old hash" }));
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path: "renamed/main.ts", content: "current", loading: false });
  });

  it("shares the pending file read while a preview is activated, kept and pinned", async () => {
    let finish!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
    vi.mocked(readWorkspaceFile).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({ editorTabs: [{ id: "pending-preview", path: "preview.ts", content: "", original: "", loading: true, preview: true }],
      activeTabPath: "preview.ts" });
    render(<EditorPanel />);
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));
    act(() => useAppStore.getState().setActiveTab("preview.ts"));
    act(() => useAppStore.getState().keepEditorTab("preview.ts"));
    act(() => useAppStore.getState().pinEditorTab("preview.ts", true));
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
    await act(async () => finish({ path: "preview.ts", content: "export const loaded = true;", content_hash: "loaded-hash" }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: "pending-preview", loading: false,
      content: "export const loaded = true;", contentHash: "loaded-hash", preview: false, pinned: true });
  });

  it("navigates file tabs with arrow, Home and End keys while retaining their buffers", async () => {
    const paths = ["first.ts", "second.ts", "third.ts"];
    useAppStore.setState({
      editorTabs: paths.map((path) => ({ id: path, path, content: path, original: path, loading: false })),
      activeTabPath: paths[0],
    });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    expect(screen.getByRole("tablist", { name: "打开的文件" })).toBeTruthy();
    const tab = (index: number) => screen.getByRole("tab", { name: paths[index], exact: true });
    expect(tab(0).getAttribute("tabindex")).toBe("0");
    expect(tab(1).getAttribute("tabindex")).toBe("-1");

    tab(0).focus();
    fireEvent.keyDown(tab(0), { key: "ArrowLeft" });
    expect(useAppStore.getState().activeTabPath).toBe(paths[0]);
    expect(document.activeElement).toBe(tab(0));
    await settleEditorTimers();
    expect(document.activeElement).toBe(tab(0));
    fireEvent.keyDown(tab(0), { key: "End" });
    expect(tab(2).getAttribute("aria-selected")).toBe("true");
    await settleEditorTimers();
    expect(document.activeElement).toBe(tab(2));
    fireEvent.keyDown(tab(2), { key: "ArrowRight" });
    expect(useAppStore.getState().activeTabPath).toBe(paths[2]);
    expect(document.activeElement).toBe(tab(2));
    await settleEditorTimers();
    expect(document.activeElement).toBe(tab(2));
    fireEvent.keyDown(tab(2), { key: "Home" });
    expect(useAppStore.getState().activeTabPath).toBe(paths[0]);
    await settleEditorTimers();
    expect(document.activeElement).toBe(tab(0));
    expect(editorMocks.focus).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorTabs.map((item) => item.content)).toEqual(paths);
  });

  it("keeps unsaved content when middle-click close is cancelled and closes it only after confirmation", async () => {
    useAppStore.setState({
      editorTabs: [{ id: "dirty-tab", path: "draft.ts", content: "unsaved edit", original: "original", loading: false }],
      activeTabPath: "draft.ts",
    });
    editorMocks.showChoice.mockResolvedValue(null);
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    const tab = screen.getByRole("tab", { name: "draft.ts" });
    expect(tab.getAttribute("aria-description")).toContain("未保存");
    fireEvent(tab, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await waitFor(() => expect(editorMocks.showChoice).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved edit");

    editorMocks.showChoice.mockResolvedValue(false);
    fireEvent(tab, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(0));
  });

  it("shows restored cursor positions for each model and hides them for media", async () => {
    const content = "first line\nsecond line\nthird line";
    useAppStore.setState({
      editorTabs: ["first.ts", "second.ts", "image.png"].map((path) => ({ id: path, path, content, original: content, loading: false })),
      activeTabPath: "first.ts",
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    act(() => editor.focus());
    fireEvent.select(editor, { target: { selectionStart: 13, selectionEnd: 13 } });
    expect(screen.getByText("第 2 行，第 3 列")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "second.ts" }));
    expect(screen.getByText("第 1 行，第 1 列")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "first.ts" }));
    await waitFor(() => expect(screen.getByText("第 2 行，第 3 列")).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: "image.png" }));
    expect(screen.queryByText(/第 \d+ 行，第 \d+ 列/)).toBeNull();
  });

  it("uses the currently selected file when the mounted Monaco action opens side chat", async () => {
    useAppStore.setState({
      editorTabs: ["first.ts", "second.ts"].map((path) => ({ id: path, path, content: "code", original: "code", loading: false })),
      activeTabPath: "first.ts",
    });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    fireEvent.click(screen.getByRole("tab", { name: "second.ts", exact: true }));
    act(() => editorMocks.actions[0].run({
      getSelection: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 14 }),
      getModel: () => ({ uri: { path: "/C:/projects/demo/second.ts" }, getValueInRange: () => "selected code" }),
    }));
    expect(useAppStore.getState().sideChatPendingContext).toMatchObject({ text: "selected code", source: "second.ts" });
  });

  it.each(["csv", "tsv"])("opens Code %s files as native text without a custom table preview command", async extension => {
    const path = `table.${extension}`; const text = "name,value\nfirst,second";
    useAppStore.setState({ appMode: "code", editorTabs: [{ id: path, path, content: text, original: text, loading: false }], activeTabPath: path });
    render(<EditorPanel />);
    expect((await screen.findByTestId("monaco-editor") as HTMLTextAreaElement).value).toBe(text);
    expect(screen.queryByTestId("csv-table-preview")).toBeNull();
    expect(screen.queryByRole("button", { name: /表格预览|Table Preview/ })).toBeNull();
  });

  it.each([
    ["csv", ',   ," name ",\n1,2,3,4,5'],
    ["tsv", '\t   \t name \t\n1\t2\t3\t4\t5'],
  ] as const)("renders Column N for empty headers and preserves whitespace-only headers verbatim in %s DelimitedTablePreview", async (extension, text) => {
    const path = `headers.${extension}`;
    useAppStore.setState({
      appMode: "chat",
      editorTabs: [{ id: path, path, content: text, original: text, loading: false }],
      activeTabPath: path,
    });
    render(<EditorPanel />);
    const toggle = await screen.findByTestId("csv-table-preview-toggle");
    fireEvent.click(toggle);
    const preview = await screen.findByTestId("csv-table-preview");
    const headerCells = Array.from(preview.querySelectorAll("thead th")).map((th) => th.textContent);
    expect(headerCells).toEqual(["#", "Column 1", "   ", " name ", "Column 4", "Column 5"]);
  });

  it("retires an inline edit session when its conversation changes at the same file and workspace", async () => {
    const path = "owner.ts";
    useAppStore.setState({ appMode: "code", conversationId: "inline-A", editorTabs: [{ id: path, path, content: "source", original: "source", loading: false }], activeTabPath: path });
    const { container } = render(<EditorPanel />); const editor = await screen.findByTestId("monaco-editor");
    fireEvent.keyDown(editor, { key: "i", ctrlKey: true });
    expect(container.querySelector(".mc-inline-edit-bar")).toBeTruthy();
    act(() => useAppStore.setState({ conversationId: "inline-B" }));
    expect(container.querySelector(".mc-inline-edit-bar")).toBeNull();
    expect(useAppStore.getState().editorTabs[0].content).toBe("source");
  });

  it("shows the workspace-relative path for a code file without exposing the workspace root", async () => {
    const path = "C:\\projects\\demo\\src\\components\\App.tsx";
    useAppStore.setState({
      editorTabs: [{ id: "path-fixture", path, content: "export const App = () => null;", original: "export const App = () => null;", loading: false }],
      activeTabPath: path,
    });
    render(<EditorPanel chrome="minimal" />);

    await screen.findByTestId("monaco-editor");
    const breadcrumb = screen.getByRole("navigation", { name: "文件路径" });
    expect(breadcrumb.getAttribute("title")).toBe("src/components/App.tsx");
    expect(breadcrumb.textContent).toBe("src/components/App.tsx");
    const separators = breadcrumb.querySelectorAll(".mc-editor-breadcrumb-separator");
    expect(separators).toHaveLength(2);
    for (const separator of separators) {
      expect(separator.textContent).toBe("/");
      expect(separator.getAttribute("aria-hidden")).toBe("true");
    }
    expect(breadcrumb.textContent).not.toContain("projects");
  });

  it("renders the native file chrome and Markdown link colors across file changes", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const style = document.createElement("style");
    style.textContent = ["EditorChrome.css", "EditorActions.css", "LiveMarkdownEditor.css"]
      .map((file) => readFileSync(resolve(process.cwd(), "src/panels", file), "utf8")).join("\n");
    document.head.appendChild(style);
    try {
      useAppStore.setState({
        editorTabs: [
          { id: "chrome-code", path: "src/App.tsx", content: "const app = 1;", original: "const app = 1;", loading: false },
          { id: "chrome-markdown", path: "docs/readme.md", content: "| Link |\n|---|\n| [Jump](#target) |\n\n# Target", original: "| Link |\n|---|\n| [Jump](#target) |\n\n# Target", loading: false },
        ],
        activeTabPath: "src/App.tsx",
      });
      const { container } = render(<EditorPanel />);
      await screen.findByTestId("monaco-editor");
      const codeTab = screen.getByRole("tab", { name: "App.tsx" });
      const markdownTab = screen.getByRole("tab", { name: "readme.md" });
      const codeFrame = codeTab.closest<HTMLElement>(".editor-tab")!;
      const markdownFrame = markdownTab.closest<HTMLElement>(".editor-tab")!;
      expect(getComputedStyle(codeFrame).color).toBe("var(--text-primary)");
      expect(getComputedStyle(markdownFrame).color).toBe("var(--text-tertiary)");
      expect([getComputedStyle(codeFrame).height, getComputedStyle(codeFrame).borderRadius]).toEqual(["32px", "10px"]);
      const close = codeFrame.querySelector<HTMLButtonElement>(".editor-tab-close")!;
      expect([getComputedStyle(close).width, getComputedStyle(close).height, getComputedStyle(close).insetInlineEnd]).toEqual(["20px", "20px", "7px"]);
      const toolbar = container.querySelector<HTMLElement>(".mc-editor-toolbar")!;
      expect([getComputedStyle(toolbar).padding, getComputedStyle(toolbar).gap]).toEqual(["8px", "6px"]);
      const breadcrumb = screen.getByRole("navigation", { name: "文件路径" });
      const capsule = breadcrumb.querySelector<HTMLElement>(".mc-editor-breadcrumb-capsule")!;
      expect([getComputedStyle(capsule).height, getComputedStyle(capsule).padding, getComputedStyle(capsule).borderRadius]).toEqual(["32px", "2px", "9999px"]);
      const prevRootTheme = document.documentElement.getAttribute("data-theme");
      try {
        document.documentElement.removeAttribute("data-theme");
        expect(getComputedStyle(capsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
        // Self-matching controlSurface: ancestor data-theme="dark" must not trigger the dark override directly.
        container.setAttribute("data-theme", "dark");
        expect(getComputedStyle(capsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
        // Nested dark -> light regression: capsule inside light wrapper (and explicit light) keeps viewer surface shadow.
        const nestedLight = document.createElement("div");
        nestedLight.setAttribute("data-theme", "light");
        const nestedCapsule = document.createElement("div");
        nestedCapsule.className = "mc-editor-breadcrumb-capsule";
        nestedLight.appendChild(nestedCapsule);
        container.appendChild(nestedLight);
        try {
          expect(getComputedStyle(nestedCapsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
          nestedCapsule.setAttribute("data-theme", "light");
          expect(getComputedStyle(nestedCapsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
        } finally {
          nestedLight.remove();
        }
        // Self-matching [data-theme="dark"] on the capsule applies the dark ring override.
        capsule.setAttribute("data-theme", "dark");
        expect(getComputedStyle(capsule).boxShadow).toBe("0 0 0 var(--hairline-width) var(--codex-border-default), var(--codex-shadow-xl-spread)");
        capsule.removeAttribute("data-theme");
        container.removeAttribute("data-theme");
      } finally {
        if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
        else document.documentElement.setAttribute("data-theme", prevRootTheme);
      }
      expect(getComputedStyle(breadcrumb.querySelector(".mc-editor-breadcrumb-content")!).paddingInline).toBe("8px 4px");
      expect(getComputedStyle(breadcrumb.querySelector("ol")!).padding).toBe("0px");
      expect(getComputedStyle(breadcrumb.querySelector("ol")!).marginInlineEnd).toBe("4px");
      const separator = breadcrumb.querySelector<HTMLElement>(".mc-editor-breadcrumb-separator")!;
      expect(getComputedStyle(separator).color).toBe("var(--text-tertiary)");
      expect(getComputedStyle(separator).marginInline).toBe("4px");
      const filename = breadcrumb.querySelector<HTMLElement>("li:last-child")!;
      expect(getComputedStyle(filename).fontWeight).toBe("500");
      expect(getComputedStyle(filename).flexShrink).toBe("0");
      // The initial max-width is none; JSDOM can omit unset initial values.
      expect(getComputedStyle(filename).maxWidth || "none").toBe("none");
      fireEvent.click(markdownTab);
      const jump = await screen.findByRole("link", { name: "Jump" });
      expect(breadcrumb.querySelector("li:last-child span:last-child")!.textContent).toBe("readme.md");
      expect(getComputedStyle(breadcrumb.querySelector("li:last-child")!).maxWidth || "none").toBe("none");
      expect(getComputedStyle(codeFrame).color).toBe("var(--text-tertiary)");
      expect(getComputedStyle(markdownFrame).color).toBe("var(--text-primary)");
      expect(jump.classList.contains("live-md-link")).toBe(true);
      expect(getComputedStyle(jump).color).toBe("var(--text-info)");
      expect(getComputedStyle(jump).textDecoration).toBe("underline");
      fireEvent.click(jump);
      expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Target" }));
    } finally { style.remove(); }
  });

  it("keeps hovered editor frames transparent while the 8px background layer draws the surface under application CSS", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const sourceRoot = resolve(process.cwd(), "src");
    const main = readFileSync(resolve(sourceRoot, "main.tsx"), "utf8");
    const imports = Array.from(main.matchAll(/^import\s+["']([^"']+\.css)["'];/gm), (match) => match[1]);
    const styles = [...imports, "./panels/EditorChrome.css", "./panels/EditorActions.css", "./panels/LiveMarkdownEditor.css"];
    const style = document.createElement("style");
    // JSDOM has no pointer hit testing or pseudo-element boxes. Project only
    // these selectors with the same specificity; all declarations and their
    // order come from the actual application and lazy editor styles above.
    style.textContent = styles.map((file) => readFileSync(resolve(sourceRoot, file), "utf8")
      .replace(/:hover\b/g, "[data-css-hover]")
      .replace(/::before\b/g, " > output")).join("\n");
    document.head.appendChild(style);
    const outside = document.createElement("div");
    outside.className = "editor-tab";
    outside.setAttribute("data-css-hover", "");
    document.body.appendChild(outside);
    try {
      useAppStore.setState({
        editorTabs: ["first.ts", "second.ts"].map((path) => ({ id: path, path, content: "const value = 1;", original: "const value = 1;", loading: false })),
        activeTabPath: "first.ts",
      });
      render(<EditorPanel />);
      await screen.findByTestId("monaco-editor");
      const frame = screen.getByRole("tab", { name: "second.ts" }).closest<HTMLElement>(".editor-tab")!;
      const before = document.createElement("output");
      before.setAttribute("aria-hidden", "true");
      frame.prepend(before);
      frame.addEventListener("mouseover", () => frame.setAttribute("data-css-hover", ""));
      frame.addEventListener("mouseout", () => frame.removeAttribute("data-css-hover"));
      expect(getComputedStyle(frame).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(frame).borderRadius).toBe("10px");
      expect(getComputedStyle(before).borderRadius).toBe("8px");
      expect(getComputedStyle(before).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      fireEvent.mouseOver(frame);
      expect(["transparent", "rgba(0, 0, 0, 0)"]).toContain(getComputedStyle(frame).background);
      expect(getComputedStyle(frame).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(before).background).toBe("var(--codex-background-secondary-ghost-hover)");
      expect(getComputedStyle(before).inset).toBe("0px");
      // The shared reset hover remains effective outside this editor scope.
      expect(getComputedStyle(outside).background).toBe("var(--surface-hover)");
      fireEvent.mouseOut(frame);
      expect(getComputedStyle(frame).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(before).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    } finally { outside.remove(); style.remove(); }
  });

  it("lets a text file use C++ syntax without changing its content or another file's language", async () => {
    const content = "// 中文注释\nint answer = 42;";
    useAppStore.setState({
      editorTabs: ["example.txt", "other.js"].map((path) => ({ id: path, path, content, original: content, loading: false })),
      activeTabPath: "example.txt",
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor");
    expect(editor.getAttribute("data-language")).toBe("plaintext");
    fireEvent.click(screen.getByRole("button", { name: "文件语言，当前：自动 · 纯文本" }));
    fireEvent.click(screen.getByRole("option", { name: "C++", exact: true }));
    expect(editor.getAttribute("data-language")).toBe("cpp");
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ language: "cpp", content, original: content });
    fireEvent.click(screen.getByRole("tab", { name: "other.js", exact: true }));
    expect(editor.getAttribute("data-language")).toBe("javascript");
    fireEvent.click(screen.getByRole("tab", { name: "example.txt", exact: true }));
    expect(editor.getAttribute("data-language")).toBe("cpp");
    fireEvent.click(screen.getByRole("button", { name: "文件语言，当前：C++" }));
    fireEvent.click(screen.getByRole("option", { name: "自动 · 纯文本" }));
    expect(editor.getAttribute("data-language")).toBe("plaintext");
    expect(editorMocks.editOperations).toEqual([]);
  });

  it("detects Rust files and switches another language without changing the draft", async () => {
    const content = 'fn main() { println!("hello"); }';
    useAppStore.setState({
      editorTabs: [{ id: "rust-file", path: "src/main.rs", content, original: "", loading: false }],
      activeTabPath: "src/main.rs",
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor");
    expect(editor.getAttribute("data-language")).toBe("rust");
    fireEvent.click(screen.getByRole("button", { name: "文件语言，当前：自动 · Rust" }));
    fireEvent.click(screen.getByRole("option", { name: "Go", exact: true }));
    expect(editor.getAttribute("data-language")).toBe("go");
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ language: "go", content, original: "" });
    fireEvent.click(screen.getByRole("button", { name: "文件语言，当前：Go" }));
    fireEvent.click(screen.getByRole("option", { name: "自动 · Rust" }));
    expect(editor.getAttribute("data-language")).toBe("rust");
    expect(editorMocks.editOperations).toEqual([]);
  });

  it("offers selection chat only for nonempty code and reads the current selection when clicked", async () => {
    const code = "  const answer = 42;  ";
    useAppStore.setState({
      editorTabs: [{ id: "selection-fixture", path: "src/answer.ts", content: code, original: code, loading: false }],
      activeTabPath: "src/answer.ts",
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(screen.queryByRole("button", { name: "提问 · Ctrl+Shift+K" })).toBeNull();

    act(() => editor.focus());
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: 2 } });
    expect(screen.queryByRole("button", { name: "提问 · Ctrl+Shift+K" })).toBeNull();
    fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
    const ask = screen.getByRole("button", { name: "提问 · Ctrl+Shift+K" });
    editor.setSelectionRange(0, code.length);
    fireEvent.click(ask);

    expect(useAppStore.getState().sideChatPendingContext).toEqual({ text: code, source: "src/answer.ts", workspaceRoot: "C:\\projects\\demo",
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: code.length + 1 } });
    expect(useAppStore.getState().rightStackTab).toBe("sidechat");
    expect(useAppStore.getState().editorTabs[0].content).toBe(code);
    expect(useAppStore.getState().sideChats).toEqual({});
  });

  it("includes the complete last line when returning to a manually typed line-range reference", async () => {
    const code = "first\nsecond\nthird\nfourth";
    useAppStore.setState({ editorTabs: [{ id: "range-reference", path: "src/range.ts", content: code, original: code, loading: false }], activeTabPath: "src/range.ts" });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    act(() => useAppStore.getState().openEditorFile("src/range.ts", "range.ts", { exact: true, line: 2, endLine: 4 }));
    await waitFor(() => expect([editor.selectionStart, editor.selectionEnd]).toEqual([code.indexOf("second"), code.length]));
    expect(code.slice(editor.selectionStart, editor.selectionEnd)).toBe("second\nthird\nfourth");
    expect(document.activeElement).toBe(editor);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: code, original: code });
  });

  it.each(["src/answer.ts", "docs/readme.md"])("routes the selection ask shortcut to a draft question without editing or sending: %s", async (path) => {
    const source = "first\nselected content\nlast";
    const isMarkdown = path.endsWith(".md");
    useAppStore.setState({
      editorTabs: [{ id: "question-shortcut", path, content: source, original: source, loading: false }],
      activeTabPath: path,
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    act(() => editor.focus());
    fireEvent.select(editor, { target: { selectionStart: 6, selectionEnd: 22 } });
    fireEvent.keyDown(editor, isMarkdown ? { key: "k", ctrlKey: true } : { key: "K", ctrlKey: true, shiftKey: true });

    expect(useAppStore.getState().sideChatPendingContext).toEqual({
      text: "selected content", source: path, workspaceRoot: "C:\\projects\\demo",
      range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 17 },
    });
    expect(useAppStore.getState().rightStackTab).toBe("sidechat");
    expect(useAppStore.getState().sideChats).toEqual({});
    expect(useAppStore.getState().editorTabs[0].content).toBe(source);
    expect(editorMocks.editOperations).toEqual([]);
    expect(screen.queryByRole("dialog", { name: "修改选中代码" })).toBeNull();
  });

  it("follows selection changes across models without reusing the previous file's selection", async () => {
    useAppStore.setState({
      editorTabs: ["first.ts", "second.ts"].map((path) => ({ id: path, path, content: `const ${path.split(".")[0]} = 1;`, original: `const ${path.split(".")[0]} = 1;`, loading: false })),
      activeTabPath: "first.ts",
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    act(() => editor.focus());
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: editor.value.length } });
    expect(screen.getByRole("button", { name: "提问 · Ctrl+Shift+K" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "second.ts", exact: true }));
    expect(screen.queryByRole("button", { name: "提问 · Ctrl+Shift+K" })).toBeNull();
    act(() => editor.focus());
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: editor.value.length } });
    fireEvent.click(screen.getByRole("button", { name: "提问 · Ctrl+Shift+K" }));
    expect(useAppStore.getState().sideChatPendingContext).toEqual({ text: "const second = 1;", source: "second.ts", workspaceRoot: "C:\\projects\\demo",
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 18 } });

    fireEvent.click(screen.getByRole("tab", { name: "first.ts", exact: true }));
    expect(screen.getByRole("button", { name: "提问 · Ctrl+Shift+K" })).toBeTruthy();
    act(() => editor.focus());
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: 0 } });
    expect(screen.queryByRole("button", { name: "提问 · Ctrl+Shift+K" })).toBeNull();
  });

  it("keeps generated tool results read-only while allowing search and selection questions", async () => {
    const tab = { id: "readonly-selection-fixture", path: ".minicode/tool-result.txt", content: "generated output", original: "generated output", loading: false, readOnly: true };
    useAppStore.setState({ editorTabs: [tab], activeTabPath: tab.path });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;

    act(() => editor.focus());
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: editor.value.length } });
    expect(editor.readOnly).toBe(true);
    expect(screen.getByRole("button", { name: "提问 · Ctrl+Shift+K" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "文件路径" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "查找" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "提问 · Ctrl+Shift+K" }));
    expect(useAppStore.getState().sideChatPendingContext).toEqual({ text: "generated output", source: tab.path, workspaceRoot: "C:\\projects\\demo",
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 17 } });
    expect(useAppStore.getState().editorTabs[0].readOnly).toBe(true);
  });

  it("saves live Markdown source and reuses its selection in side chat", async () => {
    const source = "# Title\n\nOriginal paragraph";
    const updated = "# Updated\n\nChanged **paragraph**";
    const tab = { id: "live-md-save", path: "docs/readme.md", content: source, original: source, loading: false, contentHash: "before" };
    useAppStore.setState({ editorTabs: [tab], activeTabPath: tab.path });
    vi.mocked(compareWriteWorkspaceFile).mockResolvedValue({ ok: true, file: { content: updated, content_hash: "after" } });
    render(<EditorPanel />);
    const input = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: updated } });
    act(() => window.dispatchEvent(new Event("editor:save")));
    await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledWith(tab.path, "before", updated, "C:\\projects\\demo", undefined));
    await waitFor(() => expect(useAppStore.getState().editorTabs[0].original).toBe(updated));
    act(() => input.focus());
    fireEvent.select(input, { target: { selectionStart: updated.indexOf("Changed"), selectionEnd: updated.length } });
    fireEvent.click(screen.getByRole("button", { name: "提问 · Ctrl+K" }));
    expect(useAppStore.getState().sideChatPendingContext).toEqual({ text: "Changed **paragraph**", source: tab.path, workspaceRoot: "C:\\projects\\demo",
      range: { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 22 } });
    expect(screen.queryByRole("tablist", { name: "Markdown 视图模式" })).toBeNull();
  });

  it("uses distinct Monaco models for the same relative path in different workspaces", async () => {
    const tab = { id: "editor-fixture-26", path: "same.ts", content: "code", original: "code", loading: false };
    useAppStore.setState({ editorTabs: [tab], activeTabPath: tab.path });
    render(<EditorPanel />);
    const first = await screen.findByTestId("monaco-editor");
    const firstPath = first.getAttribute("data-model-path");
    act(() => {
      useAppStore.getState().setWorkingDirectory("C:/other");
      useAppStore.setState({ editorTabs: [{ ...tab, id: "other-workspace-buffer", content: "other code" }], activeTabPath: tab.path });
    });
    const second = await screen.findByTestId("monaco-editor");
    expect(second).not.toBe(first);
    expect(second.getAttribute("data-model-path")).not.toBe(firstPath);
  });

  it.each(["workspace", "content"] as const)("does not discard a buffer changed during the close confirmation: %s", async (change) => {
    let resolveConfirm!: (value: boolean | null) => void;
    editorMocks.showChoice.mockImplementationOnce(() => new Promise((resolve) => { resolveConfirm = resolve; }));
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-27", path: "same.ts", content: "draft", original: "disk", loading: false }],
      activeTabPath: "same.ts",
    });
    render(<EditorPanel />);
    fireEvent.click(screen.getByRole("button", { name: "关闭 same.ts" }));
    await waitFor(() => expect(editorMocks.showChoice).toHaveBeenCalled());
    act(() => {
      if (change === "workspace") {
        useAppStore.getState().setWorkingDirectory("C:/other");
        useAppStore.setState({ editorTabs: [{ id: "editor-fixture-28", path: "same.ts", content: "new draft", original: "disk", loading: false }], activeTabPath: "same.ts" });
      } else useAppStore.getState().updateTabContent("same.ts", "new draft");
    });
    await act(async () => resolveConfirm(false));
    expect(useAppStore.getState().editorTabs).toHaveLength(1);
    expect(useAppStore.getState().editorTabs[0].content).toBe("new draft");
  });

  it("does not report a dirty renamed buffer as changed when disk still matches its baseline", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "renamed.txt", content: "disk", content_hash: "old hash" });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-29", path: "renamed.txt", content: "draft", original: "disk", contentHash: "old hash", loading: false, externalChanged: true }],
      activeTabPath: "renamed.txt",
      fileChanges: [{ path: "renamed.txt", event: "create", sequence: 1, timestamp: 1, workspaceRoot: useAppStore.getState().workingDirectory }],
    });
    render(<EditorPanel />);
    await waitFor(() => expect(useAppStore.getState().editorTabs[0].externalChanged).toBe(false));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "draft", original: "disk", contentHash: "old hash" });
    expect(screen.queryByRole("button", { name: "重新加载" })).toBeNull();
  });

  it("keeps edits made during the initial read and uses the disk result as the guarded save baseline", async () => {
    let resolveRead!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
    const pendingRead = new Promise<Awaited<ReturnType<typeof readWorkspaceFile>>>((resolve) => { resolveRead = resolve; });
    vi.mocked(readWorkspaceFile).mockReturnValue(pendingRead);
    useAppStore.setState({
      editorTabs: [{ id: "pending-initial-read", path: "file.txt", content: "", original: "", loading: true }],
      activeTabPath: "file.txt",
    });
    render(<EditorPanel />);
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));
    act(() => useAppStore.getState().updateTabContent("file.txt", "authored while reading"));
    await act(async () => resolveRead({
      path: "file.txt", content: "disk text", content_hash: "disk-hash", encoding: "utf16le", byte_hash: "disk-bytes",
    }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({
      loading: false, content: "authored while reading", original: "disk text", contentHash: "disk-hash",
      encoding: "utf16le", byteHash: "disk-bytes", externalChanged: false,
    });
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
  });

  it("keeps newly typed edits and reports a real disk change while a watcher read is pending", async () => {
    let resolveRead!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
    vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-30", path: "file.txt", content: "disk", original: "disk", contentHash: "old hash", loading: false }],
      activeTabPath: "file.txt",
    });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor");
    act(() => useAppStore.getState().addFileChange({ path: "file.txt", event: "modify", timestamp: 1 }));
    fireEvent.change(editor, { target: { value: "typed while reading" } });
    await act(async () => resolveRead({ path: "file.txt", content: "external change", content_hash: "external hash" }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "typed while reading", original: "disk", contentHash: "old hash", externalChanged: true });
  });

  it("settles the save before reconciling a file watcher event that arrived during the request", async () => {
    let resolveSave!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "file.txt", content: "external after save", content_hash: "external hash" });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-31", path: "file.txt", content: "first edit", original: "disk", contentHash: "old hash", loading: false }],
      activeTabPath: "file.txt",
    });
    render(<EditorPanel />);
    act(() => { window.dispatchEvent(new Event("editor:save")); });
    act(() => {
      useAppStore.getState().updateTabContent("file.txt", "second edit");
      useAppStore.getState().addFileChange({ path: "file.txt", event: "modify", timestamp: 1 });
    });
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    await act(async () => resolveSave({ ok: true, file: { path: "file.txt", content: "first edit", content_hash: "saved hash" } }));
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "second edit", original: "first edit", contentHash: "saved hash", externalChanged: true });
  });

  it.each([false, true])("refreshes disk state after returning to a workspace with a dirty buffer=%s", async (dirty) => {
    vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "file.txt", content: "changed while away", content_hash: "new hash" });
    useAppStore.setState({
      editorTabs: [{ id: "editor-fixture-32", path: "file.txt", content: dirty ? "draft" : "disk", original: "disk", contentHash: "old hash", loading: false }],
      activeTabPath: "file.txt",
    });
    render(<EditorPanel />);
    act(() => useAppStore.getState().setWorkingDirectory("C:/other"));
    act(() => useAppStore.getState().setWorkingDirectory("C:/projects/demo"));
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalled());
    expect(useAppStore.getState().editorTabs[0]).toMatchObject(dirty
      ? { content: "draft", original: "disk", contentHash: "old hash", externalChanged: true }
      : { content: "changed while away", original: "changed while away", contentHash: "new hash", externalChanged: false });
  });

  it("settles a pending save on the same buffer after a rename and preserves newer edits", async () => {
    let resolveSave!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    vi.mocked(compareWriteWorkspaceFile)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }))
      .mockResolvedValueOnce({ ok: true, file: { path: "renamed.txt", content: "second edit", content_hash: "second hash" } });
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "renamed.txt", content: "first edit", content_hash: "saved hash" });
    useAppStore.setState({
      editorTabs: [{ id: "buffer-being-renamed", path: "before.txt", content: "first edit", original: "disk", contentHash: "old hash", loading: false }],
      activeTabPath: "before.txt",
    });
    render(<EditorPanel />);
    const modelPath = (await screen.findByTestId("monaco-editor")).getAttribute("data-model-path");
    act(() => { window.dispatchEvent(new Event("editor:save")); });
    act(() => {
      useAppStore.getState().updateTabContent("before.txt", "second edit");
      useAppStore.getState().renameEditorPath("before.txt", "renamed.txt", "C:/projects/demo");
      useAppStore.getState().addFileChange({ path: "renamed.txt", event: "create", timestamp: 1 });
    });
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    await act(async () => resolveSave({ ok: true, file: { path: "before.txt", content: "first edit", content_hash: "saved hash" } }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: "buffer-being-renamed", path: "renamed.txt", content: "second edit", original: "first edit", contentHash: "saved hash", externalChanged: false });
    const renamedModelPath = screen.getByTestId("monaco-editor").getAttribute("data-model-path")!;
    expect(renamedModelPath).not.toBe(modelPath);
    expect(decodeURIComponent(new URL(renamedModelPath).pathname)).toBe("/C:/projects/demo/renamed.txt");
    await act(async () => { window.dispatchEvent(new Event("editor:save")); });
    expect(compareWriteWorkspaceFile).toHaveBeenLastCalledWith("renamed.txt", "saved hash", "second edit", "C:\\projects\\demo", undefined);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "second edit", original: "second edit", contentHash: "second hash" });
  });

  it("adopts multi-file model edits without loading or writing files until Save All", async () => {
    useAppStore.setState({
      editorTabs: [{ id: "model-source", path: "src/active.ts", content: "old active", original: "old active", contentHash: "active-hash", loading: false }],
      activeTabPath: "src/active.ts",
    });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    act(() => useAppStore.getState().adoptEditorModelChanges([
      { path: "src/active.ts", content: "new active", original: "old active", contentHash: "active-hash" },
      { path: "src/closed.ts", content: "new closed", original: "old closed", contentHash: "closed-hash" },
    ], "C:/projects/demo"));
    expect(useAppStore.getState().activeTabPath).toBe("src/active.ts");
    expect(useAppStore.getState().editorTabs[1]).toMatchObject({ path: "src/closed.ts", content: "new closed", original: "old closed", loading: false });
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    const saveAll = screen.getByRole("menuitem", { name: /保存全部（2）/ });
    vi.mocked(compareWriteWorkspaceFile).mockImplementation(async (path, _hash, content) => ({ ok: true, file: { path, content, content_hash: `${path}-saved` } }));
    fireEvent.click(saveAll);
    await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useAppStore.getState().editorTabs.every((tab) => tab.content === tab.original)).toBe(true));
    expect(useAppStore.getState().activeTabPath).toBe("src/active.ts");
  });

  it("saves unaffected files while retaining conflicting and failed drafts with their full paths", async () => {
    useAppStore.setState({
      editorTabs: ["src/ok.ts", "docs/shared.ts", "src/shared.ts", "readonly.txt"].map((path, index) => ({ id: path, path, content: `draft-${index}`, original: `disk-${index}`, contentHash: `hash-${index}`, loading: false, readOnly: index === 3 })),
      activeTabPath: "src/ok.ts",
    });
    vi.mocked(compareWriteWorkspaceFile).mockImplementation(async (path, _hash, content) => {
      if (path === "docs/shared.ts") return { ok: false, conflict: true, message: "Changed on disk" };
      if (path === "src/shared.ts") return { ok: false, conflict: false, message: "Write unavailable" };
      return { ok: true, file: { path, content, content_hash: "saved-hash" } };
    });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    act(() => window.dispatchEvent(new Event("editor:save-all")));
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("已保存 1 个文件；磁盘冲突：docs/shared.ts；保存失败：src/shared.ts", "error", 6000));
    expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(3);
    expect(compareWriteWorkspaceFile).toHaveBeenCalledWith("docs/shared.ts", "hash-1", "draft-1", "C:\\projects\\demo", undefined);
    const tabs = useAppStore.getState().editorTabs;
    expect(tabs[0]).toMatchObject({ content: "draft-0", original: "draft-0", contentHash: "saved-hash" });
    expect(tabs[1]).toMatchObject({ content: "draft-1", original: "disk-1", contentHash: "hash-1", externalChanged: true });
    expect(tabs[2]).toMatchObject({ content: "draft-2", original: "disk-2", contentHash: "hash-2" });
    expect(tabs[3]).toMatchObject({ content: "draft-3", original: "disk-3", readOnly: true });
  });

  it("keeps Save All attached to stable buffers during a pending directory rename and newer edits", async () => {
    let resolveFirst!: (result: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    useAppStore.setState({
      editorTabs: ["a", "b"].map((name) => ({ id: name, path: `src/${name}.ts`, content: `${name}-draft`, original: `${name}-disk`, contentHash: `${name}-hash`, loading: false })),
      activeTabPath: "src/a.ts",
    });
    vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(async (path, _hash, content) => ({ ok: true, file: { path, content, content_hash: "b-saved" } }));
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    act(() => window.dispatchEvent(new Event("editor:save-all")));
    expect(compareWriteWorkspaceFile).toHaveBeenCalledWith("src/a.ts", "a-hash", "a-draft", "C:\\projects\\demo", undefined);
    act(() => {
      useAppStore.getState().updateTabContent("src/a.ts", "a-newer");
      useAppStore.getState().renameEditorPath("src", "lib", "C:/projects/demo");
    });
    await act(async () => resolveFirst({ ok: true, file: { path: "src/a.ts", content: "a-draft", content_hash: "a-saved" } }));
    await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenLastCalledWith("lib/b.ts", "b-hash", "b-draft", "C:\\projects\\demo", undefined));
    await waitFor(() => expect(useAppStore.getState().editorTabs[1].original).toBe("b-draft"));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: "a", path: "lib/a.ts", content: "a-newer", original: "a-draft", contentHash: "a-saved" });
    expect(useAppStore.getState().activeTabPath).toBe("lib/a.ts");
  });

  it("finishes Save All in its original workspace after switching away", async () => {
    let resolveFirst!: (result: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    useAppStore.setState({
      editorTabs: ["a", "b"].map((name) => ({ id: name, path: `src/${name}.ts`, content: `${name}-draft`, original: `${name}-disk`, contentHash: `${name}-hash`, loading: false })),
      activeTabPath: "src/a.ts",
    });
    vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(async (path, _hash, content) => ({ ok: true, file: { path, content, content_hash: "b-saved" } }));
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    act(() => window.dispatchEvent(new Event("editor:save-all")));
    act(() => useAppStore.getState().setWorkingDirectory("C:/other"));
    await act(async () => resolveFirst({ ok: true, file: { path: "src/a.ts", content: "a-draft", content_hash: "a-saved" } }));
    await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenLastCalledWith("src/b.ts", "b-hash", "b-draft", "C:\\projects\\demo", undefined));
    await waitFor(() => expect(editorStateForWorkspace("C:/projects/demo").editorTabs[1].original).toBe("b-draft"));
    expect(useAppStore.getState().workingDirectory).toBe("C:/other");
    expect(useAppStore.getState().editorTabs).toEqual([]);
    expect(editorStateForWorkspace("C:/projects/demo").editorTabs[0]).toMatchObject({ id: "a", original: "a-draft", contentHash: "a-saved" });
  });

  it("waits for an existing single-file save before saving that buffer's newer draft", async () => {
    let resolveFirst!: (result: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    useAppStore.setState({
      editorTabs: [{ id: "pending-single", path: "src/a.ts", content: "first draft", original: "disk", contentHash: "old-hash", loading: false }],
      activeTabPath: "src/a.ts",
    });
    vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(async (path, _hash, content) => ({ ok: true, file: { path, content, content_hash: "latest-hash" } }));
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    act(() => window.dispatchEvent(new Event("editor:save")));
    act(() => useAppStore.getState().updateTabContent("src/a.ts", "newer draft"));
    act(() => window.dispatchEvent(new Event("editor:save-all")));
    expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1);
    await act(async () => resolveFirst({ ok: true, file: { path: "src/a.ts", content: "first draft", content_hash: "first-hash" } }));
    await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenLastCalledWith("src/a.ts", "first-hash", "newer draft", "C:\\projects\\demo", undefined));
    await waitFor(() => expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: "pending-single", content: "newer draft", original: "newer draft", contentHash: "latest-hash" }));
    expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(2);
  });

  it("does not apply an old save to a closed and reopened buffer at the same path", async () => {
    let resolveSave!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
    vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    act(() => {
      useAppStore.getState().openEditorTab("file.txt");
      useAppStore.getState().markTabLoaded("file.txt", "disk", null, "old hash");
      useAppStore.getState().updateTabContent("file.txt", "first edit");
    });
    render(<EditorPanel />);
    act(() => { window.dispatchEvent(new Event("editor:save")); });
    act(() => {
      useAppStore.getState().closeEditorTab("file.txt");
      useAppStore.getState().openEditorTab("file.txt");
      useAppStore.getState().markTabLoaded("file.txt", "disk", null, "old hash");
      useAppStore.getState().updateTabContent("file.txt", "reopened draft");
    });
    await act(async () => resolveSave({ ok: true, file: { path: "file.txt", content: "first edit", content_hash: "saved hash" } }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "reopened draft", original: "disk", contentHash: "old hash" });
  });

  it.each([false, true])("keeps the last requested file selected when an earlier basename search resolves late (desktop=%s)", async (desktopMode) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(isDesktop).mockReturnValue(desktopMode);
    const search = desktopMode ? vi.mocked(fsSearchFiles) : vi.mocked(searchWorkspaceFiles);
    search.mockImplementationOnce(async () => {
      await gate;
      return [{ name: "slow.txt", path: "slow.txt", score: 1, kind: "file" }];
    });
    vi.mocked(readWorkspaceFile).mockImplementation(async (path) => ({ path, content: path, content_hash: path }));
    vi.mocked(fsReadFileInfo).mockImplementation(async (path) => ({ content: path, contentHash: path }));
    render(<EditorPanel />);
    act(() => useAppStore.getState().openEditorFile("slow.txt"));
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    act(() => useAppStore.getState().openEditorFile("src/fast.txt"));
    await waitFor(() => expect(useAppStore.getState().activeTabPath).toBe("src/fast.txt"));
    await act(async () => release());
    await waitFor(() => expect(useAppStore.getState().editorTabs.find((tab) => tab.path === "slow.txt")?.loading).toBe(false));
    expect(useAppStore.getState().activeTabPath).toBe("src/fast.txt");
    expect(useAppStore.getState().activeEditorPath).toBe("src/fast.txt");
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);
  });

  it.each(["select", "close all", "workspace round trip"])("does not activate a pending open after %s", async (action) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(searchWorkspaceFiles).mockImplementationOnce(async () => {
      await gate;
      return [{ name: "slow.txt", path: "slow.txt", score: 1 }];
    });
    vi.mocked(readWorkspaceFile).mockImplementation(async (path) => ({ path, content: "disk", content_hash: "hash" }));
    const tab = { id: "selected-buffer", path: "selected.txt", content: "disk", original: "disk", contentHash: "hash", loading: false };
    useAppStore.setState({ editorTabs: [tab], activeTabPath: tab.path, activeEditorPath: tab.path });
    render(<EditorPanel />);
    act(() => useAppStore.getState().openEditorFile("slow.txt"));
    await waitFor(() => expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1));
    act(() => {
      const state = useAppStore.getState();
      if (action === "select") state.setActiveTab("selected.txt");
      if (action === "close all") state.closeAllEditorTabs();
      if (action === "workspace round trip") {
        state.setWorkingDirectory("C:/other");
        state.setWorkingDirectory("C:/projects/demo");
      }
    });
    await act(async () => release());
    expect(useAppStore.getState().activeTabPath).toBe(action === "close all" ? null : "selected.txt");
    if (action !== "select") expect(useAppStore.getState().editorTabs.some((tab) => tab.path === "slow.txt")).toBe(false);
  });

  it("opens the new path when a rename changes an unresolved request", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(searchWorkspaceFiles).mockImplementationOnce(async () => {
      await gate;
      return [{ name: "before.txt", path: "before.txt", score: 1 }];
    });
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "src/after.txt", content: "renamed", content_hash: "hash" });
    render(<EditorPanel />);
    act(() => useAppStore.getState().openEditorFile("before.txt"));
    await waitFor(() => expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1));
    act(() => useAppStore.getState().renameEditorPath("before.txt", "src/after.txt", "C:/projects/demo"));
    await waitFor(() => expect(useAppStore.getState().activeTabPath).toBe("src/after.txt"));
    await act(async () => release());
    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["src/after.txt"]);
    expect(readWorkspaceFile).not.toHaveBeenCalledWith("before.txt", expect.anything());
  });

  it("does not apply an old watcher read to a closed and reopened buffer with the same baseline", async () => {
    let release!: (snapshot: { path: string; content: string; content_hash: string }) => void;
    vi.mocked(readWorkspaceFile)
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValueOnce({ path: "file.txt", content: "disk", content_hash: "hash" });
    const tab = { id: "old-buffer", path: "file.txt", content: "disk", original: "disk", contentHash: "hash", loading: false };
    useAppStore.setState({ editorTabs: [tab], activeTabPath: tab.path, activeEditorPath: tab.path });
    render(<EditorPanel />);
    act(() => useAppStore.getState().addFileChange({ path: "file.txt", event: "change", timestamp: 1 }));
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.getState().closeEditorTab("file.txt");
      useAppStore.getState().openEditorTab("file.txt");
    });
    await waitFor(() => expect(useAppStore.getState().editorTabs[0].loading).toBe(false));
    await act(async () => release({ path: "file.txt", content: "stale watcher snapshot", content_hash: "stale" }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "disk", original: "disk", contentHash: "hash" });
  });

  it("decodes Markdown resource URLs exactly once and keeps fragments outside the disk path", () => {
    const content = [
      "![Space](./assets/space%20logo.svg)",
      "![Percent](./assets/literal%2520.svg)",
      "![File URI](file:///C:/projects/demo/docs/assets/logo.svg#icon)",
      "[Download](./assets/logo.svg#icon)",
      "[Remote](https://example.com/a//b?x=1#part)",
      "[Malformed file URI](file://%notvalid/logo.svg)",
    ].join("\n\n");
    useAppStore.setState({ editorTabs: [{ id: "markdown-resources", path: "docs/readme.md", content, original: content, loading: false }], activeTabPath: "docs/readme.md" });
    render(<EditorPanel />);
    for (const [name, path] of [["Space", "docs/assets/space logo.svg"], ["Percent", "docs/assets/literal%20.svg"], ["File URI", "docs/assets/logo.svg"]]) {
      const url = new URL(screen.getByRole("img", { name }).getAttribute("src")!);
      expect(url.searchParams.get("path")).toBe(path);
      expect(url.searchParams.get("workspace_root")).toBe("C:\\projects\\demo");
    }
    const download = new URL(screen.getByRole("link", { name: "Download" }).getAttribute("href")!);
    expect(download.searchParams.get("path")).toBe("docs/assets/logo.svg");
    expect(download.hash).toBe("#icon");
    expect(screen.getByRole("link", { name: "Remote" }).getAttribute("href")).toBe("https://example.com/a//b?x=1#part");
    expect(screen.getByText("Malformed file URI").getAttribute("href") ?? "").toBe("");
  });

  it.each(["C:/projects/demo", "/projects/demo", "//server/share/demo"])("resolves an absolute Markdown owner under %s", (root) => {
    const content = "![Logo](../assets/logo.svg)";
    useAppStore.setState({ workingDirectory: root, editorTabs: [{ id: "absolute-owner", path: `${root}/docs/readme.md`, content, original: content, loading: false }], activeTabPath: `${root}/docs/readme.md` });
    render(<EditorPanel />);
    const url = new URL(screen.getByRole("img", { name: "Logo" }).getAttribute("src")!);
    expect(url.searchParams.get("path")).toBe("assets/logo.svg");
    expect(url.searchParams.get("workspace_root")).toBe(root);
  });

  it.each(["image", "pdf", "markdown"])("refreshes %s resources only when their file changes", async (kind) => {
    const asset = kind === "pdf" ? "assets/report.pdf" : "assets/literal%20.svg";
    const path = kind === "markdown" ? "readme.md" : asset;
    const content = kind === "markdown" ? "![Logo](./assets/literal%2520.svg)" : "";
    useAppStore.setState({ editorTabs: [{ id: "media-buffer", path, content, original: content, loading: false }], activeTabPath: path });
    render(<EditorPanel />);
    if (kind === "markdown") await screen.findByTestId("live-markdown-editor");
    if (kind === "pdf") await screen.findByTestId("pdf-preview");
    const resourceUrl = () => kind === "pdf"
      ? screen.getByTestId("pdf-preview").getAttribute("data-url")!
      : screen.getByRole("img").getAttribute("src")!;
    const before = resourceUrl();
    expect(new URL(before).searchParams.get("path")).toBe(asset);
    act(() => useAppStore.getState().addFileChange({ path: "unrelated.txt", event: "change", timestamp: 1 }));
    expect(resourceUrl()).toBe(before);
    act(() => useAppStore.getState().addFileChange({ path: `C:/projects/demo/${asset}`, event: "change", timestamp: 2 }));
    const after = resourceUrl();
    expect(after).not.toBe(before);
    expect(new URL(after).searchParams.get("path")).toBe(asset);
    expect(readWorkspaceFile).not.toHaveBeenCalled();
  });

  it.each(["image", "pdf"])("retries a workspace %s without rereading text or changing the resource owner", async (kind) => {
    const path = `assets/report.${kind === "pdf" ? "pdf" : "png"}`;
    useAppStore.setState({ editorTabs: [{ id: "retry-media", path, content: "", original: "", loading: false }], activeTabPath: path });
    render(<EditorPanel />);
    if (kind === "pdf") await screen.findByTestId("pdf-preview");
    const before = kind === "pdf" ? screen.getByTestId("pdf-preview").getAttribute("data-url")! : screen.getByRole("img").getAttribute("src")!;
    if (kind === "image") fireEvent.error(screen.getByRole("img"));
    fireEvent.click(screen.getByRole("button", { name: `重试${kind === "pdf" ? " PDF " : "图片"}预览` }));
    const after = new URL(kind === "pdf" ? screen.getByTestId("pdf-preview").getAttribute("data-url")! : screen.getByRole("img").getAttribute("src")!);
    expect(after.toString()).not.toBe(before);
    expect(after.searchParams.get("path")).toBe(path);
    expect(after.searchParams.get("workspace_root")).toBe("C:\\projects\\demo");
    expect(after.searchParams.get("preview_retry")).toBe("1");
    expect(readWorkspaceFile).not.toHaveBeenCalled();
  });

  it("ignores another workspace's retained deletion when the editor remounts", async () => {
    useAppStore.getState().addFileChange({ path: "same.ts", event: "delete", timestamp: 1 });
    useAppStore.getState().setWorkingDirectory("C:/other");
    useAppStore.setState({
      editorTabs: [{ id: "other-workspace-buffer", path: "same.ts", content: "disk", original: "disk", loading: false, externalChanged: false }],
      activeTabPath: "same.ts",
    });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    expect(useAppStore.getState().editorTabs[0].externalChanged).toBe(false);
    expect(readWorkspaceFile).not.toHaveBeenCalled();
  });

  it("uses only the media file owner's change sequence when the editor remounts", () => {
    useAppStore.getState().addFileChange({ path: "image.svg", event: "modify", timestamp: 1 });
    useAppStore.getState().setWorkingDirectory("C:/other");
    useAppStore.setState({
      editorTabs: [{ id: "other-workspace-image", path: "image.svg", content: "", original: "", loading: false }],
      activeTabPath: "image.svg",
    });
    render(<EditorPanel />);
    expect(new URL(screen.getByRole("img").getAttribute("src")!).searchParams.get("version")).toBe("0");
    act(() => useAppStore.getState().addFileChange({ path: "image.svg", event: "modify", timestamp: 2 }));
    expect(new URL(screen.getByRole("img").getAttribute("src")!).searchParams.get("version")).toBe("2");
  });

  it("saves and reloads through the renamed workspaceOwner path_uri even when the old path is recreated externally", async () => {
    const owner = {
      session_id: "sess-rename",
      conversation_id: "conv-rename",
      environment_id: "local",
      path_uri: "file:///C:/projects/demo/created.ts",
    };
    vi.mocked(compareWriteWorkspaceFile).mockResolvedValue({
      ok: true,
      file: { path: "second-renamed.ts", content: "R26_NEW_DIRTY_", content_hash: "saved-hash", ...owner, path_uri: "file:///C:/projects/demo/second-renamed.ts" },
    });
    vi.mocked(readWorkspaceFile).mockResolvedValue({
      path: "second-renamed.ts",
      content: "external disk update",
      content_hash: "disk-hash-2",
      ...owner,
      path_uri: "file:///C:/projects/demo/second-renamed.ts",
    });

    useAppStore.setState({
      editorTabs: [{
        id: "created-buffer",
        path: "created.ts",
        content: "R26_CLEAN_BASELINE",
        original: "R26_CLEAN_BASELINE",
        contentHash: "baseline-hash",
        loading: false,
        workspaceOwner: owner,
      }],
      activeTabPath: "created.ts",
    });

    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");

    act(() => {
      useAppStore.getState().updateTabContent("created.ts", "R26_NEW_DIRTY_");
      useAppStore.getState().renameEditorPath("created.ts", "second-renamed.ts", "C:/projects/demo");
    });

    await act(async () => {
      window.dispatchEvent(new Event("editor:save"));
    });

    expect(compareWriteWorkspaceFile).toHaveBeenCalledWith(
      "second-renamed.ts",
      "baseline-hash",
      "R26_NEW_DIRTY_",
      "C:\\projects\\demo",
      {
        session_id: "sess-rename",
        conversation_id: "conv-rename",
        environment_id: "local",
        path_uri: "file:///C:/projects/demo/second-renamed.ts",
      },
    );
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({
      path: "second-renamed.ts",
      content: "R26_NEW_DIRTY_",
      original: "R26_NEW_DIRTY_",
      contentHash: "saved-hash",
    });

    // External change on the old path does not read or reload the new tab; external change on the new path uses the new path_uri.
    act(() => useAppStore.getState().addFileChange({ path: "created.ts", event: "create", timestamp: 10 }));
    expect(readWorkspaceFile).not.toHaveBeenCalled();

    act(() => useAppStore.getState().addFileChange({ path: "second-renamed.ts", event: "change", timestamp: 11 }));
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledTimes(1));
    expect(readWorkspaceFile).toHaveBeenCalledWith(
      "second-renamed.ts",
      "C:\\projects\\demo",
      undefined,
      {
        session_id: "sess-rename",
        conversation_id: "conv-rename",
        environment_id: "local",
        path_uri: "file:///C:/projects/demo/second-renamed.ts",
      },
    );

    // Real 409 conflict on the renamed file marks the renamed tab conflicting rather than writing silently.
    vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({
      ok: false,
      conflict: true,
      actualHash: "server-newer",
      message: "File has changed on disk.",
    });
    act(() => useAppStore.getState().updateTabContent("second-renamed.ts", "dirty-conflict"));
    await act(async () => {
      window.dispatchEvent(new Event("editor:save"));
    });
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({
      path: "second-renamed.ts",
      content: "dirty-conflict",
      externalChanged: true,
    });
  });

  it("reloads an existing failed cold-restored settings tab in place on retryOnError without creating duplicates or overwriting drafts", async () => {
    const hooksPath = "C:/users/me/.minicode/hooks.json";
    const owner = { session_id: "sess-reopened", conversation_id: "" };
    useAppStore.setState({
      editorTabs: [{
        id: "cold-hook-tab",
        path: hooksPath,
        content: "",
        original: "",
        loading: false,
        error: "Path is outside workspace root.",
      }],
      activeTabPath: hooksPath,
    });

    render(<EditorPanel />);
    expect(screen.getByText("Path is outside workspace root.")).toBeTruthy();

    vi.mocked(readWorkspaceFile).mockResolvedValueOnce({
      path: hooksPath,
      content: '{"hooks":{"SessionStart":[]}}',
      content_hash: "hooks-v2",
      ...owner,
    });

    act(() => {
      useAppStore.getState().openEditorFile(hooksPath, undefined, {
        exact: true,
        preview: false,
        retryOnError: true,
        workspaceOwner: owner,
      });
    });

    await waitFor(() => {
      expect(useAppStore.getState().editorTabs).toHaveLength(1);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({
        id: "cold-hook-tab",
        loading: false,
        error: null,
        content: '{"hooks":{"SessionStart":[]}}',
        workspaceOwner: owner,
      });
    });
    expect(readWorkspaceFile).toHaveBeenCalledWith(hooksPath, "C:\\projects\\demo", undefined, owner);
    expect((await screen.findByTestId("monaco-editor") as HTMLTextAreaElement).value).toBe('{"hooks":{"SessionStart":[]}}');

    // Unsaved edits must never be discarded by retryOnError.
    act(() => {
      useAppStore.setState({
        editorTabs: [{
          id: "cold-hook-tab",
          path: hooksPath,
          content: "unsaved user draft",
          original: "orig",
          loading: false,
          error: "Transient error",
        }],
      });
      useAppStore.getState().openEditorFile(hooksPath, undefined, {
        exact: true,
        preview: false,
        retryOnError: true,
        workspaceOwner: owner,
      });
    });
    await settleEditorTimers();
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved user draft");
  });

  describe("valid filename whitespace identity", () => {
    const posixRoot = "/owned-ws";
    const files: Record<string, { content: string; hash: string }> = {
      "invoice.ts": { content: "SIBLING_KEEP", hash: "hash-sibling" },
      "invoice.ts ": { content: "SPACED_KEEP", hash: "hash-trailing" },
      " invoice.ts": { content: "LEADING_KEEP", hash: "hash-leading" },
      "目录 /发票 .ts ": { content: "UNICODE_SPACED_KEEP", hash: "hash-unicode" },
    };

    beforeEach(() => {
      useAppStore.setState({
        workingDirectory: posixRoot,
        draft: "editor-path-unsaved-main-draft",
      });
      vi.mocked(readWorkspaceFile).mockImplementation(async (path) => {
        const entry = files[path];
        if (!entry) throw new Error(`ENOENT: ${path}`);
        return {
          path,
          content: entry.content,
          content_hash: entry.hash,
          size_bytes: entry.content.length,
          read_only: false,
          session_id: "sess-ws",
          conversation_id: "conv-ws",
          path_uri: `file://${posixRoot}/${path.split("/").map(encodeURIComponent).join("/")}`,
        };
      });
      vi.mocked(compareWriteWorkspaceFile).mockImplementation(async (path, expectedHash, content) => {
        const entry = files[path];
        if (!entry || expectedHash !== entry.hash) {
          return { ok: false, conflict: true, actualHash: entry?.hash, message: "conflict" };
        }
        return {
          ok: true,
          file: {
            path,
            content,
            content_hash: `saved:${path}`,
            size_bytes: content.length,
          },
        };
      });
    });

    it("reads, isolates, edits and compare-writes trailing/leading-space and Unicode spaced siblings independently", async () => {
      const { container } = render(<EditorPanel />);

      act(() => {
        useAppStore.getState().openEditorFile(`${posixRoot}/invoice.ts`, undefined, { exact: true });
      });
      await waitFor(() => expect(useAppStore.getState().editorTabs[0]?.loading).toBe(false));
      const siblingId = useAppStore.getState().editorTabs[0].id;
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      expect(editor.value).toBe("SIBLING_KEEP");
      fireEvent.change(editor, { target: { value: "Original unspaced user draft" } });

      act(() => {
        useAppStore.getState().openEditorFile(`${posixRoot}/invoice.ts `, undefined, { exact: true });
      });
      await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(2));
      await waitFor(() => expect(useAppStore.getState().editorTabs[1]?.loading).toBe(false));
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({
        id: siblingId,
        path: "invoice.ts",
        content: "Original unspaced user draft",
        original: "SIBLING_KEEP",
        contentHash: "hash-sibling",
      });
      expect(useAppStore.getState().editorTabs[1]).toMatchObject({
        path: "invoice.ts ",
        content: "SPACED_KEEP",
        original: "SPACED_KEEP",
        contentHash: "hash-trailing",
      });
      expect(useAppStore.getState().editorTabs[1].id).not.toBe(siblingId);

      const spacedEditor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      expect(spacedEditor.getAttribute("data-model-path")).toBe(`file://${posixRoot}/invoice.ts%20`);
      fireEvent.change(spacedEditor, { target: { value: "New draft intended for spaced" } });

      await act(async () => {
        window.dispatchEvent(new Event("editor:save"));
      });
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1));
      expect(compareWriteWorkspaceFile).toHaveBeenCalledWith(
        "invoice.ts ",
        "hash-trailing",
        "New draft intended for spaced",
        posixRoot,
        expect.objectContaining({ path_uri: `file://${posixRoot}/invoice.ts%20` }),
      );
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({
        id: siblingId,
        path: "invoice.ts",
        content: "Original unspaced user draft",
        original: "SIBLING_KEEP",
      });
      expect(useAppStore.getState().editorTabs[1]).toMatchObject({
        path: "invoice.ts ",
        original: "New draft intended for spaced",
        contentHash: "saved:invoice.ts ",
      });

      act(() => {
        useAppStore.getState().openEditorFile(" invoice.ts", undefined, { exact: true });
        useAppStore.getState().openEditorFile(`${posixRoot}/目录 /发票 .ts `, undefined, { exact: true });
      });
      await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(4));
      await waitFor(() => expect(useAppStore.getState().editorTabs.every((t) => !t.loading)).toBe(true));
      expect(readWorkspaceFile).toHaveBeenCalledWith(" invoice.ts", posixRoot, undefined, undefined);
      expect(readWorkspaceFile).toHaveBeenCalledWith("目录 /发票 .ts ", posixRoot, undefined, undefined);
      expect(useAppStore.getState().editorTabs.map((t) => t.path)).toEqual([
        "invoice.ts",
        "invoice.ts ",
        " invoice.ts",
        "目录 /发票 .ts ",
      ]);
      expect(useAppStore.getState().editorTabs[2].content).toBe("LEADING_KEEP");
      expect(useAppStore.getState().editorTabs[3].content).toBe("UNICODE_SPACED_KEEP");

      // Context menu Copy path & Reveal in explorer preserve exact spaced paths.
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      vi.mocked(isDesktop).mockReturnValue(true);
      const spacedTabNode = container.querySelector('.editor-tab[title="invoice.ts "]')!;
      fireEvent.contextMenu(spacedTabNode);
      fireEvent.click(screen.getByRole("menuitem", { name: "复制文件路径" }));
      expect(writeText).toHaveBeenCalledWith(`${posixRoot}/invoice.ts `);
      fireEvent.contextMenu(spacedTabNode);
      fireEvent.click(screen.getByRole("menuitem", { name: "在文件管理器中显示" }));
      expect(revealPath).toHaveBeenCalledWith(`${posixRoot}/invoice.ts `);
      expect(useAppStore.getState().draft).toBe("editor-path-unsaved-main-draft");
    });

    it("preserves cold recovery, reading state, watch events, rename re-basing, and rejects empty/whitespace-only paths", async () => {
      const siblingView = { kind: "code" as const, state: { selection: { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 5 }, scrollTop: 12 } };
      const spacedView = { kind: "code" as const, state: { selection: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 }, scrollTop: 88 } };
      persistEditorViewState(posixRoot, "invoice.ts", siblingView);
      persistEditorViewState(posixRoot, "invoice.ts ", spacedView);
      expect(loadEditorViewState(posixRoot, "invoice.ts")).toEqual(siblingView);
      expect(loadEditorViewState(posixRoot, "invoice.ts ")).toEqual(spacedView);

      const panel = render(<EditorPanel />);
      act(() => {
        useAppStore.getState().openEditorFile(`${posixRoot}/invoice.ts`, undefined, { exact: true });
        useAppStore.getState().openEditorFile(`${posixRoot}/invoice.ts `, undefined, { exact: true });
      });
      await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(2));
      await waitFor(() => expect(useAppStore.getState().editorTabs.every((t) => !t.loading)).toBe(true));

      act(() => {
        useAppStore.getState().updateTabContent("invoice.ts", "unspaced-draft");
        useAppStore.getState().updateTabContent("invoice.ts ", "spaced-draft");
      });
      panel.unmount();
      await flushEditorDrafts();
      clearEditorWorkspaceBufferCacheForTests();

      const restored = loadPersistedEditorTabs(posixRoot);
      expect(restored.map((t) => [t.path, t.content])).toEqual([
        ["invoice.ts", "unspaced-draft"],
        ["invoice.ts ", "spaced-draft"],
      ]);

      // Empty and whitespace-only paths are explicitly rejected.
      useAppStore.setState({ editorTabs: restored, activeTabPath: "invoice.ts ", editorOpenRequests: [] });
      const readCountBefore = vi.mocked(readWorkspaceFile).mock.calls.length;
      act(() => {
        useAppStore.getState().openEditorFile("", undefined, { exact: true });
        useAppStore.getState().openEditorFile("   ", undefined, { exact: true });
        useAppStore.getState().openEditorTab("   ");
      });
      await settleEditorTimers();
      expect(useAppStore.getState().editorOpenRequests).toHaveLength(0);
      expect(useAppStore.getState().editorTabs).toHaveLength(2);
      expect(vi.mocked(readWorkspaceFile).mock.calls.length).toBe(readCountBefore);

      // File-change events target only the matching spaced file.
      vi.mocked(readWorkspaceFile).mockClear();
      files["invoice.ts "] = { content: "SPACED_UPDATED_ON_DISK", hash: "hash-trailing-v2" };
      render(<EditorPanel />);
      act(() => {
        useAppStore.setState((state) => ({
          fileChanges: [{
            sequence: 1,
            path: `${posixRoot}/invoice.ts `,
            workspaceRoot: posixRoot,
            event: "modify",
          }],
          editorTabs: state.editorTabs,
        }));
      });
      await waitFor(() => expect(useAppStore.getState().editorTabs[1].externalChanged).toBe(true));
      expect(useAppStore.getState().editorTabs[0].externalChanged).toBe(false);

      // Rename updates only the exact spaced tab and its path_uri.
      act(() => {
        useAppStore.getState().renameEditorPath(
          "invoice.ts ",
          "renamed .ts ",
          posixRoot,
          { session_id: "sess-ws", conversation_id: "conv-ws", path_uri: `file://${posixRoot}/renamed%20.ts%20` },
        );
      });
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({
        path: "invoice.ts",
        workspaceOwner: expect.objectContaining({ path_uri: `file://${posixRoot}/invoice.ts` }),
      });
      expect(useAppStore.getState().editorTabs[1]).toMatchObject({
        path: "renamed .ts ",
        workspaceOwner: expect.objectContaining({ path_uri: `file://${posixRoot}/renamed%20.ts%20` }),
      });
      await settleEditorTimers();
    });
  });

  it("FE-EDITOR-EMPTY-QUICKOPEN-SHORTCUT: formats empty quick-open hint for platform, custom bindings, empty bindings, and disabled global_search", () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(window.navigator, "platform");
    const previousBindings = useAppStore.getState().shortcutBindings;
    const previousCapabilities = useAppStore.getState().runtimeCapabilities;
    const setPlatform = (platform: string) => Object.defineProperty(window.navigator, "platform", {
      configurable: true,
      value: platform,
    });

    try {
      setPlatform("MacIntel");
      useAppStore.setState({
        editorTabs: [],
        activeTabPath: null,
        shortcutBindings: { ...previousBindings, globalSearch: ["Mod+P"] },
        runtimeCapabilities: null,
      });
      const rendered = render(<EditorPanel />);
      const quickOpenRow = () => screen.getByTestId("editor-empty-watermark").querySelector('[data-watermark-action="quick-open"]');
      expect(quickOpenRow()?.querySelector(".mc-editor-watermark-kbd")?.textContent).toBe("⌘P");
      expect(screen.queryByText(/Ctrl\+P/)).toBeNull();

      setPlatform("Win32");
      rendered.rerender(<EditorPanel key="win32" />);
      expect(quickOpenRow()?.querySelector(".mc-editor-watermark-kbd")?.textContent).toBe("Ctrl+P");

      setPlatform("MacIntel");
      act(() => {
        useAppStore.setState({
          shortcutBindings: { ...previousBindings, globalSearch: ["Mod+Alt+O"] },
        });
      });
      rendered.rerender(<EditorPanel key="mac-custom" />);
      expect(quickOpenRow()?.querySelector(".mc-editor-watermark-kbd")?.textContent).toBe("⌥⌘O");

      act(() => {
        useAppStore.setState({
          shortcutBindings: { ...previousBindings, globalSearch: [] },
        });
      });
      expect(quickOpenRow()).toBeTruthy();
      expect(quickOpenRow()?.querySelector(".mc-editor-watermark-kbd")).toBeNull();

      act(() => {
        useAppStore.setState({
          shortcutBindings: { ...previousBindings, globalSearch: ["Mod+P"] },
          runtimeCapabilities: { feature_flags: { global_search: { enabled: false } } },
        });
      });
      expect(quickOpenRow()).toBeNull();
    } finally {
      if (originalPlatform) Object.defineProperty(window.navigator, "platform", originalPlatform);
      else delete (window.navigator as { platform?: string }).platform;
      useAppStore.setState({
        shortcutBindings: previousBindings,
        runtimeCapabilities: previousCapabilities,
      });
    }
  });

  it("FE-EDITOR-STATUS-NARROW-CLIPPED: measures status container width, folds secondary controls into accessible overflow dialog at 350px, and restores inline at 528px", async () => {
    const css = readFileSync(resolve(__dirname, "./EditorChrome.css"), "utf8");
    expect(css).toContain("container-type: inline-size;");
    expect(css).toContain("container-name: mc-editor-document;");
    expect(css).toContain("@container mc-editor-document (max-width: 520px)");
    expect(css).not.toContain("@container mc-editor-panel");

    const originalResizeObserver = globalThis.ResizeObserver;
    let statusWidth = 350;
    const observedStatusBars: Array<{ element: HTMLElement; callback: ResizeObserverCallback }> = [];
    class MockResizeObserver {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target instanceof HTMLElement && target.classList.contains("mc-editor-status")) {
          Object.defineProperty(target, "clientWidth", {
            configurable: true,
            get: () => statusWidth,
          });
          observedStatusBars.push({ element: target, callback: this.callback });
        }
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    try {
      editorMocks.indexState = { phase: "ready", sourceCount: 3, issues: [] };
      vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({
        ok: false,
        conflict: false,
        message: "Permission denied",
      });
      useAppStore.setState({
        editorExplorerOpen: true,
        editorTabs: [{
          id: "status-py-tab",
          path: "src/main.py",
          content: "x = 2\n",
          original: "x = 1\n",
          contentHash: "hash-py-1",
          sizeBytes: 128,
          loading: false,
          workspaceOwner: { session_id: "sess-1", conversation_id: "conv-1" },
        }],
        activeTabPath: "src/main.py",
        gitChanges: {
          workingTree: [{ path: "src/main.py", patch: "@@ -1 +1 @@\n-x = 1\n+x = 2\n", additions: 1, deletions: 1 }],
          staged: [],
          untracked: [],
          loading: false,
          live: null,
        },
      });

      const { container } = render(<EditorPanel />);
      await screen.findByTestId("monaco-editor");
      await act(async () => {
        window.dispatchEvent(new Event("editor:save"));
      });

      const emitStatusResize = (width: number) => {
        statusWidth = width;
        for (const entry of observedStatusBars) {
          if (entry.element.isConnected) {
            entry.callback(
              [{ target: entry.element } as unknown as ResizeObserverEntry],
              {} as ResizeObserver,
            );
          }
        }
      };

      act(() => emitStatusResize(350));

      const statusBar = container.querySelector(".mc-editor-status") as HTMLElement;
      expect(statusBar).toBeTruthy();

      await waitFor(() => {
        expect(within(statusBar).getByRole("button", { name: "更多编辑器状态选项" })).toBeTruthy();
      });

      expect(within(statusBar).getByText("main.py · 已修改")).toBeTruthy();
      expect(within(statusBar).getByText("保存失败")).toBeTruthy();
      expect(within(statusBar).getByText("第 1 行，第 1 列")).toBeTruthy();
      expect(within(statusBar).queryByRole("button", { name: /文件语言/ })).toBeNull();
      expect(within(statusBar).queryByText("Diff")).toBeNull();
      expect(within(statusBar).queryByText("项目索引 · 3 个源码")).toBeNull();

      const overflowTrigger = within(statusBar).getByRole("button", { name: "更多编辑器状态选项" });
      expect(overflowTrigger.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(overflowTrigger);
      expect(overflowTrigger.getAttribute("aria-expanded")).toBe("true");

      const overflowDialog = screen.getByRole("dialog", { name: "编辑器状态选项" });
      expect(within(overflowDialog).getByRole("button", { name: /文件语言/ })).toBeTruthy();
      expect(within(overflowDialog).getByRole("button", { name: /Diff/ })).toBeTruthy();
      const indexButton = within(overflowDialog).getByRole("button", { name: "项目索引 · 3 个源码" });
      fireEvent.click(indexButton);
      expect(editorMocks.indexRefresh).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "编辑器状态选项" })).toBeNull();
        expect(document.activeElement).toBe(overflowTrigger);
      });

      act(() => {
        useAppStore.getState().setEditorExplorerOpen(false);
      });
      act(() => emitStatusResize(528));

      await waitFor(() => {
        expect(within(statusBar).queryByRole("button", { name: "更多编辑器状态选项" })).toBeNull();
      });
      expect(within(statusBar).getByRole("button", { name: /文件语言/ })).toBeTruthy();
      expect(within(statusBar).getByRole("button", { name: /Diff/ })).toBeTruthy();
      expect(within(statusBar).getByRole("button", { name: "项目索引 · 3 个源码" })).toBeTruthy();
      expect(within(statusBar).getByText("main.py · 已修改")).toBeTruthy();
      expect(within(statusBar).getByText("第 1 行，第 1 列")).toBeTruthy();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("FE-EDITOR-RESTORED-WORKSPACE-STALE-OWNER: rebinds active workspace tab owners across workspace and conversation switches while preserving stale-owner guards and real conflict detection", async () => {
    const rootA = "/ws-stale-a";
    const rootB = "/ws-stale-b";
    const diskState: Record<string, { content: string; hash: string }> = {
      [`${rootA}/shared.txt`]: { content: "ORIG_A", hash: "hash-a-orig" },
      [`${rootB}/shared.txt`]: { content: "ORIG_B", hash: "hash-b-orig" },
    };
    let liveOwner: { session_id: string; conversation_id: string; workspace_root: string } = {
      session_id: "sess-B1",
      conversation_id: "conv_B1",
      workspace_root: rootB,
    };
    workspaceOwnerRuntime.bindWorkspaceOwnerRuntime(() => liveOwner);

    try {
      vi.mocked(readWorkspaceFile).mockImplementation(async (path, dir) => {
        const key = `${dir}/${path}`;
        const entry = diskState[key];
        if (!entry) throw new Error(`ENOENT: ${key}`);
        return {
          path,
          content: entry.content,
          content_hash: entry.hash,
          size_bytes: entry.content.length,
          session_id: liveOwner.session_id,
          conversation_id: liveOwner.conversation_id,
          path_uri: `file://${dir}/${path}`,
        };
      });
      vi.mocked(compareWriteWorkspaceFile).mockImplementation(async (path, expectedHash, content, dir) => {
        const key = `${dir}/${path}`;
        const entry = diskState[key];
        if (!entry || entry.hash !== expectedHash) {
          return { ok: false, conflict: true, actualHash: entry?.hash, message: "File changed on disk." };
        }
        const nextHash = `saved-${entry.hash}-${content.length}`;
        diskState[key] = { content, hash: nextHash };
        return {
          ok: true,
          file: {
            path,
            content,
            content_hash: nextHash,
            size_bytes: content.length,
            session_id: liveOwner.session_id,
            conversation_id: liveOwner.conversation_id,
            path_uri: `file://${dir}/${path}`,
          },
        };
      });

      useAppStore.setState({
        workingDirectory: rootB,
        conversationId: "conv_B1",
        conversations: [
          { id: "conv_A1", title: "A1", updatedAt: "2026-11-28T00:00:00Z", workspaceRoot: rootA },
          { id: "conv_B1", title: "B1", updatedAt: "2026-11-28T00:01:00Z", workspaceRoot: rootB },
          { id: "conv_B2", title: "B2", updatedAt: "2026-11-28T00:02:00Z", workspaceRoot: rootB },
          { id: "conv_B3", title: "B3", updatedAt: "2026-11-28T00:03:00Z", workspaceRoot: rootB },
        ],
        editorTabs: [],
        activeTabPath: null,
      });

      render(<EditorPanel />);
      act(() => {
        useAppStore.getState().openEditorFile("shared.txt", undefined, { exact: true });
      });
      await waitFor(() => expect(useAppStore.getState().editorTabs[0]?.loading).toBe(false));
      const tabBId = useAppStore.getState().editorTabs[0].id;
      act(() => {
        useAppStore.getState().updateTabContent("shared.txt", "DIRTY_B");
      });

      // Switch B -> A -> B where returning to B creates a new conversation conv_B2.
      liveOwner = { session_id: "sess-A1", conversation_id: "conv_A1", workspace_root: rootA };
      act(() => {
        useAppStore.getState().setWorkingDirectory(rootA);
        useAppStore.setState({ conversationId: "conv_A1" });
      });
      await settleEditorTimers();

      vi.mocked(readWorkspaceFile).mockClear();
      liveOwner = { session_id: "sess-B2", conversation_id: "conv_B2", workspace_root: rootB };
      act(() => {
        useAppStore.getState().setWorkingDirectory(rootB);
        useAppStore.setState({ conversationId: "conv_B2" });
      });

      await waitFor(() => {
        expect(useAppStore.getState().editorTabs[0]).toMatchObject({
          id: tabBId,
          content: "DIRTY_B",
          original: "ORIG_B",
          contentHash: "hash-b-orig",
          externalChanged: false,
          workspaceOwner: {
            session_id: "sess-B2",
            conversation_id: "conv_B2",
            path_uri: `file://${rootB}/shared.txt`,
          },
        });
      });
      expect(readWorkspaceFile).toHaveBeenCalledWith(
        "shared.txt",
        rootB,
        undefined,
        expect.objectContaining({
          session_id: "sess-B2",
          conversation_id: "conv_B2",
          path_uri: `file://${rootB}/shared.txt`,
        }),
      );

      await act(async () => {
        window.dispatchEvent(new Event("editor:save"));
      });
      expect(compareWriteWorkspaceFile).toHaveBeenLastCalledWith(
        "shared.txt",
        "hash-b-orig",
        "DIRTY_B",
        rootB,
        expect.objectContaining({
          session_id: "sess-B2",
          conversation_id: "conv_B2",
          path_uri: `file://${rootB}/shared.txt`,
        }),
      );
      expect(diskState[`${rootB}/shared.txt`].content).toBe("DIRTY_B");
      expect(diskState[`${rootA}/shared.txt`].content).toBe("ORIG_A");

      // Switching between conversations within the same workspace B rebinds owner for subsequent saves.
      liveOwner = { session_id: "sess-B2", conversation_id: "conv_B3", workspace_root: rootB };
      act(() => {
        useAppStore.setState({ conversationId: "conv_B3" });
        useAppStore.getState().updateTabContent("shared.txt", "DIRTY_B_SECOND_EDIT");
      });
      await waitFor(() => {
        expect(useAppStore.getState().editorTabs[0].workspaceOwner?.conversation_id).toBe("conv_B3");
      });
      await act(async () => {
        window.dispatchEvent(new Event("editor:save"));
      });
      expect(compareWriteWorkspaceFile).toHaveBeenLastCalledWith(
        "shared.txt",
        expect.any(String),
        "DIRTY_B_SECOND_EDIT",
        rootB,
        expect.objectContaining({ conversation_id: "conv_B3", path_uri: `file://${rootB}/shared.txt` }),
      );
      expect(diskState[`${rootB}/shared.txt`].content).toBe("DIRTY_B_SECOND_EDIT");

      // Switching back to original conversation conv_B2 also rebinds cleanly.
      liveOwner = { session_id: "sess-B2", conversation_id: "conv_B2", workspace_root: rootB };
      act(() => {
        useAppStore.setState({ conversationId: "conv_B2" });
        useAppStore.getState().updateTabContent("shared.txt", "DIRTY_B_KEEP");
      });
      await waitFor(() => {
        expect(useAppStore.getState().editorTabs[0].workspaceOwner?.conversation_id).toBe("conv_B2");
      });
      await act(async () => {
        window.dispatchEvent(new Event("editor:save"));
      });
      expect(diskState[`${rootB}/shared.txt`].content).toBe("DIRTY_B_KEEP");

      // Non-conflict 409 owner/permission failures must not fake externalChanged.
      act(() => {
        useAppStore.getState().updateTabContent("shared.txt", "DIRTY_OWNER_ERR");
      });
      vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({
        ok: false,
        conflict: false,
        message: "Workspace conversation owner is stale.",
      });
      await act(async () => {
        window.dispatchEvent(new Event("editor:save"));
      });
      expect(screen.getByText("保存失败")).toBeTruthy();
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({
        content: "DIRTY_OWNER_ERR",
        externalChanged: false,
      });

      // Reload owner/permission errors must not mark the tab externally changed either.
      vi.mocked(readWorkspaceFile).mockRejectedValueOnce(new Error("Workspace conversation owner is stale."));
      act(() => {
        useAppStore.getState().addFileChange({ path: "shared.txt", event: "change", timestamp: 99 });
      });
      await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalled());
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs[0].externalChanged).toBe(false);

      // Genuine disk hash conflict still sets externalChanged.
      vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({
        ok: false,
        conflict: true,
        actualHash: "disk-newer",
        message: "File changed on disk.",
      });
      await act(async () => {
        window.dispatchEvent(new Event("editor:save"));
      });
      expect(useAppStore.getState().editorTabs[0].externalChanged).toBe(true);

      // Cross-workspace guard: if liveOwner points at workspace A while tab B is active, B's owner is never rebound to conv_A1.
      liveOwner = { session_id: "sess-A1", conversation_id: "conv_A1", workspace_root: rootA };
      act(() => {
        useAppStore.setState({ conversationId: "conv_A1" });
      });
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs[0].workspaceOwner?.conversation_id).toBe("conv_B2");
      expect(useAppStore.getState().editorTabs[0].workspaceOwner?.path_uri).toBe(`file://${rootB}/shared.txt`);
    } finally {
      workspaceOwnerRuntime.bindWorkspaceOwnerRuntime(() => undefined);
      useAppStore.setState({ conversations: [] });
    }
  });

  it("FE-CODE-LAST-FILE-EXITS-WORKSPACE: stays in empty Code mode with retained file tree and chat draft when closing last or dirty-cancelled tabs", async () => {
    vi.mocked(listWorkspaceTree).mockResolvedValue({
      entries: [{ name: "single.py", path: "single.py", kind: "file" }],
    } as never);
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "single.py", content: "print(1)", content_hash: "h1" });

    useAppStore.setState({
      appMode: "code",
      workbenchLayout: "split",
      conversationId: "code-keep-ui",
      draft: "Keep code workspace UI draft",
      editorExplorerOpen: true,
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
        { id: "main-editor", kind: "editor", label: "single.py", focused: true, size: 1.4 },
      ],
      editorTabs: [{ id: "tab-single", path: "single.py", content: "print(1)", original: "print(1)", contentHash: "h1", loading: false }],
      activeTabPath: "single.py",
      activeEditorPath: "single.py",
    });

    render(<EditorPanel />);
    const closeBtn = await screen.findByRole("button", { name: "关闭 single.py" });
    fireEvent.click(closeBtn);

    expect(useAppStore.getState()).toMatchObject({
      appMode: "code",
      editorTabs: [],
      activeTabPath: null,
      activeEditorPath: null,
      editorExplorerOpen: true,
      conversationId: "code-keep-ui",
      draft: "Keep code workspace UI draft",
    });
    expect(screen.getAllByText("未打开文件").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId("editor-empty-watermark")).toBeTruthy();
    expect(document.querySelector<HTMLElement>(".mc-editor-explorer")!.style.display).toBe("flex");

    // Cancelling close on a dirty file keeps both the tab and Code mode intact.
    editorMocks.showChoice.mockResolvedValueOnce(null);
    act(() => {
      useAppStore.getState().openEditorTab("dirty.py");
      useAppStore.getState().markTabLoaded("dirty.py", "clean", null, "h2");
      useAppStore.getState().updateTabContent("dirty.py", "edited");
    });
    const dirtyCloseBtn = await screen.findByRole("button", { name: "关闭 dirty.py" });
    await act(async () => { fireEvent.click(dirtyCloseBtn); });
    expect(useAppStore.getState()).toMatchObject({
      appMode: "code",
      activeTabPath: "dirty.py",
    });
    expect(useAppStore.getState().editorTabs).toHaveLength(1);

    // Context-menu "关闭所有标签页" clears tabs cleanly while staying in Code mode.
    const dirtyTab = screen.getByRole("tab", { name: "dirty.py" });
    fireEvent.contextMenu(dirtyTab, { clientX: 50, clientY: 50 });
    editorMocks.showChoice.mockResolvedValueOnce(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "关闭所有标签页" }));
    });
    expect(useAppStore.getState()).toMatchObject({
      appMode: "code",
      editorTabs: [],
      activeTabPath: null,
    });
  });

  it.each(["MacIntel", "Win32"])("keeps the normal Code selection affordance off and its editor shortcuts native on %s", async (platform) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { configurable: true, value: platform });
    const code = "const widgetCheck = 42;";
    try {
      useAppStore.setState({ appMode: "code", draft: "Keep main draft", editorTabs: [{ id: "code-native-selection", path: "src/widget.ts", content: code, original: code, loading: false }], activeTabPath: "src/widget.ts" });
      const { container } = render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      act(() => editor.focus());
      fireEvent.select(editor, { target: { selectionStart: 6, selectionEnd: 17 } });
      expect(editorMocks.contentWidgets).toEqual([]);
      expect(container.querySelector(".mc-editor-selection-action")).toBeNull();
      const modifier = platform.startsWith("Mac") ? { metaKey: true } : { ctrlKey: true };
      for (const shiftKey of [false, true]) {
        const nativeKey = new KeyboardEvent("keydown", { key: "k", code: "KeyK", ...modifier, shiftKey, bubbles: true, cancelable: true });
        act(() => editor.dispatchEvent(nativeKey));
        expect(nativeKey.defaultPrevented).toBe(false);
      }
      expect(useAppStore.getState().sideChatPendingContext).toBeNull();
      fireEvent.keyDown(editor, { key: "i", code: "KeyI", ...modifier });
      expect(container.querySelector(".mc-inline-edit-bar")).toBeTruthy();
      expect(useAppStore.getState().draft).toBe("Keep main draft");
      expect(useAppStore.getState().editorTabs[0].content).toBe(code);
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
      else Reflect.deleteProperty(navigator, "platform");
    }
  });

  it("FE-CODE-SIDECHAT-DEFAULT-WIDTH-CLIPS-EDITOR-ACTIONS: keeps secondary commands accessible in the Code title menu across widths", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const previousPreferences = useAppStore.getState().workbenchPreferences;
    let currentToolbarWidth = 495;
    const observedToolbars: Array<{ element: HTMLElement; callback: ResizeObserverCallback }> = [];
    class ToolbarResizeObserver {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target instanceof HTMLElement && target.classList.contains("mc-editor-tabbar")) {
          Object.defineProperty(target, "clientWidth", {
            configurable: true,
            get: () => currentToolbarWidth,
          });
          observedToolbars.push({ element: target, callback: this.callback });
        }
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ToolbarResizeObserver);

    try {
      const code = "const firstLine = 1;\nconst secondLine = 2;\n";
      useAppStore.setState({
        appMode: "code",
        editorExplorerOpen: true,
        workbenchPreferences: { ...previousPreferences, wordWrap: true },
        editorTabs: [{
          id: "narrow-toolbar-tab",
          path: "src/narrow.ts",
          content: code,
          original: code,
          loading: false,
        }],
        activeTabPath: "src/narrow.ts",
      });

      const { container } = render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      act(() => editor.focus());
      fireEvent.select(editor, { target: { selectionStart: 6, selectionEnd: 15 } });

      const toolbar = container.querySelector(".mc-editor-title-actions") as HTMLElement;
      expect(toolbar).toBeTruthy();

      const emitToolbarWidth = (width: number) => {
        currentToolbarWidth = width;
        for (const entry of observedToolbars) {
          if (entry.element.isConnected) {
            entry.callback([{ target: entry.element } as unknown as ResizeObserverEntry], {} as ResizeObserver);
          }
        }
      };

      // The Code title keeps primary commands inline and secondary commands in its menu.
      act(() => emitToolbarWidth(495));
      expect(toolbar.hasAttribute("data-compact")).toBe(false);
      expect(within(toolbar).queryByRole("button", { name: /提问/ })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "查找" })).toBeNull();
      expect(within(toolbar).getByRole("button", { name: "在右侧拆分编辑器" })).toBeTruthy();
      expect(within(toolbar).queryByRole("button", { name: "返回上一位置" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "跳转到行" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "自动换行" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "文件大纲" })).toBeNull();
      expect(container.querySelector(".mc-editor-toolbar .mc-editor-actions")).toBeNull();

      // Compact toolbar (340px with active selection): secondary actions move into 更多编辑器操作.
      act(() => emitToolbarWidth(340));
      await waitFor(() => expect(toolbar.getAttribute("data-compact")).toBe("true"));
      expect(within(toolbar).queryByRole("button", { name: "返回上一位置" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: /提问/ })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "查找" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "跳转到行" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "自动换行" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "文件大纲" })).toBeNull();

      fireEvent.click(within(toolbar).getByRole("button", { name: "更多编辑器操作" }));
      expect(screen.getByRole("menuitem", { name: /文件大纲/ })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /项目符号/ })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /跳转到行/ })).toBeTruthy();
      const wrapMenuItem = screen.getByRole("menuitemcheckbox", { name: /自动换行/ });
      expect(wrapMenuItem.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(wrapMenuItem);
      expect(useAppStore.getState().workbenchPreferences.wordWrap).toBe(false);

      // Tight toolbar (183px): history navigation also folds into 更多编辑器操作.
      act(() => emitToolbarWidth(183));
      await waitFor(() => expect(toolbar.getAttribute("data-compact")).toBe("tight"));
      expect(within(toolbar).queryByRole("button", { name: "返回上一位置" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "前进到下一位置" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: /提问/ })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "查找" })).toBeNull();

      fireEvent.click(within(toolbar).getByRole("button", { name: "更多编辑器操作" }));
      expect((screen.getByRole("menuitem", { name: /返回上一位置/ }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("menuitem", { name: /前进到下一位置/ }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByRole("menuitem", { name: /文件大纲/ })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: /文件大纲/ }));
      expect(await screen.findByRole("dialog", { name: "文件大纲" })).toBeTruthy();
      fireEvent.keyDown(screen.getByRole("dialog", { name: "文件大纲" }), { key: "Escape" });

      // Restoring width keeps the same command grouping and restores the full fallback label.
      act(() => emitToolbarWidth(495));
      await waitFor(() => expect(toolbar.hasAttribute("data-compact")).toBe(false));
      expect(within(toolbar).queryByRole("button", { name: /提问/ })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "跳转到行" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "自动换行" })).toBeNull();
      expect(within(toolbar).queryByRole("button", { name: "文件大纲" })).toBeNull();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      useAppStore.setState({ workbenchPreferences: previousPreferences });
    }
  });

  it("closes the compact status overflow popover on prediction trigger and ignores Escape while focus is in the editor", async () => {
    const previousPreferences = useAppStore.getState().workbenchPreferences;
    const originalResizeObserver = globalThis.ResizeObserver;
    const observedStatusBars: Array<{ element: HTMLElement; callback: ResizeObserverCallback }> = [];
    class StatusResizeObserver {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe(target: Element) {
        if (target instanceof HTMLElement && target.classList.contains("mc-editor-status")) {
          Object.defineProperty(target, "clientWidth", { configurable: true, get: () => 320 });
          observedStatusBars.push({ element: target, callback: this.callback });
        }
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StatusResizeObserver);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    try {
      useAppStore.setState({
        workbenchPreferences: { ...previousPreferences, aiEnabled: true },
        editorTabs: [{
          id: "compact-status-tab",
          path: "src/compact.ts",
          content: "let answer = \n",
          original: "let answer = \n",
          loading: false,
        }],
        activeTabPath: "src/compact.ts",
      });

      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      act(() => {
        for (const entry of observedStatusBars) {
          if (entry.element.isConnected) entry.callback([{ target: entry.element } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        }
      });
      const moreButton = await screen.findByRole("button", { name: "更多编辑器状态选项" });

      // Focusing inside the popover and pressing Escape closes it and restores button focus.
      fireEvent.click(moreButton);
      const popover = screen.getByRole("dialog", { name: "编辑器状态选项" });
      const predictBtn = within(popover).getByRole("button", { name: "触发代码预测" });
      act(() => predictBtn.focus());
      fireEvent.keyDown(predictBtn, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "编辑器状态选项" })).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(moreButton));

      // Clicking predict closes the popover and moves focus to the editor.
      fireEvent.click(moreButton);
      fireEvent.click(within(screen.getByRole("dialog", { name: "编辑器状态选项" })).getByRole("button", { name: "触发代码预测" }));
      expect(screen.queryByRole("dialog", { name: "编辑器状态选项" })).toBeNull();
      expect(document.activeElement).toBe(editor);

      // Even if the popover is open while focus is inside the editor, Escape must not steal focus back to the status button.
      fireEvent.click(moreButton);
      expect(screen.getByRole("dialog", { name: "编辑器状态选项" })).toBeTruthy();
      act(() => editor.focus());
      expect(document.activeElement).toBe(editor);
      fireEvent.keyDown(editor, { key: "Escape" });
      expect(document.activeElement).toBe(editor);
      expect(screen.getByRole("dialog", { name: "编辑器状态选项" })).toBeTruthy();
    } finally {
      rafSpy.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
      useAppStore.setState({ workbenchPreferences: previousPreferences });
    }
  });

  it("blocks inline predictions on non-empty selections, cancels pending requests on Escape/dispose, and prefers triggerExplicitly", async () => {
    resetInlinePredictionStateForTests();
    const previousState = useAppStore.getState();
    const previousFetch = globalThis.fetch;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    try {
      // 1. Non-empty selection suppresses triggering and triggers explicit cancel instead of prediction.
      const stopSpy = vi.fn();
      const triggerExplicitlySpy = vi.fn(async () => {});
      const fallbackTriggerSpy = vi.fn();
      const nonEmptyTarget = {
        getSelections: () => [{ isEmpty: () => false }],
        getModel: () => ({ isDisposed: () => false }),
        getContribution: () => ({ model: { get: () => ({ stop: stopSpy, triggerExplicitly: triggerExplicitlySpy }) } }),
        trigger: fallbackTriggerSpy,
      };
      expect(hasNonEmptyEditorSelection(nonEmptyTarget)).toBe(true);
      triggerInlinePrediction(nonEmptyTarget);
      expect(stopSpy).toHaveBeenCalledWith("explicitCancel");
      expect(triggerExplicitlySpy).not.toHaveBeenCalled();
      expect(fallbackTriggerSpy).not.toHaveBeenCalled();

      // 2. Empty multi-cursor allows triggering via triggerExplicitly without calling async inlineSuggest command.
      const emptyMultiTarget = {
        getSelections: () => [{ isEmpty: () => true }, { isEmpty: () => true }],
        getModel: () => ({ isDisposed: () => false }),
        getContribution: () => ({ model: { get: () => ({ stop: stopSpy, triggerExplicitly: triggerExplicitlySpy }) } }),
        trigger: fallbackTriggerSpy,
      };
      expect(hasNonEmptyEditorSelection(emptyMultiTarget)).toBe(false);
      triggerInlinePrediction(emptyMultiTarget);
      expect(triggerExplicitlySpy).toHaveBeenCalledTimes(1);
      expect(fallbackTriggerSpy).toHaveBeenCalledTimes(1); // hideSuggestWidget only

      // 3. Pending request registered via provider aborts immediately on cancelInlinePrediction / model.onWillDispose and drops late responses.
      useAppStore.setState({
        workingDirectory: "/inline-completion-test",
        workbenchPreferences: { ...previousState.workbenchPreferences, aiEnabled: true },
        inlineCompletionUsage: { requests: 0, inputTokens: 0, outputTokens: 0, pending: false, lastError: "" },
      });
      let capturedProvider: { provideInlineCompletions: (...args: unknown[]) => Promise<{ items: unknown[] }> } | undefined;
      const monacoMock = {
        Range: class { constructor(public a: number, public b: number, public c: number, public d: number) {} },
        editor: { getEditors: () => [] },
        languages: {
          registerInlineCompletionsProvider: (_selector: unknown, provider: typeof capturedProvider) => {
            capturedProvider = provider;
            return { dispose() {} };
          },
        },
      } as unknown as typeof import("monaco-editor/editor/editor.api.js");
      registerInlinePrediction(monacoMock);
      let resolveResponse!: (res: Response) => void;
      let abortedSignal: AbortSignal | undefined;
      globalThis.fetch = vi.fn((_url, init) => {
        abortedSignal = init?.signal ?? undefined;
        return new Promise<Response>((done) => { resolveResponse = done; });
      });

      const willDisposeListeners: Array<() => void> = [];
      let disposed = false;
      const fakeModel = {
        uri: { scheme: "file", fsPath: "/inline-completion-test/main.ts" },
        isDisposed: () => disposed,
        getVersionId: () => 1,
        getValue: () => "let x = ",
        getOffsetAt: () => 8,
        onWillDispose: (cb: () => void) => {
          willDisposeListeners.push(cb);
          return { dispose: () => {} };
        },
      };
      const pendingPromise = capturedProvider!.provideInlineCompletions(
        fakeModel,
        { lineNumber: 1, column: 9 },
        {},
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
      );
      expect(hasPendingInlinePrediction(fakeModel)).toBe(true);
      expect(useAppStore.getState().inlineCompletionUsage.pending).toBe(true);

      // Cancel in-flight request cleanly (simulating Escape during pending).
      expect(cancelInlinePrediction({ getModel: () => fakeModel, getContribution: () => null })).toBe(true);
      expect(abortedSignal?.aborted).toBe(true);
      expect(hasPendingInlinePrediction(fakeModel)).toBe(false);
      expect(useAppStore.getState().inlineCompletionUsage.pending).toBe(false);

      resolveResponse(new Response(JSON.stringify({ text: "lateGhost;", usage: { input_tokens: 1, output_tokens: 1 }, model: "test" }), { status: 200 }));
      expect((await pendingPromise).items).toEqual([]);

      // 4. Model disposal via onWillDispose cancels safely without throwing even when isDisposed() flips true.
      const pendingBeforeDispose = capturedProvider!.provideInlineCompletions(
        fakeModel,
        { lineNumber: 1, column: 9 },
        {},
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
      );
      disposed = true;
      for (const listener of willDisposeListeners) listener();
      expect(hasPendingInlinePrediction(fakeModel)).toBe(false);
      resolveResponse(new Response(JSON.stringify({ text: "staleAfterDispose;", usage: { input_tokens: 1, output_tokens: 1 }, model: "test" }), { status: 200 }));
      expect((await pendingBeforeDispose).items).toEqual([]);
    } finally {
      rafSpy.mockRestore();
      resetInlinePredictionStateForTests();
      globalThis.fetch = previousFetch;
      useAppStore.setState(previousState, true);
    }
  });

  it.each([
    ["ASCII", "01234567890123456789", 20],
    ["whitespace", " \t ", 3],
    ["cross-line", "ab\n cd", 6],
    ["surrogate pairs", "😀e\u0301", 3],
  ])("projects %s selections into the existing status item without dropping source characters", async (_label, source, characters) => {
    useAppStore.setState({
      editorTabs: [{ id: "status-source", path: "src/status.txt", content: source, original: source, loading: false }],
      activeTabPath: "src/status.txt",
    });
    const { container } = render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: source.length } });
    expect(container.querySelector(".mc-editor-status-cursor")?.textContent).toContain(`已选择 ${characters} 个字符`);
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: 0 } });
    expect(container.querySelector(".mc-editor-status-cursor")?.textContent).toBe("第 1 行，第 1 列");
    expect(useAppStore.getState().editorTabs[0].content).toBe(source);
  });

  it("reads all native selections and refreshes their total after content changes", async () => {
    const source = "a😀b  c";
    useAppStore.setState({ editorTabs: [{ id: "status-multiple", path: "multi.txt", content: source, original: source, loading: false }], activeTabPath: "multi.txt" });
    const { container } = render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    editorMocks.selectionRanges = [
      { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
      { startLineNumber: 1, startColumn: 5, endLineNumber: 1, endColumn: 5 },
    ];
    fireEvent.select(editor, { target: { selectionStart: 0, selectionEnd: 0 } });
    expect(container.querySelector(".mc-editor-status-cursor")?.textContent).toBe("2 个选区");
    editorMocks.selectionRanges = [
      { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 4 },
      { startLineNumber: 1, startColumn: 5, endLineNumber: 1, endColumn: 7 },
    ];
    fireEvent.select(editor, { target: { selectionStart: 1, selectionEnd: 3 } });
    expect(container.querySelector(".mc-editor-status-cursor")?.textContent).toBe("2 个选区（已选择 3 个字符）");
    fireEvent.change(editor, { target: { value: "aZb   c" } });
    await waitFor(() => expect(container.querySelector(".mc-editor-status-cursor")?.textContent).toBe("2 个选区（已选择 4 个字符）"));
    expect(useAppStore.getState().editorTabs[0].original).toBe(source);
  });

  it.each([2, 4, 8])("uses source code points and tabSize=%s for status columns while retaining model offsets", async (tabSize) => {
    const previousPreferences = useAppStore.getState().workbenchPreferences;
    const source = "\tX\n\t\tX\na\tX\n漢\tX\n😀\tX\ne\u0301\tX";
    useAppStore.setState({ workbenchPreferences: { ...previousPreferences, tabSize }, editorTabs: [{ id: "status-tabs", path: "tabs.txt", content: source, original: source, loading: false }], activeTabPath: "tabs.txt" });
    try {
      const { container } = render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      for (const [offset, line, column] of [[1, 1, tabSize + 1], [5, 2, tabSize * 2 + 1], [9, 3, tabSize + 1], [13, 4, tabSize + 1], [17, 5, 2], [18, 5, tabSize + 1], [23, 6, (tabSize === 2 ? 4 : tabSize) + 1]]) {
        fireEvent.select(editor, { target: { selectionStart: offset, selectionEnd: offset } });
        expect(container.querySelector(".mc-editor-status-cursor")?.textContent).toBe(`第 ${line} 行，第 ${column} 列`);
        expect(editor.selectionEnd).toBe(offset);
      }
      fireEvent.select(editor, { target: { selectionStart: 1, selectionEnd: 1 } });
      act(() => useAppStore.getState().setWorkbenchPreferences({ tabSize: tabSize === 8 ? 2 : 8 }));
      expect(container.querySelector(".mc-editor-status-cursor")?.textContent).toBe(`第 1 行，第 ${tabSize === 8 ? 3 : 9} 列`);
      expect(editor.selectionEnd).toBe(1);
      expect(useAppStore.getState().editorTabs[0].content).toBe(source);
    } finally { useAppStore.setState({ workbenchPreferences: previousPreferences }); }
  });

  it("keeps Code selection actions in the native context menu with their current model owner", async () => {
    const source = "const answer = 42;";
    useAppStore.setState({ appMode: "code", draft: "KEEP_MAIN", editorTabs: [{ id: "ask-menu", path: "ask.ts", content: source, original: source, loading: false }], activeTabPath: "ask.ts" });
    const { container } = render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.select(editor, { target: { selectionStart: 6, selectionEnd: 12 } });
    const action = editorMocks.actions.find(item => item.id === "workbench.action.chat.attachSelection")!;
    expect(action).toMatchObject({ precondition: "editorHasSelection", contextMenuGroupId: "1_chat" });
    expect(editorMocks.contentWidgets).toEqual([]);
    expect(container.querySelector(".mc-editor-selection-action")).toBeNull();
    const invoke = (modelPath: string) => action.run({ getSelection: () => ({ startLineNumber: 1, startColumn: 7, endLineNumber: 1, endColumn: 13 }), getModel: () => ({ uri: { path: modelPath }, getValueInRange: () => "answer" }) });
    act(() => invoke("/another-workspace/ask.ts"));
    expect(useAppStore.getState().sideChatPendingContext).toBeNull();
    act(() => invoke("/C:/projects/demo/ask.ts"));
    expect(useAppStore.getState().sideChatPendingContext).toMatchObject({ text: "answer", source: "ask.ts", workspaceRoot: "C:\\projects\\demo" });
    expect(useAppStore.getState().draft).toBe("KEEP_MAIN");
  });

  it("activates the existing gotoLine command from the status and suppresses unsupported actions", async () => {
    const source = "dirty first\nsecond";
    useAppStore.setState({ editorTabs: [{ id: "status-goto", path: "goto.txt", content: source, original: "original", loading: false }], activeTabPath: "goto.txt" });
    const { container } = render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: /跳转到行\/列/ }));
    expect(editorMocks.trigger).toHaveBeenCalledOnce();
    expect(editorMocks.trigger).toHaveBeenCalledWith("minicode.editor-action", "editor.action.gotoLine", {});
    expect(document.activeElement).toBe(editor);
    editorMocks.gotoLineSupported = false;
    fireEvent.select(editor, { target: { selectionStart: 1, selectionEnd: 1 } });
    expect(screen.queryByRole("button", { name: /跳转到行\/列/ })).toBeNull();
    expect(container.querySelector("span.mc-editor-status-cursor")).toBeTruthy();
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: source, original: "original" });
  });

  it("F150: triggers definition and references from rebindable file shortcuts", async () => {
    const source = "const answer = 42;";
    useAppStore.setState({ editorTabs: [{ id: "shortcut-def", path: "src/def.ts", content: source, original: source, loading: false }], activeTabPath: "src/def.ts" });
    render(<EditorPanel />);
    const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.keyDown(editor, { key: "F12", code: "F12" });
    expect(editorMocks.trigger).toHaveBeenCalledWith("minicode.editor-action", "editor.action.revealDefinition", {});
    fireEvent.keyDown(editor, { key: "F12", code: "F12", shiftKey: true });
    expect(editorMocks.trigger).toHaveBeenCalledWith("minicode.editor-action", "editor.action.referenceSearch.trigger", {});
    editorMocks.trigger.mockClear();
    act(() => useAppStore.setState({ shortcutBindings: { ...getDefaultShortcutBindings(), "file.goToDefinition": ["F8"], "file.findReferences": [] } }));
    fireEvent.keyDown(editor, { key: "F12", code: "F12" });
    expect(editorMocks.trigger).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "F8", code: "F8" });
    expect(editorMocks.trigger).toHaveBeenCalledWith("minicode.editor-action", "editor.action.revealDefinition", {});
  });

  it("opens sibling folders and files from breadcrumbs, restores Escape focus, and preserves a dirty buffer and selection", async () => {
    const root = "/workspace/breadcrumb";
    const source = "dirty App buffer";
    const owner = { session_id: "breadcrumb-session", conversation_id: "breadcrumb-owner", environment_id: "breadcrumb-environment", path_uri: `file://${root}/src/components/App.tsx` };
    vi.mocked(listWorkspaceTree).mockImplementation(async (_root, directory) => ({ name: directory ?? ".", path: directory ?? ".", is_dir: true, children: directory === "src" ? [{ name: "components", path: "src/components", is_dir: true }] : directory === "src/components" ? [
      { name: "App.tsx", path: "src/components/App.tsx", is_dir: false },
      { name: "Button.tsx", path: "src/components/Button.tsx", is_dir: false },
    ] : [] }));
    vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "src/components/Button.tsx", content: "export const Button = 1;", content_hash: "button-source" });
    useAppStore.setState({ appMode: "code", workingDirectory: root, editorTabs: [{ id: "breadcrumb-app", path: "src/components/App.tsx", content: source, original: "original App", workspaceOwner: owner, loading: false }], activeTabPath: "src/components/App.tsx" });
    render(<EditorPanel />);
    let editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
    const segment = within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "components", exact: true });
    act(() => segment.focus());
    fireEvent.keyDown(segment, { key: "Enter" });
    const directory = await screen.findByRole("treeitem", { name: "components", exact: true });
    fireEvent.keyDown(directory, { key: "Escape" });
    expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
    expect(document.activeElement).toBe(segment);
    fireEvent.keyDown(segment, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("treeitem", { name: "components", exact: true }), { key: "ArrowRight" });
    await screen.findByRole("treeitem", { name: "Button.tsx", exact: true });
    expect(vi.mocked(listWorkspaceTree)).toHaveBeenCalledWith(root, "src/components", { session_id: owner.session_id, conversation_id: owner.conversation_id, environment_id: owner.environment_id });
    fireEvent.keyDown(screen.getByRole("tree", { name: "文件路径" }), { key: "End" });
    fireEvent.keyDown(screen.getByRole("treeitem", { name: "Button.tsx", exact: true }), { key: "Enter" });
    await waitFor(() => expect(useAppStore.getState().activeTabPath).toBe("src/components/Button.tsx"));
    expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
    expect(useAppStore.getState().editorTabs.find((tab) => tab.id === "breadcrumb-app")).toMatchObject({ content: source, original: "original App" });
    fireEvent.click(screen.getByRole("tab", { name: "App.tsx", exact: true }));
    editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    await waitFor(() => expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 7]));
  });

  describe("breadcrumb parent and focus regressions", () => {
    const pointerClick = (target: HTMLElement) => {
      fireEvent.pointerDown(target, { pointerType: "mouse", button: 0 });
      fireEvent.mouseDown(target, { button: 0 });
      // jsdom does not perform the browser's mousedown default focus action.
      act(() => target.focus());
      fireEvent.pointerUp(target, { pointerType: "mouse", button: 0 });
      fireEvent.mouseUp(target, { button: 0 });
      fireEvent.click(target, { button: 0 });
    };
    const seedFocusFixture = () => {
      const root = "/workspace/switch-breadcrumb";
      const path = "src/components/App.tsx";
      const source = "dirty App buffer";
      vi.mocked(listWorkspaceTree).mockImplementation(async (_root, directory) => ({
        name: directory ?? ".", path: directory ?? ".", is_dir: true,
        children: directory === "." ? [{ name: "src", path: "src", is_dir: true }]
          : directory === "src" ? [{ name: "components", path: "src/components", is_dir: true }]
            : directory === "src/components" ? [
              { name: "App.tsx", path, is_dir: false },
              { name: "Button.tsx", path: "src/components/Button.tsx", is_dir: false },
            ] : [],
      }));
      useAppStore.setState({ appMode: "code", workingDirectory: root, editorExplorerOpen: false,
        draft: "KEEP_BREADCRUMB_FOCUS_DRAFT", editorTabs: [{ id: "switch-app", path, content: source, original: "original App", loading: false }],
        activeTabPath: path });
      return { path, source };
    };

    it.each([
      { root: "/workspace/root-breadcrumb", absoluteRoot: "/workspace/root-breadcrumb", path: "README.md", segment: "README.md" },
      { root: "/workspace/root-breadcrumb", absoluteRoot: "/workspace/root-breadcrumb", path: "src/components/App.tsx", segment: "src" },
      { root: "/workspace/root-breadcrumb", absoluteRoot: "/workspace/root-breadcrumb", path: "中文目录/components/App.tsx", segment: "中文目录" },
      { root: "/workspace/root-breadcrumb", absoluteRoot: "/workspace/root-breadcrumb", path: "a/components/App.tsx", segment: "a" },
      { root: "/", absoluteRoot: "/", path: "README.md", segment: "README.md" },
      { root: "C:\\", absoluteRoot: "C:/", path: "README.md", segment: "README.md" },
      { root: "C:\\projects\\root-breadcrumb", absoluteRoot: "C:/projects/root-breadcrumb", path: "src/components/App.tsx", segment: "src" },
      { root: "\\\\server\\share", absoluteRoot: "//server/share", path: "README.md", segment: "README.md" },
      { root: "\\\\server\\share\\project", absoluteRoot: "//server/share/project", path: "src/components/App.tsx", segment: "src" },
    ])("lists root siblings for $segment in $root without requesting a truncated name", async ({ root, absoluteRoot, path, segment }) => {
      const source = "dirty root buffer";
      const owner = { session_id: "root-session", conversation_id: "root-owner", environment_id: "root-environment", path_uri: "file:///old-file-uri.ts" };
      const requestOwner = { session_id: owner.session_id, conversation_id: owner.conversation_id, environment_id: owner.environment_id };
      const prefix = absoluteRoot.replace(/\/+$/, "");
      vi.mocked(listWorkspaceTree).mockImplementation(async (_root, directory) => ({
        name: directory ?? ".", path: directory ?? ".", is_dir: true,
        children: directory === "." ? [
          { name: segment, path: `${prefix}/${segment}`, is_dir: segment !== "README.md" },
          { name: "README.m", path: `${prefix}/README.m`, is_dir: true },
          { name: "sr", path: `${prefix}/sr`, is_dir: true },
          { name: "sibling.ts", path: `${prefix}/sibling.ts`, is_dir: false },
          { name: "workspace-root", path: absoluteRoot, is_dir: true },
          { name: "too-deep.ts", path: `${prefix}/nested/too-deep.ts`, is_dir: false },
          { name: "outside.ts", path: "/another-workspace/outside.ts", is_dir: false },
        ] : [{ name: "wrong-truncated-directory.ts", path: `${directory}/wrong-truncated-directory.ts`, is_dir: false }],
      }));
      vi.mocked(readWorkspaceFile).mockResolvedValue({ path: "sibling.ts", content: "root sibling", content_hash: "root-sibling" });
      const originalOpen = useAppStore.getState().openEditorFile;
      const open = vi.fn(originalOpen);
      useAppStore.setState({ appMode: "code", workingDirectory: root, editorExplorerOpen: false,
        draft: "KEEP_ROOT_BREADCRUMB_DRAFT", openEditorFile: open,
        editorTabs: [{ id: "root-app", path, content: source, original: "original root", workspaceOwner: owner, loading: false }], activeTabPath: path });
      try {
        render(<EditorPanel />);
        const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
        fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
        pointerClick(within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: segment, exact: true }));
        const sibling = await screen.findByRole("treeitem", { name: "sibling.ts", exact: true });
        const pickerCalls = vi.mocked(listWorkspaceTree).mock.calls.filter(([, , request]) => request?.environment_id === owner.environment_id);
        expect(pickerCalls).toEqual([[root, ".", requestOwner]]);
        expect(screen.queryByRole("treeitem", { name: "wrong-truncated-directory.ts" })).toBeNull();
        expect(screen.queryByRole("treeitem", { name: "workspace-root" })).toBeNull();
        expect(screen.queryByRole("treeitem", { name: "too-deep.ts" })).toBeNull();
        expect(screen.queryByRole("treeitem", { name: "outside.ts" })).toBeNull();
        pointerClick(sibling);
        expect(open).toHaveBeenCalledWith("sibling.ts", "sibling.ts", { exact: true, workspaceOwner: requestOwner });
        await waitFor(() => expect(useAppStore.getState().activeTabPath).toBe("sibling.ts"));
        expect(useAppStore.getState().editorTabs.find((tab) => tab.id === "root-app"))
          .toMatchObject({ content: source, original: "original root", workspaceOwner: owner });
        expect(useAppStore.getState().draft).toBe("KEEP_ROOT_BREADCRUMB_DRAFT");
        expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      } finally { useAppStore.setState({ openEditorFile: originalOpen }); }
    });

    it.each([
      ["App.tsx", "components", "ArrowRight"],
      ["components", "App.tsx", "ArrowLeft"],
    ])("restores a connected trigger after pointer switching from %s to %s", async (first, second, direction) => {
      const { source } = seedFocusFixture();
      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
      act(() => editor.focus());
      const nav = within(screen.getByRole("navigation", { name: "文件路径" }));
      const firstTrigger = nav.getByRole("button", { name: first, exact: true });
      const secondTrigger = nav.getByRole("button", { name: second, exact: true });
      pointerClick(firstTrigger);
      const oldRow = await screen.findByRole("treeitem", { name: first, exact: true });
      await waitFor(() => expect(document.activeElement).toBe(oldRow));
      pointerClick(secondTrigger);
      const newRow = await screen.findByRole("treeitem", { name: second, exact: true });
      await waitFor(() => expect(document.activeElement).toBe(newRow));
      expect(oldRow.isConnected).toBe(false);
      fireEvent.keyDown(newRow, { key: "Escape" });
      expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
      expect(secondTrigger.isConnected).toBe(true);
      expect(document.activeElement).toBe(secondTrigger);
      fireEvent.keyDown(secondTrigger, { key: direction });
      expect(document.activeElement).toBe(firstTrigger);
      fireEvent.keyDown(firstTrigger, { key: "ArrowDown" });
      fireEvent.keyDown(await screen.findByRole("treeitem", { name: first, exact: true }), { key: "Escape" });
      expect(document.activeElement).toBe(firstTrigger);
      expect([editor.value, editor.selectionStart, editor.selectionEnd]).toEqual([source, 2, 7]);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: source, original: "original App" });
      expect(useAppStore.getState().draft).toBe("KEEP_BREADCRUMB_FOCUS_DRAFT");
      expect(readWorkspaceFile).not.toHaveBeenCalled();
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    });

    it("keeps the root directory failure visible and preserves the dirty editor on Escape", async () => {
      const { source } = seedFocusFixture();
      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
      act(() => editor.focus());
      vi.mocked(listWorkspaceTree).mockRejectedValue(new Error("Root directory permission denied"));
      pointerClick(within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "src", exact: true }));
      expect((await screen.findByRole("alert")).textContent).toBe("Root directory permission denied");
      expect(listWorkspaceTree).toHaveBeenLastCalledWith("/workspace/switch-breadcrumb", ".", undefined);
      fireEvent.keyDown(screen.getByRole("tree", { name: "文件路径" }), { key: "Escape" });
      expect(document.activeElement).toBe(editor);
      expect([editor.value, editor.selectionStart, editor.selectionEnd]).toEqual([source, 2, 7]);
      expect(useAppStore.getState().draft).toBe("KEEP_BREADCRUMB_FOCUS_DRAFT");
      expect(readWorkspaceFile).not.toHaveBeenCalled();
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    });

    it.each(["Enter", "ArrowDown"])("restores the keyboard trigger opened with %s", async (key) => {
      seedFocusFixture();
      render(<EditorPanel />);
      await screen.findByTestId("monaco-editor");
      const trigger = within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "App.tsx", exact: true });
      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key });
      fireEvent.keyDown(await screen.findByRole("treeitem", { name: "App.tsx", exact: true }), { key: "Escape" });
      expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });

    it("preserves the editor return target on first pointer open and same-segment toggle", async () => {
      const { source } = seedFocusFixture();
      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
      act(() => editor.focus());
      const trigger = within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "App.tsx", exact: true });
      pointerClick(trigger);
      await screen.findByRole("treeitem", { name: "App.tsx", exact: true });
      pointerClick(trigger);
      expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
      expect(document.activeElement).toBe(editor);
      pointerClick(trigger);
      fireEvent.keyDown(await screen.findByRole("treeitem", { name: "App.tsx", exact: true }), { key: "Escape" });
      expect(document.activeElement).toBe(editor);
      expect([editor.value, editor.selectionStart, editor.selectionEnd]).toEqual([source, 2, 7]);
    });

    it.each(["pointer", "Tab"])("leaves external %s focus in place when dismissing the picker", async (input) => {
      seedFocusFixture();
      render(<><button>Outside breadcrumb</button><EditorPanel /></>);
      await screen.findByTestId("monaco-editor");
      const trigger = within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "App.tsx", exact: true });
      pointerClick(trigger);
      const row = await screen.findByRole("treeitem", { name: "App.tsx", exact: true });
      const outside = screen.getByRole("button", { name: "Outside breadcrumb" });
      if (input === "pointer") pointerClick(outside);
      else { fireEvent.keyDown(row, { key: "Tab" }); act(() => outside.focus()); }
      expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
      expect(document.activeElement).toBe(outside);
      expect(useAppStore.getState().draft).toBe("KEEP_BREADCRUMB_FOCUS_DRAFT");
    });

    it("dismisses after document focus is lost without an external focusin or focus restoration", async () => {
      const { source } = seedFocusFixture();
      render(<EditorPanel />);
      const editor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
      fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
      act(() => editor.focus());
      pointerClick(within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "App.tsx", exact: true }));
      const row = await screen.findByRole("treeitem", { name: "App.tsx", exact: true });
      await waitFor(() => expect(document.activeElement).toBe(row));
      act(() => row.blur());
      expect(document.activeElement).toBe(document.body);
      await waitFor(() => expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull());
      expect(document.activeElement).toBe(document.body);
      expect([editor.value, editor.selectionStart, editor.selectionEnd]).toEqual([source, 2, 7]);
      expect(useAppStore.getState().draft).toBe("KEEP_BREADCRUMB_FOCUS_DRAFT");
    });

    it("closes on owner changes without restoring a previous owner's focus", async () => {
      seedFocusFixture();
      render(<><button>Previous owner trigger</button><EditorPanel /></>);
      await screen.findByTestId("monaco-editor");
      const outside = screen.getByRole("button", { name: "Previous owner trigger" });
      act(() => outside.focus());
      pointerClick(within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "App.tsx", exact: true }));
      const row = await screen.findByRole("treeitem", { name: "App.tsx", exact: true });
      await waitFor(() => expect(document.activeElement).toBe(row));
      act(() => useAppStore.setState({ conversationId: "next-breadcrumb-owner" }));
      expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
      expect(row.isConnected).toBe(false);
      expect(document.activeElement).not.toBe(outside);
      expect(useAppStore.getState().draft).toBe("KEEP_BREADCRUMB_FOCUS_DRAFT");
    });
  });

  it("discards an in-flight breadcrumb directory result after its workspace or owner changes", async () => {
    let resolveDirectory!: (tree: Awaited<ReturnType<typeof listWorkspaceTree>>) => void;
    vi.mocked(listWorkspaceTree).mockImplementation(async (_root, directory) => directory === "src"
      ? new Promise((resolve) => { resolveDirectory = resolve; })
      : { name: "root", path: ".", is_dir: true, children: [] });
    useAppStore.setState({ appMode: "code", workingDirectory: "/workspace/owner-A", conversationId: "owner-A", editorTabs: [{ id: "owner-A-file", path: "src/App.tsx", content: "A dirty", original: "A", loading: false }], activeTabPath: "src/App.tsx" });
    render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    fireEvent.click(within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name: "App.tsx", exact: true }));
    await waitFor(() => expect(resolveDirectory).toBeTypeOf("function"));
    act(() => useAppStore.setState({ workingDirectory: "/workspace/owner-B", conversationId: "owner-B", editorTabs: [{ id: "owner-B-file", path: "src/App.tsx", content: "B dirty", original: "B", loading: false }], activeTabPath: "src/App.tsx" }));
    await act(async () => { resolveDirectory({ name: "src", path: "src", is_dir: true, children: [{ name: "A-only.ts", path: "src/A-only.ts", is_dir: false }] }); });
    expect(screen.queryByRole("tree", { name: "文件路径" })).toBeNull();
    expect(screen.queryByText("A-only.ts")).toBeNull();
    expect(useAppStore.getState().editorTabs[0].content).toBe("B dirty");
  });

  it("keeps paths outside the current workspace and registered settings files display-only", async () => {
    useAppStore.setState({ appMode: "code", workingDirectory: "/workspace/safe-root", editorTabs: [{ id: "outside-file", path: "/outside/private.txt", content: "private", original: "private", loading: false }], activeTabPath: "/outside/private.txt" });
    const { rerender } = render(<EditorPanel />);
    await screen.findByTestId("monaco-editor");
    expect(within(screen.getByRole("navigation", { name: "文件路径" })).queryAllByRole("button")).toHaveLength(0);
    vi.mocked(registeredSettingsEditorOwner).mockReturnValue({ session_id: "settings-session", conversation_id: "", path_uri: "file:///workspace/safe-root/config.toml" });
    act(() => useAppStore.setState({ editorTabs: [{ id: "settings-file", path: "config.toml", content: "config", original: "config", loading: false }], activeTabPath: "config.toml" }));
    rerender(<EditorPanel />);
    expect(within(screen.getByRole("navigation", { name: "文件路径" })).queryAllByRole("button")).toHaveLength(0);
    expect(vi.mocked(listWorkspaceTree).mock.calls.every(([root, directory]) => root === "/workspace/safe-root" && directory === ".")).toBe(true);
  });

  it("uses connected tabs and the pinned compact path row only in the Code workbench", async () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(process.cwd(), "src/panels/EditorChrome.css"), "utf8");
    document.head.appendChild(style);
    try {
      useAppStore.setState({ appMode: "code", editorTabs: [{ id: "code-chrome", path: "src/App.tsx", content: "const App = 1;", original: "original", loading: false }], activeTabPath: "src/App.tsx" });
      const { container } = render(<EditorPanel />);
      await screen.findByTestId("monaco-editor");
      const tab = container.querySelector<HTMLElement>(".editor-tab")!;
      const toolbar = container.querySelector<HTMLElement>(".mc-editor-toolbar")!;
      const capsule = container.querySelector<HTMLElement>(".mc-editor-breadcrumb-capsule")!;
      expect(getComputedStyle(tab.closest(".mc-editor-panel")!).getPropertyValue("--mc-code-tab-h")).toBe("31px");
      expect(getComputedStyle(tab).borderRadius).toBe("4px");
      expect(tab.querySelector(".mc-editor-connected-tab-fill")).toBeTruthy();
      expect([getComputedStyle(toolbar).height, getComputedStyle(toolbar).padding]).toEqual(["22px", "0px"]);
      expect([getComputedStyle(capsule).height, getComputedStyle(capsule).borderRadius, getComputedStyle(capsule).boxShadow, getComputedStyle(capsule).backdropFilter]).toEqual(["22px", "0px", "none", "none"]);
      expect(container.querySelector(".mc-editor-title-actions .mc-editor-actions")).toBeTruthy();
      act(() => useAppStore.setState({ appMode: "chat" }));
      expect([getComputedStyle(tab).height, getComputedStyle(tab).borderRadius]).toEqual(["32px", "10px"]);
      expect(tab.querySelector(".mc-editor-connected-tab-fill")).toBeNull();
      expect([getComputedStyle(capsule).height, getComputedStyle(capsule).borderRadius]).toEqual(["32px", "9999px"]);
      expect(container.querySelector(".mc-editor-title-actions")).toBeNull();
    } finally { style.remove(); }
  });

  describe("FE-EDITOR tab close contracts", () => {
    const root = "/tabs-contract";
    const owner = { session_id: "tabs-session", conversation_id: "tabs-main", environment_id: "tabs-environment", path_uri: "file:///tabs-contract/a.ts" };
    const tab = (path: string, extra: Partial<EditorTab> = {}): EditorTab => ({
      id: `tabs-${path}`, path, content: `disk-${path}`, original: `disk-${path}`, contentHash: `hash-${path}`,
      loading: false, recoveryPending: false, error: null, workspaceOwner: { ...owner, path_uri: `file://${root}/${path}` }, ...extra,
    });
    const setup = async (tabs = [tab("a.ts", { content: "alpha beta gamma" })], active = tabs[0].path) => {
      editorMocks.realDialogs = true;
      // These tests select the platform after module initialization.
      useAppStore.setState({ shortcutBindings: getDefaultShortcutBindings(), shortcutKeymap: [] });
      useAppStore.setState({ workingDirectory: root, editorTabs: tabs, activeTabPath: active, activeEditorPath: active,
        conversationId: "tabs-main", draft: "TABS_MAIN_DRAFT", workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, formatOnSave: false } });
      useAppStore.getState().ensureSideChat("tabs-side", { workspaceRoot: root, permissionMode: "confirm", parentConversationId: "tabs-main" });
      useAppStore.getState().setSideChatDraft("tabs-side", "TABS_SIDE_DRAFT");
      render(<EditorPanel />);
      return await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    };
    const draftsPreserved = () => {
      expect(useAppStore.getState().draft).toBe("TABS_MAIN_DRAFT");
      expect(useAppStore.getState().sideChats["tabs-side"]).toMatchObject({ draft: "TABS_SIDE_DRAFT", parentConversationId: "tabs-main" });
    };
    const contextAction = (path: string, action: string) => {
      fireEvent.contextMenu(screen.getByRole("tab", { name: path }), { clientX: 60, clientY: 50 });
      fireEvent.click(screen.getByRole("menuitem", { name: action, exact: true }));
    };
    const close = (via: "button" | "middle" | "menu", path = "a.ts") => {
      if (via === "button") fireEvent.click(screen.getByRole("button", { name: `关闭 ${path}`, exact: true }));
      else if (via === "middle") fireEvent(screen.getByRole("tab", { name: path }), new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
      else contextAction(path, "关闭标签页");
    };

    it.each(["button", "middle", "menu"] as const)("offers real Save/Discard/Cancel and waits for the guarded save from %s", async (via) => {
      let finish!: (result: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const editor = await setup();
      fireEvent.select(editor, { target: { selectionStart: 6, selectionEnd: 10 } });
      const original = useAppStore.getState().editorTabs[0];
      close(via);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getAllByRole("button").map(button => button.textContent)).toEqual(["取消", "放弃", "保存"]);
      expect(dialog.getAttribute("aria-label")).toBe("要保存对 a.ts 的更改吗？");
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "保存", exact: true }));
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1));
      expect(compareWriteWorkspaceFile).toHaveBeenCalledWith("a.ts", "hash-a.ts", "alpha beta gamma", root, owner);
      expect(useAppStore.getState().editorTabs).toEqual([original]);
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([6, 10]);
      await act(async () => finish({ ok: true, file: { path: "a.ts", content: original.content, content_hash: "saved-a", ...owner } }));
      await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(0));
      expect(readWorkspaceFile).not.toHaveBeenCalled();
      draftsPreserved();
    });

    it.each(["取消", "Escape", "放弃"] as const)("keeps dismissal distinct from discard without writing: %s", async (action) => {
      const editor = await setup();
      fireEvent.select(editor, { target: { selectionStart: 3, selectionEnd: 8 } });
      const original = useAppStore.getState().editorTabs[0];
      const opener = screen.getByRole("button", { name: "关闭 a.ts", exact: true });
      opener.focus();
      fireEvent.click(opener);
      const dialog = await screen.findByRole("dialog");
      if (action === "Escape") fireEvent.keyDown(dialog, { key: "Escape" });
      else fireEvent.click(within(dialog).getByRole("button", { name: action, exact: true }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      if (action === "放弃") await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(0));
      else {
        expect(useAppStore.getState().editorTabs).toEqual([original]);
        expect([editor.selectionStart, editor.selectionEnd]).toEqual([3, 8]);
        expect(document.activeElement).toBe(opener);
      }
      draftsPreserved();
    });

    it.each(["conflict", "failure", "throw"] as const)("retains the dirty tab and selection after save %s", async (failure) => {
      if (failure === "throw") vi.mocked(compareWriteWorkspaceFile).mockRejectedValueOnce(new Error("disk unavailable"));
      else vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({ ok: false, conflict: failure === "conflict", message: "disk unavailable" });
      const editor = await setup();
      fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 7 } });
      close("button");
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "保存", exact: true }));
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1));
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: "tabs-a.ts", content: "alpha beta gamma", original: "disk-a.ts", contentHash: "hash-a.ts", workspaceOwner: owner });
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 7]);
      if (failure === "conflict") expect(useAppStore.getState().editorTabs[0].externalChanged).toBe(true);
      expect(pushToast).toHaveBeenCalled();
      draftsPreserved();
    });

    it.each(["content", "tab identity", "owner", "workspace"] as const)("rejects an old dialog after its %s changes", async (change) => {
      await setup();
      if (change === "workspace") vi.mocked(readWorkspaceFile).mockImplementation(() => new Promise(() => {}));
      close("button");
      const dialog = await screen.findByRole("dialog");
      act(() => {
        if (change === "workspace") {
          useAppStore.getState().setWorkingDirectory("/tabs-other");
          useAppStore.setState({ editorTabs: [tab("a.ts", { id: "other-a", content: "other draft" })], activeTabPath: "a.ts" });
        } else if (change === "content") useAppStore.getState().updateTabContent("a.ts", "newer draft");
        else useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(item => ({ ...item,
          ...(change === "tab identity" ? { id: "replacement-a", content: "replacement draft" } : { workspaceOwner: { ...owner, environment_id: "new-environment" } }),
        })) }));
      });
      const current = useAppStore.getState().editorTabs[0];
      fireEvent.click(within(dialog).getByRole("button", { name: "保存", exact: true }));
      await settleEditorTimers();
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      expect(useAppStore.getState().editorTabs).toEqual([current]);
      draftsPreserved();
    });

    it.each(["content", "tab identity", "owner", "workspace"] as const)("keeps the current buffer when %s changes while Save is pending", async (change) => {
      let finish!: (result: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup();
      close("menu");
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "保存", exact: true }));
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1));
      if (change === "workspace") vi.mocked(readWorkspaceFile).mockImplementation(() => new Promise(() => {}));
      act(() => {
        if (change === "content") useAppStore.getState().updateTabContent("a.ts", "newer draft during save");
        else if (change === "workspace") {
          useAppStore.getState().setWorkingDirectory("/tabs-other");
          useAppStore.setState({ editorTabs: [tab("a.ts", { id: "other-a", content: "other draft" })], activeTabPath: "a.ts" });
        } else useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(item => ({ ...item,
          ...(change === "tab identity" ? { id: "replacement-a", content: "replacement draft" } : { workspaceOwner: { ...owner, environment_id: "new-environment" } }),
        })) }));
      });
      const current = useAppStore.getState().editorTabs[0];
      await act(async () => finish({ ok: true, file: { path: "a.ts", content: "alpha beta gamma", content_hash: "saved-a", ...owner } }));
      expect(useAppStore.getState().editorTabs).toHaveLength(1);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: current.id, content: current.content, workspaceOwner: current.workspaceOwner });
      if (change === "content") expect(useAppStore.getState().editorTabs[0].original).toBe("alpha beta gamma");
      else expect(useAppStore.getState().editorTabs[0].original).toBe(current.original);
      expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1);
      draftsPreserved();
    });

    it.each(["cancel", "save failure"] as const)("stops a bulk close after %s and retains later tabs", async (outcome) => {
      await setup([tab("a.ts", { content: "draft-a" }), tab("b.ts", { content: "draft-b" })]);
      vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({ ok: false, conflict: false, message: "write failed" });
      contextAction("a.ts", "关闭所有标签页");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: outcome === "cancel" ? "取消" : "保存", exact: true }));
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["a.ts", "b.ts"]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(outcome === "cancel" ? 0 : 1);
      draftsPreserved();
    });

    it.each(["readOnly", "loading", "error", "largeFile"] as const)("does not offer a fake Save action for an unavailable dirty tab: %s", async (flag) => {
      editorMocks.realDialogs = true;
      if (flag === "loading") vi.mocked(readWorkspaceFile).mockImplementation(() => new Promise(() => {}));
      const unavailable = tab("blocked.ts", { content: "recovery draft", draftRestorePending: flag === "loading", [flag]: flag === "error" ? "load failed" : true });
      useAppStore.setState({ workingDirectory: root, editorTabs: [unavailable], activeTabPath: unavailable.path, activeEditorPath: unavailable.path });
      render(<EditorPanel />);
      close("button", unavailable.path);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("button", { name: "保存", exact: true })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "取消", exact: true }));
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs[0].content).toBe("recovery draft");
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    });

    it("turns the pinned main action into accessible Unpin while preserving the dirty buffer", async () => {
      const original = tab("a.ts", { pinned: true, content: "pinned draft" });
      const editor = await setup([original, tab("b.ts")]);
      fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 5 } });
      const unpin = screen.getByRole("button", { name: "取消固定标签 a.ts", exact: true });
      expect(unpin.querySelector(".editor-tab-dirty")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "关闭 a.ts", exact: true })).toBeNull();
      fireEvent.click(unpin);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ ...original, pinned: false, preview: false });
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
      expect(screen.getByRole("button", { name: "关闭 a.ts", exact: true })).toBeTruthy();
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      draftsPreserved();
    });

    it.each([false, true])("protects a pinned tab from ordinary middle click and renderer close commands (dirty=%s)", async (dirty) => {
      const original = tab("a.ts", { pinned: true, ...(dirty ? { content: "pinned draft" } : {}) });
      await setup([original, tab("b.ts")]);
      close("middle");
      act(() => window.dispatchEvent(new Event("editor:close-tab")));
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs[0]).toBe(original);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      draftsPreserved();
    });

    it.each(["关闭所有标签页", "关闭其他标签页", "关闭右侧标签页"])("ordinary bulk action protects every pinned tab: %s", async (action) => {
      const first = tab("a.ts", { pinned: true, content: "pinned draft" });
      const second = tab("b.ts", { pinned: true });
      await setup([first, second, tab("c.ts"), tab("d.ts")], "c.ts");
      contextAction(action === "关闭右侧标签页" ? "a.ts" : "c.ts", action);
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs.slice(0, 2)).toEqual([first, second]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      draftsPreserved();
    });

    it("allows explicit context close of a pinned dirty tab through the same three choices", async () => {
      const original = tab("a.ts", { pinned: true, content: "pinned draft" });
      await setup([original, tab("b.ts")]);
      close("menu");
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getAllByRole("button")).toHaveLength(3);
      fireEvent.click(within(dialog).getByRole("button", { name: "放弃", exact: true }));
      await waitFor(() => expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["b.ts"]));
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      draftsPreserved();
    });

    it("keeps a context preview before Close Others even if a later dirty close is cancelled", async () => {
      await setup([tab("b.ts"), tab("a.ts", { preview: true }), tab("dirty.ts", { content: "dirty draft" })], "b.ts");
      contextAction("a.ts", "关闭其他标签页");
      const dialog = await screen.findByRole("dialog");
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["a.ts", "dirty.ts"]);
      expect(useAppStore.getState().editorTabs[0].preview).toBe(false);
      expect(useAppStore.getState().editorTabs[0].pinned).toBeUndefined();
      fireEvent.click(within(dialog).getByRole("button", { name: "取消", exact: true }));
      await settleEditorTimers();
      act(() => useAppStore.getState().openEditorTab("c.ts", { preview: true }));
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["a.ts", "dirty.ts", "c.ts"]);
      draftsPreserved();
    });

    it("Close Right keeps the then-active preview rather than the inactive context target", async () => {
      await setup([tab("a.ts", { preview: true }), tab("b.ts"), tab("dirty.ts", { content: "dirty draft" })]);
      const originalA = useAppStore.getState().editorTabs[0];
      const originalB = useAppStore.getState().editorTabs[1];
      contextAction("b.ts", "关闭右侧标签页");
      const dialog = await screen.findByRole("dialog");
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ ...originalA, preview: false });
      expect(useAppStore.getState().editorTabs[1]).toBe(originalB);
      fireEvent.click(within(dialog).getByRole("button", { name: "取消", exact: true }));
      await settleEditorTimers();
      expect(useAppStore.getState().editorTabs[0].preview).toBe(false);
      expect(useAppStore.getState().editorTabs[0].pinned).toBeUndefined();
      draftsPreserved();
    });

    it.each([
      ["MacIntel", "Ctrl+Minus", "Ctrl+Shift+Minus", { key: "-", code: "Minus", ctrlKey: true }, { key: "_", code: "Minus", ctrlKey: true, shiftKey: true }],
      ["Win32", "Alt+ArrowLeft", "Alt+ArrowRight", { key: "ArrowLeft", code: "ArrowLeft", altKey: true }, { key: "ArrowRight", code: "ArrowRight", altKey: true }],
      ["Linux x86_64", "Ctrl+Alt+Minus", "Ctrl+Shift+Minus", { key: "-", code: "Minus", ctrlKey: true, altKey: true }, { key: "_", code: "Minus", ctrlKey: true, shiftKey: true }],
    ] as const)("uses the native platform history bindings and matching toolbar hints on %s", async (platform, back, forward, backEvent, forwardEvent) => {
      const previous = Object.getOwnPropertyDescriptor(navigator, "platform");
      Object.defineProperty(navigator, "platform", { configurable: true, value: platform });
      let openSpy: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const editor = await setup([tab("a.ts"), tab("b.ts")]);
        fireEvent.select(editor, { target: { selectionStart: 1, selectionEnd: 1 } });
        fireEvent.click(screen.getByRole("tab", { name: "b.ts" }));
        await settleEditorTimers();
        expect(screen.getByRole("button", { name: "返回上一位置", exact: true }).getAttribute("title")).toContain(formatShortcutForDisplay(back));
        expect(screen.getByRole("button", { name: "前进到下一位置", exact: true }).getAttribute("title")).toContain(formatShortcutForDisplay(forward));
        openSpy = vi.spyOn(useAppStore.getState(), "openEditorFile").mockImplementation(() => {});
        const backward = new KeyboardEvent("keydown", { ...backEvent, bubbles: true, cancelable: true });
        fireEvent(editor, backward);
        expect(backward.defaultPrevented).toBe(true);
        expect(openSpy).toHaveBeenLastCalledWith("a.ts", undefined, expect.objectContaining({ exact: true }));
        const onward = new KeyboardEvent("keydown", { ...forwardEvent, bubbles: true, cancelable: true });
        fireEvent(editor, onward);
        expect(onward.defaultPrevented).toBe(true);
        expect(openSpy).toHaveBeenLastCalledWith("b.ts", undefined, expect.objectContaining({ exact: true }));
        draftsPreserved();
      } finally {
        openSpy?.mockRestore();
        if (previous) Object.defineProperty(navigator, "platform", previous);
        else Reflect.deleteProperty(navigator, "platform");
      }
    });

    it("updates the navigation hints and active bindings on replacement, removal and reset without consuming typing", async () => {
      const editor = await setup([tab("a.ts"), tab("b.ts")]);
      fireEvent.select(editor, { target: { selectionStart: 1, selectionEnd: 1 } });
      fireEvent.click(screen.getByRole("tab", { name: "b.ts" }));
      await settleEditorTimers();
      const back = screen.getByRole("button", { name: "返回上一位置", exact: true });
      const fire = (key: string, code: string, mods: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", { key, code, ...mods, bubbles: true, cancelable: true });
        fireEvent(editor, event);
        return event.defaultPrevented;
      };
      const original = back.title;
      const open = vi.spyOn(useAppStore.getState(), "openEditorFile").mockImplementation(() => {});
      const update = useAppStore.getState().updateShortcutBinding;
      try {
        act(() => { update("editorNavigateBack", { type: "set", accelerator: "Ctrl+Alt+F8" }); });
        expect(back.title).toContain(formatShortcutForDisplay("Ctrl+Alt+F8"));
        expect(fire("-", "Minus", { ctrlKey: true, altKey: true })).toBe(false);
        act(() => { update("editorNavigateBack", { type: "append", accelerator: "A" }); });
        expect(fire("a", "KeyA")).toBe(false);
        expect(open).not.toHaveBeenCalled();
        act(() => { update("editorNavigateBack", { type: "clear" }); });
        expect(back.title).toBe("返回上一位置");
        expect(fire("F8", "F8", { ctrlKey: true, altKey: true })).toBe(false);
        act(() => { update("editorNavigateBack", { type: "reset" }); });
        expect(back.title).toBe(original);
        act(() => { update("editorNavigateBack", { type: "append", accelerator: "Ctrl+Alt+F8" }); });
        expect(fire("F8", "F8", { ctrlKey: true, altKey: true })).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenLastCalledWith("a.ts", undefined, expect.objectContaining({ exact: true }));
        draftsPreserved();
      } finally {
        open.mockRestore();
        act(() => { useAppStore.getState().resetShortcutBindings(); });
      }
    });

    it.each([
      ["ArrowLeft", false], ["ArrowRight", false], ["ArrowLeft", true], ["ArrowRight", true],
    ] as const)("releases macOS Option word editing to the target for %s (Shift=%s)", async (key, shiftKey) => {
      const previous = Object.getOwnPropertyDescriptor(navigator, "platform");
      Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
      try {
        const editor = await setup([tab("a.ts"), tab("b.ts")]);
        fireEvent.select(editor, { target: { selectionStart: 1, selectionEnd: 1 } });
        fireEvent.click(screen.getByRole("tab", { name: "b.ts" }));
        await settleEditorTimers();
        const current = useAppStore.getState().editorTabs;
        const event = new KeyboardEvent("keydown", { key, code: key, altKey: true, shiftKey, bubbles: true, cancelable: true });
        fireEvent(editor, event);
        expect(event.defaultPrevented).toBe(false);
        expect(useAppStore.getState().activeTabPath).toBe("b.ts");
        expect(useAppStore.getState().editorTabs).toBe(current);
        draftsPreserved();
      } finally {
        if (previous) Object.defineProperty(navigator, "platform", previous);
        else Reflect.deleteProperty(navigator, "platform");
      }
    });

    it.each([
      { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true, altKey: true },
      { key: "ArrowLeft", code: "ArrowLeft", altKey: true, metaKey: true },
      { key: "ArrowLeft", code: "ArrowLeft", altKey: true, shiftKey: true },
      { key: "-", code: "Minus", ctrlKey: true, metaKey: true },
    ])("does not hijack an extra-modifier text combination: %j", async (init) => {
      const editor = await setup();
      const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      fireEvent(editor, event);
      expect(event.defaultPrevented).toBe(false);
      expect(useAppStore.getState().activeTabPath).toBe("a.ts");
    });

    it("does not start history navigation for composing or already-consumed events", async () => {
      const previous = Object.getOwnPropertyDescriptor(navigator, "platform");
      Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
      let openSpy: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const editor = await setup([tab("a.ts"), tab("b.ts")]);
        fireEvent.select(editor, { target: { selectionStart: 1, selectionEnd: 1 } });
        fireEvent.click(screen.getByRole("tab", { name: "b.ts" }));
        await settleEditorTimers();
        openSpy = vi.spyOn(useAppStore.getState(), "openEditorFile").mockImplementation(() => {});
        for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
          const event = new KeyboardEvent("keydown", { key: "-", code: "Minus", ctrlKey: true, bubbles: true, cancelable: true, ...extra });
          fireEvent(editor, event);
          expect(event.defaultPrevented).toBe(false);
        }
        const consumed = (event: KeyboardEvent) => event.preventDefault();
        editor.addEventListener("keydown", consumed);
        fireEvent.keyDown(editor, { key: "-", code: "Minus", ctrlKey: true });
        editor.removeEventListener("keydown", consumed);
        expect(openSpy).not.toHaveBeenCalled();
        expect(useAppStore.getState().activeTabPath).toBe("b.ts");
      } finally {
        openSpy?.mockRestore();
        if (previous) Object.defineProperty(navigator, "platform", previous);
        else Reflect.deleteProperty(navigator, "platform");
      }
    });

    const dragEvent = (type: string, clientX: number, transfer = { effectAllowed: "", dropEffect: "", setData: vi.fn() }) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { clientX: { value: clientX }, dataTransfer: { value: transfer } });
      return event;
    };
    const tabRects = () => {
      const list = screen.getByRole("tablist", { name: "打开的文件" });
      for (const [index, row] of [...list.querySelectorAll<HTMLElement>(".editor-tab")].entries()) {
        vi.spyOn(row, "getBoundingClientRect").mockReturnValue({ x: index * 100, y: 0, left: index * 100, right: (index + 1) * 100, top: 0, bottom: 35, width: 100, height: 35, toJSON: () => ({}) });
      }
      vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, left: 0, right: 300, top: 0, bottom: 35, width: 300, height: 35, toJSON: () => ({}) });
      return list;
    };
    const dragTo = (source: string, clientX: number) => {
      const list = tabRects();
      const row = screen.getByRole("tab", { name: source }).closest(".editor-tab")!;
      const transfer = { effectAllowed: "", dropEffect: "", setData: vi.fn() };
      fireEvent(row, dragEvent("dragstart", 10, transfer));
      fireEvent(list, dragEvent("dragover", clientX, transfer));
      fireEvent(list, dragEvent("drop", clientX, transfer));
      fireEvent(row, dragEvent("dragend", clientX, transfer));
    };

    it("reorders the same dirty tab before the first tab and then to the end while retaining the active model", async () => {
      const tabs = [tab("a.ts"), tab("b.ts"), tab("c.ts", { content: "DIRTY_C_DRAFT" })];
      const editor = await setup(tabs);
      fireEvent.select(editor, { target: { selectionStart: 2, selectionEnd: 6 } });
      editor.scrollTop = 105;
      const modelPath = editor.getAttribute("data-model-path");
      expect(screen.getByRole("tab", { name: "c.ts" }).closest(".editor-tab")!.getAttribute("draggable")).toBe("true");
      dragTo("c.ts", 1);
      expect(useAppStore.getState().editorTabs).toEqual([tabs[2], tabs[0], tabs[1]]);
      expect(screen.getAllByRole("tab").map(item => item.getAttribute("aria-label"))).toEqual(["c.ts", "a.ts", "b.ts"]);
      dragTo("c.ts", 299);
      expect(useAppStore.getState().editorTabs).toEqual(tabs);
      expect(screen.getByTestId("monaco-editor")).toBe(editor);
      expect(editor.getAttribute("data-model-path")).toBe(modelPath);
      expect([editor.selectionStart, editor.selectionEnd, editor.scrollTop]).toEqual([2, 6, 105]);
      expect(useAppStore.getState().activeTabPath).toBe("a.ts");
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      expect(readWorkspaceFile).not.toHaveBeenCalled();
      draftsPreserved();
    });

    it("leaves normal clicks, cancelled drags, invalid external drops and action-button drags in the same order", async () => {
      const tabs = [tab("a.ts"), tab("b.ts"), tab("c.ts", { content: "DIRTY_C_DRAFT" })];
      await setup(tabs);
      fireEvent.click(screen.getByRole("tab", { name: "b.ts" }));
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
      const list = tabRects();
      const row = screen.getByRole("tab", { name: "c.ts" }).closest(".editor-tab")!;
      fireEvent(row, dragEvent("dragstart", 240));
      fireEvent(row, dragEvent("dragend", 5));
      fireEvent(list, dragEvent("drop", 5));
      const closeButton = screen.getByRole("button", { name: "关闭 c.ts", exact: true });
      const actionDrag = dragEvent("dragstart", 240);
      fireEvent(closeButton, actionDrag);
      expect(actionDrag.defaultPrevented).toBe(true);
      fireEvent(list, dragEvent("drop", 5));
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
      draftsPreserved();
    });

    it("keeps the fixed partition when ordinary and pinned tabs are dragged across its boundary", async () => {
      const tabs = [tab("p1.ts", { pinned: true }), tab("p2.ts", { pinned: true }), tab("a.ts"), tab("b.ts")];
      await setup(tabs, "a.ts");
      dragTo("b.ts", 1);
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["p1.ts", "p2.ts", "b.ts", "a.ts"]);
      dragTo("p2.ts", 399);
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["p1.ts", "p2.ts", "b.ts", "a.ts"]);
      dragTo("p2.ts", 1);
      expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["p2.ts", "p1.ts", "b.ts", "a.ts"]);
      expect(useAppStore.getState().editorTabs.map(item => Boolean(item.pinned))).toEqual([true, true, false, false]);
      expect(useAppStore.getState().activeTabPath).toBe("a.ts");
      draftsPreserved();
    });
  });

  describe("native Code text working-copy lifetime", () => {
    const root = "/native-working-copy";
    let previousPreferences: ReturnType<typeof useAppStore.getState>["workbenchPreferences"];
    const a = (extra: Partial<EditorTab> = {}): EditorTab => ({ id: "native-a", path: "a.ts", content: "submitted edit", original: "disk", contentHash: "disk-hash", loading: false, recoveryPending: false, ...extra });
    const b = (): EditorTab => ({ id: "native-b", path: "b.ts", content: "clean", original: "clean", contentHash: "b-hash", loading: false, recoveryPending: false });
    const setup = async (autoSave: "off" | "afterDelay", tab = a()) => {
      const { waitEditorDraftRecovery } = await import("../stores");
      useAppStore.setState({ workingDirectory: root }); await waitEditorDraftRecovery();
      previousPreferences = useAppStore.getState().workbenchPreferences;
      useAppStore.setState({ appMode: "code", editorExplorerOpen: false, editorTabs: [tab, b()], activeTabPath: tab.path, activeEditorPath: tab.path,
        workbenchPreferences: { ...previousPreferences, autoSave, autoSaveDelay: 1000, formatOnSave: false } });
      render(<EditorPanel />); if (!tab.loading) await screen.findByTestId("monaco-editor");
    };
    afterEach(() => { if (previousPreferences) useAppStore.setState({ workbenchPreferences: previousPreferences }); });
    const contextAction = (action: string) => {
      fireEvent.contextMenu(screen.getByRole("tab", { name: "a.ts" }));
      fireEvent.click(screen.getByRole("menuitem", { name: action, exact: true }));
    };
    const revertCommand = async () => {
      const { CommandsRegistry, ICommandService } = await import("monaco-editor/platform/commands/common/commands.js");
      const { StandaloneServices } = await import("monaco-editor/editor/standalone/browser/standaloneServices.js");
      await waitFor(() => expect(CommandsRegistry.getCommand("workbench.action.files.revert")).toBeTruthy());
      return () => StandaloneServices.get(ICommandService).executeCommand("workbench.action.files.revert");
    };

    it("closes a short-autosave input without prompting and saves the independently owned dirty copy", async () => {
      let finish!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("afterDelay"); fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(useAppStore.getState().editorTabs.map(tab => tab.path)).toEqual(["b.ts"]));
      const copy = nativeTextFileWorkingCopies.get(root, "a.ts")!;
      expect(copy.tab.id).toBe("native-a"); expect(copy.isOpen).toBe(false); expect(copy.isDirty()).toBe(true);
      expect(editorMocks.showChoice).not.toHaveBeenCalled();
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledTimes(1), { timeout: 1800 });
      expect(compareWriteWorkspaceFile).toHaveBeenCalledWith("a.ts", "disk-hash", "submitted edit", root, undefined);
      await act(async () => finish({ ok: true, file: { path: "a.ts", content: "submitted edit", content_hash: "accepted" } }));
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")).toBeUndefined(); expect(useAppStore.getState().activeTabPath).toBe("b.ts");
    });

    it("reopens the same dirty copy inactive after a closed autosave fails", async () => {
      vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({ ok: false, conflict: false, message: "write failed" });
      await setup("afterDelay"); fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(useAppStore.getState().editorTabs.map(tab => tab.path)).toEqual(["b.ts"]));
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledOnce(), { timeout: 1800 });
      expect(useAppStore.getState().editorTabs).toHaveLength(1);
      await waitFor(() => expect(useAppStore.getState().editorTabs.find(tab => tab.id === "native-a")).toMatchObject({ content: "submitted edit", original: "disk", preview: false }), { timeout: 1800 });
      expect(useAppStore.getState().activeTabPath).toBe("b.ts"); expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.hasState(5)).toBe(true);
      expect(compareWriteWorkspaceFile).toHaveBeenCalledOnce();
    });

    it("keeps text authored after submission and rejoins the same copy when reopened", async () => {
      let finish!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("afterDelay"); fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledOnce(), { timeout: 1800 });
      const copy = nativeTextFileWorkingCopies.get(root, "a.ts")!;
      act(() => copy.update({ ...copy.tab, content: "newer closed edit" }));
      await act(async () => finish({ ok: true, file: { path: "a.ts", content: "submitted edit", content_hash: "accepted" } }));
      expect(copy.tab).toMatchObject({ content: "newer closed edit", original: "submitted edit", contentHash: "accepted" }); expect(copy.isDirty()).toBe(true);
      act(() => useAppStore.getState().openEditorTab("a.ts", { activate: false }));
      expect(useAppStore.getState().editorTabs.find(tab => tab.path === "a.ts")).toMatchObject({ id: "native-a", content: "newer closed edit", original: "submitted edit" });
      expect(useAppStore.getState().activeTabPath).toBe("b.ts");
    });

    it("keeps a manually saving dirty input out of CloseSaved and prompts before CloseAll", async () => {
      let finish!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      editorMocks.showChoice.mockResolvedValue(null); await setup("off");
      act(() => window.dispatchEvent(new Event("editor:save")));
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.hasState(2)).toBe(true);
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isSaving()).toBe(false);
      contextAction("关闭已保存标签");
      await waitFor(() => expect(useAppStore.getState().editorTabs.map(tab => tab.path)).toEqual(["a.ts"]));
      expect(editorMocks.showChoice).not.toHaveBeenCalled(); contextAction("关闭所有标签页");
      await waitFor(() => expect(editorMocks.showChoice).toHaveBeenCalledOnce());
      expect(useAppStore.getState().editorTabs[0].id).toBe("native-a");
      await act(async () => finish({ ok: true, file: { path: "a.ts", content: "submitted edit", content_hash: "accepted" } }));
    });

    it("uses native short-autosave eligibility from the actual CloseSaved tab menu", async () => {
      vi.mocked(compareWriteWorkspaceFile).mockImplementation(async (path, _hash, content) => ({ ok: true, file: { path, content, content_hash: "accepted" } }));
      await setup("afterDelay"); contextAction("关闭已保存标签");
      await waitFor(() => expect(useAppStore.getState().editorTabs).toEqual([]));
      expect(editorMocks.showChoice).not.toHaveBeenCalled();
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledOnce(), { timeout: 1800 });
    });

    it("registers shared native close commands for a plain Code editor before any MultiDiff title opens", async () => {
      await setup("off");
      const { CommandsRegistry, ICommandService } = await import("monaco-editor/platform/commands/common/commands.js");
      const { StandaloneServices } = await import("monaco-editor/editor/standalone/browser/standaloneServices.js");
      await waitFor(() => expect(CommandsRegistry.getCommand("workbench.action.closeUnmodifiedEditors")).toBeTruthy());
      await act(async () => { await StandaloneServices.get(ICommandService).executeCommand("workbench.action.closeUnmodifiedEditors"); });
      expect(useAppStore.getState().editorTabs.map(tab => tab.path)).toEqual(["a.ts"]);
      editorMocks.showChoice.mockResolvedValue(null);
      await act(async () => { await StandaloneServices.get(ICommandService).executeCommand("workbench.action.closeEditorsInGroup"); });
      expect(editorMocks.showChoice).toHaveBeenCalledOnce(); expect(useAppStore.getState().editorTabs[0].id).toBe("native-a");
    });

    it("confirms the entire Code context CloseAll transaction before mutating any input", async () => {
      editorMocks.showChoice.mockResolvedValueOnce(false).mockResolvedValueOnce(null);
      vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "a.ts", content: "disk", content_hash: "disk-hash" });
      await setup("off"); act(() => useAppStore.getState().updateTabContent("b.ts", "b dirty")); contextAction("关闭所有标签页");
      await waitFor(() => expect(editorMocks.showChoice).toHaveBeenCalledTimes(2));
      expect(useAppStore.getState().editorTabs.map(tab => tab.path)).toEqual(["a.ts", "b.ts"]);
      expect(useAppStore.getState().editorTabs[0].content).toBe("disk"); expect(useAppStore.getState().editorTabs[1].content).toBe("b dirty");
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    });

    it("runs the real Revert File command through the active native group and actual disk read", async () => {
      vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "a.ts", content: "actual disk change", content_hash: "new-disk", byte_hash: "new-bytes", encoding: "utf8" });
      await setup("off"); const command = await revertCommand(); await act(async () => { await command(); });
      expect(readWorkspaceFile).toHaveBeenCalledWith("a.ts", root, undefined, undefined);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: "native-a", content: "actual disk change", original: "actual disk change", contentHash: "new-disk", byteHash: "new-bytes", encodingDirty: false });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false); expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    });
    it("force-reads a clean or readonly native text input from Revert File", async () => {
      vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "a.ts", content: "readonly disk change", content_hash: "readonly-new", read_only: true });
      await setup("off", a({ content: "disk", original: "disk", readOnly: true }));
      const command = await revertCommand(); await act(async () => { await command(); });
      expect(readWorkspaceFile).toHaveBeenCalledOnce(); expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "readonly disk change", original: "readonly disk change", readOnly: true });
    });

    it("routes the actual external-change Reload button through hard revert", async () => {
      vi.mocked(readWorkspaceFile).mockResolvedValueOnce({ path: "a.ts", content: "external disk", content_hash: "external" });
      await setup("off", a({ externalChanged: true })); fireEvent.click(screen.getByRole("button", { name: "重新加载", exact: true }));
      await waitFor(() => expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "external disk", original: "external disk", externalChanged: false }));
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false);
    });
    it("joins file-watcher reloads behind an explicit hard Revert without retiring its read epoch", async () => {
      let finish!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
      vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("off"); const command = await revertCommand(); let pending!: Promise<unknown>;
      act(() => { pending = command(); }); await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
      act(() => useAppStore.setState({ fileChanges: [{ path: "a.ts", event: "modify", sequence: 1, timestamp: 1, workspaceRoot: root }] }));
      expect(readWorkspaceFile).toHaveBeenCalledOnce();
      await act(async () => { finish({ path: "a.ts", content: "actual disk after watcher", content_hash: "actual" }); await pending; });
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "actual disk after watcher", original: "actual disk after watcher", nativeDirty: undefined });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false);
    });
    it("translates the actual Electron ENOENT invocation error to native missing-file Revert", async () => {
      vi.mocked(isDesktop).mockReturnValue(true); vi.mocked(fsReadFileInfo).mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:fs:readFile': Error: ENOENT: no such file or directory, stat '/workspace/a.ts'"));
      await setup("off"); const command = await revertCommand(); await act(async () => { await command(); });
      expect(fsReadFileInfo).toHaveBeenCalledOnce(); expect(readWorkspaceFile).not.toHaveBeenCalled();
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "submitted edit", original: "submitted edit" });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.hasState(4)).toBe(true); expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false);
    });

    it("waits for a real forced disk resolve before Discard closes its input", async () => {
      let finish!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
      vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      editorMocks.showChoice.mockResolvedValue(false); await setup("off");
      fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "submitted edit", original: "disk" });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false);
      await act(async () => finish({ path: "a.ts", content: "new disk before discard", content_hash: "discarded-disk" }));
      await waitFor(() => expect(useAppStore.getState().editorTabs.map(tab => tab.path)).toEqual(["b.ts"]));
      expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
    });

    it("restores dirty/conflict/error and retains the input when Discard cannot read the disk", async () => {
      vi.mocked(readWorkspaceFile).mockRejectedValueOnce(new ApiError(500, "disk unavailable"));
      editorMocks.showChoice.mockResolvedValue(false); await setup("off");
      const copy = nativeTextFileWorkingCopies.get(root, "a.ts")!; copy.inConflictMode = true; copy.inErrorMode = true;
      fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(pushToast).toHaveBeenCalledWith("disk unavailable", "error", 3500));
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "submitted edit", original: "disk" });
      expect(copy.isDirty()).toBe(true); expect(copy.hasState(3)).toBe(true); expect(copy.hasState(5)).toBe(true);
      expect(useAppStore.getState().editorTabs).toHaveLength(2);
    });

    it("keeps a missing file's current buffer clean/orphaned and permits a later Discard close", async () => {
      vi.mocked(readWorkspaceFile).mockRejectedValueOnce(new ApiError(404, "File not found"));
      await setup("off"); const command = await revertCommand(); await act(async () => { await command(); });
      const copy = nativeTextFileWorkingCopies.get(root, "a.ts")!;
      expect(copy.isDirty()).toBe(false); expect(copy.hasState(4)).toBe(true);
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "submitted edit", original: "submitted edit", contentHash: "disk-hash" });
      expect(pushToast).not.toHaveBeenCalled(); fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(useAppStore.getState().editorTabs.map(tab => tab.path)).toEqual(["b.ts"]));
    });

    it("preserves edits made while Revert is reading and uses the captured native saved version", async () => {
      let finish!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
      vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("off"); const command = await revertCommand(); let pending!: Promise<unknown>;
      act(() => { pending = command(); }); await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
      act(() => useAppStore.getState().updateTabContent("a.ts", "newer edit while reading"));
      await act(async () => { finish({ path: "a.ts", content: "stale disk response", content_hash: "stale" }); await pending; });
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "newer edit while reading", original: "submitted edit", contentHash: "disk-hash" });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(true);
    });

    it.each(["rename", "conversation", "owner"] as const)("rejects a Revert response after its %s owner changes", async change => {
      let finish!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
      vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("off"); const command = await revertCommand(); let pending!: Promise<unknown>;
      act(() => { pending = command(); }); await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
      act(() => {
        if (change === "rename") useAppStore.getState().renameEditorPath("a.ts", "renamed.ts", root);
        else if (change === "conversation") useAppStore.setState({ conversationId: "another-revert-owner" });
        else useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(tab => tab.path === "a.ts" ? { ...tab, workspaceOwner: { session_id: "new-session", conversation_id: "new-conversation", path_uri: `${root}/a.ts` } } : tab) }));
      });
      await act(async () => { finish({ path: "a.ts", content: "obsolete disk", content_hash: "obsolete" }); await pending; });
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path: change === "rename" ? "renamed.ts" : "a.ts", content: "submitted edit", original: "disk", contentHash: "disk-hash" });
      expect(nativeTextFileWorkingCopies.findById(root, "native-a")?.isDirty()).toBe(true);
    });

    it("keeps a pending PUT and newer edits through the native Revert saved version without a disk read", async () => {
      let finish!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("off"); act(() => window.dispatchEvent(new Event("editor:save")));
      act(() => useAppStore.getState().updateTabContent("a.ts", "newer buffer before revert"));
      const command = await revertCommand(); await act(async () => { await command(); });
      expect(readWorkspaceFile).not.toHaveBeenCalled(); expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "newer buffer before revert", original: "newer buffer before revert" });
      act(() => useAppStore.getState().updateTabContent("a.ts", "newer after revert"));
      await act(async () => finish({ ok: true, file: { path: "a.ts", content: "submitted edit", content_hash: "written", byte_hash: "written-bytes", encoding: "utf8" } }));
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "newer after revert", original: "newer buffer before revert", contentHash: "written", diskContent: "submitted edit" });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(true);
    });

    it("retires a disk Revert response when a later write starts and keeps its acknowledged buffer", async () => {
      let finishRead!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
      let finishWrite!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finishWrite = resolve; }));
      await setup("off"); const command = await revertCommand(); let pending!: Promise<unknown>;
      act(() => { pending = command(); }); await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
      act(() => { useAppStore.getState().updateTabContent("a.ts", "write after revert"); window.dispatchEvent(new Event("editor:save")); });
      await waitFor(() => expect(compareWriteWorkspaceFile).toHaveBeenCalledOnce());
      await act(async () => { finishRead({ path: "a.ts", content: "old disk", content_hash: "old-disk" }); await pending; });
      expect(useAppStore.getState().editorTabs[0].content).toBe("write after revert");
      await act(async () => finishWrite({ ok: true, file: { path: "a.ts", content: "write after revert", content_hash: "accepted-write" } }));
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "write after revert", original: "write after revert", contentHash: "accepted-write" });
    });
    it.each(["failed", "conflict"] as const)("keeps the Revert-clean buffer dirty and prompts on close after pending PUT %s", async status => {
      let finish!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("off"); act(() => window.dispatchEvent(new Event("editor:save")));
      const command = await revertCommand(); await act(async () => { await command(); });
      expect(readWorkspaceFile).not.toHaveBeenCalled(); expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false);
      await act(async () => finish({ ok: false, conflict: status === "conflict", message: "pending write failed" }));
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "submitted edit", original: "submitted edit", nativeDirty: true });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(true);
      editorMocks.showChoice.mockResolvedValueOnce(null); fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(editorMocks.showChoice).toHaveBeenCalledOnce()); expect(useAppStore.getState().editorTabs[0].id).toBe("native-a");
      vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({ ok: true, file: { path: "a.ts", content: "submitted edit", content_hash: "retry-accepted" } });
      act(() => window.dispatchEvent(new Event("editor:save")));
      await waitFor(() => expect(useAppStore.getState().editorTabs[0].contentHash).toBe("retry-accepted"));
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false); expect(useAppStore.getState().editorTabs[0].nativeDirty).not.toBe(true);
    });
    it("keeps new input dirty when an older pending PUT fails after Revert", async () => {
      let finish!: (value: Awaited<ReturnType<typeof compareWriteWorkspaceFile>>) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("off"); act(() => window.dispatchEvent(new Event("editor:save")));
      const command = await revertCommand(); await act(async () => { await command(); });
      act(() => useAppStore.getState().updateTabContent("a.ts", "new input after revert"));
      await act(async () => finish({ ok: false, conflict: false, message: "old write failed" }));
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "new input after revert", original: "submitted edit", nativeDirty: true });
      act(() => useAppStore.getState().updateTabContent("a.ts", "even newer input"));
      expect(useAppStore.getState().editorTabs[0].nativeDirty).toBeUndefined(); expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(true);
    });
    it("rejects a pending write failure after the resource session owner is replaced", async () => {
      let fail!: (error: Error) => void;
      vi.mocked(compareWriteWorkspaceFile).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      await setup("off"); act(() => window.dispatchEvent(new Event("editor:save")));
      const command = await revertCommand(); await act(async () => { await command(); });
      act(() => useAppStore.setState(current => ({ editorTabs: current.editorTabs.map(tab => tab.path === "a.ts" ? { ...tab, workspaceOwner: { session_id: "new-session", conversation_id: "new-conversation" } } : tab) })));
      await act(async () => fail(new Error("retired resource write failed")));
      expect(useAppStore.getState().editorTabs[0].nativeDirty).not.toBe(true); expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.hasState(5)).toBe(false);
    });
    it("keeps a newer accepted save clean when the older Revert GET returns afterward", async () => {
      let finishRead!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
      vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
      vi.mocked(compareWriteWorkspaceFile).mockResolvedValueOnce({ ok: true, file: { path: "a.ts", content: "new accepted write", content_hash: "accepted" } });
      await setup("off"); const command = await revertCommand(); let pending!: Promise<unknown>;
      act(() => { pending = command(); }); await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
      act(() => { useAppStore.getState().updateTabContent("a.ts", "new accepted write"); window.dispatchEvent(new Event("editor:save")); });
      await waitFor(() => expect(useAppStore.getState().editorTabs[0].contentHash).toBe("accepted"));
      await act(async () => { finishRead({ path: "a.ts", content: "old read", content_hash: "old" }); await pending; });
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "new accepted write", original: "new accepted write", contentHash: "accepted" });
      expect(nativeTextFileWorkingCopies.get(root, "a.ts")?.isDirty()).toBe(false);
    });

    it("joins the pending disk resolve while a closed input is reopened with the same identity", async () => {
      let finish!: (value: Awaited<ReturnType<typeof readWorkspaceFile>>) => void;
      vi.mocked(readWorkspaceFile).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await setup("off", a({ content: "", original: "", contentHash: undefined, loading: true }));
      await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
      const copy = nativeTextFileWorkingCopies.get(root, "a.ts")!; expect(copy.pendingResolve).toBeInstanceOf(Promise);
      fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts", exact: true }));
      await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(1)); expect(copy.isDisposed()).toBe(false);
      act(() => useAppStore.getState().openEditorTab("a.ts", { activate: false }));
      expect(useAppStore.getState().editorTabs.find(tab => tab.path === "a.ts")?.id).toBe("native-a");
      await act(async () => finish({ path: "a.ts", content: "resolved disk", content_hash: "resolved" }));
      expect(readWorkspaceFile).toHaveBeenCalledOnce(); expect(copy.pendingResolve).toBeUndefined();
      expect(useAppStore.getState().editorTabs.find(tab => tab.path === "a.ts")).toMatchObject({ id: "native-a", loading: false, content: "resolved disk", original: "resolved disk", contentHash: "resolved" });
      expect(useAppStore.getState().activeTabPath).toBe("b.ts");
    });
  });

  it("opens three Code groups with one shared dirty buffer, independent input selection and last-owner close protection", async () => {
    const { waitEditorDraftRecovery } = await import("../stores");
    useAppStore.setState({ workingDirectory: "/repo" });
    await waitEditorDraftRecovery();
    useAppStore.setState({ appMode: "code", workingDirectory: "/repo", editorExplorerOpen: false,
      editorTabs: [
        { id: "group-a", path: "a.ts", content: "const a = 1;", original: "const a = 1;", loading: false },
        { id: "group-b", path: "b.ts", content: "const b = 2;", original: "const b = 2;", loading: false },
      ], activeTabPath: "a.ts", activeEditorPath: "a.ts" });
    const view = render(<EditorPanel />);
    const first = await screen.findByTestId("monaco-editor", {}, { timeout: 5000 }) as HTMLTextAreaElement;
    fireEvent.keyDown(first, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2));
    const secondGroup = view.container.querySelector<HTMLElement>('[data-editor-group="group-2"]')!;
    const second = within(secondGroup).getByTestId("monaco-editor") as HTMLTextAreaElement;
    expect(second.dataset.modelPath).toBe(first.dataset.modelPath);
    expect(view.container.querySelector('[data-editor-group="primary"] [data-testid="monaco-editor"]')).toBe(first);
    fireEvent.change(second, { target: { value: "const unsaved = 3;" } });
    expect(first.value).toBe("const unsaved = 3;");
    fireEvent.click(within(secondGroup).getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "向下拆分编辑器" }));
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(3));
    const thirdGroup = view.container.querySelector<HTMLElement>('[data-editor-group="group-3"]')!;
    const third = within(thirdGroup).getByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.focus(third);
    act(() => useAppStore.getState().openEditorFile("b.ts", undefined, { exact: true, preview: false }));
    await waitFor(() => expect(third.dataset.modelPath).toContain("b.ts"));
    expect(first.dataset.modelPath).toContain("a.ts");
    expect(second.dataset.modelPath).toContain("a.ts");
    expect(useAppStore.getState().activeTabPath).toBe("b.ts");
    fireEvent.contextMenu(within(secondGroup).getByRole("tab", { name: "a.ts" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭所有标签页", exact: true }));
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2));
    expect(editorMocks.showChoice).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorTabs.find(tab => tab.id === "group-a")?.content).toBe("const unsaved = 3;");
    // The third group still owns a.ts as well as b.ts; closing it drops only its reference.
    fireEvent.click(within(thirdGroup).getByRole("button", { name: "关闭 a.ts" }));
    expect(editorMocks.showChoice).not.toHaveBeenCalled();
    editorMocks.showChoice.mockResolvedValue(null);
    fireEvent.click(within(view.container.querySelector<HTMLElement>('[data-editor-group="primary"]')!).getByRole("button", { name: "关闭 a.ts" }));
    await waitFor(() => expect(editorMocks.showChoice).toHaveBeenCalledOnce());
    expect(useAppStore.getState().editorTabs.find(tab => tab.id === "group-a")?.content).toBe("const unsaved = 3;");
    expect(first.isConnected).toBe(true);
  });

  it("keeps Code pinned tabs scoped to the context menu's editor group", async () => {
    const { waitEditorDraftRecovery } = await import("../stores");
    useAppStore.setState({ workingDirectory: "/group-sticky-audit" });
    await waitEditorDraftRecovery();
    useAppStore.setState({ appMode: "code", editorExplorerOpen: false,
      editorTabs: [
        { id: "sticky-a", path: "a.ts", content: "const a = 1;", original: "const a = 1;", loading: false },
        { id: "sticky-b", path: "b.ts", content: "const b = 2;", original: "const b = 2;", loading: false },
      ], activeTabPath: "a.ts", activeEditorPath: "a.ts" });
    const view = render(<EditorPanel />);
    const first = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.keyDown(first, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2));
    const primary = view.container.querySelector<HTMLElement>('[data-editor-group="primary"]')!;
    const secondary = view.container.querySelector<HTMLElement>('[data-editor-group="group-2"]')!;
    fireEvent.contextMenu(within(secondary).getByRole("tab", { name: "a.ts" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定标签", exact: true }));
    expect(within(secondary).getByRole("tab", { name: "a.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBe("true");
    expect(within(primary).getByRole("tab", { name: "a.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBeNull();
    expect(useAppStore.getState().editorTabs.find(tab => tab.id === "sticky-a")?.pinned).toBeUndefined();
    fireEvent.keyDown(within(secondary).getByTestId("monaco-editor"), { key: "w", ctrlKey: true });
    expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2);
    fireEvent.click(within(secondary).getByRole("button", { name: "取消固定标签 a.ts", exact: true }));
    expect(within(secondary).getByRole("tab", { name: "a.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBeNull();
    expect(within(primary).getByRole("tab", { name: "a.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBeNull();
    fireEvent.contextMenu(within(primary).getByRole("tab", { name: "a.ts" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定标签", exact: true }));
    expect(within(primary).getByRole("tab", { name: "a.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBe("true");
    expect(within(secondary).getByRole("tab", { name: "a.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBeNull();
  });

  it("restores each Code group's selected input after remount and keeps restored group ids unique", async () => {
    const { waitEditorDraftRecovery } = await import("../stores");
    useAppStore.setState({ workingDirectory: "/group-restore" });
    await waitEditorDraftRecovery();
    useAppStore.setState({ appMode: "code", editorExplorerOpen: false,
      editorTabs: [
        { id: "restore-a", path: "a.ts", content: "const a = 1;", original: "const a = 1;", loading: false },
        { id: "restore-b", path: "b.ts", content: "const b = 2;", original: "const b = 2;", loading: false },
      ], activeTabPath: "a.ts", activeEditorPath: "a.ts" });
    const view = render(<EditorPanel />);
    const first = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.keyDown(first, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2));
    const group = view.container.querySelector<HTMLElement>('[data-editor-group="group-2"]')!;
    fireEvent.focus(within(group).getByTestId("monaco-editor"));
    act(() => useAppStore.getState().openEditorFile("b.ts", undefined, { exact: true, preview: false }));
    await waitFor(() => expect((within(group).getByTestId("monaco-editor") as HTMLTextAreaElement).dataset.modelPath).toContain("b.ts"));
    view.unmount();
    act(() => useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(tab => ({ ...tab, id: `recovered-${tab.id}` })) })));
    const restored = render(<EditorPanel />);
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2));
    const primary = restored.container.querySelector<HTMLTextAreaElement>('[data-editor-group="primary"] [data-testid="monaco-editor"]')!;
    const secondary = restored.container.querySelector<HTMLTextAreaElement>('[data-editor-group="group-2"] [data-testid="monaco-editor"]')!;
    expect(primary.dataset.modelPath).toContain("a.ts");
    expect(secondary.dataset.modelPath).toContain("b.ts");
    fireEvent.keyDown(secondary, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(restored.container.querySelector('[data-editor-group="group-3"]')).toBeTruthy());
    expect(screen.getAllByTestId("monaco-editor")).toHaveLength(3);
  });

  it("navigates and reorders Code group tabs, then moves a dirty editor with its view state and final reference intact", async () => {
    const { waitEditorDraftRecovery } = await import("../stores");
    useAppStore.setState({ workingDirectory: "/group-transfer-audit" });
    await waitEditorDraftRecovery();
    useAppStore.setState({ appMode: "code", editorExplorerOpen: false,
      editorTabs: [
        { id: "transfer-a", path: "a.ts", content: "const a = 1;", original: "const a = 1;", loading: false },
        { id: "transfer-b", path: "b.ts", content: "const b = 2;", original: "const b = 2;", loading: false },
        { id: "transfer-c", path: "c.ts", content: "const c = 3;", original: "const c = 3;", loading: false, preview: true },
      ], activeTabPath: "a.ts", activeEditorPath: "a.ts" });
    const view = render(<EditorPanel />);
    const primaryEditor = await screen.findByTestId("monaco-editor") as HTMLTextAreaElement;
    fireEvent.keyDown(primaryEditor, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2));
    const primary = view.container.querySelector<HTMLElement>('[data-editor-group="primary"]')!;
    const secondary = view.container.querySelector<HTMLElement>('[data-editor-group="group-2"]')!;
    const secondaryEditor = within(secondary).getByTestId("monaco-editor") as HTMLTextAreaElement;
    for (const path of ["b.ts", "c.ts"]) {
      fireEvent.focus(secondaryEditor);
      act(() => useAppStore.getState().openEditorFile(path, undefined, { exact: true, preview: false }));
      await waitFor(() => expect(secondaryEditor.dataset.modelPath).toContain(path));
    }
    const names = (group: HTMLElement) => within(group).getAllByRole("tab").map(tab => tab.textContent);
    const navigate = (group: HTMLElement, name: string, key: string, next: string) => {
      const tab = within(group).getByRole("tab", { name }); tab.focus();
      fireEvent.keyUp(tab, { key });
      expect(within(group).getByRole("tab", { name: next }).getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(within(group).getByRole("tab", { name: next }));
    };
    navigate(secondary, "c.ts", "Home", "a.ts");
    navigate(secondary, "a.ts", "ArrowDown", "b.ts");
    navigate(secondary, "b.ts", "ArrowUp", "a.ts");
    navigate(secondary, "a.ts", "End", "c.ts");
    const modified = new KeyboardEvent("keyup", { key: "Home", ctrlKey: true, bubbles: true, cancelable: true });
    fireEvent(within(secondary).getByRole("tab", { name: "c.ts" }), modified);
    expect(modified.defaultPrevented).toBe(false);
    expect(secondaryEditor.dataset.modelPath).toContain("c.ts");
    const drag = (source: HTMLElement, name: string, target: HTMLElement, clientX: number) => {
      const list = within(target).getByRole("tablist");
      for (const [index, row] of [...list.querySelectorAll<HTMLElement>(".editor-tab")].entries()) {
        vi.spyOn(row, "getBoundingClientRect").mockReturnValue({ x: index * 100, y: 0, left: index * 100, right: (index + 1) * 100, top: 0, bottom: 35, width: 100, height: 35, toJSON: () => ({}) });
      }
      const transfer = { effectAllowed: "", dropEffect: "", setData: vi.fn() };
      const event = (type: string) => {
        const result = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(result, { clientX: { value: clientX }, dataTransfer: { value: transfer } });
        return result;
      };
      const row = within(source).getByRole("tab", { name }).closest(".editor-tab")!;
      fireEvent(row, event("dragstart")); fireEvent(list, event("dragover")); fireEvent(list, event("drop")); fireEvent(row, event("dragend"));
    };
    drag(secondary, "c.ts", secondary, 1);
    expect(names(secondary)).toEqual(["c.ts", "a.ts", "b.ts"]);
    expect(names(primary)).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(within(secondary).getByRole("tab", { name: "c.ts" }).closest(".editor-tab")?.getAttribute("data-preview")).toBeNull();
    expect(within(primary).getByRole("tab", { name: "c.ts" }).closest(".editor-tab")?.getAttribute("data-preview")).toBe("true");
    drag(secondary, "c.ts", secondary, 999);
    expect(names(secondary)).toEqual(["a.ts", "b.ts", "c.ts"]);
    fireEvent.contextMenu(within(secondary).getByRole("tab", { name: "a.ts" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定标签", exact: true }));
    drag(secondary, "c.ts", secondary, 1);
    expect(within(secondary).getByRole("tab", { name: "c.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBe("true");
    drag(secondary, "a.ts", secondary, 999);
    expect(within(secondary).getByRole("tab", { name: "a.ts" }).closest(".editor-tab")?.getAttribute("data-pinned")).toBeNull();
    fireEvent.click(within(primary).getByRole("button", { name: "关闭 c.ts", exact: true }));
    expect(names(primary)).toEqual(["a.ts", "b.ts"]);
    fireEvent.click(within(secondary).getByRole("tab", { name: "c.ts" }));
    fireEvent.change(secondaryEditor, { target: { value: "const moved = 'unsaved';\nconst selection = true;" } });
    fireEvent.select(secondaryEditor, { target: { selectionStart: 2, selectionEnd: 9 } });
    secondaryEditor.scrollTop = 80;
    const canonical = useAppStore.getState().editorTabs.find(tab => tab.id === "transfer-c")!;
    drag(secondary, "c.ts", primary, 999);
    await waitFor(() => expect(primaryEditor.dataset.modelPath).toContain("c.ts"));
    await act(async () => {});
    expect(names(primary)).toEqual(["c.ts", "a.ts", "b.ts"]);
    expect(names(secondary)).toEqual(["b.ts", "a.ts"]);
    expect([primaryEditor.selectionStart, primaryEditor.selectionEnd, primaryEditor.scrollTop]).toEqual([2, 9, 80]);
    expect(primaryEditor.value).toBe(canonical.content);
    expect(useAppStore.getState().editorTabs.filter(tab => tab.id === "transfer-c")).toHaveLength(1);
    expect(useAppStore.getState().editorTabs.find(tab => tab.id === "transfer-c")).toMatchObject({ id: canonical.id, path: canonical.path, content: canonical.content, original: canonical.original });
    expect(editorMocks.showChoice).not.toHaveBeenCalled();
    fireEvent.click(within(secondary).getByRole("button", { name: "关闭 a.ts", exact: true }));
    drag(secondary, "b.ts", primary, 999);
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(1));
    expect(screen.getByTestId("monaco-editor")).toBe(primaryEditor);
    expect(useAppStore.getState().editorTabs.find(tab => tab.id === "transfer-c")?.content).toBe(canonical.content);
    editorMocks.showChoice.mockResolvedValue(null);
    fireEvent.click(within(primary).getByRole("button", { name: "取消固定标签 c.ts", exact: true }));
    fireEvent.click(within(primary).getByRole("button", { name: "关闭 c.ts", exact: true }));
    await waitFor(() => expect(editorMocks.showChoice).toHaveBeenCalledOnce());
    expect(useAppStore.getState().editorTabs.find(tab => tab.id === "transfer-c")?.content).toBe(canonical.content);
    expect(compareWriteWorkspaceFile).not.toHaveBeenCalled();
  });

  it("W10GATE-07: keeps the primary Monaco instance mounted across split open/close and always passes keepCurrentModel=true for shared non-TS/read-only models", async () => {
    await import("./EditorSplitPane");
    const { waitEditorDraftRecovery } = await import("../stores");
    useAppStore.setState({ workingDirectory: "/repo" });
    await waitEditorDraftRecovery();
    useAppStore.setState({
      workingDirectory: "/repo",
      editorTabs: [
        {
          id: "py-tab",
          path: "app.py",
          content: "print('hello')\n",
          original: "print('hello')\n",
          contentHash: "hash-py",
          language: "python",
          readOnly: false,
          loading: false,
          error: null,
        },
      ],
      activeTabPath: "app.py",
      activeEditorPath: "app.py",
    });

    const { container } = render(<EditorPanel />);
    const primaryEditor = await screen.findByTestId("monaco-editor", {}, { timeout: 5000 }) as HTMLTextAreaElement;
    expect(primaryEditor.getAttribute("data-keep-current-model")).toBe("true");
    expect(primaryEditor.getAttribute("data-model-path")).toContain("app.py");

    // Open split editor via Mod+\: primary Monaco instance must NOT unmount/remount,
    // and both primary & secondary share the canonical app.py URI with keepCurrentModel=true.
    fireEvent.keyDown(primaryEditor, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2), { timeout: 5000 });
    const primaryAfterOpen = container.querySelector<HTMLTextAreaElement>('.mc-editor-split-primary [data-testid="monaco-editor"]')!;
    const secondaryAfterOpen = container.querySelector<HTMLTextAreaElement>('.mc-editor-split-secondary [data-testid="monaco-editor"]')!;
    expect(primaryAfterOpen).toBe(primaryEditor);
    expect(primaryAfterOpen.getAttribute("data-keep-current-model")).toBe("true");
    expect(secondaryAfterOpen.getAttribute("data-keep-current-model")).toBe("true");
    expect(secondaryAfterOpen.getAttribute("data-model-path")).toBe(primaryAfterOpen.getAttribute("data-model-path"));

    // Add and switch primary pane to an image tab -> primary Monaco unmounts with keepCurrentModel=true,
    // while secondary pane keeps app.py alive intact.
    act(() => {
      useAppStore.setState((state) => ({
        editorTabs: [
          ...state.editorTabs,
          {
            id: "img-tab",
            path: "preview.png",
            content: "",
            original: "",
            contentHash: "hash-img",
            language: "plaintext",
            readOnly: true,
            loading: false,
            error: null,
          },
        ],
        activeTabPath: "preview.png",
      }));
    });
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(1));
    expect(screen.getByTestId("monaco-editor")).toBe(secondaryAfterOpen);
    expect(secondaryAfterOpen.getAttribute("data-keep-current-model")).toBe("true");

    // Switch primary back to app.py and close split: primary editor stays mounted across split close.
    fireEvent.click(screen.getByRole("tab", { name: "app.py" }));
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(2));
    const [primaryBeforeClose] = screen.getAllByTestId("monaco-editor");
    fireEvent.click(screen.getByRole("button", { name: "关闭拆分编辑器" }));
    await waitFor(() => expect(screen.getAllByTestId("monaco-editor")).toHaveLength(1));
    expect(screen.getByTestId("monaco-editor")).toBe(primaryBeforeClose);
  });

  it("LIVE261206-ED-04: localizes Monaco context menu labels to Chinese when locale is zh-CN while preserving keybindings and en-US labels", async () => {
    const { localizeMonacoContextMenuContainer } = await import("./EditorPanel");
    const host = document.createElement("div");
    host.className = "context-view monaco-menu-container";
    host.innerHTML = [
      '<div class="monaco-menu"><ul class="actions-container">',
      '<li class="action-item"><a class="action-menu-item" aria-label="Go to Definition"><span class="action-label">Go to Definition</span><span class="keybinding">F12</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Go to References</span><span class="keybinding">Shift+F12</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Go to Symbol...</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Peek</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Rename Symbol</span><span class="keybinding">F2</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Format Document</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Cut</span><span class="keybinding">⌘X</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Copy</span><span class="keybinding">⌘C</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Paste</span><span class="keybinding">⌘V</span></a></li>',
      '<li class="action-item"><a class="action-menu-item"><span class="action-label">Command Palette</span><span class="keybinding">F1</span></a></li>',
      "</ul></div>",
    ].join("");
    expect(localizeMonacoContextMenuContainer(host, "en-US")).toBe(0);
    expect(host.querySelector(".action-label")?.textContent).toBe("Go to Definition");

    expect(localizeMonacoContextMenuContainer(host, "zh-CN")).toBe(10);
    const labels = Array.from(host.querySelectorAll(".action-label")).map((el) => el.textContent);
    expect(labels).toEqual([
      "转到定义",
      "转到引用",
      "转到符号…",
      "速览",
      "重命名符号",
      "格式化文档",
      "剪切",
      "复制",
      "粘贴",
      "命令面板",
    ]);
    expect(host.querySelector(".keybinding")?.textContent).toBe("F12");
    expect(host.querySelector(".action-menu-item")?.getAttribute("aria-label")).toBe("转到定义");
  });
});
