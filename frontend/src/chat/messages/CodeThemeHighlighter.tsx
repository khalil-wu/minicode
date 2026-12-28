import { useEffect, useRef, useState } from "react";
import { highlightCodeInWorker } from "../../lib/code-highlighting-worker-client";
import type { ResolvedTheme } from "../../stores/types";
import { getCodeBlockStyle, useMarkdownCodeBlockWordWrap } from "./code-block-presentation";
import { CodeBlockContent } from "./CodeBlockContent";

interface Props { children: string; language?: string; resolvedTheme: ResolvedTheme; isStreaming?: boolean; shouldWrapCode?: boolean }
interface HighlightInput { code: string; language?: string; variant: ResolvedTheme; streaming: boolean }
interface HighlightResult { code: string; language?: string; lines: string[] }
const HIGHLIGHT_INTERVAL = 120;

export default function CodeThemeHighlighter({ children, language, resolvedTheme, isStreaming = false, shouldWrapCode }: Props) {
  const [wordWrap] = useMarkdownCodeBlockWordWrap();
  const [result, setResult] = useState<HighlightResult>();
  const scheduler = useRef<{
    disposed: boolean;
    latest?: HighlightInput;
    lastStartedAtMs?: number;
    timeout?: ReturnType<typeof setTimeout>;
    generation: number;
  }>({ disposed: false, generation: 0 });
  useEffect(() => {
    const state = scheduler.current;
    state.disposed = false;
    return () => {
      state.disposed = true;
      state.generation++;
      state.latest = undefined;
      if (state.timeout !== undefined) clearTimeout(state.timeout);
      state.timeout = undefined;
    };
  }, []);
  useEffect(() => {
    const state = scheduler.current;
    const previous = state.latest;
    state.latest = { code: children, language, variant: resolvedTheme, streaming: isStreaming };
    // Syntax classes are independent of the editor theme and appearance mode.
    if (previous?.code === children && previous.language === language && previous.streaming === isStreaming) return;
    if (state.timeout !== undefined) return;
    const start = () => {
      state.timeout = undefined;
      if (state.disposed || !state.latest) return;
      const input = state.latest;
      const generation = ++state.generation;
      state.lastStartedAtMs = performance.now();
      void highlightCodeInWorker(input.code, input.language, "codex", input.variant, { scope: "markdown", cache: !input.streaming }).then(lines => {
        if (!state.disposed && generation === state.generation) setResult({ code: input.code, language: input.language, lines });
      }).catch(error => {
        if (!state.disposed && generation === state.generation) console.error("Code highlighting failed", error);
      });
    };
    const delay = Math.max(0, HIGHLIGHT_INTERVAL - (state.lastStartedAtMs === undefined ? HIGHLIGHT_INTERVAL : performance.now() - state.lastStartedAtMs));
    if (delay === 0) start();
    else state.timeout = setTimeout(start, delay);
  }, [children, language, resolvedTheme, isStreaming]);
  // An open fence retains its highlighted prefix while the latest request
  // runs. Source outside that prefix remains literal, including newlines.
  const matching = result && result.language === language && children.startsWith(result.code) ? result : undefined;
  const wrapped = shouldWrapCode ?? wordWrap;
  return <pre className="code-block-source overflow-x-auto" data-word-wrap={wrapped ? "true" : "false"} dir="ltr" style={getCodeBlockStyle(wrapped)}
    data-code-highlight="markdown" data-code-highlight-theme={resolvedTheme} data-markdown-copy="code-block" data-markdown-copy-text={children}>
    <code data-markdown-copy-content="" style={{ font: "inherit", whiteSpace: "inherit" }}>
      <CodeBlockContent text={children} highlightedLines={matching?.lines} highlightedText={matching?.code} />
    </code>
  </pre>;
}
