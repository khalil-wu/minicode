// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { codeThemesForVariant } from "../lib/code-themes";
import { LanguageProvider } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import type { ReactNode } from "react";
import { exportThemeString, type CodeThemeAppearance } from "../lib/theme-sharing";
import { AppearanceThemeSharing } from "./AppearanceThemeSharing";

const mocks = vi.hoisted(() => ({ copyText: vi.fn(), toast: vi.fn() }));
vi.mock("../lib/clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));

const snapshot: CodeThemeAppearance = {
  codeThemeId: codeThemesForVariant("light")[0].id,
  theme: {
    accent: "#236abc", accentSource: "custom", contrast: 45, ink: "#123456", opaqueWindows: false,
    semanticColors: { diffAdded: "#00a240", diffRemoved: "#ba2623", skill: "#924ff7" }, surface: "#f3e8d7",
  },
};
beforeEach(() => { vi.clearAllMocks(); mocks.copyText.mockResolvedValue(true); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function SettingsTrap({ children }: { children: ReactNode }) {
  const ref = useFocusTrap(true);
  return <div ref={ref} tabIndex={-1}><button>返回应用</button>{children}</div>;
}

it("copies the current complete theme using the existing clipboard action", () => {
  render(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={vi.fn()} />);
  for (const [label, artwork] of [["导入浅色主题", "arrow-down-open-base-light-16"], ["复制浅色主题", "square-on-square-light-16"]]) {
    const icon = screen.getByRole("button", { name: label }).querySelector("svg")!;
    expect(icon.getAttribute("data-source-icon")).toBe(artwork);
    expect(icon.getAttribute("width")).toBe("16");
  }
  fireEvent.click(screen.getByRole("button", { name: "复制浅色主题" }));
  expect(mocks.copyText).toHaveBeenCalledWith(exportThemeString(snapshot, "light"), "浅色主题", "已复制浅色主题");
});

it("uses registered English copy and updates the same import draft when the locale changes", () => {
  const onImport = vi.fn(() => true);
  const view = render(<LanguageProvider locale="en-US"><AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Copy Light theme" }));
  expect(mocks.copyText).toHaveBeenCalledWith(exportThemeString(snapshot, "light"), "Light theme", "Light theme copied");
  fireEvent.click(screen.getByRole("button", { name: "Import Light theme" }));
  const input = screen.getByRole("textbox", { name: "Light theme share string" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "unfinished share text" } });
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  view.rerender(<LanguageProvider locale="zh-CN"><AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} /></LanguageProvider>);
  expect(screen.getByRole("textbox", { name: "浅色 主题分享字符串" })).toBe(input);
  expect(input.value).toBe("unfinished share text");
  expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
});

it("imports inside the Settings focus trap, restores its trigger and clears on reopen", async () => {
  const onImport = vi.fn(() => true);
  render(<SettingsTrap><AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} /></SettingsTrap>);
  const trigger = screen.getByRole("button", { name: "导入浅色主题" });
  trigger.focus(); fireEvent.click(trigger);
  const input = screen.getByRole("textbox", { name: "浅色 主题分享字符串" }) as HTMLInputElement;
  const submit = screen.getByRole("button", { name: "导入主题" }) as HTMLButtonElement;
  expect(document.activeElement).toBe(input);
  expect(input.placeholder).toBe(exportThemeString(snapshot, "light"));
  expect(submit.disabled).toBe(true);
  fireEvent.change(input, { target: { value: exportThemeString(snapshot, "dark") } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(input, { target: { value: exportThemeString(snapshot, "light") } });
  expect(submit.disabled).toBe(false);
  await act(async () => { fireEvent.click(submit); });
  expect(onImport).toHaveBeenCalledWith("light", {
    ...snapshot, theme: { ...snapshot.theme, fonts: { code: null, ui: null } },
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(mocks.toast).toHaveBeenCalledWith("已导入 浅色 主题", "success");
  fireEvent.click(trigger);
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("copies and restores all selected font families and local faces after the displayed theme changes", async () => {
  const fonts = {
    ui: "Arial", content: "Georgia", code: "Menlo",
    uiFace: { family: "Arial", fullName: "Arial Bold", postscriptName: "Arial-BoldMT" },
    contentFace: { family: "Georgia", fullName: "Georgia Italic", postscriptName: "Georgia-Italic" },
    codeFace: { family: "Menlo", fullName: "Menlo Bold", postscriptName: "Menlo-Bold" },
  };
  const original = { ...snapshot, theme: { ...snapshot.theme, fonts } };
  const onImport = vi.fn(() => true);
  const view = render(<AppearanceThemeSharing variant="light" snapshot={original} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "复制浅色主题" }));
  const copied = mocks.copyText.mock.calls[0][0] as string;
  expect(JSON.parse(copied.slice("codex-theme-v1:".length)).theme.fonts).toEqual(fonts);
  view.rerender(<AppearanceThemeSharing variant="light" snapshot={{
    ...snapshot, theme: { ...snapshot.theme, fonts: { ui: "Verdana", code: "Monaco" } },
  }} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  fireEvent.change(screen.getByRole("textbox", { name: "浅色 主题分享字符串" }), { target: { value: copied } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入主题" })); });
  expect(onImport).toHaveBeenCalledWith("light", original);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("retains failed imports for correction, reports the actual error and permits retry", async () => {
  const error = new Error("settings write rejected");
  const onImport = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(true);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  const text = exportThemeString(snapshot, "light");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入主题" })); });
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(text);
  expect(screen.getByRole("textbox")).toHaveProperty("disabled", false);
  expect(logged).toHaveBeenCalledWith("Theme import failed", error);
  expect(mocks.toast).toHaveBeenCalledWith("无法导入 浅色 主题", "error");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入主题" })); });
  expect(onImport).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps an asynchronous import pending until the actual save finishes and prevents duplicate submission", async () => {
  let complete!: (committed: boolean) => void;
  const onImport = vi.fn(() => new Promise<boolean>(resolve => { complete = resolve; }));
  render(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: exportThemeString(snapshot, "light") } });
  const submit = screen.getByRole("button", { name: "导入主题" });
  const dialog = screen.getByRole("dialog");
  expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();
  expect(submit.querySelector("[data-loading-indicator]")).toBeNull();
  fireEvent.submit(submit.closest("form")!);
  fireEvent.submit(submit.closest("form")!);
  expect(onImport).toHaveBeenCalledTimes(1);
  expect(submit).toHaveProperty("disabled", true);
  expect(submit.getAttribute("aria-busy")).toBe("true");
  const indicator = submit.querySelector("[data-loading-indicator]");
  expect(indicator).toBeTruthy();
  expect(indicator?.getAttribute("aria-hidden")).toBe("true");
  expect(indicator?.querySelector("svg")).toBeTruthy();
  const labelSpan = Array.from(submit.querySelectorAll("span")).find(node => node.textContent === "导入主题");
  expect(labelSpan).toBeTruthy();
  expect(indicator?.nextElementSibling).toBe(labelSpan);
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(screen.getByRole("textbox")).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "取消" })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
  fireEvent.keyDown(dialog, { key: "Escape" });
  fireEvent.pointerDown(dialog.parentElement!);
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(mocks.toast).not.toHaveBeenCalled();
  await act(async () => complete(true));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.toast).toHaveBeenCalledWith("已导入 浅色 主题", "success");
});

it("hides the import portal without clearing its unfinished string and restores it only when reopened", () => {
  const onImport = vi.fn(() => true);
  const view = render(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "unfinished authored theme" } });
  view.rerender(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} active={false} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onImport).not.toHaveBeenCalled();
  view.rerender(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "unfinished authored theme");
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "");
});

it("retains the original pending import owner through hide and reopen without submitting twice", async () => {
  let complete!: (committed: boolean) => void;
  const onImport = vi.fn(() => new Promise<boolean>(resolve => { complete = resolve; }));
  const view = render(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  const text = exportThemeString(snapshot, "light");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  fireEvent.submit(screen.getByRole("button", { name: "导入主题" }).closest("form")!);
  view.rerender(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} active={false} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  expect(screen.getByRole("textbox")).toHaveProperty("value", text);
  expect(screen.getByRole("textbox")).toHaveProperty("disabled", true);
  fireEvent.submit(screen.getByRole("button", { name: "导入主题" }).closest("form")!);
  expect(onImport).toHaveBeenCalledOnce();
  await act(async () => complete(true));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.toast).toHaveBeenCalledWith("已导入 浅色 主题", "success");
});

it("retains an import retired by a newer edit and only announces success after a committed retry", async () => {
  const onImport = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
  const text = exportThemeString(snapshot, "light");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入主题" })); });
  expect(screen.getByRole("textbox")).toHaveProperty("value", text);
  expect(screen.getByRole("textbox")).toHaveProperty("disabled", false);
  expect(mocks.toast).toHaveBeenCalledWith("主题已更改，未导入浅色主题。", "info");
  expect(mocks.toast).not.toHaveBeenCalledWith("已导入 浅色 主题", "success");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入主题" })); });
  expect(onImport).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.toast).toHaveBeenCalledWith("已导入 浅色 主题", "success");
});

it("FE-APPEARANCE-THEME-IMPORT-PENDING-FEEDBACK: keeps indicator and hidden close button across hide/reopen, restores close button on failure retry, and ships reduced-motion CSS", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(process.cwd(), "src.v2/overlays/AppearanceThemeSharing.css"), "utf8");
  expect(css).toMatch(/\.appearance-theme-import-spinner\b[\s\S]*animation:\s*appearance-theme-import-spin/);
  expect(css).toMatch(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)[\s\S]*\.appearance-theme-import-spinner[\s\S]*animation:\s*none/);
  expect(css).toMatch(/html\[data-reduced-motion="true"\]\s*\.appearance-theme-import-spinner[\s\S]*animation:\s*none/);

  let rejectFirst!: (reason?: unknown) => void;
  const onImport = vi.fn()
    .mockImplementationOnce(() => new Promise<boolean>((_resolve, reject) => { rejectFirst = reject; }))
    .mockResolvedValueOnce(true);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  const view = render(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  const trigger = screen.getByRole("button", { name: "导入浅色主题" });
  trigger.focus();
  fireEvent.click(trigger);

  const text = exportThemeString(snapshot, "light");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  fireEvent.submit(screen.getByRole("button", { name: "导入主题" }).closest("form")!);

  // While pending across hide and reopen: spinner stays visible and close button stays omitted.
  view.rerender(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} active={false} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<AppearanceThemeSharing variant="light" snapshot={snapshot} onImport={onImport} />);
  fireEvent.click(trigger);
  const submitAfterReopen = screen.getByRole("button", { name: "导入主题" });
  expect(submitAfterReopen.querySelector("[data-loading-indicator] svg")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();

  // After rejection: editable again, indicator gone, close button restored, input draft retained.
  const err = new Error("theme resource blocked");
  await act(async () => rejectFirst(err));
  expect(logged).toHaveBeenCalledWith("Theme import failed", err);
  expect(mocks.toast).toHaveBeenCalledWith("无法导入 浅色 主题", "error");
  expect(screen.getByRole("textbox")).toHaveProperty("value", text);
  expect(screen.getByRole("textbox")).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: "导入主题" }).querySelector("[data-loading-indicator]")).toBeNull();
  expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();

  // Retry succeeds, closes dialog, and restores focus to trigger.
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入主题" })); });
  expect(onImport).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(mocks.toast).toHaveBeenCalledWith("已导入 浅色 主题", "success");
});
