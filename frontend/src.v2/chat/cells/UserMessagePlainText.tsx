import type { ReactNode } from "react";
import { nativePromptHref, nativePromptLabel, scanAuthoredPromptLink } from "../visualizations/visualization-prompt-references";
import "./user-message-plain-text.css";

export interface PlainUserMessageLink {
  elementKey: string;
  href: string;
  label: string;
}

interface Props {
  text: string;
  preserveCodeDelimiters?: boolean;
  sourceStartIndex?: number;
  sourceText?: string;
  renderLink: (link: PlainUserMessageLink) => ReactNode;
}

const codeSegments = /(\\[\s\S]|^ {0,3}```(?!`)[^\r\n]*\r?\n[\s\S]*?^ {0,3}```[ \t]*(?=\r?$)|```[\s\S]*?```|`[^`\n]+`|```[\s\S]*|`[^`\n]*\n|`[^`\n]*$)/gm;

function escapedAt(text: string, index: number): boolean {
  let previous = index - 1;
  while (text[previous] === "\\") previous -= 1;
  return (index - previous) % 2 === 0;
}

// drbS.Uw keeps incomplete and escaped code spans separate so they cannot
// become links. QlrJ.I validates each span against its original source.
function segmentsOf(text: string) {
  const segments: Array<{ kind: "text" | "inline-code" | "fenced-code"; text: string; start: number; end: number }> = [];
  let end = 0;
  for (const part of text.split(codeSegments)) {
    const start = end;
    end += part.length;
    const kind = /^ {0,3}```/.test(part) ? "fenced-code" : part.startsWith("`") ? "inline-code" : "text";
    const previous = segments.at(-1);
    if (kind === "text" && previous?.kind === "text") {
      previous.end = end;
      previous.text += part;
    } else segments.push({ kind, text: part, start, end });
  }
  return segments;
}

function renderText(text: string, renderLink: Props["renderLink"]): ReactNode[] {
  const parts: ReactNode[] = [];
  let consumed = 0;
  for (let link = scanAuthoredPromptLink(text, 0); link != null; link = scanAuthoredPromptLink(text, link.end)) {
    if (escapedAt(text, link.start)) continue;
    const rendered = renderLink({ elementKey: String(link.start), href: nativePromptHref(link.path),
      label: nativePromptLabel(link.label) });
    if (rendered != null) { parts.push(text.slice(consumed, link.start), rendered); consumed = link.end; }
  }
  parts.push(text.slice(consumed));
  return parts;
}

export function UserMessagePlainText({
  text,
  preserveCodeDelimiters = false,
  sourceStartIndex = 0,
  sourceText = text,
  renderLink,
}: Props) {
  return segmentsOf(text).map((segment, index) => {
    if (segment.kind === "text") return renderText(segment.text, renderLink);
    if (preserveCodeDelimiters) return segment.text;
    const start = sourceStartIndex + segment.start, end = sourceStartIndex + segment.end;
    const adjacentBacktick = sourceText[start - 1] === "`" || sourceText[end] === "`";
    const escaped = escapedAt(sourceText, start) || escapedAt(sourceText,
      segment.kind === "fenced-code" ? start + segment.text.lastIndexOf("```") : end - 1);
    if (segment.kind === "fenced-code") {
      const fence = /^ {0,3}```(?!`)([^\r\n]*)\r?\n(?:([\s\S]*?)\r?\n)? {0,3}```[ \t]*$/.exec(segment.text);
      const lineStart = sourceText.lastIndexOf("\n", start - 1) + 1;
      const nextLine = sourceText.indexOf("\n", end);
      const lineRemainder = sourceText.slice(end, nextLine === -1 ? sourceText.length : nextLine);
      if (adjacentBacktick || escaped || fence == null || !/^ {0,3}$/.test(sourceText.slice(lineStart, start))
        || fence[1].includes("`") || !/^[ \t]*\r?$/.test(lineRemainder)) return segment.text;
      return <pre key={index} className="user-cell-plain-code-block" data-horizontal-scroll="true"
        data-markdown-copy="code-block" dir="ltr"><code data-language={fence[1].trim().split(/\s+/, 1)[0] || undefined}
          data-markdown-copy-content="true">{fence[2] ?? ""}</code></pre>;
    }
    return adjacentBacktick || escaped || !/^`[^`\n]+`$/.test(segment.text) ? segment.text
      : <code key={index} className="user-cell-plain-inline-code">{segment.text.slice(1, -1)}</code>;
  });
}
