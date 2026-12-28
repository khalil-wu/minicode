import type { Node } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";

/** jxg1.Ci only treats six-digit colors outside issue/PR references as swatches. */
export function nativePromptHexColors(text: string, precedingText = ""): { content: string; index: number }[] | null {
  if (!text.includes("#")) return null;
  const colors: { content: string; index: number }[] = [];
  const hasPullRequests = /\bprs?\b/i.test(`${precedingText}${text}`);
  for (const match of text.matchAll(/(^|\s)(#[\da-fA-F]{6})(?!\w)/g)) {
    const index = match.index + match[1].length, content = match[2], before = `${precedingText}${text.slice(0, index)}`;
    if (before.length > 0 && !/\s$/.test(before) || /\b(?:issue|pr)\W*$/i.test(before)
      || hasPullRequests && /^#\d{6}$/.test(content)) continue;
    colors.push({ content, index });
  }
  return colors.length === 0 ? null : colors;
}

function decorations(document: Node, from = 0, to = document.content.size): Decoration[] {
  const result: Decoration[] = [];
  document.nodesBetween(from, to, (block, position) => {
    if (!block.isTextblock || block.type.spec.code === true) return;
    let precedingText = "";
    block.forEach((node, offset) => {
      if (!node.isText || node.marks.some(mark => mark.type.name === "link")) {
        precedingText += node.isText ? node.textContent : "\uFFFC"; return;
      }
      for (const match of nativePromptHexColors(node.textContent, precedingText) ?? []) {
        const start = position + 1 + offset + match.index, end = start + match.content.length;
        result.push(Decoration.inline(start, end, { class: "inline-markdown" }), Decoration.widget(end, view => {
          const swatch = view.dom.ownerDocument.createElement("span");
          swatch.ariaHidden = "true"; swatch.contentEditable = "false";
          swatch.className = "mc-visualization-prompt-hex-swatch";
          swatch.dataset.hexColorSwatch = match.content; swatch.style.backgroundColor = match.content;
          return swatch;
        }, { key: `${end}:${match.content}`, side: -1 }));
      }
      precedingText += node.textContent;
    });
    return false;
  });
  return result;
}

/** wON9's native changed-textblock mapping keeps actual widget positions. */
export function visualizationPromptHexColorPlugin(): Plugin {
  const key = new PluginKey<DecorationSet>("hexColorDecorationPlugin");
  return new Plugin({ key, state: {
    init: (_configuration, state) => DecorationSet.create(state.doc, decorations(state.doc)),
    apply(transaction, current) {
      if (!transaction.docChanged) return current;
      const { doc, mapping } = transaction, mapped = current.map(mapping, doc);
      let from = doc.content.size, to = 0;
      for (let index = 0; index < mapping.maps.length; index++) {
        let changed = false;
        mapping.maps[index].forEach((_oldFrom, _oldTo, newFrom, newTo) => {
          changed = true;
          const remaining = mapping.slice(index + 1);
          from = Math.min(from, remaining.map(newFrom, -1)); to = Math.max(to, remaining.map(newTo, 1));
        });
        if (!changed) return DecorationSet.create(doc, decorations(doc));
      }
      const start = doc.resolve(from), end = doc.resolve(Math.max(from, to));
      const rangeFrom = start.parent.isTextblock ? start.before() : from;
      const rangeTo = end.parent.isTextblock ? end.after() : Math.max(from, to);
      return mapped.remove(mapped.find(rangeFrom, rangeTo)).add(doc, decorations(doc, rangeFrom, rangeTo));
    },
  }, props: {
    decorations: state => key.getState(state),
    handleTextInput(view, from, to, text) {
      if (from !== to || !/^\w$/.test(text) || /^[\da-f]$/i.test(text)) return false;
      const position = view.state.doc.resolve(from);
      if (position.parentOffset !== position.parent.content.size || position.parent.type.spec.code === true
        || position.marks().some(mark => mark.type.name === "link")) return false;
      const last = position.parent.lastChild?.text;
      if (last !== undefined && last.length >= 7 && last.at(-7) !== "#") return false;
      const before = position.parent.textBetween(0, position.parentOffset, "", "\uFFFC");
      if (!nativePromptHexColors(before)?.some(match => match.index + match.content.length === before.length)) return false;
      view.dispatch(view.state.tr.insertText(` ${text}`, from, to));
      return true;
    },
  } });
}
