import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { currentSettingsHost, settingsRequest } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { useSettingsProjectRoots } from "../hooks/useSettingsProjectRoots";
import { openManagedSettingsTarget } from "../desktop/runtime";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { Tip } from "../components/Tooltip";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { CircleAlert, ChevronDown, ChevronRight, X } from "../lib/icons";
import { pushToast } from "./ToastContainer";
import type { TranslationKey } from "../i18n";
import "./HooksTab.css";

type Hook = { key: string; event: string; handler_type: string; matcher: string | null; command: string | null; prompt: string | null; url: string | null;
  server?: string | null; tool?: string | null; input?: unknown; status_message?: string | null; display_order?: number;
  source_path: string; source: string; plugin_id: string | null; enabled: boolean; is_managed: boolean; current_hash: string; trust_status: string; timeout_seconds: number | null };
type HookLoadError = { path: string; message: string };
type HookSourceEntry = { source: string; cwd?: string | null; plugin_id?: string | null; hooks: Hook[]; warnings?: string[]; errors?: HookLoadError[] };
type Snapshot = {
  hooks: Hook[];
  warnings: string[];
  errors?: HookLoadError[];
  entries?: HookSourceEntry[];
  trust_overridden?: boolean;
  overridden_keys?: string[];
};
const hookHandlerLabel = (hook: Hook): string => hook.handler_type === "mcp_tool"
  ? [hook.server, hook.tool].filter(Boolean).join(".") || hook.handler_type
  : hook.command || hook.url || hook.handler_type;
type HookSourceGroup = { key: string; source: string; title: string; subtitle: string; hooks: Hook[]; warnings: string[]; errors: HookLoadError[] };
const hookNeedsTrust = (hook: Hook) => !hook.is_managed && ["untrusted", "modified"].includes(hook.trust_status);
const eventName = (event: string) => event.split("_").map(part => part[0]?.toUpperCase() + part.slice(1)).join("");
const eventTitleMessages: Record<string, { id: string; defaultMessage: string }> = {
  post_compact: { id: "settings.hooks.event.postCompact", defaultMessage: "PostCompact" },
  permission_request: { id: "settings.hooks.event.permissionRequest", defaultMessage: "PermissionRequest" },
};
const eventDescriptionMessages: Record<string, { id: string; defaultMessage: string }> = {
  pre_model_request: { id: "settings.hooks.event.preModelRequest.description", defaultMessage: "Before a request is sent to a model" },
  post_model_request: { id: "settings.hooks.event.postModelRequest.description", defaultMessage: "After a response is received from a model" },
  pre_tool_use: { id: "settings.hooks.event.preToolUse.description", defaultMessage: "Before a tool executes" },
  permission_request: { id: "settings.hooks.event.permissionRequest.description", defaultMessage: "When permission is requested" },
  post_tool_use: { id: "settings.hooks.event.postToolUse.description", defaultMessage: "After a tool executes" },
  session_start: { id: "settings.hooks.event.sessionStart.description", defaultMessage: "When a new session starts" },
  session_end: { id: "settings.hooks.event.sessionEnd.description", defaultMessage: "When a session ends" },
  user_prompt_submit: { id: "settings.hooks.event.userPromptSubmit.description", defaultMessage: "When the user submits a prompt" },
  subagent_start: { id: "settings.hooks.event.subagentStart.description", defaultMessage: "When a subagent starts" },
  subagent_stop: { id: "settings.hooks.event.subagentStop.description", defaultMessage: "When a subagent stops" },
  interrupt: { id: "settings.hooks.event.interrupt.description", defaultMessage: "When a turn is interrupted" },
};
const eventDescriptions: Record<string, TranslationKey> = {
  pre_compact: "在压缩对话前",
  post_compact: "在压缩对话后",
  stop: "在 MiniCode 结束回合前",
};
const projectFromHook = (hook: Hook) => hook.source_path.replaceAll("\\", "/").replace(/\/[^/]*$/, "").replace(/\/\.(?:minicode|codex)$/, "");
const sourceIcon = (source: string) => source === "plugin" ? "plugins" : source === "project" ? "environmentProject" : source === "user" ? "personalization" : "config";
const normalizeSource = (source: string) => source === "sessionFlags" ? "session_flags" : source;
export function HooksTab({ active = true, toolbarHost }: { active?: boolean; toolbarHost?: HTMLElement | null }) {
  const { t, locale, formatMessage } = useI18n();
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const projectRoots = useSettingsProjectRoots(hostId, active);
  const scopeKey = JSON.stringify([hostId, projectRoots.roots]);
  const [snapshotState, setSnapshotState] = useState<{ scopeKey: string; data: Snapshot } | null>(null);
  const [errorState, setErrorState] = useState<{ scopeKey: string; message: string }>({ scopeKey, message: "" });
  const [busyScopeKey, setBusyScopeKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(active);
  const [revision, setRevision] = useState(0);
  const manualRefreshRef = useRef(false);
  const [trustOverrideWarning, setTrustOverrideWarning] = useState("");
  const readOperation = useRef<AbortController>();
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const scopeEpochRef = useRef(0);
  const lastScopeKeyRef = useRef(scopeKey);
  const readRequestSeqRef = useRef(0);
  const [selectedState, setSelectedState] = useState<{ scopeKey: string; key: string } | null>(null);
  const [expandedHooks, setExpandedHooks] = useState<Record<string, string | null>>({});
  const [issuesExpanded, setIssuesExpanded] = useState(false);
  const sourceTrigger = useRef<HTMLButtonElement | null>(null);
  const dialogTitleId = useId();
  const snapshot = snapshotState && snapshotState.scopeKey === scopeKey ? snapshotState.data : null;
  const error = errorState.scopeKey === scopeKey ? errorState.message : "";
  const busy = busyScopeKey === scopeKey;
  const selectedKey = selectedState && selectedState.scopeKey === scopeKey ? selectedState.key : null;
  const setSelectedKey = (key: string | null) => setSelectedState(key === null ? null : { scopeKey, key });
  const setError = (message: string, targetScopeKey = scopeKey) => setErrorState({ scopeKey: targetScopeKey, message });
  useEffect(() => {
    if (lastScopeKeyRef.current !== scopeKey) {
      lastScopeKeyRef.current = scopeKey;
      scopeEpochRef.current += 1;
      readRequestSeqRef.current += 1;
      readOperation.current?.abort();
      setSnapshotState(null);
      setSelectedState(null);
      setExpandedHooks({});
      setIssuesExpanded(false);
      setTrustOverrideWarning("");
      setErrorState({ scopeKey, message: "" });
      setBusyScopeKey(null);
      manualRefreshRef.current = false;
    }
    if (!active) return;
    if (projectRoots.loading || projectRoots.roots === undefined) {
      setLoading(projectRoots.loading);
      setError(projectRoots.error);
      return;
    }
    if (projectRoots.roots.length === 0) {
      setSnapshotState({ scopeKey, data: { hooks: [], warnings: [], entries: [] } });
      setLoading(false);
      return;
    }
    const requestHostId = hostId;
    const requestScopeKey = scopeKey;
    const requestEpoch = scopeEpochRef.current;
    const requestSeq = ++readRequestSeqRef.current;
    const controller = readOperation.current = new AbortController();
    setError("", requestScopeKey);
    setLoading(true);
    const isCurrentRead = () =>
      !controller.signal.aborted
      && activeScopeRef.current === requestScopeKey
      && scopeEpochRef.current === requestEpoch
      && readRequestSeqRef.current === requestSeq;
    const load = settingsRequest<Snapshot>(requestHostId, "read-hooks", { cwds: projectRoots.roots }, controller.signal);
    void load.then(value => {
      if (isCurrentRead()) {
        setSnapshotState({ scopeKey: requestScopeKey, data: value });
        if (manualRefreshRef.current) {
          manualRefreshRef.current = false;
          pushToast(locale === "en-US" ? "Refreshed hooks" : "已刷新钩子", "success");
        }
      }
    })
      .catch(reason => {
        if (isCurrentRead()) {
          manualRefreshRef.current = false;
          setError(String(reason), requestScopeKey);
        }
      })
      .finally(() => { if (isCurrentRead()) setLoading(false); });
    return () => controller.abort();
  }, [active, revision, hostId, scopeKey, projectRoots.loading, projectRoots.error]);
  const update = async (updates: { key: string; enabled?: boolean; trusted_hash?: string }[]) => {
    if (!snapshotState || snapshotState.scopeKey !== scopeKey || !projectRoots.roots?.length) return;
    const requestHostId = hostId;
    const requestScopeKey = scopeKey;
    const requestEpoch = scopeEpochRef.current;
    const isCurrentScope = () => activeScopeRef.current === requestScopeKey && scopeEpochRef.current === requestEpoch;
    readOperation.current?.abort();
    setLoading(false);
    setBusyScopeKey(requestScopeKey);
    setError("", requestScopeKey);
    setTrustOverrideWarning("");
    try {
      const next = await settingsRequest<Snapshot>(requestHostId, "update-hooks", { cwds: projectRoots.roots, updates });
      if (!isCurrentScope()) return;
      setSnapshotState({ scopeKey: requestScopeKey, data: next });
      setError("", requestScopeKey);
      const trustAttemptKeys = updates.filter((u) => Boolean(u.trusted_hash)).map((u) => u.key);
      const allReturnedHooks = [
        ...(next.hooks ?? []),
        ...(next.entries ?? []).flatMap((entry) => entry.hooks ?? []),
      ];
      const overriddenByLayer = Boolean(
        next.trust_overridden
        || (next.overridden_keys && next.overridden_keys.length > 0)
        || (trustAttemptKeys.length > 0 && trustAttemptKeys.some((key) => {
          const updatedHook = allReturnedHooks.find((item) => item.key === key);
          return updatedHook && (updatedHook.trust_status === "overridden" || hookNeedsTrust(updatedHook));
        })),
      );
      if (overriddenByLayer) {
        setTrustOverrideWarning(
          locale === "en-US"
            ? "Another configuration layer overrides this hook, so trust changes could not take effect."
            : "另一配置层覆盖了此钩子，信任更改无法生效。",
        );
      }
      window.dispatchEvent(new CustomEvent("minicode:hooks-settings-updated"));
    } catch (reason) {
      if (isCurrentScope()) {
        const text = String(reason);
        if (/override|overridden|higher[- ]precedence|configuration layer/i.test(text)) {
          setTrustOverrideWarning(
            locale === "en-US"
              ? "Another configuration layer overrides this hook, so trust changes could not take effect."
              : "另一配置层覆盖了此钩子，信任更改无法生效。",
          );
        } else {
          setError(text, requestScopeKey);
        }
      }
    } finally {
      if (isCurrentScope()) {
        readOperation.current?.abort();
        setLoading(false);
        setBusyScopeKey(null);
      }
    }
  };
  const openHookConfig = (hook: Hook) => {
    const requestHostId = hostId;
    const requestScopeKey = scopeKey;
    const requestEpoch = scopeEpochRef.current;
    const isCurrentScope = () => activeScopeRef.current === requestScopeKey && scopeEpochRef.current === requestEpoch;
    const friendlyRemoteMessage = locale === "en-US"
      ? "Remote host hook configuration files cannot be opened in the local file manager."
      : "远程主机的钩子配置文件不支持在本地文件管理器中直接打开。";
    const openResult = openManagedSettingsTarget({ kind: "hook", hookKey: hook.key, hostId: requestHostId });
    if (!openResult) {
      if (requestHostId !== currentSettingsHost().id && requestHostId !== "local" && isCurrentScope()) {
        setError(friendlyRemoteMessage, requestScopeKey);
      }
      return;
    }
    void openResult.catch(reason => {
      if (!isCurrentScope()) return;
      const raw = reason instanceof Error ? reason.message : String(reason);
      if (/remote settings paths cannot be opened/i.test(raw)) {
        setError(friendlyRemoteMessage, requestScopeKey);
      } else {
        setError(String(reason), requestScopeKey);
      }
    });
  };
  const sources = new Map<string, HookSourceGroup>();
  const ensureSourceGroup = (source: string, options: { pluginId?: string | null; projectRoot?: string | null } = {}) => {
    const normalized = normalizeSource(source);
    const projectRoot = normalized === "project" ? (options.projectRoot || "").replaceAll("\\", "/") : "";
    const pluginId = normalized === "plugin" ? (options.pluginId || "") : "";
    const key = normalized === "plugin" ? `plugin:${pluginId}` : normalized === "project" ? `project:${projectRoot}` : normalized;
    let group = sources.get(key);
    if (!group) {
      const title = normalized === "user" ? t("用户配置")
        : normalized === "admin" ? t("管理员")
        : normalized === "plugin" ? pluginId.split("@")[0] || t("未知插件")
        : normalized === "project" ? projectRoot.split("/").filter(Boolean).pop() || projectRoot || t("未知来源")
        : normalized === "session_flags" ? t("会话标志")
        : normalized === "unknown" ? t("未知来源")
        : normalized;
      group = { key, source: normalized, title, subtitle: normalized === "project" ? (options.projectRoot || projectRoot) : t("全部项目"), hooks: [], warnings: [], errors: [] };
      sources.set(key, group);
    }
    return group;
  };
  const addDiagnostics = (group: HookSourceGroup, warnings: string[] = [], errors: HookLoadError[] = []) => {
    for (const warning of warnings) {
      if (warning && !group.warnings.includes(warning)) group.warnings.push(warning);
    }
    for (const err of errors) {
      if (!group.errors.some(existing => existing.path === err.path && existing.message === err.message)) {
        group.errors.push(err);
      }
    }
  };
  if (snapshot?.entries) {
    for (const entry of snapshot.entries) {
      const entryHooks = entry.hooks || [];
      const entryWarnings = entry.warnings || [];
      const entryErrors = entry.errors || [];
      if (entryHooks.length === 0) {
        if (entryWarnings.length > 0 || entryErrors.length > 0) {
          addDiagnostics(ensureSourceGroup("unknown"), entryWarnings, entryErrors);
        }
        continue;
      }
      const source = entryHooks.every(h => h.is_managed) ? "admin" : normalizeSource(entry.source || entryHooks[0].source);
      const projectRoot = source === "project" ? (entry.cwd || projectFromHook(entryHooks[0])) : null;
      const pluginId = source === "plugin" ? (entry.plugin_id ?? entryHooks[0].plugin_id) : null;
      const group = ensureSourceGroup(source, { pluginId, projectRoot });
      for (const hook of entryHooks) {
        if (!group.hooks.some(existing => existing.key === hook.key)) group.hooks.push(hook);
      }
      addDiagnostics(group, entryWarnings, entryErrors);
    }
  } else if (snapshot) {
    for (const hook of snapshot.hooks || []) {
      const source = hook.is_managed ? "admin" : normalizeSource(hook.source);
      const projectRoot = source === "project" ? projectFromHook(hook) : null;
      const group = ensureSourceGroup(source, { pluginId: hook.plugin_id, projectRoot });
      group.hooks.push(hook);
    }
    if ((snapshot.warnings?.length || 0) > 0 || (snapshot.errors?.length || 0) > 0) {
      addDiagnostics(ensureSourceGroup("unknown"), snapshot.warnings || [], snapshot.errors || []);
    }
  }
  const selected = selectedKey ? sources.get(selectedKey) : undefined;
  const dialogOpen = active && selectedKey !== null && (loading || selected !== undefined);
  const dialogRef = useFocusTrap(dialogOpen, sourceTrigger);
  useWorkbenchFocusGuard(dialogOpen);
  useEscapeKey(() => setSelectedKey(null), dialogOpen, dialogRef);
  useEffect(() => {
    if (selectedKey !== null && !loading && !selected) {
      setSelectedKey(null);
    }
  }, [selectedKey, loading, selected]);
  const needsTrust = selected?.hooks.filter(hookNeedsTrust) || [];
  const selectedIssueCount = (selected?.warnings.length || 0) + (selected?.errors.length || 0);
  const sourceGroups = [
    { label: t("来自配置"), entries: [...sources.values()].filter(group => ["user", "admin"].includes(group.source)) },
    { label: t("来自插件"), entries: [...sources.values()].filter(group => group.source === "plugin") },
    { label: t("来自项目"), entries: [...sources.values()].filter(group => group.source === "project") },
    { label: t("其他来源"), entries: [...sources.values()].filter(group => !["user", "admin", "plugin", "project"].includes(group.source)) },
  ];
  const events = new Map<string, Hook[]>();
  for (const hook of selected?.hooks || []) events.set(hook.event, [...(events.get(hook.event) || []), hook]);
  const errorMessage = error && <p role="alert" className="settings-hooks-error">{error}</p>;
  const trustOverrideNotice = trustOverrideWarning && (
    <div role="alert" className="settings-hooks-trust-banner" data-testid="hooks-trust-overridden-banner">
      <CircleAlert size={16} aria-hidden="true" />
      <span>{trustOverrideWarning}</span>
    </div>
  );
  const reload = <Tip content={t("重新加载钩子")}><button type="button" className="settings-icon-button settings-refresh-button settings-hooks-refresh" aria-label={t("重新加载钩子")} disabled={busy || loading || !projectRoots.roots?.length} aria-busy={loading} onClick={() => { manualRefreshRef.current = true; setRevision(value => value + 1); }}><SettingsSourceIcon icon="refresh" /></button></Tip>;
  return <>
    {selectedHost && selectedHost.kind !== "local" && (
      <div className="settings-host-scope-banner" role="status" data-testid="hooks-remote-host-banner">
        <span className="settings-host-scope-banner-copy">
          <span className="settings-host-scope-dot" aria-hidden="true" />
          <span>
            {locale === "en-US"
              ? `Managing hooks on remote host: ${selectedHost.displayName}`
              : `当前正在管理远程主机「${selectedHost.displayName}」的钩子配置`}
          </span>
        </span>
        <button type="button" className="settings-action-button" onClick={() => selectHost?.("local")}>
          {locale === "en-US" ? "Switch to Local" : "切回本地"}
        </button>
      </div>
    )}
    {toolbarHost && active && createPortal(reload, toolbarHost)}
    {!toolbarHost && reload}
    {!dialogOpen && errorMessage}
    {!snapshot && !error && <p className="settings-page-note" role="status">{t("正在加载钩子…")}</p>}
    {snapshot && sources.size === 0 && <div className="settings-card"><div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("未找到钩子")}</div><div className="settings-row-description">{formatMessage({ id: "settings.hooks.emptyHooks.description" })}</div></div></div></div>}
    <div className="settings-hooks-sources">{sourceGroups.filter(group => group.entries.length > 0).map(group => <section className="settings-group" key={group.label}><h3 className="settings-group-title">{group.label}</h3><div className="settings-card">{group.entries.map(entry => {
      const reviewCount = entry.hooks.filter(hookNeedsTrust).length;
      const issueCount = entry.warnings.length + entry.errors.length;
      const attentionParts = [
        issueCount > 0 ? formatMessage({ id: "settings.hooks.summary.issueCounts", defaultMessage: "{issueCount, plural, one {# issue} other {# issues}}" }, { issueCount }) : "",
        reviewCount > 0 ? formatMessage({ id: "settings.hooks.summary.reviewCounts", defaultMessage: "{needsReview, plural, one {# needs review} other {# need review}}" }, { needsReview: reviewCount }) : "",
      ].filter(Boolean);
      return <button type="button" className="settings-row settings-hooks-source" key={entry.key} aria-label={entry.title} onClick={event => { sourceTrigger.current = event.currentTarget; setExpandedHooks({}); setIssuesExpanded(false); setSelectedKey(entry.key); }}><SettingsSourceIcon icon={sourceIcon(entry.source)} /><span className="settings-row-copy"><span className="settings-row-title">{entry.title}</span><span className="settings-row-description">{formatMessage({ id: "settings.hooks.source.hookCount", defaultMessage: "{count, plural, one {# hook} other {# hooks}}" }, { count: entry.hooks.length })}</span></span><span className="settings-hooks-source-trailing">{attentionParts.length > 0 && <span className="settings-hooks-review-count"><CircleAlert size={16} /><span>{attentionParts.join(" · ")}</span></span>}<ChevronRight size={14} /></span></button>;
    })}</div></section>)}</div>
    {dialogOpen && createPortal(<div className="settings-hooks-backdrop" onClick={event => { if (event.target === event.currentTarget) setSelectedKey(null); }}><div className="settings-hooks-dialog" role="dialog" aria-modal="true" aria-labelledby={dialogTitleId} ref={dialogRef} tabIndex={-1}>
      <header className="settings-hooks-dialog-heading"><h2 id={dialogTitleId}>{selected && <SettingsSourceIcon icon={sourceIcon(selected.source)} size={20} />}{selected?.title || t("来源")}</h2><p>{selected?.subtitle}</p><button type="button" className="settings-hooks-close" aria-label={t("关闭")} onClick={() => setSelectedKey(null)}><X size={14} /></button></header>
      {needsTrust.length > 0 && <div className="settings-hooks-trust-banner"><CircleAlert size={18} /><span>{t("钩子在沙箱外运行，可能不安全。")}</span><button type="button" className="settings-action-button" disabled={busy} onClick={() => void update(needsTrust.map(hook => ({ key: hook.key, trusted_hash: hook.current_hash })))}>{t("全部信任")}</button></div>}
      {trustOverrideNotice}
      {errorMessage}
      <div className="settings-hooks-dialog-content">
        {!selected && loading ? <p role="status">{t("正在加载钩子…")}</p> : !selected ? <p>{t("未找到钩子")}</p> : <>
          {selectedIssueCount > 0 && <div className="settings-hooks-issues">
            <button type="button" className="settings-hooks-issues-toggle" aria-expanded={issuesExpanded} onClick={() => setIssuesExpanded(value => !value)}>
              <span className="settings-hooks-issues-summary"><CircleAlert size={16} /><span>{formatMessage({ id: "settings.hooks.issues.summary", defaultMessage: "{count, plural, one {# issue loading hooks for this source} other {# issues loading hooks for this source}}" }, { count: selectedIssueCount })}</span></span>
              <ChevronDown size={14} className="settings-hooks-issues-chevron" data-expanded={issuesExpanded} aria-hidden="true" />
            </button>
            {issuesExpanded && <div className="settings-hooks-issues-body">
              {selected.warnings.map(warning => <div key={`w:${warning}`}>{warning}</div>)}
              {selected.errors.map(err => <div key={`e:${err.path}:${err.message}`}>{`${err.path}: ${err.message}`}</div>)}
            </div>}
          </div>}
          {events.size > 0 && <div className="settings-card">{[...events].map(([event, hooks]) => {
            const eventTitle = eventTitleMessages[event]
              ? formatMessage(eventTitleMessages[event])
              : eventName(event);
            const eventDescription = eventDescriptionMessages[event]
              ? formatMessage(eventDescriptionMessages[event])
              : eventDescriptions[event] ? t(eventDescriptions[event]) : "";
            return <section className="settings-hooks-event" key={event} aria-label={eventTitle}><header className="settings-row settings-hooks-event-heading"><SettingsSourceIcon icon="hooks" /><div className="settings-row-copy"><h3>{eventTitle}</h3>{eventDescription && <p className="settings-row-description">{eventDescription}</p>}</div>{hooks.some(hookNeedsTrust) && <CircleAlert size={14} className="settings-hooks-attention" />}</header>
            {[...hooks].sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0)).map((hook, index) => {
              const needsReview = hookNeedsTrust(hook);
              const checked = hook.is_managed || hook.enabled && !needsReview;
              const expanded = expandedHooks[event] === hook.key;
              const label = hook.status_message?.trim() ? `${index + 1} - ${hook.status_message.trim()}` : t("钩子 {index}", { index: index + 1 });
              const openConfigLabel = formatMessage({ id: "settings.hooks.event.openConfigFile", defaultMessage: "Open config file" });
              const toggleTooltip = hook.is_managed
                ? formatMessage({
                  id: "settings.hooks.event.managedTooltip",
                  defaultMessage: locale === "en-US" ? "Managed hooks are always on" : "受管理的钩子始终开启。",
                })
                : needsReview
                  ? formatMessage({ id: "settings.hooks.event.disabledUntilTrustedTooltip", defaultMessage: "Disabled until hook is trusted" })
                  : undefined;
              const toggleControl = <button type="button" className="settings-toggle" role="switch" aria-label={`${hook.event}: ${hookHandlerLabel(hook)}`} disabled={busy || hook.is_managed || needsReview} title={toggleTooltip} aria-checked={checked} data-active={checked} onClick={() => void update([{ key: hook.key, enabled: !hook.enabled }])}><span /></button>;
              return <div className="settings-hooks-hook" key={hook.key} data-expanded={expanded}>
                <div className="settings-hooks-hook-row">
                  <div className="settings-hooks-hook-control">
                    <button type="button" className="settings-hooks-hook-disclosure" data-openable={!hook.is_managed} aria-expanded={expanded} onClick={() => setExpandedHooks(value => ({ ...value, [event]: expanded ? null : hook.key }))}>{label}</button>
                    {!hook.is_managed && <Tip content={openConfigLabel}><button type="button" className="settings-hooks-open-config" aria-label={openConfigLabel} title={hook.source_path} onClick={() => openHookConfig(hook)}><SettingsSourceIcon icon="openConfig" size={14} /></button></Tip>}
                    <ChevronDown size={14} className="settings-hooks-hook-chevron" data-expanded={expanded} aria-hidden="true" />
                  </div>
                  {needsReview && <Tip content={hook.trust_status === "modified" ? formatMessage({ id: "settings.hooks.event.changedReviewReason", defaultMessage: "Hook changed since last trusted" }) : formatMessage({ id: "settings.hooks.event.untrustedReviewReason", defaultMessage: "New hook" })}><button type="button" className="settings-action-button settings-hooks-trust-one" disabled={busy} onClick={() => void update([{ key: hook.key, trusted_hash: hook.current_hash }])}>{formatMessage({ id: "settings.hooks.event.trust", defaultMessage: "Trust" })}</button></Tip>}
                  {toggleTooltip ? <Tip content={toggleTooltip}>{toggleControl}</Tip> : toggleControl}
                </div>
                {expanded && <dl className="settings-hooks-details">
                  <dt>{formatMessage({ id: "settings.hooks.event.hookType", defaultMessage: "Hook type" })}</dt><dd>{eventTitle}</dd>
                  {(hook.handler_type === "prompt" || hook.handler_type === "agent") && <><dt>{formatMessage({ id: "settings.hooks.event.handler", defaultMessage: "Handler" })}</dt><dd>{hook.handler_type === "prompt" ? formatMessage({ id: "settings.hooks.event.promptHandler", defaultMessage: "Prompt" }) : formatMessage({ id: "settings.hooks.event.agentHandler", defaultMessage: "Agent" })}</dd><dt>{t("钩子提示词")}</dt><dd><pre>{hook.prompt}</pre></dd></>}
                  {hook.handler_type === "command" && <><dt>{formatMessage({ id: "settings.hooks.event.command", defaultMessage: "Command" })}</dt><dd><pre>{hook.command}</pre></dd></>}
                  {hook.handler_type === "mcp_tool" && <><dt>{formatMessage({ id: "settings.hooks.event.server", defaultMessage: "MCP server" })}</dt><dd><code>{hook.server}</code></dd><dt>{formatMessage({ id: "settings.hooks.event.tool", defaultMessage: "Tool" })}</dt><dd><code>{hook.tool}</code></dd></>}
                  {hook.handler_type === "mcp_tool" && hook.input !== undefined && <><dt>{t("参数")}</dt><dd><pre>{JSON.stringify(hook.input, null, 2)}</pre></dd></>}
                  {hook.url && <><dt>URL</dt><dd><code>{hook.url}</code></dd></>}
                  {hook.matcher !== null && <><dt>{formatMessage({ id: "settings.hooks.event.matcher", defaultMessage: "Matcher" })}</dt><dd><code>{hook.matcher}</code></dd></>}
                  {hook.timeout_seconds !== null && <><dt>{formatMessage({ id: "settings.hooks.event.timeout", defaultMessage: "Timeout" })}</dt><dd>{hook.timeout_seconds}s</dd></>}
                </dl>}
              </div>;
            })}
          </section>;
          })}</div>}
        </>}
      </div>
    </div></div>, document.body)}
  </>;
}
