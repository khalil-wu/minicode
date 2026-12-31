import { useMemo, useRef, useState } from "react";
import { Layers, MoreHorizontal, Pin, RefreshCw, Settings, Trash2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { McpAppInlineSlot, reloadMcpAppSurface, useMcpAppSurfaces } from "../chat/mcp-apps/app-surfaces";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { apiBase, authHeaders, fetchWithTimeout, LONG_HTTP_TIMEOUT_MS } from "../protocol/api";
import {
  commandResultSucceeded,
  LONG_COMMAND_RESULT_TIMEOUT_MS,
  sendClientCommand,
  sendClientCommandAwaitResult,
} from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";

export interface McpAppGlobalViewPageProps {
  server: string;
  toolName: string;
  pluginId?: string;
  onClose?: () => void;
}

export function McpAppGlobalViewPage({ server, toolName, pluginId, onClose }: McpAppGlobalViewPageProps) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const pinnedMcpApps = useAppStore((s) => s.workbenchPreferences.pinnedMcpApps);
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const conversationId = useAppStore((s) => s.conversationId) || "global-mcp-app";
  const activeConversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const surfaces = useMcpAppSurfaces((s) => s.entries);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [reconnectError, setReconnectError] = useState("");
  const [uninstallError, setUninstallError] = useState("");
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  const isPinned = useMemo(
    () => pinnedMcpApps.some((item) => item.server === server && item.toolName === toolName),
    [pinnedMcpApps, server, toolName],
  );

  const matchedServer = useMemo(
    () => mcpServers.find((entry) => entry.name === server || entry.pluginId === pluginId),
    [mcpServers, server, pluginId],
  );

  const matchedSurface = useMemo(
    () => surfaces.find((entry) => entry.app.server === server && entry.app.tool === toolName)
      ?? surfaces.find((entry) => entry.app.server === server),
    [surfaces, server, toolName],
  );

  // Plugin-owned MCP servers are named plugin:<pluginId>:<serverName> (or route plugin:<id>).
  const resolvedPluginId = useMemo(() => {
    if (pluginId) return pluginId;
    if (matchedServer?.pluginId) return matchedServer.pluginId;
    if (matchedServer?.source?.startsWith("plugin:")) return matchedServer.source.slice("plugin:".length) || undefined;
    if (server.startsWith("plugin:")) return server.split(":")[1] || undefined;
    return undefined;
  }, [pluginId, matchedServer, server]);

  const ownerTarget = {
    ...(activeConversationId ? { conversation_id: activeConversationId } : {}),
    ...(workingDirectory ? { workspace_root: workingDirectory } : {}),
  };
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

  const handleClose = () => {
    if (onClose) onClose();
    else closeStandaloneRoute();
  };

  const handleTogglePin = () => {
    const next = isPinned
      ? pinnedMcpApps.filter((item) => !(item.server === server && item.toolName === toolName))
      : [...pinnedMcpApps, { server, toolName, label: toolName, ...(pluginId ? { pluginId } : {}) }];
    setWorkbenchPreferences({ pinnedMcpApps: next });
    pushToast(
      isPinned
        ? (isEn ? `Unpinned ${toolName} from sidebar` : `已从侧栏取消置顶 ${toolName}`)
        : (isEn ? `Pinned ${toolName} to sidebar` : `已将 ${toolName} 置顶到侧栏`),
      "success",
      2200,
    );
  };

  const handleReconnect = async () => {
    if (reconnecting) return;
    setReconnecting(true);
    setReconnectError("");
    try {
      const result = await sendClientCommandAwaitResult(
        { type: "mcp.restart", name: server, ...ownerTarget },
        "mcp.restart",
        { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS },
      );
      if (!commandResultSucceeded(result)) {
        throw new Error(String(result.message || (isEn ? "The MCP server did not restart." : "MCP 服务未能重启。")));
      }
      if (matchedSurface) reloadMcpAppSurface(matchedSurface.app.id);
      sendClientCommand({ type: "mcp.list" }, { silent: true });
      pushToast(isEn ? `Reconnected ${server}` : `已重新连接 ${server}`, "success", 2200);
    } catch (error) {
      const message = errorMessage(error);
      setReconnectError(message);
      pushToast(isEn ? `Failed to reconnect ${server}: ${message}` : `重新连接 ${server} 失败：${message}`, "error", 5000);
    } finally {
      setReconnecting(false);
    }
  };

  const handleOpenExtensionSettings = () => {
    handleClose();
    publishSettingsDeepLink({
      section: "plugins",
      subpath: `plugins/${encodeURIComponent(server)}/${encodeURIComponent(toolName)}`,
    });
    openSettings("plugins");
  };

  const handleUninstall = async () => {
    if (uninstalling) return;
    const pluginTarget = resolvedPluginId;
    const confirmed = await showConfirm({
      title: pluginTarget
        ? (isEn ? `Uninstall plugin "${pluginTarget}"?` : `卸载插件“${pluginTarget}”？`)
        : (isEn ? `Uninstall ${server}?` : `卸载 ${server}？`),
      message: pluginTarget
        ? (isEn
          ? "This removes the plugin files and disables its bundled skills, MCP servers, and hooks."
          : "卸载后将移除该插件文件，并停用其包含的技能、MCP 服务器与钩子。")
        : (isEn
          ? "This removes the pinned shortcut and disconnects this MCP app extension."
          : "这将移除侧栏置顶快捷入口并断开该 MCP 应用扩展。"),
      confirmLabel: pluginTarget ? t("卸载插件") : (isEn ? "Uninstall" : "卸载"),
      danger: true,
    });
    if (!confirmed) return;
    setUninstalling(true);
    setUninstallError("");
    try {
      if (pluginTarget) {
        const query = workingDirectory ? `?${new URLSearchParams({ workspace_root: workingDirectory })}` : "";
        const response = await fetchWithTimeout(
          `${apiBase()}/api/plugins/${encodeURIComponent(pluginTarget)}${query}`,
          { method: "DELETE", headers: authHeaders() },
          { timeoutMs: LONG_HTTP_TIMEOUT_MS },
        );
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new Error(text.trim() || `HTTP ${response.status}`);
        }
        sendClientCommand({ type: "skills.list" }, { silent: true });
        sendClientCommand({ type: "mcp.list" }, { silent: true });
      } else {
        const result = await sendClientCommandAwaitResult(
          { type: "mcp.remove", name: server, ...ownerTarget },
          "mcp.remove",
          { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS },
        );
        if (!commandResultSucceeded(result)) {
          throw new Error(String(result.message || (isEn ? "The MCP server was not removed." : "MCP 服务未能移除。")));
        }
      }
      if (isPinned) {
        setWorkbenchPreferences({
          pinnedMcpApps: pinnedMcpApps.filter((item) => !(item.server === server && item.toolName === toolName)),
        });
      }
      pushToast(
        pluginTarget
          ? (isEn ? `Uninstalled plugin ${pluginTarget}` : `已卸载插件 ${pluginTarget}`)
          : (isEn ? `Removed ${server}` : `已移除 ${server}`),
        "success",
        2200,
      );
      handleClose();
    } catch (error) {
      const message = errorMessage(error);
      setUninstallError(message);
      pushToast(isEn ? `Failed to uninstall ${server}: ${message}` : `卸载 ${server} 失败：${message}`, "error", 5000);
    } finally {
      setUninstalling(false);
    }
  };

  return (
    <div
      data-testid="mcp-app-global-view"
      data-mcp-server={server}
      data-mcp-tool={toolName}
      style={{
        position: "fixed",
        inset: 0,
        display: "grid",
        gridTemplateRows: "auto 1fr",
        background: "var(--bg-primary)",
        zIndex: 9050,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "12px 18px",
          borderBottom: "1px solid var(--border-subtle)",
          background: "var(--surface-elevated, var(--bg-secondary))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Layers size={18} />
          <div>
            <div style={{ fontWeight: 600, fontSize: 14 }}>{toolName}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {server}{matchedServer?.status ? ` · ${matchedServer.status}` : ""}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="settings-action-button"
            data-testid="mcp-app-pin-button"
            aria-pressed={isPinned}
            onClick={handleTogglePin}
          >
            <Pin size={14} /> {isPinned ? (isEn ? "Unpin" : "取消置顶") : (isEn ? "Pin to sidebar" : "置顶到侧栏")}
          </button>
          <button
            ref={moreBtnRef}
            type="button"
            className="settings-icon-button"
            data-testid="mcp-app-more-actions"
            aria-label={isEn ? "More plugin actions" : "更多插件操作"}
            aria-haspopup="menu"
            aria-expanded={Boolean(menuPos)}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMenuPos((current) => (current ? null : { x: rect.right, y: rect.bottom + 4 }));
            }}
          >
            <MoreHorizontal size={16} />
          </button>
          <button
            type="button"
            className="settings-icon-button"
            aria-label={isEn ? "Close MCP app view" : "关闭 MCP 应用视图"}
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      <main style={{ padding: 20, overflow: "auto" }}>
        {matchedSurface ? (
          <McpAppInlineSlot
            app={matchedSurface.app}
            conversationId={matchedSurface.conversationId || conversationId}
            readOnly={matchedSurface.readOnly}
          />
        ) : (
          <div
            className="settings-card"
            data-testid="mcp-app-standalone-card"
            style={{ maxWidth: 720, margin: "24px auto", padding: 20, display: "grid", gap: 12 }}
          >
            <h2 style={{ margin: 0, fontSize: 16 }}>
              {isEn ? `${toolName} (${server})` : `${toolName}（${server}）`}
            </h2>
            <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>
              {matchedServer
                ? (isEn
                  ? `Connected MCP server "${matchedServer.name}". Invoke this tool from chat or configure its extension parameters below.`
                  : `已关联 MCP 服务“${matchedServer.name}”。可在对话中调用该工具，或在下方打开扩展设置。`)
                : (isEn
                  ? "This MCP app surface is not currently mounted in an active turn. Reconnect the server or configure its settings."
                  : "当前会话尚无该 MCP 应用的活动实例，可重新连接服务或打开扩展参数配置。")}
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="settings-action-button"
                data-testid="mcp-app-reconnect-button"
                disabled={reconnecting}
                aria-busy={reconnecting}
                onClick={() => { void handleReconnect(); }}
              >
                <RefreshCw size={14} /> {reconnecting ? (isEn ? "Reconnecting…" : "正在重新连接…") : (isEn ? "Reconnect" : "重新连接")}
              </button>
              <button type="button" className="settings-action-button" onClick={handleOpenExtensionSettings}>
                <Settings size={14} /> {isEn ? "Extension settings" : "扩展设置"}
              </button>
            </div>
            {reconnectError && (
              <p role="alert" data-testid="mcp-app-reconnect-error" style={{ margin: 0, fontSize: 12, color: "var(--text-danger, var(--text-secondary))" }}>
                {reconnectError}
              </p>
            )}
            {uninstallError && (
              <p role="alert" data-testid="mcp-app-uninstall-error" style={{ margin: 0, fontSize: 12, color: "var(--text-danger, var(--text-secondary))" }}>
                {uninstallError}
              </p>
            )}
          </div>
        )}
      </main>

      {menuPos && (
        <ContextMenu
          position={menuPos}
          anchor={moreBtnRef.current ?? undefined}
          onClose={() => setMenuPos(null)}
          items={[
            {
              label: isPinned ? (isEn ? "Unpin from sidebar" : "从侧栏取消置顶") : (isEn ? "Pin to sidebar" : "置顶到侧栏"),
              icon: <Pin size={14} />,
              onClick: handleTogglePin,
            },
            {
              label: reconnecting
                ? (isEn ? "Reconnecting…" : "正在重新连接…")
                : (isEn ? "Reconnect" : "重新连接"),
              icon: <RefreshCw size={14} />,
              disabled: reconnecting,
              onClick: () => { void handleReconnect(); },
            },
            {
              label: isEn ? "Extension settings" : "扩展设置",
              icon: <Settings size={14} />,
              onClick: handleOpenExtensionSettings,
            },
            {
              label: uninstalling
                ? (isEn ? "Uninstalling…" : "正在卸载…")
                : resolvedPluginId
                  ? (isEn ? "Uninstall plugin" : "卸载插件")
                  : (isEn ? "Uninstall" : "卸载"),
              icon: <Trash2 size={14} />,
              danger: true,
              disabled: uninstalling,
              onClick: () => void handleUninstall(),
            },
          ]}
        />
      )}
    </div>
  );
}
