import { useLayoutEffect, useRef, type HTMLAttributes } from "react";
import { PanelTabCloseButton, PanelTabContent, PanelTabRename, type PanelTabRenameState } from "../shell/PanelTabContent";
import { BrandIcon } from "../components/BrandIcon";
import { useI18n } from "../i18n";
import { LoaderCircle, Volume2, VolumeX, X } from "../lib/icons";

export type BrowserTabSummary = {
  id: string;
  title: string;
  active: boolean;
  url: string;
  loading: boolean;
  faviconUrl?: string;
  audioMuted?: boolean;
  audible?: boolean;
};

export function BrowserTab({ tab, selected, shared = false, disabled = false, interactions, onActivate, onClose, onToggleAudioMute, titleOverride, rename, onActionsWidthChange }: {
  tab: BrowserTabSummary;
  titleOverride?: string;
  rename?: PanelTabRenameState;
  onActionsWidthChange?: (width: number) => void;
  selected: boolean;
  shared?: boolean;
  disabled?: boolean;
  interactions?: HTMLAttributes<HTMLDivElement>;
  onActivate: () => void;
  onClose: () => void;
  onToggleAudioMute?: () => void;
}) {
  const { t, locale } = useI18n();
  const title = titleOverride || tab.title || t("新标签页");
  const actionsRef = useRef<HTMLDivElement>(null);
  const actionsWidthCallback = useRef(onActionsWidthChange);
  actionsWidthCallback.current = onActionsWidthChange;
  const showAudioButton = Boolean(onToggleAudioMute && tab.url && (tab.audioMuted || tab.audible));
  useLayoutEffect(() => {
    if (!actionsWidthCallback.current) return;
    const node = showAudioButton && shared ? actionsRef.current : null;
    if (!node) { actionsWidthCallback.current(0); return; }
    const measure = () => actionsWidthCallback.current?.(node.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [showAudioButton, Boolean(rename), shared]);
  const audioLabel = tab.audioMuted
    ? (locale === "en-US" ? `Unmute ${tab.title || "tab"}` : `取消静音 ${tab.title || "标签页"}`)
    : (locale === "en-US" ? `Mute ${tab.title || "tab"}` : `静音 ${tab.title || "标签页"}`);
  const icon = tab.loading ? <LoaderCircle className="mc-browser-spin" size={shared ? 16 : 14} />
    : <BrandIcon value={`${tab.title} ${tab.url}`} iconUrl={tab.faviconUrl} websiteUrl={tab.url} fallback="web" size={shared ? 16 : 14} />;
  const actions = <>
    {showAudioButton && (
      <button
        type="button"
        className="mc-browser-tab-audio"
        data-muted={tab.audioMuted ? "true" : "false"}
        disabled={disabled}
        aria-label={audioLabel}
        title={tab.audioMuted
          ? (locale === "en-US" ? "Unmute tab" : "取消静音标签页")
          : (locale === "en-US" ? "Mute tab" : "静音标签页")}
        onClick={(event) => {
          event.stopPropagation();
          onToggleAudioMute?.();
        }}
      >
        {tab.audioMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
      </button>
    )}
    {!rename && (shared
      ? <PanelTabCloseButton disabled={disabled} aria-label={`关闭 ${tab.title || "标签页"}`} onClose={onClose} />
      : <button type="button" data-panel-tab-close disabled={disabled} aria-label={`关闭 ${tab.title || "标签页"}`} onClick={onClose}><X size={14} /></button>)}
  </>;
  return <div {...interactions} className={shared ? "mc-sidebar-right-tab-frame mc-browser-shared-tab" : "mc-browser-tab"} data-sidebar-tab-frame="browser" data-active={selected ? "true" : "false"} data-audio-muted={tab.audioMuted ? "true" : undefined} data-has-trailing-actions={showAudioButton || undefined}>
    {shared && rename && <PanelTabRename icon={icon} rename={rename} label={locale === "en-US" ? "Tab title" : "标签页标题"} />}
    <button hidden={shared && Boolean(rename)} type="button" role="tab" disabled={disabled} id={shared ? `right-browser-tab-${tab.id}` : undefined}
      aria-controls={shared ? "right-panel-browser" : undefined} aria-selected={selected} tabIndex={selected ? 0 : -1}
      aria-keyshortcuts={shared ? "Delete" : undefined}
      title={title} onClick={onActivate} className={shared ? "mc-sidebar-right-tab" : undefined}>
      {shared ? <PanelTabContent icon={icon} title={title} />
        : <>{icon}<span>{tab.title || t("新标签页")}</span></>}
    </button>
    {shared && showAudioButton ? <div ref={actionsRef} className="mc-panel-tab-actions" onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>{actions}</div> : actions}
  </div>;
}
