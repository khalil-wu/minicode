import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { ContextMenu } from "../components/ContextMenu";
import { pushToast } from "../overlays/ToastContainer";
import { chatFileIcon } from "../lib/chat-file-icons";
import {
  FileDiff,
  FileSearch,
  FileText,
  Globe2,
  HeartPulse,
  Layers,
  MessageCircle,
  MonitorPlay,
  MoreHorizontal,
  PanelRightOpen,
  Target,
  TerminalSquare,
} from "../lib/icons";
import { fileWorkspaceScope } from "../protocol/file-workspace";
import { SidebarMarqueeText } from "./SidebarMarqueeText";
import { UnpinTabIcon } from "./PanelTabMenuIcons";
import {
  getPinnedContentTabsStorageSnapshot,
  mergePinnedContentTabs,
  revealPinnedContentTab,
  subscribePinnedContentTabsStorage,
  unpinPinnedContentTab,
  type PinnedContentTabRecord,
} from "./pinned-content-tabs";
import "./PinnedContentTabs.css";

/** Sidebar pinned content tabs: persisted right-panel pin routes plus pinned file tabs. */
export function usePinnedContentTabs(): PinnedContentTabRecord[] {
  const stored = useSyncExternalStore(
    subscribePinnedContentTabsStorage,
    getPinnedContentTabsStorageSnapshot,
    getPinnedContentTabsStorageSnapshot,
  );
  const workspaceFileTabs = useAppStore(state => state.workspaceFileTabs);
  return useMemo(() => mergePinnedContentTabs(stored, workspaceFileTabs), [stored, workspaceFileTabs]);
}

function pinnedTabIcon(record: PinnedContentTabRecord): ReactNode {
  const key = record.key;
  if (key.startsWith("file:")) return chatFileIcon(record.path ?? record.routePath ?? record.title ?? "", { size: 16 });
  if (key.startsWith("browser:")) return <Globe2 size={16} aria-hidden="true" />;
  if (key.startsWith("terminal:")) return <TerminalSquare size={16} aria-hidden="true" />;
  if (key.startsWith("sidechat:")) return <MessageCircle size={16} aria-hidden="true" />;
  if (key.startsWith("mcp-app:")) return <Layers size={16} aria-hidden="true" />;
  if (key.startsWith("automation:") || key.startsWith("plan:")) return <FileText size={16} aria-hidden="true" />;
  switch (key) {
    case "diff": return <FileDiff size={16} aria-hidden="true" />;
    case "preview": return <MonitorPlay size={16} aria-hidden="true" />;
    case "files": return <FileText size={16} aria-hidden="true" />;
    case "artifacts": return <Layers size={16} aria-hidden="true" />;
    case "goal": return <Target size={16} aria-hidden="true" />;
    case "inspector": return <FileSearch size={16} aria-hidden="true" />;
    case "diagnostics": return <HeartPulse size={16} aria-hidden="true" />;
    case "tasks": return <PanelRightOpen size={16} aria-hidden="true" />;
    default: return <FileText size={16} aria-hidden="true" />;
  }
}

export function PinnedContentTabs() {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const records = usePinnedContentTabs();
  const activeScope = useAppStore(state => state.conversationId || fileWorkspaceScope(state) || "__home__");
  const rightStackTab = useAppStore(state => state.rightStackTab);
  const [menu, setMenu] = useState<{ record: PinnedContentTabRecord; x: number; y: number } | null>(null);

  const unpinLabel = formatMessage({ id: "sidebar.contentTab.unpinButton", defaultMessage: "Unpin tab" });
  const menuLabel = formatMessage({ id: "sidebar.contentTab.menuButton", defaultMessage: "Tab options" });
  const unpinMenuItemLabel = formatMessage({ id: "codex.tabs.contextMenu.unpinFromSidebar", defaultMessage: isEn ? "Unpin from sidebar" : "从侧边栏取消置顶" });

  const titleFor = useCallback((record: PinnedContentTabRecord): string => {
    if (record.key.startsWith("file:")) return record.title || record.path || tr("文件");
    if (record.title) return record.title;
    if (record.key.startsWith("browser:")) return tr("浏览器");
    if (record.key.startsWith("terminal:")) return tr("终端");
    if (record.key.startsWith("sidechat:")) return tr("侧边聊天");
    switch (record.key) {
      case "tasks": return tr("上下文");
      case "diff": return tr("变更");
      case "preview": return tr("预览");
      case "files": return formatMessage({ id: "thread.sidePanel.openFile", defaultMessage: "Files" });
      case "artifacts": return tr("产物");
      case "subagents": return tr("子智能体");
      case "goal": return tr("编辑目标");
      case "newtab": return tr("新标签页");
      case "sources": return tr("来源");
      case "inspector": return tr("详情");
      case "diagnostics": return tr("运行状态");
      case "browser": return tr("浏览器");
      case "terminal": return tr("终端");
      case "sidechat": return tr("侧边聊天");
      default: return record.path || record.title || record.key;
    }
  }, [formatMessage, tr]);

  const showUnavailable = useCallback((record: PinnedContentTabRecord) => {
    const toastId = `pinned-content-tab-unavailable:${record.scope}:${record.key}`;
    pushToast(
      formatMessage({
        id: "codex.pinnedContentTabs.unavailable",
        defaultMessage: isEn
          ? "This source tab is unavailable. You can keep the pin or unpin it."
          : "此来源标签页不可用。你可以保留置顶状态，也可以取消置顶。",
      }),
      "info",
      6000,
      { id: toastId, label: unpinMenuItemLabel, onClick: () => unpinPinnedContentTab(record) },
      { id: toastId },
    );
  }, [formatMessage, isEn, unpinMenuItemLabel]);

  const reveal = useCallback((record: PinnedContentTabRecord) => {
    void revealPinnedContentTab(record).then(result => {
      if (result === "unavailable") showUnavailable(record);
    });
  }, [showUnavailable]);

  if (records.length === 0) return null;

  return (
    <div className="mc-pinned-content-tabs" role="list" aria-label={tr("已置顶")}>
      {records.map(record => {
        const title = titleFor(record);
        const isActive = record.scope === activeScope && rightStackTab === record.key;
        const menuOpen = menu?.record.scope === record.scope && menu?.record.key === record.key;
        const identity = `${record.scope}:${record.key}`;
        return (
          <div
            key={identity}
            className="mc-pinned-content-tab"
            role="listitem"
            data-pinned-content-tab-id={identity}
            data-pinned-content-tab-scope={record.scope}
            data-pinned-content-tab-kind={record.tabKind}
            data-active={isActive ? "true" : undefined}
            onContextMenu={event => {
              event.preventDefault();
              setMenu({ record, x: event.clientX, y: event.clientY });
            }}
          >
            <button
              type="button"
              className="mc-pinned-content-tab-main"
              title={record.path ?? title}
              aria-current={isActive ? "page" : undefined}
              onClick={() => reveal(record)}
            >
              <span className="mc-sidebar-action-icon" aria-hidden="true">{pinnedTabIcon(record)}</span>
              <SidebarMarqueeText>{title}</SidebarMarqueeText>
            </button>
            <div className="mc-pinned-content-tab-actions">
              <button
                type="button"
                className="mc-pinned-content-tab-action"
                aria-label={unpinLabel}
                title={unpinLabel}
                onClick={() => unpinPinnedContentTab(record)}
              >
                <UnpinTabIcon size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="mc-pinned-content-tab-action"
                aria-label={menuLabel}
                title={menuLabel}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={event => {
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  setMenu(current => current?.record.scope === record.scope && current?.record.key === record.key
                    ? null
                    : { record, x: rect.left, y: rect.bottom + 2 });
                }}
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
      {menu && (
        <ContextMenu
          position={{ x: menu.x, y: menu.y }}
          ariaLabel={menuLabel}
          onClose={() => setMenu(null)}
          items={[
            {
              label: unpinMenuItemLabel,
              icon: <UnpinTabIcon size={16} aria-hidden="true" />,
              menuShortcut: "P",
              onClick: () => unpinPinnedContentTab(menu.record),
            },
          ]}
        />
      )}
    </div>
  );
}
