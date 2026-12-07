import { useSyncExternalStore } from "react";
import type { ProviderRateLimitSnapshot } from "../protocol/events";
export type { ProviderRateLimitSnapshot } from "../protocol/events";

const snapshots = new Map<string, ProviderRateLimitSnapshot>();
const listeners = new Set<() => void>();
export function recordProviderRateLimits(owner: string, value: unknown) {
  if (!owner || !value || typeof value !== "object" || Array.isArray(value)) return;
  const snapshot = value as ProviderRateLimitSnapshot;
  // Backend session.rs owns sparse updates. The client uses its complete
  // merged snapshot rather than making a second account merge across sessions.
  snapshots.set(owner, structuredClone(snapshot));
  listeners.forEach(listener => listener());
}
export function readProviderRateLimits(owner: string) { return snapshots.get(owner) ?? null; }
export function forgetProviderRateLimits(owner: string) {
  if (snapshots.delete(owner)) listeners.forEach(listener => listener());
}
export function useProviderRateLimits(owner: string) {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => readProviderRateLimits(owner), () => null);
}
