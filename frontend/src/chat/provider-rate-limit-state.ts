import type { ProviderRateLimitSnapshot } from "../protocol/events";
export type { ProviderRateLimitSnapshot } from "../protocol/events";

const snapshots = new Map<string, ProviderRateLimitSnapshot>();
export function recordProviderRateLimits(owner: string, value: unknown) {
  if (!owner || !value || typeof value !== "object" || Array.isArray(value)) return;
  const snapshot = value as ProviderRateLimitSnapshot;
  // Backend session.rs owns sparse updates. The client uses its complete
  // merged snapshot rather than making a second account merge across sessions.
  snapshots.set(owner, structuredClone(snapshot));
}
export function readProviderRateLimits(owner: string) { return snapshots.get(owner) ?? null; }
export function forgetProviderRateLimits(owner: string) {
  snapshots.delete(owner);
}
