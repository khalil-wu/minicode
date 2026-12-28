import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Bot, LoaderCircle, Plus, Save, Trash2, X } from "../lib/icons";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useAppStore } from "../stores";
import {
  apiBase,
  authHeaders,
  errorMessageFromResponseText,
  fetchWithTimeout,
} from "../protocol/api";
import { pushToast } from "./ToastContainer";
import { showConfirm } from "./DialogService";
import { SelectMenu } from "../components/SelectMenu";
import { translateApp, useI18n, withLocaleHeader, type Translate } from "../i18n";
import "../styles/shared-controls.css";

// Agent editor — CRUD over user-defined subagent roles (backed by
// /api/agents). Each agent is a markdown file (frontmatter + system-prompt
// body) that becomes a selectable subagent_type in the Task tool.

interface AgentRecord {
  name: string;
  description: string;
  prompt: string;
  model: string;
  effort: string;
  tools: string[];
  disallowed_tools: string[];
  source_path: string | null;
  filename: string;
  source: "project" | "user" | "policy" | "unknown";
  location: "project" | "user" | "policy" | "unknown";
  editable: boolean;
  deletable: boolean;
  active: boolean;
}

interface AgentDraft extends Omit<AgentRecord, "tools" | "disallowed_tools"> {
  tools: string;
  disallowed_tools: string;
}

interface LlmSettingsSection {
  display_name?: string;
  model?: string;
  available_models?: string[];
  model_metadata?: Record<string, {
    reasoning_effort_levels?: string[];
    default_reasoning_effort?: string;
  }>;
  reasoning_effort_levels?: string[];
  default_reasoning_effort?: string;
  thinking_budget?: number;
}

interface LlmSettingsPayload {
  openai?: LlmSettingsSection;
  anthropic?: LlmSettingsSection;
  custom?: LlmSettingsSection;
}

interface AgentModelOption {
  value: string;
  label: string;
  provider: string;
  model: string;
  effortLevels: string[];
  defaultEffort: string;
}

interface AgentModelCatalogEntry {
  provider?: string;
  provider_name?: string;
  model?: string;
  model_name?: string;
  reasoning_effort_levels?: string[];
  default_reasoning_effort?: string;
}

// MiniCode's Agent ModelSelector exposes these canonical aliases. Exact
// provider/model entries from MiniCode's live ModelRuntime are listed after them.
const MINICODE_AGENT_MODEL_OPTIONS = [
  { value: "sonnet", labelKey: "Sonnet（均衡）" },
  { value: "opus", labelKey: "Opus（复杂推理）" },
  { value: "haiku", labelKey: "Haiku（快速）" },
  { value: "inherit", labelKey: "继承父会话" },
] as const;

const EMPTY_DRAFT: AgentDraft = {
  name: "",
  description: "",
  prompt: "",
  model: "",
  effort: "",
  tools: "",
  disallowed_tools: "",
  source_path: null,
  filename: "",
  source: "project",
  location: "project",
  editable: true,
  deletable: true,
  active: true,
};

const parseList = (value: string): string[] =>
  value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const agentDraft = (agent: AgentRecord): AgentDraft => ({
  ...agent,
  location: agent.source,
  tools: agent.tools.join(", "),
  disallowed_tools: agent.disallowed_tools.join(", "),
});

const agentSourceLabel = (source: AgentRecord["source"], tr: Translate): string => {
  if (source === "user") return tr("用户");
  if (source === "policy") return tr("托管");
  if (source === "project") return tr("agentEditor.source.project");
  return tr("未知");
};

const agentSelectionKey = (agent: Pick<AgentRecord, "source" | "source_path" | "filename" | "name">): string =>
  `${agent.source}:${agent.source_path || agent.filename || agent.name}`;

export const AgentEditor = () => {
  const { t: tr } = useI18n();
  const open = useAppStore((s) => s.agentEditorOpen);
  const toggle = useAppStore((s) => s.toggleAgentEditor);
  const currentModel = useAppStore((s) => s.currentModel);
  const currentProvider = useAppStore((s) => s.currentProvider);
  const currentProviderId = useAppStore((s) => s.currentProviderId);
  const availableModels = useAppStore((s) => s.availableModels);
  const conversationId = useAppStore((s) => s.conversationId);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  // Agent settings only depend on the active conversation's execution root.
  // Subscribing to the full conversation catalog made every streamed summary
  // update rerender this hidden overlay.
  const ownerWorkspaceRoot = useAppStore((s) => {
    const active = s.conversations.find((conversation) => conversation.id === s.conversationId);
    return String(active ? active.executionCwd || active.worktreePath || active.workspaceRoot || "" : s.workingDirectory).trim();
  });
  const newAgentDraft = useMemo<AgentDraft>(() => ({ ...EMPTY_DRAFT,
    source: ownerWorkspaceRoot ? "project" : "user", location: ownerWorkspaceRoot ? "project" : "user",
  }), [ownerWorkspaceRoot]);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [runtimeModelCatalog, setRuntimeModelCatalog] = useState<AgentModelCatalogEntry[]>([]);
  const [llmSettings, setLlmSettings] = useState<LlmSettingsPayload>({});
  const [draft, setDraft] = useState<AgentDraft>(newAgentDraft);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingName, setDeletingName] = useState("");
  const dialogRef = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  const ownerQuery = useMemo(() => {
    const query = new URLSearchParams();
    if (ownerWorkspaceRoot) query.set("workspace_root", ownerWorkspaceRoot);
    return query.toString();
  }, [ownerWorkspaceRoot]);
  const [draftKey, setDraftKey] = useState("new");
  const currentDraftKey = useRef(draftKey);
  currentDraftKey.current = draftKey;
  const currentQuery = useRef(ownerQuery);
  currentQuery.current = ownerQuery;
  const currentOpen = useRef(open);
  currentOpen.current = open;
  const loadRequest = useRef(0);
  const currentOwner = useRef(ownerWorkspaceRoot);
  currentOwner.current = ownerWorkspaceRoot;
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const draftOwner = useRef(ownerWorkspaceRoot);
  const draftsByWorkspace = useRef(new Map<string, { selected: string; drafts: Map<string, AgentDraft> }>());
  if (draftOwner.current === ownerWorkspaceRoot) {
    const scope = draftsByWorkspace.current.get(ownerWorkspaceRoot) || { selected: "new", drafts: new Map<string, AgentDraft>() };
    scope.selected = draftKey;
    scope.drafts.set(draftKey, draft);
    draftsByWorkspace.current.set(ownerWorkspaceRoot, scope);
  }
  useLayoutEffect(() => {
    draftOwner.current = ownerWorkspaceRoot;
    const scope = draftsByWorkspace.current.get(ownerWorkspaceRoot);
    setDraftKey(scope?.selected || "new");
    setDraft(scope?.drafts.get(scope.selected) || newAgentDraft);
  }, [ownerWorkspaceRoot, newAgentDraft]);

  const load = useCallback(async () => {
    if (!currentOpen.current || currentQuery.current !== ownerQuery) return;
    const request = ++loadRequest.current;
    const isCurrent = () => currentOpen.current && currentQuery.current === ownerQuery && loadRequest.current === request;
    setLoading(true);
    setLoadError("");
    setAgents([]);
    setRuntimeModelCatalog([]);
    try {
      const [res, settingsRes] = await Promise.all([
        fetchWithTimeout(`${apiBase()}/api/agents${ownerQuery ? `?${ownerQuery}` : ""}`, {
          cache: "no-store",
          headers: withLocaleHeader(authHeaders()),
        }, { timeoutMessage: translateApp("加载 Agent 列表超时，请重试。") }),
        fetchWithTimeout(`${apiBase()}/api/llm/settings`, {
          cache: "no-store",
          headers: withLocaleHeader(authHeaders()),
        }, { timeoutMessage: translateApp("加载模型列表超时，请重试。") }).catch(() => null),
      ]);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(errorMessageFromResponseText(text, res.statusText || `HTTP ${res.status}`));
      }
      const data = await res.json() as { agents: AgentRecord[]; model_catalog: AgentModelCatalogEntry[] };
      const settings = settingsRes?.ok ? await settingsRes.json() as LlmSettingsPayload : null;
      if (!isCurrent()) return;
      setAgents(data.agents);
      setRuntimeModelCatalog(data.model_catalog);
      if (settings !== null) {
        setLlmSettings(settings);
      }
    } catch (err) {
      if (!isCurrent()) return;
      const detail = err instanceof Error ? err.message : String(err || translateApp("未知错误"));
      setLoadError(detail);
      pushToast(translateApp("加载 Agent 失败：{detail}", { detail }), "error");
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [ownerQuery]);

  const modelOptions = useMemo<AgentModelOption[]>(() => {
    const options: AgentModelOption[] = [];
    const seen = new Set<string>();
    const add = (option: AgentModelOption) => {
      if (!option.provider || !option.model || seen.has(option.value)) return;
      seen.add(option.value);
      options.push(option);
    };
    for (const entry of runtimeModelCatalog) {
      const provider = String(entry.provider || "").trim();
      const model = String(entry.model || "").trim();
      const effortLevels = Array.from(new Set(
        (Array.isArray(entry.reasoning_effort_levels) ? entry.reasoning_effort_levels : [])
          .map((value) => String(value || "").trim().toLowerCase())
          .filter(Boolean),
      ));
      add({
        value: `${provider}/${model}`,
        label: `${entry.provider_name || provider} · ${entry.model_name || model}`,
        provider,
        model,
        effortLevels,
        defaultEffort: String(entry.default_reasoning_effort || "").trim().toLowerCase(),
      });
    }
    for (const provider of ["openai", "anthropic", "custom"] as const) {
      const section = llmSettings[provider];
      if (!section) continue;
      const models = Array.from(new Set([
        section.model,
        ...(Array.isArray(section.available_models) ? section.available_models : []),
      ].map((value) => String(value || "").trim()).filter(Boolean)));
      for (const model of models) {
        const metadata = section.model_metadata?.[model] || {};
        const effortLevels = Array.from(new Set(
          (metadata.reasoning_effort_levels
            ?? (model === section.model ? section.reasoning_effort_levels : [])
            ?? [])
            .map((value) => String(value || "").trim().toLowerCase())
            .filter(Boolean),
        ));
        add({
          value: `${provider}/${model}`,
          label: `${section.display_name || provider} · ${model}`,
          provider,
          model,
          effortLevels,
          defaultEffort: String(metadata.default_reasoning_effort || section.default_reasoning_effort || "").trim().toLowerCase(),
        });
      }
    }

    const liveProvider = String(currentProviderId || currentProvider || "").trim();
    const capabilities = runtimeCapabilities?.provider_capabilities;
    const liveEfforts = Array.isArray(capabilities?.reasoning_effort_levels)
      ? Array.from(new Set(capabilities.reasoning_effort_levels
        .map((value) => String(value || "").trim().toLowerCase())
        .filter(Boolean)))
      : [];
    for (const model of Array.from(new Set([currentModel, ...availableModels].map((value) => String(value || "").trim()).filter(Boolean)))) {
      add({
        value: `${liveProvider}/${model}`,
        label: `${currentProvider || liveProvider} · ${model}`,
        provider: liveProvider,
        model,
        effortLevels: model === currentModel ? liveEfforts : [],
        defaultEffort: model === currentModel
          ? String(capabilities?.default_reasoning_effort || "").trim().toLowerCase()
          : "",
      });
    }
    return options;
  }, [availableModels, currentModel, currentProvider, currentProviderId, llmSettings, runtimeCapabilities, runtimeModelCatalog]);

  const selectedModelOption = modelOptions.find((option) => option.value === draft.model)
    ?? modelOptions.find((option) => !draft.model.includes("/") && option.model === draft.model);
  const effortOptions = selectedModelOption?.effortLevels ?? [];
  const effectiveEffort = effortOptions.includes(draft.effort) ? draft.effort : "";

  useEffect(() => {
    if (open) {
      void load();
    }
    return () => { loadRequest.current += 1; };
  }, [open, load]);

  if (!open) return null;

  const editExisting = (a: AgentRecord) => {
    const key = agentSelectionKey(a);
    setDraftKey(key);
    setDraft(draftsByWorkspace.current.get(ownerWorkspaceRoot)?.drafts.get(key) || agentDraft(a));
  };
  const newDraft = () => {
    setDraftKey("new");
    setDraft(draftsByWorkspace.current.get(ownerWorkspaceRoot)?.drafts.get("new") || newAgentDraft);
  };
  const readOnlyDraft = Boolean(draft.source_path && !draft.editable);
  const selectedDraftKey = draftKey;
  const originalAgent = agents.find((agent) => agentSelectionKey(agent) === draftKey);
  const originalDraft = originalAgent ? agentDraft(originalAgent) : newAgentDraft;
  const dirty = JSON.stringify(draft) !== JSON.stringify(originalDraft);

  const save = async () => {
    const submittedDraft = draft;
    const submittedKey = draftKey;
    const name = draft.name.trim();
    if (!name) {
      pushToast(tr("请输入 Agent 名称"), "warning");
      return;
    }
    if (readOnlyDraft) {
      pushToast(tr("该 Agent 来自只读托管作用域，不能修改源文件。"), "info");
      return;
    }
    setSaving(true);
    try {
      const res = await fetchWithTimeout(`${apiBase()}/api/agents`, {
        method: "POST",
        headers: withLocaleHeader(authHeaders({ "content-type": "application/json" })),
        body: JSON.stringify({
          name,
          description: draft.description,
          prompt: draft.prompt,
          model: draft.model,
          effort: effectiveEffort,
          tools: parseList(draft.tools),
          disallowed_tools: parseList(draft.disallowed_tools),
          source: draft.source_path ? draft.source : "",
          location: draft.source_path ? "" : draft.location,
          source_path: draft.source_path || "",
          workspace_root: ownerWorkspaceRoot,
        }),
      }, { timeoutMessage: tr("保存 Agent 超时，请重试。") });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(errorMessageFromResponseText(text, res.statusText || `HTTP ${res.status}`));
      }
      const data = await res.json() as { agent: AgentRecord };
      pushToast(tr("已保存 Agent“{name}”", { name }), "success");
      await load();
      {
        const saved = data.agent;
        const savedDraft = agentDraft(saved);
        const scope = draftsByWorkspace.current.get(ownerWorkspaceRoot)!;
        if (scope.drafts.get(submittedKey) === submittedDraft) {
          scope.drafts.delete(submittedKey);
          scope.drafts.set(agentSelectionKey(saved), savedDraft);
          if (scope.selected === submittedKey) scope.selected = agentSelectionKey(saved);
        }
        if (currentOwner.current === ownerWorkspaceRoot && currentDraft.current === submittedDraft) {
          setDraftKey(agentSelectionKey(saved)); setDraft(savedDraft);
        }
      }
    } catch (err) {
      pushToast(tr("保存 Agent 失败：{detail}", { detail: err instanceof Error ? err.message : String(err) }), "error");
    } finally {
      setSaving(false);
    }
  };

  const remove = async (agent: AgentRecord) => {
    if (deletingName) return;
    if (!agent.deletable) {
      pushToast(tr("该 Agent 来自只读作用域，不能删除源文件。"), "info");
      return;
    }
    const name = agent.name;
    const confirmed = await showConfirm({
      title: tr("删除 Agent"),
      message: tr("确定删除“{name}”吗？此操作无法撤销。", { name }),
      confirmLabel: tr("删除"),
      cancelLabel: tr("取消"),
      danger: true,
    });
    if (!confirmed) return;
    setDeletingName(name);
    try {
      const query = new URLSearchParams({
        source: agent.source,
        source_path: agent.source_path || "",
      });
      if (ownerWorkspaceRoot) query.set("workspace_root", ownerWorkspaceRoot);
      const res = await fetchWithTimeout(`${apiBase()}/api/agents/${encodeURIComponent(name)}?${query.toString()}`, {
        method: "DELETE",
        headers: withLocaleHeader(authHeaders()),
      }, { timeoutMessage: tr("删除 Agent 超时，请重试。") });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(errorMessageFromResponseText(text, res.statusText || `HTTP ${res.status}`));
      }
      pushToast(tr("已删除 Agent“{name}”", { name }), "success");
      const deletedKey = agentSelectionKey(agent);
      const scope = draftsByWorkspace.current.get(ownerWorkspaceRoot);
      scope?.drafts.delete(deletedKey);
      if (scope?.selected === deletedKey) scope.selected = "new";
      if (currentOwner.current === ownerWorkspaceRoot && currentDraftKey.current === deletedKey) {
        setDraftKey("new"); setDraft(scope?.drafts.get("new") || newAgentDraft);
      }
      await load();
    } catch (err) {
      pushToast(tr("删除 Agent 失败：{detail}", { detail: err instanceof Error ? err.message : String(err) }), "error");
    } finally {
      setDeletingName("");
    }
  };

  const inputStyle: React.CSSProperties = {
    width: "100%",
    padding: "8px 10px",
    borderRadius: "var(--radius-md)",
    border: "1px solid var(--border-subtle)",
    background: "var(--surface-base)",
    color: "var(--text-primary)",
    fontSize: "var(--mc-font-body)",
    boxSizing: "border-box",
  };
  const labelStyle: React.CSSProperties = {
    fontSize: "var(--mc-font-caption)",
    color: "var(--text-secondary)",
    marginBottom: 4,
    display: "block",
  };

  return (
    <div
      className="overlay-backdrop"
      onClick={() => toggle()}
      style={{
        position: "fixed",
        inset: 0,
        background: "var(--backdrop-overlay)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: "var(--z-modal)",
        pointerEvents: "auto",
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr("Agent 编辑器")}
        tabIndex={-1}
        className="modal-content agent-editor"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            toggle();
          }
        }}
        style={{
          width: "min(860px, 100%)",
          height: "min(680px, 90vh)",
          background: "var(--surface-raised)",
          border: "1px solid var(--border-subtle)",
          borderRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-strong-overlay)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          className="agent-editor-header"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "14px 16px",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Bot size={16} />
            <h2 style={{ margin: 0, fontSize: "var(--mc-font-heading)", color: "var(--text-primary)" }}>{tr("Agent 编辑器")}{dirty && <span className="settings-unsaved">{tr("未保存")}</span>}</h2>
          </div>
          <button
            type="button"
            onClick={() => toggle()}
            aria-label={tr("关闭 Agent 编辑器")}
            className="mc-icon-button agent-editor-close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="agent-editor-body" style={{ display: "flex", flex: 1, minHeight: 0 }}>
          {/* Left: agent list */}
          <div
            className="agent-editor-sidebar"
            style={{
              width: 240,
              borderRight: "1px solid var(--border-subtle)",
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            <button
              type="button"
              onClick={newDraft}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                margin: "10px",
                padding: "8px 10px",
                borderRadius: "var(--radius-md)",
                border: "1px dashed var(--border-subtle)",
                background: "transparent",
                color: "var(--text-primary)",
                cursor: "pointer",
                fontSize: "var(--mc-font-body)",
              }}
            >
              <Plus size={14} /> {tr("新建 Agent")}
            </button>
            <div style={{ overflowY: "auto", flex: 1, padding: "0 10px 10px" }}>
              {loading && <div style={{ color: "var(--text-muted)", fontSize: "var(--mc-font-secondary)", padding: 8 }}>{tr("正在加载…")}</div>}
              {!loading && loadError && (
                <div role="alert" style={{ color: "var(--state-danger)", fontSize: "var(--mc-font-secondary)", padding: 8 }}>
                  <div style={{ marginBottom: 8 }}>{tr("加载失败：{detail}", { detail: loadError })}</div>
                  <button
                    type="button"
                    className="settings-action-button"
                    onClick={() => void load()}
                    disabled={loading}
                  >
                    {tr("重试")}
                  </button>
                </div>
              )}
              {!loading && !loadError && agents.length === 0 && (
                <div style={{ color: "var(--text-muted)", fontSize: "var(--mc-font-secondary)", padding: 8 }}>{tr("暂无自定义 Agent")}</div>
              )}
              {agents.map((a) => (
                <div
                  key={agentSelectionKey(a)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 2,
                    borderRadius: "var(--radius-md)",
                    background: selectedDraftKey === agentSelectionKey(a) ? "var(--surface-active)" : "transparent",
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={selectedDraftKey === agentSelectionKey(a)}
                    onClick={() => editExisting(a)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      alignSelf: "stretch",
                      padding: "8px 6px 8px 10px",
                      border: 0,
                      background: "transparent",
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: "var(--mc-font-body)",
                          color: "var(--text-primary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {a.name}
                      </div>
                      {a.description && (
                        <div
                          style={{
                            fontSize: "var(--mc-font-secondary)",
                            color: "var(--text-muted)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {a.description}
                        </div>
                      )}
                      <div style={{ fontSize: "var(--mc-font-secondary)", color: "var(--text-muted)", marginTop: 2 }}>
                        {agentSourceLabel(a.source, tr)}
                        {a.active ? tr(" · 生效中") : tr(" · 已被覆盖")}
                        {!a.editable ? tr(" · 只读") : ""}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void remove(a);
                    }}
                    aria-label={tr("删除 Agent {name}", { name: a.name })}
                    title={a.deletable ? tr("删除 {name}", { name: a.name }) : tr("只读来源不能删除")}
                    className="mc-icon-button mc-icon-button-compact mc-icon-button-danger"
                    disabled={!a.deletable || Boolean(deletingName) || saving}
                    style={{ flexShrink: 0, marginRight: 6, opacity: deletingName === a.name ? 0.55 : 1 }}
                  >
                    {deletingName === a.name ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : <Trash2 size={14} />}
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Right: editor form */}
          <div className="agent-editor-form" style={{ flex: 1, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <label htmlFor="agent-editor-location" style={labelStyle}>{tr("位置")}</label>
              <SelectMenu
                id="agent-editor-location"
                ariaLabel={tr("位置")}
                value={draft.source_path ? draft.source : draft.location}
                disabled={Boolean(draft.source_path)}
                onValueChange={(value) => {
                  const location = value as "project" | "user";
                  setDraft((current) => ({ ...current, source: location, location }));
                }}
              >
                <option value="project" disabled={!ownerWorkspaceRoot}>{tr("项目（.minicode/agents）")}</option>
                <option value="user">{tr("用户（~/.minicode/agents）")}</option>
                {draft.source === "policy" && <option value="policy">{tr("托管（只读）")}</option>}
                {draft.source === "unknown" && <option value="unknown">{tr("未知来源（只读）")}</option>}
              </SelectMenu>
              <div style={{ color: "var(--text-muted)", fontSize: "var(--mc-font-secondary)", marginTop: 5 }}>
                {draft.source_path
                  ? draft.source_path
                  : draft.location === "user"
                    ? tr("新 Agent 将写入 ~/.minicode/agents 目录。")
                    : tr("新 Agent 将写入当前项目的 .minicode/agents 目录。")}
              </div>
            </div>
            <div>
              <label htmlFor="agent-editor-name" style={labelStyle}>{tr("名称")}</label>
              <input
                id="agent-editor-name"
                style={inputStyle}
                value={draft.name}
                disabled={Boolean(draft.source_path)}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="reviewer"
              />
            </div>
            <div>
              <label htmlFor="agent-editor-description" style={labelStyle}>{tr("说明")}</label>
              <input
                id="agent-editor-description"
                style={inputStyle}
                value={draft.description}
                disabled={readOnlyDraft}
                onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                placeholder={tr("说明这个 Agent 最适合处理的任务")}
              />
            </div>
            <div style={{ display: "flex", gap: 12 }}>
              <div style={{ flex: 1 }}>
                <label htmlFor="agent-editor-model" style={labelStyle}>{tr("agentEditor.field.model")}</label>
                <SelectMenu
                  id="agent-editor-model"
                  ariaLabel={tr("agentEditor.field.model")}
                  value={draft.model}
                  disabled={readOnlyDraft}
                  onValueChange={(model) => {
                    const next = modelOptions.find((option) => option.value === model);
                    setDraft((current) => ({
                      ...current,
                      model,
                      effort: current.effort && next?.effortLevels.includes(current.effort)
                        ? current.effort
                        : "",
                    }));
                  }}
                  ariaDescribedBy="agent-model-help"
                >
                  <option value="">{tr("省略模型（继承父会话）")}</option>
                  {draft.model
                    && !modelOptions.some((option) => option.value === draft.model)
                    && !MINICODE_AGENT_MODEL_OPTIONS.some((option) => option.value === draft.model)
                    && (
                      <option value={draft.model}>{tr("{model}（现有定义）", { model: draft.model })}</option>
                    )}
                  <optgroup label={tr("MiniCode 模型别名")}>
                    {MINICODE_AGENT_MODEL_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>{tr(option.labelKey)}</option>
                    ))}
                  </optgroup>
                  {modelOptions.length > 0 && (
                    <optgroup label={tr("当前运行时模型")}>
                      {modelOptions.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </optgroup>
                  )}
                </SelectMenu>
                <div id="agent-model-help" style={{ color: "var(--text-muted)", fontSize: "var(--mc-font-secondary)", marginTop: 5 }}>
                  {tr("省略时继承父会话模型与推理强度；选择具体模型时使用 Provider/Model 精确绑定。")}
                </div>
              </div>
              <div style={{ flex: 1 }}>
                <label htmlFor="agent-editor-effort" style={labelStyle}>{tr("推理强度")}</label>
                <SelectMenu
                  id="agent-editor-effort"
                  ariaLabel={tr("推理强度")}
                  value={effectiveEffort}
                  disabled={readOnlyDraft}
                  onValueChange={(value) => setDraft((current) => ({ ...current, effort: value }))}
                  ariaDescribedBy="agent-effort-help"
                >
                  <option value="">
                    {draft.model ? tr("使用目标模型默认值") : tr("继承父会话")}
                  </option>
                  {effortOptions.map((effort) => (
                    <option key={effort} value={effort}>{effort}</option>
                  ))}
                </SelectMenu>
                <div id="agent-effort-help" style={{ color: "var(--text-muted)", fontSize: "var(--mc-font-secondary)", marginTop: 5 }}>
                  {selectedModelOption?.defaultEffort
                    ? tr("目标模型默认：{effort}", { effort: selectedModelOption.defaultEffort })
                    : effortOptions.length
                      ? tr("仅显示该模型声明支持的值。")
                      : tr("该模型未声明可选强度；运行时会使用模型默认值。")}
                </div>
              </div>
            </div>
            <div>
              <label htmlFor="agent-editor-tools" style={labelStyle}>{tr("允许的工具")}</label>
              <input
                id="agent-editor-tools"
                style={inputStyle}
                value={draft.tools}
                disabled={readOnlyDraft}
                onChange={(e) => setDraft((d) => ({ ...d, tools: e.target.value }))}
                placeholder="read_file, grep_files, run_command"
              />
            </div>
            <div>
              <label htmlFor="agent-editor-disallowed-tools" style={labelStyle}>{tr("禁止的工具")}</label>
              <input
                id="agent-editor-disallowed-tools"
                style={inputStyle}
                value={draft.disallowed_tools}
                disabled={readOnlyDraft}
                onChange={(e) => setDraft((d) => ({ ...d, disallowed_tools: e.target.value }))}
                placeholder="write_file"
              />
            </div>
            <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 160 }}>
              <label htmlFor="agent-editor-prompt" style={labelStyle}>{tr("系统提示词")}</label>
              <textarea
                id="agent-editor-prompt"
                value={draft.prompt}
                disabled={readOnlyDraft}
                onChange={(e) => setDraft((d) => ({ ...d, prompt: e.target.value }))}
                placeholder={tr("你是一名专注、严谨的代码审查 Agent…")}
                style={{
                  ...inputStyle,
                  flex: 1,
                  minHeight: 140,
                  resize: "vertical",
                  fontFamily: "var(--font-mono, monospace)",
                  lineHeight: 1.5,
                }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                onClick={save}
                disabled={readOnlyDraft || saving || Boolean(deletingName)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "9px 16px",
                  borderRadius: "var(--radius-md)",
                  border: 0,
                  background: "var(--text-primary)",
                  color: "var(--surface-base)",
                  cursor: readOnlyDraft || saving || deletingName ? "default" : "pointer",
                  fontSize: "var(--mc-font-body)",
                  fontWeight: "var(--fw-semibold)",
                  opacity: readOnlyDraft || saving || deletingName ? 0.6 : 1,
                }}
              >
                <Save size={14} /> {readOnlyDraft
                  ? tr("只读来源")
                  : saving
                  ? tr("正在保存…")
                  : tr("保存")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
