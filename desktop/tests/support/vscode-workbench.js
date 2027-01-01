"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { desktopRoot } = require("./desktop");

const workerFrame = "out/vs/workbench/services/extensions/worker/webWorkerExtensionHostIframe.html";

async function readWorkerFrame() {
  const source = path.join(desktopRoot, "../vendor/vscode/src", workerFrame.slice("out/".length));
  try { return await fs.readFile(source); }
  catch (error) { if (error.code !== "ENOENT") throw error; }

  // Code OSS fd90a6de copies this HTML verbatim. Some worktrees keep only the
  // prepared build. Require exactly the source bytes for the admission tests.
  const built = await fs.readFile(path.join(desktopRoot, ".tmp/vscode-workbench-production", workerFrame));
  if (createHash("sha256").update(built).digest("hex") !== "a48c34d2ff0f30ff53fc7475c507e5be21412bea6edc013129214968154006c1") {
    throw new Error("Prepared worker bootstrap differs from the Code OSS source fixture");
  }
  return built;
}

module.exports = { workerFrame, readWorkerFrame };
