import type { useI18n } from "../i18n";
import { NUMBER_SHORTCUT_GROUPS, numberShortcutGroup } from "./shortcut-navigation";
import { SHORTCUT_DEFINITIONS, translateShortcutDescription, translateShortcutLabel, type ShortcutActionId } from "./keyboard-shortcuts";

// Codex 26.1209.32027, webview/assets/async/323384.df36200833.js, fwVb.
// Settings and the keyboard shortcut dialog order native command IDs, independent
// of their placement in the command menu. Preserve local IDs for keymap writes.
// Codex registry commands intentionally excluded from MiniCode's settings catalog
// because MiniCode has no UI owner for them: Dots/Orbit (openOrbit,
// toggleOmniDot, deleteOrbit), documents/artifacts (artifact.sendAnnotations,
// focusPageBlockControls, newPrivatePage, copyPageLink, page.format*),
// realtime voice/notch hotkeys (realtimeVoice*, notchVoice), Prism import
// (importPrismToLocal), host cycling (composer.cycleHost), section removal
// (removeChatFromSection) and the searchChats alias (MiniCode owns
// spotlightSearch and commandPalette). Global dictation hold/single-tap stay in
// VoiceSettings' dictation hotkey capture (desktop/dictation-hotkeys.js) instead
// of being duplicated as renderer keymap rows.
export const SHORTCUT_SECTIONS = [
  { key: "thread", titleId: "keyboardShortcutsDialog.section.thread" },
  { key: "voice", titleId: "settings.keyboardShortcuts.section.voice" },
  { key: "native-companion", titleId: "settings.nav.general-settings" },
  { key: "dots", titleId: "settings.keyboardShortcuts.section.dots" },
  { key: "navigation", titleId: "keyboardShortcutsDialog.section.navigation" },
  { key: "browser", titleId: "settings.keyboardShortcuts.section.browser" },
  { key: "editing", titleId: "settings.keyboardShortcuts.section.editing" },
  { key: "coding", titleId: "settings.keyboardShortcuts.section.coding" },
  { key: "other", titleId: "settings.keyboardShortcuts.section.other" },
] as const;
export type ShortcutSection = typeof SHORTCUT_SECTIONS[number]["key"];
type Position = { section: ShortcutSection; rank: number };

const priorities: Partial<Record<ShortcutSection, string[]>> = {
  thread: [
    "newTask", "temporaryChat", "newProjectlessTask", "openSideChat", "forkThread",
    "composer.submitInBackground", "composer.submit", "composer.queue", "composer.steer", "composer.addFiles",
    "composer.addPhotos", "composer.clear", "copyConversationMarkdown", "copyLastCodeBlock", "copyDeeplink",
    "renameThread", "toggleThreadPin", "markThreadUnread", "clearAllUnreads",
    "archiveThread", "deleteChat", "composer.openModelPicker", "composer.cycleReasoningEffort",
    "composer.increaseReasoningEffort", "composer.decreaseReasoningEffort", "composer.openRecentModels",
    "composer.toggleFastMode", "composer.togglePlanMode", "composer.openEnvironmentPicker", "composer.openProjectPicker",
  ],
  navigation: [
    "toggleSidebar", "openCommandMenu", "navigateBack", "navigateForward", "spotlightSearch", "newTab",
    "closeTab", "closeOtherTabs", "nextTab", "previousTab", "nextThread", "previousThread", "newWindow",
    "closeWindow", "toggleSidePanel", "focusMainChat", "focusSideChat", "toggleChatFocus",
    "openThreadInNewWindow", "reopenClosedTab", "showWorkspaceTabView", "stepWorkspaceLayout",
    "togglePinnedSummary", "nextThreadNeedingAttention", "togglePriorityFilter", "nextRecentThread",
    "previousRecentThread", "searchChatsPrevious",
  ],
  browser: [
    "focusBrowserAddressBar", "navigateBrowserBack", "navigateBrowserForward", "reloadBrowserPage",
    "hardReloadBrowserPage", "browser.bookmarkPage", "browser.toggleAnnotationMode",
  ],
  voice: [
    "composer.toggleDictation", "composer.startVoiceMode",
  ],
  coding: [
    "toggleTerminal", "openReviewTab", "toggleReviewTab", "searchFiles", "toggleFileTreePanel",
    "file.navigateBack", "file.navigateForward", "file.goToDefinition", "file.findReferences", "goToLine",
    "git.toggleBlame", "git.commit", "git.createBranch", "git.createDraftPullRequest", "git.createPullRequest",
    "git.openPullRequest", "git.mergePullRequest", "composer.toggleWorktreeMode",
    "copyWorkingDirectory",
  ],
  other: [
    "undoAppAction", "redoAppAction", "newProject", "openFolder", "openSkills", "forceReloadSkills",
  ],
};
const positions = new Map<string, Position>();
for (const { key } of SHORTCUT_SECTIONS) {
  priorities[key]?.forEach((id, rank) => positions.set(id, { section: key, rank }));
}

// 897228.632c8444fa.js, AGyq.u_ and AGyq.Qi. These follow unranked commands.
const fallbackRank = positions.size;
const numbered = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + (i + 1));
const settings = ["settings", "keyboardShortcuts", "showKeyboardShortcuts"];
const trailing: [ShortcutSection, string[]][] = [
  ["thread", ["approval.approve", "approval.decline"]],
  ["navigation", [...NUMBER_SHORTCUT_GROUPS.flatMap(group => [...group.commandIds]),
    "switchToMode1", "switchToMode3", "switchToMode2"]],
  ["coding", numbered("environmentAction", 9)],
  ["other", settings],
];
for (const [section, commands] of trailing) {
  commands.forEach((id, index) => positions.set(id, { section, rank: fallbackRank + index + 1 }));
}

// Only the settings catalog uses these names. The keymap and native menu
// both dispatch the existing local action IDs.
const commandAliases: Partial<Record<ShortcutActionId, string>> = {
  browserBack: "navigateBrowserBack", browserForward: "navigateBrowserForward",
  togglePlanMode: "composer.togglePlanMode", cycleReasoningEffort: "composer.cycleReasoningEffort",
  increaseReasoningEffort: "composer.increaseReasoningEffort", decreaseReasoningEffort: "composer.decreaseReasoningEffort",
  openModelPicker: "composer.openModelPicker", openRecentModels: "composer.openRecentModels",
  openProjectPicker: "composer.openProjectPicker", openEnvironmentPicker: "composer.openEnvironmentPicker",
};

function positionFor(definition: typeof SHORTCUT_DEFINITIONS[number], id: string): Position {
  const position = positions.get(id);
  if (position) return position;
  const group = "group" in definition ? definition.group : undefined;
  const rank = group === "configure" ? fallbackRank + settings.length + 1 : fallbackRank;
  if (id.startsWith("composer.")) return { section: "thread", rank };
  if (/^(artifacts|canvas|page|presentation)\./.test(id)) return { section: "editing", rank };
  switch (group) {
    case "panels": return { section: "navigation", rank };
    case "workspace": return { section: "coding", rank };
    case undefined: case "app": case "skills": case "configure": return { section: "other", rank };
    default: return { section: group, rank };
  }
}

export const SETTINGS_SHORTCUT_DEFINITIONS = SHORTCUT_DEFINITIONS.map(definition => {
  const commandId = "nativeId" in definition ? definition.nativeId : commandAliases[definition.id] ?? definition.id;
  return { ...definition, ...positionFor(definition, commandId), commandId, settingId: "keyboard-shortcut-" + commandId };
});

export const usesSourceShortcutCopy = (shortcut: { section: ShortcutSection; id: ShortcutActionId }) =>
  !!numberShortcutGroup(shortcut.id) || shortcut.section === "browser" || shortcut.id === "temporaryChat" || shortcut.id === "forkThread"
    || shortcut.id === "composerSubmitInBackground" || shortcut.id === "gitOpenPullRequest"
    || shortcut.id === "editorNavigateBack" || shortcut.id === "editorNavigateForward";

// 323384.GocZ.Zd shares the command title and description with settings search.
export function shortcutSettingsCopy(shortcut: typeof SETTINGS_SHORTCUT_DEFINITIONS[number], { formatMessage, t, locale }: ReturnType<typeof useI18n>) {
  if (usesSourceShortcutCopy(shortcut)) {
    const titlePrefix = shortcut.id === "browserReload" || shortcut.id === "browserHardReload" ? "codex.commandMenuTitle." : "codex.command.";
    return {
      label: formatMessage({ id: titlePrefix + shortcut.commandId }),
      description: formatMessage({ id: "codex.commandDescription." + (numberShortcutGroup(shortcut.id)?.description ?? shortcut.commandId) }),
    };
  }
  const label = shortcut.id === "composerSubmit"
    ? formatMessage({ id: "settings.keyboardShortcuts.send.customTitle", defaultMessage: locale === "zh-CN" ? "发送消息（自定义）" : "Send message (custom)" })
    : translateShortcutLabel(shortcut, t, locale);
  return { label, description: translateShortcutDescription(shortcut, t, locale) };
}
