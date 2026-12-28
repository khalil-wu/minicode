import { memo, useEffect, useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { useMeasuredMarkdownBlock } from "./useMeasuredMarkdownBlock";

const LINES_PER_CHUNK = 64;

const HighlightedHtml = memo(({ html }: { html: string }) => <span dangerouslySetInnerHTML={{ __html: html }} />);

const CodeLines = memo(({ text, html, highlightedText, trailingNewline, reveal }: { text: string; html?: string; highlightedText?: string; trailingNewline: boolean; reveal: boolean }) => {
  const ref = useMeasuredMarkdownBlock<HTMLSpanElement>();
  const [skipped, setSkipped] = useState(false);
  const [visibleHighlight, setVisibleHighlight] = useState(html === undefined ? undefined : { text: highlightedText ?? text, html });
  useEffect(() => {
    const element = ref.current!;
    const visibilityChanged = (event: Event) => setSkipped((event as ContentVisibilityAutoStateChangeEvent).skipped);
    element.addEventListener("contentvisibilityautostatechange", visibilityChanged);
    return () => element.removeEventListener("contentvisibilityautostatechange", visibilityChanged);
  }, [ref]);
  // The browser already knows which measured groups are offscreen. Keep their
  // literal source available to selection/search without building token DOM.
  // A rendered group retains its colors when it leaves the viewport.
  useLayoutEffect(() => {
    if (visibleHighlight?.html === html && visibleHighlight?.text === highlightedText || skipped && !reveal && html !== undefined) return;
    const element = ref.current!;
    const applyHighlight = () => {
      const selection = element.ownerDocument.getSelection();
      if (html !== undefined && selection && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(element)) return;
      setVisibleHighlight(html === undefined ? undefined : { text: highlightedText ?? text, html });
    };
    applyHighlight();
    element.ownerDocument.addEventListener("selectionchange", applyHighlight);
    return () => element.ownerDocument.removeEventListener("selectionchange", applyHighlight);
  }, [text, html, highlightedText, visibleHighlight, skipped, reveal, ref]);
  const matching = visibleHighlight && text.startsWith(visibleHighlight.text) ? visibleHighlight : undefined;
  const coloredLines = matching?.text.split("\n");
  const markupLines = matching?.html.split("\n");
  return <span ref={ref} className="code-line-group block md-measured-block">
    {text.split("\n").map((line, index, lines) => <span className="code-line block" key={index}>
      {markupLines?.[index] ? <HighlightedHtml html={markupLines[index]} /> : null}
      {line.slice(coloredLines?.[index]?.length ?? 0)}{index < lines.length - 1 || trailingNewline ? "\n" : null}
    </span>)}
  </span>;
});

/** Completed line groups keep their DOM while an open fence keeps growing. */
export const CodeBlockContent = ({ text, highlightedLines, highlightedText = text }: { text: string; highlightedLines?: readonly string[]; highlightedText?: string }) => {
  const searching = useTranscriptSearch();
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("print");
    setPrinting(media.matches);
    const changed = (event: MediaQueryListEvent) => setPrinting(event.matches);
    // Native print captures synchronously after beforeprint returns.
    const beforePrint = () => flushSync(() => setPrinting(true));
    const afterPrint = () => setPrinting(false);
    media.addEventListener("change", changed);
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);
    return () => {
      media.removeEventListener("change", changed);
      window.removeEventListener("beforeprint", beforePrint);
      window.removeEventListener("afterprint", afterPrint);
    };
  }, []);
  const lines = text.split("\n");
  const chunks = [];
  let offset = 0;
  const compatible = highlightedLines !== undefined && text.startsWith(highlightedText);
  for (let start = 0; start < lines.length; start += LINES_PER_CHUNK) {
    const chunkText = lines.slice(start, start + LINES_PER_CHUNK).join("\n");
    const prefix = compatible && offset <= highlightedText.length ? highlightedText.slice(offset, offset + chunkText.length) : undefined;
    const html = prefix === undefined ? undefined : highlightedLines!.slice(start, start + LINES_PER_CHUNK).join("\n");
    chunks.push(<CodeLines key={start} trailingNewline={start + LINES_PER_CHUNK < lines.length}
      text={chunkText} html={html} highlightedText={prefix} reveal={searching || printing} />);
    offset += chunkText.length + 1;
  }
  return <>{chunks}</>;
};
