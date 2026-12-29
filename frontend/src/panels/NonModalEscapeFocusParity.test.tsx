// @vitest-environment jsdom
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useAppStore } from "../stores";
import { useSelectionQuoteStore, selectionQuoteOwnerKey, addSelectionQuote } from "../chat/selection-quote-store";

const runtimeMocks = vi.hoisted(() => ({
  cachedDesktopApi: null as Record<string, unknown> | null,
  getTargets: vi.fn(async () => ({ fileOpenTargets: [], terminalShellTargets: [] })),
  embeddedBrowser: {
    pageCommand: vi.fn(async () => ({
      requestId: 1,
      zoomFactor: 1,
      hostname: "example.com",
      origin: "https://example.com",
      secure: true,
      cookieCount: 2,
    })),
    getSitePolicy: vi.fn(async () => ({ categories: [], defaults: {}, sites: [], devices: [] })),
    setSitePolicy: vi.fn(async () => ({ categories: [], defaults: {}, sites: [], devices: [] })),
    downloads: vi.fn(async () => [{ id: "focus", filename: "Test.txt", state: "completed" }]),
    onDownloadsChanged: vi.fn(() => () => {}),
    onDownloadPeek: vi.fn(() => () => {}),
    downloadAction: vi.fn(async () => ({ ok: true })),
  },
  cuaPip: {
    getState: vi.fn(async () => ({
      visible: false,
      position: "bottom-right" as const,
      hiddenConversations: [],
      hiddenGlobally: false,
    })),
    onStateChanged: vi.fn(() => () => {}),
    show: vi.fn(async () => ({ visible: true, position: "bottom-right" as const, hiddenConversations: [], hiddenGlobally: false })),
    hide: vi.fn(async () => ({ visible: false, position: "bottom-right" as const, hiddenConversations: [], hiddenGlobally: false })),
    togglePosition: vi.fn(async () => ({ visible: false, position: "top-right" as const, hiddenConversations: [], hiddenGlobally: false })),
    setHiddenForChat: vi.fn(async () => ({ visible: false, position: "bottom-right" as const, hiddenConversations: ["conv-1"], hiddenGlobally: false })),
    setHiddenGlobally: vi.fn(async () => ({ visible: false, position: "bottom-right" as const, hiddenConversations: [], hiddenGlobally: true })),
  },
  settingsListeners: new Set<() => void>(),
  wsSendAwait: vi.fn(),
  showConfirm: vi.fn(async () => true),
  listWorkspaceTree: vi.fn(async () => ({ name: "repo", path: ".", is_dir: true, children: [{ name: "app.ts", path: "src/app.ts", is_dir: false }, { name: "utils.ts", path: "src/utils.ts", is_dir: false }] })),
  filePreview: vi.fn(async (_owner: unknown, path: string) => ({
    path,
    file_name: path.split("/").pop() || path,
    content: "line 1\nline 2\nline 3\nline 4\n",
    media_type: "text/plain",
    kind: "text",
    truncated: false,
  })),
  pdfDoc: {
    pagesinit: null as null | (() => void),
    eventBus: null as null | { dispatch: (name: string, payload?: unknown) => void },
    viewerContainer: null as null | HTMLElement,
  },
}));

vi.mock("../desktop/runtime", () => ({
  desktop: () => {
    runtimeMocks.cachedDesktopApi ??= {
      preferences: { ...sidebarWidthHost, getTargets: runtimeMocks.getTargets },
      embeddedBrowser: runtimeMocks.embeddedBrowser,
      cuaPip: runtimeMocks.cuaPip,
      openPreferredPath: vi.fn(),
    };
    return runtimeMocks.cachedDesktopApi;
  },
  runtime: () => ({}),
  isDesktop: () => false,
  fsCompareWriteFile: vi.fn(),
  fsReadFileInfo: vi.fn(),
  fsSearchFiles: vi.fn(),
  fsListTree: vi.fn(async () => []),
  registeredSettingsEditorOwner: vi.fn(),
  trustWorkspace: vi.fn(),
  revealPath: vi.fn(),
  onEmbeddedBrowserEvent: () => () => {},
  onEmbeddedBrowserSettingsChanged: (listener: () => void) => {
    runtimeMocks.settingsListeners.add(listener);
    return () => runtimeMocks.settingsListeners.delete(listener);
  },
  embeddedBrowserClearSiteData: vi.fn(async () => true),
  embeddedBrowserGetSettings: vi.fn(async () => ({})),
  embeddedBrowserSetSettings: vi.fn(async () => ({})),
}));

vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: vi.fn(),
  sendClientCommandAwaitResult: (...args: unknown[]) => runtimeMocks.wsSendAwait(...args),
  sendPromptResponseCommand: vi.fn(),
  commandResultSucceeded: (event: { level?: string; data?: { ok?: boolean } }) => event?.level !== "error" && event?.level !== "failed" && event?.data?.ok !== false,
}));

vi.mock("../overlays/DialogService", async (importOriginal) => ({
  ...await importOriginal<typeof import("../overlays/DialogService")>(),
  showConfirm: (...args: unknown[]) => runtimeMocks.showConfirm(...args),
}));

vi.mock("../protocol/workspace", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/workspace")>(),
  listWorkspaceTree: (...args: unknown[]) => runtimeMocks.listWorkspaceTree(...args),
  compareWriteWorkspaceFile: vi.fn(),
  fetchWorkspaceGitStatus: vi.fn(async () => ({ is_git_repo: false, files: [] })),
  readWorkspaceFile: vi.fn(async () => ({ content: "" })),
  searchWorkspaceFiles: vi.fn(async () => []),
}));

vi.mock("../protocol/file-workspace", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/file-workspace")>(),
  readFileWorkspacePreview: (...args: unknown[]) => runtimeMocks.filePreview(...args),
  readFileWorkspaceBranches: vi.fn(async () => ({ is_git_repo: false, current_branch: null, default_base_branch: null, branches: [], commits: [] })),
  readFileWorkspaceDiff: vi.fn(async () => ({ diff: "" })),
  readFileWorkspaceOriginal: vi.fn(async () => new Blob(["orig"])),
  readFileWorkspaceChanges: vi.fn(async () => ({ files: [] })),
}));

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ sessionId: "non-modal-test-session" }),
}));

vi.mock("../components/MonacoDiffView", () => ({
  MonacoDiffView: ({ original, modified }: { original: string; modified: string }) => (
    <div data-testid="mock-monaco-diff">{original}|{modified}</div>
  ),
}));

vi.mock("../lib/monaco-colorize", () => ({
  guessLanguageFromPath: () => "plaintext",
  useColorizedLines: () => null,
}));

vi.mock("monaco-editor", () => ({ editor: {}, languages: {} }));
vi.mock("./monaco-runtime", async () => {
  const { URI } = await import("monaco-editor/base/common/uri.js");
  return { editor: { getModel: () => null }, languages: {}, Uri: URI, KeyMod: { Alt: 512 }, KeyCode: { Backslash: 88 } };
});
vi.mock("./monaco-theme", () => ({ defineMiniCodeMonacoTheme: vi.fn(), miniCodeMonacoThemeName: (theme: string) => `minicode-${theme}` }));
vi.mock("./useWorkspaceModelIndex", () => ({
  useWorkspaceModelIndex: () => ({
    initialize: vi.fn(),
    retainsModel: () => false,
    ownsModel: () => false,
    refresh: vi.fn(),
    sourceFiles: () => [],
    status: { phase: "idle", sourceCount: 0, issues: [] },
  }),
}));
vi.mock("./monaco-language-services", async (importOriginal) => ({
  ...await importOriginal<typeof import("./monaco-language-services")>(),
  configureMiniCodeMonacoWorkers: vi.fn(),
  loadMiniCodeLanguageServices: vi.fn(async () => {}),
  registerMiniCodeEditorOpener: vi.fn(() => ({ dispose: vi.fn() })),
}));
vi.mock("./LiveMarkdownEditor", () => ({
  LiveMarkdownEditor: () => <div data-testid="mock-live-md" />,
}));
vi.mock("monaco-editor/editor/standalone/browser/standaloneServices.js", () => ({
  StandaloneServices: {
    get: () => ({
      registerEditorContainer: () => ({ dispose: vi.fn() }),
      read: () => [],
      onMarkerChanged: () => ({ dispose: vi.fn() }),
    }),
    withServices: () => ({ dispose: vi.fn() }),
  },
}));
vi.mock("monaco-editor/editor/standalone/common/standaloneTheme.js", () => ({
  IStandaloneThemeService: Object.assign(() => () => {}, { toString: () => "IStandaloneThemeService" }),
}));
vi.mock("monaco-editor/features/colorPicker/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/typescript/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/javascript/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/css/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/scss/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/less/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/html/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/markdown/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/python/register.js", () => ({}));
vi.mock("monaco-editor/languages/definitions/yaml/register.js", () => ({}));
vi.mock("@monaco-editor/react", async () => {
  const ReactModule = await import("react");
  const monacoApi = await import("monaco-editor/editor/editor.api.js");
  return {
    loader: { config: vi.fn() },
    default: function MockMonacoEditor({ value, onChange, onMount, beforeMount }: {
      value: string;
      onChange?: (value: string) => void;
      onMount: (editor: unknown) => void;
      beforeMount?: (monaco: unknown) => void;
    }) {
      const ref = ReactModule.useRef<HTMLTextAreaElement>(null);
      ReactModule.useEffect(() => {
        beforeMount?.(monacoApi);
        const testEditor = {
          getContribution: () => null,
          trigger: () => {},
          addContentWidget: () => {},
          layoutContentWidget: () => {},
          removeContentWidget: () => {},
          focus: () => ref.current?.focus(),
          getValue: () => value,
          getModel: () => ({
            getLanguageId: () => "typescript",
            uri: { path: "/repo/src/compact.ts", toString: () => "file:///repo/src/compact.ts" },
            getLineCount: () => 2,
            getLineMaxColumn: () => 20,
            getValueInRange: () => "",
            getEOL: () => "\n",
          }),
          getPosition: () => ({ lineNumber: 1, column: 1 }),
          getSelection: () => null,
          getSelections: () => [],
          onDidChangeCursorSelection: () => ({ dispose: () => {} }),
          onDidChangeCursorPosition: () => ({ dispose: () => {} }),
          onDidChangeModel: () => ({ dispose: () => {} }),
          onDidChangeModelContent: () => ({ dispose: () => {} }),
          onDidScrollChange: () => ({ dispose: () => {} }),
          onDidFocusEditorText: () => ({ dispose: () => {} }),
          onDidBlurEditorText: () => ({ dispose: () => {} }),
          onDidFocusEditorWidget: () => ({ dispose: () => {} }),
          onDidBlurEditorWidget: () => ({ dispose: () => {} }),
          onDidDispose: () => ({ dispose: () => {} }),
          onKeyDown: () => ({ dispose: () => {} }),
          addAction: () => ({ dispose: () => {} }),
          addCommand: () => "",
          getAction: () => ({ isSupported: () => true, run: async () => {} }),
          saveViewState: () => null,
          restoreViewState: () => {},
          layout: () => {},
          dispose: () => {},
          updateOptions: () => {},
          createContextKey: () => ({ set: () => {}, reset: () => {}, get: () => false }),
          getDomNode: () => ref.current,
        };
        onMount(testEditor);
      }, []);
      return <textarea ref={ref} data-testid="monaco-editor" value={value} onChange={(e) => onChange?.(e.target.value)} />;
    },
  };
});

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: async () => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
        getTextContent: async () => ({ items: [] }),
      }),
    }),
    destroy: vi.fn(),
  }),
}));

vi.mock("pdfjs-dist/web/pdf_viewer.mjs", () => {
  class EventBus {
    handlers = new Map<string, Array<(event: unknown) => void>>();
    on(name: string, handler: (event: unknown) => void) {
      const list = this.handlers.get(name) ?? [];
      list.push(handler);
      this.handlers.set(name, list);
    }
    off(name: string, handler: (event: unknown) => void) {
      const list = this.handlers.get(name) ?? [];
      this.handlers.set(name, list.filter((h) => h !== handler));
    }
    dispatch(name: string, event = {}) {
      for (const h of this.handlers.get(name) ?? []) h(event);
    }
  }
  class PDFViewer {
    currentPageNumber = 1;
    currentScaleValue = "page-width";
    pagesRotation = 0;
    eventBus: EventBus;
    viewer: HTMLElement;
    constructor({ eventBus, viewer }: { eventBus: EventBus; viewer: HTMLElement }) {
      this.eventBus = eventBus;
      this.viewer = viewer;
      runtimeMocks.pdfDoc.eventBus = eventBus;
      runtimeMocks.pdfDoc.viewerContainer = viewer;
    }
    setDocument(document: unknown) {
      if (!document) return;
      const pageEl = document.createElement?.("div") ?? globalThis.document.createElement("div");
      pageEl.className = "page";
      pageEl.dataset.pageNumber = "1";
      Object.defineProperty(pageEl, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 0, top: 0, width: 612, height: 792, right: 612, bottom: 792, x: 0, y: 0, toJSON: () => ({}) }),
      });
      this.viewer.replaceChildren(pageEl);
      this.eventBus.dispatch("pagesinit");
      this.eventBus.dispatch("pagerendered", { pageNumber: 1, source: { div: pageEl } });
    }
    increaseScale() {}
    decreaseScale() {}
    cleanup() {}
    update() {}
  }
  return {
    EventBus,
    PDFViewer,
    LinkTarget: { BLANK: 2 },
    PDFLinkService: class { setViewer() {} setDocument() {} },
  };
});

import { BrowserSiteInfo } from "./BrowserPageActions";
import { SidebarProjectHoverCard } from "../shell/SidebarSecondaryOverlays";
import { PanelTabRename } from "../shell/PanelTabContent";
import { BrowserCuaPipControl } from "./BrowserAgentControlOverlay";
import { BrowserDownloadsControl } from "./BrowserDownloadsPopover";
import { TerminalShellProfilePicker } from "./TerminalShellProfilePicker";
import { PresentationEditorSlideshow } from "../editors/PresentationEditorSlideshow";
import { EditorBreadcrumbs } from "./EditorBreadcrumbs";
import { FileViewerPanel } from "./file-viewer/FileViewerPanel";
import { DiffPanel } from "./DiffPanel";
import { EditorPanel } from "./EditorPanel";
import { PdfAttachmentPreview } from "./PdfAttachmentPreview";

function ActiveTrapHarness() {
  const ref = useFocusTrap(true);
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Mock modal">
      <button type="button">Modal button</button>
    </div>
  );
}

function SiteInfoHarness({ onCloseSpy, showTrap = false }: { onCloseSpy: () => void; showTrap?: boolean }) {
  const [anchorEl, setAnchorEl] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(true);
  const handleClose = () => {
    setOpen(false);
    onCloseSpy();
  };
  return (
    <div>
      <button type="button" ref={setAnchorEl}>Site info trigger</button>
      <input type="text" aria-label="External input" />
      <div role="listbox" aria-label="Nested listbox">
        <button type="button">Nested option</button>
      </div>
      {open && anchorEl && (
        <BrowserSiteInfo
          conversationId="conv-1"
          tabId="tab-1"
          url="https://example.com/"
          anchor={anchorEl}
          onClose={handleClose}
        />
      )}
      {showTrap && <ActiveTrapHarness />}
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Non-modal dialog/popover Escape layering and focus restoration", () => {
  it("BrowserSiteInfo stops Escape propagation, restores focus to anchor, and ignores non-scoped/IME/modal Escape", async () => {
    const onClose = vi.fn();
    render(<SiteInfoHarness onCloseSpy={onClose} showTrap={false} />);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "站点信息" })).toBeTruthy());

    // Non-Element pointerdown target (Text node) must not throw
    const textNode = document.createTextNode("outside text");
    document.body.appendChild(textNode);
    expect(() => {
      fireEvent.pointerDown(textNode);
    }).not.toThrow();
    document.body.removeChild(textNode);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-mount cleanly for Escape layering checks
    cleanup();
    onClose.mockClear();
    const view2 = render(<SiteInfoHarness onCloseSpy={onClose} showTrap={false} />);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "站点信息" })).toBeTruthy());
    const dialog2 = screen.getByRole("dialog", { name: "站点信息" });
    const trigger2 = screen.getByRole("button", { name: "Site info trigger" });
    const ext2 = screen.getByLabelText("External input");
    const nested2 = screen.getByRole("button", { name: "Nested option" });
    const closeBtn2 = screen.getByRole("button", { name: "关闭" });

    // Escape in external input does not close popover
    ext2.focus();
    fireEvent.keyDown(ext2, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // Escape in nested listbox does not close popover
    nested2.focus();
    fireEvent.keyDown(nested2, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // IME composing Escape inside popover does not close popover
    closeBtn2.focus();
    fireEvent.keyDown(closeBtn2, { key: "Escape", isComposing: true });
    fireEvent.keyDown(closeBtn2, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    // defaultPrevented Escape inside popover does not close popover
    const preventedEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedEvent.preventDefault();
    act(() => { closeBtn2.dispatchEvent(preventedEvent); });
    expect(onClose).not.toHaveBeenCalled();

    // Escape while an active modal focus trap exists does not close popover
    view2.rerender(<SiteInfoHarness onCloseSpy={onClose} showTrap={true} />);
    fireEvent.keyDown(closeBtn2, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // Now without modal trap, Escape closes popover, calls preventDefault, stops propagation, and restores focus to anchor
    view2.rerender(<SiteInfoHarness onCloseSpy={onClose} showTrap={false} />);
    closeBtn2.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { dialog2.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger2);
  });

  it("BrowserSiteInfo close button restores focus to anchor", async () => {
    const onClose = vi.fn();
    render(<SiteInfoHarness onCloseSpy={onClose} />);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "站点信息" })).toBeTruthy());
    const trigger = screen.getByRole("button", { name: "Site info trigger" });
    const closeBtn = screen.getByRole("button", { name: "关闭" });
    closeBtn.focus();
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
  });

  it("BrowserCuaPipControl scopes Escape, ignores modal/IME/external Escape, and restores focus to trigger", async () => {
    const { rerender } = render(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserCuaPipControl conversationId="conv-1" />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "画中画实时预览" });
    const externalInput = screen.getByLabelText("External input");
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // External focused input Escape does not close PiP popover
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // IME composing Escape inside PiP popover does not close
    const closeBtn = screen.getByRole("button", { name: "关闭画中画控制" });
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape", isComposing: true });
    fireEvent.keyDown(closeBtn, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // Modal focus trap active -> Escape ignored
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserCuaPipControl conversationId="conv-1" />
        <ActiveTrapHarness />
      </div>,
    );
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // Remove modal trap -> Escape closes, calls preventDefault, restores focus to trigger
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserCuaPipControl conversationId="conv-1" />
      </div>,
    );
    closeBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { closeBtn.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByRole("dialog", { name: "画中画实时预览控制" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Close button also restores focus to trigger
    fireEvent.click(trigger);
    const closeBtn2 = screen.getByRole("button", { name: "关闭画中画控制" });
    closeBtn2.focus();
    fireEvent.click(closeBtn2);
    expect(document.activeElement).toBe(trigger);

    // Outside click closes without stealing focus from external input
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();
    externalInput.focus();
    fireEvent.pointerDown(externalInput);
    expect(screen.queryByRole("dialog", { name: "画中画实时预览控制" })).toBeNull();
    expect(document.activeElement).toBe(externalInput);
  });

  it("BrowserDownloadsControl scopes Escape, ignores modal/IME/external Escape, and restores focus to trigger", async () => {
    const { rerender } = render(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserDownloadsControl />
      </div>,
    );
    const trigger = await screen.findByRole("button", { name: "下载" });
    const externalInput = screen.getByLabelText("External input");
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();

    // External input Escape does not close downloads popover or steal focus
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();
    expect(document.activeElement).toBe(externalInput);

    // IME Escape ignored
    const closeBtn = screen.getByRole("button", { name: "关闭下载列表" });
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();

    // Modal focus trap active -> Escape ignored
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserDownloadsControl />
        <ActiveTrapHarness />
      </div>,
    );
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();

    // Without modal trap -> Escape closes, calls preventDefault, restores focus
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserDownloadsControl />
      </div>,
    );
    closeBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { closeBtn.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByRole("dialog", { name: "浏览器下载" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("TerminalShellProfilePicker does not intercept Escape in capture phase when modal trap or external focus is active", () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <div>
        <input type="text" aria-label="External input" />
        <TerminalShellProfilePicker platform="darwin" onSelectProfile={onSelect} />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "选择终端配置" });
    const externalInput = screen.getByLabelText("External input");
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();

    // External input Escape does not close profile picker
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "Escape" });
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();

    // Modal focus trap active -> Escape must reach modal, not be swallowed by capture listener
    const modalKeySpy = vi.fn();
    rerender(
      <div onKeyDown={modalKeySpy}>
        <input type="text" aria-label="External input" />
        <TerminalShellProfilePicker platform="darwin" onSelectProfile={onSelect} />
        <ActiveTrapHarness />
      </div>,
    );
    const modalBtn = screen.getByRole("button", { name: "Modal button" });
    modalBtn.focus();
    fireEvent.keyDown(modalBtn, { key: "Escape" });
    expect(modalKeySpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();

    // Without modal trap -> Escape inside menu closes menu and restores focus to trigger
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <TerminalShellProfilePicker platform="darwin" onSelectProfile={onSelect} />
      </div>,
    );
    const menu = screen.getByRole("menu", { name: "选择终端配置" });
    const firstItem = screen.getAllByRole("menuitem")[0];
    firstItem.focus();
    fireEvent.keyDown(firstItem, { key: "Escape", isComposing: true });
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "选择终端配置" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("PresentationEditorSlideshow guards Escape against IME, defaultPrevented, and nested modal dialogs", () => {
    const onClose = vi.fn();
    const onStep = vi.fn();
    const onToggleNotes = vi.fn();
    render(
      <div>
        <div role="dialog" aria-modal="true" aria-label="Nested modal">
          <button type="button">Nested modal btn</button>
        </div>
        <PresentationEditorSlideshow
          title="Deck"
          slides={[]}
          currentSlideIndex={0}
          withNotes={false}
          fullscreen={false}
          isEn
          onStep={onStep}
          onToggleNotes={onToggleNotes}
          onClose={onClose}
        />
      </div>,
    );
    const nestedBtn = screen.getByRole("button", { name: "Nested modal btn" });
    nestedBtn.focus();
    fireEvent.keyDown(nestedBtn, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    const stage = screen.getByTestId("presentation-slideshow-stage");
    stage.focus();
    fireEvent.keyDown(stage, { key: "Escape", isComposing: true });
    fireEvent.keyDown(stage, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { stage.dispatchEvent(prevented); });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(stage, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("EditorBreadcrumbs path and symbol pickers guard Escape against IME/defaultPrevented and restore trigger focus", async () => {
    useAppStore.setState({ workingDirectory: "/repo", conversationId: null });
    const parentSpy = vi.fn();
    render(
      <div onKeyDown={parentSpy}>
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
          onOpenFile={vi.fn()}
        />
      </div>,
    );

    // Symbol picker Escape + IME + defaultPrevented + focus restore
    const symTrigger = screen.getByRole("button", { name: "alpha" });
    symTrigger.focus();
    fireEvent.click(symTrigger);
    const symList = await screen.findByRole("listbox", { name: "文档符号列表" });

    parentSpy.mockClear();
    fireEvent.keyDown(symList, { key: "Escape", isComposing: true });
    fireEvent.keyDown(symList, { key: "Escape", keyCode: 229 });
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox", { name: "文档符号列表" })).toBeTruthy();

    // IME-composing Escape on breadcrumb symbol trigger while picker is open must not bubble
    parentSpy.mockClear();
    fireEvent.keyDown(symTrigger, { key: "Escape", isComposing: true });
    fireEvent.keyDown(symTrigger, { key: "Escape", keyCode: 229 });
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox", { name: "文档符号列表" })).toBeTruthy();

    const preventedSym = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedSym.preventDefault();
    act(() => { symList.dispatchEvent(preventedSym); });
    expect(screen.getByRole("listbox", { name: "文档符号列表" })).toBeTruthy();

    parentSpy.mockClear();
    const escSym = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { symList.dispatchEvent(escSym); });
    expect(escSym.defaultPrevented).toBe(true);
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox", { name: "文档符号列表" })).toBeNull();
    expect(document.activeElement).toBe(symTrigger);

    // Path segment picker Escape + IME + defaultPrevented + focus restore
    const dirTrigger = screen.getByRole("button", { name: "src" });
    dirTrigger.focus();
    fireEvent.click(dirTrigger);
    const tree = await screen.findByRole("tree");

    parentSpy.mockClear();
    fireEvent.keyDown(tree, { key: "Escape", isComposing: true });
    fireEvent.keyDown(tree, { key: "Escape", keyCode: 229 });
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("tree")).toBeTruthy();

    // IME-composing Escape on breadcrumb path trigger while picker is open must not bubble
    parentSpy.mockClear();
    fireEvent.keyDown(dirTrigger, { key: "Escape", isComposing: true });
    fireEvent.keyDown(dirTrigger, { key: "Escape", keyCode: 229 });
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("tree")).toBeTruthy();

    const preventedDir = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedDir.preventDefault();
    act(() => { tree.dispatchEvent(preventedDir); });
    expect(screen.getByRole("tree")).toBeTruthy();

    parentSpy.mockClear();
    const escDir = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { tree.dispatchEvent(escDir); });
    expect(escDir.defaultPrevented).toBe(true);
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("tree")).toBeNull();
    expect(document.activeElement).toBe(dirTrigger);
  });

  it("FileViewerPanel go-to-line dialog guards IME/defaultPrevented Escape, stops propagation, and restores focus", async () => {
    const owner = { scopeId: "fv-esc", conversationId: null, executionCwd: "/repo", browserRoot: "/repo" };
    useAppStore.setState({ workingDirectory: "/repo", conversationId: null, workspaceFileTabs: [] });
    const tabId = useAppStore.getState().openWorkspaceFileTab(owner, "src/calc.py");
    const parentSpy = vi.fn();
    render(
      <div onKeyDown={parentSpy}>
        <FileViewerPanel tabId={tabId} />
      </div>,
    );
    const panel = await screen.findByRole("region", { name: "文件查看器：calc.py" });
    panel.focus();
    fireEvent.keyDown(panel, { key: "g", ctrlKey: true });
    const dialog = screen.getByRole("dialog", { name: "转到行" });
    const input = within(dialog).getByRole("textbox", { name: "行号" });
    await waitFor(() => expect(document.activeElement).toBe(input));

    // IME composing Escape must not close or bubble
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    act(() => { input.dispatchEvent(imeEsc); });
    expect(screen.getByRole("dialog", { name: "转到行" })).toBeTruthy();
    expect(parentSpy).not.toHaveBeenCalled();

    // defaultPrevented Escape must not close
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { input.dispatchEvent(prevented); });
    expect(screen.getByRole("dialog", { name: "转到行" })).toBeTruthy();

    // Normal Escape closes, prevents default, stops propagation, restores focus
    parentSpy.mockClear();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "转到行" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(panel));
  });

  it("FileViewerPanel go-to-line falls back to panel root from document.body and respects active focus traps", async () => {
    const owner = { scopeId: "fv-esc-body", conversationId: null, executionCwd: "/repo", browserRoot: "/repo" };
    useAppStore.setState({ workingDirectory: "/repo", conversationId: null, workspaceFileTabs: [] });
    const tabId = useAppStore.getState().openWorkspaceFileTab(owner, "src/body-focus.py");
    const view = render(<FileViewerPanel tabId={tabId} />);
    const panel = await screen.findByRole("region", { name: "文件查看器：body-focus.py" });

    // Trigger go-to-line while focus is on document.body
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(document.activeElement).toBe(document.body);
    act(() => { window.dispatchEvent(new CustomEvent("file-viewer:goto-line")); });
    const dialog = screen.getByRole("dialog", { name: "转到行" });
    const input = within(dialog).getByRole("textbox", { name: "行号" });
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "转到行" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(panel));
    expect(document.activeElement).not.toBe(document.body);

    // If a modal focus trap mounts as go-to-line closes, the microtask must not steal focus from the trap
    panel.focus();
    fireEvent.keyDown(panel, { key: "g", ctrlKey: true });
    const reopened = await screen.findByRole("dialog", { name: "转到行" });
    const closeBtn = within(reopened).getByRole("button", { name: "关闭跳转行" });
    act(() => {
      fireEvent.click(closeBtn);
      view.rerender(
        <>
          <FileViewerPanel tabId={tabId} />
          <ActiveTrapHarness />
        </>,
      );
    });
    const trapButton = screen.getByRole("button", { name: "Modal button" });
    trapButton.focus();
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(trapButton);
  });

  it("FileViewerPanel find bar guards IME/defaultPrevented Escape, dismisses from buttons, and respects active focus traps", async () => {
    const owner = { scopeId: "fv-find-esc", conversationId: null, executionCwd: "/repo", browserRoot: "/repo" };
    useAppStore.setState({ workingDirectory: "/repo", conversationId: null, workspaceFileTabs: [] });
    const tabId = useAppStore.getState().openWorkspaceFileTab(owner, "src/find-esc.py");
    const parentSpy = vi.fn();
    const view = render(
      <div onKeyDown={parentSpy}>
        <FileViewerPanel tabId={tabId} />
      </div>,
    );
    const panel = await screen.findByRole("region", { name: "文件查看器：find-esc.py" });
    panel.focus();
    fireEvent.keyDown(panel, { key: "f", ctrlKey: true });
    const findInput = await screen.findByRole("textbox", { name: "在文件中搜索" });
    await waitFor(() => expect(document.activeElement).toBe(findInput));

    // IME composing Escape (isComposing, keyCode 229, key Process) must not dismiss or bubble
    parentSpy.mockClear();
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    act(() => { findInput.dispatchEvent(imeEsc); });
    fireEvent.keyDown(findInput, { key: "Escape", keyCode: 229 });
    expect(parentSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(findInput, { key: "Process" });
    expect(screen.getByRole("textbox", { name: "在文件中搜索" })).toBeTruthy();

    // defaultPrevented Escape must not dismiss
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { findInput.dispatchEvent(prevented); });
    expect(screen.getByRole("textbox", { name: "在文件中搜索" })).toBeTruthy();

    // Normal Escape from close button dismisses, prevents default, stops propagation, and restores focus to panel
    const closeBtn = screen.getByRole("button", { name: "关闭搜索" });
    closeBtn.focus();
    parentSpy.mockClear();
    const btnEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { closeBtn.dispatchEvent(btnEsc); });
    expect(btnEsc.defaultPrevented).toBe(true);
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "在文件中搜索" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(panel));

    // If a focus trap mounts when find closes, microtask focus restore must not steal focus
    panel.focus();
    fireEvent.keyDown(panel, { key: "f", ctrlKey: true });
    const reopened = await screen.findByRole("textbox", { name: "在文件中搜索" });
    act(() => {
      fireEvent.keyDown(reopened, { key: "Escape" });
      view.rerender(
        <div onKeyDown={parentSpy}>
          <FileViewerPanel tabId={tabId} />
          <ActiveTrapHarness />
        </div>,
      );
    });
    const trapButton = screen.getByRole("button", { name: "Modal button" });
    trapButton.focus();
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(trapButton);
  });

  it("SidebarProjectHoverCard and PanelTabRename guard IME/defaultPrevented Escape and stop propagation", () => {
    const cancelProjectRename = vi.fn();
    const projectParentSpy = vi.fn();
    render(
      <div onKeyDown={projectParentSpy}>
        <SidebarProjectHoverCard
          left={20}
          top={20}
          label="Demo"
          path="/repo"
          totalCount={1}
          activeCount={0}
          unreadCount={0}
          waitingCount={0}
          primaryFolder="repo"
          pinned={false}
          renaming
          renameValue="Demo"
          onRenameValueChange={vi.fn()}
          onStartRename={vi.fn()}
          onCancelRename={cancelProjectRename}
          onKeepOpen={vi.fn()}
          onScheduleClose={vi.fn()}
          onClose={vi.fn()}
        />
      </div>,
    );
    const projectInput = screen.getByRole("textbox", { name: "项目名称" });
    fireEvent.keyDown(projectInput, { key: "Escape", isComposing: true });
    fireEvent.keyDown(projectInput, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(projectInput, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(projectInput, { key: "Process" });
    expect(cancelProjectRename).not.toHaveBeenCalled();
    const preventedProject = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedProject.preventDefault();
    act(() => { projectInput.dispatchEvent(preventedProject); });
    expect(cancelProjectRename).not.toHaveBeenCalled();
    const validProjectEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { projectInput.dispatchEvent(validProjectEsc); });
    expect(validProjectEsc.defaultPrevented).toBe(true);
    expect(cancelProjectRename).toHaveBeenCalledTimes(1);

    const finishTabRename = vi.fn();
    const tabParentSpy = vi.fn();
    render(
      <div onKeyDown={tabParentSpy}>
        <PanelTabRename
          icon={null}
          label="标签页标题"
          rename={{ value: "Tab 1", onRename: vi.fn(), onFinish: finishTabRename }}
        />
      </div>,
    );
    const tabInput = screen.getByRole("textbox", { name: "标签页标题" });
    fireEvent.keyDown(tabInput, { key: "Escape", isComposing: true });
    fireEvent.keyDown(tabInput, { key: "Escape", keyCode: 229 });
    expect(tabParentSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(tabInput, { key: "Process" });
    expect(finishTabRename).not.toHaveBeenCalled();
    const preventedTab = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedTab.preventDefault();
    act(() => { tabInput.dispatchEvent(preventedTab); });
    expect(finishTabRename).not.toHaveBeenCalled();
    tabParentSpy.mockClear();
    const validTabEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { tabInput.dispatchEvent(validTabEsc); });
    expect(validTabEsc.defaultPrevented).toBe(true);
    expect(tabParentSpy).not.toHaveBeenCalled();
    expect(finishTabRename).toHaveBeenCalledTimes(1);
  });

  it("DiffPanel PatchFailureDetailsDialog guards IME/defaultPrevented Escape, stops propagation, and restores focus", async () => {
    runtimeMocks.showConfirm.mockResolvedValueOnce(true);
    runtimeMocks.wsSendAwait.mockImplementation(async (cmd: { type?: string }) => {
      if (cmd?.type === "diff.git_revert_file") {
        return {
          type: "command_result",
          command: "diff.git_revert_file",
          level: "error",
          message: "Patch conflict",
          data: {
            status: "conflict",
            ok: false,
            applied: ["src/clean.ts"],
            applicable: [],
            skipped: ["src/skip.ts"],
            conflicts: [{ path: "src/app.ts", reason: "hunk rejected" }],
          },
        };
      }
      return { type: "command_result", level: "info", data: { ok: true } };
    });
    const prevReq = useAppStore.getState().requestGitComparison;
    useAppStore.setState({
      workingDirectory: "/repo",
      conversationId: "conv-diff-esc",
      pendingConversationSwitchId: null,
      pendingConversationCreateId: null,
      isConnected: true,
      diffReview: null,
      requestGitComparison: vi.fn(),
      gitChanges: {
        isGitRepo: true,
        workingTree: [],
        staged: [],
        untracked: [],
        loading: false,
        comparison: {
          source: "unstaged",
          files: [{ path: "src/app.ts", patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 }],
          loading: false,
          status: "success",
          snapshot: {
            conversationId: "conv-diff-esc",
            workspaceRoot: "/repo",
            source: "unstaged",
            generation: "snap-unstaged-1",
            hideWhitespace: false,
          },
        },
      } as never,
    });
    const parentSpy = vi.fn();
    render(
      <div onKeyDown={parentSpy}>
        <DiffPanel />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "未暂存", exact: true }));
    const discardBtn = await screen.findByRole("button", { name: "放弃 src/app.ts 的更改" });
    discardBtn.focus();
    fireEvent.click(discardBtn);
    await waitFor(() => expect(runtimeMocks.wsSendAwait).toHaveBeenCalledWith(
      expect.objectContaining({ type: "diff.git_revert_file", path: "src/app.ts" }),
      "diff.git_revert_file",
      { silent: true },
    ));

    const dialog = await screen.findByTestId("diff-patch-failure-dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("false");
    const closeBtn = within(dialog).getByRole("button", { name: "关闭" });
    closeBtn.focus();

    // IME composing Escape does not close or bubble
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    act(() => { closeBtn.dispatchEvent(imeEsc); });
    expect(screen.getByTestId("diff-patch-failure-dialog")).toBeTruthy();

    // defaultPrevented Escape does not close
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { closeBtn.dispatchEvent(prevented); });
    expect(screen.getByTestId("diff-patch-failure-dialog")).toBeTruthy();

    // Normal Escape closes, prevents default, stops propagation, and restores focus to trigger
    parentSpy.mockClear();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { closeBtn.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("diff-patch-failure-dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(discardBtn));
    useAppStore.setState({ requestGitComparison: prevReq });
  });

  it("EditorPanel status overflow popover layers Escape against IME/defaultPrevented/external/modal trap and restores focus", async () => {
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
        appMode: "chat",
        workingDirectory: "/repo",
        conversationId: null,
        activeEditorPath: null,
        workbenchPreferences: { ...previousPreferences, aiEnabled: true },
        editorTabs: [{
          id: "b18-compact-tab",
          path: "src/compact.ts",
          content: "let answer = 1;\n",
          original: "let answer = 1;\n",
          loading: false,
        }],
        activeTabPath: "src/compact.ts",
      });
      const view = render(
        <div>
          <input aria-label="External input" />
          <EditorPanel />
        </div>,
      );
      await screen.findByTestId("monaco-editor", {}, { timeout: 5000 });
      act(() => {
        for (const entry of observedStatusBars) {
          if (entry.element.isConnected) entry.callback([{ target: entry.element } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        }
      });
      const moreButton = await screen.findByRole("button", { name: "更多编辑器状态选项" });
      const ext = screen.getByLabelText("External input");
      fireEvent.click(moreButton);
      const popover = screen.getByRole("dialog", { name: "编辑器状态选项" });
      const predictBtn = within(popover).getByRole("button", { name: "触发代码预测" });

      // External editable Escape ignored
      ext.focus();
      fireEvent.keyDown(ext, { key: "Escape" });
      expect(screen.getByRole("dialog", { name: "编辑器状态选项" })).toBeTruthy();

      // IME composing Escape ignored
      predictBtn.focus();
      fireEvent.keyDown(predictBtn, { key: "Escape", isComposing: true });
      fireEvent.keyDown(predictBtn, { key: "Escape", keyCode: 229 });
      expect(screen.getByRole("dialog", { name: "编辑器状态选项" })).toBeTruthy();

      // defaultPrevented Escape ignored
      const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      prevented.preventDefault();
      act(() => { predictBtn.dispatchEvent(prevented); });
      expect(screen.getByRole("dialog", { name: "编辑器状态选项" })).toBeTruthy();

      // Active modal trap suppresses Escape
      view.rerender(
        <div>
          <input aria-label="External input" />
          <EditorPanel />
          <ActiveTrapHarness />
        </div>,
      );
      fireEvent.keyDown(predictBtn, { key: "Escape" });
      expect(screen.getByRole("dialog", { name: "编辑器状态选项" })).toBeTruthy();

      // Without modal trap, Escape closes popover, prevents default, and restores focus to moreButton
      view.rerender(
        <div>
          <input aria-label="External input" />
          <EditorPanel />
        </div>,
      );
      predictBtn.focus();
      const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      act(() => { predictBtn.dispatchEvent(esc); });
      expect(esc.defaultPrevented).toBe(true);
      expect(screen.queryByRole("dialog", { name: "编辑器状态选项" })).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(moreButton));
    } finally {
      rafSpy.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
      useAppStore.setState({ workbenchPreferences: previousPreferences });
    }
  });

  it("PdfAttachmentPreview restores focus to pin/toggle when closing draft and edit annotation popovers", async () => {
    const ownerKey = selectionQuoteOwnerKey("pdf-focus-conv", null);
    useSelectionQuoteStore.getState().clearOwner(ownerKey);
    useAppStore.setState({ conversationId: "pdf-focus-conv", activeConversationDraftId: null });
    addSelectionQuote(ownerKey, {
      kind: "pdf_comment",
      text: "PDF point on page 1",
      comment: "Check axis label",
      sourceLabel: "report.pdf",
      pageNumber: 1,
      annotationNumber: 1,
      pdfGeometry: { kind: "point", pagePoint: { x: 120, y: 160 }, pageSize: { width: 612, height: 792 } },
    });
    const [item] = useSelectionQuoteStore.getState().byOwner[ownerKey];
    const originalResizeObserver = globalThis.ResizeObserver;
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });

    try {
      render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="report.pdf" conversationId="pdf-focus-conv" />);
      const toggleBtn = await screen.findByTestId("pdf-annotation-mode-toggle");
      await waitFor(() => expect((toggleBtn as HTMLButtonElement).disabled).toBe(false));

      // Edit popover: Escape restores focus to the owning pin button
      const marker = await screen.findByTestId(`pdf-annotation-marker-${item.id}`);
      marker.focus();
      fireEvent.click(marker);
      const editInput = await screen.findByLabelText(/编辑批注内容|Edit annotation comment/);
      await waitFor(() => expect(document.activeElement).toBe(editInput));
      fireEvent.keyDown(editInput, { key: "Escape", isComposing: true });
      expect(screen.getByTestId("pdf-annotation-edit-popover")).toBeTruthy();
      fireEvent.keyDown(editInput, { key: "Escape" });
      expect(screen.queryByTestId("pdf-annotation-edit-popover")).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(marker));

      // Edit popover: Close button restores focus to the owning pin button
      fireEvent.click(marker);
      const closeBtn = within(await screen.findByTestId("pdf-annotation-edit-popover")).getByRole("button", { name: /关闭|Close/ });
      closeBtn.focus();
      fireEvent.click(closeBtn);
      await waitFor(() => expect(document.activeElement).toBe(marker));

      // Draft popover: enable annotation mode, click layer to open draft, Escape restores focus to toggleBtn
      fireEvent.click(toggleBtn);
      const layer = await screen.findByTestId("artifact-pdf-comment-layer");
      fireEvent.pointerDown(layer, { button: 0, pointerId: 1, clientX: 200, clientY: 200 });
      fireEvent.pointerUp(layer, { button: 0, pointerId: 1, clientX: 200, clientY: 200 });
      const draftInput = await screen.findByLabelText(/PDF 批注内容|PDF annotation comment/);
      draftInput.focus();
      fireEvent.keyDown(draftInput, { key: "Escape", isComposing: true });
      expect(screen.getByTestId("pdf-annotation-editor")).toBeTruthy();
      fireEvent.keyDown(draftInput, { key: "Escape" });
      expect(screen.queryByTestId("pdf-annotation-editor")).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(toggleBtn));

      // Delete annotation: focus falls back cleanly to toggleBtn (not document.body)
      fireEvent.click(marker);
      fireEvent.click(within(await screen.findByTestId("pdf-annotation-edit-popover")).getByRole("button", { name: /删除批注|Delete annotation/ }));
      await waitFor(() => expect(document.activeElement).toBe(toggleBtn));
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      useSelectionQuoteStore.getState().clearOwner(ownerKey);
    }
  });
});
