/* Exact production handlers + exact Codex action dispatcher; all state and transport are fixtures. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const ts = createRequire(path.join(root, 'frontend/package.json'))('typescript');
const relative = 'frontend/src.v2/panels/SideChatPanel.tsx';
const source = fs.readFileSync(path.join(root, relative), 'utf8');
const tree = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const fragments = {};
function visit(node) {
  if (ts.isVariableDeclaration(node) && ['submitSlashCommandLine', 'consumeNativeInput'].includes(node.name.getText(tree))) {
    fragments[node.name.getText(tree)] = node.initializer.getText(tree);
  }
  ts.forEachChild(node, visit);
}
visit(tree);
assert.equal(Object.keys(fragments).length, 2);
const transpile = input => ts.transpileModule(input, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;

async function localCase(outcome, normal = false) {
  const id = 'fixture-side';
  const initialRich = { markdown: '/com', document: { type: 'doc', content: [] } };
  let state = { followUpBehavior: 'queue', sideChats: { [id]: { draft: '/com', richDraft: initialRich, isStreaming: false } } };
  const capturedInput = { draft: state.sideChats[id].draft, richDraft: initialRich };
  const store = { getState: () => state, setState(update) { state = { ...state, ...update(state) }; } };
  let captured;
  let resolve;
  const exports = {};
  vm.runInNewContext(transpile(`export const execute = ${fragments[normal ? 'consumeNativeInput' : 'submitSlashCommandLine']};`), {
    exports, id, thread: state.sideChats[id], useAppStore: store, capturedInput,
    isSideChatClosing: () => false, isConnected: true, serverReady: true, submitting: false, waitingForInput: false,
    mountedRef: { current: true }, setSubmitting() {}, setDraft() {}, setSelectionRequest() {}, finishSubmission() {},
    tr: text => text, pushToast() {},
    sendChatMessage(options) { captured = options; return new Promise(done => { resolve = done; }); },
  });
  const pending = normal ? null : exports.execute('/compact');
  const newerRich = { markdown: 'newer unsent side input', document: { type: 'doc', content: [{ type: 'text', text: 'newer' }] } };
  state.sideChats[id] = { ...state.sideChats[id], draft: newerRich.markdown, richDraft: newerRich };
  if (normal) exports.execute({ data: { native_completion: 'completed' } });
  else {
    if (outcome === 'model') captured.onModelAccepted();
    else captured.onAdmission({ data: { native_completion: outcome } });
    resolve(outcome === 'completed' || outcome === 'model');
    await pending;
  }
  return { outcome, normal_send_positive_control: normal, dispatched: captured && {
    conversationId: captured.conversationId, backendContent: captured.backendContent, awaitAdmission: captured.awaitAdmission,
  }, final_draft: state.sideChats[id].draft, retained_new_rich_document: state.sideChats[id].richDraft === newerRich };
}

function readAsarMember(archive, member) {
  const bytes = fs.readFileSync(archive);
  const header = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)).toString('utf8'));
  let entry = header;
  for (const part of member.split('/')) entry = entry.files[part];
  const start = 8 + bytes.readUInt32LE(4) + Number(entry.offset);
  const memberBytes = bytes.subarray(start, start + entry.size);
  return { source: memberBytes.toString('utf8'), sha256: crypto.createHash('sha256').update(memberBytes).digest('hex') };
}

(async () => {
  const cases = await Promise.all(['completed', 'model', 'refused', 'unknown'].map(outcome => localCase(outcome)));
  cases.push(await localCase('completed', true));
  assert.deepEqual(cases.map(item => item.final_draft), ['', '', 'newer unsent side input', 'newer unsent side input', 'newer unsent side input']);
  const member = 'webview/assets/async/148321.d73e49d297.js';
  const ref = readAsarMember('/Applications/ChatGPT.app/Contents/Resources/webview.asar', member);
  const start = ref.source.indexOf('yJ3w(e,t,n){');
  assert.ok(start >= 0);
  const end = ref.source.indexOf('},OOvA', start) + 1;
  assert.ok(end > start);
  const module = vm.runInNewContext(`({${ref.source.slice(start, end)}})`);
  const refExports = {};
  module.yJ3w({}, refExports, { d(target, getters, values) { Object.assign(target, values); } });
  let editorText = '/compact';
  let resolveAction;
  const execution = refExports.d({ type: 'action', run: () => new Promise(done => { resolveAction = done; }) },
    { replacementRange: { from: 0, to: editorText.length } }, { clearReplacementRange() { editorText = ''; } });
  const clearedBeforeActionCompletion = editorText === '';
  editorText = 'newer unsent side input';
  resolveAction();
  await execution;
  assert.equal(editorText, 'newer unsent side input');
  console.log(JSON.stringify({
    boundary: 'No React mount, live store, network, model, command execution or product-file mutation. Exact AST-extracted local handlers run against a deferred transport fixture. Exact installed Codex yJ3w action dispatcher runs against an editor/action fixture.',
    source_sha256: { [relative]: crypto.createHash('sha256').update(source).digest('hex') },
    local_cases: cases,
    reference: { member, sha256: ref.sha256, module_char_range: [start, end], cleared_before_action_completion: clearedBeforeActionCompletion, final_draft: editorText },
  }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
