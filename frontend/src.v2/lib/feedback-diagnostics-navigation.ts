import { useSyncExternalStore } from "react";

export type FeedbackCategory = "bug" | "performance" | "ui" | "other";

export interface FeedbackDiagnosticsRouteState {
  open: boolean;
  initialCategory?: FeedbackCategory;
  initialSummary?: string;
}

let state: FeedbackDiagnosticsRouteState = { open: false };
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function openFeedbackDiagnosticsModal(options?: {
  category?: FeedbackDiagnosticsRouteState["initialCategory"];
  summary?: string;
}): void {
  state = {
    open: true,
    initialCategory: options?.category ?? "bug",
    initialSummary: options?.summary ?? "",
  };
  notify();
}

export function closeFeedbackDiagnosticsModal(): void {
  if (!state.open) return;
  state = { open: false };
  notify();
}

export function getFeedbackDiagnosticsState(): FeedbackDiagnosticsRouteState {
  return state;
}

export function useFeedbackDiagnosticsState(): FeedbackDiagnosticsRouteState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => state,
    () => state,
  );
}
