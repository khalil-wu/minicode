import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronDown, Settings, Webhook, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { currentSettingsHost } from "../protocol/settings-host";
import { normalizeWorkspaceRoot, workspaceRootsEqual } from "../lib/workspace-path";
import { useAppStore } from "../stores";
import "./ComposerHooksReviewBanner.css";

export interface ComposerReviewHook {
  key: string;
  event: string;
  handler_type: string;
  matcher: string | null;
  command: string | null;
  prompt: string | null;
  url: string | null;
  server?: string | null;
  tool?: string | null;
  source_path: string;
  source: string;
  plugin_id: string | null;
  enabled: boolean;
  is_managed: boolean;
  current_hash: string;
  trust_status: string;
  timeout_seconds: number | null;
}

interface HooksSnapshot {
  hooks: ComposerReviewHook[];
  warnings?: string[];
  errors?: Array<{ path: string; message: string }>;
}

interface HooksUpdatedEventDetail {
  workspaceRoot?: string;
  ownerKey?: string;
}

const HOOKS_UPDATED_EVENT = "minicode:hooks-settings-updated";

const hooksReviewOwnerKeyFor = (hostId: string, workspaceRoot: string): string => {
  const trimmed = workspaceRoot.trim();
  return trimmed ? JSON.stringify([hostId || "local", normalizeWorkspaceRoot(trimmed)]) : "";
};

const hookNeedsReview = (hook: ComposerReviewHook): boolean =>
  !hook.is_managed && (hook.trust_status === "untrusted" || hook.trust_status === "modified");

const formatEventLabel = (event: string): string =>
  event
    .split("_")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");

const describeHookTarget = (hook: ComposerReviewHook): string => {
  if (hook.handler_type === "mcp_tool") {
    return [hook.server, hook.tool].filter(Boolean).join(".") || "mcp_tool";
  }
  return hook.command || hook.url || hook.prompt || hook.handler_type;
};

const pendingSignature = (ownerKey: string, hooks: ComposerReviewHook[]): string =>
  `${ownerKey}::${hooks.map((hook) => `${hook.key}@${hook.current_hash}`).sort().join("|")}`;

export function ComposerHooksReviewBanner({ wide = false }: { wide?: boolean }) {
  const { locale } = useI18n();
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const isConnected = useAppStore((state) => state.isConnected);
  const root = workingDirectory.trim();
  const hostId = currentSettingsHost().id || "local";
  const ownerKey = hooksReviewOwnerKeyFor(hostId, root);
  const [snapshotState, setSnapshotState] = useState<{ ownerKey: string; data: HooksSnapshot } | null>(null);
  const [popoverState, setPopoverState] = useState<{ ownerKey: string; open: boolean }>({ ownerKey: "", open: false });
  const [selectedState, setSelectedState] = useState<{ ownerKey: string; keys: string[] }>({ ownerKey: "", keys: [] });
  const [busyOwnerKey, setBusyOwnerKey] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{ ownerKey: string; message: string }>({ ownerKey: "", message: "" });
  const [overrideWarningState, setOverrideWarningState] = useState<{ ownerKey: string; message: string }>({ ownerKey: "", message: "" });
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const activeOwnerRef = useRef(ownerKey);
  const activeRootRef = useRef(root);
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const approveSeqRef = useRef(0);
  activeOwnerRef.current = ownerKey;
  activeRootRef.current = root;
  const dialogId = useId();
  const isEn = locale === "en-US";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const snapshot = snapshotState && snapshotState.ownerKey === ownerKey ? snapshotState.data : null;
  const popoverOpen = Boolean(ownerKey && popoverState.ownerKey === ownerKey && popoverState.open);
  const selectedKeys = selectedState.ownerKey === ownerKey ? selectedState.keys : [];
  const busy = Boolean(ownerKey && busyOwnerKey === ownerKey);
  const error = errorState.ownerKey === ownerKey ? errorState.message : "";
  const overrideWarning = overrideWarningState.ownerKey === ownerKey ? overrideWarningState.message : "";

  const setPopoverOpenForOwner = useCallback((open: boolean | ((previous: boolean) => boolean)) => {
    const targetOwner = activeOwnerRef.current;
    setPopoverState((current) => {
      const currentOpen = Boolean(targetOwner && current.ownerKey === targetOwner && current.open);
      const nextOpen = typeof open === "function" ? open(currentOpen) : open;
      return { ownerKey: targetOwner, open: Boolean(targetOwner && nextOpen) };
    });
  }, []);

  const fetchHooks = useCallback(async (workspaceRoot: string, signal: AbortSignal) => {
    const url = new URL("/api/settings/hooks", apiBase());
    url.searchParams.set("workspace_root", workspaceRoot);
    const response = await fetchWithTimeout(url, {
      headers: authHeaders(),
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    const data = (await response.json()) as HooksSnapshot;
    if (!data || !Array.isArray(data.hooks)) return null;
    return data;
  }, []);

  useEffect(() => {
    const requestOwnerKey = ownerKey;
    const requestRoot = root;
    const requestSeq = ++fetchSeqRef.current;
    if (!requestRoot || !requestOwnerKey || !isConnected) {
      setSnapshotState(null);
      setPopoverState({ ownerKey: requestOwnerKey, open: false });
      setSelectedState({ ownerKey: requestOwnerKey, keys: [] });
      setErrorState({ ownerKey: requestOwnerKey, message: "" });
      setOverrideWarningState({ ownerKey: requestOwnerKey, message: "" });
      return;
    }
    setSnapshotState((current) => (current?.ownerKey === requestOwnerKey ? current : null));
    setPopoverState((current) => (current.ownerKey === requestOwnerKey ? current : { ownerKey: requestOwnerKey, open: false }));
    setSelectedState((current) => (current.ownerKey === requestOwnerKey ? current : { ownerKey: requestOwnerKey, keys: [] }));
    setErrorState((current) => (current.ownerKey === requestOwnerKey ? current : { ownerKey: requestOwnerKey, message: "" }));
    setOverrideWarningState((current) => (current.ownerKey === requestOwnerKey ? current : { ownerKey: requestOwnerKey, message: "" }));
    const controller = new AbortController();
    void fetchHooks(requestRoot, controller.signal)
      .then((data) => {
        if (
          controller.signal.aborted
          || !mountedRef.current
          || activeOwnerRef.current !== requestOwnerKey
          || fetchSeqRef.current !== requestSeq
        ) {
          return;
        }
        setSnapshotState(data ? { ownerKey: requestOwnerKey, data } : null);
        setErrorState({ ownerKey: requestOwnerKey, message: "" });
        const layerWarnings = (data?.warnings ?? []).filter((warning) =>
          /override|layer|managed|policy|覆盖|配置层/i.test(warning),
        );
        setOverrideWarningState({ ownerKey: requestOwnerKey, message: layerWarnings[0] ?? "" });
      })
      .catch(() => {
        // Silently ignore when hooks endpoint is unavailable (e.g. offline/mocked environments)
        if (
          !controller.signal.aborted
          && mountedRef.current
          && activeOwnerRef.current === requestOwnerKey
          && fetchSeqRef.current === requestSeq
        ) {
          setSnapshotState((current) => (current?.ownerKey === requestOwnerKey ? null : current));
        }
      });
    return () => controller.abort();
  }, [ownerKey, root, isConnected, revision, fetchHooks]);

  useEffect(() => {
    const onExternalUpdate = (event: Event) => {
      const detail = (event as CustomEvent<HooksUpdatedEventDetail | undefined>).detail;
      if (detail?.ownerKey && detail.ownerKey !== activeOwnerRef.current) return;
      if (!detail?.ownerKey && detail?.workspaceRoot && !workspaceRootsEqual(detail.workspaceRoot, activeRootRef.current)) return;
      setRevision((value) => value + 1);
    };
    window.addEventListener(HOOKS_UPDATED_EVENT, onExternalUpdate);
    return () => window.removeEventListener(HOOKS_UPDATED_EVENT, onExternalUpdate);
  }, []);

  const pendingHooks = useMemo(() => {
    const hooks = snapshot?.hooks ?? [];
    const needingReview = hooks.filter(hookNeedsReview);
    const projectPending = needingReview.filter((hook) => hook.source === "project");
    return projectPending.length > 0 ? projectPending : needingReview;
  }, [snapshot]);

  const signature = useMemo(
    () => pendingSignature(ownerKey, pendingHooks),
    [ownerKey, pendingHooks],
  );

  useEffect(() => {
    setSelectedState((previous) => {
      const valid = new Set(pendingHooks.map((hook) => hook.key));
      const priorKeys = previous.ownerKey === ownerKey ? previous.keys : [];
      const kept = priorKeys.filter((key) => valid.has(key));
      return {
        ownerKey,
        keys: kept.length > 0 ? kept : pendingHooks.map((hook) => hook.key),
      };
    });
  }, [ownerKey, pendingHooks]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setPopoverOpenForOwner(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPopoverOpenForOwner(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen, setPopoverOpenForOwner]);

  if (!ownerKey || pendingHooks.length === 0 || dismissedSignature === signature) {
    return null;
  }

  const approveHooks = async (targets: ComposerReviewHook[]) => {
    if (busy || targets.length === 0 || !ownerKey || !root) return;
    if (!snapshotState || snapshotState.ownerKey !== ownerKey) return;
    const requestOwnerKey = ownerKey;
    const requestRoot = root;
    const requestSeq = ++approveSeqRef.current;
    const updates = targets.map((hook) => ({
      key: hook.key,
      enabled: true,
      trusted_hash: hook.current_hash,
    }));
    setBusyOwnerKey(requestOwnerKey);
    setErrorState({ ownerKey: requestOwnerKey, message: "" });
    try {
      const response = await fetchWithTimeout(new URL("/api/settings/hooks", apiBase()), {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          workspace_root: requestRoot,
          updates,
        }),
      });
      if (!response.ok) {
        const message = errorMessageFromResponseText(await response.text(), response.statusText);
        if (mountedRef.current && activeOwnerRef.current === requestOwnerKey && approveSeqRef.current === requestSeq) {
          if (/override|layer|覆盖/i.test(message)) {
            setOverrideWarningState({ ownerKey: requestOwnerKey, message });
          }
        }
        throw new Error(message);
      }
      const next = (await response.json()) as HooksSnapshot;
      window.dispatchEvent(new CustomEvent<HooksUpdatedEventDetail>(HOOKS_UPDATED_EVENT, {
        detail: { workspaceRoot: requestRoot, ownerKey: requestOwnerKey },
      }));
      if (!mountedRef.current || activeOwnerRef.current !== requestOwnerKey || approveSeqRef.current !== requestSeq) {
        return;
      }
      setSnapshotState({ ownerKey: requestOwnerKey, data: next });
      const remaining = (next.hooks ?? []).filter(hookNeedsReview);
      if (remaining.length === 0) {
        setPopoverState({ ownerKey: requestOwnerKey, open: false });
      }
    } catch (reason) {
      if (mountedRef.current && activeOwnerRef.current === requestOwnerKey && approveSeqRef.current === requestSeq) {
        setErrorState({ ownerKey: requestOwnerKey, message: reason instanceof Error ? reason.message : String(reason) });
      }
    } finally {
      if (mountedRef.current) {
        setBusyOwnerKey((current) => (current === requestOwnerKey ? null : current));
      }
    }
  };

  const toggleSelectHook = (key: string) => {
    setSelectedState((current) => {
      const existing = current.ownerKey === ownerKey ? current.keys : [];
      return {
        ownerKey,
        keys: existing.includes(key) ? existing.filter((item) => item !== key) : [...existing, key],
      };
    });
  };

  const openHooksSettings = () => {
    setPopoverOpenForOwner(false);
    useAppStore.getState().setSettingsTab("hooks");
    useAppStore.setState({ settingsOpen: true });
  };

  const selectedTargets = pendingHooks.filter((hook) => selectedKeys.includes(hook.key));
  const nonOverrideWarnings = (snapshot?.warnings ?? []).filter((warning) => warning !== overrideWarning);

  return (
    <div
      ref={wrapperRef}
      className="composer-hooks-review-root"
      style={{ width: wide ? "var(--chat-wide-axis-width)" : "var(--chat-composer-axis-width)" }}
    >
      <div className="composer-hooks-review-banner" role="region" aria-label={isEn ? "Project hooks review" : "项目钩子审查"}>
        <span className="composer-hooks-review-copy">
          <Webhook size={14} aria-hidden="true" />
          <span className="composer-hooks-review-title">
            {isEn ? "Project hooks need approval" : "项目钩子需要审查"}
          </span>
          <span className="composer-hooks-review-count" data-testid="composer-hooks-pending-count">
            {isEn ? `${pendingHooks.length} pending` : `${pendingHooks.length} 个待批准`}
          </span>
        </span>
        <span className="composer-hooks-review-actions">
          <button
            type="button"
            className="composer-hooks-review-btn"
            data-primary="true"
            aria-expanded={popoverOpen}
            aria-controls={dialogId}
            onClick={() => setPopoverOpenForOwner((value) => !value)}
          >
            <span>{isEn ? "Review" : "审查"}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="composer-hooks-review-dismiss"
            aria-label={isEn ? "Dismiss hooks review" : "暂不处理钩子审查"}
            onClick={() => {
              setPopoverOpenForOwner(false);
              setDismissedSignature(signature);
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </span>
      </div>

      {popoverOpen && (
        <div
          id={dialogId}
          className="composer-hooks-review-popover"
          data-composer-overlay="true"
          role="dialog"
          aria-label={isEn ? "Review project hooks" : "项目钩子审查详情"}
        >
          <header className="composer-hooks-review-popover-header">
            <div className="composer-hooks-review-popover-heading">
              <strong>{isEn ? "Project Hooks Review" : "项目钩子审查"}</strong>
              <p>
                {isEn
                  ? "Hooks run outside the sandbox. Review commands before allowing them in this project."
                  : "钩子将在沙箱外运行，请确认命令与脚本来源可靠后再允许启用。"}
              </p>
            </div>
            <button
              type="button"
              className="composer-hooks-review-dismiss"
              aria-label={isEn ? "Close hooks review" : "关闭钩子审查"}
              onClick={() => setPopoverOpenForOwner(false)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </header>

          {overrideWarning && (
            <div className="composer-hooks-review-warning" role="status" data-testid="composer-hooks-override-warning">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {isEn
                  ? `Config layer override: ${overrideWarning}`
                  : `存在更高优先级配置层覆盖：${overrideWarning}`}
              </span>
            </div>
          )}

          {nonOverrideWarnings.length > 0 && (
            <div className="composer-hooks-review-warning" role="status">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{nonOverrideWarnings.join(" · ")}</span>
            </div>
          )}

          {error && <p role="alert" className="composer-hooks-review-error">{error}</p>}

          <div className="composer-hooks-review-list">
            {pendingHooks.map((hook) => {
              const checked = selectedKeys.includes(hook.key);
              const badge = hook.trust_status === "modified"
                ? (isEn ? "Modified" : "已修改")
                : (isEn ? "New" : "新钩子");
              return (
                <div className="composer-hooks-review-item" key={hook.key}>
                  <label className="composer-hooks-review-checkbox">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      aria-label={isEn ? `Select hook ${hook.event}` : `选择钩子 ${hook.event}`}
                      onChange={() => toggleSelectHook(hook.key)}
                    />
                  </label>
                  <div className="composer-hooks-review-item-body">
                    <div className="composer-hooks-review-item-meta">
                      <span className="composer-hooks-review-event">{formatEventLabel(hook.event)}</span>
                      <span className="composer-hooks-review-status" data-status={hook.trust_status}>{badge}</span>
                      {hook.matcher && <code className="composer-hooks-review-matcher">{hook.matcher}</code>}
                    </div>
                    <pre className="composer-hooks-review-command">{describeHookTarget(hook)}</pre>
                    <div className="composer-hooks-review-source" title={hook.source_path}>{hook.source_path}</div>
                  </div>
                  <button
                    type="button"
                    className="composer-hooks-review-btn"
                    disabled={busy}
                    aria-label={isEn ? `Allow ${hook.event}` : `允许 ${hook.event}`}
                    onClick={() => { void approveHooks([hook]); }}
                  >
                    <Check size={12} aria-hidden="true" />
                    <span>{isEn ? "Allow" : "允许"}</span>
                  </button>
                </div>
              );
            })}
          </div>

          <footer className="composer-hooks-review-footer">
            <button
              type="button"
              className="composer-hooks-review-link"
              onClick={openHooksSettings}
            >
              <Settings size={13} aria-hidden="true" />
              <span>{isEn ? "Manage in Settings" : "在设置中管理"}</span>
            </button>
            <div className="composer-hooks-review-footer-actions">
              <button
                type="button"
                className="composer-hooks-review-btn"
                disabled={busy}
                onClick={() => {
                  setPopoverOpenForOwner(false);
                  setDismissedSignature(signature);
                }}
              >
                {isEn ? "Dismiss" : "暂不处理"}
              </button>
              {selectedTargets.length > 0 && selectedTargets.length < pendingHooks.length && (
                <button
                  type="button"
                  className="composer-hooks-review-btn"
                  disabled={busy}
                  onClick={() => { void approveHooks(selectedTargets); }}
                >
                  {isEn ? `Allow selected (${selectedTargets.length})` : `允许所选 (${selectedTargets.length})`}
                </button>
              )}
              <button
                type="button"
                className="composer-hooks-review-btn"
                data-primary="true"
                disabled={busy}
                onClick={() => { void approveHooks(pendingHooks); }}
              >
                {isEn ? "Allow all" : "全部允许"}
              </button>
            </div>
          </footer>
        </div>
      )}
    </div>
  );
}
