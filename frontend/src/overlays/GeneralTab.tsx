import { useI18n, type TranslationKey } from "../i18n";
import { getLanguageChoices, isEnglishLocale, languageMatches, localesEqual } from "../i18n/locale";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { FollowUpBehavior, SendShortcut } from "../stores/types";
import { desktop, isDesktop, type DesktopHelpTraceState, type QuickChatHotkeyState, type RegionScreenshotHotkeysState, type UpdateStatus } from "../desktop/runtime";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";
import { SelectMenu } from "../components/SelectMenu";
import { FileOpenTargetIcon } from "../components/FileOpenTargetIcon";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useDesktopPreferenceTargets } from "../hooks/useDesktopPreferenceTargets";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { ShieldAlert, X } from "../lib/icons";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import { formatShortcutForDisplay, SHORTCUT_DEFINITIONS, shortcutFromEvent, shortcutsEqual, toElectronAccelerator, translateShortcutLabel } from "../lib/keyboard-shortcuts";
import { composerSubmitDisabled, composerSubmitUsesShiftEnter } from "../lib/shortcut-keymap";
import { normalizeServiceTier, selectedServiceTier, serviceTierOptions } from "../composer/service-tier-state";
import { ServiceTierIcon } from "../composer/ServiceTierIcon";
import { managedSources, readSettingsAgentConfig, updateSettingsAgentConfig, type AgentConfigSnapshot } from "../protocol/agent-config-settings";
import { currentSettingsHost } from "../protocol/settings-host";
import { invalidateConversationDraftSelection } from "../stores/conversation-drafts";
import { useSettingsServiceTiers } from "./useSettingsServiceTiers";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchDraftModelSelection, fetchWithTimeout } from "../protocol/api";
import reasoningEffortOptions from "../../../desktop/reasoning-effort-options.json";
import { reasoningEffortEnabled, reasoningEffortLabel } from "../lib/reasoning-effort-label";
import { useAvailableReasoningEfforts } from "./useAvailableReasoningEfforts";
import "./GeneralTab.css";
import { setPluginsFeatureEnabled, usePluginsFeature } from "../hooks/usePluginsFeature";
import { openFeedbackDiagnosticsModal } from "../lib/feedback-diagnostics-navigation";
import { AUTO_ARCHIVE_SETTING_ID, AVAILABLE_REASONING_SETTING_ID, GENERAL_PLUGINS_SETTING, PERSISTENT_MODE_SETTING, ROLLOUT_COMPRESSION_SETTING, SPEED_SETTING, translateSettingsOptionDescription, translateSettingsOptionTitle } from "./settings-search";

// These source permission descriptions name the current app literally. Keep
// their original catalogs and rich links; adapt only this consumer's app name.
const miniCodePermissionDescription = (value: ReactNode): ReactNode =>
  typeof value === "string" ? value.replaceAll("ChatGPT", "MiniCode")
    : Array.isArray(value) ? value.map(miniCodePermissionDescription) : value;

const SEND_SHORTCUT_CHOICES = [
  { id: "enter", messageId: "settings.general.enterBehavior.enter" },
  { id: "cmdIfMultiline", messageId: "settings.general.enterBehavior.cmdIfMultiline" },
  { id: "mod-enter", messageId: "settings.general.enterBehavior.cmdAlways" },
] as const satisfies readonly { id: SendShortcut; messageId: string }[];

const FOLLOW_UP_CHOICES = [
  { id: "queue", messageId: "settings.general.followUpQueueMode.queue" },
  { id: "steer", messageId: "settings.general.followUpQueueMode.interrupt" },
] as const satisfies readonly { id: FollowUpBehavior; messageId: string }[];

// Codex 26.1209 WBaX.aH → EShr.T (default, toolbar). Both buttons are tab stops.
const FollowUpButtons = ({ value, onSelect, disabled }: {
  value: FollowUpBehavior;
  onSelect: (value: FollowUpBehavior) => void;
  disabled: boolean;
}) => {
  const { formatMessage } = useI18n();
  const track = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const group = track.current;
    if (!group) return;
    const revealSelected = () => {
      const selected = group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      if (!selected) return;
      const left = selected.offsetLeft;
      const right = left + selected.offsetWidth;
      if (left < group.scrollLeft) group.scrollLeft = left;
      else if (right > group.scrollLeft + group.clientWidth) group.scrollLeft = right - group.clientWidth;
    };
    if (typeof ResizeObserver === "undefined") return revealSelected();
    const observer = new ResizeObserver(revealSelected);
    observer.observe(group);
    for (const button of group.querySelectorAll("button")) observer.observe(button);
    return () => observer.disconnect();
  }, [value]);
  return <div className="settings-follow-up-buttons" ref={track} role="group" onWheel={event => {
    const delta = event.deltaX || event.deltaY;
    if (delta) event.currentTarget.scrollLeft += delta;
  }}>
    {FOLLOW_UP_CHOICES.map(choice => {
      const label = formatMessage({ id: choice.messageId });
      return <button type="button" key={choice.id} aria-label={label} aria-pressed={choice.id === value}
        disabled={disabled} onClick={() => onSelect(choice.id)}>{label}</button>;
    })}
  </div>;
};

const TERMINAL_LOCATION_CHOICES = [
  { id: "bottom", label: "底部" },
  { id: "right", label: "右侧" },
] as const;

type AgentEnvChoice = "windows-native" | "wsl";

const SegmentedPreference = <T extends string,>({ label, value, choices, onSelect, disabled = false }: {
  label: string;
  value: T;
  choices: readonly { id: T; label: TranslationKey; title?: TranslationKey }[];
  onSelect: (value: T) => void;
  disabled?: boolean;
}) => {
  const { t } = useI18n();
  return <div className="settings-segmented settings-general-segmented" role="radiogroup" aria-label={label}
    onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const current = choices.findIndex(choice => choice.id === value);
      const index = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
        : (current + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + choices.length) % choices.length;
      const next = choices[index].id;
      onSelect(next);
      event.currentTarget.querySelector<HTMLButtonElement>(`[data-value="${next}"]`)!.focus();
    }}>
    {choices.map(choice => <button key={choice.id} type="button" role="radio" className="settings-segment"
      title={choice.title && t(choice.title)} data-value={choice.id} data-active={value === choice.id} disabled={disabled}
      aria-checked={value === choice.id} tabIndex={value === choice.id ? 0 : -1}
      onClick={() => onSelect(choice.id)}>{t(choice.label)}</button>)}
  </div>;
};

export const GeneralTab = ({
  active = true,
  onOpenLicenses,
}: {
  active?: boolean;
  onOpenLicenses?: () => void;
}) => {
  const { formatMessage } = useI18n();
  const localSendShortcut = useAppStore((s) => s.sendShortcut);
  const setSendShortcut = useAppStore((s) => s.setSendShortcut);
  const localFollowUpBehavior = useAppStore((s) => s.followUpBehavior);
  const setFollowUpBehavior = useAppStore((s) => s.setFollowUpBehavior);
  const { preferences, update, pendingKeys } = useDesktopPreferences();
  const shortcutKeymap = useAppStore(state => state.shortcutKeymap);
  const submitBindings = useAppStore(state => state.shortcutBindings.composerSubmit);
  const updateShortcutBinding = useAppStore(state => state.updateShortcutBinding);
  const sendDisabled = composerSubmitDisabled(shortcutKeymap);
  const [savingSendShortcut, setSavingSendShortcut] = useState(false);
  const savingSendShortcutRef = useRef(false);
  const desktopPreferences = isDesktop();
  const sendShortcut = preferences?.sendShortcut ?? localSendShortcut;
  const followUpBehavior = preferences?.followUpBehavior ?? localFollowUpBehavior;
  const composerPreferencesDisabled = !active || desktopPreferences && !preferences;
  const modifierSymbol = navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl";
  const invertFollowUpShortcutLabel = formatShortcutForDisplay(sendShortcut === "enter" ? "Mod+Enter" : "Mod+Shift+Enter");
  const sendDescription = sendDisabled
    ? miniCodePermissionDescription(formatMessage({ id: "settings.keyboardShortcuts.send.disabledDescription" }, { dot: "dot" }))
    : composerSubmitUsesShiftEnter(submitBindings)
      ? formatMessage({ id: "settings.keyboardShortcuts.send.shiftEnter" })
      : sendShortcut === "cmdIfMultiline"
        ? formatMessage({ id: "settings.keyboardShortcuts.multilineSubmit" }, { shortcut: formatShortcutForDisplay("Mod+Enter") })
        : formatMessage({ id: "settings.general.enterBehavior.description.v2" });
  const selectSendShortcut = async (value: string) => {
    if (composerPreferencesDisabled || savingSendShortcutRef.current || pendingKeys?.has("sendShortcut")) return;
    savingSendShortcutRef.current = true;
    setSavingSendShortcut(true);
    try {
      if (value !== sendShortcut) {
        if (desktopPreferences) await update({ sendShortcut: value as SendShortcut }, { silent: true, rethrow: true });
        else setSendShortcut(value as SendShortcut);
      }
      if (sendDisabled) {
        const result = updateShortcutBinding("composerSubmit", { type: "reset" });
        if (!result.ok) throw new Error(result.error);
      }
    } catch {
      pushToast(formatMessage({ id: "settings.general.enterBehavior.saveError" }), "error");
    } finally {
      savingSendShortcutRef.current = false;
      setSavingSendShortcut(false);
    }
  };
  return (
    <div className="settings-general-groups">
      {isDesktop() && <DesktopGeneralPreferences active={active} onOpenLicenses={onOpenLicenses} />}
      <SettingsGroup title={formatMessage({ id: "settings.general.composer.groupTitle" })}>
        <PlainTextComposerPreference />
        {isDesktop() && <ComposerContextUsagePreference />}
        <SettingsRow title={formatMessage({ id: "settings.keyboardShortcuts.send.enterBehavior" })} description={sendDescription}>
          {/* Codex 26.1209 law0: MrQ5.Item commands inside w-55, plus two 6px menu gutters. */}
          <SelectMenu ariaLabel={formatMessage({ id: "settings.keyboardShortcuts.send.enterBehavior" })} className="settings-select settings-select-regular"
            itemRole="menuitem" align="end" menuWidth={232} sideOffset={5} popoverClassName="settings-send-shortcut-menu"
            value={sendDisabled ? "off" : sendShortcut}
            selectedLabel={sendDisabled ? formatMessage({ id: "settings.keyboardShortcuts.send.disabled" }) : undefined}
            disabled={composerPreferencesDisabled || savingSendShortcut || pendingKeys?.has("sendShortcut")} onValueChange={value => void selectSendShortcut(value)}>
            {SEND_SHORTCUT_CHOICES.map(choice => <option key={choice.id} value={choice.id}>{formatMessage({ id: choice.messageId }, { modifierSymbol })}</option>)}
          </SelectMenu>
        </SettingsRow>
        <SettingsRow title={formatMessage({ id: "settings.general.followUpQueueMode.label" })} description={formatMessage({ id: "settings.general.followUpQueueMode.description" }, { appName: "MiniCode", invertFollowUpShortcutLabel })}>
          <FollowUpButtons value={followUpBehavior} disabled={composerPreferencesDisabled} onSelect={async value => {
            if (!desktopPreferences) return setFollowUpBehavior(value);
            const saved = await update({ followUpBehavior: value }, { optimistic: true, silent: true });
            if (saved === false) pushToast(formatMessage({ id: "settings.general.followUpQueueMode.saveError" }), "error");
          }} />
        </SettingsRow>
      </SettingsGroup>

      <GeneralExperiencePreferences active={active} />

      {isDesktop() && <PopoutWindowPreferences active={active} />}
      {isDesktop() && <QuickChatHotkeyPreferences active={active} />}
      {isDesktop() && <RegionScreenshotHotkeyPreferences active={active} />}
      {isDesktop() && <DesktopHelpDiagnosticsPreferences active={active} />}
      {isDesktop() && <ToysPreferences />}
    </div>
  );
};

const SettingsGroup = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="settings-group">
    <h3 className="settings-group-title">{title}</h3>
    <div className="settings-card">{children}</div>
  </section>
);

const ComposerContextUsagePreference = () => {
  const { formatMessage } = useI18n();
  const { preferences, update } = useDesktopPreferences();
  if (!preferences) return null;
  return <SettingsRow title={formatMessage({ id: "settings.general.contextUsageIndicator.label" })} description={formatMessage({ id: "settings.composer.contextUsage.help" })}>
    <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.general.contextUsageIndicator.ariaLabel" })}
      aria-checked={preferences.showContextWindowUsage} data-active={preferences.showContextWindowUsage}
      onClick={() => void update({ showContextWindowUsage: !preferences.showContextWindowUsage }, { optimistic: true })}><span /></button>
  </SettingsRow>;
};

const PlainTextComposerPreference = () => {
  const { formatMessage } = useI18n();
  const { preferences, update } = useDesktopPreferences();
  const localPlain = useAppStore(state => state.composerPlainTextMode);
  const plain = preferences?.composerPlainTextMode ?? localPlain;
  const setPlain = useAppStore(state => state.setComposerPlainTextMode);
  // Keep the source message catalog verbatim (zh[39581]) and adapt only the product name at the consumer boundary.
  const plainTextDescription = formatMessage({ id: "settings.general.composer.plainTextMode.messageFormattingDescription" }).replaceAll("Codex", "MiniCode");
  return <SettingsRow title={formatMessage({ id: "settings.general.composer.plainTextMode.label" })} description={plainTextDescription}>
    <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.general.composer.plainTextMode.label" })}
      aria-checked={plain} data-active={plain} onClick={async () => {
        try {
          if (isDesktop()) await update({ composerPlainTextMode: !plain }, { optimistic: true, silent: true, rethrow: true });
          else await setPlain(!plain);
        } catch {
          pushToast(formatMessage({ id: "settings.general.composer.plainTextMode.saveError" }), "error");
        }
      }}><span /></button>
  </SettingsRow>;
};

const SettingsRow = ({ title, description, children, searchAnchor }: { title: string; description: ReactNode; children: ReactNode; searchAnchor?: string }) => (
  <div id={searchAnchor} data-settings-search-entry={searchAnchor} tabIndex={searchAnchor ? -1 : undefined} className="settings-row">
    <div className="settings-row-copy">
      <div className="settings-row-title">{title}</div>
      {description && <div className="settings-row-description">{description}</div>}
    </div>
    <div className="settings-row-control">{children}</div>
  </div>
);

let taskPathCanvas: CanvasRenderingContext2D;

const TaskDirectoryPath = ({ text }: { text: string }) => {
  const ref = useRef<HTMLSpanElement>(null);
  const [displayed, setDisplayed] = useState(text);
  useLayoutEffect(() => {
    const element = ref.current!;
    const measure = () => {
      const width = Math.floor(element.clientWidth);
      if (width <= 0) return;
      const style = window.getComputedStyle(element);
      taskPathCanvas ??= document.createElement("canvas").getContext("2d")!;
      taskPathCanvas.font = [style.fontStyle || "normal", style.fontVariant || "normal", style.fontWeight || "400", style.fontSize, style.fontFamily].join(" ");
      if (!text || taskPathCanvas.measureText(text).width <= width) { setDisplayed(text); return; }
      const characters = Array.from(text);
      let start = 0, end = characters.length - 1, result = "…";
      while (start <= end) {
        const count = Math.floor((start + end) / 2);
        const suffix = Math.floor(count / 2);
        const candidate = `${characters.slice(0, count - suffix).join("")}…${characters.slice(characters.length - suffix).join("")}`;
        if (taskPathCanvas.measureText(candidate).width <= width) { result = candidate; start = count + 1; }
        else end = count - 1;
      }
      setDisplayed(result);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);
  return <span ref={ref} className="settings-general-task-path" title={displayed !== text ? text : undefined}>{displayed}</span>;
};

const resetHiddenGlobalEffort = async (level: string) => {
  const global = await fetchDraftModelSelection("");
  if (global.configured_reasoning_effort !== level) return;
  const defaults = global.default_model_selection;
  const model = global.available_model_options?.find(option => option.model === defaults?.model);
  if (!defaults || !model || !model.reasoning_effort_levels?.includes(model.default_reasoning_effort)) return;
  if (defaults.provider !== "openai" && defaults.provider !== "custom") throw new Error("The configured provider cannot save a global reasoning effort through settings.");
  const response = await fetchWithTimeout(new URL("/api/llm/settings", apiBase()), {
    method: "PUT", headers: authHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ confirm_sensitive_change: true, [defaults.provider]: { reasoning_effort: model.default_reasoning_effort } }),
  });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
};

const ReasoningEffortVisibility = ({ active }: { active: boolean }) => {
  const language = useI18n();
  const { t, formatMessage } = language;
  const levels = useAvailableReasoningEfforts();
  const { preferences, update } = useDesktopPreferences();
  const [saving, setSaving] = useState(false);
  if (!preferences || levels.length === 0) return null;
  // Codex 49173 eu0d.v and t4 keep Persistent out of the dropdown and its
  // count. n4Hy.p includes it locally without writing to managed preferences.
  const available = levels.filter(level => level !== "persistent");
  const persistentTitle = translateSettingsOptionTitle(PERSISTENT_MODE_SETTING, language);
  const enabled = preferences.enabledReasoningEfforts;
  const displayedSelected = available.filter(level => reasoningEffortEnabled(enabled, level));
  const save = async (next: string[], reset = false) => {
    setSaving(true);
    try {
      // 49173 n4Hy._ changes the chosen level, preserving preferences for
      // models outside this catalog. The menu only returns its visible rows.
      const normalizedNext = reset ? next : [
        ...enabled.filter(level => !reasoningEffortEnabled(available, level) || reasoningEffortEnabled(next, level)),
        ...next.filter(level => !reasoningEffortEnabled(enabled, level)),
      ];
      if (!reset) for (const level of ["max", "ultra"]) {
        if (enabled.includes(level) && !normalizedNext.includes(level)) await resetHiddenGlobalEffort(level);
      }
      const saved = await update({ enabledReasoningEfforts: normalizedNext }, { silent: true });
      if (saved === false) {
        pushToast(formatMessage({ id: "settings.agent.modelFeatures.reasoningEfforts.saveError" }), "error");
      }
    } catch (reason) { pushToast(reason instanceof Error ? reason.message : String(reason), "error"); }
    finally { setSaving(false); }
  };
  const label = formatMessage({ id: "settings.agent.modelFeatures.reasoningEfforts.label" });
  const description = formatMessage({ id: "settings.agent.modelFeatures.reasoningEfforts.description" });
  return <>
    {available.length > 0 && <SettingsRow title={label} description={description} searchAnchor={AVAILABLE_REASONING_SETTING_ID}>
      <SelectMenu multiple ariaLabel={label} className="settings-select settings-select-regular" align="end" menuWidth={240}
        popoverClassName="settings-reasoning-menu" popoverMargin={1} sideOffset={4} menuMaxHeight="viewport"
        disabled={!active || saving} value={displayedSelected}
        selectedLabel={formatMessage({ id: "settings.agent.modelFeatures.reasoningEfforts.selectedCount" }, { count: displayedSelected.length })}
        onValueChange={next => void save(next)} optionActions={{ default: () => void save([...reasoningEffortOptions.default], true) }}>
        <option value="default" disabled={saving}>{formatMessage({ id: "workPreferences.current" })}</option>
        {available.map(level => <option key={level} value={level} disabled={saving}>{reasoningEffortLabel(level, t)}</option>)}
      </SelectMenu>
    </SettingsRow>}
    {levels.includes("persistent") && <SettingsRow title={persistentTitle} searchAnchor={PERSISTENT_MODE_SETTING.settingId}
      description={translateSettingsOptionDescription(PERSISTENT_MODE_SETTING, language)}>
      <button type="button" className="settings-toggle" role="switch" aria-label={persistentTitle}
        aria-checked="true" data-active="true" disabled><span /></button>
    </SettingsRow>}
  </>;
};

const DesktopGeneralPreferences = ({ active, onOpenLicenses }: { active: boolean; onOpenLicenses?: () => void }) => {
  const language = useI18n();
  const { t, locale, formatMessage, formatRichMessage } = language;
  const { preferences, error, loading, update, pendingKeys, retry } = useDesktopPreferences();
  const compressionTitle = translateSettingsOptionTitle(ROLLOUT_COMPRESSION_SETTING, language);
  const [compressionFailed, setCompressionFailed] = useState(false);
  const confirmClosePending = Boolean(pendingKeys?.has("confirmBeforeClose"));
  const [confirmCloseFailed, setConfirmCloseFailed] = useState(false);
  const languagePicker = useMemo(() => {
    const choices = getLanguageChoices(locale).map(choice => ({ ...choice, id: choice.locale }));
    return { choices, search: {
      placeholder: formatMessage({ id: "settings.ide.language.search" }), actionValue: "auto",
      matches: (value: string, query: string) => {
        const choice = choices.find(choice => choice.id === value);
        return Boolean(choice && languageMatches(choice, query));
      },
    } };
  }, [locale, formatMessage]);
  const { targets, error: targetsError } = useDesktopPreferenceTargets(active, preferences?.terminalShell);
  const [fullAccessConfirmation, setFullAccessConfirmation] = useState(false);
  useEffect(() => { if (!active) setFullAccessConfirmation(false); }, [active]);
  const [changingTaskDirectory, setChangingTaskDirectory] = useState(false);
  if (error) return <div className="settings-page-note">
    <p className="settings-inline-error" role="alert">{error}</p>
    <button type="button" className="settings-action-button" disabled={!active || loading} onClick={() => void retry()}>{t("重试")}</button>
  </div>;
  if (!preferences) return <p className="settings-page-note" role="status">{t("正在读取桌面设置…")}</p>;
  return <>
    <SettingsGroup title={formatMessage({ id: "settings.agent.permissionsMode.groupTitle" })}>
      <SettingsRow title={formatMessage({ id: "settings.agent.permissionsMode.default.title" })} description={miniCodePermissionDescription(formatMessage({ id: "settings.agent.permissionsMode.default.description" })) }>
        <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.agent.permissionsMode.default.toggle" })} aria-checked="true" data-active="true" disabled><span /></button>
      </SettingsRow>
      <SettingsRow title={formatMessage({ id: "settings.agent.permissionsMode.fullAccess.title" })} description={miniCodePermissionDescription(formatRichMessage({ id: "settings.agent.permissionsMode.fullAccess.description" }, {
        a: chunks => <a href={PERMISSIONS_LEARN_MORE_URL} className="settings-full-access-learn-more" onClick={event => {
          event.preventDefault(); void import("../lib/open-preferred-target").then(({ openPreferredWebLink }) => openPreferredWebLink(PERMISSIONS_LEARN_MORE_URL));
        }}>{chunks}</a>,
      }))}>
        <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.agent.permissionsMode.fullAccess.toggle" })} aria-checked={preferences.showFullAccess} data-active={preferences.showFullAccess}
          onClick={() => preferences.showFullAccess ? void update({ showFullAccess: false }) : setFullAccessConfirmation(true)}><span /></button>
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup title={t("常规")}>
      <SettingsRow
        title={formatMessage({ id: "settings.general.startScreen", defaultMessage: "Start screen" })}
        description={formatMessage({ id: "settings.general.startScreen.description", defaultMessage: "Choose what opens when you start the app" })}
        searchAnchor="general-start-screen"
      >
        <SelectMenu
          ariaLabel={formatMessage({ id: "settings.general.startScreen", defaultMessage: "Start screen" })}
          className="settings-select settings-select-regular"
          align="end"
          disabled={!active}
          value={preferences.startScreen === "chat" ? "chat" : "last"}
          onValueChange={(value) => void update({ startScreen: value === "chat" ? "chat" : "last" })}
        >
          <option value="last">{formatMessage({ id: "settings.general.startScreen.lastItem", defaultMessage: "Last item" })}</option>
          <option value="chat">{formatMessage({ id: "settings.general.startScreen.chat", defaultMessage: "New chat" })}</option>
        </SelectMenu>
      </SettingsRow>
      <SettingsRow title={formatMessage({ id: "settings.general.projectlessChatFolder.label" })} description={formatMessage({ id: "settings.general.projectlessChatFolder.description" })}>
        <TaskDirectoryPath text={preferences.defaultTaskDirectory} />
        <div className="settings-general-task-actions">
          <button type="button" className="settings-action-button" disabled={changingTaskDirectory} aria-busy={changingTaskDirectory} onClick={() => {
            setChangingTaskDirectory(true);
            void desktop()!.preferences.chooseTaskDirectory()
              .catch((error) => pushToast(error instanceof Error ? error.message : String(error), "error"))
              .finally(() => setChangingTaskDirectory(false));
          }}>{t("更改")}</button>
          {preferences.taskDirectoryOverride != null && <button type="button" className="settings-action-button settings-general-task-reset" onClick={() => void update({ defaultTaskDirectory: null })}>{t("重置")}</button>}
        </div>
      </SettingsRow>
      <SettingsRow title={formatMessage({ id: "settings.ide.defaultOpenTarget.label" })} description={formatMessage({ id: "settings.ide.defaultOpenTarget.description" })}>
        <SelectMenu ariaLabel={formatMessage({ id: "settings.ide.defaultOpenTarget.label" })} className="settings-select settings-select-regular" align="end" menuMaxHeight={320}
          disabled={!active || !targets} selectedLabel={!targets ? t("正在读取桌面设置…") : undefined}
          renderOptionIcon={targets ? (value) => <FileOpenTargetIcon target={targets.fileOpenTargets.find(target => target.id === value)!} /> : undefined}
          value={preferences.fileOpenTarget} onValueChange={(value) => void update({ fileOpenTarget: value as typeof preferences.fileOpenTarget })}>
          {targets?.fileOpenTargets.map((target) => <option key={target.id} value={target.id}>{target.label}</option>)}
        </SelectMenu>
        {targetsError && <p className="settings-inline-error" role="alert">{targetsError}</p>}
      </SettingsRow>
      {desktop()!.platformInfo.platform === "win32" && <SettingsRow title={formatMessage({ id: "settings.openIn.integratedTerminalShell.label" })} description={formatMessage({ id: "settings.openIn.integratedTerminalShell.description" })}>
        <SelectMenu ariaLabel={formatMessage({ id: "settings.openIn.integratedTerminalShell.label" })} className="settings-select settings-select-regular" align="end" disabled={!active || !targets} selectedLabel={!targets ? t("正在读取桌面设置…") : undefined}
          value={preferences.terminalShell} onValueChange={(value) => void update({ terminalShell: value as typeof preferences.terminalShell })}>
          {targets?.terminalShellTargets.map((target) => <option key={target.id} value={target.id}>{target.label}</option>)}
        </SelectMenu>
      </SettingsRow>}
      <SettingsRow
        title={formatMessage({ id: "settings.ide.language.label" })}
        description={formatMessage({ id: "settings.ide.language.description" })}
      >
        <SelectMenu ariaLabel={formatMessage({ id: "settings.ide.language.label" })} className="settings-select settings-select-regular" align="end" menuWidth={240} search={languagePicker.search}
          disabled={!active} selectedLabel={languagePicker.choices.find(choice => localesEqual(choice.id, preferences.localeOverride))?.label ?? formatMessage({ id: "settings.ide.language.autoOption" })}
          value={languagePicker.choices.find(choice => localesEqual(choice.id, preferences.localeOverride))?.id ?? preferences.localeOverride ?? "auto"}
          onValueChange={(value) => void update({ localeOverride: value === "auto" ? null : isEnglishLocale(value) ? "en-US" : value }, { silent: true, optimistic: true })}>
          <option value="auto">{formatMessage({ id: "settings.ide.language.autoOption" })}</option>
          {languagePicker.choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
        </SelectMenu>
      </SettingsRow>
      {desktop()!.platformInfo.platform === "darwin" && <SettingsRow title={formatMessage({ id: "settings.general.macMenuBar.label" })} description={formatMessage({ id: "settings.general.macMenuBar.description" }, { appName: "MiniCode" })}>
        <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.general.macMenuBar.ariaLabel" }, { appName: "MiniCode" })}
          aria-checked={preferences.macMenuBarEnabled} data-active={preferences.macMenuBarEnabled}
          onClick={() => void update({ macMenuBarEnabled: !preferences.macMenuBarEnabled }, { silent: true }).then(saved => {
            if (saved === false) pushToast(formatMessage({ id: "settings.general.macMenuBar.saveError" }), "error");
          })}><span /></button>
      </SettingsRow>}
      <SettingsRow title={formatMessage({ id: "settings.general.confirmBeforeClose.label" })} description={confirmCloseFailed
        ? <span className="settings-inline-error" role="alert">{formatMessage({ id: "settings.general.confirmBeforeClose.error" })}</span>
        : formatMessage({
            id: preferences.confirmBeforeClose === "keyboardOnly"
              ? "settings.general.confirmBeforeClose.shortcutDescription"
              : desktop()!.platformInfo.platform === "win32"
                ? "settings.general.confirmBeforeClose.description"
                : "settings.general.confirmBeforeClose.nonWindowsDescription",
          })}>
        <SelectMenu ariaLabel={formatMessage({ id: "settings.general.confirmBeforeClose.label" })} className="settings-select settings-select-regular" align="end" disabled={!active || confirmClosePending} value={preferences.confirmBeforeClose} onValueChange={async (value) => {
          if (confirmClosePending) return;
          setConfirmCloseFailed(false);
          const saved = await update({ confirmBeforeClose: value as typeof preferences.confirmBeforeClose }, { silent: true });
          if (saved === false) setConfirmCloseFailed(true);
        }}>
          <option value="never">{formatMessage({ id: "settings.general.confirmBeforeClose.never" })}</option><option value="keyboardOnly">{formatMessage({ id: "settings.general.confirmBeforeClose.keyboardOnly" })}</option><option value="always">{formatMessage({ id: "settings.general.confirmBeforeClose.always" })}</option>
        </SelectMenu>
      </SettingsRow>
      <SettingsRow title={formatMessage({ id: "settings.general.defaultWorkspaceFullView.label" })} description={formatMessage({ id: "settings.general.defaultWorkspaceFullView.description" })}>
        <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.general.defaultWorkspaceFullView.label" })}
          aria-checked={preferences.defaultWorkspaceFullView} data-active={preferences.defaultWorkspaceFullView}
          onClick={() => void update({ defaultWorkspaceFullView: !preferences.defaultWorkspaceFullView })}><span /></button>
      </SettingsRow>
      {desktop()!.platformInfo.platform === "win32" && <ManualUpdateCheckRow active={active} />}
      {desktop()!.platformInfo.platform === "win32" && <StartupAppsPreference active={active} />}
      <SettingsRow title={t("底部面板")} description={t("在应用顶部显示底部面板入口。") }>
        <button type="button" className="settings-toggle" role="switch" aria-label={t("底部面板")}
          aria-checked={preferences.showBottomPanel} data-active={preferences.showBottomPanel}
          onClick={() => void update({ showBottomPanel: !preferences.showBottomPanel })}><span /></button>
      </SettingsRow>
      <SettingsRow
        title={t("默认终端位置")}
        description={
          preferences.showBottomPanel === false
            ? (locale === "en-US"
              ? "Choose where terminal shortcuts and actions open tabs. While the bottom panel is hidden, terminals automatically open in the right sidebar."
              : "选择终端快捷键和环境动作打开终端标签页的位置。底部面板关闭时，终端将自动在右侧栏打开。")
            : t("选择终端快捷键和环境动作打开终端标签页的位置。")
        }
      >
        <SegmentedPreference label={t("默认终端位置")} value={preferences.defaultTerminalLocation} choices={TERMINAL_LOCATION_CHOICES}
          onSelect={location => void update({ defaultTerminalLocation: location })} disabled={!active} />
      </SettingsRow>
      {desktop()!.platformInfo.platform !== "win32" && <SettingsRow title={formatMessage({ id: "settings.general.power.preventSleepWhileRunning.label" })} description={formatMessage({ id: "settings.general.power.preventSleepWhileRunning.description" }, { appName: "MiniCode" })}>
        <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.general.power.preventSleepWhileRunning.label" })}
          aria-checked={preferences.preventSleepWhileRunning} data-active={preferences.preventSleepWhileRunning}
          onClick={() => void update({ preventSleepWhileRunning: !preferences.preventSleepWhileRunning })}><span /></button>
      </SettingsRow>}
      <SettingsRow title={formatMessage({ id: "settings.general.autoArchive.label" })} description={formatMessage({ id: "settings.general.autoArchive.description" })}
        searchAnchor={AUTO_ARCHIVE_SETTING_ID}>
        <SelectMenu ariaLabel={formatMessage({ id: "settings.general.autoArchive.label" })} className="settings-select settings-select-regular" align="end" disabled={!active}
          itemRole="menuitemradio" triggerChevron="regular" popoverClassName="settings-general-radio-menu"
          popoverMargin={1} sideOffset={4} menuMaxHeight="viewport"
          value={String(preferences.autoArchiveAfterDays)} onValueChange={async value => {
            // 49173 tP uses the shared optimistic settings writer U8qn.P.
            const saved = await update({ autoArchiveAfterDays: Number(value) as typeof preferences.autoArchiveAfterDays },
              { optimistic: true, silent: true });
            if (saved === false) pushToast(formatMessage({ id: "settings.general.autoArchive.saveError" }), "error");
          }}>
          {[0, 1, 7, 14, 30, 90].map(days => <option key={days} value={days}>{days === 0 ? formatMessage({ id: "settings.general.autoArchive.never" }) : formatMessage({ id: "settings.general.autoArchive.days" }, { days })}</option>)}
        </SelectMenu>
      </SettingsRow>
      {typeof preferences.localHistoryCompression === "boolean" && <SettingsRow title={compressionTitle}
        searchAnchor={ROLLOUT_COMPRESSION_SETTING.settingId} description={compressionFailed
          ? <span role="alert">{formatMessage({ id: "settings.general.rolloutCompression.saveError" })}</span>
          : translateSettingsOptionDescription(ROLLOUT_COMPRESSION_SETTING, language)}>
        <button type="button" className="settings-toggle" role="switch" aria-label={compressionTitle}
          aria-checked={preferences.localHistoryCompression} data-active={preferences.localHistoryCompression}
          disabled={!active || Boolean(preferences.localHistoryCompressionLocked) || Boolean(pendingKeys?.has("localHistoryCompression"))}
          onClick={async () => {
            setCompressionFailed(false);
            const saved = await update({ localHistoryCompression: !preferences.localHistoryCompression }, { optimistic: true, silent: true });
            if (saved === false) setCompressionFailed(true);
          }}><span /></button>
      </SettingsRow>}
      <SpeedPreference active={active} />
      <ReasoningEffortVisibility active={active} />
      <SettingsRow title={formatMessage({ id: "settings.openSourceLicenses.rowLabel" })} description={formatMessage({ id: "settings.openSourceLicenses.rowDescription" }) }>
        <button type="button" className="settings-action-button" onClick={onOpenLicenses}>{formatMessage({ id: "settings.openSourceLicenses.view" })}</button>
      </SettingsRow>
      {active && <PluginsFeaturePreference />}
      <SettingsRow
        title={formatMessage({ id: "settings.general.autoInstallUpdates.label" })}
        description={formatMessage({ id: "settings.general.autoInstallUpdates.description" })}
        searchAnchor="agent-automatic-idle-updates"
      >
        <button
          type="button"
          className="settings-toggle"
          role="switch"
          aria-label={formatMessage({ id: "settings.general.autoInstallUpdates.label" })}
          aria-checked={Boolean(preferences.autoInstallUpdatesWhenIdle)}
          data-active={Boolean(preferences.autoInstallUpdatesWhenIdle)}
          data-auto-install-updates-idle="true"
          disabled={!active || Boolean(pendingKeys?.has("autoInstallUpdatesWhenIdle"))}
          onClick={() => void update({ autoInstallUpdatesWhenIdle: !Boolean(preferences.autoInstallUpdatesWhenIdle) })}
        >
          <span />
        </button>
      </SettingsRow>
    </SettingsGroup>

    {active && fullAccessConfirmation && <FullAccessAvailabilityDialog onClose={() => setFullAccessConfirmation(false)} onConfirm={() => {
      void update({ showFullAccess: true });
      setFullAccessConfirmation(false);
    }} />}
  </>;
};

// 49173 webview 608374:nMPY, ClassicWindowsSettingsRows.
const ManualUpdateCheckRow = ({ active }: { active: boolean }) => {
  const { locale, formatMessage, t } = useI18n();
  const isEn = locale === "en-US";
  const updatesApi = desktop()?.updates;
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [pending, setPending] = useState<"check" | "download" | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!active || !updatesApi?.check) return;
    let alive = true;
    let received = false;
    const unsub = updatesApi.onStatus?.(next => {
      if (!alive) return;
      received = true;
      setStatus(next);
      setFailed(false);
    });
    // IPC can deliver a progress event before the initial status read returns.
    void updatesApi.getStatus().then(next => {
      if (alive && !received) setStatus(next);
    }).catch(() => { if (alive && !received) setFailed(true); });
    return () => { alive = false; unsub?.(); };
  }, [active, updatesApi]);

  if (!updatesApi?.check) return null;

  const perform = async (action: "check" | "download") => {
    if (pending || !active) return;
    setPending(action);
    setFailed(false);
    try {
      await updatesApi[action]();
      const next = await updatesApi.getStatus();
      setStatus(current => (current?.sequence ?? 0) > (next.sequence ?? 0) ? current : next);
    } catch {
      setFailed(true);
    } finally {
      setPending(null);
    }
  };

  const state = status?.status;
  const unavailable = state === "unavailable" || state === "disabled";
  const busy = !active || !!pending || state === "checking" || state === "downloading" || state === "installing";
  const error = !pending && (failed || state === "error");
  const version = status?.version || "";
  const progress = typeof status?.percent === "number" ? ` ${Math.round(status.percent)}%` : "";
  const statusText = () => {
    if (error) return isEn ? "Could not complete this action" : "无法完成此操作";
    if (state === "downloading" || pending === "download") return isEn ? `Downloading update…${progress}` : `正在下载更新…${progress}`;
    if (state === "checking" || pending === "check") return isEn ? "Checking for updates…" : "正在检查更新…";
    if (state === "cancelled") return isEn ? "Download cancelled." : "已取消下载。";
    if (state === "available") return isEn ? `Update ${version} available.` : `发现新版本 ${version}。`;
    if (state === "ready") return isEn ? `Update ${version} downloaded and ready to install.` : `版本 ${version} 已下载，等待安装。`;
    if (state === "installing") return isEn ? "Installing update…" : "正在安装更新…";
    if (state === "current") return isEn ? "You're up to date." : "当前已是最新版本。";
    if (unavailable) return isEn ? "Automatic updates are unavailable right now." : "自动更新暂时不可用。";
    return isEn ? "Check for a newer version of the desktop app" : "检查桌面应用是否有新版本";
  };

  return (
    <SettingsRow
      searchAnchor="classic-windows-updates"
      title={isEn ? "Updates" : "更新"}
      description={<span role="status" data-testid="general-update-status">{statusText()}</span>}
    >
      <div style={{ display: "inline-flex", gap: 6 }}>
        {(state === "available" || state === "cancelled") && (
          <button type="button" className="settings-action-button" data-primary="true" disabled={busy}
            onClick={() => void perform("download")}>
            {isEn ? "Download update" : "下载更新"}
          </button>
        )}
        <button
          type="button"
          className="settings-action-button"
          data-testid="general-check-updates-btn"
          aria-busy={pending === "check" || state === "checking"}
          disabled={busy || unavailable}
          onClick={() => void perform("check")}
        >
          {error ? t("重试") : formatMessage({ id: "settings.classicWindows.checkForUpdates" })}
        </button>
      </div>
    </SettingsRow>
  );
};

// 950469.sy places speed directly before the reasoning effort picker.
const SpeedPreference = ({ active }: { active: boolean }) => {
  const tiers = useSettingsServiceTiers();
  return tiers.length > 0 ? <DefaultSpeed active={active} tiers={tiers} /> : null;
};

// 950469.si/so → Mwih.k → WbLf.D. Settings writes the active user profile,
// independent of the conversation's turn or an explicitly edited draft.
const DefaultSpeed = ({ active, tiers }: { active: boolean; tiers: ReturnType<typeof useSettingsServiceTiers> }) => {
  const language = useI18n();
  const { locale, formatMessage } = language;
  const host = currentSettingsHost().id;
  const [snapshot, setSnapshot] = useState<AgentConfigSnapshot>();
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    if (!active) return;
    const request = ++generation.current;
    setSnapshot(undefined);
    setLoadFailed(false);
    setSaving(false);
    void readSettingsAgentConfig(host, null).then(result => {
      if (generation.current === request) setSnapshot(result);
    }, reason => {
      if (generation.current !== request) return;
      setLoadFailed(true);
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    });
    return () => { generation.current++; };
  }, [active, host, retry]);
  const user = snapshot?.scopes.find(scope => scope.id === "user");
  const origin = snapshot?.origins.service_tier;
  const locked = !user?.path || user.readonly || Boolean(user.disabled_reason) || (origin && managedSources.has(origin.source.type));
  const current = selectedServiceTier(tiers, normalizeServiceTier(snapshot?.effective.service_tier))?.id ?? "";
  const choices = serviceTierOptions(tiers, locale);
  const descriptions = Object.fromEntries(choices.map(option => [option.value ?? "", option.iconKind === "fast"
    ? formatMessage({ id: "settings.agent.speed.fast.description" }) : option.description]));
  const save = async (value: string) => {
    if (!active || saving || !user || locked || (value && !tiers.some(tier => tier.id === value))) return;
    const request = generation.current;
    setSaving(true);
    try {
      // 509236.defaultTurnConfig.writeServiceTier upserts "default" for Standard.
      const next = await updateSettingsAgentConfig(host, { workspace_root: null, scope_id: user.id,
        expected_version: user.version, service_tier: value || "default" });
      if (host === currentSettingsHost().id && useAppStore.getState().activeConversationDraftId) {
        void invalidateConversationDraftSelection();
      }
      if (generation.current === request) setSnapshot(next);
    } catch (reason) {
      if (generation.current !== request) return;
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
      setRetry(n => n + 1);
    } finally {
      if (generation.current === request) setSaving(false);
    }
  };
  const label = formatMessage({ id: SPEED_SETTING.titleId });
  return <SettingsRow title={label} description={translateSettingsOptionDescription(SPEED_SETTING, language)} searchAnchor={SPEED_SETTING.settingId}>
    {loadFailed ? <button type="button" className="settings-action-button" onClick={() => setRetry(n => n + 1)}>{language.t("重试")}</button> :
      <SelectMenu ariaLabel={label} className="settings-select settings-select-regular" align="end" itemRole="menuitem"
        menuWidth={240} sideOffset={5} popoverClassName="settings-speed-menu" triggerChevron="regular"
        value={current} onValueChange={value => void save(value)} disabled={!active || saving || locked}
        optionDescriptions={descriptions} renderOptionIcon={value => {
          const kind = choices.find(option => option.value === value)?.iconKind;
          return kind ? <ServiceTierIcon kind={kind} /> : null;
        }}>
        {choices.map(option => <option key={option.value ?? ""} value={option.value ?? ""} title={descriptions[option.value ?? ""]}>{option.label}</option>)}
      </SelectMenu>}
  </SettingsRow>;
};

const GeneralExperiencePreferences = ({ active }: { active: boolean }) => {
  const { locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const workbenchPreferences = useAppStore((s) => s.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);
  const educationalTipsLabel = formatMessage({
    id: "settings.general.educationalTips.label",
    defaultMessage: "Show educational tips",
  });
  const educationalTipsHelp = formatMessage({
    id: "settings.composer.tips.help",
    defaultMessage: "Get tips about app features while you write",
  });
  const scheduledTaskSuggestionsLabel = isEn ? "Scheduled task suggestions" : "定时任务建议";
  const scheduledTaskSuggestionsHelp = isEn
    ? "Show suggested task templates on the Scheduled tasks welcome page."
    : "在定时任务页的欢迎界面显示推荐的任务模板。";
  const [wslSummary, setWslSummary] = useState("");
  const isWinPlatform = isDesktop()
    ? desktop()?.platformInfo?.platform === "win32"
    : /win/i.test(navigator.platform || "");

  return (
    <SettingsGroup title={isEn ? "Agent experience" : "智能体体验偏好"}>
      {!isDesktop() && <SpeedPreference active={active} />}
      <SettingsRow
        title={educationalTipsLabel}
        description={educationalTipsHelp}
        searchAnchor="general-composer-tips"
      >
        <button
          type="button"
          className="settings-toggle"
          role="switch"
          aria-label={educationalTipsLabel}
          aria-checked={workbenchPreferences.showEducationalTips}
          data-active={workbenchPreferences.showEducationalTips}
          data-testid="general-educational-tips-toggle"
          onClick={() => setWorkbenchPreferences({ showEducationalTips: !workbenchPreferences.showEducationalTips })}
        >
          <span />
        </button>
      </SettingsRow>
      <SettingsRow
        title={scheduledTaskSuggestionsLabel}
        description={scheduledTaskSuggestionsHelp}
        searchAnchor="general-homepage-suggestions"
      >
        <button
          type="button"
          className="settings-toggle"
          role="switch"
          aria-label={scheduledTaskSuggestionsLabel}
          aria-checked={workbenchPreferences.showHomepageSuggestions}
          data-active={workbenchPreferences.showHomepageSuggestions}
          data-testid="general-homepage-suggestions-toggle"
          onClick={() => setWorkbenchPreferences({ showHomepageSuggestions: !workbenchPreferences.showHomepageSuggestions })}
        >
          <span />
        </button>
      </SettingsRow>
      <SettingsRow
        title={isEn ? "Show predictions" : "显示下一条消息预测"}
        description={isEn ? "Predict inline follow-up prompt completions from conversation history." : "基于对话与历史提示词预测并展示行内幽灵补全。"}
        searchAnchor="general-show-predictions"
      >
        <button
          type="button"
          className="settings-toggle"
          role="switch"
          aria-label={isEn ? "Show predictions" : "显示下一条消息预测"}
          aria-checked={workbenchPreferences.showMessagePredictions}
          data-active={workbenchPreferences.showMessagePredictions}
          data-testid="general-message-predictions-toggle"
          onClick={() => setWorkbenchPreferences({ showMessagePredictions: !workbenchPreferences.showMessagePredictions })}
        >
          <span />
        </button>
      </SettingsRow>
      {isWinPlatform && (
        <SettingsRow
          title={isEn ? "Agent environment" : "本地代理运行环境 (Windows / WSL)"}
          description={<>
            {isEn
              ? "Choose whether local agent commands run in Windows native shell or Windows Subsystem for Linux (WSL)."
              : "在 Windows 平台上选择本地智能体运行于原生环境还是 WSL 子系统。"}
            {wslSummary && <div style={{ marginTop: 4 }} data-testid="general-wsl-discovery-summary">{wslSummary}</div>}
          </>}
        >
          <div
            className="settings-segmented settings-general-segmented"
            role="radiogroup"
            aria-label={isEn ? "Agent environment" : "本地代理运行环境"}
            data-testid="general-agent-env-segmented"
          >
            {([
              { id: "windows-native", label: isEn ? "Windows native" : "Windows 原生" },
              { id: "wsl", label: "WSL" },
            ] as const).map((choice) => (
              <button
                key={choice.id}
                type="button"
                role="radio"
                className="settings-segment"
                data-value={choice.id}
                data-active={workbenchPreferences.agentEnvironment === choice.id}
                aria-checked={workbenchPreferences.agentEnvironment === choice.id}
                disabled={!active}
                onClick={() => {
                  const nextEnv: AgentEnvChoice = choice.id;
                  setWorkbenchPreferences({ agentEnvironment: nextEnv });
                  if (nextEnv === "wsl") {
                    void desktop()?.connections?.discover?.("wsl")
                      .then((result) => {
                        const distros = Array.isArray(result?.wslDistributions) ? result.wslDistributions : [];
                        setWslSummary(
                          distros.length > 0
                            ? (isEn ? `Detected WSL distributions: ${distros.join(", ")}` : `已检测到 WSL 发行版：${distros.join("、")}`)
                            : (isEn ? "No WSL distributions detected yet. Configure one in Remote Connections." : "暂未检测到可用 WSL 发行版，可在「远程连接」中配置。"),
                        );
                      })
                      .catch(() => {
                        setWslSummary(isEn ? "Unable to query WSL distributions." : "无法探测 WSL 发行版列表。");
                      });
                  } else {
                    setWslSummary("");
                  }
                }}
              >
                {choice.label}
              </button>
            ))}
          </div>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
};

const PopoutWindowPreferences = ({ active }: { active: boolean }) => {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const { preferences, error, update } = useDesktopPreferences();
  const shortcutBindings = useAppStore((s) => s.shortcutBindings);
  const [capturing, setCapturing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [captureError, setCaptureError] = useState("");
  const [conflictOwner, setConflictOwner] = useState("");
  const findConflictName = (candidateBinding: string): string => {
    const globalConflictIds = new Set([
      "settings",
      "commandPalette",
      "shortcutHelp",
      "undoAppAction",
      "redoAppAction",
      "screenshotToCurrentChat",
      "screenshotToNewChat",
      "openAvatarOverlay",
    ]);
    for (const def of SHORTCUT_DEFINITIONS) {
      if (!globalConflictIds.has(def.id) && !("group" in def && def.group === "app")) continue;
      const bound = shortcutBindings[def.id] ?? def.defaultBinding;
      const entries = Array.isArray(bound) ? bound : (typeof bound === "string" && bound ? [bound] : []);
      if (entries.some((entry) => entry.trim() && shortcutsEqual(entry.trim(), candidateBinding))) {
        return translateShortcutLabel(def, t);
      }
    }
    return "";
  };
  const save = async (shortcut: string | null, rawBinding?: string) => {
    setCapturing(false); setSaving(true); setCaptureError(""); setConflictOwner("");
    if (shortcut) {
      const candidate = rawBinding || shortcut.replace("CommandOrControl", "Mod");
      let detectedOwner = findConflictName(candidate);
      const checkConflicts = desktop()?.shortcuts?.checkConflicts;
      if (!detectedOwner && typeof checkConflicts === "function") {
        const conflictCheck = await checkConflicts(shortcutBindings, { popoutWindow: candidate }).catch(() => null);
        const matchedConflict = conflictCheck?.conflicts?.find((item) => item.actions.includes("popoutWindow"));
        if (matchedConflict) {
          const conflictingId = matchedConflict.actions.find((id) => id !== "popoutWindow") ?? matchedConflict.actions[0];
          const def = SHORTCUT_DEFINITIONS.find((d) => d.id === conflictingId);
          detectedOwner = def ? translateShortcutLabel(def, t) : conflictingId;
        }
      }
      if (detectedOwner) {
        setConflictOwner(detectedOwner);
        setSaving(false);
        return;
      }
    }
    await update({ popoutWindowShortcut: shortcut });
    setSaving(false);
  };
  useEffect(() => { if (!active) setCapturing(false); }, [active]);
  useEffect(() => {
    if (!capturing || !active) return;
    const capture = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === "Escape") { setCapturing(false); return; }
      const binding = shortcutFromEvent(event);
      if (!binding) return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !/^F\d+$/.test(event.key)) {
        setCaptureError(t("快捷键需要 Ctrl/Cmd、Alt 或功能键。")); return;
      }
      void save(toElectronAccelerator(binding), binding);
    };
    window.addEventListener("keydown", capture, true);
    return () => window.removeEventListener("keydown", capture, true);
  }, [active, capturing, update, t]);
  if (!preferences) return null;
  return <SettingsGroup title={t("弹出窗口")}>
    <SettingsRow title={t("弹出窗口快捷键")} searchAnchor="general-popout-window-shortcut" description={<>
      {t("为弹出窗口设置全局快捷键。不设置则保持关闭。")}
      {conflictOwner && (
        <span className="settings-popout-error" role="alert" data-testid="popout-hotkey-conflict">
          {isEn ? `Used by ${conflictOwner}` : `已被「${conflictOwner}」占用`}
        </span>
      )}
      {(error || captureError) && <span className="settings-popout-error" role="alert">{error || captureError}</span>}
    </>}>
      <div className="settings-popout-shortcut" data-shortcut-recording={capturing || undefined}>
        <span>{capturing ? t("按下快捷键…") : preferences.popoutWindowShortcut ? formatShortcutForDisplay(preferences.popoutWindowShortcut.replace("CommandOrControl", "Mod")) : t("关闭")}</span>
        <button type="button" className="settings-icon-button" aria-label={t("为“弹出窗口快捷键”设置快捷键")} disabled={saving} onClick={() => { setCaptureError(""); setCapturing(!capturing); }}><SettingsHotkeySourceIcon icon="pencil" /></button>
        {preferences.popoutWindowShortcut && <button type="button" className="settings-icon-button" aria-label={t("清除弹出窗口快捷键")} disabled={saving} onClick={() => void save(null)}><SettingsHotkeySourceIcon icon="trash" /></button>}
        <button type="button" className="settings-action-button" data-testid="popout-hotkey-reset" aria-label={isEn ? "Reset shortcut" : "重置快捷键"} disabled={saving || !preferences.popoutWindowShortcut} onClick={() => void save(null)}>
          {isEn ? "Reset" : "重置"}
        </button>
      </div>
    </SettingsRow>
    <SettingsRow title={t("默认使用独立聊天")} searchAnchor="general-popout-window-projectless" description={t("在任何项目外开始新聊天")}>
      <button type="button" className="settings-toggle" role="switch" aria-label={t("默认将弹出窗口设为独立聊天")}
        aria-checked={preferences.popoutWindowProjectlessDefault} data-active={preferences.popoutWindowProjectlessDefault}
        onClick={() => void update({ popoutWindowProjectlessDefault: !preferences.popoutWindowProjectlessDefault })}><span /></button>
    </SettingsRow>
  </SettingsGroup>;
};

const QuickChatHotkeyPreferences = ({ active }: { active: boolean }) => {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const quickChatApi = desktop()?.quickChat;
  const [hotkeyState, setHotkeyState] = useState<QuickChatHotkeyState | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [captureError, setCaptureError] = useState("");

  useEffect(() => {
    if (!active) { setCapturing(false); return; }
    if (!quickChatApi?.getHotkeyState) return;
    let alive = true;
    void quickChatApi.getHotkeyState()
      .then((next) => { if (alive) setHotkeyState(next); })
      .catch(() => {});
    return () => { alive = false; };
  }, [active, quickChatApi]);

  const saveHotkey = async (hotkey: string | null) => {
    if (!quickChatApi?.setHotkey) return;
    setCapturing(false);
    setSaving(true);
    setCaptureError("");
    try {
      const next = await quickChatApi.setHotkey(hotkey);
      setHotkeyState(next);
    } catch (reason) {
      setCaptureError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!capturing || !active) return;
    const capture = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") { setCapturing(false); return; }
      const binding = shortcutFromEvent(event);
      if (!binding) return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !/^F\d+$/.test(event.key)) {
        setCaptureError(t("快捷键需要 Ctrl/Cmd、Alt 或功能键。"));
        return;
      }
      void saveHotkey(toElectronAccelerator(binding));
    };
    window.addEventListener("keydown", capture, true);
    return () => window.removeEventListener("keydown", capture, true);
  }, [active, capturing, t]);

  if (!quickChatApi?.getHotkeyState && !quickChatApi?.setHotkey) return null;
  const effectiveHotkey = hotkeyState?.configuredHotkey || hotkeyState?.registeredAccelerator || null;
  const conflict = hotkeyState?.conflict ?? null;

  return <SettingsGroup title={isEn ? "Quick Chat Overlay" : "快速聊天浮层"}>
    <SettingsRow
      title={isEn ? "Global Quick Chat hotkey" : "快速聊天全局热键"}
      searchAnchor="general-quick-chat-hotkey"
      description={<>
        {isEn
          ? "Summon or hide the Mini Quick Chat floating overlay from anywhere."
          : "在任意应用中全局唤起或隐藏 Mini 快速聊天浮层。"}
        {conflict && (
          <span className="settings-popout-error" role="alert" data-quick-chat-hotkey-conflict="true">
            {isEn
              ? (conflict.reason === "launcher-conflict"
                ? (conflict.conflicts?.length
                  ? `Default hotkey ${conflict.desired} conflicts with ${conflict.conflicts.join(", ")} and was cleared. Record a custom hotkey to enable it.`
                  : `Default hotkey ${conflict.desired} conflicts with a system shortcut and was cleared. Record a custom hotkey to enable it.`)
                : `Hotkey ${conflict.desired} could not be registered because it is already in use.`)
              : (conflict.reason === "launcher-conflict"
                ? (conflict.conflicts?.length
                  ? `默认热键 ${conflict.desired} 存在冲突（${conflict.conflicts.join("、")}），已自动清除，请重新录制自定义热键。`
                  : `默认热键 ${conflict.desired} 存在冲突，已自动清除，请重新录制自定义热键。`)
                : `热键 ${conflict.desired} 已被占用，无法注册。`)}
          </span>
        )}
        {captureError && <span className="settings-popout-error" role="alert">{captureError}</span>}
      </>}
    >
      <div className="settings-popout-shortcut" data-shortcut-recording={capturing || undefined} data-quick-chat-hotkey-control="true">
        <span>
          {capturing
            ? t("按下快捷键…")
            : effectiveHotkey
              ? formatShortcutForDisplay(effectiveHotkey.replace("CommandOrControl", "Mod"))
              : t("关闭")}
        </span>
        <button
          type="button"
          className="settings-icon-button"
          aria-label={isEn ? "Set global Quick Chat hotkey" : "设置快速聊天全局热键"}
          disabled={saving || !quickChatApi.setHotkey}
          onClick={() => { setCaptureError(""); setCapturing(!capturing); }}
        >
          <SettingsHotkeySourceIcon icon="pencil" />
        </button>
        {effectiveHotkey && (
          <button
            type="button"
            className="settings-icon-button"
            aria-label={isEn ? "Clear global Quick Chat hotkey" : "清除快速聊天全局热键"}
            disabled={saving || !quickChatApi.setHotkey}
            onClick={() => void saveHotkey("")}
          >
            <SettingsHotkeySourceIcon icon="trash" />
          </button>
        )}
        {quickChatApi.setHotkey && (
          <button
            type="button"
            className="settings-action-button"
            aria-label={isEn ? "Restore default Quick Chat hotkey" : "恢复默认快速聊天热键"}
            disabled={saving}
            onClick={() => void saveHotkey(null)}
          >
            {isEn ? "Default" : "恢复默认"}
          </button>
        )}
        {quickChatApi.toggle && (
          <button
            type="button"
            className="settings-action-button"
            onClick={() => void quickChatApi.toggle?.().catch((reason) => pushToast(reason instanceof Error ? reason.message : String(reason), "error"))}
          >
            {isEn ? "Toggle" : "唤起"}
          </button>
        )}
      </div>
    </SettingsRow>
  </SettingsGroup>;
};

const RegionScreenshotHotkeyPreferences = ({ active }: { active: boolean }) => {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const screenshotApi = desktop()?.regionScreenshot;
  const [snapshot, setSnapshot] = useState<RegionScreenshotHotkeysState | null>(null);
  const [capturingKey, setCapturingKey] = useState<"screenshotToCurrentChat" | "screenshotToNewChat" | null>(null);
  const [saving, setSaving] = useState(false);
  const [captureError, setCaptureError] = useState("");

  useEffect(() => {
    if (!active) { setCapturingKey(null); return; }
    if (!screenshotApi?.getHotkeys) return;
    let alive = true;
    void screenshotApi.getHotkeys()
      .then((next) => { if (alive && next) setSnapshot(next); })
      .catch(() => {});
    const unsub = screenshotApi.onHotkeysChanged?.((next) => {
      if (alive && next) setSnapshot(next);
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [active, screenshotApi]);

  const saveHotkey = async (key: "screenshotToCurrentChat" | "screenshotToNewChat", accelerator: string | null) => {
    if (!screenshotApi?.setHotkeys) return;
    setCapturingKey(null);
    setSaving(true);
    setCaptureError("");
    try {
      const next = await screenshotApi.setHotkeys({ [key]: accelerator });
      if (next) setSnapshot(next);
    } catch (reason) {
      setCaptureError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!capturingKey || !active) return;
    const capture = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") { setCapturingKey(null); return; }
      const binding = shortcutFromEvent(event);
      if (!binding) return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !/^F\d+$/.test(event.key)) {
        setCaptureError(t("快捷键需要 Ctrl/Cmd、Alt 或功能键。"));
        return;
      }
      void saveHotkey(capturingKey, toElectronAccelerator(binding));
    };
    window.addEventListener("keydown", capture, true);
    return () => window.removeEventListener("keydown", capture, true);
  }, [active, capturingKey, t]);

  if (!screenshotApi?.getHotkeys && !screenshotApi?.setHotkeys) return null;

  const rows: Array<{
    key: "screenshotToCurrentChat" | "screenshotToNewChat";
    destination: "current" | "new";
    title: string;
    description: string;
    editLabel: string;
    clearLabel: string;
    triggerLabel: string;
  }> = [
    {
      key: "screenshotToCurrentChat",
      destination: "current",
      title: isEn ? "Region screenshot to current chat" : "区域截图发送到当前对话",
      description: isEn ? "Capture a screen region and attach it to the active chat composer." : "框选屏幕区域并直接附加到当前对话输入框。",
      editLabel: isEn ? "Set screenshot-to-current-chat hotkey" : "设置区域截图到当前对话热键",
      clearLabel: isEn ? "Clear screenshot-to-current-chat hotkey" : "清除区域截图到当前对话热键",
      triggerLabel: isEn ? "Capture now" : "立即截图",
    },
    {
      key: "screenshotToNewChat",
      destination: "new",
      title: isEn ? "Region screenshot to new chat" : "区域截图发送到新对话",
      description: isEn ? "Capture a screen region, open a fresh chat draft, and attach the screenshot." : "框选屏幕区域后新建对话草稿并自动附加截图。",
      editLabel: isEn ? "Set screenshot-to-new-chat hotkey" : "设置区域截图到新对话热键",
      clearLabel: isEn ? "Clear screenshot-to-new-chat hotkey" : "清除区域截图到新对话热键",
      triggerLabel: isEn ? "Capture to new" : "截图并新建",
    },
  ];

  return (
    <SettingsGroup title={isEn ? "Region Screenshot Hotkeys" : "区域截图热键"}>
      {rows.map((row) => {
        const value = snapshot?.hotkeys?.[row.key] ?? null;
        const statusError = snapshot?.status?.[row.key]?.error ?? "";
        const recording = capturingKey === row.key;
        return (
          <SettingsRow
            key={row.key}
            title={row.title}
            searchAnchor={row.key === "screenshotToCurrentChat" ? "general-region-screenshot-current-chat" : "general-region-screenshot-new-chat"}
            description={<>
              {row.description}
              {statusError && (
                <span className="settings-popout-error" role="alert" data-region-screenshot-conflict={row.key}>
                  {statusError}
                </span>
              )}
              {recording && captureError && <span className="settings-popout-error" role="alert">{captureError}</span>}
            </>}
          >
            <div className="settings-popout-shortcut" data-shortcut-recording={recording || undefined} data-region-screenshot-hotkey={row.key}>
              <span>
                {recording
                  ? t("按下快捷键…")
                  : value
                    ? formatShortcutForDisplay(value.replace("CommandOrControl", "Mod"))
                    : t("关闭")}
              </span>
              <button
                type="button"
                className="settings-icon-button"
                aria-label={row.editLabel}
                disabled={saving}
                onClick={() => { setCaptureError(""); setCapturingKey(recording ? null : row.key); }}
              >
                <SettingsHotkeySourceIcon icon="pencil" />
              </button>
              {value && (
                <button
                  type="button"
                  className="settings-icon-button"
                  aria-label={row.clearLabel}
                  disabled={saving}
                  onClick={() => void saveHotkey(row.key, null)}
                >
                  <SettingsHotkeySourceIcon icon="trash" />
                </button>
              )}
              {screenshotApi?.triggerSelection && (
                <button
                  type="button"
                  className="settings-action-button"
                  disabled={saving}
                  onClick={() => void screenshotApi.triggerSelection({ destination: row.destination })}
                >
                  {row.triggerLabel}
                </button>
              )}
            </div>
          </SettingsRow>
        );
      })}
    </SettingsGroup>
  );
};

const DesktopHelpDiagnosticsPreferences = ({ active }: { active: boolean }) => {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const helpApi = desktop()?.help;
  const [traceState, setTraceState] = useState<DesktopHelpTraceState>({ state: "idle" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!active || !helpApi) return;
    let alive = true;
    void helpApi.getTraceState().then((next) => { if (alive && next) setTraceState(next); }).catch(() => {});
    const unsubscribe = helpApi.onTraceStateChanged((next) => {
      if (alive && next) setTraceState(next);
    });
    return () => { alive = false; unsubscribe?.(); };
  }, [active, helpApi]);

  if (!helpApi) return null;

  const isRecording = traceState.state === "recording";
  const isAwaiting = traceState.state === "awaitingDetails";

  return <SettingsGroup title={isEn ? "Help & Diagnostics" : "帮助与诊断"}>
    <SettingsRow
      title={isEn ? "About & Task Manager" : "关于与进程任务管理器"}
      searchAnchor="general-about-task-manager"
      description={isEn
        ? "Inspect build metadata or monitor real-time CPU and memory usage across processes."
        : "查看应用版本信息，或打开进程任务管理器监控各进程 CPU 与内存占用。"}
    >
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
        <button
          type="button"
          className="settings-action-button"
          onClick={() => void helpApi.openAbout().catch((reason) => pushToast(reason instanceof Error ? reason.message : String(reason), "error"))}
        >
          {isEn ? "About MiniCode" : "关于 MiniCode"}
        </button>
        <button
          type="button"
          className="settings-action-button"
          onClick={() => void helpApi.openTaskManager().catch((reason) => pushToast(reason instanceof Error ? reason.message : String(reason), "error"))}
        >
          {isEn ? "Task Manager" : "任务管理器"}
        </button>
      </div>
    </SettingsRow>
    <SettingsRow
      title={isEn ? "Performance & Startup Trace" : "性能与启动 Trace 录制"}
      searchAnchor="general-performance-trace"
      description={<span data-help-trace-status={traceState.state}>
        {isRecording
          ? (isEn ? "Recording performance trace… Click Stop to finish and export." : "正在录制性能 Trace… 点击停止以完成并导出。")
          : isAwaiting
            ? (isEn ? "Trace captured and ready to reveal." : "Trace 已保存，点击可导出定位。")
            : (isEn ? "Capture a performance trace or restart to record startup timing." : "录制运行时性能 Trace，或重启应用并录制启动耗时。")}
      </span>}
    >
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
        <button
          type="button"
          className="settings-action-button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const next = await helpApi.toggleTrace();
              if (next) setTraceState(next);
            } catch (reason) {
              pushToast(reason instanceof Error ? reason.message : String(reason), "error");
            } finally {
              setBusy(false);
            }
          }}
        >
          {isRecording
            ? (isEn ? "Stop Trace" : "停止 Trace")
            : isAwaiting
              ? (isEn ? "Reveal Trace" : "导出 Trace")
              : (isEn ? "Record Trace" : "开始录制 Trace")}
        </button>
        <button
          type="button"
          className="settings-action-button"
          disabled={busy || isRecording}
          onClick={() => void helpApi.restartRecordStartup().catch((reason) => pushToast(reason instanceof Error ? reason.message : String(reason), "error"))}
        >
          {isEn ? "Restart & Record Startup" : "重启并录制启动 Trace"}
        </button>
      </div>
    </SettingsRow>
    <SettingsRow
      title={isEn ? "Send Feedback & Diagnostics" : "发送反馈与本地诊断归档"}
      searchAnchor="general-send-feedback"
      description={isEn
        ? "Generate a redacted local diagnostics ZIP archive and report an issue."
        : "收集本地脱敏日志与诊断归档 ZIP，复制报告 ID 或前往 GitHub Issue 反馈。"}
    >
      <button
        type="button"
        className="settings-action-button"
        data-testid="general-send-feedback-btn"
        onClick={() => openFeedbackDiagnosticsModal()}
      >
        {isEn ? "Send Feedback…" : "发送反馈…"}
      </button>
    </SettingsRow>
  </SettingsGroup>;
};

const ToysPreferences = () => {
  const { formatMessage } = useI18n();
  const { preferences, update, pendingKeys } = useDesktopPreferences();
  if (!preferences) return null;
  const confettiPending = Boolean(pendingKeys?.has("confettiEnabled"));
  return <SettingsGroup title={formatMessage({ id: "settings.toys.groupTitle" })}>
    <SettingsRow title={formatMessage({ id: "settings.toys.confetti.label" })} description={formatMessage({ id: "settings.toys.confetti.description" })}>
      <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.toys.confetti.label" })}
        aria-checked={preferences.confettiEnabled} data-active={preferences.confettiEnabled}
        disabled={confettiPending}
        onClick={() => {
          if (!confettiPending) void update({ confettiEnabled: !preferences.confettiEnabled });
        }}><span /></button>
    </SettingsRow>
  </SettingsGroup>;
};

const PluginsFeaturePreference = () => {
  const language = useI18n();
  const { t, formatMessage } = language;
  const feature = usePluginsFeature();
  const [changed, setChanged] = useState(false);
  if (feature.error) return <p className="settings-inline-error" role="alert">{t("插件设置加载失败。")}</p>;
  if (feature.appsEnabled !== true || feature.enabled === undefined) return null;
  const checked = feature.pendingEnabled ?? feature.enabled;
  return <SettingsRow title={translateSettingsOptionTitle(GENERAL_PLUGINS_SETTING, language)}
    searchAnchor={GENERAL_PLUGINS_SETTING.settingId} description={changed
      ? formatMessage({ id: "settings.general.plugins.restartNotice" }, { appName: "MiniCode" })
      : translateSettingsOptionDescription(GENERAL_PLUGINS_SETTING, language)}>
    <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.general.plugins.toggle" })}
      aria-checked={checked} data-active={checked} disabled={feature.pendingEnabled !== undefined || feature.locked}
      onClick={async () => {
        try {
          if (await setPluginsFeatureEnabled(!feature.enabled)) setChanged(true);
        } catch {
          // gG1l.j restores the previous selection and revalidates on rejection.
        }
      }}><span /></button>
  </SettingsRow>;
};

const StartupAppsPreference = ({ active }: { active: boolean }) => {
  const { t, formatMessage } = useI18n();
  const [status, setStatus] = useState<boolean | null>();
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    if (!active) return;
    let current = true;
    const read = () => void desktop()!.preferences.getStartupStatus().then(value => {
      if (current) { setStatus(value); setError(""); }
    }).catch(reason => { if (current) { setStatus(null); setError(reason instanceof Error ? reason.message : String(reason)); } });
    read();
    window.addEventListener("focus", read);
    return () => { current = false; window.removeEventListener("focus", read); };
  }, [active]);
  return <SettingsRow title={t("登录时启动")} description={<span title={error || undefined}>{
    status === undefined ? t("正在检查启动状态…") : status === null ? t("启动状态不可用") : status ? t("已开启") : t("已关闭")
  }</span>}>
    <button type="button" className="settings-action-button" disabled={opening} onClick={async () => {
      setOpening(true);
      try { await desktop()!.preferences.openStartupSettings(); }
      catch (reason) { pushToast(reason instanceof Error ? reason.message : String(reason), "error"); }
      finally { setOpening(false); }
    }}>{formatMessage({ id: "settings.general.openWindowsStartup", defaultMessage: "Open Startup Apps" })}</button>
  </SettingsRow>;
};

const PERMISSIONS_LEARN_MORE_FALLBACK_URL = "https://developers.openai.com/codex/config-basic";
export const resolvePermissionsLearnMoreUrl = (config: Readonly<{ url?: unknown }> = {}): string =>
  typeof config.url === "string" && config.url.startsWith("https://") ? config.url : PERMISSIONS_LEARN_MORE_FALLBACK_URL;
const PERMISSIONS_LEARN_MORE_URL = resolvePermissionsLearnMoreUrl();
const FullAccessAvailabilityDialog = ({ onClose, onConfirm }: { onClose: () => void; onConfirm: () => void }) => {
  const { formatMessage, formatRichMessage } = useI18n();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const title = formatMessage({ id: "settings.agent.permissionsMode.fullAccess.confirm.title" });
  return createPortal(<div className="settings-full-access-backdrop" onClick={onClose}>
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
      className="settings-full-access-dialog" onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isImeComposingEvent(event)) { event.stopPropagation(); return; }
        event.preventDefault(); event.stopPropagation(); onClose();
      }}>
      <form onSubmit={event => { event.preventDefault(); onConfirm(); }}>
        <h3><ShieldAlert size={16} aria-hidden="true" />{title}</h3>
        <div className="settings-full-access-copy">
          <p>{miniCodePermissionDescription(formatMessage({ id: "settings.agent.permissionsMode.fullAccess.confirm.body" }))}</p>
          <p>{formatRichMessage({ id: "settings.agent.permissionsMode.fullAccess.confirm.availabilityDescription" }, {
            a: chunks => <a href={PERMISSIONS_LEARN_MORE_URL} onClick={event => {
              event.preventDefault(); void desktop()!.openExternal(PERMISSIONS_LEARN_MORE_URL);
            }}>{chunks}</a>,
          })}</p>
        </div>
        <div className="settings-full-access-actions">
          <button type="button" className="settings-action-button" onClick={onClose}>{formatMessage({ id: "settings.agent.permissionsMode.fullAccess.confirm.cancel" })}</button>
          <button type="submit" className="settings-action-button" data-danger="true"><ShieldAlert size={16} aria-hidden="true" />{formatMessage({ id: "settings.agent.permissionsMode.fullAccess.confirm.confirm" })}</button>
        </div>
      </form>
    </div>
  </div>, document.body);
};
