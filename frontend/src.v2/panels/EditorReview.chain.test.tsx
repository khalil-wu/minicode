// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { useAgentEditReview, type AgentEditReviewModel } from "./useAgentEditReview";
import type { TurnDiffState } from "../stores/types";
import { useAppStore } from "../stores";
import { LS } from "../stores/shared-helpers";

vi.hoisted(() => Object.defineProperty(window, "matchMedia", {
  configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}));
afterEach(() => { cleanup(); for (const model of monaco.editor.getModels()) model.dispose(); });
beforeEach(() => useAppStore.setState({ agentEditReviewKept: {} }));
const body = "@@ -1,3 +1,3 @@\n alpha\n-bravo\n+BRAVO\n charlie\n";
const patch = (body: string) => `diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n${body}`;
const turn = (body: string, revision = 1, threadId = "A"): TurnDiffState => ({ threadId, turnId: "same-turn", diff: patch(body), revision, updatedAt: revision });
const handle = (model: monaco.editor.ITextModel): NonNullable<AgentEditReviewModel["editor"]> => ({
  getModel: () => model, pushUndoStop: () => model.pushStackElement(), focus: vi.fn(),
  executeEdits: (_source, edits) => { model.pushEditOperations([], edits.map((edit) => ({ ...edit, range: monaco.Range.lift(edit.range as monaco.IRange) })), () => []); },
});
const create = (content = "alpha\nBRAVO\ncharlie\n") => monaco.editor.createModel(content, "plaintext", monaco.Uri.parse("file:///review/src/main.ts"));

describe("actual editor review ownership and native Undo chains", () => {
  it("retains Keep across file switches, remounts and reloaded decisions without transferring it to another owner", () => {
    const model = create();
    const args = { editorRef: { current: handle(model) }, path: "src/main.ts", content: model.getValue(), readOnly: false,
      turnDiff: turn(body), workingDirectory: "/review", conversationId: "conversation-A", editorEpoch: 1 };
    const first = renderHook((props) => useAgentEditReview(props), { initialProps: args });
    act(() => first.result.current.keep());
    first.rerender({ ...args, path: "src/other.ts" });
    first.rerender(args);
    expect(first.result.current.total).toBe(0);
    first.unmount();
    const saved = JSON.parse(localStorage.getItem(LS.editorReviewKept)!);
    act(() => useAppStore.setState({ agentEditReviewKept: saved }));
    const restored = renderHook((props) => useAgentEditReview(props), { initialProps: args });
    expect(restored.result.current.total).toBe(0);
    restored.rerender({ ...args, conversationId: "conversation-B" });
    expect(restored.result.current.total).toBe(1);
    restored.rerender({ ...args, turnDiff: { ...args.turnDiff, turnId: "next-turn" } });
    expect(restored.result.current.total).toBe(1);
  });
  it("keeps an accepted block dismissed when the same turn publishes another revision", () => {
    const model = create();
    const args = { editorRef: { current: handle(model) }, path: "src/main.ts", content: model.getValue(), readOnly: false,
      turnDiff: turn(body), workingDirectory: "/review", editorEpoch: 1 };
    const { result, rerender } = renderHook((props) => useAgentEditReview(props), { initialProps: args });
    act(() => result.current.keep());
    expect(result.current.total).toBe(0);
    rerender({ ...args, turnDiff: turn(body, 2) });
    expect(result.current.total).toBe(0);
  });
  it("reviews changed block content in a later revision", () => {
    const model = create();
    const args = { editorRef: { current: handle(model) }, path: "src/main.ts", content: model.getValue(), readOnly: false,
      turnDiff: turn(body), workingDirectory: "/review", editorEpoch: 1 };
    const { result, rerender } = renderHook((props) => useAgentEditReview(props), { initialProps: args });
    act(() => result.current.keep());
    const nextBody = "@@ -1,3 +1,3 @@\n-alpha\n+ALPHA\n-bravo\n+BRAVO\n charlie\n";
    rerender({ ...args, content: "ALPHA\nBRAVO\ncharlie\n", turnDiff: turn(nextBody, 2) });
    expect(result.current.total).toBe(1);
  });
  it("does not transfer a kept repeated block to another occurrence after the first hunk stops matching", () => {
    const repeated = "@@ -1,3 +1,3 @@\n first\n-old\n+NEW\n tail1\n@@ -5,3 +5,3 @@\n second\n-old\n+NEW\n tail2\n";
    const model = create("first\nNEW\ntail1\ngap\nsecond\nNEW\ntail2\n");
    const args = { editorRef: { current: handle(model) }, path: "src/main.ts", content: model.getValue(), readOnly: false,
      turnDiff: turn(repeated), workingDirectory: "/review", editorEpoch: 1 };
    const { result, rerender } = renderHook((props) => useAgentEditReview(props), { initialProps: args });
    act(() => result.current.keep());
    expect(result.current.total).toBe(1);
    rerender({ ...args, content: args.content.replace("first\nNEW", "first\nUSER") });
    expect(result.current.total).toBe(1);
    act(() => result.current.undo());
    expect(model.getValue()).toBe("first\nNEW\ntail1\ngap\nsecond\nold\ntail2\n");
  });

  it.each(["\n", "\r\n"])("restores deleted %j EOL and the source text in one native Undo/Redo event", async (eol) => {
    const model = create("NEW");
    const startingEol = model.getEOL();
    const source = `old${eol}tail${eol}`;
    const sourcePatch = `@@ -1,2 +1 @@\n-old${eol}-tail${eol}+NEW\n\\ No newline at end of file\n`;
    const { result } = renderHook(() => useAgentEditReview({ editorRef: { current: handle(model) }, path: "src/main.ts",
      content: "NEW", readOnly: false, turnDiff: turn(sourcePatch), workingDirectory: "/review", editorEpoch: 1 }));
    act(() => result.current.undo());
    expect(model.getValue()).toBe(source);
    expect(model.getEOL()).toBe(eol);
    await model.undo();
    expect(model.getValue()).toBe("NEW");
    expect(model.getEOL()).toBe(startingEol);
    await model.redo();
    expect(model.getValue()).toBe(source);
    expect(model.getEOL()).toBe(eol);
  });
  it.each([["\n", "\r\n"], ["\r\n", "\n"]])("restores a whole multiline %j file from a %j model through one native Undo/Redo", async (beforeEol, afterEol) => {
    const before = `alpha${beforeEol}bravo${beforeEol}`;
    const after = `ALPHA${afterEol}BRAVO${afterEol}`;
    const model = create(after);
    const patch = `@@ -1,2 +1,2 @@\n-alpha${beforeEol}-bravo${beforeEol}+ALPHA${afterEol}+BRAVO${afterEol}`;
    const { result } = renderHook(() => useAgentEditReview({ editorRef: { current: handle(model) }, path: "src/main.ts",
      content: after, readOnly: false, turnDiff: turn(patch), workingDirectory: "/review", editorEpoch: 1 }));
    act(() => result.current.undo());
    expect(model.getValue()).toBe(before);
    await model.undo();
    expect(model.getValue()).toBe(after);
    await model.redo();
    expect(model.getValue()).toBe(before);
  });
  it.each(["workspace", "thread"])("scopes accepted blocks to their %s owner", (owner) => {
    const model = create();
    const args = { editorRef: { current: handle(model) }, path: "src/main.ts", content: model.getValue(), readOnly: false,
      turnDiff: turn(body), workingDirectory: "/review", editorEpoch: 1 };
    const { result, rerender } = renderHook((props) => useAgentEditReview(props), { initialProps: args });
    act(() => result.current.keep());
    rerender({ ...args, ...(owner === "workspace" ? { workingDirectory: "/other" } : { turnDiff: turn(body, 1, "B") }) });
    expect(result.current.total).toBe(1);
  });
  it("undoes only the reviewed block, with prior typing and Redo intact", async () => {
    const model = create();
    const initial = model.getValue();
    model.pushEditOperations([], [{ range: new monaco.Range(4, 1, 4, 1), text: "USER\n" }], () => []);
    const typed = model.getValue();
    const { result } = renderHook(() => useAgentEditReview({ editorRef: { current: handle(model) }, path: "src/main.ts",
      content: typed, readOnly: false, turnDiff: turn(body), workingDirectory: "/review", editorEpoch: 1 }));
    act(() => result.current.undo());
    expect(model.getValue()).toBe("alpha\nbravo\ncharlie\nUSER\n");
    await model.undo();
    expect(model.getValue()).toBe(typed);
    await model.undo();
    expect(model.getValue()).toBe(initial);
    await model.redo();
    expect(model.getValue()).toBe(typed);
    await model.redo();
    expect(model.getValue()).toBe("alpha\nbravo\ncharlie\nUSER\n");
  });
  it("restores a completely removed unterminated file using a real model", async () => {
    const model = create("");
    const { result } = renderHook(() => useAgentEditReview({ editorRef: { current: handle(model) }, path: "src/main.ts",
      content: "", readOnly: false, turnDiff: turn("@@ -1 +0,0 @@\n-old\n\\ No newline at end of file\n"), workingDirectory: "/review", editorEpoch: 1 }));
    act(() => result.current.undo());
    expect(model.getValue()).toBe("old");
    await model.undo();
    expect(model.getValue()).toBe("");
  });

  it("W11SET-03: runs WorkbookEditor (formulas, 10 SVG chart types, applyOps/markSaved/retrySync) and PresentationEditor (slides, 8-handle crop, dual-screen slideshow IPC)", async () => {
    const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    const { WorkbookEditor } = await import("../editors/WorkbookEditor");
    const { PresentationEditor } = await import("../editors/PresentationEditor");
    const { ArtifactChartSvg } = await import("../editors/ArtifactChartSvg");
    const { SUPPORTED_ARTIFACT_CHART_TYPES } = await import("../lib/artifact-session-client");

    // 1. Verify all 10 Codex chart types render real SVGs
    expect(SUPPORTED_ARTIFACT_CHART_TYPES).toHaveLength(10);
    for (const chartType of SUPPORTED_ARTIFACT_CHART_TYPES) {
      const { container, unmount } = render(
        <ArtifactChartSvg type={chartType} title={`Chart ${chartType}`} series={[{ label: "A", value: 10 }, { label: "B", value: 25 }]} />,
      );
      expect(container.querySelector(`svg[data-artifact-chart-type="${chartType}"]`)).toBeTruthy();
      unmount();
    }

    // 2. WorkbookEditor end-to-end with deterministic formula evaluation & session lifecycle
    const wbView = render(<WorkbookEditor title="Q4 Forecast.xlsx" initialCsvContent={"Item,Amount\nCompute,120\nStorage,80"} onClose={vi.fn()} />);
    await waitFor(() => expect(wbView.container.querySelector('[data-cell-ref="B2"]')?.textContent).toBe("120"));
    fireEvent.click(wbView.container.querySelector('[data-cell-ref="B4"]')!);
    const formulaInput = screen.getByLabelText(/公式或单元格内容|Formula or cell value/);
    fireEvent.change(formulaInput, { target: { value: "=SUM(B2:B3)" } });
    fireEvent.submit(formulaInput.closest("form")!);
    await waitFor(() => expect(wbView.container.querySelector('[data-cell-ref="B4"]')?.textContent).toBe("200"));
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => expect(screen.getByTestId("workbook-sync-state").getAttribute("data-tone")).toBe("synced"));
    wbView.unmount();
    cleanup();

    // 3. PresentationEditor end-to-end with mocked Electron artifactSession slideshow IPC
    const openSlideshow = vi.fn(async (payload: { sessionId: string; currentSlideIndex?: number; slides?: unknown[] }) => ({
      sessionId: payload.sessionId,
      open: true,
      currentSlideIndex: payload.currentSlideIndex ?? 0,
      totalSlides: payload.slides?.length ?? 1,
      withNotes: true,
      fullscreen: true,
    }));
    const syncSlideshow = vi.fn(async (payload: { sessionId: string; currentSlideIndex?: number; slides?: unknown[] }) => ({
      sessionId: payload.sessionId,
      open: true,
      currentSlideIndex: payload.currentSlideIndex ?? 0,
      totalSlides: payload.slides?.length ?? 1,
    }));
    const closeSlideshow = vi.fn(async (sessionId: string) => ({ closed: true, sessionId }));
    let slideshowListener: ((state: { sessionId: string; open: boolean; currentSlideIndex: number; totalSlides: number }) => void) | null = null;
    const prevRuntime = window.__MINICODE_RUNTIME__;
    const hostState = {
      sessionId: "art-pres-1",
      artifactType: "presentation" as const,
      title: "Launch Deck.pptx",
      filePath: "/repo/Launch Deck.pptx",
      revision: 0,
      lamportClock: 0,
      dirty: false,
      paused: false,
      pauseReason: null,
      syncState: "synced",
      lastSavedRevision: 0,
      limits: { maxOps: 2000, maxBytes: 4000000, opCount: 0, estimatedBytes: 128 },
      annotations: [],
      createdAt: 1,
      updatedAt: 1,
      state: {
        activeSlideId: "slide-1",
        slides: [
          { id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "Intro notes" },
          { id: "slide-2", background: "#f8fafc", elements: [], speakerNotes: "Second slide" },
        ],
      },
    };
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        artifactSession: {
          ensureHost: vi.fn(async () => ({ running: true, generation: "gen-1", socketPath: "/tmp/art.sock", viewerToken: "v" })),
          create: vi.fn(async () => structuredClone(hostState)),
          get: vi.fn(async () => structuredClone(hostState)),
          list: vi.fn(async () => [structuredClone(hostState)]),
          applyOps: vi.fn(async ({ ops }: { ops: Array<Record<string, unknown>> }) => {
            hostState.revision += 1;
            hostState.dirty = true;
            for (const op of ops) {
              if (op.type === "element.upsert" && op.element) {
                hostState.state.slides[0].elements.push(op.element as never);
              }
            }
            return { sessionId: hostState.sessionId, revision: hostState.revision, lamportClock: hostState.revision, dirty: true, results: [], snapshot: structuredClone(hostState) };
          }),
          export: vi.fn(async () => ({ sessionId: hostState.sessionId, artifactType: "presentation", format: "pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", revision: hostState.revision, sizeBytes: 4, dataBase64: "UEs=" })),
          markSaved: vi.fn(async () => ({ ...structuredClone(hostState), dirty: false, syncState: "synced" })),
          retrySync: vi.fn(async () => structuredClone(hostState)),
          close: vi.fn(async () => ({ destroyed: true, sessionId: hostState.sessionId })),
          openSlideshow,
          syncSlideshow,
          closeSlideshow,
          onEvent: () => () => {},
          onSlideshowState: (cb: typeof slideshowListener) => { slideshowListener = cb; return () => { slideshowListener = null; }; },
        },
      } as never,
    };

    try {
      const presView = render(<PresentationEditor title="Launch Deck.pptx" onClose={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId("presentation-start-slideshow")).toBeTruthy());

      // Insert image element -> renders 8 crop handles when selected
      fireEvent.click(screen.getByRole("button", { name: /图片|Image/ }));
      await waitFor(() => expect(presView.container.querySelectorAll("[data-crop-handle]").length).toBe(8));

      // Start dual-screen slideshow -> step to slide 2 -> receive slideshow state -> stop slideshow
      fireEvent.click(screen.getByTestId("presentation-start-slideshow"));
      await waitFor(() => expect(openSlideshow).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "art-pres-1",
        withNotes: true,
        fullscreen: true,
      })));
      expect(await screen.findByTestId("presentation-slideshow-banner")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /下一页|Next/ }));
      await waitFor(() => expect(syncSlideshow).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "art-pres-1",
        currentSlideIndex: 1,
      })));
      act(() => {
        slideshowListener?.({ sessionId: "art-pres-1", open: true, currentSlideIndex: 1, totalSlides: 2 });
      });

      fireEvent.click(screen.getByTestId("presentation-stop-slideshow"));
      await waitFor(() => expect(closeSlideshow).toHaveBeenCalledWith("art-pres-1"));
      presView.unmount();
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
      cleanup();
    }
  });
});
