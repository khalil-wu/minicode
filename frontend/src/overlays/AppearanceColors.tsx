import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { HexColorPicker } from "react-colorful";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { colorInputDraft, completeColorInput, defaultAppearanceColors, effectiveAppearanceColors, type AppearanceColorRole, type AppearanceVariant } from "../lib/appearance-colors";
import { defaultThemePreferences } from "../lib/appearance-themes";
import { pushToast } from "./ToastContainer";
import { AppearanceThemeSharing } from "./AppearanceThemeSharing";
import { AppearanceCodeThemePicker } from "./AppearanceCodeThemePicker";
import { AppearanceFonts } from "./AppearanceFonts";
import { AppearanceAccentPicker } from "./AppearanceAccentPicker";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { isSettingsNavigationTarget } from "./settings-control-owner";
import { useAppearanceTranslucency } from "./appearance-window-capabilities";
export { AppearanceWindowCapabilitiesProvider, useAppearanceTranslucency } from "./appearance-window-capabilities";
import "./AppearanceColors.css";

// Source: installed Codex LnMb.eY, nzx4 and YLKE. See NOTICE.source-appearance-color-control.
function ColorControl({ label, value, onChange, active }: { label: string; value: string; onChange: (value: string) => void; active: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const id = useId();
  const activeRef = useRef(active);
  activeRef.current = active;
  const close = (discardDraft = true) => { setOpen(false); if (discardDraft) setDraft(null); };
  useEffect(() => { if (!active) close(false); }, [active]);

  useEffect(() => {
    if (!open || !active) return;
    const outside = (event: PointerEvent) => {
      const path = event.composedPath();
      if (!path.includes(root.current!) && !path.includes(popover.current!)) close(!isSettingsNavigationTarget(event.target));
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open, active]);

  useLayoutEffect(() => {
    if (!open || !active) return;
    const place = () => {
      const anchor = trigger.current!.getBoundingClientRect();
      const panel = popover.current!.getBoundingClientRect();
      const below = anchor.bottom + 5;
      const top = below + panel.height <= window.innerHeight - 6 ? below : anchor.top - panel.height - 5;
      setPosition({ left: Math.max(6, Math.min(anchor.right - panel.width, window.innerWidth - panel.width - 6)), top: Math.max(6, top) });
    };
    place();
    // YLKE PopoverContentNonModal mounts a looping FocusScope and focuses its
    // first tabbable control. The two TCPo sliders are the content tab stops.
    popover.current!.querySelector<HTMLElement>('[role="slider"]')!.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open, active]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (isImeComposingEvent(event)) {
      if (open && event.key === "Escape") event.stopPropagation();
      return;
    }
    if (open && !event.defaultPrevented && event.key === "Tab" && !event.shiftKey && document.activeElement === trigger.current) {
      const firstSlider = popover.current?.querySelector<HTMLElement>('[role="slider"]');
      if (firstSlider) {
        event.preventDefault(); event.stopPropagation();
        firstSlider.focus();
      }
      return;
    }
    if (open && !event.defaultPrevented && event.key === "Tab" && popover.current?.contains(document.activeElement)) {
      const sliders = [...popover.current.querySelectorAll<HTMLElement>('[role="slider"]')];
      if (sliders.length > 0) {
        event.preventDefault(); event.stopPropagation();
        const next = sliders.indexOf(document.activeElement as HTMLElement) + (event.shiftKey ? -1 : 1);
        sliders[(next + sliders.length) % sliders.length].focus();
      }
      return;
    }
    if (event.key !== "Escape" || !open || event.defaultPrevented) return;
    event.preventDefault(); event.stopPropagation();
    close(); trigger.current?.focus({ preventScroll: true });
  };

  return <div ref={root} className="appearance-color-control" data-editing={draft !== null ? "true" : undefined} onKeyDown={onKeyDown} onBlur={event => {
    if (open && active && !root.current!.contains(event.relatedTarget) && !popover.current!.contains(event.relatedTarget)) close(!isSettingsNavigationTarget(event.relatedTarget));
  }}>
    <button ref={trigger} type="button" className="appearance-color-trigger"
      aria-label={t("选择{color}", { color: label })} aria-expanded={open} aria-controls={open ? id : undefined}
      aria-haspopup="dialog" onClick={() => { setOpen(!open); if (open) setDraft(null); }}><span className="sr-only">{label}</span></button>
    <span className="appearance-color-swatch" aria-hidden="true" style={{ backgroundColor: value }} />
    <input aria-label={label} type="text" value={(draft ?? value).toUpperCase()} spellCheck={false}
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()} onBlur={event => {
        if (activeRef.current && !isSettingsNavigationTarget(event.relatedTarget)) setDraft(null);
      }}
      onChange={event => {
        const next = colorInputDraft(event.target.value);
        const complete = completeColorInput(next);
        if (complete === null) { setDraft(next); return; }
        setDraft(null); onChange(complete);
      }} />
    {active && open && createPortal(<div ref={popover} id={id} role="dialog" aria-label={label}
      className="appearance-color-popover" style={position} onKeyDown={onKeyDown}>
      <HexColorPicker color={value} onChange={color => { setDraft(null); onChange(color); }} />
    </div>, document.body)}
  </div>;
}

const roles = [
  { role: "accent", label: "强调色", description: "设置高亮显示和选中控件的颜色", input: "{variant}强调色" },
  { role: "surface", label: "背景", description: "设置应用内容的背景颜色", input: "{variant}背景颜色" },
  { role: "ink", label: "前景", description: "选择主要文本颜色", input: "{variant}前景颜色" },
] as const satisfies readonly { role: AppearanceColorRole; label: string; description: string; input: string }[];

export function AppearanceColors({ advanced = false, variant: requestedVariant, separateModes = false, active = true }: { advanced?: boolean; variant?: AppearanceVariant; separateModes?: boolean; active?: boolean } = {}) {
  const { t, locale, formatMessage } = useI18n();
  const resolved = useAppStore(state => state.resolvedTheme);
  const titleId = useId();
  const variant = requestedVariant || resolved;
  const colors = useAppStore(state => state.appearanceColors);
  const setAppearanceColor = useAppStore(state => state.setAppearanceColor);
  const selection = useAppStore(state => state.appearanceThemes[variant]);
  const setCodeThemeId = useAppStore(state => state.setCodeThemeId);
  const importTheme = useAppStore(state => state.importAppearanceTheme);
  const patchPreferences = useAppStore(state => state.patchAppearanceTheme);
  const effective = colors[variant] ?? (variant === resolved ? effectiveAppearanceColors() : defaultAppearanceColors[variant]);
  const codeThemeId = selection?.codeThemeId ?? "codex";
  const { accentSource, contrast, opaqueWindows, semanticColors } = selection ?? defaultThemePreferences(variant);
  const fonts = selection?.fonts;
  const snapshot = { codeThemeId, theme: { accentSource, contrast, opaqueWindows, semanticColors, fonts, ...effective } };
  const variantLabel = t(variant === "light" ? "浅色" : "深色");
  const supportsTranslucency = useAppearanceTranslucency();
  // 49173 950469.eH distinguishes the account picker from its custom color input.
  const customAccentLabel = variant === "light"
    ? formatMessage({ id: "settings.appearance.chatGptAccent.lightCustom",
      defaultMessage: locale === "zh-CN" ? "浅色模式下的自定义强调色" : "Light custom accent color" })
    : formatMessage({ id: "settings.appearance.chatGptAccent.darkCustom",
      defaultMessage: locale === "zh-CN" ? "深色自定义强调色" : "Dark custom accent color" });
  const setColor = (role: AppearanceColorRole, value: string) => {
    try {
      setAppearanceColor(variant, role, value);
    } catch {
      pushToast(role === "accent"
        ? formatMessage({ id: "settings.appearance.chatGptAccent.updateError",
          defaultMessage: locale === "zh-CN" ? "无法更新强调色" : "Could not update accent color" })
        : formatMessage({ id: "settings.general.appearance.codeTheme.applyError", defaultMessage: "Could not apply theme" }), "error");
    }
  };
  const patchTheme = (patch: { contrast?: number; opaqueWindows?: boolean }) => {
    void patchPreferences(variant, patch).catch(error => {
      pushToast(t("主题更新失败：{v0}", { v0: String(error) }), "error");
    });
  };
  const resetToDefaultAccent = () => {
    const defaults = defaultThemePreferences(variant);
    const baseColors = defaultAppearanceColors[variant];
    const hasCustomSurfaceOrInk = effective.surface !== baseColors.surface || effective.ink !== baseColors.ink;
    const hasCustomThemePrefs = codeThemeId !== "codex"
      || contrast !== defaults.contrast
      || opaqueWindows !== defaults.opaqueWindows
      || semanticColors.diffAdded !== defaults.semanticColors.diffAdded
      || semanticColors.diffRemoved !== defaults.semanticColors.diffRemoved
      || semanticColors.skill !== defaults.semanticColors.skill
      || Boolean(fonts?.ui || fonts?.content || fonts?.code || fonts?.uiFace || fonts?.contentFace || fonts?.codeFace);
    if (!hasCustomSurfaceOrInk && !hasCustomThemePrefs) {
      void setCodeThemeId(variant, "codex").catch(error => {
        pushToast(t("主题更新失败：{v0}", { v0: String(error) }), "error");
      });
      return;
    }
    void importTheme(variant, {
      codeThemeId,
      theme: { accentSource: "chatgpt", contrast, opaqueWindows, semanticColors, fonts, ...effective, accent: baseColors.accent },
    }).catch(error => {
      pushToast(t("主题更新失败：{v0}", { v0: String(error) }), "error");
    });
  };
  if (advanced) return <section className="settings-group">{separateModes && <h3 className="settings-group-title">{t("{variant}主题", { variant: variantLabel })}</h3>}<div className="settings-card settings-appearance-colors-advanced">
      <AppearanceFonts advanced variant={variant} fonts={fonts} onChange={next => patchPreferences(variant, { fonts: next })} active={active} />
      {supportsTranslucency && <div className="settings-row settings-row-compact">
        <div className="settings-row-copy"><div className="settings-row-title">{formatMessage({ id: "settings.general.appearance.chromeTheme.translucentSidebar.short", defaultMessage: "Translucent sidebar" })}</div><div className="settings-row-description">{locale === "en-US" ? "Let the background show through the sidebar" : "让背景透过侧边栏显示"}</div></div>
        <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch"
          aria-label={formatMessage({ id: "settings.general.appearance.chromeTheme.translucentSidebar", defaultMessage: "{variant} translucent sidebar" }, { variant: variantLabel })} aria-checked={!opaqueWindows}
          data-active={String(!opaqueWindows)} onClick={() => patchTheme({ opaqueWindows: !opaqueWindows })}><span /></button></div>
      </div>}
      <div className="settings-row settings-row-compact">
        <div className="settings-row-copy"><div className="settings-row-title">{t("对比度")}</div><div className="settings-row-description">{locale === "en-US" ? "Adjust contrast for text and controls against the background" : "调整文字和控件与背景的对比度"}</div></div>
        <div className="settings-row-control"><div className="appearance-contrast-control">
          <input className="appearance-contrast-slider cursor-pointer" type="range" min={0} max={100} step={1} value={contrast}
            aria-label={formatMessage({ id: "settings.general.appearance.chromeTheme.contrast", defaultMessage: "{variant} contrast" }, { variant: variantLabel })}
            style={{ background: `linear-gradient(90deg, color-mix(in srgb, ${effective.accent} 35%, ${effective.surface}) 0%, ${effective.accent} 32%, ${effective.accent} 100%)` }}
            onChange={event => patchTheme({ contrast: Number(event.target.value) })} />
          <span className="appearance-contrast-value">{contrast}</span>
        </div></div>
      </div>
  </div></section>;
  return <section className="settings-card settings-appearance-colors" aria-labelledby={titleId}>
    <div className="settings-row settings-row-nested appearance-theme-heading"><div className="settings-row-copy"><h2 id={titleId} className="settings-row-title">{separateModes ? t("{variant}主题", { variant: variantLabel }) : t("主题")}</h2><div className="settings-row-description">{t("先选择一个预设，再调整其颜色和字体")}</div></div><div className="settings-row-control appearance-theme-heading-controls">
      <AppearanceThemeSharing key={variant} variant={variant} snapshot={snapshot} onImport={importTheme} active={active} />
      <AppearanceCodeThemePicker variant={variant} colors={effective} value={codeThemeId} onSelect={id => setCodeThemeId(variant, id)} active={active} />
    </div></div>
    {roles.map(({ role, label, description, input }) => <div className="settings-row settings-row-compact" key={role}>
      <div className="settings-row-copy"><div className="settings-row-title">{t(label)}</div><div className="settings-row-description">{t(description)}</div></div>
      <div className="settings-row-control">
        {role === "accent" && <AppearanceAccentPicker variant={variant} accentSource={accentSource} onDefaultSelect={resetToDefaultAccent} onCustomSelect={() => setColor("accent", effective.accent)} active={active} />}
        {(role !== "accent" || accentSource !== "chatgpt") && <ColorControl key={`${variant}:${role}`} label={role === "accent"
          ? customAccentLabel
          : t(input, { variant: variantLabel })}
          value={effective[role]} onChange={value => setColor(role, value)} active={active} />}
      </div>
    </div>)}
    <AppearanceFonts variant={variant} fonts={fonts} onChange={next => patchPreferences(variant, { fonts: next })} active={active} />

  </section>;
}
