import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useI18n, type Translate, type TranslationKey } from "../i18n";
import type { DesktopPetState } from "../desktop/runtime";
import { desktop, isDesktop } from "../desktop/runtime";
import {
  ChevronLeft, ChevronRight, Copy, Download, ExternalLink, LockKeyhole, LogIn,
  LogOut, Plus, RefreshCw, SlidersHorizontal, Terminal, Trash2, UserRound, X, XCircle,
} from "../lib/icons";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { openAuthWebLink, openPreferredWebLink } from "../lib/open-preferred-target";
import { visitNavigationRoot } from "../lib/page-navigation";
import { OfficialAccountIcon } from "../components/OfficialAccountIcon";
import { MaskedEmail, OfficialQuotaMeter } from "../components/OfficialQuotaMeter";
import { formatQuotaInlineChip, useQuotaDisplayMode } from "../lib/official-quota";
import { useOfficialAccounts } from "../hooks/useOfficialAccounts";
import { useOfficialAgentSelection } from "../hooks/useOfficialAgentSelection";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import {
  formatManagedSize,
  isOfficialAccountReady,
  requestOpenAcpDirectory,
  requestTerminalLoginCommand,
  type OfficialAgentAuthMethod,
  type OfficialAgentConnection,
  type OfficialAgentProvider,
} from "../protocol/official-agents";
import { mountDialog, showConfirm } from "../overlays/DialogService";
import {
  formatChangelogDate,
  getLastSeenWhatsNewVersion,
  getRecentChangelogEntries,
  hasUnreadWhatsNew,
  isChangelogEntryUnread,
  markWhatsNewSeen,
  MINICODE_CHANGELOG,
  MINICODE_QUICKSTART_GUIDE,
  type WhatsNewEntry,
} from "../lib/whats-new";
import { openFeedbackDiagnosticsModal } from "../lib/feedback-diagnostics-navigation";
import { sendClientCommand } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { SourcePetIcon } from "../pets/SourcePetIcon";
import { useAppStore } from "../stores";
import { usePanelVisible } from "./panelVisibility";
import "./AccountMenu.css";

function WhatsNewDialog({
  initialVersion,
  onClose,
}: {
  initialVersion?: string;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(true);
  const entries = initialVersion
    ? [
        ...MINICODE_CHANGELOG.filter((item) => item.version === initialVersion),
        ...MINICODE_CHANGELOG.filter((item) => item.version !== initialVersion),
      ]
    : MINICODE_CHANGELOG;
  useEffect(() => {
    markWhatsNewSeen();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);
  return (
    <div
      className="mc-dialog-backdrop"
      role="presentation"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: "var(--z-dialog-service, 1200)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "color-mix(in oklab, black 45%, transparent)",
        padding: 16,
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? "What's new in MiniCode" : "MiniCode 更新日志"}
        data-testid="whats-new-dialog"
        onClick={(event) => event.stopPropagation()}
        style={{
          width: "min(620px, 100%)",
          maxHeight: "82vh",
          overflow: "auto",
          borderRadius: "var(--radius-lg, 12px)",
          border: "1px solid var(--border-subtle)",
          background: "var(--surface-panel, var(--surface-base))",
          color: "var(--text-primary)",
          padding: 20,
          display: "grid",
          gap: 14,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: "var(--text-md)", fontWeight: "var(--fw-semibold)" }}>
            {isEn ? "What's new in MiniCode" : "MiniCode 新增内容与更新日志"}
          </h2>
          <button
            type="button"
            className="btn-ghost mc-icon-button mc-icon-button-compact"
            aria-label={isEn ? "Close" : "关闭"}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div style={{ display: "grid", gap: 12 }}>
          {entries.map((entry: WhatsNewEntry) => (
            <article
              key={entry.version}
              data-version={entry.version}
              style={{
                padding: "12px 14px",
                borderRadius: "var(--radius-md, 8px)",
                border: entry.version === initialVersion
                  ? "1px solid var(--accent-primary)"
                  : "1px solid var(--border-subtle)",
                background: "var(--surface-soft)",
                display: "grid",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: "var(--text-sm)" }}>
                  {`v${entry.version} · ${isEn ? entry.titleEn : entry.titleZh}`}
                </strong>
                <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                  {formatChangelogDate(entry.date, locale)}
                </span>
              </div>
              <p style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--text-secondary)", lineHeight: 1.5 }}>
                {isEn ? entry.summaryEn : entry.summaryZh}
              </p>
              <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4, fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
                {(isEn ? entry.highlightsEn : entry.highlightsZh).map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}

function QuickstartGuideDialog({ onClose }: { onClose: () => void }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(true);
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);
  return (
    <div
      className="mc-dialog-backdrop"
      role="presentation"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: "var(--z-dialog-service, 1200)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "color-mix(in oklab, black 45%, transparent)",
        padding: 16,
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? "MiniCode Quickstart Guide" : "MiniCode 使用指南"}
        data-testid="quickstart-guide-dialog"
        onClick={(event) => event.stopPropagation()}
        style={{
          width: "min(560px, 100%)",
          maxHeight: "82vh",
          overflow: "auto",
          borderRadius: "var(--radius-lg, 12px)",
          border: "1px solid var(--border-subtle)",
          background: "var(--surface-panel, var(--surface-base))",
          color: "var(--text-primary)",
          padding: 20,
          display: "grid",
          gap: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: "var(--text-md)", fontWeight: "var(--fw-semibold)" }}>
            {isEn ? "MiniCode Quickstart Guide" : "MiniCode 使用指南"}
          </h2>
          <button
            type="button"
            className="btn-ghost mc-icon-button mc-icon-button-compact"
            aria-label={isEn ? "Close" : "关闭"}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        {MINICODE_QUICKSTART_GUIDE.map((section, idx) => (
          <section
            key={idx}
            style={{
              padding: "10px 12px",
              borderRadius: "var(--radius-md, 8px)",
              border: "1px solid var(--border-subtle)",
              background: "var(--surface-soft)",
              display: "grid",
              gap: 4,
            }}
          >
            <strong style={{ fontSize: "var(--text-sm)" }}>
              {isEn ? section.titleEn : section.titleZh}
            </strong>
            <p style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--text-secondary)", lineHeight: 1.55 }}>
              {isEn ? section.bodyEn : section.bodyZh}
            </p>
          </section>
        ))}
      </div>
    </div>
  );
}

export function openWhatsNewDialog(initialVersion?: string): Promise<void> {
  return mountDialog<void>((finish) => (
    <WhatsNewDialog initialVersion={initialVersion} onClose={() => finish(undefined)} />
  ));
}

export function openQuickstartGuideDialog(): Promise<void> {
  return mountDialog<void>((finish) => (
    <QuickstartGuideDialog onClose={() => finish(undefined)} />
  ));
}

type AccountEntry = {
  key: string;
  providerId: string;
  name: string;
  subtitle?: string;
  provider?: OfficialAgentProvider;
  connection?: OfficialAgentConnection;
};

type VerifyFeedback = {
  tone: "ok" | "warn" | "error";
  text: string;
};

type MenuView =
  | { kind: "root" }
  | { kind: "accounts" }
  | { kind: "detail"; providerId: string; connectionId?: string }
  | { kind: "help" };

const isImeComposing = (event: KeyboardEvent<HTMLElement>): boolean =>
  Boolean(event.nativeEvent?.isComposing)
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent?.keyCode === 229
  || event.key === "Process";

function useActiveOfficialConnection(trackSelection = false) {
  const isConnected = useAppStore(state => Boolean(state.isConnected));
  const conversationId = useAppStore(state => state.conversationId);
  const draftConnectionId = useAppStore(state =>
    state.activeConversationDraftId ? state.conversationDrafts[state.activeConversationDraftId]?.officialAccount?.connectionId : undefined,
  );
  const draftProvider = useAppStore(state =>
    state.activeConversationDraftId ? state.conversationDrafts[state.activeConversationDraftId]?.officialAccount?.provider : undefined,
  );
  const currentProvider = useAppStore(state => state.currentProvider);
  const accounts = useOfficialAccounts(isConnected);
  const officialSelection = useOfficialAgentSelection(trackSelection && isConnected && Boolean(conversationId));
  const ready = useMemo(() => accounts.connections.filter(isOfficialAccountReady), [accounts.connections]);
  const activeConnectionId = !conversationId
    ? (draftConnectionId ?? null)
    : (officialSelection.selection?.binding?.connection_id ?? null);
  const activeConnection = useMemo(() => (
    (activeConnectionId ? ready.find(row => row.id === activeConnectionId) : undefined)
    ?? (draftProvider ? ready.find(row => row.provider === draftProvider) : undefined)
    ?? (currentProvider ? ready.find(row => row.provider === currentProvider) : undefined)
    ?? ready[0]
    ?? null
  ), [activeConnectionId, currentProvider, draftProvider, ready]);
  return { ...accounts, activeConnection, activeConnectionId, readyConnections: ready };
}

function buildAccountEntries(providers: OfficialAgentProvider[], connections: OfficialAgentConnection[]): AccountEntry[] {
  const providerById = new Map(providers.map(provider => [provider.id, provider]));
  const entries: AccountEntry[] = [];
  const usedConnectionIds = new Set<string>();

  for (const provider of providers) {
    const matched = connections.filter(row => row.provider === provider.id);
    if (matched.length === 0) {
      entries.push({
        key: `provider:${provider.id}`,
        providerId: provider.id,
        name: provider.name || provider.id,
        subtitle: provider.channel_label,
        provider,
      });
      continue;
    }
    for (const connection of matched) {
      usedConnectionIds.add(connection.id);
      entries.push({
        key: `conn:${connection.id}`,
        providerId: provider.id,
        name: connection.name || provider.name || provider.id,
        subtitle: connection.auth.label || provider.channel_label,
        provider,
        connection,
      });
    }
  }

  for (const connection of connections) {
    if (usedConnectionIds.has(connection.id)) continue;
    const provider = providerById.get(connection.provider);
    entries.push({
      key: `conn:${connection.id}`,
      providerId: connection.provider,
      name: connection.name || connection.provider,
      subtitle: connection.auth.label || provider?.channel_label,
      provider,
      connection,
    });
  }
  return entries;
}

function summarizeConnectionResult(conn: OfficialAgentConnection, t: Translate): VerifyFeedback {
  if (isOfficialAccountReady(conn)) {
    const count = conn.models.length;
    return {
      tone: "ok",
      text: count > 0 ? t("连接验证通过（{count} 个可用模型）", { count }) : t("连接验证通过"),
    };
  }
  if (conn.state === "not_installed" || conn.runtime?.available === false) {
    return { tone: "warn", text: t("未检测到本机 CLI 程序，请先安装或指定路径") };
  }
  if (conn.state === "signed_out" || conn.auth.status === "signed_out") {
    return { tone: "warn", text: t("已检测到本机 CLI，但尚未登录，请先完成登录") };
  }
  const reason = conn.operation?.status === "error"
    ? (conn.operation.message || conn.error || conn.auth.message)
    : (conn.error || (conn.auth.status === "error" ? conn.auth.message : ""));
  if (reason) {
    return { tone: "error", text: t("验证失败：{reason}", { reason }) };
  }
  return { tone: "warn", text: t("已完成检测") };
}

/** Rail/footer account icon: active official provider icon when ready, settings gear otherwise. */
export function AccountRailAvatar({ size = 20 }: { size?: number }) {
  const { activeConnection } = useActiveOfficialConnection(false);
  if (!activeConnection) return <MenuSourceIcon kind="settings" />;
  return (
    <span className="mc-account-rail-avatar" aria-hidden="true">
      <OfficialAccountIcon
        provider={activeConnection.provider}
        agentId={activeConnection.registry_agent_id}
        name={activeConnection.name}
        size={size}
      />
    </span>
  );
}

export function openModelsAcpDirectory() {
  requestOpenAcpDirectory();
  visitNavigationRoot("models");
}

type DesktopPetsApi = NonNullable<ReturnType<typeof desktop>>["pets"];

export interface ProfileAccountMenuProps {
  position: { x: number; y: number };
  anchor?: HTMLElement;
  returnFocusTo?: HTMLElement;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "end";
  alignOffset?: number;
  style?: CSSProperties;
  pets?: DesktopPetsApi;
  petState?: DesktopPetState;
  onOpenSettings: () => void;
  onClose: () => void;
}

const menuSurfaceBaseStyle: CSSProperties = {
  position: "fixed",
  zIndex: "var(--z-context-menu)",
  maxWidth: "calc(100vw - 16px)",
  maxHeight: "calc(100dvh - 16px)",
  overflowY: "auto",
  padding: "4px",
  outline: "none",
};

export function ProfileAccountMenu({
  position,
  anchor,
  returnFocusTo,
  side = "right",
  align = "end",
  alignOffset = 0,
  style,
  pets,
  petState,
  onOpenSettings,
  onClose,
}: ProfileAccountMenuProps) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const visible = usePanelVisible();
  const settingsShortcut = useAppStore(state => state.shortcutBindings.settings);
  const currentProvider = useAppStore(state => state.currentProvider);
  const resolvedPets = pets ?? desktop()?.pets;
  const [internalPetState, setInternalPetState] = useState<DesktopPetState | undefined>(petState);
  useEffect(() => {
    if (petState !== undefined || !resolvedPets) return;
    let current = true;
    let receivedState = false;
    const unsubscribe = resolvedPets.onStateChanged(state => {
      receivedState = true;
      if (current) setInternalPetState(state);
    });
    void resolvedPets.getState().then(state => {
      if (current && !receivedState) setInternalPetState(state);
    }).catch(() => {});
    return () => {
      current = false;
      unsubscribe();
    };
  }, [petState, resolvedPets]);
  const effectivePetState = petState ?? internalPetState;
  const {
    connections,
    providers,
    loading,
    error: accountsError,
    busyConnectionIds,
    activeConnection,
    activeConnectionId,
    readyConnections,
    refresh,
    login,
    loginConnection,
    addAccount,
    installRuntime,
    installProviderRuntime,
    uninstallRuntime,
    loginWithMethod,
    saveEnvSecrets,
    saveProviderEnvSecrets,
    verify,
    getLatestError,
    refreshQuota,
    logout,
    remove,
    submitCode,
    respondLogin,
    cancelLogin,
  } = useActiveOfficialConnection(true);

  const surfaceRef = useRef<HTMLDivElement>(null);
  const closingRef = useRef(false);
  const triggerRef = useRef(returnFocusTo ?? (document.activeElement as HTMLElement | null));
  const pendingFocusRef = useRef<"first" | "surface" | { entryKey: string } | { rootItem: "accounts" | "help" }>("surface");
  const pendingVerifyRef = useRef<Map<string, { baselineOpId?: string; seenPending: boolean; timerId: number }>>(new Map());

  const [view, setView] = useState<MenuView>({ kind: "root" });
  const [placed, setPlaced] = useState(position);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [envDrafts, setEnvDrafts] = useState<Record<string, string>>({});
  const [verifyingIds, setVerifyingIds] = useState<Record<string, boolean>>({});
  const [verifyFeedback, setVerifyFeedback] = useState<Record<string, VerifyFeedback>>({});
  const [quotaMode] = useQuotaDisplayMode();

  const closeMenu = (restoreFocus = false) => {
    if (closingRef.current) return;
    closingRef.current = true;
    onClose();
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!visible) closeMenu(false);
  }, [visible]);

  // Dismiss when clicking or moving focus outside the anchor and menu surface.
  useEffect(() => {
    if (!visible) return;
    const isInside = (event: Event) => {
      const surface = surfaceRef.current;
      const path = event.composedPath();
      const inDialog = path.some(
        node => node instanceof HTMLElement && (
          node.getAttribute("role") === "dialog"
          || node.classList.contains("dialog-backdrop")
          || node.classList.contains("mc-dialog-backdrop")
        ),
      );
      return inDialog || (anchor != null && path.includes(anchor)) || (surface != null && path.includes(surface));
    };
    const handleMouseDown = (event: MouseEvent) => {
      if (!isInside(event)) closeMenu(false);
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (!isInside(event)) closeMenu(false);
    };
    const handleDocumentEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (isImeComposingEvent(event)) {
        event.stopPropagation();
        return;
      }
      const activeEl = document.activeElement;
      const activeModal = activeEl instanceof Element ? activeEl.closest('[role="dialog"][aria-modal="true"]') : null;
      const hostModal = anchor?.closest('[role="dialog"][aria-modal="true"]') ?? null;
      if (activeModal && activeModal !== hostModal && !(surfaceRef.current && activeModal.contains(surfaceRef.current))) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      closeMenu(true);
    };
    document.addEventListener("keydown", handleDocumentEscape, true);
    const timer = window.setTimeout(() => {
      window.addEventListener("mousedown", handleMouseDown);
      window.addEventListener("focusin", handleFocusIn);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", handleDocumentEscape, true);
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("focusin", handleFocusIn);
    };
  }, [anchor, visible]);

  const entries = useMemo(() => buildAccountEntries(providers, connections), [providers, connections]);

  // Clear any active verification timeout timers on unmount.
  useEffect(() => () => {
    for (const tracker of pendingVerifyRef.current.values()) {
      window.clearTimeout(tracker.timerId);
    }
    pendingVerifyRef.current.clear();
  }, []);

  // Settle tracked connection verifications once polling delivers the final status
  // or when the backend clears conn.operation upon completion.
  useEffect(() => {
    if (pendingVerifyRef.current.size === 0) return;
    for (const [connId, tracker] of Array.from(pendingVerifyRef.current.entries())) {
      const conn = connections.find(item => item.id === connId);
      if (!conn) {
        window.clearTimeout(tracker.timerId);
        pendingVerifyRef.current.delete(connId);
        setVerifyingIds(prev => { const next = { ...prev }; delete next[connId]; return next; });
        continue;
      }
      const op = conn.operation;
      if (op && op.id !== tracker.baselineOpId && op.status === "pending") {
        tracker.seenPending = true;
        continue;
      }
      const operationClearedAfterPending = !op && tracker.seenPending;
      const operationSettled = Boolean(op && (op.id !== tracker.baselineOpId || tracker.seenPending) && op.status !== "pending");
      if (operationClearedAfterPending || operationSettled) {
        window.clearTimeout(tracker.timerId);
        pendingVerifyRef.current.delete(connId);
        setVerifyingIds(prev => { const next = { ...prev }; delete next[connId]; return next; });
        const result = summarizeConnectionResult(conn, t);
        setVerifyFeedback(prev => ({ ...prev, [connId]: result }));
        pushToast(result.text, result.tone === "ok" ? "success" : result.tone === "error" ? "error" : "warning");
      }
    }
  }, [connections, t]);

  // Keep menu clamped inside the viewport across drill-down height/width changes.
  useLayoutEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const place = () => {
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      const triggerRect = anchor?.getBoundingClientRect();
      const rawX = triggerRect
        ? side === "right" ? triggerRect.right + 4
          : side === "left" ? triggerRect.left - width - 4
          : align === "start" ? triggerRect.left + alignOffset
          : triggerRect.right - width - alignOffset
        : position.x;
      const rawY = triggerRect
        ? side === "top" ? triggerRect.top - height - 6
          : side === "bottom" ? triggerRect.bottom + 6
          : align === "start" ? triggerRect.top + alignOffset
          : triggerRect.bottom - height - alignOffset
        : position.y;
      setPlaced({
        x: Math.max(8, Math.min(rawX, window.innerWidth - width - 8)),
        y: Math.max(8, Math.min(rawY, window.innerHeight - height - 8)),
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [position, anchor, side, align, alignOffset, view.kind, view.kind === "detail" ? view.connectionId : "", entries.length]);

  useLayoutEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const targetMode = pendingFocusRef.current;
    pendingFocusRef.current = "surface";
    if (targetMode === "first") {
      (el.querySelector<HTMLElement>('button[role^="menuitem"]:not(:disabled)') ?? el).focus({ preventScroll: true });
    } else if (typeof targetMode === "object" && "rootItem" in targetMode) {
      el.querySelector<HTMLElement>(`[data-root-item="${targetMode.rootItem}"]`)?.focus({ preventScroll: true });
    } else if (typeof targetMode === "object" && "entryKey" in targetMode) {
      Array.from(el.querySelectorAll<HTMLElement>("[data-entry-key]"))
        .find(node => node.dataset.entryKey === targetMode.entryKey)
        ?.focus({ preventScroll: true });
    } else if (!el.contains(document.activeElement)) {
      el.focus({ preventScroll: true });
    }
  }, [view]);

  if (!visible) return null;

  const findDetailEntry = (providerId: string, connectionId?: string) => (
    (connectionId ? entries.find(row => row.connection?.id === connectionId) : undefined)
    ?? entries.find(row => row.providerId === providerId)
  );

  const enterAccounts = (focusFirst = true) => {
    pendingFocusRef.current = focusFirst ? "first" : "surface";
    setView({ kind: "accounts" });
  };
  const enterHelp = (focusFirst = true) => {
    pendingFocusRef.current = focusFirst ? "first" : "surface";
    setView({ kind: "help" });
  };
  const enterDetail = (providerId: string, connectionId?: string, focusFirst = true) => {
    pendingFocusRef.current = focusFirst ? "first" : "surface";
    setView({ kind: "detail", providerId, connectionId });
  };
  const goBack = () => {
    if (view.kind === "detail") {
      const matched = findDetailEntry(view.providerId, view.connectionId);
      pendingFocusRef.current = { entryKey: matched?.key ?? `provider:${view.providerId}` };
      setView({ kind: "accounts" });
      return;
    }
    if (view.kind === "help") {
      pendingFocusRef.current = { rootItem: "help" };
      setView({ kind: "root" });
      return;
    }
    if (view.kind === "accounts") {
      pendingFocusRef.current = { rootItem: "accounts" };
      setView({ kind: "root" });
    }
  };

  const openModelsPage = () => {
    closeMenu(false);
    visitNavigationRoot("models");
  };

  const copyText = (text: string, messageKey: "已复制登录命令" | "已复制设备代码" | "已复制授权链接" | "已复制环境变量") => {
    void navigator.clipboard?.writeText(text).then(() => {
      pushToast(t(messageKey), "success");
    }).catch(() => {});
  };

  const clearVerifyFeedback = (connectionId?: string) => {
    if (!connectionId) return;
    setVerifyFeedback(prev => {
      if (!(connectionId in prev)) return prev;
      const next = { ...prev };
      delete next[connectionId];
      return next;
    });
  };

  const triggerVerify = async (conn: OfficialAgentConnection) => {
    clearVerifyFeedback(conn.id);
    const prevTracker = pendingVerifyRef.current.get(conn.id);
    if (prevTracker) window.clearTimeout(prevTracker.timerId);
    setVerifyingIds(prev => ({ ...prev, [conn.id]: true }));
    const timerId = window.setTimeout(() => {
      if (!pendingVerifyRef.current.has(conn.id)) return;
      pendingVerifyRef.current.delete(conn.id);
      setVerifyingIds(prev => { const next = { ...prev }; delete next[conn.id]; return next; });
      const timeoutMsg = isEn ? "Verification timed out. Please retry." : "账号验证超时，请重试。";
      setVerifyFeedback(prev => ({ ...prev, [conn.id]: { tone: "warn", text: timeoutMsg } }));
      pushToast(timeoutMsg, "warning");
    }, 25_000);
    pendingVerifyRef.current.set(conn.id, { baselineOpId: conn.operation?.id, seenPending: false, timerId });
    const latest = await verify(conn.id);
    if (!latest) {
      window.clearTimeout(timerId);
      pendingVerifyRef.current.delete(conn.id);
      setVerifyingIds(prev => { const next = { ...prev }; delete next[conn.id]; return next; });
      const liveError = getLatestError?.() || accountsError;
      const fallback = t("验证失败：{reason}", { reason: liveError || t("连接失败") });
      setVerifyFeedback(prev => ({ ...prev, [conn.id]: { tone: "error", text: fallback } }));
      pushToast(fallback, "error");
    } else if (!latest.operation || latest.operation.status !== "pending") {
      window.clearTimeout(timerId);
      pendingVerifyRef.current.delete(conn.id);
      setVerifyingIds(prev => { const next = { ...prev }; delete next[conn.id]; return next; });
      const result = summarizeConnectionResult(latest, t);
      setVerifyFeedback(prev => ({ ...prev, [conn.id]: result }));
      pushToast(result.text, result.tone === "ok" ? "success" : result.tone === "error" ? "error" : "warning");
    }
  };

  const handleRemoveConnection = async (connection: OfficialAgentConnection, displayName: string) => {
    const confirmed = await showConfirm({
      title: isEn ? "Remove connection?" : "移除账号连接？",
      message: isEn
        ? `Remove "${displayName}"? Saved credentials for this connection will be cleared.`
        : `确定要移除“${displayName}”连接吗？此操作将清除该连接保存的凭据。`,
      confirmLabel: t("移除连接"),
      danger: true,
    });
    if (!confirmed) return;
    const ok = await remove(connection.id);
    if (ok) goBack();
  };

  const handleInstallRuntime = async (providerId: string, connection?: OfficialAgentConnection) => {
    clearVerifyFeedback(connection?.id);
    const updated = connection ? await installRuntime(connection.id) : await installProviderRuntime(providerId);
    if (updated) {
      const providerName = providers.find(item => item.id === providerId)?.name || providerId;
      pushToast(
        providerId === "antigravity"
          ? t("已启动 Antigravity 托管运行时安装")
          : t("已启动 {name} 运行时安装", { name: providerName }),
        "info",
      );
      enterDetail(providerId, updated.id, true);
    }
  };

  const handleAddAnother = async (providerId: string) => {
    const created = await addAccount(providerId);
    if (created) {
      enterDetail(providerId, created.id, true);
    }
  };

  const runTerminalLogin = (command: string) => {
    const store = useAppStore.getState();
    const canUseEmbeddedTerminal = isDesktop() && Boolean(store.workingDirectory?.trim()) && Boolean(store.conversationId?.trim());
    if (canUseEmbeddedTerminal) {
      closeMenu(false);
      requestTerminalLoginCommand(command);
      visitNavigationRoot("home");
      store.openTerminal();
      return;
    }
    void navigator.clipboard?.writeText(command).catch(() => {});
    pushToast(t("已复制登录命令，请先打开项目目录再试或在系统终端运行"), "info");
  };

  const handleUninstallRuntime = async (connection: OfficialAgentConnection, displayName: string) => {
    const sizeText = formatManagedSize(connection.runtime.managed_size_bytes);
    const confirmed = await showConfirm({
      title: t("卸载托管运行时？"),
      message: sizeText
        ? t("将删除 MiniCode 独立安装的“{name}”程序文件（释放 {size}），不会影响系统自有 CLI 或已有对话记录。", { name: displayName, size: sizeText })
        : t("将删除 MiniCode 独立安装的“{name}”程序文件，不会影响系统自有 CLI 或已有对话记录。", { name: displayName }),
      confirmLabel: t("卸载运行时"),
      danger: true,
    });
    if (!confirmed) return;
    clearVerifyFeedback(connection.id);
    const updated = await uninstallRuntime(connection.id);
    if (updated) {
      pushToast(t("已卸载 {name} 托管运行时", { name: displayName }), "success");
    }
  };

  const handleSaveEnvSecrets = async (
    providerId: string,
    connection: OfficialAgentConnection | undefined,
    envNames: string[],
  ) => {
    const scopeKey = connection?.id ?? `provider:${providerId}`;
    const payload: Record<string, string> = {};
    for (const envName of envNames) {
      const value = (envDrafts[`${scopeKey}:${envName}`] ?? "").trim();
      if (value) payload[envName] = value;
    }
    if (Object.keys(payload).length === 0) {
      if (connection && (connection.auth.configured_env_vars?.length ?? 0) > 0) {
        void triggerVerify(connection);
      }
      return;
    }
    clearVerifyFeedback(connection?.id);
    const updated = connection
      ? await saveEnvSecrets(connection.id, payload)
      : await saveProviderEnvSecrets(providerId, payload);
    if (updated) {
      setEnvDrafts(prev => {
        const next = { ...prev };
        for (const envName of envNames) delete next[`${scopeKey}:${envName}`];
        return next;
      });
      pushToast(t("环境变量凭据已保存，正在验证…"), "info");
      if (!connection) {
        enterDetail(providerId, updated.id, true);
      }
      void triggerVerify(updated);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    const target = event.target as HTMLElement;
    const isInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (isInput) return;
    if (event.key === "ArrowLeft" && view.kind !== "root") {
      event.preventDefault();
      event.stopPropagation();
      goBack();
      return;
    }
    if (event.key === "ArrowRight" && view.kind === "root") {
      const rootKey = (document.activeElement as HTMLElement | null)?.dataset.rootItem ?? target.dataset.rootItem;
      if (rootKey === "accounts") { event.preventDefault(); event.stopPropagation(); enterAccounts(true); }
      else if (rootKey === "help") { event.preventDefault(); event.stopPropagation(); enterHelp(true); }
      return;
    }
    if (event.key === "Tab") {
      if (view.kind === "root" || view.kind === "help") {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)'));
    const current = buttons.findIndex(button => button === document.activeElement);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? buttons.length - 1
      : current < 0 ? (event.key === "ArrowDown" ? 0 : buttons.length - 1)
      : Math.max(0, Math.min(buttons.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
    buttons[next]?.focus();
  };

  const renderSeparator = (key: string) => <div key={key} role="separator" className="mc-account-separator" />;

  const renderRoot = () => {
    const activeAccountIdentity = (
      activeConnection?.auth.label
      || activeConnection?.name
      || ""
    ).trim();
    const companionLabel = effectivePetState
      ? (isEn
        ? (effectivePetState.miniOpen ? "Hide companion" : "Show companion")
        : (effectivePetState.miniOpen ? "隐藏智能伙伴" : "显示智能伙伴"))
      : "";
    const companionShortcut = formatShortcutForDisplay(["Alt+Space"]);
    return (
    <>
      <button type="button" tabIndex={-1} role="menuitem" data-root-item="accounts" aria-label={t("订阅账号")} className="mc-menu-item mc-account-nav-row"
        onClick={() => enterAccounts(true)}>
        <span className="mc-menu-content">
          <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
            {activeConnection
              ? <span className="mc-account-rail-avatar"><OfficialAccountIcon provider={activeConnection.provider} agentId={activeConnection.registry_agent_id} name={activeConnection.name} size={16} /></span>
              : <UserRound size={16} />}
          </span>
          <span className="flex-fill truncate">
            {activeAccountIdentity || t("订阅账号")}
          </span>
        </span>
        {!activeAccountIdentity && readyConnections.length > 0 && (
          <span className="mc-account-count-pill">{t("{count} 已登录", { count: readyConnections.length })}</span>
        )}
        <MenuSourceIcon kind="submenu" />
      </button>
      <button type="button" tabIndex={-1} role="menuitem" data-root-item="models" aria-label={t("模型与账号")} className="mc-menu-item mc-account-nav-row"
        onClick={openModelsPage}>
        <span className="mc-menu-content">
          <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
            <SlidersHorizontal size={15} />
          </span>
          <span className="flex-fill truncate">{t("模型与账号")}</span>
        </span>
      </button>
      {renderSeparator("sep-root-1")}
      {resolvedPets && effectivePetState && (
        <button type="button" tabIndex={-1} role="menuitem" aria-label={companionLabel} className="mc-menu-item mc-account-nav-row"
          onClick={() => {
            closeMenu(false);
            void resolvedPets.update({ petVisible: !effectivePetState.miniOpen }).catch(error => pushToast(String(error), "error"));
          }}>
          <span className="mc-menu-content">
            <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
              <SourcePetIcon active={effectivePetState.miniOpen} />
            </span>
            <span className="flex-fill truncate">{companionLabel}</span>
          </span>
          {companionShortcut && (
            <span aria-hidden="true" className="mc-menu-shortcut shrink-0"
              style={{ color: "var(--text-muted)", marginLeft: 8, fontFamily: "var(--font-ui)", fontSize: "var(--mc-font-caption)" }}>
              {companionShortcut}
            </span>
          )}
        </button>
      )}
      <button type="button" tabIndex={-1} role="menuitem" aria-label={t("设置")} className="mc-menu-item mc-account-nav-row"
        onClick={() => { closeMenu(false); onOpenSettings(); }}>
        <span className="mc-menu-content">
          <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
            <MenuSourceIcon kind="settings" />
          </span>
          <span className="flex-fill truncate">{t("设置")}</span>
        </span>
        {formatShortcutForDisplay(settingsShortcut) && (
          <span aria-hidden="true" className="mc-menu-shortcut shrink-0"
            style={{ color: "var(--text-muted)", marginLeft: 8, fontFamily: "var(--font-ui)", fontSize: "var(--mc-font-caption)" }}>
            {formatShortcutForDisplay(settingsShortcut)}
          </span>
        )}
      </button>
      {renderSeparator("sep-root-2")}
      <button type="button" tabIndex={-1} role="menuitem" data-root-item="help" aria-label={t("帮助")} aria-haspopup="menu" className="mc-menu-item mc-account-nav-row"
        onClick={() => enterHelp(true)}>
        <span className="mc-menu-content">
          <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
            <MenuSourceIcon kind="help" />
          </span>
          <span className="flex-fill truncate">{t("帮助")}</span>
        </span>
        <MenuSourceIcon kind="submenu" />
      </button>
    </>
    );
  };

  const renderHelp = () => {
    const recentEntries = getRecentChangelogEntries(3);
    const lastSeen = getLastSeenWhatsNewVersion();
    const unread = hasUnreadWhatsNew();
    return (
      <>
        <div className="mc-account-header">
          <button type="button" className="mc-account-back-btn" aria-label={t("返回上一级")} onClick={goBack}>
            <ChevronLeft size={15} aria-hidden="true" />
            <span className="mc-account-header-title">{t("帮助")}</span>
          </button>
        </div>
        {renderSeparator("sep-help-top")}
        <button type="button" tabIndex={-1} role="menuitem" className="mc-menu-item mc-account-nav-row"
          onClick={() => { closeMenu(false); markWhatsNewSeen(); void openWhatsNewDialog(); }}>
          <span className="mc-menu-content">
            <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
              <MenuSourceIcon kind="whats-new" />
            </span>
            <span className="flex-fill truncate">{t("新增内容")}</span>
          </span>
          {unread && (
            <span
              data-testid="whats-new-unread-dot"
              aria-hidden="true"
              title={isEn ? "Unread updates" : "有未读更新"}
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: "var(--accent-primary)",
                flexShrink: 0,
              }}
            />
          )}
        </button>
        <div
          className="mc-whats-new-timeline"
          data-testid="whats-new-timeline"
          style={{
            margin: "2px 8px 6px 20px",
            paddingLeft: 10,
            borderLeft: "1px solid var(--border-subtle)",
            display: "grid",
            gap: 2,
          }}
        >
          {recentEntries.map((entry) => {
            const entryUnread = isChangelogEntryUnread(entry.version, lastSeen);
            return (
              <button
                key={entry.version}
                type="button"
                tabIndex={-1}
                role="menuitem"
                data-changelog-version={entry.version}
                data-unread={entryUnread ? "true" : "false"}
                className="mc-menu-item"
                style={{
                  padding: "4px 6px",
                  display: "grid",
                  gap: 2,
                  textAlign: "left",
                }}
                onClick={() => {
                  closeMenu(false);
                  markWhatsNewSeen();
                  void openWhatsNewDialog(entry.version);
                }}
              >
                <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "var(--text-xs)", color: entryUnread ? "var(--text-primary)" : "var(--text-secondary)", fontWeight: entryUnread ? "var(--fw-semibold)" : "var(--fw-regular)" }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {isEn ? entry.titleEn : entry.titleZh}
                  </span>
                  <span style={{ fontSize: 10.5, color: "var(--text-muted)", flexShrink: 0 }}>
                    {formatChangelogDate(entry.date, locale)}
                  </span>
                </span>
              </button>
            );
          })}
          <button
            type="button"
            tabIndex={-1}
            role="menuitem"
            className="mc-menu-item"
            style={{
              padding: "3px 6px",
              fontSize: "var(--text-xs)",
              color: "var(--accent-primary)",
              textAlign: "left",
            }}
            onClick={() => {
              closeMenu(false);
              markWhatsNewSeen();
              void openWhatsNewDialog();
            }}
          >
            {isEn ? "Full changelog" : "完整更新日志"}
          </button>
        </div>
        {renderSeparator("sep-help-mid")}
        <button type="button" tabIndex={-1} role="menuitem" className="mc-menu-item mc-account-nav-row"
          onClick={() => { closeMenu(false); useAppStore.getState().toggleShortcutsHelp(); }}>
          <span className="mc-menu-content">
            <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
              <MenuSourceIcon kind="shortcuts" />
            </span>
            <span className="flex-fill truncate">{t("键盘快捷键")}</span>
          </span>
        </button>
        <button type="button" tabIndex={-1} role="menuitem" className="mc-menu-item mc-account-nav-row"
          onClick={() => { closeMenu(false); void openQuickstartGuideDialog(); }}>
          <span className="mc-menu-content">
            <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
              <MenuSourceIcon kind="guide" />
            </span>
            <span className="flex-fill truncate">{t("使用指南")}</span>
          </span>
        </button>
      </>
    );
  };

  const renderAccounts = () => (
    <>
      <div className="mc-account-header">
        <button type="button" className="mc-account-back-btn" aria-label={t("返回上一级")} onClick={goBack}>
          <ChevronLeft size={15} aria-hidden="true" />
          <span className="mc-account-header-title">{t("订阅账号")}</span>
        </button>
        <button type="button" className="mc-account-refresh-btn" aria-label={t("刷新账号列表")} title={t("刷新账号列表")}
          disabled={loading} onClick={() => void refresh()}>
          <RefreshCw size={14} className={loading ? "is-spinning" : undefined} aria-hidden="true" />
        </button>
      </div>
      {renderSeparator("sep-accounts-top")}
      {accountsError && <p className="mc-account-detail-error" role="alert">{accountsError}</p>}
      <div className="mc-account-list">
        {entries.length === 0 ? (
          <div className="mc-account-empty-note">{t(loading ? "正在连接后端…" : "连接后端后可管理各家订阅授权")}</div>
        ) : entries.map((entry) => {
          const { key, providerId, name, subtitle, provider, connection } = entry;
          const ready = Boolean(connection && isOfficialAccountReady(connection));
          const isCurrent = Boolean(connection && activeConnectionId && connection.id === activeConnectionId)
            || (!activeConnectionId && ready && activeConnection?.id === connection?.id);
          const op = connection?.operation;
          const isPending = op?.status === "pending";
          const isRequiresAction = op?.status === "requires_action";
          const isLoginPending = isPending && op?.type === "login";
          const isInstallPending = isPending && op?.type === "install";
          const notInstalled = connection?.state === "not_installed" || connection?.runtime?.available === false;
          const quotaChip = ready && connection ? formatQuotaInlineChip(connection.quota, quotaMode, t) : null;
          const hasError = !ready && !notInstalled && !isPending && !isRequiresAction
            && (connection?.state === "error" || connection?.auth.status === "error" || Boolean(connection?.error));
          const isDirectBrowserOAuth = !ready && !isPending && !isRequiresAction && !notInstalled && !hasError
            && provider?.login_mode === "browser"
            && (!provider?.can_install_managed || Boolean(connection));

          return (
            <button
              key={key}
              type="button"
              tabIndex={-1}
              role="menuitem"
              data-entry-key={key}
              data-provider-row={providerId}
              title={connection?.error || undefined}
              className="mc-menu-item mc-account-nav-row"
              onClick={() => {
                if (isDirectBrowserOAuth) {
                  if (connection) void loginConnection(connection.id);
                  else void login(providerId);
                }
                enterDetail(providerId, connection?.id, true);
              }}
            >
              <span className="mc-menu-content">
                <span aria-hidden="true" className="mc-menu-leading-icon mc-account-leading-brand shrink-0"
                  style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
                  <OfficialAccountIcon provider={providerId} agentId={connection?.registry_agent_id} name={name} size={16} />
                </span>
                <span className="mc-account-menu-name-wrap">
                  <span className="mc-account-menu-name">{name}</span>
                  {(subtitle || quotaChip) && (
                    <span className={quotaChip ? "mc-account-menu-sub mc-account-menu-sub--with-quota" : "mc-account-menu-sub"}>
                      {subtitle && <MaskedEmail className="mc-account-menu-sub-text" value={subtitle} />}
                      {subtitle && quotaChip ? <span className="mc-account-menu-sub-sep" aria-hidden="true">·</span> : null}
                      {quotaChip && (
                        <span className="mc-account-menu-sub-quota" data-tone={quotaChip.tone}>{quotaChip.text}</span>
                      )}
                    </span>
                  )}
                </span>
              </span>
              <span className="mc-account-menu-trailing">
                {ready ? (
                  <>
                    <span className="mc-account-menu-dot is-ready" aria-hidden="true" />
                    <span className="mc-account-menu-status is-ready">{t(isCurrent ? "当前使用" : "已登录")}</span>
                    <ChevronRight size={14} className="mc-account-chevron" aria-hidden="true" />
                  </>
                ) : isPending ? (
                  <>
                    <span className="mc-account-menu-dot is-pending" aria-hidden="true" />
                    <span className="mc-account-menu-status is-warning">
                      {t(isInstallPending ? "正在安装运行时…" : isLoginPending ? "等待授权" : "正在验证")}
                    </span>
                    <ChevronRight size={14} className="mc-account-chevron" aria-hidden="true" />
                  </>
                ) : isRequiresAction ? (
                  <>
                    <span className="mc-account-menu-dot is-pending" aria-hidden="true" />
                    <span className="mc-account-menu-status is-warning">{t("需要登录")}</span>
                    <ChevronRight size={14} className="mc-account-chevron" aria-hidden="true" />
                  </>
                ) : notInstalled ? (
                  <>
                    <span className="mc-account-menu-status">{t("未安装")}</span>
                    <ChevronRight size={14} className="mc-account-chevron" aria-hidden="true" />
                  </>
                ) : hasError ? (
                  <>
                    <span className="mc-account-menu-dot is-error" aria-hidden="true" />
                    <span className="mc-account-menu-status is-error">{t("失败")}</span>
                    <ChevronRight size={14} className="mc-account-chevron" aria-hidden="true" />
                  </>
                ) : isDirectBrowserOAuth ? (
                  <span className="mc-account-login-pill">{t("授权登录")}</span>
                ) : (
                  <>
                    <span className="mc-account-menu-status">{t("未登录")}</span>
                    <ChevronRight size={14} className="mc-account-chevron" aria-hidden="true" />
                  </>
                )}
              </span>
            </button>
          );
        })}
      </div>
      {renderSeparator("sep-accounts-bottom")}
      <button type="button" tabIndex={-1} role="menuitem" className="mc-menu-item mc-account-nav-row" onClick={openModelsPage}>
        <span className="mc-menu-content">
          <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: 16, alignItems: "center", justifyContent: "center" }}>
            <SlidersHorizontal size={15} />
          </span>
          <span className="flex-fill truncate">{t("管理全部账号与 API 服务…")}</span>
        </span>
      </button>
    </>
  );

  const renderDetail = (providerId: string, connectionId?: string) => {
    const entry = findDetailEntry(providerId, connectionId);
    const name = entry?.name || providerId;
    const provider = entry?.provider ?? providers.find(item => item.id === providerId);
    const connection = entry?.connection;
    const ready = Boolean(connection && isOfficialAccountReady(connection));
    const isCurrent = Boolean(connection && activeConnectionId && connection.id === activeConnectionId)
      || (!activeConnectionId && ready && activeConnection?.id === connection?.id);
    const busy = Boolean(
      busyConnectionIds.includes(`connect:${providerId}`)
      || busyConnectionIds.includes(`add:${providerId}`)
      || busyConnectionIds.includes(`install:${providerId}`)
      || (connection && busyConnectionIds.includes(connection.id)),
    );
    const op = connection?.operation;
    const isPending = op?.status === "pending";
    const isRequiresAction = op?.status === "requires_action";
    const isLoginPending = isPending && op?.type === "login";
    const isInstallPending = isPending && op?.type === "install";
    const isVerifying = Boolean(
      (connection && verifyingIds[connection.id])
      || (isPending && op?.type === "refresh"),
    );
    const requiresConsent = Boolean(isLoginPending && op?.requires_consent && op?.interaction_id);
    const notInstalled = connection?.state === "not_installed" || connection?.runtime?.available === false;
    const canInstallManaged = Boolean(provider?.can_install_managed);
    const hasError = !ready && !notInstalled && !isPending && !isRequiresAction
      && (connection?.state === "error" || connection?.auth.status === "error" || Boolean(connection?.error));
    const connectionError = op?.status === "error"
      ? (op.message || connection?.error || connection?.auth.message)
      : (connection?.error || (connection?.auth.status === "error" ? connection?.auth.message : ""));
    const terminalCommand = connection?.auth.methods?.find(method => method.type === "terminal")?.command
      || connection?.auth.login_command
      || provider?.login_command
      || "";
    const agentMethods = connection?.auth.methods?.filter(method => method.type === "agent") ?? [];
    const envVarMethods = connection?.auth.methods?.filter(method => method.type === "env_var") ?? [];
    const effectiveEnvVarMethods: OfficialAgentAuthMethod[] = envVarMethods.length > 0
      ? envVarMethods
      : (provider?.default_env_vars?.length
        ? [{
            id: `${providerId}_default_env`,
            name: t("配置以下环境变量，然后验证连接。"),
            description: t("在此填写并保存环境变量凭据后会自动注入该智能体。"),
            type: "env_var",
            env_var_names: provider.default_env_vars,
          }]
        : []);
    const managedSizeLabel = formatManagedSize(connection?.runtime.managed_size_bytes);
    const renderUninstallRow = () => (connection?.runtime.managed_installed ? (
      <button
        type="button"
        role="menuitem"
        className="mc-menu-item mc-account-nav-row"
        style={{ color: "var(--state-danger)" }}
        disabled={busy}
        onClick={() => void handleUninstallRuntime(connection, name)}
      >
        <span className="mc-menu-content">
          <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><Trash2 size={15} /></span>
          <span className="flex-fill truncate">
            {managedSizeLabel ? t("卸载运行时（{size}）", { size: managedSizeLabel }) : t("卸载运行时")}
          </span>
        </span>
      </button>
    ) : null);
    const installUrl = connection?.runtime.installation_url || provider?.installation_url;
    const opKey = connection && op ? `${connection.id}:${op.id}` : providerId;
    const codeValue = codes[opKey] ?? "";
    const feedback = connection ? verifyFeedback[connection.id] : undefined;

    return (
      <>
        <div className="mc-account-header">
          <button type="button" className="mc-account-back-btn" aria-label={t("返回订阅账号")} onClick={goBack}>
            <ChevronLeft size={15} aria-hidden="true" />
            <span className="mc-account-leading-brand" aria-hidden="true">
              <OfficialAccountIcon provider={providerId} agentId={connection?.registry_agent_id} name={name} size={15} />
            </span>
            <span className="mc-account-header-title">{name}</span>
          </button>
        </div>
        {renderSeparator("sep-detail-top")}
        <div className="mc-account-detail-body">
          {provider?.channel_label && (
            <div className="mc-account-channel-badge">{t(provider.channel_label as TranslationKey)}</div>
          )}
          {accountsError && <p className="mc-account-detail-error" role="alert">{accountsError}</p>}
          {feedback && !isPending && !isVerifying && !connectionError && (
            <p className="mc-account-feedback" data-tone={feedback.tone} role="status">{feedback.text}</p>
          )}

          {isPending && connection && op ? (
            <>
              <div className="mc-account-detail-status">
                <span className="mc-account-menu-dot is-pending" aria-hidden="true" />
                <span className="mc-account-menu-status is-warning">
                  {t(isInstallPending ? "正在安装运行时…" : isLoginPending ? "等待授权" : "正在验证")}
                </span>
              </div>
              <p className="mc-account-detail-note">
                {op.message || t(isInstallPending ? "正在安装运行时…" : isLoginPending ? "正在等待官方账号登录…" : "正在验证连接…")}
              </p>
              {requiresConsent && op.interaction_id ? (
                <div className="mc-account-inline-actions">
                  <button type="button" role="menuitem" className="mc-account-inline-btn is-primary"
                    disabled={busy || !op.authorization_url}
                    onClick={() => void respondLogin(connection.id, op.id, op.interaction_id!, "accept")}>
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t("打开并继续")}</span>
                  </button>
                  <button type="button" role="menuitem" className="mc-account-inline-btn is-danger"
                    disabled={busy}
                    onClick={() => void respondLogin(connection.id, op.id, op.interaction_id!, "decline")}>
                    <span>{t("拒绝")}</span>
                  </button>
                </div>
              ) : op.authorization_url ? (
                <div className="mc-account-inline-actions">
                  <button type="button" role="menuitem" className="mc-account-inline-btn is-primary"
                    onClick={() => void openAuthWebLink(op.authorization_url!)}>
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t("在浏览器打开授权页")}</span>
                  </button>
                  <button type="button" role="menuitem" className="mc-account-inline-btn"
                    onClick={() => copyText(op.authorization_url!, "已复制授权链接")}>
                    <Copy size={12} aria-hidden="true" />
                    <span>{t("复制授权链接")}</span>
                  </button>
                </div>
              ) : null}
              {op.user_code && (
                <div className="mc-account-code-box">
                  <span className="mc-account-code-label">{t("设备代码")}</span>
                  <button type="button" className="mc-account-code-copy" title={t("复制命令")}
                    onClick={() => copyText(op.user_code!, "已复制设备代码")}>
                    <code>{op.user_code}</code>
                    <Copy size={12} aria-hidden="true" />
                  </button>
                </div>
              )}
              {op.requires_code && (
                <form className="mc-account-code-form" onSubmit={(event) => {
                  event.preventDefault();
                  if (!codeValue.trim()) return;
                  void submitCode(connection.id, op.id, codeValue.trim()).then(ok => {
                    if (ok) setCodes(prev => { const next = { ...prev }; delete next[opKey]; return next; });
                  });
                }}>
                  <input type="text" className="mc-account-code-input" autoComplete="off"
                    aria-label={t("授权代码")} placeholder={t("粘贴授权代码")}
                    value={codeValue} disabled={busy}
                    onChange={event => setCodes(prev => ({ ...prev, [opKey]: event.target.value }))} />
                  <button type="submit" className="mc-account-inline-btn is-primary" disabled={busy || !codeValue.trim()}>
                    <LockKeyhole size={12} aria-hidden="true" />
                    <span>{t("提交")}</span>
                  </button>
                </form>
              )}
              {!isInstallPending && (
                <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy || isVerifying}
                  onClick={() => void triggerVerify(connection)}>
                  <span className="mc-menu-content">
                    <span aria-hidden="true" className="mc-menu-leading-icon shrink-0">
                      <RefreshCw size={15} className={isVerifying ? "mc-account-spin" : undefined} />
                    </span>
                    <span className="flex-fill truncate">{t(isVerifying ? "正在验证…" : "验证连接")}</span>
                  </span>
                </button>
              )}
              {isLoginPending && (
                <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" style={{ color: "var(--state-danger)" }}
                  disabled={busy} onClick={() => void cancelLogin(connection.id, op.id)}>
                  <span className="mc-menu-content">
                    <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><XCircle size={15} /></span>
                    <span className="flex-fill truncate">{t("取消登录")}</span>
                  </span>
                </button>
              )}
            </>
          ) : ready && connection ? (
            <>
              <div className="mc-account-detail-status">
                <span className="mc-account-menu-dot is-ready" aria-hidden="true" />
                <span className="mc-account-menu-status is-ready">{t(isCurrent ? "当前使用" : "已登录")}</span>
                {connection.models.length > 0 && (
                  <span className="mc-account-detail-models">{t("{count} 个模型", { count: connection.models.length })}</span>
                )}
              </div>
              {(connection.auth.label || connection.quota?.plan || connection.auth.plan) && (
                <p className="mc-account-detail-identity">
                  <MaskedEmail className="mc-account-detail-identity-text" value={connection.auth.label || name} />
                  {(connection.quota?.plan || connection.auth.plan) && (
                    <span className="mc-account-plan-badge">{connection.quota?.plan || connection.auth.plan}</span>
                  )}
                </p>
              )}
              <OfficialQuotaMeter quota={connection.quota} variant="menu" />
              <p className="mc-account-detail-note">{t("可在输入框模型栏直接切换该账号的模型。")}</p>
              {["codex", "antigravity", "claude", "cursor"].includes(providerId) && (
                <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row"
                  disabled={busy || busyConnectionIds.includes(`quota:${connection.id}`)}
                  onClick={() => void refreshQuota(connection.id)}>
                  <span className="mc-menu-content">
                    <span aria-hidden="true" className="mc-menu-leading-icon shrink-0">
                      <RefreshCw size={15} className={busyConnectionIds.includes(`quota:${connection.id}`) ? "mc-account-spin" : undefined} />
                    </span>
                    <span className="flex-fill truncate">{t(busyConnectionIds.includes(`quota:${connection.id}`) ? "正在刷新额度…" : "刷新额度")}</span>
                  </span>
                </button>
              )}
              <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy || isVerifying}
                onClick={() => void triggerVerify(connection)}>
                <span className="mc-menu-content">
                  <span aria-hidden="true" className="mc-menu-leading-icon shrink-0">
                    <RefreshCw size={15} className={isVerifying ? "mc-account-spin" : undefined} />
                  </span>
                  <span className="flex-fill truncate">{t(isVerifying ? "正在验证…" : "刷新模型")}</span>
                </span>
              </button>
              {provider?.supports_multi_account && (
                <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy}
                  onClick={() => void handleAddAnother(providerId)}>
                  <span className="mc-menu-content">
                    <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><Plus size={15} /></span>
                    <span className="flex-fill truncate">{t("添加另一个账号")}</span>
                  </span>
                </button>
              )}
              {(connection.auth.supports_logout === true || (connection.auth.supports_logout !== false && provider?.login_mode === "browser")) && (
                <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy}
                  onClick={() => { clearVerifyFeedback(connection.id); void logout(connection.id); }}>
                  <span className="mc-menu-content">
                    <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><LogOut size={15} /></span>
                    <span className="flex-fill truncate">{t("退出登录")}</span>
                  </span>
                </button>
              )}
              {renderUninstallRow()}
              <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" style={{ color: "var(--state-danger)" }}
                disabled={busy} onClick={() => void handleRemoveConnection(connection, name)}>
                <span className="mc-menu-content">
                  <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><Trash2 size={15} /></span>
                  <span className="flex-fill truncate">{t("移除连接")}</span>
                </span>
              </button>
            </>
          ) : notInstalled ? (
            <>
              <div className="mc-account-detail-status">
                <span className="mc-account-menu-status">{t("未安装")}</span>
              </div>
              <p className="mc-account-detail-note">
                {t(canInstallManaged
                  ? (providerId === "antigravity"
                    ? "请先点击下方按钮一键安装官方托管 CLI，安装后直接授权登录即可；与桌面端应用账号完全隔离。"
                    : "本机未检测到 CLI，可点击下方一键安装运行时，或手动安装后重新检测。")
                  : "本机未检测到 CLI，安装后点击重新检测即可。")}
              </p>
              {canInstallManaged && (
                <button type="button" role="menuitem" className="mc-account-inline-btn is-primary mc-account-primary-action"
                  disabled={busy} onClick={() => void handleInstallRuntime(providerId, connection)}>
                  <Download size={13} aria-hidden="true" />
                  <span>{t("一键安装运行时")}</span>
                </button>
              )}
              {installUrl && (
                <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row"
                  onClick={() => void openPreferredWebLink(installUrl)}>
                  <span className="mc-menu-content">
                    <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><ExternalLink size={15} /></span>
                    <span className="flex-fill truncate">{t("安装指南")}</span>
                  </span>
                </button>
              )}
              <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy || isVerifying}
                onClick={() => { if (connection) void triggerVerify(connection); else void refresh(); }}>
                <span className="mc-menu-content">
                  <span aria-hidden="true" className="mc-menu-leading-icon shrink-0">
                    <RefreshCw size={15} className={isVerifying ? "mc-account-spin" : undefined} />
                  </span>
                  <span className="flex-fill truncate">{t(isVerifying ? "正在验证…" : "重新检测")}</span>
                </span>
              </button>
              {renderUninstallRow()}
              {connection && (
                <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" style={{ color: "var(--state-danger)" }}
                  disabled={busy} onClick={() => void handleRemoveConnection(connection, name)}>
                  <span className="mc-menu-content">
                    <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><Trash2 size={15} /></span>
                    <span className="flex-fill truncate">{t("移除连接")}</span>
                  </span>
                </button>
              )}
            </>
          ) : (
            <>
              <div className="mc-account-detail-status">
                {hasError && <span className="mc-account-menu-dot is-error" aria-hidden="true" />}
                {!hasError && isRequiresAction && <span className="mc-account-menu-dot is-pending" aria-hidden="true" />}
                <span className={hasError ? "mc-account-menu-status is-error" : isRequiresAction ? "mc-account-menu-status is-warning" : "mc-account-menu-status"}>
                  {t(hasError ? "失败" : isRequiresAction ? "需要登录" : "未登录")}
                </span>
              </div>
              {isRequiresAction && op?.message && (
                <p className="mc-account-detail-note" role="status">{op.message}</p>
              )}
              {isRequiresAction && op?.authorization_url && (
                <div className="mc-account-inline-actions">
                  <button type="button" role="menuitem" className="mc-account-inline-btn is-primary"
                    onClick={() => void openAuthWebLink(op.authorization_url!)}>
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t("在浏览器打开授权页")}</span>
                  </button>
                  <button type="button" role="menuitem" className="mc-account-inline-btn"
                    onClick={() => copyText(op.authorization_url!, "已复制授权链接")}>
                    <Copy size={12} aria-hidden="true" />
                    <span>{t("复制授权链接")}</span>
                  </button>
                </div>
              )}
              {isRequiresAction && op?.user_code && (
                <div className="mc-account-code-box">
                  <span className="mc-account-code-label">{t("设备代码")}</span>
                  <button type="button" className="mc-account-code-copy" title={t("复制命令")}
                    onClick={() => copyText(op.user_code!, "已复制设备代码")}>
                    <code>{op.user_code}</code>
                    <Copy size={12} aria-hidden="true" />
                  </button>
                </div>
              )}
              {hasError && connection?.auth.label && (
                <p className="mc-account-detail-identity">
                  <MaskedEmail className="mc-account-detail-identity-text" value={connection.auth.label} />
                </p>
              )}
              {connectionError && <p className="mc-account-detail-error" role="alert">{connectionError}</p>}
              {providerId === "acp" && !connection ? (
                <>
                  <p className="mc-account-detail-note">{t("需先配置 ACP 智能体的启动命令。")}</p>
                  <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row"
                    onClick={() => { closeMenu(false); openModelsAcpDirectory(); }}>
                    <span className="mc-menu-content">
                      <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><SlidersHorizontal size={15} /></span>
                      <span className="flex-fill truncate">{t("前往配置 ACP…")}</span>
                    </span>
                  </button>
                </>
              ) : (
                <>
                  {canInstallManaged && !connection && (
                    <button type="button" role="menuitem" className="mc-account-inline-btn is-primary mc-account-primary-action"
                      disabled={busy} onClick={() => void handleInstallRuntime(providerId)}>
                      <Download size={13} aria-hidden="true" />
                      <span>{t("一键安装运行时")}</span>
                    </button>
                  )}
                  {provider?.login_mode === "browser" && (
                    <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy}
                      onClick={() => { if (connection) { clearVerifyFeedback(connection.id); void loginConnection(connection.id); } else { void login(providerId); } }}>
                      <span className="mc-menu-content">
                        <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><LogIn size={15} /></span>
                        <span className="flex-fill truncate">{t("授权登录")}</span>
                      </span>
                    </button>
                  )}
                  {connection && agentMethods.map(method => (
                    <button key={method.id} type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy}
                      onClick={() => { clearVerifyFeedback(connection.id); void loginWithMethod(connection.id, method.id); }}>
                      <span className="mc-menu-content">
                        <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><LogIn size={15} /></span>
                        <span className="flex-fill truncate">{method.name || t("授权登录")}</span>
                      </span>
                    </button>
                  ))}
                  {terminalCommand && (
                    <div className="mc-account-terminal-box">
                      <p className="mc-account-detail-note">{t("在终端执行以下命令登录，完成后点击验证连接：")}</p>
                      <code className="mc-account-command-code">{terminalCommand}</code>
                      <div className="mc-account-inline-actions mc-account-inline-actions--wrap">
                        <button
                          type="button"
                          role="menuitem"
                          className="mc-account-inline-btn is-primary"
                          onClick={() => runTerminalLogin(terminalCommand)}
                        >
                          <Terminal size={12} aria-hidden="true" />
                          <span>{t("在内置终端登录")}</span>
                        </button>
                        <button type="button" role="menuitem" className="mc-account-inline-btn"
                          onClick={() => copyText(terminalCommand, "已复制登录命令")}>
                          <Copy size={12} aria-hidden="true" />
                          <span>{t("复制命令")}</span>
                        </button>
                        <button type="button" role="menuitem" className="mc-account-inline-btn" disabled={busy || isVerifying}
                          onClick={() => { if (connection) void triggerVerify(connection); else void login(providerId); }}>
                          <RefreshCw size={12} className={isVerifying ? "mc-account-spin" : undefined} aria-hidden="true" />
                          <span>{t(isVerifying ? "正在验证…" : "检测本机登录")}</span>
                        </button>
                      </div>
                    </div>
                  )}
                  {effectiveEnvVarMethods.map(method => {
                    const envNames = method.env_var_names ?? [];
                    const scopeKey = connection?.id ?? `provider:${providerId}`;
                    const configuredSet = new Set(connection?.auth.configured_env_vars ?? []);
                    return (
                      <div key={method.id} className="mc-account-terminal-box">
                        <p className="mc-account-detail-note">
                          {method.description || t("在此填写并保存环境变量凭据后会自动注入该智能体。")}
                        </p>
                        {envNames.length > 0 && (
                          <code className="mc-account-command-code">{envNames.join(", ")}</code>
                        )}
                        {envNames.length > 0 && (
                          <div className="mc-account-env-form">
                            {envNames.map(envName => {
                              const draftKey = `${scopeKey}:${envName}`;
                              const configured = configuredSet.has(envName);
                              return (
                                <label key={envName} className="mc-account-env-field">
                                  <span className="mc-account-env-label">
                                    <span>{envName}</span>
                                    {configured && <span className="mc-account-env-saved">{t("已配置（输入新值覆盖）")}</span>}
                                  </span>
                                  <input
                                    type="password"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="mc-account-code-input"
                                    placeholder={configured ? t("已配置（输入新值覆盖）") : envName}
                                    value={envDrafts[draftKey] ?? ""}
                                    onChange={e => setEnvDrafts(prev => ({ ...prev, [draftKey]: e.target.value }))}
                                    onKeyDown={e => {
                                      if (isImeComposing(e)) {
                                        if (e.key === "Escape") e.stopPropagation();
                                        return;
                                      }
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        if (busy || isVerifying) return;
                                        void handleSaveEnvSecrets(providerId, connection, envNames);
                                      }
                                    }}
                                  />
                                </label>
                              );
                            })}
                          </div>
                        )}
                        <div className="mc-account-inline-actions mc-account-inline-actions--wrap">
                          {envNames.length > 0 && (
                            <button
                              type="button"
                              role="menuitem"
                              className="mc-account-inline-btn is-primary"
                              disabled={busy || isVerifying}
                              onClick={() => void handleSaveEnvSecrets(providerId, connection, envNames)}
                            >
                              <LockKeyhole size={12} aria-hidden="true" />
                              <span>{t("保存并验证")}</span>
                            </button>
                          )}
                          {envNames.length > 0 && (
                            <button type="button" role="menuitem" className="mc-account-inline-btn"
                              onClick={() => copyText(envNames.join(" "), "已复制环境变量")}>
                              <Copy size={12} aria-hidden="true" />
                              <span>{t("复制变量名")}</span>
                            </button>
                          )}
                          {method.link && (
                            <button type="button" role="menuitem" className="mc-account-inline-btn"
                              onClick={() => void openPreferredWebLink(method.link!)}>
                              <ExternalLink size={12} aria-hidden="true" />
                              <span>{t("配置说明")}</span>
                            </button>
                          )}
                          {connection && (
                            <button type="button" role="menuitem" className="mc-account-inline-btn" disabled={busy || isVerifying}
                              onClick={() => void triggerVerify(connection)}>
                              <RefreshCw size={12} className={isVerifying ? "mc-account-spin" : undefined} aria-hidden="true" />
                              <span>{t(isVerifying ? "正在验证…" : "验证连接")}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {!terminalCommand && effectiveEnvVarMethods.length === 0 && provider?.login_mode !== "browser" && (
                    <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy || isVerifying}
                      onClick={() => { if (connection) void triggerVerify(connection); else void login(providerId); }}>
                      <span className="mc-menu-content">
                        <span aria-hidden="true" className="mc-menu-leading-icon shrink-0">
                          <RefreshCw size={15} className={isVerifying ? "mc-account-spin" : undefined} />
                        </span>
                        <span className="flex-fill truncate">{t(isVerifying ? "正在验证…" : "验证连接")}</span>
                      </span>
                    </button>
                  )}
                  {connection && provider?.supports_multi_account && (
                    <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy}
                      onClick={() => void handleAddAnother(providerId)}>
                      <span className="mc-menu-content">
                        <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><Plus size={15} /></span>
                        <span className="flex-fill truncate">{t("添加另一个账号")}</span>
                      </span>
                    </button>
                  )}
                  {hasError && connection && connection.auth.status === "error" && Boolean(connection.auth.label) && (provider?.login_mode === "browser" || connection.auth.supports_logout) && (
                    <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" disabled={busy}
                      onClick={() => { clearVerifyFeedback(connection.id); void logout(connection.id); }}>
                      <span className="mc-menu-content">
                        <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><LogOut size={15} /></span>
                        <span className="flex-fill truncate">{t("退出登录")}</span>
                      </span>
                    </button>
                  )}
                  {renderUninstallRow()}
                  {connection && (
                    <button type="button" role="menuitem" className="mc-menu-item mc-account-nav-row" style={{ color: "var(--state-danger)" }}
                      disabled={busy} onClick={() => void handleRemoveConnection(connection, name)}>
                      <span className="mc-menu-content">
                        <span aria-hidden="true" className="mc-menu-leading-icon shrink-0"><Trash2 size={15} /></span>
                        <span className="flex-fill truncate">{t("移除连接")}</span>
                      </span>
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </>
    );
  };

  const viewWidthClass = view.kind === "accounts"
    ? "mc-account-view-accounts"
    : view.kind === "detail"
      ? "mc-account-view-detail"
      : view.kind === "help"
        ? "mc-profile-help-menu"
        : "mc-profile-menu-rail";

  const surfaceAriaLabel = view.kind === "accounts"
    ? t("订阅账号")
    : view.kind === "help"
      ? t("帮助")
      : view.kind === "detail"
        ? (findDetailEntry(view.providerId, view.connectionId)?.name || view.providerId)
        : anchor?.textContent ?? t("打开个人资料菜单");

  return createPortal(
    <div
      ref={surfaceRef}
      role="menu"
      tabIndex={-1}
      aria-label={surfaceAriaLabel}
      className={`context-menu-surface mc-account-drilldown-menu ${viewWidthClass}`}
      onKeyDown={handleKeyDown}
      style={{
        ...menuSurfaceBaseStyle,
        ...style,
        left: placed.x,
        top: placed.y,
      }}
    >
      {view.kind === "root" && renderRoot()}
      {view.kind === "accounts" && renderAccounts()}
      {view.kind === "detail" && renderDetail(view.providerId, view.connectionId)}
      {view.kind === "help" && renderHelp()}
    </div>,
    document.body,
  );
}
