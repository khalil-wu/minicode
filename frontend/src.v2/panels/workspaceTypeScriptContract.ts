export const WORKSPACE_TYPESCRIPT_METADATA_URI = "minicode://workspace/index.json";

export interface WorkspaceTypeScriptMetadata {
  workspaceRoot: string;
  sourceFileNames: string[];
  dependencyFileNames?: string[];
  readOnlyFileNames: string[];
  caseSensitive: boolean;
}

/** Captured in the worker alongside a code-fix computation. Indexed files and
 * mirror models have different version counters, so closed files carry their
 * exact content and only mirrors carry a Monaco version. */
export interface WorkspaceTypeScriptCodeFixResult {
  workspaceRoot: string;
  fixes: readonly import("typescript").CodeFixAction[];
  documents: Array<{ fileName: string; content: string; modelVersion?: number; readOnly: boolean }>;
}
