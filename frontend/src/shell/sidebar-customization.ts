import { useSyncExternalStore } from "react";

/** Sidebar destinations that Codex 26.1218.102019 lets the user show, hide and reorder. */
export type SidebarDestinationId = "codeReview" | "plugins" | "projects" | "automations";

export const SIDEBAR_DESTINATION_ORDER: readonly SidebarDestinationId[] = [
  "codeReview",
  "plugins",
  "projects",
  "automations",
];

export const DEFAULT_PINNED_DESTINATIONS: readonly SidebarDestinationId[] = [
  "codeReview",
  "plugins",
  "projects",
];

export const SIDEBAR_DESTINATION_LABEL_KEYS: Record<SidebarDestinationId, string> = {
  codeReview: "sidebarElectron.codeReviewRouteNavLink",
  plugins: "sidebarElectron.skillsAppsRouteNavLink",
  projects: "sidebarElectron.projectsNavLink",
  automations: "sidebarElectron.inboxRouteNavLink",
};

export interface SidebarCustomizationState {
  readonly order: readonly SidebarDestinationId[];
  readonly pinned: readonly SidebarDestinationId[];
}

const STORAGE_KEY = "minicode.sidebar-customization.v1";

const isDestination = (value: unknown): value is SidebarDestinationId =>
  typeof value === "string" && (SIDEBAR_DESTINATION_ORDER as readonly string[]).includes(value);

export const defaultSidebarCustomization = (): SidebarCustomizationState => ({
  order: [...SIDEBAR_DESTINATION_ORDER],
  pinned: [...DEFAULT_PINNED_DESTINATIONS],
});

function normalize(raw: unknown): SidebarCustomizationState {
  if (!raw || typeof raw !== "object") return defaultSidebarCustomization();
  const input = raw as { order?: unknown; pinned?: unknown };
  const order: SidebarDestinationId[] = [];
  if (Array.isArray(input.order)) {
    for (const value of input.order) {
      if (isDestination(value) && !order.includes(value)) order.push(value);
    }
  }
  for (const id of SIDEBAR_DESTINATION_ORDER) {
    if (!order.includes(id)) order.push(id);
  }
  const pinned: SidebarDestinationId[] = [];
  if (Array.isArray(input.pinned)) {
    for (const value of input.pinned) {
      if (isDestination(value) && !pinned.includes(value)) pinned.push(value);
    }
  } else {
    pinned.push(...DEFAULT_PINNED_DESTINATIONS);
  }
  return { order, pinned };
}

function read(): SidebarCustomizationState {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    return normalize(raw ? JSON.parse(raw) : null);
  } catch {
    return defaultSidebarCustomization();
  }
}

let current: SidebarCustomizationState | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function snapshot(): SidebarCustomizationState {
  if (!current) current = read();
  return current;
}

function commit(next: SidebarCustomizationState) {
  current = normalize(next);
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Storage may be unavailable (private mode, quota); the in-memory state still applies.
  }
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSidebarCustomization(): SidebarCustomizationState {
  return snapshot();
}

export function orderedPinnedDestinations(state: SidebarCustomizationState): SidebarDestinationId[] {
  return state.order.filter((id) => state.pinned.includes(id));
}

export function orderedUnpinnedDestinations(state: SidebarCustomizationState): SidebarDestinationId[] {
  // 49173 BwGo.eU sorts the Codex More menu independently of the
  // manually reordered direct rows (skills, pull requests, tasks, projects).
  const moreOrder: readonly SidebarDestinationId[] = ["plugins", "codeReview", "automations", "projects"];
  return moreOrder.filter((id) => !state.pinned.includes(id));
}

export function setSidebarDestinationPinned(id: SidebarDestinationId, pinned: boolean) {
  const state = snapshot();
  const has = state.pinned.includes(id);
  if (has === pinned) return;
  commit({
    order: state.order,
    pinned: pinned ? [...state.pinned, id] : state.pinned.filter((value) => value !== id),
  });
}

export function reorderSidebarDestinations(order: readonly SidebarDestinationId[]) {
  // Reordering the visible rows must not move a temporarily unavailable
  // destination (e.g. review while disconnected) to the end of the list.
  const state = snapshot();
  const visible = new Set(order);
  let next = 0;
  commit({ order: state.order.map(id => visible.has(id) ? order[next++] : id), pinned: state.pinned });
}

export function resetSidebarCustomization() {
  commit(defaultSidebarCustomization());
}

export function useSidebarCustomization(): SidebarCustomizationState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
