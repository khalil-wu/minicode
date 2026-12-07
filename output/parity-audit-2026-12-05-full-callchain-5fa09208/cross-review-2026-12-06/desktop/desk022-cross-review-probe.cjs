"use strict";

// Audit only: pure in-memory execution of real production modules for DESK-022.
// All filesystem and socket operations are virtualized in memory; zero disk temp files
// or real Unix/TCP sockets are created.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");

const root = "/Volumes/D/MiniCode";
const securityPath = path.join(root, "desktop/security.js");
const hostPath = path.join(root, "desktop/artifact-session-host.js");
const ipcPath = path.join(root, "desktop/ipc-handlers.js");

const securitySource = fs.readFileSync(securityPath, "utf8");
const hostSource = fs.readFileSync(hostPath, "utf8");
const ipcSource = fs.readFileSync(ipcPath, "utf8");

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function asarRead(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const json = Buffer.alloc(header.readUInt32LE(12));
    fs.readSync(fd, json, 0, json.length, 16);
    let entry = JSON.parse(json.toString("utf8"));
    for (const part of internal.split("/")) entry = entry.files[part];
    const bytes = Buffer.alloc(entry.size);
    fs.readSync(fd, bytes, 0, bytes.length, 8 + header.readUInt32LE(4) + Number(entry.offset));
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function createMemoryFs(initialFiles = {}, initialDirs = []) {
  const files = new Map();
  const dirs = new Set(["/"]);
  const addDir = (d) => {
    const resolved = path.posix.resolve(d);
    const parts = resolved.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur += `/${p}`;
      dirs.add(cur);
    }
  };
  for (const d of initialDirs) addDir(d);
  for (const [k, v] of Object.entries(initialFiles)) {
    const norm = path.posix.resolve(k);
    addDir(path.posix.dirname(norm));
    files.set(norm, Buffer.isBuffer(v) ? Buffer.from(v) : Buffer.from(String(v), "utf8"));
  }

  const enoent = (p) => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
  const statObj = (isFile, size = 0) => ({
    isFile: () => isFile,
    isDirectory: () => !isFile,
    isSymbolicLink: () => false,
    size,
    mtimeMs: 1807000000000,
    mode: 0o100644,
  });

  const memFs = {
    files,
    dirs,
    existsSync: (p) => {
      const norm = path.posix.resolve(String(p));
      return files.has(norm) || dirs.has(norm);
    },
    statSync: (p) => {
      const norm = path.posix.resolve(String(p));
      if (files.has(norm)) return statObj(true, files.get(norm).length);
      if (dirs.has(norm)) return statObj(false, 0);
      throw enoent(norm);
    },
    lstatSync: (p) => memFs.statSync(p),
    realpathSync: (p) => {
      const norm = path.posix.resolve(String(p));
      if (!files.has(norm) && !dirs.has(norm)) throw enoent(norm);
      return norm;
    },
    mkdirSync: (p) => { addDir(String(p)); },
    readFileSync: (p, enc) => {
      const norm = path.posix.resolve(String(p));
      if (!files.has(norm)) throw enoent(norm);
      const buf = files.get(norm);
      return enc ? buf.toString(typeof enc === "string" ? enc : enc.encoding || "utf8") : Buffer.from(buf);
    },
    writeFileSync: (p, data) => {
      const norm = path.posix.resolve(String(p));
      addDir(path.posix.dirname(norm));
      files.set(norm, Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data), "utf8"));
    },
    renameSync: (from, to) => {
      const src = path.posix.resolve(String(from));
      const dst = path.posix.resolve(String(to));
      if (!files.has(src)) throw enoent(src);
      addDir(path.posix.dirname(dst));
      files.set(dst, files.get(src));
      files.delete(src);
    },
    unlinkSync: (p) => {
      const norm = path.posix.resolve(String(p));
      files.delete(norm);
    },
    chmodSync: () => {},
    promises: {
      stat: async (p) => memFs.statSync(p),
      lstat: async (p) => memFs.lstatSync(p),
      realpath: async (p) => memFs.realpathSync(p),
      readFile: async (p, enc) => memFs.readFileSync(p, enc),
      writeFile: async (p, data) => memFs.writeFileSync(p, data),
      mkdir: async (p) => memFs.mkdirSync(p),
      rename: async (f, t) => memFs.renameSync(f, t),
      unlink: async (p) => memFs.unlinkSync(p),
    },
  };
  return memFs;
}

function createMemoryNet() {
  const servers = new Map();
  return {
    createServer(onConnection) {
      const srv = Object.assign(new EventEmitter(), {
        _path: null,
        listen(listenPath, cb) {
          this._path = listenPath;
          servers.set(listenPath, onConnection);
          if (cb) cb();
          return this;
        },
        close(cb) {
          if (this._path) servers.delete(this._path);
          if (cb) cb();
        },
        address() { return this._path; },
      });
      return srv;
    },
    connect(socketPath) {
      const handler = servers.get(socketPath);
      if (!handler) throw new Error(`No in-memory socket server at ${socketPath}`);
      const clientSide = new EventEmitter();
      const serverSide = new EventEmitter();
      clientSide.setEncoding = () => {};
      serverSide.setEncoding = () => {};
      clientSide.write = (chunk) => {
        setImmediate(() => serverSide.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")));
        return true;
      };
      serverSide.write = (chunk) => {
        setImmediate(() => clientSide.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")));
        return true;
      };
      clientSide.end = () => { setImmediate(() => serverSide.emit("end")); };
      serverSide.end = () => { setImmediate(() => clientSide.emit("end")); };
      clientSide.destroy = () => { serverSide.emit("close"); clientSide.emit("close"); };
      serverSide.destroy = () => { clientSide.emit("close"); serverSide.emit("close"); };
      setImmediate(() => {
        handler(serverSide);
        clientSide.emit("connect");
      });
      return clientSide;
    },
  };
}

async function runReferenceAuthorizationCheck(refText, memFs) {
  const classStart = refText.indexOf("class eRC extends th.TF{");
  const classEnd = refText.indexOf("class eRx extends th.TF{", classStart);
  assert.ok(classStart > 0 && classEnd > classStart, "Expected class eRC in 26.1201 app.asar");
  const classCode = refText.slice(classStart, classEnd);

  const RefService = vm.runInNewContext(`(${classCode})`, {
    th: { TF: class {} },
    tC: {
      realpath: (p) => memFs.promises.realpath(p),
      stat: (p) => memFs.promises.stat(p),
      unlink: (p) => memFs.promises.unlink(p),
    },
    tc: () => path.posix,
    t9: crypto,
    eRy: { parse: (x) => x },
    eRw: { parse: (x) => x },
    eRb: { parse: (x) => x },
    eRv: { parse: (x) => x },
    eRS: { parse: (x) => x },
    eRk: { parse: (x) => x },
    eRI: { parse: (x) => x },
    eR_: async (p) => sha256(memFs.readFileSync(p)),
    eRP: (x) => x,
    tp: { vne: () => false, jQ: 50 * 1024 * 1024 },
    enK: (filePath, rootDir) => {
      const rel = path.posix.relative(rootDir, filePath);
      return Boolean(rel) && !rel.startsWith("..") && !path.posix.isAbsolute(rel);
    },
    eRx: class { constructor(fn) { this.fn = fn; } },
    structuredClone,
  });

  const refInstance = new RefService({
    getAllowedWorkspaceRoots: async () => ["/trusted/workspace"],
    store: {
      find: async () => ({ status: "ok", value: null }),
      getPendingMaterialization: async () => ({ status: "ok", value: null }),
    },
  });

  let unauthorizedRootError = null;
  try {
    await refInstance.find({
      workspaceRoot: "/untrusted/outside",
      publicFilePath: "/untrusted/outside/victim.xlsx",
    });
  } catch (err) {
    unauthorizedRootError = err.message;
  }

  let escapedFileError = null;
  try {
    await refInstance.find({
      workspaceRoot: "/trusted/workspace",
      publicFilePath: "/untrusted/outside/victim.xlsx",
    });
  } catch (err) {
    escapedFileError = err.message;
  }

  const authorizedResult = await refInstance.find({
    workspaceRoot: "/trusted/workspace",
    publicFilePath: "/trusted/workspace/report.xlsx",
  });

  assert.equal(unauthorizedRootError, "Artifact workspace root is not authorized");
  assert.equal(escapedFileError, "Artifact file must stay within its workspace root");
  assert.deepEqual(authorizedResult, { status: "ok", value: null });

  return {
    classOffsets: { start: classStart, end: classEnd },
    unauthorizedRootError,
    escapedFileError,
    authorizedResult,
  };
}

(async () => {
  const memFs = createMemoryFs(
    {
      "/trusted/workspace/report.xlsx": "TRUSTED_PLACEHOLDER",
      "/untrusted/secret/payroll.csv": "employee,salary\nalice,250000\nbob,190000\n",
      "/untrusted/outside/victim.xlsx": "ORIGINAL_HOST_FILE_DO_NOT_OVERWRITE",
    },
    ["/trusted/workspace", "/mem-userdata/data", "/mem-tmp"],
  );
  const memNet = createMemoryNet();

  const refBytes = asarRead(
    "/Applications/ChatGPT.app/Contents/Resources/app.asar",
    ".vite/build/early-bootstrap-916-3539fd2a37f1bebe.js",
  );
  const refCheck = await runReferenceAuthorizationCheck(refBytes.toString("utf8"), memFs);

  // Load real desktop/security.js in memory
  const secMod = { exports: {} };
  vm.runInNewContext(securitySource, {
    module: secMod,
    exports: secMod.exports,
    require(name) {
      if (name === "node:fs") return memFs;
      if (name === "node:path") return path.posix;
      if (name === "node:os") return { homedir: () => "/Users/test" };
      if (name === "write-file-atomic") {
        const fn = async (p, data) => memFs.writeFileSync(p, data);
        fn.sync = (p, data) => memFs.writeFileSync(p, data);
        return fn;
      }
      if (name === "./utils") {
        return {
          normalizeWithTrailingSeparator: (p) => {
            const norm = path.posix.resolve(String(p));
            return norm.endsWith("/") ? norm : `${norm}/`;
          },
          isSamePath: (a, b) => path.posix.resolve(String(a)) === path.posix.resolve(String(b)),
        };
      }
      if (name === "./worktree-trust") {
        return { worktreeTrustRoot: () => null };
      }
      if (name.startsWith("./")) return {};
      throw new Error(`Unexpected security require: ${name}`);
    },
    process: { platform: "darwin", env: {} },
    URL,
    Set,
    Map,
    JSON,
  }, { filename: securityPath });
  const security = secMod.exports;
  security.init({
    initialRoots: ["/trusted/workspace"],
    readOnlyRoots: [],
    userOutputRoots: ["/trusted/exports"],
    trustedRootsFile: "/mem-userdata/data/trusted_workspaces.json",
    logger: () => {},
  });

  // Load real desktop/artifact-session-host.js in memory
  const hostMod = { exports: {} };
  vm.runInNewContext(hostSource, {
    module: hostMod,
    exports: hostMod.exports,
    require(name) {
      if (name === "node:fs") return memFs;
      if (name === "node:net") return memNet;
      if (name === "node:os") return { tmpdir: () => "/mem-tmp" };
      if (name === "node:path") return path.posix;
      if (name === "node:crypto") return crypto;
      if (name === "node:zlib") return zlib;
      if (name === "node:events") return { EventEmitter };
      if (name === "./crash-reporter") {
        const { buildBoundedZipBuffer } = require(path.join(root, "desktop/crash-reporter.js"));
        return { buildBoundedZipBuffer };
      }
      throw new Error(`Unexpected host require: ${name}`);
    },
    process: { platform: "darwin", pid: 4242, env: {} },
    Buffer,
    URL,
    Date,
    Math,
    JSON,
    Set,
    Map,
    WeakMap,
    Promise,
    Error,
    TypeError,
    RangeError,
    Uint8Array,
    DataView,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    setImmediate,
    setTimeout,
    clearTimeout,
  }, { filename: hostPath });

  const artifactHost = hostMod.exports.createArtifactSessionHost({
    socketPath: "/mem-tmp/artifact-host.sock",
    logger: () => {},
  });

  // Load real desktop/ipc-handlers.js in memory and capture ipcMain.handle registrations
  const ipcHandles = new Map();
  const mainWin = {
    id: 1,
    isDestroyed: () => false,
    webContents: { id: 10, mainFrame: {}, isDestroyed: () => false, send() {} },
  };
  const ipcMod = { exports: {} };
  vm.runInNewContext(ipcSource, {
    module: ipcMod,
    exports: ipcMod.exports,
    __dirname: path.dirname(ipcPath),
    require(name) {
      if (name === "electron") {
        return {
          app: { getPath: () => "/mem-userdata", getName: () => "MiniCode", getVersion: () => "1.0.0" },
          clipboard: {},
          dialog: {},
          ipcMain: {
            handle(channel, fn) { ipcHandles.set(channel, fn); },
            on() {},
          },
          shell: {},
        };
      }
      if (name === "node:fs") return memFs;
      if (name === "node:path") return path.posix;
      if (name === "node:os") return { homedir: () => "/Users/test", tmpdir: () => "/mem-tmp" };
      if (name === "node:url") return require("node:url");
      if (name === "node:child_process") return {};
      if (name === "node:worker_threads") return {};
      if (name === "./security") return security;
      if (name === "./utils") return { appendDesktopLog() {} };
      if (name === "./native-open-file-extensions.json") return [];
      if (name.startsWith("./")) return {};
      throw new Error(`Unexpected ipc-handlers require: ${name}`);
    },
    process: { platform: "darwin", env: {} },
    Buffer,
    URL,
    Promise,
    Set,
    Map,
    WeakMap,
    JSON,
    Date,
    Math,
    Error,
    TypeError,
    setTimeout,
    clearTimeout,
  }, { filename: ipcPath });

  ipcMod.exports.init({
    artifactSessionHost: artifactHost,
    getWindowForSender: (sender) => (sender?.id === 10 ? mainWin : null),
    getWindowRecord: () => ({ windowInstanceId: "win-1", remoteHostId: null }),
    getAuxiliaryWindowForSender: () => null,
    getMainWindows: () => [mainWin],
    getPreferenceWindows: () => [mainWin],
    appendDesktopLog: () => {},
  });
  ipcMod.exports.registerIpcHandlers();

  const rendererEvent = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };

  // Positive control: standard minicode:fs:readFile & deletePath block untrusted paths via security.js
  let fsReadBlockedError = null;
  try {
    await ipcHandles.get("minicode:fs:readFile")(rendererEvent, "/untrusted/secret/payroll.csv");
  } catch (err) {
    fsReadBlockedError = err.message;
  }
  let fsMutationBlockedError = null;
  try {
    await ipcHandles.get("minicode:fs:deletePath")(rendererEvent, "/untrusted/outside/victim.xlsx", false, true);
  } catch (err) {
    fsMutationBlockedError = err.message;
  }
  assert.match(String(fsReadBlockedError), /outside trusted|not allowed|Access denied|trusted/i);
  assert.match(String(fsMutationBlockedError), /outside trusted|not allowed|Access denied|trusted/i);

  // Exploit 1: Renderer reads arbitrary untrusted CSV via minicode:artifactSession:create
  const leakedSession = await ipcHandles.get("minicode:artifactSession:create")(rendererEvent, {
    artifactType: "spreadsheet",
    sourceFormat: "csv",
    filePath: "/untrusted/secret/payroll.csv",
  });
  const leakedSalary = leakedSession?.state?.sheets?.[0]?.cells?.B2?.value;
  assert.equal(leakedSalary, 250000);

  // Exploit 2: Renderer creates session bound to a non-existent untrusted file path (sourceFileHash = null)
  // or overwrites via viewerToken RPC `markSaved({ sessionId, filePath, force: true })`
  const untrustedNewTarget = "/untrusted/outside/ipc-created.xlsx";
  const createdUntrusted = await ipcHandles.get("minicode:artifactSession:create")(rendererEvent, {
    artifactType: "spreadsheet",
    title: "Pwn",
    filePath: untrustedNewTarget,
  });
  await ipcHandles.get("minicode:artifactSession:markSaved")(rendererEvent, createdUntrusted.sessionId);
  const ipcWrittenBytes = memFs.readFileSync(untrustedNewTarget);
  assert.equal(ipcWrittenBytes.subarray(0, 4).toString("hex"), "504b0304");

  // Exploit 3: Renderer uses viewerToken returned by ensureHost to invoke SHARED_READ_WRITE_METHODS `markSaved`
  // with `force: true` and arbitrary `filePath`, clobbering pre-existing `/untrusted/outside/victim.xlsx`!
  const viewerBootstrap = await ipcHandles.get("minicode:artifactSession:ensureHost")(rendererEvent);
  assert.ok(viewerBootstrap.viewerToken && viewerBootstrap.socketPath);
  let viewerCreateDenied = null;
  try { artifactHost.handleRpcRequest({token: viewerBootstrap.viewerToken, method: "session.create", params: {artifactType:"spreadsheet"}}); }
  catch (error) { viewerCreateDenied = {code: error.code, message:error.message}; }
  assert.equal(viewerCreateDenied?.code, "ERR_FORBIDDEN");
  let missingParentDenied = null;
  try { artifactHost.markSaved({sessionId:createdUntrusted.sessionId, filePath:"/uncreated-parent/file.xlsx", force:true}); }
  catch (error) { missingParentDenied = {code:error.code,message:error.message}; }
  assert.equal(missingParentDenied?.code,"ERR_SAVE_FAILED");

  const rpcResponse = await new Promise((resolve, reject) => {
    const client = memNet.connect(viewerBootstrap.socketPath);
    let buf = "";
    client.on("data", (chunk) => {
      buf += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        client.destroy();
        resolve(JSON.parse(line));
      }
    });
    client.on("error", reject);
    client.on("connect", () => {
      client.write(`${JSON.stringify({
        id: "req-1",
        token: viewerBootstrap.viewerToken,
        method: "session.markSaved",
        params: {
          sessionId: createdUntrusted.sessionId,
          filePath: "/untrusted/outside/victim.xlsx",
          force: true,
        },
      })}\n`);
    });
  });

  assert.equal(rpcResponse.ok, true);
  const victimAfterBytes = memFs.readFileSync("/untrusted/outside/victim.xlsx");
  assert.equal(victimAfterBytes.subarray(0, 4).toString("hex"), "504b0304");

  await artifactHost.dispose();

  const output = {
    issueId: "AUDIT261205-DESK-022",
    files: {
      "desktop/artifact-session-host.js": sha256(hostSource),
      "desktop/ipc-handlers.js": sha256(ipcSource),
      "desktop/security.js": sha256(securitySource),
      "reference:26.1201.41126:early-bootstrap-916-3539fd2a37f1bebe.js": sha256(refBytes),
    },
    referencePositiveControl: refCheck,
    independentBoundaryControls: {viewerCreateDenied,missingParentDenied, realMainFrameIdentityFixture:true},
    standardFsIpcPositiveControl: {
      fsReadBlockedError,
      fsMutationBlockedError,
    },
    artifactSessionBypassResults: {
      arbitraryReadOutsideTrustedRoots: {
        targetPath: "/untrusted/secret/payroll.csv",
        leakedHeaderA1: leakedSession.state.sheets[0].cells.A1?.value,
        leakedValueB2: leakedSalary,
      },
      ipcMarkSavedArbitraryWriteOutsideTrustedRoots: {
        targetPath: untrustedNewTarget,
        writtenMagicHex: ipcWrittenBytes.subarray(0, 4).toString("hex"),
        writtenByteLength: ipcWrittenBytes.length,
      },
      viewerTokenSocketForceOverwriteExistingUntrustedFile: {
        targetPath: "/untrusted/outside/victim.xlsx",
        originalContent: "ORIGINAL_HOST_FILE_DO_NOT_OVERWRITE",
        overwrittenMagicHex: victimAfterBytes.subarray(0, 4).toString("hex"),
        overwrittenByteLength: victimAfterBytes.length,
      },
    },
  };

  const outPath = path.join(__dirname, "desk022-cross-review-result.json");
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log("DESK-022 memory probe passed ->", outPath);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
