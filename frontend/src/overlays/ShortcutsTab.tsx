import { useI18n } from "../i18n";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Tip } from "../components/Tooltip";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import "./ShortcutsTab.css";
import { SETTINGS_SHORTCUT_DEFINITIONS, shortcutSettingsCopy, SHORTCUT_SECTIONS, usesSourceShortcutCopy, type ShortcutSection } from "../lib/shortcut-sections";
import { shortcutDefaultsForTarget, allowsShortcutSequences, supportsBrowserBinding, canShortcutsCoexist, findShortcutConflicts, formatShortcutForDisplay, isCodeShortcut, isDesktopOnlyShortcut, shortcutFromEvent, shortcutPrefixesConflict, shortcutsEqual, toElectronAccelerator, translateShortcutLabel, type ShortcutActionId } from "../lib/keyboard-shortcuts";
import { shortcutSearchMatcher } from "../lib/shortcut-search";
import { useAppStore } from "../stores";
import { composerSubmitDisabled, composerSubmitUsesShiftEnter, shortcutKeymapActions, type ShortcutBindingUpdate } from "../lib/shortcut-keymap";
import { EXTERNAL_BROWSER_SHORTCUT_SETTING as externalSetting, settingsEntryMatcher } from "./settings-search";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import { SelectMenu } from "../components/SelectMenu";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { desktop, isDesktop } from "../desktop/runtime";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import type { SendShortcut } from "../stores/types";
import { NUMBER_SHORTCUT_GROUPS, numberShortcutBinding, numberShortcutGroup, numberGroupSettingId, type NumberShortcutGroup, type ExternalBrowserLinkShortcut, type PrimaryNumberShortcutTarget } from "../lib/shortcut-navigation";

type ShortcutGroupFilter = "all" | ShortcutSection;
type VoiceDictationMode = "hold" | "tap";

// Codex 26.1218.51550: webview/assets/async/700306.b90d6ee388.js (settings.general.enterBehavior.*);
// keyboard shortcuts page lives in webview/assets/async/305503.9e54f4191a.js.
// cmdAlways is stored as mod-enter by MiniCode's existing desktop preference owner.
const SEND_SHORTCUT_CHOICES = [
  { id: "enter", messageId: "settings.general.enterBehavior.enter", keys: ["Enter"] },
  { id: "cmdIfMultiline", messageId: "settings.general.enterBehavior.cmdIfMultiline", keys: ["Enter", "Mod+Enter"] },
  { id: "mod-enter", messageId: "settings.general.enterBehavior.cmdAlways", keys: ["Mod+Enter"] },
] as const satisfies readonly { id: SendShortcut; messageId: string; keys: readonly string[] }[];

type ShortcutCapture = { action: ShortcutActionId; mode: "set" | "replace" | "append"; previousBinding: string | null };

function ShortcutPencil({ binding, label, disabled, buttonRef, onStart, sourceLabels }: {
  binding: string; label: string; disabled: boolean; buttonRef: (button: HTMLButtonElement | null) => void;
  sourceLabels: boolean;
  onStart: (mode: ShortcutCapture["mode"]) => void;
}) {
  const { t: tr, formatMessage, locale } = useI18n();
  const [append, setAppend] = useState(false);
  const zh = locale === "zh-CN";
  const editLabel = sourceLabels ? formatMessage(binding
    ? { id: "settings.hotkeySetter.changeAriaLabel", defaultMessage: zh ? "更改“{hotkeyName}”的快捷键" : "Change shortcut for {hotkeyName}" }
    : { id: "settings.hotkeySetter.setAriaLabel", defaultMessage: zh ? "为“{hotkeyName}”设置快捷键" : "Set shortcut for {hotkeyName}" },
  { hotkeyName: label }) : tr(append ? "为 {v0} 创建快捷键" : binding ? "编辑 {v0}" : "设置 {v0} 快捷键", { v0: label });
  const addLabel = formatMessage({ id: "settings.hotkeySetter.createAriaLabel", defaultMessage: zh ? "为“{hotkeyName}”创建新快捷键" : "Create new shortcut for {hotkeyName}" }, { hotkeyName: label });
  // 396814.aIiU.i exposes append on hover/focus. Keep the existing Shift-click shortcut.
  return <div className="settings-shortcut-edit">
    <Tip content={editLabel}><button ref={buttonRef} type="button" className="settings-shortcut-binding" aria-label={editLabel}
      title={append && !sourceLabels ? editLabel : undefined} disabled={disabled}
      onMouseEnter={event => setAppend(Boolean(binding) && event.shiftKey)}
      onMouseMove={event => setAppend(Boolean(binding) && event.shiftKey)} onMouseLeave={() => setAppend(false)}
      onClick={event => onStart(binding ? event.shiftKey ? "append" : "replace" : "set")}><SettingsHotkeySourceIcon icon="pencil" /></button></Tip>
    {binding && !disabled && <Tip content={addLabel}><button type="button" className="settings-shortcut-binding settings-shortcut-append" aria-label={addLabel}
      onClick={() => onStart("append")}><SettingsHotkeySourceIcon icon="plus" /></button></Tip>}
  </div>;
}

// fwVb.ej renders the active accelerators without any editor controls or settings anchors.
function ShortcutSummary({ action, label, description, keys }: {
  action?: ShortcutActionId; label: string; description: string; keys: readonly string[];
}) {
  const { t: tr } = useI18n();
  return <div className="mc-shortcuts-help-row" data-shortcut-id={action}>
    <div className="mc-shortcuts-help-copy">
      <div className="mc-shortcuts-help-label">{label}</div>
      {description && <div className="mc-shortcuts-help-description">{description}</div>}
    </div>
    <div className="mc-shortcuts-help-keys">
      {keys.length ? <div>{keys.map(key => <kbd key={key} className="mc-kbd">{key}</kbd>)}</div> : <span>{tr("未分配")}</span>}
    </div>
  </div>;
}

// fwVb.eu keeps the group title and inline shortcuts outside the settings editor.
function NumberShortcutRow({ group, title, description, primary, custom, unavailable, defaultExpanded, children, disabled, error, onSelect }: {
  group: NumberShortcutGroup; title: string; description: string; primary: PrimaryNumberShortcutTarget;
  custom: boolean; unavailable: string[]; defaultExpanded: boolean; children: ReactNode; disabled: boolean; error: boolean;
  onSelect?: (group: NumberShortcutGroup, target: PrimaryNumberShortcutTarget | null) => void;
}) {
  const { formatMessage, locale } = useI18n();
  const id = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const message = (key: string) => formatMessage({ id: "settings.keyboardShortcuts.numberGroups." + key });
  const preset = (target: PrimaryNumberShortcutTarget) => formatShortcutForDisplay(numberShortcutBinding(group, 1, target)) + "–" + group.commandIds.length;
  const label = custom ? message("custom") : preset(primary);
  const details = <>{description}
    {unavailable.length > 0 && <div>{formatMessage({ id: "settings.keyboardShortcuts.numberGroups.unavailable" },
      { keys: new Intl.ListFormat(locale).format(unavailable) })}</div>}
    {error && <span role="alert" className="settings-shortcut-row-error">{message("presetError")}</span>}
  </>;
  if (onSelect) {
    const settingId = numberGroupSettingId(group);
    const choices: (PrimaryNumberShortcutTarget | null)[] = group.target === null ? [null]
      : [group.target, group.target === "tabs" ? "sidebar" : "tabs"];
    return <div className="settings-shortcut-number-group">
      <div className="settings-row settings-shortcut-row settings-shortcut-number-row" id={settingId}
        data-settings-search-entry={settingId} tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{title}</div>
          <div id={id} className="settings-row-description">{details}</div>
        </div>
        <div className="settings-row-control">
          <SelectMenu triggerChevron="regular" ariaLabel={title} ariaDescribedBy={id} itemRole="menuitemradio" disabled={disabled}
            className="settings-select settings-select-regular" align="end" sideOffset={4} popoverMargin={1} menuMaxHeight="viewport"
            popoverClassName="settings-shortcut-external-menu settings-shortcut-number-menu"
            value={custom ? "custom" : group.target === null ? "recent" : primary} selectedLabel={label}
            optionActions={{ customize: () => setExpanded(!expanded) }}
            optionDescriptions={custom ? Object.fromEntries(choices.map(target => [target ?? "recent", message("restoreHint")])) : undefined}
            onValueChange={value => {
              setExpanded(false);
              onSelect(group, value === "recent" ? null : value as PrimaryNumberShortcutTarget);
            }}>
            {choices.map(target => <option key={target ?? "recent"} value={target ?? "recent"}>{preset(target ?? primary)}</option>)}
            <hr />
            <option value="customize">{message(expanded ? "hide" : "customize")}</option>
          </SelectMenu>
        </div>
      </div>
      {expanded && <div>{children}</div>}
    </div>;
  }
  return <div className="mc-shortcuts-help-number">
    <div className="mc-shortcuts-help-row">
      <div className="mc-shortcuts-help-copy">
        <div className="mc-shortcuts-help-label" id={id + "-label"}>{title}</div>
        <div className="mc-shortcuts-help-description" id={id + "-description"}>{details}</div>
      </div>
      <div className="mc-shortcuts-help-keys">
        <button type="button" aria-labelledby={id + "-label"} aria-describedby={id + "-description"}
          aria-controls={expanded ? id : undefined} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <kbd className="mc-kbd">{label}</kbd>
          <SettingsHotkeySourceIcon icon={expanded ? "down" : "right"} size={12} />
        </button>
      </div>
    </div>
    {expanded && <div id={id}>{children}</div>}
  </div>;
}

export const ShortcutsTab = ({ searchTarget, targetId, active = true, toolbarHost, readOnly = false }: {
  searchTarget?: string; targetId?: string; active?: boolean; toolbarHost?: HTMLElement | null; readOnly?: boolean;
}) => {
  const language = useI18n();
  const { t: tr, locale, formatMessage } = language;
  const { preferences, update, pendingKeys } = useDesktopPreferences();
  const [savingPreferences, setSavingPreferences] = useState(false);
  const mac = /Mac/i.test(navigator.platform);
  const primary = preferences?.primaryNumberShortcutTarget ?? "tabs";
  const defaults = useMemo(() => shortcutDefaultsForTarget(primary), [primary]);
  const copy = locale === "en-US" ? {
    dictationMode: "Voice dictation activation", dictationModeDescription: "Choose whether the dictation shortcut requires holding or single-tap toggling.",
  } : {
    dictationMode: "语音听写触发方式", dictationModeDescription: "选择通过按住快捷键或单击切换的方式控制语音听写。",
  };
  const externalDescriptionId = useId();
  const externalTitle = formatMessage({ id: externalSetting.titleId });
  const externalDescription = formatMessage({ id: externalSetting.descriptionId });
  const platform = mac ? "macOS" : "other";
  const externalChoices = externalSetting.choices().map(({ value, labelId }) => ({
    value, label: formatMessage({ id: labelId }, { platform }),
  }));
  const selectedExternal = externalChoices.find(choice => choice.value === (preferences?.externalBrowserLinkShortcut ?? "primary"));
  const saveExternal = async (externalBrowserLinkShortcut: ExternalBrowserLinkShortcut) => {
    if (externalBrowserLinkShortcut === preferences?.externalBrowserLinkShortcut) return;
    setExternalPrefError(null);
    setSavingPreferences(true);
    try {
      await update({ externalBrowserLinkShortcut }, { silent: false, rethrow: true });
    } catch {
      setExternalPrefError(formatMessage({ id: "settings.keyboardShortcuts.externalBrowserLinkShortcut.error" }));
    } finally {
      setSavingPreferences(false);
    }
  };
  const saveNumberPreset = async (group: NumberShortcutGroup, target: PrimaryNumberShortcutTarget | null) => {
    if (!preferences || savingPreferences || pendingKeys?.has("primaryNumberShortcutTarget")) return;
    setNumberPrefError(null);
    setSavingPreferences(true);
    try {
      await useAppStore.getState().applyNumberShortcutPreset(group, async () => {
        if (target && target !== primary) await update({ primaryNumberShortcutTarget: target }, { silent: true, rethrow: true });
      });
    } catch {
      setNumberPrefError(group.id);
    } finally {
      setSavingPreferences(false);
    }
  };
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState<ShortcutGroupFilter>("all");
  const [byKeystrokes, setByKeystrokes] = useState(false);
  const [recording, setRecording] = useState<ShortcutCapture | null>(null);
  // 49173 hHlR.R stops accepting keys on cleanup, OW43.P only
  // completes the matching capture. The desktop conflict check is async.
  const captureRevision = useRef(0);
  const [captureConflict, setCaptureConflict] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ action: ShortcutActionId; message: string } | null>(null);
  const [numberPrefError, setNumberPrefError] = useState<NumberShortcutGroup["id"] | null>(null);
  const [externalPrefError, setExternalPrefError] = useState<string | null>(null);
  const [pendingLabel, setPendingLabel] = useState("");
  const pendingChord = useRef<string | null>(null);
  const captureTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const focusRestore = useRef<{ action: ShortcutActionId; binding: string | null } | null>(null);
  const pencilRefs = useRef(new Map<string, HTMLButtonElement>());
  const searchRef = useRef<HTMLInputElement>(null);
  const dialogResults = useRef<HTMLDivElement>(null);
  const bindings = useAppStore(state => state.shortcutBindings);
  const keymap = useAppStore(state => state.shortcutKeymap);
  const appMode = useAppStore(state => state.appMode);
  const voiceDictationMode = useAppStore(state => state.workbenchPreferences.voiceDictationMode);
  const setWorkbenchPreferences = useAppStore(state => state.setWorkbenchPreferences);
  const localSendShortcut = useAppStore(state => state.sendShortcut);
  const setSendShortcut = useAppStore(state => state.setSendShortcut);
  const updateShortcutBinding = useAppStore(state => state.updateShortcutBinding);
  const resetShortcutBindings = useAppStore(state => state.resetShortcutBindings);
  const customized = shortcutKeymapActions(keymap);
  const desktopEnv = isDesktop();
  const sendShortcut = preferences?.sendShortcut ?? localSendShortcut;
  const sendDisabled = composerSubmitDisabled(keymap);
  // n5iL.qB: a legacy singleton Enter belongs to the preset, not the custom editor.
  const submitBindings = bindings.composerSubmit;
  const customSubmitBindings = submitBindings.length === 1 && submitBindings[0] === "Enter" ? [] : submitBindings;
  const visibleBindings = (action: ShortcutActionId) => action === "composerSubmit" ? customSubmitBindings : bindings[action];
  const shiftEnterSends = composerSubmitUsesShiftEnter(bindings.composerSubmit);
  const sendTitle = formatMessage({ id: "settings.keyboardShortcuts.send.enterBehavior" });
  const sendDescription = sendDisabled
    ? formatMessage({ id: "settings.keyboardShortcuts.send.disabledDescription" }, { dot: "dot" }).replaceAll("ChatGPT", "MiniCode")
    : shiftEnterSends
      ? formatMessage({ id: "settings.keyboardShortcuts.send.shiftEnter" })
      : sendShortcut === "cmdIfMultiline"
        ? formatMessage({ id: "settings.keyboardShortcuts.multilineSubmit" }, { shortcut: formatShortcutForDisplay("Mod+Enter") })
        : formatMessage({ id: "settings.general.enterBehavior.description.v2" });
  const sendChoices = SEND_SHORTCUT_CHOICES.map(choice => ({
    ...choice, label: formatMessage({ id: choice.messageId }, { modifierSymbol: mac ? "⌘" : "Ctrl" }),
  }));
  const sendPending = !active || savingPreferences || (desktopEnv && !preferences) || pendingKeys?.has("sendShortcut");
  const writeSendShortcut = async (value: SendShortcut) => {
    if (value === sendShortcut) return;
    if (desktopEnv) await update({ sendShortcut: value }, { silent: true, rethrow: true });
    else setSendShortcut(value);
  };
  const selectSendShortcut = async (value: SendShortcut) => {
    if (sendPending) return;
    setSavingPreferences(true);
    try {
      await writeSendShortcut(value);
      if (sendDisabled && composerSubmitDisabled(useAppStore.getState().shortcutKeymap)) {
        const result = updateShortcutBinding("composerSubmit", { type: "reset" });
        if (!result.ok) throw new Error(result.error);
      }
    } catch {
      pushToast(formatMessage({ id: "settings.general.enterBehavior.saveError" }), "error");
    } finally {
      setSavingPreferences(false);
    }
  };
  const clearPendingChord = () => {
    if (captureTimer.current !== null) clearTimeout(captureTimer.current);
    captureTimer.current = null; pendingChord.current = null; setPendingLabel("");
  };
  const cancelCapture = (restoreFocus = false) => {
    ++captureRevision.current;
    if (restoreFocus && recording) focusRestore.current = { action: recording.action, binding: recording.previousBinding };
    clearPendingChord(); setRecording(null); setCaptureConflict(null);
  };
  useEffect(() => { if (searchTarget) { setQuery(searchTarget); setByKeystrokes(false); } }, [searchTarget]);
  useLayoutEffect(() => () => { ++captureRevision.current; }, [active]);
  useEffect(() => {
    if (!active) {
      cancelCapture();
      setRowError(null);
      setNumberPrefError(null);
      setExternalPrefError(null);
    }
  }, [active]);
  useEffect(() => () => {
    if (captureTimer.current !== null) clearTimeout(captureTimer.current);
    captureTimer.current = null; pendingChord.current = null;
  }, [recording]);
  useLayoutEffect(() => {
    if (!active) { focusRestore.current = null; return; }
    if (recording || !focusRestore.current) return;
    const { action, binding } = focusRestore.current;
    focusRestore.current = null;
    const button = pencilRefs.current.get(`${action}:${binding ?? ""}`)
      ?? [...pencilRefs.current].find(([key]) => key.startsWith(`${action}:`))?.[1];
    button?.focus();
  }, [recording, bindings, focusRequest, active]);
  const trimmedQuery = query.trim();
  const queryScore = useMemo(() => settingsEntryMatcher(byKeystrokes ? "" : trimmedQuery), [byKeystrokes, trimmedQuery]);
  const matchesText = (value: string) => queryScore(value) > 0;
  const showPreference = (...fields: string[]) => desktopEnv && preferences !== null && !byKeystrokes
    && (!trimmedQuery || fields.some(matchesText));
  const showReset = customized.length > 0
    || sendShortcut !== "enter"
    || voiceDictationMode !== "hold"
    || (isDesktop() && preferences !== null
      && (preferences.primaryNumberShortcutTarget !== "tabs" || preferences.externalBrowserLinkShortcut !== "primary"));
  const availableShortcuts = useMemo(() => SETTINGS_SHORTCUT_DEFINITIONS
    .filter(shortcut => (appMode === "code" || !isCodeShortcut(shortcut.id)) && (desktopEnv || !isDesktopOnlyShortcut(shortcut.id)))
    .map(shortcut => ({ ...shortcut, ...shortcutSettingsCopy(shortcut, language) }))
    .sort((left, right) => left.rank - right.rank || left.label.localeCompare(right.label, locale)),
  [appMode, desktopEnv, language]);
  const matchesLabel = (label: string, search: string) => label === search || label.startsWith(`${search} `);
  const availableGroups = new Set(availableShortcuts.map(shortcut => shortcut.section));
  if (desktopEnv && preferences) availableGroups.add("browser");
  const effectiveGroupFilter = groupFilter === "all" || availableGroups.has(groupFilter) ? groupFilter : "all";
  // 305503.svoa passes the selected section and trimmed query to jxU8.P's scrollResetKey.
  useLayoutEffect(() => {
    const panel = dialogResults.current ?? searchRef.current?.closest<HTMLElement>(".settings-center-main");
    if (panel && !searchRef.current?.closest("[hidden]")) panel.scrollTop = 0;
  }, [effectiveGroupFilter, trimmedQuery]);
  const sectionShortcuts = effectiveGroupFilter === "all" ? availableShortcuts
    : availableShortcuts.filter(shortcut => shortcut.section === effectiveGroupFilter);
  const sendCommand = sectionShortcuts.find(shortcut => shortcut.id === "composerSubmit");
  const matchesBinding = shortcutSearchMatcher(trimmedQuery, byKeystrokes);
  const showSendPreference = sendCommand && (!trimmedQuery
    || (!sendDisabled && sendChoices.find(choice => choice.id === sendShortcut)?.keys.some(key =>
      !(shiftEnterSends && key === "Enter") && matchesBinding(key)))
    || (!byKeystrokes && [sendTitle, sendDescription, sendCommand.description, ...sendChoices.map(choice => choice.label)]
      .some(matchesText)));
  const showDictationModePreference = !readOnly && !byKeystrokes && (!trimmedQuery || [copy.dictationMode, copy.dictationModeDescription].some(matchesText));
  const showExternalPreference = showPreference(externalTitle, externalDescription, selectedExternal?.label ?? "");
  const matchesShortcutRow = (shortcut: typeof sectionShortcuts[number]) => {
    if (!trimmedQuery) return true;
    return visibleBindings(shortcut.id).some(matchesBinding)
      || (!byKeystrokes && [shortcut.commandId, shortcut.label, shortcut.description].some(matchesText));
  };
  const shortcuts = sectionShortcuts.filter(matchesShortcutRow);

  const persistFailedMessage = tr("无法保存快捷键更改，请检查存储空间后重试。");
  const applyShortcutUpdate = (action: ShortcutActionId, updateSpec: ShortcutBindingUpdate): boolean => {
    const result = updateShortcutBinding(action, updateSpec);
    if (!result.ok) {
      console.error("Failed to persist shortcut binding:", result.error);
      setRowError({ action, message: persistFailedMessage });
      return false;
    }
    setRowError(null);
    return true;
  };

  const normalizeDesktopConflictChord = (raw: string): string => {
    const mac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
    return raw
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((part) => {
        const tokens = part.split("+").map((t) => t.trim()).filter(Boolean);
        if (!tokens.length) return "";
        const key = tokens[tokens.length - 1];
        const mods = new Set(tokens.slice(0, -1).map((mod) => {
          const lower = mod.toLowerCase();
          if (lower === "commandorcontrol" || lower === "cmdorctrl" || lower === "mod") {
            return mac ? "meta" : "ctrl";
          }
          if (lower === "command" || lower === "cmd" || lower === "super" || lower === "meta") return "meta";
          if (lower === "control" || lower === "ctrl") return "ctrl";
          if (lower === "option" || lower === "alt") return "alt";
          if (lower === "shift") return "shift";
          return lower;
        }));
        const normKey = key.toLowerCase().replace(/^digit(\d)$/, "$1").replace(/^key([a-z])$/, "$1");
        return [...[...mods].sort(), normKey].join("+");
      })
      .filter(Boolean)
      .join(" ");
  };

  const checkDesktopShortcutConflicts = async (
    action: ShortcutActionId,
    candidateBinding: string,
    previousBinding: string | null,
    mode: ShortcutCapture["mode"],
  ): Promise<string | null | false> => {
    const checker = desktop()?.shortcuts?.checkConflicts;
    if (!isDesktop() || typeof checker !== "function") return null;
    const accel = toElectronAccelerator(candidateBinding) ?? candidateBinding;
    const normalizedCandidate = normalizeDesktopConflictChord(accel);
    const current = useAppStore.getState().shortcutBindings;
    const nextList = mode === "append"
      ? [...current[action], accel]
      : mode === "replace" && previousBinding
        ? current[action].map((item) => (shortcutsEqual(item, previousBinding) ? accel : item))
        : [accel];
    const keymapPayload: Record<string, string[]> = {};
    for (const def of SETTINGS_SHORTCUT_DEFINITIONS) {
      const list = def.id === action ? nextList : current[def.id];
      const key = "nativeId" in def && def.nativeId ? def.nativeId : def.id;
      keymapPayload[key] = list.map((b) => toElectronAccelerator(b) ?? b);
    }
    try {
      const res = await checker(keymapPayload);
      if (!Array.isArray(res?.conflicts)) return false;
      const targetKey = SETTINGS_SHORTCUT_DEFINITIONS.find((d) => d.id === action);
      const nativeTargetKey = "nativeId" in (targetKey ?? {}) && (targetKey as { nativeId?: string }).nativeId
        ? (targetKey as { nativeId: string }).nativeId
        : action;
      const targetAliases = new Set<string>([action, nativeTargetKey]);

      const resolveOtherDef = (otherName: string) =>
        SETTINGS_SHORTCUT_DEFINITIONS.find((d) => d.id === otherName || ("nativeId" in d && d.nativeId === otherName));

      const isExemptPair = (otherName: string) => {
        const otherDef = resolveOtherDef(otherName);
        return canShortcutsCoexist(action, otherName)
          || canShortcutsCoexist(nativeTargetKey, otherName)
          || (otherDef ? (canShortcutsCoexist(action, otherDef.id) || canShortcutsCoexist(nativeTargetKey, otherDef.id)) : false);
      };

      for (const item of res.conflicts) {
        if (normalizedCandidate && item.binding) {
          if (normalizeDesktopConflictChord(item.binding) !== normalizedCandidate) continue;
        }
        const candidates: string[] = [];
        if (Array.isArray(item.pairs) && item.pairs.length > 0) {
          for (const [left, right] of item.pairs) {
            if (targetAliases.has(left) && !targetAliases.has(right)) candidates.push(right);
            else if (targetAliases.has(right) && !targetAliases.has(left)) candidates.push(left);
          }
        } else if (item.actions.some((a) => targetAliases.has(a))) {
          for (const a of item.actions) {
            if (!targetAliases.has(a)) candidates.push(a);
          }
        }
        for (const otherAction of candidates) {
          if (isExemptPair(otherAction)) continue;
          const otherDef = resolveOtherDef(otherAction);
          return otherDef ? translateShortcutLabel(otherDef, tr, locale) : otherAction;
        }
      }
      return null;
    } catch {
      return false;
    }
  };

  const commitCapture = (binding: string, capture: ShortcutCapture, revision: number) => {
    if (revision !== captureRevision.current) return;
    const snapshot = useAppStore.getState().shortcutBindings;
    const isCurrent = () => revision === captureRevision.current && snapshot === useAppStore.getState().shortcutBindings;
    clearPendingChord(); setCaptureConflict(null); setRowError(null);
    if (!supportsBrowserBinding(capture.action, binding)) {
      setRowError({ action: capture.action, message: formatMessage({ id: "settings.keyboardShortcuts.annotationModeUnsupportedShortcut" }) });
      return;
    }
    // OW43.P leaves capture active and never sends a conflict request for this case.
    if (capture.action === "composerSubmit" && customSubmitBindings.length <= 1 && binding === "Enter") {
      setRowError({ action: capture.action, message: formatMessage({ id: "settings.keyboardShortcuts.send.useEnterMenu",
        defaultMessage: locale === "zh-CN" ? "在菜单中选择 Enter，即可更改该键的发送方式。" : "Choose Enter in the menu to change how it sends." }) });
      return;
    }
    if (capture.previousBinding && capture.mode !== "append" && shortcutsEqual(capture.previousBinding, binding)) {
      cancelCapture(); return;
    }
    // 49173, 482204.101e7719cd.js OW43.P/eZ checks sibling slots with
    // r98L.J before looking up other commands. Append has no slot to exclude.
    const destination = availableShortcuts.find(shortcut => shortcut.id === capture.action)?.label;
    if (!destination) return;
    if (snapshot[capture.action].some(existing =>
      (capture.mode !== "replace" || existing !== capture.previousBinding) && shortcutPrefixesConflict(existing, binding))) {
      setCaptureConflict(destination);
      return;
    }
    const conflicts = findShortcutConflicts(snapshot, capture.action, binding,
      capture.mode === "replace" ? capture.previousBinding! : undefined);
    if (conflicts.length > 0 && (conflicts.length !== 1 || !conflicts[0].reassignable)) {
      setCaptureConflict(translateShortcutLabel(conflicts[0].definition, tr, locale)); return;
    }
    const makeUpdate = (accelerator: string): ShortcutBindingUpdate => capture.mode === "replace"
      ? { type: "replace", previousAccelerator: capture.previousBinding!, accelerator }
      : { type: capture.mode, accelerator };
    const finalizeUpdate = (accelerator: string) => {
      const hasDesktopChecker = isDesktop() && typeof desktop()?.shortcuts?.checkConflicts === "function";
      if (!hasDesktopChecker) {
        applyShortcutUpdate(capture.action, makeUpdate(accelerator));
        cancelCapture(true);
        return;
      }
      void checkDesktopShortcutConflicts(capture.action, accelerator, capture.previousBinding, capture.mode).then((conflictLabel) => {
        if (!isCurrent()) return;
        if (conflictLabel === false) {
          setRowError({ action: capture.action, message: formatMessage({ id: "settings.keyboardShortcuts.updateError" }) });
          return;
        }
        if (conflictLabel) {
          setCaptureConflict(conflictLabel);
          setRowError({ action: capture.action, message: tr("已用于“{v0}”。", { v0: conflictLabel }) });
          pushToast(
            locale === "en-US"
              ? `Shortcut conflicts with "${conflictLabel}" and was reverted.`
              : `快捷键与“${conflictLabel}”冲突，已自动回滚。`,
            "warning",
            4500,
          );
          return;
        }
        applyShortcutUpdate(capture.action, makeUpdate(accelerator));
        cancelCapture(true);
      });
    };
    if (conflicts.length === 1) {
      const conflict = conflicts[0];
      setRecording(null);
      const shortcutLabel = formatShortcutForDisplay(conflict.binding);
      const titleTemplate = tr("重新分配 {v0}", { v0: "{shortcut}" }).split("{shortcut}");
      void showConfirm({ title: tr("重新分配 {v0}", { v0: shortcutLabel }),
        titleContent: <span className="settings-shortcut-reassignment-title">{titleTemplate[0]}<kbd>{shortcutLabel}</kbd>{titleTemplate[1]}</span>,
        initialFocus: "cancel", message: <dl className="settings-shortcut-reassignment"><dt>{formatMessage({ id: "settings.keyboardShortcuts.reassignShortcut.from" })}</dt><dd>{translateShortcutLabel(conflict.definition, tr, locale)}</dd><dt>{formatMessage({ id: "settings.keyboardShortcuts.reassignShortcut.to" })}</dt><dd>{destination}</dd></dl>,
        confirmLabel: tr("重新分配"), cancelLabel: tr("取消") }).then(confirmed => {
        if (!isCurrent()) return;
        const applied = confirmed ? applyShortcutUpdate(capture.action, makeUpdate(conflict.binding)) : false;
        setCaptureConflict(null);
        focusRestore.current = { action: capture.action, binding: applied ? conflict.binding : capture.previousBinding };
        setFocusRequest(request => request + 1);
      });
      return;
    }
    finalizeUpdate(binding);
  };
  const captureKey = (event: ReactKeyboardEvent<HTMLInputElement>, capture: ShortcutCapture) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) { cancelCapture(true); return; }
    const binding = shortcutFromEvent(event.nativeEvent);
    if (!binding) return;
    const revision = ++captureRevision.current;
    if (pendingChord.current !== null) { commitCapture(`${pendingChord.current} ${binding}`, capture, revision); return; }
    if (!allowsShortcutSequences(capture.action) || binding.includes("+")) { commitCapture(binding, capture, revision); return; }
    pendingChord.current = binding;
    setPendingLabel(`${formatShortcutForDisplay(binding)} …`);
    captureTimer.current = setTimeout(() => commitCapture(binding, capture, revision), 1000);
  };
  const resetActionBinding = (action: ShortcutActionId) => {
    const current = useAppStore.getState();
    const custom = Object.fromEntries(SETTINGS_SHORTCUT_DEFINITIONS.map(shortcut => [shortcut.id,
      current.shortcutKeymap.some(entry => entry.command === shortcut.id) ? current.shortcutBindings[shortcut.id] : []])) as typeof bindings;
    for (const binding of defaults[action]) {
      const conflict = findShortcutConflicts(custom, action, binding).find(conflict => conflict.definition.id !== action);
      if (conflict) { setRowError({ action, message: tr("已用于“{v0}”。", { v0: translateShortcutLabel(conflict.definition, tr, locale) }) }); return; }
    }
    applyShortcutUpdate(action, { type: "reset" });
  };

  const performReset = async (): Promise<string | null> => {
    setSavingPreferences(true); cancelCapture();
    setRowError(null);
    let resetNumber = false;
    try {
      // 305503.svoa awaits the saved Send behavior before touching number routing or bindings.
      try {
        await writeSendShortcut("enter");
      } catch (error) {
        return error instanceof Error && error.message ? error.message : formatMessage({
          id: "settings.keyboardShortcuts.resetAllError",
          defaultMessage: locale === "zh-CN" ? "重置键盘快捷键失败" : "Failed to reset keyboard shortcuts",
        });
      }
      if (desktopEnv && preferences && preferences.primaryNumberShortcutTarget !== "tabs") {
        try {
          await update({ primaryNumberShortcutTarget: "tabs" }, { silent: true, rethrow: true });
          resetNumber = true;
        } catch (error) {
          console.error("Failed to reset primary number shortcut target:", error);
          const message = tr("未能重置数字快捷键偏好，所有快捷键未变更。请重试。");
          pushToast(message, "error");
          return message;
        }
      }
      const bindingResult = resetShortcutBindings();
      if (!bindingResult.ok) {
        console.error("Failed to reset shortcut bindings:", bindingResult.error);
        const message = resetNumber
          ? tr("部分快捷键设置未能恢复（自定义快捷键未能写入存储），请释放存储空间后重试。")
          : persistFailedMessage;
        pushToast(message, "error");
        return message;
      }
      if (desktopEnv && preferences) {
        try {
          await update({ externalBrowserLinkShortcut: "primary" }, { silent: true, rethrow: true });
        } catch (error) {
          console.error("Failed to reset external browser link shortcut:", error);
          const message = tr("部分快捷键设置未能恢复（网页链接打开快捷键未保存），请重试。");
          pushToast(message, "error");
          return message;
        }
      }
      setNumberPrefError(null);
      if (voiceDictationMode !== "hold") setWorkbenchPreferences({ voiceDictationMode: "hold" });
      return null;
    } finally { setSavingPreferences(false); }
  };

  // DialogService owns a separate root. A retry must see any successful writes
  // (or a peer window's changes) since the confirmation was first opened.
  const currentReset = useRef(performReset);
  useLayoutEffect(() => { currentReset.current = performReset; });
  const reset = async () => {
    await showConfirm({
      title: formatMessage({ id: "settings.keyboardShortcuts.resetAllConfirm.title" }),
      message: formatMessage({ id: "settings.keyboardShortcuts.resetAllConfirm.description" }),
      confirmLabel: formatMessage({ id: "settings.keyboardShortcuts.resetAllConfirm.confirm" }),
      danger: true,
      onConfirm: () => currentReset.current(),
    });
  };
  const resetAction = <button type="button" className="settings-action-button settings-shortcut-reset" disabled={sendPending}
    onClick={() => void reset()}>{formatMessage({ id: "settings.keyboardShortcuts.resetAll" })}</button>;
  const externalPreference = showExternalPreference && (readOnly
    ? <ShortcutSummary label={externalTitle} description={externalDescription} keys={selectedExternal ? [selectedExternal.label] : []} />
    : <div className="settings-row settings-shortcut-row settings-shortcut-external-row"
    id={externalSetting.settingId} data-settings-search-entry={externalSetting.settingId} tabIndex={-1}>
    <div className="settings-row-copy">
      <div className="settings-row-title">{externalTitle}</div>
      <div id={externalDescriptionId} className="settings-row-description">{externalDescription}
        {externalPrefError && <span className="settings-shortcut-row-error" role="alert">{externalPrefError}</span>}
      </div>
    </div>
    <div className="settings-shortcut-bindings settings-shortcut-external-control">
      <SelectMenu ariaLabel={externalTitle} ariaDescribedBy={externalDescriptionId} itemRole="menuitemradio"
        className="settings-select settings-select-regular settings-shortcut-external-select" align="end"
        sideOffset={4} popoverMargin={1} menuMaxHeight="viewport" popoverClassName="settings-shortcut-external-menu"
        disabled={!active || !preferences || savingPreferences || pendingKeys?.has("externalBrowserLinkShortcut")}
        value={preferences?.externalBrowserLinkShortcut ?? "primary"}
        onValueChange={value => void saveExternal(value as ExternalBrowserLinkShortcut)}>
        {externalChoices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
      </SelectMenu>
    </div>
  </div>);

  const sections = SHORTCUT_SECTIONS.filter(({ key }) => availableGroups.has(key))
    .map(({ key, titleId }) => ({ id: key, label: formatMessage({ id: titleId }) }));
  const groupTabs = [{ id: "all" as const, label: formatMessage({ id: "settings.keyboardShortcuts.sectionFilters.all" }) }, ...sections];
  const dictationPreference = showDictationModePreference && (
    <div className="settings-row settings-shortcut-preference settings-shortcut-dictation-row" data-testid="shortcuts-behavior-presets-card">
      <div className="settings-row-copy">
        <div className="settings-row-title">{copy.dictationMode}</div>
        <div className="settings-row-description">{copy.dictationModeDescription}</div>
      </div>
      <SelectMenu
        ariaLabel={copy.dictationMode}
        className="settings-select settings-select-regular"
        align="end"
        menuWidth={240}
        disabled={!active || savingPreferences}
        value={voiceDictationMode}
        onValueChange={(value) => setWorkbenchPreferences({ voiceDictationMode: value as VoiceDictationMode })}
      >
        <option value="hold">{locale === "en-US" ? "Hold to dictate" : "按住听写"}</option>
        <option value="tap">{locale === "en-US" ? "Single tap toggle" : "单击开关"}</option>
      </SelectMenu>
    </div>
  );
  const sendPreference = showSendPreference && (readOnly
    ? <ShortcutSummary label={sendTitle} description={sendDescription} keys={[sendDisabled
      ? formatMessage({ id: "settings.keyboardShortcuts.send.disabled" }) : sendChoices.find(choice => choice.id === sendShortcut)!.label]} />
    : <div className="settings-row settings-shortcut-send-row">
    <div className="settings-row-copy">
      <div className="settings-row-title">{sendTitle}</div>
      <div className="settings-row-description">{sendDescription}</div>
    </div>
    <div className="settings-row-control">
      <SelectMenu ariaLabel={sendTitle} className="settings-select settings-select-regular"
        itemRole="menuitem" align="end" menuWidth={232} sideOffset={4} popoverMargin={1} menuMaxHeight="viewport" popoverClassName="settings-send-shortcut-menu"
        value={sendDisabled ? "off" : sendShortcut}
        selectedLabel={sendDisabled ? formatMessage({ id: "settings.keyboardShortcuts.send.disabled" }) : undefined}
        disabled={sendPending} onValueChange={value => void selectSendShortcut(value as SendShortcut)}>
        {sendChoices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
      </SelectMenu>
    </div>
  </div>);
  const renderShortcut = (shortcut: typeof shortcuts[number]) => {
    const customSend = shortcut.id === "composerSubmit";
    const actionBindings = visibleBindings(shortcut.id);
    if (readOnly) return <ShortcutSummary key={shortcut.id} action={shortcut.id} label={shortcut.label}
      description={shortcut.description} keys={actionBindings.map(formatShortcutForDisplay)} />;
    const sourceLabels = customSend || usesSourceShortcutCopy(shortcut);
    const clearLabel = sourceLabels
      ? formatMessage({ id: "settings.hotkeySetter.clearAriaLabel", defaultMessage: locale === "zh-CN" ? "清除“{hotkeyName}”的快捷键" : "Clear shortcut for {hotkeyName}" }, { hotkeyName: shortcut.label })
      : tr("删除 {v0} 快捷键", { v0: shortcut.label });
    const slots = recording?.action === shortcut.id && recording.mode === "append" ? [...actionBindings, ""] : actionBindings.length ? actionBindings : [""];
    const firstDifference = actionBindings.findIndex((binding, index) => binding !== defaults[shortcut.id][index]);
    const resetIndex = firstDifference === -1 ? 0 : firstDifference;
    return <div key={shortcut.id} className="settings-row settings-shortcut-row" data-shortcut-id={shortcut.id}
      id={shortcut.settingId} data-settings-search-entry={shortcut.settingId} tabIndex={-1}>
      <div className="settings-row-copy">
        <div className="settings-row-title">{shortcut.label}</div>
        {shortcut.description !== shortcut.label && <div className="settings-row-description">{shortcut.description}</div>}
        {rowError?.action === shortcut.id && <span className="settings-shortcut-row-error" role="alert">{rowError.message}</span>}
      </div>
      <div className="settings-shortcut-bindings">{slots.map((binding, index) => {
        const capturing = recording?.action === shortcut.id && (recording.mode === "append" ? index === actionBindings.length : recording.previousBinding === (binding || null));
        const pencilKey = `${shortcut.id}:${binding}`;
        return <div className="settings-shortcut-slot" key={binding || "unassigned"} data-capturing={capturing || undefined}>
          {capturing ? <><div className="settings-shortcut-capture-controls"><input autoFocus readOnly className="settings-shortcut-capture" aria-label={sourceLabels
            ? formatMessage({ id: "settings.keyboardShortcuts.captureAriaLabel", defaultMessage: locale === "zh-CN" ? "为 {commandTitle} 录入快捷键" : "Shortcut capture for {commandTitle}" }, { commandTitle: shortcut.label })
            : tr("编辑 {v0}", { v0: shortcut.label })}
            data-shortcut-recording={active ? "true" : undefined} value={pendingLabel || (sourceLabels ? formatMessage({ id: "settings.hotkeySetter.capturePrompt" }) : tr("请按快捷键"))} aria-invalid={captureConflict !== null || undefined}
            aria-describedby={captureConflict ? `${shortcut.id}-capture-conflict` : undefined} onKeyDown={event => captureKey(event, recording!)} onBlur={() => cancelCapture()} />
            <button type="button" className="settings-action-button settings-shortcut-cancel" onMouseDown={event => event.preventDefault()} onClick={() => cancelCapture(true)}>{tr("取消")}</button></div>
            {captureConflict && <span className="settings-shortcut-capture-conflict" id={`${shortcut.id}-capture-conflict`}>{tr("已用于“{v0}”。", { v0: captureConflict })}</span>}</>
            : <><div className="settings-shortcut-key-value"><kbd data-unassigned={!binding}>{formatShortcutForDisplay(binding) || tr("未分配")}</kbd>
              <ShortcutPencil binding={binding} label={shortcut.label} sourceLabels={sourceLabels} disabled={!active || savingPreferences}
                buttonRef={button => { if (button) pencilRefs.current.set(pencilKey, button); else pencilRefs.current.delete(pencilKey); }}
                onStart={mode => {
                  ++captureRevision.current;
                  clearPendingChord(); setRecording({ action: shortcut.id, mode, previousBinding: binding || null });
                  setCaptureConflict(null); setRowError(null);
                }} /></div>
              <div className="settings-shortcut-slot-actions">{binding && <Tip content={clearLabel}><button type="button" className="settings-shortcut-delete" aria-label={clearLabel} disabled={!active || savingPreferences}
                onClick={() => applyShortcutUpdate(shortcut.id, customSend && actionBindings.length === 1
                  ? { type: "reset" } : { type: "remove", accelerator: binding })}><SettingsHotkeySourceIcon icon="trash" /></button></Tip>}
                {!customSend && customized.includes(shortcut.id) && index === resetIndex && <button type="button" className="settings-shortcut-binding" title={tr("恢复默认快捷键")} aria-label={tr("恢复 {v0} 默认快捷键", { v0: shortcut.label })} disabled={!active || savingPreferences}
                  onClick={() => resetActionBinding(shortcut.id)}><SettingsHotkeySourceIcon icon="reset" /></button>}</div></>}
        </div>;
      })}</div>
    </div>;
  };
  const noMatches = readOnly
    ? <div className="mc-shortcuts-help-empty" role="status">{formatMessage({ id: "settings.keyboardShortcuts.noMatches" })}</div>
    : <div className="settings-empty-inline">{formatMessage({ id: "settings.keyboardShortcuts.noMatches" })}</div>;
  const results = sections.map(({ id, label }) => {
    if (effectiveGroupFilter !== "all" && id !== effectiveGroupFilter) return null;
    const grouped = id === "navigation" && desktopEnv;
    const visible = shortcuts.filter(row => row.section === id && !(grouped && numberShortcutGroup(row.id)));
    const rows = visible.map(renderShortcut);
    if (grouped) {
      const commands = sectionShortcuts.filter(row => !!numberShortcutGroup(row.id));
      const groupRows = NUMBER_SHORTCUT_GROUPS.flatMap(group => {
        const members = commands.filter(row => numberShortcutGroup(row.id) === group);
        if (!members.length) return [];
        const matching = members.filter(matchesShortcutRow);
        const title = formatMessage({ id: "settings.keyboardShortcuts.numberGroups." + group.id });
        const description = formatMessage({ id: "settings.keyboardShortcuts.numberGroups." + group.id + ".description" });
        if (!matching.length && (byKeystrokes || ![title, description].some(matchesText))) return [];
        const expanded = !!trimmedQuery && !!matching.length;
        const unavailable = group.commandIds.flatMap((command, i) => customized.includes(command) || bindings[command].length
          ? [] : [formatShortcutForDisplay(numberShortcutBinding(group, i + 1, primary))]);
        const direct = members.some(row => row.settingId === targetId);
        return [<NumberShortcutRow key={expanded ? group.id + "-search" : group.id} defaultExpanded={expanded || direct}
          group={group} title={title} description={description} primary={primary} unavailable={unavailable}
          custom={group.commandIds.some(command => customized.includes(command))}
          disabled={!active || !preferences || savingPreferences || !!pendingKeys?.has("primaryNumberShortcutTarget")}
          error={numberPrefError === group.id} onSelect={readOnly ? undefined : saveNumberPreset}>
          {(matching.length ? matching : members).map(renderShortcut)}
        </NumberShortcutRow>];
      });
      if (commands.length) {
        const index = visible.filter(row => row.rank < commands[0].rank).length;
        rows.splice(index, 0, ...groupRows);
      }
    }
    const first = id === "thread" && sendPreference;
    const last = id === "browser" ? externalPreference : id === "voice" ? dictationPreference : null;
    const empty = !first && !rows.length && !last;
    if (empty && effectiveGroupFilter === "all") return null;
    return <section key={id} className={readOnly ? undefined : "settings-group"} data-shortcut-section={id}>
      {readOnly ? <h3>{label}</h3> : <h2 className="settings-group-title">{label}</h2>}
      <div className={readOnly ? "mc-shortcuts-help-card" : "settings-card settings-shortcuts-card"}>
        {first}
        {rows}
        {last}
        {empty && noMatches}
      </div>
    </section>;
  }).filter(Boolean);

  return <>
    {!readOnly && toolbarHost && active && showReset && createPortal(resetAction, toolbarHost)}
    <section className={readOnly ? "settings-shortcuts" : "settings-group settings-shortcuts"}>
      <div className="settings-shortcut-controls">
        <div className={readOnly ? "settings-shortcut-search mc-shortcuts-help-search" : "settings-shortcut-search"} data-shortcut-recording={active && byKeystrokes ? "true" : undefined}>
          <SettingsHotkeySourceIcon icon="search" size={18} />
          <input ref={searchRef} autoFocus={readOnly} type="text" autoComplete="off" value={query} readOnly={byKeystrokes}
            onChange={event => setQuery(event.currentTarget.value)}
            placeholder={formatMessage({ id: byKeystrokes ? "settings.keyboardShortcuts.keystrokeSearch.placeholder" : "settings.keyboardShortcuts.search.placeholder" })}
            aria-label={byKeystrokes
              ? formatMessage({ id: "settings.keyboardShortcuts.keystrokeSearch.ariaLabel", defaultMessage: locale === "zh-CN" ? "捕获搜索快捷键" : "Keystroke search capture" })
              : formatMessage({ id: "settings.keyboardShortcuts.search.ariaLabel", defaultMessage: locale === "zh-CN" ? "搜索键盘快捷键" : "Search keyboard shortcuts" })}
            onKeyDown={event => {
              if (!byKeystrokes) {
                if (event.key === "Escape" && !event.defaultPrevented && query && !isImeComposingEvent(event)) {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }
                return;
              }
              if (isImeComposingEvent(event) || event.repeat) return;
              event.preventDefault(); event.stopPropagation();
              if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) { setQuery(""); setByKeystrokes(false); return; }
              const chord = shortcutFromEvent(event.nativeEvent);
              if (!chord) return;
              const label = formatShortcutForDisplay(chord), candidate = query ? `${query} ${label}` : label;
              setQuery(query && sectionShortcuts.some(shortcut => visibleBindings(shortcut.id).some(binding => matchesLabel(formatShortcutForDisplay(binding), candidate))) ? candidate : label);
            }} />
          {query && !byKeystrokes && <button type="button" className="settings-shortcut-clear"
            aria-label={formatMessage({ id: "skills.pageSearchInput.clear", defaultMessage: locale === "zh-CN" ? "清空搜索" : "Clear search" })}
            onClick={() => { setQuery(""); searchRef.current!.focus(); }}><SettingsHotkeySourceIcon icon="clear" /></button>}
          <Tip content={tr("按键搜索")}><button type="button" className="settings-shortcut-search-action" aria-label={tr("按键搜索")}
            aria-pressed={byKeystrokes} onMouseDown={event => event.preventDefault()}
            onClick={() => { cancelCapture(); setQuery(""); setByKeystrokes(!byKeystrokes); searchRef.current!.focus(); }}><SettingsHotkeySourceIcon icon="record" size={18} /></button></Tip>
        </div>
        <div role="group" aria-label={formatMessage({ id: "settings.keyboardShortcuts.sectionFilters.label" })} className="settings-shortcut-category-pills">
          {groupTabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={effectiveGroupFilter === tab.id}
              data-testid={`shortcuts-group-tab-${tab.id}`}
              className="settings-shortcut-category-pill"
              data-active={effectiveGroupFilter === tab.id}
              onClick={() => setGroupFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>
      {readOnly ? <div ref={dialogResults} className="mc-shortcuts-help-list">
        {results.length ? results : <div className="mc-shortcuts-help-card">{noMatches}</div>}
      </div> : results.length ? results : <div className="settings-card">{noMatches}</div>}
    </section>
  </>;
};
