"""Audit: saved visualization state on ordinary and queued submission.

Real sendChatMessage module with in-memory UI/store/transport dependencies; real
WS injection closure and persistence helper with memory repository/builder I/O.
The installed Desktop ea producer, D6SK module and exact injection block execute
with permission/attachment/atom fixtures. No renderer, provider or user data.
"""
from __future__ import annotations

import ast
import asyncio
from contextlib import nullcontext
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace as NS
from typing import Any
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

NODE = r"""
const fs = require('node:fs'), vm = require('node:vm'), crypto = require('node:crypto');
const ts = require(process.cwd() + '/frontend/node_modules/typescript');
const z = require(process.cwd() + '/frontend/node_modules/zod');
const assert = require('node:assert/strict');
const localPath = 'frontend/src.v2/chat/sendChatMessage.ts';
const localSource = fs.readFileSync(localPath, 'utf8');
let counter = 0, command;
const state = { conversationId: 'audit-thread', pendingPermissionModeChanges: {},
  composerDraftsReady: true, isStreaming: false, sideChats: {}, conversationStreaming: {},
  conversations: [{ id: 'audit-thread', workspaceRoot: '/audit' }],
  conversationMessages: {}, conversationWorkbenchStates: {}, workingDirectory: '/audit',
  agentMode: 'build', messages: [], setRightStackTabLocked() {}, flushPendingProviderProgress() {} };
const deps = {
  '../hooks/useWebSocket': { getWebSocket: () => ({ send: value => { command = value; return true; } }) },
  '../stores': { useAppStore: { getState: () => state, setState: update => Object.assign(state,
    typeof update === 'function' ? update(state) : update) } },
  '../stores/composer-drafts': { isComposerConversationDeleted: () => false },
  '../stores/shared-helpers': { uniqueMessageId: prefix => prefix + (++counter),
    conversationWorkspacePath: () => '/audit' },
  './WorktreeRestoreBanner': { getLostWorktreeBlockReason: () => null },
  '../protocol/ws-outbox': { sendClientCommandAwaitResult: value => {
    command = value; return new Promise(() => {}); // Stop after the real command is built.
  } },
};
const mod = { exports: {} };
vm.runInNewContext(ts.transpileModule(localSource, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  { module: mod, exports: mod.exports, require: id => deps[id] || {}, console, Map });
const result = mod.exports.sendChatMessage({ conversationId: 'audit-thread', displayContent: 'Use my selected color',
  allowWhileStreaming: true, awaitAdmission: true });
assert.equal(typeof result.then, 'function');
assert.equal(command.type, 'user_message');
assert.equal(command.queue_if_busy, true);
assert.equal(command.streaming_behavior, undefined);
assert.equal(command.passive_context, undefined);
assert.equal(state.messages.length, 1); // The actual optimistic user append ran.

const bytes = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
const base = 8 + bytes.readUInt32LE(4), header = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)));
function asset(name) { let entry = header;
  for (const part of ('webview/assets/async/' + name).split('/')) entry = entry.files[part];
  return bytes.subarray(base + Number(entry.offset), base + Number(entry.offset) + entry.size).toString(); }
const source = asset('400187.2ef54b8a93.js'), producerSource = asset('298629.f334e22e71.js');
const storage = new Map(), cache = {}, pathIdentity = value => value;
const modules = {
  ASxG: { Ikc: z.object, Pq9: z.json, YOg: z.array, YjP: z.string, g1P: z.record, L5J: z.unknown },
  SZCv: require('node:util').isDeepStrictEqual,
  Q840: { A4: () => ({}), i1: () => ({}), v7: () => {} },
  DBCl: { XHz: pathIdentity }, ZIaK: { XH: pathIdentity, cx: value => value.startsWith('/') },
  Nh13: { D: value => crypto.createHash('sha256').update(value).digest('hex') }, OWtl: { u: {} },
  kpIY: { TB: key => storage.get(key), w5() {}, jx() {}, EG: (key, update) => storage.set(key,
    { ...storage.get(key), ...Object.fromEntries(Object.entries(update.entries).map(([id, row]) => [id, row.value])) }) },
};
function load(id) {
  if (Object.hasOwn(modules, id)) return modules[id];
  if (cache[id]) return cache[id];
  const start = source.indexOf(id + ':(function'), next = id === 'D6SK' ? 'U1w0' : 'M9WK';
  const end = source.indexOf('),' + next + ':', start);
  assert.ok(start >= 0 && end > start);
  const exports = cache[id] = {};
  vm.runInNewContext(source.slice(start + id.length + 1, end + 1), { TextEncoder, crypto })( {}, exports, load );
  return exports;
}
load.n = module => () => module;
load.d = (target, getters, values) => {
  for (const [name, get] of Object.entries(getters)) Object.defineProperty(target, name, { get });
  Object.assign(target, values || {});
};
const desktop = load('D6SK'), identity = { hostId: 'local', threadId: 'audit-thread', path: '/audit/widget.html' };
assert.equal(desktop.h0(identity, { modelContent: { color: 'blue' }, privateContent: null }).ok, true);
const start = producerSource.indexOf('async function ea({scope:'), end = producerSource.indexOf('function es(e)', start);
assert.ok(start >= 0 && end > start);
const environment = { Q: { fI: 'local' }, es: () => false, ei: () => false,
  A: { m8: {} }, G: { Bx: async () => {} }, g: { K: () => [] },
  J: { kv: () => null, Fc: () => ({ input: { type: 'text', text: 'Use my selected color' }, responseItems: [] }), gx: () => null },
  q: { _: () => 'local' }, w: { v1: value => value }, Z: { v: () => [] },
  h: { Y: value => value }, f: { E5: () => [] }, l: { xwm: () => false, ZJQ: () => false },
  j: { V: () => ({}) }, S: { Y: 'default' }, K: desktop, y: { AK: () => undefined }, N: { I: () => undefined } };
const producer = vm.runInNewContext('(' + producerSource.slice(start, end) + ')', environment);
const scope = { get: (_atom, key) => storage.get(key) };
(async () => {
  const operation = await producer({ scope, managerHostId: 'local', hostId: 'local', targetConversationId: 'audit-thread',
    cwd: '/audit', agentMode: 'build', conversation: { cwd: '/audit' },
    context: { imageAttachments: [], fileAttachments: [], addedFiles: [] },
    restoreMessage: { id: 'input', context: {} } });
  const context = operation.start.context.passiveContext;
  assert.equal(context.items.length, 2);
  const injectionStart = source.indexOf('let o=s&&null!=D&&D.key!==r?.lastInjectedPassiveContextKey');
  const injectionEnd = source.indexOf('try{Promise.resolve(n.context?.onRequestDispatched', injectionStart);
  assert.ok(injectionStart >= 0 && injectionEnd > injectionStart);
  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  const inject = new AsyncFunction('s','D','r','x','e','t','er','en','ii','k','is',
    source.slice(injectionStart, injectionEnd));
  const requests = [], conversation = {};
  const manager = { sendRequest: async (method, data) => requests.push({ method, data }),
    updateConversationState: (_id, update) => update(conversation), getConversation: () => conversation };
  await inject(true, context, conversation, [], manager, 'audit-thread', () => {}, null, () => {}, null, () => {});
  await inject(true, context, conversation, [], manager, 'audit-thread', () => {}, null, () => {}, null, () => {});
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'thread/inject_items');
  process.stdout.write(JSON.stringify({ command, local_optimistic_user_count: state.messages.length,
    reference_context: context, reference_injections_after_duplicate: requests,
    reference_ranges_utf16: { producer: [start, end], injection: [injectionStart, injectionEnd] },
    reference_sha256: { '400187.2ef54b8a93.js': crypto.createHash('sha256').update(source).digest('hex'),
      '298629.f334e22e71.js': crypto.createHash('sha256').update(producerSource).digest('hex') } }));
})().catch(error => { console.error(error); process.exitCode = 1; });
"""


async def main():
    from backend.conversations.context_delta import context_snapshot_delta, apply_context_snapshot_delta
    from backend.conversations.visualization_passive_context import normalize_turn_context, read_visualization_passive_context
    from backend.conversations.visualization_state import VisualizationStateStore
    from backend.ws.passive_context import inject_visualization_passive_context, reset_passive_context_key

    front = json.loads(subprocess.run(["node", "-e", NODE], cwd=ROOT, capture_output=True, text=True, check=True).stdout)
    filesystem = {}

    class Repository:
        storage_root = Path('/in-memory/audit')
        _safe_id = staticmethod(lambda value: value)
        conversation_lifecycle = staticmethod(lambda _id: nullcontext())
        get_conversation_summary = staticmethod(lambda _id: NS(id='audit-thread'))

        def __init__(self):
            self.snapshot, self.revision, self.commits = {"history": []}, 0, 0

        def get_projection_context(self, _id):
            return self.revision, deepcopy(self.snapshot)

        def commit_turn_projection(self, _id, *, context_delta, expected_revision, **_kwargs):
            assert expected_revision == self.revision
            self.snapshot = apply_context_snapshot_delta(self.snapshot, context_delta)
            self.revision += 1
            self.commits += 1
            return NS(revision=self.revision)

    class Builder:
        _compaction_count = 0
        _history_store = NS(revision=0)

        def __init__(self):
            self.snapshot = {"history": []}

        def export_snapshot(self):
            return deepcopy(self.snapshot)

        async def inject_passive_context(self, context, _state):
            self.snapshot["history"].extend(deepcopy(context["items"]))

        def export_snapshot_delta(self, before, **_kwargs):
            return context_snapshot_delta(before, self.snapshot), 1

        def retain_recovery_snapshot(self, snapshot, _revision):
            assert snapshot == self.snapshot

        def load_snapshot(self, snapshot):
            self.snapshot = snapshot

    async def inline(function, *args, **kwargs):
        return function(*args, **kwargs)

    tree = ast.parse((ROOT / 'backend/ws/agent_runner.py').read_text())
    function = next(node for node in ast.walk(tree)
        if isinstance(node, ast.AsyncFunctionDef) and node.name == '_inject_passive_context')
    code = compile(ast.fix_missing_locations(ast.Module(body=[function], type_ignores=[])), 'actual-ws-injection-closure', 'exec')
    repository = Repository()
    store = VisualizationStateStore(repository)
    with patch('backend.conversations.visualization_state.file_mutation_locks', lambda *_: nullcontext()), \
         patch.object(VisualizationStateStore, '_read', staticmethod(lambda path: deepcopy(filesystem.get(str(path), {})))), \
         patch('backend.conversations.visualization_state.atomic_write_text', lambda path, text: filesystem.__setitem__(str(path), json.loads(text))):
        saved = store.save('local', 'audit-thread', '/audit/widget.html', {"modelContent": {"color": "blue"}, "privateContent": None})
        assert saved == {"ok": True}
        projected = read_visualization_passive_context(repository, host_id='local', thread_id='audit-thread')
        assert len(projected['items']) == 2
        cases = []
        for name, metadata in [
            ('ordinary_frontend_command', normalize_turn_context(front['command'])),
            ('queued_dispatch_control', {'_queued_user_message_dispatch': True}),
            ('explicit_context_control', {'passive_context': projected}),
        ]:
            repo, builder, reads, events = Repository(), Builder(), [], []
            runtime = NS(conversation_id='audit-thread', last_injected_passive_context_key=None, passive_context_compaction_count=None)

            def read(*args, **kwargs):
                reads.append(kwargs)
                return read_visualization_passive_context(*args, **kwargs)

            def append(kind, data):
                events.append(kind)
                return NS(event_id=str(len(events)))

            env = {"Any": Any, "internal_turn": False, "run_metadata": {"run_id": "audit-turn", **metadata},
                "thread_runtime": runtime, "reset_passive_context_key": reset_passive_context_key,
                "_assert_passive_context_owner": lambda: None, "to_thread_cancel_safe": inline,
                "read_visualization_passive_context": read, "receiving_repository": repo,
                "conversation": NS(id='audit-thread'), "run_context_builder": builder,
                "execution_journal": NS(append_lifecycle=append),
                "inject_visualization_passive_context": inject_visualization_passive_context,
                "self": NS(_conversation_projection_lock=lambda _id: asyncio.Lock()), "run_context": NS()}
            exec(code, env)
            await env['_inject_passive_context'](NS(prompt_context={}))
            row = {"case": name, "store_reads": len(reads), "injected_items": len(builder.snapshot['history']),
                "projection_commits": repo.commits, "journal_events": events}
            expected = 0 if name == 'ordinary_frontend_command' else 2
            assert row['injected_items'] == expected
            assert row['projection_commits'] == (expected // 2)
            cases.append(row)
    paths = ['frontend/src.v2/chat/sendChatMessage.ts', 'backend/ws/command_dispatcher.py', 'backend/ws/agent_runner.py',
        'backend/ws/passive_context.py', 'backend/conversations/visualization_state.py',
        'backend/conversations/visualization_passive_context.py', 'backend/conversations/visualization_projection.mjs',
        'frontend/src.v2/chat/visualizations/visualization-state-projection.ts']
    result = {"scope": __doc__, "frontend_and_reference": front, "local_save_result": saved,
        "ws_ast_range": [function.lineno, function.end_lineno], "cases": cases,
        "source_sha256": {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths}}
    Path(__file__).with_suffix('.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({"local_save_result": saved, "cases": cases, "reference_injections": len(front['reference_injections_after_duplicate'])}, indent=2))


if __name__ == '__main__':
    asyncio.run(main())
