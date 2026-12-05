/* Read-only production callbacks against in-memory IO/store; no React or live transport. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const ts = createRequire(path.join(root, 'frontend/package.json'))('typescript');
const hashes = {};
const sha = source => crypto.createHash('sha256').update(source).digest('hex');
function read(file) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  hashes[file] = sha(source); return source;
}
function compile(source) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
}
const composerSource = read('frontend/src.v2/composer/Composer.tsx');
const tree = ts.createSourceFile('Composer.tsx', composerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function variable(name) {
  let found;
  function walk(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) found = node.initializer.getText(tree);
    ts.forEachChild(node, walk);
  }
  walk(tree); assert.ok(found, name); return found;
}
const callbacks = compile(`const buildOutgoingContext=${variable('buildOutgoingContext')};
  const sendUserMessage=${variable('sendUserMessage')};
  const paste=${variable('handlePasteThreadDeepLinks')};
  exports.sendUserMessage=sendUserMessage; exports.paste=paste;`);
const refsCode = compile(read('frontend/src.v2/lib/thread-references.ts'));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const copy = value => JSON.parse(JSON.stringify(value));

async function localCase(phase) {
  const refs = {};
  vm.runInNewContext(refsCode, { exports: refs, URLSearchParams,
    require(name) { if (name === 'react') return { useSyncExternalStore() {} };
      if (name === '../protocol/capabilities') return { capabilityHasInventory: () => false }; throw Error(name); } });
  const attachmentRead = deferred(), admission = deferred(), reachedSend = deferred();
  const native = { attachments: [], attachmentRefs: [], notes: '', conversationId: 'owner' };
  const state = { conversationId: 'owner', workingDirectory: '/fixture/workspace', activeConversationDraftId: null,
    runtimeCapabilities: null, agentMode: 'build', attachments: [], selectedSkills: [], richDraft: undefined,
    draft: 'first body', conversations: [{ id: 'owner' }, { id: 'ref-A', title: 'A' }, { id: 'ref-B', title: 'B' }] };
  const calls = [], exported = {};
  const context = { exports: exported, ...refs, useCallback: fn => fn, useAppStore: { getState: () => state },
    currentSettingsHost: () => ({ id: 'local' }), locale: 'en-US', threadRefOwnerKey: 'owner', pushToast() {},
    tr: text => text, cloneDiffComments: value => value.slice(), readDiffCommentState: () => ({ comments: [] }),
    getDiffCommentScope: () => 'owner', selectedContextReferences: () => [{ kind: 'file', path: '/fixture/workspace/image.png' }],
    buildSkillInvocationLine: () => '', buildContextPayload: async () => '', getWebSocket: () => ({ sessionId: 'fixture' }),
    buildContextNativeAttachments: () => attachmentRead.promise, workspaceRootsEqual: (a, b) => a === b,
    formatComposerAppshots: () => '', isComposerConversationDeleted: () => false, formatDiffCommentsPrompt: value => value,
    sendChatMessage: options => { calls.push(copy(options)); reachedSend.resolve(); return admission.promise; },
    console };
  // Extracted functions refer to each other through lexical bindings, exactly as the component does.
  vm.runInNewContext(callbacks, context);
  refs.addThreadReference('owner', { threadId: 'ref-A', hostId: 'local', title: 'A', source: 'picker' }, 'owner');
  const submitted = exported.sendUserMessage('first body', [], { awaitAdmission: true, onPreparing() { state.draft = ''; } });
  const atStart = copy(refs.getThreadReferences('owner'));
  if (phase === 'during_preparation') exported.paste('codex://threads/ref-B');
  attachmentRead.resolve(native);
  await reachedSend.promise;
  if (phase === 'during_admission') exported.paste('codex://threads/ref-B');
  const beforeAdmission = copy(refs.getThreadReferences('owner'));
  admission.resolve(true);
  assert.equal(await submitted, true);
  return { phase, at_start: atStart.map(x => x.threadId), before_admission: beforeAdmission.map(x => x.threadId),
    sent_backend_content: calls[0].backendContent, refs_after_success: copy(refs.getThreadReferences('owner')).map(x => x.threadId) };
}

function readAsar(member) {
  const bytes = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
  let entry = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)).toString());
  for (const part of member.split('/')) entry = entry.files[part];
  const start = 8 + bytes.readUInt32LE(4) + Number(entry.offset);
  const memberBytes = bytes.subarray(start, start + entry.size);
  return { source: memberBytes.toString(), sha256: sha(memberBytes) };
}
function findNode(source, test) {
  const tree = ts.createSourceFile('reference.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let found;
  function walk(node) { if (test(node, tree)) found = { text: node.getText(tree), range: [node.getStart(tree), node.end] }; ts.forEachChild(node, walk); }
  walk(tree); assert.ok(found); return found;
}
const editorMember = 'webview/assets/async/579325.881a87c015.js';
const submitMember = 'webview/assets/async/852088.3d517e9177.js';
const editor = readAsar(editorMember), submit = readAsar(submitMember);
const getter = findNode(editor.source, (node, tree) => ts.isMethodDeclaration(node) && node.name.getText(tree) === 'getMentionedThreadReferences');
const normalizer = findNode(submit.source, node => ts.isFunctionDeclaration(node) && node.name?.text === 'ms');
const capture = findNode(submit.source, (node, tree) => ts.isPropertyAssignment(node) && node.name.getText(tree) === 'mentionedThreadReferences'
  && node.initializer.getText(tree) === 'f.getMentionedThreadReferences()');
async function referenceCaptureCase() {
  const first = { hostId: 'local', threadId: 'ref-A' }, later = { hostId: 'local', threadId: 'ref-B' };
  const view = { state: { doc: { agents: [{ attrs: { path: 'A' } }] } } };
  const sandbox = { view, V: doc => doc, b: { tP: key => key === 'A' ? first : later }, mt: { W: 'unavailable' },
    me: { l() { throw Error('Explicit-host control must not perform lookup'); } } };
  const controller = vm.runInNewContext(`({view,${getter.text}})`, sandbox);
  const captured = vm.runInNewContext(`({${capture.text}}).mentionedThreadReferences`, { f: controller });
  view.state.doc.agents.push({ attrs: { path: 'B' } });
  const normalize = vm.runInNewContext(`(${normalizer.text})`, sandbox);
  const submitted = await normalize({ scope: {}, excludedThreadId: 'owner', hostId: 'local', readThreadToolAvailable: true, threadReferences: captured });
  return { captured_ids: copy(captured).map(x => x.threadId), submitted_ids: copy(submitted).map(x => x.threadId),
    later_editor_ids: copy(controller.getMentionedThreadReferences()).map(x => x.threadId) };
}

(async () => {
  const local = [];
  for (const phase of ['unchanged', 'during_preparation', 'during_admission']) local.push(await localCase(phase));
  const reference = await referenceCaptureCase();
  assert.ok(!local[0].sent_backend_content.includes('ref-B'));
  assert.ok(local[1].sent_backend_content.includes('ref-B'));
  assert.ok(!local[2].sent_backend_content.includes('ref-B'));
  assert.deepEqual(local[2].before_admission, ['ref-A', 'ref-B']);
  assert.deepEqual(local[2].refs_after_success, []);
  assert.deepEqual(reference.submitted_ids, ['ref-A']);
  console.log(JSON.stringify({ boundary: 'Exact local sendUserMessage/buildOutgoingContext/paste callbacks and full thread-reference module. Store, metadata, native-attachment IO and admission transport are in-memory fixtures; no React mount, OS clipboard, live WebSocket/network, model, or product mutation. Exact reference getter/call-site property/normalizer run with fixture mention traversal/parser; full reference submit lifecycle is inspected separately, not dynamically executed here.',
    source_sha256: hashes, local_cases: local, reference: { editor_member: editorMember, editor_sha256: editor.sha256,
      getter_char_range: getter.range, submit_member: submitMember, submit_sha256: submit.sha256,
      capture_char_range: capture.range, normalizer_char_range: normalizer.range, result: reference } }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
