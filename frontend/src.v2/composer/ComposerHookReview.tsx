import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tip } from "../components/Tooltip";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { useI18n } from "../i18n";
import { Check, ChevronDown, LoaderCircle } from "../lib/icons";
import { normalizeWorkspaceRoot, workspaceRootsEqual } from "../lib/workspace-path";
import { currentSettingsHost, settingsRequest } from "../protocol/settings-host";
import { useAppStore } from "../stores";
import "./ComposerHookReview.css";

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
  status_message?: string | null;
  timeout_seconds: number | null;
}

interface HooksSnapshot {
  hooks: ComposerReviewHook[];
  entries?: Array<{ cwd?: string | null; hooks: ComposerReviewHook[] }>;
  warnings?: string[];
  trust_overridden?: boolean;
  overridden_keys?: string[];
}

type Owner = { hostId: string; root: string; ownerKey: string };
type Review = { hooks: ComposerReviewHook[]; warnings: string[] };
type Update = { workspaceRoot?: string; ownerKey?: string };
const hooksUpdated = "minicode:hooks-settings-updated";

function reviewForRoot(data: HooksSnapshot, root: string): Review {
  // The settings service groups by source. Only project buckets have a cwd.
  // Older, single-root responses only supplied the flat list.
  const rows = data.entries
    ? data.entries.filter(entry => entry.cwd && workspaceRootsEqual(entry.cwd, root)).flatMap(entry => entry.hooks)
    : data.hooks.filter(hook => hook.source === "project");
  const hooks = new Map<string, ComposerReviewHook>();
  for (const hook of rows) {
    if (hook.enabled && !hook.is_managed && (hook.trust_status === "untrusted" || hook.trust_status === "modified")
      && !hooks.has(hook.key)) hooks.set(hook.key, hook);
  }
  return { hooks: [...hooks.values()], warnings: data.warnings ?? [] };
}

export function ComposerHookReview() {
  const root = useAppStore(state => state.workingDirectory.trim());
  const connected = useAppStore(state => state.isConnected);
  if (!root || !connected) return null;
  const hostId = currentSettingsHost().id || "local";
  const ownerKey = JSON.stringify([hostId, normalizeWorkspaceRoot(root)]);
  return <WorkspaceHookReview key={ownerKey} hostId={hostId} root={root} ownerKey={ownerKey} />;
}

function WorkspaceHookReview({ hostId, root, ownerKey }: Owner) {
  const { formatMessage } = useI18n();
  const [pending, setPending] = useState<Review>({ hooks: [], warnings: [] });
  const [review, setReview] = useState<Review | null>(null);
  const [revision, setRevision] = useState(0);
  const read = useRef<AbortController | null>(null);
  const ownUpdate = useRef<Update | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    read.current = controller;
    void settingsRequest<HooksSnapshot>(hostId, "read-hooks", { workspace_root: root }, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setPending(reviewForRoot(data, root));
      }).catch(() => {
        if (!controller.signal.aborted) setPending({ hooks: [], warnings: [] });
      });
    return () => controller.abort();
  }, [hostId, root, revision]);

  useEffect(() => {
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<Update>).detail;
      if (detail && detail === ownUpdate.current) return;
      if (detail?.ownerKey ? detail.ownerKey !== ownerKey
        : detail?.workspaceRoot && !workspaceRootsEqual(detail.workspaceRoot, root)) return;
      setRevision(value => value + 1);
    };
    window.addEventListener(hooksUpdated, refresh);
    return () => window.removeEventListener(hooksUpdated, refresh);
  }, [ownerKey, root]);

  if (!pending.hooks.length && !review) return null;
  const tooltip = formatMessage({ id: "composer.hooks.review.tooltip" }, { count: pending.hooks.length });
  return <>
    <Tip content={tooltip} side="top">
      <button type="button" className="composer-hook-review" aria-description={tooltip}
        aria-label={formatMessage({ id: "composer.hooks.review.label" })} onClick={() => setReview(pending)}>
        <svg aria-hidden="true" data-source-icon="hook-light-20" width="20" height="20" viewBox="0 0 20 20">
          <path d="M10 1.98438c1.75 0 3.17188 1.42187 3.17188 3.17187 0 1.51563-1.07813 2.78125-2.5 3.09375v5.54688c0 1.46875 1.1875 2.65625 2.65625 2.65625 1.46875 0.01562 2.67187-1.1875 2.67187-2.65625v-1.34375l-1.23437 0.90625c-0.29688 0.21875-0.71875 0.14062-0.92188-0.15625-0.21875-0.29688-0.15625-0.70313 0.14063-0.92188l1.92187-1.40625c0.59375-0.42187 1.42188 0 1.42188 0.73438v2.1875c0 2.20312-1.79688 4-4.01563 4-1.39062-0.01563-2.60937-0.71875-3.3125-1.79688-0.71875 1.0625-1.9375 1.78125-3.32812 1.78125-2.21875 0-4-1.79687-4-4v-2.17187c0-0.6875 0.71875-1.10938 1.29687-0.79688l0.125 0.0625 1.92188 1.40625c0.29687 0.21875 0.35937 0.625 0.14062 0.92188-0.20312 0.29687-0.625 0.375-0.92187 0.15625l-1.23438-0.90625v1.32812c0 1.46875 1.1875 2.67188 2.67188 2.67188 1.46875 0 2.65625-1.20313 2.65625-2.67188v-5.53125c-1.42188-0.3125-2.5-1.57812-2.5-3.09375 0-1.75 1.42187-3.17187 3.17187-3.17187zM10 3.3125c-1.01562 0-1.82812 0.82813-1.82812 1.84375 0 1.01563 0.8125 1.82813 1.82812 1.82813 1.01563 0 1.82813-0.8125 1.82813-1.82813 0-1.01562-0.8125-1.84375-1.82813-1.84375z" fillRule="evenodd" clipRule="evenodd" fill="currentColor"/>
        </svg>
        <span aria-hidden="true" />
      </button>
    </Tip>
    {review && <HookReviewDialog review={review} hostId={hostId} root={root} onClose={() => setReview(null)}
      onSaved={data => {
        read.current?.abort();
        setPending(reviewForRoot(data, root));
        setReview(null);
        const detail = { workspaceRoot: root, ownerKey };
        ownUpdate.current = detail;
        window.dispatchEvent(new CustomEvent<Update>(hooksUpdated, { detail }));
      }} />}
  </>;
}

function HookDetails({ hook }: { hook: ComposerReviewHook }) {
  const { locale, formatMessage } = useI18n();
  const label = (field: string) => formatMessage({ id: "settings.hooks.event." + field });
  const event = hook.event.split("_").map(part => part[0]?.toUpperCase() + part.slice(1)).join("");
  return <dl>
    <dt>{label("source")}</dt><dd title={hook.source_path}>{formatMessage({ id: "composer.hooks.review.project" })}</dd>
    <dt>{label("hookType")}</dt><dd>{event}</dd>
    {hook.handler_type === "command" && <><dt>{label("command")}</dt><dd><code className="hook-command">{hook.command}</code></dd></>}
    {hook.handler_type === "mcp_tool" && <>
      <dt>{label("server")}</dt><dd><code>{hook.server}</code></dd>
      <dt>{label("tool")}</dt><dd><code>{hook.tool}</code></dd>
    </>}
    {(hook.handler_type === "prompt" || hook.handler_type === "agent") && <>
      <dt>{label("handler")}</dt><dd>{label(hook.handler_type + "Handler")}</dd>
    </>}
    {hook.handler_type === "http" && <><dt>{label("handler")}</dt><dd>http <code>{hook.url}</code></dd></>}
    {hook.matcher != null && <><dt>{label("matcher")}</dt><dd><code>{hook.matcher}</code></dd></>}
    {hook.timeout_seconds != null && <><dt>{label("timeout")}</dt><dd>{new Intl.NumberFormat(locale,
      { style: "unit", unit: "second", unitDisplay: "narrow" }).format(hook.timeout_seconds)}</dd></>}
  </dl>;
}

type Action = "selected" | "all";
function HookReviewDialog({ review, hostId, root, onClose, onSaved }: {
  review: Review; hostId: string; root: string; onClose(): void; onSaved(data: HooksSnapshot): void;
}) {
  const { formatMessage, formatRichMessage } = useI18n();
  const id = useId();
  const dialog = useFocusTrap(true);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [selected, setSelected] = useState(new Set<string>());
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<"error" | "overridden" | null>(null);
  const firstPress = useRef<{ key: string; checked: boolean } | null>(null);
  const text = (name: string) => formatMessage({ id: "composer.hooks.review." + name });
  const close = () => { if (!busy) onClose(); };
  useEscapeKey(close, true, dialog);

  const approve = async (action: Action) => {
    // Submit the hashes shown at click time. Never enable a hook as a side effect of trusting it.
    const targets = action === "all" ? review.hooks : review.hooks.filter(hook => selected.has(hook.key));
    if (busy || !targets.length) return;
    setError(null);
    setBusy(action);
    try {
      const data = await settingsRequest<HooksSnapshot>(hostId, "update-hooks", {
        workspace_root: root, updates: targets.map(hook => ({ key: hook.key, trusted_hash: hook.current_hash })),
      });
      if (data.trust_overridden || targets.some(hook => data.overridden_keys?.includes(hook.key))) {
        setError("overridden");
      } else onSaved(data);
    } catch (cause) {
      setError(/overrid|higher[- ]precedence|覆盖/i.test(String(cause)) ? "overridden" : "error");
    } finally { setBusy(null); }
  };

  return createPortal(<div className="composer-hook-overlay" data-composer-overlay="true"
    onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) close(); }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}
      data-composer-overlay="true" className="composer-hook-dialog">
      <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); void approve("selected"); }}>
        <h2 id={id}>{text("title")}</h2>
        <div className="composer-hook-list">
          {review.hooks.map((hook, index) => {
            const key = hook.key, checked = selected.has(key), open = expanded.has(key);
            const inputId = id + "-" + index;
            const statusMessage = hook.status_message?.trim();
            const title = formatMessage({ id: statusMessage ? "settings.hooks.event.numberedHookTitle" : "settings.hooks.event.fallbackHookTitle" },
              { index: index + 1, statusMessage: statusMessage ?? "" });
            const modified = hook.trust_status === "modified";
            const select = (value: boolean) => setSelected(previous => withKey(previous, key, value));
            return <div className="composer-hook-item" key={key} role="presentation" data-selected={checked || undefined}
              onMouseDown={event => { if (event.detail === 1) firstPress.current = { key, checked }; }}
              onClick={event => {
                if (busy || !(event.target instanceof Element) || event.target.closest("button, input, label")) return;
                const selection = event.currentTarget.ownerDocument.getSelection();
                if (selection && !selection.isCollapsed) {
                  if (event.detail > 1 && firstPress.current?.key === key) select(firstPress.current.checked);
                  return;
                }
                select(!checked);
              }}>
              <div className="composer-hook-row">
                <button type="button" role="checkbox" id={inputId} aria-checked={checked} disabled={!!busy}
                  aria-labelledby={inputId + "-label"} onClick={() => select(!checked)}>{checked && <Check size={12} />}</button>
                <label id={inputId + "-label"} htmlFor={inputId}>
                  <span title={title}>{title}</span>{" "}<span data-modified={modified}>{text(modified ? "changed" : "new")}</span>
                </label>
                <Tip content={text("details")}><button type="button" aria-label={text("details")} aria-expanded={open}
                  aria-controls={inputId + "-details"} onClick={() => setExpanded(previous => withKey(previous, key, !open))}>
                  <ChevronDown size={16} />
                </button></Tip>
              </div>
              <div id={inputId + "-details"} className="composer-hook-details" hidden={!open}>
                {open && <HookDetails hook={hook} />}
              </div>
            </div>;
          })}
        </div>
        {review.warnings.length > 0 && <p role="status" data-testid="composer-hooks-override-warning">{review.warnings.join(" · ")}</p>}
        {error && <p role="alert">{text(error)}</p>}
        <footer>
          <p>{formatRichMessage({ id: "composer.hooks.review.persistenceLink" }, { settings: children =>
            <button type="button" disabled={!!busy} onClick={() => {
              onClose();
              useSettingsHostStore.getState().selectHost(hostId);
              useAppStore.getState().setSettingsTab("hooks");
              useAppStore.setState({ settingsOpen: true });
            }}>{children}</button> })}</p>
          <button type="button" disabled={!!busy} onClick={onClose}>{text("notNow")}</button>
          <button type="button" disabled={!review.hooks.length || !!busy} aria-busy={busy === "all"} onClick={() => void approve("all")}>
            {busy === "all" && <LoaderCircle size={16} />}<span>{text("allowAll")}</span>
          </button>
          <button type="submit" disabled={!selected.size || !!busy} aria-busy={busy === "selected"}>
            {busy === "selected" && <LoaderCircle size={16} />}<span>{text("allow")}</span>
          </button>
        </footer>
      </form>
    </div>
  </div>, document.body);
}

function withKey(current: Set<string>, key: string, included: boolean) {
  const next = new Set(current);
  if (included) next.add(key);
  else next.delete(key);
  return next;
}
