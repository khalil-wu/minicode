/* @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { EditorInlineZone } from "./EditorInlineZone";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it("uses the native ZoneWidget to reserve document lines and disposes the zone without changing its model", async () => {
  const model = monaco.editor.createModel("first\nsecond\nthird", "plaintext");
  const dom = document.createElement("div"); document.body.appendChild(dom);
  const zones = new Map<string, { heightInLines: number; afterLineNumber: number; onComputedHeight: (height: number) => void }>();
  const overlays = new Set<{ getDomNode(): HTMLElement }>(); let changes = 0;
  const layout = { width: 800, height: 600, minimap: { minimapWidth: 0, minimapLeft: 0 }, verticalScrollbarWidth: 10 };
  const editor = {
    createDecorationsCollection: () => ({ clear() {}, set() {}, getRange: () => null }),
    onDidLayoutChange: () => ({ dispose() {} }), getLayoutInfo: () => layout, getOption: () => 20,
    getModel: () => model, revealRange() {}, revealLineNearTop() {}, setSelection: vi.fn(),
    addOverlayWidget: (widget: { getDomNode(): HTMLElement }) => { overlays.add(widget); dom.appendChild(widget.getDomNode()); },
    removeOverlayWidget: (widget: { getDomNode(): HTMLElement }) => { overlays.delete(widget); widget.getDomNode().remove(); },
    changeViewZones: (callback: (accessor: unknown) => void) => {
      changes += 1; callback({ addZone: (zone: { heightInLines: number; afterLineNumber: number; onComputedHeight: (height: number) => void }) => { zones.set("zone", zone); return "zone"; },
        removeZone: (id: string) => zones.delete(id), layoutZone: (id: string) => { const zone = zones.get(id)!; zone.onComputedHeight(zone.heightInLines * 20); } });
    },
  } as unknown as monaco.editor.IStandaloneCodeEditor;
  const view = render(<EditorInlineZone editor={editor} range={{ startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 4 }}><div className="mc-inline-edit-bar"><input aria-label="Native inline draft" defaultValue="keep" /></div></EditorInlineZone>);
  await screen.findByRole("textbox", { name: "Native inline draft" });
  await waitFor(() => expect(zones.size).toBe(1));
  expect(zones.get("zone")?.afterLineNumber).toBe(2);
  expect(dom.querySelector(".zone-widget.inline-chat-widget")).toBeTruthy();
  expect(overlays.size).toBe(1);
  expect(editor.setSelection).not.toHaveBeenCalled();
  act(() => view.unmount());
  expect(zones.size).toBe(0); expect(overlays.size).toBe(0); expect(changes).toBeGreaterThan(1);
  expect(model.getValue()).toBe("first\nsecond\nthird"); expect(model.isDisposed()).toBe(false);
  model.dispose(); dom.remove();
});
