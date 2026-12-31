/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { emptyAppearanceColors, applyAppearanceColors } from "../lib/appearance-colors";
import { syncSystemTheme, useAppStore } from "../stores";
import { LS, initialAppearanceColors } from "../stores/shared-helpers";
import { AppearanceColors } from "./AppearanceColors";
import { LanguageProvider } from "../i18n";
import { copyText } from "../lib/clipboard";
import { parseThemeString } from "../lib/theme-sharing";
import * as codeThemes from "../lib/code-themes";
import { pushToast } from "./ToastContainer";

vi.mock("../lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

let removeTokens: () => void;
beforeEach(() => {
  localStorage.clear();
  removeTokens = installAppThemeTokens();
  useAppStore.setState({ appearanceColors: emptyAppearanceColors(), settingsOpen: true });
  act(() => useAppStore.getState().setThemeMode("light"));
});
afterEach(() => {
  cleanup();
  applyAppearanceColors("light", emptyAppearanceColors());
  useAppStore.setState({ appearanceColors: emptyAppearanceColors() });
  localStorage.clear(); removeTokens(); vi.restoreAllMocks(); vi.clearAllMocks();
});

it("applies native default colors while preserving typography, commits complete hex and restores incomplete drafts", () => {
  const original = getComputedStyle(document.documentElement).getPropertyValue("--surface-base");
  const fontValues = { family: "User Font", prose: "17px", weight: "625", scale: "1.125" };
  document.documentElement.style.setProperty("--font-app", fontValues.family);
  document.documentElement.style.setProperty("--mc-font-reading", fontValues.prose);
  document.documentElement.style.setProperty("--fw-medium", fontValues.weight);
  document.documentElement.style.setProperty("--app-text-scale", fontValues.scale);
  localStorage.setItem(LS.textScale, fontValues.scale);
  const authoredPreferences = localStorage.getItem(LS.textScale);
  render(<AppearanceColors />);
  expect(screen.getByRole("button", { name: "浅色 代码主题" }).textContent).toContain("ChatGPT");
  expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe("#ffffff");
  expect(useAppStore.getState().appearanceColors).toEqual(emptyAppearanceColors());
  expect(localStorage.getItem(LS.appearanceLight)).toBeNull();
  const background = screen.getByRole("textbox", { name: "浅色背景颜色" });
  fireEvent.change(background, { target: { value: "#ab" } });
  expect((background as HTMLInputElement).value).toBe("#AB");
  expect(localStorage.getItem(LS.appearanceLight)).toBeNull();
  expect(getComputedStyle(document.documentElement).getPropertyValue("--surface-base")).toBe(original);
  fireEvent.blur(background);
  expect((background as HTMLInputElement).value).toBe("#FFFFFF");
  fireEvent.change(background, { target: { value: "#F3E8D7" } });
  expect(initialAppearanceColors()).toMatchObject({ light: { surface: "#f3e8d7" }, dark: null });
  expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe("#f3e8d7");
  expect(document.documentElement.style.getPropertyValue("--font-app")).toBe(fontValues.family);
  expect(document.documentElement.style.getPropertyValue("--mc-font-reading")).toBe(fontValues.prose);
  expect(document.documentElement.style.getPropertyValue("--fw-medium")).toBe(fontValues.weight);
  expect(localStorage.getItem(LS.textScale)).toBe(authoredPreferences);
});

it("hides color portals on navigation while preserving incomplete authored hex without committing it", () => {
  const page = (active: boolean) => <><nav className="settings-center-tabs"><button>另一个设置页</button></nav><AppearanceColors active={active} /></>;
  const view = render(page(true));
  const input = screen.getByRole("textbox", { name: "浅色背景颜色" });
  fireEvent.click(screen.getByRole("button", { name: "选择浅色背景颜色" }));
  fireEvent.change(input, { target: { value: "#AB" } });
  const navigation = screen.getByRole("button", { name: "另一个设置页" });
  fireEvent.pointerDown(navigation);
  fireEvent.blur(input, { relatedTarget: navigation });
  view.rerender(page(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(localStorage.getItem(LS.appearanceLight)).toBeNull();
  view.rerender(page(true));
  expect(screen.getByRole("textbox", { name: "浅色背景颜色" })).toBe(input);
  expect(input).toHaveProperty("value", "#AB");
  fireEvent.blur(input);
  expect(input).toHaveProperty("value", "#FFFFFF");
});

it("retires theme and accent menus when the retained appearance page becomes inactive", () => {
  const view = render(<AppearanceColors />);
  fireEvent.click(screen.getByRole("button", { name: "浅色 代码主题" }));
  expect(screen.getByRole("menu", { name: "浅色 代码主题" })).toBeTruthy();
  view.rerender(<AppearanceColors active={false} />);
  expect(screen.queryByRole("menu")).toBeNull();
  view.rerender(<AppearanceColors />);
  fireEvent.click(screen.getByRole("button", { name: "浅色 强调色" }));
  expect(screen.getByRole("menu", { name: "浅色 强调色" })).toBeTruthy();
  view.rerender(<AppearanceColors active={false} />);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(localStorage.getItem(LS.appearanceLight)).toBeNull();
});

it("uses a real accessible react-colorful popover with immediate keyboard edits and Escape focus restoration", () => {
  render(<AppearanceColors />);
  fireEvent.click(screen.getByRole("button", { name: "浅色 强调色" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "自定义" }));
  fireEvent.change(screen.getByRole("textbox", { name: "浅色模式下的自定义强调色" }), { target: { value: "#2468AC" } });
  const trigger = screen.getByRole("button", { name: "选择浅色模式下的自定义强调色" });
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog", { name: "浅色模式下的自定义强调色" })).toBeTruthy();
  expect(document.querySelector('input[type="color"]')).toBeNull();
  const hue = screen.getByRole("slider", { name: "Hue" });
  const firstSlider = screen.getByRole("dialog", { name: "浅色模式下的自定义强调色" }).querySelector<HTMLElement>('[role="slider"]')!;
  trigger.focus(); fireEvent.keyDown(trigger, { key: "Tab" });
  expect(document.activeElement).toBe(firstSlider);
  fireEvent.keyDown(firstSlider, { key: "Tab" });
  expect(document.activeElement).toBe(hue);
  hue.focus();
  fireEvent.keyDown(hue, { key: "ArrowRight", keyCode: 39, which: 39 });
  expect(useAppStore.getState().appearanceColors.light!.accent).toMatch(/^#[0-9a-f]{6}$/);
  expect(document.documentElement.style.getPropertyValue("--accent-primary")).toBe(useAppStore.getState().appearanceColors.light!.accent);
  fireEvent.keyDown(hue, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(useAppStore.getState().settingsOpen).toBe(true);
  fireEvent.click(trigger);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("allows switching between Default and Custom while keeping non-default account accents unavailable", async () => {
  render(<AppearanceColors />);
  const trigger = screen.getByRole("button", { name: "浅色 强调色" });
  expect(trigger.textContent).toContain("默认");
  expect(screen.queryByRole("textbox", { name: "浅色模式下的自定义强调色" })).toBeNull();
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "浅色 强调色" });
  const accountOptions = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')].filter(option => option.textContent !== "自定义");
  expect(accountOptions).toHaveLength(8);
  expect(accountOptions[0].disabled).toBe(false);
  expect(accountOptions.slice(1).every(option => option.disabled)).toBe(true);
  expect(accountOptions[0].getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("menuitemradio", { name: "自定义" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "自定义" }));
  expect(trigger.textContent).toContain("自定义");
  fireEvent.change(screen.getByRole("textbox", { name: "浅色模式下的自定义强调色" }), { target: { value: "#123ABC" } });
  expect(initialAppearanceColors()).toMatchObject({ light: { accent: "#123abc" }, dark: null });
  expect(document.documentElement.style.getPropertyValue("--accent-primary")).toBe("#123abc");
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "默认" }));
  await vi.waitFor(() => expect(trigger.textContent).toContain("默认"));
  expect(screen.queryByRole("textbox", { name: "浅色模式下的自定义强调色" })).toBeNull();
  expect(document.documentElement.style.getPropertyValue("--accent-primary")).toBe("#339cff");
});

it("keeps both variants and follows system changes without leaking the old variant's inline palette", () => {
  let light = false;
  const previous = window.matchMedia;
  window.matchMedia = () => ({ matches: light, addEventListener() {}, removeEventListener() {} }) as MediaQueryList;
  try {
    render(<AppearanceColors />);
    act(() => useAppStore.getState().setThemeMode("dark"));
    fireEvent.change(screen.getByRole("textbox", { name: "深色前景颜色" }), { target: { value: "#BBDDEE" } });
    act(() => useAppStore.getState().setThemeMode("light"));
    expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe("#1a1c1f");
    expect(useAppStore.getState().appearanceColors.light).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "浅色背景颜色" }), { target: { value: "#F3E8D7" } });
    act(() => useAppStore.getState().setThemeMode("system"));
    expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe("#bbddee");
    light = true; act(syncSystemTheme);
    expect(useAppStore.getState().resolvedTheme).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe("#f3e8d7");
    expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe("#1a1c1f");
    expect(initialAppearanceColors()).toMatchObject({ light: { surface: "#f3e8d7" }, dark: { ink: "#bbddee" } });
  } finally { window.matchMedia = previous; }
});


it("copies the actual default, selected and edited accent identities from the appearance page", async () => {
  render(<AppearanceColors />);
  const copy = () => {
    fireEvent.click(screen.getByRole("button", { name: "复制浅色主题" }));
    return parseThemeString(vi.mocked(copyText).mock.lastCall![0], "light");
  };
  expect(copy().theme.accentSource).toBe("chatgpt");
  await act(async () => { await useAppStore.getState().setCodeThemeId("light", "codex"); });
  fireEvent.change(screen.getByRole("textbox", { name: "浅色背景颜色" }), { target: { value: "#F3E8D7" } });
  expect(copy().theme.accentSource).toBe("chatgpt");
  fireEvent.click(screen.getByRole("button", { name: "浅色 强调色" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "自定义" }));
  fireEvent.change(screen.getByRole("textbox", { name: "浅色模式下的自定义强调色" }), { target: { value: "#2468AC" } });
  const edited = copy();
  expect(edited.theme.accentSource).toBe("custom");
  expect(edited.theme.accent).toBe("#2468ac");
});

it("keeps the last saved accent, CSS and restored value after a rejected edit, then retries", () => {
  act(() => {
    useAppStore.getState().setThemeMode("dark");
    useAppStore.getState().setAppearanceColor("dark", "accent", "#123456");
  });
  render(<LanguageProvider locale="en-US"><AppearanceColors /></LanguageProvider>);
  const input = screen.getByRole("textbox", { name: "Dark custom accent color" });
  const write = Storage.prototype.setItem;
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === LS.appearanceDark) throw new DOMException("Storage full", "QuotaExceededError");
    write.call(this, key, value);
  });
  fireEvent.change(input, { target: { value: "#ABCDEF" } });
  expect(pushToast).toHaveBeenCalledWith("Could not update accent color", "error");
  expect(input).toHaveProperty("value", "#123456");
  expect(document.documentElement.style.getPropertyValue("--accent-primary")).toBe("#123456");
  expect(initialAppearanceColors().dark?.accent).toBe("#123456");
  spy.mockRestore();
  fireEvent.change(input, { target: { value: "#ABCDEF" } });
  expect(initialAppearanceColors().dark?.accent).toBe("#abcdef");
  expect(document.documentElement.style.getPropertyValue("--accent-primary")).toBe("#abcdef");
});

it("does not overwrite a newer manual edit when a preset finishes loading late", async () => {
  const github = await codeThemes.loadCodeTheme("github", "light");
  let finish!: () => void;
  const pending = new Promise<typeof github>(resolve => { finish = () => resolve(github); });
  vi.spyOn(codeThemes, "loadCodeTheme").mockReturnValueOnce(pending);
  render(<AppearanceColors />);
  const selection = useAppStore.getState().setCodeThemeId("light", "github");
  const background = screen.getByRole("textbox", { name: "浅色背景颜色" });
  fireEvent.change(background, { target: { value: "#FFCC11" } });
  await act(async () => { finish(); await selection; });
  expect(background).toHaveProperty("value", "#FFCC11");
  expect(initialAppearanceColors().light?.surface).toBe("#ffcc11");
  expect(useAppStore.getState().appearanceThemes.light?.codeThemeId).toBe("codex");
});

it("shows and shares native raw white ink while the default dark page renders gray prose", () => {
  act(() => useAppStore.getState().setThemeMode("dark"));
  render(<AppearanceColors />);
  const ink = screen.getByRole("textbox", { name: "深色前景颜色" });
  expect(ink).toHaveProperty("value", "#FFFFFF");
  expect(getComputedStyle(document.documentElement).getPropertyValue("--text-primary")).toBe("#dfdfdf");
  fireEvent.click(screen.getByRole("button", { name: "复制深色主题" }));
  expect(parseThemeString(vi.mocked(copyText).mock.lastCall![0], "dark").theme.ink).toBe("#ffffff");
  fireEvent.change(screen.getByRole("textbox", { name: "深色背景颜色" }), { target: { value: "#101317" } });
  expect(ink).toHaveProperty("value", "#FFFFFF");
  expect(initialAppearanceColors().dark).toEqual({ accent: "#339cff", surface: "#101317", ink: "#ffffff" });
  expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe("#ffffff");
  fireEvent.click(screen.getByRole("button", { name: "复制深色主题" }));
  expect(parseThemeString(vi.mocked(copyText).mock.lastCall![0], "dark").theme.ink).toBe("#ffffff");
});


it.each(["zh-CN", "en-US"] as const)("keeps native theme and color descriptions with their controls in %s across both variants", locale => {
  const descriptions = locale === "zh-CN"
    ? ["先选择一个预设，再调整其颜色和字体", "设置高亮显示和选中控件的颜色", "设置应用内容的背景颜色", "选择主要文本颜色", "设置菜单和控件的字体"]
    : ["Start with a preset, then adjust its colors and fonts", "Set the color for highlights and selected controls", "Set the color behind app content", "Choose the main text color", "Set the font for menus and controls"];
  const title = locale === "zh-CN" ? "主题" : "Theme";
  const page = (variant: "light" | "dark") => <LanguageProvider locale={locale}><AppearanceColors variant={variant} /></LanguageProvider>;
  const view = render(page("light"));
  try {
    for (const variant of ["light", "dark"] as const) {
      view.rerender(page(variant));
      const region = screen.getByRole("region", { name: title });
      const heading = within(region).getByRole("heading", { name: title, level: 2 });
      expect(region.getAttribute("aria-labelledby")).toBe(heading.id);
      for (const description of descriptions) {
        const text = within(region).getByText(description);
        const row = text.closest<HTMLElement>(".settings-row")!;
        expect(row.querySelector(".settings-row-copy > .settings-row-title")).toBeTruthy();
        expect(row.querySelector(".settings-row-control")).toBeTruthy();
        expect(row.querySelector('.settings-row-control button, .settings-row-control input')).toBeTruthy();
      }
      const variantLabel = locale === "zh-CN" ? (variant === "light" ? "浅色" : "深色") : (variant === "light" ? "Light" : "Dark");
      const inputLabel = locale === "zh-CN" ? variantLabel + "背景颜色" : variantLabel + " background color";
      const background = within(region).getByRole("textbox", { name: inputLabel });
      expect(background.closest(".settings-row")).toBe(within(region).getByText(descriptions[2]).closest(".settings-row"));
    }
  } finally { view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>); }
});
