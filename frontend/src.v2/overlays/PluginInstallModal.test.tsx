/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import * as clipboardModule from "../lib/clipboard";
import * as settingsNavModule from "../lib/settings-navigation";
import * as toastModule from "./ToastContainer";
import type { PluginEntry, PluginMarketplace } from "./PluginsTab";
import PluginInstallModal, { type InstallModalCatalogPlugin } from "./PluginInstallModal";

const apiFixture = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock("../protocol/api", async (load) => ({
  ...(await load<typeof import("../protocol/api")>()),
  apiBase: () => "http://plugins.test",
  authHeaders: () => ({}),
  fetchWithTimeout: apiFixture.fetch,
}));

const source: PluginMarketplace = {
  name: "openai-bundled",
  path: "/marketplaces/openai",
  interface: { displayName: "OpenAI Official" },
};

const catalogPlugin: InstallModalCatalogPlugin = {
  id: "acme-suite",
  name: "acme-suite",
  version: "1.4.0",
  description: "Short plugin desc",
  interface: {
    displayName: "Acme Suite",
    shortDescription: "Short interface desc",
    longDescription: "Connect Acme tools and workflows.",
    developerName: "Acme Inc.",
    capabilities: ["Read issues", "Create tasks"],
  },
  skill_summaries: [
    { name: "triage", displayName: "Issue Triage" },
    { name: "digest", displayName: "Weekly Digest" },
  ],
  mcp_server_names: ["acme-api"],
  skill_count: 2,
  mcp_server_count: 1,
  app_count: 1,
  hook_count: 1,
};

const installedPlugin: PluginEntry = {
  id: "acme-suite",
  name: "acme-suite",
  displayName: "Acme Suite",
  enabled: true,
  path: "/plugins/acme-suite",
  mcp_server_names: ["acme-api"],
  skill_count: 2,
  mcp_server_count: 1,
  app_count: 1,
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const originalMcpServers = useAppStore.getState().mcpServers;

beforeEach(() => {
  apiFixture.fetch.mockReset();
  useAppStore.setState({ mcpServers: [] });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ mcpServers: originalMcpServers });
  vi.restoreAllMocks();
});

describe("PluginInstallModal", () => {
  it("renders install preview details, enforces computer-use opt-in, and applies dialog footer class", async () => {
    const onConfirmInstall = vi.fn().mockResolvedValue(null);
    const onOpenConnectors = vi.fn();
    const onClose = vi.fn();
    const computerUsePlugin: InstallModalCatalogPlugin = {
      ...catalogPlugin,
      id: "computer-use-helper",
      name: "computer-use-helper",
      interface: {
        ...catalogPlugin.interface,
        displayName: "Computer Use Helper",
        capabilities: ["computer-use", "Screen capture"],
      },
    };

    render(
      <PluginInstallModal
        mode="install"
        plugin={computerUsePlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={onOpenConnectors}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByTestId("plugin-install-modal");
    expect(dialog.classList.contains("plugin-marketplace-dialog")).toBe(true);
    expect(dialog.classList.contains("plugin-install-dialog")).toBe(true);
    expect(dialog.classList.contains("plugin-install-dialog-preview")).toBe(true);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    expect(within(dialog).getByText("Connect Acme tools and workflows.")).toBeTruthy();
    expect(within(dialog).getByText(/Acme Inc\..*v1\.4\.0.*OpenAI Official/)).toBeTruthy();
    expect(within(dialog).getByText("Screen capture")).toBeTruthy();
    const included = screen.getByTestId("plugin-install-included-items");
    expect(included.tagName).toBe("DETAILS");
    expect((included as HTMLDetailsElement).open).toBe(true);
    expect(included.textContent).toContain("Issue Triage");
    expect(included.textContent).toContain("acme-api");

    const confirm = screen.getByTestId("plugin-install-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.classList.contains("plugin-primary-button")).toBe(true);
    // Consent mode renders the stacked Cancel action (upstream t85j._ when nE is true)
    expect(screen.getByTestId("plugin-install-cancel")).toBeTruthy();

    const optIn = within(screen.getByTestId("plugin-install-computer-use-optin")).getByRole("checkbox");
    fireEvent.click(optIn);
    expect(confirm.disabled).toBe(false);

    fireEvent.click(confirm);
    await waitFor(() => expect(onConfirmInstall).toHaveBeenCalledExactlyOnceWith({ computerUseEnabled: true }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("closes immediately when install succeeds without MCP or app connectors", async () => {
    const simplePlugin: InstallModalCatalogPlugin = {
      id: "notes",
      name: "notes",
      interface: { displayName: "Notes" },
    };
    const onConfirmInstall = vi.fn().mockResolvedValue({
      id: "notes",
      name: "notes",
      enabled: true,
      path: "/plugins/notes",
      mcp_server_count: 0,
      app_count: 0,
    } satisfies PluginEntry);
    const onClose = vi.fn();

    render(
      <PluginInstallModal
        mode="install"
        plugin={simplePlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={vi.fn()}
        onClose={onClose}
      />,
    );

    expect(screen.getByTestId("plugin-install-included-items").textContent).toBeTruthy();
    // Non-consent preview omits the stacked Cancel action (upstream Ql9w / t85j._)
    expect(screen.queryByTestId("plugin-install-cancel")).toBeNull();
    fireEvent.click(screen.getByTestId("plugin-install-confirm"));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("plugin-install-connect-apps")).toBeNull();
    expect(apiFixture.fetch).not.toHaveBeenCalled();
  });

  it("transitions to connect-apps step after install, shows MCP and app statuses, and handles errors", async () => {
    let failApps = true;
    apiFixture.fetch.mockImplementation(async () => {
      if (failApps) return jsonResponse({ detail: "Apps endpoint down" }, 503);
      return jsonResponse({
        apps: [
          {
            id: "app-acme",
            name: "Acme App",
            enabled: true,
            callable: true,
            plugin_ids: ["acme-suite"],
          },
          {
            id: "app-other",
            name: "Other App",
            enabled: true,
            callable: false,
            plugin_ids: ["other-plugin"],
          },
        ],
        installed_ids: ["app-acme"],
        disabled_ids: [],
        route_available: true,
      });
    });
    useAppStore.setState({
      mcpServers: [
        {
          name: "plugin:acme-suite:acme-api",
          pluginId: "acme-suite",
          pluginServerName: "acme-api",
          status: "connected",
          phase: "connected",
        } as never,
      ],
    });

    const onConfirmInstall = vi.fn().mockResolvedValue(installedPlugin);
    const onOpenConnectors = vi.fn();
    const onClose = vi.fn();

    render(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={onOpenConnectors}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByTestId("plugin-install-confirm"));
    const connectDialog = await screen.findByTestId("plugin-install-connect-apps");
    expect(connectDialog.classList.contains("plugin-install-dialog")).toBe(true);
    expect(connectDialog.classList.contains("plugin-install-dialog-connect")).toBe(true);
    expect(connectDialog.classList.contains("plugin-install-dialog-preview")).toBe(false);
    await waitFor(() => expect(within(connectDialog).getByRole("alert").textContent).toContain("Apps endpoint down"));
    expect(within(connectDialog).getByText("acme-api")).toBeTruthy();

    failApps = false;
    cleanup();

    render(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={onOpenConnectors}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByTestId("plugin-install-confirm"));
    const okDialog = await screen.findByTestId("plugin-install-connect-apps");
    await waitFor(() => expect(within(okDialog).getByText("Acme App")).toBeTruthy());
    expect(within(okDialog).queryByText("Other App")).toBeNull();

    fireEvent.click(within(okDialog).getByRole("button", { name: /前往连接器设置|Open Connectors/ }));
    expect(onClose).toHaveBeenCalled();
    expect(onOpenConnectors).toHaveBeenCalledOnce();
  });

  it("renders tools diagnostic mode with disabled plugin/app recovery keys, MCP auth status, retry, and navigation", async () => {
    const copySpy = vi.spyOn(clipboardModule, "copyText").mockResolvedValue(true);
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    const openSettingsSpy = vi.spyOn(settingsNavModule, "openSettings").mockImplementation(() => {});

    let shouldFail = true;
    apiFixture.fetch.mockImplementation(async () => {
      if (shouldFail) return jsonResponse({ detail: "Temporary failure" }, 500);
      return jsonResponse({
        apps: [
          { id: "disabled-app", name: "Disabled App", enabled: false, callable: false, plugin_ids: ["acme-suite"] },
          { id: "ready-app", name: "Ready App", enabled: true, callable: true, plugin_ids: ["acme-suite"] },
        ],
        installed_ids: ["disabled-app", "ready-app"],
        disabled_ids: ["disabled-app"],
        route_available: true,
      });
    });

    useAppStore.setState({
      mcpServers: [
        {
          name: "plugin:acme-suite:acme-api",
          pluginId: "acme-suite",
          pluginServerName: "acme-api",
          enabled: true,
          phase: "auth_required",
        } as never,
      ],
    });

    const onOpenConnectors = vi.fn();
    const onClose = vi.fn();

    render(
      <PluginInstallModal
        mode="tools"
        plugin={{ ...installedPlugin, enabled: false }}
        workspaceRoot="/workspace/demo"
        onOpenConnectors={onOpenConnectors}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByTestId("plugin-app-tools-dialog");
    expect(dialog.classList.contains("plugin-install-dialog")).toBe(true);
    expect(dialog.classList.contains("plugin-install-dialog-tools")).toBe(true);
    expect(screen.getByTestId("plugin-tools-disabled-config-hint").textContent).toContain('plugins."acme-suite"');

    const disabledHintCopy = within(screen.getByTestId("plugin-tools-disabled-config-hint")).getByRole("button");
    fireEvent.click(disabledHintCopy);
    expect(copySpy).toHaveBeenCalledWith('plugins."acme-suite".enabled = true', "config.toml");
    expect(toastSpy).toHaveBeenCalled();

    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Temporary failure");

    shouldFail = false;
    fireEvent.click(within(alert).getByRole("button"));
    const disabledRow = await screen.findByTestId("plugin-app-tool-row-disabled-app");
    expect(screen.getByTestId("plugin-app-recovery-key-disabled-app").textContent).toBe("apps.disabled-app.enabled = true");
    fireEvent.click(within(disabledRow).getByRole("button"));
    expect(copySpy).toHaveBeenCalledWith("apps.disabled-app.enabled = true", "config.toml");
    expect(screen.getByTestId("plugin-app-tool-row-ready-app")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /打开 Agent 配置|Open config\.toml/ }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(openSettingsSpy).toHaveBeenCalledExactlyOnceWith("config");

    fireEvent.click(within(dialog).getByRole("button", { name: /MCP 与连接器设置|MCP & Connectors/ }));
    expect(onOpenConnectors).toHaveBeenCalledOnce();
  });

  it("handles Escape dismissal, busy lock guard, backdrop clicks, and Tab focus trapping", async () => {
    const onClose = vi.fn();
    let resolveInstall!: (value: PluginEntry | null) => void;
    const onConfirmInstall = vi.fn(() => new Promise<PluginEntry | null>((r) => { resolveInstall = r; }));

    const view = render(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={vi.fn()}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByTestId("plugin-install-modal");
    const buttons = within(dialog).getAllByRole("button");
    const firstBtn = buttons[0];
    const lastBtn = buttons[buttons.length - 1];

    lastBtn.focus();
    expect(document.activeElement).toBe(lastBtn);
    const tabForward = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    dialog.dispatchEvent(tabForward);
    expect(document.activeElement).toBe(firstBtn);

    const tabBack = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    dialog.dispatchEvent(tabBack);
    expect(document.activeElement).toBe(lastBtn);

    // Escape closes when idle
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // While installing/busy, Escape and backdrop click must not close
    view.rerender(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={true}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={vi.fn()}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Resolve internal submission cleanly without leaving pending promise
    view.rerender(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={vi.fn()}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByTestId("plugin-install-confirm"));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveInstall(null);
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps PluginInstallModal preview (352px/44px beaconAction) and connect (480px/36px dialog) geometry scoped away from AddMarketplaceDialog", () => {
    const css = readFileSync(resolve(__dirname, "./PluginsTab.css"), "utf8");
    const baseFooterBtn = css.match(/\.plugin-marketplace-dialog footer button\s*\{[^}]*\}/)?.[0] ?? "";
    const previewShell = css.match(/\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-preview\s*\{[^}]*\}/)?.[0] ?? "";
    const previewClose = css.match(/\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-preview\s*>\s*\.plugin-marketplace-close\s*\{[^}]*\}/)?.[0] ?? "";
    const previewActions = css.match(/\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-preview footer\.plugin-install-preview-actions\s*\{[^}]*\}/)?.[0] ?? "";
    const previewFooterBtn = css.match(/\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-preview footer\.plugin-install-preview-actions button\s*\{[^}]*\}/)?.[0] ?? "";
    const connectShell = css.match(/\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-connect\s*\{[^}]*\}/)?.[0] ?? "";
    const connectFooter = css.match(/\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-connect footer\.plugin-install-connect-footer\s*\{[^}]*\}/)?.[0] ?? "";
    const dialogFooterBtn = css.match(/\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-connect footer button,\s*\.plugin-marketplace-dialog\.plugin-install-dialog\.plugin-install-dialog-tools footer button\s*\{[^}]*\}/)?.[0] ?? "";

    // AddMarketplaceDialog stays at upstream CcBj size="medium" (32px, px-4, text-base)
    expect(baseFooterBtn).toContain("min-height: 32px;");
    expect(baseFooterBtn).toContain("padding: 6px 16px;");
    expect(baseFooterBtn).toContain("font-size: var(--text-base);");

    // preview step aligns with upstream Ql9w confirmation sheet (352px, size-9 close, stacked 44px beaconAction)
    expect(previewShell).toContain("max-width: min(352px, calc(100vw - 32px));");
    expect(previewShell).toContain("max-height: min(720px, calc(100vh - 32px));");
    expect(previewClose).toContain("width: 36px;");
    expect(previewClose).toContain("height: 36px;");
    expect(previewActions).toContain("flex-direction: column;");
    expect(previewActions).toContain("gap: 12px;");
    expect(previewFooterBtn).toContain("width: 100%;");
    expect(previewFooterBtn).toContain("min-height: 44px;");
    expect(previewFooterBtn).toContain("font-size: var(--text-sm);");
    expect(previewFooterBtn).toContain("font-weight: var(--fw-medium);");

    // connect step aligns with upstream needsApps shell (480px, surface-elevated-secondary p-6 footer, 36px size="dialog")
    expect(connectShell).toContain("width: min(480px, calc(100vw - 32px));");
    expect(connectFooter).toContain("padding: 24px;");
    expect(connectFooter).toContain("background: var(--codex-surface-elevated-secondary);");
    expect(dialogFooterBtn).toContain("height: auto;");
    expect(dialogFooterBtn).toContain("min-height: 36px;");
    expect(dialogFooterBtn).toContain("padding: 6px 12px;");
    expect(dialogFooterBtn).toContain("font-size: var(--text-sm);");
    expect(dialogFooterBtn).toContain("font-weight: var(--fw-medium);");

    const marketplaceSrc = readFileSync(resolve(__dirname, "./PluginMarketplaceDialog.tsx"), "utf8");
    expect(marketplaceSrc).not.toContain("plugin-install-dialog");
  });

  it("aborts connect-step loadAppsSnapshot on unmount and ignores stale resolved/rejected responses", async () => {
    const errorSpy = vi.spyOn(console, "error");
    let capturedSignal: AbortSignal | undefined;
    let resolveApps!: (value: Response) => void;
    apiFixture.fetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((res) => { resolveApps = res; });
    });

    const onConfirmInstall = vi.fn().mockResolvedValue(installedPlugin);
    const onClose = vi.fn();

    const view = render(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByTestId("plugin-install-confirm"));
    await screen.findByTestId("plugin-install-connect-apps");
    expect(apiFixture.fetch).toHaveBeenCalledOnce();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    view.unmount();
    expect(capturedSignal!.aborted).toBe(true);

    // Even if a non-cooperative transport resolves after unmount, no state updates or warnings fire
    await act(async () => {
      resolveApps(jsonResponse({
        apps: [{ id: "stale-app", name: "Stale App", enabled: true, callable: true, plugin_ids: ["acme-suite"] }],
        installed_ids: ["stale-app"],
        disabled_ids: [],
        route_available: true,
      }));
    });
    expect(errorSpy).not.toHaveBeenCalled();

    // Also verify late rejection after unmount produces no state update warning
    let rejectApps!: (reason: unknown) => void;
    let secondSignal: AbortSignal | undefined;
    apiFixture.fetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
      secondSignal = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => { rejectApps = rej; });
    });

    const view2 = render(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByTestId("plugin-install-confirm"));
    await screen.findByTestId("plugin-install-connect-apps");
    expect(secondSignal?.aborted).toBe(false);

    view2.unmount();
    expect(secondSignal?.aborted).toBe(true);

    await act(async () => {
      rejectApps(new Error("late failure after unmount"));
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("ignores onConfirmInstall resolution after unmount and supersedes overlapping tools retry requests", async () => {
    const errorSpy = vi.spyOn(console, "error");
    let resolveInstall!: (value: PluginEntry | null) => void;
    const onConfirmInstall = vi.fn(() => new Promise<PluginEntry | null>((res) => { resolveInstall = res; }));
    const onClose = vi.fn();

    const installView = render(
      <PluginInstallModal
        mode="install"
        plugin={catalogPlugin}
        source={source}
        workspaceRoot="/workspace/demo"
        installing={false}
        onConfirmInstall={onConfirmInstall}
        onOpenConnectors={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByTestId("plugin-install-confirm"));
    installView.unmount();
    await act(async () => {
      resolveInstall(installedPlugin);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(apiFixture.fetch).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    // Tools mode retry re-entry: first retry superseded by workspaceRoot change
    const signals: (AbortSignal | undefined)[] = [];
    const resolvers: ((res: Response) => void)[] = [];
    apiFixture.fetch
      .mockImplementationOnce(async () => jsonResponse({ detail: "Initial failure" }, 500))
      .mockImplementation((_url: string, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>((res) => { resolvers.push(res); });
      });

    const toolsView = render(
      <PluginInstallModal
        mode="tools"
        plugin={installedPlugin}
        workspaceRoot="/workspace/one"
        onOpenConnectors={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const alert = await screen.findByRole("alert");
    fireEvent.click(within(alert).getByRole("button"));
    expect(signals.length).toBe(1);
    expect(signals[0]?.aborted).toBe(false);

    // Re-entering via workspaceRoot change must abort the pending retry request
    toolsView.rerender(
      <PluginInstallModal
        mode="tools"
        plugin={installedPlugin}
        workspaceRoot="/workspace/two"
        onOpenConnectors={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(signals.length).toBe(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Resolve newer request first, then stale request out of order
    await act(async () => {
      resolvers[1](jsonResponse({
        apps: [{ id: "fresh-app", name: "Fresh App", enabled: true, callable: true, plugin_ids: ["acme-suite"] }],
        installed_ids: ["fresh-app"],
        disabled_ids: [],
        route_available: true,
      }));
    });
    expect(await screen.findByTestId("plugin-app-tool-row-fresh-app")).toBeTruthy();

    await act(async () => {
      resolvers[0](jsonResponse({
        apps: [{ id: "stale-retry-app", name: "Stale Retry App", enabled: true, callable: true, plugin_ids: ["acme-suite"] }],
        installed_ids: ["stale-retry-app"],
        disabled_ids: [],
        route_available: true,
      }));
    });
    expect(screen.queryByTestId("plugin-app-tool-row-stale-retry-app")).toBeNull();
    expect(screen.getByTestId("plugin-app-tool-row-fresh-app")).toBeTruthy();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("uses upstream CcBj secondary 10% oklab hover for settings-action-button while preserving ghost-hover tokens", () => {
    const sharedCss = readFileSync(resolve(__dirname, "../styles/shared-controls.css"), "utf8");
    const officialCss = readFileSync(resolve(__dirname, "./OfficialAgentsSettings.css"), "utf8");
    const connectorsCss = readFileSync(resolve(__dirname, "./ConnectorsTab.css"), "utf8");
    const skillDetailsCss = readFileSync(resolve(__dirname, "./SkillDetailsDialog.css"), "utf8");
    const tokensCss = readFileSync(resolve(__dirname, "../styles/tokens.css"), "utf8");

    expect(sharedCss).toMatch(/\.settings-action-button:not\(\[data-primary="true"\]\):not\(\[data-danger="true"\]\):hover:not\(:disabled\)\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--text-primary\)\s*10%,\s*transparent\);/s);
    expect(officialCss).toContain(".official-agents-settings .settings-action-button:hover:not(:disabled) { background: color-mix(in oklab, var(--text-primary) 10%, transparent); }");
    expect(connectorsCss).toContain(".settings-mcp-apps .settings-action-button { border-color: transparent; background: color-mix(in oklab, var(--text-primary) 5%, transparent);");
    expect(connectorsCss).toContain(".settings-mcp-apps .settings-action-button:hover:not(:disabled) { background: color-mix(in oklab, var(--text-primary) 10%, transparent); }");
    expect(skillDetailsCss).toContain(".skill-details-dialog > footer > .settings-action-button:hover:not(:disabled) { background: color-mix(in oklab, var(--text-primary) 10%, transparent); }");
    expect(tokensCss).toMatch(/:root\s*\{[^}]*--codex-background-secondary-ghost-hover:\s*var\(--codex-background-secondary-soft-alpha\);/s);
    expect(tokensCss).toMatch(/\[data-theme="light"\]\s*\{[^}]*--codex-background-secondary-ghost-hover:\s*var\(--codex-background-secondary-soft-alpha\);/s);
  });

  it("passes through preview icon assets across themes and scopes connect outline button bordered-feedback to :active in Electron", () => {
    const prevTheme = useAppStore.getState().resolvedTheme;
    useAppStore.setState({ resolvedTheme: "dark" });
    try {
      const { rerender } = render(
        <PluginInstallModal
          mode="install"
          plugin={{
            ...catalogPlugin,
            iconAsset: "assets/acme-light.png",
            iconDarkAsset: "assets/acme-dark.png",
          }}
          source={source}
          workspaceRoot="/workspace/demo"
          installing={false}
          onConfirmInstall={vi.fn().mockResolvedValue(null)}
          onOpenConnectors={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      const darkImg = screen.getByTestId("plugin-install-modal").querySelector(".plugin-install-preview-icon img.plugin-catalog-asset") as HTMLImageElement | null;
      expect(darkImg?.getAttribute("src")).toContain("assets/acme-dark.png");

      act(() => { useAppStore.setState({ resolvedTheme: "light" }); });
      rerender(
        <PluginInstallModal
          mode="install"
          plugin={{
            ...catalogPlugin,
            iconAsset: "assets/acme-light.png",
            iconDarkAsset: "assets/acme-dark.png",
          }}
          source={source}
          workspaceRoot="/workspace/demo"
          installing={false}
          onConfirmInstall={vi.fn().mockResolvedValue(null)}
          onOpenConnectors={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      const lightImg = screen.getByTestId("plugin-install-modal").querySelector(".plugin-install-preview-icon img.plugin-catalog-asset") as HTMLImageElement | null;
      expect(lightImg?.getAttribute("src")).toContain("assets/acme-light.png");

      rerender(
        <PluginInstallModal
          mode="install"
          plugin={{
            ...catalogPlugin,
            iconUrl: "https://example.test/acme.png",
          }}
          source={source}
          workspaceRoot="/workspace/demo"
          installing={false}
          onConfirmInstall={vi.fn().mockResolvedValue(null)}
          onOpenConnectors={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(screen.getByTestId("plugin-install-modal").querySelector(".plugin-install-preview-icon .brand-icon")).not.toBeNull();
    } finally {
      useAppStore.setState({ resolvedTheme: prevTheme });
    }

    const css = readFileSync(resolve(__dirname, "./PluginsTab.css"), "utf8");
    expect(css).toContain(':root[data-minicode-window-type="electron"] .plugin-marketplace-dialog.plugin-install-dialog.plugin-install-dialog-connect footer .settings-action-button:hover:not(:active):not(:disabled)');
    expect(css).toContain(':root:not([data-minicode-window-type="electron"]) .plugin-marketplace-dialog.plugin-install-dialog.plugin-install-dialog-connect footer .settings-action-button:hover:not(:disabled)');
    expect(css).toContain('.plugin-marketplace-dialog.plugin-install-dialog.plugin-install-dialog-connect footer .settings-action-button:active:not(:disabled)');
  });
});
