/* Exact native producer and production handlers, with DOM/transport/storage fixtures. */
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const root = '/Volumes/D/MiniCode';
const requireFrontend = createRequire(path.join(root, 'frontend/package.json'));
const ts = requireFrontend('typescript');
const z = requireFrontend('zod');
const sha = source => crypto.createHash('sha256').update(source).digest('hex');
const sources = {};
function local(relative) {
  const source = fs.readFileSync(path.join(root, relative), 'utf8');
  sources[relative] = sha(source);
  return source;
}
function ast(source) { return ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true); }
function find(tree, predicate) {
  let result;
  function visit(node) { if (predicate(node)) result = node; ts.forEachChild(node, visit); }
  visit(tree); assert.ok(result, 'Missing exact source node'); return result;
}
function transpile(source) {
  return ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText;
}
const archive = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
const header = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)));
const references = {};
function member(name) {
  let entry = header;
  for (const part of ('webview/assets/async/' + name).split('/')) entry = entry.files[part];
  const start = 8 + archive.readUInt32LE(4) + Number(entry.offset);
  const source = archive.subarray(start, start + entry.size).toString('utf8');
  references[name] = sha(source); return source;
}

(async () => {
  const controllerTree = ast(local('frontend/src.v2/chat/visualizations/visualization-controller.ts'));
  const record = find(controllerTree, n => ts.isPropertyDeclaration(n)
    && n.name.getText(controllerTree) === 'recordDesignTweaks').initializer.getText(controllerTree);
  const controller = { snapshot: { designTweaks: [] }, patch(update) { Object.assign(this.snapshot, update); } };
  controller.record = vm.runInNewContext(transpile(`(function () { return ${record}; })`)).call(controller);
  let writes = 0;
  const exports = {};
  vm.runInNewContext(transpile(local('frontend/src.v2/chat/visualizations/visualization-host-handlers.ts')), {
    exports, Blob, URL, URLSearchParams,
    require(id) {
      if (id === 'zod') return z;
      if (id === './visualization-confirmation') return { visualizationFollowUpCanceledMessage: 'canceled' };
      if (id === './visualization-service') return {
        saveVisualizationState: async () => { writes++; return { ok: true }; },
        saveVisualizationInteraction: async () => { writes++; return { ok: true }; },
      };
      throw Error('Unexpected dependency ' + id);
    },
  });
  const handlers = exports.createVisualizationHostHandlers({
    active: () => true, allowInteractions: () => true, signal: new AbortController().signal,
    annotations: async payload => controller.record(payload),
  });
  const templateTree = ast(local('frontend/src.v2/chat/visualizations/native/visualization-native-templates.ts'));
  const template = find(templateTree, n => ts.isVariableDeclaration(n)
    && n.name.getText(templateTree) === 'nativeTemplate_b').initializer.text;
  const script = template.slice(template.indexOf('>') + 1, template.lastIndexOf('</script>'));
  let onMutation;
  const element = { dataset: { activeVariant: 'warm' }, getAttribute: () => 'Palette', isConnected: true };
  const calls = [], pending = [];
  vm.runInNewContext(script, {
    document: { querySelectorAll: () => [element] },
    MutationObserver: class { constructor(callback) { onMutation = callback; } observe() {} disconnect() {} },
    addEventListener() {},
    openai: { callTool(name, payload) {
      const call = { name, payload: JSON.parse(JSON.stringify(payload)) }; calls.push(call);
      const task = handlers.callTool(name, payload).then(result => { call.result = result; });
      pending.push(task); return task;
    } },
  });
  element.dataset.activeVariant = 'cool';
  onMutation([{ type: 'attributes' }]);
  await Promise.all(pending);
  assert.equal(calls.length, 2);
  assert.equal(controller.snapshot.designTweaks.length, 0);
  assert.equal(writes, 0);
  const positiveControl = await handlers.callTool('__codex_visualization_annotations__',
    { id: 'flat-control', label: 'Increase padding', after: '16px' });
  assert.equal(positiveControl.count, 1);

  const referenceSource = member('236465.a5ba1ba67d.js');
  const referenceTree = ast(referenceSource);
  const within = node => node.getStart(referenceTree) >= 22000 && node.getEnd() <= 30500;
  const funcs = ['ev', 'eb', 'eI'].map(name => find(referenceTree, node => within(node)
    && ts.isFunctionDeclaration(node) && node.name?.text === name).getText(referenceTree)).join('\n');
  const builderNode = find(referenceTree, node => within(node) && ts.isVariableDeclaration(node)
    && node.name.getText(referenceTree) === 'W' && node.getStart(referenceTree) > 29000).initializer.expression;
  const effectNode = find(referenceTree, node => within(node) && ts.isVariableDeclaration(node)
    && node.name.getText(referenceTree) === 'H' && node.getStart(referenceTree) > 30000).initializer.arguments[0];
  const reducer = vm.runInNewContext(`(()=>{${funcs};return {initial:ev,reduce:eb};})()`, {
    em: () => require('node:util').isDeepStrictEqual,
  });
  const build = vm.runInNewContext(`(${builderNode.getText(referenceTree)})`);
  let state = reducer.initial();
  const projectedContexts = [];
  for (const call of calls) {
    state = reducer.reduce(state, { type: 'message', message: call.payload });
    const output = build({ intl: { formatMessage: descriptor => descriptor.defaultMessage },
      body: '', designChanges: [], selectedVariants: state.selectedVariants });
    vm.runInNewContext(`(${effectNode.getText(referenceTree)})()`, {
      w: true, S: { hostId: 'local', threadId: 'audit-thread', path: '/audit/widget.html' }, W: output,
      ec: { xs(identity, context) { projectedContexts.push({ identity, context }); return { ok: true }; } },
    });
  }
  assert.equal(projectedContexts[0].context.selectedVariants[0].variant, 'warm');
  assert.equal(projectedContexts[1].context.selectedVariants[0].variant, 'cool');
  const { visualizationPassiveContext } = await import(path.join(root, 'backend/conversations/visualization_projection.mjs'));
  const records = { state: {}, interaction: {} };
  const localPassiveContext = visualizationPassiveContext(records, { hostId: 'local', threadId: 'audit-thread' });
  assert.equal(localPassiveContext, undefined);
  const last = projectedContexts.at(-1);
  const projectedControl = visualizationPassiveContext({ state: {}, interaction: {
    [last.identity.path]: { ...last.identity, state: { modelContent: last.context } },
  } }, { hostId: 'local', threadId: 'audit-thread' });
  const output = {
    scope: 'Exact injected template, host handlers and controller method with DOM/state/transport fixtures. Exact installed reducer, context builder and save-effect body; xs storage boundary is captured, not React mounted. Existing production passive projection is a positive control. No UI, HTTP, model or user-file write.',
    source_sha256: sources, reference_sha256: references,
    local_calls: calls, local_storage_writes: writes, local_passive_context: localPassiveContext ?? null,
    flat_legacy_input_positive_control: positiveControl,
    reference_save_calls: projectedContexts,
    passive_projection_positive_control: projectedControl.items[1].output,
    reference_ranges: { reducer: [22936, 26226], builder: [builderNode.getStart(referenceTree), builderNode.getEnd()],
      effect: [effectNode.getStart(referenceTree), effectNode.getEnd()] },
  };
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
})().catch(error => { console.error(error); process.exitCode = 1; });
