import { AppLanguageBridge, useI18n } from "../i18n";
import { createRoot } from "react-dom/client";
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { GoalLoadingIcon } from "../composer/goal-source-icons";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import "./DialogService.css";

function DialogConfirmLoadingIndicator() {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => synchronizeVisibleSpin(element.current!), []);
  return (
    <span
      ref={element}
      className="mc-dialog-btn-spinner animate-spin"
      data-loading-indicator=""
      aria-hidden="true"
    >
      <GoalLoadingIcon size={12} />
    </span>
  );
}

const isImeComposing = (e: KeyboardEvent<HTMLElement>): boolean =>
  Boolean(
    e.nativeEvent.isComposing
    || (e as unknown as { isComposing?: boolean }).isComposing
    || e.keyCode === 229
    || e.nativeEvent.keyCode === 229
    || e.key === "Process",
  );

interface ConfirmOptions {
  variant?: "priority-archive" | "thread-archive" | "thread-delete" | "messages-permission";
  pendingLabel?: string;
  title?: string;
  titleContent?: ReactNode;
  message: ReactNode;
  preview?: ReactNode;
  titleIcon?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  dismissLabel?: string;
  cancelDisabled?: boolean;
  danger?: boolean;
  initialFocus?: "cancel" | "confirm" | "dismiss";
  subscribe?: (listener: () => void) => () => void;
  /** A missing owner invalidates the live confirmation. */
  resolveOptions?: () => ConfirmOptions | null;
  onConfirm?: () => Promise<string | false | null | void> | string | false | null | void;
}

interface PromptOptions {
  title?: string;
  message: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  allowEmpty?: boolean;
}

interface AlertOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
}

/**
 * Each dialog owns a root on the body. Unmounting restores the opener's focus
 * before the caller receives the result.
 */
export function mountDialog<Result>(render: (finish: (result: Result) => void) => ReactNode): Promise<Result> {
  return new Promise((resolve) => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const finish = (result: Result) => {
      root.unmount();
      container.remove();
      resolve(result);
    };
    root.render(<AppLanguageBridge>{render(finish)}</AppLanguageBridge>);
  });
}

export function showConfirm(options: ConfirmOptions): Promise<boolean> {
  return mountDialog<boolean>(finish => <ConfirmDialog {...options} onResult={finish} />);
}

/** A secondary action is distinct from closing the dialog. */
export function showChoice(options: ConfirmOptions): Promise<boolean | null> {
  return mountDialog<boolean | null>(finish => <ConfirmDialog {...options} onResult={finish} onDismiss={() => finish(null)} />);
}

export function showAlert(options: AlertOptions): Promise<void> {
  return mountDialog<void>(finish => <AlertDialog {...options} onClose={() => finish()} />);
}

export function showPrompt(options: PromptOptions): Promise<string | null> {
  return mountDialog<string | null>(finish => <PromptDialog {...options} onResult={finish} />);
}

// --- Dialog Components ---

const Backdrop = ({ children, label, wide, variant, onDismiss }: {
  children: ReactNode; label: string; wide?: boolean; variant?: ConfirmOptions["variant"]; onDismiss: () => void;
}) => {
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  return (
    <div
      role="presentation"
      className="mc-dialog-backdrop mc-service-dialog-backdrop"
      onClick={onDismiss}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className="mc-dialog-panel mc-service-dialog-panel"
        data-confirm-variant={variant}
        data-wide={wide ? "true" : undefined}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          if (isImeComposing(e)) {
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          onDismiss();
        }}
      >
        {children}
      </div>
    </div>
  );
};

const ConfirmDialog = ({
  subscribe,
  resolveOptions,
  onResult,
  onDismiss,
  ...initialOptions
}: ConfirmOptions & { onResult: (ok: boolean) => void; onDismiss?: () => void }) => {
  const { t: tr } = useI18n();
  const [liveOptions, setLiveOptions] = useState<ConfirmOptions>(initialOptions);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const dismissButtonRef = useRef<HTMLButtonElement>(null);
  const previousDangerRef = useRef(Boolean(liveOptions.danger));

  useEffect(() => () => { mountedRef.current = false; }, []);

  useEffect(() => {
    if (!subscribe || !resolveOptions) return;
    const sync = () => {
      const options = resolveOptions();
      if (options) setLiveOptions(options);
      else queueMicrotask(() => {
        // The owner can disappear during a React commit in the main root.
        if (mountedRef.current && !pendingRef.current) onResult(false);
      });
    };
    sync();
    return subscribe(sync);
  }, [subscribe, resolveOptions, onResult]);

  useEffect(() => {
    const dangerNow = Boolean(liveOptions.danger);
    if (dangerNow && !previousDangerRef.current && !liveOptions.cancelDisabled && liveOptions.initialFocus !== "confirm") {
      (dismissButtonRef.current ?? cancelButtonRef.current)?.focus({ preventScroll: true });
    }
    previousDangerRef.current = dangerNow;
  }, [liveOptions.danger, liveOptions.cancelDisabled, liveOptions.initialFocus]);

  const {
    variant,
    pendingLabel,
    title,
    titleContent,
    message,
    preview,
    titleIcon,
    confirmLabel,
    cancelLabel,
    dismissLabel,
    cancelDisabled,
    danger,
    initialFocus = danger || variant === "priority-archive" ? "cancel" : "confirm",
    onConfirm,
  } = liveOptions;

  const handleDismiss = () => {
    if (pendingRef.current) return;
    if (onDismiss) onDismiss();
    else onResult(false);
  };

  const handleCancel = () => {
    if (pendingRef.current) return;
    onResult(false);
  };

  const handleConfirm = () => {
    if (pendingRef.current) return;
    if (resolveOptions) {
      const latest = resolveOptions();
      if (!latest) {
        onResult(false);
        return;
      }
      if (!danger && latest.danger) {
        setLiveOptions(latest);
        return;
      }
    }
    if (!onConfirm) {
      onResult(true);
      return;
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    void Promise.resolve()
      .then(() => onConfirm())
      .then(
        (failure) => {
          pendingRef.current = false;
          if (!mountedRef.current) return;
          setPending(false);
          if (failure === false) return;
          if (typeof failure === "string" && failure.trim()) {
            setError(failure);
            return;
          }
          onResult(true);
        },
        (err) => {
          pendingRef.current = false;
          if (!mountedRef.current) return;
          setPending(false);
          setError(err instanceof Error && err.message ? err.message : String(err));
        },
      );
  };

  return (
    <Backdrop label={title || tr("确认操作")} variant={variant} onDismiss={handleDismiss}>
      {title && <div className="mc-service-dialog-title">{titleIcon}{titleContent ?? title}</div>}
      <div className="mc-service-dialog-message">{message}</div>
      {preview && <div className="mc-service-dialog-preview">{preview}</div>}
      {error && <div className="mc-service-dialog-error" role="alert">{error}</div>}
      <div className="mc-service-dialog-actions">
        {onDismiss && dismissLabel && <button
          ref={dismissButtonRef}
          type="button"
          className="mc-dialog-btn"
          data-variant="ghost"
          disabled={pending}
          onClick={handleDismiss}
          autoFocus={initialFocus === "dismiss"}
        >
          {dismissLabel}
        </button>}
        <button
          ref={cancelButtonRef}
          type="button"
          className="mc-dialog-btn"
          data-variant="ghost"
          disabled={cancelDisabled || pending}
          onClick={handleCancel}
          autoFocus={initialFocus === "cancel" && !cancelDisabled}
        >
          {cancelLabel ?? tr("取消")}
        </button>
        <button
          type="button"
          className="mc-dialog-btn"
          data-variant={danger || variant === "priority-archive" || variant === "thread-archive" ? "danger" : "primary"}
          disabled={pending}
          data-archive-confirm-button={variant === "thread-archive" || undefined}
          aria-busy={pending || undefined}
          onClick={handleConfirm}
          autoFocus={initialFocus === "confirm"}
        >
          {pending && !pendingLabel && <DialogConfirmLoadingIndicator />}
          {pending && pendingLabel ? pendingLabel : confirmLabel ?? tr("确认")}
        </button>
      </div>
      {variant && <button type="button" className="mc-icon-btn" aria-label={tr("关闭对话框")} onClick={handleDismiss}>
        <SettingsHotkeySourceIcon icon="close" />
      </button>}
    </Backdrop>
  );
};

const AlertDialog = ({
  title,
  message,
  confirmLabel,
  onClose,
}: AlertOptions & { onClose: () => void }) => {
  const { t: tr } = useI18n();
  return (
    <Backdrop label={title || tr("提示")} onDismiss={onClose}>
      {title && <div className="mc-service-dialog-title">{title}</div>}
      <div className="mc-service-dialog-message">{message}</div>
      <div className="mc-service-dialog-actions">
        <button type="button" className="mc-dialog-btn" data-variant="primary" onClick={onClose} autoFocus>
          {confirmLabel ?? tr("确定")}
        </button>
      </div>
    </Backdrop>
  );
};

const PromptDialog = ({
  title,
  message,
  defaultValue = "",
  placeholder,
  confirmLabel,
  cancelLabel,
  allowEmpty = false,
  onResult,
}: PromptOptions & { onResult: (val: string | null) => void }) => {
  const { t: tr } = useI18n();
  const [value, setValue] = useState(defaultValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const submit = () => onResult(allowEmpty ? value : value || null);

  return (
    <Backdrop label={title || tr("需要输入")} wide onDismiss={() => onResult(null)}>
      {title && <div className="mc-service-dialog-title">{title}</div>}
      <div className="mc-service-dialog-message">{message}</div>
      <input
        ref={inputRef}
        type="text"
        aria-label={message || title || tr("需要输入")}
        className="mc-service-dialog-input"
        value={value}
        placeholder={placeholder}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          if (isImeComposing(e)) {
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          submit();
        }}
      />
      <div className="mc-service-dialog-actions">
        <button type="button" className="mc-dialog-btn" data-variant="ghost" onClick={() => onResult(null)}>
          {cancelLabel ?? tr("取消")}
        </button>
        <button type="button" className="mc-dialog-btn" data-variant="primary" onClick={submit}>
          {confirmLabel ?? tr("确定")}
        </button>
      </div>
    </Backdrop>
  );
};
