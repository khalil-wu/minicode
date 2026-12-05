export interface CodeSnippet { id: string; language: string; prefix: string; body: string; description: string }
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
  snippets: CodeSnippet[];
  showCustomPermissions: boolean;
  agentContextWindowOverride: number | null;
  agentAutoCompactLimitOverride: number | null;
  showEducationalTips: boolean;
  showHomepageSuggestions: boolean;
  showMessagePredictions: boolean;
  agentEnvironment: "windows-native" | "wsl";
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
  return desktopDictationPreferences ? Object.fromEntries(Object.entries(preferences).filter(([key]) => !dictationPreferenceKeys.has(key))) : preferences;
}
export const defaultWorkbenchPreferences: WorkbenchPreferences = {
  speechEnabled: false, speechProvider: "", speechModel: "", speechLanguage: "", dictationDictionary: [], microphoneId: "",
  aiEnabled: false, aiModel: "", aiProvider: "", aiMaxTokens: 256,
  proseSize: 14,
  wordWrap: false, minimap: true, tabSize: 4, insertSpaces: true,
  detectIndentation: true, linkedEditing: false, inlayHints: true, fontLigatures: false, lineHeightRatio: 1.55,
  renderWhitespace: "selection", scrollBeyondLastLine: true, autoSave: "off", autoSaveDelay: 1000,
  formatOnSave: false, lineNumbers: true, stickyScroll: true, previewTabs: true, terminalCopyOnSelect: false, rulers: [], columnSelection: false, gitBlameInline: false, fullWidthPages: false, smartPunctuation: false, snippets: [],
  showCustomPermissions: false,
  agentContextWindowOverride: null,
  agentAutoCompactLimitOverride: null,
  showEducationalTips: true,
  showHomepageSuggestions: true,
  showMessagePredictions: true,
  agentEnvironment: "windows-native",
};
export function migrateWorkbenchPreferences(stored: Partial<WorkbenchPreferences> & { speechVocabulary?: string } | null | undefined): WorkbenchPreferences {
  const safeStored = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const { speechVocabulary, ...preferences } = safeStored;
  return { ...defaultWorkbenchPreferences, ...preferences,
    dictationDictionary: Array.isArray(preferences.dictationDictionary)
      ? preferences.dictationDictionary
      : (typeof speechVocabulary === "string" && speechVocabulary.trim() ? [speechVocabulary.trim()] : []) };
}
export function applyWorkbenchPreferences(preferences: WorkbenchPreferences) {
  // Appearance now owns chat typography. Keep legacy proseSize data without repainting it.
  for (const element of [document.documentElement, document.body]) {
    element?.style.removeProperty("--mc-font-reading");
    element?.style.removeProperty("--prose-font-size");
  }
  document.documentElement.setAttribute("data-full-width-pages", String(Boolean(preferences.fullWidthPages)));
  document.documentElement.setAttribute("data-smart-punctuation", String(Boolean(preferences.smartPunctuation)));
}
