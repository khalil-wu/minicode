import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import { readFileWorkspacePreview } from "../protocol/file-workspace";
import { normalizeWorkspacePath } from "../lib/workspace-path";
import { runtime } from "../desktop/runtime";
import type { WorkspaceFileOwner } from "../stores/types";

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
}

export interface DelimitedLayout {
  bom: boolean;
  rows: { width: number; quoted?: Set<number>; formulaSources?: Map<number, string>; ending: string }[];
}

/**
 * RFC 4180 compliant CSV / TSV record parser supporting quoted fields,
 * escaped quotes (""), embedded CR/LF newlines, custom delimiter (comma or tab),
 * and preserving legitimate empty fields while trimming only trailing all-empty rows.
 */
export function parseDelimitedRecords(content: string, delimiter: "," | "\t" = ",", layout?: DelimitedLayout): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let quoted: Set<number> | undefined;
  function finishRow(ending: string) {
    row.push(field);
    layout?.rows.push({ width: row.length, quoted, ending });
    records.push(row);
    row = [];
    quoted = undefined;
    field = "";
    fieldStarted = false;
  }

  const normalized = content.replace(/^\uFEFF/, "");
  if (normalized.length === 0) return [];

  for (let i = 0; i < normalized.length; i += 1) {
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

    if (ch === '"' && !fieldStarted) {
      if (layout) (quoted ??= new Set()).add(row.length);
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\r" || ch === "\n") {
      const ending = ch === "\r" && normalized[i + 1] === "\n" ? "\r\n" : ch;
      i += ending.length - 1;
      finishRow(ending);
    } else {
      field += ch;
      fieldStarted = true;
    }
  }

  // Preview stays permissive. Editable sources must round-trip intact.
  if (layout && inQuotes) throw new Error("Unterminated quoted field.");
  if (fieldStarted || field.length > 0 || row.length > 0) finishRow("");
  if (layout) return records;

  // Only remove trailing all-empty rows (matching Codex 697097.19f96cd070.js parser).
  while (records.length > 0 && records[records.length - 1].every((cell) => cell.length === 0)) {
    records.pop();
  }

  if (records.length === 0) return [];
  const columnCount = records.reduce((max, rec) => Math.max(max, rec.length), 0);
  return records.map((rec) =>
    rec.length < columnCount
      ? [...rec, ...Array.from({ length: columnCount - rec.length }, () => "")]
      : rec,
  );
}

/**
 * RFC 4180 compliant CSV / TSV parser supporting quoted fields,
 * escaped quotes (""), and embedded newlines.
 */
export function parseDelimitedTable(content: string, delimiter: "," | "\t" = ","): ParsedDelimitedTable {
  const records = parseDelimitedRecords(content, delimiter).filter((rec) => rec.some((cell) => cell.length > 0));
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

  // Standard URL syntax: https://github.com/owner/repo.git or https://github.com/owner/repo/pull/12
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

export interface GitDeliveryGitHubPayload {
  branch?: string;
  repo_root?: string;
  remote_url?: string;
  repository?: string;
  pull_request?: { url?: string | null } | null;
  github?: {
    host?: string;
    branch?: string;
    remote_url?: string;
    repository?: string;
    pr_url?: string;
    pull_request?: { url?: string | null } | null;
  } | null;
}

/**
 * Resolve a repository remote/web URL strictly from structured `/api/workspace/git/delivery`
 * metadata (including remote_url, host+repository, or PR URL) without touching protected `.git/config`.
 */
export function resolveGitHubRemoteFromDelivery(delivery: GitDeliveryGitHubPayload | null | undefined): string {
  if (!delivery || typeof delivery !== "object") return "";
  const direct = (delivery.github?.remote_url || delivery.remote_url || "").trim();
  if (direct) return direct;

  const host = (delivery.github?.host || "github.com").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const repository = (delivery.github?.repository || delivery.repository || "").trim().replace(/^\/+|\/+$/g, "");
  if (host && repository && repository.includes("/")) {
    return `https://${host}/${repository}`;
  }

  const prUrl = (
    delivery.pull_request?.url
    || delivery.github?.pull_request?.url
    || delivery.github?.pr_url
    || ""
  ).trim();
  if (prUrl) {
    const parsed = parseGitRemoteToWebBase(prUrl);
    if (parsed) return parsed.baseUrl;
  }

  return "";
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

export type LspReferenceKind = "definition" | "read" | "write" | "calls";
export type LspReferenceFilter = "all" | LspReferenceKind;
export type LspNavMethod = "definition" | "typeDefinition" | "implementation" | "references";
export type FileViewerLspStatus = "ready" | "indexing" | "paused" | "unavailable" | "unsupported";
export type LspQueryStatus =
  | "success"
  | "unconfigured"
  | "incomplete"
  | "paused"
  | "unavailable"
  | "unsupported"
  | "timeout"
  | "cancelled"
  | "error";
export type LspRawReferenceType = "declaration" | "write" | "call" | "read";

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
  referenceType?: LspRawReferenceType;
}

const BACKEND_BUILTIN_LSP_LANGUAGES = new Set([
  "python",
  "yaml",
  "c",
  "cpp",
  "go",
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "java",
  "kotlin",
  "swift",
  "latex",
]);

export function getLanguageServerMode(language: string): "backend" | "unsupported" {
  const normalized = (language || "").trim().toLowerCase();
  if (BACKEND_BUILTIN_LSP_LANGUAGES.has(normalized)) return "backend";
  return "unsupported";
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

const COMMON_CODE_KEYWORDS = new Set([
  "export", "import", "from", "default", "const", "let", "var", "function", "async", "await",
  "return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "try",
  "catch", "finally", "throw", "new", "typeof", "instanceof", "void", "class", "extends",
  "implements", "interface", "type", "enum", "public", "private", "protected", "readonly",
  "static", "def", "lambda", "pass", "yield", "with", "as", "in", "is", "not", "and", "or",
  "fn", "pub", "mod", "use", "struct", "trait", "impl", "mut", "match", "func", "package",
  "true", "false", "null", "undefined", "None", "True", "False", "self", "this",
]);

function firstPreferredIdentifierInLine(lineText: string): { name: string; character: number } | null {
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let firstMatch: { name: string; character: number } | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(lineText)) !== null) {
    const candidate = { name: match[0], character: match.index };
    if (!firstMatch) firstMatch = candidate;
    if (!COMMON_CODE_KEYWORDS.has(match[0])) {
      return candidate;
    }
  }
  return firstMatch;
}

function textOffsetWithinContainer(container: Element, targetNode: Node, targetOffset: number): number | null {
  if (!container.contains(targetNode)) return null;
  try {
    const range = document.createRange();
    range.selectNodeContents(container);
    range.setEnd(targetNode, targetOffset);
    return range.toString().length;
  } catch {
    return null;
  }
}

/**
 * Resolve the exact identifier & 0-based character column under a right-click mouse event:
 * 1. Explicit text selection on the line
 * 2. Native `caretRangeFromPoint` / `caretPositionFromPoint` inside the line's code element
 * 3. Clicked syntax-highlighted token `<span>` offset inside the code element
 * 4. Fallback to the first non-keyword identifier on the line
 */
export function resolveIdentifierFromMouseEvent(
  event: { clientX: number; clientY: number; target: EventTarget | null; currentTarget?: EventTarget | null },
  lineText: string,
): { name: string; character: number } | null {
  const currentEl = event.currentTarget instanceof Element ? event.currentTarget : null;
  const targetEl = event.target instanceof Element
    ? event.target
    : event.target instanceof Node
      ? event.target.parentElement
      : null;
  const codeContainer =
    currentEl?.querySelector("code, [data-diff-text]")
    ?? targetEl?.closest("code, [data-diff-text]")
    ?? currentEl;

  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  const selText = sel?.toString().trim() || "";
  if (selText && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(selText)) {
    if (codeContainer && sel && sel.rangeCount > 0) {
      const selRange = sel.getRangeAt(0);
      const exactOffset = textOffsetWithinContainer(codeContainer, selRange.startContainer, selRange.startOffset);
      if (exactOffset !== null) {
        const hit = extractIdentifierAtOffset(lineText, exactOffset);
        if (hit && hit.name === selText) return hit;
      }
    }
    const idx = lineText.indexOf(selText);
    if (idx >= 0) return { name: selText, character: idx };
  }

  if (codeContainer && typeof document !== "undefined" && (event.clientX > 0 || event.clientY > 0)) {
    const docWithCaret = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    let caretNode: Node | null = null;
    let caretOffset = 0;
    if (typeof docWithCaret.caretRangeFromPoint === "function") {
      const range = docWithCaret.caretRangeFromPoint(event.clientX, event.clientY);
      if (range) {
        caretNode = range.startContainer;
        caretOffset = range.startOffset;
      }
    } else if (typeof docWithCaret.caretPositionFromPoint === "function") {
      const pos = docWithCaret.caretPositionFromPoint(event.clientX, event.clientY);
      if (pos) {
        caretNode = pos.offsetNode;
        caretOffset = pos.offset;
      }
    }
    if (caretNode) {
      const offset = textOffsetWithinContainer(codeContainer, caretNode, caretOffset);
      if (offset !== null) {
        const hit = extractIdentifierAtOffset(lineText, offset);
        if (hit) return hit;
      }
    }
  }

  // Fallback for syntax-highlighted token spans (e.g. clicking directly on a <span> token in JSDOM or browsers without caretRangeFromPoint)
  if (codeContainer && targetEl && targetEl !== codeContainer && codeContainer.contains(targetEl)) {
    const tokenStart = textOffsetWithinContainer(codeContainer, targetEl, 0);
    if (tokenStart !== null) {
      const tokenText = targetEl.textContent || "";
      const tokenIdent = firstPreferredIdentifierInLine(tokenText);
      if (tokenIdent) {
        const hit = extractIdentifierAtOffset(lineText, tokenStart + tokenIdent.character);
        if (hit) return hit;
      }
    }
  }

  return firstPreferredIdentifierInLine(lineText);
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

function normalizeRawReferenceType(raw: unknown): LspRawReferenceType | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "declaration" || normalized === "definition") return "declaration";
  if (normalized === "write") return "write";
  if (normalized === "call" || normalized === "calls") return "call";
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
    const rawRefType = normalizeRawReferenceType(record.referenceType);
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

let viewerLspRevision = 1;
const VIEWER_LSP_CLIENT_ID = `file-viewer-lsp-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2, 10)}`;
const FALLBACK_WINDOW_INSTANCE_ID = `viewer-win-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2, 10)}`;
const FALLBACK_WINDOW_BINDING_TOKEN = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
  ? crypto.randomUUID()
  : `viewer-bind-${Math.random().toString(36).slice(2)}-${Date.now()}`;

export function resolveEditorLanguageWindowIdentity(): {
  windowOwnerId: string;
  windowInstanceId: string;
  windowBindingToken: string;
} {
  const rt = runtime();
  return {
    windowOwnerId: rt?.windowOwnerId || "primary",
    windowInstanceId: rt?.windowInstanceId || FALLBACK_WINDOW_INSTANCE_ID,
    windowBindingToken: rt?.windowBindingToken || FALLBACK_WINDOW_BINDING_TOKEN,
  };
}

export interface LspServerStatusProbe {
  status: FileViewerLspStatus | null;
  reason?: string;
  serverId?: string;
  capabilities?: Record<string, unknown> | null;
}

export async function probeFileViewerLspStatus(options: {
  workspaceRoot: string;
  language: string;
  signal?: AbortSignal;
}): Promise<LspServerStatusProbe> {
  const mode = getLanguageServerMode(options.language);
  if (mode === "unsupported") {
    return { status: "unsupported", reason: "unsupported_language", capabilities: {} };
  }
  if (!options.workspaceRoot) {
    return { status: null };
  }
  const url = new URL("/api/workspace/language/status", apiBase());
  url.searchParams.set("workspace_root", options.workspaceRoot);
  url.searchParams.set("language", options.language);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  try {
    const response = await fetchWithTimeout(url, {
      method: "GET",
      headers: authHeaders(),
      signal: options.signal,
    });
    if (!response.ok) {
      return { status: null };
    }
    const payload = (await response.json()) as {
      status?: unknown;
      reason?: unknown;
      server_id?: unknown;
      capabilities?: unknown;
    };
    const rawStatus = typeof payload?.status === "string" ? payload.status : "";
    if (
      rawStatus === "ready"
      || rawStatus === "paused"
      || rawStatus === "unavailable"
      || rawStatus === "unsupported"
      || rawStatus === "indexing"
    ) {
      return {
        status: rawStatus,
        reason: typeof payload.reason === "string" ? payload.reason : undefined,
        serverId: typeof payload.server_id === "string" ? payload.server_id : undefined,
        capabilities: payload.capabilities && typeof payload.capabilities === "object"
          ? (payload.capabilities as Record<string, unknown>)
          : null,
      };
    }
    return { status: null };
  } catch {
    return { status: null };
  }
}

export interface LspQueryOutcome {
  ok: boolean;
  status: LspQueryStatus;
  locations: LspLocationEntry[];
  disabled?: boolean;
  disabledReason?: string;
  error?: string;
  warning?: string;
  capabilities?: Record<string, unknown>;
  engine?: "backend_lsp";
}

function parseErrorDetailPayload(bodyText: string): { status?: string; code?: string; message?: string } {
  try {
    const parsed = JSON.parse(bodyText) as { detail?: unknown };
    if (parsed && typeof parsed === "object" && parsed.detail && typeof parsed.detail === "object") {
      const detail = parsed.detail as Record<string, unknown>;
      return {
        status: typeof detail.status === "string" ? detail.status : undefined,
        code: typeof detail.code === "string" ? detail.code : undefined,
        message: typeof detail.message === "string" ? detail.message : undefined,
      };
    }
  } catch {
    // Not structured JSON error detail.
  }
  return {};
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
  if (options.signal?.aborted) {
    return { ok: false, status: "cancelled", locations: [], engine: "backend_lsp" };
  }

  const mode = getLanguageServerMode(options.language);
  if (mode === "unsupported") {
    return {
      ok: false,
      status: "unsupported",
      locations: [],
      engine: "backend_lsp",
      error: `This action is not supported for ${options.language || "this file"}.`,
    };
  }

  const url = new URL("/api/workspace/language", apiBase());
  url.searchParams.set("workspace_root", options.workspaceRoot);
  const requestOwner = workspaceRequestOwner();
  appendWorkspaceOwner(url, requestOwner);

  const identity = resolveEditorLanguageWindowIdentity();
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-minicode-window-binding-token": identity.windowBindingToken,
  };

  try {
    const response = await fetchWithTimeout(url, {
      method: "POST",
      headers: authHeaders(headers),
      signal: options.signal,
      body: JSON.stringify({
        window_owner_id: identity.windowOwnerId,
        window_instance_id: identity.windowInstanceId,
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
    if (options.signal?.aborted) {
      return { ok: false, status: "cancelled", locations: [], engine: "backend_lsp" };
    }
    if (!response.ok) {
      const text = await response.text();
      const structured = parseErrorDetailPayload(text);
      const message = structured.message || errorMessageFromResponseText(text, response.statusText);
      const status: LspQueryStatus =
        structured.status === "timeout" || response.status === 504
          ? "timeout"
          : structured.status === "unavailable" || response.status === 503
            ? "unavailable"
            : structured.status === "unsupported" || response.status === 422
              ? "unsupported"
              : "error";
      return {
        ok: false,
        status,
        locations: [],
        engine: "backend_lsp",
        error: message,
      };
    }
    const payload = (await response.json()) as {
      result?: unknown;
      capabilities?: Record<string, unknown>;
      status?: string;
      disabled?: boolean;
      disabled_reason?: string;
      cancelled?: boolean;
      cancelled_reason?: string;
    };
    if (options.signal?.aborted) {
      return { ok: false, status: "cancelled", locations: [], engine: "backend_lsp" };
    }
    if (payload.disabled || payload.status === "paused") {
      return {
        ok: false,
        status: "paused",
        locations: [],
        disabled: true,
        disabledReason: payload.disabled_reason,
        engine: "backend_lsp",
        capabilities: payload.capabilities,
        error: payload.disabled_reason || `Code Navigation is paused for ${options.language}.`,
      };
    }
    if (payload.cancelled) {
      return {
        ok: false,
        status: "cancelled",
        locations: [],
        engine: "backend_lsp",
        capabilities: payload.capabilities,
        error: payload.cancelled_reason,
      };
    }
    if (payload.status === "unsupported") {
      return {
        ok: false,
        status: "unsupported",
        locations: [],
        engine: "backend_lsp",
        capabilities: payload.capabilities,
        error: `This action (${options.method}) is not supported by the ${options.language} language server.`,
      };
    }
    const lines = options.content.split(/\r?\n/);
    const locations = normalizeLspLocations(
      payload.result,
      options.workspaceRoot,
      options.filePath,
      lines,
      options.symbolName,
    );
    const resolvedStatus: LspQueryStatus =
      payload.status === "unconfigured"
        ? "unconfigured"
        : payload.status === "incomplete"
          ? "incomplete"
          : "success";
    return {
      ok: true,
      status: resolvedStatus,
      engine: "backend_lsp",
      capabilities: payload.capabilities,
      ...(resolvedStatus === "unconfigured"
        ? { warning: "References may be missing because this file isn't part of a configured project." }
        : resolvedStatus === "incomplete"
          ? { warning: "The language server reported a problem. Results may be incomplete." }
          : {}),
      locations,
    };
  } catch (reason) {
    if (
      options.signal?.aborted
      || (reason instanceof Error && reason.name === "AbortError")
    ) {
      return {
        ok: false,
        status: "cancelled",
        locations: [],
        engine: "backend_lsp",
      };
    }
    const isTimeout = reason instanceof Error && /timeout|timed out/i.test(reason.message);
    return {
      ok: false,
      status: isTimeout ? "timeout" : "error",
      locations: [],
      engine: "backend_lsp",
      error: reason instanceof Error ? reason.message : String(reason),
    };
  }
}
