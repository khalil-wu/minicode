/* Complete installed wait service and helpers; in-memory host/activity/event fixtures.
 * No reference app UI, real threads, provider or native IPC runs here.
 */
const fs = require('node:fs'), vm = require('node:vm'), crypto = require('node:crypto');
const assert = require('node:assert/strict'), {isDeepStrictEqual} = require('node:util');
const bytes = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
const header = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)));
const base = 8 + bytes.readUInt32LE(4), file = '337991.769b9ee7ca.js';
const entry = header.files.webview.files.assets.files.async.files[file];
const source = bytes.subarray(base + Number(entry.offset), base + Number(entry.offset) + entry.size).toString();
const start = source.indexOf('let rK,rZ='), end = source.indexOf('var r4=', start);
assert.ok(start > 0 && end > start);
const projectionEntry = header.files.webview.files.assets.files.async.files['400187.2ef54b8a93.js'];
const projectionSource = bytes.subarray(base + Number(projectionEntry.offset), base + Number(projectionEntry.offset) + projectionEntry.size).toString();
const projectionStart = projectionSource.indexOf('SqiK:(function(');
const projectionEnd = projectionSource.indexOf('})}),', projectionStart) + 5;
const projection = {};
const dependencies = () => new Proxy({}, {get: () => {throw Error('Unexpected item-format dependency');}});
dependencies.d = (target, _getters, values) => Object.assign(target, values);
vm.runInNewContext(projectionSource.slice(projectionStart + 5, projectionEnd - 1))({}, projection, dependencies);
const Service = vm.runInNewContext(source.slice(start, end) + ';rX', {
  AbortController, AbortSignal, Error, WeakRef, Date, setTimeout, clearTimeout, setInterval, clearInterval,
  crypto: {randomUUID: () => 'fixture-generation'},
  rW: {u: () => {let resolve; const promise = new Promise(r => {resolve = r;}); return {promise, resolve};}},
  rB: {_: async (promise, signal) => {signal.throwIfAborted(); const value = await promise; signal.throwIfAborted(); return value;}},
  rF: () => isDeepStrictEqual,
  r$: projection,
});
const plain = value => JSON.parse(JSON.stringify(value));
function fixture() {
  let state = {thread: {id: 'fixture-target', hostId: 'local', status: {type: 'active', activeFlags: []}},
    latestTurn: {id: 'fixture-turn', status: 'inProgress'}, latestAssistantMessage: null,
    latestToolMarker: null, activityComplete: true};
  const listeners = new Set();
  const manager = {getHostId: () => 'local', readThreadActivity: async () => structuredClone(state),
    readThread: async () => ({thread: {id: 'fixture-target'}}),
    addNotificationCallback: (_methods, callback) => {listeners.add(callback); return () => listeners.delete(callback);},
    addThreadDeletedListener: () => () => {}};
  const service = new Service({getManagers: () => [manager], subscribe: () => () => {}});
  return {service, state, listeners, target: {threadId: 'fixture-target', hostId: 'local'}};
}
(async () => {
  const rows = [];
  {
    const {service, target} = fixture();
    const result = await service.waitForThreads({targets: [target], timeoutMs: 35});
    assert.equal(result.timedOut, true); assert.equal(result.wake, null);
    rows.push({case: 'active_run_without_cursor', result: plain(result)});
  }
  for (const flag of ['waitingOnApproval', 'waitingOnUserInput']) {
    const {service, target, state, listeners} = fixture();
    const snapshot = await service.pollThread(target);
    const waiting = service.waitForThreads({targets: [{...target, afterCursor: snapshot.cursor}], timeoutMs: 100});
    await new Promise(resolve => setTimeout(resolve, 5));
    state.thread.status = {type: 'active', activeFlags: [flag]};
    for (const listener of listeners) listener({method: 'thread/status/changed',
      params: {threadId: target.threadId, status: state.thread.status}});
    const result = await waiting;
    assert.equal(result.timedOut, false); assert.equal(result.wake.reason, 'actionableStatus');
    rows.push({case: flag, result: plain(result)});
  }
  {
    const {service, target, state} = fixture();
    const snapshot = await service.pollThread(target);
    state.latestAssistantMessage = {id: 'fixture-progress', turnId: 'fixture-turn', phase: 'commentary', text: 'fixture progress'};
    const result = await service.waitForThreads({targets: [{...target, afterCursor: snapshot.cursor}], timeoutMs: 35});
    assert.equal(result.timedOut, true); assert.equal(result.wake, null);
    assert.equal(result.polls[0].changed, true);
    rows.push({case: 'commentary_only_while_running', result: plain(result)});
  }
  {
    const {service, target} = fixture(), controller = new AbortController();
    let settled = false;
    const waiting = service.waitForThreads({targets: [target], signal: controller.signal})
      .then(result => {settled = true; return result;}, error => {settled = true; return {error: error.message};});
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(settled, false);
    controller.abort(new Error('fixture stops default wait'));
    const result = await waiting;
    assert.equal(result.error, 'fixture stops default wait');
    rows.push({case: 'omitted_timeout_remains_pending', observed_pending_until_fixture_abort: true, result});
  }
  const output = {reference: file, sha256: crypto.createHash('sha256').update(source).digest('hex'),
    ranges: {complete_wait_service_and_helpers: [start, end], complete_SqiK_projection: [projectionStart, projectionEnd]},
    projection_sha256: crypto.createHash('sha256').update(projectionSource).digest('hex'),
    offset_unit: 'UTF-16, end exclusive', cases: rows,
    scope: 'Complete installed rX service and helpers execute with synthetic thread/activity/event host. Promise helper, abortable host read and identity generation are fixtures; the fixture host read only handles already-resolved reads. No actual reference app process, threads, UI, native IPC, Rust compilation or provider. Omitted timeout is observed pending for 25 ms and then explicitly aborted; its 120000 ms default is source-reviewed, not awaited.'};
  fs.writeFileSync(__filename.replace(/\.cjs$/, '.json'), JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify(output, null, 2));
})().catch(error => {console.error(error); process.exitCode = 1;});
