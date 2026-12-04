import { create } from "zustand";

export type UnifiedSearchScope =
  | "all"
  | "chats"
  | "actions"
  | "files"
  | "text"
  | "browser"
  | "skills";

export const UNIFIED_SEARCH_SCOPES: readonly UnifiedSearchScope[] = [
  "all",
  "chats",
  "actions",
  "files",
  "text",
  "browser",
  "skills",
];

const FILE_MASK_HISTORY_KEY = "minicode.spotlight.fileMaskHistory";
const MAX_MASK_HISTORY = 8;

export function readFileMaskHistory(): string[] {
  try {
    const raw = localStorage.getItem(FILE_MASK_HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, MAX_MASK_HISTORY);
  } catch {
    return [];
  }
}

export function rememberFileMask(mask: string): string[] {
  const normalized = mask.trim();
  const current = readFileMaskHistory();
  if (!normalized) return current;
  const next = [normalized, ...current.filter((entry) => entry !== normalized)].slice(0, MAX_MASK_HISTORY);
  try {
    localStorage.setItem(FILE_MASK_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
  return next;
}

export function isStandaloneSpotlightRoute(): boolean {
  if (typeof window === "undefined") return false;
  const pathname = window.location.pathname.replace(/\/+$/, "").toLowerCase();
  const hash = window.location.hash.replace(/^#/, "").replace(/\/+$/, "").toLowerCase();
  return pathname === "/spotlight" || hash === "/spotlight";
}

interface SpotlightState {
  open: boolean;
  initialScope: UnifiedSearchScope;
  initialQuery: string;
  openSpotlight: (options?: { scope?: UnifiedSearchScope; query?: string }) => void;
  closeSpotlight: () => void;
  toggleSpotlight: () => void;
}

export const useSpotlightStore = create<SpotlightState>((set) => ({
  open: false,
  initialScope: "all",
  initialQuery: "",
  openSpotlight: (options) =>
    set({
      open: true,
      initialScope: options?.scope ?? "all",
      initialQuery: options?.query ?? "",
    }),
  closeSpotlight: () => set({ open: false, initialQuery: "" }),
  toggleSpotlight: () =>
    set((state) => ({
      open: !state.open,
      initialScope: state.open ? state.initialScope : "all",
      initialQuery: state.open ? "" : state.initialQuery,
    })),
}));
