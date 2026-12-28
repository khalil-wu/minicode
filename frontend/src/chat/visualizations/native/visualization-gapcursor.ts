import { Fragment, Slice, type Node, type NodeType, type ResolvedPos } from "prosemirror-model";
import { NodeSelection, Plugin, Selection, TextSelection, type Command, type SelectionBookmark } from "prosemirror-state";
import { keydownHandler } from "prosemirror-keymap";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";

type Mappable = Parameters<Selection["map"]>[1];

/**
 * wON9 → hgm5.z, desktop async/579325.5f24c505fd.js.
 * Native ProseMirror gapcursor implementation, adapted to the existing PM imports.
 * The upstream prosemirror-gapcursor implementation is MIT, Marijn Haverbeke.
 */
export class VisualizationGapCursor extends Selection {
  constructor(position: ResolvedPos) { super(position, position); }
  map(document: Node, mapping: Mappable): Selection {
    const position = document.resolve(mapping.map(this.head));
    return VisualizationGapCursor.valid(position) ? new VisualizationGapCursor(position) : Selection.near(position);
  }
  content() { return Slice.empty; }
  eq(selection: Selection) { return selection instanceof VisualizationGapCursor && selection.head === this.head; }
  toJSON() { return { type: "gapcursor", pos: this.head }; }
  static fromJSON(document: Node, json: { pos: unknown }) {
    if (typeof json.pos !== "number") throw RangeError("Invalid input for GapCursor.fromJSON");
    return new VisualizationGapCursor(document.resolve(json.pos));
  }
  getBookmark(): SelectionBookmark { return new GapBookmark(this.anchor); }
  static valid(position: ResolvedPos): boolean {
    const parent = position.parent;
    if (parent.inlineContent || !closedBefore(position) || !closedAfter(position)) return false;
    const allowed = parent.type.spec.allowGapCursor;
    if (allowed !== undefined && allowed !== null) return allowed;
    const next = parent.contentMatchAt(position.index()).defaultType;
    return next !== null && next.isTextblock;
  }
  static findGapCursorFrom(position: ResolvedPos, direction: number, mustMove = false): ResolvedPos | null {
    search: for (;;) {
      if (!mustMove && VisualizationGapCursor.valid(position)) return position;
      let offset = position.pos;
      let next: Node;
      for (let depth = position.depth;; depth--) {
        const parent = position.node(depth);
        if (direction > 0 ? position.indexAfter(depth) < parent.childCount : position.index(depth) > 0) {
          next = parent.child(direction > 0 ? position.indexAfter(depth) : position.index(depth) - 1);
          break;
        }
        if (depth === 0) return null;
        offset += direction;
        const found = position.doc.resolve(offset);
        if (VisualizationGapCursor.valid(found)) return found;
      }
      for (;;) {
        const inside = direction > 0 ? next.firstChild : next.lastChild;
        if (inside === null) {
          if (next.isAtom && !next.isText && !NodeSelection.isSelectable(next)) {
            position = position.doc.resolve(offset + next.nodeSize * direction);
            mustMove = false;
            continue search;
          }
          break;
        }
        next = inside;
        offset += direction;
        const found = position.doc.resolve(offset);
        if (VisualizationGapCursor.valid(found)) return found;
      }
      return null;
    }
  }
}
VisualizationGapCursor.prototype.visible = false;
Selection.jsonID("gapcursor", VisualizationGapCursor);

class GapBookmark implements SelectionBookmark {
  constructor(readonly pos: number) {}
  map(mapping: Mappable) { return new GapBookmark(mapping.map(this.pos)); }
  resolve(document: Node) {
    const position = document.resolve(this.pos);
    return VisualizationGapCursor.valid(position) ? new VisualizationGapCursor(position) : Selection.near(position);
  }
}

function createsGap(type: NodeType) { return type.isAtom || type.spec.isolating || type.spec.createGapCursor; }
function closedBefore(position: ResolvedPos): boolean {
  for (let depth = position.depth; depth >= 0; depth--) {
    const index = position.index(depth), parent = position.node(depth);
    if (index === 0) { if (parent.type.spec.isolating) return true; continue; }
    for (let node = parent.child(index - 1);; node = node.lastChild!) {
      if (node.childCount === 0 && !node.inlineContent || createsGap(node.type)) return true;
      if (node.inlineContent) return false;
    }
  }
  return true;
}
function closedAfter(position: ResolvedPos): boolean {
  for (let depth = position.depth; depth >= 0; depth--) {
    const index = position.indexAfter(depth), parent = position.node(depth);
    if (index === parent.childCount) { if (parent.type.spec.isolating) return true; continue; }
    for (let node = parent.child(index);; node = node.firstChild!) {
      if (node.childCount === 0 && !node.inlineContent || createsGap(node.type)) return true;
      if (node.inlineContent) return false;
    }
  }
  return true;
}
function arrow(axis: "horiz" | "vert", direction: number): Command {
  const boundary = axis === "vert" ? direction > 0 ? "down" : "up" : direction > 0 ? "right" : "left";
  return (state, dispatch, view) => {
    const selection = state.selection;
    let position = direction > 0 ? selection.$to : selection.$from, mustMove = selection.empty;
    if (selection instanceof TextSelection) {
      if (!view!.endOfTextblock(boundary) || position.depth === 0) return false;
      mustMove = false;
      position = state.doc.resolve(direction > 0 ? position.after() : position.before());
    }
    const found = VisualizationGapCursor.findGapCursorFrom(position, direction, mustMove);
    if (found === null) return false;
    dispatch?.(state.tr.setSelection(new VisualizationGapCursor(found)));
    return true;
  };
}
const arrows = keydownHandler({ ArrowLeft: arrow("horiz", -1), ArrowRight: arrow("horiz", 1),
  ArrowUp: arrow("vert", -1), ArrowDown: arrow("vert", 1) });

function click(view: EditorView, position: number, event: MouseEvent) {
  if (!view || !view.editable) return false;
  const resolved = view.state.doc.resolve(position);
  if (!VisualizationGapCursor.valid(resolved)) return false;
  const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (target && target.inside > -1 && NodeSelection.isSelectable(view.state.doc.nodeAt(target.inside)!)) return false;
  view.dispatch(view.state.tr.setSelection(new VisualizationGapCursor(resolved)));
  return true;
}
function beforeInput(view: EditorView, event: InputEvent) {
  if (event.inputType !== "insertCompositionText" || !(view.state.selection instanceof VisualizationGapCursor)) return false;
  const position = view.state.selection.$from;
  const wrapping = position.parent.contentMatchAt(position.index()).findWrapping(view.state.schema.nodes.text);
  if (wrapping === null) return false;
  let content = Fragment.empty;
  for (let index = wrapping.length - 1; index >= 0; index--) content = Fragment.from(wrapping[index].createAndFill(null, content));
  const transaction = view.state.tr.replace(position.pos, position.pos, new Slice(content, 0, 0));
  transaction.setSelection(TextSelection.near(transaction.doc.resolve(position.pos + 1)));
  view.dispatch(transaction);
  return false;
}

export function visualizationGapCursor(): Plugin {
  return new Plugin({ props: {
    decorations(state) {
      if (!(state.selection instanceof VisualizationGapCursor)) return null;
      const cursor = document.createElement("div"); cursor.className = "ProseMirror-gapcursor";
      return DecorationSet.create(state.doc, [Decoration.widget(state.selection.head, cursor, { key: "gapcursor" })]);
    },
    createSelectionBetween: (_view, anchor, head) => anchor.pos === head.pos && VisualizationGapCursor.valid(head)
      ? new VisualizationGapCursor(head) : null,
    handleClick: click, handleKeyDown: arrows, handleDOMEvents: { beforeinput: beforeInput },
  } });
}
