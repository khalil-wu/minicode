/* @vitest-environment jsdom */
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppearanceFontCatalogProvider, AppearanceFonts } from "./AppearanceFonts";
import { LanguageProvider } from "../i18n";
import type { ThemeFonts, SystemFontFamily } from "../lib/theme-fonts";

const native = vi.hoisted(() => ({ families: vi.fn(), changed: vi.fn() }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => true, desktop: () => ({ windowControls: { listFontFamilies: native.families } }) }));
const face = (family: string, styleName: string, postscriptName: string, isMonospaced: boolean) => ({ family, styleName, postscriptName,
  fullName: `${family} ${styleName}`, weight: 400, style: "normal" as const, isMonospaced });
const catalog: SystemFontFamily[] = [
  { family: "Fixture UI", faces: [face("Fixture UI", "Book", "Fixture-Book", false), face("Fixture UI", "Condensed Medium", "Fixture-CondensedMedium", false)] },
  { family: "Fixture Mono", faces: [face("Fixture Mono", "Regular", "FixtureMono-Regular", true), face("Fixture Mono", "Medium Oblique", "FixtureMono-MediumOblique", true)] },
  { family: "Mixed family", faces: [face("Mixed family", "Mono", "Mixed-Mono", true), face("Mixed family", "Proportional", "Mixed-Proportional", false)] },
];
function Harness({ active = true }: { active?: boolean }) {
  const [fonts, setFonts] = useState<ThemeFonts>({ ui: null, content: null, code: null });
  const change = async (next: ThemeFonts) => { native.changed(next); setFonts(next); };
  return <AppearanceFontCatalogProvider><AppearanceFonts variant="light" fonts={fonts} onChange={change} active={active} />
    <AppearanceFonts advanced variant="light" fonts={fonts} onChange={change} active={active} /></AppearanceFontCatalogProvider>;
}
beforeEach(() => { vi.clearAllMocks(); native.families.mockResolvedValue(catalog); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("enumerates once and offers only the actual registered styles for the chosen family", async () => {
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: /^浅色界面字体，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "Fixture UI", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: /^浅色界面字体样式，当前/ }));
  const menu = screen.getByRole("listbox", { name: "浅色界面字体样式" });
  expect(within(menu).getAllByRole("option").map(option => option.textContent)).toEqual(["Book", "Condensed Medium"]);
  fireEvent.click(within(menu).getByRole("option", { name: "Condensed Medium" }));
  expect(native.changed).toHaveBeenLastCalledWith(expect.objectContaining({ ui: '"Fixture UI"',
    uiFace: { family: "Fixture UI", fullName: "Fixture UI Condensed Medium", postscriptName: "Fixture-CondensedMedium" } }));
  expect(native.families).toHaveBeenCalledTimes(1);
});

it("filters code families by every real face's monospace metadata", async () => {
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: /^浅色代码字体，当前/ }));
  const menu = screen.getByRole("listbox", { name: "浅色代码字体" });
  expect(within(menu).queryByRole("option", { name: "Fixture UI" })).toBeNull();
  expect(within(menu).queryByRole("option", { name: "Mixed family" })).toBeNull();
  fireEvent.click(within(menu).getByRole("option", { name: "Fixture Mono" }));
  fireEvent.click(screen.getByRole("button", { name: /^浅色代码字体样式，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "Medium Oblique" }));
  expect(native.changed).toHaveBeenLastCalledWith(expect.objectContaining({ code: '"Fixture Mono"',
    codeFace: { family: "Fixture Mono", fullName: "Fixture Mono Medium Oblique", postscriptName: "FixtureMono-MediumOblique" } }));
});

it.each([
  ["ui", "界面字体", "Fixture UI", "Condensed Medium", "Fixture-CondensedMedium"],
  ["content", "内容字体", "Fixture UI", "Condensed Medium", "Fixture-CondensedMedium"],
  ["code", "代码字体", "Fixture Mono", "Medium Oblique", "FixtureMono-MediumOblique"],
] as const)("preserves the saved %s face when selecting the same family or face again", async (key, label, family, style, postscriptName) => {
  render(<Harness />);
  const familyButton = await screen.findByRole("button", { name: new RegExp(`^浅色${label}，当前`) });
  fireEvent.click(familyButton);
  fireEvent.click(screen.getByRole("option", { name: family, exact: true }));
  const styleButton = screen.getByRole("button", { name: new RegExp(`^浅色${label}样式，当前`) });
  fireEvent.click(styleButton);
  fireEvent.click(screen.getByRole("option", { name: style, exact: true }));
  expect(native.changed).toHaveBeenLastCalledWith(expect.objectContaining({
    [key]: `"${family}"`, [`${key}Face`]: expect.objectContaining({ postscriptName }),
  }));
  native.changed.mockClear();
  fireEvent.click(familyButton);
  fireEvent.click(screen.getByRole("option", { name: family, exact: true }));
  expect(styleButton.textContent).toContain(style);
  fireEvent.click(styleButton);
  fireEvent.click(screen.getByRole("option", { name: style, exact: true }));
  expect(native.changed).not.toHaveBeenCalled();
  fireEvent.click(familyButton);
  fireEvent.click(screen.getByRole("option", { name: key === "content" ? "与界面字体相同" : "系统", exact: true }));
  expect(native.changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ [key]: null, [`${key}Face`]: undefined }));
  expect(styleButton).toHaveProperty("disabled", true);
});

it("uses Source's manual CSS-family entry only when native enumeration is unavailable", async () => {
  native.families.mockResolvedValue(null);
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "浅色界面字体", exact: true }));
  fireEvent.change(screen.getByRole("textbox", { name: "浅色界面字体自定义值" }), { target: { value: '"Authored Face", serif' } });
  fireEvent.click(screen.getByRole("menuitem", { name: "使用自定义字体值" }));
  await waitFor(() => expect(native.changed).toHaveBeenLastCalledWith(expect.objectContaining({ ui: '"Authored Face", serif', uiFace: undefined })));
  expect(screen.getByRole("button", { name: /^浅色界面字体样式，当前/ })).toHaveProperty("disabled", true);
});

it("marks the actual default in a manual font menu and restores it after a custom family", async () => {
  native.families.mockResolvedValue(null);
  render(<Harness />);
  const trigger = await screen.findByRole("button", { name: "浅色界面字体", exact: true });
  fireEvent.click(trigger);
  const initial = screen.getByRole("menuitemcheckbox", { name: "系统", exact: true });
  expect(initial.getAttribute("aria-checked")).toBe("true");
  expect(initial.querySelector('.mc-select-check[data-visible="true"] svg')).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "浅色界面字体自定义值" }), { target: { value: "Native Family" } });
  fireEvent.click(screen.getByRole("menuitem", { name: "使用自定义字体值" }));
  await waitFor(() => expect(trigger.textContent).toContain("Native Family"));
  fireEvent.click(trigger);
  const reset = screen.getByRole("menuitemcheckbox", { name: "系统", exact: true });
  expect(reset.getAttribute("aria-checked")).toBe("false");
  expect(reset.querySelector('.mc-select-check[data-visible="true"]')).toBeNull();
  fireEvent.click(reset);
  await waitFor(() => expect(native.changed).toHaveBeenLastCalledWith(expect.objectContaining({ ui: null, uiFace: undefined })));
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemcheckbox", { name: "系统", exact: true }).getAttribute("aria-checked")).toBe("true");
  expect(native.families).toHaveBeenCalledTimes(1);
});

it("retires hidden font menus and keeps their uncommitted manual value until explicit cancellation", async () => {
  native.families.mockResolvedValue(null);
  const view = render(<Harness />);
  const trigger = await screen.findByRole("button", { name: "浅色界面字体", exact: true });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const input = screen.getByRole("textbox", { name: "浅色界面字体自定义值" });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: '"未提交字体", sans-serif' } });
  view.rerender(<Harness active={false} />);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(native.changed).not.toHaveBeenCalled();
  view.rerender(<Harness />);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole("textbox")).toHaveProperty("value", '"未提交字体", sans-serif');
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  fireEvent.click(trigger);
  expect(screen.getByRole("textbox")).toHaveProperty("value", "");
  expect(native.families).toHaveBeenCalledTimes(1);
});

it("preserves manual input when navigation dismisses the menu before the page becomes inactive", async () => {
  native.families.mockResolvedValue(null);
  const page = (active: boolean) => <><nav className="settings-center-tabs"><button>另一个设置页</button></nav><Harness active={active} /></>;
  const view = render(page(true));
  fireEvent.click(await screen.findByRole("button", { name: "浅色界面字体", exact: true }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "pending font" } });
  fireEvent.pointerDown(screen.getByRole("button", { name: "另一个设置页" }));
  view.rerender(page(false));
  view.rerender(page(true));
  fireEvent.click(screen.getByRole("button", { name: "浅色界面字体", exact: true }));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "pending font");
  expect(native.changed).not.toHaveBeenCalled();
});

it("does not apply or dismiss a manual font while the IME owns Enter or Escape", async () => {
  native.families.mockResolvedValue(null);
  render(<Harness />);
  const trigger = await screen.findByRole("button", { name: "浅色界面字体", exact: true });
  fireEvent.click(trigger);
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "思源黑体" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  expect(native.changed).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox")).toBe(input);
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(native.changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ui: "思源黑体" })));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("closes a native enumerated font selector when its settings page is hidden", async () => {
  const view = render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: /^浅色界面字体，当前/ }));
  expect(screen.getByRole("listbox")).toBeTruthy();
  view.rerender(<Harness active={false} />);
  expect(screen.queryByRole("listbox")).toBeNull();
  view.rerender(<Harness />);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(native.changed).not.toHaveBeenCalled();
});

it("keeps the manual font menu anchored through settings scrolling and detaches positioning while hidden", async () => {
  native.families.mockResolvedValue(null);
  let top = window.innerHeight - 40;
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    if (this.classList.contains("appearance-custom-font-trigger")) return { top, bottom: top + 28, left: 500, right: 600, width: 100, height: 28 } as DOMRect;
    if (this.classList.contains("appearance-custom-font-menu")) return { top: 0, bottom: 120, left: 0, right: 240, width: 240, height: 120 } as DOMRect;
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
  });
  const view = render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "浅色界面字体", exact: true }));
  const menu = screen.getByRole("menu");
  expect(menu.style.top).toBe(`${top - 126}px`);
  top = 100;
  fireEvent.scroll(window);
  expect(menu.style.top).toBe("134px");
  view.rerender(<Harness active={false} />);
  bounds.mockClear();
  fireEvent.scroll(window);
  expect(bounds).not.toHaveBeenCalled();
});


it.each(["zh-CN", "en-US"] as const)("keeps the native menu-font description with the live family selector in %s", async locale => {
  const description = locale === "zh-CN" ? "设置菜单和控件的字体" : "Set the font for menus and controls";
  const label = locale === "zh-CN" ? "浅色界面字体" : "Light UI font";
  const view = render(<LanguageProvider locale={locale}><Harness /></LanguageProvider>);
  try {
    const row = screen.getByText(description).closest<HTMLElement>(".settings-row")!;
    expect(row.querySelector(".settings-row-copy > .settings-row-title")).toBeTruthy();
    const control = row.querySelector<HTMLElement>(".settings-row-control")!;
    const trigger = await within(control).findByRole("button");
    fireEvent.click(trigger);
    const menu = screen.getByRole("listbox", { name: label });
    fireEvent.click(within(menu).getByRole("option", { name: "Fixture UI", exact: true }));
    expect(native.changed).toHaveBeenLastCalledWith(expect.objectContaining({ ui: '"Fixture UI"' }));
    expect(screen.getByText(description).closest(".settings-row")).toBe(row);
    expect(row.querySelector(".settings-row-control")).toBe(control);
  } finally { view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>); }
});

it("FE-APPEARANCE-CUSTOM-FONT-LABEL-OVERFLOW: truncates long manual font family names without squeezing out the chevron", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const colorsCss = readFileSync(resolve(process.cwd(), "src.v2/overlays/AppearanceColors.css"), "utf8");
  const style = document.createElement("style");
  style.textContent = colorsCss.replace(/:hover\b/g, "[data-css-hover]");
  document.head.appendChild(style);
  native.families.mockResolvedValue(null);

  const longFont = '"AuditCustomFamilyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ", sans-serif';
  try {
    render(<Harness />);
    const trigger = await screen.findByRole("button", { name: "浅色界面字体", exact: true });
    fireEvent.click(trigger);
    const input = screen.getByRole("textbox", { name: "浅色界面字体自定义值" });
    fireEvent.change(input, { target: { value: longFont } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(native.changed).toHaveBeenLastCalledWith(expect.objectContaining({ ui: longFont })));
    const label = trigger.querySelector(".appearance-custom-font-label") as HTMLElement | null;
    const chevron = trigger.querySelector(".appearance-custom-font-chevron") as SVGElement | null;
    expect(label).toBeTruthy();
    expect(chevron).toBeTruthy();
    expect(label!.textContent).toBe("AuditCustomFamilyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");

    const triggerStyle = getComputedStyle(trigger);
    const labelStyle = getComputedStyle(label!);
    const chevronStyle = getComputedStyle(chevron!);
    expect(triggerStyle.maxWidth).toBe("144px");
    expect(triggerStyle.overflow).toBe("hidden");
    expect(labelStyle.minWidth).toBe("0px");
    expect(labelStyle.overflow).toBe("hidden");
    expect(labelStyle.textOverflow).toBe("ellipsis");
    expect(labelStyle.whiteSpace).toBe("nowrap");
    expect(chevronStyle.flexShrink).toBe("0");

    // Reopening the manual font menu preserves the full unclipped CSS family string.
    fireEvent.click(trigger);
    expect((screen.getByRole("textbox", { name: "浅色界面字体自定义值" }) as HTMLInputElement).value).toBe(longFont);
  } finally {
    style.remove();
  }
});
