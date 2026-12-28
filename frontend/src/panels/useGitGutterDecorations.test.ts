/* @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeGitLineChanges,
  fetchWorkspaceGitHeadFile,
  resolveFreshRevertHunk,
  useGitGutterDecorations,
} from "./useGitGutterDecorations";
import { useNextEditPrediction } from "./useNextEditPrediction";
import * as inlineCompletion from "./editor-inline-completion";

describe("fetchWorkspaceGitHeadFile", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("queries /api/workspace/git/file with source=head so clean-on-disk files return their HEAD baseline", async () => {
    const requestedUrls: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(new URL(String(input), "http://localhost"));
      return new Response("int main() { return 0; }\n", { status: 200 });
    }));

    const text = await fetchWorkspaceGitHeadFile(
      "src/main.cpp",
      "/tmp/clean-repo",
      { session_id: "sess-1", conversation_id: "conv-1", environment_id: "local" },
    );

    expect(text).toBe("int main() { return 0; }\n");
    expect(requestedUrls).toHaveLength(1);
    const url = requestedUrls[0];
    expect(url.pathname).toBe("/api/workspace/git/file");
    expect(url.searchParams.get("file")).toBe("src/main.cpp");
    expect(url.searchParams.get("source")).toBe("head");
    expect(url.searchParams.get("side")).toBe("old");
    expect(url.searchParams.get("format")).toBe("raw");
    expect(url.searchParams.get("workspace_root")).toBe("/tmp/clean-repo");
    expect(url.searchParams.get("session_id")).toBe("sess-1");
    expect(url.searchParams.get("conversation_id")).toBe("conv-1");
    expect(url.searchParams.get("environment_id")).toBe("local");
  });

  it("returns null on 404 for untracked files or unborn HEAD repositories", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: "File is not tracked in Git HEAD" }), { status: 404 })));

    const text = await fetchWorkspaceGitHeadFile("untracked.cpp", "/tmp/clean-repo");
    expect(text).toBeNull();
  });
});

describe("EDITOR-07: useGitGutterDecorations refreshKey & live revertHunk safety", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("resolveFreshRevertHunk relocates a shifted hunk and rejects a mutated hunk", () => {
    const head = "line1\nline2\nline3\nline4\n";
    const edited = "line1\nline2-mod\nline3\nline4\n";
    const [origHunk] = computeGitLineChanges(head, edited);
    expect(origHunk).toBeTruthy();

    // User inserts a new line above during debounce window -> hunk shifts down by 1 line
    const shiftedText = "inserted-top\nline1\nline2-mod\nline3\nline4\n";
    const relocated = resolveFreshRevertHunk(head, shiftedText, origHunk);
    expect(relocated).toBeTruthy();
    expect(relocated?.startLine).toBe(3);

    // User edits the hunk itself -> stale hunk must be rejected instead of corrupting the buffer
    const mutatedText = "line1\nline2-completely-different\nline3\nline4\n";
    expect(resolveFreshRevertHunk(head, mutatedText, origHunk)).toBeNull();
  });

  it("refetches HEAD baseline when refreshKey bumps and wraps revertHunk in pushUndoStop with live text verification", async () => {
    let headText = "a\nb\nc\n";
    const fetchMock = vi.fn(async () => new Response(headText, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    let liveModelText = "a\nb-edited\nc\n";
    let modelVersion = 1;
    const callOrder: string[] = [];
    const editor = {
      createDecorationsCollection: vi.fn(() => ({ set: vi.fn(), clear: vi.fn() })),
      onMouseDown: vi.fn(() => ({ dispose: vi.fn() })),
      getModel: () => ({
        getValue: () => liveModelText,
        getVersionId: () => modelVersion,
        isDisposed: () => false,
        getLineCount: () => liveModelText.split("\n").length,
        getLineMaxColumn: (line: number) => (liveModelText.split("\n")[line - 1]?.length ?? 0) + 1,
      }),
      pushUndoStop: vi.fn(() => { callOrder.push("undoStop"); }),
      executeEdits: vi.fn((_source: string, edits: Array<{ range: unknown; text: string }>) => {
        callOrder.push("executeEdits");
        liveModelText = edits[0]?.text ?? liveModelText;
        modelVersion += 1;
        return true;
      }),
      focus: vi.fn(),
    };
    const editorRef = { current: editor };

    const { result, rerender } = renderHook(
      ({ content, refreshKey }: { content: string; refreshKey: string }) =>
        useGitGutterDecorations({
          editorRef,
          path: "src/app.ts",
          content,
          readOnly: false,
          workingDirectory: "/repo",
          editorEpoch: 1,
          refreshKey,
          enabled: true,
        }),
      { initialProps: { content: liveModelText, refreshKey: "v0" } },
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.hunks).toHaveLength(1), { timeout: 2000 });
    const staleHunk = result.current.hunks[0];

    // User mutates the hunk inside the 250ms debounce window before recompute fires
    liveModelText = "a\nb-newer-edit\nc\n";
    modelVersion += 1;
    let reverted = false;
    act(() => {
      reverted = result.current.revertHunk(staleHunk);
    });
    expect(reverted).toBe(false);
    expect(editor.executeEdits).not.toHaveBeenCalled();

    // Restore to matching text, then revertHunk must wrap executeEdits with pushUndoStop before & after
    liveModelText = "a\nb-edited\nc\n";
    modelVersion += 1;
    act(() => {
      reverted = result.current.revertHunk(staleHunk);
    });
    expect(reverted).toBe(true);
    expect(liveModelText).toBe("a\nb\nc\n");
    expect(callOrder).toEqual(["undoStop", "executeEdits", "undoStop"]);

    // Commit/amend/branch switch bumps refreshKey -> must re-fetch HEAD baseline
    headText = "a\nb-committed\nc\n";
    rerender({ content: liveModelText, refreshKey: "v1" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});

describe("EDITOR-06: useNextEditPrediction stale-version & chain-timer safety", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("aborts in-flight requests on content change, discards stale version responses, wraps accept in pushUndoStop, and cancels chained timer on dismiss", async () => {
    let resolveFirst!: (val: { prediction: { startLine: number; endLine: number; replacement: string; reason: string } | null }) => void;
    let capturedSignal: AbortSignal | undefined;
    const reqSpy = vi.spyOn(inlineCompletion, "requestNextEditPrediction")
      .mockImplementationOnce((_root, _payload, signal) => {
        capturedSignal = signal;
        return new Promise((resolve) => { resolveFirst = resolve; });
      })
      .mockResolvedValueOnce({
        prediction: { startLine: 2, endLine: 2, replacement: "const b = 2;", reason: "update b" },
      });

    let liveText = "const a = 1;\nconst b = 1;";
    let versionId = 1;
    const ops: string[] = [];
    const editor = {
      getModel: () => ({
        getValue: () => liveText,
        getVersionId: () => versionId,
        getLineCount: () => liveText.split("\n").length,
        getLineMaxColumn: (line: number) => (liveText.split("\n")[line - 1]?.length ?? 0) + 1,
        isDisposed: () => false,
      }),
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      revealLineInCenter: vi.fn(),
      setPosition: vi.fn(),
      focus: vi.fn(),
      pushUndoStop: vi.fn(() => { ops.push("undoStop"); }),
      executeEdits: vi.fn((_source: string, edits: Array<{ range: unknown; text: string }>) => {
        ops.push("executeEdits");
        liveText = `const a = 1;\n${edits[0]?.text ?? ""}`;
        versionId += 1;
        return true;
      }),
      createDecorationsCollection: vi.fn(() => ({ set: vi.fn(), clear: vi.fn() })),
    };
    const editorRef = { current: editor };

    const { result, rerender } = renderHook(
      ({ content }: { content: string }) =>
        useNextEditPrediction({
          editorRef,
          path: "src/index.ts",
          content,
          readOnly: false,
          workingDirectory: "/repo",
          editorEpoch: 1,
          enabled: true,
        }),
      { initialProps: { content: liveText } },
    );

    // 1. Trigger first request, then user edits before response returns -> signal aborted & stale result ignored
    let pendingTrigger!: Promise<void>;
    act(() => {
      pendingTrigger = result.current.trigger();
    });
    expect(capturedSignal?.aborted).toBe(false);
    liveText = "const a = 99;\nconst b = 1;";
    versionId += 1;
    rerender({ content: liveText });
    expect(capturedSignal?.aborted).toBe(true);
    await act(async () => {
      resolveFirst({ prediction: { startLine: 1, endLine: 1, replacement: "STALE", reason: "stale" } });
      await pendingTrigger;
    });
    expect(result.current.prediction).toBeNull();

    // 2. Trigger second request -> resolves at matching versionId -> accept wraps executeEdits in pushUndoStop
    await act(async () => {
      await result.current.trigger();
    });
    expect(result.current.prediction?.replacement).toBe("const b = 2;");

    vi.useFakeTimers();
    act(() => {
      result.current.accept();
    });
    expect(ops).toEqual(["undoStop", "executeEdits", "undoStop"]);
    expect(result.current.hasPending()).toBe(true);

    // 3. Pressing Esc (dismiss) during 350ms chain window must cancel the chained trigger
    act(() => {
      result.current.dismiss();
    });
    expect(result.current.hasPending()).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(reqSpy).toHaveBeenCalledTimes(2);
  });
});
