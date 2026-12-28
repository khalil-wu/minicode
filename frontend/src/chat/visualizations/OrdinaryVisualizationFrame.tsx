import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "../../lib/codex-source-icons";
import { AlertTriangle, Check, Copy, Download, Image as ImageIcon } from "../../lib/icons";
import { copyText } from "../../lib/clipboard";
import { pushToast } from "../../overlays/ToastContainer";
import { VisualizationFrameController, type VisualizationDashboardOptions, type VisualizationFrameOptions } from "./visualization-controller";
import { VisualizationConfirmationController } from "./visualization-confirmation";
import { placeVisualizationFullscreen } from "./visualization-fullscreen";
import type { OrdinaryVisualizationFrameRecord, OrdinaryVisualizationRegistry } from "./visualization-registry";
import { VisualizationRepairController } from "./visualization-repair";
import { visualizationLoadingHeight, visualizationPaintGutter } from "./visualization-layout";
import { VisualizationConfirmationDialog } from "./VisualizationConfirmationDialog";
import { VisualizationFullscreenPreview } from "./VisualizationFullscreenPreview";
import { VisualizationLoading } from "./VisualizationLoading";
import { VisualizationExpandIcon } from "./VisualizationSourceIcons";

const subscribeWithoutExternalLinkDialog = () => () => {};
const externalLinkDialogAbsent = () => false;

async function rasterizeVisualizationToPng(fragment: string, width: number, height: number): Promise<Blob | null> {
  if (typeof document === "undefined") return null;
  const w = Math.max(320, Math.min(2400, Math.round(width || 800)));
  const h = Math.max(180, Math.min(2400, Math.round(height || 480)));
  const svgMatch = /<svg\b[\s\S]*?<\/svg>/i.exec(fragment);
  let svgMarkup = svgMatch?.[0] ?? "";
  if (svgMarkup) {
    if (!/\bxmlns=/.test(svgMarkup)) {
      svgMarkup = svgMarkup.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
  } else {
    const escaped = fragment.replace(/<\/script/gi, "<\\/script");
    svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${w}px;height:${h}px;background:#ffffff;color:#111111;font-family:sans-serif;overflow:hidden;">${escaped}</div></foreignObject></svg>`;
  }
  const svgBlob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(svgBlob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Failed to decode visualization image"));
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, w, h);
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function visualizationDownloadFilename(file: string): string {
  const base = file.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "visualization.html";
  return /\.[a-z0-9]{1,8}$/i.test(base) ? base : `${base}.html`;
}

export function canReloadVisualizationFailure(failure: unknown) {
  return failure == null
    || (failure as Error).name === "VisualizationRendererStopped"
    || (failure as Error).name === "TimeoutError";
}

function mergeDashboardOptions(
  dashboard?: VisualizationDashboardOptions,
): VisualizationDashboardOptions {
  if (!dashboard) return {};
  const merged: VisualizationDashboardOptions = {};
  for (const [key, value] of Object.entries(dashboard) as [keyof VisualizationDashboardOptions, unknown][]) {
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

/** EvBl's unavailable/loaded key keeps document replacement separate from anchor moves. */
export function OrdinaryVisualizationFrame({ record, registry, isActive, dashboard }: {
  record: OrdinaryVisualizationFrameRecord; registry: OrdinaryVisualizationRegistry; isActive: boolean;
  dashboard?: VisualizationDashboardOptions;
}) {
  return record.fragment === null ? <UnavailableVisualizationFrame record={record} isActive={isActive} />
    : <LoadedVisualizationFrame record={record} registry={registry} isActive={isActive} dashboard={dashboard} />;
}

function LoadedVisualizationFrame({ record, registry, isActive, dashboard }: {
  record: OrdinaryVisualizationFrameRecord; registry: OrdinaryVisualizationRegistry; isActive: boolean;
  dashboard?: VisualizationDashboardOptions;
}) {
  const outer = useRef<HTMLDivElement>(null);
  const [controller, setController] = useState<VisualizationFrameController | null>(null);
  const latest = useRef(record);
  const latestDashboard = useRef(dashboard);
  const active = useRef(isActive);
  useLayoutEffect(() => { latest.current = record; }, [record]);
  useLayoutEffect(() => { latestDashboard.current = dashboard; }, [dashboard]);
  useLayoutEffect(() => { active.current = isActive; return () => { active.current = false; }; }, [isActive]);
  useLayoutEffect(() => {
    const current = latest.current;
    const cached = registry.getHeight(current.heightCacheKey);
    const same = cached?.fragmentData.deref()?.contents === current.fragment;
    const instance = new VisualizationFrameController({ ...current, ...mergeDashboardOptions(latestDashboard.current),
      fragment: current.fragment!,
      stateIdentity: current.stateIdentity!, isActive: active.current,
      onInlineHeightCached: (height, width) => registry.setHeight(current.sandboxId, current.fragmentData!, height, width) },
    current.sandboxId, same && cached !== null ? { fragment: current.fragment!, height: cached.height, width: cached.width } : undefined);
    outer.current!.appendChild(instance.container);
    setController(instance);
    void instance.start();
    return () => instance.dispose();
  }, [registry, record.sandboxId]);
  return <div ref={outer} className="mc-visualization-frame" style={{ ...record.presentation.chromeVariables,
    height: (record.loadingHeight ?? visualizationLoadingHeight) + visualizationPaintGutter } as CSSProperties}>
    {controller !== null ? <MountedVisualizationFrame record={record} registry={registry} isActive={isActive}
      controller={controller} outer={outer} dashboard={dashboard} /> : null}
  </div>;
}

function MountedVisualizationFrame({ record, registry, isActive, controller, outer, dashboard }: {
  record: OrdinaryVisualizationFrameRecord; registry: OrdinaryVisualizationRegistry; isActive: boolean;
  controller: VisualizationFrameController; outer: RefObject<HTMLDivElement>;
  dashboard?: VisualizationDashboardOptions;
}) {
  const latest = useRef(record);
  useLayoutEffect(() => { latest.current = record; }, [record]);
  const registryIds = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const fullscreenRequest = useSyncExternalStore(registry.subscribe, registry.getFullscreenRequest, registry.getFullscreenRequest);
  const siblings = useMemo(() => registry.listSiblings(record.sandboxId), [registry, record.sandboxId, registryIds]);
  const siblingIndex = siblings.indexOf(record.sandboxId);
  const navigatePreview = useCallback((direction: "previous" | "next") => {
    const currentSiblings = registry.listSiblings(record.sandboxId);
    if (currentSiblings.length <= 1) return;
    const idx = currentSiblings.indexOf(record.sandboxId);
    if (idx < 0) return;
    const nextIdx = direction === "previous"
      ? (idx - 1 + currentSiblings.length) % currentSiblings.length
      : (idx + 1) % currentSiblings.length;
    const targetId = currentSiblings[nextIdx];
    if (targetId && targetId !== record.sandboxId) {
      controller.setDisplayMode("inline");
      registry.requestFullscreen(targetId);
    }
  }, [controller, record.sandboxId, registry]);
  const options = useMemo<VisualizationFrameOptions>(() => ({ ...record,
    ...mergeDashboardOptions(dashboard),
    fragment: record.fragment!,
    stateIdentity: record.stateIdentity!, isActive,
    onPreviewNavigate: navigatePreview,
    onInlineHeightCached: (height, width) => {
      registry.setHeight(record.sandboxId, record.fragmentData!, height, width);
    } }), [record, dashboard, registry, isActive, navigatePreview]);
  const frame = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const confirmation = useSyncExternalStore(controller.confirmation.subscribe, controller.confirmation.getSnapshot,
    controller.confirmation.getSnapshot);
  const externalLinkDialog = record.presentation.externalLinkDialog;
  const externalLinkOpen = useSyncExternalStore(externalLinkDialog?.subscribe ?? subscribeWithoutExternalLinkDialog,
    externalLinkDialog?.getSnapshot ?? externalLinkDialogAbsent, externalLinkDialog?.getSnapshot ?? externalLinkDialogAbsent);
  const actions = useRef<HTMLDivElement>(null);
  const [placeholder, setPlaceholder] = useState<HTMLDivElement | null>(null);
  const [actionHover, setActionHover] = useState(false);
  const [actionFocus, setActionFocus] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [warningDetailsOpen, setWarningDetailsOpen] = useState(false);
  const [tweaksExpanded, setTweaksExpanded] = useState(true);
  const [applyingTweaks, setApplyingTweaks] = useState(false);
  const lastHandledFullscreenSeqRef = useRef(0);
  const fullscreen = frame.displayMode === "fullscreen";
  useEffect(() => {
    if (!fullscreenRequest || fullscreenRequest.sequence <= lastHandledFullscreenSeqRef.current) return;
    if (fullscreenRequest.sandboxId === record.sandboxId) {
      lastHandledFullscreenSeqRef.current = fullscreenRequest.sequence;
      controller.setDisplayMode("fullscreen");
    }
  }, [controller, fullscreenRequest, record.sandboxId]);
  const repair = useMemo(() => new VisualizationRepairController({ confirmation: controller.confirmation,
    signal: () => controller.lifetime.signal, prompt: (file, error) => latest.current.presentation.labels.fixPrompt(file, error),
    sender: () => latest.current.presentation.sendRepair, sent: controller.dismissErrorIf,
    diagnostic: (operation, error) => latest.current.diagnostic(operation, error) }), [controller]);
  useLayoutEffect(() => controller.update(options), [controller, options]);
  useLayoutEffect(() => {
    outer.current!.style.height = `${frame.height + visualizationPaintGutter}px`;
  }, [outer, record, frame.height]);
  useLayoutEffect(() => {
    if (!fullscreen || confirmation !== null || externalLinkOpen || placeholder === null || !placeholder.isConnected) return;
    return placeVisualizationFullscreen(controller.container, placeholder);
  }, [controller, fullscreen, confirmation, externalLinkOpen, placeholder]);
  useLayoutEffect(() => {
    controller.container.dataset.fullscreen = String(fullscreen);
  }, [controller, fullscreen]);
  const labels = record.presentation.labels;
  const handleCopyCode = useCallback(async () => {
    const source = record.fragment ?? "";
    if (!source) return;
    const ok = await copyText(source, labels.copy ?? "Copy code");
    if (ok) {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1500);
    }
  }, [labels.copy, record.fragment]);
  const handleCopyAsImage = useCallback(async () => {
    const source = record.fragment ?? "";
    if (!source) return;
    const pngBlob = await rasterizeVisualizationToPng(source, frame.measuredWidth ?? frame.width, frame.height);
    if (pngBlob && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
        pushToast(labels.copyAsImageSuccess ?? "Copied visualization as image", "success");
        return;
      } catch {
        // Fall through to text fallback.
      }
    }
    const fallbackCopied = await copyText(source, labels.copy ?? "Copy code");
    if (!fallbackCopied) {
      pushToast(labels.copyAsImageFailed ?? "Could not copy visualization as image", "error");
    }
  }, [frame.height, frame.measuredWidth, frame.width, labels.copy, labels.copyAsImageFailed, labels.copyAsImageSuccess, record.fragment]);
  const handleDownload = useCallback(async () => {
    const source = record.fragment ?? "";
    if (!source) return;
    const filename = visualizationDownloadFilename(record.file);
    const mime = filename.toLowerCase().endsWith(".svg") ? "image/svg+xml;charset=utf-8" : "text/html;charset=utf-8";
    try {
      await record.download(new Blob([source], { type: mime }), filename);
    } catch (error) {
      record.diagnostic("visualization_download.failed", error);
      pushToast(error instanceof Error ? error.message : "Download failed", "error");
    }
  }, [record]);
  const handleApplyTweaks = useCallback(async () => {
    if (applyingTweaks) return;
    setApplyingTweaks(true);
    try {
      await controller.applyDesignTweaks();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setApplyingTweaks(false);
    }
  }, [applyingTweaks, controller]);
  const canRepair = record.allowInteractions && !record.isStreaming && isActive && record.presentation.sendRepair !== null;
  const visible = frame.hovering || frame.touch || actionHover || actionFocus;
  const style = record.presentation.chromeVariables as CSSProperties;
  const enabledTweakCount = frame.designTweaks.filter(item => item.enabled).length;
  return <>
      {frame.ready && record.variant === "inline" ? <div ref={actions} hidden={!isActive || fullscreen}
        className="mc-visualization-content-bounds" data-visualization-content-bounds="true">
        <div className="mc-visualization-inline-actions" data-visible={visible} data-block-actions="true"
          data-testid="visualization-inline-toolbar"
          onPointerEnter={() => setActionHover(true)} onPointerLeave={() => setActionHover(false)}
          onFocusCapture={() => setActionFocus(true)} onBlurCapture={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setActionFocus(false);
          }}>
          <button type="button" className="mc-visualization-expand"
            aria-label={copiedCode ? (labels.copied ?? "Copied") : (labels.copy ?? "Copy code")}
            title={copiedCode ? (labels.copied ?? "Copied") : (labels.copy ?? "Copy code")}
            onPointerDown={event => event.stopPropagation()}
            onClick={() => void handleCopyCode()}>
            {copiedCode ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
          </button>
          <button type="button" className="mc-visualization-expand"
            aria-label={labels.copyAsImage ?? "Copy as image"}
            title={labels.copyAsImage ?? "Copy as image"}
            onPointerDown={event => event.stopPropagation()}
            onClick={() => void handleCopyAsImage()}>
            <ImageIcon size={15} aria-hidden="true" />
          </button>
          <button type="button" className="mc-visualization-expand"
            aria-label={labels.download ?? "Download"}
            title={labels.download ?? "Download"}
            onPointerDown={event => event.stopPropagation()}
            onClick={() => void handleDownload()}>
            <Download size={15} aria-hidden="true" />
          </button>
          {controller.canExpand ? <button type="button" className="mc-visualization-expand" aria-label={labels.expand}
            title={labels.expand} aria-haspopup="dialog" aria-expanded={fullscreen}
            onPointerDown={event => event.stopPropagation()}
            onClick={() => controller.setDisplayMode("fullscreen")}><VisualizationExpandIcon /></button> : null}
        </div>
      </div> : null}
    {createPortal(<>
      {frame.status === "pending" ? <VisualizationLoading variant={record.variant} theme={record.theme}
        labels={labels} overlay /> : null}
      {frame.error != null ? <VisualizationError record={record} failure={frame.error}
        onDismiss={() => controller.dismissErrorIf(frame.error)}
        onReload={canReloadVisualizationFailure(frame.error) ? controller.reload : undefined}
        onFix={canRepair ? () => { void repair.request(frame.error as Error, record.file); } : undefined} /> : null}
      {frame.runtimeWarnings.length > 0 && frame.error == null ? (
        <div className="mc-visualization-warning-bounds" data-testid="visualization-runtime-warning">
          <div className="mc-visualization-warning-alert" role="status">
            <div className="mc-visualization-error-row">
              <div className="mc-visualization-error-content">
                <AlertTriangle size={15} aria-hidden="true" />
                <div className="mc-visualization-error-text">
                  <span>{labels.runtimeWarning ?? "Runtime warning"}: {frame.runtimeWarnings[frame.runtimeWarnings.length - 1].message}</span>
                  {warningDetailsOpen && (
                    <pre className="mc-visualization-warning-details">
                      {frame.runtimeWarnings.map(w => w.detail ? `${w.message}\n${w.detail}` : w.message).join("\n---\n")}
                    </pre>
                  )}
                </div>
              </div>
              <button type="button" className="mc-visualization-error-action"
                aria-expanded={warningDetailsOpen}
                onClick={() => setWarningDetailsOpen(v => !v)}>
                {warningDetailsOpen ? (labels.hideDetails ?? "Hide details") : (labels.viewDetails ?? "View details")}
              </button>
              <button type="button" className="mc-visualization-error-close" aria-label={labels.close}
                onClick={() => controller.dismissRuntimeWarning()}><X size={16} /></button>
            </div>
          </div>
        </div>
      ) : null}
      {frame.designTweaks.length > 0 ? (
        <div className="mc-visualization-tweak-bar" data-testid="visualization-design-tweak-bar">
          <div className="mc-visualization-tweak-header">
            <button type="button" className="mc-visualization-tweak-toggle" aria-expanded={tweaksExpanded}
              onClick={() => setTweaksExpanded(v => !v)}>
              {labels.designTweaksTitle ?? "Design tweaks"} ({enabledTweakCount}/{frame.designTweaks.length})
            </button>
            <div className="mc-visualization-tweak-actions">
              <button type="button" className="mc-visualization-error-action" onClick={() => controller.clearDesignTweaks()}>
                {labels.clearChanges ?? "Clear"}
              </button>
              <button type="button" className="mc-visualization-action mc-visualization-action-primary"
                disabled={enabledTweakCount === 0 || applyingTweaks || !canRepair}
                onClick={() => void handleApplyTweaks()}>
                {labels.annotationApplyChanges ?? "Apply changes"}
              </button>
            </div>
          </div>
          {tweaksExpanded && (
            <ul className="mc-visualization-tweak-list">
              {frame.designTweaks.map(item => (
                <li key={item.id} className="mc-visualization-tweak-item">
                  <label>
                    <input type="checkbox" checked={item.enabled} onChange={() => controller.toggleDesignTweak(item.id)} />
                    <span>{item.label}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </>, controller.container)}
    {fullscreen ? <VisualizationFullscreenPreview height={(frame.fullscreenHeight ?? frame.height) + visualizationPaintGutter}
      windowZoom={record.windowZoom} labels={labels} style={style}
      windowChrome={record.presentation.windowChrome}
      suspended={confirmation !== null || externalLinkOpen} onPlaceholder={setPlaceholder}
      onCopyCode={() => void handleCopyCode()}
      onCopyAsImage={() => void handleCopyAsImage()}
      onDownload={() => void handleDownload()}
      carouselIndex={siblingIndex >= 0 ? siblingIndex : 0}
      carouselTotal={siblings.length}
      onPrevious={siblings.length > 1 ? () => navigatePreview("previous") : undefined}
      onNext={siblings.length > 1 ? () => navigatePreview("next") : undefined}
      onOpenFocus={controller.focus} onCloseFocus={() => {
        actions.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')?.focus();
      }} onClose={() => controller.setDisplayMode("inline")} /> : null}
    <VisualizationConfirmationDialog controller={controller.confirmation} windowZoom={record.windowZoom}
      labels={labels} style={style} promptCodec={record.presentation.promptCodec} />
  </>;
}

function UnavailableVisualizationFrame({ record, isActive }: { record: OrdinaryVisualizationFrameRecord; isActive: boolean }) {
  const latest = useRef(record);
  const reported = useRef(false);
  useLayoutEffect(() => { latest.current = record; }, [record]);
  const readFailure = useMemo(
    () => record.readError ?? Error("Inline visualization file exceeds the 5 MB limit"),
    [record.readError],
  );
  const [failure, setFailure] = useState<unknown>(readFailure);
  useLayoutEffect(() => {
    setFailure(readFailure);
    reported.current = false;
  }, [readFailure]);
  const [confirmation] = useState(() => new VisualizationConfirmationController());
  const lifetime = useRef<AbortController | null>(null);
  const [repair] = useState(() => new VisualizationRepairController({ confirmation, signal: () => lifetime.current!.signal,
    prompt: (file, error) => latest.current.presentation.labels.fixPrompt(file, error),
    sender: () => latest.current.presentation.sendRepair,
    sent: error => setFailure((current: unknown) => current === error ? null : current),
    diagnostic: (operation, error) => latest.current.diagnostic(operation, error) }));
  useEffect(() => {
    if (isActive && failure !== null && !reported.current) {
      reported.current = true; record.diagnostic("visualization_source.failed", failure);
    }
  }, [record, failure, isActive]);
  useLayoutEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    return () => { scope.abort(); confirmation.cancel(); };
  }, [confirmation]);
  useLayoutEffect(() => { if (!isActive) confirmation.cancel(); }, [confirmation, isActive]);
  const canRepair = record.allowInteractions && !record.isStreaming && isActive && record.presentation.sendRepair !== null;
  const onReload = record.readError != null ? record.onRetryRead : undefined;
  const style = record.presentation.chromeVariables as CSSProperties;
  return <>
    <div className="mc-visualization-frame" style={{ ...style, height: (record.loadingHeight ?? visualizationLoadingHeight) + visualizationPaintGutter }}>
      <div className="mc-visualization-document" role="group">
        {failure !== null ? <VisualizationError record={record} failure={failure} onDismiss={() => setFailure(null)}
          onReload={onReload}
          onFix={canRepair ? () => { void repair.request(failure as Error, record.file); } : undefined} /> : null}
      </div>
    </div>
    <VisualizationConfirmationDialog controller={confirmation} windowZoom={record.windowZoom}
      labels={record.presentation.labels} style={style} promptCodec={record.presentation.promptCodec} />
  </>;
}

function VisualizationError({ record, failure: _failure, onDismiss, onReload, onFix }: {
  record: OrdinaryVisualizationFrameRecord; failure: unknown; onDismiss: () => void;
  onReload?: () => void; onFix?: () => void;
}) {
  return <div className="mc-visualization-error-bounds"><div className="mc-visualization-error-alert" role="alert">
    <div className="mc-visualization-error-row"><div className="mc-visualization-error-content">
      <div className="mc-visualization-error-text">{record.presentation.labels.error}</div>
    </div><button type="button" className="mc-visualization-error-close" aria-label={record.presentation.labels.close}
      onClick={onDismiss}><X size={16} /></button></div>
    {onReload !== undefined || onFix !== undefined ? <div className="mc-visualization-error-actions"><button type="button"
      className="mc-visualization-error-action" onClick={onReload ?? onFix}>
      {onReload !== undefined ? record.presentation.labels.reload : record.presentation.labels.fix}
    </button></div> : null}
  </div></div>;
}
