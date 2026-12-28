import { DOMParser as ProseMirrorDOMParser, DOMSerializer, Fragment, Slice, type Schema } from "prosemirror-model";
import { Plugin } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { nativePromptReferenceLink, nativeRichPromptLink, nativeRichPromptNode, normalizeNativePromptUrl } from "./visualization-prompt-references";
import { normalizeNativePromptHTML, readNativePromptHTML } from "./native/visualization-prompt-html";

const maximumPastedHTMLLength = 100_000;

/** MnjQ._g: pasted text stays literal and only its first paragraph inherits marks. */
export function literalVisualizationPromptSlice(text: string, view: EditorView): Slice {
  const { schema, selection, storedMarks } = view.state;
  const marks = storedMarks ?? (selection.empty ? selection.$from.marks() : selection.$from.marksAcross(selection.$to) ?? []);
  const paragraphs = text.replace(/\r\n?/g, "\n").split("\n").map((line, index) => schema.nodes.paragraph.create(null,
    line === "" ? null : schema.text(line, index === 0 ? marks : undefined)));
  return new Slice(Fragment.fromArray(paragraphs), 1, 1);
}

/** wON9's basic HTML branch retains list markers and the authored reference spans. */
export function transformVisualizationPromptHTML(html: string): string {
  if (html.length > maximumPastedHTMLLength) return " ";
  const document = readNativePromptHTML(html);
  for (const item of document.body.querySelectorAll("li")) {
    const list = item.parentElement;
    let depth = 0;
    for (let parent = list?.parentElement; parent; parent = parent.parentElement) if (parent.matches("ol, ul")) depth += 1;
    const rawStart = list?.getAttribute("start");
    const parsedStart = rawStart == null ? 1 : Number(rawStart);
    const startIndex = Number.isFinite(parsedStart) ? Math.trunc(parsedStart) : 1;
    const prefix = list?.tagName === "OL" ? `${startIndex + Array.from(list.children).indexOf(item)}. ` : "- ";
    (item.querySelector(":scope > p") ?? item).prepend(document.createTextNode(`${"  ".repeat(depth)}${prefix}`));
  }
  return normalizeNativePromptHTML(document.body.innerHTML) || " ";
}

/** C6Mb.a keeps authored whitespace while collapsing ordinary HTML source newlines. */
export function parseVisualizationPromptHTML(view: EditorView, html: string): Slice {
  const transformed = view.someProp("transformPastedHTML", transform => transform(html, view)) ?? html;
  const document = new DOMParser().parseFromString(transformed, "text/html");
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent;
    if (text === null || !/[\r\n]/.test(text)) continue;
    let preserved = false;
    for (let element = walker.currentNode.parentElement; element !== null; element = element.parentElement) {
      if (element.tagName === "PRE" || /^\d+ \d+(?: -\d+)? /.test(element.getAttribute("data-pm-slice") ?? "")
        || /^(pre|pre-wrap|pre-line|break-spaces)$/.test(element.style.whiteSpace)) { preserved = true; break; }
      if (/^(normal|nowrap)$/.test(element.style.whiteSpace)) break;
    }
    if (!preserved) walker.currentNode.textContent = text.replace(/\r\n?|\n/g, " ");
  }
  const schema = view.state.schema;
  const rules = ProseMirrorDOMParser.fromSchema(schema).rules.map(rule => "node" in rule && rule.node && schema.nodes[rule.node].isTextblock
    ? { ...rule, preserveWhitespace: "full" as const } : rule);
  const parsed = new ProseMirrorDOMParser(schema, rules).parse(document.body,
    { preserveWhitespace: true, context: view.state.selection.$from });
  return Slice.maxOpen(parsed.content);
}

function meaningfulBasicHTML(schema: Schema, html: string): boolean {
  const body = new DOMParser().parseFromString(normalizeNativePromptHTML(html), "text/html").body;
  if (/\bdocs-internal-guid/i.test(html) || body.querySelector(":is(p, ul, ol) + :is(p, ul, ol)") !== null) return true;
  let meaningful = false;
  ProseMirrorDOMParser.fromSchema(schema).parse(body).descendants(node => {
    meaningful ||= node.isBlock && node.type !== schema.nodes.paragraph
      || node.isInline && !node.isText && node.isAtom
      || node.isText && node.marks.some(mark => mark.type.name !== "link");
    return !meaningful;
  });
  return meaningful;
}

function formattedURLHTML(html: string): boolean {
  const body = readNativePromptHTML(html).body;
  // MnjQ.zk(includeLinks=false) includes formatting and structural blocks;
  // href alone does not prevent a standalone URL becoming a native text link.
  return body.querySelector("strong, b, em, i, s, strike, del, u, code, pre, blockquote, h1, h2, h3, h4, h5, h6, ul, ol, table, hr") !== null;
}

export function visualizationPromptClipboardPlugin(schema: Schema, serialize: (content: Fragment) => string): Plugin {
  let shift = false, pastedAsPlain = false;
  const key = (event: KeyboardEvent) => { shift = event.shiftKey && event.key !== "Insert"; return false; };
  const serializer = DOMSerializer.fromSchema(schema);
  return new Plugin({ props: {
    handleDOMEvents: { keydown: (_view, event) => key(event), keyup: (_view, event) => key(event),
      mousedown: (_view, event) => { shift = event.shiftKey; return false; } },
    transformPastedText(text, plain) { pastedAsPlain = plain; return text; },
    transformPastedHTML(html) { pastedAsPlain = false; return transformVisualizationPromptHTML(html); },
    clipboardTextParser: (text, _context, _plain, view) => literalVisualizationPromptSlice(text, view),
    clipboardSerializer: new DOMSerializer(serializer.nodes, { ...serializer.marks,
      link: (mark, inline) => mark.attrs.href === null || mark.attrs.isAutolink === true ? serializer.marks.link(mark, inline)
        : ["a", { href: mark.attrs.href, title: mark.attrs.title }, 0],
    }),
    clipboardTextSerializer(slice) {
      let content = slice.content;
      for (let level = 1; level < Math.min(slice.openStart, slice.openEnd); level++) {
        if (content.childCount !== 1 || content.firstChild === null) break;
        content = content.firstChild.content;
      }
      if (content.childCount !== 1 || !content.firstChild!.isTextblock) content = slice.content;
      return slice.openStart > 0 && content.childCount === 1 && content.firstChild!.type.name === "code_block"
        ? content.firstChild!.textContent : serialize(content);
    },
    handlePaste(view, event) {
      const inCode = view.state.selection.$from.parent.type.spec.code === true;
      const plain = shift || pastedAsPlain && !inCode;
      pastedAsPlain = false;
      if (event.defaultPrevented) return true;
      const data = event.clipboardData;
      if (data === null) return false;
      const text = data.getData("text/plain"), html = data.getData("text/html");
      if (plain && text.length === 0 || html.length > maximumPastedHTMLLength && text.length === 0) return true;
      if (inCode) {
        const { $from, $to } = view.state.selection;
        const content = text.replace(/\r\n?/g, "\n");
        view.dispatch(view.state.tr.insertText($from.sameParent($to) && $to.parentOffset < $to.parent.content.size
          ? content : content.replace(/\n+$/, "")).scrollIntoView());
        return true;
      }
      if (plain || html.length > maximumPastedHTMLLength) {
        view.dispatch(view.state.tr.replaceSelection(literalVisualizationPromptSlice(text, view)).scrollIntoView()); return true;
      }
      const parsed = html.length > 0 ? parseVisualizationPromptHTML(view, html) : null;
      const parsedText = parsed?.content.textBetween(0, parsed.content.size, "\n", node =>
        node.type.spec.leafText?.(node) ?? nativePromptReferenceLink(node)?.text ?? "");
      const htmlMatches = parsed !== null && (parsedText?.replace(/\s+/g, " ").trim() === text.replace(/\s+/g, " ").trim()
        || parsedText !== "" && meaningfulBasicHTML(schema, html));
      const formatted = normalizeNativePromptUrl(text) !== null && html.length > 0 && formattedURLHTML(html);
      const rich = formatted ? null : nativeRichPromptLink(text, text);
      if (rich !== null && (rich.sourceAppId !== "" || view.state.selection.empty)) {
        view.dispatch(view.state.tr.replaceSelectionWith(nativeRichPromptNode(schema, rich), false).setStoredMarks([]).scrollIntoView());
      } else {
        view.dispatch(view.state.tr.replaceSelection(htmlMatches ? parsed!
          : literalVisualizationPromptSlice(text, view)).scrollIntoView());
      }
      return true;
    },
  } });
}
