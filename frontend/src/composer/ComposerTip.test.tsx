/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposerTip } from "./ComposerTip";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { COMPOSER_TIPS_DISMISSED_STORAGE_KEY } from "./composer-tips";

const openSettingsMock = vi.fn();
const visitNavigationRootMock = vi.fn();

vi.mock("../lib/settings-navigation", () => ({
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
}));
vi.mock("../lib/page-navigation", () => ({
  visitNavigationRoot: (...args: unknown[]) => visitNavigationRootMock(...args),
}));

const dismissAllExcept = (...shown: string[]) => {
  const dismissed = ["web-search", "skills", "steering", "plan-mode", "scheduled-tasks", "plugins", "computer-use"]
    .filter((id) => !shown.includes(id));
  localStorage.setItem(COMPOSER_TIPS_DISMISSED_STORAGE_KEY, JSON.stringify(dismissed));
};

beforeEach(() => {
  localStorage.clear();
  openSettingsMock.mockReset();
  visitNavigationRootMock.mockReset();
  useAppStore.setState({
    workbenchPreferences: { ...defaultWorkbenchPreferences },
    skillsMarketplaceOpen: false,
    skillsMarketplaceTab: "plugins",
    skillsMarketplaceSelectedPluginId: null,
    skillsMarketplaceSelectedCategoryId: null,
    settingsOpen: false,
    modelsOpen: false,
  });
});

afterEach(() => {
  cleanup();
});

it("renders the first Codex composer tip and hides all tips when showEducationalTips is off", () => {
  const onPrefill = vi.fn();
  const { rerender } = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  const tip = screen.getByTestId("composer-tip");
  expect(tip.getAttribute("role")).toBe("status");
  expect(tip.getAttribute("data-tip-id")).toBe("web-search");
  expect(tip.textContent).toContain("提示");
  expect(tip.textContent).toContain("搜索网络，将最新信息融入你的工作。");
  expect(screen.getByTestId("composer-tip-action").textContent).toBe("搜索网页");
  expect(screen.getByTestId("composer-tip-dismiss").getAttribute("aria-label")).toBe("关闭提示");

  useAppStore.getState().setWorkbenchPreferences({ showEducationalTips: false });
  rerender(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();

  useAppStore.getState().setWorkbenchPreferences({ showEducationalTips: true });
  rerender(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("web-search");
});

it("prefills the document prompt and dismisses the tip, persisting dismissed tips across mounts", () => {
  const onPrefill = vi.fn();
  const { unmount } = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(onPrefill).toHaveBeenCalledWith("搜索网络，查找与此工作相关的最新信息。");
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("skills");
  expect(JSON.parse(localStorage.getItem(COMPOSER_TIPS_DISMISSED_STORAGE_KEY) ?? "[]")).toEqual(["web-search"]);

  fireEvent.click(screen.getByTestId("composer-tip-dismiss"));
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("steering");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(onPrefill).toHaveBeenLastCalledWith("按以下方式调整当前方法：");
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("plan-mode");

  unmount();
  render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("plan-mode");
});

it("runs the skills, plugins, automations and computer-use tip actions", () => {
  const onPrefill = vi.fn();
  dismissAllExcept("skills");
  const skillsView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("skills");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  expect(useAppStore.getState().skillsMarketplaceTab).toBe("skills");
  skillsView.unmount();

  dismissAllExcept("plugins");
  useAppStore.setState({ skillsMarketplaceOpen: false, skillsMarketplaceTab: "skills" });
  const pluginsView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("plugins");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
  pluginsView.unmount();

  dismissAllExcept("scheduled-tasks");
  const automationsView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("scheduled-tasks");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(visitNavigationRootMock).toHaveBeenCalledWith("automations");
  automationsView.unmount();

  dismissAllExcept("computer-use");
  const computerUseView = render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.getByTestId("composer-tip").getAttribute("data-tip-id")).toBe("computer-use");
  fireEvent.click(screen.getByTestId("composer-tip-action"));
  expect(openSettingsMock).toHaveBeenCalledWith("computerUse");
  computerUseView.unmount();

  localStorage.setItem(
    COMPOSER_TIPS_DISMISSED_STORAGE_KEY,
    JSON.stringify(["web-search", "skills", "steering", "plan-mode", "scheduled-tasks", "plugins", "computer-use"]),
  );
  render(<ComposerTip wideMode={false} onPrefill={onPrefill} />);
  expect(screen.queryByTestId("composer-tip")).toBeNull();
});
