/** Copy the semantic Markdown DOM, excluding presentation controls. */
export type MarkdownClipboard = { "text/plain": string; "text/html": string };

const mathSource = "data-math-source";
const mathDisplay = "data-math-display";
const promptLabel = "data-prompt-link-label";
const promptHref = "data-prompt-link-href";
const promptSelector = `[${promptLabel}][${promptHref}]`;
const inlineAncestors = 'a[href], b, code, del, em, i, kbd, s, strong, sub, sup, u, [data-markdown-copy="inline-code"]';
const blockTags = new Set(["BLOCKQUOTE", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "P", "PRE"]);
const copyAttributes: Record<string, string[]> = {
  A: ["href", "title"], BLOCKQUOTE: ["cite"],
  CODE: ["data-language", "data-markdown-copy-text"],
  IMG: ["src", "srcset", "sizes", "alt", "title", "width", "height"],
  LI: ["value"], OL: ["start", "reversed"], Q: ["cite"],
  TD: ["align", "colspan", "rowspan"], TH: ["align", "colspan", "rowspan"], TIME: ["datetime"],
};

// vpGo.c → Z8fU.l → ZIaK.cx: citations copy as actual path/line text.
export function normalizePromptClipboardText(prompt: string): string {
  return prompt.replace(/【([^†】\n]+)†L(\d+)(?:-L(\d+))?】/g, (citation, encoded: string, start: string, end?: string) => {
    const value = encoded.trim();
    const explicit = value.startsWith("F:");
    const raw = explicit ? value.slice(2).trim() : value;
    let path: string;
    try { path = decodeURI(raw); } catch { path = raw; }
    const absolute = path.startsWith("/") && !path.startsWith("//") || /^[A-Za-z]:[\\/]/.test(path)
      || /^\\\\[^\\]+\\[^\\]+/.test(path) || /^\/\/[^/]+\/[^/]+/.test(path);
    if (explicit ? !path.length : !absolute) return citation;
    const first = Number.parseInt(start, 10), last = end === undefined ? undefined : Number.parseInt(end, 10);
    return last !== undefined && last !== first ? `${path}:${first}-${last}` : first === 1 ? path : `${path}:${first}`;
  });
}

export function readMarkdownClipboard(root: HTMLElement): MarkdownClipboard | null {
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  return copyRange(range, root, true);
}

export function writeMarkdownSelection(root: HTMLElement, data: DataTransfer | null): boolean {
  const selection = root.ownerDocument.getSelection();
  if (!data || !selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer)) return false;
  const editable = closest(range.startContainer, '[contenteditable="true"], [contenteditable="plaintext-only"]');
  if (editable && editable === closest(range.endContainer, '[contenteditable="true"], [contenteditable="plaintext-only"]')) return false;
  const content = copyRange(range, root.contains(range.endContainer) ? root : null);
  if (!content) return false;
  data.setData("text/plain", content["text/plain"]);
  data.setData("text/html", content["text/html"]);
  return true;
}

function copyRange(original: Range, root: HTMLElement | null, wholeMessage = false): MarkdownClipboard | null {
  const range = original.cloneRange();
  if (root && !root.contains(range.commonAncestorContainer)) return null;
  for (const selector of [`[${mathSource}]`, ".katex-display", ".katex", promptSelector]) expandBoundary(range, selector);
  const start = closest(range.startContainer, "[data-markdown-copy]");
  const end = closest(range.endContainer, "[data-markdown-copy]");
  const common = start && start === end ? start : null;
  const kind = common?.getAttribute("data-markdown-copy");
  if (kind === "exclude") return null;
  if (kind === "code-block") {
    const text = selectedCodeText(range, common!);
    const full = range.startContainer === range.endContainer && range.startOffset === 0
      && range.endOffset === range.startContainer.childNodes.length
      && (range.startContainer === common || closest(range.startContainer, "svg") === range.startContainer);
    const value = (full || text.length === 0 ? common?.getAttribute("data-markdown-copy-text") : null) ?? text;
    const language = codeLanguage(common!);
    return { "text/plain": value, "text/html": codeBlock(original.startContainer.ownerDocument!, value, language).outerHTML };
  }
  if (kind === "blank-lines") {
    const value = range.toString();
    return { "text/plain": value, "text/html": "<p></p>".repeat(value.length) };
  }
  const clone = range.cloneContents();
  preserveRenderedLineBreaks(range, clone);
  // xprp.A restores only the safe inline ancestors omitted by cloneContents.
  // Clone the wrappers without bringing any unselected siblings along.
  for (let ancestor = closest(range.commonAncestorContainer, inlineAncestors); ancestor && root?.contains(ancestor);
    ancestor = ancestor.parentElement?.closest(inlineAncestors) ?? null) {
    const wrapper = ancestor.cloneNode(false);
    wrapper.appendChild(clone);
    clone.appendChild(wrapper);
  }
  for (const math of clone.querySelectorAll(".katex")) {
    const annotation = math.querySelector('annotation[encoding="application/x-tex"]');
    if (!annotation) continue;
    const display = math.closest(".katex-display");
    (display ?? math).replaceWith(mathNode(clone.ownerDocument, annotation.textContent ?? "", Boolean(display)));
  }
  const semantic = clone.ownerDocument.createDocumentFragment();
  for (const node of Array.from(clone.childNodes)) appendSemantic(semantic, node, clone.ownerDocument);
  let plain = serializePlain(semantic, wholeMessage);
  const firstBlank = closest(range.startContainer, '[data-markdown-copy="blank-lines"]');
  if (firstBlank) {
    const prefix = range.cloneRange(); prefix.setEndAfter(firstBlank);
    plain = prefix.toString() + plain;
  }
  const lastBlank = closest(range.endContainer, '[data-markdown-copy="blank-lines"]');
  if (lastBlank) {
    const suffix = range.cloneRange(); suffix.setStartBefore(lastBlank);
    plain += "\n" + suffix.toString();
  }
  if (!plain.length) return null;
  const html = selectionHtml(semantic, range, root);
  for (const code of html.querySelectorAll("code[data-markdown-copy-text]")) {
    code.removeAttribute("data-markdown-copy-text");
  }
  for (const math of html.querySelectorAll(`[${mathSource}]`)) {
    math.textContent = latexText(math.getAttribute(mathSource) ?? "", math.getAttribute(mathDisplay) === "true");
  }
  return { "text/plain": plain, "text/html": html.innerHTML };
}

function selectedCodeText(range: Range, common: Element): string {
  // Old highlighted/offscreen groups used block spans instead of source
  // newline nodes. Keep that structure copyable while ordinary code now
  // exposes literal source text, including newlines between measured groups.
  const legacyLines = Array.from(common.querySelectorAll(".code-line-group > .block:not(.code-line)"));
  if (legacyLines.length) return legacyLines.filter(line => range.intersectsNode(line))
    .map(line => selectedText(range, line)).join("\n");
  return selectedText(range, common);
}

function selectedText(range: Range, root: Element): string {
  const nodes = root.ownerDocument.createNodeIterator(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let text = "";
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    if (!range.intersectsNode(node) || closest(node, '.sr-only, [aria-hidden="true"], [data-markdown-copy="exclude"]')) continue;
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      text += value.slice(node === range.startContainer ? range.startOffset : 0, node === range.endContainer ? range.endOffset : value.length);
    } else if (node instanceof Element && node.tagName === "BR") text += "\n";
  }
  return text;
}

function selectionHtml(semantic: DocumentFragment, range: Range, root: HTMLElement | null): HTMLDivElement {
  const doc = semantic.ownerDocument;
  const common = range.commonAncestorContainer;
  const item = closest(common, "ul > li, ol > li");
  const list = item?.parentElement;
  const wrapItem = Boolean(item && list && (!root || root.contains(list))
    && (item === common && semantic.querySelector("ul, ol") || containsListItemContent(range, item)));
  const context = wrapItem ? list! : common;
  const isList = context instanceof Element && context.matches("ul, ol");
  const container = doc.createElement("div");
  const content = isList ? doc.createElement(context.localName) : container;
  if (context instanceof HTMLOListElement) {
    const items = Array.from(context.children).filter((child): child is HTMLLIElement => child instanceof HTMLLIElement);
    let index = context.reversed && !context.hasAttribute("start") ? items.length : context.start;
    for (const child of items) {
      if (child.hasAttribute("value")) index = child.value;
      if (range.intersectsNode(child)) {
        if (index !== 1 || context.reversed) content.setAttribute("start", String(index));
        break;
      }
      index += context.reversed ? -1 : 1;
    }
    content.toggleAttribute("reversed", context.reversed);
  }
  const destination = wrapItem && isList ? content.appendChild(doc.createElement("li")) : content;
  destination.append(semantic);
  if (isList) container.append(content);
  return container;
}

function containsListItemContent(range: Range, item: Element): boolean {
  let first: Node | undefined, last: Node | undefined;
  for (const child of Array.from(item.childNodes)) {
    if (child instanceof Element && child.matches("ul, ol")) break;
    if (child.nodeType !== Node.TEXT_NODE || child.textContent?.trim()) {
      first ??= child;
      last = child;
    }
  }
  if (!first || !last) return false;
  while (first.firstChild) first = first.firstChild;
  while (last.lastChild) last = last.lastChild;
  const start = first.nodeValue ?? "";
  return range.isPointInRange(first, start.length - start.trimStart().length)
    && range.isPointInRange(last, last.nodeValue?.trimEnd().length ?? 0);
}

function preserveRenderedLineBreaks(range: Range, clone: DocumentFragment): void {
  const doc = clone.ownerDocument;
  const originals = doc.createNodeIterator(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  const copies = doc.createNodeIterator(clone, NodeFilter.SHOW_TEXT);
  const originalNodes: Array<{ node: Node; slice: string }> = [];
  for (let original = originals.nextNode(); original; original = originals.nextNode()) {
    if (!range.intersectsNode(original)) continue;
    const value = original.nodeValue ?? "";
    const start = original === range.startContainer ? range.startOffset : 0;
    const end = original === range.endContainer ? range.endOffset : value.length;
    originalNodes.push({ node: original, slice: value.slice(start, end) });
  }
  let originalIndex = 0;
  const lineBreaks = new Map<Node, string[]>();
  for (let copied = copies.nextNode(); copied; copied = copies.nextNode()) {
    const text = copied.nodeValue ?? "";
    let matchIndex = -1;
    for (let i = originalIndex; i < originalNodes.length; i++) {
      if (originalNodes[i].slice === text) {
        matchIndex = i;
        break;
      }
    }
    if (matchIndex === -1) continue;
    const original = originalNodes[matchIndex].node;
    originalIndex = matchIndex + 1;
    const parent = original.parentElement;
    if (parent && text.includes("\n")
      && !parent.closest(`pre, [${mathSource}], [data-markdown-copy="code-block"], [data-markdown-copy="inline-code"], [data-markdown-copy="blank-lines"]`)
      && ["pre", "pre-wrap", "pre-line", "break-spaces"].includes(doc.defaultView!.getComputedStyle(parent).whiteSpace)) {
      lineBreaks.set(copied, text.split("\n"));
    }
  }
  for (const [node, lines] of lineBreaks) {
    const fragment = doc.createDocumentFragment();
    lines.forEach((line, index) => {
      if (index > 0) fragment.append(doc.createElement("br"));
      fragment.append(line);
    });
    node.parentNode!.replaceChild(fragment, node);
  }
}

function appendSemantic(parent: Node, node: Node, doc: Document): void {
  if (node.nodeType === Node.TEXT_NODE) { parent.appendChild(doc.createTextNode(node.textContent ?? "")); return; }
  if (!(node instanceof Element) || node.classList.contains("sr-only") || node.getAttribute("aria-hidden") === "true"
    || (node.tagName === "IMG" && node.getAttribute("alt") === "" && !node.hasAttribute("data-markdown-copy-content"))) return;
  const kind = node.getAttribute("data-markdown-copy");
  if (kind === "exclude") return;
  if (kind === "contents") {
    for (const child of Array.from(node.childNodes)) appendSemantic(parent, child, doc);
    return;
  }
  if (kind === "blank-lines") {
    for (let i = 0; i < (node.textContent?.length ?? 0); i++) parent.appendChild(doc.createElement("p"));
    return;
  }
  const href = node.getAttribute(promptHref), label = node.getAttribute(promptLabel);
  if (href && label !== null) {
    const link = doc.createElement("span");
    link.textContent = `[${label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("](", "]\\(").replaceAll("]", "\\]")}](${href.replaceAll("\\", "\\\\").replaceAll(")", "\\)")})`;
    link.setAttribute(promptLabel, label); link.setAttribute(promptHref, href);
    parent.appendChild(link); return;
  }
  if (node.matches('input[type="checkbox"], [role="checkbox"]')) {
    const input = doc.createElement("input"); input.type = "checkbox"; input.disabled = true;
    const isChecked = node.matches(':checked, [aria-checked="true"]')
      || (node instanceof HTMLInputElement && node.checked)
      || node.hasAttribute("checked");
    if (isChecked) input.setAttribute("checked", "");
    parent.appendChild(input); return;
  }
  if (node.matches("button, [data-file-reference]")) {
    if (!node.querySelector(promptSelector)) {
      parent.appendChild(doc.createTextNode(node.getAttribute("data-markdown-copy-text") ?? node.textContent ?? ""));
    } else for (const child of Array.from(node.childNodes)) appendSemantic(parent, child, doc);
    return;
  }
  if (kind === "code-block") {
    // 49173 oSqm.J prefers the clipped source child over the full-source attribute
    // retained by cloneContents when a selection crosses into another block.
    const source = node.querySelector("code[data-markdown-copy-content], :scope[data-source-visible] [data-code-block-source]:not([hidden]) code");
    if (source) {
      const pre = doc.createElement("pre"); pre.dir = "ltr";
      appendSemantic(pre, source, doc); parent.appendChild(pre);
    } else parent.appendChild(codeBlock(doc, codeText(node), codeLanguage(node)));
    return;
  }
  if (kind === "rich-block") {
    const content = node.querySelector("[data-markdown-copy-content]");
    if (content) appendSemantic(parent, content, doc);
    return;
  }
  if (kind === "inline-code") {
    const code = doc.createElement("code"); code.dir = "ltr";
    for (const child of Array.from(node.childNodes)) appendSemantic(code, child, doc);
    parent.appendChild(code); return;
  }
  const source = node.getAttribute(mathSource);
  if (source !== null) {
    parent.appendChild(mathNode(doc, source, node.getAttribute(mathDisplay) === "true", node.textContent ?? "")); return;
  }
  if (node.namespaceURI !== "http://www.w3.org/1999/xhtml") {
    if (node.textContent) parent.appendChild(doc.createTextNode(node.textContent));
    return;
  }
  const element = doc.createElement(node.localName);
  for (const attr of copyAttributes[node.tagName] ?? []) {
    const value = node.getAttribute(attr); if (value !== null) element.setAttribute(attr, value);
  }
  for (const child of Array.from(node.childNodes)) appendSemantic(element, child, doc);
  parent.appendChild(element);
}

function codeText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element)) return "";
  return node.getAttribute("data-markdown-copy-text")
    ?? (node.getAttribute("data-markdown-copy") === "exclude" ? "" : Array.from(node.childNodes).map(codeText).join(""));
}
function codeLanguage(node: Element) {
  return node.getAttribute("data-language") ?? node.querySelector("code[data-language]")?.getAttribute("data-language");
}
function codeBlock(doc: Document, text: string, language?: string | null): HTMLPreElement {
  const pre = doc.createElement("pre"), code = doc.createElement("code"); pre.dir = "ltr";
  if (language != null) code.setAttribute("data-language", language);
  code.textContent = text; pre.append(code); return pre;
}
function latexText(source: string, display: boolean): string { return display ? `\\[\n${source}\n\\]` : `\\(${source}\\)`; }
function mathNode(doc: Document, source: string, display: boolean, text = latexText(source, display)): HTMLSpanElement {
  const span = doc.createElement("span"); span.setAttribute(mathSource, source); span.setAttribute(mathDisplay, String(display)); span.textContent = text; return span;
}
function closest(node: Node, selector: string): Element | null { return (node instanceof Element ? node : node.parentElement)?.closest(selector) ?? null; }
function expandBoundary(range: Range, selector: string): void {
  const start = closest(range.startContainer, selector), end = closest(range.endContainer, selector);
  if (start) range.setStartBefore(start); if (end) range.setEndAfter(end);
}
type TablePlainSpan = { start: number | null; end: number; nextRowOffset: number | null };
function markTableSpan(text: string, span: TablePlainSpan | null, offset: number): string {
  if (span && text.length > 0) {
    span.start = span.start ?? offset;
    span.end = offset + text.length;
  }
  return text;
}
function serializePlain(semantic: DocumentFragment, wholeMessage: boolean): string {
  const span: TablePlainSpan = { start: null, end: 0, nextRowOffset: null };
  const raw = serializeNodes(semantic.childNodes, span, 0, wholeMessage);
  if (span.start === null) return raw.trim();
  return raw.slice(0, span.start).trimStart() + raw.slice(span.start, span.end) + raw.slice(span.end).trimEnd();
}
function serializeNodes(nodes: Iterable<Node>, span: TablePlainSpan | null, offset: number, wholeMessage: boolean): string {
  let out = "";
  for (const node of nodes) out += plainNode(node, span, offset + out.length, wholeMessage);
  return out;
}
function childText(node: Node, span: TablePlainSpan | null = null, offset = 0, wholeMessage = false): string {
  return serializeNodes(node.childNodes, span, offset, wholeMessage);
}
function rowText(row: Element, wholeMessage = false): string {
  return Array.from(row.children)
    .filter(cell => cell.tagName === "TH" || cell.tagName === "TD")
    .map(cell => childText(cell, null, 0, wholeMessage).trim())
    .join("\t");
}
function plainNode(node: Node, span: TablePlainSpan | null = null, offset = 0, wholeMessage = false): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element)) return "";
  switch (node.tagName) {
    case "INPUT": return node.getAttribute("type") === "checkbox" ? `[${node.hasAttribute("checked") ? "x" : " "}] ` : "";
    case "CODE": {
      if (wholeMessage && node.hasAttribute("data-markdown-copy-text")) {
        return node.getAttribute("data-markdown-copy-text") ?? "";
      }
      return childText(node, span, offset, wholeMessage);
    }
    case "TABLE": return markTableSpan(Array.from(node.querySelectorAll("tr")).map(row => rowText(row, wholeMessage)).join("\n"), span, offset);
    case "TR": {
      const text = rowText(node, wholeMessage);
      if (span) {
        if (span.nextRowOffset === offset) markTableSpan("\n", span, offset - 1);
        span.nextRowOffset = offset + text.length + 1;
      }
      return `${markTableSpan(text, span, offset)}\n`;
    }
    case "TD": case "TH": {
      const text = childText(node, null, 0, wholeMessage).trim();
      if (node.nextElementSibling?.matches("td, th")) markTableSpan("\t", span, offset + text.length);
      return `${text}\t`;
    }
    case "THEAD": case "TBODY": case "TFOOT": return serializeNodes(node.children, span, offset, wholeMessage);
    case "BR": return "\n";
    case "P": {
      const prev = node.previousElementSibling;
      const sep = prev?.tagName === "P" && prev.textContent?.trim() && node.textContent?.trim() && node.parentElement?.tagName !== "LI" ? "\n" : "";
      const body = childText(node, span, offset + sep.length, wholeMessage);
      return `${sep}${body}\n`;
    }
    case "OL": case "UL": return listText(node, "", wholeMessage);
    default: return childText(node, span, offset, wholeMessage) + (blockTags.has(node.tagName) || node.getAttribute(mathDisplay) === "true" ? "\n" : "");
  }
}
function listText(list: Element, indent: string, wholeMessage = false): string {
  const ordered = list.tagName === "OL";
  let index = list instanceof HTMLOListElement ? list.start : 1;
  return Array.from(list.children).filter(child => child.tagName === "LI").map(item => {
    if (ordered && item instanceof HTMLLIElement && item.hasAttribute("value")) index = item.value;
    return listItemText(item, indent, ordered ? `${index++}. ` : "- ", wholeMessage);
  }).join("");
}
function listItemText(item: Element, indent: string, marker: string, wholeMessage = false): string {
  const nestedIndent = indent + " ".repeat(marker.length);
  let wrote = false, pending = "", output = "";
  const flush = () => {
    const lines = pending.trim().split("\n"); pending = "";
    if (lines.length === 1 && lines[0] === "") return;
    for (const line of lines) { output += `${wrote ? nestedIndent : indent + marker}${line}\n`; wrote = true; }
  };
  for (const child of Array.from(item.childNodes)) {
    if (child instanceof Element && (child.tagName === "OL" || child.tagName === "UL")) {
      flush(); if (!wrote) { output += indent + marker.trimEnd() + "\n"; wrote = true; }
      output += listText(child, nestedIndent, wholeMessage);
    } else pending += plainNode(child, null, 0, wholeMessage);
  }
  flush(); return wrote ? output : indent + marker.trimEnd() + "\n";
}
