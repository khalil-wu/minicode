import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import { normalizeWorkspacePath } from "../lib/workspace-path";
import { runtime } from "../desktop/runtime";

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
}

/**
 * RFC 4180 compliant CSV / TSV parser supporting quoted fields,
 * escaped quotes (""), and embedded newlines.
 */
export function parseDelimitedTable(content: string, delimiter: "," | "\t" = ","): ParsedDelimitedTable {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const normalized = content.replace(/^\uFEFF/, "");
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && normalized[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) {
        records.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) {
      records.push(row);
    }
  }

  if (records.length === 0) return { headers: [], rows: [] };
  const columnCount = records.reduce((max, rec) => Math.max(max, rec.length), 0);
  const headers = Array.from({ length: columnCount }, (_, idx) => records[0][idx]?.trim() || `Column ${idx + 1}`);
  const rows = records.slice(1).map((rec) =>
    Array.from({ length: columnCount }, (_, idx) => rec[idx] ?? ""),
  );
  return { headers, rows };
}

export function isDelimitedTableFile(filePath: string): "," | "\t" | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".csv")) return ",";
  if (lower.endsWith(".tsv")) return "\t";
  return null;
}

export interface FileChangeMarker {
  kind: "addition" | "modification" | "deletion";
  placement: "line" | "before" | "after";
}

export interface FileChangeHunk {
  index: number;
  startLine: number;
  endLine: number;
  kind: FileChangeMarker["kind"];
}

export function extractFileChangeHunks(changes: ReadonlyMap<number, FileChangeMarker[]>): FileChangeHunk[] {
  const lines = Array.from(changes.keys()).sort((a, b) => a - b);
  if (lines.length === 0) return [];
  const hunks: FileChangeHunk[] = [];
  let start = lines[0];
  let end = lines[0];
  let kind = changes.get(lines[0])?.[0]?.kind ?? "modification";

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const lineKind = changes.get(line)?.[0]?.kind ?? "modification";
    if (line <= end + 1 && lineKind === kind) {
      end = line;
    } else {
      hunks.push({ index: hunks.length, startLine: start, endLine: end, kind });
      start = line;
      end = line;
      kind = lineKind;
    }
  }
  hunks.push({ index: hunks.length, startLine: start, endLine: end, kind });
  return hunks;
}

export function parseGitRemoteToWebBase(remoteUrl: string): { host: string; owner: string; repo: string; baseUrl: string } | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // SSH SCP-like syntax: git@github.com:owner/repo.git
  const scpMatch = /^(?:[^@]+@)?([^:\/]+):([^\/]+)\/(.+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) {
    const [, host, owner, repo] = scpMatch;
    return { host, owner, repo, baseUrl: `https://${host}/${owner}/${repo}` };
  }

  // Standard URL syntax: https://github.com/owner/repo.git or ssh://git@github.com/owner/repo.git
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (segments.length < 2) return null;
    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/i, "");
    return {
      host: parsed.hostname,
      owner,
      repo,
      baseUrl: `https://${parsed.hostname}/${owner}/${repo}`,
    };
  } catch {
    return null;
  }
}

export function extractOriginRemoteFromGitConfig(gitConfigText: string): string | null {
  let inOrigin = false;
  let fallbackUrl: string | null = null;
  for (const rawLine of gitConfigText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    const urlMatch = /^url\s*=\s*(.+)$/i.exec(line);
    if (urlMatch) {
      const value = urlMatch[1].trim();
      if (inOrigin) return value;
      if (!fallbackUrl) fallbackUrl = value;
    }
  }
  return fallbackUrl;
}

export function buildGitHubBlobUrl(options: {
  remoteUrl: string;
  branch?: string;
  relativePath: string;
  line?: number;
}): string | null {
  const parsed = parseGitRemoteToWebBase(options.remoteUrl);
  if (!parsed) return null;
  const branch = (options.branch || "main").trim() || "main";
  const cleanRel = options.relativePath.replace(/^\/+/, "").replaceAll("\\", "/");
  if (!cleanRel) return null;
  const encodedPath = cleanRel.split("/").map(encodeURIComponent).join("/");
  const lineHash = options.line && options.line > 0 ? `#L${options.line}` : "";
  return `${parsed.baseUrl}/blob/${encodeURIComponent(branch)}/${encodedPath}${lineHash}`;
}

export function describeUnsupportedBinaryFile(filePath: string, mediaType: string, isEn: boolean): string {
  const lower = filePath.toLowerCase();
  if (/\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar)$/.test(lower) || /zip|gzip|tar|compressed/i.test(mediaType)) {
    return isEn
      ? "Archive file cannot be previewed inline. Open in your system file manager or extract it first."
      : "压缩归档文件不支持应用内文本预览。请使用外部应用打开或解压后查看。";
  }
  if (/\.(?:exe|dll|so|dylib|bin|wasm|dmg|pkg|app|msi|class|pyc|o|a)$/.test(lower)) {
    return isEn
      ? "Compiled binary or executable file cannot be previewed inline."
      : "编译产物或可执行二进制文件不支持应用内文本预览。";
  }
  if (/\.(?:woff2?|ttf|otf|eot)$/.test(lower) || /^font\//i.test(mediaType)) {
    return isEn
      ? "Font binary file cannot be previewed as source text."
      : "字体二进制文件不支持源码文本预览。";
  }
  if (/\.(?:docx?|xlsx?|pptx?|odt|ods|odp|pages|numbers|key)$/.test(lower)) {
    return isEn
      ? "Office document binary cannot be displayed as plain text. Use Open or Save As to inspect it externally."
      : "Office 办公文档暂不支持纯文本预览，可通过右上角「打开」或「另存为」在外部应用中查看。";
  }
  if (/\.(?:sqlite3?|db|mdb|parquet|avro|arrow|feather|pkl|pt|safetensors|onnx)$/.test(lower)) {
    return isEn
      ? "Structured binary database or model weight file cannot be previewed as text."
      : "二进制数据库或模型权重文件不支持应用内文本预览。";
  }
  return isEn
    ? "In-app preview is not supported for this binary file."
    : "不支持应用内预览。此文件是二进制文件，无法提取可显示文本。";
}

export type LspReferenceFilter = "all" | "read" | "write" | "definition" | "import";
export type LspNavMethod = "definition" | "typeDefinition" | "implementation" | "references";

export interface LspLocationEntry {
  id: string;
  path: string;
  relativePath: string;
  line: number;
  column: number;
  snippet: string;
  kind: Exclude<LspReferenceFilter, "all">;
}

export function extractIdentifierAtOffset(lineText: string, offset: number): { name: string; character: number } | null {
  if (!lineText) return null;
  const clamped = Math.max(0, Math.min(offset, lineText.length - 1));
  const isWord = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
  let idx = clamped;
  if (!isWord(lineText[idx] || "") && idx > 0 && isWord(lineText[idx - 1] || "")) {
    idx -= 1;
  }
  if (!isWord(lineText[idx] || "")) return null;
  let start = idx;
  while (start > 0 && isWord(lineText[start - 1])) start -= 1;
  let end = idx + 1;
  while (end < lineText.length && isWord(lineText[end])) end += 1;
  return { name: lineText.slice(start, end), character: start };
}

export function classifyReferenceKind(snippet: string, symbolName = ""): Exclude<LspReferenceFilter, "all"> {
  const trimmed = snippet.trim();
  if (/^(?:import\b|from\s+\S+\s+import\b|export\s+\{[^}]*\}\s+from\b|require\s*\(|#include\b|use\s+)/.test(trimmed)) {
    return "import";
  }
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|struct|trait|fn|pub\s+fn|pub\s+struct)\b/.test(trimmed)
    || (escaped && new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b`).test(trimmed))
  ) {
    return "definition";
  }
  if (
    escaped
    && (
      new RegExp(`\\b${escaped}\\s*(?:=(?!=)|\\+=|-=|\\*=|\\/=|\\+\\+|--)`).test(trimmed)
      || new RegExp(`(?:\\+\\+|--)\\s*${escaped}\\b`).test(trimmed)
    )
  ) {
    return "write";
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
    const range = (record.range ?? record.targetSelectionRange ?? record.targetRange) as
      | { start?: { line?: number; character?: number } }
      | undefined;
    if (!uri || !range?.start) continue;
    const path = normalizeWorkspacePath(fileUriToLocalPath(uri));
    const line = Math.max(1, Number(range.start.line ?? 0) + 1);
    const column = Math.max(1, Number(range.start.character ?? 0) + 1);
    const relativePath = rootNorm && path.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)
      ? path.slice(rootNorm.length + 1)
      : path;
    const snippet = path.toLowerCase() === currentNorm.toLowerCase()
      ? (currentLines[line - 1] ?? "").trim()
      : `${relativePath}:${line}`;
    results.push({
      id: `${path}:${line}:${column}:${results.length}`,
      path,
      relativePath,
      line,
      column,
      snippet,
      kind: classifyReferenceKind(snippet, symbolName),
    });
  }
  return results;
}

let viewerLspRevision = 1;
const VIEWER_LSP_CLIENT_ID = `file-viewer-lsp-${Math.random().toString(36).slice(2, 10)}`;

export interface LspQueryOutcome {
  ok: boolean;
  locations: LspLocationEntry[];
  disabled?: boolean;
  error?: string;
}

export async function queryFileViewerLsp(options: {
  workspaceRoot: string;
  filePath: string;
  content: string;
  language: string;
  method: LspNavMethod;
  line: number;
  character: number;
  symbolName?: string;
  signal?: AbortSignal;
}): Promise<LspQueryOutcome> {
  const url = new URL("/api/workspace/language", apiBase());
  url.searchParams.set("workspace_root", options.workspaceRoot);
  const requestOwner = workspaceRequestOwner();
  appendWorkspaceOwner(url, requestOwner);

  const rt = runtime();
  const bindingToken = rt?.windowBindingToken || "";
  const windowOwnerId = rt?.windowOwnerId || "minicode-file-viewer";
  const windowInstanceId = rt?.windowInstanceId || "minicode-file-viewer-window";

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(bindingToken ? { "x-minicode-window-binding-token": bindingToken } : {}),
  };

  try {
    const response = await fetchWithTimeout(url, {
      method: "POST",
      headers: authHeaders(headers),
      signal: options.signal,
      body: JSON.stringify({
        window_owner_id: windowOwnerId,
        window_instance_id: windowInstanceId,
        client_id: VIEWER_LSP_CLIENT_ID,
        snapshot_revision: ++viewerLspRevision,
        method: options.method,
        documents: [
          {
            document_id: `viewer:${options.filePath}`,
            model_version: 1,
            path: options.filePath,
            content: options.content,
            language: options.language,
          },
        ],
        line: Math.max(0, options.line - 1),
        character: Math.max(0, options.character),
      }),
    });
    if (!response.ok) {
      const text = await response.text();
      return {
        ok: false,
        locations: [],
        error: errorMessageFromResponseText(text, response.statusText),
      };
    }
    const payload = (await response.json()) as {
      result?: unknown;
      disabled?: boolean;
      disabled_reason?: string;
    };
    if (payload.disabled) {
      return {
        ok: false,
        locations: [],
        disabled: true,
        error: payload.disabled_reason || `Language server for ${options.language} is disabled or not installed.`,
      };
    }
    const lines = options.content.split(/\r?\n/);
    return {
      ok: true,
      locations: normalizeLspLocations(
        payload.result,
        options.workspaceRoot,
        options.filePath,
        lines,
        options.symbolName,
      ),
    };
  } catch (reason) {
    return {
      ok: false,
      locations: [],
      error: reason instanceof Error ? reason.message : String(reason),
    };
  }
}
