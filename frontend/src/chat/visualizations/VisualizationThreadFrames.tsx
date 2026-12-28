import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { createOrdinaryVisualizationRoot, OrdinaryVisualizationRegistry, placeOrdinaryVisualizationRoot } from "./visualization-registry";
import { OrdinaryVisualizationFrame } from "./OrdinaryVisualizationFrame";
import { VisualizationFrameBoundary } from "./VisualizationFrameBoundary";

export interface NativeVisualizationThreadStatusBinding {
  getThreadStatus: (threadId: string) => string | null;
  subscribe: (listener: () => void) => () => void;
}

/** gn mounts EvBl after u5 becomes nonempty; Oj9r supplies this actual route thread. */
export function VisualizationThreadFrames({ registry, threadStatus }: {
  registry: OrdinaryVisualizationRegistry;
  threadStatus: NativeVisualizationThreadStatusBinding;
}) {
  const ids = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  useLayoutEffect(() => {
    const evict = () => registry.evictInactiveThreads(threadStatus.getThreadStatus);
    const stopRegistry = registry.subscribe(evict);
    const stopStatus = threadStatus.subscribe(evict);
    evict();
    return () => { stopRegistry(); stopStatus(); };
  }, [registry, threadStatus]);
  return <>{ids.map(id => <VisualizationThreadFrame key={id} sandboxId={id} registry={registry} />)}</>;
}

function VisualizationThreadFrame({ sandboxId, registry }: { sandboxId: string; registry: OrdinaryVisualizationRegistry }) {
  const record = useSyncExternalStore(registry.subscribe, () => registry.get(sandboxId), () => registry.get(sandboxId));
  const surfaceActive = useSyncExternalStore(registry.subscribe, () => registry.isSurfaceActive(sandboxId), () => registry.isSurfaceActive(sandboxId));
  const [root] = useState(() => createOrdinaryVisualizationRoot(sandboxId));
  const [rootPlaced, setRootPlaced] = useState(false);
  useLayoutEffect(() => {
    const cleanup = placeOrdinaryVisualizationRoot(root, record?.anchor ?? null);
    setRootPlaced(true);
    return cleanup;
  }, [root, record?.anchor]);
  useLayoutEffect(() => () => { root.remove(); }, [root]);
  if (record === null || !rootPlaced) return null;
  return createPortal(<VisualizationFrameBoundary resetKey={record.fragment} labels={record.presentation.labels}
    diagnostic={record.diagnostic}><OrdinaryVisualizationFrame key={`${sandboxId}-${record.fragment === null ? "unavailable" : "loaded"}`}
      record={record} registry={registry} isActive={surfaceActive && record.isActive && record.anchor !== null} />
  </VisualizationFrameBoundary>, root);
}
