// Shared by the main and side composer, matching the original side path:
// 485738.f1600e23d1.js aB → tR → Tqg2.CodexComposerAdapter.
// Permission markup and keyboard behavior moved verbatim from FooterRow.
import { useEffect } from "react";
import { useCodeComposerMenuPosition } from "./useCodeComposerMenuPosition";
import { createPortal } from "react-dom";
import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { Check, Folder, Globe, TerminalSquare } from "../lib/icons";
import { PromptSourceIcon } from "../lib/prompt-source-icons";
import { isDesktop, openExternal } from "../desktop/runtime";
import { useCodeSourceThemeStyle } from "../shell/code-source-theme";
import { usePanelVisible } from "../shell/panel-visibility";
import type { PermissionMode } from "../stores/types";

const PERMISSION_MODES: ReadonlyArray<{
  id: "confirm" | "auto" | "bypass";
  labelId: string;
  labelDefault: string;
  descId: string;
  descDefault: string;
  icon: React.ReactNode;
}> = [
  {
    id: "confirm",
    labelId: "composer.permissionsDropdown.default.approvalOptionLabel",
    labelDefault: "Ask for approval",
    descId: "composer.permissionsDropdown.default.description",
    descDefault: "Always ask to edit external files and use the internet",
    icon: <PromptSourceIcon icon="approval-hand" size={18} />,
  },
  {
    id: "auto",
    labelId: "composer.permissionsDropdown.guardianApproval.optionLabel",
    labelDefault: "Approve for me",
    descId: "composer.permissionsDropdown.guardianApproval.description",
    descDefault: "Only ask for actions detected as potentially unsafe",
    icon: <PromptSourceIcon icon="guardian-shield" size={18} />,
  },
  {
    id: "bypass",
    labelId: "composer.permissionsDropdown.fullAccess.optionLabel",
    labelDefault: "Full access",
    descId: "composer.permissionsDropdown.fullAccess.description",
    descDefault: "Unrestricted access to the internet and any file on your computer",
    icon: <PromptSourceIcon icon="full-access-shield" size={18} />,
  },
];
const PERMISSIONS_HELP_URL = "https://developers.openai.com/codex/concepts/sandboxing#how-you-control-it";
const openPermissionsHelp = () => isDesktop() ? openExternal(PERMISSIONS_HELP_URL) : window.open(PERMISSIONS_HELP_URL, "_blank", "noopener,noreferrer");

export function ComposerPermissionPicker({ refEl, surfaceRef, open, setOpen, mode, availableModes, disabledReasons, showFullAccess, disabled = false, title, onSelect }: {
  refEl: React.RefObject<HTMLDivElement>;
  surfaceRef?: React.RefObject<HTMLDivElement>;
  open: boolean;
  setOpen: (open: boolean) => void;
  mode: PermissionMode;
  availableModes?: readonly string[];
  disabledReasons?: Partial<Record<string, string>>;
  showFullAccess: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: (mode: PermissionMode) => void;
}) {
  const { t: tr, formatMessage } = useI18n();
  const loading = availableModes === undefined;
  const triggerTitle = title ?? formatMessage({
    id: "composer.permissionsDropdown.trigger.tooltip",
    defaultMessage: "Change permissions",
  });
  const panelVisible = usePanelVisible();
  const portal = open && refEl.current?.closest('[data-source-code-chat="true"]') ? surfaceRef : undefined;
  useEffect(() => {
    if (portal && !panelVisible) setOpen(false);
  }, [portal, panelVisible, setOpen]);
  useEffect(() => {
    const root = open ? refEl.current : null;
    if (!root) return;
    const trigger = root.querySelector<HTMLButtonElement>(':scope > button[aria-expanded]');
    const surface = portal?.current ?? root;
    const options = () => Array.from(surface.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)'));
    queueMicrotask(() => {
      if (!surface.isConnected) return;
      const items = options();
      const selected = items.find((item) => item.getAttribute("aria-selected") === "true") ?? items[0];
      selected?.focus({ preventScroll: true });
    });
    const handleMenuKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        queueMicrotask(() => trigger?.focus({ preventScroll: true }));
        return;
      }
      const items = options();
      if (!items.length) return;
      const current = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Tab") {
        event.preventDefault(); event.stopPropagation();
        const step = event.shiftKey ? -1 : 1;
        const next = current < 0 ? (step > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, current + step));
        items[next].focus();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const next = current < 0 ? event.key === "ArrowDown" ? 0 : items.length - 1
          : Math.max(0, Math.min(items.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
        items[next].focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        items[event.key === "Home" ? 0 : items.length - 1].focus();
      }
    };
    root.addEventListener("keydown", handleMenuKeyDown);
    if (surface !== root) surface.addEventListener("keydown", handleMenuKeyDown);
    return () => {
      root.removeEventListener("keydown", handleMenuKeyDown);
      if (surface !== root) surface.removeEventListener("keydown", handleMenuKeyDown);
    };
  }, [open, refEl, portal, setOpen]);

  return <Picker refEl={refEl} portal={portal} open={open && (!portal || panelVisible)} setOpen={setOpen}
    label={loading
      ? formatMessage({ id: "composer.permissionsDropdown.loading.shortLabel", defaultMessage: "Permissions" })
      : permissionLabel(mode, formatMessage)}
    title={triggerTitle}
    icon={mode === "bypass" ? <PromptSourceIcon icon="full-access-shield" size={16} /> : mode === "auto" ? <PromptSourceIcon icon="guardian-shield" size={16} /> : <PromptSourceIcon icon="hand-light-16" />}
    disabled={loading || disabled} loading={loading} warning={mode === "bypass"}>
    <div className="composer-permission-heading"><span>{tr("应如何批准操作？")}</span><button type="button" onClick={openPermissionsHelp}>{tr("了解更多")}</button></div>
    {PERMISSION_MODES.filter(item => item.id !== "bypass" || showFullAccess).map(item => {
      const allowed = Boolean(availableModes?.includes(item.id));
      const reason = item.id === "auto"
        ? formatMessage({ id: "composer.permissionsDropdown.guardianApproval.disabledDescription", defaultMessage: "Requires default sandboxed permissions in this workspace" })
        : disabledReasons?.[item.id] === "disabled-by-config"
          ? formatMessage({ id: "composer.permissionsDropdown.disabledByConfig.tooltip", defaultMessage: "Disabled in config.toml" })
          : formatMessage({ id: "composer.permissionsDropdown.disabledByRequirements.tooltip", defaultMessage: "Disabled by requirements.toml" });
      return <MenuChoice key={item.id} active={item.id === "confirm" ? mode === "confirm" || mode === "plan" : mode === item.id}
        label={formatMessage({ id: item.labelId, defaultMessage: item.labelDefault })} icon={item.icon}
        description={!allowed ? reason : formatMessage({ id: item.descId, defaultMessage: item.descDefault })}
        disabled={!allowed} warning={item.id === "bypass"} onClick={() => onSelect(item.id)} />;
    })}
  </Picker>;
}

const Picker = ({
  refEl,
  portal,
  open,
  setOpen,
  label,
  title,
  align = "left",
  className,
  icon,
  children,
  menuRole = "listbox",
  disabled = false,
  loading = false,
  warning = false,
}: {
  refEl: React.RefObject<HTMLDivElement>;
  portal?: React.RefObject<HTMLDivElement>;
  open: boolean;
  setOpen: (open: boolean) => void;
  label: string;
  title: string;
  align?: "left" | "right";
  className?: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
  menuRole?: "listbox" | "dialog";
  disabled?: boolean;
  loading?: boolean;
  warning?: boolean;
}) => (
  <div
    ref={refEl}
    className={`${className ?? "composer-permission-picker"} relative`}
    onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget) && !portal?.current?.contains(event.relatedTarget)) setOpen(false);
    }}
  >
    <button
      type="button"
      onClick={() => {
        setOpen(!open);
      }}
      className="composer-permission-btn"
      disabled={disabled}
      data-warning={warning || undefined}
      aria-busy={loading || undefined}
      aria-expanded={open}
      aria-haspopup={menuRole}
      aria-label={title}
      title={title}
    >
      {icon && <span className="composer-permission-icon" aria-hidden="true">{icon}</span>}
      <span className="composer-control-label">{label}</span>
    </button>
    {open && (portal
      ? <CodePermissionMenu anchor={refEl} surface={portal} title={title}>{children}</CodePermissionMenu>
      : <div className="mc-dropdown-menu composer-picker-menu composer-permission-menu" role={menuRole} tabIndex={-1} aria-label={title} style={dropdownStyle(align)}>{children}</div>)}
  </div>
);

// The retained Code pane clips inline menus to the sash. The same listbox
// rendered at body level participates in CodeWorkspaceFrame's native occlusion.
function CodePermissionMenu({ anchor, surface, title, children }: {
  anchor: React.RefObject<HTMLDivElement>;
  surface: React.RefObject<HTMLDivElement>;
  title: string;
  children: React.ReactNode;
}) {
  const theme = useCodeSourceThemeStyle();
  const position = useCodeComposerMenuPosition(anchor, surface, "permission");
  return createPortal(<div ref={surface} className="mc-dropdown-menu composer-picker-menu composer-permission-menu"
    data-source-code-theme={theme ? "true" : undefined} role="listbox" tabIndex={-1} aria-label={title}
    style={{ ...theme, position: "fixed", ...position?.style, visibility: position ? undefined : "hidden",
      overflowY: "auto", zIndex: "var(--z-dropdown)" }}>{children}</div>, document.body);
}

const MenuChoice = ({
  active,
  label,
  onClick,
  icon,
  description,
  warning = false,
  disabled = false,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  icon?: React.ReactNode;
  description?: string;
  warning?: boolean;
  disabled?: boolean;
}) => (
  <button
    type="button"
    role="option"
    aria-selected={active}
    aria-label={label}
    onClick={onClick}
    onPointerMove={(event) => {
      if (!disabled && document.activeElement !== event.currentTarget) {
        event.currentTarget.focus({ preventScroll: true });
      }
    }}
    onPointerLeave={(event) => {
      if (document.activeElement === event.currentTarget) {
        event.currentTarget.closest<HTMLElement>(".composer-permission-menu")?.focus({ preventScroll: true });
      }
    }}
    disabled={disabled}
    className="composer-menu-choice"
    data-warning={warning ? "true" : undefined}
    style={{
      gridTemplateColumns: icon ? "20px minmax(0, 1fr) 16px" : "18px minmax(0, 1fr)",
    }}
  >
    <span className="composer-menu-choice-icon" aria-hidden="true" style={{ visibility: icon || active ? "visible" : "hidden" }}>
      {icon || <Check size={14} />}
    </span>
    <span className="composer-menu-choice-copy"><span>{label}</span>{description && <small>{description}</small>}</span>
    {icon && <Check size={14} aria-hidden="true" style={{ visibility: active ? "visible" : "hidden" }} />}
  </button>
);

const permissionLabel = (mode: PermissionMode, formatMessage: ReturnType<typeof useI18n>["formatMessage"]): string => {
  if (mode === "bypass") return formatMessage({ id: "composer.permissionsDropdown.fullAccess.shortLabel", defaultMessage: "Full access" });
  if (mode === "auto") return formatMessage({ id: "composer.permissionsDropdown.guardianApproval.triggerLabel", defaultMessage: "Approve for me" });
  return formatMessage({ id: "composer.permissionsDropdown.default.shortLabel", defaultMessage: "Ask for approval" });
};

// NZV7's standard Full Access confirmation is independent of reasoning effort.
export const FullAccessDetails = ({ tr }: { tr: Translate }) => <div className="composer-full-access-details">
  <p>{tr("MiniCode 将能够在未经您许可的情况下，在这台计算机上的任何位置运行命令、使用互联网，以及创建和编辑文件。这包括但不限于：")}</p>
  <div className="composer-full-access-capabilities">
    {[
      { Icon: Folder, title: "文件和文件夹", description: "读取、创建、修改、上传或删除此计算机上任意位置的文件" },
      { Icon: TerminalSquare, title: "终端命令", description: "运行命令、安装软件和更改系统设置" },
      { Icon: Globe, title: "互联网和已连接的应用", description: "访问网站、发送数据并使用已启用的插件" },
    ].map(({ Icon, title, description }) => <div key={title}><Icon size={24} /><span><strong>{tr(title as TranslationKey)}</strong><small>{tr(description as TranslationKey)}</small></span></div>)}
  </div>
  <p>{tr("这会带来敏感数据丢失或泄露、提示注入等风险。你可以将其关闭。")}{" "}<button type="button" onClick={openPermissionsHelp}>{tr("了解更多")}</button></p>
</div>;

const dropdownStyle = (align: "left" | "right" = "left"): React.CSSProperties => ({
  position: "absolute",
  bottom: "calc(100% + 6px)",
  left: `var(--composer-menu-left, ${align === "left" ? "0px" : "auto"})`,
  right: `var(--composer-menu-right, ${align === "right" ? "0px" : "auto"})`,
  minWidth: "var(--composer-menu-min-width, var(--composer-menu-width, 280px))",
  zIndex: "var(--z-sticky)",
  maxHeight: "min(var(--composer-menu-height, 260px), 55dvh)",
  overflowY: "auto",
});
