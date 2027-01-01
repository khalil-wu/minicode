import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EditorState, Plugin, PluginKey, TextSelection, type Command } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { Fragment, Slice } from "prosemirror-model";
import { baseKeymap, chainCommands, createParagraphNear, exitCode, liftEmptyBlock, newlineInCode, splitBlock, toggleMark } from "prosemirror-commands";
import { closeHistory, history, redo, undo } from "prosemirror-history";
import { keydownHandler } from "prosemirror-keymap";
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { liftListItem, sinkListItem, splitListItem } from "prosemirror-schema-list";
import { goToNextCell, tableEditing } from "prosemirror-tables";
import { Bold, Check, ChevronDown, Code2, ExternalLink, Italic, Link as LinkIcon, List, ListOrdered, Search, Unlink, X } from "../lib/icons";
import type { ComposerSelection } from "./input-selection";
import { convertComposerReferenceLinks, documentPosition, literalComposerDocument, markdownOffset, parseComposerMarkdown, restoreComposerDocument,
  richComposerSchema as schema, richDocumentState, serializeComposerDocument, type RichComposerDocument } from "./rich-composer-document";
import {
  detectCodeBlockLanguage,
  filterCodeLanguages,
  findLinkRangeAtPos,
  normalizeAndValidateLinkHref,
  readSelectionFormatState,
  resolveCodeLanguageOption,
  SAFE_LINK_PROTOCOL_RE,
  toggleBlockHeading,
  toggleListKind,
  type SelectionFormatState,
} from "./rich-composer-format";
import { openPreferredWebLink } from "../lib/open-preferred-target";
import { parsePastedThreadLink } from "../lib/thread-references";
import { currentSettingsHost } from "../protocol/settings-host";
import { registerComposerEditHistory } from "./composer-edit-history";
import { composerReferenceKey, composerReferenceLabel, type ComposerReferenceInsertion, type InlineComposerReference } from "./composer-references";
import { ComposerReferenceIcon } from "./ComposerReferenceIcon";
import { openContextReference } from "../chat/context-reference-actions";
import { useAppStore } from "../stores";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import "prosemirror-view/style/prosemirror.css";
import "./RichComposerEditor.css";

export interface ComposerInputHandle {
  focus(options?: FocusOptions): void;
  readonly dismissedMentionStart?: number;
  selectionStart: number;
  selectionEnd: number;
  setSelectionRange(start: number, end: number): void;
}
export interface RichComposerInputHandle extends ComposerInputHandle {
  appendText(text: string, reference?: InlineComposerReference): void;
  appendPromptText(text: string): void;
  insertTextAtCursor(text: string): boolean;
  insertRestoredPastedTextAtSelection(text: string): boolean;
  isCursorAtEnd(): boolean;
  toggleContextSuggestions(forceOpen?: boolean): void;
  closeContextSuggestions(dismissedToken?: string): void;
  clearContextSuggestion(): void;
  completeSuggestionQuery(query: string, expectedToken: string): void;
  setContextSuggestionSource(source: ComposerSuggestionSource | null): void;
}
export type ComposerSuggestionSource = "files" | "plugins" | "threads";
export interface ComposerContextSuggestion {
  activation: "synthetic" | "typed";
  query: string;
  queryRange: { from: number; to: number };
  replacementRange: { from: number; to: number };
  source: ComposerSuggestionSource | null;
  composing: boolean;
}
interface TrackedContextSuggestion {
  activation: "synthetic" | "typed";
  from: number;
  to: number;
  query: string;
  source: ComposerSuggestionSource | null;
}
type DismissedMention = { activation: "dismissed"; from: number; to: number };
type ContextSuggestionState = TrackedContextSuggestion | DismissedMention | null;
type ContextSuggestionAction = { type: "open-synthetic"; from: number } | { type: "close" }
  | { type: "dismiss"; from: number }
  | { type: "complete-query"; from: number; query: string }
  | { type: "set-source"; source: ComposerSuggestionSource | null };
const contextSuggestionKey = new PluginKey<ContextSuggestionState>("composer-context-suggestion");
function typedMentionStart(state: EditorState, token: string): number | undefined {
  const { selection, doc } = state;
  if (!selection.empty || !token.startsWith("@")) return;
  const active = contextSuggestionKey.getState(state);
  if (active?.activation === "synthetic" || active?.activation === "typed" && active.to !== selection.from) return;
  const from = active?.activation === "typed" ? active.from : selection.from - token.length;
  if (active?.activation === "dismissed" && active.from === from && selection.from >= active.to) return;
  if (from >= selection.$from.start() && doc.textBetween(from, selection.from, "\n", "\n") === token) return from;
}
const contextSuggestionPlugin = new Plugin<ContextSuggestionState>({
  key: contextSuggestionKey,
  state: {
    init: () => null,
    apply(transaction, previous, oldState, state) {
      const action = transaction.getMeta(contextSuggestionKey) as ContextSuggestionAction | undefined;
      if (action?.type === "close") return null;
      if (action?.type === "dismiss") return { activation: "dismissed", from: action.from, to: state.selection.from };
      if (action?.type === "complete-query") return { activation: "typed", from: action.from, to: state.selection.from,
        query: action.query, source: previous?.activation === "typed" ? previous.source : null };
      if (action?.type === "open-synthetic") return { activation: "synthetic", from: action.from, to: action.from, query: "", source: null };
      if (!previous) return null;
      if (!transaction.docChanged && !transaction.selectionSet && !action) return previous;
      if (previous.activation === "dismissed") {
        // Cew3 keeps the dismissed @ anchor as its query grows, but releases it
        // when the trigger is deleted or the whole query is replaced.
        let { from, to } = previous;
        // A native replace-all can arrive as a DOM diff of just the changed
        // suffix if the replacement starts with the same text as the old draft.
        const selection = oldState.selection;
        if (transaction.docChanged && !selection.empty && selection.from <= from + 1 && selection.to >= to) return null;
        for (const map of transaction.mapping.maps) {
          let replaced = false;
          map.forEach((start, end) => { if (start < end && start <= from + 1 && end >= to) replaced = true; });
          const anchor = map.mapResult(from, 1);
          if (anchor.deletedAfter || replaced) return null;
          from = anchor.pos;
          to = map.map(to, 1);
        }
        return { activation: "dismissed", from, to };
      }
      // TYyY maps the anchor to its left and the query end to its right.
      const anchor = transaction.mapping.mapResult(previous.from, previous.activation === "typed" ? 1 : -1);
      const from = anchor.pos, queryFrom = previous.activation === "typed" ? from + 1 : from;
      if (action?.type === "set-source") return { ...previous, from, to: queryFrom, query: "", source: action.source };
      if (!state.selection.empty || state.selection.from < queryFrom
        || previous.activation === "typed" && (anchor.deleted || state.doc.textBetween(from, queryFrom) !== "@")) return null;
      const { $from } = state.selection;
      const before = $from.parent.textBetween(0, $from.parentOffset, "\n", "\n");
      const typed = before.match(/(?:^|\s)@([^\s@]*)$/u);
      if (!previous.source && typed) {
        const typedFrom = state.selection.from - typed[1].length - 1;
        if (typedFrom >= from) return { activation: "typed", from: typedFrom, to: state.selection.from, query: typed[1], source: null };
      }
      const otherTyped = before.match(/(?:^|\s)([$/][\p{L}\p{N}\p{M}.:_/\\-]*)$/u);
      if (!previous.source && otherTyped && state.selection.from - otherTyped[1].length >= from) return null;
      // Ordinary synthetic mentions intentionally extend to a forward-moved caret.
      const to = state.selection.from, query = state.doc.textBetween(queryFrom, to, "\n", "\n");
      return query.includes("\n") ? null : { ...previous, from, to, query };
    },
  },
});
interface Props {
  value: string;
  document?: RichComposerDocument;
  disabled: boolean;
  placeholder: string;
  ariaLabel: string;
  enterBehavior: string;
  plainTextMode: boolean;
  referenceMentions?: boolean;
  initialSelection: ComposerSelection;
  initialFocus: boolean;
  references?: InlineComposerReference[];
  referenceInsertion?: ComposerReferenceInsertion;
  workspaceRoot?: string;
  conversationId?: string;
  onFocusChange(focused: boolean): void;
  onChange(value: string, selection: ComposerSelection, document: RichComposerDocument): void;
  onSelectionChange(value: string, selection: ComposerSelection): void;
  onKeyDown(event: KeyboardEvent, inCodeBlock?: boolean): void;
  onPaste(event: ClipboardEvent): void;
  onDrop(event: DragEvent): void;
  onCompositionChange(composing: boolean): void;
  onContextSuggestionChange?(suggestion: ComposerContextSuggestion | null): void;
}

const splitList: Command = (state, dispatch) => splitListItem(schema.nodes.list_item,
  state.selection.$from.depth > 1 && state.selection.$from.node(-1).attrs.checked !== null ? { checked: false } : undefined)(state, dispatch);
const lineBreak = chainCommands(newlineInCode, splitList,
  createParagraphNear, liftEmptyBlock, splitBlock);
const codeArrow = (direction: -1 | 1): Command => (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== schema.nodes.code_block) return false;
  if (direction === 1 && $from.parentOffset === $from.parent.content.size) return exitCode(state, dispatch);
  if (direction === -1 && $from.parentOffset === 0 && $from.index(-1) === 0) {
    const start = $from.before();
    const transaction = state.tr.insert(start, schema.node("paragraph"));
    dispatch?.(transaction.setSelection(TextSelection.create(transaction.doc, start + 1)).scrollIntoView());
    return true;
  }
  return false;
};
const closeCodeFence: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== schema.nodes.code_block || $from.parentOffset !== $from.parent.content.size) return false;
  const text = $from.parent.textContent;
  if (!/(?:^|\n)\x60{3}$/.test(text)) return false;
  const code = schema.nodes.code_block.create($from.parent.attrs,
    text.replace(/(?:^|\n)\x60{3}$/, "") ? schema.text(text.replace(/(?:^|\n)\x60{3}$/, "")) : null);
  const start = $from.before();
  const transaction = state.tr.replaceWith(start, $from.after(), [code, schema.node("paragraph")]);
  dispatch?.(transaction.setSelection(TextSelection.near(transaction.doc.resolve(start + code.nodeSize + 1))).scrollIntoView());
  return true;
};
const openCodeFence: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== schema.nodes.paragraph) return false;
  const fence = /^\x60{3}([\w+-]*)$/.exec($from.parent.textContent);
  if (!fence) return false;
  dispatch?.(state.tr.delete($from.start(), $from.end()).setBlockType($from.start(), $from.start(), schema.nodes.code_block, { params: fence[1] }));
  return true;
};
const openTable = (referenceMentions: boolean): Command => (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parent.type !== schema.nodes.paragraph || $from.index(0) === 0
    || !/^[\s:|-]+$/.test($from.parent.textContent) || !$from.parent.textContent.includes("---")) return false;
  const previous = state.doc.child($from.index(0) - 1);
  if (previous.type !== schema.nodes.paragraph || !previous.textContent.includes("|")) return false;
  const parsed = parseComposerMarkdown(previous.textContent + "\n" + $from.parent.textContent, referenceMentions);
  if (parsed.firstChild?.type !== schema.nodes.table) return false;
  const header = parsed.firstChild.firstChild!;
  const cells = Array.from({ length: header.childCount }, () => schema.node("table_cell", null, schema.node("paragraph")));
  const table = schema.node("table", null, [header, schema.node("table_row", null, cells)]);
  const start = $from.before() - previous.nodeSize;
  const transaction = state.tr.replaceWith(start, $from.after(), table);
  dispatch?.(transaction.setSelection(TextSelection.near(transaction.doc.resolve(start + header.nodeSize + 4))).scrollIntoView());
  return true;
};

function plugins(placeholder: () => string, plainTextMode: boolean, editorHistory: Plugin) {
  const keyHandlers = [
    keydownHandler({ "Mod-z": undo, "Mod-Shift-z": redo, "Mod-y": redo }),
    plainTextMode ? keydownHandler({
      Enter: splitBlock,
      "Shift-Enter": splitBlock,
      "Alt-Enter": splitBlock,
      "Shift-Tab": () => {
        window.dispatchEvent(new CustomEvent("composer:toggle-plan-mode"));
        return true;
      },
    }) : keydownHandler({ Backspace: undoInputRule,
      Enter: lineBreak, "Shift-Enter": lineBreak, "Alt-Enter": lineBreak,
      ArrowDown: codeArrow(1), ArrowUp: codeArrow(-1),
      "Mod-a": (state, dispatch) => {
        const { $from, $to } = state.selection;
        if ($from.parent.type !== schema.nodes.code_block || !$from.sameParent($to)
          || state.selection.from === $from.start() && state.selection.to === $from.end()) return false;
        dispatch?.(state.tr.setSelection(TextSelection.create(state.doc, $from.start(), $from.end()))); return true;
      },
      Tab: chainCommands(goToNextCell(1), sinkListItem(schema.nodes.list_item), (state, dispatch) => {
        if (state.selection.$from.parent.type !== schema.nodes.code_block) return false;
        dispatch?.(state.tr.insertText("  ")); return true;
      }),
      "Shift-Tab": chainCommands(goToNextCell(-1), liftListItem(schema.nodes.list_item), () => {
        window.dispatchEvent(new CustomEvent("composer:toggle-plan-mode"));
        return true;
      }),
      "Mod-b": toggleMark(schema.marks.strong), "Mod-i": toggleMark(schema.marks.em), "Mod-e": toggleMark(schema.marks.code) }),
    keydownHandler(baseKeymap),
  ];
  return [
    contextSuggestionPlugin,
    ...plainTextMode ? [] : [inputRules({ rules: [
      wrappingInputRule(/^\s*([-+*])\s$/, schema.nodes.bullet_list),
      wrappingInputRule(/^(\d+)\.\s$/, schema.nodes.ordered_list, match => ({ order: Number(match[1]) })),
      wrappingInputRule(/^\s*>\s$/, schema.nodes.blockquote),
      textblockTypeInputRule(/^(#{1,6})\s$/, schema.nodes.heading, match => ({ level: match[1].length })),
      textblockTypeInputRule(/^\x60{3}([\w+-]*)\s$/, schema.nodes.code_block, match => ({ params: match[1] })),
      new InputRule(/(https?:\/\/[^\s<>]+)\s$/, (state, match, start, end) =>
        state.tr.insertText(" ", end).addMark(start, end, schema.marks.link.create({ href: match[1], automatic: true }))),
      new InputRule(/^\[([ xX])\]\s$/, (state, match, start, end) => {
        const parent = state.selection.$from;
        if (parent.depth < 2 || parent.node(-1).type !== schema.nodes.list_item) return null;
        return state.tr.delete(start, end).setNodeMarkup(parent.before(-1), undefined, { checked: match[1] !== " " });
      }),
      ...(["strong", "em", "code", "strike"] as const).map(name => {
        const patterns = { strong: /(\*\*)([^*\n]+)\*\*$/, em: /(\*)([^*\n]+)\*$/, code: /(\x60)([^\x60\n]+)\x60$/, strike: /(~~)([^~\n]+)~~$/ };
        return new InputRule(patterns[name], (state, match, start, end) => {
          const text = match[2];
          return state.tr.insertText(text, start, end).addMark(start, start + text.length, schema.marks[name].create());
        });
      }),
    ] })],
    editorHistory,
    new Plugin({ props: { handleKeyDown(view, event) {
      if (event.isComposing || view.composing || event.keyCode === 229) return false;
      return keyHandlers.some(handle => handle(view, event));
    } } }),
    ...plainTextMode ? [] : [tableEditing()],
    new Plugin({ props: { attributes: (state): Record<string, string> => state.doc.textContent.length === 0 && state.doc.childCount === 1
      ? { "data-placeholder": placeholder() } : {} } }),
  ];
}

function convertMode(
  view: EditorView,
  plainTextMode: boolean,
  referenceMentions: boolean,
  preservedRichDocument?: RichComposerDocument["document"],
) {
  const value = serializeComposerDocument(view.state.doc, !plainTextMode);
  const document = plainTextMode
    ? literalComposerDocument(value, referenceMentions)
    : preservedRichDocument
      ? schema.nodeFromJSON(preservedRichDocument)
      : parseComposerMarkdown(value, referenceMentions);
  const transaction = view.state.tr;
  // Converting to plain text retains the code body in history while adding literal fences.
  if (plainTextMode) {
    view.state.doc.descendants((node, position) => {
      if (node.type !== schema.nodes.code_block) return;
      const lines = serializeComposerDocument(schema.node("doc", null, node)).split("\n");
      const start = transaction.mapping.map(position);
      transaction.setNodeMarkup(start, schema.nodes.paragraph);
      let boundary = start + node.textContent.length + 1;
      for (const line of lines.slice(2, -1).reverse()) {
        boundary -= line.length + 1;
        transaction.delete(boundary, boundary + 1).split(boundary);
      }
      transaction.insert(start, schema.node("paragraph", null, schema.text(lines[0])));
      transaction.insert(transaction.mapping.map(position + node.nodeSize), schema.node("paragraph", null, schema.text(lines.at(-1)!)));
    });
    transaction.removeMark(0, transaction.doc.content.size);
  }
  if (!transaction.doc.eq(document)) transaction.replaceWith(0, transaction.doc.content.size, document.content);
  return transaction.setMeta("addToHistory", false);
}

export const RichComposerEditor = forwardRef<ComposerInputHandle, Props>((props, ref) => {
  const host = useRef<HTMLDivElement>(null);
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const formatter = useRef(formatMessage); formatter.current = formatMessage;
  const composerSpellCheck = useAppStore(state => state.workbenchPreferences.composerSpellCheck);
  const viewRef = useRef<EditorView>();
  const latest = useRef(props); latest.current = props;
  const renderedProps = useRef(props);
  const committed = useRef(props.value);
  const committedDocument = useRef(props.document);
  const composing = useRef(false);
  const plainTextMode = useRef(props.plainTextMode);
  const sourceRichRef = useRef<{ markdown: string; document: RichComposerDocument["document"] } | null>(null);
  const modeConvertingRef = useRef(false);
  const editorHistory = useRef<Plugin>();
  const compositionEndTimer = useRef<ReturnType<typeof setTimeout>>();
  const referenceViews = useRef(new Map<HTMLElement, { id: number; reference: InlineComposerReference }>());
  const referenceViewId = useRef(0);
  const [, updateReferenceViews] = useState(0);
  const codeBlockViews = useRef(new Map<HTMLElement, {
    id: number;
    getPos: () => number | undefined;
    params: string;
    text: string;
  }>());
  const codeBlockViewId = useRef(0);
  const [, updateCodeBlockViews] = useState(0);
  const [openCodeLangId, setOpenCodeLangId] = useState<number | null>(null);
  const [codeLangQuery, setCodeLangQuery] = useState("");
  const [selectionToolbar, setSelectionToolbar] = useState<{
    from: number;
    to: number;
    top: number;
    left: number;
    format: SelectionFormatState;
  } | null>(null);
  const [toolbarLinkDraft, setToolbarLinkDraft] = useState<{
    from: number;
    to: number;
    href: string;
    error: string;
  } | null>(null);
  const toolbarLinkDraftRef = useRef(toolbarLinkDraft);
  toolbarLinkDraftRef.current = toolbarLinkDraft;
  const [linkPopover, setLinkPopover] = useState<{
    from: number;
    to: number;
    href: string;
    text: string;
    top: number;
    left: number;
    error: string;
  } | null>(null);
  const previousReferences = useRef<InlineComposerReference[]>([]);
  const syncSelectionToolbar = (view: EditorView) => {
    if (plainTextMode.current || latest.current.disabled || composing.current) {
      setSelectionToolbar(null);
      return;
    }
    const { selection } = view.state;
    if (selection.empty || selection.$from.parent.type.spec.code || selection.$to.parent.type.spec.code) {
      if (!toolbarLinkDraftRef.current) setSelectionToolbar(null);
      return;
    }
    const format = readSelectionFormatState(view.state);
    let top = 12;
    let left = 16;
    try {
      const startCoords = view.coordsAtPos(selection.from);
      const endCoords = view.coordsAtPos(selection.to);
      top = Math.max(8, Math.min(startCoords.top, endCoords.top) - 44);
      left = Math.max(12, Math.min(window.innerWidth - 360, (startCoords.left + endCoords.left) / 2 - 140));
    } catch {
      const rect = view.dom.getBoundingClientRect();
      top = Math.max(8, rect.top - 44);
      left = Math.max(12, rect.left);
    }
    setSelectionToolbar({ from: selection.from, to: selection.to, top, left, format });
  };
  const readSelection = (): ComposerSelection => {
    const view = viewRef.current!;
    return { start: markdownOffset(view.state.doc, view.state.selection.from, plainTextMode.current),
      end: markdownOffset(view.state.doc, view.state.selection.to, plainTextMode.current), composing: composing.current };
  };
  const publishDocument = () => {
    const view = viewRef.current!;
    const preservedRich = plainTextMode.current
      && sourceRichRef.current?.markdown === serializeComposerDocument(view.state.doc, true)
      ? sourceRichRef.current.document
      : undefined;
    const document = { ...richDocumentState(view.state.doc, plainTextMode.current, preservedRich), selection: readSelection() };
    committed.current = document.markdown;
    committedDocument.current = document;
    latest.current.onChange(document.markdown, readSelection(), document);
  };
  const publishContextSuggestion = () => {
    const view = viewRef.current!, suggestion = contextSuggestionKey.getState(view.state);
    if (!suggestion || suggestion.activation === "dismissed") { latest.current.onContextSuggestionChange?.(null); return; }
    const from = markdownOffset(view.state.doc, suggestion.from, plainTextMode.current);
    const to = markdownOffset(view.state.doc, suggestion.to, plainTextMode.current);
    latest.current.onContextSuggestionChange?.({ activation: suggestion.activation, query: suggestion.query,
      replacementRange: { from, to }, queryRange: { from: suggestion.activation === "typed"
        ? markdownOffset(view.state.doc, suggestion.from + 1, plainTextMode.current) : from, to },
      source: suggestion.source, composing: composing.current });
  };
  const synchronizeView = () => {
    const view = viewRef.current!, current = latest.current;
    if (view.composing || composing.current) return;
    // Empty drafts omit their document in the store; that echo is not a replace.
    if (current.value !== committed.current || current.document && current.document.document !== committedDocument.current?.document) {
      sourceRichRef.current = plainTextMode.current && current.document?.plainTextMode && current.document.sourceRichDocument && current.document.markdown === current.value
        ? { markdown: current.document.markdown, document: current.document.sourceRichDocument }
        : null;
      const document = restoreComposerDocument(current.value, current.document, plainTextMode.current, current.referenceMentions);
      const selection = current.document?.selection;
      view.updateState(EditorState.create({ schema, doc: document,
        plugins: plugins(() => latest.current.placeholder, plainTextMode.current, editorHistory.current!),
        selection: selection ? TextSelection.between(document.resolve(documentPosition(document, selection.start, plainTextMode.current)),
          document.resolve(documentPosition(document, selection.end, plainTextMode.current))) : TextSelection.atEnd(document) }));
      committed.current = current.value;
      committedDocument.current = current.document;
      publishContextSuggestion();
    }
    if (current.plainTextMode !== plainTextMode.current) {
      const selection = readSelection();
      const referenceMentions = current.referenceMentions !== false;
      const currentPlainMarkdown = plainTextMode.current ? serializeComposerDocument(view.state.doc, true) : "";
      const preservedRichDocument = !current.plainTextMode
        ? (sourceRichRef.current?.markdown === currentPlainMarkdown
          ? sourceRichRef.current.document
          : current.document?.plainTextMode && current.document.markdown === currentPlainMarkdown
            ? current.document.sourceRichDocument
            : undefined)
        : undefined;
      if (current.plainTextMode) {
        const plainDraft = literalComposerDocument(serializeComposerDocument(view.state.doc, false), referenceMentions);
        sourceRichRef.current = {
          markdown: serializeComposerDocument(plainDraft, true),
          document: view.state.doc.toJSON(),
        };
      } else {
        sourceRichRef.current = null;
      }
      view.updateState(view.state.reconfigure({ plugins: plugins(() => latest.current.placeholder, current.plainTextMode, editorHistory.current!) }));
      const transaction = convertMode(view, current.plainTextMode, referenceMentions, preservedRichDocument);
      plainTextMode.current = current.plainTextMode;
      transaction.setSelection(TextSelection.between(
        transaction.doc.resolve(documentPosition(transaction.doc, selection.start, plainTextMode.current)),
        transaction.doc.resolve(documentPosition(transaction.doc, selection.end, plainTextMode.current))));
      modeConvertingRef.current = true;
      try {
        view.dispatch(transaction);
        if (!transaction.docChanged) publishDocument();
      } finally {
        modeConvertingRef.current = false;
      }
    }
    const references = current.references ?? [];
    const removed = new Set(previousReferences.current.map(composerReferenceKey));
    const byKey = new Map(references.map(reference => [composerReferenceKey(reference), reference]));
    for (const key of byKey.keys()) removed.delete(key);
    const transaction = view.state.tr;
    const present = new Set<string>();
    const nodes: Array<{ node: import("prosemirror-model").Node; position: number }> = [];
    view.state.doc.descendants((node, position) => { if (node.type.name === "context_mention") nodes.push({ node, position }); });
    for (const { node, position } of nodes.reverse()) {
      const key = composerReferenceKey(node.attrs.reference);
      if (removed.has(key)) transaction.delete(position, position + node.nodeSize);
      else {
        present.add(key);
        const reference = byKey.get(key);
        if (reference && JSON.stringify(reference) !== JSON.stringify(node.attrs.reference)) transaction.setNodeMarkup(position, undefined, { reference });
      }
    }
    for (const reference of references) if (!present.has(composerReferenceKey(reference))) {
      transaction.replaceSelectionWith(schema.nodes.context_mention.create({ reference })).insertText(" ");
      present.add(composerReferenceKey(reference));
    }
    previousReferences.current = references;
    if (transaction.docChanged) view.dispatch(transaction);
    const previous = renderedProps.current;
    if (current.disabled !== previous.disabled || current.ariaLabel !== previous.ariaLabel
        || current.enterBehavior !== previous.enterBehavior || current.plainTextMode !== previous.plainTextMode
        || current.placeholder !== previous.placeholder) {
      view.setProps({ attributes: { ...view.props.attributes as Record<string, string>,
        "aria-label": current.ariaLabel, "aria-disabled": String(current.disabled), "data-enter-behavior": current.enterBehavior,
        "data-plain": String(plainTextMode.current) } });
    }
    renderedProps.current = current;
  };
  useImperativeHandle<ComposerInputHandle, RichComposerInputHandle>(ref, () => ({
    focus: () => viewRef.current!.focus(),
    toggleContextSuggestions(forceOpen = false) {
      const view = viewRef.current!, active = contextSuggestionKey.getState(view.state);
      if (!forceOpen && active?.activation === "synthetic") {
        view.dispatch(view.state.tr.setMeta(contextSuggestionKey, { type: "close" } satisfies ContextSuggestionAction));
      } else {
        const transaction = view.state.tr;
        if (!transaction.selection.empty) transaction.setSelection(TextSelection.between(
          transaction.doc.resolve(transaction.selection.from), transaction.doc.resolve(transaction.selection.from), -1));
        view.dispatch(transaction.setMeta(contextSuggestionKey, { type: "open-synthetic", from: transaction.selection.from } satisfies ContextSuggestionAction));
      }
      view.focus();
    },
    get dismissedMentionStart() {
      const state = viewRef.current!.state, dismissed = contextSuggestionKey.getState(state);
      if (dismissed?.activation === "dismissed" && state.selection.from >= dismissed.to) {
        return markdownOffset(state.doc, dismissed.from, plainTextMode.current);
      }
    },
    closeContextSuggestions(dismissedToken) {
      const view = viewRef.current!;
      const from = dismissedToken ? typedMentionStart(view.state, dismissedToken) : undefined;
      if (from != null) view.dispatch(view.state.tr.setMeta(contextSuggestionKey, { type: "dismiss", from } satisfies ContextSuggestionAction));
      else if (contextSuggestionKey.getState(view.state)) view.dispatch(view.state.tr.setMeta(contextSuggestionKey, { type: "close" } satisfies ContextSuggestionAction));
    },
    clearContextSuggestion() {
      const view = viewRef.current!, suggestion = contextSuggestionKey.getState(view.state);
      if (!suggestion || suggestion.activation === "dismissed") return;
      const transaction = view.state.tr.insertText("", suggestion.from, suggestion.to);
      transaction.setSelection(TextSelection.between(transaction.doc.resolve(suggestion.from), transaction.doc.resolve(suggestion.from), -1));
      view.dispatch(transaction.setMeta(contextSuggestionKey, { type: "close" } satisfies ContextSuggestionAction));
    },
    completeSuggestionQuery(query, expectedToken) {
      const view = viewRef.current!;
      if (!view.editable || view.composing || composing.current) return;
      const from = typedMentionStart(view.state, expectedToken);
      if (from == null) return;
      // Keep the typed @ and replace just the query in a single editor transaction.
      const transaction = view.state.tr.insertText(query, from + 1, view.state.selection.from);
      transaction.setSelection(TextSelection.create(transaction.doc, from + 1 + query.length));
      view.dispatch(transaction.setMeta(contextSuggestionKey, { type: "complete-query", from, query } satisfies ContextSuggestionAction));
      view.focus();
    },
    setContextSuggestionSource(source) {
      const view = viewRef.current!, suggestion = contextSuggestionKey.getState(view.state);
      if (!suggestion || suggestion.activation === "dismissed") return;
      const queryFrom = suggestion.activation === "typed" ? suggestion.from + 1 : suggestion.from;
      view.dispatch(view.state.tr.insertText("", queryFrom, suggestion.to)
        .setMeta(contextSuggestionKey, { type: "set-source", source } satisfies ContextSuggestionAction));
      view.focus();
    },
    // Codex 49173, 509236.6d399853fc.js appendText. A tip appends literal
    // text at the document end without replacing the current selection.
    appendText(text, reference) {
      const view = viewRef.current;
      const prompt = text.trim();
      if (!view || latest.current.disabled || !prompt) return;
      const transaction = view.state.tr;
      transaction.setSelection(TextSelection.atEnd(transaction.doc));
      const atomicTail = transaction.doc.lastChild?.isAtom;
      const end = atomicTail ? transaction.doc.content.size : transaction.selection.to;
      const separate = !atomicTail && /\S$/.test(serializeComposerDocument(transaction.doc, plainTextMode.current));
      // V4Zd inserts a literal prompt, a space and the selected catalog
      // mention. Keep it as one edit, including when the draft ends in code.
      if (reference && transaction.doc.lastChild?.type === schema.nodes.code_block) {
        transaction.insert(transaction.doc.content.size, schema.nodes.paragraph.create(null, schema.text(prompt)));
      } else {
        transaction.insertText(separate ? " " + prompt : prompt, end, end);
      }
      transaction.setSelection(TextSelection.atEnd(transaction.doc));
      if (reference) {
        transaction.insertText(" ").replaceSelectionWith(schema.nodes.context_mention.create({ reference })).insertText(" ");
      }
      view.dispatch(transaction);
      view.focus();
    },
    appendPromptText(text) {
      const prompt = text.trimStart();
      if (!prompt.length) return;
      const view = viewRef.current!;
      const content = (plainTextMode.current ? literalComposerDocument(prompt, latest.current.referenceMentions)
        : parseComposerMarkdown(prompt, latest.current.referenceMentions)).content;
      const atEnd = TextSelection.atEnd(view.state.doc);
      const previous = atEnd.$from.nodeBefore;
      const codeBlock = view.state.doc.lastChild?.type === schema.nodes.code_block;
      const transaction = view.state.tr;
      if (codeBlock || view.state.doc.lastChild?.isAtom) transaction.insert(transaction.doc.content.size, content);
      else {
        transaction.setSelection(atEnd);
        if (previous && (!previous.isText || !/\s$/.test(previous.text ?? ""))) transaction.insertText(" ");
        transaction.replaceSelection(Slice.maxOpen(content));
      }
      transaction.setSelection(TextSelection.atEnd(transaction.doc));
      view.dispatch(transaction);
      view.focus();
    },
    insertTextAtCursor(text) {
      const view = viewRef.current;
      if (!view || !text) return false;
      const { from, to } = view.state.selection;
      const beforeChar = from > 0 ? view.state.doc.textBetween(Math.max(0, from - 1), from, "\n") : "";
      const afterChar = to < view.state.doc.content.size ? view.state.doc.textBetween(to, Math.min(view.state.doc.content.size, to + 1), "\n") : "";
      const needsLeadingSpace = Boolean(beforeChar && !/\s/.test(beforeChar) && !/^[\s.,!?;:，。！？；：)]/.test(text));
      const needsTrailingSpace = Boolean(afterChar && !/\s/.test(afterChar) && !/\s$/.test(text) && !/^[.,!?;:，。！？；：)]/.test(afterChar));
      const inserted = `${needsLeadingSpace ? " " : ""}${text}${needsTrailingSpace ? " " : ""}`;
      view.dispatch(view.state.tr.insertText(inserted, from, to).scrollIntoView());
      view.focus();
      return true;
    },
    insertRestoredPastedTextAtSelection(text) {
      const view = viewRef.current;
      if (!view || !text) return false;
      const normalized = text.replace(/\r\n?/g, "\n");
      if (!normalized) return false;
      const inCodeBlock = view.state.selection.$from.parent.type.spec.code;
      let transaction = view.state.tr;
      if (!normalized.includes("\n") || inCodeBlock) {
        transaction = transaction.insertText(normalized);
      } else if (plainTextMode.current) {
        const parsed = literalComposerDocument(normalized, latest.current.referenceMentions);
        transaction = transaction.replaceSelection(new Slice(parsed.content, 1, 1));
      } else {
        const parsed = parseComposerMarkdown(normalized, latest.current.referenceMentions);
        const openStart = parsed.firstChild?.type === schema.nodes.paragraph ? 1 : 0;
        const openEnd = parsed.lastChild?.type === schema.nodes.paragraph ? 1 : 0;
        transaction = transaction.replaceSelection(new Slice(parsed.content, openStart, openEnd));
      }
      view.dispatch(closeHistory(transaction.scrollIntoView().setMeta("uiEvent", "paste")));
      view.focus();
      return true;
    },
    isCursorAtEnd() {
      const view = viewRef.current;
      if (!view || !view.state.selection.empty) return false;
      const endPos = TextSelection.atEnd(view.state.doc).from;
      if (view.state.selection.from !== endPos) return false;
      const domSelection = view.dom.ownerDocument.getSelection();
      if (domSelection && domSelection.rangeCount > 0) {
        if (!domSelection.isCollapsed) return false;
        const anchorNode = domSelection.anchorNode;
        if (anchorNode && view.dom.contains(anchorNode)) {
          try {
            return view.posAtDOM(anchorNode, domSelection.anchorOffset, -1) === endPos;
          } catch {
            // Fall back to ProseMirror selection when DOM measurement is unavailable.
          }
        }
      }
      return true;
    },
    get selectionStart() { return readSelection().start; },
    get selectionEnd() { return readSelection().end; },
    setSelectionRange(start, end) {
      const view = viewRef.current!;
      view.dispatch(view.state.tr.setSelection(TextSelection.between(
        view.state.doc.resolve(documentPosition(view.state.doc, start, plainTextMode.current)),
        view.state.doc.resolve(documentPosition(view.state.doc, end, plainTextMode.current)))));
    },
  }), []);
  useLayoutEffect(() => {
    let disposed = false;
    sourceRichRef.current = props.plainTextMode && props.document?.plainTextMode && props.document.sourceRichDocument && props.document.markdown === props.value
      ? { markdown: props.document.markdown, document: props.document.sourceRichDocument }
      : null;
    const initial = restoreComposerDocument(props.value, props.document, props.plainTextMode, props.referenceMentions);
    const initialSelection = TextSelection.between(initial.resolve(documentPosition(initial, props.initialSelection.start, props.plainTextMode)),
      initial.resolve(documentPosition(initial, props.initialSelection.end, props.plainTextMode)));
    editorHistory.current = history();
    const view = new EditorView(host.current!, {
      state: EditorState.create({ schema, doc: initial, selection: initialSelection,
        plugins: plugins(() => latest.current.placeholder, props.plainTextMode, editorHistory.current) }),
      editable: () => !latest.current.disabled,
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": props.ariaLabel, "aria-disabled": String(props.disabled),
        "data-composer-input": "", "data-enter-behavior": props.enterBehavior, "data-rich-composer": "",
        "data-plain": String(props.plainTextMode),
        class: "composer-textarea composer-rich-text ProseMirror", spellcheck: String(composerSpellCheck) },
      dispatchTransaction(transaction) {
        if (!modeConvertingRef.current && transaction.docChanged) {
          sourceRichRef.current = null;
        }
        view.updateState(view.state.apply(transaction));
        if (transaction.docChanged || transaction.selectionSet || transaction.getMeta(contextSuggestionKey)) {
          publishContextSuggestion();
        }
        if (transaction.docChanged) publishDocument();
        else if (transaction.selectionSet) latest.current.onSelectionChange(committed.current, readSelection());
        if (transaction.docChanged || transaction.selectionSet) {
          syncSelectionToolbar(view);
        }
      },
      handleKeyDown(view, event) {
        if (event.isComposing || view.composing || composing.current || event.keyCode === 229) return false;
        if (!plainTextMode.current && event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
          && (closeCodeFence(view.state, view.dispatch) || openCodeFence(view.state, view.dispatch)
            || openTable(latest.current.referenceMentions !== false)(view.state, view.dispatch))) return true;
        if (!plainTextMode.current && event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
          && latest.current.enterBehavior === "enter" && exitCode(view.state, view.dispatch)) return true;
        latest.current.onKeyDown(event, view.state.selection.$from.parent.type === schema.nodes.code_block);
        if (plainTextMode.current && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
          && ["b", "i", "e"].includes(event.key.toLowerCase())) {
          event.preventDefault(); return true;
        }
        return event.defaultPrevented;
      },
      handlePaste(view, event) {
        const hasClipboardFiles = Array.from(event.clipboardData?.items ?? []).some(item => item.kind === "file");
        const text = event.clipboardData?.getData("text/plain") ?? "";
        const inCode = view.state.selection.$from.parent.type.spec.code || view.state.selection.$from.marks().some(mark => mark.type.spec.code);
        const link = !hasClipboardFiles && latest.current.referenceMentions !== false && !inCode ? parsePastedThreadLink(text) : null;
        if (link) {
          const host = currentSettingsHost();
          const hostId = link.hostId ?? (link.scheme === "minicode" ? host.id : "local");
          const title = hostId === host.id ? useAppStore.getState().conversations.find(item => item.id === link.threadId)?.title?.trim() : undefined;
          const computer = hostId !== "local" && hostId === host.id ? host.displayName : undefined;
          const name = formatter.current({ id: "composer.threadLink.label" }, {
            hasTitle: title ? "yes" : "no", title: title ?? "", hasComputer: computer ? "yes" : "no", computer: computer ?? "",
          });
          const reference = { kind: "url" as const, name, path: link.raw };
          view.dispatch(view.state.tr.replaceSelectionWith(schema.nodes.context_mention.create({ reference })).insertText(" ").scrollIntoView());
          return true;
        }
        if (hasClipboardFiles || !inCode) {
          latest.current.onPaste(event);
          if (event.defaultPrevented) return true;
        }
        if (plainTextMode.current) {
          if (text) view.dispatch(view.state.tr.replaceSelection(Slice.maxOpen(literalComposerDocument(text.replace(/\r\n?/g, "\n"), latest.current.referenceMentions).content))
            .scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
          return true;
        }
        if (!view.state.selection.empty && /^(https?:\/\/|mailto:)\S+$/i.test(text)) {
          view.dispatch(view.state.tr.addMark(view.state.selection.from, view.state.selection.to, schema.marks.link.create({ href: text })));
          return true;
        }
        if (view.state.selection.empty && /^(https?:\/\/|mailto:)\S+$/i.test(text)) {
          const { from } = view.state.selection;
          view.dispatch(view.state.tr.insertText(text).addMark(from, from + text.length, schema.marks.link.create({ href: text, automatic: true })));
          return true;
        }
        return false;
      },
      transformPasted: slice => new Slice(Fragment.fromArray(slice.content.content.map(node =>
        convertComposerReferenceLinks(node, latest.current.referenceMentions))), slice.openStart, slice.openEnd),
      clipboardTextParser(text, context, plain) {
        if (context.parent.type.spec.code) return new Slice(Fragment.from(schema.text(text)), 0, 0);
        return Slice.maxOpen((plain || plainTextMode.current ? literalComposerDocument(text, latest.current.referenceMentions)
          : parseComposerMarkdown(text, latest.current.referenceMentions)).content);
      },
      clipboardTextSerializer: slice => slice.content.textBetween(0, slice.content.size, plainTextMode.current ? "\n" : "\n\n"),
      handleDOMEvents: {
        focus() { latest.current.onFocusChange(true); return false; },
        blur(view) {
          // Close the active ProseMirror history group on blur so edits made
          // after returning focus (e.g. picking a browser annotation comment
          // within newGroupDelay) never coalesce into the pre-blur group.
          if (!disposed && !view.isDestroyed && !composing.current && !view.composing) {
            view.dispatch(closeHistory(view.state.tr));
          }
          latest.current.onFocusChange(false);
          return false;
        },
        drop(_view, event) { latest.current.onDrop(event); return event.defaultPrevented; },
        compositionstart() { composing.current = true; publishContextSuggestion(); latest.current.onCompositionChange(true); return false; },
        compositionend() {
          composing.current = false; publishContextSuggestion(); latest.current.onCompositionChange(false);
          // ProseMirror flushes the final composition records after this handler.
          clearTimeout(compositionEndTimer.current);
          compositionEndTimer.current = setTimeout(synchronizeView, 0);
          return false;
        },
        click(view, event) {
          const anchor = (event.target as Element)?.closest?.<HTMLAnchorElement>("a[href]");
          if (!anchor) return false;
          event.preventDefault();
          const rawHref = anchor.getAttribute("href") || anchor.href;
          if ((event.ctrlKey || event.metaKey) && SAFE_LINK_PROTOCOL_RE.test(rawHref)) {
            void openPreferredWebLink(rawHref);
            return true;
          }
          if (plainTextMode.current || latest.current.disabled) return false;
          let pos: number | null = null;
          try {
            pos = view.posAtDOM(anchor, 0);
          } catch {
            pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null;
          }
          if (pos === null) return false;
          const match = findLinkRangeAtPos(view.state.doc, pos) ?? findLinkRangeAtPos(view.state.doc, pos + 1);
          if (!match) return false;
          const rect = anchor.getBoundingClientRect();
          setSelectionToolbar(null);
          setToolbarLinkDraft(null);
          setLinkPopover({
            from: match.from,
            to: match.to,
            href: match.href,
            text: match.text,
            top: Math.max(8, rect.bottom + 8),
            left: Math.max(12, Math.min(window.innerWidth - 320, rect.left)),
            error: "",
          });
          return true;
        },
      },
      handleClickOn(view, _position, node, nodePosition, event) {
        if (node.type === schema.nodes.context_mention && (event.ctrlKey || event.metaKey)) {
          event.preventDefault(); openContextReference(node.attrs.reference, latest.current.conversationId); return true;
        }
        if (plainTextMode.current || node.type !== schema.nodes.list_item || node.attrs.checked === null || !(event.target as Element).matches('input[type="checkbox"]')) return false;
        event.preventDefault();
        if (!latest.current.disabled) view.dispatch(view.state.tr.setNodeMarkup(nodePosition, undefined, { ...node.attrs, checked: !node.attrs.checked }));
        return true;
      },
      nodeViews: {
        context_mention(node) {
          const dom = document.createElement("span");
          dom.className = "composer-inline-reference";
          dom.setAttribute("contenteditable", "false");
          const entry = { id: referenceViewId.current++, reference: node.attrs.reference as InlineComposerReference };
          const update = () => {
            dom.setAttribute("data-composer-reference", JSON.stringify(entry.reference));
            referenceViews.current.set(dom, entry);
            if (!disposed) updateReferenceViews(value => value + 1);
          };
          update();
          return { dom, ignoreMutation: () => true,
            update(next) {
              if (next.type !== schema.nodes.context_mention) return false;
              entry.reference = next.attrs.reference; update(); return true;
            },
            destroy() { referenceViews.current.delete(dom); if (!disposed) updateReferenceViews(value => value + 1); },
          };
        },
        code_block(node, _view, getPos) {
          const dom = document.createElement("div");
          dom.className = "composer-code-block";
          const header = document.createElement("div");
          header.className = "composer-code-block-header";
          header.setAttribute("contenteditable", "false");
          const pre = document.createElement("pre");
          const code = document.createElement("code");
          pre.appendChild(code);
          dom.appendChild(header);
          dom.appendChild(pre);
          const entry = {
            id: codeBlockViewId.current++,
            getPos,
            params: typeof node.attrs.params === "string" ? node.attrs.params : "",
            text: node.textContent,
          };
          const syncEntry = () => {
            codeBlockViews.current.set(header, entry);
            if (!disposed) updateCodeBlockViews(value => value + 1);
          };
          syncEntry();
          return {
            dom,
            contentDOM: code,
            ignoreMutation(mutation) {
              if (mutation.target === header || header.contains(mutation.target)) return true;
              return false;
            },
            update(next) {
              if (next.type !== schema.nodes.code_block) return false;
              const nextParams = typeof next.attrs.params === "string" ? next.attrs.params : "";
              const nextText = next.textContent;
              if (entry.params !== nextParams || entry.text !== nextText) {
                entry.params = nextParams;
                entry.text = nextText;
                syncEntry();
              }
              return true;
            },
            destroy() {
              codeBlockViews.current.delete(header);
              if (!disposed) updateCodeBlockViews(value => value + 1);
            },
          };
        },
      },
    });
    viewRef.current = view;
    const unregisterHistory = registerComposerEditHistory(view.dom, { hasText: () => !!view.state.doc.textContent,
      undo: () => undo(view.state, view.dispatch), redo: () => redo(view.state, view.dispatch) });
    // The constructor already restored this exact input. Its canonical store
    // echo is published below; restoring it again would reset the selection.
    committed.current = props.value;
    committedDocument.current = props.document;
    synchronizeView();
    if ((props.value || props.document) && view.state.doc === initial) {
      publishDocument();
    }
    if (props.initialFocus && !view.dom.closest('[hidden], [aria-hidden="true"]')) view.focus();
    return () => { disposed = true; unregisterHistory(); clearTimeout(compositionEndTimer.current); view.destroy(); viewRef.current = undefined; };
  }, []);
  useLayoutEffect(() => {
    synchronizeView();
  }, [props.value, props.document, props.disabled, props.ariaLabel, props.enterBehavior, props.placeholder, props.plainTextMode, props.references]);
  useLayoutEffect(() => {
    const view = viewRef.current;
    const spellcheck = String(composerSpellCheck);
    if (!view || view.dom.getAttribute("spellcheck") === spellcheck) return;
    const { attributes } = view.props;
    view.setProps({ attributes: typeof attributes === "function"
      ? state => ({ ...attributes(state), spellcheck })
      : { ...attributes, spellcheck } });
  }, [composerSpellCheck]);
  useLayoutEffect(() => {
    if (!props.referenceInsertion) return;
    const view = viewRef.current!, { reference, selection } = props.referenceInsertion;
    const transaction = view.state.tr.setSelection(TextSelection.between(
      view.state.doc.resolve(documentPosition(view.state.doc, selection.start, plainTextMode.current)),
      view.state.doc.resolve(documentPosition(view.state.doc, selection.end, plainTextMode.current))));
    view.dispatch(transaction.replaceSelectionWith(schema.nodes.context_mention.create({ reference })).insertText(" ").scrollIntoView());
    view.focus();
  }, [props.referenceInsertion]);
  useEffect(() => {
    if (props.plainTextMode || props.disabled) {
      setSelectionToolbar(null);
      setToolbarLinkDraft(null);
      setLinkPopover(null);
      setOpenCodeLangId(null);
    }
  }, [props.plainTextMode, props.disabled]);
  useEffect(() => {
    if (!linkPopover && openCodeLangId === null && !toolbarLinkDraft) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (linkPopover && !target.closest(".composer-link-popover") && !target.closest("a[href]")) {
        setLinkPopover(null);
      }
      if (openCodeLangId !== null && !target.closest(".composer-code-lang-picker")) {
        setOpenCodeLangId(null);
        setCodeLangQuery("");
      }
      if (toolbarLinkDraft && !target.closest(".composer-format-toolbar")) {
        setToolbarLinkDraft(null);
        setSelectionToolbar(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const target = event.target instanceof Element ? event.target : null;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      if (target && !target.closest(".composer-link-popover, .composer-code-lang-popover, .composer-format-toolbar")
        && target.closest(".mc-select-menu, [role='listbox'], [role='menu'], [role='dialog'], [role='alertdialog']")) {
        return;
      }
      if (linkPopover) {
        const inPopover = Boolean(target?.closest(".composer-link-popover") || active?.closest(".composer-link-popover"));
        const inEditor = Boolean(target && viewRef.current?.dom.contains(target));
        if (!inPopover && !inEditor && target && target !== document.body && target !== document.documentElement) return;
        event.preventDefault();
        event.stopPropagation();
        setLinkPopover(null);
        if (inPopover) queueMicrotask(() => viewRef.current?.focus());
      } else if (openCodeLangId !== null) {
        const inPicker = Boolean(target?.closest(".composer-code-lang-picker") || active?.closest(".composer-code-lang-picker"));
        const inEditor = Boolean(target && viewRef.current?.dom.contains(target));
        if (!inPicker && !inEditor && target && target !== document.body && target !== document.documentElement) return;
        const trigger = (target?.closest(".composer-code-lang-picker") ?? active?.closest(".composer-code-lang-picker"))
          ?.querySelector<HTMLButtonElement>(".composer-code-lang-trigger");
        event.preventDefault();
        event.stopPropagation();
        setOpenCodeLangId(null);
        setCodeLangQuery("");
        if (inPicker && trigger?.isConnected) queueMicrotask(() => trigger.focus({ preventScroll: true }));
      } else if (toolbarLinkDraft) {
        const inToolbar = Boolean(target?.closest(".composer-format-toolbar") || active?.closest(".composer-format-toolbar"));
        const inEditor = Boolean(target && viewRef.current?.dom.contains(target));
        if (!inToolbar && !inEditor && target && target !== document.body && target !== document.documentElement) return;
        event.preventDefault();
        event.stopPropagation();
        setToolbarLinkDraft(null);
        if (inToolbar) queueMicrotask(() => viewRef.current?.focus());
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [linkPopover, openCodeLangId, toolbarLinkDraft]);
  const applyFormatCommand = (command: Command) => {
    const view = viewRef.current;
    if (!view || plainTextMode.current || latest.current.disabled) return;
    command(view.state, view.dispatch);
    view.focus();
    syncSelectionToolbar(view);
  };
  const submitToolbarLink = () => {
    const view = viewRef.current;
    if (!view || !toolbarLinkDraft) return;
    const validated = normalizeAndValidateLinkHref(toolbarLinkDraft.href, t);
    if (!validated.ok) {
      setToolbarLinkDraft(current => current ? { ...current, error: validated.error } : null);
      return;
    }
    const maxPos = view.state.doc.content.size;
    const from = Math.max(0, Math.min(toolbarLinkDraft.from, maxPos));
    const to = Math.max(from, Math.min(toolbarLinkDraft.to, maxPos));
    if (to > from) {
      const tr = view.state.tr
        .removeMark(from, to, schema.marks.link)
        .addMark(from, to, schema.marks.link.create({ href: validated.href, automatic: false }));
      view.dispatch(tr);
    }
    setToolbarLinkDraft(null);
    view.focus();
    syncSelectionToolbar(view);
  };
  const saveLinkPopover = () => {
    const view = viewRef.current;
    if (!view || !linkPopover) return;
    const validated = normalizeAndValidateLinkHref(linkPopover.href, t);
    if (!validated.ok) {
      setLinkPopover(current => current ? { ...current, error: validated.error } : null);
      return;
    }
    const nextText = linkPopover.text.trim() || validated.href;
    const maxPos = view.state.doc.content.size;
    const from = Math.max(0, Math.min(linkPopover.from, maxPos));
    const to = Math.max(from, Math.min(linkPopover.to, maxPos));
    const existingMarks = view.state.doc.resolve(Math.min(from + 1, maxPos)).marks().filter(mark => mark.type !== schema.marks.link);
    const linkMark = schema.marks.link.create({ href: validated.href, automatic: false });
    const replacement = schema.text(nextText, [...existingMarks, linkMark]);
    view.dispatch(view.state.tr.replaceWith(from, to, replacement));
    setLinkPopover(null);
    view.focus();
  };
  const removeLinkFromPopover = () => {
    const view = viewRef.current;
    if (!view || !linkPopover) return;
    const maxPos = view.state.doc.content.size;
    const from = Math.max(0, Math.min(linkPopover.from, maxPos));
    const to = Math.max(from, Math.min(linkPopover.to, maxPos));
    view.dispatch(view.state.tr.removeMark(from, to, schema.marks.link));
    setLinkPopover(null);
    view.focus();
  };
  const setCodeBlockLanguage = (getPos: () => number | undefined, langId: string) => {
    const view = viewRef.current;
    if (!view || latest.current.disabled) return;
    const pos = getPos();
    if (typeof pos !== "number") return;
    const targetNode = view.state.doc.nodeAt(pos);
    if (!targetNode || targetNode.type !== schema.nodes.code_block) return;
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...targetNode.attrs, params: langId }));
    setOpenCodeLangId(null);
    setCodeLangQuery("");
    view.focus();
  };
  return <><div ref={host} className="composer-rich-host" />{[...referenceViews.current].map(([dom, { id, reference }]) => createPortal(<>
    <span className="composer-inline-reference-icon"><ComposerReferenceIcon reference={reference} workspaceRoot={props.workspaceRoot ?? ""} /></span>
    <span className="composer-inline-reference-label" title={reference.kind === "skill" ? reference.description || reference.path : reference.path}>{composerReferenceLabel(reference)}</span>
  </>, dom, String(id)))}{!props.plainTextMode && [...codeBlockViews.current].map(([headerDom, entry]) => {
    const explicitOption = resolveCodeLanguageOption(entry.params);
    const detectedId = detectCodeBlockLanguage(entry.text);
    const detectedOption = resolveCodeLanguageOption(detectedId);
    const isOpen = openCodeLangId === entry.id;
    const filteredLanguages = isOpen ? filterCodeLanguages(codeLangQuery) : [];
    const buttonLabel = explicitOption
      ? explicitOption.label
      : entry.text.trim() && detectedOption && detectedId !== "plaintext"
        ? t("自动检测：{language}", { language: detectedOption.label })
        : t("纯文本");
    return createPortal(
      <div className="composer-code-lang-picker" data-open={isOpen ? "true" : undefined}>
        <button
          type="button"
          className="composer-code-lang-trigger"
          disabled={props.disabled}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-label={t("代码块语言：{label}", { label: buttonLabel })}
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            setOpenCodeLangId(current => current === entry.id ? null : entry.id);
            setCodeLangQuery("");
          }}
        >
          <Code2 size={12} aria-hidden="true" />
          <span>{buttonLabel}</span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
        {isOpen && (
          <div className="composer-code-lang-popover" role="dialog" aria-label={t("选择代码块语言")}>
            <div className="composer-code-lang-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                role="searchbox"
                aria-label={t("搜索编程语言")}
                placeholder={t("搜索语言…")}
                value={codeLangQuery}
                autoFocus
                onChange={event => setCodeLangQuery(event.target.value)}
                onKeyDown={event => {
                  if (isImeComposingEvent(event)) {
                    if (event.key === "Escape") event.stopPropagation();
                    return;
                  }
                  if (event.key === "Escape" && !event.defaultPrevented && !hasActiveFocusTrap()) {
                    event.preventDefault();
                    event.stopPropagation();
                    const trigger = event.currentTarget
                      .closest(".composer-code-lang-picker")
                      ?.querySelector<HTMLButtonElement>(".composer-code-lang-trigger");
                    setOpenCodeLangId(null);
                    setCodeLangQuery("");
                    if (trigger?.isConnected) queueMicrotask(() => trigger.focus({ preventScroll: true }));
                  } else if (event.key === "Enter" && filteredLanguages.length > 0) {
                    event.preventDefault();
                    setCodeBlockLanguage(entry.getPos, filteredLanguages[0].id);
                  }
                }}
              />
            </div>
            <div className="composer-code-lang-list" role="listbox" aria-label={t("编程语言列表")}>
              {!codeLangQuery.trim() && (
                <button
                  type="button"
                  role="option"
                  aria-selected={!explicitOption}
                  className="composer-code-lang-option"
                  data-selected={!explicitOption ? "true" : undefined}
                  onClick={() => setCodeBlockLanguage(entry.getPos, "")}
                >
                  <span>{detectedOption ? t("自动检测（{language}）", { language: detectedOption.label }) : t("自动检测")}</span>
                  {!explicitOption && <Check size={12} aria-hidden="true" />}
                </button>
              )}
              {filteredLanguages.map(option => {
                const selected = explicitOption?.id === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="composer-code-lang-option"
                    data-selected={selected ? "true" : undefined}
                    onClick={() => setCodeBlockLanguage(entry.getPos, option.id)}
                  >
                    <span>{option.label}</span>
                    {selected && <Check size={12} aria-hidden="true" />}
                  </button>
                );
              })}
              {filteredLanguages.length === 0 && (
                <div className="composer-code-lang-empty">{t("未找到匹配语言")}</div>
              )}
            </div>
          </div>
        )}
      </div>,
      headerDom,
      `code-block-${entry.id}`,
    );
  })}{selectionToolbar && !props.plainTextMode && !props.disabled && createPortal(
    <div
      className="composer-format-toolbar"
      role="toolbar"
      aria-label={formatMessage({ id: "composer.formatToolbar.label", defaultMessage: isEn ? "Text formatting" : "富文本格式工具栏" })}
      style={{ top: `${selectionToolbar.top}px`, left: `${selectionToolbar.left}px` }}
    >
      <div className="composer-format-toolbar-row">
        <button
          type="button"
          className="composer-format-btn"
          aria-label={t("正文")}
          aria-pressed={selectionToolbar.format.blockType === "paragraph"}
          data-active={selectionToolbar.format.blockType === "paragraph" ? "true" : undefined}
          onMouseDown={event => event.preventDefault()}
          onClick={() => applyFormatCommand(toggleBlockHeading(0))}
        >
          {t("正文")}
        </button>
        {([1, 2, 3] as const).map(level => {
          const active = selectionToolbar.format.blockType === `h${level}`;
          return (
            <button
              key={level}
              type="button"
              className="composer-format-btn"
              aria-label={t("标题 {level}", { level })}
              aria-pressed={active}
              data-active={active ? "true" : undefined}
              onMouseDown={event => event.preventDefault()}
              onClick={() => applyFormatCommand(toggleBlockHeading(level))}
            >
              {`H${level}`}
            </button>
          );
        })}
        <span className="composer-format-divider" aria-hidden="true" />
        <button
          type="button"
          className="composer-format-btn"
          aria-label={t("加粗")}
          aria-pressed={selectionToolbar.format.strong}
          data-active={selectionToolbar.format.strong ? "true" : undefined}
          onMouseDown={event => event.preventDefault()}
          onClick={() => applyFormatCommand(toggleMark(schema.marks.strong))}
        >
          <Bold size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="composer-format-btn"
          aria-label={t("斜体")}
          aria-pressed={selectionToolbar.format.em}
          data-active={selectionToolbar.format.em ? "true" : undefined}
          onMouseDown={event => event.preventDefault()}
          onClick={() => applyFormatCommand(toggleMark(schema.marks.em))}
        >
          <Italic size={13} aria-hidden="true" />
        </button>
        <span className="composer-format-divider" aria-hidden="true" />
        <button
          type="button"
          className="composer-format-btn"
          aria-label={t("无序列表")}
          aria-pressed={selectionToolbar.format.bulletList}
          data-active={selectionToolbar.format.bulletList ? "true" : undefined}
          onMouseDown={event => event.preventDefault()}
          onClick={() => applyFormatCommand(toggleListKind("bullet_list"))}
        >
          <List size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="composer-format-btn"
          aria-label={t("有序列表")}
          aria-pressed={selectionToolbar.format.orderedList}
          data-active={selectionToolbar.format.orderedList ? "true" : undefined}
          onMouseDown={event => event.preventDefault()}
          onClick={() => applyFormatCommand(toggleListKind("ordered_list"))}
        >
          <ListOrdered size={13} aria-hidden="true" />
        </button>
        <span className="composer-format-divider" aria-hidden="true" />
        <button
          type="button"
          className="composer-format-btn"
          aria-label={t("插入链接")}
          aria-pressed={Boolean(selectionToolbar.format.linkHref || toolbarLinkDraft)}
          data-active={Boolean(selectionToolbar.format.linkHref || toolbarLinkDraft) ? "true" : undefined}
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            if (toolbarLinkDraft) {
              setToolbarLinkDraft(null);
            } else {
              setToolbarLinkDraft({
                from: selectionToolbar.from,
                to: selectionToolbar.to,
                href: selectionToolbar.format.linkHref ?? "",
                error: "",
              });
            }
          }}
        >
          <LinkIcon size={13} aria-hidden="true" />
        </button>
      </div>
      {toolbarLinkDraft && (
        <form
          className="composer-format-link-form"
          onSubmit={event => {
            event.preventDefault();
            submitToolbarLink();
          }}
        >
          <input
            type="text"
            aria-label={formatMessage({ id: "composer.formatToolbar.linkUrl", defaultMessage: "Link URL" })}
            placeholder={t("https://example.com 或 mailto:user@example.com")}
            value={toolbarLinkDraft.href}
            autoFocus
            onChange={event => setToolbarLinkDraft(current => current ? { ...current, href: event.target.value, error: "" } : null)}
          />
          <button type="submit" className="composer-format-link-apply">{formatMessage({ id: "composer.formatToolbar.applyLink", defaultMessage: isEn ? "Apply" : "应用" })}</button>
          <button type="button" className="composer-format-link-cancel" aria-label={t("取消插入链接")} onClick={() => setToolbarLinkDraft(null)}>
            <X size={12} aria-hidden="true" />
          </button>
          {toolbarLinkDraft.error && <p role="alert" className="composer-format-link-error">{toolbarLinkDraft.error}</p>}
        </form>
      )}
    </div>,
    document.body,
  )}{linkPopover && !props.plainTextMode && !props.disabled && createPortal(
    <div
      className="composer-link-popover"
      role="dialog"
      aria-label={formatMessage({ id: "composer.richLinkPopover.label", defaultMessage: isEn ? "Link options" : "编辑链接" })}
      style={{ top: `${linkPopover.top}px`, left: `${linkPopover.left}px` }}
      onKeyDown={event => {
        if (isImeComposingEvent(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Escape" && !event.defaultPrevented && !hasActiveFocusTrap()) {
          event.preventDefault();
          event.stopPropagation();
          setLinkPopover(null);
          queueMicrotask(() => viewRef.current?.focus());
        }
      }}
    >
      <div className="composer-link-popover-header">
        <span className="composer-link-popover-title">{t("链接详情")}</span>
        <div className="composer-link-popover-actions">
          {SAFE_LINK_PROTOCOL_RE.test(linkPopover.href) && (
            <button
              type="button"
              className="composer-link-popover-icon-btn"
              aria-label={t("打开链接")}
              title={linkPopover.href}
              onClick={() => { void openPreferredWebLink(linkPopover.href); }}
            >
              <ExternalLink size={13} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="composer-link-popover-icon-btn"
            aria-label={formatMessage({ id: "composer.richLinkPopover.removeLink", defaultMessage: isEn ? "Remove link" : "移除链接" })}
            onClick={removeLinkFromPopover}
          >
            <Unlink size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="composer-link-popover-icon-btn"
            aria-label={t("关闭链接编辑")}
            onClick={() => setLinkPopover(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
      <form
        className="composer-link-popover-form"
        onSubmit={event => {
          event.preventDefault();
          saveLinkPopover();
        }}
      >
        <label className="composer-link-popover-field">
          <span>{t("显示文本")}</span>
          <input
            type="text"
            aria-label={formatMessage({ id: "composer.richLinkPopover.textInputLabel", defaultMessage: isEn ? "Text" : "链接文本" })}
            value={linkPopover.text}
            onChange={event => setLinkPopover(current => current ? { ...current, text: event.target.value } : null)}
          />
        </label>
        <label className="composer-link-popover-field">
          <span>{t("链接地址")}</span>
          <input
            type="text"
            aria-label={formatMessage({ id: "composer.richLinkPopover.urlInputLabel", defaultMessage: isEn ? "URL" : "编辑链接地址" })}
            value={linkPopover.href}
            onChange={event => setLinkPopover(current => current ? { ...current, href: event.target.value, error: "" } : null)}
          />
        </label>
        {linkPopover.error && <p role="alert" className="composer-format-link-error">{linkPopover.error}</p>}
        <div className="composer-link-popover-footer">
          <button type="button" className="composer-link-popover-btn" onClick={() => setLinkPopover(null)}>{t("取消")}</button>
          <button type="submit" className="composer-link-popover-btn" data-primary="true">{t("保存链接")}</button>
        </div>
      </form>
    </div>,
    document.body,
  )}</>;
});
RichComposerEditor.displayName = "RichComposerEditor";
