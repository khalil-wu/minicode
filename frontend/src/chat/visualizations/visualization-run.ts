import type { VisualizationSandboxApi } from "./visualization-message-channel";
import { buildVisualizationDocument, type VisualizationStyleVariables, type VisualizationTheme } from "./visualization-document";
import type { VisualizationWidgetState } from "./visualization-service";
import { visualizationMaxHeight, type VisualizationDisplayMode } from "./visualization-layout";

export const ordinaryVisualizationCsp = {
  baseUriDomains: [], connectDomains: ["blob:", "data:"], frameDomains: [],
  includeDefaultDomains: false, isTrusted: true,
  resourceDomains: ["blob:", "data:", "https://persistent.oaistatic.com/plugins/visualize/",
    "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net", "https://esm.sh", "https://fonts.bunny.net",
    "https://fonts.googleapis.com", "https://fonts.gstatic.com", "https://unpkg.com"],
};

/** DQmi.s owns the actual renderer media capabilities and timezone. */
export function visualizationHostContext({ width, locale, theme, canExpand, displayMode }: {
  width: number; locale: string; theme: VisualizationTheme; canExpand: boolean; displayMode: VisualizationDisplayMode;
}) {
  return {
    availableDisplayModes: canExpand ? ["inline", "fullscreen"] : ["inline"],
    containerDimensions: { maxHeight: visualizationMaxHeight, maxWidth: width },
    deviceCapabilities: {
      hover: window.matchMedia?.("(any-hover: hover)")?.matches || window.matchMedia?.("(hover: hover)")?.matches || false,
      touch: window.matchMedia?.("(any-pointer: coarse)")?.matches || window.matchMedia?.("(pointer: coarse)")?.matches || false,
    },
    displayMode, locale, platform: "desktop", safeAreaInsets: { bottom: 0, left: 0, right: 0, top: 0 },
    theme, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, userAgent: "chatgpt",
  };
}

export async function synchronizeVisualizationContext(api: VisualizationSandboxApi, options: {
  width: number; locale: string; theme: VisualizationTheme; styleVariables: VisualizationStyleVariables;
  canExpand: boolean; displayMode: VisualizationDisplayMode;
}) {
  const { theme, styleVariables, width, displayMode } = options;
  await Promise.all([api.setTheme({ theme }), api.setAdditionalGlobals({ additionalGlobals: {
    displayMode, maxHeight: visualizationMaxHeight, maxWidth: width,
    visualizationStyleVariables: styleVariables, visualizationTheme: theme,
  } }), api.notifyMcpAppsHostContext({ hostContext: visualizationHostContext(options) })]);
}

/** The ordinary DQmi.bN branch; annotations have no registered controller here. */
export function ordinaryVisualizationRunPayload(options: {
  fragment: string; width: number; locale: string; theme: VisualizationTheme;
  styleVariables: VisualizationStyleVariables; allowInteractions: boolean; canExpand: boolean;
  variant: "inline" | "live"; widgetId: string; widgetState: VisualizationWidgetState | null;
  downloadCapability?: string;
}) {
  const { fragment, theme, styleVariables, allowInteractions, canExpand, width, locale, variant } = options;
  const platform = window.navigator.platform.toLowerCase();
  const hostContext = visualizationHostContext({ width, locale, theme, canExpand, displayMode: "inline" });
  return {
    csp: ordinaryVisualizationCsp, disableExternalNavigation: false, displayMode: "inline",
    expectReadySignal: false, features: [], hostHandlesFollowUpMessageAuthorization: true,
    html: buildVisualizationDocument(fragment, { theme, styleVariables, statePersistence: "host",
      downloadCapability: allowInteractions ? options.downloadCapability : undefined,
      lockDocumentOverflow: variant === "live" }),
    isFirstParty: false, isSidebarOpen: false, isTombstone: false,
    maxHeight: visualizationMaxHeight, maxWidth: width, measureWidth: false,
    mcpApps: { hostCapabilities: allowInteractions ? {
      openLinks: {}, message: {}, sandbox: { csp: ordinaryVisualizationCsp },
    } : { sandbox: { csp: ordinaryVisualizationCsp } }, hostContext, hostInfo: { name: "chatgpt" } },
    safeArea: { insets: { bottom: 0, left: 0, right: 0, top: 0 } }, theme,
    toolInput: null, toolOutput: null, toolResponseMetadata: null,
    userAgent: { capabilities: hostContext.deviceCapabilities,
      device: { os: platform.includes("mac") ? "macos" : platform.includes("win") ? "windows" : "unknown",
        platform: "native", type: "desktop" } },
    viewParams: null, widgetId: options.widgetId, widgetState: options.widgetState,
  };
}
