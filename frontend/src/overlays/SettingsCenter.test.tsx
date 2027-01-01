/* @vitest-environment jsdom */

import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendClientCommand } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import type { LLMSettingsPayload } from "./settings-shared";
import { ProviderTab } from "./ProviderTab";
import { SettingsCenter as SettingsCenterComponent } from "./SettingsCenter";
import { ModelsAccountsPage } from "./ModelsAccountsPage";
vi.mock("./OfficialAgentsSettings", () => ({ OfficialAgentsSettings: () => <div>Official agent settings</div> }));
const SettingsCenter = (props: Parameters<typeof SettingsCenterComponent>[0]) => <><SettingsCenterComponent {...props} /><ModelsAccountsPage /></>;
import { SidebarLeft } from "../shell/SidebarLeft";
import { LEFT_SIDEBAR_DEFAULT_WIDTH, loadInitialLayout, visibleLeftSidebarWidth } from "../stores/shared-helpers";
import type { EmbeddedBrowserSettingsPatch, WindowAppearanceState } from "../desktop/runtime";
import { browserUseSettings, embeddedBrowserSettings } from "../../tests/support/browser-settings";
import { SkillsMarketplace } from "./SkillsMarketplace";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { closeAutomations, getAutomationsPageState } from "../lib/automations-navigation";
import { navigatePageHistory, usePageHistory, visitNavigationRoot } from "../lib/page-navigation";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { LanguageProvider } from "../i18n";
import { canonicalLocale, findLocaleCatalog } from "../i18n/locale";
import type { ComputerUseSettingsSnapshot } from "../protocol/computer-use-settings";
import { handleCommandCatalogEvent } from "../chat/command-catalog-events";
import type { DesktopPetState, AppshotState, AppshotsComposerApi } from "../desktop/runtime";
import { emptyComposerDraft } from "../stores/composer-drafts";

const settingsSidebarPointer = (target: Element | Window, type: string, clientX: number, pointerId = 1) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  fireEvent(target, event);
};

const realSetTimeout = globalThis.setTimeout;
async function flushSettingsAct() {
  await act(async () => {
    await vi.dynamicImportSettled();
    await new Promise<void>(resolve => realSetTimeout(resolve, 0));
    await new Promise<void>(resolve => realSetTimeout(resolve, 0));
  });
}

let removeThemeTokens: () => void;
beforeEach(() => { removeThemeTokens = installAppThemeTokens(); });
afterEach(() => removeThemeTokens());
const desktopPreferences = vi.hoisted(() => ({ value: null as Record<string, unknown> | null, pendingKeys: new Set<string>(), update: vi.fn() }));
const notificationSoundPreview = vi.hoisted(() => vi.fn(async () => true));
const notificationPermissionFixture = vi.hoisted(() => ({ status: null as "disabled" | null,
  query: vi.fn(async () => "disabled" as const) }));
const runtimeHostOverride = vi.hoisted(() => ({ value: undefined as undefined | { id: string; displayName: string; kind: "local" | "ssh" | "wsl" } }));
const settingsNativeOverride = vi.hoisted(() => ({
  api: null as null | { listHosts: () => Promise<Array<{ id: string; displayName: string; kind: "local" | "ssh" | "wsl" }>>; request: (hostId: string, action: string, payload?: unknown) => Promise<unknown> },
}));
const pluginsFeature = vi.hoisted(() => ({ enabled: true as boolean | undefined, appsEnabled: true }));
const companionNative = vi.hoisted(() => ({ api: null as null | Record<string, unknown> }));
const appshotsNative = vi.hoisted(() => ({ api: null as Pick<AppshotsComposerApi, "get" | "onStateChanged"> | null }));
const memoryFixture = vi.hoisted(() => ({ value: { feature_enabled: true, memories: { generate_memories: true, use_memories: true, disable_on_external_context: false }, path: "/config/settings.json", feature_locked: false, locked_fields: [] as string[] }, calls: [] as Array<{ url: string; body: Record<string, boolean> }> }));
const computerUseFixture = vi.hoisted(() => ({ sessionId: null as string | null, data: null as ComputerUseSettingsSnapshot | null }));
const websocketSubscribers = vi.hoisted(() => new Set<(data: unknown) => void>());
vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => computerUseFixture.sessionId ? { sessionId: computerUseFixture.sessionId } : null,
  subscribeWebSocketEvents: (handler: (data: unknown) => void) => {
    websocketSubscribers.add(handler);
    return () => { websocketSubscribers.delete(handler); };
  },
}));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: desktopPreferences.value,
  pendingKeys: desktopPreferences.pendingKeys, error: "", update: desktopPreferences.update }) }));
vi.mock("../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: { fileOpenTargets: [], terminalShellTargets: [] }, error: "" }) }));
vi.mock("../hooks/usePluginsFeature", () => ({ usePluginsFeature: () => ({ ...pluginsFeature, locked: false, error: "" }), setPluginsFeatureEnabled: vi.fn() }));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

const fetchLLMSettingsMock = vi.fn();
const desktopModeMock = vi.hoisted(() => vi.fn(() => false));
const openExternalMock = vi.fn(async () => true);
const embeddedBrowserSetSettingsMock = vi.fn(async (payload: EmbeddedBrowserSettingsPatch) => embeddedBrowserSettings({ ...payload, browserUse: browserUseSettings() }));
const awaitCommandResultMock = vi.fn(async (command: { type: string }) => ({ type: "command.result", command: command.type, level: "info", message: "", data: {} }));
const skillsSettingsRequest = vi.fn();
const licensesRequest = vi.fn(async () => "MIT license fixture");
const defaultAgentConfigSnapshot = {
  path: "C:/settings.json",
  approval_policy: "on-request",
  sandbox_mode: "read-only",
  network_access: false,
  web_search: "cached",
  model_verbosity: "medium",
  model_reasoning_summary: "auto",
  effective: { approval_policy: "on-request", sandbox_mode: "read-only", network_access: false, web_search: "cached", model_verbosity: "medium", model_reasoning_summary: "auto" },
  origins: {},
  warnings: [],
  requirements: { allow_appshots: true },
  default_scope_id: "user",
  scopes: [{ id: "user", kind: "user", path: "C:/settings.json", workspace_root: null, disabled_reason: null, version: "v1", readonly: false, values: {}, source: { type: "user", display: "User" } }],
};
const windowControlsMock = {
  listFontFamilies: async () => null,
  getAppearance: async (): Promise<WindowAppearanceState> => ({ supportsTranslucency: false, opaque: true, theme: "dark" }),
  onAppearanceChanged: (_listener: (state: WindowAppearanceState) => void) => () => {},
  setAppearance: async () => ({ supportsTranslucency: false, opaque: true, theme: "dark" }),
};

vi.mock("../protocol/api", () => ({
  apiBase: () => "http://test.local",
  runtimeToken: () => "",
  authHeaders: (headers?: HeadersInit) => headers ?? {},
  errorMessageFromResponseText: (text: string, fallback: string) => text || fallback,
  fetchWithTimeout: (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/api/settings/memory")) {
      if (init?.method === "PUT" || init?.method === "POST") {
        const body = JSON.parse(String(init.body)); memoryFixture.calls.push({ url: String(input), body });
        if (body.enabled !== undefined) { memoryFixture.value.feature_enabled = body.enabled; memoryFixture.value.memories.generate_memories = body.enabled; memoryFixture.value.memories.use_memories = body.enabled; }
        if (body.disable_on_external_context !== undefined) memoryFixture.value.memories.disable_on_external_context = body.disable_on_external_context;
      }
      return Promise.resolve(Response.json(memoryFixture.value));
    }
    return String(input).includes("/api/skills/settings") ? skillsSettingsRequest(input, init) : fetch(input, init);
  },
  LONG_HTTP_TIMEOUT_MS: 300_000,
  fetchLLMSettings: () => fetchLLMSettingsMock(),
}));

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(),
  sendClientCommandAwaitResult: (command: { type: string }) => awaitCommandResultMock(command),
  commandResultSucceeded: (event: { level?: string }) => event.level !== "error" && event.level !== "failed",
  sendConversationDeleteCommand: vi.fn(),
  LONG_COMMAND_RESULT_TIMEOUT_MS: 300_000,
}));

const connectionsOpenMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../desktop/runtime", async importOriginal => ({
  MACOS_SYSTEM_NOTIFICATION_SOUNDS: (await importOriginal<typeof import("../desktop/runtime")>()).MACOS_SYSTEM_NOTIFICATION_SOUNDS,
  runtime: () => (runtimeHostOverride.value ? { remoteHost: runtimeHostOverride.value } : undefined),
  desktop: () => {
    const base = appshotsNative.api
      ? { platformInfo: { platform: "darwin" }, preferences: { getOpenSourceLicenses: licensesRequest, previewNotificationSound: notificationSoundPreview }, windowControls: windowControlsMock, appshots: appshotsNative.api, connections: { list: async () => [], open: connectionsOpenMock, onChanged: () => () => {} } }
      : desktopModeMock() ? { platformInfo: { platform: "linux" }, preferences: { getOpenSourceLicenses: licensesRequest, previewNotificationSound: notificationSoundPreview }, windowControls: windowControlsMock, connections: { list: async () => [], open: connectionsOpenMock, onChanged: () => () => {} } } : null;
    const notificationHost = notificationPermissionFixture.status && base ? { ...base, platformInfo: { platform: "darwin" },
      notificationPermissionsSupported: true, getNotificationPermissionStatus: notificationPermissionFixture.query } : base;
    if (companionNative.api) return { ...notificationHost, pets: companionNative.api };
    if (!settingsNativeOverride.api) return notificationHost;
    return { ...(notificationHost ?? { platformInfo: { platform: "linux" }, preferences: { getOpenSourceLicenses: licensesRequest }, windowControls: windowControlsMock, connections: { list: async () => [], open: connectionsOpenMock, onChanged: () => () => {} } }), settings: settingsNativeOverride.api };
  },
  embeddedBrowserGetSettings: vi.fn(async () => embeddedBrowserSettings()),
  browserHistorySearch: vi.fn(async () => []),
  browserHistoryRemove: vi.fn(async () => true),
  onEmbeddedBrowserSettingsChanged: vi.fn(() => () => {}),
  embeddedBrowserList: vi.fn(async () => []),
  embeddedBrowserSetSettings: (payload: EmbeddedBrowserSettingsPatch) => embeddedBrowserSetSettingsMock(payload),
  envDetect: vi.fn(async () => null),
  isDesktop: () => desktopModeMock(),
  openExternal: (url: string) => openExternalMock(url),
  trustWorkspace: vi.fn(async () => ({ ok: true })),
  setDesktopPreferences: vi.fn(async () => null),
  pickDirectory: vi.fn(async () => null),
  pickWorkspaceDirectory: vi.fn(async () => null),
  pickProjectSourceFolders: vi.fn(async () => []),
  clearProjectSourceFolders: vi.fn(),
}));

describe("SettingsCenter reasoning effort visibility", () => {
  beforeEach(() => {
    memoryFixture.calls = [];
    memoryFixture.value = { feature_enabled: true, memories: { generate_memories: true, use_memories: true, disable_on_external_context: false }, path: "/config/settings.json", feature_locked: false, locked_fields: [] };
    computerUseFixture.sessionId = null;
    computerUseFixture.data = null;
    desktopPreferences.value = null;
    pluginsFeature.enabled = true;
    appshotsNative.api = null;
    // Hidden integration inventories also load while testing MCP tabs. Keep
    // those reads local so a prior case cannot leave a real network retry in
    // the shared inventory request cache used by a later marketplace case.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const requestPath = new URL(String(input), "http://settings.test").pathname;
      if (requestPath.startsWith("/locales/")) {
        const bytes = fs.readFileSync(path.resolve(__dirname, "../../public", requestPath.slice(1)));
        return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      }
      if (requestPath === "/api/plugins") return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
      if (requestPath === "/api/plugins/marketplaces") return new Response(JSON.stringify({ marketplaces: [] }), { status: 200 });
      if (requestPath === "/api/settings/computer-use") return new Response(JSON.stringify(computerUseFixture.data), { status: 200 });
      if (requestPath === "/api/settings/agent-config") return Response.json(defaultAgentConfigSnapshot);
      if (requestPath === "/api/settings/import/detect") return Response.json({ detection_id: "empty-general", items: [], issues: [] });
      if (requestPath === "/api/settings/import") return Response.json({ providers: [], history: [], sync: { enabled: false, item_types: [] }, connected_provider_ids: [], item_types: [], running_import: null });
      throw new Error(`Unexpected settings fixture request: ${input}`);
    }));
    skillsSettingsRequest.mockReset();
    skillsSettingsRequest.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const available = useAppStore.getState().availableSkills;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const skills = available.filter(skill => skill.source_level === "user").map(skill => ({ ...skill,
        enabled: body?.path === skill.path ? body.enabled : true }));
      return new Response(JSON.stringify({ skills, plugin_skills: [], available_skills: available.filter(skill => body?.path !== skill.path || body.enabled),
        workspace_root: body?.workspace_root ?? new URL(String(input)).searchParams.get("workspace_root") ?? "" }), { status: 200 });
    });
    desktopModeMock.mockReturnValue(false);
    openExternalMock.mockClear();
    embeddedBrowserSetSettingsMock.mockClear();
    awaitCommandResultMock.mockReset();
    awaitCommandResultMock.mockImplementation(async (command: { type: string }) => ({
      type: "command.result",
      command: command.type,
      level: "info",
      message: "",
      data: {},
    }));
    fetchLLMSettingsMock.mockResolvedValue({
      provider: "custom",
      active_model: "deepseek-v4-flash",
      custom: {
        has_api_key: true,
        api_key: "sk-deepseek-visible",
        base_url: "https://api.deepseek.com/v1",
        model: "deepseek-v4-flash",
        available_models: ["deepseek-v4-flash"],
        wire_api: "chat",
        reasoning_effort: "low",
        configured_reasoning_effort: "low",
        effective_reasoning_effort: "",
        reasoning_effort_supported: false,
        reasoning_effort_levels: [],
        model_metadata: {},
        context_window: 200000,
        context_window_source: "fallback",
        context_window_verified: false,
      },
      provider_history: [
        {
          provider: "custom",
          provider_id: "deepseek",
          display_name: "DeepSeek",
          has_api_key: true,
          api_key: "sk-deepseek-visible",
          base_url: "https://api.deepseek.com/v1",
          model: "deepseek-v4-flash",
          available_models: ["deepseek-v4-flash"],
          wire_api: "chat",
          reasoning_effort: "low",
          configured_reasoning_effort: "low",
          effective_reasoning_effort: "",
          reasoning_effort_supported: false,
          reasoning_effort_levels: [],
          model_metadata: {},
          context_window: 200000,
          context_window_source: "fallback",
          context_window_verified: false,
          updated_at: 20,
        },
        {
          provider: "custom",
          provider_id: "openrouter",
          display_name: "OpenRouter",
          has_api_key: true,
          api_key: "sk-openrouter-visible",
          base_url: "https://openrouter.ai/api/v1",
          model: "anthropic/claude-sonnet-4",
          available_models: ["anthropic/claude-sonnet-4", "openai/gpt-5.2"],
          wire_api: "chat",
          updated_at: 10,
        },
        {
          provider: "openai",
          provider_id: "openai_official",
          display_name: "OpenAI",
          base_url: "https://api.openai.com/v1",
          model: "gpt-5",
          available_models: ["gpt-5"],
          wire_api: "responses",
          updated_at: 8,
        },
        {
          provider: "anthropic",
          provider_id: "anthropic_off",
          display_name: "Anthropic",
          base_url: "",
          model: "claude-sonnet-4-6",
          available_models: ["claude-sonnet-4-6"],
          wire_api: "anthropic",
          updated_at: 6,
        },
      ],
      openai: {
        base_url: "https://api.openai.com/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
      },
      anthropic: {
        model: "claude-sonnet-4-6",
        available_models: ["claude-sonnet-4-6"],
      },
    });
    useAppStore.setState({
      settingsOpen: true, modelsOpen: false, modelsSearchTarget: null,
      skillsMarketplaceOpen: false,
      settingsTab: "general",
      browserSettingsSection: "general",
      themeMode: "dark",
      permissionMode: "auto",
      effortLevel: "high",
      currentModel: "deepseek-v4-flash",
      currentProvider: "custom",
      currentProviderId: "deepseek",
      currentProviderBaseUrl: "https://api.deepseek.com/v1",
      currentWireApi: "chat",
      availableModels: ["deepseek-v4-flash"],
      runtimeCapabilities: null,
      appMode: "code",
      viewMode: "normal",
      sendShortcut: "enter",
      followUpBehavior: "queue",
      codeTextScale: 1,
      codeFontBase: 12,
      reducedMotionPreference: "system",
      reducedMotion: false,
      pointerCursors: false,
      diffMarkerStyle: "color",
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
      shortcutKeymap: [],
      allowedRemoteImageDomains: [],
      availableSkills: [],
      selectedSkills: [],
      conversationId: undefined,
      conversations: [],
      providerOAuthFlowsByConversation: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    fetchLLMSettingsMock.mockReset();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the native General overview in the selected language across live locale changes and preserves the page and draft", async () => {
    const directory = path.resolve(__dirname, "../../public/locales");
    useAppStore.setState({ settingsTab: "general", draft: "Keep the original unsent language draft", workingDirectory: "/original-language-workspace" });
    const view = render(<LanguageProvider locale="en-US"><SettingsCenter /></LanguageProvider>);
    const overview = view.container.querySelector(".settings-page-heading-copy > p")!;
    const page = view.container.querySelector('section[data-settings-panel="general"]')!;
    for (const locale of ["en-US", "zh-CN", "fr-FR", "ar", "ja-JP", "tl", "en-US"]) {
      let expected = "Set your app language and other preferences";
      const entry = findLocaleCatalog(locale);
      if (locale !== "en-US") {
        const keys: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry!.keys))).toString());
        const values: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry!.values))).toString());
        expected = values[keys.indexOf("settings.overview.general-settings")];
      }
      const resolvedLocale = canonicalLocale(locale)!;
      view.rerender(<LanguageProvider locale={resolvedLocale} catalogEntry={entry ?? undefined}><SettingsCenter /></LanguageProvider>);
      await waitFor(() => expect(overview.textContent).toBe(expected));
      expect(view.container.querySelector(".settings-page-heading-copy > p")).toBe(overview);
      expect(view.container.querySelector('section[data-settings-panel="general"]')).toBe(page);
      expect(document.documentElement.lang).toBe(resolvedLocale);
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general", draft: "Keep the original unsent language draft", workingDirectory: "/original-language-workspace" });
    }
    expect(desktopPreferences.update).not.toHaveBeenCalled();
    expect(openExternalMock).not.toHaveBeenCalled();
  });

  it("projects the native Mini gate into settings search while retaining other destinations and unsent drafts", async () => {
    const state: AppshotState = { supported: true, quickChatEnabled: false, configuredHotkey: "DoubleCommand",
      isActive: true, hasAcceptedIntro: true, error: "" };
    const listeners = new Set<(value: AppshotState) => void>();
    const api = { get: vi.fn(async () => state),
      onStateChanged: vi.fn((listener: (value: AppshotState) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }) };
    appshotsNative.api = api;
    desktopModeMock.mockReturnValue(true);
    const attachment = { id: "retained-image", name: "Retained.png", type: "image/png", size: 17,
      status: "ready" as const, artifactId: "retained-artifact" };
    const hidden = { ...emptyComposerDraft(), draft: "Hidden workspace note" };
    useAppStore.setState({ isConnected: true, conversationId: "existing-owner", workingDirectory: "/existing-project",
      draft: "Keep the existing unsent draft", attachments: [attachment], workspaceComposerDrafts: { "hidden-before": hidden } });
    const view = render(<SettingsCenter />);
    await screen.findByRole("button", { name: "应用快照", exact: true });
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    const navigation = screen.getByRole("navigation", { name: "设置" });
    fireEvent.change(search, { target: { value: "Mini" } });
    const navigationList = navigation.querySelector<HTMLElement>("[data-settings-nav-scroll-container]")!;
    const otherMiniResults = within(navigationList).getAllByRole("button").map(button => button.getAttribute("aria-label"));
    fireEvent.change(search, { target: { value: "可见时使用 Mini" } });
    expect(within(navigation).queryByRole("button", { name: "可见时使用 Mini，应用快照", exact: true })).toBeNull();
    act(() => listeners.forEach(listener => listener({ ...state, quickChatEnabled: true })));
    expect(within(navigation).getByRole("button", { name: "可见时使用 Mini，应用快照", exact: true })).toBeTruthy();
    act(() => listeners.forEach(listener => listener({ ...state, quickChatEnabled: false })));
    expect(within(navigation).queryByRole("button", { name: "可见时使用 Mini，应用快照", exact: true })).toBeNull();
    expect(search).toHaveProperty("value", "可见时使用 Mini");

    for (const title of ["快捷键", "应用快照目标位置", "播放音效"]) {
      fireEvent.change(search, { target: { value: title } });
      expect(within(navigation).getByRole("button", { name: title + "，应用快照", exact: true })).toBeTruthy();
    }
    fireEvent.change(search, { target: { value: "Mini" } });
    expect(within(navigationList).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual(otherMiniResults);
    expect(within(navigation).queryByRole("button", { name: /可见时使用 Mini/ })).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general", conversationId: "existing-owner",
      workingDirectory: "/existing-project", draft: "Keep the existing unsent draft", attachments: [attachment] });
    expect(useAppStore.getState().workspaceComposerDrafts).toEqual({ "hidden-before": hidden });
    expect(api.get).toHaveBeenCalledOnce();
    expect(api.onStateChanged).toHaveBeenCalledOnce();
    view.unmount();
    expect(listeners.size).toBe(0);
  });

  it("opens the actual provider-backed Computer use settings and search entry without changing the composer", async () => {
    computerUseFixture.sessionId = "settings-owner";
    computerUseFixture.data = { owner: { session_id: "settings-owner", conversation_id: "A", workspace_root: "C:/project" },
      provider_id: "minicode-win32", selection_id: "native-current", navigation_visible: true, available: true, status: "ready", reason: null,
      capabilities: { persistent_approvals: true, revoke_app_approval: true, persist_modes: ["session", "always"], sound_mode: false, locked_use: false },
      approved_apps: [{ app_id: "actual-app", display_name: "Actual App", icon_data_url: null }], controls: [] };
    useAppStore.setState({ isConnected: true, conversationId: "A", workingDirectory: "C:/project", draft: "Keep this draft" });
    render(<SettingsCenter />);
    fireEvent.click(await screen.findByRole("button", { name: "电脑操控" }));
    expect(await screen.findByRole("heading", { name: "始终允许的应用" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "移除 Actual App" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "控制" })).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("Keep this draft");
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "始终允许" } });
    expect(screen.getByRole("button", { name: /^始终允许.*电脑操控$/ })).toBeTruthy();
    await flushSettingsAct();
  });

  it("hides unsupported provider management from navigation and search and redirects a hidden direct route", async () => {
    computerUseFixture.sessionId = "settings-owner";
    computerUseFixture.data = { owner: { session_id: "settings-owner", conversation_id: null, workspace_root: null },
      provider_id: "installed-source", selection_id: "installed-current", navigation_visible: false, available: true, status: "ready", reason: "Persistent management is unavailable for the selected helper",
      capabilities: { persistent_approvals: false, revoke_app_approval: false, persist_modes: ["session"], sound_mode: false, locked_use: false }, approved_apps: null, controls: [] };
    useAppStore.setState({ isConnected: true, conversationId: null, workingDirectory: "", settingsTab: "computerUse" });
    render(<SettingsCenter />);
    await waitFor(() => expect(useAppStore.getState().settingsTab).toBe("general"));
    expect(screen.queryByRole("button", { name: "电脑操控" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "始终允许" } });
    expect(screen.queryByRole("button", { name: /^始终允许.*电脑操控$/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: "始终允许的应用" })).toBeNull();
    await flushSettingsAct();
  });

  it.each([
    { locale: "zh-CN", panel: "模型与账号", search: "搜索设置", edit: "编辑 DeepSeek",
      queries: ["模型和账号", "模型和账户", "模型与账户", "模型与账号", "账号", "账户", "添加账号", "添加账户", "添加官方智能体账号", "官方智能体", "ACP 目录", "API 服务"] },
    { locale: "en-US", panel: "Models and accounts", search: "Search settings", edit: "Edit DeepSeek",
      queries: ["Models and accounts", "Models & Accounts", "Accounts", "Add account", "Add official agent account", "Official agents", "ACP directory", "API services"] },
  ] as const)("opens Models and accounts from $locale page aliases without targeting a provider field", async ({ locale, panel, search, edit, queries }) => {
    useAppStore.setState({ modelsSearchTarget: "接口地址", draft: "Keep account search draft" });
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      const input = screen.getByRole("searchbox", { name: search });
      expect(screen.queryByRole("button", { name: panel })).toBeNull();
      for (const query of queries) {
        fireEvent.change(input, { target: { value: query } });
        expect(screen.queryAllByRole("button", { name: panel }), query).toHaveLength(1);
      }
      if (locale === "zh-CN") {
        fireEvent.change(input, { target: { value: "添加账户" } });
        fireEvent.click(screen.getByRole("button", { name: panel }));
      } else {
        fireEvent.keyDown(input, { key: "ArrowDown" });
        expect(screen.getByRole("button", { name: panel }).getAttribute("data-highlighted")).toBe("true");
        fireEvent.keyDown(input, { key: "Enter" });
      }
      expect(useAppStore.getState()).toMatchObject({ modelsOpen: true, modelsSearchTarget: null, draft: "Keep account search draft" });
      expect(screen.getByRole("main", { name: panel })).toBeTruthy();
      expect(await screen.findByRole("button", { name: edit })).toBeTruthy();
    } finally {
      view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    }
    await flushSettingsAct();
  });

  it.each(["接口地址", "API 密钥"])("keeps the exact provider field destination for %s", async title => {
    render(<SettingsCenter />);
    const input = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(input, { target: { value: title } });
    fireEvent.click(screen.getByRole("button", { name: `${title}，模型与账号` }));
    expect(useAppStore.getState()).toMatchObject({ modelsOpen: true, modelsSearchTarget: title });
    const field = await screen.findByLabelText(title);
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  it.each(["pending gateways", "live gateways", "initial provider"] as const)("keeps %s on the selected remote settings host without opening local accounts", async entry => {
    const local = { id: "local", displayName: "Local", kind: "local" as const };
    const remote = { id: "ssh-prod", displayName: "Prod Box", kind: "ssh" as const };
    const previousHost = useSettingsHostStore.getState();
    const request = vi.fn(async () => defaultAgentConfigSnapshot);
    const navigation = useAppStore.getState().pageNavigation;
    settingsNativeOverride.api = { listHosts: async () => [local, remote], request };
    useSettingsHostStore.setState({ selectedHostId: remote.id, hosts: [local, remote] });
    computerUseFixture.sessionId = "settings-session";
    useAppStore.setState({ settingsTab: entry === "initial provider" ? "provider" : "general",
      conversationId: "settings-owner", isConnected: true, draft: "keep draft" });
    try {
      if (entry === "pending gateways") publishSettingsDeepLink({ section: "general", subpath: "gateways" });
      render(<SettingsCenter />);
      if (entry === "live gateways") {
        act(() => publishSettingsDeepLink({ section: "general", sectionPath: "gateways" }));
      }
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "config", modelsOpen: false, draft: "keep draft" });
      expect(screen.queryByRole("main", { name: "模型与账号" })).toBeNull();
      expect(useAppStore.getState().pageNavigation).toBe(navigation);
      expect(request).toHaveBeenCalledWith(remote.id, "read-config", { workspace_root: null });
      expect(fetchLLMSettingsMock).not.toHaveBeenCalled();
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/api/official-agents"))).toEqual([]);
      expect(sendClientCommand).not.toHaveBeenCalledWith({ type: "runtime.capabilities.inspect", source: "settings.provider" }, { silent: true });
    } finally {
      cleanup();
      settingsNativeOverride.api = null;
      useSettingsHostStore.setState(previousHost);
    }
  });

  it("keeps the host filter next to search, restores focus on Escape and switches hosts from its menu", async () => {
    const previousHost = useSettingsHostStore.getState();
    const local = { id: "local", displayName: "Local", kind: "local" as const };
    const remote = { id: "ssh-prod", displayName: "Prod Box", kind: "ssh" as const };
    const hosts = [local, remote];
    settingsNativeOverride.api = { listHosts: async () => hosts, request: async () => defaultAgentConfigSnapshot };
    useSettingsHostStore.setState({ selectedHostId: local.id, hosts });
    try {
      render(<SettingsCenter />);
      const filter = screen.getByTestId("settings-global-host-selector");
      const header = filter.parentElement!;
      const search = within(header).getByRole("searchbox");
      expect(search.parentElement?.previousElementSibling).toBe(within(header).getByRole("link"));
      expect(filter.previousElementSibling).toBe(search.parentElement);
      expect(filter.querySelector('[data-source-icon="filter-light-16"]')).toBeTruthy();
      const button = within(filter).getByRole("button");
      fireEvent.click(button);
      const host = await screen.findByRole("menuitem", { name: "Prod Box" });
      fireEvent.keyDown(host, { key: "Escape" });
      await waitFor(() => expect(document.activeElement).toBe(button));
      expect(host.isConnected).toBe(false);
      expect(useSettingsHostStore.getState().selectedHostId).toBe(local.id);

      fireEvent.click(button);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Prod Box" }));
      await waitFor(() => expect(useSettingsHostStore.getState().selectedHostId).toBe(remote.id));
      expect(within(header).getByRole("searchbox")).toBe(search);
      expect(button.getAttribute("aria-expanded")).toBe("false");
    } finally {
      cleanup();
      settingsNativeOverride.api = null;
      useSettingsHostStore.setState(previousHost);
    }
  });

  it("keeps the standalone models shortcut available after leaving remote settings", async () => {
    const previousHost = useSettingsHostStore.getState();
    const remote = { id: "ssh-prod", displayName: "Prod Box", kind: "ssh" as const };
    const hosts = [...previousHost.hosts, remote];
    settingsNativeOverride.api = { listHosts: async () => hosts, request: async () => defaultAgentConfigSnapshot };
    useSettingsHostStore.setState({ selectedHostId: remote.id, hosts });
    try {
      render(<SettingsCenter />);
      act(() => useAppStore.getState().toggleSettings());
      act(() => openSettings("provider"));
      expect(await screen.findByRole("button", { name: "编辑 DeepSeek" })).toBeTruthy();
      expect(fetchLLMSettingsMock).toHaveBeenCalledOnce();
      expect(useSettingsHostStore.getState().selectedHostId).toBe(remote.id);
    } finally {
      cleanup();
      settingsNativeOverride.api = null;
      useSettingsHostStore.setState(previousHost);
    }
  });

  it("does not fetch provider settings while General is open", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    render(<SettingsCenter />);
    expect(screen.getByRole("heading", { name: "常规", level: 1 })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(fetchLLMSettingsMock).not.toHaveBeenCalled();

    expect(screen.queryByText("推理强度")).toBeNull();
    expect(screen.queryByRole("button", { name: "Low" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
  });

  it("hides reasoning effort for DeepSeek chat completions because runtime will ignore it", async () => {
    useAppStore.setState({ settingsTab: "provider" });
    render(<SettingsCenter />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑 DeepSeek" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("推理强度")).toBeNull();
    expect(screen.queryByRole("button", { name: "Low" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
  });

  it("keeps system, dark, and light theme controls in appearance settings", async () => {
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "外观" }));
    // Assert the real lazy page after its module graph has loaded; cold Vite
    // transforms are not part of the theme control's DOM query deadline.
    await act(async () => { await vi.dynamicImportSettled(); });

    const themes = within(screen.getByRole("radiogroup", { name: "应用主题" }));
    expect(themes.getByRole("radio", { name: "深色" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(themes.getByRole("radio", { name: "浅色" }));
    expect(useAppStore.getState().themeMode).toBe("light");
    fireEvent.click(themes.getByRole("radio", { name: "系统" }));
    expect(useAppStore.getState().themeMode).toBe("system");
  });

  it.each(["zh-CN", "en-US"] as const)("renders the audited Appearance descriptions in %s beside their real controls", async locale => {
    // deEH/vpdO row messages; the page subtitle follows the audited Chinese copy.
    const text = locale === "zh-CN" ? {
      appearance: "外观", page: "选择应用中显示的颜色和字体", mode: "颜色模式",
      descriptions: ["使用浅色或深色模式，或跟随系统设置", "先选择一个预设，再调整其颜色和字体", "设置高亮显示和选中控件的颜色", "设置应用内容的背景颜色", "选择主要文本颜色", "设置菜单和控件的字体"],
    } : {
      appearance: "Appearance", page: "Choose the colors and fonts you see in the app", mode: "Color mode",
      descriptions: ["Use light or dark colors, or follow your system setting", "Start with a preset, then adjust its colors and fonts", "Set the color for highlights and selected controls", "Set the color behind app content", "Choose the main text color", "Set the font for menus and controls"],
    };
    act(() => useAppStore.getState().setThemeMode("light"));
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      fireEvent.click(screen.getByRole("button", { name: text.appearance, exact: true }));
      await act(async () => { await vi.dynamicImportSettled(); });
      const page = document.querySelector<HTMLElement>('.settings-center-main[data-settings-panel="appearance"]')!;
      const pageContent = within(page);
      expect(pageContent.getByText(text.page).parentElement).toBe(page.querySelector(".settings-page-heading-copy"));
      const modeRow = pageContent.getByText(text.descriptions[0]).closest<HTMLElement>(".settings-row")!;
      expect(within(modeRow).getByText(text.mode)).toBeTruthy();
      const chooser = within(modeRow).getByRole("radiogroup");
      expect(within(chooser).getAllByRole("radio")).toHaveLength(3);
      expect(chooser.parentElement).toBe(modeRow.querySelector(".settings-row-control"));
      const variants = modeRow.parentElement!.querySelector(".settings-appearance-theme-variants");
      const contrast = modeRow.parentElement!.querySelector<HTMLElement>(".appearance-high-contrast-row")!;
      expect(modeRow.nextElementSibling).toBe(contrast);
      expect(within(contrast).getByRole("button", { name: locale === "zh-CN" ? /^高对比度模式/ : /^High contrast mode/ })).toBeTruthy();
      expect(contrast.nextElementSibling).toBe(variants);
      expect(variants!.querySelectorAll(".settings-appearance-colors")).toHaveLength(1);
      for (const description of text.descriptions) {
        const copy = pageContent.getByText(description);
        expect(copy.classList.contains("settings-row-description")).toBe(true);
        const row = copy.closest<HTMLElement>(".settings-row")!;
        expect(row.querySelector(".settings-row-copy > .settings-row-title")).toBeTruthy();
        const control = row.querySelector<HTMLElement>(".settings-row-control")!;
        expect(control).toBeTruthy();
        expect(control.parentElement).toBe(row);
        expect(copy.parentElement!.contains(control)).toBe(false);
        expect(control.querySelector('button, input, [role="radiogroup"]')).toBeTruthy();
      }
    } finally { view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>); }
    await flushSettingsAct();
  });

  it("uses the actual Appearance stylesheet cascade for nested and compact rows", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const previousTextScale = useAppStore.getState().textScale;
    const style = document.createElement("style");
    style.textContent = ["SettingsCenter.css", "AppearanceColors.css"].map(file => readFileSync(resolve(process.cwd(), "src/overlays", file), "utf8")).join("\n");
    document.head.appendChild(style);
    try {
      act(() => { useAppStore.getState().setTextScale(1); useAppStore.getState().setThemeMode("light"); });
      render(<SettingsCenter />);
      fireEvent.click(screen.getByRole("button", { name: "外观", exact: true }));
      await act(async () => { await vi.dynamicImportSettled(); });
      const visual = document.querySelector<HTMLElement>(".settings-appearance-theme")!;
      const mode = visual.querySelector<HTMLElement>(".settings-mode-row")!;
      const colors = visual.querySelector<HTMLElement>(".settings-appearance-colors")!;
      const theme = colors.querySelector<HTMLElement>(".appearance-theme-heading")!;
      const header = visual.querySelector<HTMLElement>(".settings-group-title")!;
      // F1Ti applies default-1 to text-sm; AWNZ inherits its 1.25/.875 line-height.
      const rootStyle = getComputedStyle(document.documentElement);
      expect(rootStyle.getPropertyValue("--font-ui-size")).toBe("14px");
      expect(rootStyle.getPropertyValue("--text-sm")).toBe("13px");
      const rows = visual.querySelectorAll<HTMLElement>(".settings-row");
      expect(rows).toHaveLength(7);
      for (const row of rows) {
        for (const text of row.querySelectorAll<HTMLElement>(".settings-row-title, .settings-row-description")) {
          const computed = getComputedStyle(text);
          const size = computed.fontSize.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_variable, token: string) => rootStyle.getPropertyValue(token));
          expect(size).toBe("13px");
          expect(Number.parseFloat(computed.lineHeight.replace(/^calc\(/, ""))).toBeCloseTo(1.25 / .875, 5);
        }
      }
      // JSDOM checks the real cascade declarations; Chromium verifies wrapping and bounds.
      expect(getComputedStyle(header).minHeight).toBe("46px");
      expect(getComputedStyle(header).paddingBottom).toBe("6px");
      // JSDOM does not expand var() border shorthands, so read the last matching declaration.
      const headerBorder = Array.from(style.sheet!.cssRules)
        .filter((rule): rule is CSSStyleRule => "selectorText" in rule)
        .filter(rule => !rule.selectorText.includes("::") && rule.style.getPropertyValue("border-bottom") && header.matches(rule.selectorText))
        .map(rule => rule.style.getPropertyValue("border-bottom")).at(-1);
      expect(headerBorder).toBe("1px solid var(--codex-border-default)");
      expect(getComputedStyle(mode).paddingBlock).toBe("8px");
      expect(getComputedStyle(mode).gap).toBe("12px");
      expect(getComputedStyle(theme).minHeight).toBe("40px");
      expect(getComputedStyle(theme).paddingBlock).toBe("8px");
      expect(getComputedStyle(colors).marginTop).toBe("0px");
      for (const row of colors.querySelectorAll<HTMLElement>(".settings-row-compact")) {
        expect(getComputedStyle(row).minHeight).not.toBe("44px");
        expect(getComputedStyle(row).gap).toBe("16px");
        expect(getComputedStyle(row).paddingBlock).toBe("8px");
        expect(getComputedStyle(row.querySelector<HTMLElement>(".settings-row-control")!).minWidth).toMatch(/^min\(160px,\s*40cqw\)$/);
        expect(getComputedStyle(row.querySelector<HTMLElement>(".settings-row-copy")!).gap).toBe("4px");
      }
      expect(getComputedStyle(visual.querySelector<HTMLElement>(".settings-appearance-theme-variants")!).gap).toBe("var(--padding-panel)");
    } finally { style.remove(); act(() => useAppStore.getState().setTextScale(previousTextScale)); }
  });

  it("keeps Appearance descriptions and independent theme sections through dark/light and separate-mode changes", async () => {
    act(() => useAppStore.getState().setThemeMode("light"));
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "外观", exact: true }));
    await act(async () => { await vi.dynamicImportSettled(); });
    const visual = document.querySelector<HTMLElement>(".settings-appearance-theme")!;
    const copy = ["先选择一个预设，再调整其颜色和字体", "设置高亮显示和选中控件的颜色", "设置应用内容的背景颜色", "选择主要文本颜色", "设置菜单和控件的字体"];
    fireEvent.click(within(visual).getByRole("radio", { name: "深色" }));
    expect(within(visual).getByRole("textbox", { name: "深色 背景颜色" })).toBeTruthy();
    for (const description of copy) expect(within(visual).getAllByText(description)).toHaveLength(1);
    fireEvent.click(document.querySelector<HTMLElement>('[data-settings-tab="appearance"] .settings-appearance-advanced-trigger')!);
    const separate = screen.getByRole("switch", { name: "分别设置浅色和深色模式" });
    fireEvent.click(separate);
    expect(separate.getAttribute("aria-checked")).toBe("true");
    const light = within(visual).getByRole("region", { name: "浅色主题" });
    const dark = within(visual).getByRole("region", { name: "深色主题" });
    const headings = [light, dark].map(section => within(section).getByRole("heading", { level: 2 }));
    expect(new Set(headings.map(heading => heading.id)).size).toBe(2);
    for (const [section, input] of [[light, "浅色 背景颜色"], [dark, "深色 背景颜色"]] as const) {
      expect(within(section).getByRole("textbox", { name: input })).toBeTruthy();
      for (const description of copy) expect(within(section).getByText(description)).toBeTruthy();
    }
    fireEvent.click(separate);
    expect(separate.getAttribute("aria-checked")).toBe("false");
    expect(within(visual).getAllByRole("heading", { level: 2 })).toHaveLength(1);
    expect(within(visual).getByRole("textbox", { name: "深色 背景颜色" })).toBeTruthy();
    for (const description of copy) expect(within(visual).getAllByText(description)).toHaveLength(1);
    await flushSettingsAct();
  });

  it("hides portals from the retained Appearance page without discarding its unsubmitted input", async () => {
    act(() => useAppStore.getState().setThemeMode("light"));
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "外观", exact: true }));
    fireEvent.click(await screen.findByRole("button", { name: "导入浅色主题" }));
    fireEvent.change(screen.getByRole("textbox", { name: "浅色 主题分享字符串" }), { target: { value: "retained import draft" } });
    act(() => useAppStore.setState({ settingsOpen: false }));
    expect(screen.queryByRole("dialog", { name: "导入主题" })).toBeNull();
    act(() => useAppStore.setState({ settingsOpen: true }));
    expect(screen.queryByRole("dialog", { name: "导入主题" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "导入浅色主题" }));
    expect(screen.getByRole("textbox", { name: "浅色 主题分享字符串" })).toHaveProperty("value", "retained import draft");
    fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    const color = screen.getByRole("textbox", { name: "浅色 背景颜色" });
    fireEvent.click(screen.getByRole("button", { name: "选择浅色 背景颜色" }));
    fireEvent.change(color, { target: { value: "#AB" } });
    const general = screen.getByRole("button", { name: "常规", exact: true });
    fireEvent.pointerDown(general);
    fireEvent.blur(color, { relatedTarget: general });
    fireEvent.click(general);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "外观", exact: true }));
    expect(screen.getByRole("textbox", { name: "浅色 背景颜色" })).toBe(color);
    expect(color).toHaveProperty("value", "#AB");
    await flushSettingsAct();
  });

  it("keeps a directly opened settings category visible in the narrow navigation", async () => {
    const mediaMock = vi.spyOn(window, "matchMedia");
    const previousMediaImplementation = mediaMock.getMockImplementation();
    const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scrollIntoView = vi.fn();
    mediaMock.mockImplementation((query) => ({
      matches: query === "(max-width: 760px)" || query === "(prefers-reduced-motion: reduce)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as unknown as MediaQueryList);
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    useAppStore.setState({ settingsTab: "advanced", reducedMotion: false });

    try {
      render(<SettingsCenter />);

      expect(screen.getByRole("button", { name: "环境" }).getAttribute("aria-current")).toBe("page");
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "nearest",
        inline: "center",
      }));
      act(() => useAppStore.setState({ reducedMotion: true }));
      await waitFor(() => expect(scrollIntoView).toHaveBeenLastCalledWith({
        behavior: "auto", block: "nearest", inline: "center",
      }));
    } finally {
      if (previousMediaImplementation) mediaMock.mockImplementation(previousMediaImplementation);
      if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollDescriptor);
      else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("shows the native page frame through settings navigation without changing standalone backgrounds", async () => {
    const style = document.createElement("style");
    style.textContent = fs.readFileSync(path.resolve(__dirname, "../styles/ui-polish.css"), "utf8");
    document.head.appendChild(style);
    try {
      const { container } = render(<>
        <div className="mc-desktop-shell" data-native-titlebar="true" data-app-shell-page-surface="true" />
        <SettingsCenter />
      </>);
      const shell = container.querySelector<HTMLElement>(".mc-desktop-shell")!;
      const sidebar = container.querySelector<HTMLElement>(".settings-workspace-sidebar")!;
      // JSDOM does not expand var() in background shorthands. Inspect the rules matching the actual sidebar.
      const background = () => Array.from(style.sheet!.cssRules)
        .filter((rule): rule is CSSStyleRule => "selectorText" in rule && rule.selectorText.endsWith(".settings-workspace-sidebar"))
        .filter(rule => sidebar.matches(rule.selectorText))
        .at(-1)?.style.getPropertyValue("background");
      expect(background()).toBe("transparent");
      shell.removeAttribute("data-app-shell-page-surface");
      expect(background()).toBe("var(--native-shell-background, var(--desktop-shell-background))");
      shell.removeAttribute("data-native-titlebar");
      expect(background()).toBe("var(--native-shell-background, var(--desktop-shell-background))");
    } finally {
      style.remove();
    }
    await flushSettingsAct();
  });

  it("keeps the classic full-width shell layout across settings pages", async () => {
    useAppStore.setState({ settingsTab: "general" });
    const { container } = render(<SettingsCenter />);
    const workspace = container.querySelector(".settings-workspace")!;
    for (const tab of ["general", "notifications", "personalization", "storage"]) {
      fireEvent.click(workspace.querySelector('button[data-settings-panel="' + tab + '"]')!);
      expect(workspace.querySelector(".settings-center-main")?.getAttribute("data-settings-panel")).toBe(tab);
      expect(workspace.getAttribute("data-settings-layout")).toBe("classic");
    }
    await flushSettingsAct();
  });

  it("keeps settings navigation at the saved total through collapse and page search", async () => {
    useAppStore.setState({ settingsTab: "shortcuts", leftSidebarWidth: 340, leftSidebarExpandedWidth: 340 });
    const { container } = render(<SettingsCenter />);
    fireEvent.change(await screen.findByPlaceholderText("搜索快捷键"), { target: { value: "终端" } });
    fireEvent.click(screen.getByRole("button", { name: "导入", exact: true }));
    expect(screen.getByRole("heading", { name: "导入", exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "键盘快捷键", exact: true }));
    expect(screen.getByPlaceholderText("搜索快捷键")).toHaveProperty("value", "终端");
    act(() => useAppStore.getState().setLeftSidebarWidth(0));
    expect(container.querySelector(".settings-workspace-sidebar")).toHaveProperty("hidden", false);
    expect(container.querySelector(".settings-workspace")?.getAttribute("style")).toContain("--settings-sidebar-width: 340px");
    expect(screen.getByRole("navigation", { name: "设置" })).toBeTruthy();
    expect(screen.getByPlaceholderText("搜索快捷键")).toHaveProperty("value", "终端");
    act(() => useAppStore.getState().setLeftSidebarWidth(340));
    expect(screen.getByRole("button", { name: "键盘快捷键" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByPlaceholderText("搜索快捷键")).toHaveProperty("value", "终端");
  });

  it.each([false, true])("shares settings drag totals and keeps the main collapsed state=%s and drafts", async collapsed => {
    useAppStore.getState().setLeftSidebarWidth(290);
    if (collapsed) useAppStore.getState().setLeftSidebarWidth(0);
    useAppStore.setState({ settingsTab: "shortcuts", conversationId: "conv-shared-resize", draft: "未保存的共享拖动草稿" });
    const { container } = render(<><div className="mc-desktop-body"><div className="mc-desktop-workspace" hidden><SidebarLeft /></div></div><SettingsCenter /></>);
    const page = container.querySelector<HTMLElement>(".settings-workspace")!;
    const settingsAside = container.querySelector<HTMLElement>(".settings-workspace-sidebar")!;
    const mainAside = container.querySelector<HTMLElement>(".mc-sidebar-left")!;
    const handle = within(settingsAside).getByRole("separator");
    const shortcutSearch = await screen.findByPlaceholderText("搜索快捷键");
    fireEvent.change(shortcutSearch, { target: { value: "终端" } });
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "字号" } });
    for (const name of ["tabindex", "aria-label", "aria-valuemin", "aria-valuemax", "aria-valuenow"]) expect(handle.hasAttribute(name)).toBe(false);
    settingsSidebarPointer(handle, "pointerdown", 290, 21);
    settingsSidebarPointer(window, "pointermove", 330, 21);
    expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("330px");
    expect(mainAside.style.width).toBe(collapsed ? "0px" : "330px");
    expect(localStorage.getItem("minicode.layout.left-width")).toBe(collapsed ? "0" : "290");
    settingsSidebarPointer(window, "pointermove", 340, 21);
    expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("340px");
    expect(mainAside.style.width).toBe(collapsed ? "0px" : "340px");
    expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("290");
    settingsSidebarPointer(window, "pointerup", 345, 21);
    expect(localStorage.getItem("minicode.layout.left-width")).toBe(collapsed ? "0" : "345");
    expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("345");
    expect(loadInitialLayout()).toMatchObject({ leftSidebarWidth: collapsed ? 0 : 345, leftSidebarExpandedWidth: 345 });
    expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("345px");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(345);
    act(() => useAppStore.setState({ settingsOpen: false }));
    act(() => useAppStore.setState({ settingsOpen: true }));
    expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("345px");
    expect(search).toHaveProperty("value", "字号");
    expect(shortcutSearch).toHaveProperty("value", "终端");
    expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: collapsed ? 0 : 345, conversationId: "conv-shared-resize", draft: "未保存的共享拖动草稿" });
    fireEvent(handle, Object.assign(new MouseEvent("pointerover", { bubbles: true }), { pointerType: "mouse" }));
    await waitFor(() => expect(handle.dataset.mouseReady).toBe("true"));
    fireEvent.click(handle, { detail: 2 });
    expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: collapsed ? 0 : LEFT_SIDEBAR_DEFAULT_WIDTH, leftSidebarExpandedWidth: LEFT_SIDEBAR_DEFAULT_WIDTH });
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
    await flushSettingsAct();
  });

  it.each([false, true])("keeps the hidden workbench's right panel out of settings width and drag limits (collapsed %s)", async collapsed => {
    const originalWidth = window.innerWidth;
    const { rightPanelOpen, rightPanelExpanded, leftSidebarWidth, leftSidebarExpandedWidth } = useAppStore.getState();
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 900 });
      useAppStore.setState({ rightPanelOpen: true, rightPanelExpanded: false, leftSidebarWidth: collapsed ? 0 : 345, leftSidebarExpandedWidth: 345 });
      const { container } = render(<SettingsCenter />);
      const page = container.querySelector<HTMLElement>(".settings-workspace")!;
      const handle = within(container.querySelector<HTMLElement>(".settings-workspace-sidebar")!).getByRole("separator");
      expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("345px");
      settingsSidebarPointer(handle, "pointerdown", 345);
      settingsSidebarPointer(window, "pointermove", 510);
      settingsSidebarPointer(window, "pointerup", 510);
      expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("510px");
      expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, leftSidebarWidth: collapsed ? 0 : 510, leftSidebarExpandedWidth: 510 });
      window.innerWidth = 600;
      fireEvent(window, new Event("resize"));
      expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("360px");
      expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(510);
    } finally {
      window.innerWidth = originalWidth;
      act(() => useAppStore.setState({ rightPanelOpen, rightPanelExpanded, leftSidebarWidth, leftSidebarExpandedWidth }));
    }
    await flushSettingsAct();
  });

  it("only moves settings navigation above the panel on narrow web pages", () => {
    const root = document.documentElement;
    const windowType = root.dataset.minicodeWindowType;
    const style = document.createElement("style");
    style.textContent = fs.readFileSync(path.resolve(__dirname, "SettingsCenter.css"), "utf8");
    document.head.appendChild(style);
    try {
      const { container } = render(<SettingsCenter />);
      const page = container.querySelector<HTMLElement>(".settings-workspace")!;
      // JSDOM does not evaluate width media queries. Resolve their selectors against the mounted page.
      const narrow = Array.from(style.sheet!.cssRules)
        .filter((rule): rule is CSSMediaRule => "conditionText" in rule && rule.conditionText === "(max-width: 760px)")
        .flatMap(rule => Array.from(rule.cssRules))
        .filter((rule): rule is CSSStyleRule => "selectorText" in rule && !!rule.style.getPropertyValue("grid-template-rows"));
      root.dataset.minicodeWindowType = "web";
      expect(narrow.some(rule => page.matches(rule.selectorText))).toBe(true);
      root.dataset.minicodeWindowType = "electron";
      expect(narrow.some(rule => page.matches(rule.selectorText))).toBe(false);
    } finally {
      style.remove();
      if (windowType === undefined) delete root.dataset.minicodeWindowType;
      else root.dataset.minicodeWindowType = windowType;
    }
  });

  it("respects a saved 275px sidebar in settings even when the default changes", async () => {
    localStorage.setItem("minicode.layout.left-width", "275");
    localStorage.setItem("minicode.layout.left-expanded-width", "275");
    const { leftSidebarWidth, leftSidebarExpandedWidth } = loadInitialLayout();
    useAppStore.setState({ leftSidebarWidth, leftSidebarExpandedWidth });
    const { container } = render(<SettingsCenter />);
    const page = container.querySelector<HTMLElement>(".settings-workspace")!;
    expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("275px");
    act(() => useAppStore.getState().setLeftSidebarWidth(0));
    expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("275px");
    await flushSettingsAct();
  });

  it("clamps the noncollapsible settings drag and preserves its saved width during viewport changes", async () => {
    const originalWidth = window.innerWidth;
    useAppStore.getState().setLeftSidebarWidth(290);
    const { container } = render(<SettingsCenter />);
    const page = container.querySelector<HTMLElement>(".settings-workspace")!;
    const aside = container.querySelector<HTMLElement>(".settings-workspace-sidebar")!;
    const handle = within(aside).getByRole("separator");
    const style = document.createElement("style");
    style.textContent = fs.readFileSync(path.resolve(__dirname, "SettingsCenter.css"), "utf8");
    document.head.appendChild(style);
    try {
      settingsSidebarPointer(handle, "pointerdown", 290);
      settingsSidebarPointer(window, "pointermove", 0);
      expect(useAppStore.getState().leftSidebarWidth).toBe(240);
      expect(aside.hidden).toBe(false);
      settingsSidebarPointer(window, "pointermove", 900);
      expect(useAppStore.getState().leftSidebarWidth).toBe(520);
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("290");
      settingsSidebarPointer(window, "pointerup", 900);
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 600 });
      fireEvent(window, new Event("resize"));
      expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe(`${visibleLeftSidebarWidth(520, 600)}px`);
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("520");
      expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(520);
      window.innerWidth = 1280;
      fireEvent(window, new Event("resize"));
      expect(page.style.getPropertyValue("--settings-sidebar-width")).toBe("520px");
      // The resize handle lives inside the sidebar, so it must fill the resized track.
      expect(getComputedStyle(page).gridTemplateColumns).toBe("var(--settings-sidebar-width) minmax(0, 1fr)");
      expect(getComputedStyle(aside).width).toBe("100%");
      expect(getComputedStyle(aside).maxWidth || "none").toBe("none");
    } finally {
      style.remove();
      window.innerWidth = originalWidth;
    }
    await flushSettingsAct();
  });

  it("spaces the desktop settings search between Back to app and the scrolling navigation", async () => {
    const style = document.createElement("style");
    style.textContent = fs.readFileSync(path.resolve(__dirname, "SettingsCenter.css"), "utf8");
    document.head.appendChild(style);
    const root = document.documentElement;
    const windowType = root.dataset.minicodeWindowType;
    try {
      root.dataset.minicodeWindowType = "electron";
      const { container } = render(<SettingsCenter />);
      const back = screen.getByRole("link", { name: "返回应用" });
      const search = screen.getByRole("searchbox", { name: "搜索设置" }).parentElement!;
      const list = container.querySelector<HTMLElement>("[data-settings-nav-scroll-container]")!;
      expect(back.nextElementSibling).toBe(search);
      expect(search.parentElement?.nextElementSibling).toBe(list);
      expect(getComputedStyle(back).marginBottom).toBe("8px");
      expect(getComputedStyle(search).marginTop).toBe("8px");
      expect(getComputedStyle(search).marginBottom).toBe("8px");
      expect(getComputedStyle(list).paddingTop).toBe("4px");
      root.dataset.minicodeWindowType = "web";
      expect(getComputedStyle(search).marginBottom).toBe("0px");
    } finally {
      if (windowType === undefined) delete root.dataset.minicodeWindowType;
      else root.dataset.minicodeWindowType = windowType;
      style.remove();
    }
    await flushSettingsAct();
  });

  it("offers the full-page Back to app link outside the settings category list", async () => {
    useAppStore.setState({ settingsOpen: true, settingsTab: "general", draft: "Unsent chat" });
    const { container } = render(<SettingsCenter />);
    const nav = screen.getByRole("navigation", { name: "设置" });
    const back = within(nav).getByRole("link", { name: "返回应用" });
    expect(back.tabIndex).toBe(0);
    expect(back.closest("[data-settings-nav-scroll-container]")).toBeNull();
    expect(back.querySelector('[data-source-icon="arrow-left-lg-light-16"]')).toBeTruthy();
    expect(container.querySelector(".settings-panel-toolbar + .settings-center-main")).toBeTruthy();
    fireEvent.change(within(nav).getByRole("searchbox"), { target: { value: "通知" } });
    fireEvent.click(back);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, draft: "Unsent chat" });
    await flushSettingsAct();
  });

  it("positions the settings overlay full-width from left edge (left: 0) with no retired rail offset", async () => {
    const style = document.createElement("style");
    style.textContent = fs.readFileSync(path.resolve(__dirname, "../styles/ui-polish.css"), "utf8");
    document.head.appendChild(style);
    try {
      const rules = Array.from(style.sheet!.cssRules).filter((rule): rule is CSSStyleRule => "selectorText" in rule);
      const settingsRule = rules.find(rule => rule.selectorText === ".settings-workspace.settings-center");
      expect(settingsRule?.style.getPropertyValue("inset")).toContain("0");
      expect(settingsRule?.style.getPropertyValue("inset")).not.toContain("--desktop-rail-width");
      const nativeRule = rules.find(rule => rule.selectorText.includes('data-native-titlebar="true"]') && rule.selectorText.includes(".settings-workspace.settings-center"));
      expect(nativeRule?.style.getPropertyValue("inset")).toBe("0px");
    } finally {
      style.remove();
    }
    await flushSettingsAct();
  });

  it("allows nonmodal settings focus to reach the rail and preserves explicit navigation", async () => {
    useAppStore.setState({ settingsOpen: false, draft: "Retained workspace draft" });
    render(<><button onClick={() => useAppStore.getState().toggleSettings()}>Open settings</button>
      <button onClick={() => useAppStore.setState({ settingsOpen: false })}>Rail destination</button><SettingsCenter /></>);
    const opener = screen.getByRole("button", { name: "Open settings" });
    const rail = screen.getByRole("button", { name: "Rail destination" });
    opener.focus(); fireEvent.click(opener);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    rail.focus(); expect(document.activeElement).toBe(rail);
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    rail.dispatchEvent(tab); expect(tab.defaultPrevented).toBe(false);
    search.focus(); fireEvent.keyDown(search, { key: "Escape" });
    expect(useAppStore.getState().settingsOpen).toBe(false);
    fireEvent.click(opener);
    await waitFor(() => expect(document.activeElement).toBe(search));
    rail.focus(); fireEvent.click(rail);
    expect(document.activeElement).toBe(rail);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, draft: "Retained workspace draft" });
  });

  it("gives an actual nested settings dialog Escape priority before closing the nonmodal page", async () => {
    useAppStore.setState({ settingsTab: "shortcuts", draft: "Retained chat draft" });
    useAppStore.getState().setShortcutBinding("commandPalette", "");
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "全部重置为默认值" }));
    const dialog = await screen.findByRole("dialog", { name: "重置所有键盘快捷键？" });
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    cancel.focus(); fireEvent.keyDown(cancel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重置所有键盘快捷键？" })).toBeNull());
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, draft: "Retained chat draft" });
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    search.focus(); fireEvent.keyDown(search, { key: "Escape" });
    expect(useAppStore.getState().settingsOpen).toBe(false);
  });

  it.each([
    ["zh-CN", "搜索设置", "MiniCode 指令，个性化"],
    ["en-US", "Search settings", "MiniCode instructions, Personalization"],
  ] as const)("locates the %s local instruction entry without opening the editor", async (locale, searchLabel, resultLabel) => {
    render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    const search = screen.getByRole("searchbox", { name: searchLabel });
    fireEvent.change(search, { target: { value: "AGENTS.md" } });
    const result = screen.getByRole("button", { name: resultLabel, exact: true });
    if (locale === "zh-CN") fireEvent.click(result);
    else {
      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(result.getAttribute("data-highlighted")).toBe("true");
      fireEvent.keyDown(search, { key: "Enter" });
    }
    await waitFor(() => expect(document.activeElement?.id).toBe("personalization-codex-local-instructions"));
    const row = document.activeElement!;
    expect(row.getAttribute("data-settings-search-entry")).toBe(row.id);
    expect(row.classList.contains("settings-search-highlight")).toBe(true);
    expect(row.closest("section")?.classList.contains("settings-search-highlight")).toBe(false);
    expect(row.querySelector("button")).toBeTruthy();
    expect(document.getElementById("local-custom-instructions")).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/api/settings/personalization"))).toBe(false);
  });

  it.each([["true", "step-end"], ["false", "cubic-bezier(.23, 1, .32, 1)"]] as const)(
    "retains the 1400 ms row fill with reduced motion %s and cancels it on navigation",
    async (preference, easing) => {
      const previous = document.documentElement.dataset.reducedMotion;
      const cancel = vi.fn();
      const animate = vi.fn(() => ({ cancel }));
      const view = render(<SettingsCenter />);
      try {
        act(() => openSettings("personalization"));
        const edit = await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
        const row = edit.closest<HTMLElement>("[data-settings-search-entry]")!;
        Object.defineProperty(row, "animate", { configurable: true, value: animate });
        document.documentElement.dataset.reducedMotion = preference;
        act(() => publishSettingsDeepLink({ section: "personalization", hash: row.id }));
        await waitFor(() => expect(document.activeElement).toBe(row));
        const backgroundColor = expect.stringContaining("--color-background-attribution-highlight");
        expect(animate).toHaveBeenCalledWith([{ backgroundColor }, { backgroundColor, offset: .35, easing }, {}], 1400);
        expect(cancel).not.toHaveBeenCalled();
        act(() => openSettings("general"));
        await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        expect(row.classList.contains("settings-search-highlight")).toBe(false);
      } finally {
        view.unmount();
        if (previous === undefined) delete document.documentElement.dataset.reducedMotion;
        else document.documentElement.dataset.reducedMotion = previous;
      }
    },
  );

  it("reacquires a replaced search row on resize only until the user takes over", async () => {
    const OriginalObserver = globalThis.ResizeObserver;
    let resize: (() => void) | undefined;
    globalThis.ResizeObserver = class extends OriginalObserver {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        this.observe = element => {
          if (element.getAttribute("data-settings-tab") === "personalization") {
            resize = () => callback([], this);
            this.disconnect = () => { resize = undefined; };
          }
        };
      }
    };
    const view = render(<SettingsCenter />);
    try {
      act(() => openSettings("personalization"));
      const edit = await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
      const row = edit.closest<HTMLElement>("[data-settings-search-entry]")!;
      act(() => publishSettingsDeepLink({ section: "personalization", hash: row.id }));
      await waitFor(() => expect(document.activeElement).toBe(row));
      const next = row.cloneNode(true) as HTMLElement;
      next.classList.remove("settings-search-highlight");
      const animate = vi.fn();
      next.animate = animate;
      row.replaceWith(next);
      try {
        resize!();
        expect(document.activeElement === next).toBe(true);
        expect(row.classList.contains("settings-search-highlight")).toBe(false);
        expect(next.classList.contains("settings-search-highlight")).toBe(true);
        resize!();
        expect(animate).toHaveBeenCalledOnce();
        fireEvent.wheel(next);
        expect(resize).toBeUndefined();
      } finally {
        next.replaceWith(row);
      }
    } finally {
      view.unmount();
      globalThis.ResizeObserver = OriginalObserver;
    }
  });

  it("locates personalization hashes without invoking controls and consumes each local instructions link once", async () => {
    const request = vi.fn(async (_host: string, action: string) => {
      if (action === "read-memory") return { feature_enabled: true, memories: { generate_memories: true, use_memories: true } };
      if (action === "read-instructions") return { instructions: "# Original", path: "/fixture/AGENTS.md", exists: true };
      throw new Error(`Unexpected setting mutation: ${action}`);
    });
    settingsNativeOverride.api = { listHosts: async () => [{ id: "local", displayName: "Local", kind: "local" }], request };
    useAppStore.setState({ settingsTab: "personalization" });
    try {
      publishSettingsDeepLink({ section: "personalization", hash: "#personalization-codex-local-instructions" });
      render(<SettingsCenter />);
      await waitFor(() => expect(document.activeElement?.id).toBe("personalization-codex-local-instructions"));
      for (const id of ["personalization-enable-codex-memories", "personalization-tool-assisted-codex-memories", "personalization-reset-codex-memories"]) {
        act(() => publishSettingsDeepLink({ section: "personalization", hash: id }));
        await waitFor(() => expect(document.activeElement?.id).toBe(id));
        expect(document.activeElement?.classList.contains("settings-search-highlight")).toBe(true);
        expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
      }
      act(() => publishSettingsDeepLink({ section: "personalization", params: { instructions: "agents-md" } }));
      expect(request.mock.calls.map(([, action]) => action)).toEqual(["read-memory"]);
      const open = () => publishSettingsDeepLink({ section: "personalization", params: { instructions: "codex" } });
      act(open);
      const editor = await screen.findByRole("textbox", { name: "自定义指令" });
      expect(editor).toHaveProperty("value", "# Original");
      fireEvent.change(editor, { target: { value: "# Draft" } });
      act(open);
      expect(editor).toHaveProperty("value", "# Draft");
      fireEvent.change(editor, { target: { value: "# Original" } });
      fireEvent.click(document.querySelector(".personalization-back")!);
      expect(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBe(document.activeElement);
      act(open);
      expect(await screen.findByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "# Original");
      expect(request.mock.calls.map(([, action]) => action)).toEqual(["read-memory", "read-instructions", "read-instructions"]);
    } finally { settingsNativeOverride.api = null; }
  });

  it("guards sidebar, keyboard search and Back to app before leaving a dirty instructions page", async () => {
    const request = vi.fn(async (host: string, action: string) => {
      if (action === "read-memory") return memoryFixture.value;
      if (action === "read-instructions") return { instructions: host + " original", path: "/fixture/AGENTS.md", exists: true };
      throw new Error("Unexpected instruction mutation");
    });
    settingsNativeOverride.api = { listHosts: async () => [{ id: "local", displayName: "Local", kind: "local" }], request };
    useAppStore.setState({ settingsTab: "personalization", draft: "chat draft" });
    try {
      render(<SettingsCenter />);
      const open = async () => {
        fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
        const editor = await screen.findByRole("textbox", { name: "自定义指令" });
        expect(editor).toHaveProperty("value", "local original");
        fireEvent.change(editor, { target: { value: "pending instructions" } });
        return editor;
      };
      const decide = async (choice: "放弃更改" | "继续编辑") => {
        const dialog = await screen.findByRole("dialog", { name: "放弃更改？" });
        expect(useAppStore.getState()).toMatchObject({ settingsTab: "personalization", settingsOpen: true });
        fireEvent.click(within(dialog).getByRole("button", { name: choice }));
        await waitFor(() => expect(dialog.isConnected).toBe(false));
      };
      const editor = await open();
      fireEvent.click(screen.getByRole("button", { name: "常规", exact: true }));
      await decide("继续编辑");
      expect(editor).toHaveProperty("value", "pending instructions");
      expect(editor.isConnected).toBe(true);
      fireEvent.keyDown(editor, { key: "f", metaKey: true });
      const search = screen.getByRole("searchbox", { name: "搜索设置" });
      expect(document.activeElement).toBe(search);
      fireEvent.change(search, { target: { value: "AGENTS.md" } });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "Enter" });
      await decide("放弃更改");
      await waitFor(() => expect(document.activeElement?.id).toBe("personalization-codex-local-instructions"));
      expect(document.activeElement?.classList.contains("settings-search-highlight")).toBe(true);
      expect(editor.isConnected).toBe(false);
      await open();
      fireEvent.click(screen.getByRole("link", { name: "返回应用" }));
      await decide("放弃更改");
      await waitFor(() => expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, draft: "chat draft" }));
      expect(request.mock.calls.some(([, action]) => action === "update-instructions")).toBe(false);
    } finally { settingsNativeOverride.api = null; }
  });

  it("uses the live instructions dialog for global routes and accepts only its original destination", async () => {
    const request = vi.fn(async (_host: string, action: string) => {
      if (action === "read-memory") return memoryFixture.value;
      if (action === "read-instructions") return { instructions: "original", path: "/fixture/AGENTS.md", exists: true };
      throw new Error("Unexpected instruction mutation");
    });
    settingsNativeOverride.api = { listHosts: async () => [{ id: "local", displayName: "Local", kind: "local" }], request };
    useAppStore.setState({ settingsTab: "personalization" });
    try {
      const view = render(<SettingsCenter />);
      fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
      const editor = await screen.findByRole("textbox", { name: "自定义指令" });
      fireEvent.change(editor, { target: { value: "keep my draft" } });
      act(() => {
        openSettings();
        openSettings("personalization", { deepLink: { params: { instructions: "codex" } } });
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      act(() => openSettings("general", { query: "cancelled" }));
      const dialog = await screen.findByRole("dialog", { name: "放弃更改？" });
      expect(useAppStore.getState().settingsTab).toBe("personalization");
      fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
      await waitFor(() => expect(dialog.isConnected).toBe(false));
      expect(screen.getByRole("searchbox", { name: "搜索设置" })).toHaveProperty("value", "");
      expect(editor).toHaveProperty("value", "keep my draft");
      act(() => {
        openSettings("shortcuts");
        openSettings("general");
      });
      const discard = await screen.findByRole("dialog", { name: "放弃更改？" });
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      fireEvent.click(within(discard).getByRole("button", { name: "放弃更改" }));
      await waitFor(() => expect(useAppStore.getState().settingsTab).toBe("shortcuts"));
      expect(editor.isConnected).toBe(false);
      act(() => openSettings("personalization"));
      expect(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBeTruthy();
      expect(request.mock.calls.some(([, action]) => action === "update-instructions")).toBe(false);
      view.unmount();
      act(() => openSettings("general"));
      expect(useAppStore.getState().settingsTab).toBe("general");
    } finally { settingsNativeOverride.api = null; }
  });

  it("saves instructions from settings search without consuming modified Enter or navigating during the write", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const request = vi.fn(async (_host: string, action: string, _body?: unknown) => {
      if (action === "read-memory") return memoryFixture.value;
      if (action === "update-instructions") return pending;
      return { instructions: "original", path: "/fixture/AGENTS.md", exists: true };
    });
    settingsNativeOverride.api = { listHosts: async () => [{ id: "local", displayName: "Local", kind: "local" }], request };
    useAppStore.setState({ settingsTab: "personalization" });
    try {
      render(<SettingsCenter />);
      fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
      const editor = await screen.findByRole("textbox", { name: "自定义指令" });
      fireEvent.change(editor, { target: { value: "saved from search" } });
      const search = screen.getByRole("searchbox", { name: "搜索设置" });
      search.focus();
      fireEvent.keyDown(search, { key: "Enter", ctrlKey: true });
      fireEvent.keyDown(search, { key: "s", metaKey: true, shiftKey: true });
      fireEvent.keyDown(search, { key: "s", ctrlKey: true, isComposing: true });
      const writes = () => request.mock.calls.filter(([, action]) => action === "update-instructions");
      expect(writes()).toEqual([]);
      expect(fireEvent.keyDown(search, { key: "s", metaKey: true })).toBe(false);
      fireEvent.keyDown(search, { key: "s", metaKey: true });
      fireEvent.click(screen.getByRole("button", { name: "常规", exact: true }));
      fireEvent.click(screen.getByRole("link", { name: "返回应用" }));
      expect(writes()).toEqual([["local", "update-instructions", { instructions: "saved from search" }]]);
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "personalization" });
      expect(screen.queryByRole("dialog", { name: "放弃更改？" })).toBeNull();
      expect(editor).toHaveProperty("disabled", true);
      await act(async () => { finish(); await pending; });
      expect(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBe(document.activeElement);
    } finally { settingsNativeOverride.api = null; }
  });

  it("opens the local instructions page and returns only after the actual save completes", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/settings/personalization") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({
          instructions: body.instructions,
          path: "C:\\Users\\ago\\.minicode\\AGENTS.md",
          exists: true,
          max_bytes: 32768,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/api/settings/personalization")) {
        return new Response(JSON.stringify({
          instructions: "复用现有结构",
          path: "C:\\Users\\ago\\.minicode\\AGENTS.md",
          exists: true,
          max_bytes: 32768,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/api/guidelines")) {
        return new Response(JSON.stringify({
          blocks: [
            { path: "C:\\Users\\ago\\.minicode\\AGENTS.md", scope: "C:\\Users\\ago", source_kind: "user_memory", label: "User Agent Instructions" },
            { path: "C:\\Desktop\\MiniCode\\AGENTS.md", scope: "C:\\Desktop\\MiniCode", source_kind: "agent_instruction", label: "Agent Instructions" },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "个性化" }));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));

    const editor = await screen.findByRole("textbox", { name: "自定义指令" }) as HTMLTextAreaElement;
    expect(editor.value).toBe("复用现有结构");

    fireEvent.change(editor, { target: { value: "复用现有结构\n统一运行测试" } });
    act(() => navigatePageHistory(-1));
    const confirm = await screen.findByRole("dialog", { name: "放弃更改？" });
    expect(confirm.textContent).toContain("你有未保存的更改。如果现在退出，更改将会丢失。");
    expect(within(confirm).getByRole("button", { name: "放弃更改" })).toBeTruthy();
    act(() => navigatePageHistory(-1));
    expect(screen.getAllByRole("dialog", { name: "放弃更改？" })).toHaveLength(1);
    fireEvent.click(within(confirm).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "放弃更改？" })).toBeNull());
    expect(editor.value).toBe("复用现有结构\n统一运行测试");
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "personalization" });
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "PUT")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      const put = fetchMock.mock.calls.find((call) => call[1]?.method === "PUT");
      expect(put).toBeTruthy();
      expect(JSON.parse(String(put?.[1]?.body)).instructions).toBe("复用现有结构\n统一运行测试");
    });
    expect(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "自定义指令" })).toBeNull();
  });

  it("saves host memory preferences while preserving the existing task's mode", async () => {
    useAppStore.setState({ conversationId: "conv-memory", conversations: [{ id: "conv-memory", title: "Memory", updatedAt: "", memoryMode: "enabled", memoryPolluted: false }] });
    render(<SettingsCenter />); fireEvent.click(screen.getByRole("button", { name: "个性化" }));
    const toggle = await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });
    expect(toggle.getAttribute("aria-checked")).toBe("true"); fireEvent.click(toggle);
    await waitFor(() => expect(memoryFixture.calls).toContainEqual({ url: "http://test.local/api/settings/memory", body: { enabled: false } }));
    expect(useAppStore.getState().conversations[0].memoryMode).toBe("enabled");
    expect(awaitCommandResultMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.memory_mode.set" }));
  });

  it("uses the desktop page heading without adding a subtitle or composer permission controls", async () => {
    render(<SettingsCenter />);

    expect(screen.getByRole("heading", { name: "常规", level: 1 })).toBeTruthy();
    expect(screen.queryByText("设置工作方式、消息跟进、过程展示与内容加载。")).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "默认运行权限" })).toBeNull();
    expect(screen.queryByText("当前模型")).toBeNull();
    expect(screen.queryByRole("radio", { name: "使用自动审核" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "使用规划模式" })).toBeNull();
    await flushSettingsAct();
  });

  it("opens the dedicated Source import navigation and preserves the existing workspace draft and settings pages", async () => {
    useAppStore.setState({ workingDirectory: "C:/existing-project", recentWorkspaces: [], draft: "Unsaved workspace draft" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/api/settings/import/detect") return Response.json({ detection_id: "general-import", items: [{
        id: "general-skill", provider_id: "claude", item_type: "skills", title: "source-skill",
        source_path: "C:/source/.claude/skills/source-skill", target_path: "C:/target/skills/source-skill", workspace_root: "", supported: true, reason: "",
      }], issues: [] });
      if (url.pathname === "/api/settings/import" && init?.method === "GET") return Response.json({
        providers: [{ id: "claude", name: "Claude Code" }], history: [], sync: { enabled: false, item_types: ["skills"] }, connected_provider_ids: [], item_types: ["skills"], running_import: null,
      });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<SettingsCenter />);
    const navigation = screen.getByRole("navigation", { name: "设置" });
    const navigationList = navigation.querySelector<HTMLElement>("[data-settings-nav-scroll-container]")!;
    const labels = within(navigationList).getAllByRole("button").map(button => button.textContent);
    expect(labels.slice(0, 3)).toEqual(["常规", "外观", "通知"]);
    expect(labels).toContain("导入");
    expect(labels).toEqual(expect.arrayContaining(["已归档的聊天", "迷你界面和智能伙伴", "键盘快捷键", "Worktrees"]));
    expect(labels).not.toContain("已归档聊天");
    expect(labels).not.toContain("Mini 与宠物");
    expect(labels).not.toContain("快捷键");
    expect(labels).not.toContain("工作树");
    expect(screen.queryByText("从其他 AI 应用导入")).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => new URL(String(input)).pathname.startsWith("/api/settings/import"))).toBe(false);
    expect(within(navigation).getByRole("button", { name: "连接", exact: true })).toBeTruthy();
    fireEvent.click(within(navigation).getByRole("button", { name: "导入", exact: true }));
    expect(useAppStore.getState().settingsTab).toBe("import");
    expect(screen.getByRole("heading", { name: "导入", exact: true })).toBeTruthy();
    const importPage = document.querySelector('[data-settings-tab="import"]');
    fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入", exact: true }));
    expect(screen.getByRole("switch", { name: "Claude Code" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(screen.getByRole("dialog", { name: "选择要导入的内容" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/api/settings/import" && init?.method === "POST")).toBe(false);
    fireEvent.click(within(navigation).getByRole("button", { name: "常规", exact: true }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "自动同步" } });
    fireEvent.click(within(navigation).getByRole("button", { name: "自动同步，导入" }));
    expect(useAppStore.getState().settingsTab).toBe("import");
    expect(document.querySelector('[data-settings-tab="import"]')).toBe(importPage);
    fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入" }));
    expect(screen.getByRole("dialog", { name: "从其他 AI 应用导入" })).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "" } });
    fireEvent.click(within(navigation).getByRole("button", { name: "常规", exact: true }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "搜索设置" }), { key: "Escape" });
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, workingDirectory: "C:/existing-project", draft: "Unsaved workspace draft" });
  });

  it("keeps unsupported selectors out of General and preserves stored media preferences", async () => {
    useAppStore.setState({ remoteImagePolicy: "block", allowedRemoteImageDomains: ["images.example.com"] });
    render(<SettingsCenter />);

    expect(screen.queryByRole("button", { name: "对话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "协作" })).toBeNull();
    expect(screen.queryByRole("button", { name: "代码" })).toBeNull();
    expect(screen.queryByRole("button", { name: "详细" })).toBeNull();

    expect(screen.queryByText("高级")).toBeNull();
    expect(screen.queryByRole("button", { name: /远程 Markdown 图片/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "清除列表" })).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ remoteImagePolicy: "block", allowedRemoteImageDomains: ["images.example.com"] });
    await flushSettingsAct();
  });

  it("resets the shortcuts scroller only when the section or trimmed query changes", async () => {
    useAppStore.setState({ settingsTab: "shortcuts" });
    const { container } = render(<SettingsCenter />);
    const panel = container.querySelector<HTMLElement>(".settings-center-main")!;
    const search = await screen.findByPlaceholderText("搜索快捷键");
    const section = screen.getByTestId("shortcuts-group-tab-navigation");
    panel.scrollTop = 320;
    fireEvent.click(section);
    expect(panel.scrollTop).toBe(0);
    panel.scrollTop = 140;
    fireEvent.click(section);
    expect(panel.scrollTop).toBe(140);
    fireEvent.change(search, { target: { value: "导航" } });
    expect(panel.scrollTop).toBe(0);
    panel.scrollTop = 40;
    fireEvent.change(search, { target: { value: " 导航 " } });
    expect(panel.scrollTop).toBe(40);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(panel.scrollTop).toBe(0);
    expect(section.getAttribute("aria-pressed")).toBe("true");
    expect(useAppStore.getState().settingsOpen).toBe(true);
    fireEvent.change(search, { target: { value: "tabs" } });
    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(document.activeElement).toBe(search);
    expect(search).toHaveProperty("value", "");
  });

  it("filters the existing shortcut list", async () => {
    useAppStore.setState({ appMode: "code" });
    render(<SettingsCenter />);

    fireEvent.click(screen.getByRole("button", { name: "键盘快捷键" }));
    const search = await screen.findByRole("textbox", { name: "搜索键盘快捷键" });
    fireEvent.change(search, { target: { value: "terminal" } });

    expect(screen.getByText("打开终端")).toBeTruthy();
    expect(within(document.querySelector<HTMLElement>('[data-settings-tab="shortcuts"]')!).queryByText("发送消息")).toBeNull();
    expect(within(screen.getByText("打开终端").closest(".settings-shortcut-row") as HTMLElement).getByText("Ctrl+`")).toBeTruthy();
    fireEvent.change(search, { target: { value: "Ctrl+`" } });
    expect(screen.getByRole("button", { name: "编辑 打开终端" })).toBeTruthy();
    fireEvent.change(search, { target: { value: "工作区" } });
    expect(screen.getByRole("button", { name: "编辑 全局搜索" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "编辑 搜索项目内容" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "编辑 打开终端" })).toBeNull();
  });

  it("persists code sizing and reduced-motion preferences with real consumers", async () => {
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "外观" }));
    fireEvent.click(document.querySelector<HTMLElement>('[data-settings-tab="appearance"] .settings-appearance-advanced-trigger')!);

    fireEvent.change(screen.getByRole("spinbutton", { name: "代码字体大小" }), { target: { value: "16" } });
    fireEvent.blur(screen.getByRole("spinbutton", { name: "代码字体大小" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "减少动态效果" })).getByRole("radio", { name: "开启" }));

    expect(useAppStore.getState().codeTextScale).toBe(16 / 12);
    expect(document.documentElement.style.getPropertyValue("--code-text-scale")).toBe(String(16 / 12));
    expect(useAppStore.getState().reducedMotion).toBe(true);
    expect(document.documentElement.getAttribute("data-reduced-motion")).toBe("true");
    await flushSettingsAct();
  });

  it("changes the composer send shortcut and running-turn follow-up behavior", async () => {
    render(<SettingsCenter />);

    fireEvent.click(screen.getByRole("button", { name: /^发送消息，当前：/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "始终按 Ctrl + Enter" }));
    fireEvent.click(screen.getByRole("button", { name: "引导" }));

    expect(useAppStore.getState().sendShortcut).toBe("mod-enter");
    expect(useAppStore.getState().followUpBehavior).toBe("steer");
    await flushSettingsAct();
  });

  it("records shortcut edits, cancels a reassignment, deletes bindings, and restores the actual defaults", async () => {
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "键盘快捷键" }));
    expect(screen.queryByRole("button", { name: "全部重置为默认值" })).toBeNull();

    expect(screen.getAllByRole("button", { name: "编辑 命令面板" })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "编辑 命令面板" })[0]);
    const commandCapture = screen.getByRole("textbox", { name: "编辑 命令面板" });
    expect(commandCapture).toHaveProperty("readOnly", true);
    fireEvent.keyDown(commandCapture, { key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+Shift+K", "Mod+Shift+P"]);

    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    const reassignment = await screen.findByRole("dialog", { name: "重新分配 Ctrl+Shift+K" });
    expect(reassignment.querySelector("kbd")?.textContent).toBe("Ctrl+Shift+K");
    expect(within(reassignment).getByText("原命令", { exact: true }).nextElementSibling?.textContent).toBe("命令面板");
    expect(within(reassignment).getByText("新命令", { exact: true }).nextElementSibling?.textContent).toBe("设置");
    expect(document.activeElement).toBe(within(reassignment).getByRole("button", { name: "取消", exact: true }));
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+Shift+K", "Mod+Shift+P"]);
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma"]);

    fireEvent.click(within(reassignment).getByRole("button", { name: "取消", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重新分配 Ctrl+Shift+K" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "编辑 设置" })));
    expect(screen.queryByRole("textbox", { name: "编辑 设置" })).toBeNull();
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+Shift+K", "Mod+Shift+P"]);
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma"]);
    fireEvent.click(screen.getAllByRole("button", { name: "删除 命令面板 快捷键" })[0]);
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+Shift+P"]);
    fireEvent.click(screen.getAllByRole("button", { name: "删除 命令面板 快捷键" })[0]);
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual([]);
    expect(screen.queryByRole("button", { name: "删除 命令面板 快捷键" })).toBeNull();
    expect(within(screen.getByText("命令面板").closest(".settings-shortcut-row") as HTMLElement).getByText("未分配")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "全部重置为默认值" }));
    const confirmation = await screen.findByRole("dialog", { name: "重置所有键盘快捷键？" });
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual([]);
    fireEvent.click(within(confirmation).getByRole("button", { name: "全部重置" }));
    await waitFor(() => expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+K", "Mod+Shift+P"]));
    expect(screen.queryByRole("button", { name: "全部重置为默认值" })).toBeNull();
  });

  it("closes settings with Escape after a disabled control releases focus to the document", async () => {
    useAppStore.setState({ draft: "Keep the current chat draft", rightPanelOpen: true, rightStackTab: "terminal" });
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "键盘快捷键" }));
    fireEvent.click(screen.getByRole("button", { name: "删除 打开终端 快捷键" }));
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, rightPanelOpen: true,
      rightStackTab: "terminal", draft: "Keep the current chat draft" });
    await flushSettingsAct();
  });

  it("finds setting pages by their actual controls", async () => {
    render(<SettingsCenter />);

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "下载" } });

    expect(screen.getByRole("heading", { name: "常规", level: 1 })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "浏览数据，浏览器" }));

    expect(screen.getByRole("heading", { name: "浏览器", level: 1 })).toBeTruthy();
    expect(document.querySelectorAll("button[data-settings-panel]")).toHaveLength(0);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "浏览器" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "模型" })).toBeNull();
    await flushSettingsAct();
  });

  it("returns browser search destinations to their owning settings page from a nested detail", async () => {
    useAppStore.setState({ browserSettingsSection: "history", draft: "Unsent browser search draft" });
    render(<SettingsCenter />);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "浏览数据" } });
    fireEvent.click(screen.getByRole("button", { name: "浏览数据，浏览器" }));
    await screen.findByRole("heading", { name: "浏览器", level: 1 });
    expect(useAppStore.getState()).toMatchObject({ settingsTab: "browser", browserSettingsSection: "general", draft: "Unsent browser search draft" });
  });

  it("ends shortcut recording when its page is hidden or settings is closed", async () => {
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "键盘快捷键" }));
    fireEvent.click(screen.getAllByRole("button", { name: "编辑 命令面板" })[0]);
    expect(screen.getByRole("textbox", { name: "编辑 命令面板" }).getAttribute("data-shortcut-recording")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "外观" }));
    expect(document.querySelector('[data-shortcut-recording="true"]')).toBeNull();
    fireEvent.keyDown(window, { key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+K", "Mod+Shift+P"]);
    fireEvent.click(screen.getByRole("button", { name: "键盘快捷键" }));
    fireEvent.click(screen.getAllByRole("button", { name: "编辑 命令面板" })[0]);
    fireEvent.keyDown(screen.getByRole("main", { name: "设置" }), { key: "Escape" });
    expect(document.querySelector('[data-shortcut-recording="true"]')).toBeNull();
    fireEvent.keyDown(window, { key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+K", "Mod+Shift+P"]);
    await flushSettingsAct();
  });

  it("keeps a scoped configuration draft across pages and returning to the app", async () => {
    useAppStore.setState({ conversationId: "draft-owner", workingDirectory: "C:/draft-project", isConnected: true });
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "插件", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加 MCP 服务器" }));
    fireEvent.change(await screen.findByLabelText("服务名称"), { target: { value: "未保存的服务" } });
    fireEvent.change(screen.getByLabelText("启动命令"), { target: { value: "npx" } });
    fireEvent.click(screen.getByRole("button", { name: "外观" }));
    fireEvent.keyDown(screen.getByRole("main", { name: "设置" }), { key: "Escape" });
    expect(screen.queryByRole("main", { name: "设置" })).toBeNull();
    act(() => useAppStore.setState({ settingsOpen: true, settingsTab: "connectors" }));
    expect(screen.getByLabelText("服务名称")).toHaveProperty("value", "未保存的服务");
    expect(screen.getByLabelText("启动命令")).toHaveProperty("value", "npx");
    await flushSettingsAct();
  });

  it("preserves a model draft if the reopen refresh fails", async () => {
    useAppStore.setState({ settingsTab: "provider" });
    render(<SettingsCenter />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑 DeepSeek" }));
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "unsaved-credential" } });
    fireEvent.keyDown(screen.getByRole("main", { name: "模型与账号" }), { key: "Escape" });
    fetchLLMSettingsMock.mockRejectedValueOnce(new Error("refresh offline"));
    act(() => useAppStore.getState().openModelsAccounts());
    expect(await screen.findByText("模型设置刷新失败，编辑草稿已保留")).toBeTruthy();
    expect(screen.getByLabelText("API 密钥")).toHaveProperty("value", "unsaved-credential");
    await flushSettingsAct();
  });

  it.each(["resolved", "rejected"] as const)("keeps a saved provider authoritative when an older reopen GET is %s", async outcome => {
    const initial = await fetchLLMSettingsMock() as LLMSettingsPayload;
    fetchLLMSettingsMock.mockClear();
    const saved: LLMSettingsPayload = { ...initial,
      custom: { ...initial.custom, display_name: "Saved gateway" },
      provider_history: initial.provider_history?.map(entry => entry.provider_id === "deepseek"
        ? { ...entry, display_name: "Saved gateway" } : entry),
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT") return Response.json(saved);
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ settingsTab: "provider" });
    render(<SettingsCenter />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑 DeepSeek" }));
    fireEvent.keyDown(screen.getByRole("main", { name: "模型与账号" }), { key: "Escape" });

    let resolveRead!: (payload: LLMSettingsPayload) => void;
    let rejectRead!: (reason: Error) => void;
    const pendingRead = new Promise<LLMSettingsPayload>((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
    fetchLLMSettingsMock.mockReturnValueOnce(pendingRead);
    act(() => useAppStore.getState().openModelsAccounts());
    await waitFor(() => expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByLabelText("提供商显示名称"), { target: { value: "Saved gateway" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("button", { name: "编辑 Saved gateway" });
    const saveCall = fetchMock.mock.calls.find(([input, init]) => new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT")!;
    expect(JSON.parse(String(saveCall[1]!.body)).custom.display_name).toBe("Saved gateway");
    // A provider profile can be saved while the composer is still a blank
    // draft. There is no durable conversation to apply an override to yet.
    expect(awaitCommandResultMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "llm.config.set", source: "settings.provider.save" }));

    await act(async () => {
      if (outcome === "resolved") resolveRead(initial);
      else rejectRead(new Error("late stale read failed"));
      await pendingRead.catch(() => undefined);
    });
    expect(screen.getByRole("button", { name: "编辑 Saved gateway" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "编辑 DeepSeek" })).toBeNull();
    expect(screen.queryByText("模型设置刷新失败，编辑草稿已保留")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "编辑 Saved gateway" }));
    expect(screen.getByLabelText("提供商显示名称")).toHaveProperty("value", "Saved gateway");
    fireEvent.click(screen.getByRole("button", { name: "返回提供商列表" }));

    const external: LLMSettingsPayload = { ...saved,
      custom: { ...saved.custom, display_name: "Fresh external gateway" },
      provider_history: saved.provider_history?.map(entry => entry.provider_id === "deepseek"
        ? { ...entry, display_name: "Fresh external gateway" } : entry),
    };
    fireEvent.keyDown(screen.getByRole("main", { name: "模型与账号" }), { key: "Escape" });
    fetchLLMSettingsMock.mockResolvedValueOnce(external);
    act(() => useAppStore.getState().openModelsAccounts());
    await screen.findByRole("button", { name: "编辑 Fresh external gateway" });
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  });

  it.each([
    { locale: "zh-CN", searchLabel: "搜索设置", panel: "常规", followUp: "后续消息处理方式", plain: "纯文本编辑器", sleep: "运行时防止系统休眠" },
    { locale: "en-US", searchLabel: "Search settings", panel: "General", followUp: "Follow-up behavior", plain: "Plain text composer", sleep: "Prevent sleep while running" },
  ] as const)("finds and focuses current General control titles in $locale", async ({ locale, searchLabel, panel, followUp, plain, sleep }) => {
    desktopModeMock.mockReturnValue(true);
    desktopPreferences.value = {
      defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system", terminalShell: "shell", localeOverride: locale,
      confirmBeforeClose: "never", showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 0, localHistoryCompression: false,
      turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true,
      notificationSound: "default", preventSleepWhileRunning: false, composerPlainTextMode: false,
    };
    useAppStore.setState({ draft: "Unsent general search draft", followUpBehavior: "queue", composerPlainTextMode: false });
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    const search = screen.getByRole("searchbox", { name: searchLabel });
    for (const title of [followUp, plain, sleep]) {
      fireEvent.change(search, { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? `${title}，${panel}` : `${title}, ${panel}`, exact: true }));
      const control = title === followUp
        ? screen.getByRole("button", { name: locale === "zh-CN" ? "排队" : "Queue" })
        : screen.getByRole("switch", { name: title });
      await waitFor(() => expect(document.activeElement).toBe(control));
      expect(search).toHaveProperty("value", title);
    }
    expect(useAppStore.getState()).toMatchObject({ draft: "Unsent general search draft", followUpBehavior: "queue", composerPlainTextMode: false });
    view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    await flushSettingsAct();
  });

  it("gates General plugin search on apps while keeping disabled plugins discoverable", async () => {
    desktopModeMock.mockReturnValue(true);
    const previousPreferences = desktopPreferences.value;
    desktopPreferences.value = {
      enabledReasoningEfforts: [], defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system",
      terminalShell: "shell", localeOverride: "zh-CN", systemLocale: "zh-CN", confirmBeforeClose: "never",
      showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 0,
      turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true, notificationSound: "default",
    };
    pluginsFeature.appsEnabled = false;
    try {
      const view = render(<SettingsCenter />);
      const search = () => fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "插件" } });
      search();
      expect(screen.queryByRole("button", { name: "插件，常规", exact: true })).toBeNull();
      expect(view.container.querySelector("#general-plugins")).toBeNull();
      pluginsFeature.appsEnabled = true;
      pluginsFeature.enabled = false;
      view.rerender(<SettingsCenter key="apps-enabled" />);
      search();
      fireEvent.click(screen.getByRole("button", { name: "插件，常规", exact: true }));
      const row = await waitFor(() => {
        const target = view.container.querySelector<HTMLElement>("#general-plugins");
        expect(target).not.toBeNull();
        expect(document.activeElement).toBe(target);
        return target!;
      });
      expect(within(row).getByRole("switch", { name: "切换插件", checked: false })).toHaveProperty("disabled", false);
    } finally {
      desktopModeMock.mockReturnValue(false);
      desktopPreferences.value = previousPreferences;
      pluginsFeature.enabled = true;
      pluginsFeature.appsEnabled = true;
    }
    await flushSettingsAct();
  });

  it("only offers compression search when the host supplies a value, including a managed false", async () => {
    desktopModeMock.mockReturnValue(true);
    const previousPreferences = desktopPreferences.value;
    desktopPreferences.value = {
      enabledReasoningEfforts: [], defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system",
      terminalShell: "shell", localeOverride: "zh-CN", systemLocale: "zh-CN", confirmBeforeClose: "never",
      showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 0,
      turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true, notificationSound: "default",
    };
    try {
      const view = render(<SettingsCenter />);
      const title = "压缩本地保存的聊天历史记录";
      const search = screen.getByRole("searchbox", { name: "搜索设置" });
      fireEvent.change(search, { target: { value: title } });
      expect(view.container.querySelector(".settings-search-result")).toBeNull();
      expect(view.container.querySelector("#general-rollout-compression")).toBeNull();
      desktopPreferences.value = { ...desktopPreferences.value, localHistoryCompression: false, localHistoryCompressionLocked: true };
      view.rerender(<SettingsCenter key="managed" />);
      fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "压缩本地" } });
      fireEvent.click(screen.getByRole("button", { name: "压缩本地保存的聊天历史记录，常规" }));
      const row = await waitFor(() => {
        const target = view.container.querySelector<HTMLElement>("#general-rollout-compression");
        expect(target).not.toBeNull();
        expect(document.activeElement).toBe(target);
        return target!;
      });
      expect(within(row).getByRole("switch", { name: title })).toHaveProperty("disabled", true);
    } finally {
      desktopModeMock.mockReturnValue(false);
      desktopPreferences.value = previousPreferences;
    }
    await flushSettingsAct();
  });

  it("focuses the declared Persistent row independently of the ordinary reasoning-level dropdown", async () => {
    desktopModeMock.mockReturnValue(true);
    const previousPreferences = desktopPreferences.value;
    const previousModelOptions = useAppStore.getState().availableModelOptions;
    desktopPreferences.value = {
      enabledReasoningEfforts: ["persistent"], defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system",
      terminalShell: "shell", localeOverride: "zh-CN", systemLocale: "zh-CN", confirmBeforeClose: "never",
      showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 0, localHistoryCompression: false,
      turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true, notificationSound: "default",
    };
    useAppStore.setState({ availableModelOptions: [{ model: "fixture", reasoningEffortLevels: ["persistent"], defaultReasoningEffort: "persistent" }] });
    try {
      const { container } = render(<SettingsCenter />);
      const search = screen.getByRole("searchbox", { name: "搜索设置" });
      fireEvent.change(search, { target: { value: "可用推理级别" } });
      expect(container.querySelectorAll(".settings-search-result")).toHaveLength(0);
      fireEvent.change(search, { target: { value: "Persistent 模式" } });
      fireEvent.click(screen.getByRole("button", { name: "Persistent 模式，常规" }));
      const persistent = container.querySelector<HTMLElement>("#general-persistent-mode")!;
      await waitFor(() => {
        expect(persistent.classList.contains("settings-search-highlight")).toBe(true);
        expect(document.activeElement).toBe(persistent);
      });
      expect(within(persistent).getByRole("switch", { name: "Persistent 模式" })).toHaveProperty("disabled", true);
      fireEvent.change(search, { target: { value: "可用推理级别" } });

      act(() => useAppStore.setState({ availableModelOptions: [{ model: "fixture", reasoningEffortLevels: ["low", "persistent"], defaultReasoningEffort: "low" }] }));
      const result = await waitFor(() => {
        const match = container.querySelector<HTMLButtonElement>(".settings-search-result");
        expect(match?.textContent).toContain("可用推理级别");
        return match!;
      });
      fireEvent.click(result);
      const generalPane = container.querySelector<HTMLElement>('[data-settings-tab="general"]')!;
      const row = generalPane.querySelector<HTMLElement>('#general-available-reasoning-efforts')!;
      await waitFor(() => {
        expect(row.classList.contains("settings-search-highlight")).toBe(true);
        expect(document.activeElement).toBe(row);
      });
      expect(within(row).getByRole("button", { name: /^可用推理级别，当前：/ })).toBeTruthy();
      act(() => useAppStore.setState({ availableModelOptions: [] }));
      fireEvent.change(search, { target: { value: "Persistent 模式" } });
      expect(container.querySelectorAll(".settings-search-result")).toHaveLength(0);
      expect(container.querySelector("#general-persistent-mode")).toBeNull();
    } finally {
      desktopModeMock.mockReturnValue(false);
      desktopPreferences.value = previousPreferences;
      act(() => useAppStore.setState({ availableModelOptions: previousModelOptions }));
    }
    await flushSettingsAct();
  });

  it("focuses registered appearance rows without activating their switches or radios", async () => {
    render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    for (const [title, id, role] of [
      ["拼写检查", "general-composer-spell-check", "switch"],
      ["差异标记", "appearance-diff-markers", "radiogroup"],
      ["分别设置浅色和深色模式", "appearance-separate-modes", "switch"],
    ] as const) {
      fireEvent.change(search, { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: title + "，外观" }));
      const control = await screen.findByRole(role, { name: title });
      const row = control.closest<HTMLElement>(".settings-row")!;
      expect(row.id).toBe(id);
      expect(row.dataset.settingsSearchEntry).toBe(id);
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(row.classList.contains("settings-search-highlight")).toBe(true);
      if (role === "switch") expect(control.getAttribute("aria-checked")).toBe(title === "拼写检查" ? "true" : "false");
      else expect(within(control).getByRole("radio", { name: "颜色", checked: true })).toBeTruthy();
    }
  });

  it("finds reduced motion by an animation synonym and focuses the real option", async () => {
    render(<SettingsCenter />);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "减少动画" } });
    fireEvent.click(screen.getByRole("button", { name: "减少动态效果，外观" }));
    expect(screen.getByRole("heading", { name: "外观", level: 1 })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(screen.getByRole("radiogroup", { name: "减少动态效果" })).getByRole("radio", { name: "系统" })));
  });

  it("retains individual settings destinations on the same page and restores categories after clearing", async () => {
    useAppStore.setState({ draft: "Keep this unsent settings draft" });
    render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    const navigation = screen.getByRole("navigation", { name: "设置" });
    fireEvent.change(search, { target: { value: "外观" } });
    const page = within(navigation).getByRole("button", { name: "外观", exact: true });
    expect(page.querySelector(".settings-center-tab-icon")).toBeTruthy();
    expect(page.querySelector(".settings-search-result-panel")).toBeNull();
    expect(document.querySelectorAll("button[data-settings-panel]")).toHaveLength(0);
    fireEvent.change(search, { target: { value: "字号" } });
    const destination = within(navigation).getByRole("button", { name: "界面字号，外观", exact: true });
    expect(within(navigation.querySelector<HTMLElement>("[data-settings-nav-scroll-container]")!).getAllByRole("button")).toHaveLength(2);
    expect(destination.querySelector(".settings-search-result-panel")?.textContent).toBe("外观");
    expect(within(navigation).queryByText("调整 MiniCode 的基础字号")).toBeNull();
    fireEvent.click(destination);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("spinbutton", { name: "界面字号" })));
    const codeSize = within(navigation).getByRole("button", { name: "代码字体大小，外观", exact: true });
    expect(codeSize.id).not.toBe(destination.id);
    fireEvent.click(codeSize);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("spinbutton", { name: "代码字体大小" })));
    expect(search).toHaveProperty("value", "字号");
    expect(useAppStore.getState().draft).toBe("Keep this unsent settings draft");
    const clear = screen.getByRole("button", { name: "清除设置搜索" });
    expect(clear.querySelector("svg")?.getAttribute("data-source-icon")).toBe("xmark-circle-fill-regular-16");
    expect(clear.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 16 16");
    fireEvent.click(clear);
    expect(document.activeElement).toBe(search);
    expect(document.querySelectorAll(".settings-search-result")).toHaveLength(0);
    expect(within(navigation).getByRole("button", { name: "常规", exact: true })).toBeTruthy();
    expect(within(navigation).getByRole("button", { name: "外观", exact: true })).toBeTruthy();
    fireEvent.change(search, { target: { value: "   " } });
    expect(document.querySelectorAll("button[data-settings-panel]").length).toBeGreaterThan(1);
  });

  it.each([
    { locale: "zh-CN", searchLabel: "搜索设置", panel: "外观", controls: [["强调色", "深色 强调色"], ["背景", "选择深色 背景颜色"], ["前景", "选择深色前景颜色"]] },
    { locale: "en-US", searchLabel: "Search settings", panel: "Appearance", controls: [["Accent", "Dark accent color"], ["Background", "Choose Dark background color"], ["Foreground", "Choose Dark foreground color"]] },
  ] as const)("focuses the existing appearance color controls from search in $locale without changing the draft", async ({ locale, searchLabel, panel, controls }) => {
    useAppStore.setState({ draft: "Keep the existing color search draft", resolvedTheme: "dark" });
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    const search = screen.getByRole("searchbox", { name: searchLabel });
    for (const [title, controlLabel] of controls) {
      fireEvent.change(search, { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? `${title}，${panel}` : `${title}, ${panel}`, exact: true }));
      const control = await screen.findByRole("button", { name: controlLabel, exact: true });
      await waitFor(() => expect(document.activeElement).toBe(control));
      expect(control.closest(".settings-row")?.classList.contains("settings-search-highlight")).toBe(true);
      expect(search).toHaveProperty("value", title);
    }
    expect(useAppStore.getState().draft).toBe("Keep the existing color search draft");
    view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    await flushSettingsAct();
  });

  it.each([
    { locale: "zh-CN", searchLabel: "搜索设置", panel: "外观", title: "半透明侧边栏", controlLabel: "深色 半透明侧边栏" },
    { locale: "en-US", searchLabel: "Search settings", panel: "Appearance", title: "Translucent sidebar", controlLabel: "Dark translucent sidebar" },
  ] as const)("shares the native capability owner and opens the real advanced translucency control in $locale", async ({ locale, searchLabel, panel, title, controlLabel }) => {
    desktopModeMock.mockReturnValue(true);
    const state: WindowAppearanceState = { supportsTranslucency: true, opaque: true, theme: "dark" };
    const listeners = new Set<(value: WindowAppearanceState) => void>();
    const get = vi.spyOn(windowControlsMock, "getAppearance").mockResolvedValue(state);
    const detach = vi.fn();
    const subscribe = vi.spyOn(windowControlsMock, "onAppearanceChanged").mockImplementation(listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); detach(); };
    });
    useAppStore.setState({ settingsOpen: false, draft: "Keep the native capability draft", resolvedTheme: "dark" });
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    expect(get).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ settingsOpen: true }));
    const search = screen.getByRole("searchbox", { name: searchLabel });
    fireEvent.change(search, { target: { value: title } });
    fireEvent.click(await screen.findByRole("button", { name: locale === "zh-CN" ? `${title}，${panel}` : `${title}, ${panel}`, exact: true }));
    const control = await screen.findByRole("switch", { name: controlLabel, exact: true });
    await waitFor(() => expect(document.activeElement).toBe(control));
    expect(document.querySelector('.settings-appearance-advanced-trigger[aria-expanded="true"]')).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(1);
    act(() => { for (const listener of listeners) listener({ ...state, supportsTranslucency: false }); });
    expect(screen.queryByRole("button", { name: locale === "zh-CN" ? `${title}，${panel}` : `${title}, ${panel}`, exact: true })).toBeNull();
    expect(screen.queryByRole("switch", { name: controlLabel, exact: true })).toBeNull();
    expect(useAppStore.getState().draft).toBe("Keep the native capability draft");
    act(() => useAppStore.setState({ settingsOpen: false }));
    expect(detach).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    act(() => useAppStore.setState({ settingsOpen: true }));
    await waitFor(() => expect(listeners.size).toBe(1));
    expect(get).toHaveBeenCalledTimes(2);
    expect(subscribe).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(detach).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(0);
    render(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    await flushSettingsAct();
  });

  it.each(["MacIntel", "Linux x86_64"])("uses the native Control+n/p platform rule on %s while preserving input focus and IME", async platform => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    search.focus();
    fireEvent.change(search, { target: { value: "字体" } });
    const results = Array.from(document.querySelectorAll<HTMLButtonElement>(".settings-search-result"));
    expect(results.length).toBeGreaterThan(1);
    expect(search.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(search, { key: "p", ctrlKey: true });
    expect(search.getAttribute("aria-activedescendant")).toBe(platform === "MacIntel" ? results.at(-1)!.id : null);
    fireEvent.keyDown(search, { key: "n", ctrlKey: true });
    const first = platform === "MacIntel" ? results[0].id : null;
    expect(search.getAttribute("aria-activedescendant")).toBe(first);
    for (const event of [{ key: "n", ctrlKey: true, isComposing: true }, { key: "p", ctrlKey: true, keyCode: 229 }, { key: "N", ctrlKey: true }, { key: "p" }]) {
      fireEvent.keyDown(search, event);
      expect(search.getAttribute("aria-activedescendant")).toBe(first);
    }
    expect(document.activeElement).toBe(search);
    expect(useAppStore.getState().settingsTab).toBe("general");
    await flushSettingsAct();
  });

  it.each(["altKey", "ctrlKey", "metaKey", "shiftKey"] as const)("does not select a settings search result with %s + Enter", async modifier => {
    render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "字体" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    const selected = search.getAttribute("aria-activedescendant");
    expect(selected).toBeTruthy();
    const event = new KeyboardEvent("keydown", { key: "Enter", [modifier]: true, bubbles: true, cancelable: true });
    fireEvent(search, event);
    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().settingsTab).toBe("general");
    expect(search.getAttribute("aria-activedescendant")).toBe(selected);
    expect(search).toHaveProperty("value", "字体");
    await flushSettingsAct();
  });

  it("navigates search results without moving input focus and clears before closing settings", async () => {
    const scroll = vi.fn();
    const previousScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    const view = render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" }) as HTMLInputElement;
    search.focus();
    fireEvent.change(search, { target: { value: "终端" } });
    const results = Array.from(document.querySelectorAll<HTMLButtonElement>(".settings-search-result"));
    expect(results.length).toBeGreaterThan(1);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useAppStore.getState().settingsTab).toBe("general");
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(search.getAttribute("aria-activedescendant")).toBe(results.at(-1)!.id);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(results[0].id);
    expect(document.activeElement).toBe(search);
    fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true });
    expect(search.getAttribute("aria-activedescendant")).toBe(results[0].id);
    fireEvent.click(screen.getByRole("button", { name: "清除设置搜索" }));
    expect(search.value).toBe(""); expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "no-setting-matches-987654" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe(""); expect(useAppStore.getState().settingsOpen).toBe(true);
    fireEvent.change(search, { target: { value: "字体" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useAppStore.getState().settingsTab).toBe("appearance");
    fireEvent(window, new Event("settings:request-search"));
    expect(document.activeElement).toBe(search);
    expect([search.selectionStart, search.selectionEnd]).toEqual([0, search.value.length]);
    fireEvent.keyDown(search, { key: "Escape" });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(useAppStore.getState().settingsOpen).toBe(false);
    view.unmount(); HTMLElement.prototype.scrollIntoView = previousScroll;
  });

  it("selects adjacent visible categories with arrows and stops at both boundaries", async () => {
    render(<SettingsCenter />);
    const categories = Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-settings-panel]"));
    categories[0].focus();
    fireEvent.keyDown(categories[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(categories[0]);
    fireEvent.keyDown(categories[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(categories[1]);
    expect(useAppStore.getState().settingsTab).toBe(categories[1].dataset.settingsPanel);
    categories.at(-1)!.focus();
    fireEvent.keyDown(categories.at(-1)!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(categories.at(-1));
    await flushSettingsAct();
  });

  it("searches the actual advanced typography and pointer controls without stale size entries", async () => {
    render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "代码字体大小" } });
    expect(screen.queryByRole("button", { name: /正文字号.*外观/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /编辑器字号.*外观/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "代码字体大小，外观" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("spinbutton", { name: "代码字体大小" })));
    fireEvent.change(search, { target: { value: "pointer" } });
    fireEvent.click(screen.getByRole("button", { name: "使用指针光标，外观" }));
    const pointer = screen.getByRole("switch", { name: "使用指针光标" });
    await waitFor(() => expect(document.activeElement).toBe(pointer));
    fireEvent.click(pointer);
    expect(useAppStore.getState().pointerCursors).toBe(true);
  });

  it("opens the real licenses detail with one heading and restores the General page and draft", async () => {
    desktopModeMock.mockReturnValue(true);
    desktopPreferences.value = {
      defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system", fileOpenTargetPerPath: {},
      fileOpenTargets: [{ id: "system", label: "Default app", kind: "systemDefault" }],
      terminalShell: "shell", terminalShellTargets: [{ id: "shell", label: "Shell" }], localeOverride: "zh-CN", systemLocale: "zh-CN",
      confirmBeforeClose: "never", showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 0, localHistoryCompression: false,
      turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true,
      notificationSound: "default", dotNotifications: true,
    };
    useAppStore.setState({ draft: "Original unsent draft" });
    const { container } = render(<SettingsCenter />);
    const page = container.querySelector<HTMLElement>(".settings-center-main")!;
    page.scrollTop = 210; fireEvent.scroll(page);
    const row = screen.getByText("打开源许可证").closest(".settings-row")!;
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "查看" }));
    expect(await screen.findByText("MIT license fixture")).toBeTruthy();
    expect(within(page).getAllByRole("heading", { level: 2 })).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "打开源许可证", level: 2 })).toBeTruthy();
    expect(page.scrollTop).toBe(0);
    fireEvent.click(within(page).getByRole("button", { name: "返回", exact: true }));
    expect(screen.getByRole("heading", { name: "常规", level: 1 })).toBeTruthy();
    expect(page.scrollTop).toBe(210);
    expect(useAppStore.getState().draft).toBe("Original unsent draft");
  });

  it("presents model load failures as a recoverable settings state", async () => {
    fetchLLMSettingsMock.mockRejectedValueOnce(new Error("Bad Gateway"));
    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));

    expect(await screen.findByText("模型设置暂时不可用")).toBeTruthy();
    expect(screen.getByText("检查后端连接后重试。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("renders the settings destination selected before the lazy panel mounts", async () => {
    useAppStore.setState({ settingsTab: "connectors" });

    render(<SettingsCenter />);

    expect(screen.getByRole("region", { name: "插件" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "MCP 服务", exact: true }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("region", { name: "常规" })).toBeNull();
    await flushSettingsAct();
  });

  it("uses the installed MCP Settings title in search while keeping installed capabilities under plugins", async () => {
    useAppStore.setState({ mcpServers: [{ name: "node_repl", status: "connected", tools: 7 }, { name: "browser", status: "connected", tools: 3 }] });
    render(<SettingsCenter />);
    const navigation = screen.getByRole("navigation", { name: "设置" });
    const settingsSearch = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(settingsSearch, { target: { value: "MCP 服务器" } });
    expect(within(navigation).getByRole("button", { name: "MCP 服务器，插件" })).toBeTruthy();
    fireEvent.change(settingsSearch, { target: { value: "" } });
    expect(within(navigation).queryByRole("button", { name: "MCP", exact: true })).toBeNull();
    expect(within(navigation).queryByRole("button", { name: "技能", exact: true })).toBeNull();
    fireEvent.click(within(navigation).getByRole("button", { name: "插件", exact: true }));
    act(() => useAppStore.setState({ settingsTab: "connectors" }));
    expect(screen.getByRole("button", { name: "MCP 服务", exact: true })).toBeTruthy();
    expect(screen.getByText("node_repl")).toBeTruthy();
    expect(screen.queryByText("7 个工具")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索 MCP 服务器" }), { target: { value: "node" } });
    expect(screen.getByText("node_repl")).toBeTruthy();
    expect(screen.queryByText("browser", { exact: true })).toBeNull();
    await flushSettingsAct();
  });

  it("opens the MCP name field from search and preserves both drafts across Back and repeated selection", async () => {
    useAppStore.setState({
      conversationId: "mcp-search", workingDirectory: "C:/mcp-search", isConnected: true,
      mcpServers: [{ name: "docs", status: "offline", transport: "stdio", command: "node", editable: true }],
    });
    render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    search.focus();
    fireEvent.change(search, { target: { value: "服务名称" } });
    const result = screen.getByRole("button", { name: "服务名称，插件" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(result.id);
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(useAppStore.getState().settingsTab).toBe("general");
    fireEvent.keyDown(search, { key: "Enter" });
    const name = await screen.findByRole("textbox", { name: "服务名称" });
    await waitFor(() => expect(document.activeElement).toBe(name));
    fireEvent.change(name, { target: { value: "new-draft" } });
    fireEvent.click(screen.getByRole("button", { name: "返回", exact: true }));
    expect(document.activeElement).toBe(search);
    expect(search).toHaveProperty("value", "服务名称");
    expect(useAppStore.getState().settingsTab).toBe("connectors");

    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    fireEvent.change(screen.getByLabelText("启动命令"), { target: { value: "uvx" } });
    fireEvent.click(screen.getByRole("button", { name: "服务名称，插件" }));
    const resumed = await screen.findByRole("textbox", { name: "服务名称" });
    await waitFor(() => expect(document.activeElement).toBe(resumed));
    expect(resumed).toHaveProperty("value", "new-draft");
    fireEvent.click(screen.getByRole("button", { name: "返回", exact: true }));
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveProperty("value", "");
    expect(useAppStore.getState().settingsOpen).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    expect(screen.getByLabelText("启动命令")).toHaveProperty("value", "uvx");
    await flushSettingsAct();
  });

  it("keeps MCP permanent and shows only counted installed extension types", async () => {
    skillsSettingsRequest.mockImplementation(async () => new Response(JSON.stringify({ skills: [{ name: "disabled-user", path: "C:/skills/user/SKILL.md", description: "User workflow", source_level: "user", enabled: false }], plugin_skills: [], available_skills: [], workspace_root: "" }), { status: 200 }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ plugins: [], marketplaces: [] }), { status: 200 })));
    useAppStore.setState({ settingsTab: "connectors" });
    render(<SettingsCenter />);
    const controls = screen.getByRole("group", { name: "能力" });
    await waitFor(() => expect(within(controls).getByRole("button", { name: "已安装技能" })).toBeTruthy());
    expect(within(controls).queryByRole("button", { name: "已安装插件" })).toBeNull();
    expect(within(controls).getByRole("button", { name: "MCP 服务" })).toBeTruthy();
    fireEvent.click(within(controls).getByRole("button", { name: "已安装技能" }));
    expect(await screen.findByRole("switch", { name: "启用 disabled-user" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "搜索技能" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "浏览目录" }));
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("skills");
    expect(useAppStore.getState().skillsMarketplaceReturnTarget).toBe("settings");
  });

  it("uses one configured marketplace inventory for its conditional tab, count and search", async () => {
    const markets = [{ name: "git-team", interface: { displayName: "Team tools" }, status: "ready", source: { source: "git", url: "https://test.local/team.git" }, plugins: [], materialized_path: "C:/catalogs/team" },
      { name: "local-team", status: "ready", source: { source: "directory", path: "C:/catalogs/local" }, plugins: [] }];
    vi.stubGlobal("fetch", vi.fn(async input => new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces: markets } : { plugins: [] }), { status: 200 })));
    useAppStore.setState({ settingsTab: "marketplace" });
    render(<SettingsCenter />);
    const tab = await screen.findByRole("button", { name: "插件市场", exact: true });
    expect(tab.textContent).toContain("2");
    expect(tab.getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByText("Team tools")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索插件市场" }), { target: { value: "catalogs/team" } });
    expect(screen.queryByText("local-team", { exact: true })).toBeNull();
    expect(tab.textContent).toContain("2");
    await waitFor(() => expect(screen.getByRole("button", { name: "升级插件市场 Team tools" })).toHaveProperty("disabled", false));
  });

  it("keeps MCP available when the real plugins feature is disabled", async () => {
    pluginsFeature.enabled = false;
    vi.stubGlobal("fetch", vi.fn(async input => new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/marketplaces")
      ? { marketplaces: [{ name: "team", status: "ready", source: { source: "git" }, plugins: [] }] } : { plugins: [] }), { status: 200 })));
    useAppStore.setState({ settingsTab: "marketplace" });
    render(<SettingsCenter />);
    await waitFor(() => expect(useAppStore.getState().settingsTab).toBe("connectors"));
    const controls = screen.getByRole("group", { name: "能力" });
    expect(within(controls).getByRole("button", { name: "MCP 服务" })).toBeTruthy();
    expect(within(controls).queryByRole("button", { name: "插件市场" })).toBeNull();
    expect(within(controls).queryByRole("button", { name: "已安装技能" })).toBeNull();
  });

  it("shows the real installed-user-skill settings route and toggles its effective state", async () => {
    const installed = { name: "code-review", display_name: "代码审查", description: "审查当前修改", source_level: "user",
      path: "C:\\Users\\ago\\.minicode\\skills\\code-review\\SKILL.md" };
    let enabled = true;
    skillsSettingsRequest.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (init?.method === "PUT") enabled = body.enabled;
      return Response.json({ skills: [{ ...installed, enabled }], plugin_skills: [], available_skills: enabled ? [installed] : [],
        workspace_root: body?.workspace_root ?? new URL(String(input)).searchParams.get("workspace_root") ?? "" });
    });
    useAppStore.setState({
      settingsTab: "skills",
      conversationId: "settings-skill-owner", activeConversationDraftId: null, workingDirectory: "C:/settings-skills",
      availableSkills: [installed],
    });
    await vi.mocked(sendClientCommand).withImplementation(command => {
      if (command.type === "skills.list") handleCommandCatalogEvent({ type: "skills.list", conversation_id: command.conversation_id || "",
        workspace_root: command.workspace_root || "", skills: enabled ? [installed] : [] });
      return true;
    }, async () => {
      render(<SettingsCenter />);
      expect(screen.getByRole("heading", { name: "插件", level: 1 })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "技能管理", exact: true })).toBeNull();
      expect(screen.queryByText("插件是能力包；技能是工作流；MCP 是外部工具服务。")).toBeNull();
      const toggle = await screen.findByRole("switch", { name: "停用 代码审查" });
      expect(screen.getByRole("button", { name: "已安装技能" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryByRole("button", { name: "使用" })).toBeNull();
      fireEvent.click(toggle);
      await screen.findByRole("switch", { name: "启用 代码审查" });
      expect(skillsSettingsRequest).toHaveBeenCalledWith(expect.stringContaining("/api/skills/settings"), expect.objectContaining({ method: "PUT" }));
      expect(skillsSettingsRequest.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
      expect(skillsSettingsRequest.mock.calls.filter(([, init]) => !init?.method || init.method === "GET")).toHaveLength(2);
      expect(sendClientCommand).toHaveBeenCalledWith({ type: "skills.list", conversation_id: "settings-skill-owner", workspace_root: "C:/settings-skills" }, { silent: true });
      expect(useAppStore.getState().availableSkills).toEqual([]);
      expect(useAppStore.getState().selectedSkills).toEqual([]);
      expect(useAppStore.getState().settingsOpen).toBe(true);
    });
  });

  it("keeps host memories available on Home without creating a conversation", async () => {
    useAppStore.setState({ conversationId: null, conversations: [] });
    render(<SettingsCenter />); fireEvent.click(screen.getByRole("button", { name: "个性化" }));
    fireEvent.click(await screen.findByRole("switch", { name: "启用 MiniCode 记忆" }));
    await waitFor(() => expect(memoryFixture.calls.at(-1)?.body).toEqual({ enabled: false }));
    expect(useAppStore.getState().conversationId).toBeNull();
  });

  it("requires confirmation before deleting memories on the selected host", async () => {
    render(<SettingsCenter />); fireEvent.click(screen.getByRole("button", { name: "个性化" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除", exact: true }));
    const dialog = screen.getByRole("dialog", { name: "删除全部 MiniCode 记忆？" });
    expect(memoryFixture.calls).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "删除", exact: true }));
    await waitFor(() => expect(memoryFixture.calls).toContainEqual({ url: "http://test.local/api/settings/memory/reset", body: { confirmed: true } }));
    expect(awaitCommandResultMock).not.toHaveBeenCalledWith({ type: "memory.reset", confirmed: true });
  });

  it("changes the host external-context preference without clearing a task's recorded pollution", async () => {
    memoryFixture.value.memories.disable_on_external_context = true;
    useAppStore.setState({ conversationId: "conv-polluted", conversations: [{ id: "conv-polluted", title: "External context", updatedAt: "", memoryMode: "polluted", memoryPolluted: true, memoryPollutionSources: ["web_search"] }] });
    render(<SettingsCenter />); fireEvent.click(screen.getByRole("button", { name: "个性化" }));
    fireEvent.click(await screen.findByRole("switch", { name: "允许从使用工具的聊天中生成记忆" }));
    await waitFor(() => expect(memoryFixture.calls.at(-1)?.body).toEqual({ disable_on_external_context: false }));
    expect(useAppStore.getState().conversations[0]).toMatchObject({ memoryMode: "polluted", memoryPolluted: true, memoryPollutionSources: ["web_search"] });
    expect(screen.queryByRole("button", { name: "重新启用" })).toBeNull();
  });

  it("opens the Source local environment project list without extra diagnostic controls", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => new Response(JSON.stringify(String(url).includes("workspace_root=")
      ? { configs: [], project_environments: [], inherited_environments: [], default_config_path: "C:/demo/.minicode/environments/environment.toml", worktree_path: "C:/demo" }
      : { projects: [{ path: "C:/demo", name: "Demo" }] }), { status: 200 })));
    render(<SettingsCenter />);

    fireEvent.click(screen.getByRole("button", { name: "环境" }));
    expect(await screen.findByRole("button", { name: "创建项目环境 Demo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开运行状态" })).toBeNull();
    expect(screen.queryByText("运行环境")).toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("shows Source Git preferences without adding workspace or login launchers", async () => {
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "Git" }));
    expect(await screen.findByRole("textbox", { name: "分支前缀" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开 Git 工作区" })).toBeNull();
    expect(screen.getByRole("button", { name: "已归档的聊天" })).toBeTruthy();
    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("updates the real model browser-control setting", async () => {
    desktopModeMock.mockReturnValue(true);
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "浏览器" }));
    fireEvent.click(await screen.findByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }));
    await waitFor(() => expect(embeddedBrowserSetSettingsMock).toHaveBeenCalledWith({ browserEnabled: false }));
  });

  it("keeps the local environment editor draft across settings pages", async () => {
    const configPath = "C:/demo/.minicode/environments/environment.toml";
    const environment = { version: 1, name: "Demo", setup: { script: "npm install" }, cleanup: { script: "" }, actions: [] };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const payload = url.searchParams.has("config_path")
        ? { config_path: configPath, revision: "saved", environment }
        : url.searchParams.has("workspace_root")
          ? { configs: [{ config_path: configPath, revision: "saved", environment }], default_config_path: configPath, selected_config_path: configPath, worktree_path: "" }
          : { projects: [{ path: "C:/demo", name: "Demo" }] };
      return new Response(JSON.stringify(payload), { status: 200 });
    }));
    render(<SettingsCenter />);

    fireEvent.click(screen.getByRole("button", { name: "环境" }));
    fireEvent.click(await screen.findByRole("button", { name: "Demo" }));
    fireEvent.click(await screen.findByRole("button", { name: "编辑环境 Demo" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "环境名称" }), { target: { value: "Unsaved environment" } });
    fireEvent.click(screen.getByRole("button", { name: "外观" }));
    fireEvent.click(screen.getByRole("button", { name: "环境" }));
    expect((screen.getByRole("textbox", { name: "环境名称" }) as HTMLInputElement).value).toBe("Unsaved environment");
    await flushSettingsAct();
  });

  it("reports environment read failure without rendering unrelated global secrets", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Environment read denied", { status: 403 })));
    useAppStore.setState({ envVars: [{ name: "DEMO_TOKEN", description: "Demo", scope: "global" }] });
    render(<SettingsCenter />);

    fireEvent.click(screen.getByRole("button", { name: "环境" }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("Environment read denied"));
    expect(screen.queryByText("DEMO_TOKEN")).toBeNull();
    expect(awaitCommandResultMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "env.list" }));
  });

  it("preserves browser-control state when desktop saving fails", async () => {
    desktopModeMock.mockReturnValue(true);
    embeddedBrowserSetSettingsMock.mockRejectedValueOnce(new Error("disk failed"));
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "浏览器" }));
    fireEvent.click(await screen.findByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the browser-history subpage to the desktop app that owns the history bridge", async () => {
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "浏览器" }));
    expect(screen.getByText("管理你的 Browser Use 偏好设置和网站访问权限。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "管理浏览历史" })).toBeNull();
    expect(useAppStore.getState().browserSettingsSection).not.toBe("history");
    await flushSettingsAct();
  });

  it("keeps unsupported workspace launchers out of Browser settings", async () => {
    render(<SettingsCenter />);
    fireEvent.click(screen.getByRole("button", { name: "浏览器" }));
    expect(screen.queryByRole("button", { name: "打开浏览器" })).toBeNull();
    expect(screen.queryByText("浏览器工作区")).toBeNull();
    expect(screen.queryByText("浏览器下载策略")).toBeNull();
    await flushSettingsAct();
  });

  it("restores archived tasks through the existing conversation command", async () => {
    useAppStore.setState({
      conversations: [{
        id: "conv-archived",
        title: "旧任务",
        updatedAt: "2026-08-01T00:00:00.000Z",
        workspaceRoot: "C:\\Desktop\\MiniCode",
        archived: true,
      }],
    });
    render(<SettingsCenter />);

    fireEvent.click(screen.getByRole("button", { name: "已归档的聊天" }));
    fireEvent.click(await screen.findByRole("button", { name: "恢复 旧任务" }));

    await waitFor(() => expect(awaitCommandResultMock).toHaveBeenCalledWith({
      type: "conversation.unarchive",
      conversation_id: "conv-archived",
      archived: false,
    }));
  });

  it("omits redundant navigation and section subtitles", async () => {
    render(<SettingsCenter />);

    expect(await screen.findByRole("heading", { name: "常规", level: 1 })).toBeTruthy();
    expect(fetchLLMSettingsMock).not.toHaveBeenCalled();
    expect(screen.queryByText("Approvals and status")).toBeNull();
    expect(screen.queryByText("Control how tools and edits are approved")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "环境" }));
    expect(screen.queryByText("Runtime and environment")).toBeNull();
    expect(screen.queryByText("Encrypted local vault for secrets injected into tool execution")).toBeNull();
    await flushSettingsAct();
  });

  it("does not expose the removed prompt identity switch", async () => {
    fetchLLMSettingsMock.mockResolvedValueOnce({
      provider: "openai",
      active_model: "gpt-5",
      openai: {
        base_url: "https://api.openai.com/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
      },
    });
    useAppStore.setState({
      currentModel: "gpt-5",
      currentProvider: "openai",
      availableModels: ["gpt-5"],
    });

    useAppStore.setState({ settingsTab: "provider" });
    render(<SettingsCenter />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑 OpenAI" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Prompt Style")).toBeNull();
  });

  it("renders as a standalone settings page and returns to the workspace", async () => {
    const { container } = render(<SettingsCenter />);

    expect(await screen.findByRole("heading", { name: "常规", level: 1 })).toBeTruthy();
    expect(fetchLLMSettingsMock).not.toHaveBeenCalled();

    expect(screen.getByRole("main", { name: "设置" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull();
    expect(container.querySelector(".overlay-backdrop")).toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(true);

    fireEvent.keyDown(screen.getByRole("main", { name: "设置" }), { key: "Escape" });

    expect(useAppStore.getState().settingsOpen).toBe(false);
  });

  it("hydrates the Models tab from saved provider settings", async () => {
    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 DeepSeek" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);

    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "runtime.capabilities.inspect",
      source: "settings.provider",
    }, { silent: true });
    expect(screen.getByDisplayValue("https://api.deepseek.com/v1")).toBeTruthy();
    // The saved model shows in two controls: the default-model select and the
    // per-model request-id mapping row. Assert each by its own label.
    expect((screen.getByLabelText("默认模型") as HTMLSelectElement).value).toBe("deepseek-v4-flash");
    expect((screen.getByLabelText("deepseek-v4-flash 实际请求模型") as HTMLInputElement).value).toBe("deepseek-v4-flash");
    const apiKeyInput = screen.getByLabelText("API 密钥") as HTMLInputElement;
    expect(apiKeyInput.type).toBe("password");
    expect(apiKeyInput.value).toBe("");
    expect(apiKeyInput.placeholder).toBe("••••••••");
    expect(apiKeyInput.getAttribute("aria-description")).toBe("已保存密钥，留空保持不变。");
    expect(document.body.innerHTML).not.toContain("sk-deepseek-visible");
    expect(screen.queryByText("This local key will be used for the selected endpoint.")).toBeNull();
    expect(screen.queryByPlaceholderText("Saved key in use. Paste a new key to replace it.")).toBeNull();
    expect(screen.queryByText("Saved locally for this endpoint. Leave empty to keep it, or paste a replacement.")).toBeNull();
    expect(screen.queryByText("Stored locally and currently in use.")).toBeNull();
    expect(screen.queryByDisplayValue("deepseek-chat")).toBeNull();
    const format = screen.getByLabelText("API 格式") as HTMLSelectElement;
    expect(format.value).toBe("chat");
    expect(Array.from(format.options).map((option) => option.text)).toContain("OpenAI Responses");
    expect(Array.from(format.options).map((option) => option.text)).toContain("Anthropic Messages");
    expect(screen.queryByLabelText("推理强度")).toBeNull();
    expect(screen.queryByText("模型能力")).toBeNull();

    fireEvent.change(format, { target: { value: "anthropic" } });
    expect(screen.getByDisplayValue("https://api.deepseek.com/v1")).toBeTruthy();
  });

  it("keeps ordinary Configuration separate from Provider and internal gates while retaining the existing model-settings route and draft", async () => {
    const fields = { approval_policy: "on-request", sandbox_mode: "read-only", network_access: false, web_search: "cached", model_verbosity: "medium", model_reasoning_summary: "auto" };
    const config = { path: "C:/settings.json", ...fields, effective: fields, origins: {}, warnings: [], requirements: {}, default_scope_id: "user",
      scopes: [{ id: "user", kind: "user", path: "C:/settings.json", workspace_root: null, disabled_reason: null, version: "v1", readonly: false, values: {}, source: { type: "user", display: "User" } }] };
    const existingFetch = vi.mocked(fetch).getMockImplementation()!;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => new URL(String(input)).pathname === "/api/settings/agent-config"
      ? Response.json(config) : existingFetch(input, init));
    vi.stubGlobal("fetch", fetchMock);
    fetchLLMSettingsMock.mockClear();
    useAppStore.setState({ settingsTab: "config", availableModelOptions: [], draft: "Retained current conversation input" });
    render(<SettingsCenter />);
    await screen.findByRole("button", { name: "配置范围，当前：用户配置" });
    expect(fetchLLMSettingsMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/settings/feature-flags"))).toBe(false);
    expect(screen.queryByRole("button", { name: "编辑 DeepSeek" })).toBeNull();
    expect(within(screen.getByRole("navigation", { name: "设置" })).queryByRole("button", { name: "模型与账号" })).toBeNull();
    expect(screen.queryByText("响应式上下文压缩")).toBeNull();
    act(() => openSettings("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 DeepSeek" }));
    const endpoint = screen.getByDisplayValue("https://api.deepseek.com/v1") as HTMLInputElement;
    fireEvent.change(endpoint, { target: { value: "https://retained-provider.invalid/v1" } });
    act(() => openSettings("config"));
    expect(endpoint.isConnected).toBe(true); expect(endpoint.closest("[hidden]")).toBeTruthy();
    act(() => openSettings("provider"));
    expect(screen.getByDisplayValue("https://retained-provider.invalid/v1")).toBe(endpoint);
    expect(useAppStore.getState().draft).toBe("Retained current conversation input");
    await flushSettingsAct();
  });

  it("keeps provider-declared reasoning metadata out of the provider form", async () => {
    const section = {
      display_name: "Provider Catalog",
      has_api_key: true,
      api_key: "",
      base_url: "https://gateway.example/v1",
      model: "provider-model",
      available_models: ["provider-model"],
      wire_api: "responses",
      reasoning_effort: "focused",
      configured_reasoning_effort: "focused",
      effective_reasoning_effort: "focused",
      reasoning_effort_supported: true,
      reasoning_effort_levels: ["low", "focused", "ultra"] as const,
      model_metadata: {
        "provider-model": {
          context_window: 128000,
          reasoning_effort_levels: ["low", "focused", "ultra"] as const,
          source: "provider",
        },
      },
      context_window: 128000,
      context_window_source: "provider",
      context_window_verified: true,
    };
    fetchLLMSettingsMock.mockResolvedValueOnce({
      provider: "custom",
      active_model: "provider-model",
      custom: section,
      provider_history: [{
        ...section,
        provider: "custom",
        provider_id: "custom",
        updated_at: 30,
      }],
    });

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 Provider Catalog" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);

    expect(screen.queryByLabelText("推理强度")).toBeNull();
    expect(screen.getByDisplayValue("128000")).toBeTruthy();
    expect(screen.queryByText("模型能力")).toBeNull();
  });

  it("keeps the runtime capability matrix out of the provider form", async () => {
    useAppStore.setState({
      runtimeCapabilities: {
        provider_capabilities: {
          provider: "custom",
          model: "deepseek-v4-flash",
          wire_api: "chat",
          streaming: true,
          tool_calling: false,
          parallel_tool_calls: false,
          json_mode: true,
          vision: false,
          native_pdf: false,
          confidence: "known",
          limitations: ["tool_calling_disabled_for_test"],
        },
      },
    });

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 DeepSeek" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);

    expect(screen.queryByText("Provider Capabilities")).toBeNull();
    expect(screen.queryByText("Tool calling")).toBeNull();
  });

  it("restores a provider from recent configuration history", async () => {
    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 OpenRouter" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);

    expect(screen.getByDisplayValue("https://openrouter.ai/api/v1")).toBeTruthy();
    expect((screen.getByLabelText("默认模型") as HTMLSelectElement).value).toBe("anthropic/claude-sonnet-4");
    expect((screen.getByLabelText("anthropic/claude-sonnet-4 实际请求模型") as HTMLInputElement).value).toBe("anthropic/claude-sonnet-4");
    const field = screen.getByLabelText("API 密钥") as HTMLInputElement;
    expect(field.type).toBe("password");
    expect(field.value).toBe("");
    expect(field.placeholder).toBe("••••••••");
    expect(document.body.innerHTML).not.toContain("sk-openrouter-visible");
    expect(screen.getAllByText("OpenRouter").length).toBeGreaterThan(0);
  });

  it("uses editable display names for custom provider cards", async () => {
    fetchLLMSettingsMock.mockResolvedValueOnce({
      provider: "custom",
      active_model: "gpt-5",
      custom: {
        display_name: "api.bbe.to",
        has_api_key: true,
        api_key: "",
        base_url: "https://api.bbe.to/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
      },
      provider_history: [{
        provider: "custom",
        provider_id: "custom_openai",
        display_name: "api.bbe.to",
        has_api_key: true,
        api_key: "",
        base_url: "https://api.bbe.to/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
        updated_at: 10,
      }],
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/settings") && init?.method === "PUT") {
        return new Response(JSON.stringify({
          provider: "custom",
          active_model: "gpt-5",
          custom: {
            display_name: "Work gateway",
            has_api_key: true,
            api_key: "",
            base_url: "https://api.bbe.to/v1",
            model: "gpt-5",
            available_models: ["gpt-5"],
            wire_api: "responses",
          },
          provider_history: [],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    const activeCard = (await screen.findByRole("button", { name: "api.bbe.to 的操作" })).closest(".provider-card") as HTMLElement;
    expect(activeCard.dataset.active).toBe("true");
    expect(within(activeCard).getByRole("status").textContent).toBe("未测试");
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "编辑 api.bbe.to" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "编辑 自定义" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "编辑 api.bbe.to" }));
    const displayNameInput = screen.getByLabelText("提供商显示名称") as HTMLInputElement;
    expect(displayNameInput.value).toBe("api.bbe.to");

    fireEvent.change(displayNameInput, { target: { value: "Work gateway" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT")).toBe(true));
    const saveCall = fetchMock.mock.calls.find(([input, init]) => new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT")!;
    const body = JSON.parse(String(saveCall[1]!.body));
    expect(body.custom.display_name).toBe("Work gateway");
    expect(body.custom.api_key).toBeUndefined();
    expect(body.custom.wire_api).toBe("responses");
    expect(body.custom.prompt_cache_retention).toBe("");
  });

  it("shows one provider card when one endpoint has multiple API formats", async () => {
    fetchLLMSettingsMock.mockResolvedValueOnce({
      provider: "custom",
      active_model: "gpt-5.5",
      custom: {
        display_name: "api.bbe.to",
        has_api_key: true,
        api_key: "",
        base_url: "https://api.bbe.to/v1",
        model: "gpt-5.5",
        available_models: ["gpt-5.5"],
        wire_api: "chat",
      },
      provider_history: [
        {
          provider: "custom",
          provider_id: "custom_openai",
          display_name: "api.bbe.to",
          has_api_key: true,
          api_key: "",
          base_url: "https://api.bbe.to/v1",
          model: "gpt-5.5",
          available_models: ["gpt-5.5"],
          wire_api: "chat",
          updated_at: 20,
        },
        {
          provider: "custom",
          provider_id: "custom_openai",
          display_name: "api.bbe.to",
          has_api_key: true,
          api_key: "",
          base_url: "https://api.bbe.to/v1",
          model: "gpt-5.5",
          available_models: ["gpt-5.5"],
          wire_api: "responses",
          updated_at: 10,
        },
      ],
    });

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    const actionsBtn = await screen.findByRole("button", { name: "api.bbe.to 的操作" });
    const activeCard = actionsBtn.closest(".provider-card") as HTMLElement;
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    expect(activeCard.dataset.active).toBe("true");
    expect(activeCard.classList.contains("provider-card")).toBe(true);
    expect(within(activeCard).getByRole("status").textContent).toBe("未测试");
    expect(screen.getAllByRole("button", { name: "编辑 api.bbe.to" })).toHaveLength(1);
    fireEvent.click(actionsBtn);
    expect(screen.getByRole("menuitem", { name: "测试连接" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "切换提供商" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "编辑 api.bbe.to" }));
    expect((screen.getByLabelText("API 格式") as HTMLSelectElement).value).toBe("chat");
  });

  it("keeps explicitly saved Chat and Messages profiles distinct", async () => {
    fetchLLMSettingsMock.mockResolvedValueOnce({
      provider: "custom",
      active_model: "deepseek-v4-pro",
      custom: {
        has_api_key: true,
        api_key: "test-deepseek-key",
        base_url: "https://api.deepseek.com/anthropic",
        model: "deepseek-v4-pro",
        available_models: ["deepseek-v4-pro", "deepseek-v4-flash"],
        wire_api: "anthropic",
      },
      provider_history: [
        {
          provider: "custom",
          provider_id: "deepseek",
          has_api_key: true,
          api_key: "test-deepseek-key",
          base_url: "https://api.deepseek.com/anthropic",
          model: "deepseek-v4-pro",
          available_models: ["deepseek-v4-pro", "deepseek-v4-flash"],
          wire_api: "anthropic",
          updated_at: 20,
        },
        {
          provider: "custom",
          provider_id: "deepseek",
          has_api_key: true,
          api_key: "test-deepseek-key",
          base_url: "https://api.deepseek.com/v1",
          model: "deepseek-v4-flash",
          available_models: ["deepseek-v4-pro", "deepseek-v4-flash"],
          wire_api: "chat",
          updated_at: 10,
        },
      ],
    });

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    expect(await screen.findAllByRole("button", { name: "编辑 api.deepseek.com" })).toHaveLength(2);
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("deepseek-v4-pro");
    expect(screen.queryByText("claude-sonnet-4-6")).toBeNull();
  });

  it("does not infer an API format from a custom model id", async () => {
    fetchLLMSettingsMock.mockResolvedValueOnce({
      provider: "custom",
      active_model: "gpt-5.5",
      custom: {
        display_name: "api.bbe.to",
        has_api_key: true,
        api_key: "",
        base_url: "https://api.bbe.to/v1",
        model: "gpt-5.5",
        available_models: ["gpt-5.5"],
        wire_api: "chat",
      },
      provider_history: [
        {
          provider: "custom",
          provider_id: "custom",
          display_name: "api.bbe.to",
          has_api_key: true,
          api_key: "",
          base_url: "https://api.bbe.to/v1",
          model: "gpt-5.5",
          available_models: ["gpt-5.5"],
          wire_api: "chat",
          updated_at: 20,
        },
      ],
    });

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 api.bbe.to" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);

    expect((screen.getByLabelText("API 格式") as HTMLSelectElement).value).toBe("chat");
    expect(screen.queryByText(/GPT 类模型使用 OpenAI Responses/)).toBeNull();
    expect(Array.from((screen.getByLabelText("API 格式") as HTMLSelectElement).options).map((option) => option.text)).toContain("OpenAI Responses");
  });

  it("starts with an empty provider list and adds a provider profile", async () => {
    fetchLLMSettingsMock.mockResolvedValueOnce({
      provider: "openai",
      active_model: "",
      provider_history: [],
      openai: {},
      custom: {},
      anthropic: {},
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/settings") && init?.method === "PUT") {
        return new Response(JSON.stringify({
          provider: "openai",
          active_model: "",
          provider_history: [{
            provider: "custom",
            provider_id: "custom_openai",
            display_name: "Work gateway",
            base_url: "https://api.bbe.to/v1",
            model: "gpt-5",
            available_models: ["gpt-5"],
            wire_api: "responses",
            updated_at: 10,
          }],
          custom: {
            display_name: "Work gateway",
            base_url: "https://api.bbe.to/v1",
            model: "gpt-5",
            available_models: ["gpt-5"],
            wire_api: "responses",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    expect(await screen.findByText("尚未配置提供商")).toBeTruthy();
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "编辑 OpenAI" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    const discoverButton = screen.getByRole("button", { name: "获取模型列表" }) as HTMLButtonElement;
    const saveButton = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(discoverButton.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "检查连接" })).toBeNull();
    expect(saveButton.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("提供商显示名称"), { target: { value: "Work gateway" } });
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://api.bbe.to/v1" } });
    expect(discoverButton.disabled).toBe(false);
    expect(saveButton.disabled).toBe(true);
    expect(screen.getByText("尚未添加模型")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    const modelIdInput = screen.getByPlaceholderText("实际请求模型 ID");
    fireEvent.change(modelIdInput, { target: { value: "gpt-5" } });
    fireEvent.blur(modelIdInput);
    expect(screen.queryByRole("button", { name: "鉴权" })).toBeNull();
    expect(saveButton.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("API 格式"), { target: { value: "responses" } });
    expect(screen.queryByLabelText("推理强度")).toBeNull();
    expect(screen.queryByText("模型能力")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT")).toBe(true));
    const saveCall = fetchMock.mock.calls.find(([input, init]) => new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT")!;
    const body = JSON.parse(String(saveCall[1]!.body));
    expect(body.provider).toBeUndefined();
    expect(body.custom.display_name).toBe("Work gateway");
    expect(body.custom.base_url).toBe("https://api.bbe.to/v1");
    expect(body.custom.model).toBe("gpt-5");
    expect(body.custom.model_labels).toEqual({ "gpt-5": "gpt-5" });
    expect(body.custom.wire_api).toBe("responses");
    expect(body.custom.reasoning_effort).toBe("");
    expect(body.custom.prompt_cache_retention).toBe("");
    expect(body.openai).toBeUndefined();
    expect(body.anthropic).toBeUndefined();
  });

  it("removes a saved provider configuration from history", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/provider-history") && init?.method === "DELETE") {
        return new Response(JSON.stringify({
          provider: "custom",
          active_model: "deepseek-v4-flash",
          custom: {
            has_api_key: true,
            api_key: "",
            base_url: "https://api.deepseek.com/v1",
            model: "deepseek-v4-flash",
            available_models: ["deepseek-v4-flash"],
            wire_api: "chat",
          },
          provider_history: [],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: /OpenRouter 的操作/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/api/llm/provider-history" && init?.method === "DELETE")).toBe(true));
    const [url, init] = fetchMock.mock.calls.find(([input, init]) => new URL(String(input)).pathname === "/api/llm/provider-history" && init?.method === "DELETE")!;
    expect(String(url)).toContain("/api/llm/provider-history");
    expect(init?.method).toBe("DELETE");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      confirm_sensitive_change: true,
      provider: "custom",
      provider_id: "openrouter",
      base_url: "https://openrouter.ai/api/v1",
      wire_api: "chat",
      clear_api_key: true,
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: /OpenRouter 的操作/i })).toBeNull());
  });

  it("shows explicit API formats for OpenAI and fixed Anthropic Messages", async () => {
    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 OpenAI" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    const openAiFormat = screen.getByLabelText("API 格式") as HTMLSelectElement;
    expect(openAiFormat.value).toBe("responses");
    expect(Array.from(openAiFormat.options).map((option) => option.text)).toEqual([
      "OpenAI Chat Completions",
      "OpenAI Responses",
    ]);
    expect(screen.getByText("Responses 提示词缓存")).toBeTruthy();
    expect((screen.getByLabelText("提示词缓存") as HTMLSelectElement).value).toBe("off");

    fireEvent.change(openAiFormat, { target: { value: "chat" } });
    expect(openAiFormat.value).toBe("chat");
    expect(screen.queryByText("Responses 提示词缓存")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "返回提供商列表" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 Anthropic" }));
    expect(screen.getByText("Anthropic Messages")).toBeTruthy();
    expect(screen.queryByLabelText("API 格式")).toBeNull();
  });

  it("saves the selected OpenAI API format", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/settings") && init?.method === "PUT") {
        return new Response(JSON.stringify({
          provider: "openai",
          active_model: "gpt-5",
          openai: {
            base_url: "https://api.openai.com/v1",
            model: "gpt-5",
            available_models: ["gpt-5"],
            wire_api: "chat",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 OpenAI" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("API 格式"), { target: { value: "chat" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT")).toBe(true));
    const saveCall = fetchMock.mock.calls.find(([input, init]) => new URL(String(input)).pathname === "/api/llm/settings" && init?.method === "PUT")!;
    const body = JSON.parse(String(saveCall[1]!.body));
    expect(body.openai.wire_api).toBe("chat");
    expect(sendClientCommand).not.toHaveBeenCalledWith({
      type: "runtime.capabilities.inspect",
      source: "settings.provider.save",
    }, { silent: true });
  });

  it("discovers models without running the auth check", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/models/refresh") && init?.method === "POST") {
        return new Response(JSON.stringify({
          provider: "custom",
          provider_id: "deepseek",
          models: ["deepseek-v4-pro", "deepseek-v4-flash"],
          selected_model: "deepseek-v4-pro",
          source: "live",
          source_message: "Fetched models from provider.",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 DeepSeek" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

    await waitFor(() => expect(screen.getByText(/已获取 2 个候选模型/)).toBeTruthy());
    expect(screen.queryByDisplayValue("deepseek-v4-pro")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    const discoveredModelSelect = screen.getByLabelText("__draft_model_1 实际请求模型") as HTMLSelectElement;
    expect(discoveredModelSelect.tagName).toBe("SELECT");
    fireEvent.change(discoveredModelSelect, { target: { value: "deepseek-v4-pro" } });
    expect(screen.getByDisplayValue("deepseek-v4-pro")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/api/llm/models/refresh" && init?.method === "POST")).toBe(true);
    expect(useAppStore.getState().availableModels).toEqual(["deepseek-v4-flash"]);
  });

  it("waits for an explicit model-list request and keeps discovered models as candidates", async () => {
    const initialPayload: LLMSettingsPayload = {
      provider: "custom",
      active_model: "",
      custom: {
        display_name: "Local gateway",
        has_api_key: true,
        api_key: "test-local-key",
        base_url: "https://gateway.example/v1",
        model: "",
        available_models: [],
        wire_api: "chat",
      },
      provider_history: [{
        provider: "custom",
        provider_id: "local-gateway",
        display_name: "Local gateway",
        has_api_key: true,
        api_key: "test-local-key",
        base_url: "https://gateway.example/v1",
        model: "",
        available_models: [],
        wire_api: "chat",
        updated_at: 10,
      }],
    };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      // Make assertions outside fetch so the UI's failure handler cannot
      // turn a broken request assertion into a misleading empty list.
      return new Response(JSON.stringify({
        provider: "custom",
        provider_id: "local-gateway",
        models: ["model-a", "model-b"],
        selected_model: "model-a",
        source: "live",
        source_message: "Fetched models from provider.",
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={initialPayload}
        settingsPayloadRef={{ current: initialPayload }}
        onProviderChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("尚未添加模型")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /实际请求模型/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [input, init] = fetchMock.mock.calls[0];
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    expect(url).toContain("/api/llm/models/refresh");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    expect(body.custom.base_url).toBe("https://gateway.example/v1");
    expect(body.custom).not.toHaveProperty("api_key");
    expect(String(init?.body)).not.toContain("test-local-key");
    expect(screen.getByText("尚未添加模型")).toBeTruthy();
    expect(screen.queryByDisplayValue("model-a")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    const modelSelect = screen.getByLabelText("__draft_model_1 实际请求模型") as HTMLSelectElement;
    expect(modelSelect.tagName).toBe("SELECT");
    fireEvent.click(screen.getByRole("button", { name: /__draft_model_1 实际请求模型，当前/ }));
    expect(screen.getByRole("option", { name: "model-a" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "model-b" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "model-b" }));
    expect(screen.getByLabelText("model-b 实际请求模型")).toHaveProperty("value", "model-b");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("discovers models for the provider card being edited instead of the active custom provider", async () => {
    const initialPayload: LLMSettingsPayload = {
      provider: "custom",
      active_model: "gpt-5.4",
      custom: {
        display_name: "Lucen",
        has_api_key: true,
        api_key: "test-lucen-key",
        base_url: "https://lucen.cc/v1",
        model: "gpt-5.4",
        available_models: ["gpt-5.4"],
        wire_api: "responses",
      },
      provider_history: [
        {
          provider: "custom",
          provider_id: "lucen",
          display_name: "Lucen",
          has_api_key: true,
          api_key: "test-lucen-key",
          base_url: "https://lucen.cc/v1",
          model: "gpt-5.4",
          available_models: ["gpt-5.4"],
          wire_api: "responses",
          updated_at: 20,
        },
        {
          provider: "custom",
          provider_id: "custom_openai",
          display_name: "bbe.to",
          has_api_key: true,
          api_key: "test-bbe-key",
          base_url: "https://api.bbe.to/v1",
          model: "gpt-5.5",
          available_models: ["gpt-5.5"],
          wire_api: "chat",
          updated_at: 10,
        },
      ],
    };
    const activeLucenPayload: LLMSettingsPayload = {
      provider: "custom",
      active_model: "gpt-5.4",
      custom: {
        display_name: "Lucen",
        has_api_key: true,
        api_key: "test-lucen-key",
        base_url: "https://lucen.cc/v1",
        model: "gpt-5.4",
        available_models: ["gpt-5.4"],
        wire_api: "responses",
      },
      provider_history: [],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/models/refresh")) {
        const body = JSON.parse(String(init?.body));
        expect(body.provider).toBe("custom");
        expect(body.custom.base_url).toBe("https://api.bbe.to/v1");
        expect(body.custom.model).toBe("gpt-5.5");
        return new Response(JSON.stringify({
          provider: "custom",
          provider_id: "custom_openai",
          models: ["mimo-v2.5-pro", "grok-4.3", "gpt-5.5"],
          selected_model: "gpt-5.5",
          source: "live",
          source_message: "Fetched models from provider.",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const settingsPayloadRef = { current: initialPayload };
    const { rerender } = render(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={initialPayload}
        settingsPayloadRef={settingsPayloadRef}
        onProviderChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "编辑 bbe.to" }));
    expect(screen.getByDisplayValue("https://api.bbe.to/v1")).toBeTruthy();

    settingsPayloadRef.current = activeLucenPayload;
    rerender(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={activeLucenPayload}
        settingsPayloadRef={settingsPayloadRef}
        onProviderChange={vi.fn()}
      />,
    );
    expect(screen.getByDisplayValue("https://api.bbe.to/v1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /实际请求模型，当前/ }));
    expect(screen.getByRole("option", { name: "mimo-v2.5-pro" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "grok-4.3" })).toBeTruthy();
  });

  it("preserves model capabilities when leaving an unchanged model ID", async () => {
    const initialPayload = await fetchLLMSettingsMock() as LLMSettingsPayload;
    const metadata = { context_window: 128000, reasoning_effort_levels: ["low", "high"], source: "provider" };
    initialPayload.provider_history![0].model_metadata = { "deepseek-v4-flash": metadata };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(initialPayload)));
    vi.stubGlobal("fetch", fetchMock);
    render(<ProviderTab selectedProvider="custom" settingsPayload={initialPayload} settingsPayloadRef={{ current: initialPayload }} onProviderChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 DeepSeek" }));

    const modelInput = screen.getByRole("textbox", { name: "deepseek-v4-flash 实际请求模型" });
    fireEvent.focus(modelInput);
    fireEvent.blur(modelInput);
    expect((screen.getByRole("spinbutton", { name: "deepseek-v4-flash 上下文窗口" }) as HTMLInputElement).value).toBe("128000");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(init.body)).custom.model_metadata["deepseek-v4-flash"]).toEqual(metadata);
  });

  it("keeps discovered capabilities in the draft until an explicit save", async () => {
    const initialPayload = await fetchLLMSettingsMock() as LLMSettingsPayload;
    initialPayload.provider_history![0].model_metadata = { "deepseek-v4-flash": { context_window: 128000 } };
    const before = structuredClone(initialPayload);
    const payloadRef = { current: initialPayload };
    const onChange = vi.fn();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      source: "live", models: ["deepseek-v4-flash"], selected_model: "deepseek-v4-flash", model_metadata: {},
    })));
    vi.stubGlobal("fetch", fetchMock);
    render(<ProviderTab selectedProvider="custom" settingsPayload={initialPayload} settingsPayloadRef={payloadRef} onProviderChange={vi.fn()} onSettingsPayloadChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 DeepSeek" }));
    expect((screen.getByRole("spinbutton", { name: "deepseek-v4-flash 上下文窗口" }) as HTMLInputElement).value).toBe("128000");
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

    await screen.findByText("已获取 1 个候选模型");
    expect((screen.getByRole("spinbutton", { name: "deepseek-v4-flash 上下文窗口" }) as HTMLInputElement).value).toBe("");
    expect(payloadRef.current).toEqual(before);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "返回提供商列表" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 DeepSeek" }));
    expect((screen.getByRole("spinbutton", { name: "deepseek-v4-flash 上下文窗口" }) as HTMLInputElement).value).toBe("");
    expect(payloadRef.current).toEqual(before);
    expect(onChange).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("drops old model capabilities when the actual model ID changes", async () => {
    const initialPayload = await fetchLLMSettingsMock() as LLMSettingsPayload;
    initialPayload.provider_history![0].model_metadata = { "deepseek-v4-flash": { context_window: 128000 } };
    render(<ProviderTab selectedProvider="custom" settingsPayload={initialPayload} settingsPayloadRef={{ current: initialPayload }} onProviderChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 DeepSeek" }));
    const modelInput = screen.getByRole("textbox", { name: "deepseek-v4-flash 实际请求模型" });
    fireEvent.change(modelInput, { target: { value: "another-model" } });
    fireEvent.blur(modelInput);
    expect((screen.getByRole("spinbutton", { name: "another-model 上下文窗口" }) as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("textbox", { name: "deepseek-v4-flash 实际请求模型" })).toBeNull();
  });

  it("keeps the configured manual model list selectable when discovery is unavailable", async () => {
    const initialPayload: LLMSettingsPayload = {
      provider: "custom",
      active_model: "mimo-v2.5-pro",
      custom: {
        display_name: "bbe.to",
        has_api_key: true,
        api_key: "test-bbe-key",
        base_url: "https://api.bbe.to/v1",
        model: "mimo-v2.5-pro",
        available_models: ["gpt-5.5", "gpt-5.4", "mimo-v2.5-pro"],
        wire_api: "chat",
      },
      provider_history: [{
        provider: "custom",
        provider_id: "custom",
        display_name: "bbe.to",
        has_api_key: true,
        api_key: "test-bbe-key",
        base_url: "https://api.bbe.to/v1",
        model: "mimo-v2.5-pro",
        available_models: ["gpt-5.5", "gpt-5.4", "mimo-v2.5-pro"],
        wire_api: "chat",
        updated_at: 10,
      }],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/models/refresh")) {
        return new Response(JSON.stringify({
          provider: "custom",
          provider_id: "custom",
          models: ["gpt-5.5", "gpt-5.4", "mimo-v2.5-pro"],
          selected_model: "mimo-v2.5-pro",
          source: "manual",
          source_message: "Live model refresh failed or returned no models, keeping manual model list.",
          failure_kind: "model_list_empty",
          retryable: true,
          message: "The provider model-list endpoint returned no models.",
          hint: "Keep the manually configured model or retry model discovery later.",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={initialPayload}
        settingsPayloadRef={{ current: initialPayload }}
        onProviderChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "编辑 bbe.to" }));

    const mappingValue = (modelId: string) =>
      (screen.getByLabelText(`${modelId} 实际请求模型`) as HTMLInputElement).value;
    expect((screen.getByLabelText("默认模型") as HTMLSelectElement).value).toBe("mimo-v2.5-pro");
    expect(mappingValue("mimo-v2.5-pro")).toBe("mimo-v2.5-pro");
    expect(mappingValue("gpt-5.5")).toBe("gpt-5.5");
    expect(mappingValue("gpt-5.4")).toBe("gpt-5.4");

    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.getByText(/Provider 返回了空模型列表/)).toBeTruthy();
    expect(screen.getByText(/已保留手动输入的模型/)).toBeTruthy();
    expect(mappingValue("gpt-5.5")).toBe("gpt-5.5");
    expect(mappingValue("gpt-5.4")).toBe("gpt-5.4");
  });

  it("does not probe a model when opening its provider settings", async () => {
    const initialPayload = await fetchLLMSettingsMock() as LLMSettingsPayload;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<ProviderTab selectedProvider="custom" settingsPayload={initialPayload} settingsPayloadRef={{ current: initialPayload }} onProviderChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 DeepSeek" }));
    expect(screen.queryByRole("button", { name: "鉴权" })).toBeNull();
    expect(screen.queryByRole("button", { name: "检查连接" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses and persists an explicit direct network path for one provider profile", async () => {
    const tokenRhythmSection = {
      display_name: "TokenRhythm",
      has_api_key: true,
      api_key: "",
      base_url: "https://tokenrhythm.studio/v1",
      model: "glm-5.2",
      available_models: ["glm-5.2"],
      wire_api: "chat" as const,
      proxy_mode: "inherit" as const,
    };
    const initialPayload: LLMSettingsPayload = {
      provider: "custom",
      active_model: "glm-5.2",
      custom: tokenRhythmSection,
      provider_history: [{
        provider: "custom",
        provider_id: "tokenrhythm",
        ...tokenRhythmSection,
        updated_at: 10,
      }],
    };
    const savedSection = {
      ...tokenRhythmSection,
      proxy_mode: "direct" as const,
    };
    fetchLLMSettingsMock.mockResolvedValueOnce(initialPayload);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/llm/settings") && init?.method === "PUT") {
        return new Response(JSON.stringify({
          provider: "custom",
          active_model: savedSection.model,
          custom: savedSection,
          provider_history: [{
            provider: "custom",
            provider_id: "tokenrhythm",
            ...savedSection,
            updated_at: 20,
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑 TokenRhythm" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);

    const networkSelect = screen.getByLabelText("网络连接") as HTMLSelectElement;
    expect(networkSelect.value).toBe("inherit");
    fireEvent.change(networkSelect, { target: { value: "direct" } });
    expect(screen.getByText(/忽略 MiniCode 与系统进程代理/)).toBeTruthy();

    expect(screen.queryByRole("button", { name: "鉴权" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/llm/settings"))).toBe(true));
    const saveCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/llm/settings"));
    expect(JSON.parse(String(saveCall?.[1]?.body)).custom.proxy_mode).toBe("direct");

    fireEvent.click(await screen.findByRole("button", { name: "编辑 TokenRhythm" }));
    fireEvent.click(screen.getByText("高级设置"));
    expect((screen.getByLabelText("网络连接") as HTMLSelectElement).value).toBe("direct");
  });

  it("syncs the active session when using a provider card", async () => {
    computerUseFixture.sessionId = "settings-provider-session";
    useAppStore.setState({ isConnected: true, conversationId: "settings-provider-owner", workingDirectory: "C:/settings-provider",
      conversations: [{ id: "settings-provider-owner", title: "Provider owner", updatedAt: "2026-10-28T00:00:00.000Z" }] });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      // The API default applies to this chat only after it confirms no official account binding.
      if (url.includes("/api/official-agents/conversations/")) {
        return new Response(JSON.stringify({ binding: null, models: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/llm/settings") && init?.method === "PUT") {
        return new Response(JSON.stringify({
          provider: "openai",
          active_model: "gpt-5",
          openai: {
            display_name: "OpenAI",
            has_api_key: true,
            api_key: "test-openai-key",
            base_url: "https://api.openai.com/v1",
            model: "gpt-5",
            available_models: ["gpt-5"],
            wire_api: "responses",
          },
          provider_history: [
            {
              provider: "openai",
              provider_id: "openai_official",
              display_name: "OpenAI",
              has_api_key: true,
              api_key: "test-openai-key",
              base_url: "https://api.openai.com/v1",
              model: "gpt-5",
              available_models: ["gpt-5"],
              wire_api: "responses",
              updated_at: 20,
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("provider"));
    fireEvent.click(await screen.findByRole("button", { name: "OpenAI 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "切换提供商" }));
    expect(fetchLLMSettingsMock).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(awaitCommandResultMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "llm.config.set",
      provider: "openai",
      source: "settings.provider.activate",
    })));
    expect(sendClientCommand).not.toHaveBeenCalledWith({
      type: "runtime.capabilities.inspect",
      source: "settings.provider.save",
    }, { silent: true });
  });

  it("redirects a legacy scheduler settings destination to the Codex Scheduled page", async () => {
    closeAutomations();
    useAppStore.setState({
      settingsOpen: false,
      settingsTab: "scheduler",
      scheduledTasks: [],
      conversationId: "conv-memory",
      workingDirectory: "C:/A",
      isConnected: true,
      conversations: [{ id: "conv-memory", title: "Memory", updatedAt: "2026-08-02T00:00:00.000Z" }],
    });
    render(<SettingsCenter />);

    act(() => useAppStore.setState({ settingsOpen: true }));

    await waitFor(() => expect(getAutomationsPageState().open).toBe(true));
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(fetchLLMSettingsMock).not.toHaveBeenCalled();
    expect(awaitCommandResultMock).not.toHaveBeenCalledWith(expect.objectContaining({
      type: "scheduler.list",
      owner_conversation_id: "conv-memory",
    }));
    await flushSettingsAct();
    closeAutomations();
  });

  it("shows and saves feature flag overrides from the settings center", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/settings/feature-flags") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({
          flags: [
            {
              name: "global_search",
              default: true,
              enabled: true,
              source: "default",
              override: null,
              env_var: "MINICODE_FEATURE_GLOBAL_SEARCH",
              env_override: null,
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/settings/feature-flags") && init?.method === "PUT") {
        return new Response(JSON.stringify({
          flags: [
            {
              name: "global_search",
              default: true,
              enabled: false,
              source: "settings",
              override: false,
              env_var: "MINICODE_FEATURE_GLOBAL_SEARCH",
              env_override: null,
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    act(() => useAppStore.getState().setSettingsTab("features"));
    await waitFor(() => expect(screen.getByRole("button", { name: /^界面/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^界面/ }));
    await waitFor(() => expect(screen.getByText("全局搜索")).toBeTruthy());
    expect(fetchLLMSettingsMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^覆盖 全局搜索，当前：/ }));
    fireEvent.click(screen.getByRole("option", { name: "关闭" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "http://test.local/api/settings/feature-flags",
      expect.objectContaining({ method: "PUT" }),
    ));
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({ flags: { global_search: false } });
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "runtime.capabilities.inspect",
      source: "settings.feature_flags",
    }, { silent: true });
    expect(screen.getByRole("button", { name: "覆盖 全局搜索，当前：关闭" })).toBeTruthy();
  });

  it("shows local plugins and toggles plugin enablement from settings", async () => {
    let pluginEnabled = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(url).pathname.endsWith("/api/plugins/marketplaces")) return new Response(JSON.stringify({ marketplaces: [] }), { status: 200 });
      if (url.split("?")[0].endsWith("/api/plugins") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({
          plugins: [
            {
              name: "demo-plugin",
              description: "Local workflow shortcuts",
              version: "1.0.0",
              path: "C:\\Users\\ago\\.minicode\\plugins\\demo-plugin",
              manifest_path: "C:\\Users\\ago\\.minicode\\plugins\\demo-plugin\\.minicode-plugin\\plugin.json",
              command_count: 2,
              skill_count: 1,
              enabled: pluginEnabled,
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/plugins/demo-plugin/state") && init?.method === "PUT") {
        pluginEnabled = JSON.parse(String(init.body)).enabled;
        return new Response(JSON.stringify({
          plugins: [
            {
              name: "demo-plugin",
              description: "Local workflow shortcuts",
              path: "C:\\Users\\ago\\.minicode\\plugins\\demo-plugin",
              command_count: 2,
              skill_count: 1,
              enabled: false,
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsCenter />);

    fireEvent.click(screen.getByRole("button", { name: /插件/ }));
    await waitFor(() => expect(screen.getByText("demo-plugin")).toBeTruthy());
    expect(fetchLLMSettingsMock).not.toHaveBeenCalled();
    expect(screen.queryByText("1 个技能")).toBeNull();

    fireEvent.click(screen.getByLabelText("停用插件 demo-plugin"));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "http://test.local/api/plugins/demo-plugin/state",
      expect.objectContaining({ method: "PUT" }),
    ));
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({ enabled: false, workspace_root: useAppStore.getState().workingDirectory });
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "skills.list" }, { silent: true });
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "mcp.list" }, { silent: true });
    expect(sendClientCommand).toHaveBeenCalledWith({
      type: "runtime.capabilities.inspect",
      source: "settings.plugins",
    }, { silent: true });
    await waitFor(() => expect(screen.getByRole("switch", { name: "启用插件 demo-plugin" }).getAttribute("aria-checked")).toBe("false"));
  });

  it("adds a local marketplace and installs its canonical catalog plugin without a custom developer panel", async () => {
    let registered = false, installed = false;
    const market = { name: "local-team", status: "ready", source: { source: "directory", path: "C:/team-market" },
      materialized_path: "C:/cached/team", plugins: [{ id: "review@local-team", name: "review", description: "Local review workflow" }] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces") && init?.method === "POST") {
        registered = true;
        return new Response(JSON.stringify({ marketplace: market, already_added: false }), { status: 200 });
      }
      if (url.pathname.endsWith("/marketplaces")) return new Response(JSON.stringify({ marketplaces: registered ? [market] : [] }), { status: 200 });
      if (url.pathname.endsWith("/install")) {
        installed = true;
        return new Response(JSON.stringify({ plugins: [], runtime_refresh: { ok: true } }), { status: 200 });
      }
      return new Response(JSON.stringify({ plugins: installed ? [{ id: "review@local-team", name: "review", marketplace: "local-team", path: "C:/plugins/review", enabled: true }] : [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ settingsTab: "connectors" });
    render(<><SettingsCenter /><SkillsMarketplace /></>);
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加插件市场" }));
    fireEvent.change(screen.getByRole("textbox", { name: "来源", exact: true }), { target: { value: "C:/team-market" } });
    fireEvent.click(screen.getByRole("button", { name: "添加市场", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
    expect(useAppStore.getState().skillsMarketplaceSelectedCategoryId).toBe("local-team");
    const install = await screen.findByRole("button", { name: "安装插件 review@local-team" });
    await waitFor(() => expect(install).toHaveProperty("disabled", false));
    fireEvent.click(install);
    fireEvent.click(await screen.findByTestId("plugin-install-confirm"));
    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => String(input).endsWith("/install") && init?.method === "POST")).toBe(true));
    const add = fetchMock.mock.calls.find(([input, init]) => new URL(String(input)).pathname.endsWith("/marketplaces") && init?.method === "POST")!;
    expect(JSON.parse(String(add[1]?.body))).toEqual({ source: "C:/team-market", ref_name: null, sparse_paths: null, workspace_root: useAppStore.getState().workingDirectory });
    const installation = fetchMock.mock.calls.find(([input, init]) => String(input).endsWith("/install") && init?.method === "POST")!;
    expect(JSON.parse(String(installation[1]?.body))).toEqual({ plugin_name: "review", marketplace: "local-team", refresh_marketplace: false, workspace_root: useAppStore.getState().workingDirectory });
    expect(screen.queryByRole("textbox", { name: "插件文件夹或安装包路径" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打包", exact: true })).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => /\/(?:import|validate|package)$/.test(String(input)))).toBe(false);
  });

  it("renders owner-scoped OAuth evidence, never auto-opens it, and sends owner-complete commands", async () => {
    const payload: LLMSettingsPayload = {
      provider: "openai",
      active_model: "gpt-5",
      openai: {
        display_name: "OpenAI",
        has_api_key: false,
        api_key: "",
        base_url: "https://api.openai.com/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
      },
      provider_history: [{
        provider: "openai",
        provider_id: "openai_official",
        display_name: "OpenAI",
        has_api_key: false,
        api_key: "",
        base_url: "https://api.openai.com/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
        updated_at: 1,
      }],
    };
    const popup = { opener: window } as unknown as Window;
    const webOpen = vi.spyOn(window, "open").mockReturnValue(popup);
    awaitCommandResultMock.mockImplementation(async (command: { type: string }) => ({
      type: "command.result",
      command: command.type,
      level: "success",
      message: "",
      data: command.type === "llm.provider.oauth.status"
        ? { oauth_supported: true, configured: false }
        : {},
    }));
    useAppStore.setState({
      conversationId: "conv-oauth",
      providerOAuthFlowsByConversation: {
        "conv-oauth": {
          openai: {
            conversationId: "conv-oauth",
            provider: "openai",
            phase: "device_code",
            url: "https://auth.openai.com/oauth/authorize?state=expected",
            instructions: "Complete login in the browser.",
            userCode: "ABCD-EFGH",
            verificationUri: "https://auth.openai.com/codex/device",
            intervalSeconds: 5,
            expiresInSeconds: 900,
            expiresAt: Date.now() + 900_000,
            message: "Waiting for approval.",
            links: [{ url: "https://help.openai.com/oauth", label: "OAuth help" }],
            updatedAt: Date.now(),
            eventSeq: 40,
          },
        },
      },
    });

    render(
      <ProviderTab
        selectedProvider="openai"
        settingsPayload={payload}
        settingsPayloadRef={{ current: payload }}
        onProviderChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
    expect(screen.getByText("Complete login in the browser.")).toBeTruthy();
    expect(screen.getByText("Waiting for approval.")).toBeTruthy();
    expect(screen.getByText("ABCD-EFGH")).toBeTruthy();
    expect(screen.getByText(/轮询间隔：5 秒/)).toBeTruthy();
    expect(screen.getByText("https://auth.openai.com/oauth/authorize?state=expected")).toBeTruthy();
    expect(screen.getByText("https://auth.openai.com/codex/device")).toBeTruthy();
    expect(screen.getByText("OAuth help")).toBeTruthy();
    expect(webOpen).not.toHaveBeenCalled();
    expect(openExternalMock).not.toHaveBeenCalled();

    await waitFor(() => expect(awaitCommandResultMock).toHaveBeenCalledWith({
      type: "llm.provider.oauth.status",
      provider: "openai",
      conversation_id: "conv-oauth",
    }));

    const openButtons = screen.getAllByRole("button", { name: "打开" });
    fireEvent.click(openButtons[0]);
    expect(webOpen).toHaveBeenCalledWith(
      "https://auth.openai.com/oauth/authorize?state=expected",
      "_blank",
      "noopener,noreferrer",
    );
    expect(popup.opener).toBeNull();

    desktopModeMock.mockReturnValue(true);
    fireEvent.click(openButtons[1]);
    await waitFor(() => expect(openExternalMock).toHaveBeenCalledWith(
      "https://auth.openai.com/codex/device",
    ));

    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await waitFor(() => expect(awaitCommandResultMock).toHaveBeenCalledWith({
      type: "llm.provider.oauth.login",
      provider: "openai",
      conversation_id: "conv-oauth",
    }));
    await waitFor(() => expect(
      useAppStore.getState().providerOAuthFlowsByConversation["conv-oauth"]?.openai,
    ).toBeUndefined());
  });

  it("refuses to open an unsafe OAuth projection even if local state is corrupted", () => {
    const payload: LLMSettingsPayload = {
      provider: "openai",
      active_model: "gpt-5",
      openai: {
        display_name: "OpenAI",
        has_api_key: false,
        api_key: "",
        base_url: "https://api.openai.com/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
      },
      provider_history: [{
        provider: "openai",
        provider_id: "openai_official",
        display_name: "OpenAI",
        has_api_key: false,
        api_key: "",
        base_url: "https://api.openai.com/v1",
        model: "gpt-5",
        available_models: ["gpt-5"],
        wire_api: "responses",
        updated_at: 1,
      }],
    };
    const webOpen = vi.spyOn(window, "open").mockReturnValue(null);
    useAppStore.setState({
      conversationId: "conv-oauth",
      providerOAuthFlowsByConversation: {
        "conv-oauth": {
          openai: {
            conversationId: "conv-oauth",
            provider: "openai",
            phase: "auth_url",
            url: "javascript:alert(document.cookie)",
            updatedAt: Date.now(),
          },
        },
      },
    });

    render(
      <ProviderTab
        selectedProvider="openai"
        settingsPayload={payload}
        settingsPayloadRef={{ current: payload }}
        onProviderChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
    fireEvent.click(screen.getByRole("button", { name: "打开" }));

    expect(webOpen).not.toHaveBeenCalled();
    expect(openExternalMock).not.toHaveBeenCalled();
  });

  it("aligns toolbar-compact search typography, switch thumb, and scoped dropdown surface", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/overlays/SettingsCenter.css"), "utf8");
    const sharedCss = readFileSync(resolve(process.cwd(), "src/styles/shared-controls.css"), "utf8");

    expect(css).toMatch(/\.settings-search input\s*\{[^}]*box-shadow:\s*none;[^}]*font-size:\s*var\(--text-sm\);[^}]*font-weight:\s*var\(--font-ui-weight\);[^}]*line-height:\s*20px;/s);
    expect(css).toMatch(/\.settings-search-result\[data-highlighted\]\s*\{\s*background:\s*var\(--settings-nav-hover\)\s*!important;/);
    expect(sharedCss).toMatch(/\.settings-toggle > span\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;[^}]*border:\s*1px solid currentColor;[^}]*color:\s*white;[^}]*background:\s*currentColor;/s);
    expect(css).toMatch(/:root:has\(\.settings-workspace \.settings-select\[data-open="true"\]\)\s*\.mc-select-popover\[data-settings-select="true"\]\s*\{[^}]*color-mix\(in oklab,\s*var\(--menu-surface\) 90%,\s*transparent\)[^}]*backdrop-filter:\s*blur\(8px\);/s);

    render(<SettingsCenter />);
    const trigger = await screen.findByRole("button", { name: /^发送消息，当前：/ });
    const selectRoot = trigger.closest(".settings-select")!;
    expect(selectRoot.getAttribute("data-open")).toBe("false");
    fireEvent.click(trigger);
    expect(selectRoot.getAttribute("data-open")).toBe("true");
    const popover = document.querySelector<HTMLElement>('.mc-select-popover[data-settings-select="true"]')!;
    expect(popover).toBeTruthy();
  });

  it("uses outer ring fallback in light mode and inset ring fallback in dark mode for generic settings select menus", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const styleEl = document.createElement("style");
    styleEl.textContent = readFileSync(resolve(process.cwd(), "src/overlays/SettingsCenter.css"), "utf8");
    document.head.appendChild(styleEl);
    const prevTheme = document.documentElement.getAttribute("data-theme");
    try {
      render(<SettingsCenter />);
      const trigger = await screen.findByRole("button", { name: /^发送消息，当前：/ });
      fireEvent.click(trigger);
      const popover = document.querySelector<HTMLElement>('.mc-select-popover[data-settings-select="true"]')!;
      expect(popover).toBeTruthy();

      document.documentElement.setAttribute("data-theme", "light");
      const lightBoxShadow = getComputedStyle(popover).getPropertyValue("box-shadow").trim();
      expect(lightBoxShadow).toMatch(/^var\(--settings-menu-shadow,\s*0 0 0 \.5px .+,\s*0 8px 16px -4px rgb\(0 0 0 \/ 12%\)\)$/);
      expect(lightBoxShadow).not.toContain("inset");

      document.documentElement.setAttribute("data-theme", "dark");
      const darkBoxShadow = getComputedStyle(popover).getPropertyValue("box-shadow").trim();
      expect(darkBoxShadow).toMatch(/^var\(--settings-menu-shadow,\s*inset 0 0 0 \.5px .+,\s*0 8px 16px -4px rgb\(0 0 0 \/ 12%\)\)$/);

      // Ensure explicit --settings-menu-shadow takes precedence over the fallback in dark mode.
      popover.style.setProperty("--settings-menu-shadow", "0 2px 4px rgb(0 0 0 / 20%)");
      expect(getComputedStyle(popover).getPropertyValue("--settings-menu-shadow").trim()).toBe("0 2px 4px rgb(0 0 0 / 20%)");
      expect(getComputedStyle(popover).getPropertyValue("box-shadow").trim()).toMatch(/^var\(--settings-menu-shadow,\s*inset /);
    } finally {
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      styleEl.remove();
    }
  });
});


it("waits for fresh inventory when returning after installing a plugin in the directory", async () => {
  let installed = false;
  let release!: (value: Response) => void;
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    if (new URL(String(input)).pathname === "/api/plugins" && installed) return new Promise<Response>(resolve => { release = resolve; });
    return Promise.resolve(Response.json({plugins: [], marketplaces: []}));
  });
  vi.stubGlobal("fetch", fetchMock);
  useAppStore.setState({settingsOpen: true, settingsTab: "plugins"});
  render(<SettingsCenter />);
  expect(useAppStore.getState().settingsTab).toBe("plugins");
  act(() => useAppStore.setState({settingsOpen: false}));
  installed = true;
  act(() => useAppStore.setState({settingsOpen: true, settingsTab: "plugins"}));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  expect(useAppStore.getState().settingsTab).toBe("plugins");
  await act(async () => release(Response.json({plugins: [{id: "new@local", name: "new", path: "/plugins/new", enabled: true}]})));
  expect(useAppStore.getState().settingsTab).toBe("plugins");
  expect(await screen.findByText("new")).toBeTruthy();
  cleanup();
});

describe("SettingsCenter search IME Escape and narrow layout", () => {
  beforeEach(() => {
    cleanup();
    useAppStore.setState({ settingsOpen: true, settingsTab: "general" });
  });
  afterEach(() => {
    cleanup();
    useAppStore.setState({ settingsOpen: false, settingsTab: "general" });
  });

  it("keeps SettingsCenter open and retains search state when IME composition dispatches Escape or Enter, then clears and closes on plain Escape", async () => {
    const view = render(<SettingsCenter />);
    await flushSettingsAct();
    const searchbox = await within(view.container).findByRole("searchbox", { name: "搜索设置" }) as HTMLInputElement;
    fireEvent.change(searchbox, { target: { value: "麦克风" } });
    fireEvent.keyDown(searchbox, { key: "ArrowDown" });
    const initialHighlighted = view.container.querySelectorAll(".settings-search-result[data-highlighted]");
    expect(initialHighlighted.length).toBe(1);

    const composingEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true });
    act(() => { searchbox.dispatchEvent(composingEscape); });
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(searchbox.value).toBe("麦克风");
    expect(view.container.querySelectorAll(".settings-search-result[data-highlighted]").length).toBe(1);

    const ime229Escape = new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true });
    act(() => { searchbox.dispatchEvent(ime229Escape); });
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(searchbox.value).toBe("麦克风");

    const composingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true });
    act(() => { searchbox.dispatchEvent(composingEnter); });
    expect(useAppStore.getState().settingsTab).toBe("general");
    expect(useAppStore.getState().settingsOpen).toBe(true);

    fireEvent.keyDown(searchbox, { key: "Escape" });
    expect(searchbox.value).toBe("");
    expect(useAppStore.getState().settingsOpen).toBe(true);

    const plainEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { searchbox.dispatchEvent(plainEscape); });
    expect(useAppStore.getState().settingsOpen).toBe(false);
    await flushSettingsAct();
  });

  it("marks active search state on settings navigation and defines vertical non-overlapping narrow search CSS", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/overlays/SettingsCenter.css"), "utf8");

    expect(css).toMatch(/\.settings-search-results\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;[^}]*width:\s*100%;/s);
    expect(css).toMatch(/@media\s*\(max-width:\s*760px\)[\s\S]*\.settings-center-tabs\[data-search-active="true"\]\s*\{[^}]*flex-direction:\s*column;[^}]*overflow-y:\s*auto;/s);
    expect(css).toMatch(/@media\s*\(max-width:\s*760px\)[\s\S]*\.settings-center-tab:not\(\.settings-search-result\)/s);
    expect(css).toMatch(/@media\s*\(max-width:\s*760px\)[\s\S]*\.settings-center\s+\.settings-center-tabs\[data-search-active="true"\]\s+\.settings-search-result-detailed\s*\{[^}]*height:\s*auto;[^}]*min-height:\s*44px;/s);

    const view = render(<SettingsCenter />);
    const nav = await within(view.container).findByRole("navigation", { name: "设置" });
    const navigationList = nav.querySelector<HTMLElement>("[data-settings-nav-scroll-container]")!;
    expect(navigationList.getAttribute("data-search-active")).toBeNull();

    const searchbox = within(view.container).getByRole("searchbox", { name: "搜索设置" }) as HTMLInputElement;
    fireEvent.change(searchbox, { target: { value: "模型" } });
    expect(navigationList.getAttribute("data-search-active")).toBe("true");
    const detailedResults = nav.querySelectorAll(".settings-search-result-detailed");
    expect(detailedResults.length).toBeGreaterThan(1);
    expect(detailedResults[0].querySelector(".settings-center-tab-label")?.textContent).toBeTruthy();
    expect(detailedResults[0].querySelector(".settings-search-result-panel")?.textContent).toBeTruthy();

    fireEvent.change(searchbox, { target: { value: "" } });
    expect(navigationList.getAttribute("data-search-active")).toBeNull();
    await flushSettingsAct();
  });

  it("applies integrationSearch when openSettings navigates to plugins and clears pending search afterward", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/plugins/marketplaces")) return Response.json({ marketplaces: [] });
      if (url.includes("/api/plugins")) {
        return Response.json({
          plugins_enabled: true,
          plugins: [
            { id: "target@external-claude", name: "Target", description: "Imported plugin", path: "/p/target", enabled: true },
            { id: "other@external-claude", name: "Other", description: "Other plugin", path: "/p/other", enabled: true },
          ],
        });
      }
      return Response.json({});
    });
    try {
      act(() => { useAppStore.setState({ settingsOpen: true, settingsTab: "import" }); });
      render(<SettingsCenter />);
      act(() => { openSettings("plugins", { integrationSearch: "target@external-claude" }); });

      const searchInput = await screen.findByRole("textbox", { name: "搜索插件" }) as HTMLInputElement;
      expect(searchInput.value).toBe("target@external-claude");
      await waitFor(() => expect(screen.getByText("Target")).toBeTruthy());
      expect(screen.queryByText("Other")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
      expect(searchInput.value).toBe("");
      await waitFor(() => expect(screen.getByText("Other")).toBeTruthy());
    } finally {
      fetchMock.mockRestore();
    }
  });
});

function SettingsPageHistoryBridge() {
  usePageHistory();
  return null;
}

describe("Batch 61 settings nav groups, notifications, search catalog, code navigation, and agent editor entry", () => {
  beforeEach(() => {
    cleanup();
    desktopModeMock.mockReturnValue(true);
    desktopPreferences.update.mockReset().mockResolvedValue(undefined);
    desktopPreferences.pendingKeys = new Set();
    notificationSoundPreview.mockReset().mockResolvedValue(true);
    notificationPermissionFixture.status = null;
    notificationPermissionFixture.query.mockClear();
    desktopPreferences.value = {
      defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system", terminalShell: "shell", localeOverride: "zh-CN",
      confirmBeforeClose: "keyboardOnly", showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 7,
      localHistoryCompression: false, turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true,
      questionNotifications: true, notificationSound: "default", preventSleepWhileRunning: false, composerPlainTextMode: false,
      defaultWorkspaceFullView: false, popoutWindowShortcut: null, popoutWindowProjectlessDefault: false, confettiEnabled: false,
      urlOpenTarget: "external-browser", localUrlOpenTarget: "in-app-browser", showFullUrl: false, annotationScreenshotsMode: "always",
    };
    pluginsFeature.enabled = true;
    computerUseFixture.sessionId = null;
    computerUseFixture.data = null;
    appshotsNative.api = null;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://test.local");
      if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
      if (url.pathname === "/api/plugins/marketplaces") return Response.json({ marketplaces: [] });
      if (url.pathname === "/api/settings/computer-use") return Response.json(null);
      if (url.pathname === "/api/settings/agent-config") return Response.json(defaultAgentConfigSnapshot);
      if (url.pathname === "/api/settings/import/detect") return Response.json({ detection_id: "empty", items: [], issues: [] });
      if (url.pathname === "/api/settings/import") return Response.json({ providers: [], history: [], sync: { enabled: false, item_types: [] }, connected_provider_ids: [], item_types: [], running_import: null });
      if (url.pathname === "/api/settings/code-navigation") return Response.json({ host_id: "local", enabled: true, projects: [], languages: [], servers: [] });
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }));
    useSettingsHostStore.setState({ selectedHostId: "local", hosts: [{ id: "local", displayName: "Local", kind: "local" }], error: "" });
    useAppStore.setState({
      settingsOpen: true,
      settingsTab: "general",
      agentEditorOpen: false,
      workingDirectory: "/workspace/alpha",
      runtimeCapabilities: { feature_flags: { agent_editor: { enabled: true, source: "default" } } },
      draft: "Keep settings parity draft",
      pageNavigation: { activeRoot: "home", roots: { home: { entries: [{ kind: "settings", tab: "general", browserSection: "general" }], index: 0 } }, areas: {}, pending: null },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    notificationPermissionFixture.status = null;
    useAppStore.setState({ settingsOpen: false, settingsTab: "general", agentEditorOpen: false });
  });

  it("matches Codex App and Data & Privacy sidebar groups and standalone Notifications page with history", async () => {
    render(<><SettingsPageHistoryBridge /><SettingsCenter /></>);
    const nav = screen.getByRole("navigation", { name: "设置" });
    const groupNodes = Array.from(nav.querySelectorAll(".settings-nav-group"));
    expect(groupNodes.map((node) => node.querySelector(".settings-nav-group-label")?.textContent)).toEqual([
      "应用", "数据与隐私", "集成", "编码",
    ]);
    expect(Array.from(groupNodes[0].querySelectorAll("button[data-settings-panel]")).map((b) => b.dataset.settingsPanel)).toEqual([
      "general", "appearance", "notifications", "voice", "config", "personalization", "pets", "shortcuts",
    ]);
    expect(Array.from(groupNodes[1].querySelectorAll("button[data-settings-panel]")).map((b) => b.dataset.settingsPanel)).toEqual([
      "import", "archived", "storage",
    ]);
    expect(Array.from(groupNodes[3].querySelectorAll("button[data-settings-panel]")).map((b) => b.dataset.settingsPanel)).toEqual([
      "hooks", "connections", "codeReview", "workspaceGit", "advanced", "worktrees",
    ]);

    // GeneralTab no longer embeds Notification switches/selects
    expect(screen.queryByRole("switch", { name: "启用权限通知" })).toBeNull();

    // Navigate to dedicated Notifications page
    fireEvent.click(within(nav).getByRole("button", { name: "通知", exact: true }));
    expect(useAppStore.getState().settingsTab).toBe("notifications");
    expect(await screen.findByRole("button", { name: "轮次完成通知，当前：仅在未聚焦时" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "启用权限通知" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "启用问题通知" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "通知提示音，当前：默认" })).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "启用权限通知" }));
    expect(desktopPreferences.update).toHaveBeenCalledExactlyOnceWith({ permissionNotifications: false }, { silent: true });

    // Forward/back navigation restores notifications tab
    act(() => navigatePageHistory(-1));
    await waitFor(() => expect(useAppStore.getState().settingsTab).toBe("general"));
    act(() => navigatePageHistory(1));
    await waitFor(() => expect(useAppStore.getState().settingsTab).toBe("notifications"));
    expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
  });

  it.each([
    ["zh-CN", "搜索设置", "已归档的聊天", "已归档的聊天，设备存储", "清除设置搜索", "未找到结果"],
    ["en-US", "Search settings", "Archived chats", "Archived chats, Device storage", "Clear settings search", "No results found"],
  ])("opens the exact archive page first and leaves its separate storage row reachable in %s", async (locale, label, title, row, clear, empty) => {
    render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    const search = screen.getByRole("searchbox", { name: label });
    const nav = document.querySelector<HTMLElement>(".settings-center-tabs")!;
    search.focus();
    fireEvent.change(search, { target: { value: title } });
    const buttons = within(nav).getAllByRole("button");
    expect(buttons.slice(0, 2).map(button => button.getAttribute("aria-label"))).toEqual([title, row]);
    expect(within(nav).queryAllByRole("heading", { level: 2 })).toHaveLength(0);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(buttons[0].id);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useAppStore.getState().settingsTab).toBe("archived");
    expect(await screen.findByRole("heading", { name: title, level: 1 })).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/settings/storage"))).toBe(false);
    expect(search).toHaveProperty("value", title);
    nav.scrollTop = 95;
    fireEvent.change(search, { target: { value: "no-setting-matches-987654" } });
    expect(nav.scrollTop).toBe(0);
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);
    expect(within(nav).getByText(empty)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: clear }));
    expect(document.activeElement).toBe(search);
    expect(within(nav).getByRole("button", { name: title }).getAttribute("aria-current")).toBe("page");
    expect(within(nav).getAllByRole("heading", { level: 2 }).map(heading => heading.textContent)).toEqual(
      locale === "zh-CN" ? ["应用", "数据与隐私", "集成", "编码"] : ["App", "Data & Privacy", "Integrations", "Coding"],
    );
    expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
  });

  it.each([false, true])("routes companion search to the live recorder, rows and size dialog (interrupted: %s)", async interrupted => {
    desktopModeMock.mockReturnValue(true);
    const subscribers = new Set<(s: DesktopPetState) => void>();
    const data: DesktopPetState = {
      selectedPetId: "codex", size: 112, petVisible: true, miniOpen: false, petVisibility: "always-visible",
      openAvatarOverlayShortcut: null, petDirectory: "/test/pets", reducedMotion: true, mutedConversationIds: [], issues: [],
      pets: [{ id: "codex", assetRef: "codex", displayName: "Codex", description: "Original", spriteVersionNumber: 2, updatedAt: 0 }],
      activity: { running: false, waiting: false, failed: false, review: false, tasks: [] },
    };
    let resolvePage!: (snapshot: DesktopPetState) => void;
    const pendingPage = new Promise<DesktopPetState>(resolve => { resolvePage = resolve; });
    const api = { getState: vi.fn(async () => useAppStore.getState().settingsTab === "pets" ? pendingPage : data),
      getSprite: vi.fn(async () => "data:image/webp;base64,fixture"),
      onStateChanged: (fn: (s: DesktopPetState) => void) => { subscribers.add(fn); return () => subscribers.delete(fn); },
      update: vi.fn(), setOpenAvatarOverlayShortcut: vi.fn() };
    companionNative.api = api;
    try {
      const view = render(<SettingsCenter />);
      const nav = within(screen.getByRole("navigation", { name: "设置" }));
      const search = nav.getByRole("searchbox", { name: "搜索设置" });
      const query = (value: string) => fireEvent.change(search, { target: { value } });
      const result = (title: string) => nav.findByRole("button", { name: title + "，迷你界面和智能伙伴" });
      query("显示迷你界面");
      fireEvent.click(await result("显示迷你界面"));
      const shortcut = await screen.findByTestId("pet-overlay-shortcut-record");
      expect(shortcut).toHaveProperty("disabled", true);
      if (interrupted) {
        fireEvent.pointerDown(search);
        search.focus();
      }
      await act(async () => resolvePage(data));
      if (interrupted) {
        expect(shortcut).toHaveProperty("disabled", false);
        expect(document.activeElement).toBe(search);
        fireEvent.click(await result("显示迷你界面"));
      }
      await waitFor(() => expect(document.activeElement).toBe(shortcut));
      for (const [text, title, id] of [
        ["按需显示", "可见性", "pets-visibility"], ["始终可见", "可见性", "pets-visibility"],
        ["创建智能伙伴", "创建智能伙伴", "pets-create-mini"], ["我的智能伙伴", "我的智能伙伴", "pets-collection"],
        ["显示迷你界面", "显示迷你界面", "pets-mini-shortcut"],
      ]) {
        query(text);
        fireEvent.click(await result(title));
        await waitFor(() => expect(document.activeElement?.id).toBe(id));
      }
      act(() => useAppStore.getState().setSettingsTab("general"));
      let resolveReload!: (snapshot: DesktopPetState) => void;
      api.getState.mockImplementationOnce(() => new Promise(resolve => { resolveReload = resolve; }));
      query("创建智能伙伴");
      fireEvent.click(await result("创建智能伙伴"));
      const create = await screen.findByRole("button", { name: "创建智能伙伴" });
      expect(create).toHaveProperty("disabled", true);
      expect(document.activeElement).not.toBe(create);
      await act(async () => resolveReload(data));
      await waitFor(() => expect(document.activeElement).toBe(create));
      expect(api.update).not.toHaveBeenCalled();
      expect(api.setOpenAvatarOverlayShortcut).not.toHaveBeenCalled();
      query("智能伙伴大小");
      const size = await result("智能伙伴大小");
      for (let i = 0; i < 2; i++) {
        if (interrupted && i === 1) act(() => useAppStore.getState().setSettingsTab("general"));
        fireEvent.click(size);
        const dialog = await screen.findByRole("dialog", { name: "自定义智能伙伴" });
        expect(within(dialog).getByRole("slider")).toHaveProperty("value", "112");
        fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
        expect(dialog.isConnected).toBe(true);
        fireEvent.keyDown(dialog, { key: "Escape" });
        expect(dialog.isConnected).toBe(false);
        expect(useAppStore.getState().settingsTab).toBe("pets");
      }
      act(() => subscribers.forEach(fn => fn({ ...data, selectedPetId: null })));
      await waitFor(() => expect(size.isConnected).toBe(false));
      query("可见性");
      expect(await result("可见性")).toBeTruthy();
      view.unmount();
      expect(subscribers.size).toBe(0);
    } finally { companionNative.api = null; }
  });

  it("keeps the compact Mini & Pets icon in search even when the page is selected", async () => {
    render(<SettingsCenter />);
    const nav = within(screen.getByRole("navigation", { name: "设置" }));
    const title = "迷你界面和智能伙伴";
    const entry = () => nav.getByRole("button", { name: title });
    const icon = () => entry().querySelector("svg")!;
    expect(icon().getAttribute("data-source-icon")).toBe("pet-egg-light-16");
    expect(icon().getAttribute("viewBox")).toBe("0 0 16 16");
    fireEvent.click(entry());
    expect(icon().getAttribute("data-source-icon")).toBe("pet-active");

    const search = nav.getByRole("searchbox", { name: "搜索设置" });
    search.focus();
    fireEvent.change(search, { target: { value: title } });
    expect(entry().getAttribute("aria-current")).toBe("page");
    expect(icon().getAttribute("data-source-icon")).toBe("pet-egg-light-16");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(entry().id);
    expect(icon().getAttribute("data-source-icon")).toBe("pet-egg-light-16");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(document.activeElement).toBe(search);
    expect(icon().getAttribute("data-source-icon")).toBe("pet-active");
    await flushSettingsAct();
  });

  it("uses the installed English navigation titles for configuration, code review, and environments", async () => {
    render(<LanguageProvider locale="en-US"><SettingsCenter /></LanguageProvider>);
    const navigation = screen.getByRole("navigation", { name: "Settings" });
    expect(within(navigation).getByRole("button", { name: "Configuration", exact: true })).toBeTruthy();
    expect(within(navigation).getByRole("button", { name: "Code Review", exact: true })).toBeTruthy();
    expect(within(navigation).getByRole("button", { name: "Environments", exact: true })).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "MCP servers" } });
    expect(within(navigation).getByRole("button", { name: "MCP servers, Plugins" })).toBeTruthy();
    await flushSettingsAct();
  });

  it("routes a registered desktop hash through the lazy storage pane and ignores an unrelated duplicate id", async () => {
    const request = vi.fn(async () => ({ path: "/fixture/data", total_bytes: 0, root_bytes: 0, categories: [] }));
    settingsNativeOverride.api = { listHosts: async () => [{ id: "local", kind: "local", displayName: "Local" }], request };
    try {
      const id = "storage-manage-worktrees";
      const { container } = render(<><div hidden id={id} /><SettingsCenter /></>);
      act(() => {
        openSettings("storage");
        publishSettingsDeepLink({ section: "storage", hash: `#${id}` });
      });
      await waitFor(() => expect(document.activeElement).toBe(container.querySelector(`[data-settings-search-entry="${id}"]`)));
      expect(request).toHaveBeenCalledWith("local", "read-storage", undefined);
      expect(useAppStore.getState().settingsTab).toBe("storage");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally { settingsNativeOverride.api = null; }
  });

  it("retains a highlighted storage result across a host change but never reselects a removed local action", async () => {
    const hosts = [{ id: "local", kind: "local" as const, displayName: "Local" }, { id: "ssh-prod", kind: "ssh" as const, displayName: "Prod" }];
    const request = vi.fn(async () => ({ path: "/fixture/data", total_bytes: 0, root_bytes: 0, categories: [] }));
    settingsNativeOverride.api = { listHosts: async () => hosts, request };
    try {
      useSettingsHostStore.setState({ hosts });
      useAppStore.setState({ settingsTab: "storage" });
      render(<SettingsCenter />);
      const search = screen.getByRole("searchbox", { name: "搜索设置" });
      const selectHost = (id: string) => act(() => useSettingsHostStore.getState().selectHost(id));
      fireEvent.change(search, { target: { value: "已归档的聊天" } });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      selectHost("ssh-prod");
      expect(search.getAttribute("aria-activedescendant")).toBe(screen.getByRole("button", { name: "已归档的聊天，设备存储" }).id);
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() => expect(document.activeElement?.id).toBe("storage-archived-chats"));
      expect(request).toHaveBeenCalledWith("ssh-prod", "read-storage", undefined);
      selectHost("local");
      search.focus();
      fireEvent.change(search, { target: { value: "清理旧聊天" } });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(search.getAttribute("aria-activedescendant")).toBeTruthy();
      selectHost("ssh-prod");
      expect(screen.queryByRole("button", { name: "清理旧聊天，设备存储" })).toBeNull();
      expect(search.getAttribute("aria-activedescendant")).toBeNull();
      act(() => publishSettingsDeepLink({ section: "storage", hash: "#storage-clean-up-old-chats" }));
      expect(document.activeElement).toBe(search);
      selectHost("local");
      expect(screen.getByRole("button", { name: "清理旧聊天，设备存储" })).toBeTruthy();
      expect(search.getAttribute("aria-activedescendant")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally { settingsNativeOverride.api = null; }
    await flushSettingsAct();
  });

  it.each([
    ["zh-CN", "搜索设置", "选择要保留的旧工作树数量", "管理工作树", "storage-manage-worktrees", "管理", "worktrees"],
    ["zh-CN", "搜索设置", "已归档的聊天", "已归档的聊天", "storage-archived-chats", "管理", "archived"],
    ["zh-CN", "搜索设置", "清理旧聊天", "清理旧聊天", "storage-clean-up-old-chats", "查看", null],
    ["en-US", "Search settings", "choose how many old worktrees", "Manage worktrees", "storage-manage-worktrees", "Manage", "worktrees"],
    ["en-US", "Search settings", "Archived chats", "Archived chats", "storage-archived-chats", "Manage", "archived"],
    ["en-US", "Search settings", "Clean up old chats", "Clean up old chats", "storage-clean-up-old-chats", "Review", null],
  ] as const)("focuses the %s storage entry for %s / %s without invoking its control", async (locale, searchLabel, query, title, id, label, destination) => {
    const request = vi.fn(async (_host: string, action: string) => {
      if (action === "read-storage") return { path: "/fixture/data", root_bytes: 0, total_bytes: 0, categories: [] };
      throw new Error(`Unexpected storage request: ${action}`);
    });
    settingsNativeOverride.api = { listHosts: async () => [{ id: "local", displayName: "Local", kind: "local" }], request };
    try {
      render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
      const search = screen.getByRole("searchbox", { name: searchLabel });
      fireEvent.change(search, { target: { value: query } });
      const panelTitle = locale === "zh-CN" ? "设备存储" : "Device storage";
      if (destination === "archived") expect(screen.getByRole("button", { name: title, exact: true })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? `${title}，${panelTitle}` : `${title}, ${panelTitle}`, exact: true }));
      await waitFor(() => expect(document.activeElement?.id).toBe(id));
      const row = document.getElementById(id)!;
      expect(row.getAttribute("data-settings-search-entry")).toBe(id);
      expect(row.tabIndex).toBe(-1);
      const trigger = within(row).getByRole("button", { name: title });
      expect(trigger.textContent).toBe(label);
      expect(trigger.getAttribute("aria-describedby")).toBe(row.querySelector(".settings-row-description")?.id);
      expect(request).toHaveBeenCalledWith("local", "read-storage", undefined);
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/storage/review"))).toBe(false);
      expect(useAppStore.getState().settingsTab).toBe("storage");
      expect(screen.queryByRole("dialog")).toBeNull();
      if (destination) {
        fireEvent.click(trigger);
        expect(useAppStore.getState().settingsTab).toBe(destination);
      }
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally { settingsNativeOverride.api = null; }
    await flushSettingsAct();
  });

  it.each([
    { locale: "zh-CN", searchLabel: "搜索设置", panel: "通知", title: "轮次完成通知", always: "始终" },
    { locale: "en-US", searchLabel: "Search settings", panel: "Notifications", title: "Turn completion notifications", always: "Always" },
  ] as const)("focuses the source notification row from search in $locale and retains its existing menu consumer", async ({ locale, searchLabel, panel, title, always }) => {
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      const search = screen.getByRole("searchbox", { name: searchLabel });
      fireEvent.change(search, { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? `${title}，${panel}` : `${title}, ${panel}`, exact: true }));
      const row = await waitFor(() => {
        const pane = view.container.querySelector<HTMLElement>('[data-settings-tab="notifications"]')!;
        return within(pane).getByText(title, { selector: ".settings-row-title", exact: true }).closest<HTMLElement>(".settings-row")!;
      });
      const trigger = within(row).getByRole("button");
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(row.id).toBe("notifications-turn-completion-notifications");
      expect(row.getAttribute("data-settings-search-entry")).toBe(row.id);
      expect(row.tabIndex).toBe(-1);
      expect(trigger.id).not.toBe(row.id);
      expect(trigger).toHaveProperty("disabled", false);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByRole("menu", { name: title })).toBeNull();
      expect(desktopPreferences.update).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");

      fireEvent.click(trigger);
      expect(await screen.findByRole("menu", { name: title })).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu", { name: title })).toBeNull());
      expect(document.activeElement).toBe(trigger);
      expect(desktopPreferences.update).not.toHaveBeenCalled();

      fireEvent.click(trigger);
      const menu = await screen.findByRole("menu", { name: title });
      fireEvent.click(within(menu).getByRole("menuitem", { name: always, exact: true }));
      expect(desktopPreferences.update).toHaveBeenCalledExactlyOnceWith({ turnCompletionNotifications: "always" }, { silent: true });
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally {
      view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    }
    await flushSettingsAct();
  });

  it.each([
    { locale: "zh-CN", searchLabel: "搜索设置", panel: "通知", title: "启用 Dot 通知", switchLabel: "启用 dot 通知", blocked: false },
    { locale: "en-US", searchLabel: "Search settings", panel: "Notifications", title: "Enable dot notifications", switchLabel: "Enable dot notifications", blocked: false },
    { locale: "zh-CN", searchLabel: "搜索设置", panel: "通知", title: "启用 Dot 通知", switchLabel: "启用 dot 通知", blocked: true },
    { locale: "en-US", searchLabel: "Search settings", panel: "Notifications", title: "Enable dot notifications", switchLabel: "Enable dot notifications", blocked: true },
  ] as const)("focuses the source Dot row from search in $locale without toggling it (permission blocked=$blocked)", async ({ locale, searchLabel, panel, title, switchLabel, blocked }) => {
    if (blocked) notificationPermissionFixture.status = "disabled";
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      const search = screen.getByRole("searchbox", { name: searchLabel });
      fireEvent.change(search, { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? `${switchLabel}，${panel}` : `${title}, ${panel}`, exact: true }));
      const toggle = await screen.findByRole("switch", { name: switchLabel, exact: true });
      const row = toggle.closest<HTMLElement>(".settings-row")!;
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(row.id).toBe("notifications-dot-notifications");
      expect(row.getAttribute("data-settings-search-entry")).toBe(row.id);
      expect(row.tabIndex).toBe(-1);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(toggle).toHaveProperty("disabled", blocked);
      expect(desktopPreferences.update).not.toHaveBeenCalled();
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");

      fireEvent.click(toggle);
      if (blocked) {
        expect(notificationPermissionFixture.query).toHaveBeenCalled();
        expect(desktopPreferences.update).not.toHaveBeenCalled();
        expect(toggle).toHaveProperty("disabled", true);
      } else expect(desktopPreferences.update).toHaveBeenCalledExactlyOnceWith({ dotNotifications: false }, { silent: true });
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally {
      notificationPermissionFixture.status = null;
      view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    }
    await flushSettingsAct();
  });

  it("focuses the link destinations breadcrumb on each search, keeping the heading and default row distinct", async () => {
    const view = render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "网页 URL 和链接打开位置" } });
    const result = screen.getByRole("button", { name: "网页 URL 和链接打开位置，浏览器" });
    fireEvent.click(result);
    const heading = await screen.findByRole("heading", { name: "Link open destinations", level: 1 });
    const anchor = view.container.querySelector<HTMLElement>('.settings-panel-toolbar [aria-current="page"] #browser-default-link-target')!;
    expect(anchor).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(anchor));
    expect(anchor.textContent).toBe(heading.textContent);
    expect(anchor.getAttribute("data-settings-search-entry")).toBe(anchor.id);
    expect(anchor.tabIndex).toBe(-1);
    expect(view.container.querySelectorAll("#browser-default-link-target")).toHaveLength(1);
    expect(anchor.classList.contains("settings-search-highlight")).toBe(false);
    const webDefault = screen.getByRole("button", { name: /^Default/ });
    webDefault.focus();
    expect(document.activeElement).toBe(webDefault);
    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(result.getAttribute("data-highlighted")).toBe("true");
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(anchor));
    act(() => publishSettingsDeepLink({ section: "browser", subpath: "link-destinations", hash: "browser-web-default" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("browser-web-default"));
    expect(document.activeElement?.contains(webDefault)).toBe(true);
    expect(desktopPreferences.update).not.toHaveBeenCalled();
    await flushSettingsAct();
  });

  it.each([
    { locale: "zh-CN", searchName: "搜索设置", query: "Alt+单击", label: "在默认浏览器中打开网页链接，键盘快捷键" },
    { locale: "en-US", searchName: "Search settings", query: "Ctrl+Shift+Click", label: "Open web link in default browser, Keyboard shortcuts" },
  ] as const)("opens the shortcut destination in $locale from an unselected browser modifier despite old filters", async ({ locale, searchName, query, label }) => {
    desktopPreferences.value = { ...desktopPreferences.value, externalBrowserLinkShortcut: "primary", primaryNumberShortcutTarget: "tabs" };
    useAppStore.setState({ settingsTab: "shortcuts" });
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      fireEvent.click(await screen.findByTestId("shortcuts-group-tab-thread"));
      const filter = () => view.container.querySelector<HTMLInputElement>(".settings-shortcut-search input")!;
      fireEvent.change(filter(), { target: { value: "no such binding" } });
      const search = screen.getByRole("searchbox", { name: searchName });
      fireEvent.change(search, { target: { value: query } });
      const result = screen.getByRole("button", { name: label });
      for (const click of [true, false]) {
        if (click) fireEvent.click(result);
        else {
          fireEvent.keyDown(search, { key: "ArrowDown" });
          fireEvent.keyDown(search, { key: "Enter" });
        }
        const row = view.container.querySelector<HTMLElement>("#keyboard-shortcut-external-browser-link");
        expect(row).toBeTruthy();
        expect(row?.getAttribute("data-settings-search-entry")).toBe(row?.id);
        expect(row?.classList.contains("settings-search-highlight")).toBe(true);
        expect(document.activeElement).toBe(row);
        expect(filter().value).toBe("");
        expect(screen.getByTestId("shortcuts-group-tab-all").getAttribute("aria-pressed")).toBe("true");
        fireEvent.click(screen.getByTestId("shortcuts-group-tab-voice"));
      }
      expect(desktopPreferences.update).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally {
      view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    }
    await flushSettingsAct();
  });

  it("reveals numbered commands from settings search and repeated desktop links without editing a preset", async () => {
    desktopPreferences.value = { ...desktopPreferences.value, primaryNumberShortcutTarget: "tabs" };
    useAppStore.setState({ settingsTab: "shortcuts" });
    const { container } = render(<SettingsCenter />);
    fireEvent.click(await screen.findByTestId("shortcuts-group-tab-thread"));
    for (const [query, label, id] of [
      ["按侧边栏中的位置打开聊天", "跳转到第 1–9 个聊天", "number-chats"],
      ["聚焦第 8 个标签页", "聚焦第 8 个标签页", "focusTab8"],
    ]) {
      fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: query } });
      fireEvent.click(screen.getByRole("button", { name: label + "，键盘快捷键" }));
      expect(document.activeElement?.id).toBe("keyboard-shortcut-" + id);
    }
    for (const id of ["thread9", "number-recentChats", "recentThread6", "number-preference"]) {
      fireEvent.click(screen.getByTestId("shortcuts-group-tab-thread"));
      const hash = "#keyboard-shortcut-" + id;
      act(() => { window.dispatchEvent(new CustomEvent("settings:deep-link", { detail: { section: "shortcuts", hash } })); });
      expect(document.activeElement).toBe(container.querySelector(hash));
      expect(container.querySelector('[data-shortcut-id="focusTab8"]')).toBeNull();
    }
    expect(desktopPreferences.update).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    await flushSettingsAct();
  });

  it("uses native shortcut anchors for searches and repeated desktop routes without overwriting an edit", async () => {
    useAppStore.setState({ settingsTab: "shortcuts" });
    const { container } = render(<SettingsCenter />);
    fireEvent.click(await screen.findByTestId("shortcuts-group-tab-thread"));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "聚焦浏览器地址栏" } });
    fireEvent.click(screen.getByRole("button", { name: "聚焦浏览器地址栏，键盘快捷键" }));
    const row = () => container.querySelector<HTMLElement>("#keyboard-shortcut-focusBrowserAddressBar")!;
    expect(row()?.dataset.shortcutId).toBe("browserAddress");
    expect(document.activeElement).toBe(row());
    for (let i = 0; i < 2; i++) {
      fireEvent.click(screen.getByTestId("shortcuts-group-tab-navigation"));
      expect(row()).toBeNull();
      act(() => { window.dispatchEvent(new CustomEvent("settings:deep-link", { detail: { section: "shortcuts", hash: "#keyboard-shortcut-focusBrowserAddressBar" } })); });
      expect(row()?.dataset.shortcutId).toBe("browserAddress");
      expect(document.activeElement).toBe(row());
    }
    expect(desktopPreferences.update).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    await flushSettingsAct();
  });

  it.each(([
    { key: "permissionNotifications", id: "notifications-permission-notifications", zh: "启用权限通知", en: "Enable permission notifications" },
    { key: "questionNotifications", id: "notifications-question-notifications", zh: "启用问题通知", en: "Enable question notifications" },
  ] as const).flatMap(({ key, id, zh, en }) => [false, true].flatMap(blocked => [
    { key, id, blocked, locale: "zh-CN", searchLabel: "搜索设置", panel: "通知", title: zh },
    { key, id, blocked, locale: "en-US", searchLabel: "Search settings", panel: "Notifications", title: en },
  ] as const)))("focuses the source notification switch row $key from search in $locale (blocked=$blocked)", async ({ key, locale, searchLabel, panel, title, id, blocked }) => {
    if (blocked) notificationPermissionFixture.status = "disabled";
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      const search = screen.getByRole("searchbox", { name: searchLabel });
      fireEvent.change(search, { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? `${title}，${panel}` : `${title}, ${panel}`, exact: true }));
      const toggle = await screen.findByRole("switch", { name: title, exact: true });
      const row = toggle.closest<HTMLElement>(".settings-row")!;
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(row.id).toBe(id);
      expect(row.getAttribute("data-settings-search-entry")).toBe(id);
      expect(row.tabIndex).toBe(-1);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(toggle).toHaveProperty("disabled", blocked);
      expect(desktopPreferences.update).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");

      fireEvent.click(toggle);
      if (blocked) {
        expect(notificationPermissionFixture.query).toHaveBeenCalled();
        expect(desktopPreferences.update).not.toHaveBeenCalled();
      } else {
        expect(desktopPreferences.update).toHaveBeenCalledExactlyOnceWith({ [key]: false }, { silent: true });
      }
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally {
      notificationPermissionFixture.status = null;
      view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    }
    await flushSettingsAct();
  });

  it.each([
    { locale: "zh-CN", searchLabel: "搜索设置", panel: "通知", title: "通知提示音", id: "notifications-notification-sound", choice: "经典" },
    { locale: "en-US", searchLabel: "Search settings", panel: "Notifications", title: "Notification sound", id: "notifications-notification-sound", choice: "Classic" },
  ] as const)("focuses the source notification sound row from search in $locale and retains its menu consumer", async ({ locale, searchLabel, panel, title, id, choice }) => {
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      const search = screen.getByRole("searchbox", { name: searchLabel });
      fireEvent.change(search, { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? `${title}，${panel}` : `${title}, ${panel}`, exact: true }));
      const row = await waitFor(() => {
        const pane = view.container.querySelector<HTMLElement>('[data-settings-tab="notifications"]')!;
        return within(pane).getByText(title, { selector: ".settings-row-title", exact: true }).closest<HTMLElement>(".settings-row")!;
      });
      const trigger = within(row).getByRole("button");
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(row.id).toBe(id);
      expect(row.getAttribute("data-settings-search-entry")).toBe(id);
      expect(row.tabIndex).toBe(-1);
      expect(trigger).toHaveProperty("disabled", false);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(desktopPreferences.update).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");

      fireEvent.click(trigger);
      await screen.findByRole("menu");
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(document.activeElement).toBe(trigger);
      expect(desktopPreferences.update).not.toHaveBeenCalled();

      fireEvent.click(trigger);
      const reopenedMenu = await screen.findByRole("menu");
      fireEvent.click(within(reopenedMenu).getByRole("menuitem", { name: choice, exact: true }));
      await waitFor(() => expect(desktopPreferences.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: "classic" }, { silent: true }));
      expect(notificationSoundPreview).toHaveBeenCalledWith("classic");
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally {
      view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    }
    await flushSettingsAct();
  });

  it.each([
    ["zh-CN", "仅在未聚焦时", "轮次完成通知，通知", "notifications-turn-completion-notifications"],
    ["en-US", "Only when unfocused", "Turn completion notifications, Notifications", "notifications-turn-completion-notifications"],
    ["zh-CN", "经典", "通知提示音，通知", "notifications-notification-sound"],
    ["en-US", "None", "Notification sound, Notifications", "notifications-notification-sound"],
  ] as const)("routes the localized notification choice %s %s to its row without activating the menu", async (locale, query, name, id) => {
    const view = render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
    try {
      const search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: query } });
      fireEvent.click(screen.getByRole("button", { name, exact: true }));
      await waitFor(() => expect(document.activeElement?.id).toBe(id));
      expect(within(document.getElementById(id)!).getByRole("button").getAttribute("aria-expanded")).toBe("false");
      expect(desktopPreferences.update).not.toHaveBeenCalled();
      expect(notificationSoundPreview).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally {
      view.rerender(<LanguageProvider locale="zh-CN">{null}</LanguageProvider>);
    }
    await flushSettingsAct();
  });

  it.each([true, false])("limits system sound search to macOS (host is macOS %s)", async darwin => {
    notificationPermissionFixture.status = darwin ? "disabled" : null;
    const view = render(<LanguageProvider locale="zh-CN"><SettingsCenter /></LanguageProvider>);
    try {
      const search = screen.getByRole("searchbox");
      for (const value of ["Basso", "Glass", "Ping", "Pop", "Purr", "Tink", "选择自定义提示音…"]) {
        fireEvent.change(search, { target: { value } });
        const result = screen.queryByRole("button", { name: "通知提示音，通知", exact: true });
        expect(Boolean(result), value).toBe(darwin && value !== "选择自定义提示音…");
      }
      expect(desktopPreferences.update).not.toHaveBeenCalled();
      expect(notificationSoundPreview).not.toHaveBeenCalled();
    } finally {
      notificationPermissionFixture.status = null;
      view.unmount();
    }
  });

  it("keeps the source notification sound row searchable while its existing preference mutation is pending", async () => {
    desktopPreferences.pendingKeys = new Set(["notificationSound"]);
    const view = render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "通知提示音" } });
    fireEvent.click(screen.getByRole("button", { name: "通知提示音，通知", exact: true }));
    const row = await waitFor(() => {
      const pane = view.container.querySelector<HTMLElement>('[data-settings-tab="notifications"]')!;
      return within(pane).getByText("通知提示音", { selector: ".settings-row-title", exact: true }).closest<HTMLElement>(".settings-row")!;
    });
    const trigger = within(row).getByRole("button");
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(row.id).toBe("notifications-notification-sound");
    expect(trigger).toHaveProperty("disabled", true);
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(desktopPreferences.update).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
  });

  it("finds all 8 parity search queries (plus web search and code navigation) and hides gated options", async () => {
    const view = render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    const nav = screen.getByRole("navigation", { name: "设置" });

    // Query -> expected [buttonName, expectedTab, expectedFocusSelectorOrLabel]
    const queries = [
      ["通知", "轮次完成通知，通知", "notifications"],
      ["通知提示音", "通知提示音，通知", "notifications"],
      ["轮次完成通知", "轮次完成通知，通知", "notifications"],
      ["自动归档不活跃的聊天", "自动归档不活跃的聊天，常规", "general"],
      ["网页搜索", "网页搜索，配置", "config"],
      ["语言", "应用语言，常规", "general"],
      ["界面字号", "界面字号，外观", "appearance"],
      ["启用代码导航", "启用代码导航，代码审查", "codeReview"],
      ["发送快捷键", "发送消息，常规", "general"],
    ] as const;

    for (const [query, resultName, expectedTab] of queries) {
      fireEvent.change(search, { target: { value: query } });
      const resultButton = within(nav).getByRole("button", { name: resultName, exact: true });
      fireEvent.click(resultButton);
      expect(useAppStore.getState().settingsTab).toBe(expectedTab);
    }
    expect(screen.getByRole("button", { name: /^发送消息，当前：/ })).toBeTruthy();

    // Platform gate (linux mock) hides darwin/win32 only entries; F175 removes the
    // MiniCode-only bottom-panel and terminal-location rows from Codex parity search.
    fireEvent.change(search, { target: { value: "在菜单栏中显示" } });
    expect(within(nav).queryByRole("button", { name: /在菜单栏中显示/ })).toBeNull();
    desktopPreferences.value = { ...desktopPreferences.value!, showBottomPanel: false };
    act(() => { useAppStore.setState({ runtimeCapabilities: { feature_flags: { agent_editor: { enabled: false, source: "settings" } } } }); });
    view.rerender(<SettingsCenter />);
    fireEvent.change(search, { target: { value: "默认终端位置" } });
    expect(within(nav).queryByRole("button", { name: /默认终端位置/ })).toBeNull();
    fireEvent.change(search, { target: { value: "底部面板" } });
    // Only the keyboard-shortcut command ("切换底部面板") remains; the removed General row must not appear.
    expect(within(nav).queryByRole("button", { name: /^底部面板/ })).toBeNull();
    fireEvent.change(search, { target: { value: "智能体编辑器" } });
    expect(within(nav).queryByRole("button", { name: /智能体编辑器/ })).toBeNull();

    // Config has no native local role editor destination, including when the capability is enabled.
    act(() => { useAppStore.setState({ runtimeCapabilities: { feature_flags: { agent_editor: { enabled: true, source: "default" } } } }); });
    view.rerender(<SettingsCenter />);
    fireEvent.change(search, { target: { value: "智能体编辑器" } });
    expect(within(nav).queryByRole("button", { name: /智能体编辑器/ })).toBeNull();
    expect(useAppStore.getState().agentEditorOpen).toBe(false);
    await flushSettingsAct();
  });

  it.each(["native-tab", "native-event", "http-tab", "http-event"])("surfaces cached code navigation refresh failures and retries the same owner (%s)", async (mode) => {
    const requests: Array<{ host: string; action: string; workspace: string }> = [];
    const snapshot = (running: boolean) => ({ host_id: "local", enabled: true,
      projects: [{ key: "/workspace/alpha", label: "Alpha", path: "/workspace/alpha", enabled: true, is_current: true }],
      languages: [{ id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: true }],
      servers: [{ id: "pyright", name: "Pyright", languages: ["Python"], version: running ? "1.1.407" : "1.1.408",
        installed: true, status: running ? "running" : "installed", running_count: running ? 1 : 0,
        path: "/lsp/pyright", can_remove: false }] });
    let reads = 0;
    const leaf = async (host: string, action: string, workspace: string) => {
      requests.push({ host, action, workspace });
      if (action !== "read-code-navigation") throw new Error(`Unexpected write: ${action}`);
      if (++reads === 2) throw new Error("Refresh unavailable");
      return snapshot(reads === 1);
    };
    if (mode.startsWith("native")) {
      settingsNativeOverride.api = { listHosts: async () => [{ id: "local", displayName: "Local", kind: "local" }],
        request: (host, action, payload) => leaf(host, action, (payload as { workspace_root: string }).workspace_root) };
    } else {
      settingsNativeOverride.api = null;
      const otherFetch = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://test.local");
        if (url.pathname !== "/api/settings/code-navigation") return otherFetch(input, init);
        try { return Response.json(await leaf(url.searchParams.get("host_id")!, init?.method === "GET" ? "read-code-navigation" : "write", url.searchParams.get("workspace_root")!)); }
        catch (reason) { return new Response((reason as Error).message, { status: 503 }); }
      }));
    }
    try {
      act(() => useAppStore.setState({ settingsTab: "codeReview" }));
      render(<SettingsCenter />);
      expect(await screen.findByText("Pyright@1.1.407")).toBeTruthy();
      await waitFor(() => expect(screen.getByRole("switch", { name: "启用代码导航" }).hasAttribute("disabled")).toBe(false));
      if (mode.endsWith("tab")) {
        fireEvent.click(document.querySelector('[data-settings-panel="general"]')!);
        fireEvent.click(document.querySelector('[data-settings-panel="codeReview"]')!);
      } else act(() => window.dispatchEvent(new CustomEvent("code-navigation:status-refresh")));
      expect((await screen.findByRole("alert")).textContent).toContain("Refresh unavailable");
      expect(screen.getByText("显示上次成功加载的状态，尚未刷新。")).toBeTruthy();
      expect(screen.getByText("Pyright@1.1.407")).toBeTruthy();
      expect(screen.getByRole("button", { name: "停止 Pyright" })).toBeTruthy();
      expect(screen.getByText("Alpha")).toBeTruthy();
      expect(requests).toHaveLength(2);
      const refreshRow = screen.getByText(/Refresh unavailable/).closest<HTMLElement>(".settings-row")!;
      fireEvent.click(within(refreshRow).getByRole("button", { name: "重试" }));
      expect(await screen.findByText("Pyright@1.1.408")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByText("显示上次成功加载的状态，尚未刷新。")).toBeNull();
      expect(screen.queryByRole("button", { name: "停止 Pyright" })).toBeNull();
      expect(requests).toEqual(Array.from({ length: 3 }, () => ({ host: "local", action: "read-code-navigation", workspace: "/workspace/alpha" })));
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally { settingsNativeOverride.api = null; }
  });

  it.each(["resolve", "reject"])("ignores a cached code navigation read settled after its real parent deactivates (%s)", async (outcome) => {
    const reads: Array<{ host: string; workspace: string }> = [];
    const writes: string[] = [];
    const snapshot = (version: string) => ({ host_id: "local", enabled: true, projects: [], languages: [],
      servers: [{ id: "pyright", name: "Pyright", languages: ["Python"], version, installed: true,
        status: "installed", running_count: 0, path: "/lsp/pyright", can_remove: false }] });
    let settle!: (value: unknown) => void, reject!: (reason: Error) => void;
    settingsNativeOverride.api = { listHosts: async () => [{ id: "local", displayName: "Local", kind: "local" }],
      request: async (host, action, payload) => {
        if (action !== "read-code-navigation") { writes.push(action); throw new Error(`Unexpected write: ${action}`); }
        reads.push({ host, workspace: (payload as { workspace_root: string }).workspace_root });
        return reads.length === 2 ? new Promise((yes, no) => { settle = yes; reject = no; }) : snapshot(reads.length === 1 ? "1.1.407" : "1.1.408");
      } };
    try {
      act(() => useAppStore.setState({ settingsTab: "codeReview" }));
      render(<SettingsCenter />);
      expect(await screen.findByText("Pyright@1.1.407")).toBeTruthy();
      act(() => window.dispatchEvent(new CustomEvent("code-navigation:status-refresh")));
      await waitFor(() => expect(reads).toHaveLength(2));
      fireEvent.click(document.querySelector('[data-settings-panel="general"]')!);
      await act(async () => { if (outcome === "resolve") settle(snapshot("9.9.9")); else reject(new Error("Late inactive failure")); });
      expect(screen.queryByText("Pyright@9.9.9")).toBeNull();
      expect(screen.queryByText("Late inactive failure")).toBeNull();
      fireEvent.click(document.querySelector('[data-settings-panel="codeReview"]')!);
      expect(await screen.findByText("Pyright@1.1.408")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(reads).toEqual(Array.from({ length: 3 }, () => ({ host: "local", workspace: "/workspace/alpha" })));
      expect(writes).toEqual([]);
      expect(useAppStore.getState().draft).toBe("Keep settings parity draft");
    } finally { settingsNativeOverride.api = null; }
  });

  it("manages Code Navigation globals, per-project, per-language, installed servers, rollback, retry, and host isolation", async () => {
    const dispatchedEvents: unknown[] = [];
    const onChanged = (e: Event) => dispatchedEvents.push((e as CustomEvent).detail);
    window.addEventListener("code-navigation:settings-changed", onChanged);

    let failFirstLoad = true;
    let failNextSave = false;
    const snapshots: Record<string, {
      host_id: string;
      enabled: boolean;
      projects: Array<{ key: string; label: string; path: string; enabled: boolean; is_current?: boolean }>;
      languages: Array<{ id: "python" | "yaml" | "c" | "cpp"; label: string; server_id: "pyright" | "yaml-language-server" | "clangd"; server_name: string; enabled: boolean }>;
      servers: Array<{ id: "pyright" | "yaml-language-server" | "clangd"; name: string; languages: string[]; version: string; installed: boolean; status: "running" | "installed" | "not_installed"; running_count: number; path: string | null; can_remove: boolean }>;
    }> = {
      local: {
        host_id: "local",
        enabled: true,
        projects: [{ key: "/workspace/alpha", label: "Alpha", path: "/workspace/alpha", enabled: true, is_current: true }],
        languages: [
          { id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: true },
          { id: "yaml", label: "YAML", server_id: "yaml-language-server", server_name: "YAML Language Server", enabled: true },
        ],
        servers: [
          { id: "pyright", name: "Pyright", languages: ["Python"], version: "1.1.407", installed: true, status: "running", running_count: 1, path: "/lsp/pyright", can_remove: false },
        ],
      },
      remote: {
        host_id: "remote",
        enabled: false,
        projects: [{ key: "ssh://remote/repo", label: "RemoteRepo", path: "ssh://remote/repo", enabled: false, is_current: true }],
        languages: [{ id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: true }],
        servers: [],
      },
    };

    const cloneSnap = (h: string) => structuredClone(snapshots[h] ?? snapshots.local);
    settingsNativeOverride.api = {
      listHosts: async () => [
        { id: "local", displayName: "Local", kind: "local" },
        { id: "remote", displayName: "Remote", kind: "ssh" },
      ],
      request: async (hostId, action, payload) => {
        if (action === "read-code-navigation") {
          if (hostId === "local" && failFirstLoad) {
            failFirstLoad = false;
            throw new Error("Backend unavailable");
          }
          return cloneSnap(hostId || "local");
        }
        if (action === "update-code-navigation") {
          if (failNextSave) {
            failNextSave = false;
            throw new Error("Disk read-only");
          }
          const body = payload as {
            host_id?: string;
            enabled?: boolean;
            project?: { key: string; enabled: boolean };
            language?: { id: string; enabled: boolean };
          };
          const h = hostId || body.host_id || "local";
          const snap = snapshots[h];
          if (body.enabled !== undefined) snap.enabled = body.enabled;
          if (body.project) {
            const p = snap.projects.find((item) => item.key === body.project!.key);
            if (p) p.enabled = body.project.enabled;
          }
          if (body.language) {
            const l = snap.languages.find((item) => item.id === body.language!.id);
            if (l) l.enabled = body.language.enabled;
          }
          return cloneSnap(h);
        }
        if (action === "stop-code-navigation-server") {
          const body = payload as { host_id?: string; server_id: string };
          const h = hostId || body.host_id || "local";
          const snap = snapshots[h];
          const srv = snap.servers.find((s) => s.id === body.server_id);
          if (srv) { srv.status = "installed"; srv.running_count = 0; }
          return cloneSnap(h);
        }
        throw new Error(`Unexpected settings action: ${action}`);
      },
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://test.local");
      if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
      if (url.pathname === "/api/plugins/marketplaces") return Response.json({ marketplaces: [] });
      if (url.pathname === "/api/settings/computer-use") return Response.json(null);
      if (url.pathname === "/api/settings/agent-config") return Response.json(defaultAgentConfigSnapshot);
      if (url.pathname === "/api/settings/import/detect") return Response.json({ detection_id: "empty", items: [], issues: [] });
      if (url.pathname === "/api/settings/import") return Response.json({ providers: [], history: [], sync: { enabled: false, item_types: [] }, connected_provider_ids: [], item_types: [], running_import: null });
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }));

    try {
      act(() => { useAppStore.setState({ settingsTab: "codeReview" }); });
      render(<SettingsCenter />);

      // Initial failure supports Retry
      const error = await screen.findByText(/Backend unavailable/);
      fireEvent.click(within(error.closest<HTMLElement>(".settings-row")!).getByRole("button", { name: "重试" }));

      const globalSwitch = await screen.findByRole("switch", { name: "启用代码导航" });
      await waitFor(() => expect(globalSwitch.getAttribute("aria-checked")).toBe("true"));
      expect(await screen.findByText("Pyright@1.1.407")).toBeTruthy();

      // Save failure rolls back state and surfaces alert
      failNextSave = true;
      fireEvent.click(screen.getByRole("switch", { name: "为 Python 启用代码导航" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Disk read-only");
      expect(screen.getByRole("switch", { name: "为 Python 启用代码导航" }).getAttribute("aria-checked")).toBe("true");
      expect(dispatchedEvents).toHaveLength(0);

      // Successful project toggle + server stop + global toggle notify editor client
      fireEvent.click(screen.getByRole("switch", { name: "为 Alpha 启用代码导航" }));
      await waitFor(() => expect(screen.getByRole("switch", { name: "为 Alpha 启用代码导航" }).getAttribute("aria-checked")).toBe("false"));
      expect(dispatchedEvents).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "停止 Pyright" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "停止 Pyright" })).toBeNull());
      expect(screen.getByText(/Python · 已安装/)).toBeTruthy();

      // Subsequent on-demand restart emits status refresh so the active settings tab syncs back to running
      snapshots.local.servers[0].status = "running";
      snapshots.local.servers[0].running_count = 1;
      act(() => {
        window.dispatchEvent(new CustomEvent("code-navigation:status-refresh"));
      });
      expect(await screen.findByRole("button", { name: "停止 Pyright" })).toBeTruthy();
      expect(screen.getByText(/运行中（1）/)).toBeTruthy();

      // Host switching keeps local and remote snapshots completely separate
      act(() => {
        useSettingsHostStore.setState({
          selectedHostId: "remote",
          hosts: [{ id: "local", displayName: "Local", kind: "local" }, { id: "remote", displayName: "Remote", kind: "ssh" }],
        });
      });
      await waitFor(() => expect(screen.getByRole("switch", { name: "启用代码导航" }).getAttribute("aria-checked")).toBe("false"));
      expect(screen.getByText("RemoteRepo")).toBeTruthy();
      expect(screen.getByText("未安装任何语言服务器")).toBeTruthy();
    } finally {
      settingsNativeOverride.api = null;
      window.removeEventListener("code-navigation:settings-changed", onChanged);
    }
  });

  it("renders native overview copy on Git and Worktrees pages and applies BSnr section header dividers consistently", async () => {
    const existingFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/settings/git") {
        return Response.json({ default_branch_prefix: "codex/", pull_request_merge_method: "merge", always_force_push: false, create_draft_pull_requests: false, commit_instructions: "", pull_request_instructions: "" });
      }
      if (path === "/api/settings/worktrees") {
        return Response.json({ default_creation_preference: "ask", confirm_before_delete: true, worktree_root: "", default_worktree_root: "C:/worktrees", auto_cleanup_enabled: true, keep_count: 15, upstream_refresh_mode: "never" });
      }
      if (path === "/api/settings/worktrees/managed") return Response.json({ worktrees: [] });
      if (path === "/api/settings/worktrees/repositories") return Response.json({ repositories: [] });
      if (path === "/api/settings/voice") return Response.json({ enabled: true, hold_to_talk: false, microphone_device_id: "", hotkey: "", transcription_language: "", custom_vocabulary: [] });
      if (path === "/api/voice/status") return Response.json({ available: false, reason: "unsupported" });
      return existingFetch(input, init);
    }));

    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const style = document.createElement("style");
    style.textContent = ["SettingsCenter.css", "PersonalizationTab.css", "ShortcutsTab.css", "WorktreesTab.css"].map(file => readFileSync(resolve(process.cwd(), "src/overlays", file), "utf8")).join("\n");
    document.head.appendChild(style);
    try {
      act(() => { useAppStore.setState({ settingsTab: "workspaceGit" }); });
      const view = render(<SettingsCenter />);
      const headingCopy = () => document.querySelector<HTMLElement>(".settings-page-heading-copy")!;
      await waitFor(() => expect(headingCopy().querySelector("h1")?.textContent).toBe("Git"));
      expect(headingCopy().querySelector("p")?.textContent).toBe("选择应用与你的 Git 代码仓库的交互方式");

      act(() => openSettings("worktrees"));
      await waitFor(() => expect(headingCopy().querySelector("h1")?.textContent).toBe("Worktrees"));
      expect(headingCopy().querySelector("p")?.textContent).toBe("管理项目的独立工作副本");

      view.rerender(<LanguageProvider locale="en-US"><SettingsCenter /></LanguageProvider>);
      expect(headingCopy().querySelector("p")?.textContent).toBe("Manage separate working copies of your projects");
      act(() => openSettings("workspaceGit"));
      await waitFor(() => expect(headingCopy().querySelector("p")?.textContent).toBe("Choose how the app works with your Git repositories"));

      view.rerender(<SettingsCenter />);
      const borderFor = (el: HTMLElement) => Array.from(style.sheet!.cssRules)
        .filter((rule): rule is CSSStyleRule => "selectorText" in rule && !rule.selectorText.includes("::") && Boolean(rule.style.getPropertyValue("border-bottom")))
        .filter(rule => { try { return el.matches(rule.selectorText); } catch { return false; } })
        .map(rule => rule.style.getPropertyValue("border-bottom"))
        .at(-1);

      act(() => openSettings("voice"));
      await waitFor(() => expect(screen.getByRole("heading", { name: "常规" })).toBeTruthy());
      const voiceHeader = document.querySelector<HTMLElement>('.settings-tab-pane[data-settings-tab="voice"] .settings-group > .settings-group-title')!;
      expect(getComputedStyle(voiceHeader).minHeight).toBe("46px");
      expect(getComputedStyle(voiceHeader).paddingBottom).toBe("6px");
      expect(borderFor(voiceHeader)).toBe("1px solid var(--codex-border-default)");

      act(() => openSettings("personalization"));
      await waitFor(() => expect(screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBeTruthy());
      expect(headingCopy().querySelector("p")?.textContent).toBe("选择助手要记住的内容及其回复方式");
      expect(headingCopy().querySelector("p")?.hidden).toBe(true);
      expect(screen.getByRole("heading", { name: "个性化", level: 1, description: "选择助手要记住的内容及其回复方式" })).toBeTruthy();
      const personalizationPane = document.querySelector<HTMLElement>('.settings-tab-pane[data-settings-tab="personalization"]')!;
      const memoryHeader = personalizationPane.querySelector<HTMLElement>(".personalization-memory-heading")!;
      const customInstructionsHeader = personalizationPane.querySelector<HTMLElement>(".settings-section > .settings-section-heading")!;
      expect(borderFor(memoryHeader)).toBe("1px solid var(--codex-border-default)");
      expect(borderFor(customInstructionsHeader)).toBe("1px solid var(--codex-border-default)");
      expect(borderFor(customInstructionsHeader.querySelector<HTMLElement>(".settings-section-title")!)).toBe("0px");

      act(() => openSettings("shortcuts"));
      await waitFor(() => expect(document.querySelector('.settings-tab-pane[data-settings-tab="shortcuts"] .settings-shortcut-search')).toBeTruthy());
      const shortcutsSearchHeading = document.querySelector<HTMLElement>('.settings-tab-pane[data-settings-tab="shortcuts"] .settings-section-heading')!;
      expect(borderFor(shortcutsSearchHeading)).toBeUndefined();
    } finally {
      style.remove();
    }
  });

  it("opens Add a marketplace from English and Chinese settings search via click, Enter, reopen, and runtime locale switch", async () => {
    useAppStore.setState({ settingsOpen: true, settingsTab: "general", draft: "Keep search draft", skillsMarketplaceOpen: false, skillsMarketplaceReturnSettingsTab: null });
    const view = render(<LanguageProvider locale="en-US"><SettingsCenter /></LanguageProvider>);

    const search = screen.getByRole("searchbox", { name: "Search settings" }) as HTMLInputElement;
    search.focus();
    fireEvent.change(search, { target: { value: "Plugin sources" } });
    const englishResult = screen.getByRole("button", { name: "Plugin sources, Plugins" });
    fireEvent.click(englishResult);

    const dialog = await screen.findByRole("dialog", { name: "Add a marketplace" });
    expect(dialog).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", exact: true }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(true);

    // Reopen with ArrowDown + Enter from the searchbox, even when zero plugins exist.
    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(await screen.findByRole("dialog", { name: "Add a marketplace" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Sources", exact: true }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(document.activeElement).toBe(search);

    // Runtime locale switch while settings stay open, then re-select translated result.
    view.rerender(<LanguageProvider locale="zh-CN"><SettingsCenter /></LanguageProvider>);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "插件来源" } });
    fireEvent.click(screen.getByRole("button", { name: "插件来源，插件" }));
    expect(await screen.findByRole("dialog", { name: "添加插件市场" })).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("Keep search draft");
  });

  it.each([
    { label: "zero inventory + plugins disabled", installedPlugins: [], pluginsEnabled: false },
    { label: "installed plugin inventory + plugins enabled", installedPlugins: [{
      id: "computer-use@minicode-bundled", name: "computer-use", displayName: "Computer Use",
      path: "C:/plugins/computer-use", enabled: true, marketplace: "minicode-bundled",
      description: "Control desktop apps", capabilities: [], mcp_server_names: [], load_errors: [],
    }], pluginsEnabled: true },
  ])("returns from Computer Use plugin details through 1st Escape to directory and 2nd Escape back to Computer Use with focus ($label)", async ({ installedPlugins, pluginsEnabled }) => {
    pluginsFeature.enabled = pluginsEnabled;
    computerUseFixture.sessionId = "settings-owner";
    computerUseFixture.data = {
      owner: { session_id: "settings-owner", conversation_id: "A", workspace_root: "C:/project" },
      provider_id: "minicode-win32",
      selection_id: "native-current",
      navigation_visible: true,
      available: true,
      status: "ready",
      reason: null,
      capabilities: { persistent_approvals: true, revoke_app_approval: true, persist_modes: ["session", "always"], sound_mode: false, locked_use: false },
      approved_apps: [],
      controls: [{
        kind: "plugin",
        id: "any-app",
        plugin_id: "computer-use@minicode-bundled",
        plugin_name: "computer-use",
        marketplace: "minicode-bundled",
        display_name: "Computer Use",
        installed: installedPlugins.length > 0,
        enabled: installedPlugins.length > 0,
        can_install: true,
        can_toggle: true,
        icon_url: null,
        plugin_path: null,
        icon_variant: null,
        icon_variants: [],
        load_errors: [],
      }],
    };
    const existingFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/settings/computer-use") return Response.json(computerUseFixture.data);
      if (path === "/api/plugins") return Response.json({ plugins: installedPlugins, plugins_enabled: pluginsEnabled });
      if (path === "/api/plugins/marketplaces") {
        return Response.json({ marketplaces: [{
          name: "minicode-bundled", status: "ready", source: { source: "directory", path: "C:/bundled" },
          isBuiltIn: true, directory: "public",
          plugins: [{ id: "computer-use@minicode-bundled", name: "computer-use", description: "Control desktop apps",
            source: { source: "local", path: "C:/plugins/computer-use" }, installable: true, installed: installedPlugins.length > 0 }],
        }] });
      }
      if (path === "/api/skills/marketplace") return Response.json({ skills: [], source_status: {} });
      return existingFetch(input, init);
    }));
    useAppStore.setState({
      isConnected: true,
      conversationId: "A",
      workingDirectory: "C:/project",
      leftSidebarWidth: 0,
      settingsOpen: true,
      settingsTab: "computerUse",
      skillsMarketplaceOpen: false,
      skillsMarketplaceTab: "skills",
      skillsMarketplaceSelectedPluginId: null,
      skillsMarketplaceSelectedCategoryId: null,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      draft: "Keep computer use draft",
    });

    useAppStore.setState({ pageNavigation: { activeRoot: "home", roots: {}, pending: null } });
    render(<><SettingsPageHistoryBridge /><SettingsCenter /><SkillsMarketplace /></>);

    const trigger = await screen.findByRole("button", { name: "查看插件详情 Computer Use" });
    trigger.focus();
    fireEvent.click(trigger);

    expect(useAppStore.getState()).toMatchObject({
      settingsOpen: false,
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "plugins",
      skillsMarketplaceReturnTarget: "settings",
      skillsMarketplaceReturnSettingsTab: "computerUse",
      skillsMarketplaceSelectedPluginId: "computer-use@minicode-bundled",
    });

    const firstDetail = await screen.findByLabelText("插件详情");
    await waitFor(() => expect(document.activeElement).toBe(firstDetail));
    act(() => navigatePageHistory(-1));
    await waitFor(() => expect(document.activeElement?.getAttribute("data-plugin-id")).toBe("computer-use@minicode-bundled"));
    act(() => navigatePageHistory(1));
    const detailSection = await screen.findByLabelText("插件详情");
    await waitFor(() => expect(document.activeElement).toBe(detailSection));
    fireEvent.keyDown(detailSection, { key: "Escape" });

    await waitFor(() => expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBeNull());
    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: true,
      skillsMarketplaceReturnTarget: "settings",
      skillsMarketplaceReturnSettingsTab: "computerUse",
    });

    // Switching directory tabs to Skills must not overwrite the original Computer Use return target.
    expect(screen.getByRole("button", { name: "返回电脑操控设置" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "技能", exact: true }));
    expect(screen.getByRole("button", { name: "返回电脑操控设置" })).toBeTruthy();
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("skills");

    const marketplaceMain = screen.getByRole("main", { name: "插件与技能" });
    marketplaceMain.focus();
    fireEvent.keyDown(marketplaceMain, { key: "Escape" });

    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: false,
      settingsOpen: true,
      settingsTab: "computerUse",
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      draft: "Keep computer use draft",
    });

    // Wait for async ComputerUseSettings load after returning and verify focus lands back on the details control.
    await waitFor(() => {
      const restored = document.querySelector<HTMLElement>('[data-settings-tab="computerUse"] button[data-plugin-id="computer-use@minicode-bundled"]');
      expect(restored).toBeTruthy();
      expect(document.activeElement).toBe(restored);
    });
    expect(useAppStore.getState().settingsTab).toBe("computerUse");
  });

  it("displays inherited parent disable source and recovers explicit child workspace across remote and bridged hosts", async () => {
    const nativeCalls: Array<[string, string, unknown]> = [];
    const remoteState = {
      enabled: true,
      childEnabled: false,
      disabledBy: "/remote/workspace",
      disabledByLabel: "WorkspaceParent",
    };
    const buildRemoteSnapshot = () => ({
      host_id: "local",
      enabled: remoteState.enabled,
      projects: [
        { key: "/remote/workspace", label: "WorkspaceParent", path: "/remote/workspace", enabled: false, disabled_by: null, disabled_by_label: null, is_current: false, saved: true },
        {
          key: "/remote/workspace/nested",
          label: "WorkspaceNested",
          path: "/remote/workspace/nested",
          enabled: remoteState.childEnabled,
          disabled_by: remoteState.childEnabled ? null : remoteState.disabledBy,
          disabled_by_label: remoteState.childEnabled ? null : remoteState.disabledByLabel,
          is_current: true,
          saved: true,
        },
      ],
      languages: [{ id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: true }],
      servers: [{ id: "pyright", name: "Pyright", languages: ["Python"], version: "1.1.0", installed: true, status: "running", running_count: 1, path: null, can_remove: false }],
    });

    runtimeHostOverride.value = { id: "ssh-b", displayName: "Remote B", kind: "ssh" };
    settingsNativeOverride.api = {
      listHosts: async () => [
        { id: "local", displayName: "Local", kind: "local" },
        { id: "ssh-b", displayName: "Remote B", kind: "ssh" },
      ],
      request: async (hostId, action, payload) => {
        nativeCalls.push([hostId, action, payload]);
        if (hostId === "ssh-b" && action === "update-code-navigation") {
          const patch = payload as { enabled?: boolean; project?: { key: string; enabled: boolean } };
          if (typeof patch.enabled === "boolean") remoteState.enabled = patch.enabled;
          if (patch.project?.key === "/remote/workspace/nested") remoteState.childEnabled = patch.project.enabled;
        }
        return hostId === "ssh-b"
          ? buildRemoteSnapshot()
          : { host_id: "local", enabled: true, projects: [], languages: [], servers: [] };
      },
    };
    useSettingsHostStore.setState({
      selectedHostId: "ssh-b",
      hosts: [
        { id: "local", displayName: "Local", kind: "local" },
        { id: "ssh-b", displayName: "Remote B", kind: "ssh" },
      ],
      error: "",
    });
    useAppStore.setState({
      settingsTab: "codeReview",
      workingDirectory: "/remote/workspace/nested",
    });

    try {
      render(<SettingsCenter />);
      await screen.findByText(/已随上级项目「WorkspaceParent」禁用/);
      const childSwitch = await screen.findByRole("switch", { name: "为 WorkspaceNested 启用代码导航" });
      expect(childSwitch.getAttribute("aria-checked")).toBe("false");
      expect(nativeCalls[0]).toEqual(["ssh-b", "read-code-navigation", { workspace_root: "/remote/workspace/nested" }]);

      fireEvent.click(childSwitch);
      await waitFor(() => expect(childSwitch.getAttribute("aria-checked")).toBe("true"));
      expect(screen.queryByText(/已随上级项目「WorkspaceParent」禁用/)).toBeNull();
      expect(nativeCalls.some(([h, a, p]) => h === "ssh-b" && a === "update-code-navigation" && (p as { project?: { key: string; enabled: boolean } }).project?.key === "/remote/workspace/nested")).toBe(true);

      // Switching settings host to local empties workspace_root (cross-host) and reads local backend.
      act(() => useSettingsHostStore.setState({ selectedHostId: "local" }));
      await waitFor(() => expect(nativeCalls.some(([h, a, p]) => h === "local" && a === "read-code-navigation" && (p as { workspace_root?: string }).workspace_root === "")).toBe(true));
    } finally {
      runtimeHostOverride.value = undefined;
      settingsNativeOverride.api = null;
    }
  });

  it("FE-SETTINGS-SEARCH-LICENSES-RETURN: leaves OpenSourceLicenses and focuses the target control when choosing a General search item", async () => {
    desktopModeMock.mockReturnValue(true);
    desktopPreferences.value = {
      defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system", fileOpenTargetPerPath: {},
      fileOpenTargets: [{ id: "system", label: "Default app", kind: "systemDefault" }],
      terminalShell: "shell", terminalShellTargets: [{ id: "shell", label: "Shell" }], localeOverride: "zh-CN", systemLocale: "zh-CN",
      confirmBeforeClose: "never", showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 0, localHistoryCompression: false,
      turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true,
      notificationSound: "default", dotNotifications: true,
    };
    useAppStore.setState({
      settingsOpen: true,
      settingsTab: "general",
      draft: "Keep general search draft",
    });

    try {
      const { container } = render(<SettingsCenter />);
      const licensesRow = screen.getByText("打开源许可证").closest(".settings-row")! as HTMLElement;
      fireEvent.click(within(licensesRow).getByRole("button", { name: "查看" }));
      expect(await screen.findByRole("heading", { name: "打开源许可证", level: 2 })).toBeTruthy();

      const searchInput = screen.getByRole("searchbox", { name: "搜索设置" });
      fireEvent.change(searchInput, { target: { value: "启动界面" } });
      const resultBtn = await screen.findByRole("button", { name: /启动界面/ });
      fireEvent.click(resultBtn);

      await waitFor(() => expect(screen.queryByRole("heading", { name: "打开源许可证", level: 2 })).toBeNull());
      const generalPane = container.querySelector<HTMLElement>('[data-settings-tab="general"]')!;
      const hiddenWrapper = generalPane.firstElementChild as HTMLElement | null;
      expect(hiddenWrapper?.hidden).toBe(false);
      expect(screen.getByRole("heading", { name: "常规", level: 1 })).toBeTruthy();

      const targetRow = within(generalPane).getByText("启动界面").closest(".settings-row")! as HTMLElement;
      const targetTrigger = within(targetRow).getByRole("button", { name: /^启动界面，当前：/ }) as HTMLButtonElement;
      await waitFor(() => {
        expect(targetRow.classList.contains("settings-search-highlight")).toBe(true);
        expect(targetTrigger.disabled).toBe(false);
        expect(targetRow.contains(document.activeElement)).toBe(true);
      });
      expect(useAppStore.getState().draft).toBe("Keep general search draft");

      // Re-enter licenses, then choose a General switch search item and verify exact switch focus too.
      fireEvent.click(within(licensesRow).getByRole("button", { name: "查看" }));
      expect(await screen.findByRole("heading", { name: "打开源许可证", level: 2 })).toBeTruthy();
      fireEvent.change(searchInput, { target: { value: "运行时防止系统休眠" } });
      fireEvent.click(await screen.findByRole("button", { name: /运行时防止系统休眠/ }));
      await waitFor(() => expect(screen.queryByRole("heading", { name: "打开源许可证", level: 2 })).toBeNull());
      const sleepSwitch = within(generalPane).getByRole("switch", { name: "运行时防止系统休眠" }) as HTMLButtonElement;
      await waitFor(() => {
        expect(sleepSwitch.disabled).toBe(false);
        expect(document.activeElement).toBe(sleepSwitch);
      });
    } finally {
      desktopModeMock.mockReturnValue(false);
    }
  });

  it("FE-CODE-NAV-REENABLE-STALE-RUNNING-STATUS: refreshes active CodeNavigationTab from installed to running with Stop button once real language diagnostics complete after re-enabling Python, project, or global navigation", async () => {
    const queryCommandSupportedDesc = Object.getOwnPropertyDescriptor(document, "queryCommandSupported");
    const cssDesc = Object.getOwnPropertyDescriptor(globalThis, "CSS");
    const matchMediaDesc = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
    Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value } });
    Object.defineProperty(window, "matchMedia", {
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

    const Monaco = await import("monaco-editor/editor/editor.api.js");
    await import("monaco-editor/languages/definitions/python/register.js");
    const { registerEditorLanguageServices, releaseEditorLanguageClient } = await import("../panels/editor-language-client");
    const { editorModelUri } = await import("../panels/monaco-language-services");

    const registration = registerEditorLanguageServices(Monaco);
    const pyModel = Monaco.editor.createModel("x: int = 'bad'", "python", Monaco.Uri.parse(editorModelUri("code.py", "/workspace/alpha")));

    let diagnosticsCalls = 0;
    const state = {
      enabled: true,
      projectEnabled: true,
      pyEnabled: true,
      pyrightStatus: "running" as "running" | "installed",
      pyrightCount: 1,
    };
    const buildSnapshot = (hostId = "local") => ({
      host_id: hostId,
      enabled: hostId === "remote" ? false : state.enabled,
      projects: hostId === "remote"
        ? [{ key: "ssh://remote/repo", label: "RemoteRepo", path: "ssh://remote/repo", enabled: false, is_current: true }]
        : [{ key: "/workspace/alpha", label: "Alpha", path: "/workspace/alpha", enabled: state.projectEnabled, is_current: true }],
      languages: [
        { id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: hostId === "remote" ? true : state.pyEnabled },
      ],
      servers: hostId === "remote"
        ? []
        : [{
            id: "pyright",
            name: "Pyright",
            languages: ["Python"],
            version: "1.1.414",
            installed: true,
            status: state.pyrightStatus,
            running_count: state.pyrightCount,
            path: "/lsp/pyright",
            can_remove: false,
          }],
    });

    const prevWorkingDir = useAppStore.getState().workingDirectory;
    const prevHostState = useSettingsHostStore.getState();

    settingsNativeOverride.api = {
      listHosts: async () => [
        { id: "local", displayName: "Local", kind: "local" },
        { id: "remote", displayName: "Remote", kind: "ssh" },
      ],
      request: async (hostId, action, payload) => {
        if (action === "read-code-navigation") return buildSnapshot(hostId || "local");
        if (action === "update-code-navigation") {
          const body = payload as { enabled?: boolean; project?: { key: string; enabled: boolean }; language?: { id: string; enabled: boolean } };
          if (body.enabled !== undefined) {
            state.enabled = body.enabled;
            if (!body.enabled) { state.pyrightStatus = "installed"; state.pyrightCount = 0; }
          }
          if (body.project?.key === "/workspace/alpha") {
            state.projectEnabled = body.project.enabled;
            if (!body.project.enabled) { state.pyrightStatus = "installed"; state.pyrightCount = 0; }
          }
          if (body.language?.id === "python") {
            state.pyEnabled = body.language.enabled;
            if (!body.language.enabled) { state.pyrightStatus = "installed"; state.pyrightCount = 0; }
          }
          return buildSnapshot(hostId || "local");
        }
        if (action === "stop-code-navigation-server") {
          state.pyrightStatus = "installed";
          state.pyrightCount = 0;
          return buildSnapshot(hostId || "local");
        }
        throw new Error(`Unexpected settings action: ${action}`);
      },
    };

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const pathname = new URL(String(input), "http://test.local").pathname;
      if (pathname === "/api/plugins") return Response.json({ plugins: [] });
      if (pathname === "/api/plugins/marketplaces") return Response.json({ marketplaces: [] });
      if (pathname === "/api/settings/computer-use") return Response.json(null);
      if (pathname === "/api/settings/agent-config") return Response.json(defaultAgentConfigSnapshot);
      if (pathname === "/api/settings/import/detect") return Response.json({ detection_id: "empty", items: [], issues: [] });
      if (pathname === "/api/settings/import") return Response.json({ providers: [], history: [], sync: { enabled: false, item_types: [] }, connected_provider_ids: [], item_types: [], running_import: null });
      if (pathname === "/api/workspace/language/lifecycle") return Response.json({ ok: true });
      if (pathname === "/api/workspace/language") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
        if (body.method === "diagnostics") diagnosticsCalls += 1;
        if (!state.enabled || !state.projectEnabled || !state.pyEnabled) {
          return Response.json({ result: [], disabled: true });
        }
        state.pyrightStatus = "running";
        state.pyrightCount = 1;
        return Response.json({
          result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: "type error", severity: 1 }],
        });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    }));

    try {
      useSettingsHostStore.setState({
        selectedHostId: "local",
        hosts: [
          { id: "local", displayName: "Local", kind: "local" },
          { id: "remote", displayName: "Remote", kind: "ssh" },
        ],
        error: "",
      });
      useAppStore.setState({
        settingsTab: "codeReview",
        workingDirectory: "/workspace/alpha",
        draft: "RETAIN_CODE_NAV_REENABLE_DRAFT",
      });

      render(<SettingsCenter />);
      expect(await screen.findByText("Pyright@1.1.414")).toBeTruthy();
      expect(await screen.findByText(/Python · 运行中（1）/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "停止 Pyright" })).toBeTruthy();

      // 1) Disable Python -> shows installed & hides Stop; Re-enable Python -> stays installed until real diagnostics completes, then auto-refreshes without leaving tab.
      fireEvent.click(screen.getByRole("switch", { name: "为 Python 启用代码导航" }));
      await waitFor(() => {
        expect(screen.getByRole("switch", { name: "为 Python 启用代码导航" }).getAttribute("aria-checked")).toBe("false");
        expect(screen.getByText(/Python · 已安装/)).toBeTruthy();
      });
      expect(screen.queryByRole("button", { name: "停止 Pyright" })).toBeNull();
      expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(0);

      fireEvent.click(screen.getByRole("switch", { name: "为 Python 启用代码导航" }));
      await waitFor(() => expect(screen.getByRole("switch", { name: "为 Python 启用代码导航" }).getAttribute("aria-checked")).toBe("true"));
      expect(screen.getByText(/Python · 已安装/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "停止 Pyright" })).toBeNull();

      expect(await screen.findByRole("button", { name: "停止 Pyright" }, { timeout: 3000 })).toBeTruthy();
      expect(screen.getByText(/Python · 运行中（1）/)).toBeTruthy();

      // 2) Current project disable -> re-enable auto-refreshes to running in place.
      fireEvent.click(screen.getByRole("switch", { name: "为 Alpha 启用代码导航" }));
      await waitFor(() => expect(screen.getByText(/Python · 已安装/)).toBeTruthy());
      fireEvent.click(screen.getByRole("switch", { name: "为 Alpha 启用代码导航" }));
      expect(await screen.findByRole("button", { name: "停止 Pyright" }, { timeout: 3000 })).toBeTruthy();
      expect(screen.getByText(/Python · 运行中（1）/)).toBeTruthy();

      // 3) Global disable -> re-enable auto-refreshes to running in place.
      fireEvent.click(screen.getByRole("switch", { name: "启用代码导航" }));
      await waitFor(() => expect(screen.getByText(/Python · 已安装/)).toBeTruthy());
      fireEvent.click(screen.getByRole("switch", { name: "启用代码导航" }));
      expect(await screen.findByRole("button", { name: "停止 Pyright" }, { timeout: 3000 })).toBeTruthy();
      expect(screen.getByText(/Python · 运行中（1）/)).toBeTruthy();

      // 4) Stop keeps server stopped without self-restart while idle, preserves host isolation & draft.
      const callsBeforeStop = diagnosticsCalls;
      fireEvent.click(screen.getByRole("button", { name: "停止 Pyright" }));
      await waitFor(() => expect(screen.getByText(/Python · 已安装/)).toBeTruthy());
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(diagnosticsCalls).toBe(callsBeforeStop);
      expect(screen.getByText(/Python · 已安装/)).toBeTruthy();
      expect(useAppStore.getState().draft).toBe("RETAIN_CODE_NAV_REENABLE_DRAFT");

      act(() => useSettingsHostStore.setState({ selectedHostId: "remote" }));
      expect(await screen.findByText("RemoteRepo")).toBeTruthy();
    } finally {
      registration.dispose();
      pyModel.dispose();
      await releaseEditorLanguageClient(Monaco);
      settingsNativeOverride.api = null;
      runtimeHostOverride.value = undefined;
      act(() => {
        useAppStore.setState({ workingDirectory: prevWorkingDir });
        useSettingsHostStore.setState(prevHostState);
      });
      if (queryCommandSupportedDesc) Object.defineProperty(document, "queryCommandSupported", queryCommandSupportedDesc);
      else delete (document as { queryCommandSupported?: unknown }).queryCommandSupported;
      if (cssDesc) Object.defineProperty(globalThis, "CSS", cssDesc);
      else delete (globalThis as { CSS?: unknown }).CSS;
      if (matchMediaDesc) Object.defineProperty(window, "matchMedia", matchMediaDesc);
    }
    await flushSettingsAct();
  });
});

describe("FE-SETTINGS-CLOSE-LOSES-PLUGIN-RETURN-PAGE: closing settings restores plugin origin and plugins root history", () => {
  beforeEach(() => {
    cleanup();
    desktopModeMock.mockReturnValue(true);
    pluginsFeature.enabled = true;
    computerUseFixture.sessionId = null;
    computerUseFixture.data = null;
    appshotsNative.api = null;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://test.local");
      if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
      if (url.pathname === "/api/plugins/marketplaces") return Response.json({ marketplaces: [] });
      if (url.pathname === "/api/settings/computer-use") return Response.json(null);
      if (url.pathname === "/api/settings/agent-config") return Response.json(defaultAgentConfigSnapshot);
      if (url.pathname === "/api/settings/import/detect") return Response.json({ detection_id: "empty", items: [], issues: [] });
      if (url.pathname === "/api/settings/import") return Response.json({ providers: [], history: [], sync: { enabled: false, item_types: [] }, connected_provider_ids: [], item_types: [], running_import: null });
      if (url.pathname === "/api/settings/code-navigation") return Response.json({ host_id: "local", enabled: true, projects: [], languages: [], servers: [] });
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }));
    useSettingsHostStore.setState({ selectedHostId: "local", hosts: [{ id: "local", displayName: "Local", kind: "local" }], error: "" });
    useAppStore.setState({
      conversationId: "chat-owner-plugin-return",
      pendingConversationSwitchId: null,
      draft: "Keep unsent chat draft",
      settingsOpen: false,
      settingsTab: "general",
      settingsReturnPlugins: null,
      modelsOpen: false,
      projectsOpen: false,
      skillsMarketplaceOpen: false,
      skillsMarketplaceTab: "plugins",
      skillsMarketplaceSelectedPluginId: null,
      skillsMarketplaceSelectedCategoryId: null,
      skillsMarketplaceReturnTarget: "app",
      skillsMarketplaceReturnSettingsTab: null,
      leftSidebarWidth: 280,
      leftSidebarExpandedWidth: 280,
      pageNavigation: { activeRoot: "home", roots: {}, areas: {}, pending: null },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useAppStore.setState({
      settingsOpen: false,
      settingsReturnPlugins: null,
      skillsMarketplaceOpen: false,
      projectsOpen: false,
    });
  });

  it("restores the plugins catalog on Escape after entering General from profile menu and returns cleanly from Projects", async () => {
    render(<>
      <SettingsPageHistoryBridge />
      <SidebarLeft />
      <SettingsCenter />
    </>);

    act(() => visitNavigationRoot("plugins"));
    act(() => useAppStore.setState({
      skillsMarketplaceSelectedPluginId: "featured-plugin",
      skillsMarketplaceSelectedCategoryId: "productivity",
    }));

    expect(useAppStore.getState()).toMatchObject({
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "plugins",
      conversationId: "chat-owner-plugin-return",
    });

    // Open profile menu -> Settings (goes to General tab)
    fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));

    expect(useAppStore.getState()).toMatchObject({
      settingsOpen: true,
      settingsTab: "general",
      skillsMarketplaceOpen: false,
    });
    expect(useAppStore.getState().settingsReturnPlugins).toEqual({
      tab: "plugins",
      pluginId: "featured-plugin",
      categoryId: "productivity",
      returnTarget: "app",
      returnSettingsTab: null,
    });

    // Guard check: Escape in Settings search clears query first without closing settings
    const searchInput = screen.getByRole("searchbox", { name: "搜索设置" }) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "通知" } });
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput.value).toBe("");
    expect(useAppStore.getState().settingsOpen).toBe(true);

    // Second Escape closes settings via SettingsCenter and restores plugins catalog (not underlying chat)
    fireEvent.keyDown(screen.getByRole("main", { name: "设置" }), { key: "Escape" });

    const afterClose = useAppStore.getState();
    expect(afterClose.settingsOpen).toBe(false);
    expect(afterClose.settingsReturnPlugins).toBeNull();
    expect(afterClose.skillsMarketplaceOpen).toBe(true);
    expect(afterClose.skillsMarketplaceTab).toBe("plugins");
    expect(afterClose.skillsMarketplaceSelectedPluginId).toBe("featured-plugin");
    expect(afterClose.skillsMarketplaceSelectedCategoryId).toBe("productivity");
    expect(afterClose.conversationId).toBe("chat-owner-plugin-return");
    expect(afterClose.draft).toBe("Keep unsent chat draft");

    const pluginsHistory = afterClose.pageNavigation.roots.plugins;
    expect(afterClose.pageNavigation.activeRoot).toBe("plugins");
    expect(pluginsHistory?.entries[pluginsHistory.index]).toMatchObject({
      kind: "plugins",
      tab: "plugins",
      plugin: "featured-plugin",
      category: "productivity",
    });
    expect(pluginsHistory?.entries.some(entry => entry.kind === "conversation")).toBe(false);

    // Navigate away to Projects and back to Plugins with a single sidebar click
    act(() => visitNavigationRoot("projects"));
    expect(useAppStore.getState()).toMatchObject({ projectsOpen: true, skillsMarketplaceOpen: false });
    fireEvent.click(within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "插件" }));

    const backToPlugins = useAppStore.getState();
    expect(backToPlugins.projectsOpen).toBe(false);
    expect(backToPlugins.skillsMarketplaceOpen).toBe(true);
    expect(backToPlugins.skillsMarketplaceTab).toBe("plugins");
    expect(backToPlugins.skillsMarketplaceSelectedPluginId).toBe("featured-plugin");
    expect(backToPlugins.conversationId).toBe("chat-owner-plugin-return");
    expect(backToPlugins.draft).toBe("Keep unsent chat draft");

    // History forward/back between plugins and settings still works cleanly
    act(() => navigatePageHistory(1));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general" });
    act(() => navigatePageHistory(-1));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, skillsMarketplaceOpen: true });
    await flushSettingsAct();
  });

  it("restores skills tab origin on toggleSettings close, while Home navigation from Settings navigates home instead of plugins", async () => {
    render(<>
      <SettingsPageHistoryBridge />
      <SidebarLeft />
      <SettingsCenter />
    </>);

    act(() => visitNavigationRoot("plugins"));
    act(() => useAppStore.setState({ skillsMarketplaceTab: "skills" }));

    fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, skillsMarketplaceOpen: false });

    act(() => useAppStore.getState().toggleSettings());
    expect(useAppStore.getState()).toMatchObject({
      settingsOpen: false,
      settingsReturnPlugins: null,
      skillsMarketplaceOpen: true,
      skillsMarketplaceTab: "skills",
    });

    // Re-enter Settings from plugins, then click Home on rail -> goes to Home, clears settingsReturnPlugins
    fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
    expect(useAppStore.getState().settingsOpen).toBe(true);

    act(() => visitNavigationRoot("home"));
    expect(useAppStore.getState()).toMatchObject({
      settingsOpen: false,
      settingsReturnPlugins: null,
      skillsMarketplaceOpen: false,
      conversationId: "chat-owner-plugin-return",
      draft: "Keep unsent chat draft",
    });
    await flushSettingsAct();
  });

  it("W10FW2-02 (SETTINGS-01): keeps worktrees and storage tabs reachable on remote hosts without redirecting to general", async () => {
    const remoteHost = { id: "ssh-prod", displayName: "Prod Box", kind: "ssh" as const };
    runtimeHostOverride.value = remoteHost;
    useSettingsHostStore.setState({
      selectedHostId: "ssh-prod",
      hosts: [{ id: "local", displayName: "Local", kind: "local" }, remoteHost],
      error: "",
    });
    try {
      act(() => {
        useAppStore.setState({ settingsOpen: true, settingsTab: "worktrees" });
      });
      render(<SettingsCenter />);
      await flushSettingsAct();
      await waitFor(() => {
        expect(useAppStore.getState().settingsTab).toBe("worktrees");
      });
      expect(screen.getByRole("button", { name: "Worktrees" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "设备存储" })).toBeTruthy();

      const search = screen.getByRole("searchbox", { name: "搜索设置" });
      for (const query of ["模型和账号", "添加账户", "ACP 目录", "API 服务", "接口地址", "API 密钥"]) {
        fireEvent.change(search, { target: { value: query } });
        expect(screen.queryByRole("button", { name: /模型与账号/ })).toBeNull();
      }
      fireEvent.change(search, { target: { value: "清理旧聊天" } });
      expect(screen.queryByRole("button", { name: "清理旧聊天，设备存储" })).toBeNull();
      fireEvent.change(search, { target: { value: "管理工作树" } });
      expect(screen.getByRole("button", { name: "管理工作树，设备存储" })).toBeTruthy();
      fireEvent.change(search, { target: { value: "已归档的聊天" } });
      expect(screen.getByRole("button", { name: "已归档的聊天，设备存储" })).toBeTruthy();
      fireEvent.change(search, { target: { value: "" } });

      act(() => {
        useAppStore.setState({ settingsTab: "storage" });
      });
      await waitFor(() => {
        expect(useAppStore.getState().settingsTab).toBe("storage");
      });
      await flushSettingsAct();
    } finally {
      runtimeHostOverride.value = null;
      act(() => {
        useSettingsHostStore.setState({
          selectedHostId: "local",
          hosts: [{ id: "local", displayName: "Local", kind: "local" }],
          error: "",
        });
      });
      await flushSettingsAct();
    }
  });

  it("W10ICO-05: renders native Codex 16px source icons across settings sidebar and search tabs without Lucide strokes or 24px pet drift", async () => {
    act(() => {
      useAppStore.setState({ settingsOpen: true, settingsTab: "fileTypeHandlers" });
    });
    render(<SettingsCenter />);
    await flushSettingsAct();
    await waitFor(() => {
      expect(document.body.querySelector('button[data-settings-panel="codeReview"]')).toBeTruthy();
    });
    expect(document.body.querySelector('button[data-settings-panel="codeReview"] svg[data-source-icon="pull-request-open-light-16"]')).toBeTruthy();
    expect(document.body.querySelector('button[data-settings-panel="fileTypeHandlers"] svg[data-source-icon="document-light-16"]')).toBeTruthy();
    for (const [tab, glyph, paths] of [
      ["general", "gear-light-16", 2],
      ["appearance", "sun-light-16", 9],
      ["voice", "microphone-light-16", 2],
      ["config", "terminal-shield-light-16", 3],
      ["personalization", "personalization-light-16", 3],
      ["import", "arrow-down-open-base-light-16", 2],
      ["archived", "archive-light-16", 2],
      ["storage", "folder-light-20", 1],
      ["codeReview", "pull-request-open-light-16", 3],
      ["hooks", "hook-light-16", 1],
      ["connections", "globe-light-16", 1],
      ["workspaceGit", "branch-light-16", 1],
      ["advanced", "dock-light-16", 2],
      ["worktrees", "arrow-branch-light-16", 2],
    ] as const) {
      const icon = document.querySelector<SVGSVGElement>(`button[data-settings-panel="${tab}"] svg`);
      expect(icon?.dataset.sourceIcon).toBe(glyph);
      expect(icon?.getAttribute("width")).toBe("16");
      expect(icon?.getAttribute("height")).toBe("16");
      expect(icon?.getAttribute("viewBox")).toBe(tab === "storage" ? "0 0 20 20" : "0 0 16 16");
      expect(icon?.querySelectorAll("path")).toHaveLength(paths);
    }
    const petSvg = document.body.querySelector<SVGSVGElement>('button[data-settings-panel="pets"] svg');
    expect(petSvg).toBeTruthy();
    expect(petSvg?.getAttribute("width")).toBe("16");
    expect(petSvg?.getAttribute("height")).toBe("16");

    // Search-only tabs (provider) also render native Codex 16px source icons;
    // the retired scheduler settings page no longer has a search entry.
    const searchInput = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(searchInput, { target: { value: "模型与账号" } });
    expect(document.body.querySelector('.settings-search-results svg[data-source-icon="hard-drive-connector-light-16"]')).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "已安排" } });
    expect(document.body.querySelector('.settings-search-results svg[data-source-icon="calendar-check-light-20"]')).toBeNull();
    await flushSettingsAct();
    const { SettingsSourceIcon } = await import("./SettingsSourceIcon");
    const featuresIcon = render(<SettingsSourceIcon icon="features" />);
    expect(featuresIcon.container.querySelector('svg[data-source-icon="flask-light-16"]')).toBeTruthy();
    await flushSettingsAct();
  });

  it("opens Models & Accounts from the legacy gateways deep link", async () => {
    const { openSettings, publishSettingsDeepLink } = await import("../lib/settings-navigation");
    act(() => {
      useAppStore.setState({ settingsOpen: false, settingsTab: "general" });
      publishSettingsDeepLink({ section: "general", subpath: "gateways" });
      openSettings("general");
    });
    fetchLLMSettingsMock.mockResolvedValue({ provider: "custom", provider_profiles: {}, custom: { model: "fixture-model", base_url: "https://models.invalid/v1" } });
    const view = render(<SettingsCenter />);
    await waitFor(() => expect(useAppStore.getState().modelsOpen).toBe(true));
    expect(screen.getByRole("main", { name: "模型与账号" })).toBeTruthy();
    view.unmount();
  });

  it("AUDIT261204-W8VIS-05 & W8VIS-10: aligns the transparent 32px search pill, installed full-page settings rhythm, and reduced motion", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const settingsCss = readFileSync(resolve(process.cwd(), "src/overlays/SettingsCenter.css"), "utf8");
    const shortcutsCss = readFileSync(resolve(process.cwd(), "src/overlays/ShortcutsTab.css"), "utf8");
    const appearanceColorsCss = readFileSync(resolve(process.cwd(), "src/overlays/AppearanceColors.css"), "utf8");

    expect(settingsCss).toMatch(/\.settings-workspace\s+\.settings-search,\s*\.settings-workspace-search\s*\{[^}]*height:\s*32px;[^}]*gap:\s*8px;[^}]*padding:\s*0 12px;[^}]*border:\s*1px solid var\(--app-color-border-heavy,[^;]+;[^}]*background:\s*transparent;/s);
    expect(settingsCss).not.toMatch(/\.settings-workspace\s+\.settings-search:focus-within|\.settings-workspace\s+\.settings-search:has\(input/);
    expect(settingsCss).toMatch(/\.settings-panel-toolbar\s*\{[^}]*flex:\s*0 0 46px;[^}]*-webkit-app-region:\s*drag;/s);
    expect(settingsCss).toMatch(/\.settings-panel-frame\s*>\s*\.settings-center-main\s*\{[^}]*scrollbar-width:\s*thin;/s);
    expect(settingsCss).toMatch(/\.settings-panel-frame\s*>\s*\.settings-center-main:not\(:has\([^{}]+\)\)\s*\{[^}]*padding:\s*var\(--padding-panel\);/s);
    expect(settingsCss).toMatch(/\.settings-panel-frame\s+\.settings-page-header\s*\{[^}]*padding:\s*0;[^}]*margin-bottom:\s*32px;/s);
    expect(settingsCss).toMatch(/\.settings-panel-frame\s+\.settings-page-header\s*>\s*\.settings-page-heading\s*\{[^}]*width:\s*min\(48rem,\s*100%\);[^}]*padding-inline:\s*0;/s);
    expect(settingsCss).toMatch(/\.settings-panel-frame\s+\.settings-center-content\s*\{[^}]*width:\s*min\(48rem,\s*100%\);[^}]*padding:\s*0;/s);
    expect(settingsCss).toMatch(/\.settings-panel-frame\s+\.settings-page-heading\s+h1\s*\{[^}]*font-size:\s*var\(--text-heading-lg\);[^}]*font-weight:\s*400;[^}]*line-height:\s*1\.2;[^}]*letter-spacing:\s*inherit;/s);
    expect(settingsCss).toContain('html[data-reduced-motion="true"] .settings-workspace .settings-search');
    expect(settingsCss).toContain(".settings-center-tab:not(.settings-back-button):hover");
    expect(shortcutsCss).toMatch(/\.settings-panel-frame \.settings-shortcut-controls\s*\{[^}]*top:\s*calc\(-1 \* var\(--padding-panel\)\);/s);
    expect(shortcutsCss).toMatch(/\.settings-shortcut-controls\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/s);

    expect(appearanceColorsCss).toContain('html[data-reduced-motion="true"] .appearance-colors-advanced > summary > svg');
    await flushSettingsAct();
  });

  it("W15A-HOLD-03: blocks cross-host local miswrites with RemoteHostMismatchCard on local window while allowing remote window tabs directly", async () => {
    const localHost = { id: "local", displayName: "Local", kind: "local" as const };
    const remoteHost = { id: "ssh-prod", displayName: "Prod Box", kind: "ssh" as const };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    connectionsOpenMock.mockClear();
    desktopModeMock.mockReturnValue(true);
    settingsNativeOverride.api = {
      listHosts: vi.fn(async () => [localHost, remoteHost]),
      request: vi.fn(async () => ({})),
    };
    runtimeHostOverride.value = null;
    useSettingsHostStore.setState({
      selectedHostId: "ssh-prod",
      hosts: [localHost, remoteHost],
      error: "",
    });
    try {
      // Case A: Local window viewing remote host "ssh-prod" -> plugins/connectors/advanced/archived/voice render a guard card without local reads
      act(() => {
        useAppStore.setState({ settingsOpen: true, settingsTab: "plugins" });
      });
      const view = render(<SettingsCenter />);
      expect(await screen.findByTestId("settings-cross-host-guard")).toBeTruthy();
      expect(fetchSpy.mock.calls.some(([input]) => String(input).includes("/api/plugins"))).toBe(false);

      // Clicking "Open Prod Box window" calls desktop().connections.open("ssh-prod")
      fireEvent.click(screen.getByTestId("settings-cross-host-open-window"));
      await waitFor(() => expect(connectionsOpenMock).toHaveBeenCalledWith("ssh-prod"));

      // A second window-owned settings destination keeps the same remote guard.
      fireEvent.click(screen.getByRole("button", { name: "语音", exact: true }));
      expect(await screen.findByTestId("settings-cross-host-guard")).toBeTruthy();
      expect(fetchSpy.mock.calls.some(([input]) => String(input).includes("/api/llm/settings"))).toBe(false);

      // Clicking "Switch to Local" restores local host
      fireEvent.click(screen.getByTestId("settings-cross-host-back-local"));
      expect(useSettingsHostStore.getState().selectedHostId).toBe("local");
      view.unmount();

      // Case B: Window itself IS remote host "ssh-prod" -> remote tabs render directly without cross-host guard
      runtimeHostOverride.value = remoteHost;
      useSettingsHostStore.setState({
        selectedHostId: "ssh-prod",
        hosts: [localHost, remoteHost],
        error: "",
      });
      act(() => {
        useAppStore.setState({ settingsOpen: true, settingsTab: "archived" });
      });
      const remoteView = render(<SettingsCenter />);
      await waitFor(() => expect(useAppStore.getState().settingsTab).toBe("archived"));
      expect(screen.queryByTestId("settings-cross-host-guard")).toBeNull();
      const archivedRegion = screen.getByRole("region", { name: "已归档的聊天" });
      expect(archivedRegion.classList.contains("settings-center-main")).toBe(true);
      await waitFor(() => expect(archivedRegion.querySelector(".settings-archived-chats")).toBeTruthy());
      remoteView.unmount();
    } finally {
      fetchSpy.mockRestore();
      settingsNativeOverride.api = null;
      runtimeHostOverride.value = null;
      desktopModeMock.mockReturnValue(false);
      useSettingsHostStore.setState({
        selectedHostId: "local",
        hosts: [localHost],
        error: "",
      });
    }
    await flushSettingsAct();
  });

  it("W8FE1-05: renders the Codex SelectWorkspacePage for onboarding entry steps", async () => {
    const { OnboardingRoutes } = await import("./OnboardingRoutes");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (
      new URL(String(input)).pathname === "/api/projects" ? Response.json({ projects: [] }) : Response.json({})
    )));
    try {
      // Codex SelectWorkspacePage replaced the old multi-step welcome/import flow;
      // the full continue/skip transitions are covered by OnboardingRoutes.test.tsx.
      const { clearProjectSourceFolders } = await import("../desktop/runtime");
      vi.mocked(clearProjectSourceFolders).mockClear();
      const view = render(<OnboardingRoutes initialStep="select-workspace" onComplete={vi.fn()} />);
      expect(await screen.findByRole("heading", { name: "选择项目" })).toBeTruthy();
      expect(screen.getByTestId("onboarding-empty")).toBeTruthy();
      expect(screen.getByTestId("onboarding-add-project")).toBeTruthy();
      view.unmount();
      expect(clearProjectSourceFolders).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("F92: normalizes Codex 26.1218 settings slugs and opens open-source licenses from its deep link", async () => {
    for (const [slug, tab] of [
      ["general-settings", "general"], ["hooks-settings", "hooks"], ["git-settings", "workspaceGit"],
      ["keyboard-shortcuts", "shortcuts"], ["plugins-settings", "plugins"], ["mcp-settings", "connectors"],
      ["archived-chats", "archived"], ["browser-use", "browser"], ["skills-settings", "skills"], ["accessibility", "appearance"],
    ] as const) {
      act(() => useAppStore.setState({ settingsOpen: true, settingsTab: slug as never }));
      const view = render(<SettingsCenter />);
      await waitFor(() => expect(useAppStore.getState().settingsTab).toBe(tab));
      view.unmount();
    }
    desktopModeMock.mockReturnValue(true);
    desktopPreferences.value = {
      defaultTaskDirectory: "C:/tasks", fileOpenTarget: "system", fileOpenTargetPerPath: {},
      fileOpenTargets: [{ id: "system", label: "Default app", kind: "systemDefault" }],
      terminalShell: "shell", terminalShellTargets: [{ id: "shell", label: "Shell" }], localeOverride: "zh-CN", systemLocale: "zh-CN",
      confirmBeforeClose: "never", showFullAccess: false, showBottomPanel: true, autoArchiveAfterDays: 0, localHistoryCompression: false,
      turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true,
      notificationSound: "default", dotNotifications: true,
    };
    act(() => useAppStore.setState({ settingsOpen: true, settingsTab: "general" }));
    render(<SettingsCenter />);
    act(() => { publishSettingsDeepLink({ section: "general", subpath: "licenses", sectionPath: "open-source-licenses" }); });
    expect(await screen.findByText("MIT license fixture")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "打开源许可证", level: 2 })).toBeTruthy();
    await flushSettingsAct();
  });

  it("F102: search locates the new start screen and Code Review collapse rows by setting anchor", async () => {
    act(() => useAppStore.setState({ settingsOpen: true, settingsTab: "general" }));
    render(<SettingsCenter />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "启动界面" } });
    fireEvent.click(await screen.findByRole("button", { name: "启动界面，常规" }));
    await waitFor(() => expect(document.getElementById("general-start-screen")?.classList.contains("settings-search-highlight")).toBe(true));
    fireEvent.change(search, { target: { value: "默认折叠测试文件" } });
    fireEvent.click(await screen.findByRole("button", { name: "默认折叠测试文件，代码审查" }));
    await waitFor(() => expect(document.getElementById("code-review-collapse-test-files")?.classList.contains("settings-search-highlight")).toBe(true));
    await flushSettingsAct();
  });

  it("F107: keeps zero-count skills and marketplace pages with empty states instead of redirecting to MCP", async () => {
    skillsSettingsRequest.mockImplementation(async () => Response.json({ skills: [], plugin_skills: [], available_skills: [], workspace_root: "" }));
    act(() => useAppStore.setState({ settingsOpen: true, settingsTab: "skills", availableSkills: [] }));
    const skillsView = render(<SettingsCenter />);
    expect(await screen.findByText("没有已安装技能")).toBeTruthy();
    expect(useAppStore.getState().settingsTab).toBe("skills");
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "技能" } });
    const skillSearchLabels = Array.from(document.querySelectorAll<HTMLButtonElement>(".settings-search-result"))
      .map(button => button.textContent || "");
    expect(skillSearchLabels).not.toContain("技能插件");
    expect(skillSearchLabels.some(label => label.includes("已安装技能")), JSON.stringify(skillSearchLabels)).toBe(false);
    skillsView.unmount();

    act(() => useAppStore.setState({ settingsOpen: true, settingsTab: "marketplace" }));
    render(<SettingsCenter />);
    expect(await screen.findByText(/未找到任何市场|没有找到插件市场/)).toBeTruthy();
    expect(useAppStore.getState().settingsTab).toBe("marketplace");
    await flushSettingsAct();
  });
});
