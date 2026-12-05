import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../protocol/api";
import { readFileWorkspaceComparisonOriginal, readFileWorkspaceComparisonPreview } from "../../protocol/file-workspace";
import type { GitDiffContentResult } from "../../protocol/workspace-types";
import type { GitDiffSnapshot, GitReviewSelection, WorkspaceFileOwner } from "../../stores/types";
import { readGitFileContents } from "./git-file-contents";

export interface FileWorkspaceDiffContentSource {
  owner: WorkspaceFileOwner;
  root: string;
  selection: GitReviewSelection;
  revision: string;
}

function splitLinesPreservingEndings(content: string): string[] {
  if (!content) return [];
  return content.match(/[^\r\n]*(?:\r?\n|$)/g)?.filter(Boolean) ?? [];
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isAbsentFileError(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === 404;
  if (typeof error === "object" && error !== null && "status" in error && (error as { status?: unknown }).status === 404) {
    return true;
  }
  return false;
}

async function readStandaloneDiffContents(
  source: FileWorkspaceDiffContentSource,
  path: string,
  format: "text" | "binary" | "markdown-preview",
  sides: "both" | "new",
  signal: AbortSignal,
): Promise<GitDiffContentResult[]> {
  const targetSides = sides === "both" ? (["old", "new"] as const) : (["new"] as const);
  const reviewSource = source.selection.source;
  const sourceKindFor = (side: "old" | "new") =>
    (reviewSource === "unstaged" || reviewSource === "uncommitted") && side === "new" ? "disk" : "object";
  if (format === "binary") {
    return Promise.all(targetSides.map(async (side) => {
      try {
        const blob = await readFileWorkspaceComparisonOriginal(source.owner, path, source.selection, side, signal, source.root);
        return {
          type: "success",
          path,
          side,
          source_kind: sourceKindFor(side),
          data_base64: await blobToBase64(blob),
          media_type: blob.type || undefined,
        } satisfies GitDiffContentResult;
      } catch (error) {
        if (signal.aborted) throw error;
        if (isAbsentFileError(error)) {
          return {
            type: "success",
            path,
            side,
            source_kind: "absent",
            data_base64: "",
          } satisfies GitDiffContentResult;
        }
        return {
          type: "error",
          path,
          side,
          error: { type: "unknown", message: error instanceof Error ? error.message : String(error) },
        } satisfies GitDiffContentResult;
      }
    }));
  }
  return Promise.all(targetSides.map(async (side) => {
    try {
      const preview = await readFileWorkspaceComparisonPreview(source.owner, path, source.selection, side, signal, source.root);
      if (preview.truncated) {
        return {
          type: "error",
          path,
          side,
          error: { type: "too-large", message: "File preview was truncated." },
        } satisfies GitDiffContentResult;
      }
      return {
        type: "success",
        path,
        side,
        source_kind: sourceKindFor(side),
        lines: splitLinesPreservingEndings(preview.content ?? ""),
        media_type: preview.media_type,
      } satisfies GitDiffContentResult;
    } catch (error) {
      if (signal.aborted) throw error;
      if (isAbsentFileError(error)) {
        return {
          type: "success",
          path,
          side,
          source_kind: "absent",
          lines: [],
        } satisfies GitDiffContentResult;
      }
      return {
        type: "error",
        path,
        side,
        error: { type: "unknown", message: error instanceof Error ? error.message : String(error) },
      } satisfies GitDiffContentResult;
    }
  }));
}

export function useGitDiffContents({ path, open, snapshot, fileReview, enabled, format, sides = "both" }: {
  path: string; open: boolean; snapshot?: GitDiffSnapshot; fileReview?: FileWorkspaceDiffContentSource; enabled: boolean;
  format: "text" | "binary" | "markdown-preview"; sides?: "both" | "new";
}) {
  const element = useRef<HTMLDivElement>(null);
  const [visibleKey, setVisibleKey] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const key = JSON.stringify([snapshot ?? null, fileReview ?? null, path, format, sides, retryNonce]);
  const request = useRef<{ key: string; promise: Promise<GitDiffContentResult[]> }>();
  const [state, setState] = useState<{ key: string; results?: GitDiffContentResult[]; error?: Error }>();

  useEffect(() => {
    setVisibleKey(null);
    if (!open || !enabled) return;
    const target = element.current;
    if (!target) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisibleKey(key);
        observer.disconnect();
      }
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [open, enabled, key]);

  useEffect(() => {
    if (!open || !enabled || (!snapshot && !fileReview) || visibleKey !== key) return;
    const controller = new AbortController();
    let mounted = true;
    if (snapshot) {
      if (request.current?.key !== key) request.current = { key, promise: readGitFileContents(snapshot,
        (sides === "both" ? ["old", "new"] as const : ["new"] as const).map(side => ({ path, side, format }))) };
      request.current.promise.then(results => {
        if (mounted && !controller.signal.aborted) setState({ key, results });
      }, error => {
        if (mounted && !controller.signal.aborted) setState({ key, error: error instanceof Error ? error : new Error(String(error)) });
      });
      return () => {
        mounted = false;
        controller.abort();
      };
    }
    void readStandaloneDiffContents(fileReview!, path, format, sides, controller.signal).then(results => {
      if (mounted && !controller.signal.aborted) setState({ key, results });
    }, error => {
      if (mounted && !controller.signal.aborted) setState({ key, error: error instanceof Error ? error : new Error(String(error)) });
    });
    return () => {
      mounted = false;
      controller.abort();
    };
  }, [open, enabled, key, visibleKey]);

  return { element, results: state?.key === key ? state.results : undefined,
    error: state?.key === key ? state.error : undefined,
    retry: () => setRetryNonce(value => value + 1) };
}
