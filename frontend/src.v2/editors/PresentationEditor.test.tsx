// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});
