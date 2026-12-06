/* Complete installed QDwu dispatcher, DKhY worktree operation and f5n5 status store.
 * Git/native IPC, app state, fork/archive/follow-up and disposal are memory fixtures.
 * Executes real orchestration, not native Git mutations or a live reference app.
 */
const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
const crypto = require('node:crypto'), path = require('node:path');
const {z} = require(path.resolve(__dirname, '../../../frontend/node_modules/zod'));
const bytes = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
const header = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12))), base = 8 + bytes.readUInt32LE(4);
const file = '400187.2ef54b8a93.js', entry = header.files.webview.files.assets.files.async.files[file];
const source = bytes.subarray(base + Number(entry.offset), base + Number(entry.offset) + entry.size).toString();
const ranges = {};
function moduleSource(id) {
  const start = source.indexOf(id + ':(function(');
  const nextId = {QDwu: 'jh91', DKhY: 'ivPw', f5n5: 'QDwu'}[id];
  const end = source.indexOf(',' + nextId + ':(function(', start);
  assert.ok(start > 0 && end > start); ranges[id] = [start, end];
  return source.slice(start + id.length + 1, end);
}
const modules = Object.fromEntries(['QDwu', 'DKhY', 'f5n5'].map(id => [id, moduleSource(id)]));
function fixture(mode) {
  const calls = [], atoms = new Map(), local = {id: 'local', display_name: 'Fixture host'};
  const keys = Object.fromEntries(['host', 'remotes', 'threadHost', 'queued', 'roots', 'intl', 'pins'].map(x => [x, Symbol(x)]));
  const intl = {formatMessage: (value, args) => value.defaultMessage || value.id};
  const scope = {
    get(atom, id) {
      if (atom === keys.host) return local;
      if (atom === keys.remotes) return [];
      if (atom === keys.threadHost) return 'local';
      if (atom === keys.queued) return 0;
      if (atom === keys.roots) return ['/fixture/checkout'];
      if (atom === keys.intl) return intl;
      if (atom === keys.pins) return false;
      return atoms.get(atom)?.get(id) ?? null;
    },
    set(atom, id, update) {
      if (!atoms.has(atom)) atoms.set(atom, new Map());
      const map = atoms.get(atom), old = map.get(id) ?? null;
      map.set(id, typeof update === 'function' ? update(old) : update);
    },
  };
  const conversation = {cwd: '/fixture/checkout', workspaceKind: 'project', title: 'Fixture task', rolloutPath: '/fixture/rollout.jsonl'};
  const host = {
    resumeConversation: async args => {calls.push(['resume', args.conversationId]);},
    getConversation: async () => conversation,
    subscribe: async ({listener}) => {listener([]); return {fixture: true};},
    archiveConversation: async id => {calls.push(['archive', id]);},
    setThreadTitle: async () => {},
  };
  const worker = {
    subscribe: () => () => {},
    request: async ({method, params}) => {
      calls.push([method, params]);
      switch (method) {
        case 'stable-metadata': return {root: '/fixture/checkout'};
        case 'current-branch': case 'default-branch': return {branch: 'main'};
        case 'resolve-worktree-for-thread': return {worktreeGitRoot: null, worktreeWorkspaceRoot: null, hasUncommittedChanges: false};
        case 'move-thread-to-worktree': return mode === 'failure'
          ? {status: 'error', message: 'fixture move rejected', rollbackErrors: [], execOutput: null}
          : {status: 'success', warnings: []};
        default: throw Error('Unexpected Git method ' + method);
      }
    },
  };
  const deps = {
    SRbQ: {mS: (_stack, value) => value, hk: stack => {if (stack.hasError) throw stack.error;}},
    Q4vP: {Bt: () => false}, i5ac: (items, key) => items.filter((v, i) => items.findIndex(w => key(v) === key(w)) === i),
    DBCl: {JXB: v => v, mj9: v => v, DIv: v => v, n9x: () => false, Ugj: {branchPrefix: 'branch-prefix'}, Rt_: String, gYy: v => v},
    lkCH: {u: () => {let resolve; const promise = new Promise(r => {resolve = r;}); return {promise, resolve};}},
    bVzl: {MX: local, pQ: 'handoff_thread', Ox: 'get_handoff_status'},
    ASxG: {rej: z.object, YjP: z.string, aig: z.number},
    QhQG: {d: async value => {calls.push(['followUp', value]);}},
    Dgwo: {V: () => host}, Um05: {Z: text => ({success: false, contentItems: [{type: 'inputText', text}]})},
    tl5a: {qX: keys.threadHost, m8: keys.roots}, shRG: {jQ: () => ({})},
    BM7T: {Lj: () => ({}), WE: () => {calls.push(['transferBrowser']);}, qI: {}},
    usht: {K9: keys.queued}, QCJe: {}, PfPw: {mO: keys.host},
    ywWc: {Kd: async () => ({codexHome: '/fixture/codex', worktreesSegment: 'worktrees'})},
    svjy: {g: keys.intl}, RxJY: {Z: () => 'codex/fixture-task'}, tPpX: {},
    Fi6J: {C: async () => {calls.push(['ensureIdle']);}},
    Pet3: {a: ['create-new-worktree', 'stash-source-changes', 'checkout-local-branch', 'stash-target-worktree-changes', 'checkout-worktree-branch', 'apply-changes-to-worktree', 'switching-thread']},
    G9Ba: {}, jg2J: {}, ay73: {XF: keys.pins}, qj4H: {}, AzNg: {},
    GaA7: {appServices: {detachedWindows: {beginThreadHandoff: async () => null}}},
    ndjw: {Qh: keys.remotes}, RxZZ: {CN: () => 'codex/'}, OMIV: {ie: () => false},
    WFY2: {v: {warning: () => {}}}, bnxy: {}, iQgv: {V: () => worker},
    Q840: {bD: () => Symbol('status')}, OWtl: {u: Symbol('unused')},
    DD2M: {A: () => 'fixture-stream'}, HScd: {s: () => {}}, MiZI: {dp: async () => {}},
    J43j: {WK: v => v.id}, sJNG: {z: async v => v}, q77y: {P: async v => v},
    Gxlk: {S: () => ({createBranch: async args => {calls.push(['createBranch', args]); return {status: 'success'};}})},
    oKj2: {Q: () => ({create: async args => {calls.push(['createWorktree', args]); return {worktreeGitRoot: '/fixture/worktree', worktreeWorkspaceRoot: '/fixture/worktree'};}})},
    QYK3: {e: () => ({setOwnerThread: async args => {calls.push(['setOwner', args]);}})},
    dg06: {F: v => [v]}, mLJd: {f: async (_scope, _host, args) => {calls.push(['fork', args]); return {conversationId: 'fixture-destination'};}},
    grmW: {b: async () => {}}, FaP8: {o: async () => {}},
  };
  function load(id) {
    if (deps[id]) return deps[id];
    assert.ok(modules[id], 'Missing dependency ' + id);
    const out = {}; deps[id] = out;
    vm.runInNewContext(modules[id], {setTimeout, clearTimeout, Error, Map, Promise})(null, out, load);
    return out;
  }
  load.n = value => () => value;
  load.d = (out, getters, values) => {Object.assign(out, values); for (const [key, getter] of Object.entries(getters)) Object.defineProperty(out, key, {get: getter});};
  return {api: load('QDwu'), scope, calls};
}
(async () => {
  const cases = [];
  for (const mode of ['success', 'failure', 'self']) {
    const {api, scope, calls} = fixture(mode);
    const result = await api.YX({scope, argumentsValue: {threadId: 'fixture-target', followUpPrompt: 'fixture follow-up'},
      callId: 'fixture-operation', callingThreadId: mode === 'self' ? 'fixture-target' : 'fixture-caller',
      queryClient: {invalidateQueries: () => {}}, crossHostHandoffEnabled: false});
    if (mode === 'self') {
      assert.equal(result.success, false); assert.equal(calls.length, 0);
      cases.push({mode, result, calls}); continue;
    }
    await new Promise(resolve => setImmediate(resolve));
    const status = await api.FA({scope, argumentsValue: {operationId: 'fixture-operation'}});
    const value = JSON.parse(status.contentItems[0].text);
    assert.equal(value.status, mode === 'success' ? 'success' : 'error');
    assert.ok(calls.some(c => c[0] === 'createWorktree'));
    assert.ok(calls.some(c => c[0] === 'move-thread-to-worktree'));
    assert.equal(calls.some(c => c[0] === 'followUp'), mode === 'success');
    assert.equal(calls.some(c => c[0] === 'archive'), mode === 'success');
    cases.push({mode, immediate: JSON.parse(result.contentItems[0].text), status: value, calls});
  }
  const output = {reference: file, sha256: crypto.createHash('sha256').update(source).digest('hex'), ranges,
    offset_unit: 'UTF-16 end exclusive', cases,
    scope: 'Complete installed QDwu + DKhY + f5n5 orchestration executes. Git worker, native worktree services, app state, schema library mapping, fork, archive, follow-up, ownership, disposables and UI services are explicit fixtures. No reference app process, native Git mutation, real threads, network, UI or provider.'};
  fs.writeFileSync(__filename.replace(/\.cjs$/, '.json'), JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({cases: cases.map(c => ({mode:c.mode, status:c.status?.status ?? c.result.success})), ranges}, null, 2));
})().catch(error => {console.error(error); process.exitCode = 1;});
