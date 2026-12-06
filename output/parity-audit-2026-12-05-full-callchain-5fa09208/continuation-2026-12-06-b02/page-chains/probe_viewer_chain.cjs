/* Executes current production modules. All storage, app/native I/O and catalog data are memory fixtures. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '../../../..');
const ts = require(path.join(ROOT, 'frontend/node_modules/typescript'));
const asar = require(path.join(ROOT, 'desktop/node_modules/@electron/asar'));
const ARCHIVE = '/Applications/ChatGPT.app/Contents/Resources/webview.asar';
const refs = [];
function referenceModules(name) {
  const raw = asar.extractFile(ARCHIVE, name);
  const source = raw.toString();
  const modules = vm.runInNewContext(source.replace(/export const /g, 'const ') + '\n__webpack_modules__', { console, crypto: {randomUUID: () => 'fixture-resource'} });
  return { modules, source, name, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}
function loadRef(bundle, id, deps) {
  const fn = bundle.modules[id];
  assert.equal(typeof fn, 'function', id);
  const text = fn.toString();
  const start = bundle.source.indexOf(text);
  refs.push({ archive: ARCHIVE, path: bundle.name, sha256: bundle.sha256, module: id,
    utf16_range: [start, start + text.length], execution: 'complete-module-with-explicit-import-fixtures' });
  const req = key => {
    if (!(key in deps)) throw new Error(`Missing reference import ${key} in ${id}`);
    return deps[key];
  };
  req.d = (target, getters, values) => {
    for (const [key, getter] of Object.entries(getters)) Object.defineProperty(target, key, { get: getter });
    Object.assign(target, values);
  };
  const out = {};
  fn({}, out, req);
  return out;
}
const localReads = [];
function loadLocal(relative, deps, globals = {}, append = '') {
  const filename = path.join(ROOT, relative);
  const source = fs.readFileSync(filename, 'utf8');
  localReads.push({path: relative, sha256: crypto.createHash('sha256').update(source).digest('hex')});
  const code = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX}}).outputText;
  const out = {};
  vm.runInNewContext(code + append, {exports: out, require: key => {
    if (!(key in deps)) throw new Error(`Missing local import ${key} in ${relative}`);
    return deps[key];
  }, console, URL, AbortController, crypto: {randomUUID: () => 'fixture-resource'}, ...globals}, {filename});
  return out;
}
const utility = loadLocal('frontend/src.v2/lib/plugin-viewer-preferences.ts', {});
const viewer = {hostId: 'local', server: 'fixture-viewer', serverTitle: 'Fixture Viewer',
  tool: {name: 'open'}, resourceUri: 'ui://viewer', pluginId: 'fixture-plugin',
  title: 'Fixture Viewer', extensions: ['csv']};
const identity = utility.pluginViewerIdentity(viewer);
const entryKey = JSON.stringify(['local', 'csv']);
const basename = p => p.replaceAll('\\', '/').split('/').pop();
const common = referenceModules('webview/assets/async/710843.f4148803f3.js');
const matching = loadRef(common, 'uRNh', {onoy: {}, L2wj: {}, GaA7: {}, yI91: {}, bnxy: {Q0: basename}});
const resolution = loadRef(common, 'nTsp', {w7Qu: {}, bWX0: {}, uRNh: matching,
  pMIa: {}, MWrm: {}, lCie: {}, bnxy: {Q0: basename}});
const openBundle = referenceModules('webview/assets/async/668163.b008e69f5e.js');
const queueBundle = referenceModules('webview/assets/async/390843.fa0cf2a108.js');

async function localOpen(prefs, options = {}, line) {
  const events = [];
  const store = loadLocal('frontend/src.v2/lib/plugin-viewer-store.ts', {
    react: {}, '../desktop/runtime': {isDesktop: () => true,
      getDesktopPreferences: async () => ({preferredViewers: prefs, preferredUrlViewers: {}})},
    '../protocol/settings-host': {currentSettingsHost: () => ({id: 'local'}), settingsRequest: async (host, method, args) => {
      events.push({method, args});
      return method === 'read-viewer-catalog' ? {hostId: host, fileViewers: [viewer], urlViewers: []} : {fixture: true};
    }}, '../chat/mcp-apps/app-surfaces': {mountAndOpenMcpAppPanel: () => events.push({method: 'mount-panel'})},
    './plugin-viewer-preferences': utility, './workspace-path': {normalizeWorkspaceRoot: x => x || ''},
  });
  const local = loadLocal('frontend/src.v2/lib/open-preferred-target.ts', {
    '../desktop/runtime': {isDesktop: () => true, desktop: () => ({openPreferredPath: async (...args) => {
      events.push({method: 'native-default', args}); return {openInEditor: false};
    }})}, '../chat/openWebInBrowser': {}, '../chat/openWebTarget': {}, '../stores/browser-workbench': {},
    '../workspace/openWorkspaceFolder': {openWorkspaceSourceFile: () => events.push({method: 'builtin'})},
    './workspace-path': {normalizeWorkspacePath: x => x},
    '../overlays/ToastContainer': {pushToast: x => {throw new Error(`Unexpected toast: ${x}`);}},
    '../stores': {useAppStore: {getState: () => ({workingDirectory: '/fixture', conversationId: 'fixture-chat'})}},
    '../../../desktop/native-open-file-extensions.json': [], './shortcut-navigation': {},
    '../protocol/settings-host': {currentSettingsHost: () => ({id: 'local'})},
    './plugin-viewer-preferences': utility, './plugin-viewer-store': store,
  });
  await local.openPreferredFile('/fixture/report.csv', '/fixture', line, undefined, options);
  return {destination: events.some(x => x.method === 'open-plugin-viewer') ? 'plugin' : 'builtin/native-default', events};
}
function referenceOpen(prefs, options = {}, line) {
  const events = [];
  const deps = Object.fromEntries(['iRMi','J6j4','zd8w','dbK8','ZU27','w7Qu','fOao','IUZu','bWX0','nTsp','rkO4','H5w6','XBPR','Rui1','crkW','u0X2','uRNh','Wv1R','UwXS','yGJW','tSEg','V3rO','RxZZ','kfGJ','tP2m','wHZy','XXJV','bnxy','QpPI','UaWr','epmH','KCCt','T55J','V7Ds'].map(x => [x, {}]));
  Object.assign(deps, {
    iRMi: {CodexMcpExtensionAction: 'event'}, J6j4: {qUh: {preferredViewers: 'prefs'}},
    dbK8: {C: () => false}, ZU27: {It: {tabs$: 'tabs'}}, nTsp: resolution,
    H5w6: {t9: () => {}}, u0X2: {zD: () => ({})}, uRNh: matching, Wv1R: {Jy: 'catalog'},
    UwXS: {getMcpExtensionFileViewerTabId: () => 'fixture-tab', openMcpExtensionFileViewerSidePanelTab: (_e, candidate, file) => {
      events.push({method: 'open-plugin-viewer', identity: resolution.eX(candidate), file}); return 'fixture-tab';
    }}, yGJW: {yy: () => {}}, tSEg: {Rj: 'blocked'}, V3rO: {l7: 'owner'},
    RxZZ: {CN: () => prefs}, kfGJ: {fI: 'local'}, XXJV: {KE: () => null},
    // The first built-in fallback boundary intentionally stops execution. No claim about its renderer.
    V7Ds: {o: () => {throw Object.assign(new Error('Built-in fallback reached'), {fixtureFallback: true});}},
  });
  const reference = loadRef(openBundle, 'coFq', deps);
  const context = {get: token => token === 'catalog' ? [viewer] : token === 'tabs' ? [] : false,
    getOwnValue: () => ({clientThreadId: 'fixture-chat'})};
  let result;
  try { result = reference.u(context, '/fixture/report.csv', {...options, ...(line == null ? {} : {line})}); }
  catch (err) { if (!err.fixtureFallback) throw err; result = {viewer: 'builtin-fallback'}; }
  return {destination: events.length ? 'plugin' : 'builtin/native-default', result, events};
}
function webStore(storage, fail) {
  return loadLocal('frontend/src.v2/lib/plugin-viewer-store.ts', {
    react: {}, '../desktop/runtime': {isDesktop: () => false},
    '../protocol/settings-host': {}, '../chat/mcp-apps/app-surfaces': {},
    './plugin-viewer-preferences': utility, './workspace-path': {},
  }, {window: {localStorage: {getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => {if (fail()) throw new Error('QuotaExceededError fixture'); storage.set(key, value);}}}});
}
function localSidePanelOpen(prefs) {
  const events = [];
  const owner = {scopeId: 'conversation:fixture-chat', conversationId: 'fixture-chat', executionCwd: '/fixture', browserRoot: '/fixture'};
  const source = fs.readFileSync(path.join(ROOT, 'frontend/src.v2/stores/workspace-slice.ts'), 'utf8');
  const ast = ts.createSourceFile('workspace.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let action;
  const visit = node => {
    if (ts.isPropertyAssignment(node) && node.name.getText(ast) === 'openWorkspaceFileTab') action = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  };
  visit(ast); assert.ok(action);
  const state = {workingDirectory: '/fixture', conversationId: 'fixture-chat', conversations: [], workspaceFileTabs: [],
    reconcileWorkspaceFileTabs() {}, activateWorkspaceFileTab: id => events.push({method: 'activate-workspace-file-tab', id})};
  const actionJs = ts.transpileModule(`const open = (${action}); open;`, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText;
  state.openWorkspaceFileTab = vm.runInNewContext(actionJs, {get: () => state,
    set: fn => Object.assign(state, fn(state)), reconcileWorkspaceFileReference: (o, p) => ({owner: o, path: p}),
    workspaceRequestPath: p => p.replace('/fixture/', ''), workspaceRootsEqual: (a,b) => a === b,
    uniqueMessageId: prefix => `${prefix}-fixture`, saveFiles: tabs => tabs});
  const module = loadLocal('frontend/src.v2/chat/openAttachmentPreview.ts', {
    '../hooks/useWebSocket': {}, '../overlays/ToastContainer': {pushToast: x => {throw new Error(x);}},
    '../i18n': {translateApp: x => x}, '../protocol/api': {},
    '../protocol/file-workspace': {fileWorkspaceOwner: () => owner, workspaceFileAbsolutePath: (_o,p) => p},
    '../protocol/ws-outbox': {}, '../stores': {useAppStore: {getState: () => state}},
    '../lib/open-preferred-target': {openPreferredFile: () => {throw new Error('Preferred native path must not run for plain side-panel click');}},
    '../desktop/runtime': {desktop: () => ({preferences: {get: async () => ({preferredViewers: prefs})}}), runtime: () => ({}), isDesktop: () => true},
    '../stores/browser-workbench': {}, './openWebInBrowser': {}, '../lib/media-types': {},
    '../lib/artifact-projection': {}, './previewRequestScope': {},
  }, {navigator: {platform: 'MacIntel'}});
  assert.equal(module.openWorkspaceFileLink({path: '/fixture/report.csv', workspaceRoot: '/fixture'}, {}), true);
  assert.equal(state.workspaceFileTabs.length, 1);
  return {destination: 'builtin-workspace-file-tab', available_preferences: prefs, tab: state.workspaceFileTabs[0], events,
    boundary: 'Actual openWorkspaceFileLink, openWorkspaceFilePreview and source-extracted openWorkspaceFileTab; path reconciliation and persistence are memory fixtures. Sidebar renderer not mounted.'};
}
function fileRowHarness(store, initialPreferences) {
  let state = [], cursor = 0, preferences = initialPreferences;
  const jsx = (type, props) => ({type, props});
  const component = loadLocal('frontend/src.v2/overlays/FileTypeHandlersTab.tsx', {
    react: {useMemo: f => f(), useState: initial => {
      const slot = cursor++; if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
      return [state[slot], value => {state[slot] = typeof value === 'function' ? value(state[slot]) : value;}];
    }}, 'react/jsx-runtime': {jsx, jsxs: jsx}, '../components/SelectMenu': {SelectMenu: 'SelectMenu'},
    '../hooks/usePluginViewerCatalog': {}, '../hooks/useSettingsHost': {}, '../i18n': {useI18n: () => ({t: x => x})},
    '../lib/icons': {}, '../lib/plugin-viewer-preferences': utility, '../lib/plugin-viewer-store': store,
    './SettingsHostIcon': {}, './FileTypeHandlersTab.css': {},
  }, {}, '\nexports.__auditRow = FileExtensionRow;');
  return {render: next => {if (next) preferences = next; cursor = 0; return component.__auditRow({hostId:'local', extension:'csv', catalog:[viewer], preferredViewers:preferences});},
    state: () => [...state]};
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object' || !tree.props) return [];
  return [tree, ...nodes(tree.props.children)];
}
const settle = async () => {for (let i = 0; i < 3; i++) await new Promise(setImmediate);};

(async () => {
  const cases = [];
  for (const [name, prefs] of [['side-panel-saved-plugin', {[entryKey]: identity}], ['side-panel-no-saved-preference', {}]]) {
    const local = localSidePanelOpen(prefs);
    const reference = referenceOpen(prefs);
    assert.equal(reference.destination, 'plugin');
    cases.push({name, local, reference, passed: true});
  }
  for (const sample of [
    {name: 'no-saved-preference', prefs: {}, expectedLocal: 'builtin/native-default', expectedReference: 'plugin'},
    {name: 'unavailable-saved-viewer', prefs: {[entryKey]: 'removed-viewer'}, expectedLocal: 'builtin/native-default', expectedReference: 'plugin'},
    {name: 'explicit-built-in-preference', prefs: {[entryKey]: 'default'}, expectedLocal: 'builtin/native-default', expectedReference: 'builtin/native-default'},
    {name: 'valid-saved-viewer', prefs: {[entryKey]: identity}, expectedLocal: 'plugin', expectedReference: 'plugin'},
    {name: 'explicit-viewer', prefs: {}, options: {fileViewer: identity}, expectedLocal: 'plugin', expectedReference: 'plugin'},
    {name: 'explicit-built-in-option', prefs: {}, options: {fileViewer: 'default'}, expectedLocal: 'builtin/native-default', expectedReference: 'builtin/native-default'},
    {name: 'line-navigation-bypasses-viewer', prefs: {[entryKey]: identity}, line: 7, expectedLocal: 'builtin/native-default', expectedReference: 'builtin/native-default'},
  ]) {
    const local = await localOpen(sample.prefs, sample.options, sample.line);
    const reference = referenceOpen(sample.prefs, sample.options, sample.line);
    assert.equal(local.destination, sample.expectedLocal, sample.name);
    assert.equal(reference.destination, sample.expectedReference, sample.name);
    cases.push({name: sample.name, local, reference, passed: true});
  }
  const storage = new Map([['minicode:preferredViewers', JSON.stringify({[entryKey]: 'default'})]]);
  let fail = true;
  const web = webStore(storage, () => fail);
  const row = fileRowHarness(web, {[entryKey]: 'default'});
  nodes(row.render()).find(n => n.type === 'SelectMenu').props.onValueChange(identity);
  await settle();
  const failedRow = row.render((await web.readPluginViewerPreferences()).preferredViewers);
  assert.equal(nodes(failedRow).filter(n => n.props.role === 'alert').length, 0);
  assert.equal(nodes(failedRow).find(n => n.type === 'SelectMenu').props.value, 'default');
  assert.deepEqual(row.state(), [null, false, false]);
  cases.push({name:'web-storage-failure-row-feedback', passed:true, attempted:identity,
    displayed:'default', alerts:0, pendingSelection:null, saving:false, saveFailed:false,
    boundary:'Complete production row rendered with in-memory React hooks/JSX. No browser DOM.'});
  const optimistic = await web.savePreferredFileViewer('local', 'csv', identity);
  const reread = await web.readPluginViewerPreferences();
  assert.equal(optimistic[entryKey], identity);
  assert.equal(reread.preferredViewers[entryKey], 'default');
  cases.push({name: 'web-storage-write-failure', passed: true, promise: 'fulfilled',
    returned: optimistic[entryKey], persisted: reread.preferredViewers[entryKey], boundary: 'Injected localStorage write exception; no real browser quota exhausted.'});
  fail = false;
  await web.savePreferredFileViewer('local', 'csv', identity);
  assert.equal((await web.readPluginViewerPreferences()).preferredViewers[entryKey], identity);
  cases.push({name: 'web-storage-recovery-control', passed: true, persisted: identity});
  let refFail = true, written;
  const queue = loadRef(queueBundle, 'GWdg', {J6j4: {qUh: {preferredViewers: 'prefs'}},
    RxZZ: {LA: async () => ({[entryKey]: 'default'}), gc: async (_context, _key, value) => {
      if (refFail) throw new Error('Storage failure fixture'); written = value;
    }}});
  const context = {queryClient: {}};
  await assert.rejects(queue.$(context, entryKey, identity), /Storage failure fixture/);
  refFail = false;
  await queue.$(context, entryKey, identity);
  assert.equal(written[entryKey], identity);
  cases.push({name: 'reference-storage-rejection-and-queue-recovery', passed: true,
    firstPromise: 'rejected', secondPromise: 'fulfilled', boundary: 'Actual serialized-write module; storage adapter is a fixture.'});
  const result = {head: require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {cwd: ROOT, encoding: 'utf8'}).trim(),
    fixture_boundary: 'Production TS modules and installed reference modules; catalog, preferences, app/native actions and MCP transports are explicit in-memory fixtures. No Electron UI, plugin execution, native file open, model, network, or user data.',
    cases, references: [...new Map(refs.map(r => [r.path + ':' + r.module, r])).values()],
    local_sources: [...new Map(localReads.map(r => [r.path, r])).values()]};
  fs.writeFileSync(path.join(__dirname, 'probe_viewer_chain.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({cases: cases.length, passed: cases.filter(x => x.passed).length, destinations: cases.filter(x => x.reference?.destination).map(x => [x.name, x.local.destination, x.reference.destination])}));
})().catch(error => {console.error(error); process.exitCode = 1;});
