import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronDown, Settings, Webhook, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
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

const HOOKS_UPDATED_EVENT = "minicode:hooks-settings-updated";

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

const pendingSignature = (workspaceRoot: string, hooks: ComposerReviewHook[]): string =>
  `${workspaceRoot}::${hooks.map((hook) => `${hook.key}@${hook.current_hash}`).sort().join("|")}`;

export function ComposerHooksReviewBanner({ wide = false }: { wide?: boolean }) {
  const { locale } = useI18n();
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const isConnected = useAppStore((state) => state.isConnected);
  const [snapshot, setSnapshot] = useState<HooksSnapshot | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [overrideWarning, setOverrideWarning] = useState("");
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const dialogId = useId();
  const isEn = locale === "en-US";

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
    const root = workingDirectory.trim();
    if (!root || !isConnected) {
      setSnapshot(null);
      setPopoverOpen(false);
      setError("");
      setOverrideWarning("");
      return;
    }
    const controller = new AbortController();
    void fetchHooks(root, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setSnapshot(data);
        setError("");
        const layerWarnings = (data?.warnings ?? []).filter((warning) =>
          /override|layer|managed|policy|覆盖|配置层/i.test(warning),
        );
        setOverrideWarning(layerWarnings[0] ?? "");
      })
      .catch(() => {
        // Silently ignore when hooks endpoint is unavailable (e.g. offline/mocked environments)
        if (!controller.signal.aborted) {
          setSnapshot(null);
        }
      });
    return () => controller.abort();
  }, [workingDirectory, isConnected, revision, fetchHooks]);

  useEffect(() => {
    const onExternalUpdate = () => setRevision((value) => value + 1);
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
    () => pendingSignature(workingDirectory.trim(), pendingHooks),
    [workingDirectory, pendingHooks],
  );

  useEffect(() => {
    setSelectedKeys((previous) => {
      const valid = new Set(pendingHooks.map((hook) => hook.key));
      const kept = previous.filter((key) => valid.has(key));
      return kept.length > 0 ? kept : pendingHooks.map((hook) => hook.key);
    });
  }, [pendingHooks]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  if (pendingHooks.length === 0 || dismissedSignature === signature) {
    return null;
  }

  const approveHooks = async (targets: ComposerReviewHook[]) => {
    if (busy || targets.length === 0) return;
    const root = workingDirectory.trim();
    setBusy(true);
    setError("");
    try {
      const response = await fetchWithTimeout(new URL("/api/settings/hooks", apiBase()), {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          workspace_root: root,
          updates: targets.map((hook) => ({
            key: hook.key,
            enabled: true,
            trusted_hash: hook.current_hash,
          })),
        }),
      });
      if (!response.ok) {
        const message = errorMessageFromResponseText(await response.text(), response.statusText);
        if (/override|layer|覆盖/i.test(message)) {
          setOverrideWarning(message);
        }
        throw new Error(message);
      }
      const next = (await response.json()) as HooksSnapshot;
      setSnapshot(next);
      window.dispatchEvent(new CustomEvent(HOOKS_UPDATED_EVENT));
      const remaining = (next.hooks ?? []).filter(hookNeedsReview);
      if (remaining.length === 0) {
        setPopoverOpen(false);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const toggleSelectHook = (key: string) => {
    setSelectedKeys((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
    );
  };

  const openHooksSettings = () => {
    setPopoverOpen(false);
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
            onClick={() => setPopoverOpen((value) => !value)}
          >
            <span>{isEn ? "Review" : "审查"}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="composer-hooks-review-dismiss"
            aria-label={isEn ? "Dismiss hooks review" : "暂不处理钩子审查"}
            onClick={() => {
              setPopoverOpen(false);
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
              onClick={() => setPopoverOpen(false)}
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
                  setPopoverOpen(false);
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
