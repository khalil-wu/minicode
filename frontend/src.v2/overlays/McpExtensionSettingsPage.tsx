import { useEffect, useMemo, useState } from "react";
import { Check, ChevronLeft, ExternalLink, Settings } from "../lib/icons";
import { useI18n } from "../i18n";
import { openManagedSettingsTarget } from "../desktop/runtime";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";

export interface McpExtensionSchemaField {
  key: string;
  label: string;
  labelZh?: string;
  type: "string" | "integer" | "boolean" | "enum";
  description?: string;
  descriptionZh?: string;
  required?: boolean;
  min?: number;
  max?: number;
  options?: string[];
  defaultValue?: string | number | boolean;
}

const STORAGE_PREFIX = "minicode.mcp.extension.settings.v1:";

const DEFAULT_EXTENSION_SCHEMA: readonly McpExtensionSchemaField[] = [
  {
    key: "endpoint_url",
    label: "Endpoint URL",
    labelZh: "服务端点 URL",
    type: "string",
    description: "Optional override URL for this MCP app extension.",
    descriptionZh: "该 MCP 应用扩展的可选端点覆写地址。",
    defaultValue: "",
  },
  {
    key: "timeout_seconds",
    label: "Request timeout (seconds)",
    labelZh: "请求超时（秒）",
    type: "integer",
    description: "Integer between 5 and 600 seconds.",
    descriptionZh: "5 到 600 之间的整数秒数。",
    required: true,
    min: 5,
    max: 600,
    defaultValue: 30,
  },
  {
    key: "max_concurrency",
    label: "Max concurrent calls",
    labelZh: "最大并发调用数",
    type: "integer",
    description: "Integer between 1 and 16.",
    descriptionZh: "1 到 16 之间的整数。",
    required: true,
    min: 1,
    max: 16,
    defaultValue: 4,
  },
  {
    key: "sandbox_mode",
    label: "Execution isolation",
    labelZh: "执行隔离策略",
    type: "enum",
    options: ["workspace-write", "read-only", "prompt"],
    defaultValue: "workspace-write",
  },
  {
    key: "auto_reconnect",
    label: "Auto-reconnect on disconnect",
    labelZh: "断线自动重连",
    type: "boolean",
    defaultValue: true,
  },
];

function storageKey(server: string, toolName: string): string {
  return `${STORAGE_PREFIX}${server}:${toolName}`;
}

function readStoredValues(server: string, toolName: string, schema: readonly McpExtensionSchemaField[]): Record<string, string | number | boolean> {
  const defaults: Record<string, string | number | boolean> = {};
  for (const field of schema) {
    defaults[field.key] = field.defaultValue ?? (field.type === "boolean" ? false : field.type === "integer" ? 1 : "");
  }
  try {
    const raw = localStorage.getItem(storageKey(server, toolName));
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return defaults;
    for (const field of schema) {
      if (field.key in parsed) {
        defaults[field.key] = parsed[field.key] as string | number | boolean;
      }
    }
  } catch {
    // Ignore storage failures
  }
  return defaults;
}

export function McpExtensionSettingsPage({
  server,
  toolName,
  onBack,
}: {
  server: string;
  toolName: string;
  onBack?: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const mcpServers = useAppStore((s) => s.mcpServers);
  const matchedServer = useMemo(
    () => mcpServers.find((entry) => entry.name === server),
    [mcpServers, server],
  );

  const schema = DEFAULT_EXTENSION_SCHEMA;
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() =>
    readStoredValues(server, toolName, schema),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [savedAt, setSavedAt] = useState<number | null>(null);

  useEffect(() => {
    setValues(readStoredValues(server, toolName, schema));
    setErrors({});
    setSavedAt(null);
  }, [server, toolName, schema]);

  const validateAll = (candidate: Record<string, string | number | boolean>): Record<string, string> => {
    const nextErrors: Record<string, string> = {};
    for (const field of schema) {
      const val = candidate[field.key];
      if (field.type === "integer") {
        const raw = String(val ?? "").trim();
        if (!raw) {
          if (field.required) {
            nextErrors[field.key] = isEn ? "This field is required." : "此字段为必填项。";
          }
          continue;
        }
        const parsed = Number(raw);
        if (!Number.isInteger(parsed)) {
          nextErrors[field.key] = isEn ? "Enter a valid integer." : "请输入有效整数。";
          continue;
        }
        if (field.min !== undefined && parsed < field.min) {
          nextErrors[field.key] = isEn ? `Value must be at least ${field.min}.` : `数值不能小于 ${field.min}。`;
        } else if (field.max !== undefined && parsed > field.max) {
          nextErrors[field.key] = isEn ? `Value must be at most ${field.max}.` : `数值不能大于 ${field.max}。`;
        }
      } else if (field.type === "string" && field.required && !String(val ?? "").trim()) {
        nextErrors[field.key] = isEn ? "This field is required." : "此字段为必填项。";
      }
    }
    return nextErrors;
  };

  const handleSave = async () => {
    const nextErrors = validateAll(values);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const normalized: Record<string, string | number | boolean> = {};
    for (const field of schema) {
      normalized[field.key] = field.type === "integer" ? Number(values[field.key]) : values[field.key];
    }
    try {
      localStorage.setItem(storageKey(server, toolName), JSON.stringify(normalized));
    } catch {
      // Ignore storage quota errors
    }
    try {
      const res = await fetchWithTimeout(
        new URL("/api/mcp/config", apiBase()),
        { method: "GET", headers: authHeaders() },
      );
      if (res.ok) {
        const current = await res.json() as { content?: string };
        if (typeof current.content === "string" && current.content.trim()) {
          const parsed = JSON.parse(current.content) as Record<string, unknown>;
          const mcpServers = (parsed.mcpServers && typeof parsed.mcpServers === "object"
            ? { ...(parsed.mcpServers as Record<string, Record<string, unknown>>) }
            : {});
          if (mcpServers[server] && typeof mcpServers[server] === "object") {
            const existingExt = (mcpServers[server].extension_settings && typeof mcpServers[server].extension_settings === "object"
              ? { ...(mcpServers[server].extension_settings as Record<string, unknown>) }
              : {});
            mcpServers[server] = {
              ...mcpServers[server],
              extension_settings: { ...existingExt, [toolName]: normalized },
            };
            const updatedDoc = { ...parsed, mcpServers };
            await fetchWithTimeout(
              new URL("/api/mcp/config", apiBase()),
              {
                method: "PUT",
                headers: authHeaders({ "Content-Type": "application/json" }),
                body: JSON.stringify({ content: JSON.stringify(updatedDoc, null, 2), reload: true }),
              },
            );
          }
        }
      }
    } catch {
      // Offline/test environments retain local extension override
    }
    setSavedAt(Date.now());
    pushToast(
      isEn ? `Saved settings for ${server}/${toolName}` : `已保存 ${server}/${toolName} 扩展设置`,
      "success",
      2200,
    );
  };

  const handleOpenConfigToml = () => {
    const task = openManagedSettingsTarget({ kind: "config" });
    if (task) {
      void task.catch((reason) => {
        pushToast(reason instanceof Error ? reason.message : String(reason), "error");
      });
    }
  };

  return (
    <div data-testid="mcp-extension-settings-page" data-mcp-server={server} data-mcp-tool={toolName}>
      <section className="settings-group">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {onBack && (
              <button type="button" className="settings-action-button" onClick={onBack}>
                <ChevronLeft size={14} /> {isEn ? "Back" : "返回"}
              </button>
            )}
            <Settings size={16} />
            <div>
              <h3 className="settings-group-title" style={{ margin: 0 }}>
                {toolName} · {server}
              </h3>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {matchedServer?.status
                  ? (isEn ? `Server status: ${matchedServer.status}` : `服务状态：${matchedServer.status}`)
                  : (isEn ? "Schema-driven MCP extension configuration" : "Schema 驱动 MCP 扩展配置")}
              </div>
            </div>
          </div>
          <button type="button" className="settings-action-button" onClick={handleOpenConfigToml}>
            <ExternalLink size={13} /> {isEn ? "Open config.toml" : "打开 config.toml"}
          </button>
        </div>

        <div className="settings-card">
          {schema.map((field) => {
            const label = isEn ? field.label : (field.labelZh ?? field.label);
            const description = isEn ? field.description : (field.descriptionZh ?? field.description);
            const error = errors[field.key];
            return (
              <div className="settings-row" key={field.key} data-schema-field={field.key}>
                <div className="settings-row-copy">
                  <div className="settings-row-title">{label}</div>
                  {description && <div className="settings-row-description">{description}</div>}
                  {error && (
                    <div role="alert" style={{ fontSize: 12, color: "var(--text-danger, #ef4444)", marginTop: 4 }}>
                      {error}
                    </div>
                  )}
                </div>
                <div className="settings-row-control">
                  {field.type === "boolean" ? (
                    <button
                      type="button"
                      role="switch"
                      className="settings-toggle"
                      aria-label={label}
                      aria-checked={Boolean(values[field.key])}
                      data-active={Boolean(values[field.key])}
                      onClick={() => setValues((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}
                    >
                      <span />
                    </button>
                  ) : field.type === "enum" ? (
                    <select
                      aria-label={label}
                      className="settings-select"
                      value={String(values[field.key] ?? "")}
                      onChange={(event) => setValues((prev) => ({ ...prev, [field.key]: event.target.value }))}
                    >
                      {(field.options ?? []).map((opt) => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={field.type === "integer" ? "number" : "text"}
                      aria-label={label}
                      aria-invalid={Boolean(error)}
                      value={String(values[field.key] ?? "")}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setValues((prev) => ({ ...prev, [field.key]: raw }));
                        if (errors[field.key]) {
                          setErrors((prev) => {
                            const next = { ...prev };
                            delete next[field.key];
                            return next;
                          });
                        }
                      }}
                    />
                  )}
                </div>
              </div>
            );
          })}
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-description">
                {savedAt
                  ? (isEn ? "Configuration saved." : "配置已保存。")
                  : (isEn ? "Changes apply to the next MCP app tool session." : "保存后将在下一次 MCP 应用会话中生效。")}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-action-button"
                data-testid="mcp-extension-save"
                onClick={handleSave}
              >
                <Check size={14} /> {isEn ? "Save" : "保存"}
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
