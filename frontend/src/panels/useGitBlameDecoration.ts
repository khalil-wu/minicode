/**
 * Active-line inline Git blame decoration for the Monaco code editor.
 *
 * Fetches /api/workspace/git/blame only when explicitly enabled, caches line
 * blame records per workspace/file/save generation, and paints a subtle
 * end-of-line annotation for the cursor line.
 */
import { useEffect, useState } from "react";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { isDesktop } from "../desktop/runtime";
import { toWorkspaceRelativePath } from "./useGitGutterDecorations";
import { useI18n } from "../i18n";

export interface GitBlameLineEntry {
  line: number;
  sha: string;
  short_sha: string;
  author: string;
  author_time: number;
  summary: string;
  uncommitted: boolean;
}

const blameCache = new Map<string, GitBlameLineEntry[]>();
const MAX_BLAME_CACHE_ENTRIES = 32;

function setCachedBlame(key: string, entries: GitBlameLineEntry[]) {
  if (blameCache.has(key)) blameCache.delete(key);
  blameCache.set(key, entries);
  while (blameCache.size > MAX_BLAME_CACHE_ENTRIES) {
    const oldest = blameCache.keys().next().value;
    if (oldest === undefined) break;
    blameCache.delete(oldest);
  }
}

export function formatRelativeBlameTime(unixSeconds: number, nowMs = Date.now()): string {
  if (!unixSeconds || unixSeconds <= 0) return "";
  const diffSeconds = Math.max(0, Math.floor(nowMs / 1000) - unixSeconds);
  if (diffSeconds < 60) return "just now";
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function truncateBlameSummary(summary: string, max = 48): string {
  const clean = summary.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

interface UseGitBlameDecorationArgs {
  editorRef: {
    current: {
      createDecorationsCollection?: (decorations: unknown[]) => { set: (d: unknown[]) => void; clear: () => void };
      getPosition?: () => { lineNumber: number; column: number } | null;
      getModel?: () => { getLineMaxColumn?: (line: number) => number; isDisposed?: () => boolean } | null;
      onDidChangeCursorPosition?: (listener: (event: { position?: { lineNumber: number } }) => void) => unknown;
    } | null;
  };
  path: string | undefined;
  readOnly: boolean;
  workingDirectory: string;
  owner?: WorkspaceRequestOwner;
  editorEpoch: number;
  refreshKey: string;
  enabled: boolean;
}

export function useGitBlameDecoration({
  editorRef,
  path,
  readOnly,
  workingDirectory,
  owner,
  editorEpoch,
  refreshKey,
  enabled,
}: UseGitBlameDecorationArgs) {
  const { t: tr } = useI18n();
  const [lines, setLines] = useState<GitBlameLineEntry[] | null>(null);
  const [cursorLine, setCursorLine] = useState<number>(1);
  const relativePath = path ? toWorkspaceRelativePath(path, workingDirectory) : null;
  const ownerKey = `${owner?.session_id ?? ""}\0${owner?.conversation_id ?? ""}\0${owner?.environment_id ?? ""}`;

  useEffect(() => {
    const editor = editorRef.current;
    if (!enabled || readOnly || !path || !relativePath || !workingDirectory || typeof fetch !== "function" || !editor?.createDecorationsCollection) {
      setLines(null);
      return;
    }

    const cacheKey = `${workingDirectory}\0${relativePath}\0${refreshKey}`;
    if (blameCache.has(cacheKey)) {
      setLines(blameCache.get(cacheKey) ?? null);
      return;
    }

    const controller = new AbortController();
    const url = new URL("/api/workspace/git/blame", apiBase());
    url.searchParams.set("file", relativePath);
    url.searchParams.set("workspace_root", workingDirectory);
    if (isDesktop()) url.searchParams.set("path", workingDirectory);
    appendWorkspaceOwner(url, owner);

    void fetchWithTimeout(url, {
      method: "GET",
      signal: controller.signal,
      headers: authHeaders(),
    }).then(async (response) => {
      if (!response.ok || controller.signal.aborted) {
        if (!controller.signal.aborted) setLines(null);
        return;
      }
      const payload = (await response.json()) as { available?: boolean; lines?: GitBlameLineEntry[] };
      if (controller.signal.aborted) return;
      if (payload.available && Array.isArray(payload.lines)) {
        setCachedBlame(cacheKey, payload.lines);
        setLines(payload.lines);
      } else {
        setLines(null);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setLines(null);
    });

    return () => controller.abort();
  }, [enabled, readOnly, path, relativePath, workingDirectory, ownerKey, editorEpoch, refreshKey]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!enabled || !editor?.onDidChangeCursorPosition) return;
    const pos = editor.getPosition?.();
    if (pos?.lineNumber) setCursorLine(pos.lineNumber);
    const sub = editor.onDidChangeCursorPosition((event) => {
      if (event?.position?.lineNumber) setCursorLine(event.position.lineNumber);
    });
    return () => {
      if (sub && typeof (sub as { dispose?: unknown }).dispose === "function") {
        (sub as { dispose: () => void }).dispose();
      }
    };
  }, [enabled, path, editorEpoch]);

  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!enabled || !lines?.length || !editor?.createDecorationsCollection || !model || model.isDisposed?.()) return;

    const collection = editor.createDecorationsCollection([]);
    const entry = lines.find((item) => item.line === cursorLine);
    if (!entry) {
      collection.clear();
      return () => collection.clear();
    }

    const maxCol = Math.max(1, model.getLineMaxColumn?.(cursorLine) ?? 1);
    const relTime = formatRelativeBlameTime(entry.author_time);
    const shortLabel = entry.uncommitted
      ? `  ${tr("尚未提交")}`
      : `  ${entry.author}${relTime ? `, ${relTime}` : ""}${entry.summary ? ` · ${truncateBlameSummary(entry.summary)}` : ""}`;
    const hoverValue = entry.uncommitted
      ? tr("尚未提交")
      : `**${entry.author}**${relTime ? ` (${relTime})` : ""} · \`${entry.short_sha}\`\n\n${entry.summary}`;

    collection.set([{
      range: { startLineNumber: cursorLine, startColumn: maxCol, endLineNumber: cursorLine, endColumn: maxCol },
      options: {
        after: {
          content: shortLabel,
          inlineClassName: "mc-git-blame-inline",
        },
        hoverMessage: { value: hoverValue },
      },
    }]);
    return () => collection.clear();
  }, [enabled, lines, cursorLine, editorEpoch, tr]);
}
