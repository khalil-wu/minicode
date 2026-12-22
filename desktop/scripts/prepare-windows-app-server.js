"use strict";

// Official @openai/codex Windows x64 package (Apache-2.0). Only the app-server
// executable and its package manifest are used by the native account reader.
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const reference = require("../source-app-server-runtime.json");
const { prepareAppServerRuntime } = require("./prepare-app-server-runtime");

const target = "x86_64-pc-windows-msvc";
const pin = reference.targets[target];

function extractWindowsSource(archive, directory) {
  const digest = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  if (digest !== pin.referenceBuild.npmArchiveSha256) throw new Error("Windows app-server archive identity mismatch");
  const root = `package/vendor/${target}`;
  execFileSync("tar", ["-xzf", archive, "-C", directory, `${root}/${pin.binary}`, `${root}/${pin.packageManifest}`]);
  return path.join(directory, root, pin.binary);
}

if (require.main === module) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-win-app-server-"));
  try {
    const archive = path.join(directory, "codex.tgz");
    const url = `https://registry.npmjs.org/@openai/codex/-/codex-${reference.version}-win32-x64.tgz`;
    execFileSync("curl.exe", ["--fail", "--silent", "--show-error", "--retry", "2", "--output", archive, url]);
    const sourceBinary = extractWindowsSource(archive, directory);
    console.log(JSON.stringify(prepareAppServerRuntime({ target, sourceBinary })));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { extractWindowsSource };
