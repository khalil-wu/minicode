import { useSyncExternalStore } from "react";

interface ReviewExpansion {
  expanded: boolean;
  overrides: ReadonlyMap<string, boolean>;
  activePath?: string;
}
const MAX_ROUTES = 20;
const DEFAULT_EXPANSION: ReviewExpansion = Object.freeze({
  expanded: true,
  overrides: new Map<string, boolean>(),
});
const routes = new Map<string, ReviewExpansion>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

// Pure read for useSyncExternalStore: never mutate module-level Map during render.
function get(route: string): ReviewExpansion {
  return routes.get(route) ?? DEFAULT_EXPANSION;
}

// True LRU write: refresh insertion order via delete + set, evicting least-recently-used route.
function update(route: string, value: ReviewExpansion) {
  routes.delete(route);
  routes.set(route, value);
  while (routes.size > MAX_ROUTES) {
    const oldest = routes.keys().next().value;
    if (oldest === undefined || oldest === route) break;
    routes.delete(oldest);
  }
  listeners.forEach(listener => listener());
}

export function clearReviewExpansion(route: string) { routes.delete(route); listeners.forEach(listener => listener()); }

/** In-memory global expansion and per-path overrides survive comparison changes. */
export function useReviewExpansion(route: string) {
  const state = useSyncExternalStore(subscribe, () => get(route));
  return {
    state,
    setFileOpen: (path: string, open: boolean) => {
      const current = get(route);
      update(route, { ...current, overrides: new Map([...current.overrides, [path, open]]) });
    },
    setExpanded: (expanded: boolean) => update(route, { ...get(route), expanded, overrides: new Map() }),
    setActivePath: (activePath?: string) => update(route, { ...get(route), activePath }),
    focusFile: (path: string) => update(route, { expanded: false, overrides: new Map([[path, true]]), activePath: path }),
  };
}
