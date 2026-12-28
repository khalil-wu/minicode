import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import type { VisualizationFrameOptions } from "./visualization-controller";
import type { OrdinaryVisualizationPresentation } from "./visualization-presentation";
import { OrdinaryVisualizationRegistry, type OrdinaryVisualizationFrameInput } from "./visualization-registry";
import { visualizationLoadingHeight } from "./visualization-layout";
import { visualizationStateIdentity } from "./visualization-service";
import { VisualizationSourceCache, visualizationRetentionKey } from "./visualization-source-cache";
import { nativeVisualizationStyleVariables, type NativeVisualizationAppearance } from "./visualization-theme";
import { VisualizationLoading } from "./VisualizationLoading";
import "./visualizations.css";

export const maximumOrdinaryVisualizationLength = 5_000_000;

type OrdinaryFrameOptions = Omit<VisualizationFrameOptions,
  "fragment" | "stateIdentity" | "retentionKey" | "title" | "variant" | "isWide" | "theme" | "styleVariables" | "onInlineHeightCached">;

export interface OrdinaryVisualizationRendererProps {
  path: string;
  instanceKey: string;
  surfaceId: string;
  isWide: boolean;
  options: OrdinaryFrameOptions;
  appearance: NativeVisualizationAppearance;
  presentation: OrdinaryVisualizationPresentation;
  registry: OrdinaryVisualizationRegistry;
  sourceCache: VisualizationSourceCache;
  onHeightMeasured?: (height: number, width: number | null) => void;
}

/** MBpz's ordinary reader uses the captured source owner and display identity. */
export function OrdinaryVisualizationRenderer({ path, instanceKey, surfaceId, isWide, options,
  appearance, presentation, registry, sourceCache, onHeightMeasured }: OrdinaryVisualizationRendererProps) {
  const owner = useMemo(() => ({ ...options.owner }), [options.owner.sessionId, options.owner.displayHostId,
    options.owner.displayThreadId, options.owner.environmentId, options.owner.sourceThreadId, options.owner.turnId]);
  const active = useRef(options.isActive);
  useLayoutEffect(() => { active.current = options.isActive; return () => { active.current = false; }; }, [options.isActive]);
  const query = useMemo(() => sourceCache.acquire(owner, path, instanceKey, () => {
    if (active.current) registry.requestPrefetch();
  }), [sourceCache, registry, owner, path, instanceKey]);
  const source = useSyncExternalStore(query.subscribe, query.getSnapshot, query.getSnapshot);
  const retentionKey = useMemo(() => visualizationRetentionKey(owner, path, surfaceId, instanceKey),
    [owner, path, surfaceId, instanceKey]);
  const retained = useSyncExternalStore(registry.subscribe, () => registry.retainedRead(retentionKey),
    () => registry.retainedRead(retentionKey));
  const read = source.loading ? source.data ?? retained : source.data;
  const styleVariables = useMemo(() => nativeVisualizationStyleVariables(appearance, { variant: "inline" }), [appearance]);
  const fragment = read?.contents == null || read.contents.length > maximumOrdinaryVisualizationLength ? null : read.contents;
  const stateIdentity = read == null ? undefined : visualizationStateIdentity(owner, path, read);
  const file = path.replaceAll("\\", "/").split("/").at(-1)!;
  const input = useMemo<OrdinaryVisualizationFrameInput>(() => ({ ...options, owner, surfaceId, retentionKey,
    fragment, fragmentData: read ?? null, stateIdentity, file, readError: source.error, onRetryRead: query.retry,
    title: presentation.labels.frame, isWide, variant: "inline", theme: appearance.theme, styleVariables, presentation }),
  [owner, surfaceId, retentionKey, fragment, read, stateIdentity?.hostId, stateIdentity?.threadId, stateIdentity?.path,
    file, source.error, query.retry, presentation, isWide, appearance.theme, styleVariables, options.isActive, options.isStreaming,
    options.allowInteractions, options.locale, options.windowZoom, options.loadingHeight, options.desktop, options.prewarm, options.sender,
    options.openExternal, options.download, options.securityViolation, options.diagnostic, options.onClick, options.onHover,
    options.dashboardDocumentState, options.dashboardBindings, options.dashboardSources, options.dashboardVersionQueries,
    options.consumeDashboardEditGesture, options.copyDashboardChart, options.notifyImageCopied,
    options.loadDashboardTextAssets, options.onDashboardTextEdits, options.loadDashboardSourcesAsset,
    options.onDashboardSourcesGuestAction, options.onDashboardLayoutChange, options.onDashboardTabLabels,
    options.onDashboardSourceInspection, options.onDashboardView, options.onDashboardPainted, options.waitForDashboardPaint]);
  if (source.loading && read == null) return <div className={blockClass(isWide)} style={presentation.chromeVariables as CSSProperties}
    data-wide-markdown-block={isWide ? "true" : undefined} data-wide-markdown-block-kind={isWide ? "visualization" : undefined}>
    <VisualizationLoading height={options.loadingHeight} variant="inline" theme={appearance.theme} labels={presentation.labels} />
  </div>;
  return <RetainedVisualizationAnchor input={input} registry={registry} onHeightMeasured={onHeightMeasured} />;
}

function blockClass(isWide: boolean) {
  return `mc-visualization-block${isWide ? " mc-visualization-wide-block" : ""}`;
}

/** k captures loadingHeight once; the M3 watcher follows actual read contents. */
function RetainedVisualizationAnchor({ input, registry, onHeightMeasured }: {
  input: OrdinaryVisualizationFrameInput; registry: OrdinaryVisualizationRegistry;
  onHeightMeasured?: (height: number, width: number | null) => void;
}) {
  const node = useRef<HTMLDivElement>(null);
  const [loadingHeight] = useState(input.loadingHeight);
  const heightMeasured = useRef(onHeightMeasured);
  heightMeasured.current = onHeightMeasured;
  const latestInputRef = useRef(input);
  latestInputRef.current = input;
  const sandboxIdRef = useRef<string | null>(null);
  const syncHeightRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const anchor = node.current!;
    const sandboxId = registry.register({ ...latestInputRef.current, loadingHeight }, anchor);
    sandboxIdRef.current = sandboxId;
    let reported = registry.getHeight(sandboxId);
    const update = () => {
      const cached = registry.getHeight(sandboxId);
      const matches = cached !== null && cached.fragmentData.deref()?.contents === latestInputRef.current.fragmentData?.contents;
      anchor.style.height = `${matches ? cached.height : loadingHeight ?? visualizationLoadingHeight}px`;
      if (matches && cached !== reported) heightMeasured.current?.(cached.height, cached.width);
      reported = cached;
    };
    syncHeightRef.current = update;
    const unsubscribe = registry.subscribe(update);
    // Native watch also projects an already retained measurement immediately.
    reported = null;
    update();
    return () => {
      unsubscribe();
      syncHeightRef.current = null;
      if (sandboxIdRef.current === sandboxId) sandboxIdRef.current = null;
      registry.detach(sandboxId, anchor);
    };
  }, [registry, input.retentionKey, loadingHeight]);

  useLayoutEffect(() => {
    const anchor = node.current;
    const sandboxId = sandboxIdRef.current;
    if (!anchor || !sandboxId) return;
    if (!registry.update(sandboxId, { ...input, loadingHeight }, anchor)) {
      sandboxIdRef.current = registry.register({ ...input, loadingHeight }, anchor);
    }
    syncHeightRef.current?.();
  }, [registry, input, loadingHeight]);

  return <div ref={node} className={blockClass(input.isWide)}
    style={{ ...input.presentation.chromeVariables, height: loadingHeight ?? visualizationLoadingHeight } as CSSProperties}
    data-visualization-frame-anchor={input.retentionKey} data-wide-markdown-block={input.isWide ? "true" : undefined}
    data-wide-markdown-block-kind={input.isWide ? "visualization" : undefined} />;
}
