import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCw } from "../lib/icons";
import { pushToast } from "./ToastContainer";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { sendClientCommand } from "../protocol/ws-outbox";
import {
  emptyInlineStyle,
} from "./settings-shared";
import { fetchJsonWithStartupRetry, formatSettingsLoadError } from "./settings-load";
import { SelectMenu } from "../components/SelectMenu";

type FeatureFlagEntry = {
  name: string;
  default: boolean;
  enabled: boolean;
  source: "default" | "settings" | "env" | string;
  override?: boolean | null;
  env_var?: string;
  env_override?: boolean | null;
};

type FeatureFlagPayload = {
  flags?: FeatureFlagEntry[];
};

type DraftOverride = "default" | "on" | "off";

const flagLabels: Record<string, { title: TranslationKey; description: TranslationKey; group: "Runtime" | "Plugins" | "MCP" | "UI" | "SDK" }> = {
  reactive_compact: { title: "响应式上下文压缩", description: "在提示词预算耗尽前允许运行时压缩上下文。", group: "Runtime" },
  plugin_lifecycle_api: { title: "插件生命周期 API", description: "启用本地插件列表和启停管理接口。", group: "Plugins" },
  plugin_skills: { title: "插件技能", description: "发现本地插件中包含的 SKILL.md。", group: "Plugins" },
  sdk_query: { title: "SDK 查询", description: "启用 Python SDK 查询入口。", group: "SDK" },
  mcp_roots: { title: "MCP 根目录", description: "响应 MCP 服务的 roots/list 请求。", group: "MCP" },
  mcp_elicitation: { title: "MCP 结构化提问", description: "允许 MCP 服务向用户请求结构化输入。", group: "MCP" },
  mcp_websocket_transport: { title: "MCP WebSocket 传输", description: "启用 MCP WebSocket 连接。", group: "MCP" },
  mcp_streamable_http_transport: { title: "MCP 流式 HTTP 传输", description: "启用 MCP Streamable HTTP 连接。", group: "MCP" },
  global_search: { title: "全局搜索", description: "启用快速打开和会话搜索入口。", group: "UI" },
  agent_editor: { title: "智能体编辑器", description: "启用自定义子智能体编辑界面。", group: "UI" },
  agent_trace_export_v1: { title: "智能体轨迹导出", description: "允许导出智能体轨迹用于诊断。", group: "Runtime" },
};
export const FEATURE_FLAG_LABELS = flagLabels;

const GROUPS = ["Runtime", "Plugins", "MCP", "UI", "SDK"] as const;
const GROUP_LABELS: Record<typeof GROUPS[number], TranslationKey | "MCP" | "SDK"> = {
  Runtime: "运行时",
  Plugins: "插件",
  MCP: "MCP",
  UI: "界面",
  SDK: "SDK",
};

const overrideToDraft = (value: boolean | null | undefined): DraftOverride => {
  if (value === true) return "on";
  if (value === false) return "off";
  return "default";
};

const draftToOverride = (value: DraftOverride): boolean | null => {
  if (value === "on") return true;
  if (value === "off") return false;
  return null;
};

const flagTitle = (flag: FeatureFlagEntry, tr: Translate): string => flagLabels[flag.name] ? tr(flagLabels[flag.name].title) : flag.name.replace(/_/g, " ");
const flagGroup = (flag: FeatureFlagEntry): typeof GROUPS[number] => flagLabels[flag.name]?.group ?? "Runtime";

export const FeatureFlagsTab = ({ active = true, searchTarget }: { active?: boolean; searchTarget?: string }) => {
  const { t: tr } = useI18n();
  const [flags, setFlags] = useState<FeatureFlagEntry[]>([]);
  const [drafts, setDrafts] = useState<Record<string, DraftOverride>>({});
  const [loading, setLoading] = useState(false);
  const [savingName, setSavingName] = useState("");
  const [loadError, setLoadError] = useState("");
  const [group, setGroup] = useState<typeof GROUPS[number]>("Runtime");
  const loadSeqRef = useRef(0);
  const readOperation = useRef<AbortController | null>(null);
  const operationRef = useRef<"" | "refresh" | "save">("");
  useEffect(() => {
    const flag = Object.values(flagLabels).find((flag) => flag.title === searchTarget);
    if (flag) setGroup(flag.group);
  }, [searchTarget]);

  const refresh = useCallback(async (options: { showToast?: boolean } = {}) => {
    if (operationRef.current) return;
    operationRef.current = "refresh";
    const controller = readOperation.current = new AbortController();
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    setLoading(true);
    setLoadError("");
    try {
      const payload = await fetchJsonWithStartupRetry<FeatureFlagPayload>(`${apiBase()}/api/settings/feature-flags`, {
        cache: "no-store",
        headers: authHeaders(),
        signal: controller.signal,
      });
      if (loadSeqRef.current !== seq) return;
      const nextFlags = Array.isArray(payload.flags) ? payload.flags : [];
      setFlags(nextFlags);
      setDrafts(Object.fromEntries(nextFlags.map((flag) => [flag.name, overrideToDraft(flag.override)])));
    } catch (error) {
      if (loadSeqRef.current !== seq) return;
      const message = formatSettingsLoadError(error);
      setLoadError(message);
      if (options.showToast) pushToast(tr("功能开关加载失败：{v0}", { v0: message }), "error");
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
      if (readOperation.current === controller) {
        readOperation.current = null;
        if (operationRef.current === "refresh") operationRef.current = "";
      }
    }
  }, [tr]);

  useEffect(() => {
    if (active) void refresh();
    return () => {
      readOperation.current?.abort();
      readOperation.current = null;
      loadSeqRef.current += 1;
      if (operationRef.current === "refresh") operationRef.current = "";
      setLoading(false);
    };
  }, [active, refresh]);

  const counts = useMemo(() => {
    const result = Object.fromEntries(GROUPS.map((name) => [name, 0])) as Record<typeof GROUPS[number], number>;
    for (const flag of flags) result[flagGroup(flag)] += 1;
    return result;
  }, [flags]);

  const visibleFlags = flags.filter((flag) => flagGroup(flag) === group);

  const saveFlag = async (flag: FeatureFlagEntry, nextDraft: DraftOverride) => {
    if (flag.source === "env" || flag.source === "managed") return;
    if (operationRef.current) return;
    operationRef.current = "save";
    setDrafts((current) => ({ ...current, [flag.name]: nextDraft }));
    setSavingName(flag.name);
    try {
      const res = await fetchWithTimeout(`${apiBase()}/api/settings/feature-flags`, {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ flags: { [flag.name]: draftToOverride(nextDraft) } }),
      }, { timeoutMessage: tr("保存功能开关超时，请重试。") });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(errorMessageFromResponseText(text, res.statusText));
      }
      const payload = await res.json() as FeatureFlagPayload;
      const nextFlags = Array.isArray(payload.flags) ? payload.flags : [];
      setFlags(nextFlags);
      setDrafts(Object.fromEntries(nextFlags.map((item) => [item.name, overrideToDraft(item.override)])));
      sendClientCommand({ type: "runtime.capabilities.inspect", source: "settings.feature_flags" }, { silent: true });
      pushToast(tr("功能开关已保存：{v0}", { v0: flagTitle(flag, tr) }), "success");
    } catch (error) {
      setDrafts((current) => ({ ...current, [flag.name]: overrideToDraft(flag.override) }));
      const message = error instanceof Error ? error.message : String(error || tr("未知错误"));
      pushToast(tr("功能开关保存失败：{v0}", { v0: message }), "error");
    } finally {
      setSavingName("");
      if (operationRef.current === "save") operationRef.current = "";
    }
  };

  const busy = loading || Boolean(savingName);

  return (
    <div className="settings-group" style={{ gap: 16 }}>
      <div className="feature-flag-groups settings-integration-tabs" role="group" aria-label={tr("实验功能")}>
        {GROUPS.map((item) => (
          <button key={item} type="button" aria-pressed={group === item} onClick={() => setGroup(item)}>
            {GROUP_LABELS[item] === "MCP" || GROUP_LABELS[item] === "SDK" ? GROUP_LABELS[item] : tr(GROUP_LABELS[item] as TranslationKey)}
            <span>{counts[item]}</span>
          </button>
        ))}
      </div>

      {loadError && (
        <div style={loadErrorStyle}>
          <span>{tr("功能开关加载失败。")}</span>
          <code style={loadErrorCodeStyle}>{loadError}</code>
          <button type="button" className="settings-action-button" onClick={() => void refresh({ showToast: true })} disabled={busy} style={retryButtonStyle}>{tr("重试")}</button>
        </div>
      )}

      <div className="settings-card feature-flag-list" style={flagCardStyle}>
        {visibleFlags.map((flag) => {
          const draft = drafts[flag.name] ?? overrideToDraft(flag.override);
          const lockedByEnv = flag.source === "env";
          const lockedByPolicy = flag.source === "managed";
          const locked = lockedByEnv || lockedByPolicy;
          const description = flagLabels[flag.name] ? tr(flagLabels[flag.name].description) : undefined;
          return (
            <div key={flag.name} className="settings-row settings-row-compact feature-flag-row" title={description}>
              <div className="settings-row-copy">
                <div className="settings-row-title">{flagTitle(flag, tr)}</div>
                {description && <div className="settings-row-description">{description}</div>}
              </div>

              <div className="settings-row-control feature-flag-control">
                <SelectMenu
                  className="settings-select settings-select-regular"
                  align="end"
                  ariaLabel={tr("覆盖 {v0}", { v0: flagTitle(flag, tr) })}
                  title={lockedByPolicy ? tr("此值由管理员策略管理。") : lockedByEnv && flag.env_var ? tr("由 {v0} 管理", { v0: flag.env_var }) : tr("{v0} · 默认{v1}", { v0: flag.name, v1: flag.default ? tr("开启") : tr("关闭") })}
                  value={locked ? "default" : draft}
                  disabled={locked || busy}
                  onValueChange={(value) => void saveFlag(flag, value as DraftOverride)}
                >
                  <option value="default">{lockedByPolicy ? `${tr("受管理")} · ${flag.enabled ? tr("开启") : tr("关闭")}` : lockedByEnv ? tr("环境变量 · {v0}", { v0: flag.enabled ? tr("开启") : tr("关闭") }) : tr("默认 · {v0}", { v0: flag.default ? tr("开启") : tr("关闭") })}</option>
                  <option value="on">{tr("开启")}</option>
                  <option value="off">{tr("关闭")}</option>
                </SelectMenu>
                {savingName === flag.name && <RotateCw size={14} className="animate-spin" aria-label={tr("正在保存")} style={savingStyle} />}
              </div>
            </div>
          );
        })}
        {loading && visibleFlags.length === 0 && (
          <div style={{ ...emptyInlineStyle, padding: "12px 0" }}>{tr("正在加载功能开关…")}</div>
        )}
        {!loading && visibleFlags.length === 0 && !loadError && (
          <div style={{ ...emptyInlineStyle, padding: "12px 0" }}>{tr("这个分组中没有功能开关。")}</div>
        )}
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button type="button" className="settings-action-button feature-flag-refresh" aria-label={tr("刷新功能开关")} onClick={() => void refresh({ showToast: true })} disabled={busy}>
          <RotateCw size={14} className={loading ? "animate-spin" : undefined} aria-hidden="true" />
          {tr("刷新")}
        </button>
      </div>
    </div>
  );
};

const flagCardStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
};

const loadErrorStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) auto",
  alignItems: "center",
  gap: "6px 10px",
  padding: "10px 14px",
  border: "1px solid color-mix(in oklch, var(--state-danger) 35%, var(--border-subtle))",
  borderRadius: 16,
  background: "var(--state-danger-soft)",
  color: "var(--state-danger)",
  fontSize: "var(--text-xs)",
  lineHeight: "16px",
};

const loadErrorCodeStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "var(--text-secondary)",
  fontFamily: "var(--font-ui)",
};

const retryButtonStyle: React.CSSProperties = {
  gridColumn: "2",
  gridRow: "1 / span 2",
};

const savingStyle: React.CSSProperties = {
  color: "var(--text-muted)",
};
