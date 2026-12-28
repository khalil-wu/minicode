import { useSyncExternalStore } from "react";

/** The preference is app-wide, versioned, and enabled by default. */
export const WORD_DIFFS_STORAGE_KEY = "wordDiffsEnabled.2";

const listeners = new Set<() => void>();
let memoryFallback: boolean | undefined;

export function readWordDiffsEnabled(): boolean {
  try {
    const stored = localStorage.getItem(WORD_DIFFS_STORAGE_KEY);
    if (stored === null) return memoryFallback ?? true;
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed === "boolean") return parsed;
    try { localStorage.removeItem(WORD_DIFFS_STORAGE_KEY); } catch { /* ignore */ }
    return memoryFallback ?? true;
  } catch {
    try { localStorage.removeItem(WORD_DIFFS_STORAGE_KEY); } catch { /* ignore */ }
    return memoryFallback ?? true;
  }
}

const notify = () => listeners.forEach(listener => listener());
const onStorage = (event: StorageEvent) => {
  try {
    if (event.storageArea !== localStorage) return;
  } catch {
    return;
  }
  if (event.key === WORD_DIFFS_STORAGE_KEY || event.key === null) {
    memoryFallback = undefined;
    notify();
  }
};

export function setWordDiffsEnabled(enabled: boolean): void {
  const normalized = Boolean(enabled);
  try {
    localStorage.setItem(WORD_DIFFS_STORAGE_KEY, JSON.stringify(normalized));
    memoryFallback = undefined;
  } catch {
    memoryFallback = normalized;
  }
  notify();
}

export function subscribeWordDiffsPreference(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

const serverSnapshot = () => true;

export function useWordDiffsPreference(): readonly [boolean, typeof setWordDiffsEnabled] {
  const enabled = useSyncExternalStore(subscribeWordDiffsPreference, readWordDiffsEnabled, serverSnapshot);
  return [enabled, setWordDiffsEnabled];
}
