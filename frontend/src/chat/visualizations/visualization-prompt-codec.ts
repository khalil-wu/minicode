import { fromMarkdown } from "mdast-util-from-markdown";
import type { Fragment, Mark, Node, Schema } from "prosemirror-model";
import { Plugin, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { baseKeymap, chainCommands, createParagraphNear, liftEmptyBlock, newlineInCode, selectAll, splitBlock } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { VisualizationPromptCodec } from "./VisualizationPromptEditor";
import { createVisualizationPromptSchema } from "./visualization-prompt-schema";
import { attachVisualizationPromptLinkActions } from "./visualization-prompt-link-actions";
import { visualizationGapCursor } from "./native/visualization-gapcursor";
import { visualizationPromptHexColorPlugin } from "./visualization-prompt-hex-colors";
import { visualizationPromptClipboardPlugin } from "./visualization-prompt-clipboard";
import { nativePromptReferenceLink, nativeRichPromptLink, nativeRichPromptNode, nativeTextLinkPrefix,
  normalizeNativePromptUrl, scanNativePromptLink, serializeNativePromptLink, restoreNativePromptReference } from "./visualization-prompt-references";

function restorePrompt(schema: Schema, text: string): Node {
  const literalHintRanges: { from: number; to: number }[] = [];
  if (text.includes("chatgpt-system-hint://")) {
    type MarkdownHintNode = { type: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: MarkdownHintNode[] };
    const pending: MarkdownHintNode[] = [...fromMarkdown(text).children];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (node.type === "code" || node.type === "inlineCode") {
        const from = node.position?.start.offset, to = node.position?.end.offset;
        if (from !== undefined && to !== undefined) literalHintRanges.push({ from, to });
      } else if (node.children) pending.push(...node.children);
    }
  }
  let offset = 0;
  const paragraphs = text.split("\n").map(line => {
    const content: Node[] = []; let consumed = 0;
    for (let link = scanNativePromptLink(line, 0); link !== null; link = scanNativePromptLink(line, link.end)) {
      if (link.start > consumed) content.push(schema.text(line.slice(consumed, link.start)));
      const restored = restoreNativePromptReference(schema, link,
        literalHintRanges.some(range => offset + link.start >= range.from && offset + link.start < range.to));
      content.push(restored ?? schema.text(line.slice(link.start, link.end))); consumed = link.end;
    }
    if (consumed < line.length) content.push(schema.text(line.slice(consumed)));
    // eFVb → wON9 default suggestionOptions disables inline system hints.
    const final = content.map((node, index) => {
      if (node.type.name !== "chatGptSystemHint") return node;
      const next = content[index + 1];
      const separator = next && (!next.isText || !/^\s/.test(next.text ?? "")) ? " " : "";
      return schema.text(`${node.attrs.label}${separator}`);
    });
    offset += line.length + 1;
    return schema.nodes.paragraph.create(null, final);
  });
  return schema.nodes.doc.create(null, paragraphs);
}

/** MnjQ.jw with preserveTextLinkMarks=true, the ordinary editor's persisted format. */
export function serializeVisualizationPrompt(document: Node | Fragment, forClipboard = false): string {
  function inline(node: Node): string {
    if (node.isText) return node.text ?? "";
    if (node.type.name === "richLink" && node.attrs.serializeAsUrl === true
      && normalizeNativePromptUrl(node.attrs.href) === node.attrs.href) return node.attrs.href;
    if (forClipboard) {
      const label = node.type.spec.leafText?.(node) ?? nativePromptReferenceLink(node)?.text;
      if (label !== null && label !== undefined) return label;
    }
    if (node.type.name === "skillMention" && node.attrs.path === "") return "";
    const reference = nativePromptReferenceLink(node);
    if (reference) return serializeNativePromptLink(reference.text, reference.href, null, node.type.spec.toPromptLink !== undefined);
    let result = "", text = "", link: Mark | null = null;
    function flush() {
      if (text.length === 0) return;
      if (link === null || forClipboard && link.attrs.href === null || text === link.attrs.href && link.attrs.title == null) result += text;
      else if (link.attrs.href === null) {
        const href = normalizeNativePromptUrl(text);
        result += href === null ? text : serializeNativePromptLink(text, href);
      } else result += serializeNativePromptLink(text, `${forClipboard ? "" : nativeTextLinkPrefix}${link.attrs.href}`, link.attrs.title ?? null);
      text = ""; link = null;
    }
    node.forEach(child => {
      if (!child.isText) { flush(); result += inline(child); return; }
      const next = child.marks.find(mark => mark.type.name === "link") ?? null;
      if (text.length > 0 && !(next === null ? link === null : link !== null && next.eq(link))) flush();
      text += child.text ?? ""; link = next;
    });
    flush(); return result;
  }
  let result = "";
  document.forEach(node => {
    if (node.type.name === "code_block") {
      const longest = Math.max(0, ...[...node.textContent.matchAll(/`+/g)].map(match => match[0].length));
      const fence = "`".repeat(Math.max(3, longest + 1));
      result += `${fence}${node.attrs.language ?? ""}\n${node.textContent}\n${fence}\n`;
    } else result += `${inline(node)}\n`;
  });
  return result.endsWith("\n") ? result.slice(0, -1) : result;
}

function nativeUrlInputPlugin(): Plugin {
  return new Plugin({ props: { handleTextInput(view, from, to, text) {
    if (from !== to) return false;
    const position = view.state.doc.resolve(from);
    if (position.parent.type.spec.code === true) return false;
    const after = position.nodeAfter;
    if (position.textOffset === 0 && after?.marks.some(mark => mark.type.name === "link") && view.state.storedMarks === null
      && view.dom.ownerDocument.getSelection()?.anchorNode === view.nodeDOM(from)) {
      view.dispatch(view.state.tr.replaceWith(from, to, view.state.schema.text(text, after.marks))); return true;
    }
    const before = position.nodeBefore, link = before?.marks.find(mark => mark.type.name === "link" && mark.attrs.href === null);
    if (text !== " ") {
      if (link && position.textOffset === 0 && view.state.storedMarks === null) {
        view.dispatch(view.state.tr.replaceWith(from, to, view.state.schema.text(text, before!.marks))); return true;
      }
      return false;
    }
    if (link || before?.marks.some(mark => mark.type.name === "link" && mark.attrs.isGeneratedAutolink === true)) return false;
    const word = before?.text?.slice((before.text?.lastIndexOf(" ") ?? -1) + 1);
    const rich = word === undefined ? null : nativeRichPromptLink(word, word);
    if (rich === null) return false;
    view.dispatch(view.state.tr.replaceWith(from - rich.href.length, to, nativeRichPromptNode(view.state.schema, rich)).insertText(text));
    return true;
  } } });
}

export function createVisualizationPromptCodec(options: {
  locale: string; openExternal: (href: string) => Promise<boolean>;
}): VisualizationPromptCodec {
  const schema = createVisualizationPromptSchema();
  return { schema, restorePrompt: prompt => restorePrompt(schema, prompt), serializeDocument: serializeVisualizationPrompt,
    createBasicPlugins({ onSubmit }) {
      const newline = chainCommands(createParagraphNear, liftEmptyBlock, splitBlock);
      const platformMac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
      const boundary = (end: boolean) => (state: Parameters<typeof selectAll>[0], dispatch: Parameters<typeof selectAll>[1]) => {
        const position = end ? state.selection.$to : state.selection.$from;
        if (!position.parent.isTextblock) return false;
        dispatch?.(state.tr.setSelection(TextSelection.create(state.doc, end ? position.end() : position.start()))); return true;
      };
      const nativeKeys = keymap({ ...baseKeymap, Enter: chainCommands(newlineInCode, newline),
        "Shift-Enter": chainCommands(newlineInCode, newline), "Alt-Enter": chainCommands(newlineInCode, newline),
        "Mod-Enter": () => { onSubmit(); return true; }, "Mod-a": selectAll,
        "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo,
        ...(platformMac ? { "Ctrl-a": boundary(false), "Ctrl-e": boundary(true) } : {}),
      });
      const keyboard = new Plugin({ props: { handleKeyDown(view, event) {
        if (event.isComposing || view.composing || event.keyCode === 229) return false;
        return nativeKeys.props.handleKeyDown?.call(nativeKeys, view, event) ?? false;
      } } });
      const emptyParagraphs = new Plugin({ props: { decorations(state) {
        const decorations: Decoration[] = [];
        state.doc.forEach((node, position) => { if (node.type === schema.nodes.paragraph && node.content.size === 0)
          decorations.push(Decoration.node(position, position + node.nodeSize, { "data-empty-paragraph": "true" })); });
        return DecorationSet.create(state.doc, decorations);
      } } });
      return [history(), keyboard, nativeUrlInputPlugin(), visualizationPromptHexColorPlugin(), emptyParagraphs,
        visualizationGapCursor(), visualizationPromptClipboardPlugin(schema,
          content => serializeVisualizationPrompt(content, true))];
    },
    attachLinkInteractions: view => attachVisualizationPromptLinkActions(view, options),
  };
}
