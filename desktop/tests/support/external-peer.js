"use strict";
const net = require("node:net");
const os = require("node:os");
const crypto = require("node:crypto");
const { hostContractFingerprint } = require("../../backend-host-contract");

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function externalPeerEnvironment() {
  const endpoint = `http://127.0.0.1:${await availablePort()}`;
  const token = crypto.randomBytes(32).toString("hex");
  const env = { MINICODE_EMBEDDED_BROWSER_ENDPOINT: endpoint, MINICODE_EMBEDDED_BROWSER_TOKEN: token };
  // On macOS Chromium chooses the singleton socket directory separately from Node.
  if (process.platform === "darwin") env.MAC_CHROMIUM_TMPDIR = os.tmpdir();
  return { env, fingerprint: hostContractFingerprint(endpoint, token) };
}

module.exports = { availablePort, externalPeerEnvironment };
