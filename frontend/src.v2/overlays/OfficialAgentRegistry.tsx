import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { openPreferredWebLink } from "../lib/open-preferred-target";
import { OfficialAccountIcon } from "../components/OfficialAccountIcon";
import type { OfficialAgentConnection } from "./OfficialAgentsSettings";
import "./OfficialAgentRegistry.css";

type Agent = {
  id: string;
  name: string;
  description: string;
  version: string;
  installation_url: string;
  available: boolean;
  unavailable_reason?: string;
  distribution?: string;
  icon?: string;
  builtin_provider?: string;
  local_available?: boolean;
  local_binary?: string;
};

const EMPTY_AGENTS: Agent[] = [];

const FEATURED_AGENT_IDS = [
  "qoder",
  "codebuddy-code",
  "kimi-code",
  "qwen-code",
  "minimax-code",
  "glm-acp-agent",
  "gemini",
  "github-copilot-cli",
  "cline",
  "goose",
  "kilo",
  "mistral-vibe",
  "factory-droid",
  "auggie",
  "amp-acp",
  "junie",
  "devin",
  "bob",
  "cortex-code",
] as const;

const FEATURED_ORDER = new Map<string, number>(FEATURED_AGENT_IDS.map((id, index) => [id, index]));

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

async function registryError(response: Response) {
  const message = errorMessageFromResponseText(await response.text(), response.statusText);
  return new Error(message.trim() || `HTTP ${response.status}`);
}

export function OfficialAgentRegistry({
  active,
  installedConnections = [],
  onInstalled,
}: {
  active: boolean;
  installedConnections?: OfficialAgentConnection[];
  onInstalled: (connection: OfficialAgentConnection) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"recommended" | "all">("recommended");
  const [revision, setRevision] = useState(0);
  const [directory, setDirectory] = useState<{ agents: Agent[]; error?: string }>();
  const agents = directory?.agents ?? EMPTY_AGENTS;
  const [installing, setInstalling] = useState<string>();
  const [connectingLocal, setConnectingLocal] = useState<string>();
  const [feedback, setFeedback] = useState<{ agentId: string; error?: string; notice?: string }>();
  const owner = useRef(0), activeRef = useRef(active), mountedRef = useRef(true), installation = useRef<AbortController>();
  activeRef.current = active;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ++owner.current;
      installation.current?.abort();
      installation.current = undefined;
    };
  }, []);
  useEffect(() => {
    // Only invalidate directory reads on collapse; keep in-flight installs alive
    // so collapsing the ACP directory accordion does not silently abort a long install.
    ++owner.current;
    if (!active) setDirectory(undefined);
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController(), requestOwner = owner.current;
    const timer = setTimeout(() => {
      const url = new URL("/api/official-agents/registry", apiBase()); url.searchParams.set("query", query);
      void fetchWithTimeout(url, { headers: authHeaders(), signal: controller.signal, cache: "no-store" }).then(async response => {
        if (!response.ok) throw await registryError(response);
        return await response.json() as { agents: Agent[] };
      }).then(result => {
        if (!controller.signal.aborted && owner.current === requestOwner) setDirectory({ agents: result.agents });
      }).catch(reason => {
        if (!controller.signal.aborted && owner.current === requestOwner) setDirectory({ agents: [], error: errorText(reason) });
      });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, query, revision]);

  // Keep the install alive through searches. Its message belongs to the original
  // search and can be temporarily hidden by a filter or a collapsed directory.
  const beginFeedback = (agentId: string) => {
    const pending = { agentId };
    setFeedback(pending);
    return (message: { error: string } | { notice: string }) => {
      setFeedback(current => current === pending ? { agentId, ...message } : current);
    };
  };

  const openGuide = (agent: Agent) => {
    const requestOwner = owner.current;
    // Looking up instructions during an install must keep its eventual result visible.
    const report = installation.current ? undefined : beginFeedback(agent.id);
    void openPreferredWebLink(agent.installation_url).catch(reason => {
      if (activeRef.current && owner.current === requestOwner) report?.({ error: errorText(reason) });
    });
  };

  const runAction = async (
    agent: Agent,
    kind: "install" | "connect-local",
  ) => {
    if (!activeRef.current || installation.current) return;
    if (kind === "install" && !agent.available) return;
    if (kind === "connect-local" && !agent.local_available) return;
    const controller = installation.current = new AbortController();
    if (kind === "install") setInstalling(agent.id);
    else setConnectingLocal(agent.id);
    const report = beginFeedback(agent.id);
    const current = () => mountedRef.current && installation.current === controller && !controller.signal.aborted;
    try {
      const endpoint = `/api/official-agents/registry/${encodeURIComponent(agent.id)}/${kind}`;
      const response = await fetchWithTimeout(new URL(endpoint, apiBase()), {
        method: "POST",
        headers: authHeaders(),
        signal: controller.signal,
      }, kind === "install" ? { timeoutMs: 20 * 60 * 1000 } : undefined);
      if (!response.ok) throw await registryError(response);
      const result = await response.json() as { connection: OfficialAgentConnection };
      if (current()) {
        onInstalled(result.connection);
        report({ notice: t(kind === "install"
          ? "已安装。请验证连接并按智能体要求登录。"
          : "已连接本机 CLI。请验证连接并按智能体要求登录。") });
      }
    } catch (reason) {
      if (current()) report({ error: errorText(reason) });
    } finally {
      if (current()) {
        installation.current = undefined;
        setInstalling(undefined);
        setConnectingLocal(undefined);
      }
    }
  };

  // Adding a built-in account only records its provider. The directory
  // installs a separate ACP connection, identified by registry_agent_id.
  const addedProviders = useMemo(() => new Set(installedConnections.map(conn => conn.provider)), [installedConnections]);
  const addedRegistryIds = useMemo(() => new Set(
    installedConnections.map(conn => conn.registry_agent_id).filter((id): id is string => Boolean(id)),
  ), [installedConnections]);

  const hasBuiltinOverlap = useMemo(
    () => agents.some(agent => Boolean(agent.builtin_provider)),
    [agents],
  );

  const visibleAgents = useMemo(() => {
    const trimmed = query.trim();
    const filtered = !trimmed && hasBuiltinOverlap && scope === "recommended"
      ? agents.filter(agent => !agent.builtin_provider)
      : agents;
    if (trimmed) return filtered;
    return [...filtered].sort((a, b) => {
      const localDiff = Number(Boolean(b.local_available)) - Number(Boolean(a.local_available));
      if (localDiff !== 0) return localDiff;
      const orderA = FEATURED_ORDER.get(a.id) ?? 999;
      const orderB = FEATURED_ORDER.get(b.id) ?? 999;
      if (orderA !== orderB) return orderA - orderB;
      return a.name.localeCompare(b.name);
    });
  }, [agents, hasBuiltinOverlap, query, scope]);

  const actionLocked = Boolean(installing || connectingLocal);
  const visibleFeedback = feedback && visibleAgents.some(agent => agent.id === feedback.agentId) ? feedback : undefined;

  if (!active) return null;
  return <section className="settings-group official-agent-registry" aria-label={t("智能体目录")}>
    <div className="settings-card">
      <div className="settings-row">
        <div className="official-agent-registry-search">
          <div className="official-agent-registry-header">
            <span className="settings-row-title">{t("智能体目录")}</span>
            {hasBuiltinOverlap && !query.trim() && (
              <div className="official-agent-registry-filters" role="group" aria-label={t("智能体目录")}>
                <button
                  type="button"
                  className="official-agent-registry-filter"
                  aria-pressed={scope === "recommended"}
                  onClick={() => setScope("recommended")}
                >
                  {t("推荐新增")}
                </button>
                <button
                  type="button"
                  className="official-agent-registry-filter"
                  aria-pressed={scope === "all"}
                  onClick={() => setScope("all")}
                >
                  {t("全部")}
                </button>
              </div>
            )}
          </div>
          <input
            className="settings-input"
            type="search"
            aria-label={t("搜索智能体目录")}
            placeholder={t("搜索智能体目录")}
            value={query}
            onChange={event => {
              // Don't leave install actions for the previous search during the debounce.
              setDirectory(undefined);
              setFeedback(undefined);
              setQuery(event.target.value);
            }}
          />
        </div>
      </div>
      {directory?.error && <div className="official-agent-registry-message">
        <p className="official-agents-error" role="alert">{directory.error}</p>
        <button type="button" className="settings-action-button" onClick={() => {
          setDirectory(undefined);
          setRevision(value => value + 1);
        }}>{t("重试")}</button>
      </div>}
      {visibleFeedback?.error && <p className="official-agent-registry-message official-agents-error" role="alert">{visibleFeedback.error}</p>}
      {visibleFeedback?.notice && <p className="official-agent-registry-message settings-row-description" role="status">{visibleFeedback.notice}</p>}
      {!directory && <p className="official-agent-registry-message settings-row-description" role="status">{t("正在读取智能体目录…")}</p>}
      {directory && !directory.error && visibleAgents.length === 0 && <p className="official-agent-registry-message settings-row-description">{t("没有找到匹配的智能体。")}</p>}
      <div className="official-agent-registry-list">
        {visibleAgents.map(agent => {
          const registryAdded = addedRegistryIds.has(agent.id);
          const builtinAdded = agent.builtin_provider && addedProviders.has(agent.builtin_provider);
          return <div key={agent.id} className="settings-row official-agent-registry-entry">
            <div className="official-agent-registry-brand">
              <OfficialAccountIcon
                provider="acp"
                agentId={agent.id}
                name={agent.name}
                iconUrl={agent.icon}
                size={18}
              />
            </div>
            <div className="settings-row-copy">
              <div className="settings-row-title official-agent-registry-title">
                <span>{agent.name}</span>
                {agent.version && <span className="settings-row-description"> · {agent.version}</span>}
                {registryAdded && <span className="official-agent-registry-badge is-added">{t("已添加")}</span>}
                {agent.local_available && <span className="official-agent-registry-badge is-local">{t("本机已装")}</span>}
                {agent.builtin_provider && <span className="official-agent-registry-badge">
                  <span>{t("内置已支持")}</span>
                  {builtinAdded && !registryAdded && <> · <span>{t("已添加")}</span></>}
                </span>}
              </div>
              <div className="settings-row-description">{agent.description}</div>
              {!agent.available && <div className="settings-row-description">{agent.unavailable_reason || t("当前设备不支持此智能体。")}</div>}
            </div>
            <div className="official-agent-actions">
              {agent.installation_url && (
                <button type="button" className="settings-action-button" onClick={() => openGuide(agent)}>{t("安装指南")}</button>
              )}
              {registryAdded ? (
                <button type="button" className="settings-action-button" disabled>{t("已添加")}</button>
              ) : (
                <>
                  {agent.local_available && (
                    <button
                      type="button"
                      className="settings-action-button"
                      disabled={actionLocked}
                      onClick={() => void runAction(agent, "connect-local")}
                    >
                      {t(connectingLocal === agent.id ? "正在绑定本机 CLI…" : "使用本机")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="settings-action-button"
                    disabled={actionLocked || !agent.available}
                    onClick={() => void runAction(agent, "install")}
                  >
                    {t(installing === agent.id ? "正在安装…" : "安装")}
                  </button>
                </>
              )}
            </div>
          </div>;
        })}
      </div>
    </div>
  </section>;
}
