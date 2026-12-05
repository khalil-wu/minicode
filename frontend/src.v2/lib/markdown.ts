/** Shared Markdown projection helpers. */
import { fromMarkdown } from "mdast-util-from-markdown";
import { parse as parseHtml } from "node-html-parser";
import type { Root, RootContent } from "mdast";

export { fromMarkdown };

/** Matches the local assistant's nR4O.V HTML-details preprocessing. */
export const preprocessMarkdownHtmlDetails = (value: string): string => {
  if (!/<details(?:\s+open)?>/i.test(value) || !/<\/details>/i.test(value)) return value;

  const pending = /`|~~~| {4}|\t/.test(value)
    ? [...fromMarkdown(value, {
      extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }],
    }).children]
    : [];
  const codeRanges: Array<{ start: number; end: number }> = [];
  for (const node of pending) {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start != null && end != null) codeRanges.push({ start, end });
    } else if ("children" in node) {
      pending.push(...node.children);
    }
  }

  let masked = "";
  let offset = 0;
  for (const { start, end } of codeRanges.sort((left, right) => left.start - right.start)) {
    masked += value.slice(offset, start) + value.slice(start, end).replace(/[^\r\n]/g, " ");
    offset = end;
  }
  masked += value.slice(offset);
  masked = masked.replace(/<\x21--[\s\S]*?(?:--\x3e|$)/g, comment => comment.replace(/[^\r\n]/g, " "));

  let result = "";
  let consumed = 0;
  for (const match of masked.matchAll(/<details(\s+open)?>([\s\S]*?)<\/details>/gi)) {
    const start = match.index;
    const end = start + match[0].length;
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    if (!/^ {0,3}$/.test(value.slice(lineStart, start))) continue;

    const source = value.slice(start, end);
    const details = /^<details(\s+open)?>([\s\S]*)<\/details>$/i.exec(source);
    if (details == null || /<details(?:\s+open)?>/i.test(match[2] ?? "")) continue;

    const summaryMatch = (details[2] ?? "").match(/^\s*<summary>([\s\S]*?)<\/summary>([\s\S]*)$/i);
    let replacement = source;
    if (summaryMatch != null) {
      const summarySource = summaryMatch[1] ?? "";
      const summary = (summarySource.includes("<") ? parseHtml(summarySource).innerText : summarySource)
        .replace(/\s+/g, " ").trim();
      if (summary.length > 0) {
        const body = (summaryMatch[2] ?? "").replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
        const attributes = [`summary=${JSON.stringify(summary)}`];
        if (details[1] != null) attributes.push("open=\"true\"");
        replacement = `:::github-details{${attributes.join(" ")}}\n${body}\n:::`;
      }
    }
    result += value.slice(consumed, start) + replacement;
    consumed = end;
  }
  return result + value.slice(consumed);
};

export const CITATION_MARKER_RE = /(?<![A-Za-z0-9_])\[\d{1,3}\](?=([\s，。！？；：、,.!?;:)）\[]|$))/g;

export const markdownNodeText = (node: Root | RootContent): string => {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  return "children" in node ? node.children.map(markdownNodeText).join("") : "";
};

export const extractMarkdownReferences = (content: string): {
  citationIndexes: Set<number>;
  links: Array<{ label: string; url: string }>;
} => {
  const citationIndexes = new Set<number>();
  const links: Array<{ label: string; url: string }> = [];
  if (!/\[\d{1,3}\]|https?:/i.test(content)) return { citationIndexes, links };
  const pending: Array<Root | RootContent> = [fromMarkdown(content)];
  const definitions = new Map<string, string>();
  const candidates: Array<{ label: string; url?: string; identifier?: string }> = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === "link" && /^https?:\/\//i.test(node.url)) {
      candidates.push({ label: markdownNodeText(node), url: node.url });
    }
    if (node.type === "linkReference") candidates.push({ label: markdownNodeText(node), identifier: node.identifier });
    if (node.type === "text") {
      for (const match of node.value.matchAll(CITATION_MARKER_RE)) {
        const index = Number(match[0].slice(1, -1));
        if (index > 0) citationIndexes.add(index);
      }
    }
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) pending.push(node.children[index]);
    }
  }
  for (const candidate of candidates) {
    const url = candidate.url ?? definitions.get(candidate.identifier!);
    if (url && /^https?:\/\//i.test(url)) links.push({ label: candidate.label, url });
  }
  return { citationIndexes, links };
};

export const extractInlineCitationIndexes = (content: string): Set<number> =>
  extractMarkdownReferences(content).citationIndexes;

export const markdownHeadingSlug = (value: string): string => {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/[\s_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "section";
};

/**
 * Decode only a Markdown fragment. Malformed percent escapes are content, not
 * a rendering failure, so preserve the source fragment when URI decoding is
 * invalid.
 */
export const decodeMarkdownFragment = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    if (error instanceof URIError) return value;
    throw error;
  }
};

export type MarkdownHeadingIdAssigner = ((base: string, line?: number) => string) & {
  /** Reset the ordinal table before rendering a new Markdown tree. */
  reset: () => void;
};

export const assignMarkdownHeadingSlug = (assignments: Map<string, number>, rawBase: string): string => {
  const base = markdownHeadingSlug(rawBase);
  let ordinal = (assignments.get(base) ?? 0) + 1;
  let candidate = `${base}${ordinal > 1 ? `-${ordinal}` : ""}`;
  while (assignments.has(candidate)) {
    ordinal += 1;
    candidate = `${base}-${ordinal}`;
  }
  assignments.set(base, ordinal);
  if (candidate !== base) assignments.set(candidate, 1);
  return candidate;
};

/**
 * Assign scoped, distinct heading IDs.
 *
 * Heading components are invoked in document order. Resetting the ordinal
 * table at the start of each tree render keeps the first occurrence linked by
 * the unsuffixed fragment while making every duplicate unique, even when a
 * parser omits source positions or a streamed prefix changes line numbers.
 */
export const createMarkdownHeadingIdAssigner = (scopeId: string): MarkdownHeadingIdAssigner => {
  const assignments = new Map<string, number>();

  const assigner = ((rawBase: string, _line?: number) => {
    return `${scopeId}-${assignMarkdownHeadingSlug(assignments, rawBase)}`;
  }) as MarkdownHeadingIdAssigner;

  assigner.reset = () => {
    assignments.clear();
  };

  return assigner;
};

/**
 * Apply typographic smart punctuation to natural-language prose text.
 * Preserves URLs, CLI flags (e.g. `--verbose`), and identifier expressions.
 */
export const applySmartPunctuation = (value: string): string => {
  if (!value || !/["'.<>!=+-]/.test(value)) return value;
  const formatSegment = (segment: string): string => {
    if (!segment) return segment;
    let out = segment;
    out = out.replace(/(?<!\.)\.\.\.(?!\.)/g, "\u2026");
    out = out.replace(/(?<![\w<-])<->(?![\w>-])/g, "\u2194");
    out = out.replace(/(?<![\w-])->(?![\w>-])/g, "\u2192");
    out = out.replace(/(?<![\w<-])<-(?![\w-])/g, "\u2190");
    out = out.replace(/(?<![\w=])=>(?![\w=>])/g, "\u21D2");
    out = out.replace(/(^|\s)!=(?=\s|$)/g, "$1\u2260");
    out = out.replace(/(^|\s)<=(?=\s|$)/g, "$1\u2264");
    out = out.replace(/(^|\s)>=(?=\s|$)/g, "$1\u2265");
    out = out.replace(/(^|\s)\+-(?=\s|\d|$)/g, "$1\u00B1");
    out = out.replace(/(?<!-)---(?!-)/g, "\u2014");
    out = out.replace(/(?<!-)--(?!-|[A-Za-z0-9])/g, "\u2014");
    out = out.replace(/(^|[\s([{—–-])"(?=\S)/g, "$1\u201C");
    out = out.replace(/"/g, "\u201D");
    out = out.replace(/([\p{L}\p{N}])'([\p{L}\p{N}])/gu, "$1\u2019$2");
    out = out.replace(/(^|[\s([{—–-\u201C])'(?=\S)/g, "$1\u2018");
    out = out.replace(/'/g, "\u2019");
    return out;
  };
  const urlPattern = /https?:\/\/[^\s<>()]+/gi;
  let result = "";
  let lastIndex = 0;
  for (const match of value.matchAll(urlPattern)) {
    const start = match.index ?? 0;
    result += formatSegment(value.slice(lastIndex, start)) + match[0];
    lastIndex = start + match[0].length;
  }
  return lastIndex === 0 ? formatSegment(value) : result + formatSegment(value.slice(lastIndex));
};
