import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { z } from "zod";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { reducedMotionFor } from "../stores/shared-helpers";
import { EditorPreferencesSettings } from "./EditorPreferencesSettings";
import { AppearanceColors, AppearanceWindowCapabilitiesProvider, useAppearanceTranslucency } from "./AppearanceColors";
import { AppearanceFontCatalogProvider } from "./AppearanceFonts";
import { Tip } from "../components/Tooltip";
import { SelectMenu } from "../components/SelectMenu";
import { AppearanceModePreview } from "./AppearanceModePreview";
import { hasAdvancedThemeChanges } from "../lib/appearance-themes";
import { pushToast } from "./ToastContainer";
import { desktop, type DesktopPreferencesPatch, type DockIconPreviews } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { APPEARANCE_SETTING_IDS } from "./settings-search";
import "./AppearancePlatform.css";

const searchAnchor = (id: string) => ({ id, "data-settings-search-entry": id, tabIndex: -1 });

const onRadioGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
  if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (current + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + buttons.length) % buttons.length;
  buttons[next].focus(); buttons[next].click();
};
const THEMES = [{ id: "system", label: "系统" }, { id: "light", label: "浅色" }, { id: "dark", label: "深色" }] as const;
// Desktop 49173, 950469.01942da596.js sS → w → IrJv.g, dsv6 options.
const HIGH_CONTRAST_OPTIONS = [
  { id: "system", labelId: "settings.accessibility.highContrast.system", label: "系统" },
  { id: "on", labelId: "settings.accessibility.highContrast.on", label: "开启" },
  { id: "off", labelId: "settings.accessibility.highContrast.off", label: "关闭" },
] as const;

function AppearanceFontSizeInput({ value, min, max, label, onCommit }: {
  value: number; min: number; max: number; label: string; onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<{ savedValue: number; value: string } | null>(null);
  const pointerValue = useRef<string | null>(null);
  useEffect(() => {
    setDraft(current => current && current.savedValue !== value ? null : current);
  }, [value]);
  const displayValue = draft !== null && draft.savedValue === value ? draft.value : String(value);
  const commit = (input: HTMLInputElement) => {
    setDraft(null);
    const parsed = z.number().min(min).max(max).safeParse(Number.parseFloat(input.value));
    if (parsed.success && parsed.data !== value) onCommit(parsed.data);
  };
  return <input className="appearance-font-size-input" type="number" min={min} max={max} step={1}
    aria-label={label} value={displayValue}
    onChange={event => setDraft({ savedValue: value, value: event.currentTarget.value })}
    onPointerDown={event => { pointerValue.current = event.currentTarget.value; }}
    onPointerUp={event => {
      if (pointerValue.current !== null && pointerValue.current !== event.currentTarget.value) commit(event.currentTarget);
      pointerValue.current = null;
    }}
    onBlur={event => commit(event.currentTarget)}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") { event.preventDefault(); commit(event.currentTarget); }
    }} />;
}

function AppearanceSettings({ active }: { active: boolean }) {
  const { t, formatMessage, locale } = useI18n();
  const themeMode = useAppStore(state => state.themeMode), resolved = useAppStore(state => state.resolvedTheme);
  const themes = useAppStore(state => state.appearanceThemes);
  const textScale = useAppStore(state => state.textScale), codeScale = useAppStore(state => state.codeTextScale), codeBase = useAppStore(state => state.codeFontBase);
  const motion = useAppStore(state => state.reducedMotionPreference), localPointer = useAppStore(state => state.pointerCursors), markers = useAppStore(state => state.diffMarkerStyle);
  const localHighContrast = useAppStore(state => state.highContrastPreference);
  const workbenchPreferences = useAppStore(state => state.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore(state => state.setWorkbenchPreferences);
  const supportsTranslucency = useAppearanceTranslucency();
  const api = desktop(), macOS = api?.platformInfo.platform === "darwin";
  const { preferences, update } = useDesktopPreferences();
  const desktopPointerCursors = Boolean(api?.preferences);
  const desktopHighContrast = Boolean(api?.preferences);
  const highContrastPreference = desktopHighContrast ? preferences?.highContrast ?? "system" : localHighContrast;
  const contrastDescriptionId = useId();
  const contrastLabel = formatMessage({ id: "settings.accessibility.highContrast.label", defaultMessage: "High contrast mode" });
  const highContrastSaveError = () => formatMessage({ id: "settings.accessibility.saveError", defaultMessage: "Couldn’t save accessibility setting" });
  const setHighContrastPreference = async (next: "system" | "on" | "off") => {
    if (!desktopHighContrast) {
      useAppStore.getState().setHighContrastPreference(next);
      if (useAppStore.getState().highContrastPreference !== next) pushToast(highContrastSaveError(), "error");
      return;
    }
    if (!await update({ highContrast: next }, { silent: true, optimistic: true })) {
      pushToast(highContrastSaveError(), "error");
    }
  };
  const pointer = desktopPointerCursors ? preferences?.usePointerCursors ?? false : localPointer;
  const setPointerCursors = async () => {
    if (!desktopPointerCursors) {
      useAppStore.getState().setPointerCursors(!pointer);
      if (useAppStore.getState().pointerCursors !== !pointer) pushToast(t("未能保存指针光标偏好设置"), "error");
      return;
    }
    if (!await update({ usePointerCursors: !pointer }, { silent: true, optimistic: true })) {
      pushToast(t("未能保存指针光标偏好设置"), "error");
    }
  };
  const desktopSpellCheck = Boolean(api?.preferences);
  const spellCheck = desktopSpellCheck ? preferences?.composerSpellCheck ?? true : workbenchPreferences.composerSpellCheck;
  const setSpellCheck = async () => {
    if (!desktopSpellCheck) { setWorkbenchPreferences({ composerSpellCheck: !spellCheck }); return; }
    if (!await update({ composerSpellCheck: !spellCheck }, { silent: true, optimistic: true })) {
      pushToast(t("未能保存拼写检查偏好设置"), "error");
    }
  };
  const [dockIconPreviews, setDockIconPreviews] = useState<DockIconPreviews | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  useEffect(() => {
    if (!api || !macOS) return;
    let current = true;
    void api.preferences.getDockIconPreviews().then(previews => {
      if (current) setDockIconPreviews(previews);
    }, error => {
      if (current) pushToast(t("Dock 图标读取失败：{error}", { error: error instanceof Error ? error.message : String(error) }), "error");
    });
    return () => { current = false; };
  }, [api, macOS, t]);
  const [separateModes, setSeparateModes] = useState(false);
  const modeRevision = useRef(0);
  const variants = separateModes ? ["light", "dark"] as const : [resolved];
  const advancedThemeChanged = (["light", "dark"] as const).some(variant =>
    hasAdvancedThemeChanges(variant, themes[variant], supportsTranslucency));
  // Desktop 49173, 950469.tL / tO: accessibility contrast (w → f.Ai)
  // is independent of both advanced theme resets.
  const platformReset: DesktopPreferencesPatch = preferences ? {
    ...(macOS && dockIconPreviews && preferences.dockIconPreference !== "app-default" ? { dockIconPreference: "app-default" } : {}),
    ...(macOS && !preferences.useFontSmoothing ? { useFontSmoothing: true } : {}),
    ...(pointer ? { usePointerCursors: false } : {}),
    ...(!spellCheck ? { composerSpellCheck: true } : {}),
  } : {};
  const platformChanged = Object.keys(platformReset).length > 0;
  const workbenchAppearanceChanged = workbenchPreferences.fullWidthPages || workbenchPreferences.smartPunctuation;
  const canReset = separateModes || textScale !== 1 || codeScale * codeBase !== 12 || motion !== "system" || pointer || markers !== "color" || advancedThemeChanged || platformChanged || workbenchAppearanceChanged || !spellCheck;
  const reset = async () => {
    setResetting(true);
    setResetError(null);
    setSeparateModes(false);
    const localReset = async () => { useAppStore.getState().resetAdvancedAppearance(supportsTranslucency); };
    try {
      const [localResult, platformResult] = await Promise.allSettled([
        localReset(),
        ...(platformChanged ? [update(platformReset, { silent: true, rethrow: true })] : []),
      ]);
      const localFailed = localResult.status === "rejected";
      const platformFailed = platformResult?.status === "rejected";
      if (localFailed) console.error("Failed to reset local appearance settings:", localResult.reason);
      if (platformFailed) console.error("Failed to reset platform appearance settings:", platformResult.reason);
      if (localFailed || platformFailed) {
        const message = formatMessage({ id: "settings.appearance.resetError", defaultMessage: "Some appearance settings could not be reset. Try again." });
        setResetError(message);
        pushToast(message, "error");
      }
    } finally { setResetting(false); }
  };
  return <>
    <section className="settings-group settings-appearance-theme">
      <h3 className="settings-group-title">{t("视觉风格")}</h3>
      <div className="settings-appearance-theme-content"><div className="settings-card"><div className="settings-row settings-row-nested settings-mode-row">
        <div className="settings-row-copy"><div className="settings-row-title">{t("颜色模式")}</div><div className="settings-row-description">{t("使用浅色或深色模式，或跟随系统设置")}</div></div>
        <div className="settings-row-control"><div className="settings-theme-grid" role="radiogroup" aria-label={t("应用主题")} onKeyDown={onRadioGroupKeyDown}>
          {THEMES.map(({ id, label }) => <Tip key={id} content={t(label)}><button type="button" className="settings-theme-card" data-theme-preview={id}
            data-active={String(themeMode === id)} role="radio" aria-checked={themeMode === id} tabIndex={themeMode === id ? 0 : -1} aria-label={t(label)}
            onClick={() => {
              const state = useAppStore.getState();
              const revision = ++modeRevision.current;
              const apply = () => {
                if (revision !== modeRevision.current) return;
                state.setThemeMode(id);
                if (useAppStore.getState().themeMode !== id) {
                  pushToast(formatMessage({ id: "settings.appearance.mode.saveError",
                    defaultMessage: locale === "zh-CN" ? "未能保存颜色模式。请重试。" : "Couldn’t save color mode. Try again." }), "error");
                }
              };
              if (!reducedMotionFor(state.reducedMotionPreference) && typeof document.startViewTransition === "function") {
                document.startViewTransition(apply);
              } else apply();
            }}>
            <span className="settings-theme-preview" aria-hidden="true"><AppearanceModePreview mode={id} /></span>
          </button></Tip>)}
        </div></div>
      </div>
        <div className="settings-row appearance-high-contrast-row" {...searchAnchor(APPEARANCE_SETTING_IDS.highContrast)}>
          <div className="settings-row-copy">
            <div className="settings-row-title">{contrastLabel}</div>
            <div className="settings-row-description" id={contrastDescriptionId}>{formatMessage({ id: "settings.accessibility.highContrast.description", defaultMessage: "Make muted text, icons, and controls easier to see" })}</div>
          </div>
          <div className="settings-row-control">
            <SelectMenu className="settings-select settings-select-regular" ariaLabel={contrastLabel} ariaDescribedBy={contrastDescriptionId}
              itemRole="menuitemradio" triggerChevron="regular" popoverClassName="settings-general-radio-menu" align="end"
              sideOffset={4} popoverMargin={1} menuMaxHeight="viewport"
              value={highContrastPreference} disabled={!active || desktopHighContrast && !preferences}
              onValueChange={value => {
                const choice = HIGH_CONTRAST_OPTIONS.find(item => item.id === value);
                if (choice && choice.id !== highContrastPreference) void setHighContrastPreference(choice.id);
              }}>
              {HIGH_CONTRAST_OPTIONS.map(item => <option key={item.id} value={item.id}>
                {formatMessage({ id: item.labelId, defaultMessage: item.label })}
              </option>)}
            </SelectMenu>
          </div>
        </div>
        <div className="settings-appearance-theme-variants">
          {variants.map(variant => <AppearanceColors key={variant} variant={variant} separateModes={separateModes} active={active} />)}
        </div>
      </div></div>
    </section>
    <EditorPreferencesSettings canReset={canReset} resetting={resetting} onReset={reset}>
      <section className="settings-group"><div className="settings-card">
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("界面字号")}</div><div className="settings-row-description">{t("调整 MiniCode 的基础字号")}</div></div>
          <span className="settings-row-control"><AppearanceFontSizeInput label={t("界面字号")} min={11} max={16} value={Number((14 * textScale).toFixed(12))} onCommit={value => useAppStore.getState().setTextScale(value / 14)} /><span className="appearance-font-size-unit">px</span></span></div>
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("代码字体大小")}</div><div className="settings-row-description">{t("调整聊天和差异视图中代码使用的基础字号")}</div></div>
          <span className="settings-row-control"><AppearanceFontSizeInput label={t("代码字体大小")} min={8} max={24} value={Number((codeBase * codeScale).toFixed(12))} onCommit={value => useAppStore.getState().setCodeTextScale(value / codeBase)} /><span className="appearance-font-size-unit">px</span></span></div>
      </div></section>
      <section className="settings-group"><div className="settings-card">
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("减少动态效果")}</div><div className="settings-row-description">{t("减少动画效果或匹配系统设置")}</div></div>
          <div className="appearance-segmented" role="radiogroup" aria-label={t("减少动态效果")} onKeyDown={onRadioGroupKeyDown}>
            {([{ id: "system", label: t("系统") }, { id: "on", label: t("减少动态效果开启") }, { id: "off", label: t("减少动态效果关闭") }] as const).map(item => <button type="button" key={item.id} role="radio" aria-checked={motion === item.id}
              tabIndex={motion === item.id ? 0 : -1} onClick={() => useAppStore.getState().setReducedMotionPreference(item.id)}>{item.label}</button>)}
          </div>
        </div>
        <div className="settings-row" {...searchAnchor(APPEARANCE_SETTING_IDS.separateModes)}><div className="settings-row-copy"><div className="settings-row-title">{t("分别设置浅色和深色模式")}</div><div className="settings-row-description">{t("分别选择各自的主题、颜色和字体")}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={t("分别设置浅色和深色模式")} aria-checked={separateModes} data-active={separateModes} onClick={() => setSeparateModes(!separateModes)}><span /></button>
        </div>
      </div></section>
      {variants.map(variant => <AppearanceColors advanced key={variant} variant={variant} separateModes={separateModes} active={active} />)}
      <section className="settings-group"><div className="settings-card">
        <div className="settings-row" {...searchAnchor(APPEARANCE_SETTING_IDS.diffMarkers)}><div className="settings-row-copy"><div className="settings-row-title">{t("差异标记")}</div><div className="settings-row-description">{t("使用颜色或 +/- 标记显示更改")}</div></div>
          <div className="appearance-segmented" role="radiogroup" aria-label={t("差异标记")} onKeyDown={onRadioGroupKeyDown}>
            {([{ id: "color", label: t("颜色") }, { id: "symbols", label: "+/-" }] as const).map(item => <button key={item.id} type="button" role="radio" aria-checked={markers === item.id} tabIndex={markers === item.id ? 0 : -1}
              onClick={() => useAppStore.getState().setDiffMarkerStyle(item.id)}>{item.label}</button>)}
          </div>
        </div>
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("使用指针光标")}</div><div className="settings-row-description">{t("悬停交互元素时切换为指针光标")}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={t("使用指针光标")} aria-checked={pointer} data-active={pointer} disabled={!active || desktopPointerCursors && !preferences}
            onClick={() => { void setPointerCursors(); }}><span /></button>
        </div>
        <div className="settings-row" {...searchAnchor(APPEARANCE_SETTING_IDS.spellCheck)}><div className="settings-row-copy"><div className="settings-row-title">{t("拼写检查")}</div><div className="settings-row-description">{t("输入时自动为拼写错误的单词添加下划线")}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={t("拼写检查")} aria-checked={spellCheck} data-active={spellCheck} disabled={!active || desktopSpellCheck && !preferences}
            onClick={() => { void setSpellCheck(); }}><span /></button>
        </div>
        {macOS && preferences && dockIconPreviews && <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("Dock 图标")}</div><div className="settings-row-description">{t("选择应用在 Dock 中使用的图标")}</div></div>
          <div className="appearance-dock-icons" role="radiogroup" aria-label={t("Dock 图标")}>
            <label className="appearance-dock-icon"><input type="radio" name="dock-icon" aria-label={t("使用 MiniCode 默认 Dock 图标")} checked={preferences.dockIconPreference === "app-default"}
              onChange={() => { void update({ dockIconPreference: "app-default" }); }} /><span aria-hidden="true"><img alt="" src={dockIconPreviews.appDefault} /></span></label>
            <label className="appearance-dock-icon"><input type="radio" name="dock-icon" aria-label={t("使用 MiniCode 系统 Dock 图标")} checked={preferences.dockIconPreference === "minicode-system"}
              onChange={() => { void update({ dockIconPreference: "minicode-system" }); }} /><span aria-hidden="true"><picture><source media="(prefers-color-scheme: dark)" srcSet={dockIconPreviews.minicodeDark} /><img alt="" src={dockIconPreviews.minicodeLight} /></picture></span></label>
          </div>
        </div>}
        {macOS && preferences && <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("字体平滑")}</div><div className="settings-row-description">{t("使用 macOS 原生字体抗锯齿")}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={t("字体平滑")} aria-checked={preferences.useFontSmoothing} data-active={preferences.useFontSmoothing}
            onClick={() => { void update({ useFontSmoothing: !preferences.useFontSmoothing }); }}><span /></button>
        </div>}
        <div className="settings-row" {...searchAnchor("appearance-pages-full-width")}><div className="settings-row-copy"><div className="settings-row-title">{formatMessage({ id: "codex.space.page.settings.fullWidth.label", defaultMessage: "Full width pages" })}</div><div className="settings-row-description">{t("扩展聊天与内容区域宽度以铺满可用窗口")}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "codex.space.page.settings.fullWidth.label", defaultMessage: "Full width pages" })} aria-checked={workbenchPreferences.fullWidthPages} data-active={workbenchPreferences.fullWidthPages}
            onClick={() => setWorkbenchPreferences({ fullWidthPages: !workbenchPreferences.fullWidthPages })}><span /></button>
        </div>
        <div className="settings-row" {...searchAnchor("appearance-pages-smart-punctuation")}><div className="settings-row-copy"><div className="settings-row-title">{t("智能标点")}</div><div className="settings-row-description">{t("在长文本阅读与写作时启用智能标点排版")}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={t("智能标点")} aria-checked={workbenchPreferences.smartPunctuation} data-active={workbenchPreferences.smartPunctuation}
            onClick={() => setWorkbenchPreferences({ smartPunctuation: !workbenchPreferences.smartPunctuation })}><span /></button>
        </div>
      </div></section>
      {resetError && <p role="alert" className="settings-inline-error">{resetError}</p>}
    </EditorPreferencesSettings>
  </>;
}

export const AppearanceTab = ({ active = true }: { active?: boolean }) => <AppearanceFontCatalogProvider><AppearanceWindowCapabilitiesProvider><AppearanceSettings active={active} /></AppearanceWindowCapabilitiesProvider></AppearanceFontCatalogProvider>;
