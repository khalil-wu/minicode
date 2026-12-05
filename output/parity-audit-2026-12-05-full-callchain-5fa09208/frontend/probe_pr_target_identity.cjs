/* Production TS modules + exact JSX handler fragments, with in-memory HTTP capture. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const assert = require('node:assert/strict');
const root = '/Volumes/D/MiniCode';
const fromFrontend = createRequire(path.join(root, 'frontend/package.json'));
const ts = fromFrontend('typescript');
const sources = new Map();
const read = (relative) => {
  const text = fs.readFileSync(path.join(root, relative), 'utf8');
  sources.set(relative, crypto.createHash('sha256').update(text).digest('hex'));
  return text;
};
const requests = [];
const transpile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const moduleFromSource = (source, dependencies) => {
  const exports = {};
  vm.runInNewContext(transpile(source), {
    exports, URL,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
};
const navigation = moduleFromSource(read('frontend/src.v2/lib/code-review-navigation.ts'), {
  react: { useSyncExternalStore() { throw new Error('UI is not mounted'); } },
  '../i18n': { getAppLocale: () => 'en-US' },
});
const protocol = moduleFromSource(read('frontend/src.v2/protocol/workspace-prs.ts'), {
  './api': {
    apiBase: () => 'https://fixture.invalid', authHeaders: () => ({}),
    errorMessageFromResponseText: (text) => text,
    async fetchWithTimeout(url, options) {
      requests.push({ url: String(url), method: options.method, body: JSON.parse(options.body) });
      return { ok: true, text: async () => '{"ok":true,"fixture":true}' };
    },
  },
  './workspace-owner': { appendWorkspaceOwner() {}, workspaceRequestOwner: () => ({}) },
});
const page = ts.createSourceFile('CodeReviewPage.tsx', read('frontend/src.v2/overlays/CodeReviewPage.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let syntheticSource;
let mergeHandlerSource;
const visit = (node) => {
  if (ts.isVariableDeclaration(node) && node.name.getText(page) === 'synthetic') syntheticSource = node.initializer.getText(page);
  if (ts.isJsxAttribute(node) && node.name.getText(page) === 'onMerge') mergeHandlerSource = node.initializer.expression.getText(page);
  ts.forEachChild(node, visit);
};
visit(page);
assert.ok(syntheticSource && mergeHandlerSource);
const prRef = navigation.parsePullRequestUrl('https://gitlab.example.com/group/project/-/merge_requests/17');
assert.equal(prRef.provider, 'gitlab');
const syntheticFactory = moduleFromSource(`export const create = (gitlabPrRef: any, isEn: boolean) => (${syntheticSource});`, {});
const detail = syntheticFactory.create(prRef, true);
const eligibility = navigation.evaluatePullRequestMergeEligibility(detail);
assert.equal(eligibility.allowed, true);
const exported = {};
vm.runInNewContext(transpile(`export const execute = ${mergeHandlerSource};`), {
  exports: exported, workingDirectory: '/fixture/github-workspace-A', detail, isEn: true,
  mergeWorkspacePullRequest: protocol.mergeWorkspacePullRequest,
  setDetail() {}, pushToast() {},
});
(async () => {
  await exported.execute({ method: 'merge', headSha: undefined });
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].url).pathname, '/api/workspace/github/prs/17/merge');
  assert.equal(new URL(requests[0].url).searchParams.get('workspace_root'), '/fixture/github-workspace-A');
  assert.equal(new URL(requests[0].url).searchParams.has('provider'), false);
  console.log(JSON.stringify({
    boundary: 'Actual full navigation/protocol TS modules and exact synthetic initializer/onMerge JSX handler are transpiled in memory. React UI not mounted. HTTP is captured by a stub; no network, gh, merge, store mutation or source changes.',
    source_sha256: Object.fromEntries(sources), selected_gitlab_reference: prRef,
    synthetic_detail: detail, merge_allowed: eligibility.allowed,
    captured_http: requests,
  }, null, 2));
})().catch((error) => { console.error(error); process.exitCode = 1; });
