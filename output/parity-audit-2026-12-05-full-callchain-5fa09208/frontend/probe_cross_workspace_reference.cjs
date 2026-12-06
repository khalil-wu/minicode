/* Production schema/clipboard and native-context modules. All I/O is an in-memory fixture. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const requireFrontend = createRequire(path.join(root, 'frontend/package.json'));
const ts = requireFrontend('typescript');
const { JSDOM } = requireFrontend('jsdom');
const { DOMSerializer, DOMParser } = requireFrontend('prosemirror-model');
const { File } = require('node:buffer');
const document = new JSDOM('<!doctype html>').window.document;
const hashes = {}, modules = new Map(), requests = [], uploads = [];
function read(relative) {
  const source = fs.readFileSync(path.join(root, relative), 'utf8');
  hashes[relative] = crypto.createHash('sha256').update(source).digest('hex');
  return source;
}
let fixtureRoot = '/fixture/B';
const api = {
  apiBase: () => 'https://fixture.invalid', authHeaders: () => ({}),
  async fetchWithTimeout(url) {
    const captured = Object.fromEntries(url.searchParams);
    requests.push(captured);
    // This fixture represents api.py:294-298 with an attached execution scope.
    const status = captured.conversation_id && captured.workspace_root !== fixtureRoot ? 409 : 200;
    return { ok: status === 200, status, blob: async () => new Blob(['image-fixture'], { type: 'image/png' }) };
  },
  async uploadAttachment(sessionId, conversationId, file, options) {
    uploads.push({ sessionId, conversationId, name: file.name, options });
    return { conversation_id: conversationId, artifact_id: 'fixture-attachment',
      attachment: { id: 'fixture-attachment', file_name: file.name, media_type: file.type } };
  },
};
function load(relative) {
  if (relative === 'frontend/src.v2/protocol/api.ts') return api;
  if (modules.has(relative)) return modules.get(relative);
  const exports = {};
  modules.set(relative, exports);
  const source = read(relative);
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, {
    exports, URL, URLSearchParams, Blob, File, document,
    require(id) {
      if (!id.startsWith('.')) return requireFrontend(id);
      return load(path.posix.normalize(path.posix.join(path.posix.dirname(relative), id)) + '.ts');
    },
  });
  return exports;
}
const composerText = read('frontend/src.v2/composer/Composer.tsx');
const composer = ts.createSourceFile('Composer.tsx', composerText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let producer;
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(composer) === 'insertReference'
    && node.arguments[0]?.getText(composer).includes('workspaceRoot: workingDirectory')) producer = node.arguments[0].getText(composer);
  ts.forEachChild(node, visit);
}
visit(composer);
assert.ok(producer);
const original = vm.runInNewContext(ts.transpileModule(`(${producer})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText, {
  rawPath: '/fixture/A/image.png', name: 'image.png', kind: 'file', workingDirectory: '/fixture/A',
});

(async () => {
  const rich = load('frontend/src.v2/composer/rich-composer-document.ts');
  const schema = rich.richComposerSchema;
  const sourceDoc = schema.node('doc', null, schema.node('paragraph', null, schema.nodes.context_mention.create({ reference: original })));
  const clipboard = document.createElement('div');
  clipboard.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(sourceDoc.content, { document }));
  const pasted = rich.convertComposerReferenceLinks(DOMParser.fromSchema(schema).parse(clipboard));
  const refs = rich.inlineComposerReferences(rich.richDocumentState(pasted));
  assert.equal(refs[0].workspaceRoot, '/fixture/A');
  assert.equal(refs[0].path, '/fixture/A/image.png');
  const owner = load('frontend/src.v2/protocol/workspace-owner.ts');
  const native = load('frontend/src.v2/composer/contextPayload.ts');
  owner.bindWorkspaceOwnerRuntime(() => ({ session_id: 'session', conversation_id: 'conversation-B', workspace_root: fixtureRoot }));
  const cross = await native.buildContextNativeAttachments(refs, 'session', 'conversation-B', fixtureRoot);
  assert.equal(requests[0].workspace_root, '/fixture/A');
  assert.equal(requests[0].conversation_id, 'conversation-B');
  assert.equal(cross.attachments.length, 0);
  assert.match(cross.notes, /409/);
  fixtureRoot = '/fixture/A';
  owner.bindWorkspaceOwnerRuntime(() => ({ session_id: 'session', conversation_id: 'conversation-A', workspace_root: fixtureRoot }));
  const same = await native.buildContextNativeAttachments(refs, 'session', 'conversation-A', fixtureRoot);
  assert.equal(same.attachments.length, 1);
  assert.equal(same.notes, '');
  process.stdout.write(JSON.stringify({
    boundary: 'Exact Composer reference object expression; actual production schema with installed ProseMirror DOM serialization/parsing; actual native-context, owner, path, media and image-preparation modules. No mounted Composer, browser clipboard, HTTP, backend environment, model or user-file I/O. The 409 is a fixture for separately read backend scope validation, not a live backend result. Reference parity remains under audit.',
    source_sha256: hashes, original_reference: original, copied_html: clipboard.innerHTML, pasted_reference: refs[0],
    requests, cross_workspace_result: cross, same_workspace_control: same, uploads,
  }, null, 2) + '\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
