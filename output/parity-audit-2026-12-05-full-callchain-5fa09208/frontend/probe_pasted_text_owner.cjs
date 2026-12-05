/* Exact production callbacks and exact installed Codex callback; all state/IO are fixtures. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const ts = createRequire(path.join(root, 'frontend/package.json'))('typescript');
const sourceHashes = {};
function extract(file, name) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  sourceHashes[file] = crypto.createHash('sha256').update(source).digest('hex');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let value;
  const walk = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) value = node.initializer.getText(tree);
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === name) value = node.initializer.getText(tree);
    ts.forEachChild(node, walk);
  };
  walk(tree);
  assert.ok(value, name);
  return value;
}
const restore = extract('frontend/src.v2/composer/AttachmentStrip.tsx', 'restorePastedTextToField');
const read = extract('frontend/src.v2/composer/pastedText.ts', 'readPastedTextContent');
const insert = extract('frontend/src.v2/composer/Composer.tsx', 'onInsertText');
const removeAttachment = extract('frontend/src.v2/stores/composer-slice.ts', 'removeAttachment');
const code = ts.transpileModule(`export const readPastedTextContent=${read}; export const restore=${restore}; export const onInsertText=${insert}; export const removeAttachment=${removeAttachment};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;

async function localCase(mode) {
  let resolveRead;
  const attachment = { id: 'pasted-A', localFile: { text: () => new Promise(resolve => { resolveRead = resolve; }) } };
  let state = { conversationId: 'A', draft: 'A draft', attachments: [attachment], workspaceComposerDrafts: {},
    conversationWorkbenchStates: {}, setDraft(value) { state.draft = value; } };
  const exports = {};
  const selection = { current: { start: 0, end: 0 } };
  vm.runInNewContext(code, {
    exports, a: attachment, conversationId: undefined, pastedTextMetadata: new WeakMap(),
    useAppStore: { getState: () => state },
    set(update) { state = { ...state, ...update(state) }; }, revokeBlobDataUrl() {},
    onRemove: () => exports.removeAttachment(attachment.id),
    inputSelectionRef: selection, inputHandleRef: { current: null }, queueMicrotask,
    CustomEvent: class {
      constructor(type, { detail }) { this.type = type; this.detail = detail; this.defaultPrevented = false; }
      preventDefault() { this.defaultPrevented = true; }
    },
    window: { dispatchEvent(event) { exports.onInsertText(event); return !event.defaultPrevented; } },
  });
  const pending = exports.restore();
  if (mode === 'switch_owner') {
    state.conversationWorkbenchStates.A = { draft: state.draft, attachments: state.attachments };
    state.conversationId = 'B'; state.draft = 'B draft'; state.attachments = [];
  } else if (mode === 'remove_attachment') exports.removeAttachment(attachment.id);
  resolveRead('A recovered text');
  await pending;
  return { mode, active_owner: state.conversationId, final_draft: state.draft,
    source_owner_attachment_count: state.conversationWorkbenchStates.A?.attachments.length ?? state.attachments.length };
}

function readAsarMember(archive, member) {
  const bytes = fs.readFileSync(archive);
  let entry = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)).toString('utf8'));
  for (const part of member.split('/')) entry = entry.files[part];
  const start = 8 + bytes.readUInt32LE(4) + Number(entry.offset);
  const memberBytes = bytes.subarray(start, start + entry.size);
  return { source: memberBytes.toString('utf8'), sha256: crypto.createHash('sha256').update(memberBytes).digest('hex') };
}
const member = 'webview/assets/async/852088.3d517e9177.js';
const reference = readAsarMember('/Applications/ChatGPT.app/Contents/Resources/webview.asar', member);
const referenceTree = ts.createSourceFile('reference.js', reference.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
let referenceCallback, referenceOffset;
function findReference(node) {
  if (ts.isArrowFunction(node)) {
    const text = node.getText(referenceTree);
    if (text.startsWith('async e=>{let t=M.get(oc.VH)[e];') && text.includes('oO.OS')) {
      referenceCallback = text; referenceOffset = node.getStart(referenceTree); return;
    }
  }
  ts.forEachChild(node, findReference);
}
findReference(referenceTree);
assert.ok(referenceCallback);
async function referenceCase(mode) {
  let resolveRead, generation = 1;
  const attachment = { id: 'A-paste', characterCount: 20001, upload: {} }, inserted = [];
  const pendingIds = { current: new Set() }, removedIds = { current: new Set() };
  const handler = vm.runInNewContext(`(${referenceCallback})`, {
    M: { get: () => [attachment] }, oc: { VH: 'pasted', Rh() {} }, d: { av0: () => true },
    u: { NZ: item => item.id }, P: pendingIds, R: removedIds, y: () => generation,
    oO: { OS: () => new Promise(resolve => { resolveRead = resolve; }), k7() {} },
    b: 'local', I: text => inserted.push(text), W: { Id: 'toast' }, k: { formatMessage: () => '' },
  });
  const pending = handler(0);
  if (mode === 'generation_change') generation++;
  if (mode === 'remove_attachment' || mode === 'scope_cleanup') removedIds.current.add(attachment.id);
  resolveRead('A recovered text');
  await pending;
  return { mode, inserted };
}

(async () => {
  const local = await Promise.all(['unchanged', 'switch_owner', 'remove_attachment'].map(localCase));
  const original = await Promise.all(['unchanged', 'generation_change', 'remove_attachment', 'scope_cleanup'].map(referenceCase));
  assert.equal(local[1].final_draft, 'A recovered textB draft');
  assert.equal(local[1].source_owner_attachment_count, 0);
  assert.equal(local[2].final_draft, 'A recovered textA draft');
  assert.deepEqual(original.map(item => item.inserted.length), [1, 0, 0, 0]);
  console.log(JSON.stringify({
    boundary: 'No React mount, live store, storage, network, model, or product-file mutation. AST-extracted production read/restore/insert/remove handlers run against deferred file IO and fixture state. Exact Codex callback uses fixture generation/removal state; scope_cleanup simulates its separately traced cleanup effect.',
    source_sha256: sourceHashes, local_cases: local,
    reference: { member, sha256: reference.sha256, callback_char_range: [referenceOffset, referenceOffset + referenceCallback.length], cases: original },
  }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
