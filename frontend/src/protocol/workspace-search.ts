import { appendWorkspaceOwner, workspaceRequestPath } from "./workspace-owner";
import { apiBase, authHeaders, fetchWithTimeout, errorMessageFromResponseText } from "./api";
import type { WorkspaceBufferEdit } from "../panels/apply-workspace-buffer-edits";
import { applyOffsetEdits } from "../panels/apply-workspace-buffer-edits";
import { fileWorkspaceRequestOwner } from "./file-workspace";
import type { WorkspaceFileOwner } from "../stores/types";

export interface WorkspaceSearchOptions { query: string; regex: boolean; caseSensitive: boolean; wholeWord: boolean; include: string; exclude: string; }
export interface WorkspaceSearchCapture { offset: number; length: number; }
export interface WorkspaceSearchMatch {
  id: string; offset: number; length: number; line: number; column: number; end_line: number; end_column: number;
  snippet: string; groups: Array<WorkspaceSearchCapture | null>; named_groups: Record<string, WorkspaceSearchCapture | null>;
}
export interface WorkspaceSearchFile {
  path: string; content: string; original: string; content_hash: string; size_bytes: number; read_only: boolean; from_buffer: boolean; matches: WorkspaceSearchMatch[];
}
export interface WorkspaceSearchResult { workspace_root: string; files: WorkspaceSearchFile[]; match_count: number; truncated: boolean; issues: Array<{path: string; message: string}>; }
export interface WorkspaceSearchBuffer { path: string; content: string; original: string; content_hash: string; read_only: boolean; }

export function splitSearchGlobs(value: string): string[] {
  const patterns: string[] = [];
  let depth = 0, current = "";
  for (const char of value) {
    if (char === "{") depth++;
    if (char === "}") depth--;
    if ((char === "," || char === "\n") && depth === 0) { if (current.trim()) patterns.push(current.trim()); current = ""; }
    else current += char;
  }
  if (current.trim()) patterns.push(current.trim());
  return patterns;
}

export async function searchWorkspaceText(workspaceRoot: string, options: WorkspaceSearchOptions, buffers: WorkspaceSearchBuffer[], signal?: AbortSignal, owner?: WorkspaceFileOwner): Promise<WorkspaceSearchResult> {
  const url = new URL(`${apiBase()}/api/workspace/${owner?.conversationId ? "browser-search-content" : "search-content"}`);
  url.searchParams.set("workspace_root", owner?.conversationId ? owner.executionCwd : workspaceRoot);
  if (owner?.conversationId && workspaceRoot !== owner.executionCwd) url.searchParams.set("path", workspaceRoot);
  if (owner === undefined) appendWorkspaceOwner(url);
  else {
    const requestOwner = fileWorkspaceRequestOwner(owner);
    if (requestOwner) appendWorkspaceOwner(url, requestOwner);
  }
  const response = await fetchWithTimeout(url, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), signal,
    body: JSON.stringify({ query: options.query, regex: options.regex, case_sensitive: options.caseSensitive, whole_word: options.wholeWord,
      include: splitSearchGlobs(options.include), exclude: splitSearchGlobs(options.exclude), buffers: buffers.map(buffer => ({ ...buffer, path: workspaceRequestPath(buffer.path, workspaceRoot) })) }) });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json();
}

// VS Code base/common/search.ts: preserve whole-word case, then first-letter
// case; split matching hyphen/underscore segments only when exactly one applies.
function preserveReplacementCase(text: string, pattern: string): string {
  if (!text) return pattern;
  const segmented = (separator: string) => text.includes(separator) && pattern.includes(separator)
    && text.split(separator).length === pattern.split(separator).length;
  const hyphens = segmented("-"), underscores = segmented("_");
  if (hyphens !== underscores) {
    const separator = hyphens ? "-" : "_", parts = text.split(separator);
    return pattern.split(separator).map((part, index) => preserveReplacementCase(parts[index], part)).join(separator);
  }
  if (text.toUpperCase() === text) return pattern.toUpperCase();
  if (text.toLowerCase() === text) return pattern.toLowerCase();
  if (text[0].toLowerCase() !== text[0] && pattern) return pattern[0].toUpperCase() + pattern.slice(1);
  if (text[0].toUpperCase() !== text[0] && pattern) return pattern[0].toLowerCase() + pattern.slice(1);
  return pattern;
}

export function replacementText(template: string, match: WorkspaceSearchMatch, regex: boolean, content: string, preserveCase = false): string {
  if (!regex) return preserveCase ? preserveReplacementCase(content.slice(match.offset, match.offset + match.length), template) : template;
  // Consume backslash pairs before considering n/r/t. Captured text is never
  // parsed again as a replacement template.
  let pattern = template.replace(/\\([\\nrt])/g, (_, escape: string) => ({ "\\": "\\", n: "\n", r: "\r", t: "\t" } as Record<string, string>)[escape]);
  const captures = Array.from(pattern.matchAll(/\$(\$|&|0|[1-9]\d?|<[^>]+>)/g), match => match[1]);
  if (preserveCase) pattern = preserveReplacementCase(content.slice(match.offset, match.offset + match.length), pattern);
  let captureIndex = 0;
  const captureText = (capture: WorkspaceSearchCapture | null | undefined) => capture
    ? content.slice(capture.offset, capture.offset + capture.length) : "";
  return pattern.replace(/\$(\$|&|0|[1-9]\d?|<[^>]+>)/g, (token) => {
    // Preserve original parameter identity when the literal pattern changes case.
    const capture = captures[captureIndex++];
    if (capture === "$") return "$";
    if (capture === "&" || capture === "0") return captureText(match);
    if (capture.startsWith("<")) return captureText(match.named_groups[capture.slice(1, -1)]);
    return Number(capture) <= match.groups.length ? captureText(match.groups[Number(capture) - 1]) : token;
  });
}

export function selectedReplacementFiles(files: WorkspaceSearchFile[], selected: Set<string>, replacement: string, regex: boolean, preserveCase = false): Array<WorkspaceBufferEdit & { after: string }> {
  return files.filter((file) => !file.read_only).flatMap((file) => {
    const eol = file.content.match(/\r\n|\r|\n/)?.[0] ?? "\n";
    const edits = file.matches.filter((match) => selected.has(match.id)).map((match) => ({ offset: match.offset, length: match.length,
      text: replacementText(replacement, match, regex, file.content, preserveCase).replace(/\r\n|\r|\n/g, eol) }));
    if (!edits.length) return [];
    return [{ path: file.path, before: file.content, original: file.original, contentHash: file.content_hash, sizeBytes: file.size_bytes, edits, after: applyOffsetEdits(file.content, edits) }];
  });
}
