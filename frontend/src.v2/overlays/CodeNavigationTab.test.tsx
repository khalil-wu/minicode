/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

  it("FE-CODE-NAV-INSTALLED-LIST-INCLUDES-ABSENT: shows empty state without footnote when no servers are installed and renders only actually installed rows", async () => {
    mocks.fetchCodeNavigationSettings.mockResolvedValueOnce({
      ...baseSnapshot,
      servers: [],
    });

    const view = render(<LanguageProvider locale="en-US"><CodeNavigationTab active /></LanguageProvider>);
    const installedHeadingEn = await screen.findByRole("heading", { name: "Installed servers" });
    const installedSectionEn = installedHeadingEn.closest("section")!;
    expect(within(installedSectionEn).getByText("No language servers installed")).toBeTruthy();
    expect(within(installedSectionEn).queryByText(/Pyright|YAML Language Server|clangd/)).toBeNull();
    expect(within(installedSectionEn).queryByText("Bundled or system-linked language servers cannot be removed from settings.")).toBeNull();

    // Defensive filter: even if a snapshot includes installed:false rows, absent servers stay excluded.
    mocks.fetchCodeNavigationSettings.mockResolvedValueOnce({
      ...baseSnapshot,
      servers: [
        { id: "pyright", name: "Pyright", languages: ["Python"], version: "1.1.414", installed: true, status: "installed", running_count: 0, path: "/lsp/pyright", can_remove: false },
        { id: "clangd", name: "clangd", languages: ["C", "C++"], version: "", installed: false, status: "not_installed", running_count: 0, path: null, can_remove: false },
      ],
    });
    view.rerender(<LanguageProvider locale="zh-CN"><CodeNavigationTab active={false} /></LanguageProvider>);
    view.rerender(<LanguageProvider locale="zh-CN"><CodeNavigationTab active /></LanguageProvider>);

    const installedHeadingZh = await screen.findByRole("heading", { name: "已安装的服务器" });
    const installedSectionZh = installedHeadingZh.closest("section")!;
    expect(await within(installedSectionZh).findByText("Pyright@1.1.414")).toBeTruthy();
    expect(within(installedSectionZh).queryByText(/clangd/)).toBeNull();
    expect(within(installedSectionZh).queryByText("未安装任何语言服务器")).toBeNull();
    expect(within(installedSectionZh).getByText("内置或系统链接的语言服务器无法从设置中删除。")).toBeTruthy();

    // Refresh after server removal restores empty state and hides footnote.
    mocks.fetchCodeNavigationSettings.mockResolvedValueOnce({
      ...baseSnapshot,
      servers: [],
    });
    view.rerender(<LanguageProvider locale="zh-CN"><CodeNavigationTab active={false} /></LanguageProvider>);
    view.rerender(<LanguageProvider locale="zh-CN"><CodeNavigationTab active /></LanguageProvider>);
    expect(await within(installedSectionZh).findByText("未安装任何语言服务器")).toBeTruthy();
    expect(within(installedSectionZh).queryByText(/Pyright/)).toBeNull();
    expect(within(installedSectionZh).queryByText("内置或系统链接的语言服务器无法从设置中删除。")).toBeNull();
  });

  it("W8FE1-10: persists global local review instructions, GitHub/GitLab host provider, and review link preferences", async () => {
    mocks.fetchCodeNavigationSettings.mockResolvedValueOnce({
      ...baseSnapshot,
      servers: [],
    });
    render(<LanguageProvider locale="en-US"><CodeNavigationTab active /></LanguageProvider>);

    const textarea = await screen.findByTestId("code-review-local-instructions") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Always verify mutex locking order." } });
    await waitFor(() => expect(useAppStore.getState().workbenchPreferences.codeReviewLocalInstructions).toBe("Always verify mutex locking order."));

    const providerSelect = screen.getByTestId("code-review-provider") as HTMLSelectElement;
    fireEvent.change(providerSelect, { target: { value: "gitlab" } });
    expect(useAppStore.getState().workbenchPreferences.codeReviewProvider).toBe("gitlab");
    expect(useAppStore.getState().workbenchPreferences.codeReviewInstance).toBe("gitlab.com");

    fireEvent.change(screen.getByTestId("code-review-instance"), { target: { value: "git.internal.corp" } });
    fireEvent.change(screen.getByTestId("code-review-open-links"), { target: { value: "code-review" } });
    fireEvent.change(screen.getByTestId("code-review-copy-links"), { target: { value: "provider" } });

    expect(useAppStore.getState().workbenchPreferences).toMatchObject({
      codeReviewInstance: "git.internal.corp",
      codeReviewOpenLinksIn: "code-review",
      codeReviewCopyLinksAs: "provider",
    });
  });
});
