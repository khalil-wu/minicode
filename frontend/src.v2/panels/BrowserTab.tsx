import type { HTMLAttributes } from "react";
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

export function BrowserTab({ tab, selected, shared = false, disabled = false, interactions, onActivate, onClose, onToggleAudioMute }: {
  tab: BrowserTabSummary;
  selected: boolean;
  shared?: boolean;
  disabled?: boolean;
  interactions?: HTMLAttributes<HTMLDivElement>;
  onActivate: () => void;
  onClose: () => void;
  onToggleAudioMute?: () => void;
}) {
  const { t, locale } = useI18n();
  const showAudioButton = Boolean(onToggleAudioMute && tab.url && (tab.audioMuted || tab.audible));
  const audioLabel = tab.audioMuted
    ? (locale === "en-US" ? `Unmute ${tab.title || "tab"}` : `取消静音 ${tab.title || "标签页"}`)
    : (locale === "en-US" ? `Mute ${tab.title || "tab"}` : `静音 ${tab.title || "标签页"}`);
  return <div className="mc-browser-tab" {...interactions} data-sidebar-tab-frame="browser" data-active={selected ? "true" : "false"} data-audio-muted={tab.audioMuted ? "true" : undefined}>
    <button type="button" role="tab" disabled={disabled} id={shared ? `right-browser-tab-${tab.id}` : undefined}
      aria-controls={shared ? "right-panel-browser" : undefined} aria-selected={selected} tabIndex={selected ? 0 : -1}
      title={tab.title} onClick={onActivate}>
      {tab.loading ? <LoaderCircle className="mc-browser-spin" size={14} />
        : <BrandIcon value={`${tab.title} ${tab.url}`} iconUrl={tab.faviconUrl} websiteUrl={tab.url} fallback="web" size={14} />}
      <span>{tab.title || t("新标签页")}</span>
    </button>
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
    <button type="button" data-panel-tab-close disabled={disabled} aria-label={`关闭 ${tab.title || "标签页"}`} onClick={onClose}><X size={14} /></button>
  </div>;
}
