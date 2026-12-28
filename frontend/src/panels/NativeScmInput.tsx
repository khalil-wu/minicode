import { useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import { configureMiniCodeMonacoWorkers } from "./monaco-language-services";
import { defineMiniCodeMonacoTheme, miniCodeMonacoThemeName } from "./monaco-theme";
import { useAppStore } from "../stores";

/** The installed workbench's SCM input is a simple Monaco editor, 1–10 lines. */
export function NativeScmInput({ workspaceRoot, value, label, placeholder, disabled, onChange, onAccept, onReady }: {
  workspaceRoot: string; value: string; label: string; placeholder: string; disabled: boolean;
  onChange: (value: string) => void; onAccept: () => void; onReady?: (focus: (() => void) | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const callbacks = useRef({ onChange, onAccept, onReady });
  callbacks.current = { onChange, onAccept, onReady };
  const latest = useRef({ value, label, placeholder, disabled });
  latest.current = { value, label, placeholder, disabled };
  const theme = useAppStore(state => state.resolvedTheme);
  const [height, setHeight] = useState(24);
  useEffect(() => {
    let disposed = false;
    const cleanups: Array<() => void> = [];
    configureMiniCodeMonacoWorkers();
    void import("./monaco-runtime").then(monaco => {
      if (disposed || !host.current) return;
      if (!monaco.languages.getLanguages().some(language => language.id === "scminput")) monaco.languages.register({ id: "scminput" });
      defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme);
      const model = monaco.editor.createModel(latest.current.value, "scminput", monaco.Uri.from({ scheme: "scminput", path: `/${encodeURIComponent(workspaceRoot)}/${crypto.randomUUID()}` }));
      const input = monaco.editor.create(host.current, {
        model, theme: miniCodeMonacoThemeName(useAppStore.getState().resolvedTheme),
        ariaLabel: latest.current.label, placeholder: latest.current.placeholder, readOnly: latest.current.disabled,
        fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim() || "system-ui",
        fontSize: 13, lineHeight: 20, lineNumbers: "off", lineDecorationsWidth: 6, glyphMargin: false,
        folding: false, minimap: { enabled: false }, overviewRulerLanes: 0, renderLineHighlight: "none",
        wordWrap: "on", wrappingIndent: "none", wrappingStrategy: "advanced", scrollBeyondLastLine: false,
        padding: { top: 2, bottom: 2 }, quickSuggestions: false, wordBasedSuggestions: "off",
        renderWhitespace: "none", scrollbar: { alwaysConsumeMouseWheel: false, vertical: "hidden", horizontal: "hidden" },
        contextmenu: true, automaticLayout: true, links: false,
      });
      editor.current = input;
      const resize = () => { const next = Math.max(24, Math.min(204, input.getContentHeight())); setHeight(next); input.layout({ width: host.current?.clientWidth ?? 0, height: next }); };
      const changed = input.onDidChangeModelContent(() => { callbacks.current.onChange(model.getValue()); resize(); });
      const resized = input.onDidContentSizeChange(resize);
      input.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => callbacks.current.onAccept());
      callbacks.current.onReady?.(() => input.focus());
      resize();
      cleanups.push(() => { callbacks.current.onReady?.(null); changed.dispose(); resized.dispose(); input.dispose(); model.dispose(); editor.current = null; });
    });
    return () => { disposed = true; cleanups.forEach(cleanup => cleanup()); };
  }, [workspaceRoot]);
  useEffect(() => {
    const input = editor.current;
    const model = input?.getModel();
    if (model && model.getValue() !== value) {
      model.pushStackElement();
      model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: value }], () => null);
      model.pushStackElement();
    }
    input?.updateOptions({ readOnly: disabled, ariaLabel: label, placeholder, theme: miniCodeMonacoThemeName(theme) });
  }, [value, disabled, label, placeholder, theme]);
  return <div className="mc-scm-input scm-editor" style={{ height }}><div ref={host} className="scm-editor-container" style={{ height: "100%" }} /></div>;
}
