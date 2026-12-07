// Execute unchanged production components/helpers at explicit in-memory boundaries.
// No React DOM, user settings, network transport, or model calls.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '../../../..');
const ts = require(path.join(root, 'frontend/node_modules/typescript'));
const asar = require(path.join(root, 'desktop/node_modules/@electron/asar'));
const archive = '/Applications/ChatGPT.app/Contents/Resources/webview.asar';
const evidence = [];
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const jsx = (type, props, key) => ({ type, props: props || {}, key });
const react = { useMemo: f => f(), useState: x => [x, () => {}], useEffect() {},
  useLayoutEffect() {}, useRef: x => ({ current: x }), useSyncExternalStore: (_, get) => get() };
function loadTs(relative, mocks, append = '') {
  const bytes = fs.readFileSync(path.join(root, relative));
  evidence.push({ path: relative, sha256: hash(bytes) });
  const code = ts.transpileModule(bytes.toString() + append, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: name => {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
    if (Object.hasOwn(mocks, name)) return mocks[name];
    return {};
  }, navigator: { platform: 'MacIntel' }, Intl, Set, Map, console }, { filename: relative });
  return exports;
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...nodes(tree.props?.children), ...nodes(tree.props?.control)];
}
function extractModule(resource, name) {
  const bytes = asar.extractFile(archive, resource), text = bytes.toString();
  const ast = ts.createSourceFile(resource, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let found;
  function visit(node) {
    if ((ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node)) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, name);
  evidence.push({ archive, resource, module: name, sha256: hash(bytes),
    utf16Range: [found.getStart(ast), found.end], rangeConvention: 'zero-based end-exclusive' });
  return found.getText(ast);
}
function webpackModule(source, name, mocks) {
  const exports = {};
  const module = { exports };
  const req = key => { assert.ok(Object.hasOwn(mocks, key), `unstubbed ${key}`); return mocks[key]; };
  req.d = (target, a, b) => { for (const [key, getter] of Object.entries(a))
    Object.defineProperty(target, key, { get: getter });
    if (b) Object.assign(target, b);
  };
  vm.runInNewContext(`({${source}})[${JSON.stringify(name)}](module, out, req)`, { module, out: exports, req, Intl, Symbol });
  return module.exports;
}
async function main() {
  let state = { conversationId: 'chat-a', isStreaming: false, messages: [], workbenchPreferences: {} };
  const store = Object.assign(select => select(state), { getState: () => state });
  let fail = false;
  const requests = [];
  const tier = loadTs('frontend/src.v2/composer/serviceTierState.ts', {
    '../stores': { useAppStore: store }, '../protocol/ws-outbox': {
      commandResultSucceeded: r => r.level === 'success',
      sendClientCommandAwaitResult: async payload => { requests.push(payload); return fail
        ? { level: 'error', message: 'fixture rejected' }
        : { level: 'success', data: { service_tier: payload.service_tier } }; },
    },
  });
  const general = loadTs('frontend/src.v2/overlays/GeneralTab.tsx', {
    '../stores': { useAppStore: store },
    '../i18n': { useI18n: () => ({ t: x => x, locale: 'en-US' }) },
    '../desktop/runtime': { isDesktop: () => true, desktop: () => ({ platformInfo: { platform: 'darwin' } }) },
    '../hooks/useDesktopPreferences': { useDesktopPreferences: () => ({ preferences: {}, update() {} }) },
    '../hooks/useDesktopPreferenceTargets': { useDesktopPreferenceTargets: () => ({ targets: null }) },
    '../composer/serviceTierState': tier,
  }, '\nexport { GeneralExperiencePreferences, DesktopGeneralPreferences };');
  const speed = () => nodes(general.GeneralExperiencePreferences({ active: true }))
    .find(x => x.props['data-testid'] === 'general-speed-segmented');
  const buttons = () => nodes(speed()).filter(x => x.props.role === 'radio');
  const cases = [];
  assert.deepEqual(buttons().map(x => x.props['data-value']), ['standard', 'fast', 'flex']);
  buttons().find(x => x.props['data-value'] === 'fast').props.onClick();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(requests.at(-1).conversation_id, 'chat-a');
  assert.equal(tier.getServiceTier('chat-a'), 'fast');
  assert.equal(tier.getServiceTier('chat-b'), '');
  assert.equal(tier.getServiceTier(null), '');
  cases.push({ name: 'general idle selection targets current chat', requests: [...requests],
    chatA: tier.getServiceTier('chat-a'), chatB: tier.getServiceTier('chat-b'), draft: tier.getServiceTier(null) });
  state = { ...state, isStreaming: true, messages: [{ role: 'assistant', turnId: 'turn-a' }] };
  buttons().find(x => x.props['data-value'] === 'flex').props.onClick();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(requests.at(-1).type, 'turn.settings.update');
  cases.push({ name: 'general running selection targets active turn', request: requests.at(-1) });
  fail = true;
  const rejected = await tier.applyServiceTierSetting('fast', 'chat-a');
  assert.equal(rejected.ok, false); assert.equal(tier.getServiceTier('chat-a'), 'flex');
  cases.push({ name: 'existing failure rollback positive control', result: rejected });
  state = { ...state, conversationId: null, isStreaming: false, messages: [] }; fail = false;
  buttons().find(x => x.props['data-value'] === 'fast').props.onClick();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(requests.at(-1).conversation_id, undefined);
  cases.push({ name: 'blank screen uses unscoped request', request: requests.at(-1) });
  const languages = nodes(general.DesktopGeneralPreferences({ active: true }))
    .find(x => x.props.ariaLabel === 'App language');
  const localLanguages = nodes(languages.props.children).filter(x => x.type === 'option').map(x => x.props.value);
  assert.equal(localLanguages.length, 3);
  cases.push({ name: 'actual local language picker', values: localLanguages });

  const chunk = asar.extractFile(archive, 'webview/assets/async/637510.b81ddb858b.js').toString();
  const fn = JSON.parse(fs.readFileSync(path.join(__dirname, 'reference-functions.json'))).find(x => x.name === 't7');
  const source = fs.readFileSync(path.join(root, fn.file), 'utf8').trim();
  assert.equal(chunk.slice(fn.start, fn.end).trim(), source);
  let access = null, options = [{ value: null, label: 'standard' }, { value: 'ultrafast', label: 'ultrafast' }];
  const referenceTier = () => vm.runInNewContext(`(${source})()`, {
    n: { c: n => new Array(n) }, x: { A: () => ({}) }, t6: { U: () => ({ serviceTierAccess: access }) },
    t9: { kg: () => ({ serviceTierSettings: { availableOptions: options, selectedServiceTier: null, isLoading: false }, setServiceTier() {} }) },
    t3: { K: (_, x) => x }, s: { jsx }, ek: { vg: 'Trigger' }, N: { GC: 'Row' },
    H: { Ab: 'Menu' }, ae: 'Options', t8: { w: 'speed' },
  });
  assert.equal(referenceTier(), null); access = { fast: true, ultrafast: true };
  const rendered = referenceTier();
  assert.deepEqual(nodes(rendered).find(x => x.type === 'Options').props.options, options);
  cases.push({ name: 'reference gate and dynamic options', unavailableReturnsNull: true, offeredValues: options.map(x => x.value) });
  const writes = [];
  const config = webpackModule(extractModule('webview/assets/async/887074.b10126b9e6.js', 'DX7P'), 'DX7P', {
    QosV: { c: n => new Array(n) }, Q840: { gh: () => ({ set() {}, query: { fetch: async () => {} } }) },
    Dgwo: { V: (_, host) => ({ setDefaultServiceTierConfig: async (value, profile) => writes.push({ host, value, profile }) }) },
    tl5a: { QN: 'tier' }, YWOa: { Od: ['settings'], J8: 'configQuery' }, sLlu: { B: () => async () => {} }, OWtl: {}, l2g8: { oD: x => x },
  });
  await config.D('local', 'profile-a')('fast');
  assert.equal(writes[0].profile, 'profile-a');
  cases.push({ name: 'reference default setter reaches config owner', writes });
  const locale = loadTs('frontend/src.v2/i18n/locale.ts', {});
  assert.equal(locale.resolveLocale(null, 'ja-JP'), 'en-US');
  cases.push({ name: 'local unsupported locale fallback', jaJP: locale.resolveLocale(null, 'ja-JP'), zhCN: locale.resolveLocale(null, 'zh-CN') });
  const localeResource = 'webview/assets/async/475694.7a62fe1312.js';
  const registry = webpackModule(extractModule(localeResource, 'qHgF'), 'qHgF', {});
  const referenceLocale = webpackModule(extractModule(localeResource, 'W0tK'), 'W0tK', {
    J6j4: { bS0: () => [] }, qHgF: registry,
  });
  const referenceLanguages = ['en-US', ...referenceLocale.Be().map(x => x.locale)];
  assert.equal(referenceLanguages.length, 66);
  assert.ok(referenceLanguages.includes('ja-JP'));
  assert.equal(referenceLocale.UK('ja-JP').locale, 'ja-JP');
  cases.push({ name: 'actual reference locale registry', values: referenceLanguages,
    japaneseNativeLabel: referenceLocale.WL('ja-JP', 'ja-JP'), selectedJapanese: referenceLocale.UK('ja-JP').locale });
  const result = { createdAt: new Date().toISOString(), cases, sourceEvidence: evidence,
    boundary: 'Production functions/components executed with in-memory React/JSX/store/transport and host-service fixtures. No DOM, actual WS, model, or real configuration writes. Reference t7 and DX7P executed; gAqY owner orchestration read separately, not executed as an end-to-end hook.' };
  fs.writeFileSync(path.join(__dirname, 'probe-general-controls.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ cases: cases.length, names: cases.map(x => x.name) }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
