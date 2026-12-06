/* Exact local callbacks + exact installed editor methods, with installed ProseMirror and fixture views. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const requireFrontend = createRequire(path.join(root, 'frontend/package.json'));
const ts = requireFrontend('typescript');
const { EditorState, TextSelection } = requireFrontend('prosemirror-state');
const { history, undo, undoDepth } = requireFrontend('prosemirror-history');
const hashes = {}, cache = new Map();
const transpile = source => ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
function read(relative) {
  const source = fs.readFileSync(path.join(root, relative), 'utf8');
  hashes[relative] = crypto.createHash('sha256').update(source).digest('hex');
  return source;
}
function ast(source, filename = 'source.tsx') {
  return ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, filename.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}
function find(tree, predicate) {
  let result;
  function visit(node) { if (predicate(node)) result = node; ts.forEachChild(node, visit); }
  visit(tree); assert.ok(result); return result;
}
function extract(relative, name) {
  const tree = ast(read(relative));
  return find(tree, node => (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node))
    && node.name.getText(tree) === name).initializer.getText(tree);
}
function load(relative) {
  if (cache.has(relative)) return cache.get(relative);
  const exports = {}; cache.set(relative, exports);
  vm.runInNewContext(transpile(read(relative)), { exports, URL,
    require(id) {
      return id.startsWith('.') ? load(path.posix.normalize(path.posix.join(path.posix.dirname(relative), id)) + '.ts') : requireFrontend(id);
    },
  });
  return exports;
}
const rich = load('frontend/src.v2/composer/rich-composer-document.ts');
const schema = rich.richComposerSchema;
function fixture() {
  const plugin = history();
  const view = { state: EditorState.create({ schema, plugins: [plugin] }), composing: false,
    dispatch(transaction) { this.state = this.state.apply(transaction); },
    updateState(state) { this.state = state; }, focus() {}, setProps() {},
  };
  view.dispatch(view.state.tr.insertText('left right').setTime(Date.now() - 2000));
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6)));
  return { view, plugin };
}
const localSources = {
  onInsertText: extract('frontend/src.v2/composer/Composer.tsx', 'onInsertText'),
  setDraft: extract('frontend/src.v2/stores/composer-slice.ts', 'setDraft'),
  synchronizeView: extract('frontend/src.v2/composer/RichComposerEditor.tsx', 'synchronizeView'),
};
function localCase() {
  const { view, plugin } = fixture();
  const before = { text: view.state.doc.textContent, cursor: view.state.selection.from, undoDepth: undoDepth(view.state) };
  let state = { draft: before.text, richDraft: rich.richDocumentState(view.state.doc, true) };
  const exports = {};
  const props = { value: state.draft, document: state.richDraft, plainTextMode: true, references: [] };
  const latest = { current: props };
  vm.runInNewContext(transpile(Object.entries(localSources).map(([key, value]) => `export const ${key}=${value};`).join('\n')), {
    exports, set(update) { state = { ...state, ...update(state) }; },
    useAppStore: { getState: () => state }, inputSelectionRef: { current: { start: 5, end: 5 } },
    inputHandleRef: { current: view }, queueMicrotask,
    viewRef: { current: view }, latest, committed: { current: state.draft }, committedDocument: { current: state.richDraft },
    composing: { current: false }, plainTextMode: { current: true }, sourceRichRef: { current: null },
    renderedProps: { current: props }, previousReferences: { current: [] }, editorHistory: { current: plugin },
    schema, EditorState, TextSelection, restoreComposerDocument: rich.restoreComposerDocument,
    documentPosition: rich.documentPosition, composerReferenceKey: () => { throw Error('No references in fixture'); },
    plugins: (_placeholder, _plain, editorHistory) => [editorHistory], publishContextSuggestion() {},
  });
  state.setDraft = exports.setDraft;
  exports.onInsertText({ detail: { text: 'RESTORED' }, preventDefault() {} });
  latest.current = { ...props, value: state.draft, document: state.richDraft };
  exports.synchronizeView();
  const after = { text: view.state.doc.textContent, cursor: view.state.selection.from, undoDepth: undoDepth(view.state) };
  const canUndo = undo(view.state, transaction => view.dispatch(transaction));
  return { before, after, canUndo, textAfterUndo: view.state.doc.textContent };
}

const archive = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
let entry = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)));
const member = 'webview/assets/async/579325.881a87c015.js';
for (const part of member.split('/')) entry = entry.files[part];
const start = 8 + archive.readUInt32LE(4) + Number(entry.offset);
const bytes = archive.subarray(start, start + entry.size), source = bytes.toString('utf8');
const tree = ast(source, 'reference.ts');
const methods = ['createTextInsertionTransaction', 'insertRestoredPastedTextAtSelection'].map(name =>
  find(tree, node => ts.isMethodDeclaration(node) && node.name.getText(tree) === name));
const Reference = vm.runInNewContext(`(class {${methods.map(node => node.getText(tree)).join('\n')}})`, {
  u: { $t: EditorState, U3: TextSelection },
});
function referenceCase() {
  const { view } = fixture(), editor = new Reference();
  editor.view = view; editor.plainTextMode = true;
  const before = { text: view.state.doc.textContent, cursor: view.state.selection.from, undoDepth: undoDepth(view.state) };
  editor.insertRestoredPastedTextAtSelection('RESTORED');
  const after = { text: view.state.doc.textContent, cursor: view.state.selection.from, undoDepth: undoDepth(view.state) };
  const canUndo = undo(view.state, transaction => view.dispatch(transaction));
  return { before, after, canUndo, textAfterUndo: view.state.doc.textContent };
}
const local = localCase(), reference = referenceCase();
assert.equal(local.after.text, reference.after.text);
assert.equal(local.before.undoDepth, 1);
assert.equal(local.after.undoDepth, 0);
assert.equal(local.canUndo, false);
assert.ok(reference.after.undoDepth > 0);
assert.equal(reference.canUndo, true);
assert.equal(local.after.cursor, 19);
assert.equal(reference.after.cursor, 14);
process.stdout.write(JSON.stringify({
  boundary: 'Exact local insertion/store/synchronize callbacks and exact installed reference editor methods run with installed ProseMirror state/history and fixture views. Both plain-mode editors begin with the same typed text and caret; the initial typing transaction is dated two seconds earlier, owner unchanged. Local plugin factory is reduced to the actual history plugin under test; React/render/clipboard/file/network/model/user data are not used. Reference restore uses its actual plain-mode branch. This is not a mounted UI test.',
  source_sha256: hashes, local, reference: { member,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    method_ranges: methods.map(node => [node.getStart(tree), node.getEnd()]), result: reference },
}, null, 2) + '\n');
