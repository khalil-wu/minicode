/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { CodeNavigationTab } from "./CodeNavigationTab";
import { useAppStore } from "../stores";

const mocks = vi.hoisted(() => ({
  fetchCodeNavigationSettings: vi.fn(),
  updateCodeNavigationSettings: vi.fn(),
  stopCodeNavigationServer: vi.fn(),
}));

vi.mock("../hooks/useSettingsHost", () => ({
  useSettingsHost: () => ({ hostId: "local" }),
}));

vi.mock("../protocol/settings-host", () => ({
  currentSettingsHost: () => ({ id: "local", displayName: "Local", kind: "local" }),
}));

vi.mock("../protocol/code-navigation-settings", () => ({
  CODE_NAVIGATION_STATUS_REFRESH_EVENT: "minicode:code-navigation-status-refresh",
  fetchCodeNavigationSettings: mocks.fetchCodeNavigationSettings,
  updateCodeNavigationSettings: mocks.updateCodeNavigationSettings,
  stopCodeNavigationServer: mocks.stopCodeNavigationServer,
}));

const baseSnapshot = {
  host_id: "local",
  enabled: true,
  projects: [],
  languages: [
    { id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: true },
  ],
  servers: [
    {
      id: "pyright",
      name: "Pyright",
      languages: ["Python"],
      version: "1.1.414",
      installed: true,
      status: "running",
      running_count: 1,
      path: "/lsp/pyright",
      can_remove: false,
    },
  ],
};

describe("CodeNavigationTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({ workingDirectory: "/workspace/alpha" });
    mocks.fetchCodeNavigationSettings.mockResolvedValue(baseSnapshot);
  });

  afterEach(() => {
    cleanup();
  });

  it("FE-CODE-NAV-SAVE-ERROR-DOUBLE-PREFIX: formats save and stop errors once in both zh-CN and en-US without duplicate Chinese prefix", async () => {
    mocks.updateCodeNavigationSettings.mockRejectedValueOnce(new Error("disk read-only"));
    mocks.stopCodeNavigationServer.mockRejectedValueOnce(new Error("无法停止语言服务器：process locked"));

    const view = render(<LanguageProvider locale="zh-CN"><CodeNavigationTab active /></LanguageProvider>);
    const toggle = await screen.findByRole("switch", { name: "启用代码导航" });
    fireEvent.click(toggle);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("无法保存代码导航设置：disk read-only"));

    fireEvent.click(screen.getByRole("button", { name: "停止 Pyright" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("无法停止语言服务器：process locked"));

    mocks.updateCodeNavigationSettings.mockRejectedValueOnce(new Error("无法保存代码导航设置：disk full"));
    mocks.stopCodeNavigationServer.mockRejectedValueOnce(new Error("process busy"));

    view.rerender(<LanguageProvider locale="en-US"><CodeNavigationTab active /></LanguageProvider>);
    fireEvent.click(screen.getByRole("switch", { name: "Enable code navigation" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't save code navigation setting: disk full"));
    expect(screen.getByRole("alert").textContent).not.toContain("无法保存代码导航设置");

    fireEvent.click(screen.getByRole("button", { name: "Stop Pyright" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't stop language server: process busy"));
  });
});
