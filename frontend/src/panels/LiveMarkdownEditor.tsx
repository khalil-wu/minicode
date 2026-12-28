import { AppLanguageBridge, useI18n, type Translate } from "../i18n";
import { useEffect, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import type { Definition, LinkReference, Root as MarkdownTreeRoot, RootContent } from "mdast";
import { Annotation, Compartment, EditorSelection, EditorState, StateEffect, StateField, Text, Transaction, type Range } from "@codemirror/state";
import { Decoration, EditorView, keymap, placeholder, WidgetType, type DecorationSet } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, invertedEffects, isolateHistory, redo, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import { findNext, findPrevious, gotoLine, search, searchKeymap } from "@codemirror/search";
import { assignMarkdownHeadingSlug, decodeMarkdownFragment, fromMarkdown, markdownHeadingSlug } from "../lib/markdown";
import type { EditorTextSurface } from "./editor-text-surface";
import type { EditorAction } from "./EditorActions";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import type { WorkspaceBufferTransaction } from "./apply-workspace-buffer-edits";
import { markdownSearchFeedback, markdownSearchPanelState, markdownSearchPhrases, openMarkdownFind, openMarkdownReplace, type MarkdownSearchLanguage } from "./live-markdown-search";
import { THEME_FONTS_READY, type ThemeFonts } from "../lib/theme-fonts";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import "./LiveMarkdownEditor.css";

interface LiveMarkdownEditorProps {
  documentId: string;
  sessions: Map<string, MarkdownEditorSession>;
  value: string;
  readOnly: boolean;
  textScale: number;
  codeFontSize?: number;
  fonts?: ThemeFonts;
  wordWrap?: boolean;
  tabSize?: number;
  insertSpaces?: boolean;
  components: Components;
  urlTransform: (url: string) => string;
  resolveUrl: (url: string) => string;
  scopeId: string;
  onChange: (value: string) => void;
  onMount: (editor: EditorTextSurface) => void;
  onActionShortcuts?: (shortcuts: Partial<Record<EditorAction, string>> | null) => void;
  bufferTransactions?: WorkspaceBufferTransaction[];
  onConsumeBufferTransactions?: () => void;
}

export type MarkdownEditorSession = {
  state: EditorState;
  scrollTop: number;
  liveConfig: Compartment;
  editConfig: Compartment;
  wrapConfig: Compartment;
  eventConfig: Compartment;
  lineConfig: Compartment;
  languageConfig: Compartment;
  indentConfig: Compartment;
  searchLanguage: MarkdownSearchLanguage;
};

type SourceRange = { from: number; to: number };
type LineRange = { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
type ReviewDecoration = { range: LineRange; options: { className?: string } };
type MarkdownBlockKind = "code" | "table" | "horizontal-rule";

const focusChanged = StateEffect.define<boolean>();
interface DecorationOwnerUpdate {
  owner: number;
  decorations: ReviewDecoration[];
}
const reviewChanged = StateEffect.define<DecorationOwnerUpdate>();
const externalSource = Annotation.define<boolean>();
const sourceEolChanged = StateEffect.define<string>();
const sourceLineSeparator = (source: string): string => source.includes("\r\n") ? "\r\n" : source.includes("\r") ? "\r" : "\n";
const externalSourceUpdate = (state: EditorState, source: string, lineConfig: Compartment) => {
  const separator = sourceLineSeparator(source);
  return {
    // Text bypasses the old state's string splitter. Reconfiguring the facet
    // alone would still split the incoming text with the previous separator.
    changes: { from: 0, to: state.doc.length, insert: Text.of(source.split(separator)) },
    effects: lineConfig.reconfigure(EditorState.lineSeparator.of(separator)),
    annotations: [externalSource.of(true), Transaction.addToHistory.of(false)],
  };
};
const focused = StateField.define<boolean>({
  create: () => false,
  update: (value, transaction) => transaction.effects.reduce((next, effect) => effect.is(focusChanged) ? effect.value : next, value),
});
interface ReviewLinesState {
  byOwner: Map<number, ReviewDecoration[]>;
  set: DecorationSet;
}
function buildReviewDecorationSet(doc: Text, byOwner: Map<number, ReviewDecoration[]>): DecorationSet {
  const decorations: Range<Decoration>[] = [];
  for (const items of byOwner.values()) {
    for (const item of items) {
      for (let line = item.range.startLineNumber; line <= Math.min(item.range.endLineNumber, doc.lines); line += 1) {
        decorations.push(Decoration.line({ class: item.options.className }).range(doc.line(line).from));
      }
    }
  }
  return Decoration.set(decorations, true);
}
const reviewLines = StateField.define<ReviewLinesState>({
  create: () => ({ byOwner: new Map(), set: Decoration.none }),
  update(value, transaction) {
    const updates = transaction.effects.filter((effect): effect is StateEffect<DecorationOwnerUpdate> => effect.is(reviewChanged));
    if (!updates.length) {
      return { byOwner: value.byOwner, set: value.set.map(transaction.changes) };
    }
    const nextOwners = new Map(value.byOwner);
    for (const update of updates) {
      if (update.value.decorations.length === 0) nextOwners.delete(update.value.owner);
      else nextOwners.set(update.value.owner, update.value.decorations);
    }
    return { byOwner: nextOwners, set: buildReviewDecorationSet(transaction.state.doc, nextOwners) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.set),
});

const sourceOffset = (doc: Text, line: number, column = 1): number => {
  const target = doc.line(Math.min(Math.max(line, 1), doc.lines));
  return Math.min(target.from + Math.max(column - 1, 0), target.to);
};

const sourceRange = (doc: Text, range: unknown): SourceRange => {
  if ("from" in (range as SourceRange)) return range as SourceRange;
  const location = range as LineRange;
  return {
    from: sourceOffset(doc, location.startLineNumber, location.startColumn),
    to: sourceOffset(doc, location.endLineNumber, location.endColumn),
  };
};

const markdownNodeText = (node: ReturnType<typeof syntaxTree>["topNode"], doc: Text): string => {
  let text = "";
  let offset = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    text += doc.sliceString(offset, child.from);
    if (!["HeaderMark", "EmphasisMark", "StrikethroughMark", "CodeMark", "LinkMark", "URL", "LinkTitle"].includes(child.name)) {
      text += markdownNodeText(child, doc);
    }
    offset = child.to;
  }
  return `${text}${doc.sliceString(offset, node.to)}`;
};

type MarkdownReferences = {
  source: string;
  links: Map<number, { to: number; url: string; title: string | null }>;
};
const markdownReferences = new WeakMap<Text, MarkdownReferences>();
function documentMarkdownReferences(doc: Text): MarkdownReferences {
  const cached = markdownReferences.get(doc);
  if (cached) return cached;
  const definitions = new Map<string, Definition>();
  const links: LinkReference[] = [];
  const pending: Array<MarkdownTreeRoot | RootContent> = [fromMarkdown(doc.toString())];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
    if (node.type === "linkReference") links.push(node);
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) pending.push(node.children[index]);
    }
  }
  const result: MarkdownReferences = {
    source: definitions.size ? toMarkdown({ type: "root", children: [...definitions.values()] }) : "",
    links: new Map(),
  };
  for (const link of links) {
    const definition = definitions.get(link.identifier);
    const from = link.position?.start.offset, to = link.position?.end.offset;
    if (definition && from !== undefined && to !== undefined) {
      result.links.set(from, { to, url: definition.url, title: definition.title ?? null });
    }
  }
  markdownReferences.set(doc, result);
  return result;
}

function MarkdownBlock({ source, references, props, measure }: { source: string; references: string; props: LiveMarkdownEditorProps; measure: () => void }) {
  useLayoutEffect(measure, [source, references, measure]);
  // Reparse the fragment with the document's canonical definitions so the
  // existing Markdown parser recognizes full, collapsed and shortcut links.
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={props.components} urlTransform={props.urlTransform}>{references ? `${source}\n\n${references}` : source}</ReactMarkdown>;
}

class RenderedMarkdown extends WidgetType {
  private root: Root | null = null;
  constructor(readonly source: string, readonly from: number, readonly props: LiveMarkdownEditorProps, readonly block: boolean, readonly kind?: MarkdownBlockKind, readonly references = "") { super(); }
  eq(other: RenderedMarkdown) {
    return this.source === other.source && this.from === other.from && this.kind === other.kind && this.references === other.references
      && this.props.components === other.props.components
      && this.props.resolveUrl === other.props.resolveUrl
      && this.props.urlTransform === other.props.urlTransform
      && this.props.readOnly === other.props.readOnly;
  }
  toDOM(view: EditorView) {
    const element: HTMLElement = document.createElement(this.block ? "div" : "span");
    element.className = `md-prose live-md-rendered ${this.block ? "live-md-block" : "live-md-inline-image"}`;
    element.setAttribute("data-markdown-source", String(this.from));
    if (this.kind) element.setAttribute("data-markdown-block", this.kind);
    element.addEventListener("mousedown", (event) => {
      if (this.props.readOnly || event.button !== 0 || (event.target as HTMLElement).closest("a")) return;
      event.preventDefault();
      // Establish DOM focus before revealing a block. Focusing while the
      // target is still a replacement widget lets the stale DOM caret replace
      // its source position during CodeMirror's focus/selection synchronization.
      view.focus();
      view.dispatch({ selection: { anchor: this.from }, effects: focusChanged.of(true) });
    });
    element.addEventListener("load", () => view.requestMeasure(), true);
    this.root = createRoot(element);
    this.root.render(<AppLanguageBridge><MarkdownBlock source={this.source} references={this.references} props={this.props} measure={() => view.requestMeasure()} /></AppLanguageBridge>);
    return element;
  }
  destroy() { const root = this.root; queueMicrotask(() => root?.unmount()); }
  ignoreEvent() { return true; }
}

class MarkdownBullet extends WidgetType {
  toDOM() {
    const element = document.createElement("span");
    element.className = "live-md-bullet";
    element.textContent = "•";
    return element;
  }
  ignoreEvent() { return false; }
}

class MarkdownCheckbox extends WidgetType {
  constructor(readonly checked: boolean, readonly from: number, readonly readOnly: boolean, readonly ariaLabel: string) { super(); }
  eq(other: MarkdownCheckbox) { return this.checked === other.checked && this.from === other.from && this.readOnly === other.readOnly && this.ariaLabel === other.ariaLabel; }
  toDOM(view: EditorView) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = this.checked;
    input.disabled = this.readOnly;
    input.className = "live-md-checkbox";
    input.setAttribute("aria-label", this.ariaLabel);
    input.addEventListener("mousedown", (event) => event.stopPropagation());
    input.addEventListener("change", () => view.dispatch({ changes: { from: this.from, to: this.from + 3, insert: input.checked ? "[x]" : "[ ]" } }));
    return input;
  }
  ignoreEvent() { return true; }
}

function liveMarkdown(props: LiveMarkdownEditorProps, tr: Translate) {
  return StateField.define<DecorationSet>({
    create: (state) => buildMarkdownDecorations(state, props, tr),
    update: (_value, transaction) => buildMarkdownDecorations(transaction.state, props, tr),
    provide: (field) => EditorView.decorations.from(field),
  });
}

function buildMarkdownDecorations(state: EditorState, props: LiveMarkdownEditorProps, tr: Translate): DecorationSet {
  const decorations: Range<Decoration>[] = [];
  const references = documentMarkdownReferences(state.doc);
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  const editing = (from: number, to: number) => !props.readOnly && state.field(focused)
    && state.selection.ranges.some((range) => range.from <= to && range.to >= from);
  const hide = (from: number, to: number) => { if (to > from) decorations.push(Decoration.replace({}).range(from, to)); };
  const lineClass = (from: number, to: number, className: string) => {
    for (let line = state.doc.lineAt(from).number; line <= state.doc.lineAt(to).number; line += 1) {
      decorations.push(Decoration.line({ class: className }).range(state.doc.line(line).from));
    }
  };
  const headingOrdinals = new Map<string, number>();
  tree.iterate({
    enter(node) {
      const name = node.name;
      const text = state.doc.sliceString(node.from, node.to);
      const active = editing(node.from, node.to);
      if (/^(ATX|Setext)Heading[1-6]$/.test(name)) {
        const level = Number(name.at(-1));
        const label = markdownNodeText(node.node, state.doc).trim();
        const id = `${props.scopeId}-${assignMarkdownHeadingSlug(headingOrdinals, label)}`;
        decorations.push(Decoration.line({ class: `live-md-heading live-md-h${level}`, attributes: { id, role: "heading", "aria-level": String(level), "aria-label": label } }).range(state.doc.lineAt(node.from).from));
        if (!active) {
          for (let child = node.node.firstChild; child; child = child.nextSibling) {
            if (child.name === "HeaderMark") hide(child.from, child.to + (state.doc.sliceString(child.to, child.to + 1) === " " ? 1 : 0));
          }
        }
      } else if (name === "Table" || name === "FencedCode" || name === "CodeBlock" || name === "HorizontalRule") {
        const kind: MarkdownBlockKind = name === "Table" ? "table" : name === "HorizontalRule" ? "horizontal-rule" : "code";
        if (!active) {
          decorations.push(Decoration.replace({ widget: new RenderedMarkdown(text, node.from, props, true, kind, kind === "table" ? references.source : ""), block: true }).range(node.from, node.to));
          return false;
        }
        const first = state.doc.lineAt(node.from).number;
        const last = state.doc.lineAt(node.to).number;
        for (let line = first; line <= last; line += 1) {
          decorations.push(Decoration.line({
            class: `live-md-source-block live-md-source-${kind}${kind === "code" && line === first ? " live-md-source-code-first" : ""}${kind === "code" && line === last ? " live-md-source-code-last" : ""}`,
            attributes: { "data-markdown-block": kind },
          }).range(state.doc.line(line).from));
        }
      } else if (name === "Image") {
        if (!active) {
          decorations.push(Decoration.replace({ widget: new RenderedMarkdown(text, node.from, props, false, undefined, node.node.getChild("URL") ? "" : references.source) }).range(node.from, node.to));
          return false;
        }
      } else if (["StrongEmphasis", "Emphasis", "Strikethrough", "InlineCode"].includes(name)) {
        const classes: Record<string, string> = { StrongEmphasis: "live-md-strong", Emphasis: "live-md-emphasis", Strikethrough: "live-md-strike", InlineCode: "live-md-code" };
        decorations.push(Decoration.mark({ class: classes[name] }).range(node.from, node.to));
        if (!active) {
          for (let child = node.node.firstChild; child; child = child.nextSibling) {
            if (["EmphasisMark", "StrikethroughMark", "CodeMark"].includes(child.name)) hide(child.from, child.to);
          }
        }
      } else if (name === "Link" || name === "Autolink") {
        const urlNode = node.node.getChild("URL");
        const reference = references.links.get(node.from);
        const url = urlNode ? state.doc.sliceString(urlNode.from, urlNode.to) : reference?.to === node.to ? reference.url : undefined;
        if (url !== undefined && !active) {
          const raw = props.urlTransform(url);
          if (raw) {
            decorations.push(Decoration.mark({ tagName: "a", class: "live-md-link", attributes: { href: props.resolveUrl(raw), target: raw.startsWith("#") ? "_self" : "_blank", rel: "noreferrer", contenteditable: "false", ...(reference?.title ? { title: reference.title } : {}) } }).range(node.from, node.to));
          } else {
            decorations.push(Decoration.mark({ tagName: "span", class: "live-md-link live-md-link-blocked", attributes: { "data-blocked-link": "true", ...(reference?.title ? { title: reference.title } : {}) } }).range(node.from, node.to));
          }
          if (name === "Link") {
            const marks = node.node.getChildren("LinkMark");
            hide(marks[0].from, marks[0].to);
            hide(marks[1].from, node.to);
          } else {
            for (const mark of node.node.getChildren("LinkMark")) hide(mark.from, mark.to);
          }
          return false;
        }
      } else if (name === "Blockquote") {
        lineClass(node.from, node.to, "live-md-quote");
      } else if (name === "QuoteMark" && !editing(node.node.parent!.from, node.node.parent!.to)) {
        hide(node.from, node.to + (state.doc.sliceString(node.to, node.to + 1) === " " ? 1 : 0));
      } else if (name === "ListMark" && !editing(node.node.parent!.from, node.node.parent!.to) && /^[*+-]$/.test(text)) {
        decorations.push(Decoration.replace({ widget: new MarkdownBullet() }).range(node.from, node.to));
      } else if (name === "TaskMarker" && !active) {
        const checked = text.toLowerCase() === "[x]";
        decorations.push(Decoration.replace({ widget: new MarkdownCheckbox(checked, node.from, props.readOnly, tr(checked ? "标记为未完成" : "标记为完成")) }).range(node.from, node.to));
      }
    },
  });
  return Decoration.set(decorations, true);
}

export const LiveMarkdownEditor = (props: LiveMarkdownEditorProps) => {
  const { t: tr } = useI18n();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const handleRef = useRef<EditorTextSurface | null>(null);
  const decorationOwnerSeq = useRef(0);
  const appliedTransactionsRef = useRef<WeakSet<WorkspaceBufferTransaction>>(new WeakSet());
  const propsRef = useRef(props);
  propsRef.current = props;
  const applyBufferTransactionsToView = (
    view: EditorView,
    handle: EditorTextSurface,
    transactions: readonly WorkspaceBufferTransaction[],
  ): boolean => {
    let handledAny = false;
    for (const transaction of transactions) {
      if (appliedTransactionsRef.current.has(transaction)) continue;
      appliedTransactionsRef.current.add(transaction);
      handledAny = true;
      if (view.state.sliceDoc() !== transaction.before) continue;
      const range = (offset: number) => {
        const lines = transaction.before.slice(0, offset).split(/\r\n|\r|\n/);
        return { line: lines.length, column: lines.at(-1)!.length + 1 };
      };
      handle.executeEdits(transaction.label, transaction.edits.map((edit) => {
        const start = range(edit.offset); const end = range(edit.offset + edit.length);
        return { range: { startLineNumber: start.line, startColumn: start.column, endLineNumber: end.line, endColumn: end.column }, text: edit.text };
      }));
    }
    return handledAny;
  };
  const liveConfig = useRef(new Compartment());
  const editConfig = useRef(new Compartment());
  const wrapConfig = useRef(new Compartment());
  const eventConfig = useRef(new Compartment());
  const lineConfig = useRef(new Compartment());
  const languageConfig = useRef(new Compartment());
  const indentConfig = useRef(new Compartment());
  const searchLanguage = useRef<MarkdownSearchLanguage>({ current: tr });
  searchLanguage.current.current = tr;
  const languageExtensions = () => [
    placeholder(tr("开始写 Markdown…")),
    EditorView.contentAttributes.of({ "aria-label": tr("Markdown 实时编辑器"), "aria-multiline": "true", spellcheck: "false" }),
    markdownSearchPhrases(searchLanguage.current), markdownSearchFeedback(tr),
  ];
  const indentExtensions = () => {
    const tabSize = props.tabSize ?? defaultWorkbenchPreferences.tabSize;
    const insertSpaces = props.insertSpaces ?? defaultWorkbenchPreferences.insertSpaces;
    return [EditorState.tabSize.of(tabSize), indentUnit.of(insertSpaces ? " ".repeat(tabSize) : "\t")];
  };

  useEffect(() => {
    const selectionListeners = new Set<() => void>();
    const contentListeners = new Set<() => void>();
    const positionListeners = new Set<(event: { position: { lineNumber: number; column: number } }) => void>();
    const disposeListeners = new Set<() => void>();
    const notifyPosition = (view: EditorView) => {
      const position = view.state.selection.main.head;
      const line = view.state.doc.lineAt(position);
      for (const listener of positionListeners) listener({ position: { lineNumber: line.number, column: position - line.from + 1 } });
    };
    const events = [
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            if (update.transactions.some((transaction) => transaction.docChanged && !transaction.annotation(externalSource))) {
              propsRef.current.onChange(update.state.sliceDoc());
            }
            for (const listener of contentListeners) listener();
          }
          if (update.selectionSet || update.docChanged) {
            notifyPosition(update.view);
            for (const listener of selectionListeners) listener();
          }
        }),
        EditorView.domEventHandlers({
          focus: (_event, view) => { view.dispatch({ effects: focusChanged.of(true) }); return false; },
          blur: (_event, view) => { if (!view.composing) view.dispatch({ effects: focusChanged.of(false) }); return false; },
          mousedown: (event) => {
            const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a.live-md-link");
            if (event.button !== 0 || !anchor) return false;
            const href = anchor.getAttribute("href") ?? "";
            if (!href) {
              event.preventDefault();
              return true;
            }
            if (!href.startsWith("#") && !(event.ctrlKey || event.metaKey || propsRef.current.readOnly)) return false;
            // Keep the preview anchor until click. Native mouse selection
            // would reveal its source and remove the target before navigation.
            event.preventDefault();
            return true;
          },
          click: (event, view) => {
            const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a.live-md-link");
            if (!anchor) return false;
            const href = anchor.getAttribute("href") ?? "";
            if (!href) {
              event.preventDefault();
              return true;
            }
            if (href.startsWith("#")) {
              event.preventDefault();
              const slug = markdownHeadingSlug(decodeMarkdownFragment(href.replace(`#${propsRef.current.scopeId}-`, "")));
              let target: number | null = null;
              const ordinals = new Map<string, number>();
              const tree = ensureSyntaxTree(view.state, view.state.doc.length, 100) ?? syntaxTree(view.state);
              tree.iterate({ enter(node) {
                if (!/^(ATX|Setext)Heading[1-6]$/.test(node.name)) return;
                const label = markdownNodeText(node.node, view.state.doc).trim();
                if (assignMarkdownHeadingSlug(ordinals, label) === slug && target === null) target = node.from;
              } });
              if (target === null) return true;
              // As with rendered blocks, establish DOM focus before writing
              // the source caret so focus synchronization cannot restore it.
              view.focus();
              view.dispatch({ selection: { anchor: target }, effects: EditorView.scrollIntoView(target, { y: "center" }) });
            } else if (!(event.ctrlKey || event.metaKey || propsRef.current.readOnly)) {
              event.preventDefault();
            } else {
              // CodeMirror prevents the browser default for handlers that
              // return true. Allowed resource links keep native navigation.
              return false;
            }
            return true;
          },
        }),
    ];
    const createState = () => EditorState.create({
      doc: props.bufferTransactions?.[0]?.before ?? props.value,
      extensions: [
        markdown({ base: markdownLanguage }), history(), search({ top: true }), markdownSearchPanelState, focused, reviewLines,
        lineConfig.current.of(EditorState.lineSeparator.of(sourceLineSeparator(props.bufferTransactions?.[0]?.before ?? props.value))),
        EditorState.transactionExtender.of((transaction) => {
          const eol = transaction.effects.find((effect) => effect.is(sourceEolChanged));
          return eol ? { effects: lineConfig.current.reconfigure(EditorState.lineSeparator.of(eol.value)) } : null;
        }),
        invertedEffects.of((transaction) => transaction.effects.filter((effect) => effect.is(sourceEolChanged))
          .map(() => sourceEolChanged.of(transaction.startState.lineBreak))),
        keymap.of([
          { key: "Mod-f", run: openMarkdownFind, scope: "editor search-panel" },
          { key: "Mod-h", mac: "Mod-Alt-f", run: openMarkdownReplace, scope: "editor search-panel" },
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
          indentWithTab,
        ]),
        languageConfig.current.of(languageExtensions()),
        indentConfig.current.of(indentExtensions()),
        liveConfig.current.of(liveMarkdown(props, tr)),
        editConfig.current.of([EditorState.readOnly.of(props.readOnly), EditorView.editable.of(!props.readOnly)]),
        wrapConfig.current.of(props.wordWrap === false ? [] : EditorView.lineWrapping),
        eventConfig.current.of(events),
      ],
    });
    const cached = props.sessions.get(props.documentId);
    if (cached) {
      liveConfig.current = cached.liveConfig;
      editConfig.current = cached.editConfig;
      wrapConfig.current = cached.wrapConfig;
      eventConfig.current = cached.eventConfig;
      lineConfig.current = cached.lineConfig;
      languageConfig.current = cached.languageConfig;
      indentConfig.current = cached.indentConfig;
      searchLanguage.current = cached.searchLanguage;
      searchLanguage.current.current = tr;
    }
    const view = new EditorView({ state: cached?.state ?? createState(), parent: hostRef.current! });
    viewRef.current = view;
    const sourceBeforeTransactions = props.bufferTransactions?.[0]?.before ?? props.value;
    if (cached) {
      // Each saved document owns its compartments, including callbacks. Mounting
      // a different document restores history without retaining the old view.
      const effects = [
        focusChanged.of(false), liveConfig.current.reconfigure(liveMarkdown(props, tr)), eventConfig.current.reconfigure(events), languageConfig.current.reconfigure(languageExtensions()),
        indentConfig.current.reconfigure(indentExtensions()),
        editConfig.current.reconfigure([EditorState.readOnly.of(props.readOnly), EditorView.editable.of(!props.readOnly)]),
        wrapConfig.current.reconfigure(props.wordWrap === false ? [] : EditorView.lineWrapping),
      ];
      if (view.state.sliceDoc() !== sourceBeforeTransactions) {
        const sourceUpdate = externalSourceUpdate(view.state, sourceBeforeTransactions, lineConfig.current);
        view.dispatch({ ...sourceUpdate, effects: [...effects, sourceUpdate.effects] });
      } else {
        view.dispatch({ effects });
      }
      view.scrollDOM.scrollTop = cached.scrollTop;
    }
    const scroll = (line: number, column = 1) => view.dispatch({ effects: EditorView.scrollIntoView(sourceOffset(view.state.doc, line, column), { y: "center" }) });
    const handle: EditorTextSurface = {
      getSelection: () => {
        const { from, to } = view.state.selection.main;
        const start = view.state.doc.lineAt(from);
        const end = view.state.doc.lineAt(to);
        return { startLineNumber: start.number, startColumn: from - start.from + 1, endLineNumber: end.number, endColumn: to - end.from + 1 };
      },
      getPosition: () => {
        const head = view.state.selection.main.head;
        const line = view.state.doc.lineAt(head);
        return { lineNumber: line.number, column: head - line.from + 1 };
      },
      getModel: () => ({
        uri: { path: `/${props.documentId}` },
        getValueInRange: (range) => { const { from, to } = sourceRange(view.state.doc, range); return view.state.sliceDoc(from, to); },
        getLineCount: () => view.state.doc.lines,
        getLineMaxColumn: (line) => view.state.doc.line(line).length + 1,
        getEOL: () => view.state.lineBreak,
      }),
      getAction: (id) => {
        if (id === "editor.action.startFindReplaceAction" && view.state.readOnly) return null;
        const commands: Record<string, (editor: EditorView) => boolean> = {
          "actions.find": openMarkdownFind, "editor.action.startFindReplaceAction": openMarkdownReplace,
          "editor.action.nextMatchFindAction": findNext, "editor.action.previousMatchFindAction": findPrevious,
          "editor.action.gotoLine": gotoLine, undo, redo,
        };
        return commands[id] ? { run: () => { commands[id](view); } } : null;
      },
      focus: () => view.focus(),
      saveViewState: () => {
        const position = (offset: number) => {
          const line = view.state.doc.lineAt(offset);
          return { lineNumber: line.number, column: offset - line.from + 1 };
        };
        return { anchor: position(view.state.selection.main.anchor), head: position(view.state.selection.main.head), scrollTop: view.scrollDOM.scrollTop, scrollLeft: view.scrollDOM.scrollLeft };
      },
      restoreViewState: (saved) => {
        const reading = saved as { anchor: { lineNumber: number; column: number }; head: { lineNumber: number; column: number }; scrollTop: number; scrollLeft: number };
        view.dispatch({ selection: EditorSelection.range(sourceOffset(view.state.doc, reading.anchor.lineNumber, reading.anchor.column), sourceOffset(view.state.doc, reading.head.lineNumber, reading.head.column)) });
        view.scrollDOM.scrollTop = reading.scrollTop;
        view.scrollDOM.scrollLeft = reading.scrollLeft;
      },
      executeEdits: (_source, edits) => {
        if (view.state.readOnly) return false;
        const eol = edits.find((edit) => edit.eol)?.eol;
        const changes = edits.map((edit) => ({ ...sourceRange(view.state.doc, edit.range), insert: Text.of(edit.text.split(/\r\n|\r|\n/)) }));
        view.dispatch({ changes, effects: eol && eol !== view.state.lineBreak ? sourceEolChanged.of(eol) : [], annotations: isolateHistory.of("full") });
        return true;
      },
      setPosition: ({ lineNumber, column }) => view.dispatch({ selection: EditorSelection.cursor(sourceOffset(view.state.doc, lineNumber, column)) }),
      setSelection: (range) => view.dispatch({ selection: EditorSelection.range(
        sourceOffset(view.state.doc, range.startLineNumber, range.startColumn),
        sourceOffset(view.state.doc, range.endLineNumber, range.endColumn),
      ) }),
      revealLineInCenter: (line) => scroll(line),
      revealPositionInCenter: ({ lineNumber, column }) => scroll(lineNumber, column),
      createDecorationsCollection: (items) => {
        const owner = ++decorationOwnerSeq.current;
        const set = (decorations: unknown[]) => {
          if (viewRef.current === view) {
            view.dispatch({ effects: reviewChanged.of({ owner, decorations: decorations as ReviewDecoration[] }) });
          }
        };
        set(items);
        return { set, clear: () => { if (viewRef.current === view) set([]); } };
      },
      onDidChangeCursorPosition: (handler) => {
        positionListeners.add(handler);
        return { dispose: () => { positionListeners.delete(handler); } };
      },
      onDidChangeCursorSelection: (handler) => {
        selectionListeners.add(handler);
        return { dispose: () => { selectionListeners.delete(handler); } };
      },
      onDidChangeModelContent: (handler) => {
        contentListeners.add(handler);
        return { dispose: () => { contentListeners.delete(handler); } };
      },
      onDidScrollChange: (handler) => {
        view.scrollDOM.addEventListener("scroll", handler);
        const dispose = () => view.scrollDOM.removeEventListener("scroll", handler);
        disposeListeners.add(dispose);
        return { dispose };
      },
      onDidChangeModel: () => ({ dispose: () => {} }),
      onDidDispose: (handler) => {
        disposeListeners.add(handler);
        return { dispose: () => { disposeListeners.delete(handler); } };
      },
    };
    handleRef.current = handle;
    if (props.bufferTransactions?.length && applyBufferTransactionsToView(view, handle, props.bufferTransactions)) {
      props.onConsumeBufferTransactions?.();
    }
    propsRef.current.onMount(handle);
    const bindings = view.state.facet(keymap).flat();
    const platform = navigator.platform.startsWith("Mac") ? "mac" : navigator.platform.startsWith("Win") ? "win" : "linux";
    const actionShortcuts: Partial<Record<EditorAction, string>> = {};
    for (const [action, command] of [["gotoLine", gotoLine], ["replace", openMarkdownReplace]] as const) {
      const binding = bindings.find((binding) => binding.run === command);
      const key = binding?.[platform] || binding?.key;
      actionShortcuts[action] = key ? formatShortcutForDisplay(key.split(" ").map((chord) => chord.split("-")
        .map((token) => token.length === 1 ? token.toUpperCase() : token).join("+")).join(" ")) : "";
    }
    propsRef.current.onActionShortcuts?.(actionShortcuts);
    notifyPosition(view);
    return () => {
      props.onActionShortcuts?.(null);
      props.sessions.set(props.documentId, { state: view.state, scrollTop: view.scrollDOM.scrollTop, liveConfig: liveConfig.current, editConfig: editConfig.current, wrapConfig: wrapConfig.current, eventConfig: eventConfig.current, lineConfig: lineConfig.current, languageConfig: languageConfig.current, indentConfig: indentConfig.current, searchLanguage: searchLanguage.current });
      viewRef.current = null;
      handleRef.current = null;
      for (const listener of [...disposeListeners]) listener();
      positionListeners.clear();
      selectionListeners.clear();
      contentListeners.clear();
      disposeListeners.clear();
      view.destroy();
    };
  }, [props.documentId]);

  useEffect(() => {
    const view = viewRef.current;
    const handle = handleRef.current;
    if (!view || !handle || !props.bufferTransactions?.length) return;
    if (applyBufferTransactionsToView(view, handle, props.bufferTransactions)) {
      propsRef.current.onConsumeBufferTransactions?.();
    }
  }, [props.bufferTransactions]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (props.bufferTransactions?.length && handleRef.current
      && applyBufferTransactionsToView(view, handleRef.current, props.bufferTransactions)) {
      propsRef.current.onConsumeBufferTransactions?.();
    }
    if (view.state.sliceDoc() !== props.value) view.dispatch(externalSourceUpdate(view.state, props.value, lineConfig.current));
  }, [props.value]);
  useEffect(() => {
    viewRef.current!.dispatch({ effects: [liveConfig.current.reconfigure(liveMarkdown(props, tr)), languageConfig.current.reconfigure(languageExtensions())] });
  }, [props.components, props.resolveUrl, props.urlTransform, props.scopeId, props.readOnly, tr]);
  useEffect(() => {
    viewRef.current!.dispatch({ effects: editConfig.current.reconfigure([EditorState.readOnly.of(props.readOnly), EditorView.editable.of(!props.readOnly)]) });
  }, [props.readOnly]);
  useEffect(() => {
    viewRef.current!.dispatch({ effects: wrapConfig.current.reconfigure(props.wordWrap === false ? [] : EditorView.lineWrapping) });
  }, [props.wordWrap]);
  useEffect(() => {
    viewRef.current!.dispatch({ effects: indentConfig.current.reconfigure(indentExtensions()) });
  }, [props.tabSize, props.insertSpaces]);

  useLayoutEffect(() => {
    // Typography changes only require measuring this view; its document and
    // history stay in their existing state and compartments.
    viewRef.current?.requestMeasure();
  }, [props.textScale, props.codeFontSize, props.fonts]);
  useEffect(() => {
    const measure = () => viewRef.current?.requestMeasure();
    window.addEventListener(THEME_FONTS_READY, measure);
    document.fonts?.addEventListener?.("loadingdone", measure);
    return () => {
      window.removeEventListener(THEME_FONTS_READY, measure);
      document.fonts?.removeEventListener?.("loadingdone", measure);
    };
  }, []);

  return <div ref={hostRef} className="live-markdown-editor flex-1 min-h-0" style={{
    "--live-md-font-size": `${Number((14 * props.textScale).toFixed(12))}px`,
    "--live-md-code-font-size": props.codeFontSize === undefined ? undefined : `${props.codeFontSize}px`,
  } as React.CSSProperties} />;
};
