/**
 * Live Git HEAD gutter decorations for the Monaco code editor.
 *
 * Fetches the HEAD baseline via /api/workspace/git/file and paints thin line
 * margin bars (add/modify/delete) without touching glyphMarginClassName so
 * agent-edit review glyphs coexist cleanly.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { normalizeWorkspacePath, workspacePathWithin } from "../lib/workspace-path";
import { isDesktop, registeredSettingsEditorOwner } from "../desktop/runtime";

export type GitGutterChangeKind = "add" | "modify" | "delete";

export interface GitGutterLineChange {
  startLine: number;
  endLine: number;
  kind: GitGutterChangeKind;
  originalLines: string[];
  modifiedLines: string[];
  originalStartLine: number;
  originalEndLine: number;
  /** Number of unchanged lines preceding a delete anchor (0 when deleted at top of file). */
  insertAfterLine?: number;
  /** False when diff complexity exceeded Myers cap and fell back to a coarse range. */
  revertable?: boolean;
}

const MAX_LINES_FOR_GUTTER_DIFF = 4000;
const MAX_MYERS_D = 1500;

interface MyersEditOp {
  kind: "equal" | "delete" | "insert";
  count: number;
}

function computeMyersEditOps(a: string[], b: string[]): MyersEditOp[] | null {
  const m = a.length;
  const n = b.length;
  const maxD = Math.min(m + n, MAX_MYERS_D);
  const vSize = 2 * maxD + 1;
  const offset = maxD;
  const v = new Int32Array(vSize).fill(-1);
  v[offset + 1] = 0;
  const trace: Array<{ startK: number; values: Int32Array }> = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    trace.push({
      startK: -d,
      values: v.slice(offset - d, offset + d + 1),
    });
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < m && y < n && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= m && y >= n) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) return null;

  const steps: Array<"equal" | "delete" | "insert"> = [];
  let x = m;
  let y = n;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d];
    const getV = (k: number): number => prev.values[k - prev.startK] ?? -1;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && getV(k - 1) < getV(k + 1))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = getV(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      steps.push("equal");
      x--;
      y--;
    }
    if (x === prevX) {
      steps.push("insert");
      y--;
    } else {
      steps.push("delete");
      x--;
    }
  }
  while (x > 0 && y > 0) {
    steps.push("equal");
    x--;
    y--;
  }

  const ops: MyersEditOp[] = [];
  for (let idx = steps.length - 1; idx >= 0; idx--) {
    const kind = steps[idx];
    const last = ops[ops.length - 1];
    if (last && last.kind === kind) {
      last.count++;
    } else {
      ops.push({ kind, count: 1 });
    }
  }
  return ops;
}

export function toWorkspaceRelativePath(path: string, workingDirectory: string): string | null {
  if (!path || !workingDirectory || registeredSettingsEditorOwner(path, workingDirectory)) return null;
  const normalizedPath = normalizeWorkspacePath(path);
  const normalizedRoot = normalizeWorkspacePath(workingDirectory).replace(/\/+$/, "");
  if (!normalizedRoot) return null;
  const isAbsolute = normalizedPath.startsWith("/") || /^[A-Za-z]:\//.test(normalizedPath);
  if (!isAbsolute) return normalizedPath.replace(/^\/+/, "") || null;
  if (!workspacePathWithin(normalizedPath, normalizedRoot)) return null;
  const rel = normalizedPath.slice(normalizedRoot.length).replace(/^\/+/, "");
  return rel || null;
}

function pushOrMergeChange(
  out: GitGutterLineChange[],
  next: GitGutterLineChange,
): void {
  const prev = out[out.length - 1];
  if (prev && prev.kind === next.kind && next.kind !== "delete" && next.startLine <= prev.endLine + 1) {
    prev.endLine = Math.max(prev.endLine, next.endLine);
    prev.originalEndLine = Math.max(prev.originalEndLine, next.originalEndLine);
    prev.originalLines.push(...next.originalLines);
    prev.modifiedLines.push(...next.modifiedLines);
    return;
  }
  out.push(next);
}

/**
 * Compute line-level changes comparing Git HEAD baseline text against the
 * live editor buffer. Returns 1-based line ranges in currentText with original/modified slices.
 */
export function computeGitLineChanges(baseText: string, currentText: string): GitGutterLineChange[] {
  const normalizedBase = baseText.replace(/\r\n/g, "\n");
  const normalizedCurrent = currentText.replace(/\r\n/g, "\n");
  if (normalizedBase === normalizedCurrent) return [];

  const a = normalizedBase === "" ? [] : normalizedBase.split("\n");
  const b = normalizedCurrent === "" ? [] : normalizedCurrent.split("\n");
  if (a.length > MAX_LINES_FOR_GUTTER_DIFF || b.length > MAX_LINES_FOR_GUTTER_DIFF) return [];

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  if (aMid.length === 0 && bMid.length === 0) return [];

  if (aMid.length === 0) {
    return [{
      startLine: prefix + 1,
      endLine: prefix + bMid.length,
      kind: "add",
      originalLines: [],
      modifiedLines: [...bMid],
      originalStartLine: prefix + 1,
      originalEndLine: prefix,
    }];
  }
  if (bMid.length === 0) {
    const anchor = Math.max(1, Math.min(prefix, Math.max(1, b.length)));
    return [{
      startLine: anchor,
      endLine: anchor,
      kind: "delete",
      originalLines: [...aMid],
      modifiedLines: [],
      originalStartLine: prefix + 1,
      originalEndLine: prefix + aMid.length,
      insertAfterLine: prefix,
    }];
  }
  const ops = computeMyersEditOps(aMid, bMid);
  if (ops === null) {
    return [{
      startLine: prefix + 1,
      endLine: prefix + bMid.length,
      kind: "modify",
      originalLines: [...aMid],
      modifiedLines: [...bMid],
      originalStartLine: prefix + 1,
      originalEndLine: prefix + aMid.length,
      revertable: false,
    }];
  }

  const raw: GitGutterLineChange[] = [];
  let i = 0;
  let j = 0;
  let opIdx = 0;
  while (opIdx < ops.length) {
    const op = ops[opIdx];
    if (op.kind === "equal") {
      i += op.count;
      j += op.count;
      opIdx++;
      continue;
    }
    const delStart = i;
    const addStart = j;
    while (opIdx < ops.length && ops[opIdx].kind !== "equal") {
      if (ops[opIdx].kind === "delete") i += ops[opIdx].count;
      else j += ops[opIdx].count;
      opIdx++;
    }
    const deleted = i - delStart;
    const added = j - addStart;
    const originalLines = aMid.slice(delStart, i);
    const modifiedLines = bMid.slice(addStart, j);
    const originalStartLine = prefix + delStart + 1;
    const originalEndLine = prefix + i;
    if (deleted > 0 && added > 0) {
      pushOrMergeChange(raw, {
        startLine: prefix + addStart + 1,
        endLine: prefix + j,
        kind: "modify",
        originalLines,
        modifiedLines,
        originalStartLine,
        originalEndLine,
      });
    } else if (added > 0) {
      pushOrMergeChange(raw, {
        startLine: prefix + addStart + 1,
        endLine: prefix + j,
        kind: "add",
        originalLines: [],
        modifiedLines,
        originalStartLine,
        originalEndLine: originalStartLine - 1,
      });
    } else if (deleted > 0) {
      const insertAfterLine = prefix + addStart;
      const anchor = Math.max(1, Math.min(insertAfterLine, Math.max(1, b.length)));
      pushOrMergeChange(raw, {
        startLine: anchor,
        endLine: anchor,
        kind: "delete",
        originalLines,
        modifiedLines: [],
        originalStartLine,
        originalEndLine,
        insertAfterLine,
      });
    }
  }
  return raw;
}

/**
 * Revert a single Git hunk back to its HEAD baseline lines while preserving line ending style.
 */
export function revertGitGutterHunk(currentText: string, hunk: GitGutterLineChange): string {
  const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
  const normalized = currentText.replace(/\r\n/g, "\n");
  const lines = normalized === "" ? [] : normalized.split("\n");
  if (hunk.kind === "delete") {
    const pos = Math.max(0, Math.min(lines.length, hunk.insertAfterLine ?? hunk.startLine));
    lines.splice(pos, 0, ...hunk.originalLines);
    return lines.join(eol);
  }
  const startIdx = Math.max(0, hunk.startLine - 1);
  const removeCount = Math.max(0, hunk.endLine - hunk.startLine + 1);
  lines.splice(startIdx, removeCount, ...(hunk.kind === "modify" ? hunk.originalLines : []));
  return lines.join(eol);
}

/**
 * Find the next or previous Git hunk relative to currentLine, wrapping around the file.
 */
export function findNextGitGutterHunk(
  hunks: readonly GitGutterLineChange[],
  currentLine: number,
  direction: "next" | "prev",
): GitGutterLineChange | null {
  if (hunks.length === 0) return null;
  if (direction === "next") {
    return hunks.find((item) => item.startLine > currentLine) ?? hunks[0];
  }
  for (let idx = hunks.length - 1; idx >= 0; idx--) {
    if (hunks[idx].startLine < currentLine) return hunks[idx];
  }
  return hunks[hunks.length - 1];
}

const GUTTER_CLASS: Record<GitGutterChangeKind, string> = {
  add: "mc-git-gutter-add",
  modify: "mc-git-gutter-modify",
  delete: "mc-git-gutter-delete",
};

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let idx = 0; idx < a.length; idx++) {
    if (a[idx] !== b[idx]) return false;
  }
  return true;
}

/**
 * Revalidate a candidate hunk against the latest HEAD baseline and live editor text.
 * Prevents reverting stale line numbers during the 250ms debounce window or after external commits.
 */
export function resolveFreshRevertHunk(
  baseText: string,
  liveText: string,
  hunk: GitGutterLineChange,
): GitGutterLineChange | null {
  if (hunk.revertable === false) return null;
  const freshHunks = computeGitLineChanges(baseText, liveText);
  const contentMatches = freshHunks.filter((candidate) => (
    candidate.revertable !== false
    && candidate.kind === hunk.kind
    && stringArraysEqual(candidate.originalLines, hunk.originalLines)
    && stringArraysEqual(candidate.modifiedLines, hunk.modifiedLines)
  ));
  if (contentMatches.length === 0) return null;
  const exact = contentMatches.find((candidate) => (
    candidate.startLine === hunk.startLine
    && candidate.endLine === hunk.endLine
    && candidate.insertAfterLine === hunk.insertAfterLine
  ));
  if (exact) return exact;
  return contentMatches.length === 1 ? contentMatches[0] : null;
}

interface UseGitGutterDecorationsArgs {
  editorRef: {
    current: {
      createDecorationsCollection?: (decorations: unknown[]) => { set: (d: unknown[]) => void; clear: () => void };
      onMouseDown?: (listener: (event: { target?: { type?: number; position?: { lineNumber?: number } | null } }) => void) => { dispose: () => void } | void;
      getPosition?: () => { lineNumber: number; column: number } | null;
      revealLineInCenter?: (lineNumber: number) => void;
      setPosition?: (position: { lineNumber: number; column: number }) => void;
      getModel?: () => {
        getValue?: () => string;
        getVersionId?: () => number;
        isDisposed?: () => boolean;
        getLineCount?: () => number;
        getLineMaxColumn?: (lineNumber: number) => number;
        getFullModelRange?: () => unknown;
      } | null;
      pushUndoStop?: () => unknown;
      executeEdits?: (source: string, edits: Array<{ range: unknown; text: string }>) => boolean | void;
      focus?: () => void;
    } | null;
  };
  path: string | undefined;
  content: string | undefined;
  readOnly: boolean;
  workingDirectory: string;
  owner?: WorkspaceRequestOwner;
  editorEpoch: number;
  refreshKey?: string | number;
  enabled: boolean;
  onApplyContent?: (nextText: string) => void;
}

export async function fetchWorkspaceGitHeadFile(
  relativePath: string,
  workingDirectory: string,
  owner?: WorkspaceRequestOwner,
  signal?: AbortSignal,
): Promise<string | null> {
  if (typeof fetch !== "function") return null;
  const url = new URL("/api/workspace/git/file", apiBase());
  url.searchParams.set("file", relativePath);
  url.searchParams.set("source", "head");
  url.searchParams.set("side", "old");
  url.searchParams.set("format", "raw");
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, owner);

  const response = await fetchWithTimeout(
    url,
    { signal, headers: authHeaders() },
    { timeoutMs: isDesktop() ? 8000 : 12000 },
  );
  if (!response.ok) return null;
  return response.text();
}

export function useGitGutterDecorations({
  editorRef,
  path,
  content,
  readOnly,
  workingDirectory,
  owner,
  editorEpoch,
  refreshKey,
  enabled,
  onApplyContent,
}: UseGitGutterDecorationsArgs) {
  const [headBaseline, setHeadBaseline] = useState<{ path: string; root: string; text: string } | null>(null);
  const [hunks, setHunks] = useState<GitGutterLineChange[]>([]);
  const [activeHunk, setActiveHunk] = useState<GitGutterLineChange | null>(null);
  const computedSnapshotRef = useRef<{
    path: string;
    root: string;
    baselineText: string;
    content: string;
    versionId: number | null;
  } | null>(null);
  const relativePath = path ? toWorkspaceRelativePath(path, workingDirectory) : null;
  const ownerKey = `${owner?.session_id ?? ""}\0${owner?.conversation_id ?? ""}\0${owner?.environment_id ?? ""}`;

  useEffect(() => {
    const editor = editorRef.current;
    if (!enabled || readOnly || !path || !relativePath || !workingDirectory || typeof fetch !== "function" || !editor?.createDecorationsCollection) {
      setActiveHunk(null);
      setHeadBaseline(null);
      setHunks([]);
      computedSnapshotRef.current = null;
      return;
    }
    setHeadBaseline((prev) => (prev && prev.path === path && prev.root === workingDirectory ? prev : null));
    const controller = new AbortController();
    void fetchWorkspaceGitHeadFile(relativePath, workingDirectory, owner, controller.signal)
      .then((text) => {
        if (controller.signal.aborted) return;
        setHeadBaseline((prev) => {
          if (text === null) return null;
          if (prev && prev.path === path && prev.root === workingDirectory && prev.text === text) {
            return prev;
          }
          return { path, root: workingDirectory, text };
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setHeadBaseline(null);
      });
    return () => controller.abort();
  }, [enabled, readOnly, path, relativePath, workingDirectory, ownerKey, editorEpoch, refreshKey]);

  useEffect(() => {
    const editor = editorRef.current;
    const create = editor?.createDecorationsCollection?.bind(editor);
    if (
      !enabled
      || readOnly
      || !editor
      || !create
      || content === undefined
      || !path
      || !headBaseline
      || headBaseline.path !== path
      || headBaseline.root !== workingDirectory
    ) {
      setHunks([]);
      setActiveHunk(null);
      computedSnapshotRef.current = null;
      return;
    }
    let collection: { clear: () => void } | null = null;
    let latestHunks: GitGutterLineChange[] = [];
    const timer = window.setTimeout(() => {
      const liveModel = editor.getModel?.();
      const liveText = liveModel?.getValue?.() ?? content;
      const changes = computeGitLineChanges(headBaseline.text, liveText);
      latestHunks = changes;
      computedSnapshotRef.current = {
        path,
        root: workingDirectory,
        baselineText: headBaseline.text,
        content: liveText,
        versionId: typeof liveModel?.getVersionId === "function" ? liveModel.getVersionId() : null,
      };
      setHunks(changes);
      setActiveHunk((current) => {
        if (!current) return null;
        return changes.find((item) => item.startLine === current.startLine && item.kind === current.kind) ?? null;
      });
      if (changes.length === 0) return;
      const decorations = changes.map((item) => ({
        range: {
          startLineNumber: item.startLine,
          startColumn: 1,
          endLineNumber: item.endLine,
          endColumn: 1,
        },
        options: {
          isWholeLine: false,
          linesDecorationsClassName: GUTTER_CLASS[item.kind],
          overviewRuler: { color: item.kind === "add" ? "var(--diff-add-text)" : item.kind === "delete" ? "var(--diff-del-text)" : "var(--accent-primary)", position: 2 },
        },
      }));
      collection = create(decorations);
    }, 250);

    // Monaco MouseTargetType.GUTTER_LINE_DECORATIONS === 4
    const mouseDisposable = editor.onMouseDown?.((event) => {
      if (event.target?.type !== 4) return;
      const lineNumber = event.target.position?.lineNumber;
      if (!lineNumber) return;
      const matched = latestHunks.find((item) => lineNumber >= item.startLine && lineNumber <= item.endLine);
      if (!matched) return;
      setActiveHunk(matched);
    });

    return () => {
      window.clearTimeout(timer);
      collection?.clear();
      if (mouseDisposable && typeof mouseDisposable.dispose === "function") {
        mouseDisposable.dispose();
      }
    };
  }, [editorRef, enabled, readOnly, path, content, workingDirectory, headBaseline, editorEpoch]);

  const openHunkAtLine = useCallback((lineNumber: number) => {
    const matched = hunks.find((item) => lineNumber >= item.startLine && lineNumber <= item.endLine) ?? null;
    setActiveHunk(matched);
    return matched;
  }, [hunks]);

  const navigateHunk = useCallback((direction: "next" | "prev") => {
    const editor = editorRef.current;
    const currentLine = activeHunk?.startLine ?? editor?.getPosition?.()?.lineNumber ?? 1;
    const target = findNextGitGutterHunk(hunks, currentLine, direction);
    if (!target) return null;
    setActiveHunk(target);
    editor?.revealLineInCenter?.(target.startLine);
    editor?.setPosition?.({ lineNumber: target.startLine, column: 1 });
    return target;
  }, [activeHunk, editorRef, hunks]);

  const closeHunk = useCallback(() => {
    setActiveHunk(null);
  }, []);

  const revertHunk = useCallback((hunk: GitGutterLineChange | null = activeHunk) => {
    if (!hunk || hunk.revertable === false || readOnly) return false;
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (model?.isDisposed?.()) return false;
    const liveText = model?.getValue?.() ?? content;
    if (liveText === undefined) return false;
    if (!headBaseline || !path || headBaseline.path !== path || headBaseline.root !== workingDirectory) {
      setActiveHunk(null);
      return false;
    }

    const liveVersionId = typeof model?.getVersionId === "function" ? model.getVersionId() : null;
    const snap = computedSnapshotRef.current;
    const snapshotIsFresh = Boolean(
      snap
      && snap.path === path
      && snap.root === workingDirectory
      && snap.baselineText === headBaseline.text
      && snap.content === liveText
      && (liveVersionId === null || snap.versionId === null || snap.versionId === liveVersionId),
    );
    const targetHunk = resolveFreshRevertHunk(headBaseline.text, liveText, hunk);
    if (!targetHunk) {
      if (!snapshotIsFresh) {
        setHunks(computeGitLineChanges(headBaseline.text, liveText));
      }
      setActiveHunk(null);
      return false;
    }

    const nextText = revertGitGutterHunk(liveText, targetHunk);
    const lineCount = model?.getLineCount?.() ?? 0;
    const fullRange = model?.getFullModelRange?.() ?? (
      lineCount > 0 && model?.getLineMaxColumn
        ? {
            startLineNumber: 1,
            startColumn: 1,
            endLineNumber: lineCount,
            endColumn: model.getLineMaxColumn(lineCount),
          }
        : null
    );
    let appliedViaEditor = false;
    if (fullRange && editor?.executeEdits) {
      editor.pushUndoStop?.();
      const outcome = editor.executeEdits("git-gutter-revert", [{ range: fullRange, text: nextText }]);
      editor.pushUndoStop?.();
      appliedViaEditor = outcome !== false;
      if (appliedViaEditor) editor.focus?.();
    }
    if (!appliedViaEditor) {
      onApplyContent?.(nextText);
    }
    setActiveHunk(null);
    return true;
  }, [activeHunk, content, editorRef, headBaseline, onApplyContent, path, readOnly, workingDirectory]);

  return {
    hunks,
    activeHunk,
    openHunkAtLine,
    navigateHunk,
    closeHunk,
    revertHunk,
  };
}
