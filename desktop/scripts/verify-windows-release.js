"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { load } = require("js-yaml");
const { WinPackager } = require("app-builder-lib");
const { Arch } = require("builder-util");
const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap");
const { validatedFeedUrl } = require("../updater");
const { verifyWindowsUpdateMarker } = require("./release-identity");
const { projectExecutables } = require("./windows-release-signing");
const pkg = require("../package.json");

async function verifyWindowsRelease(directory, config, feed) {
  const root = fs.realpathSync(directory);
  const resources = path.join(root, "win-unpacked", "resources");
  const signed = config.win.forceCodeSigning === true;
  verifyWindowsUpdateMarker(resources, config);
  const update = load(fs.readFileSync(path.join(resources, "app-update.yml"), "utf8"));
  const expected = validatedFeedUrl(feed);
  if (!expected.startsWith("https://") || update.provider !== "generic" || validatedFeedUrl(update.url) !== expected) {
    throw new Error("Packaged update feed differs from the release HTTPS feed");
  }
  const publisher = signed ? pkg.build.win.signtoolOptions.publisherName : null;
  const names = [update.publisherName].flat();
  if (signed ? names.length !== 1 || names[0] !== publisher : update.publisherName !== undefined) {
    throw new Error("Packaged update publisher does not match the signing policy");
  }

  const files = fs.readdirSync(root);
  const installers = files.filter(file => /\.exe$/i.test(file));
  const maps = files.filter(file => /\.blockmap$/i.test(file));
  const packager = new WinPackager({ config, metadata: pkg, projectDir: path.resolve(__dirname, "..") });
  const name = packager.expandArtifactNamePattern(config.nsis, "exe", Arch.x64, undefined, false);
  if (installers.length !== 1 || installers[0] !== name || maps.length !== 1 || maps[0] !== name + ".blockmap") {
    throw new Error("Expected one Windows installer and its matching differential blockmap");
  }
  const installer = path.join(root, installers[0]);
  const blockmap = path.join(root, maps[0]);
  const latest = path.join(root, "latest.yml");
  const binaries = [installer, path.join(root, "win-unpacked", packager.appInfo.productFilename + ".exe"),
    ...projectExecutables.map(file => path.join(resources, file))];
  for (const file of [...binaries, blockmap, latest]) {
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw new Error("Missing or linked release file: " + file);
  }
  const metadata = load(fs.readFileSync(latest, "utf8"));
  if (metadata.version !== pkg.version || metadata.path !== installers[0] || !Array.isArray(metadata.files)
    || metadata.files.length !== 1 || metadata.files[0].url !== installers[0]) {
    throw new Error("latest.yml does not identify this installer and version");
  }
  // Use the same streaming NSIS blockmap builder as the locked packager.
  // Its sidecar mode returns the SHA-512 and length without editing the EXE.
  const scratch = fs.mkdtempSync(path.join(root, ".verify-"));
  try {
    const regenerated = path.join(scratch, "installer.blockmap");
    const { sha512, size } = await buildBlockMap(installer, "gzip", regenerated);
    if (!size || metadata.files[0].size !== size || metadata.files[0].sha512 !== sha512 || metadata.sha512 !== sha512) {
      throw new Error("Installer size or SHA-512 differs from latest.yml");
    }
    if (!fs.readFileSync(blockmap).equals(fs.readFileSync(regenerated))) {
      throw new Error("Differential blockmap differs from this installer");
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { publisher, binaries, artifacts: [installer, latest, blockmap] };
}

if (require.main === module) {
  const config = require("../release-build.config.cjs");
  verifyWindowsRelease(path.resolve(__dirname, "..", config.directories.output), config, process.env.MINICODE_UPDATE_FEED_URL)
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { verifyWindowsRelease };
