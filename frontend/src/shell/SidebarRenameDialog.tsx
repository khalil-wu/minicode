import { useEffect, useRef, useState, type FormEvent } from "react";
import type { MessageDescriptor } from "react-intl";
import { useI18n } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { mountDialog } from "../overlays/DialogService";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { CompactDialogClose, SidebarCompactDialog } from "./SidebarCompactDialog";
import "./SidebarRenameDialog.css";

export interface SidebarRenameDialogMessages {
  title: MessageDescriptor;
  subtitle: MessageDescriptor;
  placeholder: MessageDescriptor;
  ariaLabel: MessageDescriptor;
  submit: MessageDescriptor;
}

interface SidebarRenameDialogOptions {
  initialValue: string;
  requireNonEmpty: boolean;
  trimOnSave: boolean;
  messages: SidebarRenameDialogMessages;
  onSave: (value: string) => Promise<boolean | void> | boolean | void;
}

function SavingIndicator() {
  const element = useRef<HTMLSpanElement>(null);
  useEffect(() => synchronizeVisibleSpin(element.current!), []);
  return <span ref={element} className="mc-sidebar-rename-spinner animate-spin" data-loading-indicator="" aria-hidden="true">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" data-sidebar-rename-source-icon="uXmq"><path opacity=".3" d="M18 12C18 8.68629 15.3137 6 12 6C8.68629 6 6 8.68629 6 12C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12ZM20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12C4 7.58172 7.58172 4 12 4C16.4183 4 20 7.58172 20 12Z" fill="currentColor" /><path d="M12 4C16.4183 4 20 7.58172 20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12H6C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12C18 8.68629 15.3137 6 12 6V4Z" fill="currentColor" /></svg>
  </span>;
}

/** CjgN.p → gbnW.SidebarRenameDialog; section saves stay in the dialog. */
export function SidebarRenameDialog({ initialValue, requireNonEmpty, trimOnSave, messages, onSave, onClose }: SidebarRenameDialogOptions & { onClose: () => void }) {
  const { formatMessage } = useI18n();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const [value, setValue] = useState(initialValue);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const trimmed = value.trim();
  const invalid = requireNonEmpty && trimmed.length === 0;

  function focusName() {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }

  useEffect(() => {
    mountedRef.current = true;
    focusName();
    // xQ7M restores the last focused control when focus escapes the scope.
    // Leave any modal opened above this one in charge of its own focus.
    const keepFocus = ({ target, relatedTarget }: FocusEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || !(relatedTarget instanceof HTMLElement) || !dialog.contains(relatedTarget)) return;
      if (!(target instanceof Element) || dialog.contains(target) || target.closest('[role="dialog"], [role="alertdialog"]')) return;
      if (relatedTarget === inputRef.current) focusName();
      else relatedTarget.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", keepFocus);
    return () => {
      mountedRef.current = false;
      document.removeEventListener("focusin", keepFocus);
    };
  }, [dialogRef]);

  const close = () => { if (!pendingRef.current) onClose(); };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current || invalid) {
      focusName();
      return;
    }
    pendingRef.current = true;
    setSaving(true);
    setFailed(false);
    try {
      const result = await onSave(trimOnSave ? trimmed : value);
      if (result !== false) onClose();
    } catch {
      if (mountedRef.current) setFailed(true);
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  return <SidebarCompactDialog dialogRef={dialogRef} pendingRef={pendingRef} backdropClassName="mc-sidebar-rename-backdrop"
    title={formatMessage(messages.title)} subtitle={formatMessage(messages.subtitle)} onClose={close} onSubmit={submit}
    actions={<>
      <button type="button" className="mc-sidebar-compact-button" data-color="outline" disabled={saving} onClick={close}>{formatMessage({ id: "sidebarElectron.renameThreadDialogCancel" })}</button>
      <button type="submit" className="mc-sidebar-compact-button" data-color="primary" disabled={saving || invalid} aria-busy={saving || undefined}>
        {saving && <SavingIndicator />}{formatMessage(messages.submit)}
      </button>
    </>}
    closeButton={!saving && <CompactDialogClose buttonRef={closeRef} onClose={close} />}>
    <div className="mc-sidebar-compact-section mc-sidebar-rename-fields">
      <input ref={inputRef} className="mc-sidebar-rename-input" value={value} readOnly={saving} aria-invalid={invalid || undefined}
        onFocus={event => {
          // xQ7M selects the first input on Tab wrap and scope re-entry.
          const previous = event.relatedTarget;
          if (previous && (previous === closeRef.current || previous === dialogRef.current)) event.currentTarget.select();
        }}
        aria-label={formatMessage(messages.ariaLabel)} placeholder={formatMessage(messages.placeholder)} onChange={event => setValue(event.target.value)} />
      {failed && <div className="mc-sidebar-rename-error" role="alert">{formatMessage({ id: "sidebarElectron.renameThreadSaveFailed" })}</div>}
    </div>
  </SidebarCompactDialog>;
}

export function showSidebarRenameDialog(options: SidebarRenameDialogOptions): Promise<void> {
  return mountDialog<void>(finish => <SidebarRenameDialog {...options} key={options.initialValue} onClose={() => finish()} />);
}
