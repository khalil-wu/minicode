/* Installed Desktop modules with in-memory host, history, telemetry and turn coordinator.
 * Runs the real QhQG -> whfw -> sendFollowUpMessage chain up to admission. No UI/network.
 */
const fs = require('node:fs'), vm = require('node:vm'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const ts = require('/Volumes/D/MiniCode/frontend/node_modules/typescript');
const bytes = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
const header = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)));
const base = 8 + bytes.readUInt32LE(4), file = '400187.2ef54b8a93.js';
const entry = header.files.webview.files.assets.files.async.files[file];
const source = bytes.subarray(base + Number(entry.offset), base + Number(entry.offset) + entry.size).toString();
const ranges = {};
function moduleText(name) {
  const start = source.indexOf(name + ':(function(');
  const end = source.indexOf('})}),', start) + 5;
  assert.ok(start >= 0 && end > start);
  ranges[name] = [start, end];
  return source.slice(start + name.length + 1, end - 1);
}
const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
let follow;
function visit(node) {
  if (ts.isFunctionExpression(node) && node.getText(tree).startsWith('async function({conversationId:e,createId:t,manager:n,resumeConversation:r,options:')) follow = node;
  ts.forEachChild(node, visit);
}
visit(tree);
assert.ok(follow);
ranges.sendFollowUpMessage = [follow.getStart(tree), follow.end];
const followFunction = vm.runInNewContext('(' + follow.getText(tree) + ')', {
  s6: () => false, n$: {uZ: class extends Error {}}, Date,
});

async function testCase(reject) {
  const dispatches = [], resumed = [], telemetry = [];
  const manager = {
    getConversationCwd: () => '/fixture', getHostId: () => 'local',
    getConversation: () => ({latestModel: 'fixture', latestCollaborationMode: null}),
    getConversationOpeningContext: async () => null,
    readThread: async id => ({thread: {id}}),
    getFollowUpContext: async () => null,
    turnCoordinator: {sendPreparedMessage: async payload => {
      dispatches.push(payload);
      if (reject) throw new Error('fixture admission rejected');
      return 'fixture-turn';
    }},
    sendFollowUpMessage: (id, options) => followFunction({conversationId: id,
      createId: () => 'fixture-message', manager, options,
      resumeConversation: async args => {resumed.push(args); return {status: 'ready'};}}),
  };
  const fixtures = {
    SRbQ: {mS: (_stack, value) => value, hk: state => {if (state.hasError) throw state.error;}},
    DBCl: {JXB: value => value, Zs6: () => null}, Ehlj: {JF: () => true},
    Dgwo: {V: () => manager}, tl5a: {B0: 'version'},
    D6V5: {I_: () => null}, XLpU: {_A: 'voice'}, zRTd: {}, OMIV: {ie: () => false}, TLjZ: {}, q7pe: {},
    iRMi: {CodexRemoteSshMessageResult: {CODEX_REMOTE_SSH_MESSAGE_RESULT_ATTEMPTED: 'attempt',
      CODEX_REMOTE_SSH_MESSAGE_RESULT_SUCCEEDED: 'success', CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED: 'failed'}},
    IV7t: {Ax: () => ({trackMessageEvent: (...args) => telemetry.push(args)})},
    dSuPU: {S: () => false}, syw5: {I: (_id, _writing, additional) => additional},
  };
  const cache = {};
  function load(id) {
    if (Object.hasOwn(fixtures, id)) return fixtures[id];
    if (cache[id]) return cache[id];
    assert.ok(['KBsB', 'whfw', 'QhQG'].includes(id), id);
    const exported = cache[id] = {};
    vm.runInNewContext(moduleText(id), {Error})({}, exported, load);
    return exported;
  }
  load.d = (target, getters, values) => {
    for (const [key, get] of Object.entries(getters)) Object.defineProperty(target, key, {get});
    Object.assign(target, values || {});
  };
  const scope = {get: key => key === 'voice' ? {phase: 'inactive'} : '0.1.0'};
  let result = null, error = null;
  try {
    result = await load('QhQG').d({scope, hostId: 'local', preferredHostId: 'local',
      prompt: 'fixture follow-up', sourceThreadId: 'fixture-caller', threadId: 'fixture-target',
      toolName: 'send_message_to_thread'});
  } catch (caught) {error = caught.message;}
  assert.equal(dispatches.length, 1);
  assert.equal(resumed.length, 1);
  const dispatch = dispatches[0];
  assert.equal(dispatch.start.request.toolOutput.namespace, 'codex_app');
  assert.equal(dispatch.start.request.toolOutput.name, 'send_message_to_thread');
  assert.equal(dispatch.start.request.input.length, 0);
  assert.equal(dispatch.steer.toolOutput.output, dispatch.start.request.toolOutput.output);
  assert.equal(error, reject ? 'fixture admission rejected' : null);
  if (!reject) assert.equal(result.threadId, 'fixture-target');
  return {case: reject ? 'admission_rejected' : 'admission_accepted', result, error, resumed,
    dispatches, telemetry};
}
(async () => {
  const cases = [await testCase(false), await testCase(true)];
  const output = {reference: file, sha256: crypto.createHash('sha256').update(source).digest('hex'),
    ranges, offset_unit: 'UTF-16 code units, end exclusive', cases,
    scope: 'Actual installed QhQG, whfw, KBsB modules and complete follow-up preparation function. Host/history/telemetry/disposal dependencies are fixtures; actual prepared submission is captured at the turn coordinator boundary, with acceptance/rejection controls. No actual thread, IPC, provider or UI. Creation and coordinator dispatch consumers are separately source-reviewed.'};
  fs.writeFileSync(__filename.replace(/\.cjs$/, '.json'), JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify(output, null, 2));
})();
