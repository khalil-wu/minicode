import type { VisualizationFrameOptions } from "./visualization-controller";
import type { VisualizationReadResult, VisualizationStateIdentity } from "./visualization-service";
import { visualizationScopeHash } from "./visualization-identity";
import type { OrdinaryVisualizationPresentation } from "./visualization-presentation";

export interface OrdinaryVisualizationFrameInput extends Omit<VisualizationFrameOptions, "fragment" | "stateIdentity"> {
  surfaceId: string;
  fragment: string | null;
  fragmentData: VisualizationReadResult | null;
  stateIdentity: VisualizationStateIdentity | undefined;
  file: string;
  readError: unknown;
  onRetryRead?: () => void;
  loadingHeight?: number;
  presentation: OrdinaryVisualizationPresentation;
}

export interface OrdinaryVisualizationFrameRecord extends OrdinaryVisualizationFrameInput {
  sandboxId: string;
  heightCacheKey: string;
  anchor: HTMLElement | null;
}

export interface OrdinaryVisualizationHeight {
  fragmentData: WeakRef<VisualizationReadResult>;
  height: number;
  width: number | null;
}

/**
 * ByX5 stores ordinary records and display ownership independently of React.
 * EvBl owns the disconnected portal root; the shared-frame parking branch is
 * deliberately absent from this registry.
 */
export class OrdinaryVisualizationRegistry {
  private records = new Map<string, OrdinaryVisualizationFrameRecord>();
  private heights = new Map<string, OrdinaryVisualizationHeight>();
  private surfaceThreads = new Map<string, string>();
  private surfaceBindings = new Map<string, Map<symbol, string | null>>();
  private listeners = new Set<() => void>();
  private ids: readonly string[] = [];
  private prefetchRequested = false;
  private fullscreenRequest: { sandboxId: string; sequence: number } | null = null;
  private fullscreenSequence = 0;

  constructor(private createId = () => `codex-inline-visualization-${visualizationScopeHash(crypto.randomUUID())}`) {}

  getSnapshot = () => this.ids;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  get = (sandboxId: string) => this.records.get(sandboxId) ?? null;
  getHeight = (sandboxId: string) => this.heights.get(sandboxId) ?? null;
  getFullscreenRequest = () => this.fullscreenRequest;
  requestFullscreen(sandboxId: string | null) {
    this.fullscreenSequence += 1;
    this.fullscreenRequest = sandboxId ? { sandboxId, sequence: this.fullscreenSequence } : null;
    this.notify();
  }
  listSiblings(sandboxId: string): string[] {
    const current = this.records.get(sandboxId);
    if (!current) return [];
    return this.ids.filter(id => {
      const candidate = this.records.get(id);
      return candidate !== undefined
        && candidate.fragment !== null
        && candidate.surfaceId === current.surfaceId
        && candidate.owner.displayThreadId === current.owner.displayThreadId;
    });
  }
  isSurfaceActive = (sandboxId: string) => {
    const record = this.get(sandboxId);
    return record !== null && record.owner.displayThreadId === this.surfaceThreads.get(record.surfaceId);
  };
  isSurfaceThreadActive = (surfaceId: string, threadId: string) => this.surfaceThreads.get(surfaceId) === threadId;
  shouldPrefetch = () => this.prefetchRequested;
  requestPrefetch() {
    if (this.prefetchRequested) return;
    this.prefetchRequested = true;
    this.notify();
  }

  retainedRead(retentionKey: string | null): VisualizationReadResult | null {
    if (retentionKey === null) return null;
    for (const record of this.records.values()) {
      if (record.retentionKey === retentionKey) return record.fragmentData;
    }
    return null;
  }

  register(input: OrdinaryVisualizationFrameInput, anchor: HTMLElement): string {
    const retained = [...this.records.values()].find(record => record.retentionKey === input.retentionKey
      && (record.anchor === null || !record.anchor.isConnected));
    const sandboxId = retained?.sandboxId ?? this.createId();
    const preserveRead = retained?.fragment === input.fragment
      && retained?.fragmentData?.path === input.fragmentData?.path;
    const record: OrdinaryVisualizationFrameRecord = {
      ...input,
      // The ordinary MBpz reader explicitly returns dataDocument: undefined.
      ...(preserveRead ? { fragmentData: retained!.fragmentData } : {}),
      sandboxId,
      heightCacheKey: sandboxId,
      anchor,
    };
    this.records.set(sandboxId, record);
    if (!this.ids.includes(sandboxId)) this.ids = [...this.ids, sandboxId];
    this.notify();
    return sandboxId;
  }

  /** Update an active record in place without detaching or re-parking its portal root. */
  update(sandboxId: string, input: OrdinaryVisualizationFrameInput, anchor: HTMLElement): boolean {
    const existing = this.records.get(sandboxId);
    if (existing === undefined || existing.anchor !== anchor) return false;
    const preserveRead = existing.fragment === input.fragment
      && existing.fragmentData?.path === input.fragmentData?.path;
    const next: OrdinaryVisualizationFrameRecord = {
      ...input,
      ...(preserveRead ? { fragmentData: existing.fragmentData } : {}),
      sandboxId,
      heightCacheKey: existing.heightCacheKey,
      anchor,
    };
    this.records.set(sandboxId, next);
    this.notify();
    return true;
  }

  detach(sandboxId: string, anchor: HTMLElement) {
    const record = this.get(sandboxId);
    if (record === null || record.anchor !== anchor) return;
    if (anchor.isConnected && anchor.ownerDocument?.body) {
      const mountedRoot = Array.from(anchor.children).find(
        (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.visualizationThreadFrame === sandboxId,
      );
      if (mountedRoot !== undefined) {
        placeOrdinaryVisualizationRoot(mountedRoot, null);
      }
    }
    this.records.set(sandboxId, { ...record, anchor: null });
    this.notify();
    // pH tests the actual surface again after the React cleanup/reclaim turn.
    queueMicrotask(() => {
      const current = this.get(sandboxId);
      if (current !== null && current.anchor === null
        && this.surfaceThreads.get(current.surfaceId) === current.owner.displayThreadId) {
        this.deleteRecord(sandboxId);
      }
    });
  }

  setSurfaceThread(surfaceId: string, threadId: string | null) {
    if (threadId === null) this.surfaceThreads.delete(surfaceId);
    else this.surfaceThreads.set(surfaceId, threadId);
    this.notify();
  }

  bindSurfaceThread(surfaceId: string, threadId: string | null) {
    const token = Symbol(surfaceId);
    const bindings = this.surfaceBindings.get(surfaceId) ?? new Map<symbol, string | null>();
    bindings.set(token, threadId);
    this.surfaceBindings.set(surfaceId, bindings);
    this.setSurfaceThread(surfaceId, threadId);
    return () => {
      bindings.delete(token);
      if (bindings.size === 0) this.surfaceBindings.delete(surfaceId);
      this.setSurfaceThread(surfaceId, [...bindings.values()].at(-1) ?? null);
    };
  }

  setHeight(sandboxId: string, fragmentData: VisualizationReadResult, height: number, width: number | null) {
    this.heights.set(sandboxId, { fragmentData: new WeakRef(fragmentData), height, width });
    this.notify();
  }

  /** EvBl consumes the real thread status; absent means native null, not ready. */
  evictInactiveThreads(getThreadStatus: (threadId: string) => string | null) {
    const threads = new Set<string>();
    for (const record of this.records.values()) {
      if (record.anchor !== null || this.isSurfaceActive(record.sandboxId)) continue;
      const status = getThreadStatus(record.owner.displayThreadId);
      if (status === "needs_resume" || status === null) threads.add(record.owner.displayThreadId);
    }
    for (const thread of threads) this.deleteThread(thread);
  }

  deleteThread(threadId: string) {
    const removed: string[] = [];
    for (const [sandboxId, record] of this.records) {
      if (record.owner.displayThreadId !== threadId) continue;
      this.records.delete(sandboxId);
      removed.push(sandboxId);
    }
    if (removed.length === 0) return;
    this.ids = this.ids.filter(id => !removed.includes(id));
    this.notify();
    for (const sandboxId of removed) this.cleanupHeight(sandboxId);
  }

  private deleteRecord(sandboxId: string) {
    this.records.delete(sandboxId);
    this.ids = this.ids.filter(id => id !== sandboxId);
    this.notify();
    this.cleanupHeight(sandboxId);
  }
  private cleanupHeight(sandboxId: string) {
    queueMicrotask(() => { if (!this.ids.includes(sandboxId)) this.heights.delete(sandboxId); });
  }
  private notify() { for (const listener of this.listeners) listener(); }
}

/** EvBl's stable root is removed and appended while its portal stays mounted. */
export function createOrdinaryVisualizationRoot(sandboxId: string): HTMLDivElement {
  const root = document.createElement("div");
  root.className = "flow-root";
  root.dataset.visualizationThreadFrame = sandboxId;
  return root;
}

type MovableElement = Element & { moveBefore?: (node: Node, child: Node | null) => void };

function ensureOrdinaryVisualizationParkingHost(ownerDocument: Document): HTMLDivElement {
  const body = ownerDocument.body;
  for (const child of Array.from(body.children)) {
    if (child instanceof HTMLDivElement && child.dataset.visualizationParking === "true") {
      return child;
    }
  }
  const host = ownerDocument.createElement("div");
  host.dataset.visualizationParking = "true";
  host.setAttribute("aria-hidden", "true");
  host.inert = true;
  host.style.position = "fixed";
  host.style.left = "-10000px";
  host.style.top = "0";
  host.style.width = "1px";
  host.style.height = "1px";
  host.style.overflow = "hidden";
  host.style.visibility = "hidden";
  host.style.pointerEvents = "none";
  host.style.contain = "strict";
  body.appendChild(host);
  return host;
}

function moveOrdinaryVisualizationRoot(targetParent: Element, root: HTMLElement): void {
  if (root.parentElement === targetParent) return;
  const movableParent = targetParent as MovableElement;
  if (typeof movableParent.moveBefore === "function" && root.isConnected && targetParent.isConnected) {
    movableParent.moveBefore(root, null);
    return;
  }
  targetParent.appendChild(root);
}

/** Move the persistent portal container between live anchors and the inert parking host without unmounting. */
export function placeOrdinaryVisualizationRoot(root: HTMLElement, anchor: HTMLElement | null): (() => void) | undefined {
  if (anchor === null) {
    if (root.ownerDocument?.body) {
      moveOrdinaryVisualizationRoot(ensureOrdinaryVisualizationParkingHost(root.ownerDocument), root);
    } else {
      root.remove();
    }
    return undefined;
  }
  moveOrdinaryVisualizationRoot(anchor, root);
  return undefined;
}
