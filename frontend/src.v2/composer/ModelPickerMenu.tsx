import { type MutableRefObject, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { animate, AnimatePresence, motion, useMotionValue, useTransform } from "motion/react";
import { useI18n } from "../i18n";
import { ChevronDown, ChevronRight, RefreshCw, SlidersHorizontal, Zap } from "../lib/icons";
import { BoltFillIcon, CheckmarkLarge } from "../lib/codex-source-icons";
import { ContextMenu } from "../components/ContextMenu";
import { OfficialAccountIcon } from "../components/OfficialAccountIcon";
import { useAppStore } from "../stores";
import { desktop } from "../desktop/runtime";
import { formatModelLabel } from "../lib/model-label";
import { formatQuotaInlineChip, quotaDisplayPercent, quotaWindowLabel, useQuotaDisplayMode } from "../lib/official-quota";
import type { OfficialAgentConnection } from "../protocol/official-agents";
import type { EffortLevel } from "../stores/types";
import { selectedServiceTier, serviceTierDisplayLabel, serviceTierIconKind, serviceTierOptions, type ServiceTierValue } from "./serviceTierState";
import type { ModelServiceTier } from "../protocol/capabilities";
import { EffortBurst, EffortMaximumFill, EffortTrackParticles } from "./EffortTrackEffects";
import { usePanelVisible } from "../shell/panelVisibility";
import { useCodeSourceThemeStyle } from "../shell/codeSourceTheme";

const LEGACY_MODEL_RE = /^(?:gpt-3\.5|gpt-4-0|gpt-4-32k|gpt-4-turbo-preview|claude-2|claude-3-opus|claude-3-sonnet|o1-preview|o1-mini)/i;

export type ModelPickerView = "simple" | "advanced";

export type EffortOption = {
  id: EffortLevel;
  label: string;
  description: string;
};

export interface ModelPickerMenuProps {
  triggerRef?: RefObject<HTMLButtonElement>;
  surfaceRef?: MutableRefObject<HTMLDivElement | null>;
  view: ModelPickerView;
  onViewChange: (view: ModelPickerView) => void;
  modelLabel: string;
  currentModel: string;
  selectionMode: "default" | "model" | null;
  activeOfficialBinding?: { connection_id: string; provider: string; label: string; model: string } | null;
  defaultAvailable: boolean;
  models: string[];
  labels: Record<string, string>;
  effortOptions: EffortOption[];
  selectedEffort: EffortOption;
  canSlide: boolean;
  effortDisabled?: boolean;
  effortOwner: string;
  officialAccounts?: OfficialAgentConnection[];
  onOfficialModelSelect?: (connection: OfficialAgentConnection, modelId: string) => void;
  onModelSelect: (selection: { mode: "model"; model: string } | { mode: "default" }) => void;
  onEffortSelect: (level: EffortLevel) => void;
  serviceTier?: ServiceTierValue;
  serviceTiers?: readonly ModelServiceTier[];
  serviceTierDisabled?: boolean;
  speedMenuId?: string;
  onServiceTierSelect?: (tier: ServiceTierValue | null) => void;
  modelLoadError?: string;
  onRetryModels?: () => void;
  onClose: () => void;
  onConfigure: () => void;
}

export function ModelPickerMenu({
  triggerRef,
  surfaceRef,
  view,
  onViewChange,
  modelLabel,
  currentModel,
  selectionMode,
  activeOfficialBinding = null,
  defaultAvailable,
  models,
  labels,
  effortOptions,
  selectedEffort,
  canSlide,
  effortDisabled = false,
  effortOwner,
  officialAccounts = [],
  onOfficialModelSelect,
  onModelSelect,
  onEffortSelect,
  serviceTier = "",
  serviceTiers = [],
  serviceTierDisabled = false,
  speedMenuId,
  onServiceTierSelect,
  modelLoadError,
  onRetryModels,
  onClose,
  onConfigure,
}: ModelPickerMenuProps) {
  const sourceThemeStyle = useCodeSourceThemeStyle();
  const { t: tr, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const [quotaMode] = useQuotaDisplayMode();
  const [showLegacyModels, setShowLegacyModels] = useState(false);
  const primaryModels = useMemo(() => models.filter((m) => !LEGACY_MODEL_RE.test(m)), [models]);
  const legacyModels = useMemo(() => models.filter((m) => LEGACY_MODEL_RE.test(m)), [models]);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const attachMenu = useCallback((node: HTMLDivElement | null) => {
    menuRef.current = node;
    if (surfaceRef) surfaceRef.current = node;
  }, [surfaceRef]);
  const portaled = Boolean(triggerRef?.current?.closest('[data-source-code-chat="true"]'));
  const panelVisible = usePanelVisible();
  const simpleRef = useRef<HTMLDivElement>(null);
  const advancedRef = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<{ simple: number; advanced: number } | null>(null);
  const [transitionsReady, setTransitionsReady] = useState(false);
  const [windowZoom, setWindowZoom] = useState(1);
  const [placement, setPlacement] = useState<{ side: "top" | "bottom"; availableHeight: number;
    availableWidth: number; horizontalShift: number; left?: number; top?: number } | null>(null);
  const advanced = view === "advanced";
  const [speedAnchor, setSpeedAnchor] = useState<HTMLButtonElement | null>(null);
  const selectedTier = selectedServiceTier(serviceTiers, serviceTier);
  const speedOptions = serviceTierOptions(serviceTiers, locale);
  const fastTier = serviceTiers.find(tier => serviceTierIconKind(tier) === "fast");
  const hasSpeedCatalog = serviceTiers.some(tier => serviceTierIconKind(tier) !== "fast");
  const hasSpeedControl = !activeOfficialBinding && Boolean(onServiceTierSelect) && serviceTiers.length > 0;
  const fastEnabled = Boolean(selectedTier && serviceTierIconKind(selectedTier) === "fast");
  const speedEnabled = hasSpeedCatalog ? Boolean(selectedTier) : fastEnabled;
  const selectedSpeedLabel = serviceTierDisplayLabel(selectedTier, locale);
  useEffect(() => { setSpeedAnchor(null); }, [advanced, effortOwner, currentModel]);
  const activeOfficialAgentId = activeOfficialBinding
    ? officialAccounts.find(item => item.id === activeOfficialBinding.connection_id)?.registry_agent_id
    : undefined;
  const placementReady = placement !== null;
  useEffect(() => { if (portaled && !panelVisible) onClose(); }, [portaled, panelVisible, onClose]);
  useEffect(() => {
    const host = desktop();
    if (!host) return;
    const update = (state: { zoomFactor: number }) => setWindowZoom(state.zoomFactor);
    const unsubscribe = host.windowControls.onStateChanged(update);
    void host.windowControls.getState().then(update);
    return unsubscribe;
  }, []);
  useLayoutEffect(() => {
    const simple = simpleRef.current;
    const modelList = advancedRef.current;
    if (!simple || !modelList) return;
    const measure = () => {
      const next = { simple: simple.offsetHeight, advanced: modelList.offsetHeight };
      setHeights(previous => previous?.simple === next.simple && previous.advanced === next.advanced ? previous : next);
    };
    measure();
    const frame = window.requestAnimationFrame(() => setTransitionsReady(true));
    const observer = new ResizeObserver(measure);
    observer.observe(simple);
    observer.observe(modelList);
    return () => { window.cancelAnimationFrame(frame); observer.disconnect(); };
  }, [canSlide, effortOwner, models.length, officialAccounts.length, defaultAvailable]);
  useLayoutEffect(() => {
    if (!heights) return;
    const menu = menuRef.current!;
    const trigger = triggerRef?.current ?? menu.parentElement!.querySelector<HTMLButtonElement>(":scope > button")!;
    if (!trigger) return;
    const update = () => {
      const bounds = trigger.getBoundingClientRect();
      // Body portals use viewport CSS coordinates, as the existing ContextMenu
      // portal does. The retained inline surface keeps its original scale math.
      const scale = portaled ? 1 : bounds.width / trigger.offsetWidth;
      const viewport = window.visualViewport;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const viewportWidth = viewport?.width ?? window.innerWidth;
      const offset = (5 - windowZoom) * scale;
      const above = bounds.top - viewportTop - 6 - offset;
      const below = viewportTop + viewportHeight - bounds.bottom - 6 - offset;
      const side = above >= heights[view] * scale || above >= below ? "top" : "bottom";
      const availableHeight = Math.max(0, Math.min((side === "top" ? above : below) / scale - 2, (viewportHeight - 16) / scale));
      const availableWidth = Math.max(0, (viewportWidth - 16) / scale);
      const width = Math.min(254, availableWidth) * scale;
      const left = bounds.right - width - scale;
      const shiftedLeft = Math.max(viewportLeft + 6, Math.min(left, viewportLeft + viewportWidth - 6 - width));
      const horizontalShift = (shiftedLeft - left) / scale;
      const fixedLeft = portaled ? shiftedLeft : undefined;
      const fixedTop = portaled ? side === "top"
        ? bounds.top - Math.min(heights[view], availableHeight) * scale - offset - scale
        : bounds.bottom + offset + scale : undefined;
      setPlacement(previous => previous?.side === side && previous.availableHeight === availableHeight
        && previous.availableWidth === availableWidth && previous.horizontalShift === horizontalShift
        && previous.left === fixedLeft && previous.top === fixedTop
        ? previous : { side, availableHeight, availableWidth, horizontalShift, left: fixedLeft, top: fixedTop });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(trigger);
    if (portaled) {
      for (let ancestor = trigger.parentElement; ancestor; ancestor = ancestor.parentElement) observer.observe(ancestor);
    }
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [heights, view, windowZoom, portaled, triggerRef]);
  useLayoutEffect(() => {
    if (!placementReady) return;
    const panel = advanced ? advancedRef.current : simpleRef.current;
    const list = advancedRef.current?.querySelector<HTMLDivElement>(".composer-model-options");
    if (list) list.scrollTop = 0;
    const target = advanced
      ? panel?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
        ?? panel?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')
      : panel?.querySelector<HTMLElement>('[data-reasoning-slider]')
        ?? panel?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)');
    target?.focus({ preventScroll: !advanced });
    if (advanced) target?.scrollIntoView({ block: "nearest" });
  }, [advanced, currentModel, selectionMode, placementReady]);
  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest('[role="slider"]')) return;
    if (!["Tab", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const panel = advanced ? advancedRef.current : simpleRef.current;
    const items = Array.from(panel?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? []);
    const current = items.findIndex(item => item === target || item.contains(target));
    if (current < 0 || items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (current + (event.key === "ArrowUp" || event.key === "Tab" && event.shiftKey ? -1 : 1) + items.length) % items.length;
    items[next].focus();
  };
  const menuStyle: React.CSSProperties & { [property: `--${string}`]: string } = {
    ...(portaled ? { position: "fixed", inset: "auto", left: placement?.left, top: placement?.top,
      margin: 0, translate: "none" } : {}),
    "--composer-menu-side-offset": `${5 - windowZoom}px`,
    ...(placement ? { "--composer-menu-available-height": `${placement.availableHeight}px`,
      "--composer-menu-available-width": `${placement.availableWidth}px`,
      "--composer-menu-horizontal-shift": `${placement.horizontalShift}px` } : { visibility: "hidden" }),
  };
  const menu = <div ref={attachMenu} className="mc-dropdown-menu composer-picker-menu composer-model-menu" role="menu" tabIndex={-1}
    aria-label={tr("模型与推理强度")} data-side={placement?.side} style={menuStyle}
    onKeyDown={handleKeyDown}>
    <div className="composer-model-views" role="group" data-view={view}
      data-transitions-ready={transitionsReady} data-reduced-motion={reducedMotion}
      style={heights ? { height: heights[view] } : undefined}>
      <div className="composer-model-view-track" data-active={!advanced} aria-hidden={advanced}
        {...(advanced ? { inert: "" } : {})}>
        <div ref={simpleRef} className="composer-model-view-panel">
          <div className="composer-model-title-motion" data-active={!advanced}>
            <div className="composer-effort-heading" data-explicit-model={Boolean(activeOfficialBinding) || selectionMode !== "default"}
              data-source-model-header={!activeOfficialBinding} data-effort-header={canSlide}
              data-has-speed-control={hasSpeedControl && (hasSpeedCatalog || Boolean(fastTier))}>
              <button type="button" role="menuitem" aria-label={tr("选择模型")} className="composer-model-view-toggle"
                onClick={() => onViewChange("advanced")}>
                <span className="composer-model-view-toggle-content">
                  {activeOfficialBinding && (
                    <OfficialAccountIcon
                      provider={activeOfficialBinding.provider}
                      agentId={activeOfficialAgentId}
                      name={activeOfficialBinding.label}
                      size={14}
                      className="composer-model-trigger-icon"
                    />
                  )}
                  <span className="composer-model-view-model">{modelLabel}</span>
                  {canSlide && <span className="composer-effort-value" data-effort={selectedEffort.id}>{selectedEffort.label}</span>}
                  <svg className="composer-model-view-chevron" width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true" data-source-icon="chevron-right-md-light-12">
                    <path d="M4.21677 8.71677C4.06056 8.87298 4.06056 9.12696 4.21677 9.28317C4.37298 9.43938 4.62696 9.43938 4.78317 9.28317L7.60642 6.45993C7.86023 6.20609 7.86023 5.79384 7.60642 5.54001L4.78317 2.71677C4.62696 2.56056 4.37298 2.56056 4.21677 2.71677C4.06056 2.87298 4.06056 3.12696 4.21677 3.28317L6.93356 5.99997L4.21677 8.71677Z" fill="currentColor" />
                  </svg>
                </span>
              </button>
              {defaultAvailable && <button type="button" role="menuitem" className="composer-effort-reset" aria-label={tr("恢复默认")}
                title={tr("恢复默认")} onClick={() => onModelSelect({ mode: "default" })}>
                <span className="composer-effort-reset-content">
                  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true" data-source-icon="arrow-rotate-counterclockwise-light-16">
                    <path d="M7.99976 1.64111C11.5112 1.64113 14.358 4.48806 14.3582 7.99951C14.3582 11.5111 11.5113 14.3579 7.99976 14.3579C4.97337 14.3578 2.4422 12.244 1.79956 9.4126C1.7354 9.12984 1.91231 8.84785 2.19507 8.78369C2.4778 8.71959 2.75884 8.89745 2.823 9.18018C3.35943 11.5439 5.47433 13.308 7.99976 13.3081C10.9314 13.3081 13.3083 10.9312 13.3083 7.99951C13.3082 5.06796 10.9313 2.69191 7.99976 2.69189C5.96105 2.69201 4.19199 3.84248 3.30249 5.53076H4.75952C5.04939 5.53086 5.28394 5.76626 5.28394 6.05615C5.28376 6.34589 5.04928 6.58047 4.75952 6.58057H2.16675C1.87691 6.58057 1.64153 6.34595 1.64136 6.05615V3.13916C1.64136 2.84921 1.8768 2.61377 2.16675 2.61377C2.4567 2.61377 2.69214 2.84921 2.69214 3.13916V4.50049C3.82929 2.77918 5.78081 1.64122 7.99976 1.64111Z" fill="currentColor" />
                  </svg>
                </span>
              </button>}
              {hasSpeedControl && (hasSpeedCatalog || fastTier) && <button type="button"
                className="composer-service-tier-toggle" role={hasSpeedCatalog ? "menuitem" : "menuitemcheckbox"}
                aria-checked={hasSpeedCatalog ? undefined : fastEnabled}
                aria-label={hasSpeedCatalog ? pick(`速度 ${selectedSpeedLabel}`, `Speed ${selectedSpeedLabel}`)
                  : fastEnabled ? pick("启用标准模式", "Enable standard mode") : pick("启用快速模式", "Enable fast mode")}
                title={hasSpeedCatalog ? pick(`速度 ${selectedSpeedLabel}`, `Speed ${selectedSpeedLabel}`) : pick("1.5 倍速度，用量更多", "1.5x speed, more usage")}
                aria-haspopup={hasSpeedCatalog ? "menu" : undefined} aria-expanded={hasSpeedCatalog ? Boolean(speedAnchor) : undefined}
                disabled={serviceTierDisabled} data-speed-control data-state={speedAnchor ? "open" : "closed"}
                onKeyDown={event => {
                  if (!hasSpeedCatalog || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
                  if (event.key === (rtl ? "ArrowLeft" : "ArrowRight")) { event.preventDefault(); event.stopPropagation(); setSpeedAnchor(event.currentTarget); }
                }}
                onClick={event => {
                  if (hasSpeedCatalog) setSpeedAnchor(speedAnchor ? null : event.currentTarget);
                  else onServiceTierSelect?.(fastEnabled ? null : fastTier!.id);
                }}>
                <span className="composer-service-tier-toggle-content" data-fast-mode-enabled={speedEnabled}>
                  <ServiceTierIcon kind={selectedTier && serviceTierIconKind(selectedTier) === "ultrafast" ? "ultrafast" : speedEnabled ? "fast" : "standard"} />
                </span>
              </button>}
            </div>
          </div>
          <div className="composer-effort-motion" data-active={!advanced}>
            {canSlide && <EffortControl key={effortOwner} options={effortOptions} selected={selectedEffort}
              active={!advanced && !effortDisabled} disabled={effortDisabled} onSelect={onEffortSelect} onConfirm={onClose} modelLabel={modelLabel} />}
          </div>
        </div>
      </div>
      <div className="composer-model-view-track" data-active={advanced} aria-hidden={!advanced}
        {...(!advanced ? { inert: "" } : {})}>
        <div ref={advancedRef} className="composer-model-view-panel">
          <div className="composer-model-list-motion" data-active={advanced}>
            <div className="composer-model-options" role="group" aria-label={tr("选择模型")}>
              <div className="composer-model-menu-heading">{tr("选择模型")}</div>
              {modelLoadError && onRetryModels && (
                <div
                  role="alert"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "4px 8px",
                    marginBottom: 4,
                    borderRadius: "var(--radius-sm, 5px)",
                    background: "var(--surface-page)",
                    fontSize: 11,
                    color: "var(--state-danger)",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{modelLoadError}</span>
                  <button
                    type="button"
                    onClick={onRetryModels}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm, 4px)",
                      background: "transparent",
                      color: "var(--text-primary)",
                      fontSize: 11,
                      padding: "1px 6px",
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                  >
                    <RefreshCw size={11} aria-hidden="true" />
                    <span>{tr("重试")}</span>
                  </button>
                </div>
              )}
              {officialAccounts.map(conn => {
                const connModels = conn.models.length > 0 ? conn.models : [{ id: "", name: tr("默认模型"), reasoning_efforts: [] }];
                const isConnActive = Boolean(activeOfficialBinding && activeOfficialBinding.connection_id === conn.id);
                const accountIdentity = conn.auth.label && conn.auth.label !== conn.name ? conn.auth.label : "";
                const quotaChip = formatQuotaInlineChip(conn.quota, quotaMode, tr);
                const quotaTitle = conn.quota?.windows.map(win => {
                  const val = quotaDisplayPercent(win.used_percent, quotaMode);
                  return `${quotaWindowLabel(win, tr)}：${quotaMode === "remaining" ? tr("剩 {pct}%", { pct: val }) : tr("已用 {pct}%", { pct: val })}`;
                }).join(" · ");
                const statusLabel = isConnActive
                  ? (quotaChip && quotaChip.tone !== "normal" ? `${tr("当前生效")} · ${quotaChip.text}` : tr("当前生效"))
                  : (quotaChip ? quotaChip.text : "OK");
                return <div key={conn.id} className="composer-model-official-group composer-model-group">
                  <div className="composer-model-group-header">
                    <span className="composer-model-group-label" title={accountIdentity ? `${conn.name} · ${accountIdentity}` : conn.name}>
                      <OfficialAccountIcon provider={conn.provider} agentId={conn.registry_agent_id} name={conn.name} size={14} />
                      <span>{conn.name}</span>
                      {accountIdentity && <span className="composer-model-group-account">· {accountIdentity}</span>}
                    </span>
                    <span className={isConnActive ? "composer-model-group-status is-active" : "composer-model-group-status is-ok"}
                      data-tone={quotaChip?.tone !== "normal" ? quotaChip?.tone : undefined} title={quotaTitle || undefined}>
                      <span className="composer-model-group-dot" aria-hidden="true" />
                      <span>{statusLabel}</span>
                    </span>
                  </div>
                  {connModels.map(item => {
                    const isOfficialSelected = Boolean(
                      isConnActive
                      && activeOfficialBinding!.model === item.id,
                    );
                    return (
                      <button key={`${conn.id}:${item.id}`} type="button" role="menuitemradio" aria-checked={isOfficialSelected}
                        className="composer-model-option" onClick={() => onOfficialModelSelect?.(conn, item.id)}>
                        <span className="composer-model-option-copy">
                          <span className="composer-model-option-label" title={item.id || conn.name}>
                            {item.name || item.id || tr("默认模型")}
                          </span>
                          {Boolean(item.reasoning_efforts?.length) && (
                            <span className="composer-model-default-description">{item.reasoning_efforts!.join(" · ")}</span>
                          )}
                        </span>
                        <CheckmarkLarge size={16} aria-hidden="true" style={{ visibility: isOfficialSelected ? "visible" : "hidden" }} />
                      </button>
                    );
                  })}
                </div>;
              })}
              {(models.length > 0 || defaultAvailable) && (
                <div className={officialAccounts.length > 0 ? "composer-model-group" : undefined}>
                  {officialAccounts.length > 0 && (
                    <div className="composer-model-group-header">
                      <span className="composer-model-group-label">
                        <SlidersHorizontal size={13} aria-hidden="true" />
                        <span>{tr("API 服务模型")}</span>
                      </span>
                      <span className={!activeOfficialBinding ? "composer-model-group-status is-active" : "composer-model-group-status is-ok"}>
                        <span className="composer-model-group-dot" aria-hidden="true" />
                        <span>{!activeOfficialBinding ? tr("当前生效") : "OK"}</span>
                      </span>
                    </div>
                  )}
                  {defaultAvailable && <button type="button" role="menuitemradio" aria-checked={!activeOfficialBinding && selectionMode === "default"}
                    aria-label={tr("默认")} className="composer-model-option" onClick={() => onModelSelect({ mode: "default" })}>
                    <span className="composer-model-option-copy"><span className="composer-model-option-label">{tr("默认")}</span>
                      <span className="composer-model-default-description">{tr("推荐模型集")}</span></span>
                    <CheckmarkLarge size={16} style={{ visibility: !activeOfficialBinding && selectionMode === "default" ? "visible" : "hidden" }} aria-hidden="true" />
                  </button>}
                  {primaryModels.map(model => {
                    const isApiSelected = !activeOfficialBinding && model === currentModel && selectionMode !== "default";
                    return (
                      <button key={model} type="button" role="menuitemradio"
                        aria-checked={isApiSelected} className="composer-model-option"
                        onClick={() => onModelSelect({ mode: "model", model })}>
                        <span className="composer-model-option-label" title={model}>{formatModelLabel(labels[model] || model)}</span>
                        <CheckmarkLarge size={16} aria-hidden="true" style={{ visibility: isApiSelected ? "visible" : "hidden" }} />
                      </button>
                    );
                  })}
                  {legacyModels.length > 0 && (
                    <div data-testid="composer-legacy-models-group">
                      <button
                        type="button"
                        role="menuitem"
                        aria-expanded={showLegacyModels}
                        className="composer-model-option"
                        onClick={() => setShowLegacyModels((prev) => !prev)}
                        style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          {showLegacyModels ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                          <span>{pick(`旧版模型 (${legacyModels.length})`, `Legacy models (${legacyModels.length})`)}</span>
                        </span>
                      </button>
                      {showLegacyModels && legacyModels.map(model => {
                        const isApiSelected = !activeOfficialBinding && model === currentModel && selectionMode !== "default";
                        return (
                          <button key={model} type="button" role="menuitemradio"
                            aria-checked={isApiSelected} className="composer-model-option"
                            onClick={() => onModelSelect({ mode: "model", model })}>
                            <span className="composer-model-option-label" title={model}>{formatModelLabel(labels[model] || model)}</span>
                            <CheckmarkLarge size={16} aria-hidden="true" style={{ visibility: isApiSelected ? "visible" : "hidden" }} />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              {models.length === 0 && officialAccounts.length === 0 && <div className="composer-menu-empty">{tr("尚未配置模型")}</div>}
              {models.length === 0 && <div className="composer-model-menu-footer">
                <button type="button" role="menuitem" className="composer-model-option" onClick={onConfigure}>{tr("配置模型…")}</button>
              </div>}
            </div>
          </div>
        </div>
      </div>
    </div>
    {speedAnchor && !advanced && <div onKeyDownCapture={event => {
      const rtl = getComputedStyle(speedAnchor).direction === "rtl";
      if (!event.nativeEvent.isComposing && event.keyCode !== 229 && event.key === (rtl ? "ArrowRight" : "ArrowLeft")) {
        event.preventDefault(); event.stopPropagation(); setSpeedAnchor(null); speedAnchor.focus({ preventScroll: true });
      }
    }}>
      <ContextMenu id={speedMenuId} anchor={speedAnchor} side="top" align="start" position={{ x: 0, y: 0 }}
        style={{ width: 233 }} className="composer-service-tier-menu" ariaLabel={pick("速度", "Speed")} focusFirst
        onClose={() => setSpeedAnchor(null)} onEscape={onClose}
        items={speedOptions.map(option => ({ id: option.value ?? "standard", label: option.label, description: option.description,
          disabled: serviceTierDisabled, rightIcon: (selectedTier?.id ?? null) === option.value ? <CheckmarkLarge size={16} /> : undefined,
          onClick: () => { if (!serviceTierDisabled) onServiceTierSelect?.(option.value); } }))} />
    </div>}
  </div>;
  // Original MrQ5.el -> i7gm.s mounts a contents host in document.body.
  // Preserve the existing menu, focus, selection and collision consumers.
  return portaled ? createPortal(<div className="composer-model-controls composer-model-picker"
    data-source-code-theme={sourceThemeStyle ? "true" : undefined} style={{ ...sourceThemeStyle, display: "contents" }}>
    {menu}
  </div>, document.body) : menu;
}

function ServiceTierIcon({ kind }: { kind: "standard" | "fast" | "ultrafast" }) {
  if (kind === "fast") return <BoltFillIcon size={16} aria-hidden="true" />;
  if (kind === "ultrafast") return <svg width={16} height={16} viewBox="-1 -1 22 22" fill="none" aria-hidden="true" data-source-icon="ultrafast-kQ0u">
    <path d="M12.496 1.55042C13.3266 0.810781 14.6664 1.57948 14.3945 2.70277L13.3867 6.86097H18.0634C19.0535 6.86124 19.5922 8.01841 18.955 8.77601L11.248 17.9284C11.0114 18.2091 10.5914 18.2449 10.3105 18.0084C10.0297 17.7718 9.99389 17.3518 10.2304 17.0709L17.7089 8.19105H15.206C15.199 8.46403 15.1069 8.74127 14.9043 8.98206L7.24312 18.0797C6.45061 19.0208 4.92981 18.25 5.21968 17.0543L6.1689 13.1383H1.7607C0.663874 13.1383 0.0668853 11.8562 0.773392 11.0172L8.43453 1.91956C9.22701 0.978906 10.7474 1.74955 10.458 2.94495L9.50874 6.86097H12.0175L12.956 2.98987L12.7773 3.17933C12.5246 3.44588 12.1034 3.45737 11.8369 3.20472C11.5706 2.95204 11.5599 2.53172 11.8125 2.26527L12.4169 1.62659L12.496 1.55042Z" fill="currentColor" />
  </svg>;
  return <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true" data-source-icon="bolt-light-16">
    <path d="M8.3375 1.7125c0.7-0.7 1.9125-0.0375 1.675 0.95l-0.6875 2.8375h3.275c0.975 0 1.5 1.1375 0.875 1.8875l-5.75 6.825c-0.6875 0.8125-1.9875 0.15-1.7375-0.875l0.6875-2.8375h-3.2625c-0.9875 0-1.5125-1.1375-0.8875-1.8875l5.75-6.825 0.0625-0.075zM3.325 9.2875c-0.05 0.0625 0 0.1625 0.0875 0.1625h3.6125c0.5 0 0.8625 0.475 0.75 0.9625l-0.7125 2.9625 5.6125-6.6625c0.05-0.0625 0-0.1625-0.075-0.1625h-3.625c-0.5 0-0.8625-0.475-0.75-0.9625l0.7125-2.9625-5.6125 6.6625z" fill="currentColor" />
  </svg>;
}

function EffortControl({ options, selected, active, disabled = false, onSelect, onConfirm, modelLabel }: {
  options: EffortOption[];
  selected: EffortOption;
  active: boolean;
  disabled?: boolean;
  onSelect: (level: EffortLevel) => void;
  onConfirm: () => void;
  modelLabel: string;
}) {
  const { t: tr } = useI18n();
  const reducedMotion = useAppStore((state) => state.reducedMotion);
  const selectedIndex = options.findIndex((option) => option.id === selected.id);
  const lastIndex = options.length - 1;
  const positionDivisor = Math.max(1, lastIndex);
  const hasSelection = selectedIndex >= 0;
  const selectedRef = useRef(selectedIndex);
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const controlRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const pointer = useRef<{ id: number; element: Element; x: number; y: number;
    trackStart: number; trackWidth: number; thumbOffset: number; fromThumb: boolean } | null>(null);
  const endpointTimer = useRef<number | null>(null);
  const wheel = useRef({ accumulatedDelta: 0, lastEventTime: 0 });
  const [dragValue, setDragValue] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pointerDown, setPointerDown] = useState(false);
  const [thumbHovered, setThumbHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const [endpointLabelsVisible, setEndpointLabelsVisible] = useState(false);
  const [maxBurstKey, setMaxBurstKey] = useState(0);
  const announcementId = useId();
  const instructionsId = useId();
  const thumbActive = pointerDown || thumbHovered;
  const maximum = selected.id === "ultra";
  const progress = useMotionValue(Math.max(0, selectedIndex) / positionDivisor);
  const percent = useTransform(progress, value => 100 * Math.min(1, Math.max(0, value)));
  const thumbLeft = useTransform(percent, effortPosition);
  const fillTransform = useTransform(percent, value => effortRangeTransform(value));
  const effectsTransform = useTransform(percent, value => effortRangeTransform(value, -0.9));
  if (!pointerDown) {
    selectedRef.current = selectedIndex;
  }
  useEffect(() => {
    selectedRef.current = selectedIndex;
    if (!maximum) setMaxBurstKey(0);
  }, [selectedIndex, maximum]);
  useEffect(() => {
    if (!active && pointer.current) {
      endPointer();
    }
  }, [active]);
  useLayoutEffect(() => {
    const target = Math.max(0, dragValue ?? selectedIndex) / positionDivisor;
    if (!active || reducedMotion) {
      progress.jump(target);
      return;
    }
    if (pointerDown && pointer.current?.fromThumb) {
      if (dragging) progress.jump(target);
      return;
    }
    const animation = animate(progress, target, { type: "spring", stiffness: 300, damping: 27, restDelta: 0.0001, restSpeed: 0.001 });
    return () => animation.stop();
  }, [active, reducedMotion, dragValue, selectedIndex, positionDivisor, pointerDown, dragging, progress]);
  const clearEndpointTimer = () => {
    if (endpointTimer.current !== null) window.clearTimeout(endpointTimer.current);
    endpointTimer.current = null;
  };
  const endPointer = () => {
    clearEndpointTimer();
    const interaction = pointer.current;
    pointer.current = null;
    if (interaction?.element.hasPointerCapture(interaction.id)) interaction.element.releasePointerCapture(interaction.id);
    selectedRef.current = selectedIndex;
    setDragValue(null);
    setDragging(false);
    setPointerDown(false);
    setThumbHovered(false);
    setEndpointLabelsVisible(false);
  };
  const selectIndex = (value: number, revealMaximum = false) => {
    if (!active || !Number.isFinite(value) || options.length === 0) return;
    const next = Math.max(0, Math.min(Math.round(value), lastIndex));
    const previous = selectedRef.current;
    if (next === previous) return;
    selectedRef.current = next;
    if (options[next].id === "ultra" && options[previous]?.id !== "ultra" && revealMaximum) setMaxBurstKey(key => key + 1);
    selectRef.current(options[next].id);
  };
  useEffect(() => () => {
    if (endpointTimer.current !== null) window.clearTimeout(endpointTimer.current);
    const interaction = pointer.current;
    if (interaction?.element.hasPointerCapture(interaction.id)) interaction.element.releasePointerCapture(interaction.id);
  }, []);
  useEffect(() => {
    const element = controlRef.current;
    if (!element || !active) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      let delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : -event.deltaY;
      if ("webkitDirectionInvertedFromDevice" in event && event.webkitDirectionInvertedFromDevice === true) delta *= -1;
      delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? delta : 30 * Math.sign(delta);
      if (delta === 0) return;
      const interaction = wheel.current;
      if (event.timeStamp - interaction.lastEventTime > 160 || Math.sign(delta) !== Math.sign(interaction.accumulatedDelta)) interaction.accumulatedDelta = 0;
      interaction.lastEventTime = event.timeStamp;
      interaction.accumulatedDelta += delta;
      if (Math.abs(interaction.accumulatedDelta) < 30) return;
      const direction = Math.sign(interaction.accumulatedDelta);
      interaction.accumulatedDelta -= direction * 30;
      const next = Math.max(0, Math.min(selectedRef.current + direction, lastIndex));
      if (next === selectedRef.current) { interaction.accumulatedDelta = 0; return; }
      selectIndex(next, true);
      endPointer();
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [active, lastIndex]);
  const handleThumbKeyDown = (event: React.KeyboardEvent) => {
    if (!active || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const direction = ["ArrowLeft", "ArrowDown", "PageDown"].includes(event.key) ? -1
      : ["ArrowRight", "ArrowUp", "PageUp"].includes(event.key) ? 1 : 0;
    if (event.key !== "Home" && event.key !== "End" && direction === 0) return;
    event.preventDefault();
    event.stopPropagation();
    setKeyboardFocused(true);
    const multiplier = event.key.startsWith("Page") || event.shiftKey ? 10 : 1;
    selectIndex(event.key === "Home" ? 0 : event.key === "End" ? lastIndex : selectedRef.current + direction * multiplier, true);
  };
  return <div className="composer-effort-control" data-disabled={disabled ? "true" : undefined}>
    <span className="composer-effort-keyboard-announcement" id={announcementId} aria-live="polite" role="status">
      {hasSelection ? tr("{value}，第 {position} 档，共 {total} 档", { value: `${modelLabel} ${selected.label}`, position: selectedIndex + 1, total: options.length }) : `${modelLabel} ${selected.label}`}
    </span>
    <span className="composer-effort-keyboard-announcement" id={instructionsId}>{tr("使用左右箭头调整推理强度")}</span>
    <div ref={controlRef} role="menuitem" tabIndex={active ? 0 : -1} aria-label={tr("推理强度")}
      aria-disabled={!active || undefined} aria-describedby={`${announcementId} ${instructionsId}`}
      aria-keyshortcuts="ArrowLeft ArrowRight" data-reasoning-slider="true" className="composer-effort-keyboard-control"
      onFocus={event => setKeyboardFocused(event.currentTarget.matches(":focus-visible"))}
      onBlur={event => { setKeyboardFocused(false); if (!event.currentTarget.contains(event.relatedTarget)) endPointer(); }}
      onPointerDownCapture={() => setKeyboardFocused(false)}
      onPointerMoveCapture={() => setKeyboardFocused(false)}
      onKeyDown={event => {
        if (!active || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); onConfirm(); return; }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault(); event.stopPropagation(); setKeyboardFocused(true);
        selectIndex(selectedRef.current + (event.key === "ArrowLeft" ? -1 : 1));
      }}>
      <div className="composer-effort-slider" data-keyboard-focused={keyboardFocused}>
        <div ref={rootRef} className="composer-effort-root" data-dragging={dragging} data-highlighted={maximum}
          data-pointer-down={pointerDown} data-endpoint-labels-visible={endpointLabelsVisible} data-reduced-motion={reducedMotion} dir="ltr"
          onClick={event => event.stopPropagation()}
          onPointerDown={event => {
            if (!active || event.button !== 0) return;
            event.preventDefault();
            const root = event.currentTarget;
            const target = event.target as Element;
            const bounds = root.getBoundingClientRect();
            const fromThumb = target === thumbRef.current;
            const inset = 13 * bounds.width / root.offsetWidth;
            const trackStart = bounds.left + inset;
            const trackWidth = bounds.width - 2 * inset;
            if (fromThumb) progress.stop();
            pointer.current = { id: event.pointerId, element: target, x: event.clientX, y: event.clientY,
              trackStart, trackWidth, fromThumb,
              thumbOffset: fromThumb ? event.clientX - trackStart - Math.min(1, Math.max(0, progress.get())) * trackWidth : 0 };
            target.setPointerCapture(event.pointerId);
            thumbRef.current?.focus({ preventScroll: true });
            setPointerDown(true); setDragging(false); setEndpointLabelsVisible(false);
            clearEndpointTimer();
            endpointTimer.current = window.setTimeout(() => { endpointTimer.current = null; setEndpointLabelsVisible(true); }, 150);
            if (!fromThumb) selectIndex((event.clientX - trackStart) / trackWidth * lastIndex, true);
          }}
          onPointerMove={event => {
            const interaction = pointer.current;
            if (!active || event.buttons === 0 || !interaction) return;
            event.preventDefault(); event.stopPropagation();
            if (!interaction.element.hasPointerCapture(event.pointerId)) return;
            if ((event.clientX - interaction.x) ** 2 + (event.clientY - interaction.y) ** 2 >= 16) {
              clearEndpointTimer(); setEndpointLabelsVisible(true);
            }
            setDragging(true);
            const value = interaction.fromThumb
              ? Math.max(0, Math.min((event.clientX - interaction.trackStart - interaction.thumbOffset) / interaction.trackWidth * lastIndex, lastIndex))
              : Math.max(0, Math.min((event.clientX - interaction.trackStart) / interaction.trackWidth * lastIndex, lastIndex));
            if (interaction.fromThumb) setDragValue(value);
            selectIndex(value, true);
          }}
          onPointerUp={endPointer} onPointerCancel={endPointer} onLostPointerCapture={endPointer}>
          <div className="composer-effort-track" aria-hidden="true">
            <motion.span className="composer-effort-fill" style={{ transform: fillTransform, visibility: hasSelection ? undefined : "hidden" }}>
              <AnimatePresence initial={false}>
                {maximum && <motion.span className="composer-effort-max-effects" key="maximum" style={{ transform: effectsTransform }}
                  initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                  transition={reducedMotion ? { duration: 0 } : { duration: 0.3, ease: [0.23, 1, 0.32, 1] }}>
                  <EffortMaximumFill active={active} reducedMotion={reducedMotion} reveal={!reducedMotion && maxBurstKey > 0} />
                  {!reducedMotion && <motion.span className="composer-effort-particle-transition"
                    initial={{ opacity: 0, x: 0 }} animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: 0.15, duration: 0.35, ease: [0.42, 0, 0.58, 1] }}>
                    <EffortTrackParticles active={active} />
                  </motion.span>}
                </motion.span>}
              </AnimatePresence>
            </motion.span>
            <div className="composer-effort-tick-rail">
              {options.map((option, index) => <span key={option.id} className="composer-effort-dot" data-selected={index <= selectedIndex}
                style={{ left: effortPosition(index / positionDivisor * 100) }} />)}
            </div>
          </div>
          <div className="composer-effort-thumb-rail" aria-hidden="true" style={{ visibility: hasSelection ? undefined : "hidden" }}>
            <motion.span ref={thumbRef} role="slider" aria-hidden="true" tabIndex={-1} className="composer-effort-thumb composer-effort-thumb-input"
              aria-label={tr("推理强度")} aria-disabled={!active || undefined} aria-valuemin={0} aria-valuemax={lastIndex} aria-valuenow={hasSelection ? selectedIndex : undefined}
              aria-valuetext={selected.label} style={{ left: thumbLeft }} onKeyDown={handleThumbKeyDown}
              onBlur={endPointer} onPointerMove={() => { if (active) setThumbHovered(true); }} onPointerLeave={() => setThumbHovered(false)}>
              {maximum && maxBurstKey > 0 && !reducedMotion && <span className="composer-effort-max-burst"><EffortBurst key={maxBurstKey} /></span>}
              <span className="composer-effort-thumb-spring" style={{ scale: !reducedMotion && thumbActive ? 32 / 28 : 1 }}>
                <span className="composer-effort-thumb-surface" />
              </span>
            </motion.span>
          </div>
        </div>
      </div>
    </div>
  </div>;
}

function effortPosition(percent: number) {
  return `calc(${percent}% + ${13 - percent / 50 * 13}px)`;
}

function effortRangeTransform(percent: number, multiplier = 1) {
  return `translateX(calc(${(percent - 100) * multiplier}% + ${(13 - percent / 50 * 13) * multiplier}px))`;
}
