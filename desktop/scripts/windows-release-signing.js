"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

// The native build scripts produce one runtime.json per directory. Sign only
// the helpers built by MiniCode. Third-party distributions retain their bytes.
const runtimes = {
  "windows-sandbox": ["codex.exe", "codex-command-runner.exe", "codex-windows-sandbox-setup.exe"],
  "backend/network/resources/x86_64-pc-windows-msvc": ["minicode-network.exe"],
  "backend/permissions/resources/execpolicy/x86_64-pc-windows-msvc": ["minicode-execpolicy.exe"],
};
const projectExecutables = Object.entries(runtimes).flatMap(([dir, names]) => names.map(name => dir + "/" + name));
const digest = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function deferResourceSigning(packager, project, inputs) {
  // WinPackager.createTransformerForExtraFiles tests the absolute *source*
  // path before signing a copied EXE. Defer exactly those inputs until the
  // existing afterPack byte and directory checks have succeeded. The output
  // paths, MiniCode.exe, the uninstaller and the installer remain signable.
  const win = packager.platformSpecificBuildOptions;
  const sources = Object.keys(inputs).filter(file => file.endsWith(".exe"));
  win.signExts = [...new Set([...(win.signExts || []), ...sources.map(file => "!" + path.resolve(project, file))])];
}

async function signPackagedRuntimes(packager, resources, manifest) {
  const root = fs.realpathSync(resources);
  const checkedFile = relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) {
      throw new Error("Refusing to sign a linked release file: " + relative);
    }
    if (relative !== "release-identity.json" && manifest.payload["resources/" + relative] !== digest(file)) {
      throw new Error("Changed release file before signing: " + relative);
    }
    return file;
  };
  const identity = checkedFile("release-identity.json");
  const payload = { ...manifest.payload };
  for (const [directory, names] of Object.entries(runtimes)) {
    const receiptName = directory + "/runtime.json";
    const receiptFile = checkedFile(receiptName);
    const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8").replace(/^\uFEFF/, ""));
    for (const name of names) {
      const relative = directory + "/" + name;
      const key = "resources/" + relative;
      const file = checkedFile(relative);
      if (receipt.files?.[name] !== manifest.payload[key]) throw new Error("Invalid unsigned runtime receipt: " + relative);
      if (!await packager.signIf(file)) throw new Error("Required Windows runtime signature missing: " + relative);
      const signed = digest(file);
      if (signed === manifest.payload[key]) throw new Error("Windows signer left the runtime unchanged: " + relative);
      receipt.files[name] = payload[key] = signed;
    }
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n");
    payload["resources/" + receiptName] = digest(receiptFile);
  }
  // Keep the original inputs and source_sha256. Only the signed copies and
  // their receipts have different payload digests in the installed app.
  fs.writeFileSync(identity, JSON.stringify({ ...manifest, payload }, null, 2) + "\n");
  return payload;
}

module.exports = { deferResourceSigning, signPackagedRuntimes, projectExecutables };
