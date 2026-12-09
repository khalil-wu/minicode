"use strict";

// Embeds the original pinned Code OSS server/web workbench. This file owns only
// Electron view and child-process lifetime; see NOTICE.source-vscode-workbench-host.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { spawn: spawnProcess } = require("node:child_process");
const { registerVSCodeWebviewProtocol } = require("./vscode-webview-protocol");

const hash = value => crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
const abortError = () => new Error("The Code workbench owner has closed.");

function normalizeBounds(value) {
  if (!value || !["x", "y", "width", "height"].every(key => Number.isFinite(value[key]))) {
    throw new TypeError("Code workbench bounds must contain finite x, y, width and height.");
  }
  return { x: Math.max(0, Math.round(value.x)), y: Math.max(0, Math.round(value.y)),
    width: Math.max(0, Math.round(value.width)), height: Math.max(0, Math.round(value.height)) };
}

function raceOwner(promise, signal) {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const aborted = () => reject(abortError());
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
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
  getSessionRequestHandler = () => undefined, spawn = spawnProcess, startupTimeoutMs = 120000, shutdownTimeoutMs = 2000 } = {}) {
  if (!WebContentsView || typeof getRuntime !== "function" || typeof getStateRoot !== "function") {
    throw new TypeError("Code workbench requires WebContentsView, getRuntime and getStateRoot.");
  }
  const owners = new Map();
  const inputSurfaces = new WeakMap();

  function setInputSurface(win, surface) {
    if (surface !== "chat" && surface !== "workbench") throw new TypeError("Code input surface must be chat or workbench.");
    if (!win || win.isDestroyed?.()) return;
    inputSurfaces.set(win, surface);
  }

  function getInputSurface(win) { return inputSurfaces.get(win) ?? "workbench"; }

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
      controller: new AbortController(), disposal: null };
    owner.closed = () => { void dispose(win); };
    win.once("closed", owner.closed);
    owners.set(win, owner);
    return owner;
  }

  function publicState(record, reused = true) {
    return { workspaceRoot: record?.workspaceRoot ?? null, status: record?.status ?? "idle",
      visible: !!record?.visible, serverPid: record?.child?.pid ?? null, reused,
      ...(record?.migrationScope ? { migrationScope: record.migrationScope } : {}) };
  }

  async function sourceCommand(owner, record, command, args = []) {
    if (owner.disposed || owner.controller.signal.aborted || !record.contents || record.contents.isDestroyed()) throw abortError();
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule || "out/vs/workbench/browser/web.factory.js")});
      return source.commands.executeCommand(${JSON.stringify(command)}, ...${JSON.stringify(args)});
    })()`;
    try { return await raceOwner(record.contents.executeJavaScript(script), owner.controller.signal); }
    catch { throw new Error("Unable to use the original Code draft recovery consumer."); }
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
    if (visible && restoreFocus && getInputSurface(owner.win) === "workbench") record.contents.focus();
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

  async function start(owner, record) {
    const signal = owner.controller.signal;
    try {
      const runtime = await raceOwner(getRuntime(), signal);
      if (!runtime || !path.isAbsolute(runtime.sourceRoot || "") || !path.isAbsolute(runtime.nodeExecutable || "")) {
        throw new Error("The prepared Code OSS source runtime is unavailable.");
      }
      record.migrationReady = runtime.migrationReady === true;
      record.facadeModule = runtime.facadeModule || "out/vs/workbench/browser/web.factory.js";
      if (record.migrationScope && (!record.migrationReady || record.admissionCurrent && !record.admissionCurrent())) {
        throw new Error("The prepared Code OSS draft recovery consumer is unavailable.");
      }
      const entry = path.join(runtime.sourceRoot, "out", "server-main.js");
      await raceOwner(Promise.all([fs.access(entry), fs.access(runtime.nodeExecutable)]), signal);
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
      record.child = spawn(runtime.nodeExecutable, [entry, "--host", "127.0.0.1", "--port", String(reservation.port),
        "--connection-token-file", record.tokenFile, "--server-data-dir", serverData,
        "--extensions-dir", extensions, ...(record.workspaceRoot ? ["--default-folder", record.workspaceRoot] : [])], {
        cwd: runtime.sourceRoot, env, detached: process.platform !== "win32", windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const child = record.child;
      const ready = new Promise((resolve, reject) => {
        let output = "", settled = false;
        const timeout = setTimeout(() => finish(new Error("Code OSS server startup timed out.")), startupTimeoutMs);
        const finish = (error, port) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          signal.removeEventListener("abort", aborted);
          if (error) reject(error); else resolve(port);
        };
        const aborted = () => finish(abortError());
        signal.addEventListener("abort", aborted, { once: true });
        child.once("error", () => finish(new Error("Unable to start the prepared Code OSS server.")));
        child.once("exit", (code, reason) => {
          record.serverExited = true;
          record.status = owner.disposed ? "closed" : "failed";
          record.visible = false;
          if (record.view && !record.contents.isDestroyed()) record.view.setVisible(false);
          finish(new Error(`Code OSS server exited before startup (${code ?? reason ?? "unknown"}).`));
          if (!owner.disposed) log("Code OSS server exited.");
          void cleanupRecord(owner, record).catch(() => log("Code workbench cleanup failed."));
        });
        child.stdout?.on("data", chunk => {
          output = (output + chunk.toString()).slice(-32768);
          // Source emits this only after server services and web assets exist.
          const match = output.match(/Web UI available at http:\/\/(?:localhost|127\.0\.0\.1):(\d+)(?:\/|\?)/);
          if (match) {
            const port = Number(match[1]);
            finish(port === reservation.port ? null : new Error("Code OSS server changed its saved port."), port);
          }
        });
        // Always drain stderr, but never forward source output containing auth
        // URLs, filesystem paths or extension diagnostics to product UI/logs.
        child.stderr?.on("data", chunk => {
          if (chunk.toString().includes("EADDRINUSE")) {
            finish(new Error("Code OSS server saved port is occupied; close the conflicting process before reopening this workspace."));
          }
        });
      });
      const port = await ready;
      if (signal.aborted) throw abortError();
      record.view = new WebContentsView({ webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true,
        backgroundThrottling: false,
        // Different loopback ports share cookies, so each workspace needs its
        // own native browser session as well as its own source server profile.
        partition: `persist:minicode-vscode-${hash(owner.windowKey + "\0" + record.workspaceRoot)}`,
      } });
      // Electron may release WebContentsView.webContents while emitting the
      // destroyed event. Retain its event owner through final cleanup.
      record.contents = record.view.webContents;
      registerVSCodeWebviewProtocol(record.contents, runtime.sourceRoot, getSessionRequestHandler(record.contents.session));
      record.contents.on("focus", () => setInputSurface(owner.win, "workbench"));
      record.view.setVisible(false);
      // The complete source workbench owns its keyboard bindings while focused.
      // Do not let MiniCode's application accelerators open retired Code UI.
      record.contents.setIgnoreMenuShortcuts?.(true);
      owner.win.contentView.addChildView(record.view);
      const url = new URL(`http://127.0.0.1:${port}/`);
      url.searchParams.set("tkn", record.token);
      if (!record.workspaceRoot) url.searchParams.set("ew", "true");
      // Original WorkspaceProvider payload admission precedes BlockStartup.
      // Only URI/owner/attempt/fingerprint/epoch metadata is placed in the URL.
      if (record.migrationScope) url.searchParams.set("payload", JSON.stringify({ minicodeLegacyDraftRecovery: record.migrationScope }));
      record.contents.setWindowOpenHandler(() => ({ action: "deny" }));
      try { await raceOwner(record.contents.loadURL(url.toString()), signal); }
      catch { throw signal.aborted ? abortError() : new Error("Unable to load the Code OSS workbench."); }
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
      const safe = /^(The Code workbench owner|The prepared Code OSS|Code workbench state|Code OSS server|Unable to (start the prepared Code OSS|load the Code OSS))/.test(error?.message || "");
      throw safe ? error : new Error("Unable to prepare the Code OSS workbench.");
    }
  }

  async function show(win, { workspaceRoot, bounds, windowKey, migration, admissionCurrent } = {}) {
    if (typeof workspaceRoot !== "string" || (workspaceRoot !== "" && !path.isAbsolute(workspaceRoot))) throw new TypeError("Code workspace must be an absolute directory or the original empty window.");
    const owner = ownerFor(win, windowKey);
    const intent = { bounds: normalizeBounds(bounds) };
    owner.intent = intent;
    for (const record of owner.records.values()) {
      if (record.view && !record.contents.isDestroyed()) record.view.setVisible(false);
      record.visible = false;
    }
    const canonical = workspaceRoot === "" ? "" : await raceOwner(fs.realpath(workspaceRoot), owner.controller.signal);
    if (canonical && !(await raceOwner(fs.stat(canonical), owner.controller.signal)).isDirectory()) throw new TypeError("Code workspace must be a directory.");
    let record = owner.records.get(canonical);
    let reused = !!record;
    if (record?.status === "failed") {
      await cleanupRecord(owner, record);
      if (owner.controller.signal.aborted) throw abortError();
      if (owner.records.get(canonical) === record) owner.records.delete(canonical);
      record = owner.records.get(canonical);
      reused = !!record;
    }
    if (!record) {
      record = { workspaceRoot: canonical, status: "starting", visible: false, bounds: intent.bounds,
        child: null, view: null, promise: null, stopping: null };
      owner.records.set(canonical, record);
      assignMigrationScope(owner, record, migration, admissionCurrent);
      record.promise = start(owner, record);
    } else if (migration) {
      assignMigrationScope(owner, record, migration, admissionCurrent);
    }
    intent.record = record;
    await record.promise;
    if (migration && record.status === "ready") {
      if (!record.migrationReady || !record.migrationActive || record.admissionCurrent && !record.admissionCurrent()) {
        throw new Error("The Code draft migration owner is no longer active.");
      }
      if (!await sourceCommand(owner, record, "_minicode.activateLegacyDraftScope", [record.migrationScope])) {
        throw new Error("The original Code draft scope was not admitted.");
      }
    }
    if (!owner.disposed && owner.intent === intent) present(owner, record, intent.bounds, true);
    return publicState(record, reused);
  }

  async function updateMigrationScope(win, { workspaceRoot, migration, admissionCurrent } = {}) {
    const owner = owners.get(win), record = owner?.active;
    if (!owner || owner.disposed || !record || record.status !== "ready" || !record.visible
      || record.workspaceRoot !== workspaceRoot || !record.migrationReady) throw new Error("The Code draft migration owner is no longer active.");
    assignMigrationScope(owner, record, migration, admissionCurrent);
    if (!await sourceCommand(owner, record, "_minicode.activateLegacyDraftScope", [record.migrationScope])) {
      cancelMigration(owner, record); throw new Error("The original Code draft scope was not admitted.");
    }
    return publicState(record);
  }

  async function restoreLegacyDraft(win, request) {
    const owner = owners.get(win), record = owner?.active, scope = record?.migrationScope;
    if (!owner || owner.disposed || !record || record.status !== "ready" || !record.visible || !record.migrationActive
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
      const state = await sourceCommand(owner, record, "_minicode.legacyDraftState");
      if (!state || !Array.isArray(state.events)) throw new Error("The original Code draft state is unavailable.");
      for (const event of state.events) {
        if (!admittedEvent(owner, record, event)) throw new Error("The original Code draft event identity changed.");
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
      if (!await sourceCommand(owner, record, "_minicode.ackLegacyDraftEvents", [[event]])) return false;
    }
    return true;
  }

  async function openFile(win, request = {}) {
    const owner = owners.get(win), record = owner?.active;
    if (!owner || owner.disposed || owner.controller.signal.aborted || !record
      || record.status !== "ready" || !record.visible || record.workspaceRoot !== request.workspaceRoot
      || record.contents.isDestroyed()) throw new Error("The Code workbench file owner is no longer active.");
    if (typeof request.path !== "string" || !path.isAbsolute(request.path)) throw new TypeError("Code file must be an admitted absolute path.");
    const options = {};
    if (request.preview !== undefined) options.pinned = request.preview === false;
    if (request.preserveFocus !== undefined) options.preserveFocus = request.preserveFocus;
    if (request.line !== undefined) options.selection = {
      startLineNumber: request.line, startColumn: request.column ?? 1,
      ...(request.endLine !== undefined ? { endLineNumber: request.endLine, endColumn: request.endColumn ?? 1 } : {}),
    };
    // The original public embedder command facade awaits the same live source
    // workbench. Do not reload its page or create another editor/file API.
    const script = `(async () => {
      const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
      const config = JSON.parse(document.getElementById('vscode-workbench-web-configuration').getAttribute('data-settings'));
      const source = await import(base + '/' + ${JSON.stringify(record.facadeModule || "out/vs/workbench/browser/web.factory.js")});
      if (!config.remoteAuthority) throw new Error('The original remote file authority is unavailable.');
      await source.commands.executeCommand('_workbench.open', {
        scheme: 'vscode-remote', authority: config.remoteAuthority, path: ${JSON.stringify(request.path)}
      }, [undefined, ${JSON.stringify(options)}]);
    })()`;
    try { await raceOwner(record.contents.executeJavaScript(script), owner.controller.signal); }
    catch { throw new Error("Unable to open the file in the original Code workbench."); }
    if (owner.disposed || owner.active !== record || owner.controller.signal.aborted
      || !record.visible || record.status !== "ready") throw new Error("The Code workbench file owner is no longer active.");
    if (request.preserveFocus !== true) { setInputSurface(win, "workbench"); record.contents.focus(); }
    return publicState(record);
  }

  function hide(win) {
    const owner = owners.get(win);
    if (!owner) return;
    owner.intent = null;
    for (const record of owner.records.values()) {
      cancelMigration(owner, record);
      record.visible = false;
      if (record.view && !record.contents.isDestroyed()) record.view.setVisible(false);
    }
  }

  function resize(win, bounds) {
    const normalized = normalizeBounds(bounds);
    const owner = owners.get(win);
    if (!owner || owner.disposed || !owner.intent) return;
    owner.intent.bounds = normalized;
    const record = owner.intent.record;
    if (record?.status === "ready") present(owner, record, normalized);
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
    if (!contents) return false;
    contents.focus();
    return true;
  }

  async function dispose(win) {
    const owner = owners.get(win);
    if (!owner) return;
    if (owner.disposal) return owner.disposal;
    owner.disposed = true;
    owner.intent = null;
    owner.controller.abort();
    win.removeListener("closed", owner.closed);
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

  return { show, hide, resize, openFile, getState, updateMigrationScope, restoreLegacyDraft, getMigrationState,
    ackMigrationEvents, setMigrationOwner, dispose, disposeAll, getActiveWebContents, focus, setInputSurface, getInputSurface };
}

module.exports = { createVSCodeWorkbenchHost };
