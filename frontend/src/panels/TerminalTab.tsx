import type { HTMLAttributes } from "react";
import { useI18n } from "../i18n";
import { TerminalSquare } from "../lib/icons";
import { PanelTabCloseButton, PanelTabContent, PanelTabRename, type PanelTabRenameState } from "../shell/PanelTabContent";
import type { TerminalSessionInfo } from "../stores/types";

export type TerminalTabSummary = {
  id: string; title: string; active: boolean; status: TerminalSessionInfo["status"]; closing: boolean;
};

export function TerminalTab({ tab, selected, shared = false, disabled = false, tabIdPrefix, panelId, interactions, onActivate, onClose, titleOverride, rename }: {
  tab: TerminalTabSummary;
  titleOverride?: string;
  rename?: PanelTabRenameState;
  selected: boolean;
  shared?: boolean;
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
      aria-keyshortcuts={shared && !tab.closing ? "Delete" : undefined}
      title={`${title} - ${t(tab.status === "exited" ? "已退出" : "运行中")}`} aria-label={title} onClick={onActivate}>
      <PanelTabContent icon={<TerminalSquare size={16} />} title={title} />
    </button>
    {!rename && <PanelTabCloseButton
      data-app-shell-tab-close-button={true}
      title={t("删除终端 {v0}", { v0: tab.title })} aria-label={t("删除终端 {v0}", { v0: tab.title })}
      disabled={disabled || tab.closing} aria-busy={tab.closing} onClose={onClose} />}
  </div>;
}
