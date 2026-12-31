import { useState } from "react";
import { PanelTabCloseButton, PanelTabContent } from "./PanelTabContent";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import type { WorkspaceFileTab } from "../stores/types";
import { fileWorkspaceScope } from "../protocol/file-workspace";
import { fileIcon } from "../lib/file-icons";
import { desktop, isDesktop } from "../desktop/runtime";
import { useI18n, type Translate } from "../i18n";
import "./WorkspaceFileTabs.css";

async function detachWorkspaceFileTab(tab: WorkspaceFileTab, closeTab: () => void): Promise<void> {
  const detach = desktop()?.windowControls?.detachTarget;
  if (!isDesktop() || !detach || !tab.path) return;
  const workspaceRoot = useAppStore.getState().workingDirectory || "";
  await detach({ kind: "file", path: tab.path, workspaceRoot });
  closeTab();
}

export function workspaceFileTabMenuItems(tab: WorkspaceFileTab, t: Translate, actions: {
  close: () => void; closeOthers: () => void; closeRight: () => void; otherCount: number; rightCount: number;
  move?: (pane: "left" | "right") => void;
  /** The shared right strip owns its own pin state/menu item, so it suppresses this one. */
  includePin?: boolean;
}): ContextMenuItem[] {
  const move = actions.move ?? ((pane: "left" | "right") => useAppStore.getState().moveWorkspaceFileTab(tab.id, pane));
  const canDetach = isDesktop() && Boolean(desktop()?.windowControls?.detachTarget);
  const includePin = actions.includePin !== false;
  return [
    ...(includePin ? [{ label: t(tab.pinned ? "取消置顶到侧边栏" : "置顶到侧边栏"), onClick: () => useAppStore.getState().pinWorkspaceFileTab(tab.id, !tab.pinned) }] : []),
    ...(canDetach ? [{ label: t("在新窗口中打开"), onClick: () => { void detachWorkspaceFileTab(tab, actions.close); } }] : []),
    ...(includePin || canDetach ? [{ label: "", separator: true } as const] : []),
    { label: t("移至左侧面板"), disabled: useAppStore.getState().appMode === "cowork", onClick: () => move("left") },
    { label: t("移至右侧面板"), onClick: () => move("right") },
    { label: "", separator: true },
    { label: t("关闭"), onClick: actions.close },
    { label: t("关闭其他标签页"), disabled: actions.otherCount === 0, onClick: actions.closeOthers },
    { label: t("关闭右侧标签页"), disabled: actions.rightCount === 0, onClick: actions.closeRight },
  ];
}

/** The left file pane uses the same content references and actions as the shared right strip. */
export function WorkspaceFileTabs({ pane, activeTabId }: { pane: "left" | "right"; activeTabId?: string }) {
  const { t } = useI18n();
  const scope = useAppStore(state => fileWorkspaceScope(state));
  const allTabs = useAppStore(state => state.workspaceFileTabs);
  const tabs = allTabs.filter(tab => tab.open && tab.pane === pane && (tab.owner.scopeId === scope || tab.id === activeTabId));
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const close = (ids: string[]) => ids.forEach(id => useAppStore.getState().closeWorkspaceFileTab(id));
  const selected = menu ? tabs.find(tab => tab.id === menu.id)! : undefined;
  const right = selected ? tabs.slice(tabs.indexOf(selected) + 1) : [];
  return <>
    <div className="mc-sidebar-right-tabs" role="tablist" aria-label={t("文件标签页")}>
      {tabs.map(tab => <div
        key={tab.id}
        className="mc-sidebar-right-tab-frame"
        data-active={tab.id === activeTabId}
        draggable={isDesktop()}
        onDragEnd={(event) => {
          if (!isDesktop() || !desktop()?.windowControls?.detachTarget) return;
          if (event.clientX === 0 && event.clientY === 0) return;
          const margin = 24;
          if (
            event.clientX < -margin
            || event.clientX > window.innerWidth + margin
            || event.clientY < -margin
            || event.clientY > window.innerHeight + margin
          ) {
            void detachWorkspaceFileTab(tab, () => close([tab.id]));
          }
        }}
        onContextMenu={event => {
        event.preventDefault(); setMenu({ id: tab.id, x: event.clientX, y: event.clientY });
      }}>
        <button type="button" role="tab" aria-selected={tab.id === activeTabId} className="mc-sidebar-right-tab" onClick={() => useAppStore.getState().activateWorkspaceFileTab(tab.id)}>
          <PanelTabContent icon={fileIcon(tab.path, { size: 16 })} title={tab.title} />
        </button>
        <PanelTabCloseButton aria-label={t("关闭{v0}标签页", { v0: tab.title })} onClose={() => close([tab.id])} />
      </div>)}
    </div>
    {menu && selected && <ContextMenu position={menu} ariaLabel={t("标签页操作")} onClose={() => setMenu(null)} items={workspaceFileTabMenuItems(selected, t, {
      close: () => close([selected.id]), closeOthers: () => close(tabs.filter(tab => tab.id !== selected.id).map(tab => tab.id)),
      closeRight: () => close(right.map(tab => tab.id)), otherCount: tabs.length - 1, rightCount: right.length,
    })} />}
  </>;
}

export function PinnedWorkspaceFiles() {
  const { t } = useI18n();
  const tabs = useAppStore(state => state.workspaceFileTabs);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  return <>
    {tabs.filter(tab => tab.pinned).map(tab => <button key={tab.id} type="button" className="mc-file-viewer-pinned-row" title={tab.path}
      onClick={() => useAppStore.getState().activateWorkspaceFileTab(tab.id)} onContextMenu={event => { event.preventDefault(); setMenu({ id: tab.id, x: event.clientX, y: event.clientY }); }}>
      {fileIcon(tab.path, { size: 17 })}<span>{tab.title}</span>
    </button>)}
    {menu && <ContextMenu position={menu} onClose={() => setMenu(null)} items={[{ label: t("取消置顶到侧边栏"), onClick: () => useAppStore.getState().pinWorkspaceFileTab(menu.id, false) }]} />}
  </>;
}
