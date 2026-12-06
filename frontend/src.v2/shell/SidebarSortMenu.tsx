import { useRef, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { useI18n } from "../i18n";
import { SidebarSortSourceIcon } from "../lib/sidebar-sort-icons";

export type SidebarSortMode = "manual" | "updated_at" | "created_at";
export type SidebarOrganizeMode = "project" | "connection" | "list";

export const SidebarSortMenu = ({ section, mode, onSelect, organizeMode, onSelectOrganize, onNewSection }: {
  section: "projects" | "chats";
  mode: SidebarSortMode;
  onSelect: (mode: SidebarSortMode) => void;
  organizeMode?: SidebarOrganizeMode;
  onSelectOrganize?: (mode: SidebarOrganizeMode) => void;
  onNewSection?: () => void;
}) => {
  const { t: tr, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const trigger = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const label = section === "projects" ? tr("项目侧栏选项") : tr("聊天侧栏选项");
  return <>
    <button ref={trigger} type="button" className="btn-ghost mc-icon-button" aria-label={label} title={label}
      aria-haspopup="menu" aria-expanded={position !== null} onClick={event => {
        const bounds = event.currentTarget.getBoundingClientRect();
        setPosition(position ? null : { x: bounds.left, y: bounds.bottom + 4 });
      }}><SidebarSortSourceIcon kind="options" /></button>
    {position && <ContextMenu position={position} anchor={trigger.current!} align="start" onClose={() => setPosition(null)} returnFocusTo={trigger.current!} ariaLabel={label}
      items={[
        ...(organizeMode && onSelectOrganize ? [{
          label: pick("组织方式", "Organize sidebar"),
          submenu: [
            { label: pick("按项目", "By project"), checked: organizeMode === "project", onClick: () => onSelectOrganize("project") },
            { label: pick("按远程主机", "By remote host"), checked: organizeMode === "connection", onClick: () => onSelectOrganize("connection") },
            { label: pick("单列表", "In one list"), checked: organizeMode === "list", onClick: () => onSelectOrganize("list") },
          ],
        }] : []),
        { label: tr("排序方式"), icon: <SidebarSortSourceIcon kind="sort" />, submenu: [
          { label: tr("最近活动"), checked: mode === "updated_at", onClick: () => onSelect("updated_at") },
          { label: pick("按创建时间", "Created"), checked: mode === "created_at", onClick: () => onSelect("created_at") },
          { label: tr("手动"), checked: mode === "manual", onClick: () => onSelect("manual") },
        ] },
        ...(onNewSection ? [{ label: "", separator: true }, { label: tr("新建分组"), onClick: onNewSection }] : []),
      ]} />}
  </>;
};
