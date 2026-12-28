/* @vitest-environment jsdom */
import { useEffect } from "react";
import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { useOwnedDiffModelCleanup } from "./useOwnedDiffModelCleanup";

vi.hoisted(() => Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));

it("detaches the owned real models before a vendor child's passive model disposal", () => {
  const original = monaco.editor.createModel("before", "plaintext");
  const modified = monaco.editor.createModel("after", "plaintext");
  let attached: monaco.editor.IDiffEditorModel | null = { original, modified };
  const order: string[] = [];
  original.onWillDispose(() => { expect(attached).toBeNull(); order.push("original"); });
  modified.onWillDispose(() => { expect(attached).toBeNull(); order.push("modified"); });
  const editor = { getModel: () => attached, setModel: (model: monaco.editor.IDiffEditorModel | null) => { attached = model; order.push("detach"); } } as monaco.editor.IStandaloneDiffEditor;
  function Vendor({ onMount }: { onMount: (editor: monaco.editor.IStandaloneDiffEditor) => void }) {
    useEffect(() => { onMount(editor); return () => { order.push("vendor-passive"); original.dispose(); modified.dispose(); }; }, []);
    return null;
  }
  function Surface() { const onMount = useOwnedDiffModelCleanup(); return <Vendor onMount={onMount} />; }
  const mounted = render(<Surface />);
  mounted.unmount();
  expect(order).toEqual(["detach", "original", "modified", "vendor-passive"]);
});

it("keeps the working file model and its native undo history when a diff closes", async () => {
  const original = monaco.editor.createModel("disk baseline", "plaintext");
  const modified = monaco.editor.createModel("regular editor content", "plaintext", monaco.Uri.parse("file:///working-diff.txt"));
  modified.pushStackElement();
  modified.pushEditOperations(null, [{ range: modified.getFullModelRange(), text: "unsaved regular editor edit" }], () => null);
  modified.pushStackElement();
  let attached: monaco.editor.IDiffEditorModel | null = { original, modified };
  const editor = { getModel: () => attached, setModel: (model: monaco.editor.IDiffEditorModel | null) => { attached = model; } } as monaco.editor.IStandaloneDiffEditor;
  function Surface() {
    const onMount = useOwnedDiffModelCleanup("working-diff", true);
    useEffect(() => { onMount(editor); }, []);
    return null;
  }
  const mounted = render(<Surface />);
  modified.pushEditOperations(null, [{ range: modified.getFullModelRange(), text: "edit from the working diff" }], () => null);
  modified.pushStackElement();
  mounted.unmount();
  expect(original.isDisposed()).toBe(true);
  expect(modified.isDisposed()).toBe(false);
  expect(monaco.editor.getModel(monaco.Uri.parse("file:///working-diff.txt"))).toBe(modified);
  await modified.undo(); expect(modified.getValue()).toBe("unsaved regular editor edit");
  await modified.undo(); expect(modified.getValue()).toBe("regular editor content");
  await modified.redo(); expect(modified.getValue()).toBe("unsaved regular editor edit");
  modified.dispose();
});
