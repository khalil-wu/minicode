/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  searchWorkspaceFiles: vi.fn(),
  fsSearchFiles: vi.fn(),
  isDesktop: false,
  useRealFocusTrap: false,
}));

vi.mock("../protocol/workspace", () => ({
  searchWorkspaceFiles: (...args: unknown[]) => mocks.searchWorkspaceFiles(...args),
}));
vi.mock("../desktop/runtime", () => ({
  desktop: () => undefined,
  isDesktop: () => mocks.isDesktop,
  runtime: () => undefined,
  fsSearchFiles: (...args: unknown[]) => mocks.fsSearchFiles(...args),
}));
vi.mock("../hooks/useFocusTrap", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useFocusTrap")>();
  return {
    useFocusTrap: (isActive: boolean, fallbackFocusRef?: { current: HTMLElement | null }) =>
      mocks.useRealFocusTrap ? actual.useFocusTrap(isActive, fallbackFocusRef) : undefined,
    hasActiveFocusTrap: () => (mocks.useRealFocusTrap ? actual.hasActiveFocusTrap() : false),
    getPreviouslyFocusedElement: (container?: HTMLElement | null) =>
      mocks.useRealFocusTrap ? actual.getPreviouslyFocusedElement(container) : null,
  };
});

import { QuickOpen } from "./QuickOpen";
import { CommandPalette } from "./CommandPalette";
import { clearAllOverlayReturnFocus, getOverlayReturnFocus, handoffOverlayReturnFocus } from "./CommandPaletteHandoff";
import { registerWorkspaceEditorSurface } from "../panels/applyWorkspaceBufferEdits";
import { useAppStore } from "../stores";
import { resetEditorDraftStorageForTests } from "../stores/editor-drafts";

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
};

describe("QuickOpen", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    // Fake the search debounce while leaving IndexedDB's tasks runnable.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    mocks.searchWorkspaceFiles.mockReset();
    mocks.fsSearchFiles.mockReset();
    mocks.isDesktop = false;
    mocks.useRealFocusTrap = false;
    clearAllOverlayReturnFocus();
    useAppStore.setState({
      quickOpenVisible: true,
      quickOpenResults: [],
      quickOpenLoading: false,
      commandPaletteOpen: false,
      commandPaletteInitialQuery: "",
      editorTabs: [],
      closedEditorTabs: [],
      activeTabPath: null,
      editorOpenRequests: [],
      workingDirectory: "C:\\workspace-a",
      conversationId: "conversation-a",
      runtimeCapabilities: {},
    });
  });

  afterEach(async () => {
    cleanup();
    clearAllOverlayReturnFocus();
    mocks.useRealFocusTrap = false;
    await resetEditorDraftStorageForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("leaves composition-confirm Escape in the input and keeps combobox options out of Tab order", () => {
    useAppStore.setState({ editorTabs: [{ id: "recent", path: "current.ts", content: "", original: "", loading: false }] });
    render(<QuickOpen />);
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(useAppStore.getState().quickOpenVisible).toBe(true);
    expect(screen.getByRole("option").tabIndex).toBe(-1);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(useAppStore.getState().quickOpenVisible).toBe(false);
  });

  it("keeps keyboard results in view and does not open a file while composing Chinese text", () => {
    useAppStore.setState({ editorTabs: Array.from({ length: 20 }, (_, index) => ({
      id: `recent-${index}`, path: `src/file-${index}.ts`, content: "", original: "", loading: false,
    })) });
    render(<QuickOpen />);
    const input = screen.getByRole("combobox", { name: "搜索文件" });
    for (let index = 0; index < 19; index++) fireEvent.keyDown(input, { key: "ArrowDown" });
    const last = screen.getAllByRole("option")[19];
    expect(last.getAttribute("aria-selected")).toBe("true");
    expect(vi.mocked(last.scrollIntoView).mock.instances.at(-1)).toBe(last);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(useAppStore.getState().editorOpenRequests).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useAppStore.getState().editorOpenRequests.at(-1)?.path).toBe("src/file-19.ts");
  });

  it("drops a late result from an older query", async () => {
    const first = deferred<Array<{ path: string; name: string }>>();
    const second = deferred<Array<{ path: string; name: string }>>();
    mocks.searchWorkspaceFiles
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    render(<QuickOpen />);
    const input = screen.getByRole("combobox", { name: "搜索文件" });

    fireEvent.change(input, { target: { value: "rea" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.change(input, { target: { value: "read" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    first.resolve([{ path: "README.md", name: "README.md" }]);
    await act(async () => { await Promise.resolve(); });
    expect(useAppStore.getState().quickOpenResults).toEqual([]);

    second.resolve([{ path: "src/reader.ts", name: "reader.ts" }]);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("option", { name: /reader\.ts/ })).toBeTruthy();
    expect(mocks.searchWorkspaceFiles).toHaveBeenNthCalledWith(
      1,
      "C:\\workspace-a",
      "rea",
      20,
      "file",
      undefined,
      expect.any(AbortSignal),
    );
  });

  it("does not publish a result under a different workspace", async () => {
    const pending = deferred<Array<{ path: string; name: string }>>();
    mocks.searchWorkspaceFiles.mockReturnValueOnce(pending.promise).mockResolvedValue([{ path: "src/new-app.ts", name: "new-app.ts" }]);
    render(<QuickOpen />);
    fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), { target: { value: "app" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    act(() => { useAppStore.setState({ workingDirectory: "C:\\workspace-b" }); });
    pending.resolve([{ path: "src/app.ts", name: "app.ts" }]);
    await act(async () => { await Promise.resolve(); });

    expect(useAppStore.getState().quickOpenResults).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.searchWorkspaceFiles).toHaveBeenLastCalledWith("C:\\workspace-b", "app", 20, "file", undefined, expect.any(AbortSignal));
    expect(screen.getByRole("option", { name: /new-app\.ts/ })).toBeTruthy();
  });

  it("shows search failures instead of reporting an empty workspace", async () => {
    mocks.searchWorkspaceFiles.mockRejectedValue(new Error("服务不可用"));
    render(<QuickOpen />);
    fireEvent.change(screen.getByRole("combobox", { name: "搜索文件" }), { target: { value: "app" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByRole("alert").textContent).toContain("服务不可用");
    expect(screen.queryByText("未找到文件。")).toBeNull();
  });

  it("clears already completed results as soon as the workspace changes", async () => {
    mocks.searchWorkspaceFiles.mockResolvedValueOnce([{ path: "old.ts", name: "old.ts" }]);
    render(<QuickOpen />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "file" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByRole("option", { name: /old\.ts/ })).toBeTruthy();

    act(() => useAppStore.setState({ workingDirectory: "C:\\workspace-b" }));

    expect(screen.queryByRole("option", { name: /old\.ts/ })).toBeNull();
    expect(useAppStore.getState().quickOpenResults).toEqual([]);
  });

  it("cancels queued searches when the input is cleared or the dialog closes", async () => {
    render(<QuickOpen />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "first" } });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.searchWorkspaceFiles).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "second" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.searchWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("allows Enter to open the first result after ArrowDown during loading", async () => {
    mocks.searchWorkspaceFiles.mockResolvedValue([{ path: "first.ts", name: "first.ts" }]);
    render(<QuickOpen />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "first" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useAppStore.getState().editorOpenRequests.at(-1)?.path).toBe("first.ts");
  });

  it.each([false, true])("retains the 200 ms input debounce in desktop mode %s", async (desktop) => {
    mocks.isDesktop = desktop;
    const request = deferred<Array<{ path: string; name: string }>>();
    const search = desktop ? mocks.fsSearchFiles : mocks.searchWorkspaceFiles;
    search.mockReturnValue(request.promise);
    render(<QuickOpen />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "app" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    expect(search).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(search).toHaveBeenCalledTimes(1);
    const signal = search.mock.calls[0][desktop ? 4 : 5] as AbortSignal;
    expect(signal.aborted).toBe(false);
    request.resolve([{ path: "app.ts", name: "app.ts" }]);
    await act(async () => { await request.promise; });
    expect(screen.getByRole("option", { name: /app\.ts/ })).toBeTruthy();
  });

  it("aborts the older request without publishing its cancellation error", async () => {
    const first = deferred<Array<{ path: string; name: string }>>();
    const second = deferred<Array<{ path: string; name: string }>>();
    mocks.searchWorkspaceFiles.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<QuickOpen />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "old" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const original = mocks.searchWorkspaceFiles.mock.calls[0][5] as AbortSignal;
    original.addEventListener("abort", () => first.reject(original.reason), { once: true });
    fireEvent.change(input, { target: { value: "latest" } });
    await act(async () => { await Promise.resolve(); });
    expect(original.aborted).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(useAppStore.getState().quickOpenLoading).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    second.resolve([{ path: "latest.ts", name: "latest.ts" }]);
    await act(async () => { await second.promise; });
    expect(screen.getByRole("option", { name: /latest\.ts/ })).toBeTruthy();
  });

  it("cancels and replaces the query when another conversation has the same workspace", async () => {
    const first = deferred<Array<{ path: string; name: string }>>();
    const second = deferred<Array<{ path: string; name: string }>>();
    mocks.searchWorkspaceFiles.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<QuickOpen />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "app" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const original = mocks.searchWorkspaceFiles.mock.calls[0][5] as AbortSignal;
    act(() => useAppStore.setState({ conversationId: "conversation-b" }));
    expect(original.aborted).toBe(true);
    first.resolve([{ path: "old-owner.ts", name: "old-owner.ts" }]);
    await act(async () => { await first.promise; });
    expect(screen.queryByRole("option")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    expect(mocks.searchWorkspaceFiles).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    second.resolve([{ path: "new-owner.ts", name: "new-owner.ts" }]);
    await act(async () => { await second.promise; });
    expect(screen.getByRole("option", { name: /new-owner\.ts/ })).toBeTruthy();
  });

  it.each(["clear", "close", "disable", "unmount"])("cancels an already started query on %s", async (action) => {
    const request = deferred<Array<{ path: string; name: string }>>();
    mocks.searchWorkspaceFiles.mockReturnValue(request.promise);
    const view = render(<QuickOpen />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "app" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const original = mocks.searchWorkspaceFiles.mock.calls[0][5] as AbortSignal;
    if (action === "clear") fireEvent.change(input, { target: { value: "" } });
    else if (action === "close") fireEvent.keyDown(input, { key: "Escape" });
    else if (action === "disable") act(() => useAppStore.setState({ runtimeCapabilities: { feature_flags: { global_search: { enabled: false } } } }));
    else view.unmount();
    expect(original.aborted).toBe(true);
    request.resolve([{ path: "late.ts", name: "late.ts" }]);
    await act(async () => { await request.promise; });
    expect(useAppStore.getState().quickOpenResults).toEqual([]);
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("applies Codex command menu surface classes and updates keyboard aria-selected options", async () => {
    mocks.searchWorkspaceFiles.mockResolvedValue([
      { path: "src/alpha.ts", name: "alpha.ts" },
      { path: "src/beta.ts", name: "beta.ts" },
    ]);
    render(<QuickOpen />);
    const dialog = screen.getByRole("dialog", { name: "快速打开文件" });
    expect(dialog.classList.contains("quick-open-surface")).toBe(true);
    const input = screen.getByRole("combobox", { name: "搜索文件" });
    expect(input.classList.contains("quick-open-input")).toBe(true);

    fireEvent.change(input, { target: { value: "src" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options.every((option) => option.classList.contains("quick-open-option"))).toBe(true);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[1].getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[0].getAttribute("aria-selected")).toBe("false");
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-1");
  });

  it("retries failed searches with Enter and click while preserving owner and cancellation boundaries", async () => {
    const retriedRequest = deferred<Array<{ path: string; name: string }>>();
    mocks.searchWorkspaceFiles
      .mockRejectedValueOnce(new Error("工作区暂时不可用 (403)"))
      .mockRejectedValueOnce(new Error("工作区仍不可用 (403)"))
      .mockResolvedValueOnce([{ path: "src/recovered.ts", name: "recovered.ts" }]);

    render(<QuickOpen />);
    const input = screen.getByRole("combobox", { name: "搜索文件" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "recovered.ts" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    expect(screen.getByRole("alert").textContent).toContain("工作区暂时不可用 (403)");
    const retryOption = screen.getByRole("option", { name: /重试搜索/ });
    expect(retryOption.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-retry");
    expect(input.value).toBe("recovered.ts");

    // Enter retries immediately without needing a query edit.
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.searchWorkspaceFiles).toHaveBeenCalledTimes(2);
    expect(mocks.searchWorkspaceFiles).toHaveBeenLastCalledWith("C:\\workspace-a", "recovered.ts", 20, "file", undefined, expect.any(AbortSignal));
    expect(screen.getByRole("alert").textContent).toContain("工作区仍不可用 (403)");

    // Clicking the retry option after recovery clears the error and reveals the file result.
    fireEvent.click(screen.getByRole("option", { name: /重试搜索/ }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("option", { name: /重试搜索/ })).toBeNull();
    expect(screen.getByRole("option", { name: /recovered\.ts/ })).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(useAppStore.getState().editorOpenRequests.at(-1)?.path).toBe("src/recovered.ts");

    // Normal empty results do not display error alerts or a retry option.
    mocks.searchWorkspaceFiles.mockResolvedValueOnce([]);
    act(() => { useAppStore.setState({ quickOpenVisible: true }); });
    const reopenedInput = screen.getByRole("combobox", { name: "搜索文件" });
    fireEvent.change(reopenedInput, { target: { value: "missing-file" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("option", { name: /重试搜索/ })).toBeNull();
    expect(screen.getByText("未找到文件。")).toBeTruthy();

    // Ownership switch aborts an in-flight retry so stale results never land.
    mocks.searchWorkspaceFiles
      .mockRejectedValueOnce(new Error("临时错误"))
      .mockReturnValueOnce(retriedRequest.promise);
    fireEvent.change(reopenedInput, { target: { value: "owner-bound" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.keyDown(reopenedInput, { key: "Enter" });
    const retrySignal = mocks.searchWorkspaceFiles.mock.calls.at(-1)?.[5] as AbortSignal;
    act(() => { useAppStore.setState({ conversationId: "conversation-b" }); });
    expect(retrySignal.aborted).toBe(true);
    retriedRequest.resolve([{ path: "stale.ts", name: "stale.ts" }]);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("option", { name: /stale\.ts/ })).toBeNull();
  });

  it("opens matching absolute paths and shows distinct recovery hints for directories and outside-workspace paths", async () => {
    const { setWorkspaceSearchEmptyReason } = await import("../protocol/workspace-owner");
    const dirEmpty: Array<{ path: string; name: string }> = [];
    setWorkspaceSearchEmptyReason(dirEmpty, "directory");
    mocks.searchWorkspaceFiles
      .mockResolvedValueOnce([{ path: "src/deep/空格 目录/same-name.ts", name: "same-name.ts", score: 1000, kind: "file" }])
      .mockResolvedValueOnce(dirEmpty)
      .mockResolvedValueOnce([]);

    render(<QuickOpen />);
    const input = screen.getByRole("combobox", { name: "搜索文件" });

    fireEvent.change(input, { target: { value: "C:\\workspace-a\\src\\deep\\空格 目录\\same-name.ts" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useAppStore.getState().editorOpenRequests.at(-1)?.path).toBe("src/deep/空格 目录/same-name.ts");

    act(() => { useAppStore.setState({ quickOpenVisible: true }); });
    const reopened = screen.getByRole("combobox", { name: "搜索文件" });
    fireEvent.change(reopened, { target: { value: "C:\\workspace-a\\src\\deep" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText("路径指向目录，请输入文件路径。")).toBeTruthy();

    fireEvent.change(reopened, { target: { value: "C:\\outside\\secret.ts" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText("路径超出当前工作区范围。")).toBeTruthy();
  });

  it("mounts inside the unified search container alongside preserved quick-open hooks", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src.v2/overlays/UnifiedSearchDialog.css"), "utf8");
    render(<QuickOpen />);
    const dialog = screen.getByRole("dialog", { name: "快速打开文件" });
    const backdrop = dialog.parentElement as HTMLElement;
    expect(backdrop.classList.contains("overlay-backdrop")).toBe(true);
    expect(backdrop.classList.contains("unified-search-backdrop")).toBe(true);
    expect(dialog.classList.contains("quick-open-surface")).toBe(true);
    expect(dialog.classList.contains("unified-search-dialog")).toBe(true);
    expect(css).toContain("--dialog-overlay");
    expect(css).toContain("min(48rem, calc(92vw / var(--codex-window-zoom, 1)))");
    expect(css).toContain("min(440px, max(120px, calc(90vh / var(--codex-window-zoom, 1) - 64px)))");
    expect(css).toContain("height: var(--command-menu-max-height)");
    expect(css).toContain("border-radius: 16px");
    expect(css).toContain("backdrop-filter: blur(24px)");
  });

  it("keeps standard backdrop-filter: blur(24px) and 65% surface after LightningCSS production minification", async () => {
    const { readFileSync } = await import("node:fs");
    const { createRequire } = await import("node:module");
    const { resolve } = await import("node:path");
    const require = createRequire(import.meta.url);
    const { transform } = require("lightningcss") as typeof import("lightningcss");
    const css = readFileSync(resolve(process.cwd(), "src.v2/overlays/UnifiedSearchDialog.css"), "utf8");
    const minified = transform({
      filename: "UnifiedSearchDialog.css",
      code: Buffer.from(css),
      minify: true,
    }).code.toString();
    expect(minified).toMatch(/(?<!-)backdrop-filter:\s*blur\(24px\)/);
    expect(minified).toContain("65%");
  });

  it("never places standard backdrop-filter before -webkit-backdrop-filter in src.v2 CSS blocks", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join, relative, resolve } = await import("node:path");
    const rootDir = resolve(process.cwd(), "src.v2");
    const cssFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".css")) cssFiles.push(full);
      }
    };
    walk(rootDir);

    const violations: string[] = [];
    for (const file of cssFiles) {
      const content = readFileSync(file, "utf8");
      for (const block of content.split("}")) {
        const body = block.split("{").pop() ?? "";
        const propNames = body
          .split(";")
          .map((decl) => decl.trim())
          .filter(Boolean)
          .map((decl) => decl.split(":")[0].trim());
        const standardIdx = propNames.indexOf("backdrop-filter");
        const webkitIdx = propNames.indexOf("-webkit-backdrop-filter");
        if (standardIdx !== -1 && webkitIdx !== -1 && standardIdx < webkitIdx) {
          violations.push(relative(rootDir, file));
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps the app command menu's active editor action executable in Code mode", async () => {
    const formatRun = vi.fn();
    const editorFocus = vi.fn();
    const unregister = registerWorkspaceEditorSurface("C:\\workspace-a", "src/app.ts", {
      getSelection: () => null,
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getModel: () => null,
      getAction: (id) => (id === "editor.action.formatDocument" ? { run: formatRun } : null),
      executeEdits: () => {},
      focus: editorFocus,
      onDidChangeCursorPosition: () => ({ dispose() {} }),
      onDidChangeCursorSelection: () => ({ dispose() {} }),
      onDidChangeModel: () => ({ dispose() {} }),
      onDidChangeModelContent: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    });
    try {
      useAppStore.setState({
        appMode: "code",
        quickOpenVisible: false,
        commandPaletteOpen: false,
        commandPaletteInitialQuery: "",
        workingDirectory: "C:\\workspace-a",
        activeTabPath: "src/app.ts",
        panelSlots: [{ id: "editor-1", kind: "editor", label: "Editor", focused: true }],
      });
      render(
        <>
          <QuickOpen />
          <CommandPalette />
        </>,
      );

      act(() => useAppStore.getState().openCommandPalette("Format Document"));

      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(useAppStore.getState().commandPaletteOpen).toBe(true);
      const paletteInput = screen.getByPlaceholderText("搜索命令或会话…") as HTMLInputElement;
      expect(paletteInput.value).toBe("Format Document");

      const options = screen.getAllByRole("option");
      expect(options).toHaveLength(1);
      expect(options[0].textContent).toContain("格式化文档");

      fireEvent.keyDown(paletteInput, { key: "Enter" });
      await act(async () => {
        await Promise.resolve();
      });

      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(useAppStore.getState().commandPaletteInitialQuery).toBe("");
      expect(editorFocus).toHaveBeenCalledTimes(1);
      expect(formatRun).toHaveBeenCalledTimes(1);

      // Reopening CommandPalette via normal toggle starts with an empty query.
      act(() => useAppStore.getState().toggleCommandPalette());
      expect((screen.getByPlaceholderText("搜索命令或会话…") as HTMLInputElement).value).toBe("");
    } finally {
      unregister();
    }
  });

  it("forwards Code > queries to the active editor's native command picker", () => {
    useAppStore.setState({ appMode: "code" });
    const openCommands = vi.fn();
    window.addEventListener("editor:open-commands", openCommands);
    try {
      render(<QuickOpen />);
      const input = screen.getByRole("combobox", { name: "搜索文件" });
      fireEvent.change(input, { target: { value: ">Format Document" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(openCommands).toHaveBeenCalledTimes(1);
      expect(openCommands.mock.calls[0][0].detail).toEqual({ query: "Format Document" });
    } finally { window.removeEventListener("editor:open-commands", openCommands); }
  });

  it("shows recently closed files in empty QuickOpen alongside open tabs and reopens them on Enter", () => {
    useAppStore.setState({
      quickOpenVisible: true,
      workingDirectory: "C:\\workspace-a",
      editorTabs: [
        { id: "open-1", path: "src/open.ts", content: "", original: "", loading: false, lastActivated: 10 },
      ],
      closedEditorTabs: ["src/older.ts", "src/open.ts", "src/recent-closed.ts"],
    });
    render(<QuickOpen />);

    expect(screen.getByText("打开的文件")).toBeTruthy();
    expect(screen.getByText("最近关闭")).toBeTruthy();

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0].textContent).toContain("open.ts");
    expect(options[1].textContent).toContain("recent-closed.ts");
    expect(options[2].textContent).toContain("older.ts");

    // Navigate down to the most recently closed file and open it.
    const input = screen.getByRole("combobox", { name: "搜索文件" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(useAppStore.getState().editorOpenRequests.at(-1)?.path).toBe("src/recent-closed.ts");
    expect(useAppStore.getState().quickOpenVisible).toBe(false);
  });

  it("shows recently closed files in empty QuickOpen even when all editor tabs are closed", () => {
    useAppStore.setState({
      quickOpenVisible: true,
      workingDirectory: "C:\\workspace-a",
      editorTabs: [],
      closedEditorTabs: ["src/first-closed.ts", "src/last-closed.ts"],
    });
    render(<QuickOpen />);

    expect(screen.queryByText("打开的文件")).toBeNull();
    expect(screen.getByText("最近关闭")).toBeTruthy();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0].textContent).toContain("last-closed.ts");
    expect(options[1].textContent).toContain("first-closed.ts");
  });

  it("A11Y-04 & W6CSS-06: announces filtered result counts via polite status live region and avoids low-opacity unselected options", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const quickOpenCss = readFileSync(resolve(process.cwd(), "src.v2/overlays/QuickOpen.css"), "utf8");
    expect(quickOpenCss).not.toMatch(/\.quick-open-option\s*\{[^}]*opacity:\s*0\.78/);

    useAppStore.setState({
      quickOpenVisible: true,
      workingDirectory: "C:\\workspace-a",
      editorTabs: [
        { id: "open-1", path: "src/alpha.ts", content: "", original: "", loading: false },
        { id: "open-2", path: "src/beta.ts", content: "", original: "", loading: false },
      ],
    });
    const view = render(<QuickOpen />);
    const liveStatus = view.container.querySelector('[role="status"][aria-live="polite"]');
    expect(liveStatus?.textContent).toContain("共 2 个匹配文件");
  });

  it("hands off return focus from non-code QuickOpen > prefix to CommandPalette and restores it on Escape", () => {
    mocks.useRealFocusTrap = true;
    useAppStore.setState({
      appMode: "cowork",
      quickOpenVisible: false,
      commandPaletteOpen: false,
      commandPaletteInitialQuery: "",
    });
    render(
      <>
        <button type="button">Trigger button</button>
        <QuickOpen />
        <CommandPalette />
      </>,
    );
    const trigger = screen.getByRole("button", { name: "Trigger button" });

    // 1. Direct non-code QuickOpen -> `>打开设置` -> CommandPalette -> Escape restores trigger.
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    act(() => useAppStore.getState().toggleQuickOpen());
    const qoInput = screen.getByRole("combobox", { name: "搜索文件" });
    expect(document.activeElement).toBe(qoInput);

    fireEvent.change(qoInput, { target: { value: ">打开设置" } });
    fireEvent.keyDown(qoInput, { key: "Enter" });

    expect(useAppStore.getState().quickOpenVisible).toBe(false);
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    expect(useAppStore.getState().commandPaletteInitialQuery).toBe("打开设置");
    expect(getOverlayReturnFocus("quickOpen")).toBeNull();
    expect(getOverlayReturnFocus("commandPalette")).toBe(trigger);
    const paletteInput = screen.getByRole<HTMLInputElement>("combobox", { name: "搜索命令或会话" });
    expect(paletteInput.value).toBe("打开设置");
    expect(document.activeElement).toBe(paletteInput);

    fireEvent.keyDown(paletteInput, { key: "Escape" });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(getOverlayReturnFocus("commandPalette")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 2. Prior quickOpen handoff target is forwarded across non-code `>` prefix -> CommandPalette -> Escape.
    trigger.blur();
    handoffOverlayReturnFocus("quickOpen", trigger);
    act(() => useAppStore.getState().toggleQuickOpen());
    const qoInput2 = screen.getByRole("combobox", { name: "搜索文件" });
    expect(document.activeElement).toBe(qoInput2);
    expect(getOverlayReturnFocus("quickOpen")).toBe(trigger);

    fireEvent.change(qoInput2, { target: { value: ">theme" } });
    fireEvent.keyDown(qoInput2, { key: "Enter" });

    expect(useAppStore.getState().quickOpenVisible).toBe(false);
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    expect(getOverlayReturnFocus("quickOpen")).toBeNull();
    expect(getOverlayReturnFocus("commandPalette")).toBe(trigger);
    const paletteInput2 = screen.getByRole<HTMLInputElement>("combobox", { name: "搜索命令或会话" });
    expect(paletteInput2.value).toBe("theme");
    expect(document.activeElement).toBe(paletteInput2);

    fireEvent.keyDown(paletteInput2, { key: "Escape" });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(getOverlayReturnFocus("commandPalette")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
