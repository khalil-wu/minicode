/* Read-only callback probe: queue menu -> actual side-chat creator -> actual submit callback. */
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const crypto = require('node:crypto'), assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const ts = createRequire(path.join(root, 'frontend/package.json'))('typescript');
const hashes = {}, extracted = {};
function source(file) {
  const raw = fs.readFileSync(path.join(root, file)); hashes[file] = crypto.createHash('sha256').update(raw).digest('hex');
  return ts.createSourceFile(file, raw.toString(), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}
function find(tree, label, match) {
  let found;
  function visit(node) { if (match(node)) found = node; ts.forEachChild(node, visit); }
  visit(tree); assert.ok(found, label);
  extracted[label] = { file: tree.fileName, startLine: tree.getLineAndCharacterOfPosition(found.getStart(tree)).line + 1,
    endLine: tree.getLineAndCharacterOfPosition(found.end).line + 1 };
  return found;
}
const named = (tree, name) => find(tree, name, n => ts.isVariableDeclaration(n) && n.name.getText(tree) === name).initializer.getText(tree);
const declaration = (tree, name) => find(tree, name, n => ts.isFunctionDeclaration(n) && n.name?.text === name).getText(tree).replace(/^export /, '');
const compile = s => ts.transpileModule(s, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
const queued = source('frontend/src.v2/composer/QueuedMessageList.tsx');
const side = source('frontend/src.v2/chat/openSideChat.ts');
const panel = source('frontend/src.v2/panels/SideChatPanel.tsx');
const slice = source('frontend/src.v2/stores/chat-slice.ts');
const contextSource = source('frontend/src.v2/composer/contextPayload.ts');
const commentsSource = source('frontend/src.v2/lib/diff-comments.ts');
const commentExports = {};
vm.runInNewContext(compile(commentsSource.text), { exports: commentExports });
const menu = find(queued, 'side-transfer-menu-async', n => ts.isArrowFunction(n) && n.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)
  && n.getText(queued).includes('const transferredAttachments:'));
const ensure = find(slice, 'ensureSideChat', n => ts.isPropertyAssignment(n) && n.name.getText(slice) === 'ensureSideChat').initializer.getText(slice);
const setDraft = find(slice, 'setSideChatDraft', n => ts.isPropertyAssignment(n) && n.name.getText(slice) === 'setSideChatDraft').initializer.getText(slice);
const creatorCode = compile(`${declaration(side,'openNewSideChat')}
  exports.menu=${menu.getText(queued)};
  exports.ensure=${ensure};exports.setDraft=${setDraft};`);
const submitCode = compile(`exports.submit=${named(panel,'submitWithBehavior')};`);
const contextCode = compile(contextSource.text);
const clone = x => JSON.parse(JSON.stringify(x));
const ref = { kind: 'file', name: 'parser.ts', path: '/repo/src/parser.ts', workspaceRoot: '/repo',
  text: 'SELECTED_SOURCE_BYTES', range: { startLineNumber: 11, startColumn: 1, endLineNumber: 13, endColumn: 9 } };
const note = { kind: 'diff_comment', name: 'parser.ts', path: 'src/parser.ts', comment: { type: 'comment',
  content: [{ content_type: 'text', text: 'Preserve this validation.' }], position: { path: 'src/parser.ts', side: 'right', line: 12 } } };
async function localCase(contextRefs) {
  const message = { id: 'queued-user-a', queueMessageId: 'queued-a', content: 'Please address this.',
    backendContent: commentExports.formatDiffCommentsPrompt(
      [contextRefs.some(ref => ref.kind === 'file') ? 'File reference: /repo/src/parser.ts\nSelected code:\nSELECTED_SOURCE_BYTES' : '', 'Please address this.'].filter(Boolean).join('\n\n'),
      contextRefs.flatMap(ref => ref.kind === 'diff_comment' ? [ref.comment] : [])), contextRefs,
    quotedMessage: contextRefs.length ? { id: 'quoted-a', role: 'assistant', content: 'QUOTE_BYTES' } : null,
    attachmentRefs: [{ id: 'image-a', artifactId: 'artifact-a', name: 'image.png', mediaType: 'image/png', kind: 'image' }] };
  const requests = [], removed = [], scheduled = [], notices = [];
  const state = { conversationId: 'main-a', workingDirectory: '/repo', permissionMode: 'confirm',
    sideChats: {}, conversationWorkbenchStates: {}, followUpBehavior: 'queue', composerPlainTextMode: true,
    sideChatPendingContext: undefined };
  const store = { getState: () => state, setState(update) { Object.assign(state, typeof update === 'function' ? update(state) : update); } };
  const ctx = { exports: {}, message, label: message.content, conversationId: 'main-a', useAppStore: store,
    set: update => store.setState(update), listOwnedSideChatThreads: () => [], closingIds: new Set(), pendingAutoSubmitPrompts: new Map(),
    newSideChatId: () => 'side-new', requestSideChatComposerFocus() {}, copyThreadReferences() {}, setSideChatParentBoundary() {},
    currentSettingsHost: () => ({ id: 'local' }), registerSideChatAutoSubmitPrompt: (id, prompt) => scheduled.push({ id, prompt }),
    async deleteQueuedMessage(id, value, options) { removed.push({ id, messageId: value.id, options }); return true; },
    userMessageAttachmentsForTransport: value => value.attachmentRefs.map(r => ({ artifact_id: r.artifactId, name: r.name, media_type: r.mediaType })),
    workspaceRootsEqual: (a,b) => a === b,
  };
  vm.runInNewContext(creatorCode, ctx);
  state.ensureSideChat = ctx.exports.ensure; state.setSideChatDraft = ctx.exports.setDraft; state.setRightStackTab = () => {};
  await ctx.exports.menu();
  const created = clone(state.sideChats['side-new']);
  const contextExports = {};
  vm.runInNewContext(contextCode, { exports: contextExports, require(name) {
    if (name === '../protocol/api') return { fetchWithTimeout() { throw Error('No network permitted'); } };
    if (name === '../lib/media-types') return { mediaTypeForPath: file => file.endsWith('.png') ? 'image/png' : 'text/plain' };
    if (name === '../lib/workspace-path') return { workspaceRootsEqual: (a,b) => a === b };
    if (name === './imagePreparation' || name === '../lib/format-bytes') return {};
    throw Error(name);
  }});
  const submitCtx = { exports: {}, id: 'side-new', thread: state.sideChats['side-new'], useAppStore: store,
    isSideChatClosing: () => false, hasRichComposerContent: (_rich,draft) => !!draft,
    submitting: false, waitingForInput: false, isConnected: true, serverReady: true, hasPendingContext: false,
    selectionRef: undefined, submittingOperationRef: { current: null }, mountedRef: { current: true },
    setSubmitting() {}, submittedContextRef: { current: null }, isFollowingRef: { current: false }, setShowScrollButton() {},
    getWebSocket: () => ({ sessionId: 'session-a' }), workingDirectory: '/repo', URL,
    buildContextNativeAttachments: contextExports.buildContextNativeAttachments, buildContextPayload: contextExports.buildContextPayload,
    attachmentRefFromPayload: attachment => ({ artifactId: attachment.artifact_id, name: attachment.name }),
    sendChatMessage: async args => { requests.push(clone(args)); return true; },
    pushToast: message => notices.push(message), tr: x => x,
  };
  vm.runInNewContext(submitCode, submitCtx);
  await submitCtx.exports.submit('queue');
  assert.equal(notices.length, 0); assert.equal(requests.length, 1);
  assert.equal(created.contextRefs.length, 0); assert.equal(requests[0].contextRefs.length, 0);
  assert.equal(requests[0].backendContent, message.content);
  assert.equal(requests[0].attachments[0].artifact_id, 'artifact-a');
  assert.equal('quotedMessage' in requests[0], false);
  return { original: message, removed, scheduled, created, submitted: requests[0] };
}
function asarMember(member) {
  const fd=fs.openSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar','r');
  try { const h=Buffer.alloc(16);fs.readSync(fd,h,0,16,0);const j=Buffer.alloc(h.readUInt32LE(12));fs.readSync(fd,j,0,j.length,16);
    let e=JSON.parse(j);for(const p of member.split('/'))e=e.files[p];const raw=Buffer.alloc(e.size);
    fs.readSync(fd,raw,0,raw.length,8+h.readUInt32LE(4)+Number(e.offset));hashes[`webview.asar:${member}`]=crypto.createHash('sha256').update(raw).digest('hex');return raw.toString();
  } finally { fs.closeSync(fd); }
}
async function referenceCase() {
  const raw=asarMember('webview/assets/async/852088.3d517e9177.js');
  const tree=ts.createSourceFile('reference.js',raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const transfer=find(tree,'actual-reference-side-transfer',n=>ts.isFunctionExpression(n)&&n.getText(tree).startsWith('async function({scope:e,activeCollaborationMode:t,agentMode:n,hostId:o,messageId:a,onCreateSideConversation:l,permissionProfileId:r,queuedMessageActions:s,'));
  extracted['actual-reference-side-transfer'].startCharacter=transfer.getStart(tree);extracted['actual-reference-side-transfer'].endCharacterExclusive=transfer.end;
  const calls=[];
  const referenceMessage={ id:'queue-a',cwd:'/repo',text:'Please address this.',context:{ prompt:'Please address this.',
    addedFiles:[ref],commentAttachments:[note.comment],fileAttachments:[],imageAttachments:[],selectedTextAttachments:[{text:'SELECTED_SOURCE_BYTES'}] } };
  const fn=vm.runInNewContext(`(${transfer.getText(tree)})`, { u8:{gx:x=>x}, md:async()=>({workspaceRoots:['/repo'],managerHostId:'local',hostId:'local',cwd:'/repo'}),
    sW:{bD:async args=>{calls.push(clone(args));return {status:'sent'};}} });
  await fn({scope:{},activeCollaborationMode:null,agentMode:'auto',hostId:'local',messageId:'queue-a',
    onCreateSideConversation:async args=>{await args.prepareConversation('side-a');return 'side-a';},
    permissionProfileId:null,queuedMessageActions:{transfer:async(_id,next)=>next(referenceMessage)},sourceConversationId:'main-a'});
  assert.equal(calls.length,1);assert.deepEqual(calls[0].context.commentAttachments,[note.comment]);
  assert.deepEqual(calls[0].context.addedFiles,[ref]);assert.deepEqual(calls[0].restoreMessage,referenceMessage);
  return { original:referenceMessage,submissionCall:calls[0] };
}
(async()=>{
  const local=[await localCase([ref]),await localCase([note]),await localCase([])];const reference=await referenceCase();
  const output={hashes,extracted,local,reference,limitations:'Exact local queue-menu async callback, openNewSideChat, ensureSideChat/setSideChatDraft and submitWithBehavior; actual contextPayload module. Queued cancellation is a success fixture; store, rendering, transport, IDs and attachment normalization are memory fixtures. Reference exact transfer callback through captured seW7.bD call; transfer manager, new-thread creator and preparation are fixtures. Final reference seW7 consumer read separately, not dynamically executed. No live store, network, account, model or queue mutation.'};
  fs.writeFileSync(path.join(__dirname,'probe_queue_sidechat_context.json'),JSON.stringify(output,null,2)+'\n');
  process.stdout.write(JSON.stringify(output,null,2)+'\n');
})().catch(e=>{process.stderr.write(e.stack+'\n');process.exitCode=1;});
