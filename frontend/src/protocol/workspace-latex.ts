import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "./workspace-owner";

export interface LatexDiagnosticItem {
  file: string | null;
  line: number | null;
  message: string;
  severity: string;
}

export interface LatexSourceMapEntry {
  file: number;
  line: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LatexSourceMap {
  version: number;
  root?: string;
  main_file: string;
  files: string[];
  pages: Record<string, LatexSourceMapEntry[]>;
}

export interface LatexSourceLocation {
  path: string;
  line: number;
}

export interface WorkspaceLatexCompileResult {
  ok: boolean;
  compile_id?: string | null;
  compiler: string | null;
  runner?: string | null;
  passes?: number;
  unresolved_references?: boolean;
  pdf_path: string | null;
  relative_pdf_path: string | null;
  source_map?: LatexSourceMap | null;
  diagnostics: LatexDiagnosticItem[];
  log: string;
  error: string | null;
}

/**
 * Resolve a PDF point `(pageNumber, xPt, yPt)` (origin top-left, PDF pt) to the
 * closest workspace `.tex` file & 1-based line number using SyncTeX source map data.
 */
export function resolveLatexSourceLocation(
  sourceMap: LatexSourceMap | null | undefined,
  pageNumber: number,
  xPt: number,
  yPt: number,
): LatexSourceLocation | null {
  if (!sourceMap || !sourceMap.pages || !Number.isFinite(pageNumber) || pageNumber < 1) {
    return null;
  }
  const entries = sourceMap.pages[String(Math.trunc(pageNumber))];
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }

  const resolveFilePath = (fileIndex: number): string => {
    const candidate = sourceMap.files?.[fileIndex];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().replace(/\\/g, "/");
    }
    return sourceMap.main_file.replace(/\\/g, "/");
  };

  // Pass 1: exact or padded (4pt) bounding-box hit, preferring smallest enclosing box.
  const PAD = 4;
  let bestContained: LatexSourceMapEntry | null = null;
  let bestContainedArea = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    if (!Number.isFinite(entry.line) || entry.line < 1) continue;
    const left = entry.x - PAD;
    const right = entry.x + Math.max(1, entry.w) + PAD;
    const top = entry.y - PAD;
    const bottom = entry.y + Math.max(1, entry.h) + PAD;
    if (xPt >= left && xPt <= right && yPt >= top && yPt <= bottom) {
      const area = Math.max(1, entry.w) * Math.max(1, entry.h);
      if (area < bestContainedArea) {
        bestContainedArea = area;
        bestContained = entry;
      }
    }
  }
  if (bestContained) {
    return {
      path: resolveFilePath(bestContained.file),
      line: Math.max(1, Math.trunc(bestContained.line)),
    };
  }

  // Pass 2: nearest box on the page (vertical distance weighted 3x heavier than horizontal
  // so clicking in line margins reliably selects that line).
  let bestNearest: LatexSourceMapEntry | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    if (!Number.isFinite(entry.line) || entry.line < 1) continue;
    const right = entry.x + Math.max(1, entry.w);
    const bottom = entry.y + Math.max(1, entry.h);
    const dx = xPt < entry.x ? entry.x - xPt : xPt > right ? xPt - right : 0;
    const dy = yPt < entry.y ? entry.y - yPt : yPt > bottom ? yPt - bottom : 0;
    const score = dx * dx + (dy * 3) * (dy * 3);
    if (score < bestScore) {
      bestScore = score;
      bestNearest = entry;
    }
  }
  if (!bestNearest) return null;
  return {
    path: resolveFilePath(bestNearest.file),
    line: Math.max(1, Math.trunc(bestNearest.line)),
  };
}

export async function compileWorkspaceLatex(
  relativePath: string,
  workingDirectory: string,
): Promise<WorkspaceLatexCompileResult> {
  const url = new URL("/api/workspace/latex/compile", apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(),
      },
      body: JSON.stringify({ path: relativePath }),
    },
    { timeoutMs: 65_000 },
  );
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  return (await response.json()) as WorkspaceLatexCompileResult;
}
