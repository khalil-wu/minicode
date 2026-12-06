export interface MarkdownPart { start: number; content: string; fence?: boolean }

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const OPENING_HTML_LINE = /^ {0,3}<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>]|$)/;
const REFERENCE_DEF_LINE = /^ {0,3}\[[^\]]+\]:/;

function htmlTagDepthDelta(line: string, tag: string): number {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const openPattern = new RegExp(`<${escaped}(?=[\\s/>]|$)(?:[^>"']|"[^"]*"|'[^']*')*>`, "gi");
  const closePattern = new RegExp(`</${escaped}\\s*>`, "gi");
  let delta = 0;
  for (const match of line.matchAll(openPattern)) {
    if (!match[0].endsWith("/>")) delta += 1;
  }
  for (const _ of line.matchAll(closePattern)) {
    delta -= 1;
  }
  return delta;
}

/** Only completed lines advance the scan. Lists, fences, math, and multi-line HTML
 * blocks retain their own atomic chunk; only reference/footnote definitions require
 * a document-wide Markdown parse. */
export class StreamingMarkdownPartition {
  source = "";
  parts: MarkdownPart[] = [];
  scannedCharacters = 0;
  private cursor = 0;
  private start = 0;
  private fence: { marker: string; length: number; start: number } | null = null;
  private math: "$$" | "\\]" | null = null;
  private htmlBlockTag: string | null = null;
  private htmlBlockDepth = 0;
  private list = false;
  private blankEnd = 0;
  private wholeDocument = false;
  private comment = false;

  private commit(end: number, fence = false): void {
    const content = this.source.slice(this.start, end);
    if (content.trim()) this.parts.push({ start: this.start, content, ...(fence ? { fence: true } : {}) });
    this.start = end;
    this.blankEnd = 0;
    this.list = false;
  }

  push(content: string): { parts: MarkdownPart[]; tail: MarkdownPart; partitionTail: MarkdownPart; openFence: number; wholeDocument: boolean } {
    if (!content.startsWith(this.source)) {
      this.parts = [];
      this.cursor = this.start = this.blankEnd = this.scannedCharacters = 0;
      this.fence = this.math = null;
      this.htmlBlockTag = null;
      this.htmlBlockDepth = 0;
      this.list = this.wholeDocument = false;
      this.comment = false;
    }
    this.source = content;
    let newline: number;
    while ((newline = content.indexOf("\n", this.cursor)) >= 0) {
      const lineStart = this.cursor;
      const line = content.slice(lineStart, newline).replace(/\r$/, "");
      this.cursor = newline + 1;
      this.scannedCharacters += this.cursor - lineStart;
      if (this.fence) {
        const close = /^ {0,3}(`+|~+)[\t ]*$/.exec(line);
        if (close && close[1][0] === this.fence.marker && close[1].length >= this.fence.length) {
          this.fence = null;
          if (!this.list) this.commit(this.cursor, true);
        }
        continue;
      }
      if (this.math) {
        if (line.includes(this.math)) this.math = null;
        continue;
      }
      if (this.comment) {
        if (line.includes("-->")) this.comment = false;
        continue;
      }
      if (line.includes("<!--") && !line.includes("-->")) { this.comment = true; continue; }
      if (this.htmlBlockTag) {
        this.htmlBlockDepth += htmlTagDepthDelta(line, this.htmlBlockTag);
        if (this.htmlBlockDepth <= 0) {
          this.htmlBlockTag = null;
          this.htmlBlockDepth = 0;
        }
        continue;
      }
      if (REFERENCE_DEF_LINE.test(line)) this.wholeDocument = true;
      const listLine = /^ {0,3}(?:[-+*]|\d+[.)])\s/.test(line) || /^ {0,3}>/.test(line);
      if (this.blankEnd && (!this.list || (!listLine && !/^\s+\S/.test(line))) && line.trim()) this.commit(this.blankEnd);
      if (listLine) this.list = true;
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opening) {
        if (!this.list && lineStart > this.start) this.commit(lineStart);
        this.fence = { marker: opening[1][0], length: opening[1].length, start: lineStart };
        continue;
      }
      if (!this.list) {
        const htmlMatch = OPENING_HTML_LINE.exec(line);
        if (htmlMatch) {
          const tag = htmlMatch[1].toLowerCase();
          if (!VOID_HTML_TAGS.has(tag)) {
            const delta = htmlTagDepthDelta(line, tag);
            if (delta > 0) {
              this.htmlBlockTag = tag;
              this.htmlBlockDepth = delta;
              continue;
            }
          }
        }
      }
      const dollars = line.match(/(?<!\\)\$\$/g)?.length ?? 0;
      if (dollars % 2) this.math = "$$";
      if (line.includes("\\[") && !line.includes("\\]")) this.math = "\\]";
      if (!line.trim()) {
        this.blankEnd = this.cursor;
        if (!this.list && !this.math && !this.htmlBlockTag) this.commit(this.cursor);
      }
    }
    const unfinished = content.slice(this.cursor);
    if (!this.fence && !this.comment && REFERENCE_DEF_LINE.test(unfinished)) this.wholeDocument = true;
    let openFence = this.fence?.start ?? -1;
    const close = /^ {0,3}(`+|~+)[\t ]*$/.exec(unfinished);
    if (this.fence && close && close[1][0] === this.fence.marker && close[1].length >= this.fence.length) openFence = -1;
    if (!this.fence && /^ {0,3}(`{3,}|~{3,})/.test(unfinished)) openFence = this.cursor;
    const start = this.wholeDocument ? 0 : this.start;
    const standaloneFence = !this.list && !this.wholeDocument && (this.fence?.start === start || openFence === start);
    return {
      parts: this.parts,
      tail: { start, content: content.slice(start), ...(standaloneFence ? { fence: true } : {}) },
      // A document-wide parse changes reference context, not the identity of
      // blocks that have already rendered under these source-start keys.
      partitionTail: { start: this.start, content: content.slice(this.start), ...(standaloneFence ? { fence: true } : {}) },
      openFence: this.list || this.wholeDocument ? -1 : openFence < 0 ? -1 : openFence - start,
      wholeDocument: this.wholeDocument,
    };
  }
}
