import { useSyncExternalStore } from "react";

export interface ArtifactEditorRoute {
  open: boolean;
  artifactType: "spreadsheet" | "presentation";
  sessionId?: string | null;
  filePath?: string | null;
  title?: string;
  initialCsvContent?: string;
}

const CLOSED_ROUTE: ArtifactEditorRoute = {
  open: false,
  artifactType: "spreadsheet",
  sessionId: null,
  filePath: null,
  title: undefined,
  initialCsvContent: undefined,
};

let currentRoute: ArtifactEditorRoute = CLOSED_ROUTE;
const routeListeners = new Set<() => void>();
const notifyRoute = () => {
  for (const listener of routeListeners) listener();
};

export function subscribeArtifactEditorRoute(listener: () => void): () => void {
  routeListeners.add(listener);
  return () => {
    routeListeners.delete(listener);
  };
}

export function getArtifactEditorRoute(): ArtifactEditorRoute {
  return currentRoute;
}

export function useArtifactEditorRoute(): ArtifactEditorRoute {
  return useSyncExternalStore(
    subscribeArtifactEditorRoute,
    getArtifactEditorRoute,
    () => CLOSED_ROUTE,
  );
}

export function openArtifactEditor(params: {
  artifactType: "spreadsheet" | "presentation";
  sessionId?: string | null;
  filePath?: string | null;
  title?: string;
  initialCsvContent?: string;
}): void {
  currentRoute = {
    open: true,
    artifactType: params.artifactType,
    sessionId: params.sessionId ?? null,
    filePath: params.filePath ?? null,
    title: params.title,
    initialCsvContent: params.initialCsvContent,
  };
  notifyRoute();
}

export function closeArtifactEditor(): void {
  if (!currentRoute.open) return;
  currentRoute = CLOSED_ROUTE;
  notifyRoute();
}

export function detectArtifactTypeForPath(filePath: string): "spreadsheet" | "presentation" | null {
  const lower = filePath.trim().toLowerCase();
  if (/\.(xlsx|xls|xlsm|ods|csv|tsv)$/.test(lower)) return "spreadsheet";
  if (/\.(pptx|ppt|odp|key)$/.test(lower)) return "presentation";
  return null;
}
