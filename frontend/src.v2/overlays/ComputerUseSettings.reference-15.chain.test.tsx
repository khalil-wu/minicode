/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComputerUseSettings } from "../hooks/useComputerUseSettings";
import { useAppStore } from "../stores";
import { ComputerUseSettings } from "./ComputerUseSettings";
import type { ComputerUseSettingsSnapshot } from "../protocol/computer-use-settings";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), command: vi.fn() }));
vi.mock("../protocol/api", () => ({
  apiBase: () => "http://original-receiver.test", authHeaders: (headers?: HeadersInit) => headers,
  fetchWithTimeout: mocks.fetch, errorMessageFromResponseText: (text: string) => text,
  LONG_HTTP_TIMEOUT_MS: 300_000, pluginAssetResourceUrlWithToken: () => "",
}));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "reference-15-session" }) }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: mocks.command }));

const owner = { session_id: "reference-15-session", conversation_id: "reference-15-thread", workspace_root: "/original-workspace" };
const catalog = (): ComputerUseSettingsSnapshot => ({
  owner, provider_id: null, selection_id: "original-catalog-revision", navigation_visible: true,
  available: false, status: "not_configured", reason: null,
  capabilities: { persistent_approvals: false, revoke_app_approval: false, persist_modes: [], sound_mode: false, locked_use: false },
  approved_apps: null,
  controls: [{ kind: "plugin", id: "any-app", plugin_id: "computer-use@minicode-bundled", plugin_name: "computer-use",
    marketplace: "minicode-bundled", display_name: "Computer Use", installed: false, enabled: false,
    can_install: true, can_toggle: false, icon_url: null, plugin_path: null, icon_variant: null, icon_variants: [], load_errors: [] }],
});
const response = (data: ComputerUseSettingsSnapshot) => new Response(JSON.stringify(data), { status: 200 });
function Harness() { return <ComputerUseSettings model={useComputerUseSettings(true)} />; }

beforeEach(() => {
  vi.clearAllMocks(); mocks.fetch.mockReset();
  useAppStore.setState({ conversationId: owner.conversation_id, workingDirectory: owner.workspace_root, isConnected: true,
    runtimeCapabilities: { mcp_registry_version: 15 }, resolvedTheme: "light", draft: "Preserve this draft",
    attachments: [{ id: "original-file", name: "notes.txt", type: "text/plain", size: 0, status: "ready" }] });
});
afterEach(cleanup);

it("installs the real catalog control before runtime admission and consumes the resulting provider", async () => {
  const ready = catalog();
  ready.provider_id = "minicode-win32"; ready.selection_id = "actual-installed-selection";
  ready.available = true; ready.status = "ready";
  ready.controls[0] = { ...ready.controls[0], installed: true, enabled: true, can_install: false, can_toggle: true };
  ready.capabilities = { ...ready.capabilities, persistent_approvals: true, revoke_app_approval: true, persist_modes: ["session", "always"] };
  ready.approved_apps = [];
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => response(init?.method === "POST" ? ready : catalog()));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "启用 Computer Use" }));
  const toggle = await screen.findByRole("switch", { name: "切换 Computer Use" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(await screen.findByText("暂无")).toBeTruthy();
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  const [url, init] = mocks.fetch.mock.calls[1];
  expect(url.pathname).toBe("/api/settings/computer-use/controls/plugin");
  expect(JSON.parse(init.body)).toEqual({ ...owner, provider_id: null, selection_id: "original-catalog-revision", control_id: "any-app", action: "install" });
  expect(mocks.command).toHaveBeenCalledWith({ type: "mcp.list" }, { silent: true });
  expect(useAppStore.getState()).toMatchObject({ draft: "Preserve this draft", attachments: [{ id: "original-file" }] });
});

it("keeps the Control card's actual unavailable state without inventing permanent app approvals", async () => {
  mocks.fetch.mockResolvedValue(response({ ...catalog(), controls: [], navigation_visible: false }));
  render(<Harness />);
  expect(await screen.findByRole("region", { name: "控制" })).toBeTruthy();
  expect(screen.getByText("电脑操控插件不可用")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "始终允许的应用" })).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
});
