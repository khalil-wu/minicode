/* Execute the installed Desktop's actual pure reviewer filter, without UI. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const archive = '/Applications/ChatGPT.app/Contents/Resources/webview.asar';
const member = 'webview/assets/async/181185.0acdcdcefc.js';
const fd = fs.openSync(archive, 'r');
let raw;
try {
  const h = Buffer.alloc(16);
  fs.readSync(fd, h, 0, h.length, 0);
  const j = Buffer.alloc(h.readUInt32LE(12));
  fs.readSync(fd, j, 0, j.length, 16);
  let entry = JSON.parse(j);
  for (const part of member.split('/')) entry = entry.files[part];
  raw = Buffer.alloc(entry.size);
  fs.readSync(fd, raw, 0, raw.length, 8 + h.readUInt32LE(4) + Number(entry.offset));
} finally {
  fs.closeSync(fd);
}
const source = raw.toString('utf8');
const ranges = [];
function exactRange(begin, end) {
  const start = source.indexOf(begin);
  assert.ok(start >= 0 && start === source.lastIndexOf(begin), 'unique extraction start');
  const finish = source.indexOf(end, start);
  assert.ok(finish > start, 'extraction end');
  ranges.push({ utf16: [start, finish], codepoints: [Array.from(source.slice(0, start)).length, Array.from(source.slice(0, finish)).length] });
  return source.slice(start, finish);
}
const reviewerAlias = exactRange('function d(e){return"auto_review"===e||"guardian_subagent"===e}', 'function p(');
const filter = exactRange('function k(e,t,n,r){if(null==e)return!0;let a=e.allowedSandboxModes;', 'function b(');
const sandbox = {
  // No approval policy is passed to k in these reviewer-only cases. Fail if
  // the unrelated equality import is unexpectedly needed.
  o() { throw new Error('unexpected unrelated policy comparator'); },
};
vm.runInNewContext(reviewerAlias + filter + ';globalThis.actualFilter=k;', sandbox);
const projection = JSON.parse(fs.readFileSync(path.join(__dirname, 'probe_requirements_projection.json'), 'utf8'));
const rawRequirements = projection.restricted_reviewers.parsed_raw;
const expectedApi = { allowedApprovalsReviewers: rawRequirements.allowed_approvals_reviewers };
const actualApi = projection.restricted_reviewers.handler_response.requirements;
const cases = [
  { name: 'reference-restricted-user', payload: expectedApi, reviewer: 'user', expected: false },
  { name: 'reference-restricted-auto', payload: expectedApi, reviewer: 'auto_review', expected: true },
  { name: 'reference-legacy-alias', payload: expectedApi, reviewer: 'guardian_subagent', expected: true },
  { name: 'minicode-projection-user', payload: actualApi, reviewer: 'user', expected: true },
  { name: 'minicode-projection-auto', payload: actualApi, reviewer: 'auto_review', expected: true },
].map(test => {
  const accepted = sandbox.actualFilter(test.payload, null, null, test.reviewer);
  assert.equal(accepted, test.expected, test.name);
  return { name: test.name, reviewer: test.reviewer, accepted };
});
const result = {
  archive, member,
  member_sha256: crypto.createHash('sha256').update(raw).digest('hex'),
  extracted_ranges: ranges,
  range_semantics: 'zero-based, end-exclusive; functions displayed and reviewed before extraction',
  cases,
  boundaries: [
    'Actual installed d/k functions run unchanged; no native UI or whole app run.',
    'expectedApi is the Rust mapper contract applied to the same parsed synthetic requirements.',
    'Input is the production local handler result; no claim that MiniCode runs this reference bundle.',
    'The unrelated policy comparator is an unreachable fail-fast stub, not exercised by reviewer-only cases.',
  ],
};
fs.writeFileSync(path.join(__dirname, 'probe_reference_reviewer.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ cases: cases.length, lostReviewerConstraintAdmitsUser: true }));
