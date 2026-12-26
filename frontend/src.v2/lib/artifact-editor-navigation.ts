import { useSyncExternalStore } from "react";
import type { WorkspaceRequestOwner } from "../protocol/workspace-owner";

export type ArtifactSourceFormat = "xlsx" | "pptx" | "csv" | "tsv";

export interface ArtifactEditorRoute {
  open: boolean;
  // A null owner is an explicit home workspace. Missing means no verified read.
  workspaceOwner?: WorkspaceRequestOwner | null;
  importId?: number;
  artifactType: "spreadsheet" | "presentation";
  sessionId?: string | null;
  filePath?: string | null;
  workspaceRoot?: string | null;
  title?: string;
  initialCsvContent?: string;
  delimiter?: "," | "\t";
  sourceFormat?: ArtifactSourceFormat;
  sourceBytesBase64?: string;
}

const CLOSED_ROUTE: ArtifactEditorRoute = {
  open: false,
  artifactType: "spreadsheet",
  sessionId: null,
  filePath: null,
  workspaceRoot: null,
  title: undefined,
  initialCsvContent: undefined,
  delimiter: undefined,
  sourceFormat: undefined,
  sourceBytesBase64: undefined,
};

let nextImportId = 0;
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

export function openArtifactEditor(params: Omit<ArtifactEditorRoute, "open" | "importId">): void {
  currentRoute = {
    open: true,
    workspaceOwner: params.workspaceOwner,
    importId: params.sourceBytesBase64 != null && !params.sessionId ? ++nextImportId : undefined,
    artifactType: params.artifactType,
    sessionId: params.sessionId ?? null,
    filePath: params.filePath ?? null,
    workspaceRoot: params.workspaceRoot ?? null,
    title: params.title,
    initialCsvContent: params.initialCsvContent,
    delimiter: params.delimiter,
    sourceFormat: params.sourceFormat,
    sourceBytesBase64: params.sourceBytesBase64,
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
