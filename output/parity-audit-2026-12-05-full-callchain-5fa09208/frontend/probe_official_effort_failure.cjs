/* Exact production callbacks with memory-only state, HTTP fixtures and atom primitives. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const ts = createRequire(path.join(root, 'frontend/package.json'))('typescript');
const hashes = {}, extracted = {};
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function source(file) {
  const raw = fs.readFileSync(path.join(root, file)); hashes[file] = sha(raw);
  return ts.createSourceFile(file, raw.toString(), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}
function variable(tree, name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) found = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.ok(found, name);
  if (ts.isCallExpression(found) && found.expression.getText(tree) === 'useCallback') found = found.arguments[0];
  extracted[name] = { file: tree.fileName, startLine: tree.getLineAndCharacterOfPosition(found.getStart(tree)).line + 1,
    endLine: tree.getLineAndCharacterOfPosition(found.end).line + 1 };
  return found.getText(tree);
}
function compile(s) {
  return ts.transpileModule(s, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
}
const hook = source('frontend/src.v2/hooks/useOfficialAgentSelection.ts');
const footer = source('frontend/src.v2/composer/FooterRow.tsx');
let cleanup;
function findCleanup(node) {
  if (ts.isCallExpression(node) && node.expression.getText(footer) === 'useEffect'
    && node.arguments[0]?.getText(footer).includes('effortDraft.accepted')) cleanup = node.arguments[0].getText(footer);
  ts.forEachChild(node, findCleanup);
}
findCleanup(footer); assert.ok(cleanup);
const localCode = compile(`const mutate=${variable(hook, 'mutate')};
  const select=${variable(hook, 'select')}; const officialSelection={select};
  const switchEffort=${variable(footer, 'switchEffort')};
  exports.switchEffort=switchEffort; exports.cleanup=${cleanup};
  exports.display=()=>(${variable(footer, 'displayedEffort')});`);
async function localCase(mode) {
  const calls = [], toasts = [], cache = [], notifications = [];
  const binding = { connection_id: 'codex-account', provider: 'codex', model: 'gpt-5.4', reasoning_effort: 'low' };
  const context = { exports: {}, AbortController, Symbol, Error,
    active: true, blocked: mode === 'streaming_blocked', owner: '["session-a","conversation-a"]',
    currentOwner: { current: '["session-a","conversation-a"]' }, mutation: { current: undefined },
    epoch: { current: 0 }, request: { current: undefined }, current: { selection: { binding } },
    conversationId: 'conversation-a', route: () => 'memory-only://official-selection', authHeaders: x => x || {},
    setBusy() {}, writeSelectionCache: (_id, selection) => cache.push(selection),
    notifyOfficialAgentsChanged: () => notifications.push('changed'),
    errorMessageFromResponseText: text => text, pushToast: text => toasts.push(text),
    displayedEffort: 'low', authoritativeEffort: 'low', effortDraft: null, effortRequest: { current: 0 },
    activeModelKey: 'official:codex-account:gpt-5.4', composerOwnerId: 'conversation-a', activeOfficialBinding: binding,
    useAppStore: { getState: () => ({ conversationId: 'conversation-a', activeConversationDraftId: null }) },
    setEffortDraft: draft => { context.effortDraft = draft; },
    setSnapshot: snapshot => { context.current = snapshot; context.authoritativeEffort = snapshot.selection.binding.reasoning_effort; },
    async fetchWithTimeout(url, init) {
      calls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return { ok: mode === 'success', statusText: 'fixture failure', text: async () => 'fixture update rejected',
        json: async () => ({ binding: { ...binding, reasoning_effort: 'high' } }) };
    },
  };
  vm.runInNewContext(localCode, context);
  await context.exports.switchEffort('high');
  context.exports.cleanup();
  const result = { mode, displayed: context.exports.display(), authoritative: context.authoritativeEffort,
    remainingDraft: context.effortDraft, requests: calls, toasts, notifications, cacheWrites: cache.length };
  assert.equal(result.displayed, 'high');
  assert.equal(result.authoritative, mode === 'success' ? 'high' : 'low');
  assert.equal(calls.length, mode === 'streaming_blocked' ? 0 : 1);
  assert.equal(result.remainingDraft === null, mode === 'success');
  return result;
}
function asarMember(member) {
  const fd = fs.openSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar', 'r');
  try {
    const header = Buffer.alloc(16); fs.readSync(fd, header, 0, 16, 0);
    const treeBytes = Buffer.alloc(header.readUInt32LE(12)); fs.readSync(fd, treeBytes, 0, treeBytes.length, 16);
    let entry = JSON.parse(treeBytes); for (const part of member.split('/')) entry = entry.files[part];
    const raw = Buffer.alloc(entry.size); fs.readSync(fd, raw, 0, raw.length, 8 + header.readUInt32LE(4) + Number(entry.offset));
    hashes[`webview.asar:${member}`] = sha(raw); return raw.toString();
  } finally { fs.closeSync(fd); }
}
const referenceSource = asarMember('webview/assets/async/133982.0b870487b4.js');
const referenceStart = referenceSource.indexOf('Eklu(e,t,n){');
const referenceEnd = referenceSource.indexOf(',E9OS(', referenceStart);
assert.ok(referenceStart >= 0 && referenceEnd > referenceStart);
const referenceModule = referenceSource.slice(referenceStart, referenceEnd);
extracted.Eklu = { startCharacter: referenceStart, endCharacterExclusive: referenceEnd };
function atomFixture() {
  const values = new Map();
  const scope = {
    get(atom, key) {
      if (atom.kind === 'derived') return atom.init(key, { get: scope.get.bind(scope), scope });
      let store = values.get(atom); if (!store) { store = new Map(); values.set(atom, store); }
      const encoded = JSON.stringify(key);
      if (!store.has(encoded)) store.set(encoded, atom.init(key, { get: scope.get.bind(scope), scope }));
      return store.get(encoded);
    },
    set(atom, key, value) {
      let store = values.get(atom); if (!store) { store = new Map(); values.set(atom, store); }
      store.set(JSON.stringify(key), value);
    },
  };
  const primitives = { bD: (_u, init) => ({ kind: 'base', init }), i1: (_u, init) => ({ kind: 'derived', init }),
    T1: (_u, init) => ({ kind: 'computed', init }) };
  return { scope, primitives };
}
async function referenceCase(mode) {
  const { scope, primitives } = atomFixture();
  const exported = {};
  const requireFixture = name => { if (name === 'Q840') return primitives; if (name === 'OWtl') return { u: {} }; throw Error(name); };
  requireFixture.d = (target, _first, members) => Object.assign(target, members);
  const factory = vm.runInNewContext(`({${referenceModule}}).Eklu`, { setTimeout, clearTimeout, Promise });
  factory({}, exported, requireFixture);
  let authoritative = 'low';
  const target = ['conversation', 'conversation-a'];
  const promise = exported.HM(scope, target, { model: 'gpt-5.4', reasoningEffort: 'high' }, async () => {
    if (mode === 'throw') throw Error('fixture write failure');
    if (mode === 'success') { authoritative = 'high'; return true; }
    return false;
  });
  const pendingDisplayed = scope.get(exported.mE, target)?.reasoningEffort ?? authoritative;
  const accepted = await promise;
  const pendingAfter = scope.get(exported.mE, target);
  const displayedAfter = pendingAfter?.reasoningEffort ?? authoritative;
  assert.equal(pendingDisplayed, 'high'); assert.equal(pendingAfter, null);
  assert.equal(accepted, mode === 'success'); assert.equal(displayedAfter, mode === 'success' ? 'high' : 'low');
  return { mode, pendingDisplayed, accepted, pendingAfter, displayedAfter, authoritative };
}
(async () => {
  const local = []; for (const mode of ['http_failure', 'streaming_blocked', 'success']) local.push(await localCase(mode));
  const reference = []; for (const mode of ['false', 'throw', 'success']) reference.push(await referenceCase(mode));
  const output = { hashes, extracted, local, reference,
    limitations: 'Local exact mutate/select/switchEffort/display/effect callbacks; context/state/HTTP are fixtures. Reference exact Eklu module; atom primitives and authoritative data are fixtures. No React, live endpoint, account mutation, full reference model hook, or UI rendered. All I/O writes only this audit output.' };
  fs.writeFileSync(path.join(__dirname, 'probe_official_effort_failure.json'), JSON.stringify(output, null, 2) + '\n');
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
