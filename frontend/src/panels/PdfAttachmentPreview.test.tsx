// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pdf = vi.hoisted(() => ({
  destroy: vi.fn(),
  setViewer: vi.fn(),
  update: vi.fn(),
  resize: () => {},
  viewer: null as unknown as { currentPageNumber: number; currentScaleValue: string },
  getDocument: vi.fn(),
  signals: [] as AbortSignal[],
  documents: [] as unknown[],
  autoInit: true,
  ready: () => {},
}));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: (...args: unknown[]) => pdf.getDocument(...args),
}));

vi.mock("pdfjs-dist/web/pdf_viewer.mjs", () => {
  class EventBus {
    handlers = new Map<string, (event: unknown) => void>();
    on(name: string, handler: (event: unknown) => void) { this.handlers.set(name, handler); }
    off(name: string) { this.handlers.delete(name); }
    dispatch(name: string, event = {}) { this.handlers.get(name)?.(event); }
  }
  class PDFViewer {
    currentPageNumber = 1;
    currentScaleValue = "page-width";
    pagesRotation = 0;
    eventBus: EventBus;
    constructor({ eventBus, abortSignal }: { eventBus: EventBus; abortSignal: AbortSignal }) {
      this.eventBus = eventBus; pdf.viewer = this; pdf.signals.push(abortSignal); pdf.ready = () => this.eventBus.dispatch("pagesinit");
    }
    setDocument(document: unknown) { pdf.documents.push(document); if (document && pdf.autoInit) this.eventBus.dispatch("pagesinit"); }
    increaseScale() { this.eventBus.dispatch("scalechanging", { scale: 1.25, presetValue: undefined }); }
    decreaseScale() { this.eventBus.dispatch("scalechanging", { scale: 0.75, presetValue: undefined }); }
    cleanup() {}
    update() { pdf.update(); }
  }
  return {
    EventBus, PDFViewer, LinkTarget: { BLANK: 2 },
    PDFLinkService: class { setViewer = pdf.setViewer; setDocument() {} },
  };
});

import { PdfAttachmentPreview } from "./PdfAttachmentPreview";

beforeEach(() => {
  pdf.destroy.mockClear(); pdf.setViewer.mockClear(); pdf.update.mockClear();
  pdf.signals.length = 0; pdf.documents.length = 0; pdf.autoInit = true;
  pdf.getDocument.mockReset().mockImplementation(() => ({ promise: Promise.resolve({ numPages: 20 }), destroy: pdf.destroy }));
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { pdf.resize = callback; }
    observe() {} disconnect() {}
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("PDF viewer integration", () => {
  it("keeps navigation disabled while native document pages are still initializing", async () => {
    pdf.autoInit = false;
    render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="Report" />);
    await screen.findByText("/ 20");
    expect((screen.getByRole("button", { name: "下一页" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("textbox", { name: "当前页" }) as HTMLInputElement).disabled).toBe(true);
    act(() => pdf.ready());
    expect((screen.getByRole("button", { name: "下一页" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("releases a failed native task and retries the same external document with a fresh request", async () => {
    pdf.getDocument.mockImplementationOnce(() => ({ promise: Promise.reject(new Error("PDF network failure")), destroy: pdf.destroy }));
    const view = render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="Report" />);
    await screen.findByText("PDF network failure");
    fireEvent.click(screen.getByRole("button", { name: "重试 PDF 预览" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "放大" }) as HTMLButtonElement).disabled).toBe(false));
    expect(pdf.getDocument).toHaveBeenLastCalledWith(expect.objectContaining({ url: "http://localhost/report.pdf?preview_retry=1" }));
    expect(pdf.signals[0].aborted).toBe(true);
    expect(pdf.destroy).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(pdf.signals[1].aborted).toBe(true);
    expect(pdf.destroy).toHaveBeenCalledTimes(2);
  });

  it("lets the managed resource owner regenerate its token before retrying the PDF task", async () => {
    pdf.getDocument.mockImplementationOnce(() => ({ promise: Promise.reject(new Error("Expired token")), destroy: pdf.destroy }));
    const onRetry = vi.fn();
    const view = render(<PdfAttachmentPreview url="http://localhost/report.pdf?raw_token=expired" name="Report" onRetry={onRetry} />);
    await screen.findByText("Expired token");
    fireEvent.click(screen.getByRole("button", { name: "重试 PDF 预览" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(pdf.getDocument).toHaveBeenCalledTimes(1);
    view.rerender(<PdfAttachmentPreview url="http://localhost/report.pdf?raw_token=fresh" name="Report" onRetry={onRetry} />);
    await waitFor(() => expect((screen.getByRole("button", { name: "放大" }) as HTMLButtonElement).disabled).toBe(false));
    expect(pdf.getDocument).toHaveBeenCalledTimes(2);
    expect(pdf.getDocument).toHaveBeenLastCalledWith(expect.objectContaining({ url: "http://localhost/report.pdf?raw_token=fresh" }));
  });

  it("ignores a late PDF load after the visible document and its native lifetime have changed", async () => {
    let finish!: (document: { numPages: number }) => void;
    pdf.getDocument.mockImplementationOnce(() => ({ promise: new Promise((resolve) => { finish = resolve; }), destroy: pdf.destroy }));
    const view = render(<PdfAttachmentPreview url="http://localhost/first.pdf" name="First" />);
    view.rerender(<PdfAttachmentPreview url="http://localhost/second.pdf" name="Second" />);
    await waitFor(() => expect((screen.getByRole("button", { name: "放大" }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => finish({ numPages: 99 }));
    expect(pdf.signals[0].aborted).toBe(true);
    expect(pdf.documents).not.toContainEqual({ numPages: 99 });
    expect(screen.getByText("/ 20")).toBeTruthy();
  });

  it("preserves scale while its workspace tab is hidden and resumes layout when shown", async () => {
    const { container } = render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="Report" />);
    await waitFor(() => expect((screen.getByRole("button", { name: "放大" }) as HTMLButtonElement).disabled).toBe(false));
    pdf.viewer.currentScaleValue = "1.25";
    act(() => pdf.resize());
    expect(pdf.update).not.toHaveBeenCalled();
    expect(pdf.viewer.currentScaleValue).toBe("1.25");
    const viewport = container.querySelector(".mc-pdf-viewer-container")!;
    Object.defineProperty(viewport, "clientWidth", { value: 600 });
    Object.defineProperty(viewport, "clientHeight", { value: 800 });
    act(() => pdf.resize());
    expect(pdf.update).toHaveBeenCalledOnce();
    expect(pdf.viewer.currentScaleValue).toBe("1.25");
  });

  it("connects internal links and displays the scale from pdf.js zoom events", async () => {
    const view = render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="Report" />);
    await waitFor(() => expect((screen.getByRole("button", { name: "放大" }) as HTMLButtonElement).disabled).toBe(false));
    expect(pdf.setViewer).toHaveBeenCalledWith(pdf.viewer);
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByText("125%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    expect(screen.getByText("75%")).toBeTruthy();
    view.unmount();
    expect(pdf.destroy).toHaveBeenCalledTimes(1);
  });

  it("allows editing a page number before committing a bounded integer page", async () => {
    render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="Report" />);
    const page = screen.getByRole("textbox", { name: "当前页" }) as HTMLInputElement;
    await waitFor(() => expect(page.disabled).toBe(false));
    fireEvent.change(page, { target: { value: "" } });
    expect(page.value).toBe("");
    fireEvent.change(page, { target: { value: "12.5" } });
    expect(pdf.viewer.currentPageNumber).toBe(1);
    fireEvent.keyDown(page, { key: "Enter" });
    expect(pdf.viewer.currentPageNumber).toBe(12);
    expect(page.value).toBe("12");
    fireEvent.change(page, { target: { value: "invalid" } });
    fireEvent.blur(page);
    expect(page.value).toBe("12");
    await act(async () => {});
  });

  it("ignores IME Enter composition (isComposing and keyCode 229) without jumping pages or resetting candidate text", async () => {
    render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="Report" />);
    const page = screen.getByRole("textbox", { name: "当前页" }) as HTMLInputElement;
    await waitFor(() => expect(page.disabled).toBe(false));
    page.focus();

    for (const [candidate, composition] of [
      ["12", { isComposing: true }],
      ["12", { isComposing: false, keyCode: 229 }],
      ["１２", { isComposing: true }],
      ["１２", { isComposing: false, keyCode: 229 }],
    ] as const) {
      fireEvent.change(page, { target: { value: candidate } });
      expect(fireEvent.keyDown(page, { key: "Enter", ...composition })).toBe(true);
      expect(pdf.viewer.currentPageNumber).toBe(1);
      expect(page.value).toBe(candidate);
      expect(document.activeElement).toBe(page);
    }

    fireEvent.change(page, { target: { value: "12" } });
    expect(fireEvent.keyDown(page, { key: "Enter", isComposing: false })).toBe(false);
    expect(pdf.viewer.currentPageNumber).toBe(12);
    expect(page.value).toBe("12");
    await act(async () => {});
  });

  it("W10UX-02: captures PDF text selection with exact page anchor and adds quote to composer store", async () => {
    const { useSelectionQuoteStore, selectionQuoteOwnerKey } = await import("../chat/selection-quote-store");
    const { useAppStore } = await import("../stores");
    useAppStore.setState({ conversationId: "pdf-conv" });
    useSelectionQuoteStore.getState().clearOwner(selectionQuoteOwnerKey("pdf-conv", null));

    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(0); return 1; });
    try {
      const { container } = render(<PdfAttachmentPreview url="http://localhost/spec.pdf" name="spec.pdf" />);
      await waitFor(() => expect((screen.getByRole("button", { name: "放大" }) as HTMLButtonElement).disabled).toBe(false));

      const viewerEl = container.querySelector(".pdfViewer")!;
      const pageEl = document.createElement("div");
      pageEl.className = "page";
      pageEl.dataset.pageNumber = "3";
      const span = document.createElement("span");
      span.textContent = "Architectural invariant paragraph on page three.";
      pageEl.appendChild(span);
      viewerEl.appendChild(pageEl);

      const range = document.createRange();
      range.setStart(span.firstChild!, 0);
      range.setEnd(span.firstChild!, 23);
      range.getBoundingClientRect = () => new DOMRect(120, 220, 180, 18);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      fireEvent.mouseUp(span);

      const toolbar = await screen.findByRole("toolbar", { name: "选区操作" });
      expect(toolbar.getAttribute("data-selected-text-overlay")).toBe("pdf");
      expect(toolbar.textContent).toContain("P.3");

      fireEvent.click(screen.getByRole("button", { name: "添加到聊天" }));
      const items = useSelectionQuoteStore.getState().byOwner[selectionQuoteOwnerKey("pdf-conv", null)] ?? [];
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        kind: "pdf_quote",
        pageNumber: 3,
        text: "Architectural invariant",
      });
    } finally {
      rafSpy.mockRestore();
      window.getSelection()?.removeAllRanges();
    }
  });

  it("W10APP-14: toggles collapsible PDF page thumbnails sidebar and jumps pages on click", async () => {
    render(<PdfAttachmentPreview url="http://localhost/report.pdf" name="Report" />);
    const toggle = screen.getByTestId("pdf-thumbnails-toggle") as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(screen.queryByTestId("pdf-thumbnails-sidebar")).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByTestId("pdf-thumbnails-sidebar")).toBeTruthy();
    const page5 = screen.getByTestId("pdf-thumbnail-5");
    fireEvent.click(page5);
    expect(pdf.viewer.currentPageNumber).toBe(5);
    expect(page5.getAttribute("aria-current")).toBe("page");

    fireEvent.click(toggle);
    expect(screen.queryByTestId("pdf-thumbnails-sidebar")).toBeNull();
  });

  it("AUDIT261205-FE-001: maps PDF clicks, split modifier, and Enter key to exact LaTeX source locations while excluding links and text selections", async () => {
    const { resolveLatexSourceLocation } = await import("../protocol/workspace-latex");
    const sourceMap = {
      version: 1,
      main_file: "main.tex",
      files: ["main.tex", "sections/intro.tex"],
      pages: {
        "1": [
          { file: 0, line: 10, x: 72, y: 100, w: 400, h: 16 },
          { file: 1, line: 42, x: 72, y: 380, w: 400, h: 20 },
        ],
      },
    };
    expect(resolveLatexSourceLocation(sourceMap, 1, 150, 108)).toEqual({ path: "main.tex", line: 10 });
    expect(resolveLatexSourceLocation(sourceMap, 1, 306, 396)).toEqual({ path: "sections/intro.tex", line: 42 });

    const onSourceClick = vi.fn();
    pdf.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 2,
        getPage: vi.fn(async () => ({
          getViewport: () => ({ width: 612, height: 792 }),
        })),
      }),
      destroy: pdf.destroy,
    }));

    const view = render(
      <PdfAttachmentPreview
        url="http://localhost/main.pdf"
        name="main.pdf"
        onSourceClick={onSourceClick}
        sourceClickRequiresModifier={false}
      />,
    );
    await waitFor(() => expect((screen.getByRole("button", { name: "放大" }) as HTMLButtonElement).disabled).toBe(false));

    const viewerEl = view.container.querySelector(".pdfViewer")!;
    const pageEl = document.createElement("div");
    pageEl.className = "page";
    pageEl.dataset.pageNumber = "1";
    pageEl.getBoundingClientRect = () => new DOMRect(0, 0, 612, 792);
    const linkEl = document.createElement("a");
    linkEl.href = "https://example.com";
    linkEl.textContent = "External";
    pageEl.appendChild(linkEl);
    await act(async () => {
      viewerEl.appendChild(pageEl);
    });

    await waitFor(() => expect(pageEl.getAttribute("data-latex-source-nav")).toBe("true"));

    // Plain click maps coordinates to PDF pt
    fireEvent.click(pageEl, { clientX: 150, clientY: 108 });
    expect(onSourceClick).toHaveBeenCalledTimes(1);
    expect(onSourceClick).toHaveBeenLastCalledWith(1, 150, 108);

    // Clicking a link inside the page must NOT trigger source navigation
    fireEvent.click(linkEl, { clientX: 150, clientY: 108 });
    expect(onSourceClick).toHaveBeenCalledTimes(1);

    // Pressing Enter on focused page locates the middle of the page
    fireEvent.keyDown(pageEl, { key: "Enter" });
    expect(onSourceClick).toHaveBeenCalledTimes(2);
    expect(onSourceClick).toHaveBeenLastCalledWith(1, 306, 396);

    // Split mode requires Cmd (macOS) / Ctrl (non-macOS) modifier
    view.rerender(
      <PdfAttachmentPreview
        url="http://localhost/main.pdf"
        name="main.pdf"
        onSourceClick={onSourceClick}
        sourceClickRequiresModifier
      />,
    );
    await waitFor(() => expect(pageEl.getAttribute("aria-label")).toMatch(/Ctrl|⌘/));
    fireEvent.click(pageEl, { clientX: 150, clientY: 108 });
    expect(onSourceClick).toHaveBeenCalledTimes(2);
    const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");
    fireEvent.click(pageEl, { clientX: 150, clientY: 108, ...(isMac ? { metaKey: true } : { ctrlKey: true }) });
    expect(onSourceClick).toHaveBeenCalledTimes(3);

    // Disabling onSourceClick (e.g. unsaved source edits or failed compile) removes navigation
    view.rerender(
      <PdfAttachmentPreview
        url="http://localhost/main.pdf"
        name="main.pdf"
        onSourceClick={undefined}
      />,
    );
    await waitFor(() => expect(pageEl.getAttribute("data-latex-source-nav")).toBeNull());
    fireEvent.click(pageEl, { clientX: 150, clientY: 108 });
    expect(onSourceClick).toHaveBeenCalledTimes(3);
  });

  it("AUDIT261205-FE-002: creates point and region PDF annotations with cropped numbered screenshots on non-text pages, supporting edit and delete", async () => {
    const {
      useSelectionQuoteStore,
      selectionQuoteOwnerKey,
      formatSelectionQuotesForBackend,
    } = await import("../chat/selection-quote-store");
    const { SelectionQuoteStrip } = await import("../chat/SelectedTextOverlay");
    const { useAppStore } = await import("../stores");

    useAppStore.setState({ conversationId: "pdf-ann-conv" });
    const ownerKey = selectionQuoteOwnerKey("pdf-ann-conv", null);
    useSelectionQuoteStore.getState().clearOwner(ownerKey);

    const drawCalls: string[] = [];
    const fakeCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: vi.fn(() => drawCalls.push("fillRect")),
      strokeRect: vi.fn(() => drawCalls.push("strokeRect")),
      drawImage: vi.fn(() => drawCalls.push("drawImage")),
      beginPath: vi.fn(),
      arc: vi.fn(() => drawCalls.push("arc")),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillText: vi.fn((label: string) => drawCalls.push(`fillText:${label}`)),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "",
      textBaseline: "",
    };
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D);
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");

    pdf.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 2,
        getPage: vi.fn(async () => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        })),
      }),
      destroy: pdf.destroy,
    }));

    try {
      const view = render(
        <>
          <PdfAttachmentPreview url="http://localhost/figure.pdf" name="figure.pdf" filePath="/repo/figure.pdf" />
          <SelectionQuoteStrip ownerKey={ownerKey} />
        </>,
      );
      await waitFor(() => expect((screen.getByTestId("pdf-annotation-mode-toggle") as HTMLButtonElement).disabled).toBe(false));

      const viewerEl = view.container.querySelector(".pdfViewer")!;
      const pageEl = document.createElement("div");
      pageEl.className = "page";
      pageEl.dataset.pageNumber = "1";
      pageEl.getBoundingClientRect = () => new DOMRect(0, 0, 612, 792);
      await act(async () => {
        viewerEl.appendChild(pageEl);
      });

      // Enable annotation mode
      fireEvent.click(screen.getByTestId("pdf-annotation-mode-toggle"));
      const layer = await screen.findByTestId("artifact-pdf-comment-layer");

      // 1) Click to create a point annotation on a figure (no text selection needed)
      fireEvent.pointerDown(layer, { button: 0, pointerId: 1, clientX: 200, clientY: 300 });
      fireEvent.pointerUp(layer, { button: 0, pointerId: 1, clientX: 200, clientY: 300 });

      const commentInput = await screen.findByLabelText(/PDF 批注内容|PDF annotation comment/);
      fireEvent.change(commentInput, { target: { value: "Fix legend overlap here" } });
      fireEvent.keyDown(commentInput, { key: "Enter" });

      await waitFor(() => {
        const items = useSelectionQuoteStore.getState().byOwner[ownerKey] ?? [];
        expect(items).toHaveLength(1);
      });

      const pointItem = useSelectionQuoteStore.getState().byOwner[ownerKey][0];
      expect(pointItem).toMatchObject({
        kind: "pdf_comment",
        pageNumber: 1,
        annotationNumber: 1,
        comment: "Fix legend overlap here",
        pdfGeometry: {
          kind: "point",
          pagePoint: { x: 200, y: 300 },
          pageSize: { width: 612, height: 792 },
        },
      });
      expect(pointItem.screenshotDataUrl).toMatch(/^data:image\/png;base64,/);
      expect(drawCalls).toContain("drawImage");
      expect(drawCalls).toContain("fillText:1");

      // 2) Drag to create a rectangular region annotation
      fireEvent.pointerDown(layer, { button: 0, pointerId: 2, clientX: 100, clientY: 120 });
      fireEvent.pointerMove(layer, { button: 0, pointerId: 2, clientX: 280, clientY: 220 });
      expect(screen.getByTestId("pdf-annotation-drag-rect")).toBeTruthy();
      fireEvent.pointerUp(layer, { button: 0, pointerId: 2, clientX: 280, clientY: 220 });

      const regionInput = await screen.findByLabelText(/PDF 批注内容|PDF annotation comment/);
      fireEvent.change(regionInput, { target: { value: "Resize diagram box" } });
      fireEvent.keyDown(regionInput, { key: "Enter" });

      await waitFor(() => {
        const items = useSelectionQuoteStore.getState().byOwner[ownerKey] ?? [];
        expect(items).toHaveLength(2);
      });
      const regionItem = useSelectionQuoteStore.getState().byOwner[ownerKey][1];
      expect(regionItem.pdfGeometry).toEqual({
        kind: "region",
        pageRect: { x: 100, y: 120, width: 180, height: 100 },
        pageSize: { width: 612, height: 792 },
      });
      expect(drawCalls).toContain("strokeRect");
      expect(drawCalls).toContain("fillText:2");

      // SelectionQuoteStrip renders cropped screenshot thumbnails and serialized payload includes geometry + screenshot
      expect(screen.getAllByTestId("selection-quote-screenshot")).toHaveLength(2);
      const serialized = formatSelectionQuotesForBackend(useSelectionQuoteStore.getState().byOwner[ownerKey]);
      expect(serialized).toContain("localPdfCommentMetadata");
      expect(serialized).toContain("screenshot");
      expect(serialized).toContain("pagePoint");
      expect(serialized).toContain("pageRect");

      // Hover, edit, and delete existing annotation marker
      const pointMarker = screen.getByTestId(`pdf-annotation-marker-${pointItem.id}`);
      fireEvent.mouseEnter(pointMarker);
      expect(screen.getByTestId("pdf-annotation-hover-tip").textContent).toContain("Fix legend overlap here");
      fireEvent.click(pointMarker);
      const editInput = await screen.findByLabelText(/编辑批注内容|Edit annotation comment/);
      fireEvent.change(editInput, { target: { value: "Updated point note" } });
      fireEvent.keyDown(editInput, { key: "Enter" });
      await waitFor(() => {
        expect(useSelectionQuoteStore.getState().byOwner[ownerKey][0].comment).toBe("Updated point note");
      });

      fireEvent.click(screen.getByTestId(`pdf-annotation-region-${regionItem.id}`));
      fireEvent.click(screen.getByRole("button", { name: /删除批注|Delete annotation/ }));
      await waitFor(() => {
        expect(useSelectionQuoteStore.getState().byOwner[ownerKey]).toHaveLength(1);
      });
    } finally {
      getContextSpy.mockRestore();
      toDataUrlSpy.mockRestore();
      useSelectionQuoteStore.getState().clearOwner(ownerKey);
    }
  });

  it("AUDIT261205-FE-003: searches across PDF text layers with match count, cross-page navigation, mark highlights, and clean teardown", async () => {
    const pageTexts: Record<number, string> = {
      1: "Alpha intro with quantum kernel overview.",
      2: "Second page has unrelated prose.",
      3: "Third page revisits quantum metrics and quantum scaling.",
    };
    pdf.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 3,
        getPage: vi.fn(async (num: number) => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
          getTextContent: async () => ({ items: [{ str: pageTexts[num] || "" }] }),
        })),
      }),
      destroy: pdf.destroy,
    }));

    const { container } = render(<PdfAttachmentPreview url="http://localhost/paper.pdf" name="paper.pdf" />);
    await waitFor(() => expect((screen.getByTestId("pdf-find-toggle") as HTMLButtonElement).disabled).toBe(false));

    const viewerEl = container.querySelector(".pdfViewer")!;
    for (const num of [1, 2, 3]) {
      const pageEl = document.createElement("div");
      pageEl.className = "page";
      pageEl.dataset.pageNumber = String(num);
      const textLayer = document.createElement("div");
      textLayer.className = "textLayer";
      const span = document.createElement("span");
      span.textContent = pageTexts[num];
      textLayer.appendChild(span);
      pageEl.appendChild(textLayer);
      await act(async () => {
        viewerEl.appendChild(pageEl);
      });
    }

    // Open PDF find bar via Cmd/Ctrl+F
    fireEvent.keyDown(container.querySelector(".mc-pdf-preview")!, { key: "f", ctrlKey: true });
    const searchInput = await screen.findByLabelText(/在 PDF 正文中搜索|Find in PDF text/);
    fireEvent.change(searchInput, { target: { value: "quantum" } });

    await waitFor(() => expect(screen.getByTestId("pdf-find-count").textContent).toBe("1/3"));
    expect(pdf.viewer.currentPageNumber).toBe(1);
    expect(container.querySelectorAll('mark.pdfFindMatch[data-pdf-find-match="true"]')).toHaveLength(3);
    expect(container.querySelector('mark.pdfFindMatch[data-active="true"]')).toBeTruthy();

    // Jump to next hit -> crosses from page 1 to page 3
    fireEvent.click(screen.getByRole("button", { name: /下一个匹配项|Next match/ }));
    await waitFor(() => expect(screen.getByTestId("pdf-find-count").textContent).toBe("2/3"));
    expect(pdf.viewer.currentPageNumber).toBe(3);

    // Next hit on page 3
    fireEvent.keyDown(searchInput, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("pdf-find-count").textContent).toBe("3/3"));
    expect(pdf.viewer.currentPageNumber).toBe(3);

    // Close find via Escape -> restores plain DOM without leftover <mark> tags
    fireEvent.keyDown(searchInput, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("pdf-find-bar")).toBeNull());
    expect(container.querySelectorAll("mark.pdfFindMatch")).toHaveLength(0);
  });

  it("AUDIT261205-FE-014: navigates beyond page 120 in long PDF thumbnail sidebar using lazy IntersectionObserver rendering", async () => {
    const getPageMock = vi.fn(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    }));
    pdf.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 150, getPage: getPageMock }),
      destroy: pdf.destroy,
    }));

    const observed = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal("IntersectionObserver", class {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) { this.cb = cb; }
      observe(el: Element) { observed.set(el, this.cb); }
      disconnect() {}
    });

    render(<PdfAttachmentPreview url="http://localhost/long-book.pdf" name="long-book.pdf" />);
    const toggle = screen.getByTestId("pdf-thumbnails-toggle") as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);
    const thumb121 = screen.getByTestId("pdf-thumbnail-121");
    const thumb150 = screen.getByTestId("pdf-thumbnail-150");
    expect(thumb121).toBeTruthy();
    expect(thumb150).toBeTruthy();

    // Must NOT eagerly render all 150 pages at once before intersection
    expect(getPageMock).toHaveBeenCalledTimes(0);

    // Clicking page 121 and page 150 navigates accurately
    fireEvent.click(thumb121);
    expect(pdf.viewer.currentPageNumber).toBe(121);
    expect(thumb121.getAttribute("aria-current")).toBe("page");

    fireEvent.click(thumb150);
    expect(pdf.viewer.currentPageNumber).toBe(150);
    expect(thumb150.getAttribute("aria-current")).toBe("page");

    // Intersecting only page 150 renders only page 150 on demand
    const cb150 = observed.get(thumb150);
    act(() => {
      cb150?.([{ target: thumb150, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await waitFor(() => expect(getPageMock).toHaveBeenCalledWith(150));
    expect(getPageMock).toHaveBeenCalledTimes(1);
  });
});
