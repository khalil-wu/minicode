import { getSearchQuery, openSearchPanel } from "@codemirror/search";
import { EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import type { Translate, TranslationKey } from "../i18n";

let resultId = 0;
let panelId = 0;
export const MAX_MARKDOWN_SEARCH_MATCH_COUNT = 999;
const revealReplace = StateEffect.define<boolean>();
export const markdownSearchPanelState = StateField.define<boolean>({
  create: () => false,
  update: (expanded, transaction) => transaction.effects.reduce((value, effect) => effect.is(revealReplace) ? effect.value : value, expanded),
});

export type MarkdownSearchLanguage = { current: Translate };
const phraseExtensions = new WeakMap<MarkdownSearchLanguage, Extension>();

export function markdownSearchPhrases(language: MarkdownSearchLanguage) {
  const cached = phraseExtensions.get(language);
  if (cached) return cached;
  const keys: Record<string, TranslationKey> = {
    Find: "查找", Replace: "替换",
    next: "下一个匹配项", previous: "上一个匹配项", all: "选择所有匹配项",
    "match case": "区分大小写", regexp: "正则表达式", "by word": "全词匹配",
    replace: "替换", "replace all": "全部替换", close: "关闭搜索",
    "current match": "当前匹配项", "on line": "所在行",
    "Toggle Replace": "查找并替换", "Find / Replace": "查找并替换",
  };
  const phrases: Record<string, string> = {};
  // EditorView redraws all DOM when the phrases facet changes. Resolve its
  // read-only values through this session's current translator so the facet
  // stays stable while an open panel keeps focus and uncommitted input.
  for (const [phrase, key] of Object.entries(keys)) {
    Object.defineProperty(phrases, phrase, { enumerable: true, get: () => language.current(key) });
  }
  Object.defineProperty(phrases, "replaced $ matches", {
    enumerable: true, get: () => language.current("已替换 {count} 个匹配项", { count: "$" }),
  });
  const extension = EditorState.phrases.of(phrases);
  phraseExtensions.set(language, extension);
  return extension;
}

function localizeSearchPanel(view: EditorView, panel: HTMLElement) {
  // The default SearchPanel only translates in its constructor. Update its
  // existing text nodes after reconfiguration, keeping inputs and focus intact.
  for (const [name, phrase] of [["search", "Find"], ["replace", "Replace"]]) {
    const field = panel.querySelector<HTMLInputElement>(`input[name="${name}"]`), text = view.state.phrase(phrase);
    if (field) {
      if (field.placeholder !== text) field.placeholder = text;
      if (field.getAttribute("aria-label") !== text) field.setAttribute("aria-label", text);
    }
  }
  panel.setAttribute("aria-label", view.state.phrase("Find / Replace"));
  for (const [name, phrase] of [["next", "next"], ["prev", "previous"], ["select", "all"], ["replace", "replace"], ["replaceAll", "replace all"], ["close", "close"], ["toggleReplace", "Toggle Replace"]]) {
    const button = panel.querySelector<HTMLButtonElement>(`button[name="${name}"]`), text = view.state.phrase(phrase);
    if (!button) continue;
    const label = button.querySelector<HTMLElement>(".live-md-control-label");
    if (label && label.textContent !== text) label.textContent = text;
    else if (!label && button.textContent !== text) button.textContent = text;
    if (button.getAttribute("aria-label") !== text) button.setAttribute("aria-label", text);
    if (button.title !== text) button.title = text;
  }
  for (const [name, phrase] of [["case", "match case"], ["re", "regexp"], ["word", "by word"]]) {
    const field = panel.querySelector<HTMLInputElement>(`input[name="${name}"]`), label = field?.closest("label"), text = view.state.phrase(phrase);
    const content = label?.querySelector(".live-md-control-label") ?? label?.lastChild;
    if (content && content.textContent !== text) content.textContent = text;
    if (field && field.getAttribute("aria-label") !== text) field.setAttribute("aria-label", text);
    if (label && label.title !== text) label.title = text;
  }
  const close = panel.querySelector<HTMLButtonElement>('button[name="close"]'), closeLabel = view.state.phrase("close");
  if (close && close.getAttribute("aria-label") !== closeLabel) close.setAttribute("aria-label", closeLabel);
}

function iconControl(button: HTMLButtonElement, icon: string) {
  button.classList.add("live-md-icon-button");
  const glyph = document.createElement("span");
  glyph.className = `codicon codicon-${icon}`;
  glyph.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "live-md-control-label";
  label.textContent = button.textContent;
  button.replaceChildren(glyph, label);
}

/** Reshape the library-owned panel, keeping its original inputs and command listeners. */
function layoutSearchPanel(view: EditorView) {
  const panel = view.dom.querySelector<HTMLElement>(".cm-search");
  if (!panel) return;
  if (!panel.classList.contains("live-md-find-widget")) {
    const focused = panel.contains(document.activeElement) ? document.activeElement as HTMLInputElement | HTMLButtonElement : null;
    const selection = focused instanceof HTMLInputElement ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] as const : null;
    const search = panel.querySelector<HTMLInputElement>('input[name="search"]');
    if (!search) return;
    const part = (className: string) => { const element = document.createElement("div"); element.className = className; return element; };
    const find = part("live-md-find-part"), input = part("live-md-find-input"), options = part("live-md-find-options"), actions = part("live-md-find-actions");
    input.append(search);
    for (const [name, icon] of [["case", "case-sensitive"], ["word", "whole-word"], ["re", "regex"]]) {
      const field = panel.querySelector<HTMLInputElement>(`input[name="${name}"]`), label = field?.closest("label");
      if (!field || !label) continue;
      const text = label.textContent;
      const glyph = document.createElement("span"); glyph.className = `codicon codicon-${icon}`; glyph.setAttribute("aria-hidden", "true");
      const content = document.createElement("span"); content.className = "live-md-control-label"; content.textContent = text;
      label.classList.add("live-md-find-option"); label.replaceChildren(field, glyph, content); options.append(label);
    }
    input.append(options); find.append(input, actions);
    for (const [name, icon] of [["prev", "arrow-up"], ["next", "arrow-down"], ["select", "selection"], ["close", "close"]]) {
      const button = panel.querySelector<HTMLButtonElement>(`button[name="${name}"]`);
      if (button) { iconControl(button, icon); actions.append(button); }
    }
    const replace = part("live-md-replace-part"), replacement = panel.querySelector<HTMLInputElement>('input[name="replace"]'), replaceActions = part("live-md-replace-actions");
    replace.id = `live-md-replace-${++panelId}`;
    if (replacement) replace.append(replacement);
    for (const [name, icon] of [["replace", "replace"], ["replaceAll", "replace-all"]]) {
      const button = panel.querySelector<HTMLButtonElement>(`button[name="${name}"]`);
      if (button) { iconControl(button, icon); replaceActions.append(button); }
    }
    replace.append(replaceActions);
    const children: HTMLElement[] = [];
    if (replacement) {
      const toggle = document.createElement("button"); toggle.type = "button"; toggle.name = "toggleReplace";
      toggle.className = "live-md-toggle-replace"; toggle.setAttribute("aria-controls", replace.id); iconControl(toggle, "chevron-right");
      toggle.addEventListener("click", () => view.dispatch({ effects: revealReplace.of(!view.state.field(markdownSearchPanelState)) }));
      children.push(toggle);
    }
    panel.replaceChildren(...children, find, replace); panel.classList.add("live-md-find-widget"); panel.setAttribute("role", "dialog");
    if (focused) queueMicrotask(() => {
      if (!focused.isConnected || (document.activeElement !== document.body && document.activeElement !== focused)) return;
      focused.focus();
      if (selection && focused instanceof HTMLInputElement && selection[0] !== null && selection[1] !== null) focused.setSelectionRange(selection[0], selection[1], selection[2] ?? undefined);
    });
  }
  const expanded = view.state.field(markdownSearchPanelState, false) === true && !view.state.readOnly;
  const replace = panel.querySelector<HTMLElement>(".live-md-replace-part");
  if (replace) {
    if (!expanded && replace.contains(document.activeElement)) queueMicrotask(() => {
      if (replace.hidden && panel.isConnected) panel.querySelector<HTMLInputElement>('input[name="search"]')?.focus();
    });
    replace.hidden = !expanded;
  }
  const toggle = panel.querySelector<HTMLButtonElement>('button[name="toggleReplace"]');
  if (toggle) {
    toggle.hidden = view.state.readOnly;
    toggle.setAttribute("aria-expanded", String(expanded));
    const glyph = toggle.querySelector(".codicon");
    if (glyph) glyph.className = `codicon codicon-chevron-${expanded ? "down" : "right"}`;
  }
  localizeSearchPanel(view, panel);
}

export function openMarkdownFind(view: EditorView): boolean {
  const opened = openSearchPanel(view);
  layoutSearchPanel(view);
  view.dom.querySelector<HTMLInputElement>('.cm-search input[name="search"]')?.focus();
  return opened;
}

/** Extend CodeMirror's existing panel without replacing its query, commands or inputs. */
export function markdownSearchFeedback(tr: Translate) {
  return ViewPlugin.fromClass(class {
    private disposed = false;
    private panel: HTMLElement | null = null;
    private searchField: HTMLInputElement | null = null;
    private results: HTMLElement | null = null;

    constructor(readonly view: EditorView) { layoutSearchPanel(view); this.schedule(); }
    update() { layoutSearchPanel(this.view); this.schedule(); }

    private schedule() {
      this.view.requestMeasure({
        key: this,
        // Panels mount during view updates. The measure phase sees the actual
        // default panel after that update, including a restored search session.
        read: (view) => {
          const panel = view.dom.querySelector<HTMLElement>(".cm-search");
          const field = panel?.querySelector<HTMLInputElement>('input[name="search"]');
          if (!panel || !field) return null;
          const query = getSearchQuery(view.state), selected = view.state.selection.main;
          let total = 0, current = 0, capped = false;
          if (query.valid) {
            const cursor = query.getCursor(view.state);
            for (let match = cursor.next(); !match.done; match = cursor.next()) {
              if (total >= MAX_MARKDOWN_SEARCH_MATCH_COUNT) {
                capped = true;
                break;
              }
              total += 1;
              if (match.value.from === selected.from && match.value.to === selected.to) current = total;
            }
          }
          return { panel, field, query, total, current, capped, readOnly: view.state.readOnly };
        },
        write: (match) => {
          if (this.disposed || !match || !match.panel.isConnected) return;
          layoutSearchPanel(this.view);
          if (this.panel !== match.panel) {
            this.release();
            this.panel = match.panel;
            this.searchField = match.field;
            const results = this.results = document.createElement("span");
            results.id = `live-md-find-results-${++resultId}`;
            results.className = "live-md-find-results";
            results.setAttribute("role", "status");
            results.setAttribute("aria-live", "polite");
            results.setAttribute("aria-atomic", "true");
            match.panel.querySelector(".live-md-find-actions")!.prepend(results);
            match.field.setAttribute("aria-describedby", [...new Set([
              ...(match.field.getAttribute("aria-describedby")?.split(/\s+/).filter(Boolean) ?? []), results.id,
            ])].join(" "));
          }
          const noResults = match.query.valid && match.total === 0;
          const totalDisplay = match.capped ? `${MAX_MARKDOWN_SEARCH_MATCH_COUNT}+` : String(match.total);
          const label = !match.query.valid ? "" : noResults ? tr("没有匹配项。") : `${match.current || "?"}/${totalDisplay}`;
          if (this.results!.textContent !== label) this.results!.textContent = label;
          this.results!.setAttribute("aria-label", match.total
            ? tr("{active} 个结果，共 {matches} 个结果", { active: match.current || "?", matches: totalDisplay }) : label);
          match.panel.classList.toggle("live-md-search-no-results", noResults);
          for (const name of ["next", "prev", "select"]) {
            const button = match.panel.querySelector<HTMLButtonElement>(`button[name="${name}"]`);
            if (button) button.disabled = match.total === 0;
          }
          for (const name of ["replace", "replaceAll"]) {
            const button = match.panel.querySelector<HTMLButtonElement>(`button[name="${name}"]`);
            if (button) button.disabled = match.readOnly || !match.query.valid || match.total === 0;
          }
        },
      });
    }

    private release() {
      if (this.searchField && this.results) {
        const descriptions = this.searchField.getAttribute("aria-describedby")?.split(/\s+/).filter(id => id && id !== this.results!.id) ?? [];
        if (descriptions.length) this.searchField.setAttribute("aria-describedby", descriptions.join(" "));
        else this.searchField.removeAttribute("aria-describedby");
      }
      this.results?.remove();
      this.panel?.classList.remove("live-md-search-no-results");
      for (const button of this.panel?.querySelectorAll<HTMLButtonElement>('button[name="next"],button[name="prev"],button[name="select"],button[name="replace"],button[name="replaceAll"]') ?? []) button.disabled = false;
      this.panel = null; this.searchField = null; this.results = null;
    }

    destroy() { this.disposed = true; this.release(); }
  });
}

/** Preserve default selection seeding; choose the replacement field only with a query. */
export function openMarkdownReplace(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  const singleLineSeed = to > from && to - from <= 100 && view.state.doc.lineAt(from).number === view.state.doc.lineAt(to).number;
  const focusReplace = singleLineSeed || getSearchQuery(view.state).valid;
  view.dispatch({ effects: revealReplace.of(true) });
  openMarkdownFind(view);
  const field = view.dom.querySelector<HTMLInputElement>(`.cm-search input[name="${focusReplace ? "replace" : "search"}"]`);
  field?.focus(); field?.select();
  return true;
}
