import { readFileWorkspacePreview } from "../../protocol/file-workspace";
import { normalizeWorkspacePath } from "../../lib/workspace-path";
import type { WorkspaceFileOwner } from "../../stores/types";

export type LspReferenceKind = "definition" | "read" | "write" | "calls";

export interface LspLocationRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface LspSnippetPreview {
  text: string;
  highlightStart: number;
  highlightEnd: number;
}

export interface LspLocationEntry {
  id: string;
  path: string;
  relativePath: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  range: LspLocationRange;
  snippet: string;
  preview?: LspSnippetPreview | null;
  previewStatus: "ready" | "loading" | "unavailable";
  kind?: LspReferenceKind;
  referenceType?: string;
}

export function mapLspReferenceType(raw: unknown): LspReferenceKind | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "declaration" || normalized === "definition") return "definition";
  if (normalized === "write") return "write";
  if (normalized === "call" || normalized === "calls") return "calls";
  if (normalized === "read") return "read";
  return undefined;
}

const PREVIEW_MAX_LENGTH = 512;

/**
 * Extract a displayable code preview window and exact highlight range on a source line
 * (matching Codex Desktop 674193 `en()` with 512-char cap and UTF-16 surrogate pair safety).
 */
export function buildLspSnippetPreview(lineText: string, range: LspLocationRange): LspSnippetPreview {
  const cleanLine = lineText.replace(/\r$/, "");
  const firstNonWs = Math.max(0, cleanLine.search(/\S/u));
  const rawStart = Math.max(0, Math.min(range.start.character, cleanLine.length));
  let rawEnd = range.end.line === range.start.line
    ? Math.max(rawStart, Math.min(range.end.character, cleanLine.length))
    : Math.min(cleanLine.length, rawStart + 1);
  if (rawEnd <= rawStart && rawStart < cleanLine.length) {
    let cursor = rawStart;
    while (cursor < cleanLine.length && /[A-Za-z0-9_$]/.test(cleanLine[cursor])) cursor += 1;
    rawEnd = cursor > rawStart ? cursor : Math.min(cleanLine.length, rawStart + 1);
  }
  let sliceStart = rawEnd - firstNonWs <= PREVIEW_MAX_LENGTH
    ? Math.min(firstNonWs, rawStart)
    : Math.max(0, rawStart - 24);
  if (/[\uDC00-\uDFFF]/u.test(cleanLine.charAt(sliceStart)) && sliceStart > 0) {
    sliceStart -= 1;
  }
  let sliceEnd = Math.min(cleanLine.length, sliceStart + PREVIEW_MAX_LENGTH);
  if (sliceEnd > sliceStart && /[\uD800-\uDBFF]/u.test(cleanLine.charAt(sliceEnd - 1))) {
    sliceEnd -= 1;
  }
  const text = cleanLine.slice(sliceStart, sliceEnd);
  const highlightStart = Math.max(0, Math.min(rawStart - sliceStart, text.length));
  const highlightEnd = Math.max(highlightStart, Math.min(rawEnd - sliceStart, text.length));
  return { text, highlightStart, highlightEnd };
}

/**
 * Position-aware reference classification for real source code lines when a language
 * server returns plain LSP `{ uri, range }` without semantic `referenceType`.
 * Evaluates the exact `[start, end)` token span rather than scanning the whole line,
 * so multiple occurrences on the same line (e.g. `x = compute(x) + compute(1)`) are
 * classified individually.
 */
export function classifyReferenceKindAtRange(
  lineText: string,
  range: LspLocationRange,
  symbolName = "",
): LspReferenceKind {
  const cleanLine = lineText.replace(/\r$/, "");
  const startCol = Math.max(0, Math.min(range.start.character, cleanLine.length));
  let endCol = range.end.line === range.start.line
    ? Math.max(startCol, Math.min(range.end.character, cleanLine.length))
    : startCol;
  if (endCol <= startCol) {
    let cursor = startCol;
    while (cursor < cleanLine.length && /[A-Za-z0-9_$]/.test(cleanLine[cursor])) cursor += 1;
    endCol = cursor > startCol ? cursor : Math.min(cleanLine.length, startCol + symbolName.length);
  }

  const prefix = cleanLine.slice(0, startCol);
  const suffix = cleanLine.slice(endCol);

  // 1. Explicit declaration / definition introducer immediately preceding the token
  if (
    /(?:^|[;{]\s*)(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:function\s*\*?|class|interface|type|enum|def|struct|trait|fn|func|const|let|var|val)\s+$/.test(prefix)
  ) {
    return "definition";
  }
  // Class / object method definition: `  async foo(x: number): void {`
  if (
    /^\s*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(?:\*\s*)?$/.test(prefix)
    && /^\s*(?:<[^>()]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/.test(suffix)
  ) {
    return "definition";
  }

  // 2. Write / assignment / mutation at this exact occurrence
  if (
    /^\s*(?:=(?!=|>)|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<=|>>=|\?\?=|\|\|=|&&=|:=|\+\+|--)/.test(suffix)
    || /(?:\+\+|--)\s*$/.test(prefix)
    || (/^\s*$/.test(prefix) && /^\s*:\s*[^=;{)]+=\s*(?!=|>)/.test(suffix))
  ) {
    return "write";
  }

  // 3. Direct or generic call expression at this exact occurrence
  if (/^\s*(?:<[^>()]*>\s*)?\(/.test(suffix)) {
    return "calls";
  }

  return "read";
}

export function classifyReferenceKind(snippet: string, symbolName = ""): LspReferenceKind {
  const trimmed = snippet.trim();
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (escaped) {
    const match = new RegExp(`\\b${escaped}\\b`).exec(trimmed);
    if (match) {
      return classifyReferenceKindAtRange(
        trimmed,
        {
          start: { line: 0, character: match.index },
          end: { line: 0, character: match.index + match[0].length },
        },
        symbolName,
      );
    }
  }

  const isDeclarationLine =
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|struct|trait|fn|pub\s+fn|pub\s+struct|func)\b/.test(trimmed)
    || (Boolean(escaped) && new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b`).test(trimmed));

  if (isDeclarationLine) {
    if (!escaped || new RegExp(`\\b${escaped}\\b`).test(trimmed)) {
      if (!escaped || new RegExp(`^(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function|class|interface|type|enum|def|struct|trait|fn|pub\\s+fn|pub\\s+struct|func|const|let|var)\\s+(?:\\*\\s*)?${escaped}\\b`).test(trimmed)) {
        return "definition";
      }
    }
  }

  if (
    escaped
    && (
      new RegExp(`\\b${escaped}\\s*(?:=(?!=|>)|\\+=|-=|\\*=|\\/=|\\+\\+|--)`).test(trimmed)
      || new RegExp(`(?:\\+\\+|--)\\s*${escaped}\\b`).test(trimmed)
    )
  ) {
    return "write";
  }

  if (
    escaped
    && new RegExp(`(?:^|[^A-Za-z0-9_$])${escaped}\\s*(?:<[^>()]*>)?\\s*\\(`).test(trimmed)
  ) {
    return "calls";
  }

  return "read";
}

function fileUriToLocalPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  try {
    const parsed = new URL(uri);
    const decoded = decodeURIComponent(parsed.pathname);
    return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return uri.replace(/^file:\/\//, "");
  }
}

export function normalizeLspLocations(
  rawResult: unknown,
  workspaceRoot: string,
  currentFilePath: string,
  currentLines: string[],
  symbolName = "",
): LspLocationEntry[] {
  if (!rawResult) return [];
  const rawList = Array.isArray(rawResult) ? rawResult : [rawResult];
  const rootNorm = normalizeWorkspacePath(workspaceRoot).replace(/\/+$/, "");
  const currentNorm = normalizeWorkspacePath(currentFilePath);
  const results: LspLocationEntry[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const uri = typeof record.uri === "string"
      ? record.uri
      : typeof record.targetUri === "string"
        ? record.targetUri
        : "";
    const rawRange = (record.range ?? record.targetSelectionRange ?? record.targetRange) as
      | { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } }
      | undefined;
    if (!uri || !rawRange?.start) continue;
    const startLine = Math.max(0, Number(rawRange.start.line ?? 0));
    const startChar = Math.max(0, Number(rawRange.start.character ?? 0));
    const endLineZero = rawRange.end ? Math.max(startLine, Number(rawRange.end.line ?? startLine)) : startLine;
    const endChar = rawRange.end ? Math.max(0, Number(rawRange.end.character ?? startChar)) : startChar;
    const range: LspLocationRange = {
      start: { line: startLine, character: startChar },
      end: { line: endLineZero, character: endChar },
    };
    const path = normalizeWorkspacePath(fileUriToLocalPath(uri));
    const line = startLine + 1;
    const column = startChar + 1;
    const endLine = endLineZero + 1;
    const endColumn = endChar + 1;
    const relativePath = rootNorm && path.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)
      ? path.slice(rootNorm.length + 1)
      : path;
    const rawRefType = typeof record.referenceType === "string" ? record.referenceType : undefined;
    // Source snippets are previews; only the language server supplies semantic kinds.
    const serverKind = mapLspReferenceType(record.referenceType);
    const isCurrentFile = path.toLowerCase() === currentNorm.toLowerCase();
    const inlineLineText = typeof record.lineText === "string" ? record.lineText : undefined;

    if (isCurrentFile) {
      const sourceLine = currentLines[line - 1];
      if (sourceLine !== undefined) {
        const preview = buildLspSnippetPreview(sourceLine, range);
        results.push({
          id: `${path}:${line}:${column}:${results.length}`,
          path,
          relativePath,
          line,
          column,
          endLine,
          endColumn,
          range,
          snippet: preview.text,
          preview,
          previewStatus: "ready",
          ...(serverKind ? { kind: serverKind } : {}),
          ...(rawRefType ? { referenceType: rawRefType } : {}),
        });
      } else {
        results.push({
          id: `${path}:${line}:${column}:${results.length}`,
          path,
          relativePath,
          line,
          column,
          endLine,
          endColumn,
          range,
          snippet: "",
          preview: null,
          previewStatus: "unavailable",
          ...(serverKind ? { kind: serverKind } : {}),
          ...(rawRefType ? { referenceType: rawRefType } : {}),
        });
      }
      continue;
    }

    if (inlineLineText !== undefined) {
      const preview = buildLspSnippetPreview(inlineLineText, range);
      results.push({
        id: `${path}:${line}:${column}:${results.length}`,
        path,
        relativePath,
        line,
        column,
        endLine,
        endColumn,
        range,
        snippet: preview.text,
        preview,
        previewStatus: "ready",
        ...(serverKind ? { kind: serverKind } : {}),
        ...(rawRefType ? { referenceType: rawRefType } : {}),
      });
      continue;
    }

    // Cross-file location without inline source text: keep preview pending and NEVER
    // fabricate `${relativePath}:${line}` as a code snippet or default unknown kind to `read`.
    results.push({
      id: `${path}:${line}:${column}:${results.length}`,
      path,
      relativePath,
      line,
      column,
      endLine,
      endColumn,
      range,
      snippet: "",
      preview: undefined,
      previewStatus: "loading",
      ...(serverKind ? { kind: serverKind } : {}),
      ...(rawRefType ? { referenceType: rawRefType } : {}),
    });
  }
  return results;
}

const CROSS_FILE_PREVIEW_CONCURRENCY = 4;

/**
 * Load real source code previews for cross-file LSP locations grouped by unique target file
 * with bounded concurrency (4) and AbortSignal cancellation (matching Codex 674193 `Z`).
 * Classifies unknown locations from the real code line at their exact range; on read failure
 * marks `previewStatus: "unavailable"` without fabricating a snippet or bogus `read` kind.
 */
export async function hydrateCrossFileLspPreviews(options: {
  locations: LspLocationEntry[];
  owner: WorkspaceFileOwner;
  symbolName?: string;
  signal?: AbortSignal;
  concurrency?: number;
  onProgress?: (updated: LspLocationEntry[]) => void;
}): Promise<LspLocationEntry[]> {
  const pendingIndicesByFile = new Map<string, { targetPath: string; indices: number[] }>();
  options.locations.forEach((entry, idx) => {
    if (entry.previewStatus !== "loading") return;
    const key = entry.path.toLowerCase();
    const existing = pendingIndicesByFile.get(key);
    if (existing) {
      existing.indices.push(idx);
    } else {
      pendingIndicesByFile.set(key, { targetPath: entry.path, indices: [idx] });
    }
  });

  if (pendingIndicesByFile.size === 0 || options.signal?.aborted) {
    return options.locations;
  }

  const current = [...options.locations];
  const queue = Array.from(pendingIndicesByFile.values());
  const concurrency = Math.max(1, Math.min(options.concurrency ?? CROSS_FILE_PREVIEW_CONCURRENCY, queue.length));
  let cursor = 0;

  const worker = async () => {
    while (cursor < queue.length) {
      if (options.signal?.aborted) return;
      const item = queue[cursor];
      cursor += 1;
      let fileLines: string[] | null = null;
      try {
        const preview = await readFileWorkspacePreview(options.owner, item.targetPath, options.signal);
        if (options.signal?.aborted) return;
        if (preview && preview.kind !== "binary" && typeof preview.content === "string") {
          fileLines = preview.content.split(/\r?\n/);
        }
      } catch (reason) {
        if (options.signal?.aborted || (reason instanceof Error && reason.name === "AbortError")) {
          return;
        }
        fileLines = null;
      }
      if (options.signal?.aborted) return;
      for (const idx of item.indices) {
        const entry = current[idx];
        const lineText = fileLines ? fileLines[entry.line - 1] : undefined;
        if (lineText !== undefined) {
          const preview = buildLspSnippetPreview(lineText, entry.range);
          const serverKind = entry.referenceType ? mapLspReferenceType(entry.referenceType) : undefined;
          current[idx] = {
            ...entry,
            snippet: preview.text,
            preview,
            previewStatus: "ready",
            ...(serverKind ? { kind: serverKind } : {}),
          };
        } else {
          current[idx] = {
            ...entry,
            snippet: "",
            preview: null,
            previewStatus: "unavailable",
          };
        }
      }
      if (!options.signal?.aborted) {
        options.onProgress?.([...current]);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return current;
}
