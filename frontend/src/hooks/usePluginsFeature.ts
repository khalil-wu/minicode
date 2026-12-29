import { useSyncExternalStore } from "react";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";

type PluginsFeaturePayload = {
  flags: Array<{ name: string; source: string; enabled?: boolean }>;
  effective: { apps?: { enabled: boolean }; plugins?: { enabled: boolean } };
};
type PluginsFeature = {
  enabled: boolean | undefined;
  appsEnabled?: boolean;
  pendingEnabled?: boolean;
  locked: boolean;
  error: string;
};
const emptyFeature: PluginsFeature = { enabled: undefined, locked: false, error: "" };
const idleSubscribe = () => () => {};

const fromPayload = (payload: PluginsFeaturePayload): PluginsFeature => {
  const plugin = payload.flags.find(flag => flag.name === "plugins");
  const appsEnabled = payload.effective.apps?.enabled ?? payload.flags.find(flag => flag.name === "apps")?.enabled;
  const enabled = payload.effective.plugins?.enabled ?? plugin?.enabled;
  // 49173 k7qQ.z defaults an absent plugins entry to on only for an apps host.
  const defaultEnabled = appsEnabled === true && !plugin && !payload.effective.plugins ? true : undefined;
  return {
    enabled: typeof enabled === "boolean" ? enabled : defaultEnabled,
    appsEnabled,
    locked: ["managed", "env"].includes(plugin?.source || ""),
    error: "",
  };
};

// Navigation and the General page share one read and one focus subscription.
// Keep the owner alive while either page is visible; refresh on the next visit.
function createFeatureOwner(base: string) {
  let snapshot = emptyFeature;
  let revision = 0;
  let reading: AbortController | null = null;
  let writing = false;
  const listeners = new Set<() => void>();
  const publish = (next: PluginsFeature) => { snapshot = next; for (const listener of listeners) listener(); };
  const read = async () => {
    if (reading || writing) return;
    const controller = reading = new AbortController();
    const requested = ++revision;
    try {
      const response = await fetchWithTimeout(`${base}/api/settings/feature-flags`, {
        cache: "no-store", headers: authHeaders(), signal: controller.signal,
      });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const payload = await response.json() as PluginsFeaturePayload;
      if (!controller.signal.aborted && requested === revision) publish(fromPayload(payload));
    } catch (reason) {
      if (!controller.signal.aborted && requested === revision) publish({ ...snapshot, error: reason instanceof Error ? reason.message : String(reason) });
    } finally { if (reading === controller) reading = null; }
  };
  const focus = () => { void read(); };
  return {
    getSnapshot: () => snapshot,
    async update(enabled: boolean) {
      if (writing || snapshot.locked || snapshot.appsEnabled === false) return false;
      const previous = snapshot;
      const request = ++revision;
      reading?.abort(); reading = null;
      writing = true;
      // gG1l.j projects the pending choice and rolls back on failure. Navigation
      // must continue to use the confirmed value until the server acknowledges it.
      publish({ ...previous, pendingEnabled: enabled });
      let received = false;
      try {
        const response = await fetchWithTimeout(`${base}/api/settings/feature-flags`, {
          method: "PUT", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ flags: { plugins: enabled } }),
        });
        if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
        const payload = await response.json() as PluginsFeaturePayload;
        if (request !== revision) return false;
        const next = fromPayload(payload);
        if (typeof payload.effective.plugins?.enabled !== "boolean") return false;
        received = true;
        publish(next);
        return next.enabled === enabled && next.appsEnabled !== false;
      } finally {
        writing = false;
        if (!received) {
          if (request === revision) publish(previous);
          if (listeners.size) void read();
        }
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) { window.addEventListener("focus", focus); void read(); }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          window.removeEventListener("focus", focus);
          revision++; reading?.abort(); reading = null; snapshot = emptyFeature;
        }
      };
    },
  };
}
const owners = new Map<string, ReturnType<typeof createFeatureOwner>>();
const featureOwner = (base: string) => {
  let owner = owners.get(base);
  if (!owner) { owner = createFeatureOwner(base); owners.set(base, owner); }
  return owner;
};

export const usePluginsFeature = (active = true): PluginsFeature => {
  const owner = featureOwner(apiBase());
  return useSyncExternalStore(active ? owner.subscribe : idleSubscribe, owner.getSnapshot);
};

export const setPluginsFeatureEnabled = (enabled: boolean) => featureOwner(apiBase()).update(enabled);
