import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import { searchWorkspaceText } from "../protocol/workspace-search";
import { normalizeWorkspacePath } from "../lib/workspace-path";
import { runtime } from "../desktop/runtime";

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
}

/**
 * RFC 4180 compliant CSV / TSV record parser supporting quoted fields,
 * escaped quotes (""), embedded CR/LF newlines, custom delimiter (comma or tab),
 * and preserving legitimate empty fields while trimming only trailing all-empty rows.
 */
export function parseDelimitedRecords(content: string, delimiter: "," | "\t" = ","): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;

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
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && normalized[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      fieldStarted = false;
      records.push(row);
      row = [];
    } else {
      field += ch;
      fieldStarted = true;
    }
  }

  if (fieldStarted || field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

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

export type LspReferenceFilter = "all" | "definition" | "read" | "write" | "calls";
export type LspNavMethod = "definition" | "typeDefinition" | "implementation" | "references";
export type FileViewerLspStatus = "ready" | "indexing" | "unavailable";

export interface LspLocationEntry {
  id: string;
  path: string;
  relativePath: string;
  line: number;
  column: number;
  snippet: string;
  kind: Exclude<LspReferenceFilter, "all">;
}

const BACKEND_BUILTIN_LSP_LANGUAGES = new Set(["python", "yaml", "c", "cpp", "go", "rust"]);
const TS_JS_LANGUAGES = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);

export function getLanguageServerMode(language: string): "backend" | "frontend_ts" | "unsupported" {
  const normalized = (language || "").trim().toLowerCase();
  if (BACKEND_BUILTIN_LSP_LANGUAGES.has(normalized)) return "backend";
  if (TS_JS_LANGUAGES.has(normalized)) return "frontend_ts";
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
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  const selText = sel?.toString().trim() || "";
  if (selText && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(selText)) {
    const idx = lineText.indexOf(selText);
    if (idx >= 0) return { name: selText, character: idx };
  }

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

export function classifyReferenceKind(snippet: string, symbolName = ""): Exclude<LspReferenceFilter, "all"> {
  const trimmed = snippet.trim();
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const isDeclarationLine =
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|struct|trait|fn|pub\s+fn|pub\s+struct|func)\b/.test(trimmed)
    || (Boolean(escaped) && new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b`).test(trimmed));

  if (isDeclarationLine) {
    if (!escaped || new RegExp(`\\b${escaped}\\b`).test(trimmed)) {
      // Distinguish `const x = targetFn()` (call) from `const targetFn = () => ...` (definition)
      if (!escaped || new RegExp(`^(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function|class|interface|type|enum|def|struct|trait|fn|pub\\s+fn|pub\\s+struct|func|const|let|var)\\s+(?:\\*\\s*)?${escaped}\\b`).test(trimmed)) {
        return "definition";
      }
    }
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

export interface LspQueryOutcome {
  ok: boolean;
  locations: LspLocationEntry[];
  disabled?: boolean;
  error?: string;
  engine?: "backend_lsp" | "frontend_ts";
}

async function queryLocalTsJsNavigation(options: {
  workspaceRoot: string;
  filePath: string;
  content: string;
  method: LspNavMethod;
  line: number;
  character: number;
  symbolName?: string;
  signal?: AbortSignal;
}): Promise<LspQueryOutcome> {
  const lines = options.content.split(/\r?\n/);
  const currentLine = lines[Math.max(0, options.line - 1)] ?? "";
  const symbol = (options.symbolName || extractIdentifierAtOffset(currentLine, options.character)?.name || "").trim();
  if (!symbol) {
    return { ok: true, locations: [], engine: "frontend_ts" };
  }

  const rootNorm = normalizeWorkspacePath(options.workspaceRoot).replace(/\/+$/, "");
  const fileNorm = normalizeWorkspacePath(options.filePath);
  const currentRel = rootNorm && fileNorm.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)
    ? fileNorm.slice(rootNorm.length + 1)
    : fileNorm;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordRe = new RegExp(`\\b${escaped}\\b`, "g");
  const defRe = new RegExp(
    `(?:^|\\s)(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\s*\\*?\\s*|class\\s+|interface\\s+|type\\s+|enum\\s+|const\\s+|let\\s+|var\\s+)${escaped}\\b|\\b${escaped}\\s*\\([^)]*\\)\\s*(?::[^\\{]+)?\\{`,
  );
  const typeDefRe = new RegExp(
    `(?:^|\\s)(?:export\\s+)?(?:declare\\s+)?(?:interface|type|enum|class)\\s+${escaped}\\b`,
  );

  const locations: LspLocationEntry[] = [];
  const seen = new Set<string>();
  const pushLoc = (path: string, relativePath: string, line: number, column: number, snippet: string) => {
    const key = `${path.toLowerCase()}:${line}:${column}`;
    if (seen.has(key)) return;
    seen.add(key);
    locations.push({
      id: `${key}:${locations.length}`,
      path,
      relativePath,
      line,
      column,
      snippet: snippet.trim(),
      kind: classifyReferenceKind(snippet, symbol),
    });
  };

  // Scan current document first
  for (let idx = 0; idx < lines.length; idx += 1) {
    const text = lines[idx];
    if (!wordRe.test(text)) continue;
    wordRe.lastIndex = 0;
    const match = wordRe.exec(text);
    const col = (match?.index ?? 0) + 1;
    wordRe.lastIndex = 0;
    if (options.method === "references") {
      pushLoc(fileNorm, currentRel, idx + 1, col, text);
    } else if (options.method === "typeDefinition") {
      if (typeDefRe.test(text)) pushLoc(fileNorm, currentRel, idx + 1, col, text);
    } else if (defRe.test(text)) {
      pushLoc(fileNorm, currentRel, idx + 1, col, text);
    }
  }

  // Augment with workspace-wide search for cross-file references or when local definition wasn't found
  if (options.workspaceRoot && (options.method === "references" || locations.length === 0)) {
    try {
      const searchResult = await searchWorkspaceText(
        options.workspaceRoot,
        {
          query: symbol,
          regex: false,
          caseSensitive: true,
          wholeWord: true,
          include: "*.ts,*.tsx,*.js,*.jsx,*.mts,*.cts",
          exclude: "",
        },
        [],
        options.signal,
      );
      for (const file of searchResult.files ?? []) {
        const absPath = rootNorm
          ? normalizeWorkspacePath(`${rootNorm}/${file.path.replace(/^\/+/, "")}`)
          : normalizeWorkspacePath(file.path);
        for (const match of file.matches ?? []) {
          const snippet = match.snippet || "";
          if (!new RegExp(`\\b${escaped}\\b`).test(snippet)) continue;
          if (options.method === "references") {
            pushLoc(absPath, file.path, match.line, match.column, snippet);
          } else if (options.method === "typeDefinition") {
            if (typeDefRe.test(snippet)) pushLoc(absPath, file.path, match.line, match.column, snippet);
          } else if (defRe.test(snippet)) {
            pushLoc(absPath, file.path, match.line, match.column, snippet);
          }
        }
      }
    } catch {
      // Keep local matches if workspace text search is unavailable
    }
  }

  return { ok: true, locations, engine: "frontend_ts" };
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
  const mode = getLanguageServerMode(options.language);
  if (mode === "frontend_ts") {
    return queryLocalTsJsNavigation({
      workspaceRoot: options.workspaceRoot,
      filePath: options.filePath,
      content: options.content,
      method: options.method,
      line: options.line,
      character: options.character,
      symbolName: options.symbolName,
      signal: options.signal,
    });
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
    if (!response.ok) {
      const text = await response.text();
      return {
        ok: false,
        locations: [],
        engine: "backend_lsp",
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
        engine: "backend_lsp",
        error: payload.disabled_reason || `Language server for ${options.language} is disabled or not installed.`,
      };
    }
    const lines = options.content.split(/\r?\n/);
    return {
      ok: true,
      engine: "backend_lsp",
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
      engine: "backend_lsp",
      error: reason instanceof Error ? reason.message : String(reason),
    };
  }
}
