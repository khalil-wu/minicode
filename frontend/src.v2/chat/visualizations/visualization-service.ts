import {
  ApiError,
  apiBase,
  authHeaders,
  errorMessageFromResponseText,
  fetchWithTimeout,
} from "../../protocol/api";
import { isAbsoluteVisualizationPath } from "./visualization-primitives";

export type VisualizationJson = null | boolean | number | string | VisualizationJson[]
  | { [key: string]: VisualizationJson };

export interface VisualizationReadOwner {
  sessionId: string;
  displayThreadId: string;
  displayHostId: string;
  sourceThreadId?: string;
  turnId?: string;
  environmentId?: string;
}

export type VisualizationDisplayOwner = Pick<VisualizationReadOwner,
  "sessionId" | "displayThreadId" | "displayHostId">;

export interface VisualizationReadResult {
  contents: string;
  path: string;
}

export interface VisualizationStateIdentity {
  hostId: string;
  threadId: string;
  path: string;
}

export type VisualizationWidgetState = {
  modelContent: VisualizationJson;
  privateContent: VisualizationJson;
  imageIds?: string[];
  [key: string]: VisualizationJson | undefined;
};

export type VisualizationStateSaveResult = { ok: true } | {
  ok: false;
  reason: "invalid_state" | "state_too_large" | "images_unsupported" | "storage_unavailable";
};

export type VisualizationModelStateRecord = VisualizationStateIdentity & {
  state: { modelContent: VisualizationJson };
};

export interface VisualizationStateRecords {
  state: Record<string, VisualizationModelStateRecord>;
  interaction: Record<string, VisualizationModelStateRecord>;
}

const activeVisualizationThreads = new Set<string>();
const pendingVisualizationWrites = new Map<string, Set<Promise<unknown>>>();

const visualizationThreadKey = (hostId: string, threadId: string) => JSON.stringify([hostId, threadId]);

export function markVisualizationThreadActive(hostId: string, threadId: string): void {
  if (hostId && threadId) activeVisualizationThreads.add(visualizationThreadKey(hostId, threadId));
}

export function hasVisualizationStateForThread(hostId: string, threadId: string): boolean {
  if (!hostId || !threadId) return false;
  const key = visualizationThreadKey(hostId, threadId);
  return activeVisualizationThreads.has(key) || (pendingVisualizationWrites.get(key)?.size ?? 0) > 0;
}

export function resetVisualizationThreadStateForTests(): void {
  activeVisualizationThreads.clear();
  pendingVisualizationWrites.clear();
}

function trackVisualizationWrite<T>(owner: VisualizationDisplayOwner, task: Promise<T>): Promise<T> {
  const key = visualizationThreadKey(owner.displayHostId, owner.displayThreadId);
  let pending = pendingVisualizationWrites.get(key);
  if (pending === undefined) {
    pending = new Set();
    pendingVisualizationWrites.set(key, pending);
  }
  const tracked = task.finally(() => {
    pending!.delete(tracked);
    if (pending!.size === 0 && pendingVisualizationWrites.get(key) === pending) {
      pendingVisualizationWrites.delete(key);
    }
  });
  pending.add(tracked);
  return tracked;
}

export async function flushPendingVisualizationWrites(
  hostId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<void> {
  const key = visualizationThreadKey(hostId, threadId);
  while (true) {
    signal?.throwIfAborted();
    const pending = pendingVisualizationWrites.get(key);
    if (pending === undefined || pending.size === 0) return;
    const snapshot = [...pending];
    if (signal == null) {
      await Promise.allSettled(snapshot);
      continue;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      void Promise.allSettled(snapshot).then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }
}

async function requestVisualization<T>(
  endpoint: string,
  body: unknown,
  sessionId: string,
  signal?: AbortSignal,
): Promise<T> {
  const url = new URL(endpoint, apiBase());
  url.searchParams.set("session_id", sessionId);
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    throw new ApiError(response.status, errorMessageFromResponseText(
      await response.text(), response.statusText,
    ));
  }
  return response.json() as Promise<T>;
}

/** MBpz: the reader follows the source; state and messages follow the display. */
export async function readVisualization(
  owner: VisualizationReadOwner,
  path: string,
  signal?: AbortSignal,
): Promise<VisualizationReadResult | null> {
  const result = await requestVisualization<VisualizationReadResult | null>("/api/visualizations/read", {
    thread_id: owner.sourceThreadId ?? owner.displayThreadId,
    path,
    ...(owner.turnId === undefined ? {} : { turn_id: owner.turnId }),
    ...(owner.environmentId === undefined ? {} : { environment_id: owner.environmentId }),
  }, owner.sessionId, signal);
  if (result !== null) {
    markVisualizationThreadActive(owner.displayHostId, owner.displayThreadId);
  }
  return result;
}

/** Absolute authored paths keep their native identity; names use the actual read path. */
export function visualizationStateIdentity(
  owner: Pick<VisualizationReadOwner, "displayHostId" | "displayThreadId">,
  referencePath: string,
  read: VisualizationReadResult,
): VisualizationStateIdentity {
  return {
    hostId: owner.displayHostId,
    threadId: owner.displayThreadId,
    path: isAbsoluteVisualizationPath(referencePath) ? referencePath : read.path,
  };
}

const stateRequestBody = (owner: VisualizationDisplayOwner, path: string) => ({
  thread_id: owner.displayThreadId,
  host_id: owner.displayHostId,
  path,
});

export async function loadVisualizationState(
  owner: VisualizationDisplayOwner,
  path: string,
  signal?: AbortSignal,
): Promise<VisualizationWidgetState | null> {
  const result = await requestVisualization<{ state: VisualizationWidgetState | null }>(
    "/api/visualizations/state/load", stateRequestBody(owner, path), owner.sessionId, signal,
  );
  markVisualizationThreadActive(owner.displayHostId, owner.displayThreadId);
  return result.state;
}

export function saveVisualizationState(
  owner: VisualizationDisplayOwner,
  path: string,
  state: unknown,
  signal?: AbortSignal,
): Promise<VisualizationStateSaveResult> {
  markVisualizationThreadActive(owner.displayHostId, owner.displayThreadId);
  return trackVisualizationWrite(owner, requestVisualization("/api/visualizations/state/save", {
    ...stateRequestBody(owner, path), state,
  }, owner.sessionId, signal));
}

export function saveVisualizationInteraction(
  owner: VisualizationDisplayOwner,
  path: string,
  modelContent: VisualizationJson,
  signal?: AbortSignal,
): Promise<VisualizationStateSaveResult> {
  markVisualizationThreadActive(owner.displayHostId, owner.displayThreadId);
  return trackVisualizationWrite(owner, requestVisualization("/api/visualizations/state/interaction", {
    ...stateRequestBody(owner, path), state: modelContent,
  }, owner.sessionId, signal));
}

export async function readVisualizationStateRecords(
  owner: VisualizationDisplayOwner,
  signal?: AbortSignal,
): Promise<VisualizationStateRecords> {
  await flushPendingVisualizationWrites(owner.displayHostId, owner.displayThreadId, signal);
  return requestVisualization("/api/visualizations/state/records", {
    thread_id: owner.displayThreadId,
    host_id: owner.displayHostId,
  }, owner.sessionId, signal);
}
