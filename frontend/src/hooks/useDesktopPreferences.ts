import { useSyncExternalStore } from "react";
import { desktop, type DesktopPreferences, type DesktopPreferencesPatch, type MiniCodeDesktop } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";

type PreferenceKey = keyof DesktopPreferencesPatch;
type OptimisticWrite = {
  key: PreferenceKey;
  seq: number;
  previousValue: unknown;
  optimisticValue: unknown;
  previousWrite?: OptimisticWrite;
  status: "pending" | "saved" | "failed";
};

const EMPTY_PENDING_KEYS: ReadonlySet<PreferenceKey> = new Set();
const OPTIMISTIC_PREFERENCE_KEYS: ReadonlySet<PreferenceKey> = new Set([
  "turnCompletionNotifications",
  "permissionNotifications",
  "questionNotifications",
  "dotNotifications",
]);

type Snapshot = {
  preferences: DesktopPreferences | null;
  error: string;
  loading: boolean;
  pendingKeys: ReadonlySet<PreferenceKey>;
};
export type DesktopPreferenceUpdateOptions = { silent?: boolean; rethrow?: boolean; optimistic?: boolean };

function createPreferencesOwner(api: MiniCodeDesktop) {
  let committed: DesktopPreferences | null = null;
  let snapshot: Snapshot = { preferences: null, error: "", loading: false, pendingKeys: EMPTY_PENDING_KEYS };
  let revision = 0;
  let stop: (() => void) | undefined;
  let reading: Promise<DesktopPreferences> | undefined;
  let loading = false;
  let writeSeq = 0;
  const listeners = new Set<() => void>();
  const pendingCounts = new Map<PreferenceKey, number>();
  const latestWrites = new Map<PreferenceKey, OptimisticWrite>();
  const committedSeq = new Map<PreferenceKey, number>();
  const pendingKeySet = (): ReadonlySet<PreferenceKey> =>
    pendingCounts.size > 0 ? new Set(pendingCounts.keys()) : EMPTY_PENDING_KEYS;
  const projectPreferences = (): DesktopPreferences | null => {
    if (!committed) return null;
    let projected: DesktopPreferences | null = null;
    for (const [key, write] of latestWrites) {
      if (write.status !== "pending") continue;
      if (!projected) projected = { ...committed };
      (projected as unknown as Record<string, unknown>)[key] = write.optimisticValue;
    }
    return projected ?? committed;
  };
  const publish = (next: Snapshot) => { snapshot = next; for (const listener of listeners) listener(); };
  const publishCurrent = (error = "") => {
    publish({ preferences: projectPreferences(), error, loading, pendingKeys: pendingKeySet() });
  };
  const receive = (preferences: DesktopPreferences) => {
    revision++;
    committed = preferences;
    publishCurrent("");
  };
  const retry = (): Promise<void> => {
    const requested = revision;
    if (!reading) {
      try { reading = Promise.resolve(api.preferences.get()); }
      catch (reason) { reading = Promise.reject(reason); }
    }
    const flight = reading;
    loading = true;
    publishCurrent("");
    return flight.then(preferences => {
      if (revision === requested) receive(preferences);
    }, reason => {
      if (revision === requested) publishCurrent(String(reason));
    }).finally(() => {
      if (reading !== flight) return;
      reading = undefined;
      loading = false;
      publishCurrent(snapshot.error);
    });
  };
  return {
    getSnapshot: () => snapshot,
    retry,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stop = api.preferences.onChanged(receive);
        void retry();
      }
      return () => { listeners.delete(listener); if (!listeners.size) { revision++; stop!(); stop = undefined; } };
    },
    async update(patch: DesktopPreferencesPatch, options?: DesktopPreferenceUpdateOptions) {
      const patchKeys = Object.keys(patch) as Array<PreferenceKey>;
      const baseSnapshot = snapshot.preferences ?? committed;
      const optimisticEntries: OptimisticWrite[] = [];
      let hasNonOptimisticKey = false;
      for (const key of patchKeys) {
        pendingCounts.set(key, (pendingCounts.get(key) ?? 0) + 1);
        const useOptimistic = options?.optimistic ?? OPTIMISTIC_PREFERENCE_KEYS.has(key);
        if (useOptimistic) {
          const entry: OptimisticWrite = {
            key,
            seq: ++writeSeq,
            previousValue: (baseSnapshot as Record<string, unknown> | null)?.[key],
            optimisticValue: (patch as Record<string, unknown>)[key],
            previousWrite: latestWrites.get(key),
            status: "pending",
          };
          latestWrites.set(key, entry);
          optimisticEntries.push(entry);
        } else {
          hasNonOptimisticKey = true;
        }
      }
      if (patchKeys.length > 0) {
        publishCurrent("");
      }
      const requested = revision;
      try {
        const preferences = await api.preferences.set(patch);
        if (hasNonOptimisticKey && revision === requested) {
          revision++;
          committed = preferences;
        }
        for (const entry of optimisticEntries) {
          entry.status = "saved";
          entry.previousWrite = undefined;
          if (latestWrites.get(entry.key) === entry) {
            latestWrites.delete(entry.key);
          }
          if (entry.seq > (committedSeq.get(entry.key) ?? 0)) {
            // An initial read or retry cannot replace a successful write,
            // even when that write used the optimistic projection path.
            revision++;
            committedSeq.set(entry.key, entry.seq);
            committed = committed
              ? { ...committed, [entry.key]: (preferences as unknown as Record<string, unknown>)[entry.key] }
              : preferences;
          }
        }
        if (hasNonOptimisticKey || optimisticEntries.length > 0) {
          publishCurrent("");
        }
        return true;
      } catch (reason) {
        for (const entry of optimisticEntries) {
          entry.status = "failed";
          if (latestWrites.get(entry.key) !== entry) continue;
          let fallback = entry.previousWrite;
          while (fallback?.status === "failed") {
            fallback = fallback.previousWrite;
          }
          if (fallback?.status === "pending") {
            latestWrites.set(entry.key, fallback);
          } else {
            latestWrites.delete(entry.key);
          }
        }
        if (optimisticEntries.length > 0) {
          publishCurrent("");
        }
        if (!options?.silent) {
          pushToast(reason instanceof Error ? reason.message : String(reason), "error");
        }
        if (options?.rethrow) throw reason;
        return false;
      } finally {
        for (const key of patchKeys) {
          const nextCount = (pendingCounts.get(key) ?? 1) - 1;
          if (nextCount > 0) pendingCounts.set(key, nextCount);
          else pendingCounts.delete(key);
        }
        if (patchKeys.length > 0) {
          publishCurrent(snapshot.error);
        }
      }
    },
  };
}

const owners = new WeakMap<MiniCodeDesktop, ReturnType<typeof createPreferencesOwner>>();
const webSnapshot: Snapshot = { preferences: null, error: "", loading: false, pendingKeys: EMPTY_PENDING_KEYS };
const webOwner = { getSnapshot: () => webSnapshot, subscribe: () => () => {}, retry: async () => {}, update: async (_patch: DesktopPreferencesPatch, _options?: DesktopPreferenceUpdateOptions) => false };

export function useDesktopPreferences() {
  const api = desktop();
  let owner: ReturnType<typeof createPreferencesOwner> = webOwner;
  if (api?.preferences && typeof api.preferences.get === "function" && typeof api.preferences.onChanged === "function") {
    if (!owners.has(api)) owners.set(api, createPreferencesOwner(api));
    owner = owners.get(api)!;
  }
  return { ...useSyncExternalStore(owner.subscribe, owner.getSnapshot), update: owner.update, retry: owner.retry };
}
