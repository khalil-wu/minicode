import { useLayoutEffect, useRef } from "react";
import type * as Monaco from "monaco-editor/editor/editor.api.js";

/** Snapshot models belong to a diff; a working file model belongs to its editor. */
export function useOwnedDiffModelCleanup(modelKey?: string, keepModified = false): (editor: Monaco.editor.IStandaloneDiffEditor) => void {
  const editorRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
  useLayoutEffect(() => () => {
    const editor = editorRef.current;
    const models = editor?.getModel();
    if (editor && models) {
      // Layout cleanup precedes @monaco-editor/react's passive disposal.
      editor.setModel(null);
      models.original.dispose();
      if (!keepModified) models.modified.dispose();
    }
    editorRef.current = null;
  }, [modelKey, keepModified]);
  return (editor) => { editorRef.current = editor; };
}
