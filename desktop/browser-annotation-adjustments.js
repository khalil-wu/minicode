"use strict";

// Codex 49173 browser-page-preload 5038 (designEditorState) and
// webview 446058 zi5V.Pi. Keep the editor declaration order in the note.
const PROPERTIES = [
  "color", "background-color", "font-size", "font-family", "font-weight",
  "border-radius", "border-color", "border-width", "padding-top", "padding-right",
  "padding-bottom", "padding-left", "margin-top", "margin-right", "margin-bottom",
  "margin-left", "width", "height", "opacity",
];

// Called only inside the picker's isolated world, on the element selected
// by the trusted pointer event. Never re-resolve a selector on a newer DOM.
function rememberTarget(element, id) {
  window.__minicodeAdjustmentTarget = { id, element: new WeakRef(element) };
}

// Serialized into the same isolated world as rememberTarget. No bridge,
// network operations, form values, guest events, or page-supplied scripts.
function adjustTarget({ action, id, url, properties, edits }) {
  const states = window.__minicodeAdjustmentStates ??= new Map();
  const targets = window.__minicodeBoundTargets ??= new Map();
  if (action === "bind") {
    const candidate = window.__minicodeAdjustmentTarget;
    if (location.href !== url || candidate?.id !== id) return false;
    targets.set(id, candidate.element);
    delete window.__minicodeAdjustmentTarget;
    return true;
  }
  if (action === "remove") targets.delete(id);
  let state = states.get(id);
  if (!state && action === "inspect" && location.href === url) {
    const element = targets.get(id)?.deref();
    if (!element?.isConnected || element.ownerDocument !== document) return null;
    const root = element.getRootNode();
    if (!(root instanceof Document || root instanceof ShadowRoot)) return null;
    const computed = getComputedStyle(element);
    const declarations = properties.map(property => ({
      property, previousValue: computed.getPropertyValue(property).slice(0, 256),
    }));
    const node = element.firstChild;
    const text = element instanceof HTMLElement && !element.isContentEditable
      && !element.matches("script,style,textarea,select,option,noscript,iframe,input,template")
      && node instanceof Text && !node.nextSibling && node.data.length <= 4096 ? node : null;
    // Several comments may target the same text node. Removing the first
    // one must not make its stale text the next comment's rollback value.
    const textState = text && (Array.from(states.values()).find(item => item.node === text)?.textState
      ?? { original: text.data, applied: text.data, changes: new Map() });
    state = {
      element, root, node: text, textState, attribute: "data-minicode-tweak-" + Math.random().toString(36).slice(2),
      initial: { elementTagName: element.localName, declarations, ...(text ? { text: text.data } : {}) },
    };
    states.set(id, state);
  }
  if (!state) return null;
  const { element, root, attribute, node, textState, initial } = state;
  const clearStyle = () => {
    if (!state.sheet) return;
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter(sheet => sheet !== state.sheet);
    if (element.ownerDocument === document && element.getAttribute(attribute) === "") element.removeAttribute(attribute);
    state.sheet = null;
  };
  const canWriteText = node && node.parentNode === element && node.data === textState.applied
    && element.ownerDocument === document && element.getRootNode() === root && !element.isContentEditable;
  function setText(value) {
    if (!textState) return;
    if (value === undefined) {
      if (!textState.changes.delete(id)) return;
    } else textState.changes.set(id, value);
    const next = Array.from(textState.changes.values()).at(-1) ?? textState.original;
    if (canWriteText && node.data !== next) node.data = textState.applied = next;
  }
  const clear = action === "remove" || action === "hide";
  if (clear) {
    clearStyle();
    setText(undefined);
    if (action === "remove") states.delete(id);
    return true;
  }
  if (location.href !== url || !element.isConnected || element.ownerDocument !== document
    || element.getRootNode() !== root) return null;
  if (action === "inspect") return initial;
  if (action !== "preview" || (edits.text && !canWriteText)) return null;
  if (edits.declarations.some(({ property, value }) => !CSS.supports(property, value))) return false;
  if (edits.declarations.length) {
    if (!state.sheet) {
      if (element.hasAttribute(attribute)) return null;
      state.sheet = new CSSStyleSheet();
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, state.sheet];
      element.setAttribute(attribute, "");
    }
    const rules = edits.declarations.map(({ property, value }) => property + ":" + value + " !important;").join("");
    state.sheet.replaceSync("[" + attribute + "]{" + rules + "}");
  } else clearStyle();
  setText(edits.text?.value);
  return true;
}

function normalizeEdits(initial, values, sanitize) {
  if (!initial || !values || typeof values !== "object" || Array.isArray(values)) return null;
  const declarations = [];
  for (const [property, value] of Object.entries(values)) {
    if (property === "text") {
      if (typeof initial.text !== "string" || typeof value !== "string" || value.length > 4096) return null;
    } else if (!PROPERTIES.includes(property) || !sanitize(value) || /[\\/*!@<>]|(?:var|attr|env)\s*\(/i.test(value)) return null;
  }
  for (const { property, previousValue } of initial.declarations) {
    if (!Object.hasOwn(values, property)) continue;
    const value = values[property].trim();
    if (value !== previousValue) declarations.push({ property, previousValue, value });
  }
  const text = Object.hasOwn(values, "text") && initial.text !== values.text
    ? { previousValue: initial.text, value: values.text } : null;
  return { declarations, ...(text ? { text } : {}) };
}

// 49173 446058.9c86ee8e7d eF. This is the body used by both the batch
// attachment and direct submit, independent of the optional comment.
function changeBody(body, change) {
  if (!change) return body;
  const lines = [change.text && "text: " + change.text.previousValue + " -> " + change.text.value,
    ...change.declarations.map(item => item.property + ": " + item.previousValue + " -> " + item.value),
  ].filter(Boolean).join("\n");
  return !body.trim() ? lines : !lines ? body : body.trim() + "\n" + lines;
}

function createCommentAdjustments(world, sanitize) {
  const candidates = new WeakMap();
  const targets = new WeakMap();
  const execute = (entry, state, action, edits) => {
    const contents = entry.view?.webContents;
    if (!contents || contents.isDestroyed()) return Promise.resolve(null);
    const request = { action, id: state.id, url: state.url, edits, properties: action === "inspect" ? PROPERTIES : undefined };
    // Install once on the first picked target. Scrubbing a numeric label
    // should transfer a small data update, not a new script every frame.
    const install = action === "bind" ? "window.__minicodeAdjustTarget ??= (" + adjustTarget + ");" : "";
    const code = install + "window.__minicodeAdjustTarget?.(" + JSON.stringify(request) + ") ?? null";
    return contents.executeJavaScriptInIsolatedWorld(world, [{ code }], false).catch(() => null);
  };
  function picked(entry, id, anchor) {
    candidates.delete(entry);
    if (anchor?.selector && anchor.viewportPoint) candidates.set(entry, {
      id, url: entry.view.webContents.getURL(), owner: entry.ownershipVersion,
      document: entry.documentVersion, anchor, revision: 0,
    });
  }
  function bind(entry, session) {
    const state = candidates.get(entry);
    const anchor = session.primaryAnchor;
    if (!state || state.url !== session.url || state.document !== entry.documentVersion
      || state.owner !== entry.ownershipVersion || state.anchor.selector !== anchor.selector
      || state.anchor.viewportPoint.x !== anchor.viewportPoint?.x
      || state.anchor.viewportPoint.y !== anchor.viewportPoint?.y) return;
    candidates.delete(entry);
    if (!session.additionalAnchors.length) {
      targets.set(session, state);
      void execute(entry, state, "bind");
    }
  }
  function resume(comment, session) {
    const state = targets.get(comment);
    if (state) targets.set(session, state);
  }
  function describe(session) {
    const state = targets.get(session);
    return { adjustable: !!state, ...(state?.initial && {
      adjustments: { ...state.initial, edits: state.edits, revision: state.revision },
    }) };
  }
  async function update(entry, session, payload, current) {
    const state = targets.get(session);
    if (!state || session.additionalAnchors.length || state.document !== entry.documentVersion
      || state.url !== payload.expectedUrl || !current()) return null;
    if (!state.initial) {
      if (payload.action !== "inspect-comment") return null;
      const initial = await execute(entry, state, "inspect");
      if (!initial || !current() || targets.get(session) !== state) return null;
      state.initial = initial;
    }
    if (payload.action === "preview-comment") {
      const edits = normalizeEdits(state.initial, payload.values, sanitize);
      const revision = payload.revision;
      if (!edits || !Number.isSafeInteger(revision) || revision <= state.revision) return null;
      state.revision = revision;
      state.pending = true;
      const result = await execute(entry, state, "preview", edits);
      if (state.revision !== revision || targets.get(session) !== state) return null;
      state.pending = false;
      if (!current()) {
        void execute(entry, state, state.edits ? "preview" : "hide", state.edits);
        return null;
      }
      if (result === false) return { invalid: true };
      if (!result) return null;
      state.edits = edits;
    }
    return describe(session).adjustments;
  }
  function ready(session, payload) {
    const state = targets.get(session);
    return !state || (!state.pending && (!state.edits || state.revision === payload.designRevision));
  }
  function prepare(session, body) {
    const state = targets.get(session);
    const edits = state?.edits;
    if (!edits || !(edits.declarations.length || edits.text)) return {};
    const designChange = { ...edits, comment: body, selector: session.primaryAnchor.selector,
      elementTagName: state.initial.elementTagName };
    return { text: changeBody(body, designChange), designChange };
  }
  function commit(entry, session, comment) {
    const state = targets.get(session);
    if (!state) return;
    targets.delete(session);
    if (!comment) {
      void execute(entry, state, "remove");
      return;
    }
    state.saved = true;
    state.committed = comment.designChange ? state.edits : undefined;
    targets.set(comment, state);
  }
  function release(entry, record, restoring = false) {
    const state = targets.get(record);
    if (!state) return;
    targets.delete(record);
    state.revision++;
    state.pending = false;
    if (restoring && state.saved) {
      state.edits = state.committed;
      void execute(entry, state, state.committed ? "preview" : "hide", state.committed);
    } else {
      void execute(entry, state, "remove");
    }
  }
  function unlink(entry, saved, editing) {
    const state = targets.get(saved);
    if (state && targets.get(editing) === state) {
      targets.delete(saved);
      state.saved = false;
      state.committed = undefined;
    } else release(entry, saved);
  }
  function showOriginal(entry, pressed) {
    for (const comment of entry.savedComments.values()) {
      const state = targets.get(comment);
      if (state?.committed && comment.url === entry.view.webContents.getURL()) {
        void execute(entry, state, pressed ? "hide" : "preview", state.committed);
      }
    }
  }
  function navigate(entry, url) {
    candidates.delete(entry);
    const all = new Set([...entry.savedComments.values(), ...entry.commentOverlaySessions.values()].map(item => targets.get(item)));
    for (const state of all) {
      if (state?.edits) void execute(entry, state, state.url === url ? "preview" : "hide", state.edits);
    }
  }
  function clear(entry) {
    candidates.delete(entry);
    for (const record of entry.commentOverlaySessions?.values() || []) release(entry, record);
    for (const record of entry.savedComments?.values() || []) release(entry, record);
  }
  return { picked, bind, resume, describe, update, ready, prepare, commit, release, unlink, showOriginal, navigate, clear };
}

module.exports = { createCommentAdjustments, rememberTarget };
