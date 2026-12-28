import { useI18n } from "../i18n";
import { lazy, Suspense, useRef, useLayoutEffect, useEffect, useId, useMemo } from "react";
import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { extractFilePathFromDiff, parseUnifiedDiffLines, type UnifiedDiffLine } from "../lib/unified-diff";
import { useAppStore } from "../stores";
import { defineMiniCodeMonacoTheme, miniCodeMonacoThemeName } from "../panels/monaco-theme";
import { loadMiniCodeEditorFeatures } from "../panels/monaco-editor-features";
import { useOwnedDiffModelCleanup } from "./useOwnedDiffModelCleanup";
import { codeFontFamily, THEME_FONTS_READY } from "../lib/theme-fonts";
import { useNativeDiffLayout } from "./useNativeDiffLayout";

const MonacoDiffEditor = lazy(async () => {
  const monaco = await import("../panels/monaco-runtime");
  const [reactMonaco, , { configureMiniCodeMonacoWorkers }] = await Promise.all([
    import("@monaco-editor/react"),
    loadMiniCodeEditorFeatures(),
    import("../panels/monaco-language-services"),
    import("monaco-editor/languages/definitions/typescript/register.js"),
    import("monaco-editor/languages/definitions/javascript/register.js"),
    import("monaco-editor/languages/definitions/css/register.js"),
    import("monaco-editor/languages/definitions/html/register.js"),
    import("monaco-editor/languages/definitions/markdown/register.js"),
    import("monaco-editor/languages/definitions/python/register.js"),
  ]);
  configureMiniCodeMonacoWorkers();
  reactMonaco.loader?.config?.({ monaco });
  return { default: reactMonaco.DiffEditor };
});

/**
 * Parse a unified diff patch string into original and modified content strings
 * suitable for Monaco's side-by-side diff editor.
 */
export function parseUnifiedDiffToOriginalModified(
  patch: string,
): { original: string; modified: string; filePath: string } {
  const { original, modified, filePath } = parseUnifiedDiffExcerpt(patch);
  return { original, modified, filePath };
}

export function parseUnifiedDiffExcerpt(patch: string): { original: string; modified: string; filePath: string; originalLines: (number | null)[]; modifiedLines: (number | null)[] } {
  const lines = parseUnifiedDiffLines(patch);
  const filePath = extractFilePathFromDiff(lines);
  const rawLines = patch.split("\n");

  const origParts: string[] = [];
  const modParts: string[] = [];
  const originalLines: (number | null)[] = [];
  const modifiedLines: (number | null)[] = [];
  let oldLine: number | undefined;
  let newLine: number | undefined;

  let previousBodyKind: UnifiedDiffLine["kind"] | undefined;
  for (const [index, { text: line, kind }] of lines.entries()) {
    if (kind === "hunk") {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (range) {
        const oldStart = Number(range[1]);
        const newStart = Number(range[2]);
        const omitted = oldLine === undefined || newLine === undefined ? 0 : Math.max(oldStart - oldLine, newStart - newLine);
        if (omitted > 0) {
          const gap = `⋯ 中间省略 ${omitted} 行 ⋯\n`;
          origParts.push(gap);
          modParts.push(gap);
          originalLines.push(null);
          modifiedLines.push(null);
        }
        oldLine = oldStart;
        newLine = newStart;
      }
      previousBodyKind = undefined;
      continue;
    }
    if (kind === "marker") {
      if (previousBodyKind === "del" || previousBodyKind === "context") {
        origParts[origParts.length - 1] = origParts[origParts.length - 1].replace(/\n$/, "");
      }
      if (previousBodyKind === "add" || previousBodyKind === "context") {
        modParts[modParts.length - 1] = modParts[modParts.length - 1].replace(/\n$/, "");
      }
      continue;
    }
    if (kind === "add") {
      modParts.push(line.slice(1) + (rawLines[index].endsWith("\r") ? "\r\n" : "\n"));
      modifiedLines.push(newLine ?? null);
      if (newLine !== undefined) newLine++;
    } else if (kind === "del") {
      origParts.push(line.slice(1) + (rawLines[index].endsWith("\r") ? "\r\n" : "\n"));
      originalLines.push(oldLine ?? null);
      if (oldLine !== undefined) oldLine++;
    } else if (kind === "context" && line.startsWith(" ")) {
      const context = line.slice(1) + (rawLines[index].endsWith("\r") ? "\r\n" : "\n");
      origParts.push(context);
      modParts.push(context);
      originalLines.push(oldLine ?? null);
      modifiedLines.push(newLine ?? null);
      if (oldLine !== undefined) oldLine++;
      if (newLine !== undefined) newLine++;
    } else {
      if (line.startsWith("diff --git ") || line.startsWith("Index: ")) { oldLine = undefined; newLine = undefined; }
      previousBodyKind = undefined;
      continue;
    }
    previousBodyKind = kind;
  }

  return {
    original: origParts.join(""),
    modified: modParts.join(""),
    filePath,
    originalLines,
    modifiedLines,
  };
}

interface MonacoDiffViewProps {
  /** The selected file's unified patch; this view displays its excerpts. */
  patch: string;
  /** Programming language for syntax highlighting in the diff editor. */
  language?: string;
  /** File path shown in the header bar. */
  filePath?: string;
  /** Editor height. */
  height?: string | number;
  /** Direct full original text (bypasses unified patch parsing when paired with modifiedContent). */
  originalContent?: string;
  /** Direct full modified text. */
  modifiedContent?: string;
  /** Optional label overriding the default header status text. */
  headerLabel?: string;
  /** An embedded editor omits the preview card frame and header. */
  presentation?: "card" | "editor";
  /** Whether the modified pane is read-only (defaults to true). */
  readOnly?: boolean;
  /** Called whenever the modified pane content changes while editable. */
  onChangeModified?: (value: string) => void;
  /** Editable full-file comparisons reuse the file's native model and undo stack. */
  modifiedModelPath?: string;
}

export function MonacoDiffView({
  patch,
  language = "plaintext",
  filePath: filePathProp,
  height = 400,
  originalContent,
  modifiedContent,
  headerLabel,
  presentation = "card",
  readOnly = true,
  onChangeModified,
  modifiedModelPath,
}: MonacoDiffViewProps) {
  const { t: tr } = useI18n();
  const monacoRef = useRef<typeof Monaco | null>(null);
  const diffEditorRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onChangeModifiedRef = useRef(onChangeModified);
  onChangeModifiedRef.current = onChangeModified;
  const suppressOnChangeRef = useRef(false);
  const contentListenerRef = useRef<{ dispose: () => void } | null>(null);
  useEffect(() => () => {
    contentListenerRef.current?.dispose();
    contentListenerRef.current = null;
  }, []);
  useLayoutEffect(() => {
    diffEditorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);
  const instanceId = useId();
  const theme = useAppStore((state) => state.resolvedTheme);
  const isCodeWorkbench = useAppStore((state) => state.appMode === "code");
  const appearanceColors = useAppStore((state) => state.appearanceColors);
  const appearanceThemes = useAppStore((state) => state.appearanceThemes);
  const codeTextScale = useAppStore((state) => state.codeTextScale);
  const codeBase = useAppStore((state) => state.codeFontBase);
  const markers = useAppStore((state) => state.diffMarkerStyle);
  useLayoutEffect(() => {
    // The shared theme owns both TextMate colors and the distinct Diff line /
    // word palette, so another editor cannot reset these keys behind this view.
    if (monacoRef.current) defineMiniCodeMonacoTheme(monacoRef.current, theme);
  }, [theme, appearanceColors, appearanceThemes, isCodeWorkbench]);
  useEffect(() => {
    const update = () => {
      if (!monacoRef.current || !diffEditorRef.current) return;
      monacoRef.current.editor.remeasureFonts(); diffEditorRef.current.updateOptions({ fontFamily: codeFontFamily() });
    };
    window.addEventListener(THEME_FONTS_READY, update);
    return () => window.removeEventListener(THEME_FONTS_READY, update);
  }, []);

  const { original, modified, filePath, originalLines, modifiedLines } = useMemo(() => {
    if (originalContent !== undefined && modifiedContent !== undefined) {
      return {
        original: originalContent,
        modified: modifiedContent,
        filePath: filePathProp ?? "",
        originalLines: null as (number | null)[] | null,
        modifiedLines: null as (number | null)[] | null,
      };
    }
    const parsed = parseUnifiedDiffExcerpt(patch);
    return { ...parsed, filePath: filePathProp ?? parsed.filePath };
  }, [patch, filePathProp, originalContent, modifiedContent]);
  const applySourceLineNumbers = (editor: Monaco.editor.IStandaloneDiffEditor) => {
    editor.getOriginalEditor().updateOptions({
      lineNumbers: originalLines ? (line) => originalLines[line - 1]?.toString() ?? "⋯" : "on",
    });
    editor.getModifiedEditor().updateOptions({
      lineNumbers: modifiedLines ? (line) => modifiedLines[line - 1]?.toString() ?? "⋯" : "on",
    });
  };
  useLayoutEffect(() => {
    if (diffEditorRef.current) applySourceLineNumbers(diffEditorRef.current);
  }, [originalLines, modifiedLines]);
  useEffect(() => {
    const model = diffEditorRef.current?.getOriginalEditor()?.getModel();
    if (!model || model.getValue() === original) return;
    model.setValue(original);
  }, [original]);
  useEffect(() => {
    const model = diffEditorRef.current?.getModifiedEditor()?.getModel();
    if (!model || model.getValue() === modified) return;
    suppressOnChangeRef.current = true;
    try {
      if (modifiedModelPath && !readOnlyRef.current) {
        model.pushStackElement();
        model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: modified }], () => null);
        model.pushStackElement();
      } else model.setValue(modified);
    } finally {
      suppressOnChangeRef.current = false;
    }
  }, [modified, modifiedModelPath]);
  const viewPath = `minicode-diff://preview/${encodeURIComponent(instanceId)}/${modifiedModelPath ? "working" : "snapshot"}/${encodeURIComponent(filePath || (language === "typescript" ? "preview.ts" : language === "javascript" ? "preview.js" : "preview"))}`;
  const onOwnedMount = useOwnedDiffModelCleanup(viewPath, Boolean(modifiedModelPath));
  const renderSideBySide = useNativeDiffLayout(containerRef, viewPath, () => {
    const option = monacoRef.current?.editor.EditorOption.accessibilitySupport;
    return option !== undefined && diffEditorRef.current?.getModifiedEditor().getOption(option) === 2;
  });
  const scriptExtension = /(?:\.d)?\.[cm]?[jt]sx?$/i.exec(filePath)?.[0] ?? (language === "typescript" ? ".ts" : language === "javascript" ? ".js" : "");
  const onlyEolChanged = original.includes("\r\n") !== modified.includes("\r\n")
    && original.replace(/\r\n/g, "\n") === modified.replace(/\r\n/g, "\n");

  return (
    <div
      ref={containerRef}
      style={{
        height,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        border: presentation === "card" ? "1px solid var(--border-subtle)" : undefined,
        borderRadius: presentation === "card" ? "6px" : undefined,
        overflow: "hidden",
      }}
    >
      {/* Header */}
      {presentation === "card" && (filePath || patch || onlyEolChanged || headerLabel) && (
        <div
          style={{
            display: "flex",
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "space-between",
            padding: "6px 12px",
            background: "var(--surface-soft)",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          <span
            style={{
              fontSize: "var(--text-xxs)",
              color: "var(--text-secondary)",
              fontFamily: "var(--font-mono)",
            }}
          >
            {filePath}
          </span>
          <span style={{ fontSize: "var(--text-xxs)", color: "var(--text-muted)" }}>{headerLabel ?? (onlyEolChanged ? tr("换行符从 {v0} 改为 {v1}", { v0: original.includes("\r\n") ? "CRLF" : "LF", v1: modified.includes("\r\n") ? "CRLF" : "LF" }) : patch ? tr("仅显示差异片段") : "")}</span>
        </div>
      )}
      {/* Editor */}
      <div style={{ flex: 1, minHeight: 0, background: "var(--editor-background)", color: "var(--editor-foreground)" }}><Suspense
        fallback={
          <div
            style={{
              height: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--text-muted)",
            }}
          >
            {tr("正在加载差异编辑器…")}</div>
        }
      >
        <MonacoDiffEditor
          key={viewPath}
          height="100%"
          language={language}
          original={original}
          modified={modified}
          originalModelPath={`${viewPath}/original${scriptExtension}`}
          modifiedModelPath={modifiedModelPath ?? `${viewPath}/modified${scriptExtension}`}
          keepCurrentModifiedModel={Boolean(modifiedModelPath)}
          theme={miniCodeMonacoThemeName(theme)}
          options={{
            readOnly,
            renderSideBySide,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            fontFamily: codeFontFamily(),
            fontSize: codeBase * codeTextScale,
            lineHeight: Math.round((22 / 14) * codeBase * codeTextScale),
            renderIndicators: markers === "symbols",
            fontLigatures: false,
            lineNumbers: "on",
            wordWrap: "on",
            padding: { top: 8 },
            originalEditable: false,
          }}
          beforeMount={(monaco: typeof Monaco) => {
            monacoRef.current = monaco;
            defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme);
          }}
          onMount={(editor: Monaco.editor.IStandaloneDiffEditor) => {
            onOwnedMount(editor);
            diffEditorRef.current = editor;
            applySourceLineNumbers(editor);
            contentListenerRef.current?.dispose();
            contentListenerRef.current = editor.getModifiedEditor().onDidChangeModelContent(() => {
              if (readOnlyRef.current || suppressOnChangeRef.current) return;
              onChangeModifiedRef.current?.(editor.getModifiedEditor().getValue());
            });
          }}
        />
      </Suspense></div>
    </div>
  );
}
