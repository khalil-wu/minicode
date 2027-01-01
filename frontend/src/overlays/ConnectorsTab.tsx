import { useI18n, type Translate } from "../i18n";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ArrowLeft, ExternalLink, Plus, RotateCw, Search, Trash2 } from "../lib/icons";
import { useAppStore } from "../stores";
import { mcpServerNeedsAttention } from "../lib/mcp-status";
import {
  commandResultSucceeded,
  LONG_COMMAND_RESULT_TIMEOUT_MS,
  sendClientCommandAwaitResult,
} from "../protocol/ws-outbox";
import * as wsOutbox from "../protocol/ws-outbox";
import type {
  McpAddCommand,
  McpServerMutationPayload,
  McpTransport,
  McpUpdateCommand,
} from "../protocol/events";
import type { CommandResultEvent } from "../protocol/events";
import { pushToast } from "./ToastContainer";
import { desktop, openExternal } from "../desktop/runtime";
import { reportCommandFailure } from "./command-feedback";
import { normalizeWorkspaceRoot } from "../lib/workspace-path";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { subscribeWebSocketEvents } from "../hooks/useWebSocket";
import {
  consumePendingConnectorOAuthCallback,
  consumePendingMcpAppDeepLink,
  type ConnectorOAuthCallbackIntent,
  type McpAppDeepLinkIntent,
} from "../lib/settings-navigation";
import type { McpOAuthLoginCompletedEvent } from "../protocol/events";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { RemoteHostMismatchCard } from "./settings-shared";
import "./ConnectorsTab.css";

function McpAppDataSettings() {
  const { t: tr, formatMessage } = useI18n();
  const [clearing, setClearing] = useState(false);
  const sandbox = desktop()?.mcpAppSandbox;
  if (!sandbox) return null;
  const clear = async () => {
    setClearing(true);
    try {
      await sandbox.clearData();
      pushToast(tr("MCP 应用数据已清除"), "success");
    } catch (error) {
      pushToast(tr("无法清除 MCP 应用数据：{v0}", { v0: error instanceof Error ? error.message : String(error) }), "error");
    } finally { setClearing(false); }
  };
  return <section className="settings-group settings-mcp-apps" aria-label={formatMessage({ id: "settings.mcp.apps.title", defaultMessage: "MCP Apps" })}>
    <h3 className="settings-group-title">{formatMessage({ id: "settings.mcp.apps.title", defaultMessage: "MCP Apps" })}</h3>
    <div className="settings-card"><div className="settings-row">
      <div className="settings-row-copy"><div className="settings-row-title">{formatMessage({ id: "settings.mcp.apps.data.label", defaultMessage: "App data" })}</div>
        <div className="settings-row-description">{formatMessage({ id: "settings.mcp.apps.data.description", defaultMessage: "Clear site data and cache from all MCP apps" })}</div>
      </div>
      <div className="settings-row-control"><button type="button" className="settings-action-button" disabled={clearing} aria-busy={clearing} onClick={() => void clear()}>{clearing && <span className="settings-refresh-spinner"><SettingsSourceIcon icon="spinner" size={12} /></span>}{formatMessage({ id: "settings.mcp.apps.clearData", defaultMessage: "Clear all app data" })}</button></div>
    </div></div>
  </section>;
}

type ValueRow = { id: string; value: string };
type EnvRow = { id: string; name: string; value: string };
type PassThroughRow = ValueRow & { source: "local" | "remote" };
type PairField = "env" | "headers" | "env_http_headers";
type PairKeyError = { index: number; key: string };
type InitialPairRows = Record<PairField, EnvRow[]>;
type OAuthLogin = { authorizationUrl: string; loginId: string };
const authenticationKey = (workspace: string, name: string) => JSON.stringify([normalizeWorkspaceRoot(workspace), name]);
const scopeKey = (cid: string | null | undefined, workspace: string | null | undefined) => JSON.stringify([cid ?? null, normalizeWorkspaceRoot(workspace ?? "")]);
const serverScopeKey = (scope: string, name: string) => JSON.stringify([scope, name]);
const currentWsSender = () => (typeof wsOutbox.getWebSocketSender === "function" ? wsOutbox.getWebSocketSender() : null);
const rowId = () => `mcp-row-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const emptyValueRow = (): ValueRow => ({ id: rowId(), value: "" });
const emptyPairRow = (): EnvRow => ({ id: rowId(), name: "", value: "" });
const emptyPassThroughRow = (): PassThroughRow => ({ id: rowId(), value: "", source: "local" });
const rawPairs = (rows: EnvRow[]) => rows.map(({ name, value }) => ({ name, value }));
const pairRows = (record?: Record<string, string>): EnvRow[] => record === undefined ? []
  : Object.keys(record).length ? Object.entries(record).map(([name, value]) => ({ id: rowId(), name, value })) : [emptyPairRow()];
const mcpPairs = (rows: EnvRow[], field: PairField = "env"): Record<string, string> => Object.fromEntries(rows
  .map(row => [field === "env" ? row.name : row.name.trim(), field === "env_http_headers" ? row.value.trim() : row.value])
  .filter(([name, value]) => name.length > 0 && (field !== "env_http_headers" || value.length > 0)));
const pairKeyError = (rows: EnvRow[], field: PairField, original?: EnvRow[]): PairKeyError | undefined => {
  if (original && JSON.stringify(rawPairs(rows)) === JSON.stringify(rawPairs(original))) return;
  const keys = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const key = field === "env" ? row.name : row.name.trim();
    const value = field === "env_http_headers" ? row.value.trim() : row.value;
    if (!key.length || (field === "env_http_headers" && !value.length)) continue;
    const canonical = field === "env" ? key : key.toLowerCase();
    if (keys.has(canonical)) return { index, key };
    keys.add(canonical);
  }
};

function McpArrayFields<Row extends ValueRow>({ title, inputLabel, rows, onChange, emptyRow, addLabel, removeLabel }: {
  title: string; inputLabel: (index: number) => string; rows: Row[];
  onChange: Dispatch<SetStateAction<Row[]>>; emptyRow: () => Row;
  addLabel: string; removeLabel: (index: number) => string;
}) {
  const placeholder = useRef<Row | null>(null);
  if (!placeholder.current) placeholder.current = emptyRow();
  const displayed = rows.length ? rows : [placeholder.current];
  return <div className="mcp-detail-field mcp-detail-list-field">
    <span className="mcp-detail-label">{title}</span>
    <div className="mcp-detail-entries">
      {displayed.map((row, index) => <div className="mcp-detail-single" key={row.id}>
        <input aria-label={inputLabel(index + 1)} value={row.value}
          onChange={event => onChange(displayed.map((item, itemIndex) => itemIndex === index ? { ...item, value: event.target.value } : item))} />
        <button type="button" className="mcp-detail-remove" aria-label={removeLabel(index + 1)} disabled={rows.length === 0}
          onClick={() => onChange(rows.filter((_item, itemIndex) => itemIndex !== index))}><Trash2 size={16} /></button>
      </div>)}
    </div>
    <button type="button" className="mcp-detail-add-entry" onClick={() => onChange([...rows, emptyRow()])}><Plus size={16} />{addLabel}</button>
  </div>;
}

function McpPairFields({ title, nameLabel, valueLabel, rows, onChange, addLabel, removeLabel, keyError, tr }: {
  title: string; nameLabel: string; valueLabel: string; rows: EnvRow[];
  onChange: Dispatch<SetStateAction<EnvRow[]>>; addLabel: string; removeLabel: string; tr: Translate;
  keyError?: PairKeyError;
}) {
  const errorId = useId();
  const placeholder = useRef<EnvRow | null>(null);
  if (!placeholder.current) placeholder.current = emptyPairRow();
  const displayed = rows.length ? rows : [placeholder.current];
  return <div className="mcp-detail-field mcp-detail-list-field">
  <span className="mcp-detail-label">{title}</span>
  <div className="mcp-detail-entries">
    {displayed.map((row, index) => <div className="mcp-detail-pair" key={row.id}>
      <input aria-label={nameLabel} aria-invalid={keyError?.index === index || undefined} aria-describedby={keyError?.index === index ? errorId : undefined}
        value={row.name} placeholder={tr("键")} onChange={event => onChange(displayed.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} />
      <input aria-label={row.name ? tr("{v0}的值", { v0: row.name }) : valueLabel} value={row.value} placeholder={tr("值")}
        onChange={event => onChange(displayed.map((item, itemIndex) => itemIndex === index ? { ...item, value: event.target.value } : item))} />
      <button type="button" className="mcp-detail-remove" aria-label={removeLabel} disabled={rows.length === 0}
        onClick={() => onChange(rows.filter((_item, itemIndex) => itemIndex !== index))}><Trash2 size={16} /></button>
      {keyError?.index === index && <p className="mcp-detail-key-error" id={errorId} role="alert">{tr("重命名或删除重复的键“{v0}”", { v0: keyError.key })}</p>}
    </div>)}
  </div>
  <button type="button" className="mcp-detail-add-entry" onClick={() => onChange([...displayed, emptyPairRow()])}><Plus size={16} />{addLabel}</button>
</div>;
}

const commandFeedback = (tr: Translate, result: CommandResultEvent, message: string): string =>
  result.level === "warning" && result.message ? result.message
    : result.data?.tool_availability === "next_turn" ? tr("{v0}，下条消息可用", { v0: message }) : message;

const showCommandFeedback = (tr: Translate, result: CommandResultEvent, message: string): void => {
  pushToast(commandFeedback(tr, result, message), result.level === "warning" ? "warning" : "success");
};

const operationError = (tr: Translate, error: unknown): string =>
  error instanceof Error ? error.message : String(error || tr("未知错误"));

const parseToolNames = (raw: string): string[] => Array.from(new Set(
  raw
    .split(/[\n,]/)
    .map(item => item.trim())
    .filter(Boolean),
));

const parseToolTimeoutSec = (raw: string): { value: number | undefined; error: boolean } => {
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined, error: false };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return { value: undefined, error: true };
  return { value: parsed, error: false };
};

const EMPTY_MCP_SERVERS: ReturnType<typeof useAppStore.getState>["mcpServers"] = [];

export interface ConnectorsTabProps {
  active?: boolean;
  editorRequest?: number;
  search?: string;
  onEditorChange?: (open: boolean) => void;
  onEditorBack?: () => void;
}

export const ConnectorsTab = ({ active = true, editorRequest = 0, search: externalSearch, onEditorChange, onEditorBack }: ConnectorsTabProps = {}) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const effectiveActive = active && !hostMismatch;
  const mcpServers = useAppStore((s) => effectiveActive ? s.mcpServers : EMPTY_MCP_SERVERS);
  const [localSearch, setSearch] = useState("");
  const [mcpAppDeepLink, setMcpAppDeepLink] = useState<McpAppDeepLinkIntent | null>(null);
  useEffect(() => {
    if (!active) return;
    const applyMcpDeepLink = (intent: McpAppDeepLinkIntent | null) => {
      if (!intent) return;
      setMcpAppDeepLink(intent);
      if (externalSearch === undefined && intent.server) {
        setSearch(intent.server);
      }
    };
    applyMcpDeepLink(consumePendingMcpAppDeepLink());
    const onMcpDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<McpAppDeepLinkIntent>).detail ?? null;
      consumePendingMcpAppDeepLink();
      applyMcpDeepLink(detail);
    };
    window.addEventListener("mcp-app:deep-link", onMcpDeepLink);
    return () => window.removeEventListener("mcp-app:deep-link", onMcpDeepLink);
  }, [active, externalSearch]);
  const search = externalSearch ?? localSearch;
  const query = search.trim().toLowerCase();
  const visibleServers = useMemo(() => mcpServers.filter(server =>
    [server.name, server.pluginServerName || server.name].some(name => name.toLowerCase().includes(query)))
    .sort((left, right) => {
      const leftName = (left.pluginServerName || left.name).toLowerCase();
      const rightName = (right.pluginServerName || right.name).toLowerCase();
      return leftName < rightName ? -1 : leftName > rightName ? 1 : left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    }), [mcpServers, query]);
  const standaloneServers = visibleServers.filter(server => !server.pluginId);
  const pluginServers = visibleServers.filter(server => server.pluginId);
  const conversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const editorScope = scopeKey(conversationId, workingDirectory);
  const latestScopeRef = useRef(editorScope);
  latestScopeRef.current = editorScope;
  const latestWorkingDirectoryRef = useRef(workingDirectory);
  latestWorkingDirectoryRef.current = workingDirectory;
  const [newServerName, setNewServerName] = useState("");
  const [newServerCommand, setNewServerCommand] = useState("");
  const [newServerArgs, setNewServerArgs] = useState<ValueRow[]>([]);
  const [newServerTransport, setNewServerTransport] = useState<McpTransport>("stdio");
  const [newServerUrl, setNewServerUrl] = useState("");
  const [newServerCwd, setNewServerCwd] = useState("");
  const [newServerEnv, setNewServerEnv] = useState<EnvRow[]>([]);
  const [newServerHeaders, setNewServerHeaders] = useState<EnvRow[]>([]);
  const [newServerBearerToken, setNewServerBearerToken] = useState("");
  const [newServerEnvHeaders, setNewServerEnvHeaders] = useState<EnvRow[]>([]);
  const [newServerEnvVars, setNewServerEnvVars] = useState<PassThroughRow[]>([]);
  const [newServerEnabledTools, setNewServerEnabledTools] = useState("");
  const [newServerDisabledTools, setNewServerDisabledTools] = useState("");
  const [newServerToolTimeoutSec, setNewServerToolTimeoutSec] = useState("");
  const toolTimeoutErrorId = useId();
  const [initialEditorFields, setInitialEditorFields] = useState("");
  const [initialEditorDraft, setInitialEditorDraft] = useState("");
  const [initialPairRows, setInitialPairRows] = useState<InitialPairRows | null>(null);
  const [editingServerName, setEditingServerName] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [addingByScope, setAddingByScope] = useState<Record<string, boolean>>({});
  const addingServer = Boolean(addingByScope[editorScope]);
  const [pendingEnabled, setPendingEnabled] = useState<Record<string, boolean>>({});
  const [pendingRemovals, setPendingRemovals] = useState<Record<string, boolean>>({});
  const [dirtyRestartByScope, setDirtyRestartByScope] = useState<Record<string, string[]>>({});
  const dirtyRestartServers = dirtyRestartByScope[editorScope] ?? [];
  const [restartingByScope, setRestartingByScope] = useState<Record<string, boolean>>({});
  const restartingServers = Boolean(restartingByScope[editorScope]);
  const [authenticationStarts, setAuthenticationStarts] = useState<Record<string, boolean>>({});
  const [oauthLogins, setOAuthLogins] = useState<Record<string, OAuthLogin>>({});
  const oauthScopeByKey = useRef(new Map<string, string>());
  const completedLogins = useRef(new Set<string>());
  const watchAuthentication = effectiveActive || Object.keys(authenticationStarts).length > 0 || Object.keys(oauthLogins).length > 0;
  useEffect(() => {
    if (!watchAuthentication) return;
    return subscribeWebSocketEvents(event => {
    if ((event as { type?: string }).type !== "mcp.oauth.login.completed") return;
    const completed = event as McpOAuthLoginCompletedEvent;
    const key = authenticationKey(completed.workspace_root, completed.name);
    completedLogins.current.add(JSON.stringify([key, completed.login_id]));
    const targetScope = oauthScopeByKey.current.get(key)
      ?? (normalizeWorkspaceRoot(completed.workspace_root) === normalizeWorkspaceRoot(latestWorkingDirectoryRef.current)
        ? latestScopeRef.current
        : undefined);
    oauthScopeByKey.current.delete(key);
    if (completed.success !== false && targetScope) {
      setDirtyRestartByScope(current => {
        const existing = current[targetScope] ?? [];
        return existing.includes(completed.name) ? current : { ...current, [targetScope]: [...existing, completed.name] };
      });
    }
    setOAuthLogins(current => {
      if (current[key]?.loginId !== completed.login_id) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    });
  }, [watchAuthentication]);

  const currentDraft = { newServerName, newServerCommand, newServerArgs, newServerTransport, newServerUrl, newServerCwd,
    newServerEnv, newServerHeaders, newServerBearerToken, newServerEnvHeaders, newServerEnvVars,
    newServerEnabledTools, newServerDisabledTools, newServerToolTimeoutSec,
    initialEditorFields, initialEditorDraft, initialPairRows, editingServerName, editorOpen };
  const passThroughValues = (rows: PassThroughRow[]) => rows.filter(row => row.value.trim()).map(row =>
    row.source === "local" ? row.value.trim() : { name: row.value.trim(), source: "remote" as const });
  const editorFields = (draft: typeof currentDraft) => {
    const enabledTools = parseToolNames(draft.newServerEnabledTools);
    const disabledTools = parseToolNames(draft.newServerDisabledTools);
    const toolTimeout = parseToolTimeoutSec(draft.newServerToolTimeoutSec);
    return JSON.stringify({
      name: draft.newServerName.trim(), transport: draft.newServerTransport,
      ...(draft.newServerTransport === "stdio" ? {
        command: draft.newServerCommand, args: draft.newServerArgs.map(row => row.value),
        cwd: draft.newServerCwd, env: mcpPairs(draft.newServerEnv),
        env_vars: passThroughValues(draft.newServerEnvVars),
      } : {
        url: draft.newServerUrl, headers: mcpPairs(draft.newServerHeaders, "headers"),
        bearer_token_env_var: draft.newServerBearerToken.trim(), env_http_headers: mcpPairs(draft.newServerEnvHeaders, "env_http_headers"),
      }),
      ...(enabledTools.length ? { enabled_tools: enabledTools } : {}),
      ...(disabledTools.length ? { disabled_tools: disabledTools } : {}),
      ...(toolTimeout.value !== undefined ? { tool_timeout_sec: toolTimeout.value } : {}),
    });
  };
  const editorDraftFields = (draft: typeof currentDraft) => JSON.stringify({
    name: draft.newServerName, transport: draft.newServerTransport,
    command: draft.newServerCommand, args: draft.newServerArgs.map(row => row.value), cwd: draft.newServerCwd,
    env: rawPairs(draft.newServerEnv), env_vars: passThroughValues(draft.newServerEnvVars),
    url: draft.newServerUrl, headers: rawPairs(draft.newServerHeaders),
    bearer_token_env_var: draft.newServerBearerToken, env_http_headers: rawPairs(draft.newServerEnvHeaders),
    enabled_tools: draft.newServerEnabledTools, disabled_tools: draft.newServerDisabledTools,
    tool_timeout_sec: draft.newServerToolTimeoutSec,
  });
  const editorChanged = editorDraftFields(currentDraft) !== initialEditorDraft;
  const toolTimeoutState = parseToolTimeoutSec(newServerToolTimeoutSec);
  const toolTimeoutError = toolTimeoutState.error;
  const envKeyError = pairKeyError(newServerEnv, "env");
  const headerKeyError = pairKeyError(newServerHeaders, "headers", initialPairRows?.headers);
  const envHeaderKeyError = pairKeyError(newServerEnvHeaders, "env_http_headers", initialPairRows?.env_http_headers);
  const duplicateKey = newServerTransport === "stdio" ? envKeyError : headerKeyError ?? envHeaderKeyError;
  const currentDraftRef = useRef(currentDraft);
  currentDraftRef.current = currentDraft;
  const editorSession = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    editorSession.current = editorOpen ? Symbol() : null;
    setEditorError(null);
    return () => { editorSession.current = null; };
  }, [editorOpen, editingServerName, editorScope]);
  const draftScope = useRef(editorScope);
  const scopedDrafts = useRef(new Map<string, { selected: string; drafts: Map<string, typeof currentDraft> }>());
  if (draftScope.current === editorScope) {
    const scope = scopedDrafts.current.get(editorScope) || { selected: "new", drafts: new Map<string, typeof currentDraft>() };
    scope.selected = editingServerName || "new";
    scope.drafts.set(scope.selected, currentDraft);
    scopedDrafts.current.set(editorScope, scope);
  }
  const restoreDraft = (draft: typeof currentDraft) => {
    setEditorOpen(draft.editorOpen);
    setNewServerName(draft.newServerName); setNewServerCommand(draft.newServerCommand); setNewServerArgs(draft.newServerArgs);
    setNewServerTransport(draft.newServerTransport); setNewServerUrl(draft.newServerUrl); setNewServerCwd(draft.newServerCwd);
    setNewServerEnv(draft.newServerEnv); setNewServerHeaders(draft.newServerHeaders);
    setNewServerBearerToken(draft.newServerBearerToken); setNewServerEnvHeaders(draft.newServerEnvHeaders);
    setInitialEditorFields(draft.initialEditorFields);
    setInitialEditorDraft(draft.initialEditorDraft); setInitialPairRows(draft.initialPairRows);
    setNewServerEnvVars(draft.newServerEnvVars); setEditingServerName(draft.editingServerName);
    setNewServerEnabledTools(draft.newServerEnabledTools); setNewServerDisabledTools(draft.newServerDisabledTools);
    setNewServerToolTimeoutSec(draft.newServerToolTimeoutSec);
  };
  useLayoutEffect(() => {
    draftScope.current = editorScope;
    const scope = scopedDrafts.current.get(editorScope);
    const draft = scope?.drafts.get(scope.selected);
    if (draft) restoreDraft(draft);
    else clearEditor();
  }, [editorScope]);
  const editorChangeCallback = useRef(onEditorChange);
  editorChangeCallback.current = onEditorChange;
  useEffect(() => { editorChangeCallback.current?.(editorOpen); }, [editorOpen]);
  const handledEditorRequest = useRef(0);
  useEffect(() => {
    if (!active) return;
    const handleCallback = (intent: ConnectorOAuthCallbackIntent | null) => {
      if (!intent) return;
      wsOutbox.sendClientCommand({ type: "mcp.list" }, { silent: true });
    };
    handleCallback(consumePendingConnectorOAuthCallback());
    const onCallback = (event: Event) => {
      const detail = (event as CustomEvent<ConnectorOAuthCallbackIntent>).detail ?? null;
      consumePendingConnectorOAuthCallback();
      handleCallback(detail);
    };
    window.addEventListener("connector:oauth-callback", onCallback);
    return () => window.removeEventListener("connector:oauth-callback", onCallback);
  }, [active]);
  useEffect(() => {
    if (!active || editorRequest === handledEditorRequest.current) return;
    handledEditorRequest.current = editorRequest;
    openNewEditor();
  }, [active, editorRequest]);
  const canAddServer = Boolean(
    newServerName.trim()
    && (newServerTransport === "stdio" ? newServerCommand.trim() : newServerUrl.trim()),
  );

  const clearEditor = () => {
    setEditorOpen(false);
    setEditingServerName(null);
    setNewServerName("");
    setNewServerCommand("");
    setNewServerArgs([]);
    setNewServerTransport("stdio");
    setNewServerUrl("");
    setNewServerCwd("");
    setNewServerEnv([]);
    setNewServerHeaders([]);
    setNewServerBearerToken("");
    setNewServerEnvHeaders([]);
    setNewServerEnvVars([]);
    setNewServerEnabledTools("");
    setNewServerDisabledTools("");
    setNewServerToolTimeoutSec("");
    setInitialEditorFields("");
    setInitialEditorDraft("");
    setInitialPairRows(null);
    setEditorError(null);
  };
  const resetEditor = () => {
    scopedDrafts.current.get(editorScope)?.drafts.delete(editingServerName || "new");
    const newDraft = editingServerName ? scopedDrafts.current.get(editorScope)?.drafts.get("new") : undefined;
    if (newDraft) restoreDraft(newDraft);
    else clearEditor();
  };

  const openNewEditor = () => {
    const draft = scopedDrafts.current.get(editorScope)?.drafts.get("new");
    if (draft) restoreDraft({ ...draft, editorOpen: true });
    else { clearEditor(); setEditorOpen(true); }
  };

  const editServer = (server: typeof mcpServers[number]) => {
    const draft = scopedDrafts.current.get(editorScope)?.drafts.get(server.name);
    if (draft) { restoreDraft({ ...draft, editorOpen: true }); return; }
    const fields: typeof currentDraft = {
      editorOpen: true, editingServerName: server.name, newServerName: server.name,
      newServerTransport: server.transport ?? "stdio", newServerCommand: server.command ?? "",
      newServerArgs: (server.args ?? []).map(value => ({ id: rowId(), value })),
      newServerUrl: server.url ?? "", newServerCwd: server.cwd ?? "",
      newServerEnv: pairRows(server.env),
      newServerHeaders: pairRows(server.headers),
      newServerBearerToken: server.bearerTokenEnvVar ?? "",
      newServerEnvHeaders: pairRows(server.envHttpHeaders),
      newServerEnvVars: server.envVars?.length ? server.envVars.map<PassThroughRow>(item => ({
        id: rowId(), value: typeof item === "string" ? item : String(item.name ?? ""),
        source: typeof item === "string" ? "local" : item.source === "remote" ? "remote" : "local",
      })) : [],
      newServerEnabledTools: Array.isArray(server.enabledTools) ? server.enabledTools.join(", ") : "",
      newServerDisabledTools: Array.isArray(server.disabledTools) ? server.disabledTools.join(", ") : "",
      newServerToolTimeoutSec: server.toolTimeoutSec != null && Number.isFinite(server.toolTimeoutSec) ? String(server.toolTimeoutSec) : "",
      initialEditorFields: "", initialEditorDraft: "", initialPairRows: null,
    };
    restoreDraft({ ...fields, initialEditorFields: editorFields(fields), initialEditorDraft: editorDraftFields(fields),
      initialPairRows: { env: fields.newServerEnv, headers: fields.newServerHeaders, env_http_headers: fields.newServerEnvHeaders } });
  };

  const saveServer = async () => {
    const submittedDraft = JSON.stringify(currentDraft);
    const submittedSession = editorSession.current;
    const ownerScope = editorScope;
    const name = newServerName.trim();
    const command = newServerCommand;
    const url = newServerUrl;
    if (!canAddServer || !editorChanged || duplicateKey || toolTimeoutError || addingByScope[ownerScope]) return;
    setEditorError(null);
    setAddingByScope(current => ({ ...current, [ownerScope]: true }));
    try {
      const commandType = editingServerName ? "mcp.update" : "mcp.add";
      const env = mcpPairs(newServerEnv);
      const envVars = passThroughValues(newServerEnvVars);
      const headers = mcpPairs(newServerHeaders, "headers");
      const envHeaders = mcpPairs(newServerEnvHeaders, "env_http_headers");
      const enabledTools = parseToolNames(newServerEnabledTools);
      const disabledTools = parseToolNames(newServerDisabledTools);
      const editingServer = mcpServers.find((server) => server.name === editingServerName);
      const shared = {
        name,
        conversation_id: conversationId || undefined,
        workspace_root: workingDirectory || undefined,
        auto_start: editingServer?.autoStart !== false,
        ...(editingServer?.environmentId !== undefined ? { environment_id: editingServer.environmentId } : {}),
        ...(enabledTools.length ? { enabled_tools: enabledTools } : {}),
        ...(disabledTools.length ? { disabled_tools: disabledTools } : {}),
        ...(toolTimeoutState.value !== undefined
          ? { tool_timeout_sec: toolTimeoutState.value }
          : editingServer?.toolTimeoutSec != null
            ? { tool_timeout_sec: null }
            : {}),
      };
      let mutation: McpServerMutationPayload;
      if (newServerTransport === "stdio") {
        mutation = {
          ...shared,
          transport: "stdio",
          command,
          args: newServerArgs.map(row => row.value),
          ...(newServerCwd.length || editingServer?.cwd ? { cwd: newServerCwd } : {}),
          ...(Object.keys(env).length ? { env } : {}),
          ...(envVars.length ? { env_vars: envVars } : {}),
        };
      } else if (newServerTransport === "sse" || newServerTransport === "http") {
        mutation = {
          ...shared,
          transport: newServerTransport,
          url,
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(newServerBearerToken.trim() || editingServer?.bearerTokenEnvVar !== undefined ? { bearer_token_env_var: newServerBearerToken.trim() || null } : {}),
          ...(Object.keys(envHeaders).length || editingServer?.envHttpHeaders !== undefined ? { env_http_headers: envHeaders } : {}),
        };
      } else {
        mutation = {
          ...shared,
          transport: "ws",
          url,
          ...(Object.keys(headers).length ? { headers } : {}),
        };
      }
      const previousConfig: Record<string, unknown> = editingServerName ? JSON.parse(initialEditorFields) : {};
      const nextConfig: Record<string, unknown> = JSON.parse(editorFields(currentDraft));
      const changedFields = new Set([...new Set([...Object.keys(previousConfig), ...Object.keys(nextConfig)])]
        .filter(field => JSON.stringify(previousConfig[field]) !== JSON.stringify(nextConfig[field])));
      if (initialPairRows) {
        for (const [field, rows] of Object.entries({ env: newServerEnv, headers: newServerHeaders, env_http_headers: newServerEnvHeaders })) {
          if (JSON.stringify(rawPairs(rows)) !== JSON.stringify(rawPairs(initialPairRows[field as PairField]))) changedFields.add(field);
        }
      }
      const clientCommand: McpAddCommand | McpUpdateCommand = editingServerName
        ? { type: "mcp.update", original_name: editingServerName, ...mutation, changed_fields: [...changedFields], previous_config: previousConfig }
        : { type: "mcp.add", ...mutation };
      const result = await sendClientCommandAwaitResult(
        clientCommand,
        commandType,
        { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS },
      );
      if (reportCommandFailure(result, editingServerName ? tr("保存 MCP 服务") : tr("添加 MCP 服务"), tr("服务未返回具体原因"))) {
        if (editorSession.current === submittedSession) setEditorError(String(result.message || tr("服务未返回具体原因")));
        return;
      }
      if (result.data?.configuration_saved !== false) {
        setDirtyRestartByScope(current => {
          const existing = current[ownerScope] ?? [];
          return existing.includes(name) ? current : { ...current, [ownerScope]: [...existing, name] };
        });
        showCommandFeedback(tr,
          result,
          editingServerName ? tr("已保存 MCP 服务：{v0}", { v0: name }) : tr("已添加 MCP 服务：{v0}", { v0: name }),
        );
      }
      if (editorSession.current === submittedSession && draftScope.current === ownerScope && JSON.stringify(currentDraftRef.current) === submittedDraft) {
        resetEditor();
        setEditorOpen(false);
      }
    } catch (error) {
      if (editorSession.current === submittedSession) setEditorError(operationError(tr, error));
      pushToast(tr("{v0} MCP 服务失败：{v1}", { v0: editingServerName ? tr("保存") : tr("添加"), v1: operationError(tr, error) }), "error");
    } finally {
      setAddingByScope(current => {
        const next = { ...current };
        delete next[ownerScope];
        return next;
      });
    }
  };

  const toggleServer = async (name: string, enabled: boolean) => {
    const ownerScope = editorScope;
    const ownerConversationId = conversationId;
    const ownerWorkspaceRoot = workingDirectory;
    const rowKey = serverScopeKey(ownerScope, name);
    if (pendingEnabled[rowKey] !== undefined) return;
    setPendingEnabled(current => ({ ...current, [rowKey]: enabled }));
    try {
      const result = await sendClientCommandAwaitResult(
        {
          type: "mcp.toggle",
          name,
          enabled,
          ...(ownerConversationId ? { conversation_id: ownerConversationId } : {}),
          ...(ownerWorkspaceRoot ? { workspace_root: ownerWorkspaceRoot } : {}),
        },
        "mcp.toggle",
        { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS },
      );
      if (!reportCommandFailure(result, enabled ? tr("启用 MCP 服务") : tr("停用 MCP 服务"), tr("服务未返回具体原因"))) {
        setDirtyRestartByScope(current => {
          const existing = current[ownerScope] ?? [];
          if (enabled) {
            return existing.includes(name) ? current : { ...current, [ownerScope]: [...existing, name] };
          }
          const remaining = existing.filter(item => item !== name);
          if (remaining.length === existing.length) return current;
          const next = { ...current };
          if (remaining.length > 0) next[ownerScope] = remaining;
          else delete next[ownerScope];
          return next;
        });
        showCommandFeedback(tr, result, tr("{v0} MCP 服务：{v1}", { v0: enabled ? tr("已启用") : tr("已停用"), v1: name }));
      }
    } catch (error) {
      pushToast(tr("{v0} MCP 服务失败：{v1}", { v0: enabled ? tr("启用") : tr("停用"), v1: operationError(tr, error) }), "error");
    } finally {
      setPendingEnabled(current => {
        const next = { ...current };
        delete next[rowKey];
        return next;
      });
    }
  };

  const openOAuthLogin = async (key: string, name: string, login: OAuthLogin) => {
    try {
      if (!await openExternal(login.authorizationUrl)) throw new Error("Unable to open the MCP authorization URL");
    } catch (error) {
      setOAuthLogins(current => {
        if (current[key]?.loginId !== login.loginId) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      pushToast(tr("{v0}失败：{v1}", { v0: tr("登录 {v0}", { v0: name }), v1: operationError(tr, error) }), "error");
    }
  };

  const authenticateServer = async (name: string) => {
    const key = authenticationKey(workingDirectory || "", name);
    const ownerScope = editorScope;
    if (authenticationStarts[key]) return;
    const existing = oauthLogins[key];
    if (existing) {
      oauthScopeByKey.current.set(key, ownerScope);
      await openOAuthLogin(key, name, existing);
      return;
    }
    let login: OAuthLogin | undefined;
    oauthScopeByKey.current.set(key, ownerScope);
    setAuthenticationStarts(current => ({ ...current, [key]: true }));
    try {
      const result = await sendClientCommandAwaitResult({
        type: "mcp.oauth.login", name,
        conversation_id: conversationId || undefined, workspace_root: workingDirectory || undefined,
      }, "mcp.oauth.login", { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS });
      if (reportCommandFailure(result, tr("登录 {v0}", { v0: name }), tr("服务未返回具体原因"))) return;
      const authorizationUrl = result.data?.authorization_url as string;
      const loginId = result.data?.login_id as string;
      if (!authorizationUrl?.trim()) throw new Error("MCP OAuth login returned an empty authorization URL");
      if (completedLogins.current.has(JSON.stringify([key, loginId]))) return;
      const received = { authorizationUrl, loginId };
      login = received;
      setOAuthLogins(current => ({ ...current, [key]: received }));
    } catch (error) {
      pushToast(tr("{v0}失败：{v1}", { v0: tr("登录 {v0}", { v0: name }), v1: operationError(tr, error) }), "error");
    } finally {
      setAuthenticationStarts(current => { const next = { ...current }; delete next[key]; return next; });
    }
    if (login) await openOAuthLogin(key, name, login);
  };

  const removeServer = async (name: string) => {
    const ownerScope = editorScope;
    const ownerConversationId = conversationId;
    const ownerWorkspaceRoot = workingDirectory;
    const rowKey = serverScopeKey(ownerScope, name);
    if (pendingRemovals[rowKey]) return;
    setPendingRemovals(current => ({ ...current, [rowKey]: true }));
    const submittedSession = editorSession.current;
    const submittedDraft = JSON.stringify(currentDraft);
    const successMessage = tr("已删除 MCP 服务：{v0}", { v0: name });
    setEditorError(null);
    try {
      const result = await sendClientCommandAwaitResult(
        {
          type: "mcp.remove",
          name,
          ...(ownerConversationId ? { conversation_id: ownerConversationId } : {}),
          ...(ownerWorkspaceRoot ? { workspace_root: ownerWorkspaceRoot } : {}),
        },
        "mcp.remove",
        { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS },
      );
      if (reportCommandFailure(result, successMessage.replace(/^已/, ""), tr("服务未返回具体原因"))) {
        if (editorSession.current === submittedSession) setEditorError(String(result.message || tr("服务未返回具体原因")));
      } else {
        showCommandFeedback(tr, result, successMessage);
        if (editorSession.current === submittedSession && draftScope.current === ownerScope && JSON.stringify(currentDraftRef.current) === submittedDraft) {
          resetEditor();
          setEditorOpen(false);
        }
      }
    } catch (error) {
      if (editorSession.current === submittedSession) setEditorError(operationError(tr, error));
      pushToast(tr("{v0}失败：{v1}", { v0: successMessage.replace(/^已/, ""), v1: operationError(tr, error) }), "error");
    } finally {
      setPendingRemovals(current => { const next = { ...current }; delete next[rowKey]; return next; });
    }
  };

  const serverStatusBadge = (server: typeof mcpServers[number]): { label: string; tone: "danger" | "warning" | "muted" } | null => {
    if (server.approvalStatus === "pending") return { label: tr("等待审批"), tone: "warning" };
    if (server.phase === "auth_required" || server.phase === "expired") return { label: tr("需要登录"), tone: "warning" };
    if (server.phase === "failed" || server.status === "error") return { label: tr("连接出错"), tone: "danger" };
    if (server.phase === "reconnecting" || server.status === "reconnecting") return { label: tr("正在重连"), tone: "muted" };
    if (server.phase === "connecting" || server.status === "starting") return { label: tr("正在连接"), tone: "muted" };
    return null;
  };
  const isConnectableServer = (server: typeof mcpServers[number]) =>
    server.enabled !== false && (server.source !== "project" || server.approvalStatus === "approved");
  const restartTargets = Array.from(new Set(
    mcpServers
      .filter(server => isConnectableServer(server) && (dirtyRestartServers.includes(server.name) || mcpServerNeedsAttention(server)))
      .map(server => server.name),
  ));
  const restartServers = async () => {
    const ownerScope = editorScope;
    const ownerConversationId = conversationId;
    const ownerWorkspaceRoot = workingDirectory;
    const ownerConnected = useAppStore.getState().isConnected;
    const ownerSender = currentWsSender();
    const targets = [...restartTargets];
    if (restartingByScope[ownerScope] || targets.length === 0) return;
    setRestartingByScope(current => ({ ...current, [ownerScope]: true }));
    const restarted: string[] = [];
    try {
      for (const name of targets) {
        const live = useAppStore.getState();
        const liveScope = scopeKey(live.conversationId, live.workingDirectory);
        const liveSender = currentWsSender();
        if (
          liveScope !== ownerScope
          || (ownerSender !== null && liveSender !== ownerSender)
          || (ownerConnected && !live.isConnected)
        ) {
          break;
        }
        try {
          const result = await sendClientCommandAwaitResult(
            {
              type: "mcp.restart",
              name,
              ...(ownerConversationId ? { conversation_id: ownerConversationId } : {}),
              ...(ownerWorkspaceRoot ? { workspace_root: ownerWorkspaceRoot } : {}),
            },
            "mcp.restart",
            {
              timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS,
              ...(ownerSender ? { sender: ownerSender } : {}),
            },
          );
          if (!reportCommandFailure(result, tr("重启"), tr("服务未返回具体原因"))) {
            restarted.push(name);
          } else if (typeof result.message === "string" && /owner is stale|does not match/i.test(result.message)) {
            break;
          }
        } catch (error) {
          pushToast(tr("{v0}失败：{v1}", { v0: tr("重启"), v1: operationError(tr, error) }), "error");
        }
      }
      if (restarted.length > 0) {
        setDirtyRestartByScope(current => {
          const existing = current[ownerScope] ?? [];
          const remaining = existing.filter(item => !restarted.includes(item));
          if (remaining.length === existing.length) return current;
          const next = { ...current };
          if (remaining.length > 0) next[ownerScope] = remaining;
          else delete next[ownerScope];
          return next;
        });
      }
    } finally {
      setRestartingByScope(current => {
        const next = { ...current };
        delete next[ownerScope];
        return next;
      });
    }
  };
  const editingServer = mcpServers.find(server => server.name === editingServerName);
  const renderServerRow = (server: typeof mcpServers[number]) => {
    const displayName = server.pluginServerName || server.name;
    const rowKey = serverScopeKey(editorScope, server.name);
    const enabled = pendingEnabled[rowKey] ?? (server.enabled !== false);
    const authenticating = authenticationStarts[authenticationKey(workingDirectory || "", server.name)] === true;
    const canAuthenticate = server.authStatus === "not_logged_in";
    const statusBadge = serverStatusBadge(server);
    const settingsLabel = formatMessage({ id: "settings.mcp.server.settings", defaultMessage: isEn ? "Settings" : "设置" });
    const enableLabel = formatMessage({ id: "settings.mcp.server.enable", defaultMessage: isEn ? "Enable" : "启用" });
    const startingLabel = formatMessage({ id: "settings.mcp.server.authenticationStarting", defaultMessage: isEn ? "Starting…" : "正在开始…" });
    return <div key={server.name} className="settings-row settings-mcp-server-row">
      <div className="settings-mcp-row-title">
        <span className="settings-mcp-list-name">{displayName}</span>
        {statusBadge && (
          <span className="settings-mcp-status" data-tone={statusBadge.tone} title={server.lastError || statusBadge.label}>
            {statusBadge.label}
          </span>
        )}
      </div>
      {(!server.pluginId || canAuthenticate) && <div className="settings-row-control settings-mcp-server-actions">
        {canAuthenticate && <button type="button" className="settings-action-button settings-mcp-authenticate"
          disabled={authenticating} aria-busy={authenticating} aria-label={tr("登录 {v0}", { v0: displayName })}
          onClick={() => void authenticateServer(server.name)}>
          {authenticating ? startingLabel : tr("认证")}
        </button>}
        {!server.pluginId && <>
          <button type="button" className="settings-icon-button" onClick={() => editServer(server)} disabled={server.editable !== true}
            title={settingsLabel} aria-label={tr("编辑 {v0}", { v0: displayName })}><SettingsSourceIcon icon="general" size={16} /></button>
          <button type="button" className="settings-toggle settings-mcp-toggle" role="switch"
            aria-checked={enabled} aria-label={`${enabled ? tr("停用") : enableLabel} ${server.name}`}
            data-active={enabled ? "true" : "false"}
            disabled={server.editable !== true || Boolean(server.disabledReason) || pendingEnabled[rowKey] !== undefined}
            onClick={() => void toggleServer(server.name, !enabled)}
            title={server.disabledReason || (enabled ? tr("停用") : enableLabel)}><span /></button>
        </>}
      </div>}
    </div>;
  };

  if (hostMismatch && selectedHost) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={isEn ? "MCP & connectors" : "MCP 与连接器"}
        onSelectHost={selectHost}
      />
    );
  }

  if (editorOpen) return (
    <section className="mcp-detail" id="mcp-server-editor" aria-label={tr("MCP 服务编辑器")}>
      <button type="button" className="mcp-detail-back" onClick={() => {
        setEditorOpen(false);
        onEditorBack?.();
      }}><ArrowLeft size={15} />{tr("返回")}</button>
      <header className="mcp-detail-heading">
        <h3>{editingServerName ? tr("更新 {v0} MCP", { v0: editingServerName }) : tr("连接到自定义 MCP")}</h3>
        {!editingServerName && <a href="https://developers.openai.com/codex/mcp" target="_blank" rel="noreferrer" aria-label={tr("打开 MCP 文档")}
          onClick={event => { event.preventDefault(); void openExternal("https://developers.openai.com/codex/mcp"); }}>{tr("文档")}<ExternalLink size={12} /></a>
        }
        {editingServer?.editable && <button type="button" className="settings-action-button mcp-detail-uninstall" data-danger="true" disabled={addingServer || Boolean(pendingRemovals[serverScopeKey(editorScope, editingServer.name)])}
          onClick={() => void removeServer(editingServer.name)}><Trash2 size={14} />{tr("卸载")}</button>}
      </header>
      {editingServerName ? <p className="mcp-detail-notice">{tr("如需切换 MCP 服务器类型，请先卸载。")}</p> : <div className="mcp-detail-card">
        <label className="mcp-detail-field"><span className="mcp-detail-label">{tr("名称")}</span>
          <input aria-label={tr("服务名称")} value={newServerName} placeholder={tr("MCP 服务器名称")} onChange={event => setNewServerName(event.target.value)} />
        </label>
        <div className="mcp-detail-type">
          <span>{tr("类型")}</span>
          <div className="mcp-detail-transport" role="group" aria-label={tr("传输方式")}>
            <button type="button" aria-pressed={newServerTransport === "stdio"} onClick={() => setNewServerTransport("stdio")}>STDIO</button>
            <button type="button" aria-pressed={newServerTransport !== "stdio"} onClick={() => setNewServerTransport("http")}>Streamable HTTP</button>
          </div>
        </div>
      </div>}
      <fieldset className="mcp-detail-card">
        {newServerTransport === "stdio" ? <>
          <label className="mcp-detail-field"><span className="mcp-detail-label">{tr("启动命令")}</span>
            <input aria-label={tr("启动命令")} value={newServerCommand} placeholder="openai-dev-mcp serve-sqlite" onChange={event => setNewServerCommand(event.target.value)} />
          </label>
          <McpArrayFields title={formatMessage({ id: "settings.mcp.detail.args", defaultMessage: "Arguments" })} inputLabel={index => tr("命令参数 {v0}", { v0: index })} rows={newServerArgs}
            onChange={setNewServerArgs} emptyRow={emptyValueRow} addLabel={formatMessage({ id: "settings.mcp.detail.addArgument", defaultMessage: "Add argument" })} removeLabel={index => tr("删除参数 {v0}", { v0: index })} />
          <McpPairFields title={tr("环境变量")} nameLabel={tr("环境变量名称")} valueLabel={tr("环境变量的值")} rows={newServerEnv} onChange={setNewServerEnv}
            addLabel={formatMessage({ id: "settings.mcp.detail.addEnvVar", defaultMessage: "Add environment variable" })} removeLabel={tr("删除环境变量")} keyError={envKeyError} tr={tr} />
          <McpArrayFields title={tr("透传的环境变量")} inputLabel={index => tr("透传变量 {v0}", { v0: index })} rows={newServerEnvVars}
            onChange={setNewServerEnvVars} emptyRow={emptyPassThroughRow} addLabel={tr("添加变量")} removeLabel={index => tr("删除透传变量 {v0}", { v0: index })} />
          <label className="mcp-detail-field"><span className="mcp-detail-label">{formatMessage({ id: "settings.mcp.detail.cwd", defaultMessage: "Working directory" })}</span>
            <input aria-label={formatMessage({ id: "settings.mcp.detail.cwd", defaultMessage: "Working directory" })} value={newServerCwd} placeholder="~/code" onChange={event => setNewServerCwd(event.target.value)} />
          </label>
        </> : <>
          <label className="mcp-detail-field"><span className="mcp-detail-label">URL</span>
            <input aria-label={tr("服务地址")} value={newServerUrl} placeholder="https://mcp.example.com/mcp" onChange={event => setNewServerUrl(event.target.value)} />
          </label>
          {newServerTransport !== "ws" && <label className="mcp-detail-field"><span className="mcp-detail-label">{tr("Bearer 令牌环境变量")}</span>
            <input aria-label={tr("Bearer 令牌环境变量")} value={newServerBearerToken} placeholder="MCP_BEARER_TOKEN" onChange={event => setNewServerBearerToken(event.target.value)} />
          </label>}
          <McpPairFields title={tr("请求头")} nameLabel={tr("请求头名称")} valueLabel={tr("请求头的值")} rows={newServerHeaders} onChange={setNewServerHeaders}
            addLabel={tr("添加请求头")} removeLabel={tr("删除请求头")} keyError={headerKeyError} tr={tr} />
          {newServerTransport !== "ws" && <McpPairFields title={tr("来自环境变量的请求头")} nameLabel={tr("环境变量请求头名称")} valueLabel={tr("请求头环境变量名称")} rows={newServerEnvHeaders} onChange={setNewServerEnvHeaders}
            addLabel={tr("添加变量")} removeLabel={tr("删除请求头变量")} keyError={envHeaderKeyError} tr={tr} />}
        </>}
        <label className="mcp-detail-field"><span className="mcp-detail-label">{formatMessage({ id: "settings.mcp.detail.enabledTools", defaultMessage: isEn ? "Enabled tools" : "启用的工具（白名单）" })}</span>
          <input aria-label={formatMessage({ id: "settings.mcp.detail.enabledTools", defaultMessage: isEn ? "Enabled tools" : "启用的工具（白名单）" })} value={newServerEnabledTools} placeholder={isEn ? "tool_a, tool_b (leave blank for all)" : "tool_a, tool_b（留空表示全部允许）"} onChange={event => setNewServerEnabledTools(event.target.value)} />
        </label>
        <label className="mcp-detail-field"><span className="mcp-detail-label">{formatMessage({ id: "settings.mcp.detail.disabledTools", defaultMessage: isEn ? "Disabled tools" : "禁用的工具（黑名单）" })}</span>
          <input aria-label={formatMessage({ id: "settings.mcp.detail.disabledTools", defaultMessage: isEn ? "Disabled tools" : "禁用的工具（黑名单）" })} value={newServerDisabledTools} placeholder={isEn ? "tool_c, tool_d" : "tool_c, tool_d"} onChange={event => setNewServerDisabledTools(event.target.value)} />
        </label>
        <label className="mcp-detail-field"><span className="mcp-detail-label">{formatMessage({ id: "settings.mcp.detail.toolTimeoutSec", defaultMessage: isEn ? "Tool timeout (seconds)" : "工具超时（秒）" })}</span>
          <input
            type="number"
            min="0.1"
            step="any"
            inputMode="decimal"
            aria-label={formatMessage({ id: "settings.mcp.detail.toolTimeoutSec", defaultMessage: isEn ? "Tool timeout (seconds)" : "工具超时（秒）" })}
            aria-invalid={toolTimeoutError || undefined}
            aria-describedby={toolTimeoutError ? toolTimeoutErrorId : undefined}
            value={newServerToolTimeoutSec}
            placeholder={isEn ? "300 (default)" : "300（默认）"}
            onChange={event => setNewServerToolTimeoutSec(event.target.value)}
          />
          {toolTimeoutError && (
            <p className="mcp-detail-key-error" id={toolTimeoutErrorId} role="alert">
              {isEn ? "Tool timeout must be a positive number of seconds." : "工具超时必须为大于 0 的秒数。"}
            </p>
          )}
        </label>
      </fieldset>
      {editorError && <p className="mcp-detail-error" role="alert">{editorError}</p>}
      <div className="mcp-detail-footer"><button type="button" className="mcp-detail-save" disabled={!canAddServer || !editorChanged || Boolean(duplicateKey) || toolTimeoutError || addingServer || Boolean(editingServerName && pendingRemovals[serverScopeKey(editorScope, editingServerName)])} onClick={() => void saveServer()}>
        {addingServer ? tr("正在保存…") : tr("保存")}
      </button></div>
    </section>
  );

  return (
    <>
      {mcpAppDeepLink && (
        <section
          className="settings-group"
          data-mcp-app-deeplink-banner="true"
          aria-label={isEn ? "MCP App deep link" : "MCP App 深链上下文"}
        >
          <div className="settings-card" style={{ padding: "10px 12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", fontSize: "12px" }}>
            <div style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0 }}>
              <strong>
                {isEn
                  ? `MCP App link: ${mcpAppDeepLink.server}${mcpAppDeepLink.toolName ? ` / ${mcpAppDeepLink.toolName}` : ""}`
                  : `MCP App 深链：${mcpAppDeepLink.server}${mcpAppDeepLink.toolName ? ` / ${mcpAppDeepLink.toolName}` : ""}`}
              </strong>
              <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: "11px" }}>
                {[
                  mcpAppDeepLink.pluginId ? `plugin=${mcpAppDeepLink.pluginId}` : "",
                  mcpAppDeepLink.hostId ? `host=${mcpAppDeepLink.hostId}` : "",
                  mcpAppDeepLink.view ? `view=${mcpAppDeepLink.view}` : "",
                  mcpAppDeepLink.tab ? `tab=${mcpAppDeepLink.tab}` : "",
                  mcpAppDeepLink.params ? `params=${mcpAppDeepLink.params}` : "",
                ].filter(Boolean).join(" · ") || (isEn ? "Configure or connect this MCP server below." : "请在下方配置或连接此 MCP 服务器。")}
              </span>
            </div>
            <button type="button" className="settings-action-button" onClick={() => setMcpAppDeepLink(null)}>
              {isEn ? "Dismiss" : "关闭"}
            </button>
          </div>
        </section>
      )}
      {(standaloneServers.length > 0 || pluginServers.length === 0) && <section className="settings-group settings-mcp-services" aria-label={tr("MCP 服务")}>
        <div className="settings-mcp-services-heading">
          <h3>{formatMessage({ id: "settings.mcp.myServers", defaultMessage: "Servers" })}</h3>
          <div className="settings-mcp-services-actions">
            {restartTargets.length > 0 && (
              <button type="button" className="settings-action-button settings-mcp-restart" disabled={restartingServers} aria-busy={restartingServers}
                aria-label={tr("重启")} onClick={() => void restartServers()}>
                <RotateCw size={14} className={restartingServers ? "settings-spin" : undefined} aria-hidden="true" />{tr("重启")}
              </button>
            )}
            {externalSearch === undefined && <>
              <label className="settings-mcp-search"><Search size={15} /><input aria-label={tr("搜索 MCP 服务器")} placeholder={tr("搜索 MCP 服务器")} value={search} onChange={event => setSearch(event.target.value)} /></label>
              {!editorOpen && <button type="button" className="settings-action-button settings-mcp-add" aria-expanded={false} aria-controls="mcp-server-editor"
                disabled={addingServer} onClick={openNewEditor}><Plus size={14} aria-hidden="true" />{tr("添加服务")}</button>}
            </>}
          </div>
        </div>
            <div className="settings-card settings-mcp-list">
            {standaloneServers.length === 0 && <div className="settings-row settings-mcp-empty">{query ? tr("未找到 MCP 服务器") : formatMessage({ id: "settings.mcp.empty", defaultMessage: "No MCP servers connected" })}</div>}
            {standaloneServers.map(renderServerRow)}
            </div>
          </section>}
          {pluginServers.length > 0 && <section className="settings-group" aria-label={formatMessage({ id: "settings.mcp.fromPlugins", defaultMessage: isEn ? "From plugins" : "来自插件" })}>
            <h3 className="settings-group-title">{formatMessage({ id: "settings.mcp.fromPlugins", defaultMessage: isEn ? "From plugins" : "来自插件" })}</h3>
            <div className="settings-card settings-mcp-list">
              {pluginServers.map(renderServerRow)}
            </div>
          </section>}
          <McpAppDataSettings />
    </>
  );
};
