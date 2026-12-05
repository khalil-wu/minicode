import { useMemo, useRef, useState } from "react";
import { Layers, MoreHorizontal, Pin, RefreshCw, Settings, Trash2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { McpAppInlineSlot, reloadMcpAppSurface, useMcpAppSurfaces } from "../chat/mcp-apps/app-surfaces";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { sendClientCommand } from "../protocol/ws-outbox";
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
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const pinnedMcpApps = useAppStore((s) => s.workbenchPreferences.pinnedMcpApps);
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const conversationId = useAppStore((s) => s.conversationId) || "global-mcp-app";
  const surfaces = useMcpAppSurfaces((s) => s.entries);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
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

  const handleReconnect = () => {
    if (matchedSurface) {
      reloadMcpAppSurface(matchedSurface.app.id);
    }
    sendClientCommand({ type: "mcp.list" }, { silent: true });
    pushToast(isEn ? `Reconnecting ${server}…` : `正在重新连接 ${server}…`, "info", 2000);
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
    const confirmed = await showConfirm({
      title: isEn ? `Uninstall ${server}?` : `卸载 ${server}？`,
      message: isEn
        ? "This removes the pinned shortcut and disconnects this MCP app extension."
        : "这将移除侧栏置顶快捷入口并断开该 MCP 应用扩展。",
      confirmLabel: isEn ? "Uninstall" : "卸载",
      danger: true,
    });
    if (!confirmed) return;
    if (isPinned) {
      setWorkbenchPreferences({
        pinnedMcpApps: pinnedMcpApps.filter((item) => !(item.server === server && item.toolName === toolName)),
      });
    }
    sendClientCommand({ type: "mcp.remove", name: server } as never, { silent: true });
    pushToast(isEn ? `Removed ${server}` : `已移除 ${server}`, "success", 2200);
    handleClose();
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
              <button type="button" className="settings-action-button" onClick={handleReconnect}>
                <RefreshCw size={14} /> {isEn ? "Reconnect" : "重新连接"}
              </button>
              <button type="button" className="settings-action-button" onClick={handleOpenExtensionSettings}>
                <Settings size={14} /> {isEn ? "Extension settings" : "扩展设置"}
              </button>
            </div>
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
              label: isEn ? "Reconnect" : "重新连接",
              icon: <RefreshCw size={14} />,
              onClick: handleReconnect,
            },
            {
              label: isEn ? "Extension settings" : "扩展设置",
              icon: <Settings size={14} />,
              onClick: handleOpenExtensionSettings,
            },
            {
              label: isEn ? "Uninstall" : "卸载",
              icon: <Trash2 size={14} />,
              danger: true,
              onClick: () => void handleUninstall(),
            },
          ]}
        />
      )}
    </div>
  );
}
