import { useId, useLayoutEffect, useMemo, useRef } from "react";
import { getWebSocket } from "../../hooks/useWebSocket";
import { useAppStore } from "../../stores";
import type { OrdinaryVisualizationRenderProps, OrdinaryVisualizationRenderer as MarkdownVisualizationRenderer } from "./ordinary-visualization-markdown";
import { OrdinaryVisualizationRenderer } from "./OrdinaryVisualizationRenderer";
import { useOrdinaryVisualizationSurface } from "./OrdinaryVisualizationSurface";
import { captureVisualizationOwner, captureVisualizationSenders } from "./visualization-production-owner";

/** Exported identity is stable while streaming Markdown and retained anchors move. */
export function useOrdinaryVisualizations(): MarkdownVisualizationRenderer | undefined {
  const runtime = useOrdinaryVisualizationSurface();
  return runtime?.sandbox == null ? undefined : BoundOrdinaryVisualizationRenderer;
}

function BoundOrdinaryVisualizationRenderer({ reference, displayThreadId, sourceThreadId, turnId,
  isStreaming, allowInteractions }: OrdinaryVisualizationRenderProps) {
  const runtime = useOrdinaryVisualizationSurface();
  const id = useId();
  const isConnected = useAppStore(state => state.isConnected);
  const transport = getWebSocket();
  const captured = useMemo(() => displayThreadId == null ? null : captureVisualizationOwner(displayThreadId, sourceThreadId, turnId),
    [displayThreadId, sourceThreadId, turnId, transport]);
  const latest = useRef({ runtime, isConnected, allowInteractions });
  latest.current = { runtime, isConnected, allowInteractions };
  const mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const senders = useMemo(() => captured === null ? null : captureVisualizationSenders(captured, () => {
    const current = latest.current;
    return mounted.current && current.isConnected && current.allowInteractions && current.runtime !== null
      && current.runtime.surface.active && !current.runtime.surface.readOnly
      && current.runtime.registry.isSurfaceThreadActive(current.runtime.surface.id, captured.owner.displayThreadId)
      && getWebSocket() === captured.transport && useAppStore.getState().isConnected;
  }), [captured]);
  const presentation = useMemo(() => runtime?.presentation == null ? null : {
    ...runtime.presentation, sendRepair: allowInteractions && !runtime.surface.readOnly ? senders?.repair ?? null : null,
  }, [runtime?.presentation, runtime?.surface.readOnly, allowInteractions, senders]);
  const path = reference.attributes.path ?? reference.attributes.file;
  const canRead = !reference.live && typeof path === "string" && displayThreadId != null && captured !== null;
  useLayoutEffect(() => {
    if (canRead && runtime?.sandbox && runtime.surface.active) runtime.registry.requestPrefetch();
  }, [canRead, runtime?.sandbox, runtime?.surface.active, runtime?.registry]);
  if (runtime !== null && runtime.loadError !== null) throw runtime.loadError;
  if (reference.live || typeof path !== "string" || displayThreadId == null || runtime === null
    || captured === null || runtime.sandbox === null || runtime.appearance === null || presentation === null || runtime.windowZoom === null) return null;
  const interactive = allowInteractions && !runtime.surface.readOnly;
  return <OrdinaryVisualizationRenderer path={path} instanceKey={`${turnId ?? id}:${reference.sourceOffset}`}
    surfaceId={runtime.surface.id} isWide={reference.attributes.mode === "wide"} registry={runtime.registry}
    sourceCache={runtime.sourceCache} appearance={runtime.appearance} presentation={presentation}
    options={{ ...(runtime.surface.dashboard ?? {}), owner: captured.owner, desktop: runtime.sandbox, prewarm: runtime.prewarm, locale: runtime.locale, windowZoom: runtime.windowZoom,
      isStreaming, isActive: runtime.surface.active, allowInteractions: interactive,
      sender: interactive ? senders?.followUp ?? null : null, openExternal: runtime.openExternal,
      download: runtime.download, diagnostic: runtime.diagnostic, securityViolation: runtime.securityViolation }} />;
}
