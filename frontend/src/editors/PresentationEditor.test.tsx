// @vitest-environment jsdom
import { createRequire } from "node:module";
import type { ArtifactSessionEvent } from "../desktop/runtime";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresentationEditor } from "./PresentationEditor";
import {
  buildPptxBytesFromState,
  bytesToBase64,
  clearPersistedArtifactFilesForTests,
  closeArtifactEditor,
  getArtifactEditorRoute,
  openArtifactEditor,
  getPersistedArtifactFile,
} from "../lib/artifact-session-client";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

beforeEach(() => {
  clearPersistedArtifactFilesForTests();
  closeArtifactEditor();
});

afterEach(() => {
  cleanup();
  clearPersistedArtifactFilesForTests();
  closeArtifactEditor();
});

describe("PresentationEditor host reply ordering", () => {
  it.each(["save reply", "save event", "apply reply", "retry reply"])(
    "keeps saved slide data and status across delayed responses (%s)",
    async (source) => {
      const { createArtifactSessionHost } = createRequire(import.meta.url)("../../../desktop/artifact-session-host.js");
      const host = createArtifactSessionHost();
      const { sessionId } = host.createSession({
        artifactType: "presentation",
        initialState: { slides: [{ id: "slide-1", speakerNotes: "original", elements: [] }] },
      });
      const delayed = source === "retry reply" ? "retrySync" : source === "apply reply" ? "applyOps" : "get";
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let armed = false;
      const reply = async (method: string, value: unknown) => {
        if (armed && method === delayed) {
          armed = false;
          await gate;
        }
        return value;
      };
      vi.stubGlobal("__MINICODE_RUNTIME__", {
        desktop: {
          artifactSession: {
            get: (id: string) => reply("get", host.getSession(id)),
            applyOps: (payload: unknown) => reply("applyOps", host.applyOps(payload)),
            retrySync: (id: string) => reply("retrySync", host.retrySync({ sessionId: id })),
            markSaved: async (id: string, expectedRevision?: number) => host.markSaved({ sessionId: id, expectedRevision }),
            onEvent: (listener: (event: ArtifactSessionEvent) => void) => host.onEvent((event: ArtifactSessionEvent) => {
              if (source !== "save reply" || event.event !== "session.saved") listener(event);
            }),
          },
        },
      });
      try {
        render(<PresentationEditor sessionId={sessionId} onClose={vi.fn()} />);
        const notes = await screen.findByRole("textbox", { name: /演讲者备注|Speaker notes/ });
        expect(notes).toHaveProperty("value", "original");
        armed = true;
        if (delayed === "retrySync") {
          await act(async () => { fireEvent.click(screen.getByRole("button", { name: /刷新同步|Refresh sync/ })); });
        }
        await act(async () => {
          if (delayed === "applyOps") fireEvent.change(notes, { target: { value: "edited" } });
          else host.applyOps({ sessionId, ops: [{ type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "edited" }] });
        });
        await waitFor(() => expect(armed).toBe(false));
        await act(async () => {
          if (source === "save event") host.markSaved({ sessionId });
          else fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/ }));
        });
        const expectSaved = () => {
          expect(notes).toHaveProperty("value", "edited");
          const badge = screen.getByTestId("presentation-sync-state");
          expect(badge.getAttribute("data-tone")).toBe("synced");
          expect(badge.textContent).toMatch(/(?:rev|修订) 2$/);
        };
        expect(host.getSession(sessionId)).toMatchObject({ revision: 2, dirty: false, lastSavedRevision: 2 });
        expectSaved();
        await act(async () => { release(); });
        expectSaved();
      } finally {
        await act(async () => { release(); });
        cleanup();
        vi.unstubAllGlobals();
        await host.dispose();
      }
    },
  );
});

describe("PresentationEditor parity (FE-004, FE-007)", () => {
  it.each(["", "YmFk"])("keeps invalid Office input %j out of the editor", async (sourceBytesBase64) => {
    const onClose = vi.fn();
    render(<PresentationEditor filePath="/repo/broken.pptx" sourceBytesBase64={sourceBytesBase64} onClose={onClose} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Invalid Office archive");
    expect(screen.queryByTestId("presentation-sync-state")).toBeNull();
    expect(screen.queryByRole("button", { name: /保存|Save/ })).toBeNull();
    expect(screen.queryByText("PPTX")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /关闭|Close/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("retains a dirty workspace PPTX when the browser has no file writer", async () => {
    const filePath = "/repo/existing.pptx";
    const sourceBytesBase64 = bytesToBase64(buildPptxBytesFromState({
      activeSlideId: "slide-1", slides: [{ id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "Original" }],
    }));
    openArtifactEditor({ artifactType: "presentation", filePath, workspaceRoot: "/repo", sourceFormat: "pptx", sourceBytesBase64 });
    render(<PresentationEditor {...getArtifactEditorRoute()} onClose={vi.fn()} />);
    const input = await screen.findByRole("textbox", { name: /演讲者备注|Speaker notes/ });
    fireEvent.change(input, { target: { value: "Edited" } });
    const tone = () => screen.getByTestId("presentation-sync-state").getAttribute("data-tone");
    await waitFor(() => expect(tone()).toBe("dirty"));
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => expect(screen.queryByTestId("presentation-save-error")).toBeTruthy());
    expect(tone()).toBe("dirty");
    expect(getPersistedArtifactFile(filePath)).toBeNull();
  });

  it("AUDIT261205-FE-004: imports real PPTX bytes, persists edits on Save, and preserves them across close & reopen", async () => {
    const originalBytes = buildPptxBytesFromState({
      activeSlideId: "slide-1",
      slides: [
        {
          id: "slide-1",
          background: "#0f172a",
          elements: [
            {
              id: "el-title",
              kind: "text",
              x: 64,
              y: 48,
              width: 520,
              height: 80,
              text: "Q4 Architecture Review",
              fontSize: 34,
              color: "#f8fafc",
            },
          ],
          speakerNotes: "Highlight reliability wins.",
        },
      ],
    });
    const sourceBytesBase64 = bytesToBase64(originalBytes);
    const filePath = "/repo/decks/q4-review.pptx";

    const first = render(
      <PresentationEditor
        title="q4-review.pptx"
        filePath={filePath}
        sourceFormat="pptx"
        sourceBytesBase64={sourceBytesBase64}
        onClose={vi.fn()}
      />,
    );

    const canvas = await screen.findByTestId("presentation-editor-canvas");
    expect(canvas.textContent).toContain("Q4 Architecture Review");
    expect(screen.getByRole("textbox", { name: /演讲者备注|Speaker notes/ })).toHaveProperty("value", "Highlight reliability wins.");

    // Edit speaker notes -> Save -> unmount
    const notesInput = screen.getByRole("textbox", { name: /演讲者备注|Speaker notes/ });
    fireEvent.change(notesInput, { target: { value: "Updated Q4 executive takeaways." } });
    await waitFor(() => expect(screen.getByTestId("presentation-sync-state").getAttribute("data-tone")).toBe("dirty"));

    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => expect(screen.getByTestId("presentation-sync-state").getAttribute("data-tone")).toBe("synced"));
    first.unmount();

    // Reopen same filePath -> saved notes & slide persist
    render(
      <PresentationEditor
        title="q4-review.pptx"
        filePath={filePath}
        sourceFormat="pptx"
        sourceBytesBase64={sourceBytesBase64}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: /演讲者备注|Speaker notes/ }) as HTMLTextAreaElement).value).toBe(
        "Updated Q4 executive takeaways.",
      ),
    );
  });

  it("AUDIT261205-FE-007: renders proportional slide canvas in slideshow stage preserving background, positioned text, shapes, cropped images, charts, notes, and error states", async () => {
    const view = render(
      <PresentationEditor
        title="visual-deck.pptx"
        onClose={vi.fn()}
      />,
    );
    await screen.findByTestId("presentation-editor-canvas");

    // Set background color
    fireEvent.change(screen.getByLabelText(/幻灯片背景色|Slide background color/), {
      target: { value: "#1e293b" },
    });

    // Add shape element
    fireEvent.click(screen.getByRole("button", { name: /形状|Shape/ }));
    await waitFor(() => expect(view.container.querySelector('[data-element-kind="shape"]')).toBeTruthy());

    // Add chart element
    fireEvent.click(screen.getByRole("button", { name: /图表|Chart/ }));
    await waitFor(() => expect(view.container.querySelector('[data-element-kind="chart"] svg')).toBeTruthy());

    // Add image element and set data URL + crop
    fireEvent.click(screen.getByRole("button", { name: /图片|Image/ }));
    const imgUrlInput = await screen.findByLabelText(/图片地址|Image URL/);
    fireEvent.change(imgUrlInput, { target: { value: TINY_PNG_DATA_URL } });
    fireEvent.change(screen.getByLabelText("Crop top (%)"), { target: { value: "15" } });

    // Add second slide and notes on slide 1
    const notesInput = screen.getByRole("textbox", { name: /演讲者备注|Speaker notes/ });
    fireEvent.change(notesInput, { target: { value: "Walk through Q1-Q4 chart bars." } });
    fireEvent.click(screen.getByRole("button", { name: /新建|New/ }));
    await waitFor(() => expect(view.container.querySelectorAll(".mc-ppt-thumb")).toHaveLength(2));
    // Return to slide 1 before starting slideshow
    fireEvent.click(view.container.querySelectorAll(".mc-ppt-thumb")[0]);

    // Launch slideshow
    fireEvent.click(screen.getByTestId("presentation-start-slideshow"));
    const stage = await screen.findByTestId("presentation-slideshow-stage");
    const stageCanvas = screen.getByTestId("presentation-slideshow-canvas");

    expect(stageCanvas.getAttribute("data-canvas-mode")).toBe("present");
    expect(stageCanvas.style.width).toBe("800px");
    expect(stageCanvas.style.height).toBe("450px");
    expect(stageCanvas.style.background).toMatch(/#1e293b|rgb\(30,\s*41,\s*59\)/i);

    // Must render actual visual elements (positioned text, shape, cropped <img>, SVG chart) — NOT a flat text list
    const stageText = stageCanvas.querySelector<HTMLElement>('[data-element-kind="text"]');
    expect(stageText?.style.left).toBe("64px");
    expect(stageText?.style.fontSize).toBe("32px");

    const stageShape = stageCanvas.querySelector<HTMLElement>('[data-element-kind="shape"]');
    expect(stageShape?.style.width).toBe("220px");
    expect(stageShape?.style.background).toBeTruthy();

    const stageImg = stageCanvas.querySelector<HTMLImageElement>('[data-element-kind="image"] img');
    expect(stageImg?.getAttribute("src")).toBe(TINY_PNG_DATA_URL);
    expect(stageImg?.style.clipPath).toContain("inset(15%");

    const stageChartSvg = stageCanvas.querySelector('[data-element-kind="chart"] svg[data-artifact-chart-type="bar"]');
    expect(stageChartSvg).toBeTruthy();

    // Image load error renders explicit visual error state rather than blank/text list
    fireEvent.error(stageImg!);
    await waitFor(() => expect(stageCanvas.querySelector('[data-image-error="true"]')).toBeTruthy());

    // Presenter notes pane & next slide proportional canvas preview are present
    expect(screen.getByTestId("presentation-slideshow-notes-pane")).toBeTruthy();
    expect(screen.getByTestId("presentation-slideshow-notes-text").textContent).toContain("Walk through Q1-Q4 chart bars.");
    expect(screen.getByTestId("presentation-slideshow-next-canvas")).toBeTruthy();

    // Keyboard ArrowRight advances to slide 2; Escape exits slideshow
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByTestId("presentation-slideshow-counter").textContent).toMatch(/2 \/ 2/));
    expect(stage.getAttribute("data-with-notes")).toBe("true");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("presentation-slideshow-stage")).toBeNull());
  });

  it("handles applyOps/retrySync/closeSlideshow failures gracefully without dangling selection or trapped slideshow", async () => {
    const { artifactSessionClient } = await import("../lib/artifact-session-client");
    const toastModule = await import("../overlays/ToastContainer");
    const toastSpy = vi.spyOn(toastModule, "pushToast").mockImplementation(() => 1);
    const consoleErrorSpy = vi.spyOn(console, "error");
    try {
      const view = render(<PresentationEditor title="resilience-deck.pptx" onClose={vi.fn()} />);
      const canvas = await screen.findByTestId("presentation-editor-canvas");
      const initialSlideId = canvas.getAttribute("data-slide-id");

      // Add a text element and select it first
      fireEvent.click(screen.getByRole("button", { name: /文本|Text/ }));
      await waitFor(() => expect(view.container.querySelector('[data-element-kind="text"][data-selected="true"]')).toBeTruthy());
      const selectedElId = view.container.querySelector('[data-element-kind="text"][data-selected="true"]')?.getAttribute("data-element-id");

      // Reject applyOps -> slide.add, element.upsert, element.delete must NOT dangle activeSlideId or clear selection
      const applySpy = vi.spyOn(artifactSessionClient, "applyOps").mockRejectedValueOnce(new Error("write limit exceeded"));
      fireEvent.click(screen.getByRole("button", { name: /^新建$|^New$/ }));
      await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("write limit exceeded", "error"));
      expect(screen.getByTestId("presentation-editor-canvas").getAttribute("data-slide-id")).toBe(initialSlideId);
      expect(view.container.querySelector(`[data-element-id="${selectedElId}"][data-selected="true"]`)).toBeTruthy();

      applySpy.mockRejectedValueOnce(new Error("delete blocked"));
      fireEvent.click(screen.getByRole("button", { name: /^删除$|^Delete$/ }));
      await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("delete blocked", "error"));
      expect(view.container.querySelector(`[data-element-id="${selectedElId}"][data-selected="true"]`)).toBeTruthy();

      // Reject retrySync -> error toast, no unhandled rejection
      const retrySpy = vi.spyOn(artifactSessionClient, "retrySync").mockRejectedValueOnce(new Error("sync host offline"));
      fireEvent.click(screen.getByRole("button", { name: /刷新同步|Refresh sync/ }));
      await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("sync host offline", "error"));

      // Reject closeSlideshow -> still closes overlay so user isn't trapped
      fireEvent.click(screen.getByTestId("presentation-start-slideshow"));
      await screen.findByTestId("presentation-slideshow-stage");
      const closeShowSpy = vi.spyOn(artifactSessionClient, "closeSlideshow").mockRejectedValueOnce(new Error("window gone"));
      fireEvent.click(screen.getByTestId("presentation-slideshow-exit"));
      await waitFor(() => expect(screen.queryByTestId("presentation-slideshow-stage")).toBeNull());
      expect(toastSpy).toHaveBeenCalledWith("window gone", "error");

      // Ensure zero controlled/uncontrolled warnings
      const controlledWarnings = consoleErrorSpy.mock.calls.filter((call) =>
        call.some((arg) => typeof arg === "string" && /controlled input to be uncontrolled|uncontrolled input to be controlled/i.test(arg)),
      );
      expect(controlledWarnings).toEqual([]);

      applySpy.mockRestore();
      retrySpy.mockRestore();
      closeShowSpy.mockRestore();
    } finally {
      toastSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("keeps inspector numeric inputs controlled if an external patch omits geometry fields", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error");
    let eventListener: ((ev: { event: string; sessionId: string; revision?: number; snapshot?: unknown }) => void) | null = null;
    const prevRuntime = window.__MINICODE_RUNTIME__;
    const hostState = {
      sessionId: "art-partial-1",
      artifactType: "presentation" as const,
      title: "Partial Patch.pptx",
      filePath: null,
      revision: 1,
      lamportClock: 1,
      dirty: false,
      paused: false,
      pauseReason: null,
      syncState: "synced",
      lastSavedRevision: 1,
      limits: { maxOps: 2000, maxBytes: 4000000, opCount: 0, estimatedBytes: 128 },
      annotations: [],
      createdAt: 1,
      updatedAt: 1,
      state: {
        aspectRatio: "16:9",
        activeSlideId: "slide-1",
        slides: [
          {
            id: "slide-1",
            background: "#ffffff",
            speakerNotes: "notes",
            elements: [
              { id: "el-1", kind: "text", x: 40, y: 50, width: 200, height: 60, text: "Hello", fontSize: 20 },
            ],
          },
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
          applyOps: vi.fn(),
          export: vi.fn(),
          markSaved: vi.fn(),
          retrySync: vi.fn(),
          close: vi.fn(async () => ({ destroyed: true })),
          openSlideshow: vi.fn(),
          syncSlideshow: vi.fn(),
          closeSlideshow: vi.fn(),
          onEvent: (cb: typeof eventListener) => { eventListener = cb; return () => { eventListener = null; }; },
          onSlideshowState: () => () => {},
        },
      } as never,
    };
    try {
      render(<PresentationEditor title="Partial Patch.pptx" onClose={vi.fn()} />);
      const canvas = await screen.findByTestId("presentation-editor-canvas");
      const elNode = await waitFor(() => {
        const found = canvas.querySelector('[data-element-id="el-1"]');
        expect(found).toBeTruthy();
        return found!;
      });
      fireEvent.mouseDown(elNode);
      await screen.findByLabelText("X");
      // Emit external snapshot where geometry fields & speakerNotes are undefined
      const partial = structuredClone(hostState);
      partial.revision = 2;
      partial.state.slides[0].speakerNotes = undefined as unknown as string;
      partial.state.slides[0].elements[0] = { id: "el-1", kind: "text", text: "Updated" } as never;
      act(() => {
        eventListener?.({ event: "session.patched", sessionId: "art-partial-1", revision: 2, snapshot: partial });
      });
      await waitFor(() => expect((screen.getByLabelText("X") as HTMLInputElement).value).toBe("0"));
      expect((screen.getByRole("textbox", { name: /演讲者备注|Speaker notes/ }) as HTMLTextAreaElement).value).toBe("");
      const controlledWarnings = consoleErrorSpy.mock.calls.filter((call) =>
        call.some((arg) => typeof arg === "string" && /controlled input to be uncontrolled|uncontrolled input to be controlled/i.test(arg)),
      );
      expect(controlledWarnings).toEqual([]);
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
      consoleErrorSpy.mockRestore();
      cleanup();
    }
  });
});
