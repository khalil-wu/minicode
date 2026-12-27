import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { desktop, type DesktopWindowState, type MiniCodeDesktop } from "../../desktop/runtime";
import { useI18n } from "../../i18n";
import { showConfirm } from "../../overlays/DialogService";
import { pushToast } from "../../overlays/ToastContainer";
import { useAppStore } from "../../stores";
import { usePanelVisible } from "../../shell/panelVisibility";
import { OrdinaryVisualizationRegistry } from "./visualization-registry";
import { VisualizationSourceCache } from "./visualization-source-cache";
import { VisualizationThreadFramesHost } from "./VisualizationThreadFramesHost";
import { visualizationThreadStatus } from "./visualization-production-owner";
import type { resolveOrdinaryVisualizationAppearance } from "./visualization-appearance-owner";
import { nativeVisualizationLabelsForLocale } from "./visualization-labels";
import type { VisualizationDashboardOptions, VisualizationDesktopService, VisualizationFrameOptions } from "./visualization-controller";
import type { OrdinaryVisualizationPresentation, VisualizationExternalLinkDialogBinding, VisualizationWindowChrome } from "./visualization-presentation";
import type { NativeVisualizationAppearance } from "./visualization-theme";
import type { VisualizationSandboxPrewarm } from "./visualization-prewarm";

function createExternalLinkDialogController(): {
  binding: VisualizationExternalLinkDialogBinding;
  enter: () => void;
  leave: () => void;
} {
  let openCount = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of Array.from(listeners)) listener();
  };
  return {
    binding: {
      getSnapshot: () => openCount > 0,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    enter: () => {
      openCount += 1;
      if (openCount === 1) notify();
    },
    leave: () => {
      openCount = Math.max(0, openCount - 1);
      if (openCount === 0) notify();
    },
  };
}

function parseSafeExternalHttpUrl(href: string): URL | null {
  try {
    const parsed = new URL(href);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed;
    return null;
  } catch {
    return null;
  }
}

export interface OrdinaryVisualizationRuntime {
  active: boolean;
  registry: OrdinaryVisualizationRegistry;
  sourceCache: VisualizationSourceCache;
  nativeDesktop: MiniCodeDesktop | null;
  sandbox: VisualizationDesktopService | null;
  prewarm: VisualizationSandboxPrewarm | null;
  appearance: NativeVisualizationAppearance | null;
  presentation: Omit<OrdinaryVisualizationPresentation, "sendRepair"> | null;
  locale: string;
  windowZoom: number | null;
  loadError: unknown;
  openExternal: VisualizationFrameOptions["openExternal"];
  download: VisualizationFrameOptions["download"];
  diagnostic: VisualizationFrameOptions["diagnostic"];
  securityViolation: VisualizationFrameOptions["securityViolation"];
}

type SurfaceOwner = {
  id: string;
  threadId: string | null;
  active: boolean;
  readOnly: boolean;
  dashboard?: VisualizationDashboardOptions;
};
const RuntimeContext = createContext<OrdinaryVisualizationRuntime | null>(null);
const SurfaceContext = createContext<SurfaceOwner | null>(null);
const diagnostic: VisualizationFrameOptions["diagnostic"] = (operation, error) => console.error(operation, error);
const securityViolation: VisualizationFrameOptions["securityViolation"] = payload => console.error("visualization_sandbox.security_violation", payload);

type WindowControlsOverlay = EventTarget & { visible: boolean; getTitlebarAreaRect: () => DOMRect };
function windowChrome(nativeDesktop: MiniCodeDesktop, state: DesktopWindowState): VisualizationWindowChrome {
  const platform = nativeDesktop.platformInfo.platform;
  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay;
  const rectangle = !state.isFullScreen && overlay?.visible ? overlay.getTitlebarAreaRect() : null;
  const rightInset = rectangle === null ? 0 : Math.max(0, Math.round(window.innerWidth - (rectangle.x + rectangle.width)));
  return {
    platform: platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "other",
    rightWindowControls: rightInset > 0,
    compactWindow: document.documentElement.classList.contains("compact-window") || document.body.classList.contains("compact-window"),
  };
}

/** One stable owner per renderer window keeps retained roots outside virtual rows. */
export function OrdinaryVisualizationProvider({ active = true, children }: { active?: boolean; children: ReactNode }) {
  const [owners] = useState(() => ({
    registry: new OrdinaryVisualizationRegistry(),
    sourceCache: new VisualizationSourceCache(),
    nativeDesktop: desktop() ?? null,
    externalLinkDialog: createExternalLinkDialogController(),
  }));
  const [sandbox, setSandbox] = useState<VisualizationDesktopService | null>(null);
  const [windowState, setWindowState] = useState<{ state: DesktopWindowState; chrome: VisualizationWindowChrome } | null>(null);
  const [appearance, setAppearance] = useState<ReturnType<typeof resolveOrdinaryVisualizationAppearance> | null>(null);
  const [presentationRuntime, setPresentationRuntime] = useState<typeof import("./visualization-presentation-runtime") | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const prewarmContainer = useRef<HTMLDivElement>(null);
  const requested = useSyncExternalStore(owners.registry.subscribe, owners.registry.shouldPrefetch, owners.registry.shouldPrefetch);
  const { locale, t: tr } = useI18n();
  const variant = useAppStore(state => state.resolvedTheme);
  const colors = useAppStore(state => state.appearanceColors[state.resolvedTheme]);
  const selection = useAppStore(state => state.appearanceThemes[state.resolvedTheme]);
  const textScale = useAppStore(state => state.textScale);
  const pointerCursors = useAppStore(state => state.pointerCursors);
  const nativeDesktop = owners.nativeDesktop;
  const prewarm = useMemo(() => sandbox === null || presentationRuntime === null ? null
    : new presentationRuntime.VisualizationSandboxPrewarm(sandbox, diagnostic), [sandbox, presentationRuntime]);

  useEffect(() => {
    if (!requested) return;
    let attached = true;
    void import("./visualization-presentation-runtime").then(module => {
      if (attached) setPresentationRuntime(module);
    }, error => { if (attached) setLoadError(() => error); });
    return () => { attached = false; };
  }, [requested]);

  useEffect(() => {
    const service = nativeDesktop?.visualizationSandbox;
    if (service == null) return;
    let attached = true;
    void service.registration().then(registration => {
      if (attached && registration.messagePorts && registration.ordinaryVisualization) {
        const mcpAppSandbox = nativeDesktop?.mcpAppSandbox;
        const copyChart = mcpAppSandbox?.copyDashboardChart;
        const setLifecycle = (service as { setLifecycle?: VisualizationDesktopService["setLifecycle"] }).setLifecycle;
        setSandbox(typeof copyChart === "function" || typeof setLifecycle === "function" ? {
          prepare: request => service.prepare(request),
          release: id => service.release(id),
          consumeUserGesture: identity => service.consumeUserGesture(identity),
          ...(typeof copyChart === "function"
            ? { copyDashboardChart: (identity, bytes) => copyChart.call(mcpAppSandbox, identity, bytes) }
            : {}),
          ...(typeof setLifecycle === "function"
            ? { setLifecycle: (id, state) => setLifecycle.call(service, id, state) }
            : {}),
        } : service);
      }
    }, error => diagnostic("visualization_sandbox.registration_failed", error));
    return () => { attached = false; };
  }, [nativeDesktop]);

  useEffect(() => {
    if (nativeDesktop === null) return;
    let attached = true;
    let revision = 0;
    const publish = (state: DesktopWindowState) => {
      if (attached) setWindowState({ state, chrome: windowChrome(nativeDesktop, state) });
    };
    const unsubscribe = nativeDesktop.windowControls.onStateChanged(state => { revision += 1; publish(state); });
    const readRevision = revision;
    void nativeDesktop.windowControls.getState().then(state => {
      if (revision === readRevision) publish(state);
    }, error => diagnostic("visualization_window.state_failed", error));
    const updateChrome = () => setWindowState(current => current === null ? null
      : { ...current, chrome: windowChrome(nativeDesktop, current.state) });
    const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay;
    overlay?.addEventListener("geometrychange", updateChrome);
    window.addEventListener("resize", updateChrome);
    const observer = new MutationObserver(updateChrome);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    return () => {
      attached = false; unsubscribe(); observer.disconnect();
      overlay?.removeEventListener("geometrychange", updateChrome);
      window.removeEventListener("resize", updateChrome);
    };
  }, [nativeDesktop]);

  useLayoutEffect(() => {
    if (!active || !requested || prewarm === null || prewarmContainer.current === null) return;
    prewarmContainer.current.inert = true;
    const stop = prewarm.start(prewarmContainer.current, locale);
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, [active, requested, prewarm, locale]);

  useLayoutEffect(() => {
    if (nativeDesktop === null || presentationRuntime === null) return;
    setAppearance(presentationRuntime.resolveOrdinaryVisualizationAppearance({ variant, colors, selection, textScale, pointerCursors }));
  }, [nativeDesktop, presentationRuntime, variant, colors, selection, textScale, pointerCursors]);

  const confirmAndOpenExternal = useCallback(async (href: string): Promise<boolean> => {
    if (nativeDesktop === null) return false;
    const parsed = parseSafeExternalHttpUrl(href);
    if (!parsed) {
      pushToast(tr("仅支持打开 http 或 https 外部链接"), "warning");
      return false;
    }
    owners.externalLinkDialog.enter();
    try {
      const confirmed = await showConfirm({
        title: tr("打开外部链接？"),
        message: tr("即将使用默认浏览器打开以下链接，请确认地址可信：\n{url}", { url: parsed.href }),
        confirmLabel: tr("打开"),
        cancelLabel: tr("取消"),
      });
      if (!confirmed) return false;
      const result = await nativeDesktop.openExternal(parsed.href);
      return result !== false;
    } catch (error) {
      diagnostic("visualization_link.open_failed", error);
      return false;
    } finally {
      owners.externalLinkDialog.leave();
    }
  }, [nativeDesktop, owners.externalLinkDialog, tr]);

  const openExternal = useMemo<VisualizationFrameOptions["openExternal"]>(() => href => {
    void confirmAndOpenExternal(href);
  }, [confirmAndOpenExternal]);
  const download = useMemo<VisualizationFrameOptions["download"]>(() => async (blob, name) => {
    const labels = nativeVisualizationLabelsForLocale(locale);
    if (nativeDesktop && typeof nativeDesktop.saveFile === "function") {
      await nativeDesktop.saveFile(name, new Uint8Array(await blob.arrayBuffer()));
    } else {
      const { saveBlobFile } = await import("../../lib/save-blob");
      await saveBlobFile(blob, name);
    }
    pushToast(labels.downloadSuccess || labels.download || "Downloaded", "success");
  }, [nativeDesktop, locale, tr]);
  const promptCodec = useMemo(() => nativeDesktop === null || presentationRuntime === null ? null : presentationRuntime.createVisualizationPromptCodec({ locale,
    openExternal: href => confirmAndOpenExternal(href) }), [nativeDesktop, presentationRuntime, locale, confirmAndOpenExternal]);
  const presentation = useMemo<OrdinaryVisualizationRuntime["presentation"]>(() => appearance === null || windowState === null || promptCodec === null
    ? null : { labels: nativeVisualizationLabelsForLocale(locale), promptCodec, chromeVariables: appearance.chromeVariables,
      windowChrome: windowState.chrome, externalLinkDialog: owners.externalLinkDialog.binding }, [appearance, windowState, promptCodec, locale, owners.externalLinkDialog.binding]);
  const value = useMemo<OrdinaryVisualizationRuntime>(() => ({ ...owners, active, sandbox, prewarm,
    appearance: appearance?.appearance ?? null, presentation, locale, windowZoom: windowState?.state.zoomFactor ?? null,
    openExternal, download, diagnostic, securityViolation, loadError }),
  [owners, active, sandbox, prewarm, appearance, presentation, locale, windowState, openExternal, download, loadError]);
  return <RuntimeContext.Provider value={value}>{children}
    <div ref={prewarmContainer} aria-hidden="true" data-visualization-prewarm="true"
      style={{ position: "fixed", width: 1, height: 1, opacity: 0, pointerEvents: "none", overflow: "hidden" }} />
    <VisualizationThreadFramesHost registry={owners.registry} threadStatus={visualizationThreadStatus} />
  </RuntimeContext.Provider>;
}

/** Main, side and child transcripts publish their actual visibility and route. */
export function OrdinaryVisualizationSurface({ id, threadId, active, readOnly = false, dashboard, children }: {
  id: string; threadId: string | null; active: boolean; readOnly?: boolean;
  dashboard?: VisualizationDashboardOptions; children: ReactNode;
}) {
  const services = useContext(RuntimeContext);
  const parent = useContext(SurfaceContext);
  const visible = active && (services?.active ?? false) && (parent?.active ?? true);
  const readonly = readOnly || (parent?.readOnly ?? false);
  const mergedDashboard = useMemo(() => {
    if (!parent?.dashboard) return dashboard;
    if (!dashboard) return parent.dashboard;
    return { ...parent.dashboard, ...dashboard };
  }, [parent?.dashboard, dashboard]);
  const value = useMemo(() => ({ id, threadId, active: visible, readOnly: readonly,
    ...(mergedDashboard !== undefined ? { dashboard: mergedDashboard } : {}) }),
  [id, threadId, visible, readonly, mergedDashboard]);
  useLayoutEffect(() => services?.registry.bindSurfaceThread(id, visible ? threadId : null),
    [services?.registry, id, threadId, visible]);
  return <SurfaceContext.Provider value={value}>{children}</SurfaceContext.Provider>;
}

export function useOrdinaryVisualizationSurface() {
  const services = useContext(RuntimeContext);
  const surface = useContext(SurfaceContext);
  return services === null || surface === null ? null : { ...services, surface };
}

/** Child work records have their own display thread and inherit the visible panel. */
export function OrdinaryVisualizationTranscriptScope({ threadId, readOnly, children }: {
  threadId?: string; readOnly: boolean; children: ReactNode;
}) {
  const parent = useContext(SurfaceContext);
  const panelVisible = usePanelVisible();
  if (!readOnly || threadId === undefined) return children;
  return <OrdinaryVisualizationSurface id={`${parent?.id ?? "transcript"}:readonly:${threadId}`}
    threadId={threadId} active={panelVisible} readOnly>{children}</OrdinaryVisualizationSurface>;
}
