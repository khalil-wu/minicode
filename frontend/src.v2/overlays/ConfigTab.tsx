import { useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { SelectMenu } from "../components/SelectMenu";
import { desktop, openManagedSettingsTarget } from "../desktop/runtime";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { sendClientCommand } from "../protocol/ws-outbox";
import { pushToast } from "./ToastContainer";
import "./ConfigTab.css";
import { readSettingsAgentConfig as readConfig, updateSettingsAgentConfig as updateConfig, type AgentConfigFields, type AgentConfigSnapshot, type ConfigDiagnostic, type ConfigScope, type WriteField } from "../protocol/agent-config-settings";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { capabilityFeatureEnabled } from "../protocol/capabilities";

const SANDBOX_TABLE_ERROR_RE = /sandbox_workspace_write|inline[\s_-]?sandbox[\s_-]?table/i;

export type { AgentConfigFields, AgentConfigSnapshot } from "../protocol/agent-config-settings";
type Field = keyof AgentConfigFields;
type ConfigPage = { snapshot: AgentConfigSnapshot | null; scopeId: string | null; loading: boolean;
  loadError: string; openError: { scopeId: string; message: string } | null; pending: Record<string, Field[]>;
  errors: Record<string, Partial<Record<Field, string>>>; errorCodes: Record<string, Partial<Record<Field, string>>>;
  overrides: Record<string, Partial<Record<Field, WriteField>>> };
const newPage = (): ConfigPage => ({ snapshot: null, scopeId: null, loading: false, loadError: "", openError: null,
  pending: {}, errors: {}, errorCodes: {}, overrides: {} });
const managedSources = new Set(["policy", "mdm", "session_flags", "legacy_managed_config_file", "legacy_managed_config_mdm", "enterprise_managed"]);
const modelDefault = "model-default";
const errorText = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const pageHostId = (key: string): string | null => {
  try {
    const parsed = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
  } catch {
    return null;
  }
};
const pendingConfigWrites = new Map<string, Promise<void>>();
export function ConfigTab({ active, children }: { active: boolean; children?: ReactNode }) {
  const { t, locale } = useI18n();
  const workspaceRoot = useAppStore(state => state.workingDirectory);
  const runtimeCapabilities = useAppStore(state => state.runtimeCapabilities);
  const workbenchPreferences = useAppStore(state => state.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore(state => state.setWorkbenchPreferences);
  const agentEditorEnabled = capabilityFeatureEnabled(runtimeCapabilities, "agent_editor", true);
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHostId = currentSettingsHost().id;
  const hostMismatch = hostId !== windowHostId;
  const configCwd = hostId === "local" && windowHostId === "local" ? workspaceRoot || null : null;
  const pageId = JSON.stringify([hostId, configCwd]);
  const activeViewRef = useRef({ active, hostId, configCwd, pageId });
  activeViewRef.current = { active, hostId, configCwd, pageId };
  const [pages, setPages] = useState<Record<string, ConfigPage>>({});
  const [hostInvalidationRevision, setHostInvalidationRevision] = useState<Record<string, number>>({});
  const [contextWindowDraft, setContextWindowDraft] = useState(() =>
    workbenchPreferences.agentContextWindowOverride ? String(workbenchPreferences.agentContextWindowOverride) : "",
  );
  const [autoCompactDraft, setAutoCompactDraft] = useState(() =>
    workbenchPreferences.agentAutoCompactLimitOverride ? String(workbenchPreferences.agentAutoCompactLimitOverride) : "",
  );
  const [featureOverrides, setFeatureOverrides] = useState<Partial<Record<"default_mode_request_user_input" | "stable_environment_tools", boolean>>>({});
  const [pendingFeatureFlag, setPendingFeatureFlag] = useState<"" | "default_mode_request_user_input" | "stable_environment_tools">("");
  const [featureFlagError, setFeatureFlagError] = useState("");
  const [tokenLimitsError, setTokenLimitsError] = useState("");
  const [toolsStatus, setToolsStatus] = useState<{ checking?: boolean; reinstalling?: boolean; version?: string; summary?: string; error?: string }>({});
  const invalidationRevision = hostInvalidationRevision[hostId] ?? 0;
  const isEn = locale === "en-US";
  useEffect(() => {
    setContextWindowDraft(workbenchPreferences.agentContextWindowOverride ? String(workbenchPreferences.agentContextWindowOverride) : "");
  }, [workbenchPreferences.agentContextWindowOverride]);
  useEffect(() => {
    setAutoCompactDraft(workbenchPreferences.agentAutoCompactLimitOverride ? String(workbenchPreferences.agentAutoCompactLimitOverride) : "");
  }, [workbenchPreferences.agentAutoCompactLimitOverride]);
  const allowQuestionsOutsidePlan = featureOverrides.default_mode_request_user_input
    ?? capabilityFeatureEnabled(runtimeCapabilities, "default_mode_request_user_input", false);
  const workspaceToolsEnabled = featureOverrides.stable_environment_tools
    ?? capabilityFeatureEnabled(runtimeCapabilities, "stable_environment_tools", false);
  const toggleFeatureFlag = async (flagName: "default_mode_request_user_input" | "stable_environment_tools", nextValue: boolean) => {
    if (hostMismatch || pendingFeatureFlag) return;
    setPendingFeatureFlag(flagName);
    setFeatureFlagError("");
    setFeatureOverrides((prev) => ({ ...prev, [flagName]: nextValue }));
    try {
      const response = await fetchWithTimeout(new URL("/api/settings/feature-flags", apiBase()), {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ flags: { [flagName]: nextValue } }),
      });
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const payload = await response.json().catch(() => null) as {
        effective?: Record<string, { enabled?: boolean }>;
        flags?: Array<{ name?: string; enabled?: boolean }>;
      } | null;
      const fromFlags = payload?.flags?.find((item) => item.name === flagName)?.enabled;
      const fromEffective = payload?.effective?.[flagName]?.enabled;
      const resolved = typeof fromFlags === "boolean" ? fromFlags : (typeof fromEffective === "boolean" ? fromEffective : nextValue);
      setFeatureOverrides((prev) => ({ ...prev, [flagName]: resolved }));
      sendClientCommand({ type: "runtime.capabilities.inspect" });
    } catch (reason) {
      setFeatureOverrides((prev) => {
        const copy = { ...prev };
        delete copy[flagName];
        return copy;
      });
      const message = errorText(reason);
      setFeatureFlagError(message);
      pushToast(message, "error");
    } finally {
      setPendingFeatureFlag("");
    }
  };
  const openDiagnosticFile = (diag: ConfigDiagnostic) => {
    const filePath = diag.path?.trim();
    const line = diag.line ?? diag.range?.start?.line ?? undefined;
    if (filePath && typeof desktop()?.openPreferredPath === "function") {
      void desktop()!.openPreferredPath(filePath, line).catch((reason) => pushToast(errorText(reason), "error"));
      return;
    }
    if (scope) {
      openConfig();
    }
  };
  const checkWorkspaceTools = async () => {
    setToolsStatus((prev) => ({ ...prev, checking: true, error: undefined }));
    try {
      const url = new URL("/api/doctor/report", apiBase());
      if (configCwd) url.searchParams.set("workspace", configCwd);
      const [doctorRes, envInfo] = await Promise.all([
        fetchWithTimeout(url, { headers: authHeaders() }).then(async (r) => (r.ok ? r.json() : null)).catch(() => null),
        desktop()?.env?.detect?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      sendClientCommand({ type: "runtime.capabilities.inspect" });
      const doctor = doctorRes as { report?: { version?: string; summary?: string; checks?: Array<{ name?: string; status?: string }> } } | null;
      const version = doctor?.report?.version || "bundled";
      const okCount = Array.isArray(doctor?.report?.checks)
        ? doctor!.report!.checks!.filter((c) => c.status === "ok" || c.status === "pass").length
        : 0;
      const totalCount = Array.isArray(doctor?.report?.checks) ? doctor!.report!.checks!.length : 0;
      const envBits = envInfo ? (["git", "python", "node"] as const).filter((k) => Boolean(envInfo[k])).join(", ") : "";
      const summary = totalCount > 0
        ? (isEn ? `${okCount}/${totalCount} checks healthy${envBits ? ` · ${envBits}` : ""}` : `${okCount}/${totalCount} 项工具检查通过${envBits ? ` · ${envBits}` : ""}`)
        : envBits
          ? (isEn ? `Detected runtime tools: ${envBits}` : `已检测到本地工具：${envBits}`)
          : (isEn ? "Workspace tools verified" : "工作区工具检查完成");
      setToolsStatus({ checking: false, reinstalling: false, version, summary });
      pushToast(summary, "success", 2600);
    } catch (reason) {
      const message = errorText(reason);
      setToolsStatus((prev) => ({ ...prev, checking: false, error: message }));
      pushToast(message, "error");
    }
  };
  const reinstallWorkspaceTools = async () => {
    setToolsStatus((prev) => ({ ...prev, reinstalling: true, error: undefined }));
    try {
      const response = await fetchWithTimeout(new URL("/api/plugins/runtime/refresh", apiBase()), {
        method: "POST",
        headers: authHeaders(),
      });
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      sendClientCommand({ type: "runtime.capabilities.inspect" });
      sendClientCommand({ type: "skills.list" });
      const msg = isEn ? "Workspace tools refreshed & reinstalled." : "工作区内置工具已重新校验并重装。";
      setToolsStatus((prev) => ({ ...prev, reinstalling: false, summary: msg, error: undefined }));
      pushToast(msg, "success", 2800);
    } catch (reason) {
      const message = errorText(reason);
      setToolsStatus((prev) => ({ ...prev, reinstalling: false, error: message }));
      pushToast(message, "error");
    }
  };
  const commitTokenLimits = (nextWindowRaw: string, nextCompactRaw: string) => {
    const winTrim = nextWindowRaw.trim();
    const cmpTrim = nextCompactRaw.trim();
    const winNum = winTrim ? Number(winTrim) : null;
    const cmpNum = cmpTrim ? Number(cmpTrim) : null;
    if (winNum !== null && (!Number.isFinite(winNum) || winNum < 4096)) {
      setTokenLimitsError(isEn ? "Context window must be at least 4096 tokens." : "上下文窗口上限不能小于 4096 tokens。");
      return;
    }
    if (cmpNum !== null && (!Number.isFinite(cmpNum) || cmpNum < 2048)) {
      setTokenLimitsError(isEn ? "Auto-compaction limit must be at least 2048 tokens." : "自动压缩阈值不能小于 2048 tokens。");
      return;
    }
    if (winNum !== null && cmpNum !== null && cmpNum >= winNum) {
      setTokenLimitsError(isEn ? "Auto-compaction limit must be smaller than the context window." : "自动压缩阈值必须小于模型上下文窗口上限。");
      return;
    }
    setTokenLimitsError("");
    setWorkbenchPreferences({
      agentContextWindowOverride: winNum !== null ? Math.trunc(winNum) : null,
      agentAutoCompactLimitOverride: cmpNum !== null ? Math.trunc(cmpNum) : null,
    });
  };
  const reads = useRef(new Map<string, AbortController>());
  const updatePage = (owner: string, update: (page: ConfigPage) => ConfigPage) => {
    setPages(current => ({ ...current, [owner]: update(current[owner] ?? newPage()) }));
  };
  const page = pages[pageId];
  const config = page?.snapshot;
  const scope = config?.scopes.find(item => item.id === page?.scopeId)
    ?? config?.scopes.find(item => item.id === config.default_scope_id) ?? config?.scopes[0];
  const scopeId = scope?.id ?? "";
  const projectScopes = config?.scopes.filter(item => item.kind === "project") ?? [];
  const globalScopes = config?.scopes.filter(item => item.kind !== "project") ?? [];
  const scopeLabel = (item: ConfigScope) => item.kind === "project"
    ? item.workspace_root!.split(/[/\\]/).at(-1) || item.workspace_root!
    : item.kind === "managed" ? t("管理员配置") : t("用户配置");
  const projectDisabledReason = scope?.kind === "project" ? scope.disabled_reason : null;
  const effective = config?.effective;
  const values = scope?.values;
  const value = <K extends Field>(field: K): AgentConfigFields[K] | undefined => values?.[field] ?? effective?.[field];

  useEffect(() => {
    const onApplyConfig = () => {
      setHostInvalidationRevision((current) => ({
        ...current,
        [hostId]: (current[hostId] ?? 0) + 1,
      }));
    };
    window.addEventListener("settings:apply-config", onApplyConfig);
    return () => window.removeEventListener("settings:apply-config", onApplyConfig);
  }, [hostId]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    reads.current.set(pageId, controller);
    updatePage(pageId, current => ({ ...current, loading: true, loadError: "" }));
    void readConfig(hostId, configCwd, controller.signal).then(next => {
      if (!controller.signal.aborted) updatePage(pageId, current => ({ ...current, snapshot: next }));
    }).catch(reason => {
      if (!controller.signal.aborted) updatePage(pageId, current => ({ ...current, loadError: errorText(reason) }));
    }).finally(() => {
      if (!controller.signal.aborted) updatePage(pageId, current => ({ ...current, loading: false }));
    });
    return () => {
      controller.abort();
      if (reads.current.get(pageId) === controller) reads.current.delete(pageId);
    };
  }, [active, hostId, configCwd, pageId, invalidationRevision]);

  const save = (field: Field, requested: AgentConfigFields[Field] | null) => {
    const owner = pageId, requestHost = hostId, cwd = configCwd;
    const targetId = scope!.id;
    reads.current.get(owner)?.abort();
    updatePage(owner, current => ({ ...current, loading: false, pending: { ...current.pending, [targetId]: [...(current.pending[targetId] ?? []), field] },
      errors: { ...current.errors, [targetId]: { ...current.errors[targetId], [field]: undefined } },
      errorCodes: { ...current.errorCodes, [targetId]: { ...current.errorCodes[targetId], [field]: undefined } },
      overrides: { ...current.overrides, [targetId]: { ...current.overrides[targetId], [field]: undefined } } }));
    // Each host has its own write queue. A queued edit keeps its config cwd
    // and scope, and refreshes that layer version when it is dispatched.
    const pending = (pendingConfigWrites.get(requestHost) ?? Promise.resolve()).then(async () => {
      try {
        const current = await readConfig(requestHost, cwd);
        const target = current.scopes.find(item => item.id === targetId)!;
        const next = await updateConfig(requestHost, { workspace_root: cwd, scope_id: targetId, expected_version: target.version, [field]: requested });
        const isSharedHostScope = target.kind !== "project";
        // A return to this page can start a read during the write. Retire it
        // before publishing the saved snapshot, including on the native bridge.
        reads.current.get(owner)?.abort();
        if (isSharedHostScope) {
          for (const [key, controller] of reads.current.entries()) {
            if (key !== owner && pageHostId(key) === requestHost) {
              controller.abort();
            }
          }
        }
        setPages(currentPages => {
          const ownerState = currentPages[owner] ?? newPage();
          const nextPages: Record<string, ConfigPage> = {
            ...currentPages,
            [owner]: {
              ...ownerState,
              snapshot: next,
              loading: false,
              loadError: "",
              overrides: {
                ...ownerState.overrides,
                [targetId]: { ...ownerState.overrides[targetId], [field]: next.write?.status === "overridden" ? next.write.fields[field] : undefined },
              },
            },
          };
          if (isSharedHostScope) {
            for (const [key, existing] of Object.entries(currentPages)) {
              if (key !== owner && pageHostId(key) === requestHost) {
                nextPages[key] = { ...existing, snapshot: null };
              }
            }
          }
          return nextPages;
        });
        if (
          isSharedHostScope
          && activeViewRef.current.active
          && activeViewRef.current.hostId === requestHost
          && activeViewRef.current.pageId !== owner
        ) {
          setHostInvalidationRevision(currentRevisions => ({
            ...currentRevisions,
            [requestHost]: (currentRevisions[requestHost] ?? 0) + 1,
          }));
        }
      } catch (reason) {
        const errorCode = typeof (reason as { code?: unknown } | null)?.code === "string"
          ? (reason as { code: string }).code
          : undefined;
        updatePage(owner, current => ({
          ...current,
          errors: { ...current.errors, [targetId]: { ...current.errors[targetId], [field]: errorText(reason) } },
          errorCodes: { ...current.errorCodes, [targetId]: { ...current.errorCodes[targetId], [field]: errorCode } },
        }));
      } finally {
        updatePage(owner, current => ({ ...current, pending: { ...current.pending,
          [targetId]: current.pending[targetId].filter(item => item !== field) } }));
      }
    });
    pendingConfigWrites.set(requestHost, pending);
    return pending;
  };
  const openConfig = () => {
    const owner = pageId, target = scope!;
    updatePage(owner, current => ({ ...current, openError: null }));
    void openManagedSettingsTarget({ kind: "config", hostId, workspaceRoot: configCwd, scopeId: target.id })?.catch(reason => {
      updatePage(owner, current => ({ ...current, openError: { scopeId: target.id, message: errorText(reason) } }));
    });
  };
  const lockReason = (field: Field, hasOptions = true): string | undefined => {
    if (scope?.readonly || (scope && scope.path === null)) return t("此配置来源无法在此处编辑。");
    const origin = config?.origins[field];
    if (origin && managedSources.has(origin.source.type)) return t("此值由管理员策略管理。");
    if (!hasOptions) return t("此设置受到当前安装策略限制。");
    if (field === "approval_policy" && typeof value(field) === "object") return t("请在配置文件中编辑自定义审批策略。");
    return undefined;
  };
  const disabled = (field: Field, hasOptions = true) => !scope || page?.loading || projectDisabledReason !== null
    || page?.pending[scopeId]?.includes(field) || Boolean(lockReason(field, hasOptions));
  const descriptions: Record<Field, string> = {
    approval_policy: t("选择 MiniCode 何时请求批准。"), sandbox_mode: t("选择 MiniCode 运行命令时的访问范围。"),
    network_access: t("允许工作区写入沙箱访问网络。"), web_search: t("选择 MiniCode 如何访问网页。"),
    model_verbosity: t("选择 MiniCode 在回复中包含多少细节。"), model_reasoning_summary: t("选择 MiniCode 如何概述推理过程。"),
  };
  const row = (field: Field, label: string, control: ReactNode, hasOptions = true) => {
    const lock = lockReason(field, hasOptions), origin = config?.origins[field];
    const error = page?.errors[scopeId]?.[field];
    const overridden = page?.overrides[scopeId]?.[field];
    return <div className="settings-row" key={field}><div className="settings-row-copy">
      <div className="settings-row-title">{label}</div>
      <div className="settings-row-description" id={`config-description-${field}`} title={origin ? t("生效来源：{source}", { source: origin.source.display }) : undefined}>
        <div>{descriptions[field]}</div>
        {lock && <div className="config-field-lock"><span aria-hidden="true" className="config-lock-icon"
          style={{ mask: `url('${import.meta.env.BASE_URL}apps/config-lock.svg') center / contain no-repeat` }} />{lock}</div>}
        {error && <div className="config-field-error" role="alert">{error}</div>}
        {overridden && <div role="status">{overridden.overriding_source
          ? t("已保存，但当前生效值由{source}覆盖。", { source: overridden.overriding_source.source.display })
          : t("已保存，但当前生效值被更高优先级配置覆盖。")}</div>}
      </div>
    </div>{control}</div>;
  };
  const labels: Record<string, string> = { "on-request": t("按请求"), never: t("从不"), untrusted: t("不受信任"), "on-failure": t("失败时"),
    "read-only": t("只读"), "workspace-write": t("工作区写入"), "danger-full-access": t("完整访问权限"),
    disabled: t("已禁用"), cached: t("缓存"), indexed: t("索引"), live: t("实时"),
    [modelDefault]: t("模型默认"), low: t("低"), medium: t("中"), high: t("高"),
    auto: t("自动"), concise: t("简洁"), detailed: t("详细"), none: t("无") };
  const choice = (field: Exclude<Field, "network_access">, label: string, options: string[], optionDescriptions?: Record<string, string>) => {
    const current = value(field);
    const selected = current === null ? modelDefault : typeof current === "object" ? "granular" : current ?? "";
    const selectedLabel = !config ? t("正在加载…") : selected === "granular" ? t("自定义") : labels[selected] ?? selected;
    return row(field, label, <SelectMenu ariaLabel={label} ariaDescribedBy={`config-description-${field}`} className="settings-select"
      align="end" menuWidth={360} sideOffset={6} value={selected} selectedLabel={selectedLabel} disabled={disabled(field, options.length > 0)}
      optionDescriptions={optionDescriptions} onValueChange={next => { void save(field, next === modelDefault ? null : next); }}>
      {options.map(option => <option key={option} value={option}>{labels[option] ?? option}</option>)}
    </SelectMenu>, options.length > 0);
  };
  const approvalOptions = ["on-request", "never"].filter(option => !config?.requirements.allowed_approval_policies
    || config.requirements.allowed_approval_policies.includes(option));
  const sandboxOptions = ["read-only", "workspace-write", "danger-full-access"].filter(option => !config?.requirements.allowed_sandbox_modes
    || config.requirements.allowed_sandbox_modes.includes(option));
  const webOptions = ["disabled", "cached", "indexed", "live"].filter(option => !config?.requirements.allowed_web_search_modes
    || config.requirements.allowed_web_search_modes.includes(option));
  return <>
    {selectedHost && selectedHost.kind !== "local" && (
      <div className="settings-host-scope-banner" role="status" data-testid="config-remote-host-banner">
        <span className="settings-host-scope-banner-copy">
          <span className="settings-host-scope-dot" aria-hidden="true" />
          <span>
            {locale === "en-US"
              ? `Editing agent configuration on remote host: ${selectedHost.displayName}`
              : `当前正在编辑远程主机「${selectedHost.displayName}」的智能体配置`}
          </span>
        </span>
        <button type="button" className="settings-action-button" onClick={() => selectHost?.("local")}>
          {locale === "en-US" ? "Switch to Local" : "切回本地"}
        </button>
      </div>
    )}
    <section className="settings-group">
      <h3 className="settings-group-title">{t("智能体配置")}</h3>
      {Array.isArray(config?.diagnostics) && config.diagnostics.length > 0 ? (
        <div data-testid="config-diagnostics-list" style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
          {config.diagnostics.map((diag, index) => {
            const line = diag.line ?? diag.range?.start?.line ?? null;
            const col = diag.column ?? diag.range?.start?.column ?? null;
            const locationText = diag.path
              ? `File: ${diag.path}${line !== null ? ` (${line}${col !== null ? `, ${col}` : ""})` : ""}`
              : "";
            return (
              <div className="config-scope-warning" role="alert" key={`diag:${index}:${diag.code || diag.summary}`} data-diagnostic-code={diag.code || undefined} style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  <strong>{diag.summary || diag.message}</strong>
                  {diag.details && diag.details !== diag.summary && <span style={{ fontSize: 12 }}>{diag.details}</span>}
                  {locationText && <code style={{ fontSize: 11, opacity: 0.85, wordBreak: "break-all" }}>{locationText}</code>}
                </div>
                {(diag.path || scope?.path) && (
                  <button
                    type="button"
                    className="settings-action-button"
                    data-testid={`config-diagnostic-open-${index}`}
                    onClick={() => openDiagnosticFile(diag)}
                  >
                    {isEn ? "Open file" : "打开文件"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ) : config?.warnings.map((warning, index) => <div className="config-scope-warning" role="alert" key={`${index}:${warning}`}><span>{warning}</span></div>)}
      {(() => {
        const networkError = page?.errors[scopeId]?.network_access ?? "";
        const networkErrorCode = page?.errorCodes[scopeId]?.network_access ?? "";
        const sandboxTableMalformed = Boolean(
          networkErrorCode === "inline_sandbox_table"
          || SANDBOX_TABLE_ERROR_RE.test(networkError)
          || SANDBOX_TABLE_ERROR_RE.test(page?.loadError ?? "")
          || config?.warnings.some((w) => SANDBOX_TABLE_ERROR_RE.test(w))
          || config?.diagnostics?.some((d) => SANDBOX_TABLE_ERROR_RE.test(`${d.code ?? ""} ${d.summary} ${d.details ?? ""} ${d.message ?? ""} ${d.key ?? ""}`)),
        );
        if (!sandboxTableMalformed) return null;
        return (
          <div className="config-scope-warning" role="alert" data-testid="config-sandbox-table-guidance" style={{ flexDirection: "column", alignItems: "flex-start", gap: 6, marginBottom: 8 }}>
            <strong>
              {isEn
                ? "Fix malformed [sandbox_workspace_write] table in config.toml"
                : "config.toml 中的 [sandbox_workspace_write] 表格式无效"}
            </strong>
            <span style={{ fontSize: 12 }}>
              {isEn
                ? "sandbox_workspace_write must be a TOML table, e.g. [sandbox_workspace_write] followed by network_access = true. Open config.toml to repair it."
                : "sandbox_workspace_write 必须是一个 TOML 表（对象），例如：[sandbox_workspace_write] 下配置 network_access = true。请打开配置文件手动修正。"}
            </span>
            {scope?.path && (
              <button type="button" className="settings-action-button" onClick={openConfig}>
                {isEn ? "Open config.toml" : "打开配置文件"}
              </button>
            )}
          </div>
        );
      })()}
      {page?.loadError && <p role="alert">{page.loadError}</p>}
      {page?.openError?.scopeId === scopeId && <p role="alert">{page.openError.message}</p>}
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{t("配置范围")}</div>
          </div>
          <SelectMenu ariaLabel={t("配置范围")} align="end" value={scopeId} selectedLabel={!config ? t("正在加载…") : undefined}
            className="settings-select config-scope-select" menuWidth={240} sideOffset={6} disabled={!config || config.scopes.length === 0}
            title={scope?.path ?? scope?.source.display} onValueChange={next => updatePage(pageId, current => ({ ...current, scopeId: next }))}>
            {projectScopes.length > 0 && <optgroup label={t("项目配置")}>{projectScopes.map(item => <option key={item.id} value={item.id} title={item.path ?? item.source.display}>{scopeLabel(item)}</option>)}</optgroup>}
            {projectScopes.length > 0 && <hr />}
            <optgroup label={t("全局配置")}>{globalScopes.map(item => <option key={item.id} value={item.id} title={item.path ?? item.source.display}>{scopeLabel(item)}</option>)}</optgroup>
          </SelectMenu>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{t("配置文件")}</div>
            <div className="settings-row-description">
              {scope?.kind === "managed" && !scope.path
                ? t("此管理员配置没有可单独打开的本地配置文件。")
                : scope?.path
                  ? t("查看当前所选配置对应的 {fileName} 文件", { fileName: scope.path.split(/[/\\]/).at(-1)! })
                  : t("查看当前所选配置对应的配置文件")}
            </div>
          </div>
          <button type="button" className="settings-action-button config-open-button" title={scope?.path ?? undefined} disabled={!scope?.path} onClick={openConfig}>
            {t("打开")}
          </button>
        </div>
      </div>
    </section>
    <section className="settings-group">
      <h3 className="settings-group-title">{t("智能体默认设置")}</h3>
      {projectDisabledReason !== null && <div className="config-scope-warning" role="alert">
        <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path d="M9.995 12.315c.489 0 .875.37.875.842 0 .473-.386.843-.875.843-.488 0-.875-.37-.875-.843 0-.472.387-.842.875-.842ZM10.001 6c.478 0 .778.295.778.79 0 .042 0 .107-.006.16l-.08 3.716c-.016.456-.252.725-.698.725-.445 0-.681-.269-.692-.725L9.217 6.95c0-.053-.006-.118-.006-.16 0-.495.307-.79.79-.79Z" />
          <path fillRule="evenodd" clipRule="evenodd" d="M10 2.085a7.915 7.915 0 1 1 0 15.83 7.915 7.915 0 0 1 0-15.83Zm0 1.33a6.585 6.585 0 1 0 0 13.17 6.585 6.585 0 0 0 0-13.17Z" />
        </svg><span>{projectDisabledReason}</span>
      </div>}
      <div className="settings-card">
        {choice("approval_policy", t("审批策略"), approvalOptions, {
          "on-request": t("请求提升权限时询问批准"), never: t("受阻操作直接失败，不请求批准"),
        })}
        {choice("sandbox_mode", t("沙箱模式"), sandboxOptions, {
          "read-only": t("可以读取文件，但不能编辑"), "workspace-write": t("可以编辑文件，但仅限此工作区"),
          "danger-full-access": t("可以编辑此工作区之外的文件"),
        })}
        {value("sandbox_mode") === "workspace-write" && row("network_access", t("允许网络访问"),
          <button type="button" className="settings-toggle" role="switch" aria-label={t("允许网络访问")}
            aria-describedby="config-description-network_access" disabled={disabled("network_access")}
            aria-checked={value("network_access") ?? false} data-active={value("network_access") ?? false}
            onClick={() => { void save("network_access", !value("network_access")); }}><span /></button>)}
        {choice("web_search", t("网页搜索"), webOptions)}
        {choice("model_verbosity", t("回复详细程度"), [modelDefault, "low", "medium", "high"])}
        {choice("model_reasoning_summary", t("推理摘要"), ["auto", "concise", "detailed", "none"])}
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{isEn ? "Show custom permission options" : "显示自定义权限选项"}</div>
            <div className="settings-row-description">
              {isEn
                ? "Expose granular custom permission presets in the composer permission selector."
                : "在输入栏权限菜单中显示高级自定义细粒度权限选项。"}
            </div>
          </div>
          <button
            type="button"
            className="settings-toggle"
            role="switch"
            aria-label={isEn ? "Show custom permission options" : "显示自定义权限选项"}
            aria-checked={workbenchPreferences.showCustomPermissions}
            data-active={workbenchPreferences.showCustomPermissions}
            data-testid="config-custom-permissions-toggle"
            onClick={() => setWorkbenchPreferences({ showCustomPermissions: !workbenchPreferences.showCustomPermissions })}
          >
            <span />
          </button>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{isEn ? "Allow asking questions outside Plan mode" : "允许在非计划模式下主动提问"}</div>
            <div className="settings-row-description">
              {isEn
                ? "Let MiniCode prompt clarifying questions interactively during regular Build turns (default_mode_request_user_input)."
                : "允许智能体在常规构建/执行模式下需要澄清时弹出交互提问卡片（持久化至 default_mode_request_user_input 功能开关）。"}
            </div>
            {featureFlagError && <div className="config-field-error" role="alert">{featureFlagError}</div>}
          </div>
          <button
            type="button"
            className="settings-toggle"
            role="switch"
            aria-label={isEn ? "Allow asking questions outside Plan mode" : "允许在非计划模式下主动提问"}
            aria-checked={allowQuestionsOutsidePlan}
            data-active={allowQuestionsOutsidePlan}
            data-testid="config-questions-outside-plan-toggle"
            disabled={hostMismatch || pendingFeatureFlag === "default_mode_request_user_input"}
            onClick={() => void toggleFeatureFlag("default_mode_request_user_input", !allowQuestionsOutsidePlan)}
          >
            <span />
          </button>
        </div>
      </div>
    </section>
    <section className="settings-group" data-testid="config-workspace-tools">
      <h3 className="settings-group-title">{isEn ? "Workspace tools" : "工作区工具依赖"}</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{isEn ? "Bundled workspace tools" : "内置工作区工具包"}</div>
            <div className="settings-row-description">
              {isEn ? `Current version: ${toolsStatus.version || "bundled"}` : `当前版本：${toolsStatus.version || "内置默认"}`}
              {toolsStatus.summary ? ` · ${toolsStatus.summary}` : ""}
            </div>
            {toolsStatus.error && <div className="config-field-error" role="alert">{toolsStatus.error}</div>}
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="settings-action-button"
              data-testid="config-check-tools-btn"
              disabled={hostMismatch || Boolean(toolsStatus.checking || toolsStatus.reinstalling)}
              onClick={() => void checkWorkspaceTools()}
            >
              {toolsStatus.checking ? (isEn ? "Checking…" : "检查中…") : (isEn ? "Check tools" : "检查工具")}
            </button>
            <button
              type="button"
              className="settings-action-button"
              data-testid="config-reinstall-tools-btn"
              disabled={hostMismatch || Boolean(toolsStatus.checking || toolsStatus.reinstalling)}
              onClick={() => void reinstallWorkspaceTools()}
            >
              {toolsStatus.reinstalling ? (isEn ? "Reinstalling…" : "重装中…") : (isEn ? "Reinstall tools" : "重装工具")}
            </button>
            <button
              type="button"
              className="settings-toggle"
              role="switch"
              aria-label={isEn ? "Enable workspace tools" : "启用工作区工具"}
              aria-checked={workspaceToolsEnabled}
              data-active={workspaceToolsEnabled}
              data-testid="config-workspace-tools-toggle"
              disabled={hostMismatch || pendingFeatureFlag === "stable_environment_tools"}
              onClick={() => void toggleFeatureFlag("stable_environment_tools", !workspaceToolsEnabled)}
            >
              <span />
            </button>
          </div>
        </div>
      </div>
    </section>
    <section className="settings-group" data-testid="config-token-limits">
      <h3 className="settings-group-title">{isEn ? "Token limits" : "上下文与压缩 Token 上限"}</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{isEn ? "Model context window (tokens)" : "模型上下文窗口上限 (tokens)"}</div>
            <div className="settings-row-description">{isEn ? "Leave blank to follow the model default." : "留空则使用所选模型默认值。"}</div>
          </div>
          <input
            type="number"
            min={4096}
            step={1024}
            className="settings-git-prefix"
            aria-label={isEn ? "Model context window (tokens)" : "模型上下文窗口上限"}
            placeholder={isEn ? "Model default" : "模型默认"}
            value={contextWindowDraft}
            onChange={(e) => setContextWindowDraft(e.target.value)}
            onBlur={(e) => commitTokenLimits(e.target.value, autoCompactDraft)}
            onKeyDown={(e) => { if (e.key === "Enter") commitTokenLimits(contextWindowDraft, autoCompactDraft); }}
          />
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{isEn ? "Auto-compaction limit (tokens)" : "自动压缩阈值 (tokens)"}</div>
            <div className="settings-row-description">{isEn ? "Trigger automatic context compaction before reaching this token threshold." : "上下文达到该阈值前自动触发对话压缩。"}</div>
          </div>
          <input
            type="number"
            min={2048}
            step={1024}
            className="settings-git-prefix"
            aria-label={isEn ? "Auto-compaction limit (tokens)" : "自动压缩阈值"}
            placeholder={isEn ? "Model default" : "模型默认"}
            value={autoCompactDraft}
            onChange={(e) => setAutoCompactDraft(e.target.value)}
            onBlur={(e) => commitTokenLimits(contextWindowDraft, e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") commitTokenLimits(contextWindowDraft, autoCompactDraft); }}
          />
        </div>
        {tokenLimitsError && <div className="settings-row"><p className="config-field-error" role="alert">{tokenLimitsError}</p></div>}
        {(workbenchPreferences.agentContextWindowOverride !== null || workbenchPreferences.agentAutoCompactLimitOverride !== null) && (
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-description">{isEn ? "Custom token limits are active." : "已应用自定义 Token 覆盖上限。"}</div>
            </div>
            <button
              type="button"
              className="settings-action-button"
              data-testid="config-token-limits-reset"
              onClick={() => {
                setTokenLimitsError("");
                setContextWindowDraft("");
                setAutoCompactDraft("");
                setWorkbenchPreferences({ agentContextWindowOverride: null, agentAutoCompactLimitOverride: null });
              }}
            >
              {isEn ? "Reset to defaults" : "恢复默认"}
            </button>
          </div>
        )}
      </div>
    </section>
    {agentEditorEnabled && (
      <section className="settings-group">
        <h3 className="settings-group-title">{t("自定义智能体")}</h3>
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{t("智能体编辑器")}</div>
              <div className="settings-row-description">{t("管理当前项目和用户目录中的自定义子智能体角色配置。")}</div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-action-button"
                aria-label={t("打开智能体编辑器")}
                onClick={() => {
                  const state = useAppStore.getState();
                  if (capabilityFeatureEnabled(state.runtimeCapabilities, "agent_editor", true) && !state.agentEditorOpen) {
                    state.toggleAgentEditor();
                  }
                }}
              >
                {t("管理")}
              </button>
            </div>
          </div>
        </div>
      </section>
    )}
    <section className="settings-group">
      <h3 className="settings-group-title">{t("实验功能")}</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{t("实验功能")}</div>
            <div className="settings-row-description">{t("启用或停用当前运行时支持的实验能力。")}</div>
          </div>
          <div className="settings-row-control">
            <button
              type="button"
              className="settings-action-button"
              aria-label={t("管理实验功能")}
              onClick={() => useAppStore.getState().setSettingsTab("features")}
            >
              {t("管理")}
            </button>
          </div>
        </div>
      </div>
    </section>
    {children}
  </>;
}

