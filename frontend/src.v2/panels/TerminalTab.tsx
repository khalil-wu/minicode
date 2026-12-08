import type { HTMLAttributes } from "react";
import { useI18n } from "../i18n";
import { TerminalSquare } from "../lib/icons";
import { PanelTabCloseIcon, PanelTabContent, PanelTabRename, type PanelTabRenameState } from "../shell/PanelTabContent";
import type { TerminalSessionInfo } from "../stores/types";

export type TerminalTabSummary = {
  id: string; title: string; active: boolean; status: TerminalSessionInfo["status"]; closing: boolean;
};

export function TerminalTab({ tab, selected, disabled = false, tabIdPrefix, panelId, interactions, onActivate, onClose, titleOverride, rename }: {
  tab: TerminalTabSummary;
  titleOverride?: string;
  rename?: PanelTabRenameState;
  selected: boolean;
  disabled?: boolean;
  tabIdPrefix: string;
  panelId: string;
  interactions?: HTMLAttributes<HTMLDivElement>;
  onActivate: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const title = titleOverride || tab.title;
  return <div {...interactions} className="mc-sidebar-right-tab-frame mc-terminal-tab" data-sidebar-tab-frame="terminal" data-active={selected ? "true" : "false"}>
    {rename && <PanelTabRename icon={<TerminalSquare size={16} />} rename={rename} label={locale === "en-US" ? "Tab title" : "标签页标题"} />}
    <button hidden={Boolean(rename)} type="button" role="tab" disabled={disabled} id={`${tabIdPrefix}-${tab.id}`} aria-controls={panelId}
      aria-selected={selected} tabIndex={selected ? 0 : -1} className="mc-sidebar-right-tab"
      title={`${title} - ${t(tab.status === "exited" ? "已退出" : "运行中")}`} aria-label={title} onClick={onActivate}>
      <PanelTabContent icon={<TerminalSquare size={16} />} title={title} />
    </button>
    {!rename && <button type="button" data-panel-tab-close className="mc-sidebar-right-tab-close mc-icon-button mc-icon-button-compact"
      title={t("删除终端 {v0}", { v0: tab.title })} aria-label={t("删除终端 {v0}", { v0: tab.title })}
      disabled={disabled || tab.closing} aria-busy={tab.closing} onClick={event => { event.stopPropagation(); onClose(); }}><PanelTabCloseIcon /></button>}
  </div>;
}
