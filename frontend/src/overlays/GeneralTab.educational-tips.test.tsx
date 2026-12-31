/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { GeneralTab } from "./GeneralTab";

vi.mock("../hooks/usePluginsFeature", () => ({
  usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }),
  setPluginsFeatureEnabled: vi.fn(),
}));

beforeEach(() => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
});
afterEach(() => {
  cleanup();
});

it("uses the Codex educational tips labels and the scheduled-task scope for suggestion preferences", () => {
  render(<LanguageProvider locale="zh-CN"><GeneralTab /></LanguageProvider>);
  const tipsToggle = screen.getByRole("switch", { name: "显示教育小贴士" });
  expect(tipsToggle.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("输入时获取应用功能小贴士")).toBeTruthy();
  expect(screen.queryByText("显示教学提示")).toBeNull();

  fireEvent.click(tipsToggle);
  expect(useAppStore.getState().workbenchPreferences.showEducationalTips).toBe(false);

  const suggestionsToggle = screen.getByRole("switch", { name: "定时任务建议" });
  expect(screen.getByText("在定时任务页的欢迎界面显示推荐的任务模板。")).toBeTruthy();
  expect(screen.queryByText("首页任务建议")).toBeNull();
  fireEvent.click(suggestionsToggle);
  expect(useAppStore.getState().workbenchPreferences.showHomepageSuggestions).toBe(false);
});

it("uses the Codex English labels", () => {
  render(<LanguageProvider locale="en-US"><GeneralTab /></LanguageProvider>);
  expect(screen.getByRole("switch", { name: "Show educational tips" })).toBeTruthy();
  expect(screen.getByText("Get tips about app features while you write")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Scheduled task suggestions" })).toBeTruthy();
});
