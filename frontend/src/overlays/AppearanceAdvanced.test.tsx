/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { AppearanceTab } from "./AppearanceTab";
import { useAppStore } from "../stores";
import { readAppearancePreferences } from "../stores/shared-helpers";
import { emptyAppearanceColors } from "../lib/appearance-colors";
import { emptyAppearanceThemes } from "../lib/appearance-themes";
import { APPEARANCE_STORAGE_KEYS, readAppearanceVariant } from "../lib/appearance-storage";
import type { DesktopPreferences, DesktopPreferencesPatch, DockIconPreviews, MiniCodeDesktop } from "../desktop/runtime";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { pushToast } from "./ToastContainer";
import CodeThemeHighlighter from "../chat/messages/CodeThemeHighlighter";
import { MarkdownRenderer } from "../chat/messages/MarkdownRenderer";
import { createRef } from "react";
import { RichComposerEditor, type RichComposerInputHandle } from "../composer/RichComposerEditor";
import { useDesktopBehaviorPreferences } from "../hooks/useDesktopBehaviorPreferences";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { writable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
const native = vi.hoisted(() => ({ api: undefined as MiniCodeDesktop | undefined }));
vi.mock("../desktop/runtime", async (load) => ({
  ...(await load<typeof import("../desktop/runtime")>()),
  isDesktop: () => Boolean(native.api),
  desktop: () => native.api,
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));
let removeTokens: () => void;
beforeEach(() => {
  native.api = undefined;
  localStorage.clear(); removeTokens = installAppThemeTokens();
  useAppStore.setState({ ...readAppearancePreferences(), appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() });
  useAppStore.getState().setThemeMode("dark");
});
afterEach(() => { cleanup(); localStorage.clear(); removeTokens(); native.api = undefined; delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); vi.clearAllMocks(); });

function bindAppearanceNative(platform = "darwin", previews: DockIconPreviews | null = {
  appDefault: "data:image/png;base64,default", minicodeLight: "data:image/png;base64,light", minicodeDark: "data:image/png;base64,dark",
}) {
  let preferences = { ...defaultWorkbenchPreferences, dockIconPreference: "app-default", useFontSmoothing: true, usePointerCursors: false } as DesktopPreferences;
  const listeners = new Set<(preferences: DesktopPreferences) => void>();
  const publish = (value: DesktopPreferences) => { preferences = value; for (const listener of listeners) listener(value); return value; };
  const set = vi.fn(async (patch: DesktopPreferencesPatch) => publish({ ...preferences, ...patch } as DesktopPreferences));
  const getDockIconPreviews = vi.fn(async () => previews);
  native.api = { platformInfo: { isDesktop: true, platform, arch: "arm64" },
    preferences: { get: async () => preferences, set, getDockIconPreviews,
      onChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; } },
    windowControls: { listFontFamilies: async () => null,
      getAppearance: async () => ({ supportsTranslucency: false, opaque: true, theme: "dark" }),
      onAppearanceChanged: () => () => {}, setAppearance: async () => ({ supportsTranslucency: false, opaque: true, theme: "dark" }) },
  } as MiniCodeDesktop;
  return { set, getDockIconPreviews, publish, getPreferences: () => preferences };
}

it("reveals both saved variants without changing mode or copying values between them", () => {
  act(() => useAppStore.getState().setAppearanceColor("dark", "surface", "#111122"));
  render(<AppearanceTab />);
  const advanced = screen.getByRole("button", { name: "高级", exact: true }); fireEvent.click(advanced);
  expect(screen.queryByRole("textbox", { name: "浅色背景颜色" })).toBeNull();
  fireEvent.click(screen.getByRole("switch", { name: "分别设置浅色和深色模式" }));
  expect(screen.getByRole("textbox", { name: "浅色背景颜色" })).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "深色背景颜色" })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "浅色背景颜色" }), { target: { value: "#ddeeff" } });
  expect(useAppStore.getState().themeMode).toBe("dark");
  expect(useAppStore.getState().appearanceColors).toMatchObject({ light: { surface: "#ddeeff" }, dark: { surface: "#111122" } });
  expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe("#111122");
  expect(screen.getByRole("button", { name: /^浅色界面字体样式/ })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: /^深色界面字体样式/ })).toHaveProperty("disabled", true);
});

it("exposes Source advanced values and resets them without clearing existing prose or visual preferences", async () => {
  useAppStore.getState().setWorkbenchPreferences({ proseSize: 20 });
  document.documentElement.style.setProperty("--font-app", '"Authored Special Font"');
  render(<AppearanceTab />); fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  expect(screen.getByRole("spinbutton", { name: "界面字号" })).toHaveProperty("value", "14");
  expect(screen.getByRole("spinbutton", { name: "代码字体大小" })).toHaveProperty("value", "12");
  expect(screen.queryByRole("spinbutton", { name: "正文字号" })).toBeNull();
  expect(screen.queryByRole("button", { name: "恢复默认字号" })).toBeNull();
  const motion = screen.getByRole("radiogroup", { name: "减少动态效果" });
  fireEvent.click(within(motion).getByRole("radio", { name: "开启" }));
  expect(useAppStore.getState().reducedMotionPreference).toBe("on");
  expect(document.documentElement.dataset.reducedMotion).toBe("true");
  fireEvent.click(within(motion).getByRole("radio", { name: "关闭" }));
  expect(useAppStore.getState().reducedMotionPreference).toBe("off");
  expect(document.documentElement.dataset.reducedMotion).toBe("false");
  fireEvent.click(screen.getByRole("switch", { name: "使用指针光标" }));
  fireEvent.click(within(screen.getByRole("radiogroup", { name: "差异标记" })).getByRole("radio", { name: "+/-" }));
  expect(document.documentElement.dataset.pointerCursors).toBe("true");
  expect(document.documentElement.dataset.diffMarkerStyle).toBe("symbols");
  const reset = screen.getByRole("button", { name: "重置为默认设置", exact: true });
  const advanced = screen.getByRole("button", { name: "高级", exact: true });
  expect(reset.closest("summary")).toBeNull();
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
  await act(async () => { fireEvent.click(reset); });
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
  expect(useAppStore.getState()).toMatchObject({ reducedMotionPreference: "system", pointerCursors: false, diffMarkerStyle: "color" });
  expect(useAppStore.getState().workbenchPreferences.proseSize).toBe(20);
  expect(document.documentElement.style.getPropertyValue("--font-app")).toBe('"Authored Special Font"');
});

it("shows two host-owned macOS Dock choices and persists platform values without rewriting local appearance", async () => {
  const bridge = bindAppearanceNative();
  render(<AppearanceTab />); fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const group = await screen.findByRole("radiogroup", { name: "Dock 图标" });
  const defaultIcon = within(group).getByRole("radio", { name: "使用 MiniCode 默认 Dock 图标" });
  const systemIcon = within(group).getByRole("radio", { name: "使用 MiniCode 系统 Dock 图标" });
  expect(within(group).getAllByRole("radio")).toHaveLength(2);
  expect(defaultIcon).toHaveProperty("checked", true);
  expect(group.querySelector("picture source")?.getAttribute("srcset")).toBe("data:image/png;base64,dark");
  expect(group.querySelector("picture img")?.getAttribute("src")).toBe("data:image/png;base64,light");
  const authored = useAppStore.getState();
  await act(async () => { fireEvent.click(systemIcon); });
  expect(bridge.set).toHaveBeenCalledWith({ dockIconPreference: "minicode-system" });
  expect(systemIcon).toHaveProperty("checked", true);
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "字体平滑" })); });
  expect(bridge.set).toHaveBeenCalledWith({ useFontSmoothing: false });
  expect(screen.getByRole("switch", { name: "字体平滑" }).getAttribute("aria-checked")).toBe("false");
  expect(useAppStore.getState()).toBe(authored);
  expect(bridge.getDockIconPreviews).toHaveBeenCalledTimes(1);
});

it("resets both palettes independently, retains the failed variant and retries only its advanced changes", async () => {
  const state = useAppStore.getState();
  await state.patchAppearanceTheme("light", { contrast: 27, fonts: { ui: "Visual", code: "Custom Mono" } });
  await state.patchAppearanceTheme("dark", { contrast: 81, fonts: { ui: "Visual", code: "Dark Mono" } });
  const savedLight = readAppearanceVariant("light");
  const write = Storage.prototype.setItem;
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === APPEARANCE_STORAGE_KEYS.light) throw new Error("Read-only palette");
    write.call(this, key, value);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  fireEvent.click(screen.getByRole("switch", { name: "分别设置浅色和深色模式" }));
  const reset = screen.getByRole("button", { name: "重置为默认设置" });
  await act(async () => { fireEvent.click(reset); });
  expect(screen.getByRole("alert").textContent).toBe("部分外观设置无法重置。请重试。");
  expect(screen.getByRole("switch", { name: "分别设置浅色和深色模式" }).getAttribute("aria-checked")).toBe("false");
  expect(readAppearanceVariant("light")).toEqual(savedLight);
  expect(useAppStore.getState().appearanceThemes.light).toEqual(savedLight.theme);
  expect(readAppearanceVariant("dark").theme?.fonts).toMatchObject({ ui: "Visual", code: null });
  expect(readAppearanceVariant("dark").theme?.contrast).toBe(81);
  expect(reset).toHaveProperty("disabled", false);
  spy.mockRestore();
  const retry = vi.spyOn(Storage.prototype, "setItem");
  await act(async () => { fireEvent.click(reset); });
  expect(retry.mock.calls.some(([key]) => key === APPEARANCE_STORAGE_KEYS.dark)).toBe(false);
  expect(readAppearanceVariant("light").theme?.fonts).toMatchObject({ ui: "Visual", code: null });
  expect(readAppearanceVariant("light").theme?.contrast).toBe(27);
  expect(readAppearanceVariant("dark").theme?.contrast).toBe(81);
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("waits for advanced platform reset and preserves committed values and the real error after rejection", async () => {
  const bridge = bindAppearanceNative();
  bridge.publish({ ...bridge.getPreferences(), dockIconPreference: "minicode-system", useFontSmoothing: false });
  render(<AppearanceTab />); fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  await screen.findByRole("radiogroup", { name: "Dock 图标" });
  let fail!: (error: Error) => void;
  bridge.set.mockReturnValueOnce(new Promise<DesktopPreferences>((_resolve, reject) => { fail = reject; }));
  const reset = screen.getByRole("button", { name: "重置为默认设置" });
  fireEvent.click(reset);
  expect(reset).toHaveProperty("disabled", true);
  expect(bridge.set).toHaveBeenCalledWith({ dockIconPreference: "app-default", useFontSmoothing: true });
  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await act(async () => { fail(new Error("Actual advanced reset disk error")); });
    await waitFor(() => expect(reset).toHaveProperty("disabled", false));
    expect(within(screen.getByRole("radiogroup", { name: "Dock 图标" })).getByRole("radio", { name: "使用 MiniCode 系统 Dock 图标" })).toHaveProperty("checked", true);
    expect(screen.getByRole("switch", { name: "字体平滑" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("alert").textContent).toBe("部分外观设置无法重置。请重试。");
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith("部分外观设置无法重置。请重试。", "error");
    expect(pushToast).not.toHaveBeenCalledWith("Actual advanced reset disk error", "error");
    expect(consoleErrorSpy).toHaveBeenCalled();
  } finally {
    consoleErrorSpy.mockRestore();
  }
  await act(async () => { fireEvent.click(reset); });
  expect(bridge.getPreferences()).toMatchObject({ dockIconPreference: "app-default", useFontSmoothing: true });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "重置为默认设置" })).toBeNull();
});

it("hides platform controls outside macOS and hides Dock choices when host previews are unavailable", async () => {
  const unsupported = bindAppearanceNative("linux");
  const view = render(<AppearanceTab />); fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  await act(async () => {});
  expect(screen.queryByRole("radiogroup", { name: "Dock 图标" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "字体平滑" })).toBeNull();
  expect(unsupported.getDockIconPreviews).not.toHaveBeenCalled();
  view.unmount();
  bindAppearanceNative("darwin", null);
  render(<AppearanceTab />); fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  await screen.findByRole("switch", { name: "字体平滑" });
  expect(screen.queryByRole("radiogroup", { name: "Dock 图标" })).toBeNull();
});

it("shows stored UI and code sizes and renders the fixed 32% contrast slider track", () => {
  act(() => {
    useAppStore.getState().setTextScale(15 / 14);
    useAppStore.getState().setCodeTextScale(15 / 12);
  });
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  expect(screen.getByRole("spinbutton", { name: "界面字号" })).toHaveProperty("value", "15");
  expect(screen.getByRole("spinbutton", { name: "代码字体大小" })).toHaveProperty("value", "15");
  const slider = screen.getByRole("slider", { name: "深色 对比度" }) as HTMLInputElement;
  expect(slider.style.background).toContain("32%");
});

it.each([11, 14, 14.5, 14.555, 16])("commits %spx UI sizes without rounding the base or reviving legacy prose overrides", size => {
  const savedBody = document.body.style.cssText;
  try {
    useAppStore.getState().setTextScale(1);
    document.documentElement.style.setProperty("--mc-font-reading", "20px");
    document.body.style.setProperty("--prose-font-size", "20px");
    useAppStore.getState().setWorkbenchPreferences({ proseSize: 20 });
    render(<AppearanceTab />);
    fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
    const input = screen.getByRole("spinbutton", { name: "界面字号" });
    fireEvent.change(input, { target: { value: String(size) } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveProperty("value", String(size));
    expect(readAppearancePreferences().textScale * 14).toBeCloseTo(size, 12);
    for (const element of [document.documentElement, document.body]) {
      expect(element.style.getPropertyValue("--font-ui-size")).toBe(`${size}px`);
      expect(element.style.getPropertyValue("--text-base")).toBe(`${Math.round(size)}px`);
      expect(element.style.getPropertyValue("--text-sm")).toBe(`${Math.round(size * 13 / 14)}px`);
      expect(element.style.getPropertyValue("--text-xs")).toBe(`${Math.round(size * 12 / 14)}px`);
      expect(element.style.getPropertyValue("--mc-font-reading")).toBe("");
      expect(element.style.getPropertyValue("--prose-font-size")).toBe("");
    }
    expect(useAppStore.getState().workbenchPreferences.proseSize).toBe(20);
    expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!)).toMatchObject({ proseSize: 20 });
  } finally { document.body.style.cssText = savedBody; }
});

it.each([8, 12, 13.555, 24])("commits %spx to the actual code-size variable while preserving a rendered code selection", size => {
  const source = "first line\n  second line";
  useAppStore.getState().setCodeTextScale(1);
  render(<><AppearanceTab /><CodeThemeHighlighter language="text" resolvedTheme="dark" isStreaming>{source}</CodeThemeHighlighter></>);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const code = document.querySelector("pre code")!;
  const text = document.createTreeWalker(code, NodeFilter.SHOW_TEXT).nextNode()!;
  const range = document.createRange();
  range.setStart(text, 0); range.setEnd(text, 5);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  try {
    const input = screen.getByRole("spinbutton", { name: "代码字体大小" });
    fireEvent.change(input, { target: { value: String(size) } });
    fireEvent.blur(input);
    expect(input).toHaveProperty("value", String(size));
    expect(document.documentElement.style.getPropertyValue("--font-code-size")).toBe(`${size}px`);
    expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe(`${size}px`);
    expect(readAppearancePreferences().codeFontBase * readAppearancePreferences().codeTextScale).toBeCloseTo(size, 12);
    act(() => useAppStore.getState().setTextScale(16 / 14));
    expect(document.documentElement.style.getPropertyValue("--font-code-size")).toBe(`${size}px`);
    expect(document.querySelector("pre code")).toBe(code);
    expect((code as HTMLElement).style.font).toBe("inherit");
    expect(code.textContent).toBe(source);
    expect(selection.anchorNode).toBe(text);
    expect(selection.toString()).toBe("first");
  } finally { selection.removeAllRanges(); }
});

it.each([
  { preference: "on", systemReduced: false, transitions: false },
  { preference: "on", systemReduced: true, transitions: false },
  { preference: "system", systemReduced: true, transitions: false },
  { preference: "system", systemReduced: false, transitions: true },
  { preference: "off", systemReduced: true, transitions: true },
  { preference: "off", systemReduced: false, transitions: true },
] as const)("saves mouse and keyboard theme changes under $preference / OS reduce=$systemReduced", ({ preference, systemReduced, transitions }) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" && systemReduced,
    addEventListener() {}, removeEventListener() {} }));
  try {
    useAppStore.getState().setReducedMotionPreference(preference);
    const transition = vi.spyOn(document, "startViewTransition").mockImplementation(((update: () => void) => { update(); }) as Document["startViewTransition"]);
    render(<AppearanceTab />);
    const light = screen.getByRole("radio", { name: "浅色", exact: true });
    fireEvent.click(light);
    expect(useAppStore.getState().themeMode).toBe("light");
    expect(localStorage.getItem("minicode.theme")).toBe("light");
    light.focus();
    fireEvent.keyDown(screen.getByRole("radiogroup", { name: "应用主题" }), { key: "ArrowRight" });
    expect(useAppStore.getState().themeMode).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("minicode.theme")).toBe("dark");
    expect(transition).toHaveBeenCalledTimes(transitions ? 2 : 0);
    transition.mockRestore();
  } finally { vi.unstubAllGlobals(); }
});

it("reports a failed color mode save without changing the selected mode and allows retry", () => {
  useAppStore.getState().setReducedMotionPreference("on");
  const write = Storage.prototype.setItem;
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === APPEARANCE_STORAGE_KEYS.mode) throw new Error("Read-only color mode");
    write.call(this, key, value);
  });
  render(<AppearanceTab />);
  const light = screen.getByRole("radio", { name: "浅色", exact: true });
  fireEvent.click(light);
  expect(pushToast).toHaveBeenCalledWith("未能保存颜色模式。请重试。", "error");
  expect(screen.getByRole("radio", { name: "深色", exact: true }).getAttribute("aria-checked")).toBe("true");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem(APPEARANCE_STORAGE_KEYS.mode)).toBe("dark");
  spy.mockRestore();
  fireEvent.click(light);
  expect(light.getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem(APPEARANCE_STORAGE_KEYS.mode)).toBe("light");
});

it("ignores an earlier color mode transition that finishes after a later choice", () => {
  useAppStore.getState().setReducedMotionPreference("off");
  const transitions: Array<() => void> = [];
  vi.spyOn(document, "startViewTransition").mockImplementation(((update: () => void) => {
    transitions.push(update);
  }) as Document["startViewTransition"]);
  render(<AppearanceTab />);
  const group = screen.getByRole("radiogroup", { name: "应用主题" });
  fireEvent.click(within(group).getByRole("radio", { name: "浅色" }));
  fireEvent.click(within(group).getByRole("radio", { name: "系统" }));
  expect(transitions).toHaveLength(2);
  act(() => { transitions[1](); transitions[0](); });
  expect(localStorage.getItem(APPEARANCE_STORAGE_KEYS.mode)).toBe("system");
  expect(useAppStore.getState().themeMode).toBe("system");
  expect(pushToast).not.toHaveBeenCalled();
});

it("saves a theme when the browser has no View Transition API", () => {
  const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
  Object.defineProperty(document, "startViewTransition", { configurable: true, value: undefined });
  try {
    useAppStore.getState().setReducedMotionPreference("off");
    render(<AppearanceTab />);
    fireEvent.click(screen.getByRole("radio", { name: "浅色", exact: true }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("minicode.theme")).toBe("light");
  } finally {
    if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
    else Reflect.deleteProperty(document, "startViewTransition");
  }
});

it("keeps a contrast-only palette intact while resetting the UI font size", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const slider = screen.getByRole("slider", { name: "深色 对比度" });
  fireEvent.change(slider, { target: { value: "87" } });
  await waitFor(() => expect(readAppearanceVariant("dark").theme?.contrast).toBe(87));
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();
  const font = screen.getByRole("spinbutton", { name: "界面字号" });
  fireEvent.change(font, { target: { value: "15" } });
  fireEvent.blur(font);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })); });
  expect(font).toHaveProperty("value", "14");
  expect(slider).toHaveProperty("value", "87");
  expect(readAppearanceVariant("dark").theme?.contrast).toBe(87);
  expect(writes).not.toHaveBeenCalledWith(APPEARANCE_STORAGE_KEYS.dark, expect.anything());
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();
});

it("keeps the contrast slider track gradient fixed at the 32% accent stop across all slider values", async () => {
  act(() => {
    useAppStore.getState().setThemeMode("light");
    useAppStore.getState().setAppearanceColor("light", "accent", "#376ae0");
    useAppStore.getState().setAppearanceColor("light", "surface", "#f2f3f7");
  });
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const slider = screen.getByRole("slider", { name: "浅色 对比度" }) as HTMLInputElement;
  const expected = "linear-gradient(90deg, color-mix(in srgb, rgb(55, 106, 224) 35%, rgb(242, 243, 247)) 0%, rgb(55, 106, 224) 32%, rgb(55, 106, 224) 100%)";

  for (const value of [0, 25, 75, 100]) {
    fireEvent.change(slider, { target: { value: String(value) } });
    await waitFor(() => expect(slider.value).toBe(String(value)));
    expect(slider.style.background).toBe(expected);
  }
});

it("SETTINGS-06: tracks and resets fullWidthPages and smartPunctuation, and applies smart punctuation live to Markdown prose while skipping code", async () => {
  useAppStore.getState().setWorkbenchPreferences({ proseSize: 18, fullWidthPages: false, smartPunctuation: false });
  render(
    <>
      <AppearanceTab />
      <MarkdownRenderer content={'He said "hello" -- wait... a -> b, x != y and `code -> "raw"`'} />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();

  // Off by default: prose keeps straight quotes/arrows
  expect(document.querySelector(".md-body p")?.textContent).toContain('"hello"');
  expect(document.querySelector(".md-body code")?.textContent).toBe('code -> "raw"');

  // Toggling smartPunctuation exposes reset and updates rendered Markdown prose live while preserving inline code
  fireEvent.click(screen.getByRole("switch", { name: "智能标点" }));
  expect(useAppStore.getState().workbenchPreferences.smartPunctuation).toBe(true);
  expect(screen.getByRole("button", { name: "重置为默认设置", exact: true })).toBeTruthy();
  await waitFor(() => {
    const paragraph = document.querySelector(".md-body p")?.textContent ?? "";
    expect(paragraph).toContain("\u201Chello\u201D");
    expect(paragraph).toContain("\u2014");
    expect(paragraph).toContain("\u2026");
    expect(paragraph).toContain("\u2192");
    expect(paragraph).toContain("\u2260");
  });
  expect(document.querySelector(".md-body code")?.textContent).toBe('code -> "raw"');

  // Toggle fullWidthPages too, then Reset to default restores both without clearing proseSize
  fireEvent.click(screen.getByRole("switch", { name: "页面全宽显示" }));
  expect(useAppStore.getState().workbenchPreferences.fullWidthPages).toBe(true);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true }));
  });
  expect(useAppStore.getState().workbenchPreferences.fullWidthPages).toBe(false);
  expect(useAppStore.getState().workbenchPreferences.smartPunctuation).toBe(false);
  expect(useAppStore.getState().workbenchPreferences.proseSize).toBe(18);
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();
  await waitFor(() => expect(document.querySelector(".md-body p")?.textContent).toContain('"hello"'));
});

it.each([false, true])("persists spell check and updates the existing composer without losing its caret or undo history (plain text=%s)", async plainTextMode => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  const ref = createRef<RichComposerInputHandle>();
  const onChange = vi.fn();
  render(<><AppearanceTab /><RichComposerEditor ref={ref} value="left right" disabled={false} placeholder="Prompt" ariaLabel="Spell check prompt"
    enterBehavior="enter" plainTextMode={plainTextMode} initialSelection={{ start: 5, end: 5 }} initialFocus={false}
    onChange={onChange} onSelectionChange={vi.fn()} onFocusChange={vi.fn()} onKeyDown={vi.fn()} onPaste={vi.fn()} onDrop={vi.fn()} onCompositionChange={vi.fn()} /></>);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const input = screen.getByRole("textbox", { name: "Spell check prompt" });
  expect(input.getAttribute("spellcheck")).toBe("true");
  act(() => { expect(ref.current!.insertTextAtCursor("saved ")).toBe(true); });
  const caret = [ref.current!.selectionStart, ref.current!.selectionEnd];
  fireEvent.click(screen.getByRole("switch", { name: "拼写检查" }));
  expect(input.getAttribute("spellcheck")).toBe("false");
  expect(input.textContent).toBe("left saved right");
  expect([ref.current!.selectionStart, ref.current!.selectionEnd]).toEqual(caret);
  expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!).composerSpellCheck).toBe(false);
  expect(screen.getByRole("switch", { name: "拼写检查" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(onChange.mock.calls.at(-1)?.[0]).toBe("left right");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })));
  expect(input.getAttribute("spellcheck")).toBe("true");
  expect(useAppStore.getState().workbenchPreferences.composerSpellCheck).toBe(true);
  expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!).composerSpellCheck).toBe(true);
});

it("keeps the committed spell check value and reports the native error when persistence fails", () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function(key, value) {
    if (key === "minicode.workbench.preferences") throw new DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  });
  fireEvent.click(screen.getByRole("switch", { name: "拼写检查" }));
  expect(useAppStore.getState().workbenchPreferences.composerSpellCheck).toBe(true);
  expect(screen.getByRole("switch", { name: "拼写检查" }).getAttribute("aria-checked")).toBe("true");
  expect(pushToast).toHaveBeenCalledWith("未能保存拼写检查偏好设置", "error", undefined, undefined, expect.objectContaining({ id: "editor-preferences-persist-failure" }));
});

it("keeps reset available and reports an error when the spell check default cannot be persisted", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
  useAppStore.getState().setWorkbenchPreferences({ composerSpellCheck: false });
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function(key, value) {
    if (key === "minicode.workbench.preferences") throw new DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })));
  expect(useAppStore.getState().workbenchPreferences.composerSpellCheck).toBe(false);
  expect(screen.getByRole("switch", { name: "拼写检查" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("alert").textContent).toBe("部分外观设置无法重置。请重试。");
  expect(screen.getByRole("button", { name: "重置为默认设置", exact: true })).toHaveProperty("disabled", false);
});

it("uses the desktop spell check owner, rolls back failed writes and consumes live changes without changing the editor document", async () => {
  const bridge = bindAppearanceNative("linux");
  window.__MINICODE_RUNTIME__ = { desktop: native.api } as never;
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, composerSpellCheck: false } });
  const rect = { top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: 0, toJSON: () => ({}) };
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  const ref = createRef<RichComposerInputHandle>();
  function Behavior() { useDesktopBehaviorPreferences(); return null; }
  render(<><Behavior /><AppearanceTab /><RichComposerEditor ref={ref} value="left right" disabled={false} placeholder="Prompt" ariaLabel="Native spell check prompt"
    enterBehavior="enter" plainTextMode={false} initialSelection={{ start: 5, end: 5 }} initialFocus={false}
    onChange={vi.fn()} onSelectionChange={vi.fn()} onFocusChange={vi.fn()} onKeyDown={vi.fn()} onPaste={vi.fn()} onDrop={vi.fn()} onCompositionChange={vi.fn()} /></>);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const input = screen.getByRole("textbox", { name: "Native spell check prompt" });
  const toggle = screen.getByRole("switch", { name: "拼写检查" });
  await waitFor(() => expect(input.getAttribute("spellcheck")).toBe("true"));
  act(() => { expect(ref.current!.insertTextAtCursor("saved ")).toBe(true); });
  const caret = [ref.current!.selectionStart, ref.current!.selectionEnd];
  let reject!: (error: Error) => void;
  bridge.set.mockReturnValueOnce(new Promise<DesktopPreferences>((_resolve, fail) => { reject = fail; }));
  fireEvent.click(toggle);
  expect(input.getAttribute("spellcheck")).toBe("false");
  await act(async () => reject(new Error("Actual native spelling disk error")));
  expect(input.getAttribute("spellcheck")).toBe("true");
  expect(pushToast).toHaveBeenCalledWith("未能保存拼写检查偏好设置", "error");
  await act(async () => fireEvent.click(toggle));
  expect(bridge.set).toHaveBeenLastCalledWith({ composerSpellCheck: false });
  expect(input.getAttribute("spellcheck")).toBe("false");
  act(() => {
    localStorage.setItem("minicode.workbench.preferences", JSON.stringify({ composerSpellCheck: true, proseSize: 21 }));
    window.dispatchEvent(new StorageEvent("storage", { key: "minicode.workbench.preferences", storageArea: localStorage }));
  });
  expect(useAppStore.getState().workbenchPreferences).toMatchObject({ composerSpellCheck: false, proseSize: 21 });
  expect(input.getAttribute("spellcheck")).toBe("false");
  act(() => useAppStore.getState().setWorkbenchPreferences({ proseSize: 22 }));
  expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!)).not.toHaveProperty("composerSpellCheck");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })));
  expect(bridge.set).toHaveBeenLastCalledWith({ composerSpellCheck: true });
  expect(input.getAttribute("spellcheck")).toBe("true");
  expect(input.textContent).toBe("left saved right");
  expect([ref.current!.selectionStart, ref.current!.selectionEnd]).toEqual(caret);
  act(() => bridge.publish({ ...bridge.getPreferences(), composerSpellCheck: false }));
  expect(input.getAttribute("spellcheck")).toBe("false");
  expect(input.textContent).toBe("left saved right");
  expect([ref.current!.selectionStart, ref.current!.selectionEnd]).toEqual(caret);
});

it("saves pointer cursors through the desktop owner, rolls back failures and keeps native values during unrelated storage events", async () => {
  const bridge = bindAppearanceNative("linux");
  window.__MINICODE_RUNTIME__ = { desktop: native.api } as never;
  localStorage.setItem("minicode.usePointerCursors", "1");
  function Behavior() { useDesktopBehaviorPreferences(); return null; }
  render(<><Behavior /><AppearanceTab /></>);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const toggle = screen.getByRole("switch", { name: "使用指针光标" });
  await waitFor(() => expect(toggle).toHaveProperty("disabled", false));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  for (const element of [document.documentElement, document.body]) expect(element.style.getPropertyValue("--cursor-interaction")).toBe("");
  let reject!: (error: Error) => void;
  bridge.set.mockReturnValueOnce(new Promise<DesktopPreferences>((_resolve, fail) => { reject = fail; }));
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  for (const element of [document.documentElement, document.body]) expect(element.style.getPropertyValue("--cursor-interaction")).toBe("pointer");
  await act(async () => reject(new Error("Actual native pointer preference disk error")));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  for (const element of [document.documentElement, document.body]) expect(element.style.getPropertyValue("--cursor-interaction")).toBe("");
  expect(pushToast).toHaveBeenCalledWith("未能保存指针光标偏好设置", "error");
  await act(async () => fireEvent.click(toggle));
  expect(bridge.set).toHaveBeenLastCalledWith({ usePointerCursors: true });
  act(() => {
    localStorage.setItem("minicode.usePointerCursors", "0");
    localStorage.setItem("minicode.textScale", "1.1");
    window.dispatchEvent(new StorageEvent("storage", { key: "minicode.usePointerCursors", storageArea: localStorage }));
  });
  expect(useAppStore.getState()).toMatchObject({ pointerCursors: true, textScale: 1.1 });
  for (const element of [document.documentElement, document.body]) expect(element.style.getPropertyValue("--cursor-interaction")).toBe("pointer");
  expect(localStorage.getItem("minicode.usePointerCursors")).toBe("0");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })));
  expect(bridge.set).toHaveBeenLastCalledWith({ usePointerCursors: false });
  expect(useAppStore.getState().pointerCursors).toBe(false);
  expect(localStorage.getItem("minicode.usePointerCursors")).toBe("0");
  act(() => bridge.publish({ ...bridge.getPreferences(), usePointerCursors: true }));
  expect(useAppStore.getState().pointerCursors).toBe(true);
  for (const element of [document.documentElement, document.body]) expect(element.style.getPropertyValue("--cursor-interaction")).toBe("pointer");
});

it("keeps pointer cursor reset available when the native setting cannot be saved", async () => {
  const bridge = bindAppearanceNative("linux");
  window.__MINICODE_RUNTIME__ = { desktop: native.api } as never;
  bridge.publish({ ...bridge.getPreferences(), usePointerCursors: true });
  function Behavior() { useDesktopBehaviorPreferences(); return null; }
  render(<><Behavior /><AppearanceTab /></>);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const reset = await screen.findByRole("button", { name: "重置为默认设置", exact: true });
  let reject!: (error: Error) => void;
  bridge.set.mockReturnValueOnce(new Promise<DesktopPreferences>((_resolve, fail) => { reject = fail; }));
  fireEvent.click(reset);
  expect(reset).toHaveProperty("disabled", true);
  expect(useAppStore.getState().pointerCursors).toBe(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await act(async () => reject(new Error("Actual native pointer reset error")));
  expect(screen.getByRole("switch", { name: "使用指针光标" }).getAttribute("aria-checked")).toBe("true");
  expect(useAppStore.getState().pointerCursors).toBe(true);
  expect(reset).toHaveProperty("disabled", false);
  expect(screen.getByRole("alert").textContent).toBe("部分外观设置无法重置。请重试。");
});

it("preserves the web pointer preference and cursor token when its local save fails", async () => {
  render(<AppearanceTab />);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const toggle = screen.getByRole("switch", { name: "使用指针光标" });
  await act(async () => fireEvent.click(toggle));
  expect(localStorage.getItem("minicode.usePointerCursors")).toBe("1");
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function(key, value) {
    if (key === "minicode.usePointerCursors") throw new DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  });
  await act(async () => fireEvent.click(toggle));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem("minicode.usePointerCursors")).toBe("1");
  expect(document.body.style.getPropertyValue("--cursor-interaction")).toBe("pointer");
  expect(pushToast).toHaveBeenCalledWith("未能保存指针光标偏好设置", "error");
});

it("B7-W5: renders upstream advanced appearance descriptions in zh-CN and en-US and keeps exact control geometry", async () => {
  native.api = {
    platformInfo: { platform: "linux" },
    windowControls: {
      listFontFamilies: vi.fn().mockResolvedValue([]),
      getAppearance: vi.fn().mockResolvedValue({ supportsTranslucency: true, opaque: true, theme: "light" }),
      onAppearanceChanged: vi.fn().mockReturnValue(() => {}),
    },
  } as unknown as MiniCodeDesktop;

  const { unmount } = render(<LanguageProvider locale="zh-CN"><AppearanceTab /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  expect(screen.getByText("调整界面文字的粗细和样式")).toBeTruthy();
  expect(screen.getByText("设置聊天消息和页面的字体")).toBeTruthy();
  expect(screen.getByText("设置代码字体")).toBeTruthy();
  expect(await screen.findByText("让背景透过侧边栏显示")).toBeTruthy();
  expect(screen.getByText("调整文字和控件与背景的对比度")).toBeTruthy();
  unmount();

  render(<LanguageProvider locale="en-US"><AppearanceTab /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
  expect(screen.getByText("Adjust the weight and style of interface text")).toBeTruthy();
  expect(screen.getByText("Set the font for chat messages and pages")).toBeTruthy();
  expect(screen.getByText("Set the font for code")).toBeTruthy();
  expect(await screen.findByText("Let the background show through the sidebar")).toBeTruthy();
  expect(screen.getByText("Adjust contrast for text and controls against the background")).toBeTruthy();

  const fs = await import("node:fs");
  const path = await import("node:path");
  const postcss = (await import("postcss")).default;
  const readDecls = (file: string, selector: string) => {
    const css = fs.readFileSync(path.join(process.cwd(), file), "utf8");
    const root = postcss.parse(css);
    const decls = new Map<string, string>();
    root.walkRules((rule) => {
      if (rule.selector === selector) rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
    });
    return decls;
  };
  const seg = readDecls("src/overlays/AppearanceColors.css", ".appearance-segmented button");
  expect(seg.get("border-radius")).toBe("var(--radius-lg)");
  expect(seg.get("padding")).toBe("0 8px");
  expect(seg.get("height")).toBe("28px");
  const segActive = readDecls("src/overlays/AppearanceColors.css", '.appearance-segmented button[aria-checked="true"]');
  expect(segActive.has("font-weight")).toBe(false);
  const pickers = readDecls("src/overlays/AppearanceColors.css", ":is(.appearance-accent-picker, .appearance-font-picker, .appearance-font-style-picker) .mc-select-trigger");
  expect(pickers.get("padding")).toBe("0 12px");
  expect(pickers.get("background")).toBe("var(--codex-surface-elevated-secondary)");
  const fontInput = readDecls("src/overlays/AppearancePlatform.css", ".settings-row input.appearance-font-size-input");
  expect(fontInput.get("border-radius")).toBe("var(--radius-md-base)");
  const wtRoot = readDecls("src/overlays/WorktreesTab.css", ".settings-worktrees-content .settings-git-prefix");
  expect(wtRoot.get("width")).toBe("min(288px, 48vw)");
  expect(wtRoot.get("height")).toBe("36px");
  expect(wtRoot.get("border-radius")).toBe("var(--radius-md-base)");
  const wtKeep = readDecls("src/overlays/WorktreesTab.css", '.settings-worktrees-content .settings-row input[type="number"]');
  expect(wtKeep.get("width")).toBe("96px");
  expect(wtKeep.get("height")).toBe("28px");
  expect(wtKeep.get("border-radius")).toBe("var(--radius-md-base)");
});

it.each([true, false])("restores focus after resetting font size only when reset had focus (%s)", async focused => {
  render(<AppearanceTab />);
  const advanced = screen.getByRole("button", { name: "高级", exact: true });
  fireEvent.click(advanced);
  const font = screen.getByRole("spinbutton", { name: "界面字号" });
  fireEvent.change(font, { target: { value: "15" } });
  fireEvent.keyDown(font, { key: "Enter" });
  const reset = screen.getByRole("button", { name: "重置为默认设置", exact: true });
  (focused ? reset : font).focus();
  const focus = vi.spyOn(advanced, "focus");
  await act(async () => { fireEvent.click(reset); });
  expect(document.activeElement).toBe(focused ? advanced : font);
  if (focused) expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  else expect(focus).not.toHaveBeenCalled();
  expect(font).toHaveProperty("value", "14");
  expect(readAppearancePreferences().textScale).toBe(1);
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
});

it("keeps the three-state high contrast choice when resetting advanced font sizes", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
  render(<AppearanceTab />);
  const trigger = screen.getByRole("button", { name: /^高对比度模式/ });
  const row = trigger.closest(".settings-row")! as HTMLElement;
  expect(row.previousElementSibling?.classList.contains("settings-mode-row")).toBe(true);
  expect(row.nextElementSibling?.classList.contains("settings-appearance-theme-variants")).toBe(true);
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.click(trigger);
  const group = screen.getByRole("menu", { name: "高对比度模式" });
  expect(row.id).toBe("accessibility-high-contrast");
  expect(row.getAttribute("data-settings-search-entry")).toBe("accessibility-high-contrast");
  expect(row.textContent).toContain("让颜色较淡的文本、图标和控件更清晰易辨");
  expect(within(group).getAllByRole("menuitemradio").map(radio => radio.textContent)).toEqual(["系统", "开启", "关闭"]);
  expect(within(group).getByRole("menuitemradio", { name: "系统" }).getAttribute("aria-checked")).toBe("true");
  expect(document.documentElement.dataset.contrast).toBe("normal");

  fireEvent.click(within(group).getByRole("menuitemradio", { name: "开启" }));
  expect(useAppStore.getState().highContrastPreference).toBe("on");
  expect(useAppStore.getState().highContrast).toBe(true);
  expect(document.documentElement.dataset.contrast).toBe("high");
  expect(localStorage.getItem("minicode.appearanceHighContrast")).toBe("on");

  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "关闭" }));
  expect(useAppStore.getState().highContrastPreference).toBe("off");
  expect(document.documentElement.dataset.contrast).toBe("normal");
  expect(localStorage.getItem("minicode.appearanceHighContrast")).toBe("off");
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  const font = screen.getByRole("spinbutton", { name: "界面字号" });
  fireEvent.change(font, { target: { value: "15" } });
  fireEvent.keyDown(font, { key: "Enter" });
  const writes = vi.spyOn(Storage.prototype, "setItem");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })); });
  expect(writes).not.toHaveBeenCalledWith("minicode.appearanceHighContrast", expect.anything());
  expect(useAppStore.getState().highContrastPreference).toBe("off");
  expect(readAppearancePreferences()).toMatchObject({ highContrastPreference: "off", textScale: 1 });
  expect(font).toHaveProperty("value", "14");
  expect(document.documentElement.dataset.contrast).toBe("normal");
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemradio", { name: "关闭" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "系统" }));
  expect(readAppearancePreferences().highContrastPreference).toBe("system");
});

it("F93: follows prefers-contrast: more for System while On and Off override the OS preference", () => {
  const original = globalThis.matchMedia;
  globalThis.matchMedia = ((query: string) => ({ matches: query === "(prefers-contrast: more)", addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  try {
    useAppStore.getState().setHighContrastPreference("system");
    expect(document.documentElement.dataset.contrast).toBe("high");
    useAppStore.getState().setHighContrastPreference("off");
    expect(document.documentElement.dataset.contrast).toBe("normal");
    useAppStore.getState().setHighContrastPreference("on");
    expect(document.documentElement.dataset.contrast).toBe("high");
  } finally {
    globalThis.matchMedia = original;
    useAppStore.getState().setHighContrastPreference("system");
  }
});

it("preserves the native high contrast value across an advanced platform reset and remount", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
  const bridge = bindAppearanceNative();
  const view = render(<AppearanceTab />);
  const trigger = screen.getByRole("button", { name: /^高对比度模式/ });
  await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "系统" }));
  expect(bridge.set).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  await act(async () => { fireEvent.click(screen.getByRole("menuitemradio", { name: "开启" })); });
  expect(bridge.set).toHaveBeenCalledWith({ highContrast: "on" });
  expect((bridge.getPreferences() as unknown as Record<string, unknown>).highContrast).toBe("on");
  await waitFor(() => expect(trigger.textContent).toContain("开启"));
  fireEvent.click(trigger);
  const selected = screen.getByRole("menuitemradio", { name: "开启" });
  expect(selected.getAttribute("aria-checked")).toBe("true");
  fireEvent.keyDown(selected, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "高级", exact: true }));
  await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "使用指针光标" })); });
  expect(bridge.set).toHaveBeenLastCalledWith({ usePointerCursors: true });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重置为默认设置", exact: true })); });
  expect(bridge.set).toHaveBeenLastCalledWith({ usePointerCursors: false });
  expect(bridge.getPreferences()).toMatchObject({ highContrast: "on", usePointerCursors: false });
  expect(screen.queryByRole("button", { name: "重置为默认设置", exact: true })).toBeNull();
  view.unmount();
  render(<AppearanceTab />);
  const restored = screen.getByRole("button", { name: /^高对比度模式/ });
  await waitFor(() => expect(restored.textContent).toContain("开启"));
  fireEvent.click(restored);
  expect(screen.getByRole("menuitemradio", { name: "开启" }).getAttribute("aria-checked")).toBe("true");
  await act(async () => { fireEvent.click(screen.getByRole("menuitemradio", { name: "系统" })); });
  expect(bridge.set).toHaveBeenLastCalledWith({ highContrast: "system" });
  await waitFor(() => expect(restored.textContent).toContain("系统"));
});

it("F93: applies the desktop high contrast preference through useDesktopBehaviorPreferences", async () => {
  const bridge = bindAppearanceNative();
  bridge.publish({ ...bridge.getPreferences(), highContrast: "on" } as DesktopPreferences);
  function Harness() {
    useDesktopBehaviorPreferences();
    return null;
  }
  render(<Harness />);
  await waitFor(() => expect(useAppStore.getState().highContrastPreference).toBe("on"));
  expect(useAppStore.getState().highContrast).toBe(true);
  expect(document.documentElement.dataset.contrast).toBe("high");
  act(() => { bridge.publish({ ...bridge.getPreferences(), highContrast: "off" } as DesktopPreferences); });
  await waitFor(() => expect(useAppStore.getState().highContrastPreference).toBe("off"));
  expect(document.documentElement.dataset.contrast).toBe("normal");
});


