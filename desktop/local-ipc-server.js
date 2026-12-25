"use strict";

const crypto = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

function localIpcPath({ platform, socketPath, socketDir = os.tmpdir(), unixPrefix, pipeName }) {
  const id = crypto.randomBytes(4).toString("hex");
  if (platform === "win32") {
    return socketPath || `\\\\.\\pipe\\minicode-${pipeName}-${process.pid}-${id}`;
  }

  // sun_path includes the terminating NUL. Only shorten a generated name,
  // never change the caller's directory or truncate an explicit address.
  const limit = platform === "linux" ? 108 : 104;
  const selected = socketPath ?? socketDir;
  if (typeof selected !== "string" || !path.posix.isAbsolute(selected) || selected.includes("\0")) {
    throw Object.assign(new Error("Local IPC requires an absolute socket path or temporary directory."), {
      code: "ERR_INVALID_IPC_PATH",
    });
  }
  let address = socketPath ?? path.posix.join(socketDir, `${unixPrefix}-${process.pid}-${id}.sock`);
  if (socketPath == null && Buffer.byteLength(address) >= limit) {
    address = path.posix.join(socketDir, id);
  }
  if (Buffer.byteLength(address) >= limit) {
    throw Object.assign(new Error(`Local IPC path exceeds ${limit - 1} bytes. Use a shorter socket path or TMPDIR.`), {
      code: "ERR_IPC_PATH_TOO_LONG",
    });
  }
  return address;
}

function createLocalIpcServer({ onConnection, onListening, ...options }) {
  const clients = new Set();
  let opening = null;
  let closing = null;
  let boundPath = null;
  const server = net.createServer((socket) => {
    if (closing) return socket.destroy();
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    onConnection(socket);
  });

  async function closeServer() {
    for (const socket of clients) socket.destroy();
    clients.clear();
    // net.Server owns the Unix socket and unlinks it on close. Never pre-delete
    // a caller's file or a live endpoint, or unlink a replacement after close.
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    boundPath = null;
  }

  async function listen() {
    const address = localIpcPath(options);
    await once(server.listen(address), "listening");
    if (closing) return;
    try {
      if (options.platform !== "win32") fs.chmodSync(address, 0o600);
      boundPath = address;
      onListening(address);
    } catch (error) {
      await closeServer();
      throw error;
    }
  }

  return {
    get path() { return closing ? null : boundPath; },
    get connectionCount() { return clients.size; },
    async start() {
      if (!closing) {
        opening ??= listen().catch((error) => {
          opening = null;
          throw error;
        });
        await opening;
      }
      if (closing) {
        throw Object.assign(new Error("Local IPC server has been disposed."), { code: "ERR_DISPOSED" });
      }
    },
    dispose() {
      closing ??= (async () => {
        await opening?.catch(() => {});
        await closeServer();
      })();
      return closing;
    },
  };
}

module.exports = { createLocalIpcServer, localIpcPath };
