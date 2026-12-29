"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { execFileSync } = require("node:child_process");
const { sha256 } = require("./prepare-app-server-runtime");

// backend/agent/native_code_host.py uses framed JSON V1 over stdio. This
// version is independent from the account reader's app-server package.
const macRoot = path.resolve(__dirname, "../../backend/agent/code_mode_resources/aarch64-apple-darwin");
const mac = require(path.join(macRoot, "runtime.json"));
const target = "x86_64-pc-windows-msvc";
const version = "0.168.0";
const binary = "codex-code-mode-host.exe";
const url = `https://registry.npmjs.org/@openai/codex/-/codex-${version}-win32-x64.tgz`;
const notice = [
  "Codex Code Mode host, OpenAI. Apache-2.0.",
  "Unmodified Windows x64 executable and package manifest from " + url,
  "This host uses V1 framed JSON over stdio. Its exact source revision is not specified in the package.",
  "",
].join("\n");
const windows = {
  identity: "codex-code-mode-host", version, target, binary, transport: "v1-stdio",
  package: "@openai/codex", source: url,
  archive_sha256: "f949207e1bc180153ff456605e889eee0d4db374ea53e821c6cb78f9b7597df5",
  files: {
    [binary]: "728c8d74f646958f342c577662e7d2a19eb26882c854773a494f49a5f432a9cb",
    "codex-package.json": "1814f5962b985671db7a7465984c82128fe545011d13061b88fa9a2160da9181",
    "LICENSE.openai-codex": mac.files["LICENSE.openai-codex"],
    "NOTICE.openai-codex": crypto.createHash("sha256").update(notice).digest("hex"),
  },
};

function verifyCodeModeRuntime(directory, triple) {
  const expected = triple === target ? windows : triple === mac.target ? mac : null;
  const actual = JSON.parse(fs.readFileSync(path.join(directory, "runtime.json"), "utf8"));
  if (!expected || !isDeepStrictEqual(actual, expected)) throw new Error("Unexpected Code Mode host receipt");
  for (const [file, hash] of Object.entries(expected.files)) {
    if (sha256(path.join(directory, file)) !== hash) throw new Error("Code Mode host digest mismatch: " + file);
  }
  return path.join(directory, expected.binary);
}

function prepareWindowsCodeMode({ root = path.resolve(__dirname, "../.tmp"), archive } = {}) {
  const destination = path.join(root, "code-mode-" + target);
  for (const entry of [root, destination]) {
    if (fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Refusing a linked Code Mode staging directory");
    }
  }
  if (fs.existsSync(destination)) return verifyCodeModeRuntime(destination, target);
  fs.mkdirSync(root, { recursive: true });
  const work = fs.mkdtempSync(path.join(root, "code-mode-input-"));
  try {
    const input = archive || path.join(work, "host.tgz");
    if (!archive) execFileSync("curl.exe", ["--fail", "--silent", "--show-error", "--retry", "2", "--output", input, url]);
    if (sha256(input) !== windows.archive_sha256) throw new Error("Code Mode host archive identity mismatch");
    const vendor = "package/vendor/" + target;
    execFileSync("tar", ["-xzf", input, "-C", work, vendor + "/bin/" + binary, vendor + "/codex-package.json"]);
    const output = path.join(work, "runtime");
    fs.mkdirSync(output);
    fs.renameSync(path.join(work, vendor, "bin", binary), path.join(output, binary));
    fs.renameSync(path.join(work, vendor, "codex-package.json"), path.join(output, "codex-package.json"));
    fs.copyFileSync(path.join(macRoot, "LICENSE.openai-codex"), path.join(output, "LICENSE.openai-codex"));
    fs.writeFileSync(path.join(output, "NOTICE.openai-codex"), notice);
    fs.writeFileSync(path.join(output, "runtime.json"), JSON.stringify(windows, null, 2) + "\n");
    verifyCodeModeRuntime(output, target);
    fs.renameSync(output, destination);
    return path.join(destination, binary);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) console.log(prepareWindowsCodeMode());
module.exports = { prepareWindowsCodeMode, verifyCodeModeRuntime };
