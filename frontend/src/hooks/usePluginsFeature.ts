import { useSyncExternalStore } from "react";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";

type PluginsFeaturePayload = {
  flags: Array<{ name: string; source: string }>;
  effective: { plugins: { enabled: boolean } };
};
type PluginsFeature = { enabled: boolean | undefined; locked: boolean; error: string };
const emptyFeature: PluginsFeature = { enabled: undefined, locked: false, error: "" };
const idleSubscribe = () => () => {};

const fromPayload = (payload: PluginsFeaturePayload): PluginsFeature => ({
  enabled: payload.effective.plugins.enabled,
  locked: ["managed", "env"].includes(payload.flags.find(flag => flag.name === "plugins")?.source || ""),
  error: "",
});

// Navigation and the General page share one read and one focus subscription.
// Keep the owner alive while either page is visible; refresh on the next visit.
function createFeatureOwner(base: string) {
  let snapshot = emptyFeature;
  let revision = 0;
  let reading: AbortController | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: PluginsFeature) => { snapshot = next; for (const listener of listeners) listener(); };
  const receive = (payload: PluginsFeaturePayload) => {
    revision++;
    reading?.abort(); reading = null;
    publish(fromPayload(payload));
  };
  const read = async () => {
    if (reading) return;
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
    receive,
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

export const setPluginsFeatureEnabled = async (enabled: boolean): Promise<void> => {
  const base = apiBase();
  const owner = featureOwner(base);
  const response = await fetchWithTimeout(`${base}/api/settings/feature-flags`, {
    method: "PUT", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify({ flags: { plugins: enabled } }),
  });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  owner.receive(await response.json() as PluginsFeaturePayload);
};
