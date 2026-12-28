import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";
import type { OrdinaryVisualizationRegistry } from "./visualization-registry";
import type { NativeVisualizationThreadStatusBinding } from "./VisualizationThreadFrames";

const loadFrames = () => import("./VisualizationThreadFrames").then(module => ({ default: module.VisualizationThreadFrames }));
const LazyFrames = lazy(loadFrames);

/** LxTx.gn prefetches on a real source read and mounts EvBl only for registered frames. */
export function VisualizationThreadFramesHost({ registry, threadStatus }: {
  registry: OrdinaryVisualizationRegistry;
  threadStatus: NativeVisualizationThreadStatusBinding;
}) {
  const ids = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const prefetch = useSyncExternalStore(registry.subscribe, registry.shouldPrefetch, registry.shouldPrefetch);
  useEffect(() => {
    if (prefetch) void loadFrames().catch(error => console.error("visualization_frames.prefetch_failed", error));
  }, [prefetch]);
  return ids.length === 0 ? null : <Suspense fallback={null}>
    <LazyFrames registry={registry} threadStatus={threadStatus} />
  </Suspense>;
}
