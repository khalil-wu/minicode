import { useSyncExternalStore } from "react";

// App-wide review preferences; the file viewer has separate defaults.
const preferences = {
  loadFullFiles: { key: "load-full-files", initial: true },
  richPreview: { key: "diffRichPreview", initial: false },
  hideWhitespace: { key: "hideDiffWhitespace", initial: false },
  hideImports: { key: "hideDiffImports", initial: false },
  wrap: { key: "wrapCodeDiff.2", initial: false },
  filesVisible: { key: "app-shell-file-tree-open", initial: false },
} as const;

export type DiffViewPreference = keyof typeof preferences;
const listeners = new Set<() => void>();
const memoryFallback = new Map<DiffViewPreference, boolean>();
const notify = () => listeners.forEach(listener => listener());
const onStorage = (event: StorageEvent) => {
  try {
    if (event.storageArea !== localStorage) return;
  } catch {
    return;
  }
  if (event.key === null) {
    memoryFallback.clear();
    notify();
    return;
  }
  const matched = (Object.entries(preferences) as Array<[DiffViewPreference, { key: string; initial: boolean }]>)
    .find(([, preference]) => preference.key === event.key);
  if (matched) {
    memoryFallback.delete(matched[0]);
    notify();
  }
};

export function readDiffViewPreference(name: DiffViewPreference): boolean {
  const preference = preferences[name];
  try {
    const stored = localStorage.getItem(preference.key);
    if (stored === null) return memoryFallback.get(name) ?? preference.initial;
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed === "boolean") return parsed;
    try { localStorage.removeItem(preference.key); } catch { /* ignore */ }
    return memoryFallback.get(name) ?? preference.initial;
  } catch {
    try { localStorage.removeItem(preference.key); } catch { /* ignore */ }
    return memoryFallback.get(name) ?? preference.initial;
  }
}

export function setDiffViewPreference(name: DiffViewPreference, enabled: boolean): void {
  const normalized = Boolean(enabled);
  try {
    localStorage.setItem(preferences[name].key, JSON.stringify(normalized));
    memoryFallback.delete(name);
  } catch {
    memoryFallback.set(name, normalized);
  }
  notify();
}

export function notifyDiffViewPreferenceChanged(name: DiffViewPreference, fallbackValue?: boolean): void {
  if (fallbackValue !== undefined) {
    try {
      if (localStorage.getItem(preferences[name].key) === null) {
        memoryFallback.set(name, Boolean(fallbackValue));
      } else {
        memoryFallback.delete(name);
      }
    } catch {
      memoryFallback.set(name, Boolean(fallbackValue));
    }
  } else {
    memoryFallback.delete(name);
  }
  notify();
}

export function subscribeDiffViewPreference(listener: () => void): () => void {
  if (listeners.size === 0 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useDiffViewPreference(name: DiffViewPreference): readonly [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribeDiffViewPreference, () => readDiffViewPreference(name), () => preferences[name].initial);
  return [enabled, value => setDiffViewPreference(name, value)];
}
