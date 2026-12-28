import { useSyncExternalStore } from "react";

// App-wide review preferences; the file viewer has separate defaults.
const preferences = {
  loadFullFiles: { key: "load-full-files", initial: true },
  richPreview: { key: "diffRichPreview", initial: false },
  hideWhitespace: { key: "hideDiffWhitespace", initial: false },
  hideImports: { key: "hideDiffImports", initial: false },
  filterGeneratedFiles: { key: "filterGeneratedDiffFiles", initial: false },
  // Pwsp reads the legacy setting only until the viewer has its own choice.
  gitActiveLineBlame: { key: "git-active-line-blame-enabled", initial: false },
  fileSourceGitBlame: { key: "fileSourceGitBlame", get initial(): boolean { return readDiffViewPreference("gitActiveLineBlame"); } },
  wrap: { key: "wrapCodeDiff.2", initial: false },
  filesVisible: { key: "app-shell-file-tree-open", initial: false },
} as const;

const GENERATED_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "podfile.lock",
  "flake.lock",
  "mix.lock",
  "pipfile.lock",
  "shrinkwrap.yaml",
]);

const GENERATED_PATH_PATTERNS = [
  /(?:^|\/)(?:dist|build|out|\.next|\.nuxt|\.svelte-kit|coverage)\//i,
  /\.(?:min\.(?:js|mjs|cjs|css)|map|snap|pb\.go|pb\.ts|pb\.js|pb\.cc|pb\.h|g\.dart|freezed\.dart|generated\.[a-z0-9]+)$/i,
  /_pb2(?:_grpc)?\.py$/i,
  /(?:^|\/)__generated__\//i,
];

/** Matches lockfiles and common auto-generated build artifacts (Codex filterGeneratedFiles). */
export function isGeneratedDiffFile(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").trim();
  if (!normalized) return false;
  const slash = normalized.lastIndexOf("/");
  const base = (slash >= 0 ? normalized.slice(slash + 1) : normalized).toLowerCase();
  if (GENERATED_BASENAMES.has(base)) return true;
  return GENERATED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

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
