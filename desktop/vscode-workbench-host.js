"use strict";

// Embeds the original pinned Code OSS server/web workbench. This file owns only
// Electron view and child-process lifetime; see NOTICE.source-vscode-workbench-host.
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { StringDecoder } = require("node:string_decoder");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { spawn: spawnProcess } = require("node:child_process");
const { registerVSCodeWebviewProtocol } = require("./vscode-webview-protocol");
const { sourceChromeInstallScript } = require("./vscode-workbench-chrome");

// Route server stdout/stderr to private files rather than parent pipes.
// When the Electron owner dies abruptly (SIGKILL), closed pipes cause the
// pinned server/bootstrap SIGPIPE and uncaughtException handlers to call
// console.error in an EPIPE loop, starving bootstrap-fork's 5s parent-death
// timer at 100% CPU. On POSIX the files are unlinked right after spawn so
// auth tokens and paths never remain on disk and are reclaimed on child exit.
function openStartupStdio(dir) {
  const id = crypto.randomUUID();
  const outPath = path.join(dir, `startup-stdout-${id}.log`);
  const errPath = path.join(dir, `startup-stderr-${id}.log`);
  let outFd, errFd;
  const unlinkPaths = () => {
    for (const file of [outPath, errPath]) {
      try { fsSync.unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") { /* best-effort cleanup */ } }
    }
  };
  const closeFds = () => {
    for (const fd of [outFd, errFd]) {
      if (fd !== undefined) {
        try { fsSync.closeSync(fd); } catch { /* already closed */ }
      }
    }
    outFd = errFd = undefined;
  };
  const openFlags = fsSync.constants.O_RDWR | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_APPEND;
  try {
    outFd = fsSync.openSync(outPath, openFlags, 0o600);
    errFd = fsSync.openSync(errPath, openFlags, 0o600);
  } catch (error) {
    closeFds();
    unlinkPaths();
    throw error;
  }
  let outPos = 0, errPos = 0;
  const outDecoder = new StringDecoder("utf8");
  const errDecoder = new StringDecoder("utf8");
  const buf = Buffer.allocUnsafe(16384);
  const readFrom = (getFd, pos, decoder, onChunk, flush) => {
    const fd = getFd();
    if (fd === undefined) {
      if (flush) {
        const tail = decoder.end();
        if (tail) onChunk(tail);
      }
      return pos;
    }
    for (;;) {
      if (getFd() !== fd) return pos;
      let bytesRead;
      try { bytesRead = fsSync.readSync(fd, buf, 0, buf.length, pos); }
      catch { return pos; }
      if (bytesRead <= 0) break;
      pos += bytesRead;
      onChunk(decoder.write(buf.subarray(0, bytesRead)));
    }
    if (flush && getFd() === fd) {
      const tail = decoder.end();
      if (tail) onChunk(tail);
    }
    return pos;
  };
  return {
    outFd,
    errFd,
    afterSpawn() { if (process.platform !== "win32") unlinkPaths(); },
    read(onStdout, onStderr, flush = false) {
      outPos = readFrom(() => outFd, outPos, outDecoder, onStdout, flush);
      errPos = readFrom(() => errFd, errPos, errDecoder, onStderr, flush);
    },
    close: closeFds,
    cleanup() { closeFds(); unlinkPaths(); },
  };
}

function hash(value) { return crypto.createHash("sha256").update(value).digest("hex").slice(0, 24); }
const abortError = () => new Error("The Code workbench owner has closed.");

// URI.toString normalizes the drive letter before storing a Windows path.
function sourceFolderPath(folder) {
  return folder && decodeURIComponent(pathToFileURL(folder).pathname).replace(/^\/[A-Z]:/, drive => drive.toLowerCase());
}

// The provider encodes remote files and folders as URI paths. URLSearchParams
// already decoded encodeURIComponent once, so literal percent signs survive.
function localSourcePath(value) {
  if (process.platform !== "win32") return value;
  const url = new URL("file:///");
  url.pathname = value.replaceAll("%", "%25");
  return fileURLToPath(url);
}

function isWorkspacePath(root, file) {
  if (!root || !path.isAbsolute(file) || !file.toLowerCase().endsWith(".code-workspace")) return false;
  const relative = path.relative(root, file);
  return !!relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

// Both a new window and cold restore require the caller's admitted directory.
// The original workspace provider owns the descriptor and its roots.
async function savedWorkspaceFile(root, file) {
  if (!isWorkspacePath(root, file)) return;
  const canonical = await fs.realpath(file);
  if (isWorkspacePath(root, canonical) && (await fs.stat(canonical)).isFile()) return canonical;
}

// Runs inside the pinned workbench. getResourceForCommand needs a live URI.
// Passing plain JSON to revealInExplorer would select the active editor instead.
async function revealInSourceExplorer(source, base, config, target) {
  const { CommandsRegistry } = source.CommandsRegistry ? source : await import(base + "/out/vs/platform/commands/common/commands.js");
  const { IWorkbenchLayoutService } = source.IWorkbenchLayoutService ? source : await import(base + "/out/vs/workbench/services/layout/browser/layoutService.js");
  const id = "_minicode.resolveExplorerResource." + crypto.randomUUID();
  const resolver = CommandsRegistry.registerCommand(id, accessor => {
    const { contextService } = accessor.get(IWorkbenchLayoutService);
    const workspace = contextService.getWorkspace();
    if (target.workspace) {
      // A saved workspace may contain several folders, or just one nested
      // folder. Its configuration URI identifies the live workbench page.
      const uri = workspace.configuration;
      if (uri?.scheme !== "vscode-remote" || uri.authority !== config.remoteAuthority || uri.path !== target.workspace
        || uri.query || uri.fragment) throw new Error("The original Code workspace changed.");
      const resource = uri.with({ path: target.path });
      if (!contextService.isInsideWorkspace(resource)) throw new Error("The resource is outside the original Code workspace.");
      return resource;
    }
    const folder = workspace.folders[0];
    if (workspace.configuration || workspace.folders.length !== 1 || folder.uri.scheme !== "vscode-remote" || folder.uri.authority !== config.remoteAuthority
      || folder.uri.path !== config.folderUri?.path) throw new Error("The original Code workspace changed.");
    return folder.toResource(target.relative);
  });
  let resource;
  try { resource = await source.commands.executeCommand(id); }
  finally { resolver.dispose(); }
  await source.commands.executeCommand("revealInExplorer", resource);
}

// BrowserWorkspacesService serializes a live URI via toString(). Rebuild that
// value in the receiving workbench, whose local server has its own authority.
async function addRecentSource(source, base, remoteAuthority, type, resourcePath, newWindow, expectedFolder, expectedWorkspace) {
  const { CommandsRegistry } = source.CommandsRegistry ? source : await import(base + "/out/vs/platform/commands/common/commands.js");
  const { IWorkbenchLayoutService } = source.IWorkbenchLayoutService ? source : await import(base + "/out/vs/workbench/services/layout/browser/layoutService.js");
  const id = "_minicode.resolveRecentFolder." + crypto.randomUUID();
  const resolver = CommandsRegistry.registerCommand(id, accessor => {
    const { contextService, environmentService, editorService } = accessor.get(IWorkbenchLayoutService);
    const workspace = contextService.getWorkspace();
    if (environmentService.remoteAuthority !== remoteAuthority || location.host !== remoteAuthority) return;
    const matches = (uri, path) => uri?.scheme === "vscode-remote" && uri.authority === remoteAuthority
      && uri.path === path && !uri.query && !uri.fragment;
    if (expectedWorkspace) {
      if (!matches(workspace.configuration, expectedWorkspace)) return;
    } else if (workspace.configuration || (expectedFolder
      ? workspace.folders.length !== 1 || !matches(workspace.folders[0].uri, expectedFolder) : workspace.folders.length)) return;
    // GettingStartedPage.buildRecentlyOpenedList captures the initial rows
    // in its formatter listener. Late extension formatters can replay those
    // rows after the opener's entries arrive. Refresh from the page's own
    // current history whenever that happens, for this list's lifetime only.
    const pane = newWindow && editorService?.activeEditorPane;
    const list = pane?.recentlyOpenedList?.value;
    if (list?.register && pane.labelService?.onDidChangeFormatters && pane.refreshRecentlyOpened) {
      list.register(pane.labelService.onDidChangeFormatters(() => pane.refreshRecentlyOpened()));
    }
    return environmentService.userRoamingDataHome.with({ scheme: "vscode-remote", authority: remoteAuthority, path: resourcePath, query: null, fragment: null });
  });
  let uri;
  try { uri = await source.commands.executeCommand(id); }
  finally { resolver.dispose(); }
  if (!uri) return false;
  await source.commands.executeCommand("_workbench.addToRecentlyOpened", { type, uri, remoteAuthority });
  return true;
}

// BrowserHostService awaits IWorkspaceProvider.open and owns the Retry dialog.
// Preserve its original URL producer and reuse path when the target is not
// already open in a native Code window. Raw popups stay denied.
async function installSourceWindows(source, base, bridge, workspaceRoot) {
  const { CommandsRegistry } = source.CommandsRegistry ? source : await import(base + "/out/vs/platform/commands/common/commands.js");
  const { IWorkbenchLayoutService } = source.IWorkbenchLayoutService ? source : await import(base + "/out/vs/workbench/services/layout/browser/layoutService.js");
  const id = "_minicode.installSourceWindows." + crypto.randomUUID();
  const install = CommandsRegistry.registerCommand(id, accessor => {
    const { environmentService, storageService, _store } = accessor.get(IWorkbenchLayoutService);
    const provider = environmentService.options.workspaceProvider;
    const original = provider.open.bind(provider);
    provider.open = async (workspace, options) => {
      if (options?.payload || workspace && !workspace.folderUri && !workspace.workspaceUri) return original(workspace, options);
      const resource = workspace?.folderUri ?? workspace?.workspaceUri;
      const unsupported = workspace?.workspaceUri && (workspace.folderUri || resource.scheme !== "vscode-remote")
        || resource && (resource.query || resource.fragment || resource.scheme === "vscode-remote" && resource.authority !== environmentService.remoteAuthority);
      if (options?.reuse) {
        // Open Recent normally requests reuse. Ask before location.href can
        // replace the current document and its open, possibly dirty editors.
        const backingFolder = provider.workspace?.workspaceUri && workspace?.folderUri?.scheme === "vscode-remote"
          && resource.path === workspaceRoot;
        if ((workspace?.workspaceUri || backingFolder) && !unsupported
          && await bridge.openWindow(provider.createTargetUrl(workspace, options), true)) return true;
        return original(workspace, options);
      }
      if (unsupported) return false;
      return bridge.openWindow(provider.createTargetUrl(workspace, options));
    };
    // BrowserWorkspacesService.registerListeners observes this exact key in
    // StorageScope.APPLICATION. Only wake the host, never pass storage data.
    if (storageService && _store) {
      _store.add(storageService.onDidChangeValue(-1, "recently.opened", _store)(() => bridge.recentlyOpenedChanged()));
    }
  });
  try { await source.commands.executeCommand(id); }
  finally { install.dispose(); }
}

// BrowserHostService defaults window.confirmBeforeClose to "keyboardOnly" on
// web and treats any active modifier key (e.g. Cmd+Q) as Keyboard shutdown,
// firing a browser-tab veto.confirmBeforeClose without a desktop dialog.
// Run host-initiated close/folder checks inside BrowserHostService.withExpectedShutdown
// so only that web-tab veto is suppressed while preserving every working-copy,
// backup, text-file and bulk-edit veto and restoring shutdownReason in finally.
async function checkSourceCloseCommand(source, base, args) {
  let host;
  try {
    const { CommandsRegistry } = source.CommandsRegistry ? source : await import(base + "/out/vs/platform/commands/common/commands.js");
    const { IWorkbenchLayoutService } = source.IWorkbenchLayoutService ? source : await import(base + "/out/vs/workbench/services/layout/browser/layoutService.js");
    const id = "_minicode.resolveHostService." + crypto.randomUUID();
    const resolver = CommandsRegistry.registerCommand(id, accessor => accessor.get(IWorkbenchLayoutService)?.hostService);
    try { host = await source.commands.executeCommand(id); }
    finally { resolver.dispose(); }
  } catch { /* fall back to direct command execution */ }
  const run = () => source.commands.executeCommand("_minicode.checkWindowClose", ...args);
  return typeof host?.withExpectedShutdown === "function"
    ? host.withExpectedShutdown(run)
    : run();
}

// Scopes HostShutdownReason.Api strictly to the synchronous BrowserLifecycleService
// onBeforeUnload veto pass of one host-dispatched contents.close(). Never calls
// handleExpectedShutdown (no second storage flush), never mutates
// window.confirmBeforeClose, and restores shutdownReason in finally; cancelling
// before native close disarms the token without touching host state.
async function scopeSourceBeforeUnload(source, base, key, token) {
  let state = window[key];
  if (!state) {
    let host;
    try {
      const { CommandsRegistry } = source.CommandsRegistry ? source : await import(base + "/out/vs/platform/commands/common/commands.js");
      const { IWorkbenchLayoutService } = source.IWorkbenchLayoutService ? source : await import(base + "/out/vs/workbench/services/layout/browser/layoutService.js");
      const id = "_minicode.resolveHostService." + crypto.randomUUID();
      const resolver = CommandsRegistry.registerCommand(id, accessor => accessor.get(IWorkbenchLayoutService)?.hostService);
      try { host = await source.commands.executeCommand(id); }
      finally { resolver.dispose(); }
    } catch { return false; }
    // Re-read after await so a late first arm reuses the already-installed
    // closure and cancelled-token set instead of double-wrapping or clobbering.
    state = window[key];
    if (!state) {
      const lifecycle = host?.lifecycleService;
      if (typeof lifecycle?.onBeforeUnload !== "function") return false;
      const original = lifecycle.onBeforeUnload;
      state = { token: null, cancelled: new Set() };
      lifecycle.onBeforeUnload = function (event) {
        if (state.token === null) return original.call(this, event);
        state.token = null;
        const previous = host.shutdownReason;
        host.shutdownReason = 3;
        try { return original.call(this, event); }
        finally { host.shutdownReason = previous; }
      };
      window[key] = state;
    }
  }
  const pendingCancelled = window[key + ":cancelled"];
  if (pendingCancelled) {
    for (const item of pendingCancelled) state.cancelled.add(item);
    delete window[key + ":cancelled"];
  }
  if (state.cancelled.delete(token)) return false;
  state.token = token;
  return true;
}

// Each window owns a separate Code server. Its DiskFileSystemProvider locks
// stop at that process. Queue the original FileService.writeFile call, including
// its validateWriteFile check, without transferring buffers or options to Electron.
async function installSourceFileWrites(source, base, key, ignoreCase) {
  const { CommandsRegistry } = source.CommandsRegistry ? source : await import(base + "/out/vs/platform/commands/common/commands.js");
  const { IWorkbenchLayoutService } = source.IWorkbenchLayoutService ? source : await import(base + "/out/vs/workbench/services/layout/browser/layoutService.js");
  const install = CommandsRegistry.registerCommand(key, accessor => {
    const { contextService, environmentService } = accessor.get(IWorkbenchLayoutService);
    const service = contextService.fileService, original = service.writeFile.bind(service);
    const queued = [], writes = new Map(), lookups = new Map();
    let waiting, sequence = 0, stopped = false;
    const interrupted = () => new Error("The Code workbench could not schedule this save.");
    window[key] = {
      next(acknowledged) {
        stopped = false;
        // Keep an offer until the host confirms receipt. Repeating a lost
        // call retrieves the same request without submitting another save.
        if (queued[0]?.index === acknowledged) queued.shift();
        return queued.length ? queued[0] : new Promise(resolve => { waiting = resolve; });
      },
      run(index) {
        const write = writes.get(index);
        if (write) return write.running ??= write.invoke().finally(() => writes.delete(index));
      },
      interrupt(index) {
        if (!index) { stopped = true; queued.length = 0; waiting = undefined; }
        for (const [id, write] of writes) {
          if (index && id !== index) continue;
          if (write.running) {
            if (index) return write.running;
            continue;
          }
          writes.delete(id);
          write.reject(interrupted());
        }
      },
    };
    const resolveTarget = async resource => {
      // FileService.writeFile creates missing parents. Resolve the deepest
      // existing ancestor so a new file under a symlink keeps the same key
      // when another window sees it after creation but before close.
      let probe = resource;
      for (;;) {
        try {
          const canonical = await service.realpath(probe);
          if (!canonical?.path) return resource.path;
          const suffix = resource.path.slice(probe.path.length);
          return canonical.path.replace(/\/$/, "") + suffix;
        } catch (error) {
          // Only walk past missing entries. Leave access checks and the
          // original error for all other failures to the source write.
          const missing = error?.code === "ENOENT" || error?.code === "EntryNotFound"
            || error?.name === "EntryNotFound (FileSystemError)";
          if (!missing) return resource.path;
          const slash = probe.path.lastIndexOf("/");
          if (slash <= 0) return resource.path;
          probe = resource.with({ path: probe.path.slice(0, slash) });
        }
      }
    };
    const identify = async resource => {
      const file = await resolveTarget(resource);
      const bytes = new TextEncoder().encode(ignoreCase ? file.toLowerCase() : file);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    };
    service.writeFile = async (resource, ...args) => {
      if (resource.scheme !== "vscode-remote" || resource.authority !== environmentService.remoteAuthority) {
        return original(resource, ...args);
      }
      // Concurrent saves of the same path await one lookup in call order.
      // Do not cache the result across later writes or symlink changes.
      const path = ignoreCase ? resource.path.toLowerCase() : resource.path;
      if (!lookups.has(path)) lookups.set(path, identify(resource).finally(() => lookups.delete(path)));
      const target = await lookups.get(path);
      if (stopped) throw interrupted();
      return new Promise((resolve, reject) => {
        const request = { target, index: ++sequence };
        writes.set(request.index, { reject, async invoke() {
          try { resolve(await original(resource, ...args)); }
          catch (error) { reject(error); }
        } });
        queued.push(request);
        if (waiting) { waiting(request); waiting = undefined; }
      });
    };
  });
  try { await source.commands.executeCommand(key); }
  finally { install.dispose(); }
}

function normalizeBounds(value) {
  if (!value || !["x", "y", "width", "height"].every(key => Number.isFinite(value[key]))) {
    throw new TypeError("Code workbench bounds must contain finite x, y, width and height.");
  }
  return { x: Math.max(0, Math.round(value.x)), y: Math.max(0, Math.round(value.y)),
    width: Math.max(0, Math.round(value.width)), height: Math.max(0, Math.round(value.height)) };
}

function normalizeStartupBounds(value) {
  if (value.startupBounds === undefined) return;
  const fallback = normalizeBounds(value.startupBounds);
  const integrated = value.startupBounds.integrated === undefined ? undefined : normalizeBounds(value.startupBounds.integrated);
  return { fallback, integrated };
}

function raceOwner(promise, signal) {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const aborted = () => reject(abortError());
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

function executeOriginalContents(contents, script, signal) {
  if (!contents || contents.isDestroyed()) return Promise.reject(abortError());
  // Electron can leave an executeJavaScript promise pending when its renderer
  // disappears or a main-frame navigation commits a replacement document.
  // A vetoed navigation still has its original live renderer and listeners.
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value, error, failed = false) => {
      if (settled) return;
      settled = true;
      contents.removeListener("destroyed", destroyed);
      contents.removeListener("did-navigate", destroyed);
      signal?.removeEventListener("abort", destroyed);
      if (failed) reject(error); else resolve(value);
    };
    const destroyed = () => finish(undefined, abortError(), true);
    contents.once("destroyed", destroyed);
    contents.once("did-navigate", destroyed);
    signal?.addEventListener("abort", destroyed, { once: true });
    try { Promise.resolve(contents.executeJavaScript(script)).then(value => finish(value), error => finish(undefined, error, true)); }
    catch (error) { finish(undefined, error, true); }
  });
}

async function reservePort(serverData) {
  const filename = path.join(serverData, "server-port");
  let port = 0;
  let persisted = false;
  try { port = Number((await fs.readFile(filename, "utf8")).trim()); persisted = true; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!Number.isInteger(port) || port < (persisted ? 1 : 0) || port > 65535) throw new Error("Code OSS server saved port is invalid.");
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", error => reject(new Error(error.code === "EADDRINUSE"
      ? "Code OSS server saved port is occupied; close the conflicting process before reopening this workspace."
      : "Code OSS server port could not be reserved.")));
    listener.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
  });
  const assigned = listener.address().port;
  const release = () => new Promise(resolve => listener.close(resolve));
  if (!port) {
    try { await fs.writeFile(filename, String(assigned), { flag: "wx", mode: 0o600 }); }
    catch (error) {
      await release();
      if (error.code === "EEXIST") return reservePort(serverData);
      throw error;
    }
  }
  return { port: assigned, release };
}

function createVSCodeWorkbenchHost({ WebContentsView, getRuntime, getStateRoot, log = () => {},
  getSessionRequestHandler = () => undefined, setTitlebarHeight = () => {},
  spawn = spawnProcess, startupTimeoutMs = 120000, shutdownTimeoutMs = 2000 } = {}) {
  if (!WebContentsView || typeof getRuntime !== "function" || typeof getStateRoot !== "function") {
    throw new TypeError("Code workbench requires WebContentsView, getRuntime and getStateRoot.");
  }
  const owners = new Map();
  const inputSurfaces = new WeakMap();
  const inFlightChatClears = new WeakMap();
  let nextInputSurfaceGeneration = 0;
  const shellStates = new WeakMap();
  const folderNavigationKey = "__minicodeWorkspaceFolderNavigation";
  const beforeUnloadScopeKey = "__minicodeBeforeUnloadScope";

  const fileWrites = new Map();

  async function coordinateFileWrites(owner, record) {
    const { sourcePage: page, contents } = record;
    const key = JSON.stringify("__minicodeFileWrites_" + crypto.randomUUID());
    const current = () => !owner.disposed && record.sourcePage === page && !record.serverExited && !contents.isDestroyed();
    await executeOriginalContents(contents, `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule)});
      await (${installSourceFileWrites.toString()})(source, base, ${key}, ${process.platform !== "linux"});
    })()`);
    const deliver = async (method, index) => {
      const script = `window[${key}].${method}(${index})`;
      try { return await executeOriginalContents(contents, script); }
      catch (error) {
        if (!current()) throw error;
        // Both operations are idempotent, including a reply lost after dispatch.
        return executeOriginalContents(contents, script);
      }
    };
    const interrupt = async index => {
      if (current()) await executeOriginalContents(contents, `window[${key}].interrupt(${index})`)
        .catch(() => log("The original Code file write queue is unavailable."));
    };
    const run = async index => {
      if (!current()) return;
      try { await deliver("run", index); }
      catch {
        // If the renderer vanished mid-write, the server may still hold a
        // writable handle. Its exit releases that handle, even after a crash.
        if (!record.serverExited && (owner.disposed || record.rendererFailed || contents.isDestroyed())) {
          await new Promise(resolve => record.child.once("exit", resolve));
        } else await interrupt(index);
      }
    };
    const read = async () => {
      let acknowledged = 0;
      while (current()) {
        const request = await deliver("next", acknowledged);
        if (!current() || !request) return;
        const { target, index } = request;
        if (typeof target !== "string" || !/^[a-f0-9]{64}$/.test(target) || !Number.isSafeInteger(index) || index <= acknowledged) {
          throw new Error("Invalid Code save request.");
        }
        acknowledged = index;
        const previous = fileWrites.get(target) || Promise.resolve();
        const pending = previous.then(() => run(index)).finally(() => {
          if (fileWrites.get(target) === pending) fileWrites.delete(target);
        });
        fileWrites.set(target, pending);
      }
    };
    const listen = () => void read().catch(async () => {
      // Reject undispatched writes so their source models stay dirty. Avoid
      // spinning on a broken page and reconnect only to this same document.
      await interrupt(0);
      if (current()) setTimeout(listen, 1000);
    });
    listen();
  }

  function folderOwnerCurrent(owner, record, scope) {
    return !!scope && scope === record.folderNavigationScope && !owner.disposed && !owner.controller.signal.aborted
      && owner.active === record && record.status === "ready" && !record.pendingUnload
      && !owner.unloadCommit && !owner.win.isDestroyed?.() && !owner.win.webContents?.isDestroyed?.()
      && owner.records.get(record.workspaceRoot) === record && record.contents && !record.contents.isDestroyed()
      && scope.isCurrent();
  }

  function folderNavigationCurrent(owner, record, scope) {
    return record.visible && folderOwnerCurrent(owner, record, scope);
  }

  // WindowsMainService.doOpen looks for an existing native folder or
  // configPath before deciding whether another window is needed. A retained
  // background task is not the workspace currently open in a window.
  function focusExistingWorkspace(scope, root, file) {
    if (!root || !scope.isOrdinary?.()) return false;
    const saved = file && sourceFolderPath(file);
    for (const owner of owners.values()) {
      const record = owner.intent?.record, target = record?.folderNavigationScope;
      if (!record?.sourcePage?.ready || record.workspaceRoot !== root
        || (record.sourcePage.saved || undefined) !== saved || !folderOwnerCurrent(owner, record, target)
        || !target.isOrdinary?.() || !localSource(record)) continue;
      if (target.focusWindow?.() === true) return true;
    }
    return false;
  }

  function assignFolderNavigationScope(owner, record, navigation) {
    if (record.folderNavigationPending) {
      void finishWorkspaceFolderRequest(owner.win, record.folderNavigationPending.request.requestId)
        .catch(() => log("Code folder navigation cancellation was not acknowledged."));
    }
    const conversationOwner = navigation?.requestOwner?.session_id && navigation.requestOwner.conversation_id && !navigation.draftOwner;
    const draftOwner = record.workspaceRoot === "" && navigation?.draftOwner?.session_id && navigation.draftOwner.draft_id && !navigation.requestOwner;
    record.folderNavigationScope = navigation && navigation.ownerId === owner.windowKey && (conversationOwner || draftOwner)
      && typeof navigation.isCurrent === "function" ? { ...navigation } : undefined;
  }

  function welcomeWorkspaceCurrent(owner, record, scope, welcome) {
    const source = welcome?.source, draft = scope?.draftOwner;
    return !!source && !!draft && welcome === record.sourcePage?.welcomeWorkspace && draft.session_id === welcome.sessionId
      && draft.draft_id === welcome.draftId && scope.isOrdinary?.() && folderNavigationCurrent(owner, record, scope)
      && owner.records.get(source.workspaceRoot) === source && source.sourcePage === welcome.page
      && source.folderNavigationScope?.requestOwner?.session_id === draft.session_id
      && source.status === "ready" && !source.serverExited && !source.pendingUnload && !source.contents.isDestroyed() && localSource(source);
  }

  async function finishWorkspaceFolderRequest(win, requestId) {
    const owner = owners.get(win);
    if (!owner || typeof requestId !== "string") return false;
    for (const record of owner.records.values()) {
      const pending = record.folderNavigationPending;
      if (pending?.request.requestId !== requestId) continue;
      record.folderNavigationPending = null;
      if (record.contents && !record.contents.isDestroyed()) {
        // The retained workspace selection consumes the original reuse even
        // when cancelled. It must never fall back to a second profile.
        const result = pending.welcomeWorkspace ? ", true" : "";
        await executeOriginalContents(record.contents, `window[${JSON.stringify(folderNavigationKey)}]?.finish(${JSON.stringify(pending.sequence)}${result})`);
      }
      return true;
    }
    return false;
  }

  function claimWorkspaceFolderRequest(win, requestId) {
    const owner = owners.get(win), record = owner?.active, pending = record?.folderNavigationPending;
    if (!owner || !pending || pending.claimed || pending.request.requestId !== requestId
      || !folderNavigationCurrent(owner, record, pending.scope)) return null;
    pending.claimed = true;
    if (pending.welcomeWorkspace) {
      const welcome = pending.welcomeWorkspace;
      const current = () => record.folderNavigationPending === pending && welcomeWorkspaceCurrent(owner, record, pending.scope, welcome);
      if (!current()) return null;
      return savedWorkspaceFile(welcome.source.workspaceRoot, localSourcePath(welcome.page.saved)).catch(() => undefined).then(async file => {
        if (!file || sourceFolderPath(file) !== welcome.page.saved || !current()) return null;
        return await checkSourceClose(owner, record) === true && current() ? pending.request : null;
      });
    }
    if (pending.request.kind === "empty") {
      // Navigation API cancellation precedes the source beforeunload. Reuse
      // its actual working-copy/backup veto before selecting the empty owner;
      // keep the live source and its recovery identity on either outcome.
      return checkSourceClose(owner, record).then(allowed =>
        allowed === true && record.folderNavigationPending === pending
          && folderNavigationCurrent(owner, record, pending.scope) ? pending.request : null);
    }
    return pending.request;
  }

  // A trust dialog can occlude the page without ending its claimed request.
  // A hidden task, a new presentation or a finished request cannot confirm it.
  function getWorkspaceFolderSelectionOwner(win, requestId) {
    const owner = owners.get(win), record = owner?.intent?.record, pending = record?.folderNavigationPending;
    // The initial workspace.set can reach the trust dialog before the new
    // window's empty page has finished starting. Its draft already owns it.
    if (requestId === undefined) {
      const scope = record?.folderNavigationScope;
      return scope?.draftOwner && !record.workspaceRoot && !record.pendingUnload && !record.serverExited
        && !owner.disposed && !owner.unloadCommit && (record.status === "starting" || record.status === "ready")
        && scope.isCurrent() ? scope.draftOwner : null;
    }
    if (!pending?.claimed || pending.request.requestId !== requestId || !pending.request.workspaceRoot || pending.welcomeWorkspace
      || record.serverExited || !folderOwnerCurrent(owner, record, pending.scope) || !localSource(record)) return null;
    return pending.request;
  }

  async function installFolderNavigation(owner, record) {
    const page = record.sourcePage;
    // WorkspaceProvider.open writes location.href for reuse. Electron's
    // will-navigate follows renderer beforeunload, which already disposes the
    // original services. Navigation API cancellation precedes that lifecycle.
    // The listener stays installed while a request is outstanding, cancelling
    // repeated attempts without queuing another workspace activation.
    const configuration = await executeOriginalContents(record.contents, `(() => {
      const key = ${JSON.stringify(folderNavigationKey)};
      if (!window.navigation?.addEventListener) throw new Error('Navigation API unavailable');
      const config = JSON.parse(document.getElementById('vscode-workbench-web-configuration').getAttribute('data-settings'));
      const location = new URL(window.location.href);
      const backToOwner = ${JSON.stringify(page.saved ? sourceFolderPath(record.workspaceRoot) : null)};
      let sequence = 0, pending = null, waiting = null;
      const queued = [], windows = new Map();
      const send = value => {
        if (waiting) { const resolve = waiting; waiting = null; resolve(value); } else queued.push(value);
      };
      const bridge = {
        next() { return queued.length ? Promise.resolve(queued.shift()) : new Promise(resolve => { waiting = resolve; }); },
        recentlyOpenedChanged() { send({ recentlyOpenedChanged: true }); },
        openWindow(url, focusOnly = false) {
          return new Promise(resolve => {
            windows.set(++sequence, resolve);
            send({ sequence, url, newWindow: !focusOnly, focusOnly });
          });
        },
        finish(value, opened = false) {
          if (value === pending) pending = null;
          windows.get(value)?.(opened);
          windows.delete(value);
        },
      };
      window.navigation.addEventListener('navigate', event => {
        const target = new URL(event.destination.url);
        if (target.origin !== location.origin || target.pathname !== location.pathname
          || !event.cancelable) return;
        // BrowserHostService.reload uses location.reload(), including Welcome.
        if (event.navigationType === "reload" && target.href === location.href) return;
        const parameters = [...target.searchParams.keys()];
        const folder = parameters.length === 1 && parameters[0] === 'folder';
        const empty = parameters.length === 1 && parameters[0] === 'ew' && target.searchParams.get('ew') === 'true';
        if (!folder && !empty) return;
        // Closing a workspace opened on an empty draft cannot select a
        // different empty draft. The same holds for its own backing folder.
        if (backToOwner !== null && !target.username && !target.password && !target.hash
          && (backToOwner ? folder && target.searchParams.get('folder') === backToOwner : empty)) return;
        event.preventDefault();
        if (pending !== null) return;
        pending = ++sequence;
        send({ sequence: pending, url: target.href });
      });
      window[key] = bridge;
      return { origin: location.origin, pathname: location.pathname, remoteAuthority: config.remoteAuthority };
    })()`);
    if (record.sourcePage !== page) throw abortError();
    const actual = new URL(record.contents.getURL());
    if (configuration?.origin !== actual.origin || configuration.pathname !== actual.pathname
      || configuration.remoteAuthority !== actual.host || actual.hostname !== "127.0.0.1") {
      throw new Error("Unable to prepare the original Code folder navigation.");
    }
    page.href = actual.href;
    record.folderNavigationConfiguration = configuration;
    const contents = record.contents;
    const read = async () => {
      while (!owner.disposed && record.sourcePage === page && record.contents === contents && !contents.isDestroyed()) {
        const value = await executeOriginalContents(contents, `window[${JSON.stringify(folderNavigationKey)}].next()`);
        if (record.sourcePage !== page) return;
        if (value?.recentlyOpenedChanged === true) {
          try { await syncRecentRemovals(owner, record); }
          catch { log("Unable to update the original Code window's recent workspaces."); }
          continue;
        }
        if (!value || !Number.isSafeInteger(value.sequence)) throw new Error("Invalid original Code folder navigation.");
        const newWindow = value.newWindow === true, focusOnly = value.focusOnly === true;
        const scope = record.folderNavigationScope;
        let delivered = false, opened = false, originalRestore = false;
        try {
          const target = new URL(value.url), source = record.folderNavigationConfiguration;
          const parameters = [...target.searchParams.keys()];
          const folder = parameters.length === 1 && parameters[0] === "folder";
          const empty = parameters.length === 1 && parameters[0] === "ew" && target.searchParams.get("ew") === "true";
          const saved = (focusOnly || newWindow && record.workspaceRoot) && parameters.length === 1 && parameters[0] === "workspace";
          const backingFolder = focusOnly && !newWindow && page.saved && folder && record.workspaceRoot
            && target.searchParams.get("folder") === sourceFolderPath(record.workspaceRoot);
          if (focusOnly && !saved && !backingFolder) continue;
          // Reuse stays with WorkspaceProvider. Keep payloads and saved
          // workspaces distinct from both directory and empty-window requests.
          if (target.origin !== source.origin || target.pathname !== source.pathname || target.username || target.password
            || target.hash || (!folder && !empty && !saved)) {
            log("Code folder navigation has unsupported original URL options.");
            continue;
          }
          // These original restores already have an admitted owner. The
          // source stays hidden while show() awaits its navigation.
          if ((backingFolder || focusOnly && saved && !record.workspaceRoot)
            && owner.intent?.record === record && owner.intent.restoringWorkspace?.()) {
            originalRestore = true;
            continue;
          }
          if (!folderNavigationCurrent(owner, record, scope)) continue;
          let workspaceRoot, welcomeWorkspace;
          const actual = new URL(contents.getURL());
          if (!record.child?.pid || record.serverExited || actual.hostname !== "127.0.0.1"
            || actual.username || actual.password || actual.origin !== source.origin || actual.pathname !== source.pathname || actual.host !== source.remoteAuthority) {
            throw new Error("The original local server authority changed.");
          }
          if (backingFolder) {
            opened = focusExistingWorkspace(scope, record.workspaceRoot);
            continue;
          }
          if (empty) {
            if (!newWindow && record.workspaceRoot === "") continue;
            workspaceRoot = "";
          } else {
            const requestedUrl = target.searchParams.get(saved ? "workspace" : "folder");
            let requested;
            try {
              if (requestedUrl.startsWith("/") && !/^[/\\]{2}/.test(requestedUrl)) {
                requested = localSourcePath(requestedUrl);
              } else {
                if (saved) continue;
                const folderUrl = new URL(requestedUrl);
                if (folderUrl.protocol !== "file:" || folderUrl.host || folderUrl.username || folderUrl.password || folderUrl.search || folderUrl.hash) throw new Error("Invalid local folder URI.");
                requested = fileURLToPath(folderUrl);
              }
            } catch {
              log("Code folder navigation does not identify a local directory.");
              continue;
            }
            if (!path.isAbsolute(requested) || /^[/\\]{2}/.test(requested) || /[\0-\x1f\x7f]/.test(requested)) {
              log("Code folder navigation does not identify a local directory.");
              continue;
            }
            if (saved && record.workspaceRoot) {
              const file = await savedWorkspaceFile(record.workspaceRoot, requested);
              if (file && record.sourcePage === page && folderNavigationCurrent(owner, record, scope)) {
                opened = focusExistingWorkspace(scope, record.workspaceRoot, file)
                  || !focusOnly && await scope.openWindow?.(record.workspaceRoot, file) === true;
              }
              continue;
            }
            if (saved) {
              const welcome = page.welcomeWorkspace;
              const current = () => welcomeWorkspaceCurrent(owner, record, scope, welcome);
              const resource = sourceFolderPath(requested);
              if (!current() || welcome.page.saved !== resource) continue;
              const recent = await sourceCommand(owner, record, "_workbench.getRecentlyOpened");
              if (!current() || !Array.isArray(recent?.workspaces) || recentWorkspaces(record, recent).get(resource) !== "workspace") continue;
              // This exact Welcome entry came from the retained document. Use
              // its admitted root for the existing workspace.set consumer.
              workspaceRoot = welcome.source.workspaceRoot;
              if (await savedWorkspaceFile(workspaceRoot, requested).catch(() => undefined) !== requested || !current()) continue;
              welcomeWorkspace = welcome;
            } else {
              workspaceRoot = await fs.realpath(requested);
              if (!(await fs.stat(workspaceRoot)).isDirectory() || record.sourcePage !== page || !folderNavigationCurrent(owner, record, scope)) continue;
              if (focusExistingWorkspace(scope, workspaceRoot)) { opened = true; continue; }
            }
          }
          if (newWindow) {
            opened = await scope.openWindow?.(workspaceRoot) === true;
            continue;
          }
          if (record.folderNavigationPending) { opened = !!welcomeWorkspace; continue; }
          const request = { requestId: crypto.randomUUID(), windowKey: owner.windowKey,
            sourceWorkspaceRoot: record.workspaceRoot, workspaceRoot, serverPid: record.child?.pid ?? null,
            ...(empty ? { kind: "empty" } : {}),
            ...(scope.requestOwner ? { requestOwner: { session_id: scope.requestOwner.session_id, conversation_id: scope.requestOwner.conversation_id } }
              : { draftOwner: { session_id: scope.draftOwner.session_id, draft_id: scope.draftOwner.draft_id } }) };
          record.folderNavigationPending = { request, sequence: value.sequence, scope, claimed: false, welcomeWorkspace };
          owner.win.webContents.send("minicode:vscodeWorkbench:workspaceFolderRequest", request);
          delivered = true;
        } catch { log("Unable to admit the original Code folder navigation."); }
        finally {
          if (!delivered && record.sourcePage === page && !contents.isDestroyed()) {
            // A stale lookup must not redirect a successor's source document.
            if (focusOnly && !originalRestore && !folderNavigationCurrent(owner, record, scope)) opened = true;
            const result = newWindow || focusOnly ? `, ${opened}` : "";
            await executeOriginalContents(contents, `window[${JSON.stringify(folderNavigationKey)}]?.finish(${value.sequence}${result})`);
          }
        }
      }
    };
    void read().catch(() => { if (!owner.disposed && record.sourcePage === page && !contents.isDestroyed()) log("The original Code folder navigation stopped."); });
  }

  // Startup, file commands and native menus can complete after another
  // window has become active. Only restore focus in the current window.
  function canRestoreFocus(win) {
    return !win.isDestroyed?.() && win.isFocused?.() !== false;
  }

  function setInputSurface(win, surface) {
    if (surface !== "chat" && surface !== "workbench") throw new TypeError("Code input surface must be chat or workbench.");
    if (!win || win.isDestroyed?.()) return;
    const generation = ++nextInputSurfaceGeneration;
    inputSurfaces.set(win, { surface, generation });
    if (surface === "chat") {
      const owner = owners.get(win);
      if (owner) owner.pendingFocusRestore = null;
      // Supersede any in-flight clearStaleChatFocus evaluation so a delayed
      // blur script from a prior workbench focus cannot clobber the chat.
      const parent = win.webContents;
      if (inFlightChatClears.has(win) && parent && !parent.isDestroyed?.()
        && typeof parent.executeJavaScript === "function") {
        inFlightChatClears.delete(win);
        void Promise.resolve(parent.executeJavaScript(`(() => {
          const chat = document.getElementById('workbench-main-chat');
          if (!chat) return false;
          const prev = Number(chat.dataset.inputSurfaceGen || 0);
          if (${generation} <= prev) return false;
          chat.dataset.inputSurfaceGen = '${generation}';
          chat.dataset.inputSurface = 'chat';
          return true;
        })()`, false)).catch(() => {});
      }
    }
    // The source toolbar lives in a child WebContentsView. Focusing the
    // parent DOM input alone does not return native keystrokes to the parent.
    if (surface === "chat" && win.isFocused?.() && getActiveWebContents(win)?.isFocused?.()) {
      win.webContents.focus();
    }
  }

  function getInputSurface(win) { return inputSurfaces.get(win)?.surface ?? "workbench"; }

  function clearStaleChatFocus(win) {
    const parent = win?.webContents;
    if (!parent || parent.isDestroyed?.() || typeof parent.executeJavaScript !== "function"
      || parent.isFocused?.() === true || getInputSurface(win) !== "workbench"
      || getActiveWebContents(win)?.isFocused?.() === false) return;
    const clearGen = inputSurfaces.get(win)?.generation ?? 0;
    inFlightChatClears.set(win, clearGen);
    // Moving native focus to a child WebContentsView does not clear the parent
    // document's activeElement in Chromium. Blur stale focus inside the Code
    // sidechat pane so a later overlay Escape cannot steal focus back from the
    // workbench to the chat composer. Main-process focus ownership is checked
    // above because renderer document.hasFocus() can lag PageBlur (and stays
    // true in offscreen Electron), while containment guards overlays.
    // Guard against a fast workbench->chat click race: skip clearing if the
    // renderer has a pending chat-surface click or a newer chat generation.
    void Promise.resolve(parent.executeJavaScript(`(() => {
      const chat = document.getElementById('workbench-main-chat');
      if (!chat) return false;
      if (chat.dataset.inputSurfacePending === '1') return false;
      if (Number(chat.dataset.inputSurfaceGen || 0) > ${clearGen}) return false;
      const active = document.activeElement;
      chat.dataset.inputSurface = 'workbench';
      chat.dataset.inputSurfaceGen = '${clearGen}';
      if (active instanceof HTMLElement && chat.contains(active)) {
        active.blur();
        return true;
      }
      return false;
    })()`, false)).catch(() => {}).finally(() => {
      if (inFlightChatClears.get(win) === clearGen) inFlightChatClears.delete(win);
    });
  }

  const readyRecords = owner => [...owner.records.values()].filter(record =>
    record.status === "ready" && record.contents && !record.contents.isDestroyed());

  function hasReadySources(win) {
    const owner = owners.get(win);
    return !!owner && !owner.disposed && readyRecords(owner).length > 0;
  }

  function checkWindowClose(win, { quitting = false } = {}) {
    if (quitting) {
      // Preflight every Code owner before the first parent starts unloading.
      // Share only pending per-window checks. Each later native close still
      // asks the original working-copy tracker about its latest version.
      const sources = () => [...owners.values()].filter(owner => !owner.disposed).flatMap(readyRecords);
      const records = sources();
      const checks = [...owners.keys()].filter(hasReadySources).map(window => checkWindowClose(window));
      return Promise.allSettled(checks).then(results => {
        const failure = results.find(result => result.status === "rejected");
        if (failure) throw failure.reason;
        const current = sources();
        return results.every(result => result.value === true)
          && records.length === current.length && records.every(record => current.includes(record));
      });
    }
    const owner = owners.get(win);
    if (!owner || owner.disposed) return true;
    const ready = () => readyRecords(owner);
    if (!ready().length) return true;
    if (owner.closeCheck) return owner.closeCheck;
    owner.closeCheck = (async () => {
      // The original browser lifecycle owns its working-copy/backup vetoes.
      // Check hidden workspaces too, without shutting down a source while the
      // parent renderer can still veto its own unload to commit authored drafts.
      const records = ready();
      for (const record of records) {
        const contents = record.contents;
        // A live but unresponsive hidden renderer must not hold every future
        // parent close on the same promise. Retire its observation on timeout.
        const deadline = AbortSignal.timeout(Math.max(shutdownTimeoutMs, 5000));
        const allowed = await checkSourceClose(owner, record, [], deadline);
        if (owner.disposed || owner.controller.signal.aborted || owner.records.get(record.workspaceRoot) !== record
          || record.contents !== contents || contents.isDestroyed()) return false;
        if (allowed !== true) return false;
      }
      const current = ready();
      return records.length === current.length && records.every(record => current.includes(record));
    })().finally(() => { owner.closeCheck = null; });
    return owner.closeCheck;
  }

  function closeOriginalContents(owner, record, isCurrent) {
    if (record.unload) return record.unload;
    if (record.pendingUnload) return Promise.resolve(false);
    const contents = record.contents;
    if (!contents || contents.isDestroyed()) return Promise.resolve(true);
    record.pendingUnload = contents;
    record.cancelFileWait?.();
    record.unload = new Promise((resolve, reject) => {
      let timer, settled = false, timedOut = false, nativeCloseDispatched = false, armed = false;
      const closeToken = crypto.randomUUID();
      const preparation = new AbortController();
      const disarm = () => {
        if (!armed || nativeCloseDispatched) return;
        armed = false;
        disarmSourceBeforeUnload(contents, closeToken);
      };
      const finish = (allowed, error, stillPending = false) => {
        clearTimeout(timer);
        preparation.abort();
        disarm();
        if (!stillPending) {
          contents.removeListener("destroyed", onClosed);
          contents.removeListener("will-prevent-unload", onVeto);
          owner.controller.signal.removeEventListener("abort", onAbort);
          if (record.pendingUnload === contents) record.pendingUnload = null;
        }
        if (settled) return;
        settled = true;
        if (error) reject(error); else resolve(allowed);
      };
      const onClosed = () => {
        // A server crash or forced owner cleanup is not an original lifecycle
        // acknowledgement, even if it destroys a view with a close pending.
        const normal = nativeCloseDispatched && !record.serverExited && !record.rendererFailed && !record.closing && !owner.disposed;
        if (normal) { record.closedNormally = true; record.status = "starting"; }
        finish(normal);
        if (normal && timedOut) {
          // Timeout cancels the parent, but cannot revoke Electron's already
          // dispatched source close. Observe that exact late close, then use
          // the existing same-profile recovery owner; never keep a dead ready
          // source or reopen a workspace that its parent kept hidden.
          void cleanupRecord(owner, record).then(() => {
            record.status = "closed";
            if (owner.records.get(record.workspaceRoot) === record) return restoreAfterCloseCancelled(owner.win);
          }).catch(() => log("Code workbench late close recovery failed."));
        }
      };
      const onVeto = () => finish(false);
      const onAbort = () => finish(false, abortError());
      contents.once("destroyed", onClosed);
      // Electron preserves the original renderer veto unless this event is
      // prevented. Observe it without overriding the original beforeunload.
      contents.once("will-prevent-unload", onVeto);
      owner.controller.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        finish(false, new Error("The original Code window did not acknowledge closing."), nativeCloseDispatched);
      }, Math.max(shutdownTimeoutMs, 5000));
      // Reuse the existing source consumer and its original awaited state owner.
      // A cancelled/expired prepare must not dispatch a late native close. Actual
      // late close recovery remains owned by onClosed only after native dispatch.
      void checkSourceClose(owner, record, [{ commitOriginalState: true }], preparation.signal).then(async allowed => {
        const stillCurrent = () => {
          if (settled || owner.disposed || owner.controller.signal.aborted || owner.records.get(record.workspaceRoot) !== record
            || record.contents !== contents || contents.isDestroyed()) return false;
          return isCurrent();
        };
        try { if (!stillCurrent()) { finish(false); return; } }
        catch (error) { finish(false, error); return; }
        if (allowed !== true) { finish(false); return; }
        armed = true;
        try {
          await armSourceBeforeUnload(owner, record, closeToken, preparation.signal);
        } catch (error) {
          finish(false, error);
          return;
        }
        try { if (!stillCurrent()) { finish(false); return; } }
        catch (error) { finish(false, error); return; }
        nativeCloseDispatched = true;
        try { contents.close({ waitForBeforeUnload: true }); }
        catch (error) { nativeCloseDispatched = false; finish(false, error); }
      }, error => finish(false, error));
    }).finally(() => { record.unload = null; });
    return record.unload;
  }

  function closeWindowSources(win, { isCurrent = () => true } = {}) {
    const owner = owners.get(win);
    if (!owner || owner.disposed) return true;
    if (owner.unloadCommit) return owner.unloadCommit;
    const closed = [];
    owner.unloadCommit = (async () => {
      // The parent authored-draft acknowledgement precedes this phase. Each
      // source now runs its real beforeunload and closes in the same lifecycle,
      // so a previous workspace preflight cannot authorize a newer version.
      for (const record of readyRecords(owner)) {
        if (owner.records.get(record.workspaceRoot) !== record || owner.disposed || !isCurrent()) return false;
        if (!await closeOriginalContents(owner, record, isCurrent)) return false;
        record.closedNormally = true;
        record.status = "starting";
        closed.push(record);
        await cleanupRecord(owner, record);
      }
      return !owner.disposed && readyRecords(owner).length === 0;
    })().finally(() => {
      for (const record of closed) record.status = "closed";
      owner.unloadCommit = null;
    });
    return owner.unloadCommit;
  }

  async function restoreAfterCloseCancelled(win) {
    const owner = owners.get(win), record = owner?.active;
    if (!owner || owner.disposed || win.isDestroyed?.() || win.webContents?.isDestroyed?.() || record?.status !== "closed"
      || owner.intent?.record !== record) return;
    const scope = record.migrationScope;
    if (scope && (!record.migrationActive || record.admissionCurrent && !record.admissionCurrent())) return;
    // This recovery bypasses the renderer show IPC. Recheck its original
    // window/task or empty draft, then let the new source own fresh requests.
    const folderNavigation = record.folderNavigationScope;
    if (folderNavigation && !folderNavigation.isCurrent()) return;
    record.status = "starting";
    return show(win, { workspaceRoot: record.workspaceRoot, bounds: record.bounds, windowKey: owner.windowKey, folderNavigation,
      ...(scope ? { migration: { ownerId: scope.windowKey, requestOwner: scope.requestOwner,
        candidates: scope.candidates.map(candidate => ({ ...candidate, allowFirstApply: false })) },
        admissionCurrent: record.admissionCurrent } : {}) });
  }

  function ownerFor(win, windowKey) {
    if (!win || win.isDestroyed?.()) throw abortError();
    if (typeof windowKey !== "string" || !windowKey.trim()) throw new TypeError("A main-process windowKey is required.");
    let owner = owners.get(win);
    if (owner) {
      if (owner.windowKey !== windowKey) throw new Error("Code workbench window identity changed.");
      if (owner.disposed) throw abortError();
      return owner;
    }
    owner = { win, windowKey, records: new Map(), intent: null, active: null, disposed: false, migrationEpoch: 0,
      pendingFocusRestore: null,
      shellState: shellStates.get(win),
      controller: new AbortController(), disposal: null };
    owner.closed = () => { void dispose(win); };
    // NativeHostService.onDidChangeFocus rechecks focus when a blurred window
    // becomes active. Consume a deferred show() restore once on window focus.
    owner.focused = () => {
      const pending = owner.pendingFocusRestore;
      if (!pending || !canRestoreFocus(win)) return;
      owner.pendingFocusRestore = null;
      if (owner.disposed || getInputSurface(win) !== "workbench"
        || getActiveWebContents(win) !== pending.contents) return;
      const genBefore = inputSurfaces.get(win)?.generation ?? 0;
      if (focus(win) && (inputSurfaces.get(win)?.generation ?? 0) === genBefore) clearStaleChatFocus(win);
    };
    win.once("closed", owner.closed);
    win.on("focus", owner.focused);
    owners.set(win, owner);
    return owner;
  }

  function publicState(record, reused = true) {
    return { workspaceRoot: record?.workspaceRoot ?? null, status: record?.status ?? "idle",
      visible: !!record?.visible, serverPid: record?.child?.pid ?? null, reused,
      ...(record?.presentationId ? { presentationId: record.presentationId } : {}),
      ...(record?.status === "ready" && record.chrome ? { chrome: physicalChrome(record) } : {}),
      ...(record?.migrationScope ? { migrationScope: record.migrationScope } : {}) };
  }

  function physicalChrome(record) {
    const zoom = record.contents.getZoomFactor?.() || 1;
    const { sourceMinimumWidth, floatingChat, ...chrome } = record.chrome;
    return { ...chrome, height: chrome.height * zoom,
      ...(floatingChat ? { floatingChat: { ...floatingChat, zoom } } : {}),
      ...(Number.isFinite(sourceMinimumWidth) && sourceMinimumWidth > 0 ? { sourceMinimumWidth: sourceMinimumWidth * zoom } : {}) };
  }

  function publishChrome(owner, record) {
    owner.win.webContents.send("minicode:vscodeWorkbench:chromeChanged", {
      workspaceRoot: record.workspaceRoot, serverPid: record.child.pid, presentationId: record.presentationId,
      chrome: physicalChrome(record),
    });
  }

  function windowZoom(win) {
    if (win.isDestroyed?.() || win.webContents?.isDestroyed?.()) return;
    const zoom = win.webContents?.getZoomFactor?.();
    if (Number.isFinite(zoom) && zoom > 0) return zoom;
  }

  // VS Code platform/window/electron-browser/window.ts (MIT): applyZoom sets
  // the frame and the window's factor together. The two halves of this window
  // have separate WebContents. Either shell state or resize can arrive first.
  function syncWindowZoom(owner, record) {
    const zoom = windowZoom(owner.win);
    if (zoom === undefined || !ownsChrome(owner, record, record.contents, owner.intent)
      || record.contents.getZoomFactor() === zoom) return;
    record.contents.setZoomFactor(zoom);
    // CSS metrics can be unchanged, so the source may emit no new revision.
    if (record.chrome) publishChrome(owner, record);
  }

  function shellPresentation(owner, record) {
    const zoom = record.contents.getZoomFactor?.() || 1;
    return { chatOpen: owner.shellState?.chatOpen ?? true,
      labels: owner.shellState?.labels ?? { mode: "Switch mode", chat: "Toggle MiniCode chat" },
      epoch: owner.intent?.chromeEpoch,
      nativeInset: owner.win.isFullScreen?.() ? 0 : 82 / zoom };
  }

  function ownsChrome(owner, record, contents, intent) {
    return !owner.disposed && !owner.win.isDestroyed?.() && owner.intent === intent
      && intent?.record === record && owner.records.get(record.workspaceRoot) === record
      && record.status === "ready" && record.contents === contents && !contents.isDestroyed()
      && record.presentationId === intent.chromeEpoch;
  }

  function acceptChrome(owner, record, contents, intent, chrome) {
    if (!ownsChrome(owner, record, contents, intent) || !chrome
      || !Number.isFinite(chrome.height) || chrome.height <= 0 || chrome.height > 100) return false;
    // next, drain and update share a source snapshot revision. Independent
    // executeJavaScript promises can return in a different order in one epoch.
    if (Number.isSafeInteger(record.chrome?.sourceRevision)
      && (!Number.isSafeInteger(chrome.sourceRevision) || chrome.sourceRevision < record.chrome.sourceRevision)) return false;
    record.chrome = chrome;
    setTitlebarHeight(owner.win, chrome.height * (contents.getZoomFactor?.() || 1));
    return true;
  }

  async function installChrome(owner, record) {
    // Other platforms retain their existing window-control owner. The source
    // facade is from this exact verified artifact, not a second module graph.
    if (process.platform !== "darwin" || !record.chromeReady) return;
    const page = record.sourcePage;
    const value = await executeOriginalContents(record.contents,
      sourceChromeInstallScript(record.facadeModule, shellPresentation(owner, record)));
    if (record.sourcePage !== page) throw abortError();
    if (!value || !Number.isFinite(value.height) || value.height <= 0 || value.height > 100) return;
    record.chrome = value;
    const contents = record.contents, serverPid = record.child?.pid;
    // Use the same owned-source promise/event boundary as folder navigation.
    // Shell clicks must not wait for the migration/presentation health poll.
    const read = async () => {
      while (!owner.disposed && record.sourcePage === page && record.contents === contents && !contents.isDestroyed()) {
        const result = await executeOriginalContents(contents, "window.__minicodeSourceChrome?.next()");
        if (!result || record.sourcePage !== page) return;
        const intent = owner.intent;
        // This stream belongs to the retained source. Each result belongs to
        // one presentation, including while a renderer menu covers the view.
        // hide() retires that intent; old results must not recolor its successor.
        if (record.child?.pid === serverPid && result.epoch === intent?.chromeEpoch
          && acceptChrome(owner, record, contents, intent, result.chrome)) {
          publishChrome(owner, record);
        }
        for (const action of shellActions(owner, record, contents, result)) {
          owner.win.webContents.send("minicode:vscodeWorkbench:shellAction", action);
        }
      }
    };
    void read().catch(() => { if (!owner.disposed && record.sourcePage === page && !contents.isDestroyed()) log("The original Code shell action stream stopped."); });
  }

  function shellActions(owner, record, contents, result) {
    if (!ownsChrome(owner, record, contents, owner.intent) || !record.visible
      || result?.epoch !== owner.intent.chromeEpoch) return [];
    return (Array.isArray(result?.actions) ? result.actions : [])
      .filter(action => action?.epoch === owner.intent.chromeEpoch)
      .filter(action => action?.kind === "toggle-chat" || action?.kind === "mode" && action.mode === "cowork")
      .map(action => ({ kind: action.kind, ...(action.kind === "mode" ? { mode: action.mode } : {}),
        workspaceRoot: record.workspaceRoot, serverPid: record.child?.pid ?? null, presentationId: action.epoch }));
  }

  async function getShellState(win) {
    const owner = owners.get(win), intent = owner?.intent, record = intent?.record;
    if (!owner || !record?.chrome || !ownsChrome(owner, record, record.contents, intent)) return {};
    const contents = record.contents;
    const result = await executeOriginalContents(contents, "window.__minicodeSourceChrome?.drain()");
    if (!ownsChrome(owner, record, contents, intent) || result?.epoch !== intent.chromeEpoch) return {};
    acceptChrome(owner, record, contents, intent, result.chrome);
    return { ...(record.chrome ? { chrome: physicalChrome(record) } : {}), shellActions: shellActions(owner, record, contents, result) };
  }

  async function setShellState(win, state) {
    shellStates.set(win, state);
    const owner = owners.get(win);
    if (!owner || owner.disposed) return getState(win);
    owner.shellState = state;
    const intent = owner.intent, record = intent?.record;
    if (record?.chrome && record.status === "ready" && !record.contents.isDestroyed()) {
      const contents = record.contents;
      syncWindowZoom(owner, record);
      const value = await executeOriginalContents(contents,
        `window.__minicodeSourceChrome?.update(${JSON.stringify(shellPresentation(owner, record))})`);
      acceptChrome(owner, record, contents, intent, value);
    }
    return getState(win);
  }

  async function checkSourceClose(owner, record, args = [], signal) {
    if (owner.disposed || owner.controller.signal.aborted || !record.contents || record.contents.isDestroyed()) throw abortError();
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule || "out/vs/workbench/browser/web.factory.js")});
      return (${checkSourceCloseCommand.toString()})(source, base, ${JSON.stringify(args)});
    })()`;
    try { return await raceOwner(executeOriginalContents(record.contents, script, signal), owner.controller.signal); }
    catch {
      if (signal?.aborted) throw new Error("The original Code window did not acknowledge closing.");
      throw new Error("Unable to use the original Code draft recovery consumer.");
    }
  }

  async function armSourceBeforeUnload(owner, record, token, signal) {
    if (owner.disposed || owner.controller.signal.aborted || !record.contents || record.contents.isDestroyed()) throw abortError();
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule || "out/vs/workbench/browser/web.factory.js")});
      return (${scopeSourceBeforeUnload.toString()})(source, base, ${JSON.stringify(beforeUnloadScopeKey)}, ${JSON.stringify(token)});
    })()`;
    try { return await raceOwner(executeOriginalContents(record.contents, script, signal), owner.controller.signal); }
    catch {
      if (signal?.aborted) throw new Error("The original Code window did not acknowledge closing.");
      throw new Error("Unable to use the original Code draft recovery consumer.");
    }
  }

  function disarmSourceBeforeUnload(contents, token) {
    if (!contents || contents.isDestroyed()) return;
    const script = `(() => {
      const k = ${JSON.stringify(beforeUnloadScopeKey)}, t = ${JSON.stringify(token)}, s = window[k];
      if (s) { if (s.token === t) s.token = null; else s.cancelled.add(t); }
      else { (window[k + ":cancelled"] ??= new Set()).add(t); }
    })()`;
    void executeOriginalContents(contents, script).catch(() => {});
  }

  async function sourceCommand(owner, record, command, args = [], signal) {
    if (owner.disposed || owner.controller.signal.aborted || !record.contents || record.contents.isDestroyed()) throw abortError();
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule || "out/vs/workbench/browser/web.factory.js")});
      return source.commands.executeCommand(${JSON.stringify(command)}, ...${JSON.stringify(args)});
    })()`;
    try { return await raceOwner(executeOriginalContents(record.contents, script, signal), owner.controller.signal); }
    catch {
      if (signal?.aborted) throw new Error("The original Code window did not acknowledge closing.");
      throw new Error("Unable to use the original Code draft recovery consumer.");
    }
  }

  function localSource(source) {
    const url = new URL(source.contents.getURL()), expected = source.folderNavigationConfiguration;
    return url.origin === expected.origin && url.pathname === expected.pathname && !url.username && !url.password;
  }

  function recentWorkspaces(record, recent) {
    const authority = record.folderNavigationConfiguration.remoteAuthority;
    const entries = new Map();
    for (const { workspace, folderUri, remoteAuthority } of recent.workspaces) {
      const uri = workspace ? workspace.configPath : folderUri;
      if (remoteAuthority !== authority || uri?.scheme !== "vscode-remote" || uri.authority !== authority || uri.query || uri.fragment
        || typeof uri.path !== "string" || !uri.path.startsWith("/") || /^[/\\]{2}|[\0-\x1f\x7f]/.test(uri.path)
        || workspace && !uri.path.toLowerCase().endsWith(".code-workspace")) continue;
      entries.set(uri.path, workspace ? "workspace" : "folder");
    }
    return entries;
  }

  function currentHistory(owner, intent) {
    const record = intent?.record, scope = record?.folderNavigationScope;
    return owner.intent === intent && !!intent?.history && intent.history.page === record.sourcePage
      && folderOwnerCurrent(owner, record, scope) && scope.isOrdinary?.() && localSource(record);
  }

  async function syncRecentRemovals(owner, record) {
    const intent = owner.intent;
    if (intent?.record !== record || !currentHistory(owner, intent) || !intent.history.shared.size) return;
    const recent = await sourceCommand(owner, record, "_workbench.getRecentlyOpened");
    if (!currentHistory(owner, intent) || !Array.isArray(recent?.workspaces)) return;
    const rows = recentWorkspaces(record, recent);
    for (const [resource, shared] of intent.history.shared) {
      if (rows.has(resource)) continue;
      // A path alone cannot identify a peer. This object is shared only by
      // live presentations that actually exchanged this particular entry.
      for (const peer of owners.values()) {
        const target = peer.intent;
        if (peer === owner || target?.history?.shared.get(resource) !== shared || !currentHistory(peer, target)) continue;
        const list = await sourceCommand(peer, target.record, "_workbench.getRecentlyOpened");
        if (!currentHistory(owner, intent)) return;
        if (!currentHistory(peer, target) || !Array.isArray(list?.workspaces)
          || target.history.shared.get(resource) !== shared || recentWorkspaces(target.record, list).get(resource) !== shared.type) continue;
        const authority = target.record.folderNavigationConfiguration.remoteAuthority;
        const uri = "vscode-remote://" + authority + resource.split("/").map(encodeURIComponent).join("/");
        target.history.shared.delete(resource);
        await sourceCommand(peer, target.record, "vscode.removeFromRecentlyOpened", [uri]);
      }
      intent.history.shared.delete(resource);
    }
  }

  async function postRecentWorkspace(owner, record, type, resource, newWindow) {
    const args = [record.folderNavigationConfiguration.remoteAuthority, type, resource, newWindow,
      sourceFolderPath(record.workspaceRoot), record.sourcePage.saved ?? null];
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule)});
      return (${addRecentSource.toString()})(source, base, ${args.map(arg => JSON.stringify(arg)).join(", ")});
    })()`;
    return raceOwner(executeOriginalContents(record.contents, script), owner.controller.signal);
  }

  async function restoreRecentWorkspace(owner, previous, record, intent) {
    const scope = record.folderNavigationScope;
    if (!scope?.draftOwner && !(record.workspaceRoot && scope?.requestOwner && scope.takeHistoryOpener)) return;
    const to = record.sourcePage;
    const opener = scope.takeHistoryOpener?.(to.saved ? localSourcePath(to.saved) : undefined);
    if ((record.workspaceRoot || to.saved) && !opener) return;
    const origin = opener ? owners.get(opener) : owner;
    if (opener) {
      if (!origin || origin === owner || !origin.active) return;
      previous = origin.active;
    } else if (!previous?.workspaceRoot || previous.folderNavigationScope?.requestOwner?.session_id !== scope.draftOwner.session_id) return;
    const originScope = previous.folderNavigationScope;
    // A renderer overlay can cover Welcome during show() or the history read.
    // Its draft still owns the history. hide() retires the intent, and actual
    // folder navigation still requires the source to be visible.
    const from = previous.sourcePage;
    const current = () => owner.intent === intent && folderOwnerCurrent(owner, record, scope)
      && (!opener || origin.intent?.record === previous && folderOwnerCurrent(origin, previous, originScope)
        && originScope.isOrdinary?.() && scope.isOrdinary?.())
      && previous.sourcePage === from && record.sourcePage === to && from.ready && to.ready
      && origin.records.get(previous.workspaceRoot) === previous && previous.status === "ready" && !previous.contents.isDestroyed()
      && localSource(previous) && localSource(record);
    if (!current()) return;
    // Returning to Welcome contributes just the previous folder and its
    // active workspace. New Window sees the opener's actual local MRU list.
    const folderPath = sourceFolderPath(previous.workspaceRoot);
    const recent = await sourceCommand(origin, previous, "_workbench.getRecentlyOpened");
    if (!current() || !Array.isArray(recent?.workspaces)) return;
    const entries = recentWorkspaces(previous, recent);
    const opened = to.saved || sourceFolderPath(record.workspaceRoot);
    const openedType = to.saved ? "workspace" : "folder";
    if (opened) {
      // Only publish the exact target recorded by the receiving workbench,
      // after its own workspace.set, trust prompt and original startup.
      const own = await sourceCommand(owner, record, "_workbench.getRecentlyOpened");
      if (!current() || !Array.isArray(own?.workspaces) || recentWorkspaces(record, own).get(opened) !== openedType) return;
      entries.delete(opened);
    }
    const link = (resource, type) => {
      if (origin.intent.history?.page !== from) origin.intent.history = { page: from, shared: new Map() };
      intent.history ??= { page: to, shared: new Map() };
      const shared = origin.intent.history.shared.get(resource) ?? { type };
      origin.intent.history.shared.set(resource, shared);
      intent.history.shared.set(resource, shared);
    };
    // BrowserWorkspacesService prepends each entry. The receiving service
    // derives the workspace identifier for its own local authority.
    let newWindow = Boolean(opener);
    for (const [resource, type] of [...entries].reverse()) {
      if (!opener && resource !== (type === "workspace" ? from.saved : folderPath)) continue;
      if (!current()) return;
      const added = await postRecentWorkspace(owner, record, type, resource, newWindow);
      if (!opener && type === "workspace" && added === true && current() && scope.isOrdinary?.()) {
        const { session_id: sessionId, draft_id: draftId } = scope.draftOwner;
        to.welcomeWorkspace = { source: previous, page: from, sessionId, draftId };
      }
      if (opener && added === true && current()) link(resource, type);
      newWindow = false;
    }
    if (opened && current() && await postRecentWorkspace(owner, record, openedType, opened, newWindow)
      && current() && await postRecentWorkspace(origin, previous, openedType, opened, false)
      && current()) link(opened, openedType);
  }

  async function waitForOriginalStartup(owner, record) {
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule || "out/vs/workbench/browser/web.factory.js")});
      return source.env.retrievePerformanceMarks();
    })()`;
    // The original public facade awaits TimerService.whenReady: installed
    // extensions, lifecycle Restored and restored layout/visible editors.
    // loadURL alone can expose commands before the remote file provider exists,
    // caching a TextResourceEditorInput for a real file. Wait for the original
    // startup owner before admitting any file intent or showing the source.
    try {
      const marks = await raceOwner(executeOriginalContents(record.contents, script), owner.controller.signal);
      if (!Array.isArray(marks)) throw new Error("The original startup result is unavailable.");
    } catch { throw new Error("Unable to await the original Code workbench startup."); }
  }

  async function restoreSelectedFolder(owner, record, intent, pending) {
    const { sourcePage: page, folderNavigationScope: scope, contents } = record;
    const request = pending?.request;
    if (!pending?.claimed || pending.welcomeWorkspace || request.workspaceRoot !== record.workspaceRoot || !record.workspaceRoot
      || !page?.ready || !page.saved || !scope?.requestOwner
      || scope.requestOwner.session_id !== (request.draftOwner ?? request.requestOwner)?.session_id) return;
    // Re-presenting the same conversation keeps its workspace. Only a claimed
    // folder selection that has passed workspace.set and show() may replace it.
    const current = () => ownsChrome(owner, record, contents, intent) && scope.isCurrent()
      && record.sourcePage === page && !record.pendingUnload && !owner.unloadCommit;
    if (!current() || await checkSourceClose(owner, record) !== true || !current()) return;
    intent.restoringWorkspace = current;
    try { await reopenRecent(owner, record, sourceFolderPath(record.workspaceRoot), false); }
    finally { delete intent.restoringWorkspace; }
  }

  async function restoreDraftWorkspace(owner, record, intent, file) {
    const { sourcePage: page, folderNavigationScope: scope, contents } = record;
    if (record.workspaceRoot || !scope?.draftOwner || !page?.ready || page.saved || !path.isAbsolute(file)
      || !file.toLowerCase().endsWith(".code-workspace") || /^[/\\]{2}|[\0-\x1f\x7f]/.test(file)) return;
    const current = () => ownsChrome(owner, record, contents, intent) && scope.isCurrent() && scope.isOrdinary?.()
      && record.sourcePage === page && !record.pendingUnload && !owner.unloadCommit;
    if (!current()) return;
    // An empty workbench has no admitted root. A window-state entry alone
    // cannot select a file. The original same-profile history must confirm it.
    const authority = record.folderNavigationConfiguration.remoteAuthority;
    const resource = sourceFolderPath(file);
    const recent = await sourceCommand(owner, record, "_workbench.getRecentlyOpened");
    if (!current() || !recent?.workspaces?.some(({ workspace, remoteAuthority }) => {
      const uri = workspace?.configPath;
      return remoteAuthority === authority && uri?.scheme === "vscode-remote" && uri.authority === authority
        && uri.path === resource && !uri.query && !uri.fragment;
    })) return;
    if (await fs.realpath(file).catch(() => undefined) !== file || !(await fs.stat(file).catch(() => null))?.isFile() || !current()) return;
    if (await checkSourceClose(owner, record) !== true || !current()) return;
    intent.restoringWorkspace = current;
    try { await reopenRecent(owner, record, resource, true); }
    finally { delete intent.restoringWorkspace; }
  }

  async function reopenRecent(owner, record, resource, workspace) {
    const { contents } = record;
    const authority = record.folderNavigationConfiguration.remoteAuthority;
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const config = JSON.parse(document.getElementById('vscode-workbench-web-configuration').getAttribute('data-settings'));
      const authority = ${JSON.stringify(authority)}, path = ${JSON.stringify(resource)}, saved = ${workspace};
      if (location.host !== authority || config.remoteAuthority !== authority || (!saved && config.folderUri?.path !== path)) return false;
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule)});
      const recent = await source.commands.executeCommand('_workbench.getRecentlyOpened');
      const entry = recent.workspaces.find(item => {
        const uri = saved ? item.workspace?.configPath : item.folderUri;
        return item.remoteAuthority === authority && uri?.scheme === 'vscode-remote' && uri.authority === authority
          && uri.path === path && !uri.query && !uri.fragment;
      });
      if (!entry) return false;
      const target = saved ? { workspaceUri: entry.workspace.configPath } : { folderUri: entry.folderUri };
      await source.commands.executeCommand('_files.windowOpen', [target], { forceReuseWindow: true });
      return true;
    })()`;
    // _files.windowOpen dispatches BrowserHostService.doOpen without waiting
    // for navigation. Wait for the actual commit or the original unload veto.
    const committed = await new Promise(resolve => {
      const finish = result => {
        clearTimeout(timer);
        contents.removeListener("did-navigate", navigated);
        contents.removeListener("will-prevent-unload", cancelled);
        contents.removeListener("destroyed", cancelled);
        owner.controller.signal.removeEventListener("abort", cancelled);
        resolve(result);
      };
      const navigated = () => finish(true), cancelled = () => finish(false);
      const timer = setTimeout(cancelled, Math.max(shutdownTimeoutMs, 5000));
      contents.once("did-navigate", navigated);
      contents.once("will-prevent-unload", cancelled);
      contents.once("destroyed", cancelled);
      owner.controller.signal.addEventListener("abort", cancelled, { once: true });
      void executeOriginalContents(contents, script).then(opened => { if (!opened) cancelled(); }, cancelled);
    });
    if (committed) await record.promise;
  }

  async function installSourcePage(owner, record) {
    const page = record.sourcePage;
    const current = () => record.sourcePage === page && !owner.controller.signal.aborted
      && !record.serverExited && !record.contents.isDestroyed() && owner.records.get(record.workspaceRoot) === record;
    await waitForOriginalStartup(owner, record);
    if (!current()) throw abortError();
    try { await installChrome(owner, record); }
    catch {
      if (!current()) throw abortError();
      record.chrome = null;
      log("The original Code chrome is unavailable; retaining its workbench with the existing shell header.");
    }
    if (!current()) throw abortError();
    await installFolderNavigation(owner, record);
    if (!current()) throw abortError();
    await coordinateFileWrites(owner, record);
    if (!current()) throw abortError();
    page.ready = true;
  }

  function installWindowProvider(record) {
    if (!record.sourcePage.ready || !record.folderNavigationScope?.openWindow) return;
    return record.sourcePage.windowProvider ??= executeOriginalContents(record.contents, `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule)});
      await (${installSourceWindows.toString()})(source, base, window[${JSON.stringify(folderNavigationKey)}], ${JSON.stringify(sourceFolderPath(record.workspaceRoot))});
    })()`).catch(() => log("The original Code new window provider is unavailable."));
  }

  function rememberWorkspace(owner, record) {
    const { sourcePage, folderNavigationScope: scope } = record;
    if (!scope?.rememberWorkspace || !sourcePage?.ready || owner.intent?.record !== record || owner.disposed) return;
    let file;
    if (sourcePage.saved) {
      try { file = localSourcePath(sourcePage.saved); } catch { /* Invalid local path. */ }
    }
    // The window state retains a path only. Startup validates the real file
    // again before the original provider may restore its own editors.
    scope.rememberWorkspace(file && (isWorkspacePath(record.workspaceRoot, file)
      || !record.workspaceRoot && scope.draftOwner && path.isAbsolute(file)) ? file : undefined);
  }

  function watchSourcePages(owner, record) {
    const { contents, folderNavigationConfiguration: source } = record;
    // WorkspaceProvider.open reuses this WebContents by replacing its entire
    // document. The original provider still handles workspace files, including
    // their format, roots and Restricted Mode. No folder admission is implied.
    contents.on("did-navigate", (_event, href, status) => {
      const previous = record.sourcePage;
      const page = record.sourcePage = {};
      record.folderNavigationPending = null;
      record.chrome = null;
      if (owner.disposed || record.status !== "ready" || record.serverExited || record.pendingUnload
        || !record.child?.pid || owner.records.get(record.workspaceRoot) !== record || status !== 200) return;
      if (!URL.canParse(href) || contents.getURL() !== href) return;
      const url = new URL(href);
      if (url.origin !== source.origin || url.pathname !== source.pathname || url.host !== source.remoteAuthority
        || url.username || url.password || url.hash) return;
      const saved = url.searchParams.get("workspace");
      // A committed reload replaces every listener even when the server,
      // presentation and admitted workspace URL all remain the same.
      if (previous.href === href) page.saved = previous.saved;
      else if (url.searchParams.size !== 1) return;
      else if (saved?.startsWith("/") && !/^[/\\]{2}/.test(saved) && !/[\0-\x1f\x7f]/.test(saved)
        && saved.toLowerCase().endsWith(".code-workspace")) page.saved = saved;
      else if (!previous.saved || !(record.workspaceRoot
        ? url.searchParams.get("folder") === sourceFolderPath(record.workspaceRoot)
        : url.searchParams.get("ew") === "true")) return;
      // Keep the admitted URL through startup if another reload commits
      // before installFolderNavigation has installed its listener.
      page.href = href;
      page.startup = installSourcePage(owner, record);
      record.promise = page.startup.then(async () => {
        if (record.sourcePage !== page || owner.disposed) return;
        rememberWorkspace(owner, record);
        await installWindowProvider(record);
        if (record.sourcePage !== page || !record.chrome || !ownsChrome(owner, record, contents, owner.intent)) return;
        await setShellState(owner.win, owner.shellState);
        if (record.sourcePage === page && ownsChrome(owner, record, contents, owner.intent)) publishChrome(owner, record);
      }).catch(() => {
        if (record.sourcePage === page && !owner.disposed && !contents.isDestroyed()) log("Unable to restore the original Code workspace controls.");
      });
    });
  }

  function cancelMigration(owner, record) {
    record.migrationActive = false;
    if (record.status === "ready" && record.migrationScope) {
      void sourceCommand(owner, record, "_minicode.cancelLegacyDrafts", [record.migrationScope.epoch])
        .catch(() => log("Code draft recovery cancellation was not acknowledged."));
    }
  }

  function setMigrationOwner(win, state) {
    const owner = owners.get(win);
    if (!owner || owner.disposed) return;
    for (const record of owner.records.values()) {
      const scope = record.migrationScope;
      if (scope && (scope.requestOwner.session_id !== state?.sessionId
        || scope.requestOwner.conversation_id !== state?.activeConversationId
        || record.admissionCurrent && !record.admissionCurrent())) cancelMigration(owner, record);
    }
  }

  function assignMigrationScope(owner, record, migration, admissionCurrent) {
    if (!migration) return;
    if (migration.ownerId !== owner.windowKey || !migration.requestOwner || !Array.isArray(migration.candidates)
      || admissionCurrent && !admissionCurrent()) throw new Error("The Code draft migration owner is no longer active.");
    record.admissionCurrent = admissionCurrent;
    record.migrationScope = { version: 1, windowKey: owner.windowKey, workspaceRoot: record.workspaceRoot,
      epoch: ++owner.migrationEpoch, requestOwner: migration.requestOwner, candidates: migration.candidates };
    record.migrationActive = true;
  }

  function present(owner, record, bounds, restoreFocus = false) {
    if (!record?.view || owner.disposed || record.status !== "ready" || record.serverExited || record.rendererFailed
      || record.contents?.isDestroyed?.()) return false;
    syncWindowZoom(owner, record);
    for (const other of owner.records.values()) {
      if (other !== record && other.view && !other.contents.isDestroyed()) other.view.setVisible(false);
      if (other !== record) other.visible = false;
    }
    record.bounds = bounds;
    record.view.setBounds(bounds);
    const visible = bounds.width > 0 && bounds.height > 0;
    record.view.setVisible(visible);
    record.visible = visible;
    owner.active = record;
    setTitlebarHeight(owner.win, record.chrome ? record.chrome.height * (record.contents.getZoomFactor?.() || 1) : null);
    if (!visible) {
      owner.pendingFocusRestore = null;
    } else if (restoreFocus) {
      if (getInputSurface(owner.win) !== "workbench") {
        owner.pendingFocusRestore = null;
      } else if (canRestoreFocus(owner.win)) {
        owner.pendingFocusRestore = null;
        record.contents.focus();
        clearStaleChatFocus(owner.win);
      } else {
        owner.pendingFocusRestore = record;
      }
    }
    return true;
  }

  function stopProcess(record) {
    if (record.stopping) return record.stopping;
    const child = record.child;
    if (!child?.pid) return Promise.resolve();
    record.stopping = new Promise((resolve, reject) => {
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", () => { child.kill(); resolve(); });
        killer.once("exit", resolve);
        return;
      }
      // A dedicated process group includes source forked extension/PTY hosts.
      // Kill the group even if its original server leader has already exited.
      const signalGroup = signal => {
        try { process.kill(-child.pid, signal); return true; }
        catch (error) {
          if (error.code === "ESRCH") return false;
          // macOS can report EPERM for the short interval between a group's
          // final process exit and its reaping. Treat it as still present and
          // require ESRCH below; never mistake a permission error for exit.
          if (error.code === "EPERM") return true;
          throw new Error("Code workbench process cleanup failed.", { cause: error });
        }
      };
      try { if (!signalGroup("SIGTERM")) return resolve(); }
      catch (error) { reject(error); return; }
      setTimeout(() => {
        try {
          if (!signalGroup("SIGKILL")) return resolve();
        } catch (error) { reject(error); return; }
        // Sending SIGKILL does not acknowledge process exit. The source server
        // can have left an extension/PTY child after its own exit event, so wait
        // for the entire owned process group to disappear before reporting that
        // the owner is drained. Keep the recovery profile if cleanup fails.
        const deadline = Date.now() + Math.max(shutdownTimeoutMs, 1000);
        const confirmExit = () => {
          try { if (!signalGroup(0)) return resolve(); }
          catch (error) { reject(error); return; }
          if (Date.now() >= deadline) return reject(new Error("Code workbench process group did not stop."));
          setTimeout(confirmExit, 10);
        };
        confirmExit();
      }, shutdownTimeoutMs);
    }).catch(error => { record.stopping = null; throw error; });
    return record.stopping;
  }

  async function closeView(owner, record) {
    record.cancelFileWait?.();
    cancelOcclusionCapture(record);
    if (owner.pendingFocusRestore === record) owner.pendingFocusRestore = null;
    if (owner.intent?.record === record) setTitlebarHeight(owner.win, null);
    if (record.closing) return record.closing;
    const view = record.view;
    if (!view) return;
    const contents = record.contents;
    record.visible = false;
    try { view.setVisible(false); owner.win.contentView?.removeChildView(view); } catch { /* owner already closed */ }
    if (contents.isDestroyed()) return;
    record.closing = new Promise(resolve => {
      let timer;
      const done = () => { clearTimeout(timer); contents.removeListener("destroyed", done); resolve(); };
      contents.once("destroyed", done);
      timer = setTimeout(() => {
        try { if (!contents.isDestroyed()) contents.destroy(); } catch { /* view already closing */ } finally { done(); }
      }, shutdownTimeoutMs);
      // Closing an actual owner has already passed the parent window lifecycle.
      // Source backup/session files are retained; mode changes never call this.
      try { contents.close({ waitForBeforeUnload: false }); }
      catch { try { contents.destroy(); } catch { /* view already closing */ } finally { done(); } }
    });
    return record.closing;
  }

  async function cleanupRecord(owner, record) {
    try { await closeView(owner, record); } finally { await stopProcess(record); }
  }

  async function start(owner, record, initialWorkspace) {
    const signal = owner.controller.signal;
    try {
      const runtime = await raceOwner(getRuntime(), signal);
      if (!runtime || !path.isAbsolute(runtime.sourceRoot || "") || !path.isAbsolute(runtime.nodeExecutable || "")) {
        throw new Error("The prepared Code OSS source runtime is unavailable.");
      }
      record.migrationReady = runtime.migrationReady === true;
      record.chromeReady = runtime.chromeReady === true;
      record.facadeModule = runtime.facadeModule || "out/vs/workbench/browser/web.factory.js";
      if (record.migrationScope && (!record.migrationReady || record.admissionCurrent && !record.admissionCurrent())) {
        throw new Error("The prepared Code OSS draft recovery consumer is unavailable.");
      }
      const entry = path.join(runtime.sourceRoot, "out", "server-main.js");
      const bootstrap = path.join(runtime.sourceRoot, "out", "bootstrap-fork.js");
      await raceOwner(Promise.all([fs.access(entry), fs.access(bootstrap), fs.access(runtime.nodeExecutable)]), signal);
      const stateRoot = await raceOwner(getStateRoot(), signal);
      if (!path.isAbsolute(stateRoot || "")) throw new Error("Code workbench state root must be absolute.");
      const profile = path.join(stateRoot, "vscode-workbench", hash(owner.windowKey));
      const serverData = path.join(profile, "workspaces", hash(record.workspaceRoot));
      const extensions = path.join(profile, "extensions");
      await raceOwner(Promise.all([fs.mkdir(serverData, { recursive: true, mode: 0o700 }),
        fs.mkdir(extensions, { recursive: true, mode: 0o700 })]), signal);
      record.token = crypto.randomBytes(32).toString("hex");
      record.tokenFile = path.join(serverData, "connection-token");
      await raceOwner(fs.writeFile(record.tokenFile, record.token, { mode: 0o600 }), signal);
      await raceOwner(fs.chmod(record.tokenFile, 0o600), signal);
      // Source backup and browser storage use the remote authority. Reuse the
      // first allocated port so restarting does not silently change that key.
      const reservation = await reservePort(serverData);
      await reservation.release();
      if (signal.aborted) throw abortError();
      const env = { ...process.env, VSCODE_DEV: "1", NODE_ENV: "development" };
      if (runtime.isBuilt === true) { delete env.VSCODE_DEV; env.NODE_ENV = "production"; }
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      // Use the source child-process bootstrap's parent-death consumer rather
      // than leaving a detached server alive after the Electron owner crashes.
      // bootstrap-fork.ts owns VSCODE_PARENT_PID and loads the same server entry.
      env.VSCODE_PARENT_PID = String(process.pid);
      env.VSCODE_ESM_ENTRYPOINT = "server-main";
      // File-backed stdio avoids broken-pipe EPIPE/SIGPIPE loops after abrupt
      // parent death (see openStartupStdio). No await between open and spawn.
      const stdio = openStartupStdio(serverData);
      try {
        record.child = spawn(runtime.nodeExecutable, [bootstrap, "--host", "127.0.0.1", "--port", String(reservation.port),
          "--connection-token-file", record.tokenFile, "--server-data-dir", serverData,
          "--extensions-dir", extensions, ...(record.workspaceRoot ? ["--default-folder", record.workspaceRoot] : [])], {
          cwd: runtime.sourceRoot, env, detached: process.platform !== "win32", windowsHide: true,
          stdio: ["ignore", stdio.outFd, stdio.errFd],
        });
      } catch (error) {
        stdio.cleanup();
        throw error;
      }
      stdio.afterSpawn();
      const child = record.child;
      const ready = new Promise((resolve, reject) => {
        let output = "", errOutput = "", settled = false;
        const onStdout = chunk => {
          if (settled) return;
          output = (output + chunk).slice(-32768);
          // Source emits this only after server services and web assets exist.
          const match = output.match(/Web UI available at http:\/\/(?:localhost|127\.0\.0\.1):(\d+)(?:\/|\?)/);
          if (match) {
            const port = Number(match[1]);
            finish(port === reservation.port ? null : new Error("Code OSS server changed its saved port."), port);
          }
        };
        // Never forward source stderr containing auth URLs, filesystem paths
        // or extension diagnostics to product UI/logs.
        const onStderr = chunk => {
          if (settled) return;
          errOutput = (errOutput + chunk).slice(-4096);
          if (errOutput.includes("EADDRINUSE")) {
            finish(new Error("Code OSS server saved port is occupied; close the conflicting process before reopening this workspace."));
          }
        };
        const poll = setInterval(() => stdio.read(onStdout, onStderr), 25);
        const timeout = setTimeout(() => {
          if (!settled) stdio.read(onStdout, onStderr, true);
          finish(new Error("Code OSS server startup timed out."));
        }, startupTimeoutMs);
        const finish = (error, port) => {
          if (settled) return;
          settled = true;
          clearInterval(poll);
          clearTimeout(timeout);
          signal.removeEventListener("abort", aborted);
          stdio.close();
          if (error) reject(error); else resolve(port);
        };
        const aborted = () => finish(abortError());
        signal.addEventListener("abort", aborted, { once: true });
        child.once("error", () => {
          stdio.cleanup();
          finish(new Error("Unable to start the prepared Code OSS server."));
        });
        child.once("exit", (code, reason) => {
          if (!settled) stdio.read(onStdout, onStderr, true);
          stdio.cleanup();
          record.serverExited = true;
          record.status = owner.disposed ? "closed" : record.closedNormally ? "starting" : "failed";
          record.visible = false;
          if (record.view && !record.contents.isDestroyed()) record.view.setVisible(false);
          finish(new Error(`Code OSS server exited before startup (${code ?? reason ?? "unknown"}).`));
          if (!owner.disposed) log("Code OSS server exited.");
          void cleanupRecord(owner, record).catch(() => log("Code workbench cleanup failed."));
        });
      });
      const port = await ready;
      if (signal.aborted) throw abortError();
      record.view = new WebContentsView({ webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true,
        // VS Code platform/windows/electron-main/windows.ts seeds zoom before navigation.
        zoomFactor: windowZoom(owner.win) ?? 1,
        backgroundThrottling: false,
        // Different loopback ports share cookies, so each workspace needs its
        // own native browser session as well as its own source server profile.
        partition: `persist:minicode-vscode-${hash(owner.windowKey + "\0" + record.workspaceRoot)}`,
      } });
      // Electron may release WebContentsView.webContents while emitting the
      // destroyed event. Retain its event owner through final cleanup.
      record.contents = record.view.webContents;
      registerVSCodeWebviewProtocol(record.contents, runtime.sourceRoot, getSessionRequestHandler(record.contents.session));
      record.contents.on("before-mouse-event", (_event, mouse) => {
        // Explorer keeps focus in the tree on a single click and moves it to
        // the editor on double click (listService.ts). Give the view native
        // keyboard input without choosing a DOM target for the workbench.
        if (mouse.type === "mouseDown" && mouse.button === "left" && getActiveWebContents(owner.win) === record.contents
          && record.contents.isFocused?.() === false) focus(owner.win);
      });
      record.contents.on("focus", () => {
        // Like NativeHostService.onDidChangeFocus, recheck current focus when
        // the event arrives. Another window or the parent chat may now own it.
        if (getActiveWebContents(owner.win) !== record.contents || !canRestoreFocus(owner.win)
          || record.contents.isFocused?.() === false) return;
        if (owner.pendingFocusRestore === record) owner.pendingFocusRestore = null;
        setInputSurface(owner.win, "workbench");
        clearStaleChatFocus(owner.win);
      });
      record.contents.on("render-process-gone", (_event, details) => {
        if (details.reason === "clean-exit" || owner.disposed) return;
        record.rendererFailed = true;
        record.status = "failed";
        record.visible = false;
        void cleanupRecord(owner, record).catch(() => log("Code workbench renderer cleanup failed."));
      });
      // LayoutStateModel.load reads the viewport for a new workspace. Electron
      // defers hidden view resizes, so size it before hiding and attaching it.
      if (owner.intent?.record === record) {
        const { startupBounds, bounds } = owner.intent;
        const integrated = process.platform === "darwin" && record.chromeReady && startupBounds?.integrated;
        record.view.setBounds(integrated || startupBounds?.fallback || bounds);
      }
      record.view.setVisible(false);
      // The complete source workbench owns its keyboard bindings while focused.
      // Do not let MiniCode's application accelerators open retired Code UI.
      record.contents.setIgnoreMenuShortcuts?.(true);
      owner.win.contentView.addChildView(record.view);
      const url = new URL(`http://127.0.0.1:${port}/`);
      url.searchParams.set("tkn", record.token);
      if (!record.workspaceRoot) url.searchParams.set("ew", "true");
      // Load the new window's first document with the pinned provider's own
      // workspace query. Recheck after server startup and never replace a
      // legacy draft admission or navigate a retained editor for this route.
      if (initialWorkspace && owner.intent?.initialWorkspace === initialWorkspace) {
        const { file } = initialWorkspace;
        const current = () => owner.intent?.initialWorkspace === initialWorkspace && !record.migrationScope
          && initialWorkspace.scope.isCurrent();
        if (current() && await savedWorkspaceFile(record.workspaceRoot, file).catch(() => undefined) === file && current()) {
          url.searchParams.set("workspace", sourceFolderPath(file));
        }
        if (owner.intent?.initialWorkspace === initialWorkspace) delete owner.intent.initialWorkspace;
      }
      // Original WorkspaceProvider payload admission precedes BlockStartup.
      // Only URI/owner/attempt/fingerprint/epoch metadata is placed in the URL.
      if (record.migrationScope) url.searchParams.set("payload", JSON.stringify({ minicodeLegacyDraftRecovery: record.migrationScope }));
      record.contents.setWindowOpenHandler(() => ({ action: "deny" }));
      try { await raceOwner(record.contents.loadURL(url.toString()), signal); }
      catch { throw signal.aborted ? abortError() : new Error("Unable to load the Code OSS workbench."); }
      if (signal.aborted) throw abortError();
      if (record.serverExited) throw new Error("Code OSS server exited while loading the workbench.");
      record.sourcePage = { saved: url.searchParams.get("workspace") };
      await installSourcePage(owner, record);
      watchSourcePages(owner, record);
      if (signal.aborted) throw abortError();
      if (record.serverExited) throw new Error("Code OSS server exited while loading the workbench.");
      record.status = "ready";
      // A task or mode can change before the source command registry exists.
      // Replay that cancellation once the original startup contribution is
      // ready, so its clean autosave hold cannot survive an abandoned owner.
      if (record.migrationScope && (!record.migrationActive || record.admissionCurrent && !record.admissionCurrent())) {
        record.migrationActive = false;
        await sourceCommand(owner, record, "_minicode.cancelLegacyDrafts", [record.migrationScope.epoch]);
      }
    } catch (error) {
      record.status = owner.disposed ? "closed" : "failed";
      await cleanupRecord(owner, record);
      // Runtime preparation and Electron errors can include private URLs. Only
      // host-owned stable messages cross the IPC boundary.
      const safe = /^(The Code workbench owner|The prepared Code OSS|Code workbench state|Code OSS server|Unable to (start the prepared Code OSS|load the Code OSS|await the original Code workbench startup))/.test(error?.message || "");
      throw safe ? error : new Error("Unable to prepare the Code OSS workbench.");
    }
  }

  async function show(win, { workspaceRoot, bounds, windowKey, migration, admissionCurrent, folderNavigation } = {}) {
    if (typeof workspaceRoot !== "string" || (workspaceRoot !== "" && !path.isAbsolute(workspaceRoot))) throw new TypeError("Code workspace must be an absolute directory or the original empty window.");
    const owner = ownerFor(win, windowKey);
    const previous = owner.active;
    const selection = previous?.folderNavigationPending;
    const intent = { bounds: normalizeBounds(bounds), startupBounds: normalizeStartupBounds(bounds), chromeEpoch: crypto.randomUUID() };
    // A second show for the same task can arrive while resolving the directory,
    // starting the server or validating the file. Only the first page consumes
    // the target. Replacing the task, session or owner retires it immediately.
    const pending = owner.intent?.initialWorkspace;
    const task = folderNavigation?.requestOwner;
    const draft = folderNavigation?.draftOwner;
    if (!workspaceRoot && !migration && !task && draft?.session_id && draft.draft_id
      && folderNavigation.ownerId === owner.windowKey && typeof folderNavigation.isCurrent === "function") {
      const prior = owner.intent?.draftWorkspace;
      if (folderNavigation.initialWorkspaceFile) {
        intent.draftWorkspace = { file: folderNavigation.initialWorkspaceFile, scope: folderNavigation };
      } else if (prior?.scope.draftOwner.session_id === draft.session_id && prior.scope.draftOwner.draft_id === draft.draft_id
        && prior.scope.isCurrent()) {
        intent.draftWorkspace = { file: prior.file, scope: folderNavigation };
      }
    }
    if (workspaceRoot && !migration && task?.session_id && task.conversation_id && !folderNavigation.draftOwner
      && folderNavigation.ownerId === owner.windowKey && typeof folderNavigation.isCurrent === "function") {
      if (folderNavigation.initialWorkspaceFile) {
        intent.initialWorkspace = { workspaceRoot, file: folderNavigation.initialWorkspaceFile, scope: folderNavigation };
      } else if (pending?.workspaceRoot === workspaceRoot && pending.scope.requestOwner.session_id === task.session_id
        && pending.scope.requestOwner.conversation_id === task.conversation_id && pending.scope.isCurrent()) {
        pending.scope = folderNavigation;
        intent.initialWorkspace = pending;
      }
    }
    const staleResult = (record, reused) => {
      if (migration) throw new Error("The Code draft migration owner is no longer active.");
      return publicState(record, reused);
    };
    owner.intent = intent;
    owner.pendingFocusRestore = null;
    for (const record of owner.records.values()) {
      record.cancelFileWait?.();
      cancelOcclusionCapture(record);
      if (record.view && !record.contents.isDestroyed()) record.view.setVisible(false);
      record.visible = false;
    }
    const canonical = workspaceRoot === "" ? "" : await raceOwner(fs.realpath(workspaceRoot), owner.controller.signal);
    // Filesystem lookup and cleanup can outlive another show for this same
    // retained source. Only the current intent may replace its presentation,
    // navigation or draft admission; a superseded request has no new owner.
    if (owner.intent !== intent) return staleResult();
    if (canonical) {
      const stat = await raceOwner(fs.stat(canonical), owner.controller.signal);
      if (owner.intent !== intent) return staleResult();
      if (!stat.isDirectory()) throw new TypeError("Code workspace must be a directory.");
    }
    let record = owner.records.get(canonical);
    let reused = !!record;
    let closedMigrationScope = record?.closedMigrationScope;
    const acknowledgementFailures = record?.acknowledgementFailures ?? new Set();
    const observedAcknowledgements = record?.observedAcknowledgements ?? new Map();
    if (record?.status === "failed" || record?.status === "closed" || record?.closedNormally) {
      // A different source can veto after this source closed normally. The
      // same original profile/authority and caller receipt metadata reopen it.
      await cleanupRecord(owner, record);
      if (owner.intent !== intent) return staleResult();
      if (record.closedNormally && record.contents?.isDestroyed()) closedMigrationScope = record.migrationScope ?? closedMigrationScope;
      if (owner.controller.signal.aborted) throw abortError();
      if (owner.records.get(canonical) === record) owner.records.delete(canonical);
      record = owner.records.get(canonical);
      reused = !!record;
    }
    if (!record) {
      record = { workspaceRoot: canonical, status: "starting", visible: false, bounds: intent.bounds,
        child: null, view: null, promise: null, stopping: null, closedMigrationScope,
        acknowledgementFailures, observedAcknowledgements };
      owner.records.set(canonical, record);
      assignFolderNavigationScope(owner, record, folderNavigation);
      assignMigrationScope(owner, record, migration, admissionCurrent);
      record.promise = start(owner, record, intent.initialWorkspace);
    } else if (migration) {
      assignMigrationScope(owner, record, migration, admissionCurrent);
    }
    if (reused) assignFolderNavigationScope(owner, record, folderNavigation);
    intent.record = record;
    record.presentationId = intent.chromeEpoch;
    record.resizeEpoch = -1;
    await record.promise;
    delete intent.initialWorkspace;
    if (owner.intent !== intent) return staleResult(record, reused);
    if (intent.draftWorkspace) {
      const { file } = intent.draftWorkspace;
      delete intent.draftWorkspace;
      await restoreDraftWorkspace(owner, record, intent, file);
      if (owner.intent !== intent) return staleResult(record, reused);
    }
    if (reused && selection && previous !== record) {
      await restoreSelectedFolder(owner, record, intent, selection);
      if (owner.intent !== intent) return staleResult(record, reused);
    }
    if (migration && record.status === "ready") {
      if (!record.migrationReady || !record.migrationActive || record.admissionCurrent && !record.admissionCurrent()) {
        throw new Error("The Code draft migration owner is no longer active.");
      }
      if (!await sourceCommand(owner, record, "_minicode.activateLegacyDraftScope", [record.migrationScope])) {
        throw new Error("The original Code draft scope was not admitted.");
      }
    }
    if (!owner.disposed && owner.intent === intent) {
      // A restored empty renderer can connect after startup. Install once
      // when an actual local owner presents this source, including on reuse.
      const provider = installWindowProvider(record);
      if (provider) {
        await provider;
        if (owner.disposed || owner.intent !== intent) return staleResult(record, reused);
      }
      if (record.chrome) await setShellState(win, owner.shellState ?? { chatOpen: true, labels: { mode: "Switch mode", chat: "Toggle MiniCode chat" } });
      if (!owner.disposed && owner.intent === intent) {
        if (!present(owner, record, intent.bounds, true)) return publicState(record, reused);
        rememberWorkspace(owner, record);
        void restoreRecentWorkspace(owner, previous, record, intent).catch(() => log("Unable to restore the previous Code workspace in Welcome."));
      }
    }
    return publicState(record, reused);
  }

  async function updateMigrationScope(win, { workspaceRoot, migration, admissionCurrent } = {}) {
    const owner = owners.get(win), record = owner?.active;
    if (!owner || owner.disposed || !record || record.status !== "ready" || owner.intent?.record !== record
      || record.workspaceRoot !== workspaceRoot || !record.migrationReady) throw new Error("The Code draft migration owner is no longer active.");
    assignMigrationScope(owner, record, migration, admissionCurrent);
    if (!await sourceCommand(owner, record, "_minicode.activateLegacyDraftScope", [record.migrationScope])) {
      cancelMigration(owner, record); throw new Error("The original Code draft scope was not admitted.");
    }
    return publicState(record);
  }

  async function restoreLegacyDraft(win, request) {
    const owner = owners.get(win), record = owner?.active, scope = record?.migrationScope;
    // A zero-area view still belongs to this task while a renderer dialog is
    // above it. hide() retires intent and cancels migration; presentation alone
    // must not spend the original draft's first-delivery permission.
    if (!owner || owner.disposed || !record || record.status !== "ready" || owner.intent?.record !== record || !record.migrationActive
      || !scope || scope.epoch !== request.epoch || scope.workspaceRoot !== request.workspaceRoot
      || record.admissionCurrent && !record.admissionCurrent()) throw new Error("The Code draft migration owner is no longer active.");
    const candidate = scope.candidates.find(item => item.path === request.path && item.attemptId === request.attemptId && item.fingerprint === request.fingerprint);
    if (!candidate?.allowFirstApply) return { status: "retained", reason: "durable-receipt-prevents-automatic-replay", legacyRetained: true };
    // Consume the main transport permission before crossing into the existing
    // source event loop; source independently enforces the same single use.
    candidate.allowFirstApply = false;
    return sourceCommand(owner, record, "_minicode.restoreLegacyDraft", [{ windowKey: owner.windowKey,
      workspaceRoot: scope.workspaceRoot, epoch: scope.epoch, path: candidate.path, attemptId: candidate.attemptId,
      fingerprint: candidate.fingerprint, snapshotJson: request.snapshotJson }]);
  }

  function admittedEvent(owner, record, event) {
    const scope = record.migrationScope;
    return !!scope && event?.windowKey === owner.windowKey && event.workspaceRoot === record.workspaceRoot
      && Number.isSafeInteger(event.epoch) && event.epoch > 0 && event.epoch <= scope.epoch
      && typeof event.id === "string" && typeof event.producer === "string"
      && ["owned", "saved", "reverted", "unregistered", "cancelled-before-apply"].includes(event.state)
      && scope.candidates.some(item => item.path === event.path && item.legacyPath === event.legacyPath
        && item.attemptId === event.attemptId && item.fingerprint === event.fingerprint);
  }

  async function getMigrationState(win) {
    const owner = owners.get(win);
    if (!owner || owner.disposed) return [];
    const events = [];
    for (const record of owner.records.values()) {
      if (record.status !== "ready" || !record.migrationScope) continue;
      let state;
      try { state = await sourceCommand(owner, record, "_minicode.legacyDraftState"); }
      catch (error) {
        if (record.closedNormally || record.unload && record.contents?.isDestroyed()) continue;
        throw error;
      }
      if (!state || !Array.isArray(state.events)) throw new Error("The original Code draft state is unavailable.");
      for (const event of state.events) {
        if (!admittedEvent(owner, record, event)) throw new Error("The original Code draft event identity changed.");
        // Only complete events returned by this original consumer are known.
        // Retain their emitting source lifecycle, not the event or its body.
        record.observedAcknowledgements.set(acknowledgementIdentity(event), record);
        events.push(event);
      }
    }
    return events;
  }

  async function ackMigrationEvents(win, events) {
    const owner = owners.get(win);
    if (!owner || owner.disposed || !Array.isArray(events)) return false;
    for (const event of events) {
      const record = owner.records.get(event?.workspaceRoot);
      if (!record || !admittedEvent(owner, record, event)) return false;
      const eventIdentity = acknowledgementIdentity(event);
      const observedSource = record.observedAcknowledgements.get(eventIdentity);
      // The caller commits the original receipt before acknowledging. An old
      // event stream ends when its original source closes normally; its scope
      // identities survive in this same workspace owner across profile reopen.
      if (observedSource?.closedNormally && observedSource.contents?.isDestroyed()) {
        if (!admittedEvent(owner, observedSource, event) || record.acknowledgementFailures.has(eventIdentity)) return false;
        record.observedAcknowledgements.delete(eventIdentity);
        continue;
      }
      // A successor's normal shutdown cannot authorize an event emitted by a
      // crashed source. A duplicate ended event also has no live consumer.
      if (record.closedNormally || observedSource && observedSource !== record
        || record.closedMigrationScope && admittedEvent(owner, { workspaceRoot: record.workspaceRoot,
          migrationScope: record.closedMigrationScope }, event)) return false;
      const contents = record.contents;
      try {
        if (!await sourceCommand(owner, record, "_minicode.ackLegacyDraftEvents", [[event]])) {
          record.acknowledgementFailures.add(eventIdentity); return false;
        }
        record.acknowledgementFailures.delete(eventIdentity);
        record.observedAcknowledgements.delete(eventIdentity);
      } catch (error) {
        if (observedSource === record && contents?.isDestroyed()
          && (record.closedNormally || record.unload && await record.unload)) {
          record.observedAcknowledgements.delete(eventIdentity); continue;
        }
        record.acknowledgementFailures.add(eventIdentity);
        throw error;
      }
    }
    return true;
  }

  function acknowledgementIdentity(event) {
    return crypto.createHash("sha256").update(JSON.stringify(event)).digest("hex");
  }

  function ownsFilePage(owner, record, contents, page, intent) {
    return record?.visible && owner.active === record && page?.ready && record.sourcePage === page
      && !record.pendingUnload && !owner.unloadCommit && !owner.controller.signal.aborted
      && ownsChrome(owner, record, contents, intent);
  }

  async function openFile(win, request = {}) {
    const owner = owners.get(win), record = owner?.active, intent = owner?.intent;
    const contents = record?.contents, page = record?.sourcePage;
    // A mode switch can present the same view again. WorkspaceProvider can
    // also replace its document without changing the view or presentation.
    const assertCurrent = () => {
      if (!ownsFilePage(owner, record, contents, page, intent) || record.workspaceRoot !== request.workspaceRoot) {
        throw new Error("The Code workbench file owner is no longer active.");
      }
    };
    assertCurrent();
    if (typeof request.path !== "string" || !path.isAbsolute(request.path)) throw new TypeError("Code file must be an admitted absolute path.");
    const options = {};
    if (request.preview !== undefined) options.pinned = request.preview === false;
    if (request.preserveFocus !== undefined) options.preserveFocus = request.preserveFocus;
    if (request.line !== undefined) options.selection = {
      startLineNumber: request.line, startColumn: request.column ?? 1,
      ...(request.endLine !== undefined ? { endLineNumber: request.endLine, endColumn: request.endColumn ?? 1 } : {}),
    };
    const reveal = request.revealInExplorer === true;
    const target = reveal && (page.saved
      ? { workspace: page.saved, path: sourceFolderPath(request.path) }
      : { relative: path.relative(record.workspaceRoot, request.path).split(path.sep).join("/") });
    const action = reveal
      ? `await (${revealInSourceExplorer.toString()})(source, base, config, ${JSON.stringify(target)});`
      : `await source.commands.executeCommand('_workbench.open', {
          scheme: 'vscode-remote', authority: config.remoteAuthority, path: ${JSON.stringify(request.path)}
        }, [undefined, ${JSON.stringify(options)}]);`;
    // The original public embedder command facade awaits the same live source
    // workbench. Do not reload its page or create another editor/file API.
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const config = JSON.parse(document.getElementById('vscode-workbench-web-configuration').getAttribute('data-settings'));
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule || "out/vs/workbench/browser/web.factory.js")});
      if (!config.remoteAuthority) throw new Error('The original remote file authority is unavailable.');
      ${action}
    })()`;
    // As in EditorPanes.shouldRestoreFocus, honour a newer input focus while
    // opening. The parent chat and the source have separate active elements.
    const inputAtOpen = inputSurfaces.get(win);
    try { await raceOwner(executeOriginalContents(contents, script), owner.controller.signal); }
    catch { throw new Error(reveal ? "Unable to reveal the resource in the original Code Explorer." : "Unable to open the file in the original Code workbench."); }
    assertCurrent();
    if (request.preserveFocus !== true && inputSurfaces.get(win) === inputAtOpen) {
      if (canRestoreFocus(win)) {
        setInputSurface(win, "workbench");
        contents.focus();
        clearStaleChatFocus(win);
      } else if (getInputSurface(win) === "workbench") {
        // Defer workbench focus restoration until this blurred window regains
        // OS focus, matching show()'s NativeHostService.onDidChangeFocus path.
        owner.pendingFocusRestore = record;
      }
    }
    return publicState(record);
  }

  function hide(win) {
    const owner = owners.get(win);
    if (!owner) return;
    owner.intent = null;
    owner.pendingFocusRestore = null;
    setTitlebarHeight(win, null);
    for (const record of owner.records.values()) {
      record.cancelFileWait?.();
      cancelOcclusionCapture(record);
      cancelMigration(owner, record);
      record.visible = false;
      if (record.view && !record.contents.isDestroyed()) record.view.setVisible(false);
    }
  }

  function resize(win, bounds) {
    const normalized = normalizeBounds(bounds);
    const owner = owners.get(win);
    const waitForSourcePage = bounds.presentation?.waitForSourcePage === true;
    if (!owner || owner.disposed || !owner.intent) {
      if (bounds.occlusion) reportOcclusionCapture({ outcome: "inactive-owner" });
      return waitForSourcePage ? Promise.resolve(publicState()) : undefined;
    }
    const record = owner.intent.record;
    if (bounds.occlusion && (!bounds.presentation || bounds.presentation.id !== bounds.occlusion.presentationId
      || bounds.presentation.epoch !== bounds.occlusion.epoch)) throw new TypeError("Invalid Code occlusion presentation.");
    if (bounds.presentation) {
      const { id, epoch } = bounds.presentation;
      if (typeof id !== "string" || !Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError("Invalid Code geometry presentation.");
      if (record?.presentationId !== id || owner.intent.chromeEpoch !== id || epoch < record.resizeEpoch) {
        if (bounds.occlusion) reportOcclusionCapture({ outcome: "stale-geometry", epoch, currentEpoch: record?.resizeEpoch });
        return waitForSourcePage ? Promise.resolve(publicState()) : undefined;
      }
      if (epoch !== record.resizeEpoch) record.cancelFileWait?.();
      record.resizeEpoch = epoch;
    }
    if (bounds.occlusion) return captureOcclusion(owner, record, normalized, bounds.occlusion);
    if (!record?.view) owner.intent.startupBounds = normalizeStartupBounds(bounds);
    owner.intent.bounds = normalized;
    cancelOcclusionCapture(record);
    if (record?.status === "ready") present(owner, record, normalized);
    if (!record?.visible) record?.cancelFileWait?.();
    if (waitForSourcePage && record?.visible && !record.sourcePage?.ready) {
      // A workspace navigation retains the view and presentation. Only the
      // file queue waits for this document's original startup. Resize stays
      // immediate, and the subsequent openFile IPC rechecks filesystem trust.
      const { sourcePage: page, contents } = record, { intent } = owner;
      if (!page?.startup || record.pendingUnload || owner.unloadCommit) return Promise.resolve(publicState());
      record.cancelFileWait?.();
      return new Promise(resolve => {
        const finish = ready => {
          if (record.cancelFileWait !== cancel) return;
          delete record.cancelFileWait;
          clearTimeout(timer);
          resolve(publicState(ready && ownsFilePage(owner, record, contents, page, intent) ? record : undefined));
        };
        const cancel = record.cancelFileWait = () => finish(false);
        const timer = setTimeout(cancel, startupTimeoutMs);
        page.startup.then(() => finish(true), cancel);
      });
    }
  }

  function cancelOcclusionCapture(record) {
    record?.occlusionCapture?.cancel();
  }

  function reportOcclusionCapture(details) {
    try { log(`Code occlusion capture ${JSON.stringify(details)}`); }
    catch { /* diagnostics must not change capture or owner lifetime */ }
  }

  function captureDiagnosticValue(read, valid) {
    try { const value = read(); return valid(value) ? value : null; }
    catch { return null; }
  }

  function captureDiagnosticBounds(read) {
    try {
      const value = read();
      const { x, y, width, height } = value;
      return [x, y, width, height].every(Number.isFinite) ? { x, y, width, height } : null;
    } catch { return null; }
  }

  function captureDiagnosticState(owner, record, contents) {
    const boolean = read => captureDiagnosticValue(read, value => typeof value === "boolean");
    return {
      recordVisible: boolean(() => record.visible),
      recordBounds: captureDiagnosticBounds(() => record.bounds),
      viewVisible: boolean(() => record.view.getVisible()),
      viewBounds: captureDiagnosticBounds(() => record.view.getBounds()),
      contentsDestroyed: boolean(() => contents.isDestroyed()),
      contentsLoading: boolean(() => contents.isLoading()),
      backgroundThrottling: boolean(() => contents.getBackgroundThrottling()),
      windowDestroyed: boolean(() => owner.win.isDestroyed()),
      windowVisible: boolean(() => owner.win.isVisible()),
      windowMinimized: boolean(() => owner.win.isMinimized()),
      windowFocused: boolean(() => owner.win.isFocused()),
    };
  }

  function captureDiagnosticError(error) {
    const string = read => captureDiagnosticValue(read, value => typeof value === "string");
    // Do not coerce arbitrary rejection objects or invoke their toString().
    return { type: typeof error, name: string(() => error.name),
      message: string(() => error.message), stack: string(() => error.stack) };
  }

  function captureOcclusion(owner, record, bounds, request) {
    if (!request || typeof request.presentationId !== "string" || typeof request.occlusionId !== "string"
      || !request.occlusionId || request.occlusionId.length > 128 || typeof request.workspaceRoot !== "string"
      || !Number.isSafeInteger(request.serverPid) || !Number.isSafeInteger(request.epoch) || request.epoch < 0
      || bounds.width !== 0 || bounds.height !== 0) {
      throw new TypeError("Invalid Code occlusion owner.");
    }
    const intent = owner.intent, contents = record?.contents;
    const startedAt = Date.now();
    let call;
    const reportCapture = (outcome, details = {}) => reportOcclusionCapture({ outcome, elapsedMs: Math.max(0, Date.now() - startedAt),
      serverPid: request.serverPid, presentationId: request.presentationId, occlusionId: request.occlusionId,
      epoch: request.epoch, currentEpoch: record?.resizeEpoch, ...(call ? { call } : {}), ...details });
    const current = () => !owner.disposed && owner.intent === intent && intent.record === record
      && record.status === "ready" && record.contents === contents && !contents.isDestroyed()
      && record.presentationId === request.presentationId && record.workspaceRoot === request.workspaceRoot
      && record.resizeEpoch === request.epoch
      && record.child?.pid === request.serverPid;
    if (!record || !current()) { reportCapture("owner-mismatch", { current: captureDiagnosticState(owner, record, contents) }); return Promise.resolve(null); }
    intent.bounds = bounds;
    const previous = record.occlusionCapture;
    if (previous?.id === request.occlusionId) return previous.promise;
    cancelOcclusionCapture(record);
    if (!record.visible) { reportCapture("source-hidden", { current: captureDiagnosticState(owner, record, contents) }); return Promise.resolve(null); }
    // Reuse BrowserPanel's compositor snapshot-before-hide contract. This is
    // only an inert image of this exact original view; no second editor exists.
    let settle, cancel;
    const pending = { id: request.occlusionId, promise: null, cancel: () => cancel() };
    pending.promise = new Promise(resolve => {
      let finished = false, timer;
      const complete = (image, cancelled = false, reason = "no-image", error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (record.occlusionCapture === pending) record.occlusionCapture = null;
        if (cancelled || !current()) {
          reportCapture(cancelled ? "cancelled" : "owner-changed", { current: captureDiagnosticState(owner, record, contents) });
          resolve(null); return;
        }
        const beforeHide = captureDiagnosticState(owner, record, contents);
        present(owner, record, bounds);
        const afterHide = captureDiagnosticState(owner, record, contents);
        let dataUrl;
        let outcome = reason;
        try {
          if (image && !image.isEmpty()) { dataUrl = image.toDataURL(); outcome = dataUrl ? "captured" : "empty-data-url"; }
          else if (image) outcome = "empty-image";
        } catch { outcome = "serialization-failed"; /* no stale or partial image */ }
        reportCapture(outcome, { beforeHide, afterHide,
          ...(["rejected", "threw"].includes(reason) ? { error: captureDiagnosticError(error) } : {}) });
        resolve({ ...publicState(record), ...(dataUrl ? { occlusionSnapshot: { ...request, dataUrl } } : {}) });
      };
      settle = complete;
      cancel = () => complete(null, true);
      timer = setTimeout(() => complete(null, false, "timeout"), 250);
    });
    record.occlusionCapture = pending;
    call = captureDiagnosticState(owner, record, contents);
    try { Promise.resolve(contents.capturePage()).then(image => settle(image), error => settle(null, false, "rejected", error)); }
    catch (error) { settle(null, false, "threw", error); }
    return pending.promise;
  }

  function getState(win) {
    const owner = owners.get(win);
    return publicState(owner?.intent?.record ?? owner?.active);
  }

  function getActiveWebContents(win) {
    const record = owners.get(win)?.intent?.record;
    return record?.status === "ready" && record.visible && !record.contents.isDestroyed()
      ? record.contents : null;
  }

  function focus(win) {
    const contents = getActiveWebContents(win);
    if (!contents || !canRestoreFocus(win)) return false;
    const owner = owners.get(win);
    if (owner) owner.pendingFocusRestore = null;
    contents.focus();
    return true;
  }

  async function dispose(win) {
    const owner = owners.get(win);
    if (!owner) return;
    if (owner.disposal) return owner.disposal;
    owner.disposed = true;
    owner.intent = null;
    owner.pendingFocusRestore = null;
    owner.controller.abort();
    win.removeListener("closed", owner.closed);
    win.removeListener("focus", owner.focused);
    owner.disposal = (async () => {
      const results = await Promise.allSettled([...owner.records.values()].map(async record => {
        await record.promise.catch(() => {});
        await cleanupRecord(owner, record);
      }));
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
      owners.delete(win);
    })().catch(error => { owner.disposal = null; throw error; });
    return owner.disposal;
  }

  async function disposeAll() {
    await Promise.all([...owners.keys()].map(win => dispose(win)));
  }

  return { show, hide, resize, openFile, getState, hasReadySources, checkWindowClose, closeWindowSources, restoreAfterCloseCancelled,
    getShellState, setShellState,
    claimWorkspaceFolderRequest, getWorkspaceFolderSelectionOwner, finishWorkspaceFolderRequest,
    updateMigrationScope, restoreLegacyDraft, getMigrationState,
    ackMigrationEvents, setMigrationOwner, dispose, disposeAll, getActiveWebContents, focus, setInputSurface, getInputSurface };
}

module.exports = { createVSCodeWorkbenchHost };
