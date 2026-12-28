import type { BrowserUseSettings, EmbeddedBrowserSettings, EmbeddedBrowserSettingsSnapshot } from "../../src.v2/desktop/runtime";

export function browserUseSettings(overrides: Partial<BrowserUseSettings> = {}): BrowserUseSettings {
  return {
    iabHistoryApprovalMode: "alwaysAsk",
    fullCdpAccessEnabled: false,
    webMcpEnabled: true,
    defaults: { origin: "ask", download: "ask", upload: "ask", webMcp: "allow", fullCdp: "block" },
    sites: [],
    ...overrides,
  };
}

export function embeddedBrowserSettings(overrides: Partial<EmbeddedBrowserSettings> = {}): EmbeddedBrowserSettings {
  return {
    downloadDirectory: null,
    browserEnabled: true,
    deviceToolbarAlwaysOnNewTabs: false,
    promptForDownloadLocation: false,
    browserUse: browserUseSettings(),
    extensions: { enabled: false },
    origin: "",
    permissions: [],
    ...overrides,
  };
}

export function embeddedBrowserSettingsSnapshot(overrides: Partial<EmbeddedBrowserSettingsSnapshot> = {}): EmbeddedBrowserSettingsSnapshot {
  const { origin: _origin, permissions: _permissions, ...settings } = embeddedBrowserSettings();
  return { ...settings, sitePermissions: {}, ...overrides };
}
