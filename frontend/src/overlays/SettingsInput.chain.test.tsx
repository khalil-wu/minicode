/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));
import { useAppStore } from "../stores";
import { LS } from "../stores/shared-helpers";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { resolveShortcutKeymap } from "../lib/shortcut-keymap";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { AppearanceTab } from "./AppearanceTab";
import { ShortcutsTab } from "./ShortcutsTab";
import { KeyboardShortcutsHelp } from "./KeyboardShortcutsHelp";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { LanguageProvider } from "../i18n";

let removeThemeTokens: () => void;

function RuntimeShortcuts() { useKeyboardShortcuts(); return null; }
beforeEach(() => {
  removeThemeTokens = installAppThemeTokens();
  localStorage.clear();
  useAppStore.setState({ themeMode: "dark", resolvedTheme: "dark", textScale: 1, codeTextScale: 1, codeFontBase: 12, reducedMotion: false,
    reducedMotionPreference: "system", pointerCursors: false, diffMarkerStyle: "color",
    workbenchPreferences: { ...defaultWorkbenchPreferences },
    shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS }, settingsOpen: true, settingsTab: "shortcuts",
    shortcutsHelpOpen: false, commandPaletteOpen: false, quickOpenVisible: false, skillsMarketplaceOpen: false,
    liveArtifactsOpen: false, agentEditorOpen: false, sendShortcut: "enter" });
  useAppStore.getState().setThemeMode("dark");
});
afterEach(() => { cleanup(); removeThemeTokens(); });

it("persists keyboard-selected theme and Source numeric sizes without modifying saved prose size", () => {
  render(<AppearanceTab />);
  const theme = screen.getByRole("radiogroup", { name: "应用主题" });
  const dark = within(theme).getByRole("radio", { name: "深色" });
  dark.focus();
  fireEvent.keyDown(dark, { key: "ArrowLeft" });
  expect(useAppStore.getState().themeMode).toBe("light");
  expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  expect(localStorage.getItem(LS.theme)).toBe("light");
  expect(within(theme).getAllByRole("radio").filter((node) => node.tabIndex === 0)).toHaveLength(1);
  expect(screen.queryByRole("spinbutton", { name: "代码字体大小" })).toBeNull();
  expect(screen.getByRole("button", { name: "高级", exact: true }).getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  expect(screen.getAllByRole("spinbutton")).toHaveLength(2);
  fireEvent.change(screen.getByRole("spinbutton", { name: "界面字号" }), { target: { value: "16" } });
  expect(useAppStore.getState().textScale).toBe(1);
  fireEvent.blur(screen.getByRole("spinbutton", { name: "界面字号" }));
  expect(document.documentElement.style.getPropertyValue("--app-text-scale")).toBe(String(16 / 14));
  expect(localStorage.getItem(LS.textScale)).toBe(String(16 / 14));
  expect(screen.queryByRole("spinbutton", { name: "正文字号" })).toBeNull();
  expect(useAppStore.getState().workbenchPreferences.proseSize).toBe(defaultWorkbenchPreferences.proseSize);
  fireEvent.change(screen.getByRole("spinbutton", { name: "代码字体大小" }), { target: { value: "18" } });
  expect(useAppStore.getState().codeTextScale).toBe(1);
  fireEvent.keyDown(screen.getByRole("spinbutton", { name: "代码字体大小" }), { key: "Enter" });
  expect(document.documentElement.style.getPropertyValue("--code-text-scale")).toBe(String(18 / 12));
  expect(localStorage.getItem(LS.codeTextScale)).toBe(String(18 / 12));
  expect(screen.getByRole("button", { name: /^浅色界面字体样式/ })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("switch", { name: "字体连字" })).toBeNull();
  expect(useAppStore.getState().workbenchPreferences.fontLigatures).toBe(false);
  expect(screen.queryByRole("radiogroup", { name: "界面字号" })).toBeNull();
  expect(screen.queryByRole("radiogroup", { name: "代码字体大小" })).toBeNull();
  fireEvent.click(within(screen.getByRole("radiogroup", { name: "减少动态效果" })).getByRole("radio", { name: "开启" }));
  expect(document.documentElement.getAttribute("data-reduced-motion")).toBe("true");
});

it("commits native font-size drafts on blur, Enter and spinner release while retaining saved values during IME", () => {
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const input = screen.getByRole("spinbutton", { name: "界面字号" });
  expect(input).toHaveProperty("step", "1");
  fireEvent.change(input, { target: { value: "1" } });
  expect(input).toHaveProperty("value", "1");
  expect(localStorage.getItem(LS.textScale)).toBeNull();
  fireEvent.blur(input);
  expect(input).toHaveProperty("value", "14");
  fireEvent.change(input, { target: { value: "15" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  expect(useAppStore.getState().textScale).toBe(1);
  expect(input).toHaveProperty("value", "15");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(localStorage.getItem(LS.textScale)).toBe(String(15 / 14));
  fireEvent.pointerDown(input);
  fireEvent.change(input, { target: { value: "16" } });
  expect(useAppStore.getState().textScale).toBe(15 / 14);
  fireEvent.pointerUp(input);
  expect(useAppStore.getState().textScale).toBe(16 / 14);
  fireEvent.change(input, { target: { value: "13.5" } });
  fireEvent.blur(input);
  expect(useAppStore.getState().textScale).toBe(13.5 / 14);
  fireEvent.change(input, { target: { value: "12" } });
  act(() => useAppStore.getState().setTextScale(1));
  expect(input).toHaveProperty("value", "14");
});

it("resets sizes separately from editing behavior and retains custom code snippets", async () => {
  const snippet = { id: "saved", language: "typescript", prefix: "log", body: "console.log($1)", description: "log" };
  useAppStore.setState({ textScale: 16 / 14, codeTextScale: 18 / 14,
    workbenchPreferences: { ...defaultWorkbenchPreferences, proseSize: 17, tabSize: 2, wordWrap: true, fontLigatures: true, formatOnSave: true,
      aiEnabled: true, aiModel: "saved-model", snippets: [snippet] } });
  render(<AppearanceTab />);

  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })); });

  expect(useAppStore.getState()).toMatchObject({ textScale: 1, codeTextScale: 1,
    workbenchPreferences: { proseSize: 17, tabSize: 2, wordWrap: true, fontLigatures: true, formatOnSave: true, aiEnabled: true, aiModel: "saved-model", snippets: [snippet] } });
  expect(screen.queryByRole("switch", { name: "自动换行" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "字体连字" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "恢复编辑器默认设置" }));
  expect(useAppStore.getState().workbenchPreferences).toMatchObject({ proseSize: 17, tabSize: 4, wordWrap: false, fontLigatures: false, formatOnSave: false,
    aiEnabled: true, aiModel: "saved-model", snippets: [snippet] });
});

it("retains the unfinished code template when advanced settings are collapsed and reopened", () => {
  render(<AppearanceTab />);
  expect(screen.queryByRole("spinbutton", { name: "代码字体大小" })).toBeNull();
  const advanced = screen.getByRole("button", { name: "高级", exact: true });
  const bodyId = advanced.getAttribute("aria-controls")!;
  expect(advanced.getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById(bodyId)).toBeNull();
  fireEvent.click(advanced);
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(bodyId)).toBeTruthy();
  expect(screen.getByRole("spinbutton", { name: "代码字体大小" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "AI 行内预测" })).toBeTruthy();
  fireEvent.click(screen.getByText("自定义代码模板 · 0"));
  fireEvent.change(screen.getByRole("textbox", { name: "模板前缀" }), { target: { value: "draft" } });
  fireEvent.change(screen.getByRole("textbox", { name: "模板正文" }), { target: { value: "console.log($1)" } });
  fireEvent.click(advanced);
  expect(advanced.getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById(bodyId)).toBeNull();
  fireEvent.click(advanced);
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(bodyId)).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "模板前缀" })).toHaveProperty("value", "draft");
  expect(screen.getByRole("textbox", { name: "模板正文" })).toHaveProperty("value", "console.log($1)");
  expect(useAppStore.getState().workbenchPreferences.snippets).toHaveLength(0);
});

it("keeps recording through IME events and distinguishes letters, function keys and modified Delete", () => {
  render(<><ShortcutsTab /><RuntimeShortcuts /></>);
  // Command Palette owns Mod+K and the Codex secondary Mod+Shift+P.
  expect(screen.getAllByRole("button", { name: "编辑 命令面板" })).toHaveLength(2);
  fireEvent.click(screen.getAllByRole("button", { name: "编辑 命令面板" })[0]);
  const recorder = screen.getByRole("textbox", { name: "编辑 命令面板" });
  fireEvent.keyDown(recorder, { key: "K", code: "KeyK", ctrlKey: true, isComposing: true });
  fireEvent.keyDown(recorder, { key: "K", code: "KeyK", ctrlKey: true, keyCode: 229 });
  expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+K", "Mod+Shift+P"]);
  expect(recorder.getAttribute("data-shortcut-recording")).toBe("true");
  fireEvent.keyDown(recorder, { key: "F", code: "KeyF" });
  expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["F", "Mod+Shift+P"]);
  fireEvent.click(screen.getAllByRole("button", { name: "编辑 命令面板" })[0]);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 命令面板" }), { key: "F8", code: "F8", shiftKey: true });
  expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Shift+F8", "Mod+Shift+P"]);
  fireEvent.click(screen.getAllByRole("button", { name: "编辑 命令面板" })[0]);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 命令面板" }), { key: "Delete", code: "Delete", ctrlKey: true });
  expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+Delete", "Mod+Shift+P"]);
});

it("captures a search chord without starting a chat, and edits or cancels each binding independently", () => {
  useAppStore.setState({ conversationId: "preserved-owner", draft: "preserved draft", appMode: "cowork" });
  render(<><ShortcutsTab /><RuntimeShortcuts /></>);
  expect(screen.queryByRole("button", { name: "恢复默认" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "按键搜索" }));
  const search = screen.getByRole("textbox", { name: "捕获搜索快捷键" });
  fireEvent.keyDown(search, { key: "n", code: "KeyN", ctrlKey: true });
  expect(search).toHaveProperty("value", "Ctrl+N");
  expect(screen.queryByText("命令面板")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "preserved-owner", draft: "preserved draft" });
  fireEvent.click(screen.getByRole("button", { name: "按键搜索" }));
  expect(screen.getByRole("textbox", { name: "搜索键盘快捷键" })).toHaveProperty("value", "");
  fireEvent.click(screen.getAllByRole("button", { name: "编辑 新聊天" })[1]);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(useAppStore.getState().shortcutBindings.newConversation).toEqual(["Mod+N", "Mod+Shift+O"]);
  fireEvent.click(screen.getAllByRole("button", { name: "编辑 新聊天" })[1]);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 新聊天" }), { key: "y", code: "KeyY", ctrlKey: true, shiftKey: true });
  expect(useAppStore.getState().shortcutBindings.newConversation).toEqual(["Mod+N", "Mod+Shift+Y"]);
  fireEvent.click(screen.getAllByRole("button", { name: "删除 新聊天 快捷键" })[0]);
  expect(useAppStore.getState().shortcutBindings.newConversation).toEqual(["Mod+Shift+Y"]);
  const savedKeymap = JSON.parse(localStorage.getItem(LS.shortcutBindings)!);
  expect(Array.isArray(savedKeymap) && savedKeymap.length > 0).toBe(true);
  expect(resolveShortcutKeymap(savedKeymap).newConversation).toEqual(["Mod+Shift+Y"]);
});

it("shows current bindings and send behavior in the actual help dialog", () => {
  useAppStore.setState({ shortcutsHelpOpen: true, sendShortcut: "mod-enter", shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, commandPalette: ["Mod+Shift+K"], settings: [] } });
  render(<KeyboardShortcutsHelp />);
  const dialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  expect(dialog.classList.contains("mc-shortcuts-help-dialog")).toBe(true);
  const helpSearch = within(dialog).getByRole("textbox", { name: "搜索键盘快捷键" });
  expect(helpSearch.closest(".mc-shortcuts-help-search")).toBeTruthy();
  expect(dialog.querySelector('[data-shortcut-id="commandPalette"] kbd')?.textContent).toBe("Ctrl+Shift+K");
  const unassigned = dialog.querySelector<HTMLElement>('[data-shortcut-id="settings"]')!;
  expect(within(unassigned).getByText("设置")).toBeTruthy();
  expect(within(unassigned).getByText("未分配")).toBeTruthy();
  expect(unassigned.querySelector("kbd")).toBeNull();
  const send = within(dialog).getByText("发送消息").closest<HTMLElement>(".mc-shortcuts-help-row")!;
  const preset = within(send).getByText("始终按 Ctrl + Enter");
  expect(preset.tagName).toBe("KBD");
  expect(preset.classList.contains("mc-kbd")).toBe(true);
  expect(dialog.querySelector(".mc-shortcuts-help-list button, .mc-shortcuts-help-list select")).toBeNull();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
});

it("filters the read-only shortcut catalog and captures keystrokes without changing bindings or closing help", () => {
  const bindings = { ...DEFAULT_SHORTCUT_BINDINGS, browserAddress: ["Mod+L", "Alt+L"], browserBack: [] };
  useAppStore.setState({ shortcutsHelpOpen: true, shortcutBindings: bindings });
  render(<KeyboardShortcutsHelp />);
  const dialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  const search = within(dialog).getByRole("textbox", { name: "搜索键盘快捷键" });
  const list = dialog.querySelector<HTMLElement>(".mc-shortcuts-help-list")!;
  const browser = within(dialog).getByRole("button", { name: "浏览器" });
  list.scrollTop = 105;
  fireEvent.click(browser);
  expect(browser.getAttribute("aria-pressed")).toBe("true");
  expect(list.scrollTop).toBe(0);
  expect(within(list).getByRole("heading", { name: "浏览器", level: 3 })).toBeTruthy();
  expect(list.querySelectorAll("[data-shortcut-id]")).toHaveLength(7);
  expect(within(list).getByText("未分配")).toBeTruthy();
  expect(Array.from(list.querySelectorAll('[data-shortcut-id="browserAddress"] kbd'), k => k.textContent)).toEqual(["Ctrl+L", "Alt+L"]);
  list.scrollTop = 90;
  fireEvent.change(search, { target: { value: "fBA" } });
  expect(list.scrollTop).toBe(0);
  expect(list.querySelectorAll("[data-shortcut-id]")).toHaveLength(1);
  expect(within(list).getByText("聚焦浏览器地址栏")).toBeTruthy();
  fireEvent.change(search, { target: { value: "browserAddress focusBrowserAddressBar" } });
  expect(within(list).getByRole("status").textContent).toBe("没有匹配的快捷键");
  fireEvent.click(within(dialog).getByRole("button", { name: "清空搜索" }));
  expect(document.activeElement).toBe(search);
  fireEvent.click(within(dialog).getByRole("button", { name: "按键搜索" }));
  expect(search).toHaveProperty("readOnly", true);
  fireEvent.keyDown(search, { code: "KeyL", key: "l", altKey: true });
  expect(search).toHaveProperty("value", "Alt+L");
  expect(list.querySelectorAll("[data-shortcut-id]")).toHaveLength(1);
  expect(within(list).getByText("聚焦浏览器地址栏")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape", isComposing: true });
  expect(search).toHaveProperty("readOnly", true);
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search).toHaveProperty("readOnly", false);
  expect(search).toHaveProperty("value", "");
  expect(useAppStore.getState()).toMatchObject({ shortcutsHelpOpen: true, shortcutBindings: bindings, shortcutKeymap: [] });
  expect(browser.getAttribute("aria-pressed")).toBe("true");
});

const modSlashInit = () => {
  const isMac = navigator.platform.startsWith("Mac");
  return { key: "/", code: "Slash", ...(isMac ? { metaKey: true } : { ctrlKey: true }) };
};

const flushAnimationFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

function ConditionalHelpHost() {
  const shortcutsHelpOpen = useAppStore((s) => s.shortcutsHelpOpen);
  return shortcutsHelpOpen ? <KeyboardShortcutsHelp /> : null;
}

it("FE-SHORTCUT-HELP-SEARCH-INITIAL-FOCUS: focuses search input after keyboard open and focus trap rAF, traps Tab, and restores trigger focus", async () => {
  useAppStore.setState({
    settingsOpen: false,
    shortcutsHelpOpen: false,
    appMode: "code",
    conversationId: "preserved-owner",
    draft: "preserved draft",
    shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
  });
  render(
    <>
      <RuntimeShortcuts />
      <button type="button">打开前触发器</button>
      <ConditionalHelpHost />
    </>,
  );
  const trigger = screen.getByRole("button", { name: "打开前触发器" });
  trigger.focus();
  expect(document.activeElement).toBe(trigger);

  fireEvent.keyDown(trigger, modSlashInit());
  await flushAnimationFrame();

  const dialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  const helpSearch = within(dialog).getByRole("textbox", { name: "搜索键盘快捷键" }) as HTMLInputElement;
  const closeButton = within(dialog).getByRole("button", { name: "关闭对话框" });
  expect(document.activeElement).toBe(helpSearch);
  expect(document.activeElement).not.toBe(closeButton);

  fireEvent.change(helpSearch, { target: { value: "浏览器" } });
  expect(helpSearch.value).toBe("浏览器");
  expect(dialog.querySelectorAll(".mc-shortcuts-help-row")).toHaveLength(7);

  // fwVb puts clear, keystroke search and section filters between the input and close.
  expect(within(dialog).getByRole("button", { name: "清空搜索" })).toBeTruthy();
  fireEvent.keyDown(helpSearch, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(closeButton);
  fireEvent.keyDown(closeButton, { key: "Tab" });
  expect(document.activeElement).toBe(helpSearch);

  fireEvent.keyDown(helpSearch, { key: "Escape" });
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);
  fireEvent.keyDown(helpSearch, { key: "Escape" });
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
  expect(document.activeElement).toBe(trigger);
  expect(useAppStore.getState()).toMatchObject({
    conversationId: "preserved-owner",
    draft: "preserved draft",
    shortcutBindings: DEFAULT_SHORTCUT_BINDINGS,
  });
});

it("FE-SHORTCUT-HELP-SEARCH-ESCAPE-CLOSES: clears non-empty query before closing on Escape, respects IME composition, and closes on empty Escape, X, and backdrop", async () => {
  useAppStore.setState({
    settingsOpen: false,
    shortcutsHelpOpen: false,
    appMode: "code",
    conversationId: "preserved-owner",
    draft: "preserved draft",
    shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
  });
  render(
    <>
      <RuntimeShortcuts />
      <button type="button">触发按钮</button>
      <ConditionalHelpHost />
    </>,
  );
  const trigger = screen.getByRole("button", { name: "触发按钮" });
  trigger.focus();

  fireEvent.keyDown(trigger, modSlashInit());
  await flushAnimationFrame();
  let dialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  let helpSearch = within(dialog).getByRole("textbox", { name: "搜索键盘快捷键" }) as HTMLInputElement;
  const totalRows = dialog.querySelectorAll(".mc-shortcuts-help-row").length;
  expect(totalRows).toBeGreaterThan(5);

  // Non-empty query + IME composing Escape must neither clear query nor close dialog
  fireEvent.change(helpSearch, { target: { value: "浏览器" } });
  expect(dialog.querySelectorAll(".mc-shortcuts-help-row")).toHaveLength(7);
  fireEvent.keyDown(helpSearch, { key: "Escape", keyCode: 229 });
  const composingNonEmpty = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(composingNonEmpty, "isComposing", { value: true });
  fireEvent(helpSearch, composingNonEmpty);
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);
  expect(helpSearch.value).toBe("浏览器");

  // Non-empty query + ordinary Escape clears query only and keeps dialog & search focus
  fireEvent.keyDown(helpSearch, { key: "Escape" });
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);
  expect(screen.getByRole("dialog", { name: "键盘快捷键" })).toBe(dialog);
  expect(helpSearch.value).toBe("");
  expect(document.activeElement).toBe(helpSearch);
  expect(dialog.querySelectorAll(".mc-shortcuts-help-row")).toHaveLength(totalRows);

  // Whitespace query also clears first on Escape rather than closing dialog immediately
  fireEvent.change(helpSearch, { target: { value: "   " } });
  fireEvent.keyDown(helpSearch, { key: "Escape" });
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);
  expect(helpSearch.value).toBe("");
  expect(document.activeElement).toBe(helpSearch);

  // Empty query + IME composing Escape must still not close dialog
  fireEvent.keyDown(helpSearch, { key: "Escape", keyCode: 229 });
  const composingEmpty = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(composingEmpty, "isComposing", { value: true });
  fireEvent(helpSearch, composingEmpty);
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);

  // Empty query + ordinary Escape closes dialog and restores focus to trigger
  fireEvent.keyDown(helpSearch, { key: "Escape" });
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
  expect(document.activeElement).toBe(trigger);

  // Reopen via keyboard -> X button closes and restores trigger focus
  fireEvent.keyDown(trigger, modSlashInit());
  await flushAnimationFrame();
  dialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  helpSearch = within(dialog).getByRole("textbox", { name: "搜索键盘快捷键" }) as HTMLInputElement;
  expect(helpSearch.value).toBe("");
  expect(document.activeElement).toBe(helpSearch);
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭对话框" }));
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
  expect(document.activeElement).toBe(trigger);

  // Reopen, enter query, backdrop click closes; reopen starts clean
  fireEvent.keyDown(trigger, modSlashInit());
  await flushAnimationFrame();
  dialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  helpSearch = within(dialog).getByRole("textbox", { name: "搜索键盘快捷键" }) as HTMLInputElement;
  fireEvent.change(helpSearch, { target: { value: "浏览器" } });
  fireEvent.click(dialog.parentElement!);
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);

  fireEvent.keyDown(trigger, modSlashInit());
  await flushAnimationFrame();
  dialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  helpSearch = within(dialog).getByRole("textbox", { name: "搜索键盘快捷键" }) as HTMLInputElement;
  expect(helpSearch.value).toBe("");
  expect(dialog.querySelectorAll(".mc-shortcuts-help-row")).toHaveLength(totalRows);
  expect(useAppStore.getState()).toMatchObject({
    conversationId: "preserved-owner",
    draft: "preserved draft",
    shortcutBindings: DEFAULT_SHORTCUT_BINDINGS,
  });
});

it("FE-SHORTCUT-HELP-SEARCH-EMPTY-STATE: renders localized empty state for zero matches in zh-CN and en-US while keeping query and focus", async () => {
  useAppStore.setState({
    settingsOpen: false,
    shortcutsHelpOpen: true,
    appMode: "code",
    conversationId: "preserved-owner",
    draft: "preserved draft",
    shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
  });
  const view = render(
    <LanguageProvider locale="zh-CN">
      <KeyboardShortcutsHelp />
    </LanguageProvider>,
  );
  await flushAnimationFrame();
  const zhDialog = screen.getByRole("dialog", { name: "键盘快捷键" });
  const zhSearch = within(zhDialog).getByRole("textbox", { name: "搜索键盘快捷键" }) as HTMLInputElement;
  expect(document.activeElement).toBe(zhSearch);

  fireEvent.change(zhSearch, { target: { value: "浏览器" } });
  expect(zhDialog.querySelectorAll(".mc-shortcuts-help-row").length).toBeGreaterThan(0);
  expect(within(zhDialog).queryByRole("status")).toBeNull();

  fireEvent.change(zhSearch, { target: { value: "OWNED_SHORTCUT_NO_MATCH_559A" } });
  expect(zhDialog.querySelectorAll(".mc-shortcuts-help-row")).toHaveLength(0);
  const zhEmpty = within(zhDialog).getByRole("status");
  expect(zhEmpty.classList.contains("mc-shortcuts-help-empty")).toBe(true);
  expect(zhEmpty.textContent).toBe("没有匹配的快捷键");
  expect(zhSearch.value).toBe("OWNED_SHORTCUT_NO_MATCH_559A");
  expect(document.activeElement).toBe(zhSearch);

  fireEvent.keyDown(zhSearch, { key: "Escape" });
  expect(zhSearch.value).toBe("");
  expect(within(zhDialog).queryByRole("status")).toBeNull();
  expect(zhDialog.querySelectorAll(".mc-shortcuts-help-row").length).toBeGreaterThan(5);
  expect(document.activeElement).toBe(zhSearch);

  view.rerender(
    <LanguageProvider locale="en-US">
      <KeyboardShortcutsHelp />
    </LanguageProvider>,
  );
  const enDialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  const enSearch = within(enDialog).getByRole("textbox", { name: "Search keyboard shortcuts" }) as HTMLInputElement;
  expect(document.activeElement).toBe(enSearch);
  fireEvent.change(enSearch, { target: { value: "OWNED_SHORTCUT_NO_MATCH_559A" } });
  expect(enDialog.querySelectorAll(".mc-shortcuts-help-row")).toHaveLength(0);
  const enEmpty = within(enDialog).getByRole("status");
  expect(enEmpty.classList.contains("mc-shortcuts-help-empty")).toBe(true);
  expect(enEmpty.textContent).toBe("No matching shortcuts");
  expect(enSearch.value).toBe("OWNED_SHORTCUT_NO_MATCH_559A");
  expect(document.activeElement).toBe(enSearch);
  expect(useAppStore.getState()).toMatchObject({
    conversationId: "preserved-owner",
    draft: "preserved draft",
  });
});
