import { fromMarkdown, markdownNodeText } from "./markdown";
import { isProviderReasoningSummary } from "./provider-reasoning";
import type { HistoryCellState } from "../chat/cells/cell-types";

const COMMENT_START = "<!--";

function lastSummaryLine(content: string): string | null {
  for (const source of content.trimEnd().split(/\r?\n/).reverse()) {
    const line = source.trim();
    let visible = line;
    while (visible.startsWith(COMMENT_START)) {
      const end = visible.indexOf("-->");
      if (end === -1) { visible = ""; break; }
      visible = visible.slice(end + 3).trimStart();
    }
    if (!visible || COMMENT_START.startsWith(visible)) continue;
    const tree = fromMarkdown(line);
    const text = markdownNodeText(tree).trim();
    if (!text) continue;
    const first = tree.children[0];
    return first?.type === "paragraph" && first.children.length === 1 && first.children[0].type === "strong"
      ? lastSummaryLine(text) ?? text : text;
  }
  return null;
}

/** Native Faus._U: the latest summary heading supplies one live status. */
export function reasoningSummaryHeading(content: string): string | null {
  let heading: string | null = null;
  let inParagraph = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^[ \t]*$/.test(line) || line === "<!-- -->") { inParagraph = false; continue; }
    if (/^(?: {4}| *\t)|[\r\0\uFEFF]| {2}$/.test(line)) return lastSummaryLine(content);
    const title = line.match(/^ {0,3}#{1,6}[ \t]+([^#`*_~<>[\]\\&]+)$/)?.[1];
    if (title) { heading = title.trim() || heading; inParagraph = false; continue; }
    const bold = line.match(/^ {0,3}\*\*([^`*_~<>[\]\\&]+)\*\*[ \t]*$/)?.[1];
    if (bold && !inParagraph && bold === bold.trim()) {
      heading = lastSummaryLine(bold) || heading;
      inParagraph = true;
      continue;
    }
    if (/[`*_~<>[\]\\&]/.test(line) || /^ {0,3}(?:[#>+=-]|\d+[.)](?:\s|$))/.test(line)) return lastSummaryLine(content);
    inParagraph = true;
  }
  return heading ?? lastSummaryLine(content);
}

export function latestReasoningSummary(cells: readonly HistoryCellState[]): string | null {
  for (let index = cells.length - 1; index >= 0; index--) {
    const cell = cells[index];
    if (cell.kind !== "thinking" || !isProviderReasoningSummary(cell)) continue;
    const heading = reasoningSummaryHeading(cell.content);
    if (heading !== null) return heading;
  }
  return null;
}
