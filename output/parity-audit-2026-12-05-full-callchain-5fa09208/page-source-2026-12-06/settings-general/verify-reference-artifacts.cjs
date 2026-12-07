// Integrity validation; this does not certify semantic reading or parity.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '../../../..');
const asar = require(path.join(root, 'desktop/node_modules/@electron/asar'));
const archive = '/Applications/ChatGPT.app/Contents/Resources/webview.asar';
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const cache = new Map();
function read(entry) {
  if (!cache.has(entry)) cache.set(entry, asar.extractFile(archive, entry));
  return cache.get(entry);
}
const checks = [], general = read('webview/assets/async/637510.b81ddb858b.js');
for (const record of JSON.parse(fs.readFileSync(path.join(__dirname, 'reference-functions.json')))) {
  const bytes = fs.readFileSync(path.join(root, record.file));
  checks.push({ kind: 'function', name: record.name, file: record.file,
    hashMatches: sha(bytes) === record.sha256,
    contentMatches: bytes.toString().trim() === general.toString().slice(record.start, record.end).trim() });
}
for (const record of JSON.parse(fs.readFileSync(path.join(__dirname, 'reference-shared-modules.json')))) {
  const bytes = fs.readFileSync(path.join(root, record.file));
  const chunk = read(record.resource), [start, end] = record.original_utf16_range;
  checks.push({ kind: 'module', name: record.module, file: record.file,
    hashMatches: sha(bytes) === record.sha256, chunkHashMatches: sha(chunk) === record.chunk_sha256,
    contentMatches: bytes.toString().trim() === chunk.toString().slice(start, end).trim() });
}
const result = { archive, generalChunkSha256: sha(general), chunksChecked: cache.size, checks,
  success: checks.every(x => x.hashMatches && x.contentMatches && x.chunkHashMatches !== false),
  boundary: 'Integrity only. Full cached chunks are local navigation caches excluded from this commit. Extracted evidence and original hashes are preserved.' };
fs.writeFileSync(path.join(__dirname, 'reference-validation.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ success: result.success, checks: checks.length, chunks: cache.size }));
if (!result.success) process.exitCode = 1;
