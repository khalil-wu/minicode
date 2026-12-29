/* @vitest-environment jsdom */
import { loadConversationMenu } from "./ConversationMenu";

beforeAll(async () => { await loadConversationMenu(); });

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

vi.mock("../protocol/ws-outbox", () => ({
  createClientCommandId: vi.fn(() => "test-client-command-id"),
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(async (_command, expectedCommand) => ({
    type: "command.result",
    command: expectedCommand,
    level: "success",
    message: "",
    data: {},
  })),
  commandResultSucceeded: (event: { level?: string }) => !["error", "failed"].includes(String(event.level || "")),
  sendConversationDeleteCommand: vi.fn(() => Promise.resolve(true)),
}));

vi.mock("../desktop/runtime", () => ({
  desktop: () => null,
  runtime: () => null,
  isDesktop: () => false,
  revealPath: vi.fn(),
}));

vi.mock("../workspace/open-workspace-folder", () => ({
  openWorkspaceFolder: vi.fn(),
}));

import { SidebarLeft } from "./SidebarLeft";
import { useAppStore } from "../stores";
import {
  captureMarketplaceReturnFocus,
  clearMarketplaceReturnFocus,
  consumePendingReturnFocus,
} from "../lib/settings-navigation";
import { sendClientCommand } from "../protocol/ws-outbox";
import { returnFromMarketplace } from "./marketplace-return";

function clickCatalogBack() {
  const catalogNav = screen.getByRole("navigation", { name: "自定义导航" });
  const backBtn = within(catalogNav).getByRole("button", { name: "返回应用" });
  fireEvent.click(backBtn);
}

describe("SidebarLeft CatalogSidebar return behavior", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
    vi.mocked(sendClientCommand).mockClear();
    clearMarketplaceReturnFocus();
    consumePendingReturnFocus();
    useAppStore.setState({
      appMode: "cowork",
      isConnected: true,
      settingsOpen: false,
      settingsTab: "general",
      modelsOpen: false,
      projectsOpen: false,
      leftSidebarWidth: 280,
      leftSidebarExpandedWidth: 280,
      skillsMarketplaceOpen: false,
      skillsMarketplaceTab: "plugins",
      skillsMarketplaceSelectedPluginId: null,
      skillsMarketplaceSelectedCategoryId: null,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      conversationId: "conv-active",
      pendingConversationSwitchId: null,
      conversationDirectory: null,
      conversations: [
        {
          id: "conv-active",
          title: "Active chat",
          updatedAt: "2026-05-24T00:00:00.000Z",
        },
        {
          id: "conv-other",
          title: "Other chat",
          updatedAt: "2026-05-24T00:01:00.000Z",
        },
      ],
      conversationMessages: {},
      recentWorkspaces: [],
      draft: "Keep catalog draft",
    });
  });

  afterEach(() => {
    cleanup();
    clearMarketplaceReturnFocus();
    consumePendingReturnFocus();
  });

  it("returns to computerUse Settings tab with its fallback focus selector when opened from Settings", () => {
    const onNavigate = vi.fn();
    useAppStore.setState({
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "plugins",
      skillsMarketplaceReturnTarget: "settings",
      skillsMarketplaceReturnSettingsTab: "computerUse",
      skillsMarketplaceSelectedPluginId: "plugin-a",
    });

    render(<SidebarLeft onNavigate={onNavigate} />);
    clickCatalogBack();

    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      skillsMarketplaceSelectedPluginId: null,
      settingsOpen: true,
      settingsTab: "computerUse",
      draft: "Keep catalog draft",
    });
    expect(consumePendingReturnFocus()).toEqual({
      tab: "computerUse",
      element: null,
      selector: '[data-settings-tab="computerUse"] .settings-computer-use-plugin-details:not(:disabled)',
      fallbackSelector:
        '[data-settings-tab="computerUse"] button:not(:disabled), [data-settings-tab="computerUse"] input:not(:disabled), [data-settings-tab="computerUse"] select:not(:disabled)',
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("returns to skills Settings tab and preserves captured returnFocus when opened from Settings", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    captureMarketplaceReturnFocus({
      tab: "skills",
      element: trigger,
      selector: '[data-settings-tab="skills"] .open-marketplace',
      fallbackSelector: '[data-settings-tab="skills"] button:not(:disabled)',
    });
    useAppStore.setState({
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "skills",
      skillsMarketplaceReturnTarget: "settings",
      skillsMarketplaceReturnSettingsTab: "skills",
    });

    render(<SidebarLeft />);
    clickCatalogBack();

    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      settingsOpen: true,
      settingsTab: "skills",
    });
    expect(consumePendingReturnFocus()).toEqual({
      tab: "skills",
      element: trigger,
      selector: '[data-settings-tab="skills"] .open-marketplace',
      fallbackSelector: '[data-settings-tab="skills"] button:not(:disabled)',
    });
    trigger.remove();
  });

  it("falls back to skillsMarketplaceTab when returnSettingsTab is null", () => {
    useAppStore.setState({
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "skills",
      skillsMarketplaceReturnTarget: "settings",
      skillsMarketplaceReturnSettingsTab: null,
    });

    render(<SidebarLeft />);
    clickCatalogBack();

    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      settingsOpen: true,
      settingsTab: "skills",
    });
    expect(consumePendingReturnFocus()).toEqual({
      tab: "skills",
      element: null,
      selector: undefined,
      fallbackSelector:
        '[data-settings-tab="skills"] button:not(:disabled), [data-settings-tab="skills"] input:not(:disabled), [data-settings-tab="skills"] select:not(:disabled)',
    });
  });

  it("returns to the app without opening Settings when opened from the main sidebar", () => {
    const onNavigate = vi.fn();
    useAppStore.setState({
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "plugins",
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
    });

    render(<SidebarLeft onNavigate={onNavigate} />);
    clickCatalogBack();

    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      settingsOpen: false,
      draft: "Keep catalog draft",
    });
    expect(consumePendingReturnFocus()).toBeNull();
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when marketplace is already closed", () => {
    expect(returnFromMarketplace()).toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      settingsOpen: false,
    });
  });

  it("clears return-to-settings and enters the chat when a conversation row is clicked", () => {
    const onNavigate = vi.fn();
    useAppStore.setState({
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "plugins",
      skillsMarketplaceReturnTarget: "settings",
      skillsMarketplaceReturnSettingsTab: "computerUse",
      settingsOpen: false,
    });

    const { container } = render(<SidebarLeft onNavigate={onNavigate} />);
    const otherRow = Array.from(container.querySelectorAll<HTMLElement>('[data-session-row="true"]'))
      .find((el) => el.textContent?.includes("Other chat"));
    const otherButton = otherRow?.querySelector<HTMLButtonElement>("button");
    expect(otherButton).toBeTruthy();
    fireEvent.click(otherButton!);

    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      settingsOpen: false,
    });
    expect(sendClientCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "conversation.switch", conversation_id: "conv-other" }),
    );
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});
