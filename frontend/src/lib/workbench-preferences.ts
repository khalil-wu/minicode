export interface CodeSnippet { id: string; language: string; prefix: string; body: string; description: string }
export interface PinnedMcpAppItem {
  server: string;
  toolName: string;
  label?: string;
  pluginId?: string;
}
export interface DebugGpuTearingPreferences {
  disableScrollFadeMask: boolean;
  disableScrollFadeAnimation: boolean;
  disableBackdropBlur: boolean;
  disableCssMotion: boolean;
  forceOpaqueRendererBackground: boolean;
}
export type BrowserExtensionTriState = "alwaysAsk" | "neverAsk" | "disabled";
export interface BrowserExtensionPermissionPreferences {
  browserName: string;
  history: BrowserExtensionTriState;
  siteTools: BrowserExtensionTriState;
  fullCdp: BrowserExtensionTriState;
  updatedAt: number;
}
export interface ChronicleActivityEntry {
  id: string;
  app: string;
  title: string;
  domain?: string;
  summary: string;
  timestamp: number;
}
export interface ChroniclePreferences {
  enabled: boolean;
  paused: boolean;
  showMenuBarIndicator: boolean;
  consentMode: "all" | "custom";
  filterMode: "exclude" | "include";
  apps: string[];
  domains: string[];
  entries: ChronicleActivityEntry[];
}
export type MessagesPermissionRuleValue = "allow" | "ask" | "never";
export type MessagesDefaultPolicy = "ask" | "allow" | "allow_all";
export interface ComputerUseMessagesRule {
  displayName?: string;
  hasReadDecision?: boolean;
  id: string;
  contact: string;
  read: MessagesPermissionRuleValue;
  send: MessagesPermissionRuleValue;
}
export interface ComputerUseMessagesPolicy {
  readDefault: MessagesDefaultPolicy;
  sendDefault: MessagesDefaultPolicy;
  rules: ComputerUseMessagesRule[];
}
export interface ComputerUseOfficePlugins {
  excel: boolean;
  powerpoint: boolean;
  word: boolean;
}
export interface WorkbenchPreferences {
  speechEnabled: boolean;
  speechProvider: string;
  speechModel: string;
  speechLanguage: string;
  dictationDictionary: string[];
  microphoneId: string;
  aiEnabled: boolean;
  aiModel: string;
  aiProvider: string;
  aiMaxTokens: number;
  proseSize: number;
  wordWrap: boolean;
  minimap: boolean;
  tabSize: number;
  insertSpaces: boolean;
  detectIndentation: boolean;
  linkedEditing: boolean;
  inlayHints: boolean;
  fontLigatures: boolean;
  lineHeightRatio: number;
  renderWhitespace: "none" | "boundary" | "selection" | "trailing" | "all";
  scrollBeyondLastLine: boolean;
  autoSave: "off" | "afterDelay" | "onFocusChange";
  autoSaveDelay: number;
  formatOnSave: boolean;
  lineNumbers: boolean;
  stickyScroll: boolean;
  previewTabs: boolean;
  terminalCopyOnSelect: boolean;
  rulers: number[];
  columnSelection: boolean;
  gitBlameInline: boolean;
  fullWidthPages: boolean;
  smartPunctuation: boolean;
  composerSpellCheck: boolean;
  snippets: CodeSnippet[];
  showCustomPermissions: boolean;
  agentContextWindowOverride: number | null;
  agentAutoCompactLimitOverride: number | null;
  showEducationalTips: boolean;
  showHomepageSuggestions: boolean;
  showMessagePredictions: boolean;
  agentEnvironment: "windows-native" | "wsl";
  pinnedMcpApps: PinnedMcpAppItem[];
  debugChromePages: boolean;
  debugGpuTearing: DebugGpuTearingPreferences;
  browserExtensionPermissions: BrowserExtensionPermissionPreferences;
  chronicleConfig: ChroniclePreferences;
  codeReviewLocalInstructions: string;
  codeReviewProvider: "github" | "gitlab";
  codeReviewInstance: string;
  codeReviewOpenLinksIn: "browser-settings" | "code-review" | "provider";
  codeReviewCopyLinksAs: "app" | "provider";
  codeReviewCollapseTestFiles: boolean;
  voicePlaybackDucking: boolean;
  voiceDictationChimes: boolean;
  voiceAlwaysLiveTranscribe: boolean;
  voiceOutputDeviceId: string;
  voiceRealtimeHotkey: string;
  voiceRealtimeScreenContext: boolean;
  voiceDictationMode: "hold" | "tap";
  computerUseClickSound: "foreground" | "all" | "none";
  computerUseLockedBackground: boolean;
  computerUseOfficePlugins: ComputerUseOfficePlugins;
  computerUseMessagesPolicy: ComputerUseMessagesPolicy;
  sendShortcutPreset: "enter" | "shift-enter" | "cmdIfMultiline" | "mod-enter" | "off";
}
export type DictationPreferences = Pick<WorkbenchPreferences, "speechEnabled" | "speechProvider" | "speechModel" | "speechLanguage" | "microphoneId" | "dictationDictionary">;
const dictationPreferenceKeys = new Set(["speechEnabled", "speechProvider", "speechModel", "speechLanguage", "microphoneId", "dictationDictionary", "speechVocabulary"]);
let desktopDictationPreferences = false;
export const usesDesktopDictationPreferences = () => desktopDictationPreferences;
export function useDesktopDictationPreferences() { desktopDictationPreferences = true; }
export function dictationPreferencesOf(preferences: DictationPreferences): DictationPreferences {
  return { speechEnabled: preferences.speechEnabled, speechProvider: preferences.speechProvider, speechModel: preferences.speechModel,
    speechLanguage: preferences.speechLanguage, microphoneId: preferences.microphoneId, dictationDictionary: preferences.dictationDictionary };
}
export function persistedWorkbenchPreferences(preferences: WorkbenchPreferences) {
  const desktopSpellCheck = typeof window !== "undefined" && Boolean(window.__MINICODE_RUNTIME__?.desktop?.preferences);
  if (!desktopDictationPreferences && !desktopSpellCheck) return preferences;
  return Object.fromEntries(Object.entries(preferences).filter(([key]) =>
    !(desktopDictationPreferences && dictationPreferenceKeys.has(key)) && !(desktopSpellCheck && key === "composerSpellCheck")));
}
export const defaultDebugGpuTearing: DebugGpuTearingPreferences = {
  disableScrollFadeMask: false,
  disableScrollFadeAnimation: false,
  disableBackdropBlur: false,
  disableCssMotion: false,
  forceOpaqueRendererBackground: false,
};
export const defaultBrowserExtensionPermissions: BrowserExtensionPermissionPreferences = {
  browserName: "Google Chrome",
  history: "alwaysAsk",
  siteTools: "alwaysAsk",
  fullCdp: "alwaysAsk",
  updatedAt: 0,
};
export const defaultChronicleConfig: ChroniclePreferences = {
  enabled: false,
  paused: false,
  showMenuBarIndicator: true,
  consentMode: "all",
  filterMode: "exclude",
  apps: [],
  domains: [],
  entries: [],
};
export const defaultComputerUseOfficePlugins: ComputerUseOfficePlugins = {
  excel: false,
  powerpoint: false,
  word: false,
};
export const defaultComputerUseMessagesPolicy: ComputerUseMessagesPolicy = {
  readDefault: "ask",
  sendDefault: "ask",
  rules: [],
};
export const defaultWorkbenchPreferences: WorkbenchPreferences = {
  speechEnabled: false, speechProvider: "", speechModel: "", speechLanguage: "", dictationDictionary: [], microphoneId: "",
  aiEnabled: false, aiModel: "", aiProvider: "", aiMaxTokens: 256,
  proseSize: 14,
  wordWrap: false, minimap: true, tabSize: 4, insertSpaces: true,
  detectIndentation: true, linkedEditing: false, inlayHints: true, fontLigatures: false, lineHeightRatio: 0,
  renderWhitespace: "selection", scrollBeyondLastLine: true, autoSave: "off", autoSaveDelay: 1000,
  formatOnSave: false, lineNumbers: true, stickyScroll: true, previewTabs: true, terminalCopyOnSelect: false, rulers: [], columnSelection: false, gitBlameInline: false, fullWidthPages: false, smartPunctuation: false, composerSpellCheck: true, snippets: [],
  showCustomPermissions: false,
  agentContextWindowOverride: null,
  agentAutoCompactLimitOverride: null,
  showEducationalTips: true,
  showHomepageSuggestions: true,
  showMessagePredictions: true,
  agentEnvironment: "windows-native",
  pinnedMcpApps: [],
  debugChromePages: false,
  debugGpuTearing: { ...defaultDebugGpuTearing },
  browserExtensionPermissions: { ...defaultBrowserExtensionPermissions },
  chronicleConfig: { ...defaultChronicleConfig },
  codeReviewLocalInstructions: "",
  codeReviewProvider: "github",
  codeReviewInstance: "github.com",
  codeReviewOpenLinksIn: "browser-settings",
  codeReviewCopyLinksAs: "app",
  codeReviewCollapseTestFiles: true,
  voicePlaybackDucking: true,
  voiceDictationChimes: true,
  voiceAlwaysLiveTranscribe: false,
  voiceOutputDeviceId: "",
  voiceRealtimeHotkey: "",
  voiceRealtimeScreenContext: true,
  voiceDictationMode: "hold",
  computerUseClickSound: "foreground",
  computerUseLockedBackground: false,
  computerUseOfficePlugins: { ...defaultComputerUseOfficePlugins },
  computerUseMessagesPolicy: { ...defaultComputerUseMessagesPolicy },
  sendShortcutPreset: "enter",
};
export function migrateWorkbenchPreferences(stored: Partial<WorkbenchPreferences> & { speechVocabulary?: string } | null | undefined): WorkbenchPreferences {
  const safeStored = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const { speechVocabulary, ...preferences } = safeStored;
  return {
    ...defaultWorkbenchPreferences,
    ...preferences,
    composerSpellCheck: typeof preferences.composerSpellCheck === "boolean" ? preferences.composerSpellCheck : true,
    codeReviewCollapseTestFiles: typeof preferences.codeReviewCollapseTestFiles === "boolean" ? preferences.codeReviewCollapseTestFiles : true,
    dictationDictionary: Array.isArray(preferences.dictationDictionary)
      ? preferences.dictationDictionary
      : (typeof speechVocabulary === "string" && speechVocabulary.trim() ? [speechVocabulary.trim()] : []),
    pinnedMcpApps: Array.isArray(preferences.pinnedMcpApps)
      ? preferences.pinnedMcpApps.filter((item): item is PinnedMcpAppItem => Boolean(item && typeof item.server === "string" && typeof item.toolName === "string"))
      : [],
    debugGpuTearing: {
      ...defaultDebugGpuTearing,
      ...(preferences.debugGpuTearing && typeof preferences.debugGpuTearing === "object" ? preferences.debugGpuTearing : {}),
    },
    browserExtensionPermissions: {
      ...defaultBrowserExtensionPermissions,
      ...(preferences.browserExtensionPermissions && typeof preferences.browserExtensionPermissions === "object" ? preferences.browserExtensionPermissions : {}),
    },
    chronicleConfig: {
      ...defaultChronicleConfig,
      ...(preferences.chronicleConfig && typeof preferences.chronicleConfig === "object" ? preferences.chronicleConfig : {}),
      apps: Array.isArray(preferences.chronicleConfig?.apps) ? preferences.chronicleConfig.apps : [],
      domains: Array.isArray(preferences.chronicleConfig?.domains) ? preferences.chronicleConfig.domains : [],
      entries: Array.isArray(preferences.chronicleConfig?.entries) ? preferences.chronicleConfig.entries : [],
    },
    computerUseOfficePlugins: {
      ...defaultComputerUseOfficePlugins,
      ...(preferences.computerUseOfficePlugins && typeof preferences.computerUseOfficePlugins === "object" ? preferences.computerUseOfficePlugins : {}),
    },
    computerUseMessagesPolicy: {
      ...defaultComputerUseMessagesPolicy,
      ...(preferences.computerUseMessagesPolicy && typeof preferences.computerUseMessagesPolicy === "object" ? preferences.computerUseMessagesPolicy : {}),
      rules: Array.isArray(preferences.computerUseMessagesPolicy?.rules) ? preferences.computerUseMessagesPolicy.rules : [],
    },
  };
}
export function applyWorkbenchPreferences(preferences: WorkbenchPreferences) {
  // Appearance now owns chat typography. Keep legacy proseSize data without repainting it.
  for (const element of [document.documentElement, document.body]) {
    element?.style.removeProperty("--mc-font-reading");
    element?.style.removeProperty("--prose-font-size");
  }
  const root = document.documentElement;
  root.setAttribute("data-full-width-pages", String(Boolean(preferences.fullWidthPages)));
  root.setAttribute("data-smart-punctuation", String(Boolean(preferences.smartPunctuation)));
  const gpu = preferences.debugGpuTearing ?? defaultDebugGpuTearing;
  root.setAttribute("data-debug-chrome-pages", String(Boolean(preferences.debugChromePages)));
  root.setAttribute("data-debug-disable-scroll-fade-mask", String(Boolean(gpu.disableScrollFadeMask)));
  root.setAttribute("data-debug-disable-scroll-fade-animation", String(Boolean(gpu.disableScrollFadeAnimation)));
  root.setAttribute("data-debug-disable-backdrop-blur", String(Boolean(gpu.disableBackdropBlur)));
  root.setAttribute("data-debug-disable-css-motion", String(Boolean(gpu.disableCssMotion)));
  root.setAttribute("data-debug-force-opaque-background", String(Boolean(gpu.forceOpaqueRendererBackground)));
}
