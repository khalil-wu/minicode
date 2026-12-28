import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "../lib/icons";
import { CopyDocument, DownloadIcon } from "../lib/codex-source-icons";
import { copyText } from "../lib/clipboard";
import { canImportThemeString, exportThemeString, parseThemeString, type CodeThemeAppearance } from "../lib/theme-sharing";
import type { AppearanceVariant } from "../lib/appearance-colors";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { GoalLoadingIcon } from "../composer/goal-source-icons";
import { useI18n } from "../i18n";
import { pushToast } from "./ToastContainer";
import "./AppearanceThemeSharing.css";

function ThemeImportLoadingIndicator() {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => synchronizeVisibleSpin(element.current!), []);
  return (
    <span
      ref={element}
      className="appearance-theme-import-spinner animate-spin"
      data-loading-indicator=""
      aria-hidden="true"
    >
      <GoalLoadingIcon size={12} />
    </span>
  );
}

export interface AppearanceThemeSharingProps {
  variant: AppearanceVariant;
  snapshot: CodeThemeAppearance;
  onImport: (variant: AppearanceVariant, snapshot: CodeThemeAppearance) => boolean | Promise<boolean>;
  active?: boolean;
}

function ThemeImportDialog({ variant, exampleValue, onClose, onSubmit, trigger, value, onValueChange, pending }: {
  variant: AppearanceVariant;
  exampleValue: string;
  onClose: () => void;
  onSubmit: () => Promise<void>;
  trigger: RefObject<HTMLButtonElement>;
  value: string;
  onValueChange: (value: string) => void;
  pending: boolean;
}) {
  const { t, formatMessage } = useI18n();
  const dialog = useFocusTrap(true, trigger);
  useWorkbenchFocusGuard(true);
  const variantLabel = t(variant === "light" ? "浅色" : "深色");
  const valid = canImportThemeString(value, variant);

  return createPortal(<div className="appearance-theme-import-backdrop" onPointerDown={event => {
    if (event.target === event.currentTarget && !pending) onClose();
  }}>
    <div ref={dialog} className="appearance-theme-import-dialog" role="dialog" aria-modal="true" aria-label={t("导入主题")}
      tabIndex={-1} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key !== "Escape") return;
        event.preventDefault(); event.stopPropagation(); if (!pending) onClose();
      }}>
      <form onSubmit={event => {
        event.preventDefault();
        if (valid && !pending) {
          dialog.current?.focus({ preventScroll: true });
          void onSubmit();
        }
      }}>
        <div className="appearance-theme-import-heading">
          <h2>{t("导入主题")}</h2>
          {!pending && <button type="button" className="appearance-theme-share-button" aria-label={t("关闭")} onClick={onClose}><X size={18} /></button>}
        </div>
        <input type="text" className="appearance-theme-import-input" aria-label={formatMessage({ id: "settings.general.appearance.chromeTheme.import.dialog.ariaLabel", defaultMessage: "{variant} theme share string" }, { variant: variantLabel })}
          autoFocus spellCheck={false} disabled={pending} placeholder={exampleValue} value={value} onChange={event => onValueChange(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }} />
        <div className="appearance-theme-import-actions">
          <button type="button" className="appearance-theme-import-cancel" disabled={pending} onClick={onClose}>{t("取消")}</button>
          <button type="submit" className="appearance-theme-import-submit" disabled={!valid || pending} aria-busy={pending}>
            {pending && <ThemeImportLoadingIndicator />}
            <span>{t("导入主题")}</span>
          </button>
        </div>
      </form>
    </div>
  </div>, document.body);
}

/** Import dialog and copy action per variant. */
export function AppearanceThemeSharing({ variant, snapshot, onImport, active = true }: AppearanceThemeSharingProps) {
  const { t, formatMessage } = useI18n();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  useEffect(() => { if (!active) setOpen(false); }, [active]);
  const trigger = useRef<HTMLButtonElement>(null);
  const variantLabel = t(variant === "light" ? "浅色" : "深色");
  const importLabel = t("导入{variant}主题", { variant: variantLabel });
  const copyLabel = t("复制{variant}主题", { variant: variantLabel });
  const exampleValue = exportThemeString(snapshot, variant);
  const close = () => { setOpen(false); setValue(""); };
  // The import value and its in-flight write live outside the modal: hiding a
  // retained settings page retires only the portal, not that state.
  const submit = async () => {
    setPending(true);
    let committed: boolean;
    try {
      committed = await onImport(variant, parseThemeString(value, variant));
    } catch (error) {
      console.error("Theme import failed", error);
      pushToast(formatMessage({ id: "settings.general.appearance.chromeTheme.import.error", defaultMessage: "Couldn’t import {variant} theme" }, { variant: variantLabel }), "error");
      return;
    } finally { setPending(false); }
    if (!committed) {
      pushToast(t("主题已更改，未导入{variant}主题。", { variant: variantLabel }), "info");
      return;
    }
    close();
    pushToast(formatMessage({ id: "settings.general.appearance.chromeTheme.import.success", defaultMessage: "{variant} theme imported" }, { variant: variantLabel }), "success");
  };
  return <div className="appearance-theme-sharing">
    <button ref={trigger} type="button" className="appearance-theme-share-button" aria-label={importLabel} title={importLabel}
      onClick={() => setOpen(true)}><DownloadIcon size={16} aria-hidden="true" /></button>
    <button type="button" className="appearance-theme-share-button" aria-label={copyLabel} title={copyLabel}
      onClick={() => { void copyText(exampleValue, t("{variant}主题", { variant: variantLabel }), t("已复制{variant}主题", { variant: variantLabel })); }}><CopyDocument size={16} aria-hidden="true" /></button>
    {active && open && <ThemeImportDialog key={variant} variant={variant} exampleValue={exampleValue} onClose={close} onSubmit={submit}
      value={value} onValueChange={setValue} pending={pending} trigger={trigger} />}
  </div>;
}
