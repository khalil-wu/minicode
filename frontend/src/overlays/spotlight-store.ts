import { create } from "zustand";

export type UnifiedSearchScope =
  | "all"
  | "chats"
  | "actions"
  | "files"
  | "text"
  | "browser"
  | "skills";

/** Direction used by the chat switcher shortcuts (Codex chat-search-command-menu). */
export type SpotlightChatDirection = "previous" | "next";

export interface SpotlightDirectionRequest {
  direction: SpotlightChatDirection;
  sequence: number;
}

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

export function isValidSpotlightReturnFocus(target: HTMLElement | null): HTMLElement | null {
  if (!target || target === document.body || !target.isConnected) return null;
  if (target.closest("[hidden], [inert]")) return null;
  const chat = document.getElementById("workbench-main-chat");
  if (chat && chat.contains(target)) {
    if (chat.dataset.inputSurface === "workbench") return null;
    // CodeWorkspaceFrame sets aria-hidden="true" on #workbench-main-chat while
    // an app overlay is open; that attribute clears on close before useFocusTrap
    // restores focus. Still reject aria-hidden on inner or outer ancestors.
    for (let node: HTMLElement | null = target; node; node = node.parentElement) {
      if (node !== chat && node.getAttribute("aria-hidden") === "true") return null;
    }
    return target;
  }
  if (target.closest('[aria-hidden="true"]')) return null;
  return target;
}

interface SpotlightState {
  open: boolean;
  initialScope: UnifiedSearchScope;
  initialQuery: string;
  initialDirection: SpotlightChatDirection | null;
  /** Incremented when the chat switcher shortcut fires while Spotlight is already open. */
  directionRequest: SpotlightDirectionRequest | null;
  returnFocusTo: HTMLElement | null;
  openSpotlight: (options?: {
    scope?: UnifiedSearchScope;
    query?: string;
    direction?: SpotlightChatDirection;
    returnFocusTo?: HTMLElement | null;
  }) => void;
  closeSpotlight: () => void;
  toggleSpotlight: () => void;
}

export const useSpotlightStore = create<SpotlightState>((set) => ({
  open: false,
  initialScope: "all",
  initialQuery: "",
  initialDirection: null,
  directionRequest: null,
  returnFocusTo: null,
  openSpotlight: (options) =>
    set((state) => {
      const direction = options?.direction ?? null;
      const repeatedWhileOpen = state.open && direction !== null;
      return {
        open: true,
        initialScope: options?.scope ?? "all",
        initialQuery: options?.query ?? "",
        initialDirection: direction,
        directionRequest: repeatedWhileOpen
          ? { direction, sequence: (state.directionRequest?.sequence ?? 0) + 1 }
          : null,
        returnFocusTo: options?.returnFocusTo ?? null,
      };
    }),
  closeSpotlight: () => set({
    open: false,
    initialQuery: "",
    initialDirection: null,
    directionRequest: null,
    returnFocusTo: null,
  }),
  toggleSpotlight: () =>
    set((state) => ({
      open: !state.open,
      initialScope: state.open ? state.initialScope : "all",
      initialQuery: state.open ? "" : state.initialQuery,
      initialDirection: null,
      directionRequest: null,
      returnFocusTo: null,
    })),
}));
