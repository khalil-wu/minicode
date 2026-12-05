import { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { CheckCircle2, CircleAlert, Info, TriangleAlert, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { GoalLoadingIcon } from "../composer/goal-source-icons";

export interface ToastOptions {
  id?: string;
  loading?: boolean;
  dismissible?: boolean;
}

export interface ToastItem {
  id: string;
  message: string;
  type: "info" | "success" | "warning" | "error";
  duration: number;
  createdAt: number;
  loading?: boolean;
  dismissible?: boolean;
  action?: { id: string; label: string; onClick: () => void };
}

export function ToastLoadingIndicator({ size = 14 }: { size?: number }) {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => synchronizeVisibleSpin(element.current!), []);
  return (
    <span ref={element} className="mc-loading-indicator animate-spin" data-loading-indicator="" aria-hidden="true">
      <GoalLoadingIcon size={size} />
    </span>
  );
}

const MAX_VISIBLE_TOASTS = 3;
const explicitToastIds = new WeakSet<ToastItem>();

function trimToastsKeepingActiveLoading(items: ToastItem[], next: ToastItem): ToastItem[] {
  let overflow = Math.max(0, items.length + 1 - MAX_VISIBLE_TOASTS);
  if (overflow === 0) return [...items, next];
  const dropIndices = new Set<number>();
  for (let i = 0; i < items.length && overflow > 0; i += 1) {
    const item = items[i];
    if (item.loading && item.dismissible === false) continue;
    dropIndices.add(i);
    overflow -= 1;
  }
  for (let i = 0; i < items.length && overflow > 0; i += 1) {
    if (dropIndices.has(i)) continue;
    dropIndices.add(i);
    overflow -= 1;
  }
  return [...items.filter((_item, idx) => !dropIndices.has(idx)), next];
}

let toastListeners: ((t: ToastItem) => void)[] = [];
let toastDismissListeners: ((id: string) => void)[] = [];

export const pushToast = (
  message: string,
  type: ToastItem["type"] = "info",
  duration?: number,
  action?: ToastItem["action"],
  options?: ToastOptions,
): string | null => {
  const text = message.trim();
  if (!text) return null;
  const createdAt = Date.now();
  const explicitId = options?.id ?? action?.id;
  const item: ToastItem = {
    id: explicitId ?? `t-${createdAt}-${Math.random().toString(36).slice(2, 5)}`,
    message: text,
    type,
    duration: duration ?? (type === "error" ? 6000 : type === "warning" ? 4500 : 2600),
    createdAt,
    loading: Boolean(options?.loading),
    dismissible: options?.dismissible ?? true,
    action,
  };
  if (explicitId) explicitToastIds.add(item);
  for (const fn of toastListeners) fn(item);
  return item.id;
};

export const dismissToast = (id: string | null | undefined): boolean => {
  const targetId = String(id || "").trim();
  if (!targetId) return false;
  for (const fn of toastDismissListeners) fn(targetId);
  return toastDismissListeners.length > 0;
};

const TYPE_COLORS: Record<ToastItem["type"], string> = {
  info: "var(--text-primary)",
  success: "var(--state-success)",
  warning: "var(--state-warning)",
  error: "var(--state-danger)",
};

const TYPE_ICONS: Record<ToastItem["type"], React.ReactNode> = {
  info: <Info size={16} />,
  success: <CheckCircle2 size={16} />,
  warning: <TriangleAlert size={16} />,
  error: <CircleAlert size={16} />,
};

export const ToastContainer = ({ placement = "top" }: { placement?: "top" | "bottom" }) => {
  const { t: tr, locale } = useI18n();
  const dismissLabel = locale === "en-US" ? "Dismiss notification" : tr("关闭通知");
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [exiting, setExiting] = useState<Set<string>>(new Set());
  const [hovered, setHovered] = useState<Set<string>>(new Set());
  const [documentHidden, setDocumentHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  const countdownRef = useRef(new Map<string, { remainingMs: number; startedAt: number | null }>());
  const exitingRef = useRef(new Set<string>());
  const exitTimersRef = useRef(new Map<string, number>());
  useEffect(() => () => {
    for (const timer of exitTimersRef.current.values()) window.clearTimeout(timer);
    exitTimersRef.current.clear();
    countdownRef.current.clear();
    exitingRef.current.clear();
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => setDocumentHidden(document.hidden);
    setDocumentHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  const dismiss = useCallback((id: string) => {
    if (exitingRef.current.has(id)) return;
    exitingRef.current.add(id);
    countdownRef.current.delete(id);
    setExiting((prev) => new Set(prev).add(id));
    const timer = window.setTimeout(() => {
      exitTimersRef.current.delete(id);
      exitingRef.current.delete(id);
      setHovered((prev) => { const next = new Set(prev); next.delete(id); return next; });
      setToasts((prev) => prev.filter((t) => t.id !== id));
      setExiting((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }, 200);
    exitTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const addHandler = (t: ToastItem) => {
      const pendingExit = exitTimersRef.current.get(t.id);
      if (pendingExit !== undefined) {
        window.clearTimeout(pendingExit);
        exitTimersRef.current.delete(t.id);
      }
      if (t.duration > 0) countdownRef.current.set(t.id, { remainingMs: t.duration, startedAt: null });
      else countdownRef.current.delete(t.id);
      exitingRef.current.delete(t.id);
      setExiting((prev) => {
        if (!prev.has(t.id)) return prev;
        const next = new Set(prev);
        next.delete(t.id);
        return next;
      });
      setHovered((prev) => {
        if (!prev.has(t.id)) return prev;
        const next = new Set(prev);
        next.delete(t.id);
        return next;
      });
      setToasts((prev) => {
        const useIdDedup = explicitToastIds.has(t) || prev.some((item) => item.id === t.id);
        const deduped = prev.filter((item) =>
          useIdDedup ? item.id !== t.id : item.message !== t.message || item.type !== t.type,
        );
        return trimToastsKeepingActiveLoading(deduped, t);
      });
    };
    const dismissHandler = (id: string) => dismiss(id);
    toastListeners.push(addHandler);
    toastDismissListeners.push(dismissHandler);
    return () => {
      toastListeners = toastListeners.filter((handler) => handler !== addHandler);
      toastDismissListeners = toastDismissListeners.filter((handler) => handler !== dismissHandler);
    };
  }, [dismiss]);

  // Auto-dismiss timers pause while the document is hidden or a toast is hovered,
  // settling elapsed visible time on pause and resuming only the remaining span.
  useEffect(() => {
    const now = Date.now();
    const activeIds = new Set(toasts.map((t) => t.id));
    for (const id of countdownRef.current.keys()) {
      if (!activeIds.has(id)) countdownRef.current.delete(id);
    }
    const timers: number[] = [];
    for (const t of toasts) {
      if (exiting.has(t.id) || !t.duration) continue;
      let entry = countdownRef.current.get(t.id);
      if (!entry) {
        entry = { remainingMs: t.duration, startedAt: null };
        countdownRef.current.set(t.id, entry);
      }
      if (entry.startedAt !== null) {
        entry.remainingMs = Math.max(0, entry.remainingMs - Math.max(0, now - entry.startedAt));
        entry.startedAt = null;
      }
      const isPaused = documentHidden || hovered.has(t.id);
      if (isPaused) continue;
      entry.startedAt = now;
      timers.push(window.setTimeout(() => dismiss(t.id), entry.remainingMs));
    }
    return () => timers.forEach(clearTimeout);
  }, [toasts, exiting, hovered, documentHidden, dismiss]);

  const setToastHovered = useCallback((id: string, isHovered: boolean) => {
    setHovered((prev) => {
      if (prev.has(id) === isHovered) return prev;
      const next = new Set(prev);
      if (isHovered) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div className="toast-container" aria-live="polite" aria-relevant="additions removals" style={placement === "bottom" ? { top: "auto", bottom: "max(12px, env(safe-area-inset-bottom))" } : undefined}>
      {toasts.map((t) => {
        const isPaused = documentHidden || hovered.has(t.id);
        return (
        <div
          key={t.id}
          className={`toast-card ${exiting.has(t.id) ? "toast-exit" : "toast-enter"}`}
          data-has-action={t.action ? "true" : undefined}
          data-loading={t.loading ? "true" : undefined}
          data-type={t.type}
          data-paused={isPaused ? "true" : undefined}
          role={t.type === "error" || t.type === "warning" ? "alert" : "status"}
          aria-live={t.type === "error" || t.type === "warning" ? "assertive" : "polite"}
          aria-atomic="true"
          style={{ "--toast-tone": TYPE_COLORS[t.type] } as React.CSSProperties}
          onMouseEnter={() => setToastHovered(t.id, true)}
          onMouseLeave={() => setToastHovered(t.id, false)}
        >
          <span className="toast-icon" aria-hidden="true">
            {t.loading ? <ToastLoadingIndicator size={14} /> : TYPE_ICONS[t.type]}
          </span>
          <span className="toast-message">{t.message}</span>
          {t.action && <button type="button" className="toast-action" onClick={() => { if (exitingRef.current.has(t.id)) return; dismiss(t.id); t.action!.onClick(); }}>{t.action.label}</button>}
          {t.dismissible !== false && (
            <button
              type="button"
              aria-label={dismissLabel}
              onClick={() => dismiss(t.id)}
              className="toast-dismiss"
            >
              <X size={14} />
            </button>
          )}
        </div>
        );
      })}
    </div>
  );
};
