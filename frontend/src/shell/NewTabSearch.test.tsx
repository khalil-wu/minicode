/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { __resetOpenWebInBrowserForTests, focusBrowserAddressBar, subscribeBrowserRequests } from "../chat/open-web-in-browser";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { useAppStore } from "../stores";
import { NewTabSearch } from "./NewTabSearch";

const ShortcutHarness = () => {
  useKeyboardShortcuts();
  return null;
};

const fixture = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("../desktop/runtime", async importOriginal => ({ ...await importOriginal<object>(), isDesktop: () => false }));
vi.mock("../protocol/workspace", async importOriginal => ({ ...await importOriginal<object>(), searchWorkspaceFiles: fixture.search }));

beforeEach(() => {
  __resetOpenWebInBrowserForTests();
  fixture.search.mockReset().mockResolvedValue([{ path: "C:/workspace-a/README.md", name: "README.md" }]);
  useAppStore.setState({
    workingDirectory: "C:/workspace-a",
    conversationId: "owner-a",
    pendingConversationSwitchId: null,
    editorTabs: [],
    runtimeCapabilities: null,
    rightStackTab: "newtab",
    rightPanelOpen: true,
    shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("opens a result through the current workspace file owner", async () => {
  const onOpenFile = vi.fn();
  render(<NewTabSearch active onOpenFile={onOpenFile} onOpenUrl={vi.fn()} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input); fireEvent.change(input, { target: { value: "readme" } });
  const option = await screen.findByRole("option", { name: "README.md" });
  expect(fixture.search).toHaveBeenCalledWith("C:/workspace-a", "readme", 8, "file", undefined, expect.any(AbortSignal));
  fireEvent.click(option);
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith({ path: "C:/workspace-a/README.md", name: "README.md" });
});

it("discards late file suggestions after switching chats", async () => {
  let resolve!: (files: { path: string; name: string }[]) => void;
  fixture.search.mockImplementation(() => new Promise(result => { resolve = result; }));
  const onOpenFile = vi.fn();
  render(<NewTabSearch active onOpenFile={onOpenFile} onOpenUrl={vi.fn()} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input); fireEvent.change(input, { target: { value: "readme" } });
  await waitFor(() => expect(fixture.search).toHaveBeenCalledOnce());
  const signal = fixture.search.mock.calls[0][5] as AbortSignal;
  act(() => useAppStore.setState({ conversationId: "owner-b", workingDirectory: "C:/workspace-b" }));
  await act(async () => resolve([{ path: "C:/workspace-a/README.md", name: "README.md" }]));
  expect(signal.aborted).toBe(true);
  expect(screen.queryByRole("option")).toBeNull();
  expect(input).toHaveProperty("value", "");
  expect(onOpenFile).not.toHaveBeenCalled();
});

it("passes a typed URL to the browser without a file request", () => {
  const onOpenUrl = vi.fn();
  render(<NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={onOpenUrl} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input); fireEvent.change(input, { target: { value: "https://example.test/path" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onOpenUrl).toHaveBeenCalledExactlyOnceWith("https://example.test/path");
  expect(fixture.search).not.toHaveBeenCalled();
});

it.each([
  ["localhost:43176/page", "http://localhost:43176/page"],
  ["[::1]:43176/page", "http://[::1]:43176/page"],
  ["example.test:8443/path", "https://example.test:8443/path"],
  ["file:///tmp/reference.html", "file:///tmp/reference.html"],
])("uses the browser address rules for %s", (value, expected) => {
  const onOpenUrl = vi.fn();
  render(<NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={onOpenUrl} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input); fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onOpenUrl).toHaveBeenCalledExactlyOnceWith(expected);
});

it("does not reuse a previous workspace's cached results for the same query", async () => {
  const onOpenFile = vi.fn();
  render(<NewTabSearch active onOpenFile={onOpenFile} onOpenUrl={vi.fn()} />);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input); fireEvent.change(input, { target: { value: "readme" } });
  await screen.findByRole("option", { name: "README.md" });
  fixture.search.mockImplementation(() => new Promise(() => {}));
  act(() => useAppStore.setState({ conversationId: "owner-b", workingDirectory: "C:/workspace-b" }));
  fireEvent.focus(input); fireEvent.change(input, { target: { value: "readme" } });
  expect(screen.queryByRole("option", { name: "README.md" })).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onOpenFile).not.toHaveBeenCalled();
});

it("localizes search input accessible label and placeholder across zh-CN and en-US", () => {
  const { rerender } = render(<LanguageProvider locale="zh-CN"><NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={vi.fn()} /></LanguageProvider>);
  expect(screen.getByRole("combobox", { name: "搜索文件或输入网址" })).toHaveProperty("placeholder", "搜索文件或输入网址");

  rerender(<LanguageProvider locale="en-US"><NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={vi.fn()} /></LanguageProvider>);
  expect(screen.getByRole("combobox", { name: "Search files or enter a URL" })).toHaveProperty("placeholder", "Search files or enter a URL");
});

it("autofocuses with preventScroll when mounted active or reactivated without stealing focus while inactive", () => {
  const focusSpy = vi.spyOn(HTMLInputElement.prototype, "focus");
  const { rerender } = render(<>
    <button type="button">Outside trigger</button>
    <NewTabSearch active={false} onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
  </>);
  const outside = screen.getByRole("button", { name: "Outside trigger" });
  outside.focus();
  expect(document.activeElement).toBe(outside);
  expect(focusSpy).not.toHaveBeenCalled();

  rerender(<>
    <button type="button">Outside trigger</button>
    <NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
  </>);
  const input = screen.getByRole("combobox");
  expect(document.activeElement).toBe(input);
  expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

  outside.focus();
  act(() => useAppStore.setState({ pendingConversationSwitchId: "owner-pending" }));
  rerender(<>
    <button type="button">Outside trigger</button>
    <NewTabSearch active={false} onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
  </>);
  rerender(<>
    <button type="button">Outside trigger</button>
    <NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
  </>);
  expect(document.activeElement).toBe(outside);

  act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
  expect(document.activeElement).toBe(input);
});

it("handles Cmd/Ctrl+L and focusBrowserAddressBar in-place on newtab, and routes to browser when newtab is inactive", () => {
  const requests: Array<{ kind: string }> = [];
  const unsubscribe = subscribeBrowserRequests(request => requests.push(request));
  try {
    useAppStore.setState({
      settingsOpen: false, modelsOpen: false, shortcutsHelpOpen: false, liveArtifactsOpen: false,
      agentEditorOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
      rightStackTab: "newtab",
      editorTabs: [{ id: "tab-1", path: "C:/workspace-a/src/index.ts", dirty: false, lastActivated: 10 }],
    });
    const { rerender } = render(<>
      <ShortcutHarness />
      <button type="button">Empty area</button>
      <NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
    </>);
    const input = screen.getByRole("combobox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "example query" } });
    fireEvent.blur(input);
    screen.getByRole("button", { name: "Empty area" }).focus();
    expect(document.activeElement).not.toBe(input);

    act(() => focusBrowserAddressBar());
    expect(useAppStore.getState().rightStackTab).toBe("newtab");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("example query".length);
    expect(requests).toEqual([]);

    fireEvent.change(input, { target: { value: "" } });
    screen.getByRole("button", { name: "Empty area" }).focus();
    const mod = navigator.platform.toUpperCase().includes("MAC") ? { metaKey: true } : { ctrlKey: true };
    fireEvent.keyDown(document, { key: "l", code: "KeyL", ...mod });
    expect(useAppStore.getState().rightStackTab).toBe("newtab");
    expect(document.activeElement).toBe(input);
    // Codex 219529 workspace provider returns no suggestions for an empty query.
    expect(screen.queryByRole("listbox")).toBeNull();

    rerender(<>
      <ShortcutHarness />
      <button type="button">Empty area</button>
      <NewTabSearch active={false} onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
    </>);
    act(() => useAppStore.setState({ rightStackTab: "files" }));
    act(() => focusBrowserAddressBar());
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(requests.map(item => item.kind)).toContain("focus-address");
  } finally {
    unsubscribe();
  }
});

it("falls back to Google search on plain-text Enter, supports ArrowDown file selection, and guards IME or owner switches", async () => {
  vi.useFakeTimers();
  try {
    fixture.search.mockResolvedValue([]);
    const onOpenFile = vi.fn();
    const onOpenUrl = vi.fn();
    render(<NewTabSearch active onOpenFile={onOpenFile} onOpenUrl={onOpenUrl} />);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "parity audit unusual query" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(160);
    });
    // Browser new-tab surfaces append the Codex "Search the web for ‘{query}’" suggestion.
    expect(screen.getByRole("option", { name: /parity audit unusual query/ })).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(onOpenUrl).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenUrl).toHaveBeenCalledExactlyOnceWith("https://www.google.com/search?q=parity+audit+unusual+query");
    expect(onOpenFile).not.toHaveBeenCalled();

    onOpenUrl.mockClear();
    fixture.search.mockResolvedValue([{ path: "C:/workspace-a/README.md", name: "README.md" }]);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "readme" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(screen.getByRole("option", { name: "README.md" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith({ path: "C:/workspace-a/README.md", name: "README.md" });
    expect(onOpenUrl).not.toHaveBeenCalled();

    onOpenFile.mockClear();
    fireEvent.change(input, { target: { value: "should not navigate after switch" } });
    act(() => useAppStore.setState({ pendingConversationSwitchId: "owner-b" }));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenUrl).not.toHaveBeenCalled();
    expect(onOpenFile).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("renders the two-layer Codex search capsule DOM and focuses the input when clicking the outer capsule", () => {
  const parentSpy = vi.fn();
  const { container } = render(<div onKeyDown={parentSpy}>
    <button type="button">Outside trigger</button>
    <NewTabSearch active onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
  </div>);
  const field = container.querySelector<HTMLElement>(".mc-new-tab-search-field");
  const inner = field?.querySelector<HTMLElement>(":scope > .mc-new-tab-search-inner");
  const icon = inner?.querySelector(":scope > svg.mc-new-tab-search-icon");
  const inputWrap = inner?.querySelector<HTMLElement>(":scope > .mc-new-tab-search-input-wrap");
  const input = inputWrap?.querySelector(":scope > input[role='combobox']");
  expect(field).toBeTruthy();
  expect(inner).toBeTruthy();
  expect(icon).toBeTruthy();
  expect(inputWrap).toBeTruthy();
  expect(input).toBeTruthy();

  screen.getByRole("button", { name: "Outside trigger" }).focus();
  expect(document.activeElement).not.toBe(input);
  fireEvent.click(field!);
  expect(document.activeElement).toBe(input);

  // IME composing Escape (isComposing, keyCode 229, key Process) and defaultPrevented Escape must not blur
  fireEvent.keyDown(input!, { key: "Escape", isComposing: true });
  fireEvent.keyDown(input!, { key: "Escape", keyCode: 229 });
  expect(parentSpy).not.toHaveBeenCalled();
  fireEvent.keyDown(input!, { key: "Process" });
  expect(document.activeElement).toBe(input);

  const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  prevented.preventDefault();
  input!.dispatchEvent(prevented);
  expect(document.activeElement).toBe(input);
});

it("suggests open tabs and panel actions with Codex word-boundary matching, aria labels, and activation", () => {
  fixture.search.mockResolvedValue([]);
  const onSwitchTab = vi.fn();
  const onSelectAction = vi.fn();
  const onOpenUrl = vi.fn();
  render(<LanguageProvider locale="zh-CN"><NewTabSearch active
    openTabs={[{ id: "terminal:1", title: "终端" }, { id: "terminal:settings", title: "终端设置" }, { id: "diff", title: "变更" }]}
    onSwitchTab={onSwitchTab}
    actions={[{ id: "browser", title: "浏览器" }, { id: "sidechat", title: "侧边聊天" }]}
    onSelectAction={onSelectAction}
    onOpenFile={vi.fn()} onOpenUrl={onOpenUrl} /></LanguageProvider>);
  const input = screen.getByRole("combobox");
  fireEvent.focus(input);
  // Empty query matches Codex: no workspace suggestions yet.
  expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.change(input, { target: { value: "终端" } });
  const tabOptions = screen.getAllByRole("option").filter(option => option.getAttribute("aria-label")?.startsWith("切换到标签页"));
  // Exact match ranks before prefix match.
  expect(tabOptions.map(option => option.getAttribute("aria-label"))).toEqual(["切换到标签页 终端", "切换到标签页 终端设置"]);
  expect(tabOptions[0].textContent).toContain("切换到标签页");
  fireEvent.click(tabOptions[0]);
  expect(onSwitchTab).toHaveBeenCalledExactlyOnceWith("terminal:1");
  expect(onOpenUrl).not.toHaveBeenCalled();

  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "浏览器" } });
  const actionOption = screen.getByRole("option", { name: "浏览器" });
  fireEvent.click(actionOption);
  expect(onSelectAction).toHaveBeenCalledExactlyOnceWith("browser");

  // Codex requires a word-boundary start: a substring inside a word is not a suggestion.
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "览" } });
  expect(screen.queryByRole("option", { name: /浏览器/ })).toBeNull();
  expect(screen.queryByRole("option", { name: /切换到标签页/ })).toBeNull();
  // URL-like input suppresses workspace tab/action suggestions.
  fireEvent.change(input, { target: { value: "www.example.test" } });
  expect(screen.queryByRole("option", { name: /切换到标签页/ })).toBeNull();
  expect(screen.queryByRole("option", { name: /浏览器/ })).toBeNull();
});

it("uses the English Codex switch-tab labels and lets files and tabs share Enter selection", async () => {
  vi.useFakeTimers();
  try {
    fixture.search.mockResolvedValue([{ path: "C:/workspace-a/terminal.ts", name: "terminal.ts" }]);
    const onSwitchTab = vi.fn();
    const onOpenFile = vi.fn();
    render(<LanguageProvider locale="en-US"><NewTabSearch active
      openTabs={[{ id: "terminal:1", title: "Terminal" }]} onSwitchTab={onSwitchTab}
      actions={[{ id: "browser", title: "Browser" }]} onSelectAction={vi.fn()}
      onOpenFile={onOpenFile} onOpenUrl={vi.fn()} /></LanguageProvider>);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "term" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(160); });
    const tabOption = screen.getByRole("option", { name: "Switch to tab Terminal" });
    expect(tabOption.textContent).toContain("Switch to tab");
    // Open tabs rank before matching workspace files for the same query.
    const options = screen.getAllByRole("option").map(option => option.getAttribute("aria-label") ?? option.textContent);
    expect(options.indexOf("Switch to tab Terminal")).toBeLessThan(options.findIndex(text => text?.includes("terminal.ts")));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSwitchTab).toHaveBeenCalledExactlyOnceWith("terminal:1");
    expect(onOpenFile).not.toHaveBeenCalled();

    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith({ path: "C:/workspace-a/terminal.ts", name: "terminal.ts" });
  } finally {
    vi.useRealTimers();
  }
});
