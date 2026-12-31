import { useEffect, useRef, useState, type CSSProperties } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { useI18n } from "../i18n";
import type { AppearanceColorValues, AppearanceVariant } from "../lib/appearance-colors";
import { CODE_THEME_CATALOG, codeThemesForVariant, loadCodeThemeSeed, type CodeThemeId } from "../lib/code-themes";
import { pushToast } from "./ToastContainer";
import "./AppearanceCodeThemePicker.css";

export interface AppearanceCodeThemePickerProps {
  variant: AppearanceVariant;
  colors: AppearanceColorValues;
  value: CodeThemeId;
  onSelect: (id: CodeThemeId) => Promise<void>;
  active?: boolean;
}

export function CodeThemePreview({ id, label, variant, colors }: {
  id: CodeThemeId;
  label: string;
  variant: AppearanceVariant;
  colors: AppearanceColorValues;
}) {
  const { t } = useI18n();
  const [seed, setSeed] = useState<AppearanceColorValues>();
  useEffect(() => {
    let current = true;
    setSeed(undefined);
    void loadCodeThemeSeed(id, variant).then(next => {
      if (current) setSeed(next);
    }).catch(error => {
      if (!current) return;
      console.error("Code theme preview load failed", error);
      pushToast(t("加载{theme}主题预览失败", { theme: label }), "error");
    });
    return () => { current = false; };
  }, [id, label, variant, t]);
  const preview = seed ?? colors;
  // The trigger previews the current edited colors; the menu previews each
  // candidate's seed. The menu is portalled outside the select.
  const style = {
    "--code-theme-preview-accent": preview.accent,
    "--code-theme-preview-surface": preview.surface,
    "--code-theme-preview-border": `color-mix(in srgb, ${preview.ink} 16%, ${preview.surface})`,
    "--code-theme-current-accent": colors.accent,
    "--code-theme-current-surface": colors.surface,
    "--code-theme-current-border": `color-mix(in srgb, ${colors.ink} 16%, ${colors.surface})`,
  } as CSSProperties;
  return <span className="appearance-code-theme-preview" data-theme-id={id} style={style} aria-hidden="true">Aa</span>;
}

/** Mode-compatible directory themes, previews and selection. */
export function AppearanceCodeThemePicker({ variant, colors, value, onSelect, active = true }: AppearanceCodeThemePickerProps) {
  const { t, formatMessage } = useI18n();
  const themes = codeThemesForVariant(variant);
  // 49173 o90R resolves the saved label globally and filters only the menu.
  const defaultTheme = themes.find(theme => theme.id === "codex")!;
  const selectedTheme = CODE_THEME_CATALOG.find(theme => theme.id === value) ?? defaultTheme;
  const [position, setPosition] = useState<{ x: number; y: number; keyboard: boolean } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selection = useRef(0);
  useEffect(() => () => { ++selection.current; }, [variant]);
  useEffect(() => { if (!active) setPosition(null); }, [active]);
  const variantLabel = t(variant === "light" ? "浅色" : "深色");
  const codeThemeLabel = formatMessage(
    { id: "settings.general.appearance.codeTheme", defaultMessage: "{variant} code theme" },
    { variant: variantLabel },
  );
  const open = (keyboard: boolean) => {
    const bounds = trigger.current!.getBoundingClientRect();
    setPosition({ x: bounds.right - 240, y: bounds.bottom + 4, keyboard });
  };
  const select = async (id: CodeThemeId) => {
    const revision = ++selection.current;
    try {
      await onSelect(id);
    } catch (error) {
      if (revision !== selection.current) return;
      console.error("Code theme selection failed", error);
      pushToast(formatMessage({ id: "settings.general.appearance.codeTheme.applyError", defaultMessage: "Could not apply theme" }), "error");
    }
  };

  // 49173 950469.e5 prevents the radio item's default dismissal for live preview.
  const themeItem = (theme: typeof themes[number]) => ({ label: theme.label, closeOnSelect: false,
    icon: <CodeThemePreview id={theme.id} label={theme.label} variant={variant} colors={colors} />,
    iconWidth: 24,
    checked: selectedTheme.id === theme.id, checkType: "radio" as const, onClick: () => { void select(theme.id); } });
  return <div className="mc-select-menu settings-select appearance-code-theme-picker" data-open={Boolean(position)}>
    <button ref={trigger} type="button" className="mc-select-trigger" aria-label={codeThemeLabel}
      aria-haspopup="menu" aria-expanded={Boolean(position)}
      onClick={event => position ? setPosition(null) : open(event.detail === 0)} onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        open(true);
      }}>
      <span className="mc-select-trigger-value">
        <CodeThemePreview id={selectedTheme.id} label={selectedTheme.label} variant={variant} colors={colors} />
        <span className="mc-select-trigger-label">{selectedTheme.label}</span>
      </span>
      <SettingsSourceIcon icon="chevronDown" size={14} />
    </button>
    {active && position && <ContextMenu position={position} anchor={trigger.current!} className="appearance-code-theme-menu" onClose={() => setPosition(null)} returnFocusTo={trigger.current!}
      align="end" menuFlyouts compactDropdown={position.keyboard ? "keyboard" : "pointer"} focusFirst={position.keyboard}
      ariaLabel={codeThemeLabel} items={[
        themeItem(defaultTheme),
        { label: t("Codex 主题"), iconWidth: 24, icon: <span className="appearance-code-theme-preview" aria-hidden="true" style={{
          "--code-theme-preview-accent": "var(--text-muted)", "--code-theme-preview-surface": colors.surface,
          "--code-theme-preview-border": `color-mix(in srgb, ${colors.ink} 16%, ${colors.surface})`,
        } as CSSProperties}>Aa</span>, submenuClassName: "appearance-code-theme-menu", submenuMaxHeight: 320, submenu: themes.filter(theme => theme.id !== "codex").map(themeItem) },
      ]} />}
  </div>;
}
