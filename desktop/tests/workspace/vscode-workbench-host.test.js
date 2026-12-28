"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const { runInNewContext } = require("node:vm");
const { createVSCodeWorkbenchHost } = require("../../vscode-workbench-host");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const bounds = { x: 12, y: 44, width: 900, height: 650 };

test("original state persistence completes before dispatching native source close", async t => {
  const ready = deferred(), entered = deferred(); let closes = 0;
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes('"commitOriginalState":true')) { entered.resolve(); return ready.promise; }
    return true;
  }, close(view, options) { closes += 1; assert.equal(options.waitForBeforeUnload, true); view.webContents.destroy(); } });
  await f.show(); const closing = f.host.closeWindowSources(f.owner); await entered.promise;
  assert.equal(closes, 0); assert.equal(f.views[0].webContents.isDestroyed(), false);
  assert.equal(f.host.getState(f.owner).status, "ready"); ready.resolve(true);
  assert.equal(await closing, true); assert.equal(closes, 1);
});

test("current original shutdown veto cancels preparation without native source dispatch", async t => {
  let closes = 0;
  const f = await setup(t, { executeJavaScript(_view, script) { return !script.includes('"commitOriginalState":true'); },
    close() { closes += 1; } });
  await f.show(); assert.equal(await f.host.checkWindowClose(f.owner), true);
  assert.equal(await f.host.closeWindowSources(f.owner), false); assert.equal(closes, 0);
  assert.equal(f.host.getState(f.owner).status, "ready"); assert.equal(f.views[0].webContents.isDestroyed(), false);
});

test("revoked parent acknowledgement during original preparation prevents native source dispatch", async t => {
  const prepared = deferred(), entered = deferred(); let current = true, closes = 0;
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes('"commitOriginalState":true')) { entered.resolve(); return prepared.promise; }
    return true;
  }, close() { closes += 1; } });
  await f.show();
  const closing = f.host.closeWindowSources(f.owner, { isCurrent: () => current });
  await entered.promise; current = false; prepared.resolve(true);
  assert.equal(await closing, false); assert.equal(closes, 0);
  assert.equal(f.views[0].webContents.isDestroyed(), false); assert.equal(f.host.getState(f.owner).status, "ready");
});

test("expired original preparation cannot dispatch into a newer close retry", async t => {
  const old = deferred(), current = deferred(); let preparations = 0, closes = 0;
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (!script.includes('"commitOriginalState":true')) return true;
    preparations += 1; return preparations === 1 ? old.promise : current.promise;
  }, close(view, options) { closes += 1; assert.equal(options.waitForBeforeUnload, true); view.webContents.destroy(); } });
  await f.show(); await assert.rejects(f.host.closeWindowSources(f.owner), /did not acknowledge/);
  assert.equal(closes, 0); assert.equal(f.views[0].webContents.isDestroyed(), false);
  const retry = f.host.closeWindowSources(f.owner); old.resolve(true); await delay(25);
  assert.equal(preparations, 2); assert.equal(closes, 0); current.resolve(true);
  assert.equal(await retry, true); assert.equal(closes, 1);
});

test("a later original prepare veto retains partial recovery and original receipt metadata", async t => {
  const f = await setup(t, { executeJavaScript(view, script) {
    if (script.includes('"commitOriginalState":true') && view === f.views[1]) return false;
    return true;
  } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const original = await f.recordFor(f.processes[0]); await f.show(f.workspaceB);
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  assert.equal(await f.host.closeWindowSources(f.owner), false);
  assert.equal(f.views[0].webContents.isDestroyed(), true); assert.equal(f.views[1].webContents.isDestroyed(), false);
  await f.host.restoreAfterCloseCancelled(f.owner); assert.equal(f.host.getState(f.owner).status, "ready");
  const restored = await f.recordFor(f.processes[2]);
  const argument = (record, key) => record.args[record.args.indexOf(key) + 1];
  assert.equal(argument(original, "--server-data-dir"), argument(restored, "--server-data-dir"));
  assert.equal(argument(original, "--port"), argument(restored, "--port"));
  const receipt = JSON.parse(new URL(f.views[2].url).searchParams.get("payload")).minicodeLegacyDraftRecovery;
  assert.equal(receipt.candidates[0].allowFirstApply, false); assert.equal(receipt.candidates[0].attemptId, "source-attempt");
});

test("the original public startup facade completes before source visibility and file admission", async t => {
  const startup = deferred(), entered = deferred();
  const f = await setup(t, { startupFacade(_view, script) { assert.match(script, /source.env.retrievePerformanceMarks/);entered.resolve();return startup.promise; } });
  const showing = f.show();await entered.promise;
  assert.equal(f.host.getState(f.owner).status, "starting");assert.equal(f.views[0].visible, false);
  await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "notes.txt") }), /file owner is no longer active/);
  startup.resolve([]);assert.equal((await showing).status, "ready");assert.equal(f.views[0].visible, true);
});

test("a stable original startup facade failure never becomes ready or admits a file", async t => {
  const f = await setup(t, { startupFacade() { throw new Error("Original startup failed"); } });
  await assert.rejects(f.show(), /original Code workbench startup/);
  assert.equal(f.host.getState(f.owner).status, "failed");assert.equal(f.views[0].webContents.isDestroyed(), true);
  await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "notes.txt") }), /file owner is no longer active/);
});

test("an unavailable original public startup result does not substitute readiness or preserve a visible source", async t => {
  const f = await setup(t, { startupFacade() { return { unavailable: true }; } });
  await assert.rejects(f.show(), /original Code workbench startup/);
  assert.equal(f.host.getState(f.owner).status, "failed");assert.equal(f.host.getState(f.owner).visible, false);
  assert.equal(f.views[0].webContents.isDestroyed(), true);
});

// Run the installed workbench code against distinct services sharing one file.
// Hold the first handle open after truncation, when a second writer can leave
// a longer suffix behind the first writer's bytes.
async function sourceWriters(t, write) {
  function fileService(view) {
    return view.fileService ??= {
      async realpath(resource) { return { ...resource, path: await fs.realpath(resource.path) }; },
      writeFile(...args) { return write(view, ...args); },
    };
  }
  const f = await setup(t, { sourceFileWrites(view, script) {
    const handlers = new Map(), location = new URL(view.url);
    const layout = { environmentService: { remoteAuthority: location.host }, contextService: { fileService: fileService(view) } };
    const source = { IWorkbenchLayoutService: {}, CommandsRegistry: { registerCommand(id, handler) {
      handlers.set(id, handler); return { dispose: () => handlers.delete(id) };
    } }, commands: { executeCommand(id) { return handlers.get(id)({ get: () => layout }); } } };
    return runInNewContext(script.replace(/const source = await import[^;]+;/, ""), {
      source, location, window: view.writeWindow ??= {}, crypto, TextEncoder,
      document: { getElementById: () => ({ getAttribute: () => "/" }) },
    });
  } });
  const other = f.newOwner();
  await f.show();
  await f.host.show(other, { workspaceRoot: f.workspaceA, bounds, windowKey: "second" });
  const save = (index, filename, ...args) => {
    const view = f.views[index];
    return fileService(view).writeFile({
      scheme: "vscode-remote", authority: new URL(view.url).host, path: filename,
      with(changes) { return { ...this, ...changes }; },
    }, ...args);
  };
  return { ...f, other, save };
}

test("isolated Code servers cannot splice a longer save onto an open shorter write", { timeout: 10000 }, async t => {
  const opened = deferred(), resume = deferred(), primary = "primary", secondary = "secondary with a longer tail";
  const f = await sourceWriters(t, async (_view, resource, text) => {
    const handle = await fs.open(resource.path, "w");
    try {
      if (text === primary) { opened.resolve(); await resume.promise; }
      await handle.writeFile(text);
      return { text };
    } finally { await handle.close(); }
  });
  const filename = path.join(f.workspaceA, "one file + 雪.txt");
  await fs.writeFile(filename, "old");
  const first = f.save(0, filename, primary);
  await opened.promise;
  const second = f.save(1, filename, secondary);
  try {
    const other = await f.save(1, path.join(f.workspaceA, "other.txt"), "independent");
    assert.equal(other.text, "independent");
    await Promise.race([delay(50), second]);
  } finally { resume.resolve(); }
  assert.deepEqual(await Promise.all([first, second]), [{ text: primary }, { text: secondary }]);
  assert.equal(await fs.readFile(filename, "utf8"), secondary);
});

test("a new Code save under a symlink shares the lock when the real file appears in another window", {
  timeout: 10000, skip: process.platform === "win32",
}, async t => {
  const opened = deferred(), resume = deferred(), accepted = deferred(), calls = [];
  const f = await sourceWriters(t, async (_view, resource, text) => {
    calls.push(text);
    await fs.mkdir(path.dirname(resource.path), { recursive: true });
    const handle = await fs.open(resource.path, "w");
    try {
      if (text === "first") { opened.resolve(); await resume.promise; }
      await handle.writeFile(text);
    } finally { await handle.close(); }
  });
  const link = path.join(f.workspaceB, "linked root");
  const relative = path.join("new + 目录", "draft.txt");
  const file = path.join(f.workspaceA, relative);
  await fs.symlink(f.workspaceA, link);
  const first = f.save(0, path.join(link, relative), "first");
  await opened.promise;
  const bridge = Object.values(f.views[1].writeWindow)[0], next = bridge.next;
  bridge.next = index => { if (index) accepted.resolve(); return next(index); };
  const second = f.save(1, file, "second with a longer suffix");
  try {
    // The host has acknowledged the second request. An independent save can
    // still finish while this file is held open by the other Code server.
    await accepted.promise;
    await f.save(1, path.join(f.workspaceB, "independent"), "other");
  } finally { resume.resolve(); }
  await Promise.all([first, second]);
  assert.equal(await fs.readFile(file, "utf8"), "second with a longer suffix");
  assert.deepEqual(calls, ["first", "other", "second with a longer suffix"]);
  assert.equal(await fs.readlink(link), f.workspaceA);
});

test("Code resolves missing parents only until the original provider reports a permission error", async t => {
  const denied = Object.assign(new Error("Original write denied"), { code: "EACCES" });
  const f = await sourceWriters(t, async (_view, resource) => {
    assert.equal(resource.path, file);
    throw denied;
  });
  const file = pathToFileURL(path.join(f.workspaceA, "private", "draft")).pathname;
  const lookups = [];
  f.views[0].fileService.realpath = async resource => {
    lookups.push(resource.path);
    // The remote provider serializes FileSystemProviderErrorCode in the name.
    const code = resource.path === file ? "EntryNotFound" : "NoPermissions";
    throw Object.assign(new Error(code), { name: code + " (FileSystemError)" });
  };
  await assert.rejects(f.save(0, file, "draft"), error => error === denied);
  assert.deepEqual(lookups, [file, path.posix.dirname(file)]);
});

test("a symlink save validates against the last completed source write and retains the original error", {
  timeout: 10000, skip: process.platform === "win32",
}, async t => {
  const entered = deferred(), resume = deferred(), options = { etag: "first" };
  const conflict = Object.assign(new Error("File Modified Since"), { fileOperationResult: 3 });
  const f = await sourceWriters(t, async (_view, resource, text, actual) => {
    if (text === "winner") { entered.resolve(); await resume.promise; }
    else {
      assert.equal(actual, options);
      if (await fs.readFile(resource.path, "utf8") !== actual.etag) throw conflict;
    }
    await fs.writeFile(resource.path, text);
  });
  const file = path.join(f.workspaceA, "source"), link = path.join(f.workspaceA, "link");
  await fs.writeFile(file, "first", { mode: 0o600 });
  await fs.symlink(file, link);
  const first = f.save(0, file, "winner");
  await entered.promise;
  const next = assert.rejects(f.save(1, link, "another version", options), error => error === conflict);
  await delay(40);
  resume.resolve();
  await Promise.all([first, next]);
  assert.equal(await fs.readFile(link, "utf8"), "winner");
  assert.equal(await fs.readlink(link), file);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("a failed Code save releases its target and keeps the provider's permission error and retry options", async t => {
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const retry = { unlock: true }, content = Buffer.from("retry");
  const f = await sourceWriters(t, async (_view, resource, bytes, options) => {
    if (!options) throw denied;
    assert.equal(options, retry);
    assert.equal(bytes, content);
    await fs.writeFile(resource.path, bytes);
  });
  const file = path.join(f.workspaceA, "locked");
  await fs.writeFile(file, "old");
  await assert.rejects(f.save(0, file, content), error => error === denied);
  assert.equal(await fs.readFile(file, "utf8"), "old");
  await f.save(1, file, content, retry);
  assert.deepEqual(await fs.readFile(file), content);
});

test("a crashed Code renderer releases an in-flight save only after its server exits", { timeout: 10000 }, async t => {
  const entered = deferred();
  let exited = false;
  const f = await sourceWriters(t, async (view, resource, text) => {
    if (view === f.views[0]) { entered.resolve(); return new Promise(() => {}); }
    assert.equal(exited, true);
    return fs.writeFile(resource.path, text);
  });
  const file = path.join(f.workspaceA, "save");
  f.processes[0].once("exit", () => { exited = true; });
  void f.save(0, file, "lost renderer");
  await entered.promise;
  const waiting = f.save(1, file, "recovered");
  f.views[0].webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await waiting;
  assert.equal(await fs.readFile(file, "utf8"), "recovered");
});

test("same-window saves keep invocation order while the first original realpath is pending", { timeout: 10000 }, async t => {
  const started = deferred(), resume = deferred(), calls = [];
  const f = await sourceWriters(t, async (_view, resource, text) => {
    calls.push(text);
    await fs.writeFile(resource.path, text);
  });
  const file = path.join(f.workspaceA, "ordered");
  await fs.writeFile(file, "original");
  const service = f.views[0].fileService, resolve = service.realpath;
  let lookups = 0;
  service.realpath = async resource => {
    if (++lookups === 1) { started.resolve(); await resume.promise; }
    return resolve(resource);
  };
  const first = f.save(0, file, "first");
  await started.promise;
  const second = f.save(0, file, "second");
  await Promise.race([second, delay(40)]);
  resume.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["first", "second"]);
  assert.equal(await fs.readFile(file, "utf8"), "second");
});

for (const operation of ["next", "run"]) {
  test(`a lost Code ${operation} reply cannot hang, lose or repeat an accepted save`, { timeout: 10000 }, async t => {
    const calls = [];
    const f = await sourceWriters(t, async (_view, resource, text) => {
      calls.push(text);
      await fs.writeFile(resource.path, text);
    });
    const file = path.join(f.workspaceA, "retry"), bridge = Object.values(f.views[0].writeWindow)[0];
    const original = bridge[operation];
    bridge[operation] = async (...args) => {
      bridge[operation] = original;
      await original(...args);
      throw new Error("Lost the reply while the renderer was still live");
    };
    // next() may already be listening when the fault is installed.
    if (operation === "next") await f.save(0, file, "warm up");
    const save = f.save(0, file, "new").then(() => "done");
    assert.equal(await Promise.race([save, delay(500).then(() => "pending")]), "done");
    await f.save(0, file, "retry");
    assert.equal(calls.filter(text => text === "new").length, 1);
    assert.equal(await fs.readFile(file, "utf8"), "retry");
  });
}

test("a live Code page reports repeated delivery failure and permits a later save", { timeout: 10000 }, async t => {
  const f = await sourceWriters(t, (_view, resource, text) => fs.writeFile(resource.path, text));
  const file = path.join(f.workspaceA, "retry"), bridge = Object.values(f.views[0].writeWindow)[0];
  await fs.writeFile(file, "original");
  const run = bridge.run;
  bridge.run = () => { throw new Error("Unavailable delivery"); };
  const save = f.save(0, file, "pending draft").then(() => "wrote", () => "rejected");
  assert.equal(await Promise.race([save, delay(500).then(() => "pending")]), "rejected");
  assert.equal(await fs.readFile(file, "utf8"), "original");
  bridge.run = run;
  await f.save(0, file, "retry");
  assert.equal(await fs.readFile(file, "utf8"), "retry");
});

test("an interrupted Code request stream rejects waiting saves and resumes after the bridge recovers", { timeout: 5000 }, async t => {
  const f = await sourceWriters(t, (_view, resource, text) => fs.writeFile(resource.path, text));
  const file = path.join(f.workspaceA, "queue"), bridge = Object.values(f.views[0].writeWindow)[0];
  const stopped = deferred(), resumed = deferred(), { next, interrupt } = bridge;
  bridge.next = () => { throw new Error("Request stream closed"); };
  bridge.interrupt = index => { const result = interrupt(index); if (!index) stopped.resolve(); return result; };
  await f.save(0, file, "ready");
  await stopped.promise;
  await assert.rejects(f.save(0, file, "pending"), /schedule this save/);
  assert.equal(await fs.readFile(file, "utf8"), "ready");
  bridge.next = index => { const result = next(index); resumed.resolve(); return result; };
  await resumed.promise;
  await f.save(0, file, "retry");
  assert.equal(await fs.readFile(file, "utf8"), "retry");
});

function folderNavigationInstall(view, script) {
  const location = new URL(view.url);
  const window = { location: { href: location.href }, navigation: { addEventListener(name, listener) {
    assert.equal(name, "navigate"); view.navigate = listener;
  } } };
  view.navigationBridge = window;
  return runInNewContext(script, { URL, window, document: { getElementById: () => ({
    getAttribute: () => JSON.stringify({ remoteAuthority: location.host }),
  }) } });
}

test("the installed original-navigation gate distinguishes ew from saved workspaces and payloads", async t => {
  const f = await setup(t, { folderNavigationInstall });
  await f.show();
  const source = f.views[0], origin = new URL(source.url);
  const navigate = (query, cancelable = true, base = origin) => {
    let prevented = 0;
    source.navigate({ destination: { url: base.origin + base.pathname + query }, cancelable, preventDefault() { prevented += 1; } });
    return prevented;
  };
  const bridge = source.navigationBridge.__minicodeWorkspaceFolderNavigation;
  assert.equal(navigate("?ew=true"), 1);
  assert.equal(navigate("?ew=true"), 1, "repeat is cancelled while the original sequence is held");
  const empty = await bridge.next();
  assert.equal(empty.sequence, 1); assert.equal(new URL(empty.url).search, "?ew=true");
  bridge.finish(empty.sequence);
  assert.equal(navigate("?folder=/workspace"), 1);
  const folder = await bridge.next(); assert.equal(folder.sequence, 2); bridge.finish(folder.sequence);
  for (const query of ["?workspace=/empty-saved.code-workspace", "?ew=false", "?ew=", "?ew=true&ew=true",
    "?ew=true&workspace=/empty-saved.code-workspace", "?ew=true&payload=%5B%5D"]) {
    assert.equal(navigate(query), 0, query);
  }
  assert.equal(navigate("?ew=true", false), 0);
  assert.equal(navigate("?ew=true", true, new URL("https://example.invalid/")), 0);

  // The provider awaits each native window result, independently of a
  // same-window navigation and a stale acknowledgement of that navigation.
  const first = bridge.openWindow(origin.origin + "/?ew=true");
  const second = bridge.openWindow(origin.origin + "/?folder=/workspace");
  const focus = bridge.openWindow(origin.origin + "/?workspace=/saved.code-workspace", true);
  assert.equal(navigate("?ew=true"), 1);
  const [one, two, existing, reuse] = await Promise.all([bridge.next(), bridge.next(), bridge.next(), bridge.next()]);
  assert.equal(one.newWindow, true); assert.equal(two.newWindow, true); assert.equal(reuse.newWindow, undefined);
  assert.equal(existing.focusOnly, true);
  bridge.finish(reuse.sequence); bridge.finish(folder.sequence);
  bridge.finish(two.sequence, false); bridge.finish(existing.sequence, true); bridge.finish(one.sequence, true);
  assert.deepEqual(await Promise.all([first, second, focus]), [true, false, true]);
});

function commitOriginalPage(view, query) {
  view.url = new URL(query, view.url).href;
  view.webContents.emit("did-navigate", {}, view.url, 200, "OK");
}

async function retainedSavedWorkspace(t, options = {}) {
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation, ...options });
  const session = { ownerId: "stable-window", isCurrent: () => true };
  const task = { folderNavigation: { ...session, requestOwner: { session_id: "s", conversation_id: "task" } } };
  const draft = { folderNavigation: { ...session, draftOwner: { session_id: "s", draft_id: "draft" } } };
  const original = await f.show(f.workspaceA, task);
  const [source] = f.views;
  commitOriginalPage(source, "?workspace=/test.code-workspace");
  await new Promise(setImmediate);
  const welcome = async () => {
    await f.show("", draft);
    await f.views[1].navigate({ folder: recentFolderPath(f.workspaceA) });
    return f.owner.sent.pop().payload;
  };
  return { ...f, task, original, source, welcome };
}

test("a selected recent folder returns its saved workspace to the actual folder after admission", async t => {
  const started = deferred(), loaded = deferred();
  let opens = 0, providerResult;
  const f = await retainedSavedWorkspace(t, {
    startupFacade(view) {
      if (new URL(view.url).searchParams.has("folder")) { started.resolve(); return loaded.promise; }
      return [];
    },
    async executeJavaScript(view, script) {
      if (script.includes("_minicode.checkWindowClose")) return true;
      if (!script.includes("_files.windowOpen")) return;
      opens++;
      assert.equal(view, f.source);
      assert.ok(script.includes(JSON.stringify(recentFolderPath(f.workspaceA))));
      assert.ok(script.includes(JSON.stringify(new URL(view.url).host)));
      assert.match(script, /forceReuseWindow: true/);
      // The host already checked the single-folder window on the way from
      // Welcome. Its own hidden reload must reach the original provider.
      await view.navigate({ folder: recentFolderPath(f.workspaceA) }, { focusOnly: true });
      providerResult = view.scripts.findLast(s => s.includes("?.finish("));
      setImmediate(() => commitOriginalPage(view, "?" + new URLSearchParams({ folder: recentFolderPath(f.workspaceA) })));
      return true;
    },
  });
  const request = await f.welcome();
  assert.deepEqual(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), request);
  f.host.hide(f.owner);
  const showing = f.show(f.workspaceA, f.task);
  await Promise.race([started.promise, showing.then(() => assert.fail("show returned before original folder startup"))]);
  assert.equal(opens, 1);
  assert.ok(providerResult.endsWith("?.finish(1, false)"));
  assert.equal(f.source.visible, false);
  loaded.resolve([]);
  const folder = await showing;
  assert.equal(folder.visible, true);
  assert.equal(folder.serverPid, f.original.serverPid);
  assert.equal(new URL(f.source.url).searchParams.get("folder"), recentFolderPath(f.workspaceA));
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
  await f.show(f.workspaceA, f.task);
  assert.equal(opens, 1);
});

test("a selected recent folder rejects a late approval and preserves an actual renderer veto", async t => {
  const started = deferred(), close = deferred();
  let attempts = 0;
  const f = await retainedSavedWorkspace(t, { executeJavaScript(view, script) {
    if (script.includes("_minicode.checkWindowClose")) {
      if (attempts++) return true;
      started.resolve(); return close.promise;
    }
    if (script.includes("_files.windowOpen")) {
      setImmediate(() => view.webContents.emit("will-prevent-unload", {}));
      return true;
    }
  } });
  const first = await f.welcome();
  f.host.claimWorkspaceFolderRequest(f.owner, first.requestId);
  const old = f.show(f.workspaceA, f.task);
  await started.promise;
  f.host.hide(f.owner);
  close.resolve(true);
  await old;
  assert.equal(f.source.scripts.some(s => s.includes("_files.windowOpen")), false);
  await f.host.finishWorkspaceFolderRequest(f.owner, first.requestId);
  const second = await f.welcome();
  f.host.claimWorkspaceFolderRequest(f.owner, second.requestId);
  const state = await f.show(f.workspaceA, f.task);
  assert.equal(f.source.scripts.filter(s => s.includes("_files.windowOpen")).length, 1);
  assert.equal(state.visible, true);
  assert.equal(new URL(f.source.url).searchParams.get("workspace"), "/test.code-workspace");
  assert.equal(f.source.webContents.listenerCount("will-prevent-unload"), 0);
});

test("a selected recent folder never reloads on ordinary task reuse, cancellation, session change or source veto", async t => {
  const f = await retainedSavedWorkspace(t, { executeJavaScript(_view, script) {
    if (script.includes("_minicode.checkWindowClose")) return false;
  } });
  await f.show(f.workspaceA, f.task);
  const cancelled = await f.welcome();
  f.host.claimWorkspaceFolderRequest(f.owner, cancelled.requestId);
  await f.host.finishWorkspaceFolderRequest(f.owner, cancelled.requestId);
  await f.show(f.workspaceA, f.task);
  const foreign = await f.welcome();
  f.host.claimWorkspaceFolderRequest(f.owner, foreign.requestId);
  await f.show(f.workspaceA, { folderNavigation: { ...f.task.folderNavigation, requestOwner: { session_id: "other", conversation_id: "task" } } });
  assert.equal(f.source.scripts.filter(s => s.includes("_minicode.checkWindowClose")).length, 0);
  const vetoed = await f.welcome();
  f.host.claimWorkspaceFolderRequest(f.owner, vetoed.requestId);
  await f.show(f.workspaceA, f.task);
  assert.equal(f.source.scripts.filter(s => s.includes("_minicode.checkWindowClose")).length, 1);
  assert.equal(f.source.scripts.some(s => s.includes("_files.windowOpen")), false);
  assert.equal(new URL(f.source.url).searchParams.get("workspace"), "/test.code-workspace");
});

test("saved workspace returns to its own original empty window or folder without replacing the owner", async t => {
  const f = await setup(t, { folderNavigationInstall });
  for (const root of ["", f.workspaceA]) {
    await f.show(root);
    const view = f.views.at(-1);
    commitOriginalPage(view, "?workspace=/test.code-workspace");
    await new Promise(setImmediate);
    const bridge = view.navigationBridge;
    const navigate = query => {
      let prevented = false;
      view.navigate({ destination: { url: new URL(query, view.url).href }, cancelable: true, preventDefault() { prevented = true; } });
      return prevented;
    };
    const back = root ? "?" + new URLSearchParams({ folder: recentFolderPath(root) }) : "?ew=true";
    assert.equal(navigate(back), false, "the current owner needs the original provider's reload and veto");
    assert.equal(navigate("?folder=/other"), true, "another owner still needs MiniCode admission");
    commitOriginalPage(view, back);
    await new Promise(setImmediate);
    assert.notEqual(view.navigationBridge, bridge);
    assert.equal(navigate("?folder=/other"), true);
    assert.equal(f.host.getState(f.owner).workspaceRoot, root);
  }
});

test("saved workspace replaces the source document, retains its owner and restores navigation after original startup", async t => {
  const startup = deferred(), opened = [];
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation,
    startupFacade: view => new URL(view.url).searchParams.has("workspace") ? startup.promise : [],
    executeJavaScript: () => true });
  const folderNavigation = { ownerId: "stable-window", requestOwner: { session_id: "session", conversation_id: "task" },
    isCurrent: () => true, openWindow: async target => { opened.push(target); return true; } };
  const original = await f.show(f.workspaceA, { folderNavigation });
  const source = f.views[0];
  await source.navigate({ folder: recentFolderPath(f.workspaceB) });
  const old = f.owner.sent.shift().payload;
  const previous = source.navigate;
  const saved = recentFolderPath(path.join(f.workspaceA, "test + 雪 %23.code-workspace"));
  commitOriginalPage(source, "?" + new URLSearchParams({ workspace: saved }));
  await new Promise(setImmediate);
  assert.equal(f.host.claimWorkspaceFolderRequest(f.owner, old.requestId), null);
  assert.equal(source.navigate, previous);
  assert.equal(source.scripts.filter(s => s.includes("retrievePerformanceMarks")).length, 2);
  startup.resolve([]);
  await new Promise(setImmediate);
  assert.notEqual(source.navigate, previous);
  assert.equal(source.scripts.filter(s => s.includes("async function installSourceWindows")).length, 2);
  assert.deepEqual(source.openHandler({ url: source.url }), { action: "deny" });
  assert.equal(f.host.getState(f.owner).serverPid, original.serverPid);
  assert.equal(f.host.getState(f.owner).presentationId, original.presentationId);
  assert.equal(f.owner.sent.length, 0, "a workspace descriptor does not select or trust a folder");
  await source.navigate({ ew: "true" }, { newWindow: true });
  assert.deepEqual(opened, [""]);
  await source.navigate({ ew: "true" });
  const request = f.owner.sent.shift().payload;
  assert.equal(request.kind, "empty");
  assert.equal(request.sourceWorkspaceRoot, f.workspaceA);
  assert.deepEqual(await f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), request);
});

test("saved workspace keeps replaced or foreign documents out of the original source streams", async t => {
  const late = deferred(), old = deferred();
  const f = await setup(t, { folderNavigationNext: view => view.scripts.filter(s => s.includes("].next()")).length === 1 ? old.promise : undefined,
    startupFacade: view => new URL(view.url).searchParams.has("workspace") ? late.promise : [] });
  const folderNavigation = { ownerId: "stable-window", requestOwner: { session_id: "session", conversation_id: "task" },
    isCurrent: () => true, openWindow: async () => true };
  await f.show(f.workspaceA, { folderNavigation });
  const source = f.views[0], local = new URL(source.url).origin;
  commitOriginalPage(source, "?workspace=/test.code-workspace");
  await new Promise(setImmediate);
  for (const url of ["?workspace=//server/file.code-workspace", "?workspace=/test.code-workspace&payload=[]",
    "?workspace=/test.code-workspace&ew=true", "?workspace=other.code-workspace", "?workspace=/test.code-workspace#data",
    "/other?workspace=/test.code-workspace", "https://example.invalid/?workspace=/test.code-workspace"]) {
    commitOriginalPage(source, new URL(url, local).href);
  }
  late.resolve([]);
  old.resolve({ sequence: 1, url: local + "/?ew=true" });
  await new Promise(setImmediate);
  assert.equal(source.scripts.filter(s => s.includes("retrievePerformanceMarks")).length, 2);
  assert.equal(source.scripts.filter(s => s.includes("Navigation API unavailable")).length, 1);
  assert.equal(source.scripts.filter(s => s.includes("async function installSourceWindows")).length, 1);
  assert.equal(f.owner.sent.length, 0);
});

for (const repeated of [false, true]) for (const empty of [false, true]) {
  test(`original ${empty ? "empty window" : "folder"} ${repeated ? "repeated " : ""}reload restores the title controls and navigation`, { skip: process.platform !== "darwin" }, async t => {
    const reads = [];
    const f = await setup(t, { folderNavigationInstall,
      afterLoad(view) {
        // WebClientServer redirects the initial request to its clean URL.
        const url = new URL(view.url);
        url.searchParams.delete("tkn");
        view.url = url.href;
      },
      chromeInstall: () => ({ height: 35 }),
      chromeNext() { const next = deferred(); reads.push(next); return next.promise; } });
    f.runtime.chromeReady = true;
    const { presentationId: epoch } = await f.show(empty ? "" : f.workspaceA);
    const source = f.views[0], original = source.navigate;
    source.navigate({ navigationType: "reload", destination: { url: source.url }, cancelable: true,
      preventDefault() { assert.fail("a reload must reach the original unload lifecycle"); } });
    commitOriginalPage(source, source.url);
    // A second refresh can commit before the first startup finishes.
    // Only the final document may receive navigation and title listeners.
    if (repeated) commitOriginalPage(source, source.url);
    await new Promise(setImmediate);
    assert.notEqual(source.navigate, original);
    assert.equal(reads.length, 2);
    const click = { epoch, actions: [{ kind: "toggle-chat", epoch }] };
    reads[0].resolve(click);
    reads[1].resolve(click);
    await new Promise(setImmediate);
    assert.equal(f.owner.sent.filter(e => e.channel.endsWith(":shellAction")).length, 1);
    commitOriginalPage(source, "?payload=unexpected");
    await new Promise(setImmediate);
    assert.equal(reads.length, 3, "a different URL cannot inherit the reload path");
  });
}

test("saved workspace reinstalls the original macOS title controls without accepting the prior document's clicks", { skip: process.platform !== "darwin" }, async t => {
  const reads = [];
  const f = await setup(t, { chromeInstall: () => ({ height: 35, sourceRevision: reads.length ? 1 : 8 }),
    chromeNext() { const next = deferred(); reads.push(next); return next.promise; } });
  f.runtime.chromeReady = true;
  const { presentationId: epoch } = await f.show();
  commitOriginalPage(f.views[0], "?workspace=/test.code-workspace");
  await new Promise(setImmediate);
  assert.equal(reads.length, 2);
  assert.equal(f.host.getState(f.owner).chrome.sourceRevision, 1);
  const click = { epoch, actions: [{ kind: "toggle-chat", epoch }] };
  reads[0].resolve(click);
  reads[1].resolve(click);
  await new Promise(setImmediate);
  assert.equal(f.owner.sent.filter(e => e.channel.endsWith(":shellAction")).length, 1);
  assert.equal(reads.length, 3);
});

test("New Window uses the current provider's target without reusing or unloading its source", async t => {
  const opened = [];
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation });
  const navigation = { ownerId: "stable-window", draftOwner: { session_id: "session", draft_id: "draft" },
    isCurrent: () => true, openWindow: async target => { opened.push(target); return true; } };
  await f.show("");
  const providerScripts = () => f.views[0].scripts.filter(script => script.includes("async function installSourceWindows"));
  assert.equal(providerScripts().length, 0);
  await f.show("", { folderNavigation: navigation });
  await f.show("", { folderNavigation: navigation });
  assert.equal(providerScripts().length, 1);
  const source = f.views[0];
  const folder = path.join(f.root, "owner + 雪 %23 #");
  await fs.mkdir(folder);
  await source.navigate({ folder: recentFolderPath(folder) }, { newWindow: true });
  await source.navigate({ ew: "true" }, { newWindow: true });
  assert.deepEqual(opened, [folder, ""]);
  assert.equal(f.owner.sent.length, 0);
  assert.equal(source.visible, true);
  assert.equal(source.webContents.isDestroyed(), false);
  assert.equal(source.scripts.some(script => script.includes("_minicode.checkWindowClose")), false);
  assert.deepEqual(source.openHandler({ url: source.url }), { action: "deny" });
  assert.ok(source.scripts.some(script => script.includes("finish(1, true)")));
  assert.ok(source.scripts.some(script => script.includes("finish(2, true)")));
});

test("Code opens an already active folder in its owning window without replacing either working copy", async t => {
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation });
  const opened = [], focused = [];
  let live = true, ordinary = true, senderOrdinary = true;
  const folderNavigation = { ownerId: "stable-window", requestOwner: { session_id: "first", conversation_id: "active" },
    isCurrent: () => live, isOrdinary: () => ordinary, focusWindow: () => { focused.push(f.owner); return true; } };
  await f.show(f.workspaceA, { folderNavigation });
  const second = f.newOwner();
  await f.host.show(second, { workspaceRoot: "", bounds, windowKey: "second", folderNavigation: {
    ownerId: "second", draftOwner: { session_id: "two", draft_id: "empty" }, isCurrent: () => true, isOrdinary: () => senderOrdinary,
    openWindow: async target => { opened.push(target); return true; },
  } });
  const [editor, welcome] = f.views;
  editor.unsavedMarker = "original, unsaved";
  const open = newWindow => welcome.navigate({ folder: recentFolderPath(f.workspaceA) }, { newWindow });
  await open(true); await open(false);
  assert.deepEqual(focused, [f.owner, f.owner]); assert.deepEqual(opened, []);
  assert.deepEqual(second.sent, []); assert.equal(editor.unsavedMarker, "original, unsaved");
  assert.equal(welcome.visible, true); assert.equal(editor.visible, true);
  assert.ok(welcome.scripts.some(script => script.includes("finish(1, true)")));
  assert.ok(welcome.scripts.some(script => script.includes("finish(2)")));
  for (const state of ["inactive", "private owner", "private sender", "descriptor", "hidden"]) {
    live = state !== "inactive"; ordinary = state !== "private owner"; senderOrdinary = state !== "private sender";
    if (state === "descriptor") { commitOriginalPage(editor, "?workspace=/another.code-workspace"); await new Promise(setImmediate); }
    if (state === "hidden") {
      commitOriginalPage(editor, "?" + new URLSearchParams({ folder: recentFolderPath(f.workspaceA) }));
      await new Promise(setImmediate); f.host.hide(f.owner);
    }
    await open(true);
    assert.equal(focused.length, 2); assert.equal(opened.pop(), f.workspaceA);
  }
});

test("New Window opens a saved workspace under its existing folder without unloading the source", async t => {
  const opened = [];
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation });
  const saved = path.join(f.workspaceA, "test + 雪 %23 #.code-workspace");
  await fs.writeFile(saved, '{ // no roots\n "folders": [] }');
  const navigation = { ownerId: "stable-window", requestOwner: { session_id: "session", conversation_id: "task" },
    isCurrent: () => true, openWindow: async (...args) => { opened.push(args); return true; } };
  await f.show(f.workspaceA, { folderNavigation: navigation });
  const source = f.views[0], url = source.url;
  const workspace = recentFolderPath(saved);
  await source.navigate({ workspace }, { newWindow: true });
  assert.deepEqual(opened, [[f.workspaceA, saved]]);
  assert.equal(f.owner.sent.length, 0);
  assert.equal(source.visible, true);
  assert.equal(source.url, url);
  assert.ok(source.scripts.some(script => script.includes("finish(1, true)")));
  assert.ok(!source.scripts.some(script => script.includes("_minicode.checkWindowClose")));
  assert.deepEqual(source.openHandler({ url }), { action: "deny" });

  const outside = path.join(f.workspaceB, "other.code-workspace"), link = path.join(f.workspaceA, "alias.code-workspace");
  await fs.writeFile(outside, "{}"); await fs.symlink(outside, link);
  const directory = path.join(f.workspaceA, "folder.code-workspace"); await fs.mkdir(directory);
  const text = path.join(f.workspaceA, "notes.txt"); await fs.writeFile(text, "{}");
  for (const file of [outside, link, directory, text, saved + ".missing.code-workspace"]) {
    await source.navigate({ workspace: recentFolderPath(file) }, { newWindow: true });
  }
  await source.navigate({ workspace: pathToFileURL(saved).href }, { newWindow: true });
  await source.navigate({ workspace, payload: "[]" }, { newWindow: true });
  await source.navigate({ workspace });
  assert.deepEqual(opened, [[f.workspaceA, saved]]);
  assert.equal(f.owner.sent.length, 0);
});

test("an already open local workspace descriptor is focused only when its original location matches", async t => {
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation });
  const saved = path.join(f.workspaceA, "test + 雪 %23 #.code-workspace");
  await fs.writeFile(saved, "{}");
  const opened = []; let focused = 0;
  const scope = { ownerId: "stable-window", requestOwner: { session_id: "one", conversation_id: "active" },
    isCurrent: () => true, isOrdinary: () => true };
  await f.show(f.workspaceA, { folderNavigation: { ...scope, initialWorkspaceFile: saved, focusWindow: () => { focused++; return true; } } });
  await f.host.show(f.newOwner(), { workspaceRoot: f.workspaceA, bounds, windowKey: "second", folderNavigation: {
    ...scope, ownerId: "second", requestOwner: { session_id: "two", conversation_id: "second" },
    openWindow: async (...args) => { opened.push(args); return true; },
  } });
  const [editor, picker] = f.views, workspace = recentFolderPath(saved);
  await picker.navigate({ workspace }, { newWindow: true });
  assert.equal(focused, 1); assert.deepEqual(opened, []);
  commitOriginalPage(editor, "?workspace=/different.code-workspace"); await new Promise(setImmediate);
  await picker.navigate({ workspace }, { newWindow: true });
  assert.equal(focused, 1); assert.deepEqual(opened, [[f.workspaceA, saved]]);
});

async function currentWindowProvider(picker, current, onReplace) {
  const host = new URL(picker.url).host;
  const provider = { workspace: current, open: async () => { onReplace(); return true; }, createTargetUrl: entry => {
    const url = new URL(picker.url); url.search = new URLSearchParams(entry.workspaceUri
      ? { workspace: entry.workspaceUri.path } : { folder: entry.folderUri.path });
    return url.href;
  } };
  const queries = new Map();
  const layout = { environmentService: { remoteAuthority: host, options: { workspaceProvider: provider } } };
  const source = { IWorkbenchLayoutService: {}, CommandsRegistry: { registerCommand(id, handler) {
    queries.set(id, handler); return { dispose: () => queries.delete(id) };
  } }, commands: { executeCommand(id) { return queries.get(id)({ get: () => layout }); } } };
  const bridge = { async openWindow(url, focusOnly) {
    assert.equal(focusOnly, true);
    await picker.navigate(Object.fromEntries(new URL(url).searchParams), { focusOnly });
    const reply = picker.scripts.findLast(s => s.includes("?.finish("));
    assert.ok(reply.includes("finish(" + picker.sequence + ", "));
    return reply.endsWith(", true)");
  } };
  const install = picker.scripts.findLast(s => s.includes("async function installSourceWindows"));
  await runInNewContext(install.replace(/const source = await import[^;]+;/, ""), {
    source, window: { __minicodeWorkspaceFolderNavigation: bridge }, crypto: { randomUUID: () => "test" },
    document: { getElementById: () => ({ getAttribute: () => "/" }) },
  });
  return provider;
}

test("Open Recent consults the native workspace owner before reusing the source document", async t => {
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation });
  const file = path.join(f.workspaceA, "saved + 雪 %23.code-workspace");
  await fs.writeFile(file, '{"folders":[]}');
  let focused = 0, replaced = 0, ordinary = true;
  const scope = { ownerId: "stable-window", requestOwner: { session_id: "one", conversation_id: "first" },
    isCurrent: () => true, isOrdinary: () => ordinary };
  await f.show(f.workspaceA, { folderNavigation: { ...scope, initialWorkspaceFile: file, focusWindow: () => { focused++; return true; } } });
  const win = f.newOwner();
  await f.host.show(win, { workspaceRoot: f.workspaceA, bounds, windowKey: "second", folderNavigation: {
    ...scope, ownerId: "second", requestOwner: { session_id: "two", conversation_id: "second" },
    openWindow: () => assert.fail("a reuse request must not create a window"),
  } });
  const picker = f.views[1], host = new URL(picker.url).host;
  const ws = { workspaceUri: { path: recentFolderPath(file), scheme: "vscode-remote", authority: host } };
  const options = { reuse: true };
  const provider = await currentWindowProvider(picker, undefined, () => replaced++);
  assert.equal(await provider.open(ws, options), true);
  assert.equal(focused, 1); assert.equal(replaced, 0);
  await provider.open(ws, { ...options, payload: [["profile", "other"]] });
  await provider.open({ folderUri: ws.workspaceUri }, options);
  await provider.open({ workspaceUri: { ...ws.workspaceUri, authority: "other" } }, options);
  assert.equal(picker.sequence, 1); assert.equal(replaced, 3);
  ordinary = false;
  await provider.open(ws, options);
  assert.equal(replaced, 4);
  ordinary = true;
  f.host.hide(f.owner);
  await provider.open(ws, options);
  assert.equal(replaced, 5); assert.equal(focused, 1);
  const before = deferred(), release = deferred(), realpath = fs.realpath;
  t.mock.method(fs, "realpath", async (name, ...rest) => {
    if (path.relative(file, name) === "") { before.resolve(); await release.promise; }
    return realpath(name, ...rest);
  });
  const stale = provider.open(ws, options);
  await before.promise;
  f.host.hide(win); release.resolve(); await stale;
  assert.equal(replaced, 5, "a late response cannot navigate the hidden source");
  assert.equal(focused, 1);
  assert.equal(win.sent.length, 0);
});

test("Open Recent in a saved workspace focuses the existing backing folder before reusing its own document", async t => {
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation });
  const file = path.join(f.workspaceA, "test.code-workspace");
  await fs.writeFile(file, '{"folders":[]}');
  let focused = 0, replaced = 0;
  const scope = { ownerId: "stable-window", requestOwner: { session_id: "one", conversation_id: "first" },
    isCurrent: () => true, isOrdinary: () => true, focusWindow: () => { focused++; return true; } };
  await f.show(f.workspaceA, { folderNavigation: scope });
  const win = f.newOwner();
  await f.host.show(win, { workspaceRoot: f.workspaceA, bounds, windowKey: "second", folderNavigation: {
    ...scope, ownerId: "second", requestOwner: { session_id: "two", conversation_id: "second" }, initialWorkspaceFile: file,
    openWindow: () => assert.fail("a reuse request must not open a third window"),
    focusWindow: () => assert.fail("the saved workspace is not a single-folder window"),
  } });
  const picker = f.views[1], authority = new URL(picker.url).host;
  const uri = { scheme: "vscode-remote", authority, path: recentFolderPath(f.workspaceA) };
  const provider = await currentWindowProvider(picker, { workspaceUri: { ...uri, path: recentFolderPath(file) } }, () => replaced++);
  const open = (folderUri, options = {}) => provider.open({ folderUri }, { reuse: true, ...options });
  assert.equal(await open(uri), true);
  assert.equal(focused, 1); assert.equal(replaced, 0);
  await open({ ...uri, path: recentFolderPath(f.workspaceB) });
  await open({ ...uri, authority: "other" });
  await open({ ...uri, scheme: "file" });
  await open(uri, { payload: [["profile", "other"]] });
  assert.equal(picker.sequence, 1); assert.equal(replaced, 4);
  await picker.navigate({ folder: recentFolderPath(f.workspaceB) }, { focusOnly: true });
  assert.equal(win.sent.length, 0);
  await f.host.dispose(f.owner);
  assert.equal(await open(uri), true);
  assert.equal(focused, 1); assert.equal(replaced, 5, "the original provider can reuse the window after its peer closes");
  f.host.hide(win);
  await open(uri);
  assert.equal(replaced, 5, "a retired source may not reload");
  assert.equal(win.sent.length, 0);
});

async function welcomeWithRetainedDescriptor(t) {
  let ownerCurrent = true, allowed = true, recent = true, didNavigate = 0;
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation,
    executeJavaScript(view, script) {
      if (script.includes("_minicode.checkWindowClose")) return allowed;
      if (script.includes("_workbench.addToRecentlyOpened")) return true;
      if (script.includes("_workbench.getRecentlyOpened")) {
        const authority = new URL(view.url).host;
        return { workspaces: recent ? [{ remoteAuthority: authority, workspace: { configPath: {
          scheme: "vscode-remote", authority, path: saved,
        } } }] : [] };
      }
      if (script.includes("_files.windowOpen")) didNavigate++;
    },
  });
  const file = path.join(f.workspaceA, "saved + 雪 %23.code-workspace"), saved = recentFolderPath(file);
  await fs.writeFile(file, '{"folders":[]}');
  const scope = { ownerId: "stable-window", isCurrent: () => ownerCurrent, isOrdinary: () => true,
    openWindow: () => assert.fail("a Welcome reuse cannot open another window") };
  const task = { ...scope, requestOwner: { session_id: "session", conversation_id: "original" } };
  const draft = { ...scope, draftOwner: { session_id: "session", draft_id: "welcome" } };
  const original = await f.show(f.workspaceA, { folderNavigation: { ...task, initialWorkspaceFile: file } });
  const originalURL = f.views[0].url;
  const empty = await f.show("", { folderNavigation: draft });
  const [source, welcome] = f.views;
  await new Promise(setImmediate);
  const request = () => welcome.navigate({ workspace: saved }, { focusOnly: true });
  const pick = async () => {
    await request();
    const sent = f.owner.sent.at(-1);
    assert.ok(sent, "the copied Welcome row should select the retained workspace");
    assert.equal(sent.channel, "minicode:vscodeWorkbench:workspaceFolderRequest");
    return sent.payload;
  };
  return { ...f, pick, request, empty, source, welcome, original, originalURL, file, saved, task, draft,
    countOpens: () => didNavigate, setCurrent: value => { ownerCurrent = value; },
    setAllowed: value => { allowed = value; }, setRecent: value => { recent = value; } };
}

test("a retained Workspace row in Welcome reuses the admitted original document after folder activation", async t => {
  const f = await welcomeWithRetainedDescriptor(t);
  const req = await f.pick();
  assert.equal(req.workspaceRoot, f.workspaceA);
  assert.equal(req.sourceWorkspaceRoot, "");
  assert.equal(req.serverPid, f.empty.serverPid);
  assert.deepEqual(req.draftOwner, f.draft.draftOwner);
  assert.deepEqual(await f.host.claimWorkspaceFolderRequest(f.owner, req.requestId), req);
  f.host.hide(f.owner);
  const activated = await f.show(f.workspaceA, { folderNavigation: { ...f.task,
    requestOwner: { ...f.task.requestOwner, conversation_id: "workspace-set-result" } } });
  assert.equal(activated.serverPid, f.original.serverPid);
  assert.equal(f.source.url, f.originalURL);
  assert.equal(f.countOpens(), 0, "the dirty native editor must retain its original document");
  assert.equal(f.source.visible, true);
  assert.equal(f.welcome.visible, false);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, req.requestId), true);
  assert.ok(f.welcome.scripts.at(-1).endsWith("?.finish(1, true)"));
});

test("cancelling a retained Welcome descriptor leaves both views unchanged and lets the same owner retry", async t => {
  const f = await welcomeWithRetainedDescriptor(t);
  const initialURL = f.welcome.url;
  const request = await f.pick();
  f.setAllowed(false);
  assert.equal(await f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
  assert.ok(f.welcome.scripts.at(-1).endsWith("?.finish(1, true)"));
  assert.equal(f.welcome.url, initialURL);
  assert.equal(f.source.url, f.originalURL);
  assert.equal(f.welcome.visible, true);
  assert.equal(f.source.visible, false);
  f.setAllowed(true);
  const retry = await f.pick();
  assert.notEqual(retry.requestId, request.requestId);
  assert.deepEqual(await f.host.claimWorkspaceFolderRequest(f.owner, retry.requestId), retry);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, retry.requestId), true);
});

test("a copied Welcome descriptor requires the current draft, its original recent entry and the original retained page", async t => {
  const f = await welcomeWithRetainedDescriptor(t);
  for (const [revoke, restore] of [[() => f.setCurrent(false), () => f.setCurrent(true)],
    [() => f.setRecent(false), () => f.setRecent(true)],
    [() => f.host.resize(f.owner, { ...bounds, width: 0, height: 0 }), () => f.host.resize(f.owner, bounds)]]) {
    revoke(); await f.request(); restore();
    assert.equal(f.owner.sent.length, 0);
  }
  const req = await f.pick();
  commitOriginalPage(f.source, "?workspace=/different.code-workspace");
  await new Promise(setImmediate);
  assert.equal(await f.host.claimWorkspaceFolderRequest(f.owner, req.requestId), null);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, req.requestId), true);
  const changed = f.owner.sent.length;
  await f.request();
  assert.equal(f.owner.sent.length, changed);
  assert.equal(f.welcome.visible, true);
  assert.equal(f.source.visible, false);
});

test("cold Code remembers the committed saved workspace and clears it on return to the folder", async t => {
  const f = await setup(t, { folderNavigationInstall });
  const updates = [];
  const scope = { ownerId: "stable-window", requestOwner: { session_id: "session", conversation_id: "task" },
    isCurrent: () => true, rememberWorkspace: file => updates.push(file) };
  const file = path.join(f.workspaceA, "workspace 雪 + %23 #.code-workspace");
  await fs.writeFile(file, '{ "folders": [] }');
  await f.show(f.workspaceA, { folderNavigation: scope });
  const view = f.views[0];
  const commit = async params => {
    commitOriginalPage(view, "?" + new URLSearchParams(params));
    await new Promise(setImmediate);
  };
  await commit({ workspace: recentFolderPath(file) });
  assert.equal(updates.at(-1), file);
  await commit({ folder: recentFolderPath(f.workspaceA) });
  assert.equal(updates.at(-1), undefined);
  await commit({ workspace: recentFolderPath(path.join(f.workspaceB, "other.code-workspace")) });
  assert.equal(updates.at(-1), undefined);
  await f.host.dispose(f.owner);
  const next = f.newHost(), owner = f.newOwner();
  await next.show(owner, { workspaceRoot: f.workspaceA, windowKey: scope.ownerId, bounds,
    folderNavigation: { ...scope, initialWorkspaceFile: file } });
  assert.equal(updates.at(-1), file);
  assert.equal(new URL(f.views[1].url).searchParams.get("workspace"), recentFolderPath(file));
});

test("cold Code reopens the projectless draft's own recent workspace through the original provider", async t => {
  const updates = [], opened = [];
  const f = await setup(t, { executeJavaScript(view, script) {
    if (script.includes("_minicode.checkWindowClose")) return true;
    const authority = new URL(view.url).host;
    if (script.includes("_files.windowOpen")) {
      assert.ok(script.includes(JSON.stringify(authority)) && script.includes(JSON.stringify(recentFolderPath(file))));
      assert.match(script, /workspaceUri:/);
      assert.match(script, /forceReuseWindow: true/);
      opened.push(view);
      setImmediate(() => commitOriginalPage(view, "?" + new URLSearchParams({ workspace: recentFolderPath(file) })));
      return true;
    }
    if (script.includes("_workbench.getRecentlyOpened")) return { workspaces: [
      { remoteAuthority: authority, workspace: { configPath: { scheme: "vscode-remote", authority, path: recentFolderPath(file) } } },
    ] };
  } });
  const scope = { ownerId: "stable-window", draftOwner: { session_id: "session", draft_id: "draft" },
    isCurrent: () => true, isOrdinary: () => true, rememberWorkspace: file => updates.push(file) };
  const file = path.join(f.workspaceA, "workspace 雪 + %23 #.code-workspace");
  await fs.writeFile(file, '{ "folders": [] }');
  await f.show("", { folderNavigation: scope });
  commitOriginalPage(f.views[0], "?" + new URLSearchParams({ workspace: recentFolderPath(file) }));
  await new Promise(setImmediate);
  assert.equal(updates.at(-1), file);
  await f.host.dispose(f.owner);
  const next = f.newHost(), owner = f.newOwner();
  const show = nav => next.show(owner, { workspaceRoot: "", windowKey: scope.ownerId, bounds, folderNavigation: nav });
  const state = await show({ ...scope, initialWorkspaceFile: file });
  assert.equal(state.workspaceRoot, "");
  assert.equal(opened.length, 1);
  const view = f.views[1];
  assert.equal(opened[0], view);
  assert.equal(new URL(view.url).searchParams.get("workspace"), recentFolderPath(file));
  assert.equal(owner.sent.length, 0);
  assert.equal(updates.at(-1), file);
  await show(scope);
  assert.equal(opened.length, 1);
  commitOriginalPage(view, "?ew=true");
  await new Promise(setImmediate);
  assert.equal(updates.at(-1), undefined);
});

for (const failure of ["missing", "foreign authority", "stale draft", "removed", "veto"]) {
  test("projectless restoration keeps the original empty window on " + failure, async t => {
    let current = true;
    const f = await setup(t, { executeJavaScript(view, script) {
      if (script.includes("_minicode.checkWindowClose")) return failure !== "veto";
      if (script.includes("_workbench.getRecentlyOpened")) {
        const authority = new URL(view.url).host;
        const configPath = { scheme: "vscode-remote", authority, path: recentFolderPath(file) };
        if (failure === "foreign authority") configPath.authority = "foreign";
        if (failure === "stale draft") current = false;
        return { workspaces: failure === "removed" ? [] : [{ remoteAuthority: authority, workspace: { configPath } }] };
      }
    } });
    const file = path.join(f.workspaceA, "draft.code-workspace");
    if (failure !== "missing") await fs.writeFile(file, '{"folders":[]}');
    const folderNavigation = { ownerId: "stable-window", draftOwner: { session_id: "session", draft_id: "draft" },
      initialWorkspaceFile: file, isCurrent: () => current, isOrdinary: () => true };
    const state = await f.show("", { folderNavigation });
    assert.equal(state.visible, true);
    assert.equal(new URL(f.views[0].url).searchParams.get("ew"), "true");
    assert.equal(f.views[0].scripts.some(s => s.includes("_files.windowOpen")), false);
    assert.equal(f.owner.sent.length, 0);
  });
}

test("New Window loads the admitted saved workspace once via the original provider's startup URL", async t => {
  const f = await setup(t, { folderNavigationInstall });
  const file = path.join(f.workspaceA, "new + 雪 %23 #.code-workspace");
  await fs.writeFile(file, '{ "folders": [{ "path": "one" }, { "path": "two" }] }');
  const scope = { ownerId: "stable-window", requestOwner: { session_id: "secondary", conversation_id: "other" }, isCurrent: () => true };
  const target = await f.show(f.workspaceA, { folderNavigation: { ...scope, initialWorkspaceFile: file } });
  assert.equal(target.workspaceRoot, f.workspaceA);
  const view = f.views[0], url = new URL(view.url);
  assert.equal(url.searchParams.get("workspace"), recentFolderPath(file));
  assert.equal(url.searchParams.has("payload"), false);
  assert.equal(url.searchParams.has("ew"), false);
  const folder = "?" + new URLSearchParams({ folder: recentFolderPath(f.workspaceA) });
  view.navigate({ destination: { url: new URL(folder, view.url).href }, cancelable: true,
    preventDefault() { assert.fail("return to the current owner should retain the original provider's veto"); } });
  commitOriginalPage(view, folder);
  await f.show(f.workspaceA, { folderNavigation: scope });
  assert.equal(f.views.length, 1);
  assert.equal(new URL(view.url).search, folder);
});

for (const phase of ["directory lookup", "server startup", "file validation", "changed conversation", "changed session", "removed file"]) {
  test("New Window workspace survives only matching startup presentations during " + phase, async t => {
    const entered = deferred(), release = deferred();
    const f = await setup(t);
    const file = path.join(f.workspaceA, "startup.code-workspace");
    await fs.writeFile(file, '{ "folders": [] }');
    const scope = { ownerId: "stable-window", requestOwner: { session_id: "session", conversation_id: "task" }, isCurrent: () => true };
    const pause = async () => { entered.resolve(); await release.promise; };
    const lookup = phase === "directory lookup" ? f.workspaceA : phase === "file validation" ? file : undefined;
    const realpath = fs.realpath;
    let held = false;
    t.mock.method(fs, "realpath", async (name, ...rest) => {
      if (!held && name === lookup) { held = true; await pause(); }
      return realpath(name, ...rest);
    });
    const host = f.newHost({ getRuntime: async () => { if (!lookup) await pause(); return f.runtime; } });
    const show = navigation => host.show(f.owner, { workspaceRoot: f.workspaceA, windowKey: scope.ownerId, bounds, folderNavigation: navigation });
    const first = show({ ...scope, initialWorkspaceFile: file });
    await entered.promise;
    if (phase === "removed file") await fs.unlink(file);
    const requestOwner = { ...scope.requestOwner };
    if (phase === "changed conversation") requestOwner.conversation_id = "other";
    if (phase === "changed session") requestOwner.session_id = "other";
    const latest = phase === "removed file" ? first : show({ ...scope, requestOwner });
    release.resolve();
    await Promise.all([first, latest]);
    assert.equal(f.views.length, 1);
    assert.equal(new URL(f.views[0].url).searchParams.get("workspace"),
      phase.startsWith("changed") || phase === "removed file" ? null : recentFolderPath(file));
  });
}

test("New Window discards a stale or redirected workspace file and preserves original migration admission", async t => {
  const f = await setup(t, { executeJavaScript: () => true });
  f.runtime.migrationReady = true;
  const file = path.join(f.workspaceA, "saved.code-workspace"); await fs.writeFile(file, "{}");
  const migration = draftAdmission(f.workspaceA);
  const scope = { ownerId: migration.ownerId, requestOwner: migration.requestOwner, initialWorkspaceFile: file };
  await f.show(f.workspaceA, { folderNavigation: { ...scope, isCurrent: () => false } });
  assert.equal(new URL(f.views[0].url).searchParams.has("workspace"), false);
  const other = path.join(f.workspaceB, "alias.code-workspace"); await fs.symlink(file, other);
  await f.show(f.workspaceB, { folderNavigation: { ...scope, initialWorkspaceFile: other, isCurrent: () => true } });
  assert.equal(new URL(f.views[1].url).searchParams.has("workspace"), false);
  const third = path.join(f.root, "third"); await fs.mkdir(third);
  const saved = path.join(third, "draft.code-workspace"); await fs.writeFile(saved, "{}");
  await f.show(third, { folderNavigation: { ...scope, initialWorkspaceFile: saved, isCurrent: () => true }, migration: draftAdmission(third) });
  const url = new URL(f.views[2].url);
  assert.equal(url.searchParams.has("workspace"), false);
  assert.equal(JSON.parse(url.searchParams.get("payload")).minicodeLegacyDraftRecovery.candidates[0].attemptId, "source-attempt");
});

test("New Window rejects changed owners, covered sources, invalid folders and failed launches", async t => {
  let current = true;
  const opened = [];
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation });
  const navigation = { ownerId: "stable-window", requestOwner: { session_id: "session", conversation_id: "task" },
    isCurrent: () => current, openWindow: async target => { opened.push(target); throw new Error("private failure"); } };
  await f.show(f.workspaceA, { folderNavigation: navigation });
  const source = f.views[0];
  const open = query => source.navigate(query, { newWindow: true });
  const target = { folder: recentFolderPath(f.workspaceB) };
  await open({ workspace: "/workspace.code-workspace" });
  await open({ ...target, payload: "[]" });
  await open({ folder: "https://example.invalid/" });
  await open({ folder: recentFolderPath(path.join(f.root, "missing")) });
  f.host.resize(f.owner, { ...bounds, width: 0 });
  await open({ ew: "true" });
  f.host.resize(f.owner, bounds);
  current = false;
  await open(target);
  current = true;
  assert.deepEqual(opened, []);
  await open(target);
  assert.deepEqual(opened, [f.workspaceB]);
  assert.equal(f.owner.sent.length, 0);
  for (let i = 1; i <= 7; i++) assert.ok(source.scripts.some(script => script.includes(`finish(${i}, false)`)));
  assert.ok(!f.logs.some(line => line.includes("private failure")));
});

test("Close Workspace claims the original source veto and retains both original source sessions", async t => {
  const f = await setup(t, { folderNavigationNext(view) { return new Promise(resolve => { view.nextNavigation = resolve; }); },
    executeJavaScript() { return true; } });
  const navigation = { ownerId: "stable-window", requestOwner: { session_id: "source-session", conversation_id: "source-task" }, isCurrent: () => true };
  const emptyState = await f.show("", { folderNavigation: navigation });
  const emptySource = f.views[0]; emptySource.unsavedMarker = "existing empty source working copy";
  const oldState = await f.show(f.workspaceA, { folderNavigation: navigation });
  const source = f.views[1], originalURL = source.url; source.unsavedMarker = "backed-up dirty source working copy";
  const target = new URL(source.url); target.search = "?ew=true"; source.nextNavigation({ sequence: 1, url: target.href });
  await delay(25);
  assert.equal(f.owner.sent.length, 1);
  const request = f.owner.sent[0].payload;
  assert.equal(request.kind, "empty"); assert.equal(request.workspaceRoot, ""); assert.equal(request.sourceWorkspaceRoot, f.workspaceA);
  assert.deepEqual(await f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), request);
  assert.equal(await f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  assert.equal(source.scripts.filter(script => script.includes("_minicode.checkWindowClose")).length, 1);
  assert.equal(source.scripts.some(script => script.includes('"commitOriginalState":true')), false);
  assert.equal(source.webContents.isDestroyed(), false); assert.equal(source.url, originalURL);
  const selected = await f.show("", { folderNavigation: navigation });
  assert.equal(selected.serverPid, emptyState.serverPid); assert.equal(selected.reused, true);
  assert.equal(emptySource.unsavedMarker, "existing empty source working copy");
  assert.equal(source.visible, false); assert.equal(source.webContents.isDestroyed(), false);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
  const restored = await f.show(f.workspaceA, { folderNavigation: navigation });
  assert.equal(restored.serverPid, oldState.serverPid); assert.equal(restored.reused, true);
  assert.equal(source.unsavedMarker, "backed-up dirty source working copy"); assert.equal(f.processes.length, 2);
});

const recentFolderPath = root => decodeURIComponent(pathToFileURL(root).pathname).replace(/^\/[A-Z]:/, drive => drive.toLowerCase());

test("saved workspace history retains only the active descriptor and folder in source order", async t => {
  let workspaces = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_workbench.getRecentlyOpened")) return { workspaces };
  } });
  const navigation = { ownerId: "stable-window", isCurrent: () => true };
  const active = { folderNavigation: { ...navigation, requestOwner: { session_id: "session", conversation_id: "task" } } };
  const empty = { folderNavigation: { ...navigation, draftOwner: { session_id: "session", draft_id: "draft" } } };
  await f.show(f.workspaceA, active);
  const [source] = f.views;
  const authority = new URL(source.url).host;
  const saved = recentFolderPath(path.join(f.workspaceA, "test + 雪 %23.code-workspace"));
  const uri = { scheme: "vscode-remote", authority, path: saved };
  const workspace = (configPath = uri) => ({ remoteAuthority: authority, workspace: { id: "original-workspace", configPath } });
  const folder = { remoteAuthority: authority, folderUri: { ...uri, path: recentFolderPath(f.workspaceA) } };
  commitOriginalPage(source, "?" + new URLSearchParams({ workspace: saved }));
  await new Promise(setImmediate);
  const updates = async history => {
    workspaces = history;
    await f.show("", empty);
    await new Promise(setImmediate);
    const scripts = f.views[1].scripts.splice(0).filter(script => script.includes("_workbench.addToRecentlyOpened"));
    await f.show(f.workspaceA, active);
    return scripts;
  };
  const unrelated = workspace({ ...uri, path: "/other.code-workspace" });
  for (const history of [[], [unrelated], [workspace({ ...uri, query: "payload" })], [workspace({ ...uri, fragment: "panel" })],
    [workspace({ ...uri, scheme: "file" })], [workspace({ ...uri, authority: "foreign" })], [{ ...workspace(), remoteAuthority: "foreign" }]]) {
    assert.deepEqual(await updates(history), []);
  }
  const scripts = await updates([unrelated, workspace(), folder]);
  assert.equal(scripts.length, 2);
  assert.ok(scripts[0].includes('"folder", ' + JSON.stringify(folder.folderUri.path)));
  assert.ok(scripts[1].includes('"workspace", ' + JSON.stringify(saved)));
  for (const script of scripts) {
    assert.ok(!script.includes("/other.code-workspace") && !script.includes(authority));
    assert.ok(script.includes(JSON.stringify(new URL(f.views[1].url).host)));
  }
  const only = (await updates([workspace()])).join("\n");
  assert.ok(only.includes(JSON.stringify(saved)) && !only.includes(JSON.stringify(folder.folderUri.path)));
  assert.equal(f.owner.sent.length, 0);
});

test("the original New Window command replays the local opener's ordered workspace history on its own authority", async t => {
  let history;
  const f = await setup(t, { executeJavaScript(view, script) {
    if (script.includes("_workbench.getRecentlyOpened") && view === f.views[0]) return history;
  } });
  const draft = { ownerId: "stable-window", isCurrent: () => true, isOrdinary: () => true,
    draftOwner: { session_id: "opener", draft_id: "parent" } };
  await f.show("", { folderNavigation: draft });
  const authority = new URL(f.views[0].url).host, folder = recentFolderPath(f.workspaceA);
  const saved = recentFolderPath(path.join(f.workspaceB, "saved %23 雪.code-workspace"));
  const uri = path => ({ scheme: "vscode-remote", authority, path });
  const entry = path => ({ remoteAuthority: authority, folderUri: uri(path) });
  history = { workspaces: [entry(folder), { remoteAuthority: authority, workspace: { configPath: uri(saved) } },
    entry("//network/path"), entry("relative"), { ...entry("/foreign"), remoteAuthority: "other" },
    { remoteAuthority: authority, folderUri: { ...uri("/query"), query: "payload" } },
    { remoteAuthority: authority, workspace: { configPath: uri("/wrong.txt") } }], files: [{ fileUri: uri("/private") }] };
  const receiver = f.newOwner();
  const target = { ownerId: "child", draftOwner: { session_id: "child", draft_id: "own" }, isCurrent: () => true,
    isOrdinary: () => true, takeHistoryOpener: () => f.owner };
  const show = async scope => {
    await f.host.show(receiver, { workspaceRoot: "", windowKey: "child", bounds, folderNavigation: scope });
    await new Promise(setImmediate);
    return f.views[1].scripts.splice(0).filter(script => script.includes("_workbench.addToRecentlyOpened"));
  };
  const added = await show(target);
  assert.equal(added.length, 2);
  assert.ok(added[0].includes('"workspace", ' + JSON.stringify(saved)));
  assert.ok(added[1].includes('"folder", ' + JSON.stringify(folder)));
  assert.ok(added.every(script => script.includes(new URL(f.views[1].url).host) && !script.includes(authority)));
  // Exercise the same receiving-page script with a late formatter, like
  // GettingStartedPage's original initial-state listener. Its list owns
  // disposal and must refresh from current history, including removals.
  const host = new URL(f.views[1].url).host;
  const queries = new Map(), changes = new EventEmitter(), items = [], disposables = [];
  let displayed = [];
  changes.on("formatter", () => { displayed = []; });
  const page = {
    labelService: { onDidChangeFormatters(fn) {
      changes.on("formatter", fn);
      return { dispose: () => changes.removeListener("formatter", fn) };
    } },
    recentlyOpenedList: { value: { register: d => disposables.push(d) } },
    refreshRecentlyOpened() { displayed = items.slice(); },
  };
  const layout = { contextService: { getWorkspace: () => ({ folders: [] }) }, editorService: { activeEditorPane: page },
    environmentService: { remoteAuthority: host, userRoamingDataHome: { with: uri => uri } } };
  const source = { IWorkbenchLayoutService: {}, CommandsRegistry: { registerCommand(id, handler) {
    queries.set(id, handler); return { dispose: () => queries.delete(id) };
  } }, commands: { executeCommand(id, entry) {
    if (id !== "_workbench.addToRecentlyOpened") return queries.get(id)({ get: () => layout });
    assert.equal(entry.remoteAuthority, host);
    assert.equal(entry.uri.authority, host);
    items.unshift(entry.uri.path); page.refreshRecentlyOpened();
  } } };
  for (const script of added) {
    await runInNewContext(script.replace(/const source = await import[^;]+;/, ""), {
      source, location: { host }, document: { getElementById: () => ({ getAttribute: () => "/" }) },
      crypto: { randomUUID: () => "history" },
    });
  }
  changes.emit("formatter");
  assert.deepEqual(displayed, [folder, saved]);
  items.shift(); changes.emit("formatter");
  assert.deepEqual(displayed, [saved]);
  assert.equal(disposables.length, 1);
  disposables[0].dispose();
  assert.equal(changes.listenerCount("formatter"), 1);
  assert.equal(queries.size, 0);
  assert.deepEqual(await show({ ...target, takeHistoryOpener: undefined }), []);
  assert.deepEqual(await show({ ...target, isOrdinary: () => false }), []);
  const hold = deferred();
  const prior = history; history = hold.promise;
  assert.deepEqual(await show(target), []);
  f.host.hide(f.owner);
  hold.resolve(prior);
  await new Promise(setImmediate);
  assert.equal(f.views[1].scripts.some(s => s.includes("_workbench.addToRecentlyOpened")), false);
  assert.deepEqual(receiver.sent, []);
});

test("Open Folder in New Window publishes the admitted recent folder to its opener and keeps that folder first", async t => {
  const posted = [], histories = new Map();
  const f = await setup(t, { executeJavaScript(view, script) {
    if (script.includes("_workbench.addToRecentlyOpened")) { posted.push([view, script]); return true; }
    if (!script.includes("_workbench.getRecentlyOpened")) return;
    const authority = new URL(view.url).host;
    const paths = histories.get(view) || [f.workspaceB, "/unrelated"];
    return { workspaces: paths.map(root => ({ remoteAuthority: authority, folderUri: {
      scheme: "vscode-remote", authority, path: recentFolderPath(root),
    } })) };
  } });
  const ordinary = { isCurrent: () => true, isOrdinary: () => true };
  await f.show("", { folderNavigation: { ...ordinary, ownerId: "stable-window", draftOwner: { session_id: "first", draft_id: "d" } } });
  const opener = f.views[0]; histories.set(opener, [f.workspaceA]);
  const win = f.newOwner();
  const scope = { ...ordinary, ownerId: "child", requestOwner: { session_id: "second", conversation_id: "new" }, takeHistoryOpener: () => f.owner };
  const show = async (navigation = scope) => {
    await f.host.show(win, { windowKey: "child", workspaceRoot: f.workspaceB, bounds, folderNavigation: navigation });
    await new Promise(setImmediate);
  };
  await show();
  const receiver = f.views[1];
  assert.deepEqual(posted.map(([view, script]) => [view === opener ? "source" : "child", script.includes('"folder", ' + JSON.stringify(recentFolderPath(f.workspaceB)))]),
    [["child", false], ["child", true], ["source", true]]);
  assert.ok(posted[0][1].includes(JSON.stringify(recentFolderPath(f.workspaceA))));
  assert.ok(posted.every(([view, script]) => !script.includes("/unrelated") && script.includes(new URL(view.url).host)));
  posted.length = 0; histories.set(receiver, [f.workspaceA]);
  await show(); assert.equal(posted.length, 0, "target source did not record this directory");
  histories.set(receiver, [f.workspaceB]); await show({ ...scope, isOrdinary: () => false });
  assert.equal(posted.length, 0); f.host.hide(f.owner); await show(); assert.equal(posted.length, 0);
});

test("Open Workspace in New Window shares the admitted descriptor before its folder using each window's own URI", async t => {
  const posted = [];
  let recorded = true;
  const f = await setup(t, { executeJavaScript(view, script) {
    if (script.includes("_workbench.addToRecentlyOpened")) { posted.push([view, script]); return true; }
    if (!script.includes("_workbench.getRecentlyOpened")) return;
    const authority = new URL(view.url).host;
    const uri = path => ({ scheme: "vscode-remote", authority, path });
    const folderUri = uri(view === f.views[0] ? folder : "/unrelated");
    const workspaces = [{ remoteAuthority: authority, folderUri }];
    if (view !== f.views[0]) workspaces.unshift({ remoteAuthority: authority,
      workspace: { configPath: uri(recorded ? saved : "/other.code-workspace") } });
    return { workspaces };
  } });
  const file = path.join(f.workspaceA, "new + 雪 %23 #.code-workspace");
  const folder = recentFolderPath(f.workspaceA), saved = recentFolderPath(file);
  await fs.writeFile(file, '{ "folders": [] }');
  const scope = { isCurrent: () => true, isOrdinary: () => true };
  await f.show(f.workspaceA, { folderNavigation: { ...scope, ownerId: "stable-window",
    requestOwner: { session_id: "first", conversation_id: "original" } } });
  const child = f.newOwner(), taken = [];
  const show = async () => {
    await f.host.show(child, { workspaceRoot: f.workspaceA, windowKey: "child", bounds,
      folderNavigation: { ...scope, ownerId: "child", initialWorkspaceFile: file,
        requestOwner: { session_id: "second", conversation_id: "new" },
        takeHistoryOpener: actual => { taken.push(actual); return f.owner; } } });
    await new Promise(setImmediate);
  };
  await show();
  assert.equal(recentFolderPath(taken[0]), saved);
  const [opener, receiver] = f.views;
  assert.deepEqual(posted.map(([view, script]) => [view === opener ? "source" : "child",
    script.includes('"workspace", ' + JSON.stringify(saved))]), [["child", false], ["child", true], ["source", true]]);
  assert.ok(posted[0][1].includes('"folder", ' + JSON.stringify(folder)));
  assert.ok(posted.every(([view, script]) => !script.includes("/unrelated") && script.includes(new URL(view.url).host)));

  const host = new URL(receiver.url).host, commands = new Map(), entries = [];
  const configuration = { scheme: "vscode-remote", authority: host, path: saved };
  const layout = { contextService: { getWorkspace: () => ({ configuration, folders: [] }) },
    environmentService: { remoteAuthority: host, userRoamingDataHome: { with: uri => uri } } };
  const source = { IWorkbenchLayoutService: {}, CommandsRegistry: { registerCommand(id, handler) {
    commands.set(id, handler); return { dispose: () => commands.delete(id) };
  } }, commands: { executeCommand(id, entry) {
    if (id !== "_workbench.addToRecentlyOpened") return commands.get(id)({ get: () => layout });
    entries.unshift([entry.type, entry.uri.path, entry.uri.authority]);
  } } };
  const post = script => runInNewContext(script.replace(/const source = await import[^;]+;/, ""), {
    source, location: { host }, document: { getElementById: () => ({ getAttribute: () => "/" }) },
    crypto: { randomUUID: () => "history" },
  });
  for (const [, script] of posted.slice(0, 2)) assert.equal(await post(script), true);
  configuration.authority = "foreign";
  assert.equal(await post(posted[1][1]), false);
  configuration.authority = host; configuration.path = "/other.code-workspace";
  assert.equal(await post(posted[1][1]), false);
  assert.deepEqual(entries, [["workspace", saved, host], ["folder", folder, host]]);
  assert.equal(commands.size, 0);
  posted.length = 0; recorded = false;
  await show(); assert.equal(posted.length, 0, "the original workbench did not record the descriptor");
});

test("the linked Code Welcome windows remove only shared local rows and stop when the presentation changes", async t => {
  const removals = [], held = deferred(), started = deferred();
  const histories = new Map();
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation, executeJavaScript(view, script) {
    if (script.includes("_workbench.addToRecentlyOpened")) return true;
    if (script.includes("vscode.removeFromRecentlyOpened")) { removals.push({ view, script }); return; }
    if (!script.includes("_workbench.getRecentlyOpened")) return;
    const paths = histories.get(view);
    if (paths === held) { started.resolve(); return held.promise; }
    const authority = new URL(view.url).host;
    return { workspaces: paths.map(path => ({ remoteAuthority: authority, folderUri: { scheme: "vscode-remote", authority, path } })) };
  } });
  const shared = ["/old 雪 %23# +", "/other", "/saved", "/keep"];
  const draft = ownerId => ({ ownerId, draftOwner: { session_id: ownerId, draft_id: "draft" },
    isCurrent: () => true, isOrdinary: () => true, openWindow: async () => true });
  await f.show("", { folderNavigation: draft("stable-window") });
  const opener = f.views[0]; histories.set(opener, shared);
  const show = (win, scope) => f.host.show(win, { workspaceRoot: "", windowKey: scope.ownerId, bounds, folderNavigation: scope });
  let ordinary = true;
  const child = f.newOwner();
  await show(child, { ...draft("child"), takeHistoryOpener: () => f.owner, isOrdinary: () => ordinary });
  await new Promise(setImmediate);
  const receiver = f.views[1]; histories.set(receiver, [...shared, "/child-only"]);
  await show(f.newOwner(), draft("unrelated"));
  const changed = view => view.navigate({}, { recentlyOpenedChanged: true });
  await changed(receiver);
  histories.set(receiver, shared.slice(1));
  ordinary = false; await changed(receiver); ordinary = true;
  assert.equal(removals.length, 0);
  await changed(receiver);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].view, opener);
  assert.ok(removals[0].script.includes("vscode-remote://" + new URL(opener.url).host + "/" + encodeURIComponent(shared[0].slice(1))));
  histories.set(opener, shared.slice(1)); await changed(opener);
  assert.equal(removals.length, 1, "no echo");
  histories.set(opener, shared.slice(2)); await changed(opener);
  assert.equal(removals.length, 2); assert.equal(removals[1].view, receiver);
  histories.set(receiver, shared.slice(2)); await changed(receiver);
  histories.set(receiver, held);
  const delayed = changed(receiver); await started.promise; f.host.hide(f.owner);
  held.resolve({ workspaces: [] }); await delayed;
  assert.equal(removals.length, 2);
  assert.deepEqual(child.sent, []); assert.deepEqual(f.owner.sent, []);
});

test("the empty Welcome page receives only the previous workbench's own recent folder under its current authority", async t => {
  const f = await setup(t, { executeJavaScript(view, script) {
    if (!script.includes("_workbench.getRecentlyOpened")) return;
    const authority = new URL(view.url).host;
    return { workspaces: [f.workspaceB, folder].map(root => ({ remoteAuthority: authority,
      folderUri: { scheme: "vscode-remote", authority, path: recentFolderPath(root) } })), files: [] };
  } });
  const folder = path.join(f.root, "work 雪 %23 + #");
  await fs.mkdir(folder);
  const navigation = { ownerId: "stable-window", isCurrent: () => true };
  const empty = { folderNavigation: { ...navigation, draftOwner: { session_id: "session", draft_id: "empty" } } };
  await f.show("", empty);
  const previous = await f.show(folder, { folderNavigation: { ...navigation, requestOwner: { session_id: "session", conversation_id: "task" } } });
  f.host.hide(f.owner);
  const next = await f.show("", empty);
  await new Promise(setImmediate);
  assert.equal(next.reused, true);
  assert.notEqual(next.serverPid, previous.serverPid);
  const [welcome, source] = f.views;
  const updates = welcome.scripts.filter(script => script.includes("_workbench.addToRecentlyOpened"));
  assert.equal(updates.length, 1);
  assert.ok(updates[0].includes(JSON.stringify(recentFolderPath(folder))));
  assert.ok(updates[0].includes(JSON.stringify(new URL(welcome.url).host)));
  assert.ok(!updates[0].includes(new URL(source.url).host));
  assert.ok(!updates[0].includes(f.workspaceB));
  assert.equal(source.scripts.filter(script => script.includes("_workbench.getRecentlyOpened")).length, 1);
  await f.show("", empty);
  assert.equal(welcome.scripts.filter(script => script.includes("_workbench.addToRecentlyOpened")).length, 1);
  assert.equal(f.owner.sent.length, 0);
});

async function showWelcomeWithPendingHistory(t, initialBounds) {
  const history = deferred();
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation, executeJavaScript(_view, script) {
    if (script.includes("_workbench.getRecentlyOpened")) return history.promise;
  } });
  const scope = { ownerId: "stable-window", isCurrent: () => true };
  await f.show(f.workspaceA, { folderNavigation: { ...scope, requestOwner: { session_id: "session", conversation_id: "task" } } });
  const empty = await f.show("", { bounds: initialBounds,
    folderNavigation: { ...scope, draftOwner: { session_id: "session", draft_id: "empty" } } });
  const [source, welcome] = f.views;
  assert.equal(source.scripts.filter(script => script.includes("_workbench.getRecentlyOpened")).length, 1);
  const authority = new URL(source.url).host;
  const folder = recentFolderPath(f.workspaceA);
  const finish = async () => {
    history.resolve({ workspaces: [{ remoteAuthority: authority, folderUri: { scheme: "vscode-remote", authority, path: folder } }] });
    await new Promise(setImmediate);
  };
  const additions = () => welcome.scripts.filter(script => script.includes("_workbench.addToRecentlyOpened")).length;
  return { ...f, empty, welcome, folder, finish, additions };
}

for (const when of ["before showing Welcome", "while reading history"]) {
  test(`a renderer overlay ${when} preserves the previous folder without admitting navigation`, async t => {
    const covered = { ...bounds, width: 0, height: 0 };
    const f = await showWelcomeWithPendingHistory(t, when === "before showing Welcome" ? covered : bounds);
    if (f.empty.visible) f.host.resize(f.owner, covered);
    assert.equal(f.welcome.visible, false);
    await f.welcome.navigate({ folder: f.folder });
    assert.equal(f.owner.sent.length, 0);
    await f.finish();
    assert.equal(f.additions(), 1);
    assert.equal(f.welcome.visible, false);
    f.host.resize(f.owner, bounds);
    f.host.resize(f.owner, covered);
    f.host.resize(f.owner, bounds);
    await new Promise(setImmediate);
    assert.equal(f.additions(), 1);
    assert.equal(f.host.getState(f.owner).serverPid, f.empty.serverPid);
    await f.welcome.navigate({ folder: f.folder });
    assert.equal(f.owner.sent.length, 1);
    assert.equal(f.owner.sent[0].payload.workspaceRoot, f.workspaceA);
  });
}

test("retiring an occluded Welcome page discards the in-flight history lookup", async t => {
  const f = await showWelcomeWithPendingHistory(t, { ...bounds, width: 0, height: 0 });
  f.host.hide(f.owner);
  await f.finish();
  assert.equal(f.additions(), 0);
});

test("removed, foreign, disconnected and stale source history cannot populate the current empty window", async t => {
  const pending = deferred(), started = deferred();
  let recent;
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (!script.includes("_workbench.getRecentlyOpened")) return;
    if (recent === pending.promise) started.resolve();
    return recent;
  } });
  const navigation = { ownerId: "stable-window", isCurrent: () => true };
  const folder = { folderNavigation: { ...navigation, requestOwner: { session_id: "session", conversation_id: "task" } } };
  const empty = (session_id = "session") => ({ folderNavigation: { ...navigation, draftOwner: { session_id, draft_id: "empty" } } });
  await f.show(f.workspaceA, folder);
  const [source] = f.views;
  const authority = new URL(source.url).host;
  const entry = { remoteAuthority: authority, folderUri: { scheme: "vscode-remote", authority, path: recentFolderPath(f.workspaceA) } };
  for (const workspaces of [[], [{ ...entry, folderUri: { ...entry.folderUri, authority: "foreign" } }],
    [{ ...entry, folderUri: { ...entry.folderUri, scheme: "file" } }], [{ ...entry, folderUri: { ...entry.folderUri, query: "payload" } }],
    [{ ...entry, remoteAuthority: "other" }], [{ ...entry, folderUri: { ...entry.folderUri, path: f.workspaceB } }]]) {
    recent = { workspaces };
    await f.show("", empty());
    await new Promise(setImmediate);
    await f.show(f.workspaceA, folder);
  }
  recent = { workspaces: [entry] };
  const originalURL = source.url;
  source.url = "http://127.0.0.1:1/changed";
  await f.show("", empty());
  await new Promise(setImmediate);
  source.url = originalURL;
  await f.show(f.workspaceA, folder);
  await f.show("", empty("new-session"));
  await new Promise(setImmediate);
  await f.show(f.workspaceA, folder);
  await f.show("");
  await new Promise(setImmediate);
  await f.show(f.workspaceA, folder);
  recent = pending.promise;
  const next = await f.show("", empty());
  assert.equal(next.visible, true);
  assert.ok(source.scripts.some(script => script.includes("_workbench.getRecentlyOpened")));
  await started.promise;
  await f.show(f.workspaceB, folder);
  pending.resolve({ workspaces: [entry] });
  await new Promise(setImmediate);
  assert.equal(f.views.flatMap(view => view.scripts).some(script => script.includes("_workbench.addToRecentlyOpened")), false);
});

test("an original shutdown veto keeps the old owner visible and never admits an empty claim", async t => {
  const f = await setup(t, { folderNavigationNext(view) { return new Promise(resolve => { view.nextNavigation = resolve; }); },
    executeJavaScript(_view, script) { return !script.includes("_minicode.checkWindowClose"); } });
  const state = await f.show(f.workspaceA, { folderNavigation: { ownerId: "stable-window",
    requestOwner: { session_id: "source-session", conversation_id: "source-task" }, isCurrent: () => true } });
  const source = f.views[0]; source.unsavedMarker = "unbacked dirty working copy";
  const target = new URL(source.url); target.search = "?ew=true"; source.nextNavigation({ sequence: 1, url: target.href });
  await delay(25); const request = f.owner.sent[0].payload;
  assert.equal(await f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  assert.equal(await f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  assert.equal(f.host.getState(f.owner).serverPid, state.serverPid); assert.equal(f.host.getState(f.owner).workspaceRoot, f.workspaceA);
  assert.equal(source.visible, true); assert.equal(source.webContents.isDestroyed(), false);
  assert.equal(source.unsavedMarker, "unbacked dirty working copy"); assert.equal(f.views.length, 1);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
  assert.ok(source.scripts.some(script => script.includes("finish(1)")));
});

test("an expired empty claim cannot authorize a newer navigation after its original veto resolves late", async t => {
  const checked = deferred(), entered = deferred(); let checks = 0;
  const f = await setup(t, { folderNavigationNext(view) { return new Promise(resolve => { view.nextNavigation = resolve; }); },
    executeJavaScript(_view, script) {
      if (script.includes("_minicode.checkWindowClose") && ++checks === 1) { entered.resolve(); return checked.promise; }
      return true;
    } });
  await f.show(f.workspaceA, { folderNavigation: { ownerId: "stable-window",
    requestOwner: { session_id: "source-session", conversation_id: "source-task" }, isCurrent: () => true } });
  const source = f.views[0], target = new URL(source.url); target.search = "?ew=true";
  source.nextNavigation({ sequence: 1, url: target.href }); await delay(25);
  const first = f.owner.sent[0].payload, claim = f.host.claimWorkspaceFolderRequest(f.owner, first.requestId);
  await entered.promise; assert.equal(await f.host.claimWorkspaceFolderRequest(f.owner, first.requestId), null);
  await f.host.finishWorkspaceFolderRequest(f.owner, first.requestId);
  source.nextNavigation({ sequence: 2, url: target.href }); await delay(25);
  const second = f.owner.sent[1].payload; assert.notEqual(second.requestId, first.requestId);
  assert.deepEqual(await f.host.claimWorkspaceFolderRequest(f.owner, second.requestId), second);
  checked.resolve(true); assert.equal(await claim, null);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, first.requestId), false);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, second.requestId), true);
  assert.equal(source.webContents.isDestroyed(), false); assert.equal(source.visible, true);
});

test("an empty claim rechecks the actual task after awaiting the original source veto", async t => {
  const checked = deferred(), entered = deferred(); let current = true;
  const f = await setup(t, { folderNavigationNext(view) { return new Promise(resolve => { view.nextNavigation = resolve; }); },
    executeJavaScript(_view, script) {
      if (script.includes("_minicode.checkWindowClose")) { entered.resolve(); return checked.promise; }
      return true;
    } });
  await f.show(f.workspaceA, { folderNavigation: { ownerId: "stable-window",
    requestOwner: { session_id: "source-session", conversation_id: "source-task" }, isCurrent: () => current } });
  const source = f.views[0], target = new URL(source.url); target.search = "?ew=true";
  source.nextNavigation({ sequence: 1, url: target.href }); await delay(25);
  const request = f.owner.sent[0].payload, claim = f.host.claimWorkspaceFolderRequest(f.owner, request.requestId);
  await entered.promise; current = false; checked.resolve(true);
  assert.equal(await claim, null); assert.equal(source.webContents.isDestroyed(), false); assert.equal(source.visible, true);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
  assert.equal(f.host.getState(f.owner).workspaceRoot, f.workspaceA); assert.equal(f.views.length, 1);
});

test("original file-URI folder navigation is canonicalized and claimed once only by its active source owner", async t => {
  let resolveNavigation;
  const f = await setup(t, { folderNavigationNext() { return new Promise(resolve => { resolveNavigation = resolve; }); } });
  const current = { value: true }, navigation = { ownerId: "stable-window",
    requestOwner: { session_id: "source-session", conversation_id: "source-task" }, isCurrent: () => current.value };
  await f.show(f.workspaceA, { folderNavigation: navigation });
  const encodedWorkspace = path.join(path.dirname(f.workspaceB), "workspace folder 雪");
  await fs.mkdir(encodedWorkspace);
  const source = f.views[0], folder = new URL(source.url);
  folder.search = ""; folder.searchParams.set("folder", pathToFileURL(encodedWorkspace).href); resolveNavigation({ sequence: 1, url: folder.href });
  await delay(25);
  assert.equal(f.owner.sent.length, 1, JSON.stringify({ logs: f.logs, scripts: source.scripts, request: source.folderNavigationConfiguration }));
  const request = f.owner.sent[0].payload;
  assert.equal(f.owner.sent[0].channel, "minicode:vscodeWorkbench:workspaceFolderRequest");
  assert.equal(request.workspaceRoot, encodedWorkspace); assert.equal(request.sourceWorkspaceRoot, f.workspaceA);
  assert.equal(request.requestOwner.conversation_id, "source-task");
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner, request.requestId), null);
  assert.deepEqual(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), request);
  assert.equal(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  f.host.resize(f.owner, { ...bounds, width: 0, height: 0 });
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner, request.requestId), request);
  assert.equal(f.host.getWorkspaceFolderSelectionOwner({}, request.requestId), null);
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner, "different"), null);
  current.value = false;
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner, request.requestId), null);
  current.value = true;
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner, request.requestId), null);
  assert.ok(source.scripts.some(script => script.includes("finish(1)")));
});

test("a starting window keeps its own draft for folder confirmation until its source is hidden or superseded", async t => {
  const started = deferred(), ready = deferred();
  const f = await setup(t, { startupFacade() { started.resolve(); return ready.promise; } });
  const draftOwner = { session_id: "source-session", draft_id: "source-draft" };
  const showing = f.show("", { folderNavigation: { ownerId: "stable-window", draftOwner, isCurrent: () => true } });
  await started.promise;
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner), draftOwner);
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner, "unknown"), null);
  ready.resolve([]); await showing;
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner), draftOwner);
  f.host.hide(f.owner);
  assert.equal(f.host.getWorkspaceFolderSelectionOwner(f.owner), null);
});

test("the pinned remote-authority folder producer preserves percent signs and spaces for a current empty draft", async t => {
  let resolveNavigation;
  const f = await setup(t, { folderNavigationNext() { return new Promise(resolve => { resolveNavigation = resolve; }); } });
  const navigation = { ownerId: "stable-window", draftOwner: { session_id: "source-session", draft_id: "source-draft" }, isCurrent: () => true };
  await f.show("", { folderNavigation: navigation });
  const directory = path.join(path.dirname(f.workspaceB), "workspace folder 雪 %25 + #");
  await fs.mkdir(directory);
  const source = f.views[0], url = new URL(source.url);
  const uriPath = process.platform === "win32" ? "/" + directory.replaceAll("\\", "/") : directory;
  // Exact WorkspaceProvider.encodeWorkspacePath output for vscode-remote.
  const folder = `${url.origin}${url.pathname}?folder=${encodeURIComponent(uriPath).replaceAll("%2F", "/")}`;
  resolveNavigation({ sequence: 1, url: folder });
  await delay(25);
  assert.equal(f.owner.sent.length, 1);
  const request = f.owner.sent[0].payload;
  assert.equal(request.workspaceRoot, directory); assert.equal(request.sourceWorkspaceRoot, "");
  assert.deepEqual(request.draftOwner, navigation.draftOwner); assert.equal(request.requestOwner, undefined);
  assert.deepEqual(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), request);
  assert.equal(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
});

test("path-only navigation rejects external authorities, network paths, and a changed source URL", async t => {
  const queued = [];
  const f = await setup(t, { folderNavigationNext() { return new Promise(resolve => queued.push(resolve)); } });
  await f.show("", { folderNavigation: { ownerId: "stable-window",
    draftOwner: { session_id: "source-session", draft_id: "source-draft" }, isCurrent: () => true } });
  const source = f.views[0], original = new URL(source.url);
  const invalid = ["//example.invalid/workspace", "vscode-remote://other-authority/workspace", "file://foreign-host/workspace"];
  for (const [index, value] of invalid.entries()) {
    const target = new URL(original); target.search = ""; target.searchParams.set("folder", value);
    queued[index]({ sequence: index + 1, url: target.href }); await delay(25);
    assert.equal(f.owner.sent.length, 0);
    assert.ok(source.scripts.some(script => script.includes(`finish(${index + 1})`)));
  }
  const target = new URL(original); target.search = ""; target.searchParams.set("folder", f.workspaceB);
  target.searchParams.append("folder", f.workspaceA);
  queued[3]({ sequence: 4, url: target.href }); await delay(25);
  assert.equal(f.owner.sent.length, 0);
  target.searchParams.delete("folder"); target.searchParams.set("folder", f.workspaceB);
  source.url = `${original.origin}/foreign-workbench`;
  queued[4]({ sequence: 5, url: target.href }); await delay(25);
  assert.equal(f.owner.sent.length, 0);
  assert.ok(source.scripts.some(script => script.includes("finish(5)")));
});

test("folder navigation rejects non-file URI and profile payload instead of silently admitting a local folder", async t => {
  const queued = [];
  const f = await setup(t, { folderNavigationNext() { return new Promise(resolve => queued.push(resolve)); } });
  const navigation = { ownerId: "stable-window",
    requestOwner: { session_id: "source-session", conversation_id: "source-task" }, isCurrent: () => true };
  await f.show(f.workspaceA, { folderNavigation: navigation });
  const source = f.views[0];
  const nonFileUrl = new URL(source.url);
  nonFileUrl.search = "";
  nonFileUrl.searchParams.set("folder", "https://example.invalid/workspace-b");
  queued[0]({ sequence: 1, url: nonFileUrl.href });
  await delay(25);
  assert.equal(f.owner.sent.length, 0);
  assert.ok(source.scripts.some(script => script.includes("finish(1)")));

  const profileUrl = new URL(source.url);
  profileUrl.search = "";
  profileUrl.searchParams.set("folder", pathToFileURL(f.workspaceB).href);
  profileUrl.searchParams.set("payload", JSON.stringify([["profile", "Dev"]]));
  queued[1]({ sequence: 2, url: profileUrl.href });
  await delay(25);
  assert.equal(f.owner.sent.length, 0);
  assert.ok(source.scripts.some(script => script.includes("finish(2)")));
  assert.equal(f.logs.filter(message => message.includes("does not identify a local directory")).length, 1);
  assert.ok(f.logs.some(message => message.includes("unsupported original URL options")));
});

test("a source navigation is discarded when its task owner changes before local canonicalization finishes", async t => {
  let resolveNavigation, current = true;
  const f = await setup(t, { folderNavigationNext() { return new Promise(resolve => { resolveNavigation = resolve; }); } });
  const navigation = { ownerId: "stable-window", requestOwner: { session_id: "source-session", conversation_id: "source-task" },
    isCurrent: () => current };
  await f.show(f.workspaceA, { folderNavigation: navigation });
  const folder = new URL(f.views[0].url); folder.search = ""; folder.searchParams.set("folder", pathToFileURL(f.workspaceB).href);
  resolveNavigation({ sequence: 1, url: folder.href });
  // Revoking the session synchronously cancels pending source requests before
  // an asynchronous realpath result can transfer workspace ownership.
  current = false;
  await delay(25);
  assert.equal(f.owner.sent.length, 0);
});

test("temporary zero-area occlusion preserves a pending empty-window navigation and its original source session", async t => {
  let resolveNavigation;
  const f = await setup(t, { folderNavigationNext() { return new Promise(resolve => { resolveNavigation = resolve; }); } });
  const navigation = { ownerId: "stable-window", requestOwner: { session_id: "source-session", conversation_id: "source-task" },
    isCurrent: () => true };
  await f.show("", { folderNavigation: navigation });
  const source = f.views[0], before = f.host.getState(f.owner);
  const folder = new URL(source.url); folder.search = ""; folder.searchParams.set("folder", pathToFileURL(f.workspaceB).href);
  resolveNavigation({ sequence: 1, url: folder.href });
  await delay(25);
  const request = f.owner.sent[0].payload;
  assert.equal(request.sourceWorkspaceRoot, "");
  f.host.resize(f.owner, { ...bounds, width: 0, height: 0 });
  assert.equal(f.host.getState(f.owner).visible, false);
  assert.equal(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  assert.equal(source.webContents.isDestroyed(), false);
  f.host.resize(f.owner, bounds);
  assert.equal(f.host.getState(f.owner).serverPid, before.serverPid);
  assert.equal(f.host.getState(f.owner).visible, true);
  assert.deepEqual(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), request);
  f.host.resize(f.owner, { ...bounds, width: 0, height: 0 });
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
  assert.equal(f.views.length, 1); assert.equal(f.processes.length, 1);
});

test("source close veto checks hidden original workspaces without closing or changing their working copies", async t => {
  let allowed = false;
  const f = await setup(t, { executeJavaScript(_view, script) {
    assert.match(script, /_minicode\.checkWindowClose/);
    return allowed;
  } });
  assert.equal(f.host.checkWindowClose(f.owner), true);
  await f.show();
  const contents = f.views[0].webContents;
  f.host.hide(f.owner);
  assert.equal(await f.host.checkWindowClose(f.owner), false);
  assert.equal(contents.isDestroyed(), false);
  assert.equal(f.host.getState(f.owner).status, "ready");
  assert.equal(f.host.getState(f.owner).visible, false);
  allowed = true;
  assert.equal(await f.host.checkWindowClose(f.owner), true);
  assert.equal(contents.isDestroyed(), false);
  assert.equal(f.views[0].scripts.filter(script => script.includes("_minicode.checkWindowClose")).length, 2);
});

test("concurrent closes share only their pending original check and the next attempt checks fresh state", async t => {
  let wait = deferred();
  const f = await setup(t, { executeJavaScript() { return wait.promise; } });
  await f.show();
  const first = f.host.checkWindowClose(f.owner), second = f.host.checkWindowClose(f.owner);
  assert.equal(first, second);
  wait.resolve(true);
  assert.equal(await first, true);
  assert.equal(f.views[0].scripts.filter(script => script.includes("_minicode.checkWindowClose")).length, 1);
  wait = deferred();
  const next = f.host.checkWindowClose(f.owner);
  assert.notEqual(next, first);
  wait.resolve(false);
  assert.equal(await next, false);
  assert.equal(f.views[0].webContents.isDestroyed(), false);
  assert.equal(f.views[0].scripts.filter(script => script.includes("_minicode.checkWindowClose")).length, 2);
});

test("app quit waits for a hidden workspace veto in a second Code window before closing the first", async t => {
  const veto = deferred(), entered = deferred();
  let checks = 0;
  const f = await setup(t, { executeJavaScript(view, script) {
    if (view !== f.views[1] || !script.includes("_minicode.checkWindowClose")) return true;
    assert.doesNotMatch(script, /commitOriginalState/);
    entered.resolve();
    return ++checks === 1 ? veto.promise : true;
  } });
  await f.show();
  const peer = f.newOwner();
  for (const workspaceRoot of [f.workspaceA, f.workspaceB]) {
    await f.host.show(peer, { workspaceRoot, bounds, windowKey: "other-window" });
  }
  const main = await fs.readFile(path.join(desktopRoot, "main.js"), "utf8");
  const callback = main.slice(main.indexOf("  onBeforeMainWindowClose:"), main.indexOf("  onPrimaryWindowClosing:"));
  const check = runInNewContext("({" + callback + "}).onBeforeMainWindowClose", { vscodeWorkbenchHost: f.host });
  assert.equal(await check(f.owner, { quitClose: false }), true);
  assert.equal(checks, 0);
  const quit = check(f.owner, { quitClose: true });
  assert.equal(await Promise.race([entered.promise.then(() => "pending"), quit]), "pending");
  veto.resolve(false);
  assert.equal(await quit, false);
  assert.deepEqual(f.views.map(view => view.visible), [true, false, true]);
  assert.ok(f.views.every(view => !view.webContents.isDestroyed()));
  assert.equal(await check(f.owner, { quitClose: true }), true);
  assert.equal(checks, 2);
});

test("a stalled hidden workspace expires its close preflight and its late approval cannot authorize a retry", async t => {
  const stale = deferred(), retry = deferred();
  let checks = 0;
  const f = await setup(t, { executeJavaScript(view, script) {
    if (view !== f.views[0] || !script.includes("_minicode.checkWindowClose")) return true;
    return ++checks === 1 ? stale.promise : retry.promise;
  } });
  await f.show(f.workspaceA); await f.show(f.workspaceB);
  const hidden = f.views[0].webContents;
  const listeners = () => ["destroyed", "did-navigate"].map(name => hidden.listenerCount(name));
  const initial = listeners();
  const first = f.host.checkWindowClose(f.owner);
  assert.equal(f.host.checkWindowClose(f.owner), first);
  const watchdog = setTimeout(() => stale.resolve(true), 5500);
  try { await assert.rejects(first, /did not acknowledge/); }
  finally { clearTimeout(watchdog); }
  assert.deepEqual(listeners(), initial);
  const second = f.host.checkWindowClose(f.owner);
  stale.resolve(true); retry.resolve(false);
  assert.equal(await second, false);
  assert.equal(checks, 2);
  assert.deepEqual(listeners(), initial);
  assert.equal(hidden.isDestroyed(), false);
  assert.equal(f.host.getState(f.owner).workspaceRoot, f.workspaceB);
});

test("an unavailable original close consumer fails closed and leaves the source view alive", async t => {
  const f = await setup(t, { executeJavaScript() { throw new Error("source command unavailable"); } });
  await f.show();
  await assert.rejects(f.host.checkWindowClose(f.owner), /original Code draft recovery consumer/);
  assert.equal(f.views[0].webContents.isDestroyed(), false);
  assert.equal(f.host.getState(f.owner).status, "ready");
});

test("the committed source close observes its real veto and leaves the ready source alive", async t => {
  const f = await setup(t, { executeJavaScript() { return true; }, close(view, options) {
    if (!options.waitForBeforeUnload) { view.webContents.destroy(); return; }
    assert.equal(options.waitForBeforeUnload, true);
    view.webContents.emit("will-prevent-unload", { preventDefault() { assert.fail("the original veto must not be overridden"); } });
  } });
  await f.show();
  assert.equal(await f.host.checkWindowClose(f.owner), true);
  assert.equal(await f.host.closeWindowSources(f.owner), false);
  assert.equal(f.views[0].webContents.isDestroyed(), false);
  assert.equal(f.host.getState(f.owner).status, "ready");
});

// The host reads the next navigation only after delivering or cancelling the
// previous one. Wait for that acknowledgement even when no IPC is expected.
function nextRestoredNavigation(view) {
  view.consumed?.resolve();
  const next = deferred();
  view.navigate = (params, options = {}) => {
    const target = new URL(view.url);
    target.search = new URLSearchParams(params).toString();
    view.consumed = deferred();
    view.sequence = (view.sequence ?? 0) + 1;
    next.resolve({ sequence: view.sequence, url: target.href, ...options });
    return view.consumed.promise;
  };
  return next.promise;
}

test("a later source veto preserves it and reopens an already closed active workspace with the same original profile and receipt metadata", async t => {
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation,
    executeJavaScript() { return true; }, close(view, options) {
      if (options.waitForBeforeUnload && view === f.views[1]) view.webContents.emit("will-prevent-unload", {});
      else view.webContents.destroy();
    } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const original = await f.recordFor(f.processes[0]);
  await f.show(f.workspaceB);
  const migration = draftAdmission(f.workspaceA);
  const folderNavigation = { ownerId: migration.ownerId, requestOwner: migration.requestOwner, isCurrent: () => true };
  await f.show(f.workspaceA, { migration, folderNavigation });
  assert.equal(await f.host.closeWindowSources(f.owner), false);
  assert.equal(f.views[0].webContents.isDestroyed(), true);
  assert.equal(f.views[1].webContents.isDestroyed(), false);
  assert.equal(f.host.getState(f.owner).status, "closed");
  await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(f.host.getState(f.owner).status, "ready");
  assert.equal(f.host.getState(f.owner).workspaceRoot, f.workspaceA);
  assert.equal(f.views.length, 3);
  const restored = await f.recordFor(f.processes[2]);
  const argument = (record, key) => record.args[record.args.indexOf(key) + 1];
  assert.equal(argument(restored, "--server-data-dir"), argument(original, "--server-data-dir"));
  assert.equal(argument(restored, "--port"), argument(original, "--port"));
  assert.notEqual(restored.pid, original.pid);
  assertDead(original.pid);
  const payload = JSON.parse(new URL(f.views[2].url).searchParams.get("payload")).minicodeLegacyDraftRecovery;
  assert.equal(payload.candidates[0].allowFirstApply, false);
  assert.equal(payload.candidates[0].attemptId, "source-attempt");
  assert.equal(f.views[1].webContents.isDestroyed(), false);
  await f.views[2].navigate({ ew: "true" });
  assert.equal(f.owner.sent.length, 1);
  const request = f.owner.sent[0].payload;
  assert.equal(request.serverPid, restored.pid);
  assert.deepEqual(request.requestOwner, migration.requestOwner);
  assert.deepEqual(await f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), request);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
});

test("a cancelled close restores empty draft folder navigation once without replaying the old request", async t => {
  const f = await setup(t, { folderNavigationNext: nextRestoredNavigation,
    executeJavaScript(view, script) { return !(view === f.views[1] && script.includes('"commitOriginalState":true')); } });
  let current = true;
  const folderNavigation = { ownerId: "stable-window", draftOwner: { session_id: "session", draft_id: "empty-draft" }, isCurrent: () => current };
  await f.show(""); await f.show(f.workspaceA); await f.show("", { folderNavigation });
  const folder = pathToFileURL(f.workspaceB).href;
  await f.views[0].navigate({ folder });
  const old = f.owner.sent[0].payload;
  assert.equal(await f.host.closeWindowSources(f.owner), false);
  await Promise.all([f.host.restoreAfterCloseCancelled(f.owner), f.host.restoreAfterCloseCancelled(f.owner)]);
  assert.equal(f.views.length, 3);
  assert.equal(new URL(f.views[2].url).origin, new URL(f.views[0].url).origin);
  assert.equal(f.host.claimWorkspaceFolderRequest(f.owner, old.requestId), null);
  await f.views[2].navigate({ folder });
  assert.equal(f.owner.sent.length, 2);
  const request = f.owner.sent[1].payload;
  assert.notEqual(request.requestId, old.requestId);
  assert.notEqual(request.serverPid, old.serverPid);
  assert.equal(request.workspaceRoot, f.workspaceB);
  assert.deepEqual(request.draftOwner, folderNavigation.draftOwner);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, old.requestId), false);
  current = false;
  assert.equal(f.host.claimWorkspaceFolderRequest(f.owner, request.requestId), null);
  assert.equal(await f.host.finishWorkspaceFolderRequest(f.owner, request.requestId), true);
});

test("a cancelled close leaves a revoked folder owner closed until the current owner requests a new view", async t => {
  const f = await setup(t, { executeJavaScript() { return true; } });
  let current = true;
  const folderNavigation = { ownerId: "stable-window", requestOwner: { session_id: "session", conversation_id: "old" }, isCurrent: () => current };
  await f.show(f.workspaceA, { folderNavigation });
  assert.equal(await f.host.closeWindowSources(f.owner), true);
  current = false;
  await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(f.views.length, 1);
  assert.equal(f.host.getState(f.owner).status, "closed");
  assert.equal((await f.show(f.workspaceB)).workspaceRoot, f.workspaceB);
});

test("a cancelled close can retry the same profile after owner validation fails", async t => {
  const f = await setup(t, { executeJavaScript() { return true; } });
  let available = true;
  const folderNavigation = { ownerId: "stable-window", draftOwner: { session_id: "session", draft_id: "draft" },
    isCurrent() { if (!available) throw new Error("Window record unavailable"); return true; } };
  await f.show("", { folderNavigation });
  assert.equal(await f.host.closeWindowSources(f.owner), true);
  available = false;
  await assert.rejects(f.host.restoreAfterCloseCancelled(f.owner), /Window record unavailable/);
  assert.equal(f.host.getState(f.owner).status, "closed");
  assert.equal(f.views.length, 1);
  available = true;
  await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(f.host.getState(f.owner).status, "ready");
  assert.equal(f.views.length, 2);
  assert.equal(new URL(f.views[1].url).origin, new URL(f.views[0].url).origin);
});

test("a cancelled close superseded during startup cannot send a folder request for the former draft", async t => {
  const started = deferred(), resume = deferred();
  const f = await setup(t, { executeJavaScript() { return true; },
    folderNavigationNext: nextRestoredNavigation,
    startupFacade(view) { if (view === f.views[1]) { started.resolve(); return resume.promise; } } });
  const folderNavigation = { ownerId: "stable-window", draftOwner: { session_id: "session", draft_id: "draft" }, isCurrent: () => true };
  await f.show("", { folderNavigation });
  assert.equal(await f.host.closeWindowSources(f.owner), true);
  const restoring = f.host.restoreAfterCloseCancelled(f.owner);
  await started.promise;
  const selected = await f.show(f.workspaceB);
  resume.resolve([]);
  await restoring;
  assert.equal(f.host.getState(f.owner).serverPid, selected.serverPid);
  await f.views[1].navigate({ folder: pathToFileURL(f.workspaceA).href });
  assert.equal(f.owner.sent.length, 0);
  assert.ok(f.views[1].scripts.some(script => script.includes("finish(1)")));
});

test("a source that does not acknowledge real unload times out without destroying its view or forcing backup bypass", async t => {
  const f = await setup(t, { executeJavaScript() { return true; }, close(_view, options) {
    if (!options.waitForBeforeUnload) _view.webContents.destroy();
  } });
  await f.show();
  await assert.rejects(f.host.closeWindowSources(f.owner), /original Code window did not acknowledge/);
  assert.equal(f.views[0].webContents.isDestroyed(), false);
  assert.equal(f.host.getState(f.owner).status, "ready");
});

test("the exact late original close after timeout recovers the visible owner without reissuing its pending close", async t => {
  let finishOriginalClose, closeRequests = 0;
  const f = await setup(t, { executeJavaScript() { return true; }, close(view, options) {
    if (!options.waitForBeforeUnload) { view.webContents.destroy(); return; }
    closeRequests += 1; finishOriginalClose = () => view.webContents.destroy();
  } });
  await f.show();const originalPid = f.host.getState(f.owner).serverPid;
  await assert.rejects(f.host.closeWindowSources(f.owner), /original Code window did not acknowledge/);
  assert.equal(await f.host.closeWindowSources(f.owner), false);
  assert.equal(closeRequests, 1);assert.equal(f.views[0].webContents.isDestroyed(), false);
  finishOriginalClose();assert.equal(f.host.getState(f.owner).status, "starting");
  for (let i = 0; i < 400 && !(f.views.length === 2 && f.host.getState(f.owner).status === "ready"); i++) await delay(10);
  assert.equal(f.host.getState(f.owner).status, "ready");assert.equal(f.host.getState(f.owner).visible, true);
  assert.equal(f.views.length, 2);assert.notEqual(f.host.getState(f.owner).serverPid, originalPid);
  assertDead(originalPid);
});

test("a pending original close cannot turn a server failure and forced view cleanup into a normal event-stream acknowledgement", async t => {
  let events = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    return script.includes("_minicode.legacyDraftState") ? { events } : true;
  }, close(view, options) { if (!options.waitForBeforeUnload) view.webContents.destroy(); } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const event = sourceEvent(f.host.getState(f.owner));events = [event];await f.host.getMigrationState(f.owner);
  const closing = f.host.closeWindowSources(f.owner);
  const exited = new Promise(resolve => f.processes[0].once("exit", resolve));
  f.processes[0].kill("SIGTERM");await exited;
  assert.equal(await closing, false);
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  assert.equal(await f.host.ackMigrationEvents(f.owner, [event]), false);
});

test("a later source veto leaves a previously hidden closed workspace hidden until its existing owner shows it", async t => {
  const f = await setup(t, { executeJavaScript() { return true; }, close(view, options) {
    if (options.waitForBeforeUnload && view === f.views[1]) view.webContents.emit("will-prevent-unload", {});
    else view.webContents.destroy();
  } });
  await f.show(f.workspaceA);
  await f.show(f.workspaceB);
  await f.show(f.workspaceA);
  f.host.hide(f.owner);
  assert.equal(await f.host.closeWindowSources(f.owner), false);
  assert.equal(f.views[0].webContents.isDestroyed(), true);
  assert.equal(f.views[1].webContents.isDestroyed(), false);
  await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(f.views.length, 2);
  assert.equal(f.host.getState(f.owner).status, "closed");
  assert.equal(f.host.getState(f.owner).visible, false);
  assert.equal(f.host.getActiveWebContents(f.owner), null);
  await f.show(f.workspaceA);
  assert.equal(f.views.length, 3);
  assert.equal(f.host.getState(f.owner).status, "ready");
  assert.equal(f.host.getState(f.owner).visible, true);
});


test("an original metadata read interrupted by normal source close returns no stale events while a stable ready consumer error still fails", async t => {
  let rejectRead;
  const reading = new Promise((_resolve, reject) => { rejectRead = reject; });
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_minicode.legacyDraftState")) return reading;
    return true;
  } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const state = f.host.getMigrationState(f.owner);
  assert.equal(await f.host.closeWindowSources(f.owner), true);
  rejectRead(new Error("Original source renderer closed"));
  assert.deepEqual(await state, []);
  assert.equal(f.host.getState(f.owner).status, "closed");
  await f.host.restoreAfterCloseCancelled(f.owner);
  await assert.rejects(f.host.getMigrationState(f.owner), /original Code draft recovery consumer/);
  assert.equal(f.host.getState(f.owner).status, "ready");
});

test("actual original contents destruction ends an otherwise unresolved metadata read without replacing its live consumer result", async t => {
  const f = await setup(t, { executeJavaScript(_view, script) {
    return script.includes("_minicode.legacyDraftState") ? new Promise(() => {}) : true;
  } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const reading = f.host.getMigrationState(f.owner);
  assert.equal(await f.host.closeWindowSources(f.owner), true);
  assert.deepEqual(await reading, []);
  await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(f.host.getState(f.owner).status, "ready");
});

test("a crashed source renderer with a real close pending is not a normally ended migration stream", async t => {
  let events = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    return script.includes("_minicode.legacyDraftState") ? { events } : true;
  }, close(view, options) { if (!options.waitForBeforeUnload) view.webContents.destroy(); } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const event = sourceEvent(f.host.getState(f.owner)); events = [event];await f.host.getMigrationState(f.owner);
  const closing = f.host.closeWindowSources(f.owner);
  f.views[0].webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(await closing, false);
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  assert.equal(await f.host.ackMigrationEvents(f.owner, [event]), false);
});


function sourceEvent(state) {
  const scope = state.migrationScope, candidate = scope.candidates[0];
  return { id: "source-event", windowKey: scope.windowKey, workspaceRoot: scope.workspaceRoot, epoch: scope.epoch,
    path: candidate.path, legacyPath: candidate.legacyPath, attemptId: candidate.attemptId,
    fingerprint: candidate.fingerprint, state: "owned", producer: "original-bulk-text-edit" };
}

test("an admitted receipt acknowledgement interrupted by actual normal source destruction finishes only that old stream", async t => {
  let rejectAck, event;
  const waiting = new Promise((_resolve, reject) => { rejectAck = reject; });
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_minicode.legacyDraftState")) return { events: [event] };
    return script.includes("_minicode.ackLegacyDraftEvents") ? waiting : true;
  } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  event = sourceEvent(f.host.getState(f.owner));
  assert.deepEqual(await f.host.getMigrationState(f.owner), [event]);
  const ack = f.host.ackMigrationEvents(f.owner, [event]);
  assert.equal(await f.host.closeWindowSources(f.owner), true);
  rejectAck(new Error("Original source was destroyed during acknowledgement"));
  assert.equal(await ack, true);
  await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [event]), false, "the ended stream cannot acknowledge the same observed event twice");
  assert.equal(f.views[1].scripts.filter(script => script.includes("_minicode.ackLegacyDraftEvents")).length, 0);
});

test("normal source scope identities survive repeated profile reopening while current and foreign acknowledgements still need the original consumer", async t => {
  let events = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_minicode.legacyDraftState")) return { events };
    return !script.includes("_minicode.ackLegacyDraftEvents");
  } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const first = sourceEvent(f.host.getState(f.owner));events = [first];
  await f.host.getMigrationState(f.owner);
  await f.host.closeWindowSources(f.owner);await f.host.restoreAfterCloseCancelled(f.owner);
  const second = sourceEvent(f.host.getState(f.owner));events = [second];
  await f.host.getMigrationState(f.owner);
  await f.host.closeWindowSources(f.owner);await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [first]), true);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [second]), true);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [{ ...first, id: "fabricated-event" }]), false);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [{ ...first, producer: "fabricated-producer" }]), false);
  for (const patch of [{ windowKey: "foreign" }, { workspaceRoot: f.workspaceB }, { path: path.join(f.workspaceA, "foreign.txt") },
    { legacyPath: "foreign.txt" }, { attemptId: "other-attempt" }, { fingerprint: "b".repeat(64) }]) {
    assert.equal(await f.host.ackMigrationEvents(f.owner, [{ ...first, ...patch }]), false);
  }
  const current = sourceEvent(f.host.getState(f.owner));
  assert.equal(await f.host.ackMigrationEvents(f.owner, [current]), false);
  assert.equal(f.views[2].scripts.filter(script => script.includes("_minicode.ackLegacyDraftEvents")).length, 1);
});

test("explicit false and stable acknowledgement errors before normal close do not turn into successful old-stream acknowledgements", async t => {
  let stableError = false, events = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_minicode.legacyDraftState")) return { events };
    if (!script.includes("_minicode.ackLegacyDraftEvents")) return true;
    if (stableError) throw new Error("Stable original acknowledgement failure");
    return false;
  } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const first = sourceEvent(f.host.getState(f.owner));
  events = [first]; await f.host.getMigrationState(f.owner);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [first]), false);
  stableError = true;
  const other = { ...first, id: "other-source-event" };
  events = [other]; await f.host.getMigrationState(f.owner);
  await assert.rejects(f.host.ackMigrationEvents(f.owner, [other]), /original Code draft recovery consumer/);
  await f.host.closeWindowSources(f.owner);await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [first]), false);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [other]), false);
  const current = sourceEvent(f.host.getState(f.owner));
  await assert.rejects(f.host.ackMigrationEvents(f.owner, [current]), /original Code draft recovery consumer/);
});

test("an event emitted by a failed source cannot end through its successor's normal close", async t => {
  let events = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_minicode.legacyDraftState")) return { events };
    return true;
  } });
  f.runtime.migrationReady = true;
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const failedEvent = sourceEvent(f.host.getState(f.owner)); events = [failedEvent];
  await f.host.getMigrationState(f.owner);
  const exited = new Promise(resolve => f.processes[0].once("exit", resolve));
  f.processes[0].kill("SIGTERM"); await exited;
  assert.equal(f.host.getState(f.owner).status, "failed");
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA) });
  const normalEvent = sourceEvent(f.host.getState(f.owner)); events = [normalEvent];
  await f.host.getMigrationState(f.owner);
  assert.equal(await f.host.closeWindowSources(f.owner), true);
  await f.host.restoreAfterCloseCancelled(f.owner);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [failedEvent]), false);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [normalEvent]), true);
  assert.equal(f.views[2].scripts.filter(script => script.includes("_minicode.ackLegacyDraftEvents")).length, 0);
});

function draftAdmission(workspace) {
  return { ownerId: "stable-window", requestOwner: { session_id: "source-session", conversation_id: "source-task" }, candidates: [
    { path: path.join(workspace, "notes.txt"), legacyPath: "notes.txt", attemptId: "source-attempt", fingerprint: "a".repeat(64), allowFirstApply: true, receiptState: "reserved" },
  ] };
}

// This fixture is deliberately a real loopback process, not a substitute for
// source-workbench acceptance. It verifies the host's process/HTTP contract.
const serverFixture = `
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const data = arg('--server-data-dir');
const token = fs.readFileSync(arg('--connection-token-file'), 'utf8');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixture.json'), 'utf8'));
const descendant = spawn(process.execPath, ['-e', (config.ignoreDescendantTerm ? 'process.on("SIGTERM", () => {});' : '') + 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(path.join(data, 'fixture-record.json'), JSON.stringify({
  args, pid: process.pid, descendant: descendant.pid, env: {
    VSCODE_DEV: process.env.VSCODE_DEV, NODE_ENV: process.env.NODE_ENV,
    VSCODE_PARENT_PID: process.env.VSCODE_PARENT_PID, VSCODE_ESM_ENTRYPOINT: process.env.VSCODE_ESM_ENTRYPOINT,
    ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE, NODE_OPTIONS: process.env.NODE_OPTIONS,
  },
}));
const server = http.createServer((request, response) => {
  response.writeHead(new URL(request.url, 'http://127.0.0.1').searchParams.get('tkn') === token ? 200 : 403);
  response.end('fixture workbench');
});
server.on('error', error => { process.stderr.write(error.code); process.exit(1); });
setTimeout(() => server.listen(Number(arg('--port')), arg('--host'), () => {
  process.stdout.write('Web UI available at http://localhost:' + server.address().port + '?tkn=' + token + '\\n');
}), config.startupDelay || 0);
`;

async function setup(t, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "minicode-source-host-")));
  const sourceRoot = path.join(root, "source");
  const stateRoot = path.join(root, "state");
  const workspaceA = path.join(root, "workspace-a");
  const workspaceB = path.join(root, "workspace-b");
  await Promise.all([fs.mkdir(path.join(sourceRoot, "out"), { recursive: true }),
    fs.mkdir(workspaceA), fs.mkdir(workspaceB)]);
  await fs.writeFile(path.join(sourceRoot, "out", "server-main.js"), serverFixture);
  // The loopback fixture is not the original bootstrap. Prepared-runtime
  // evidence separately verifies its actual parent-death/port lifecycle.
  await fs.writeFile(path.join(sourceRoot, "out", "bootstrap-fork.js"), "require('./' + process.env.VSCODE_ESM_ENTRYPOINT + '.js');\n");
  await fs.writeFile(path.join(sourceRoot, "fixture.json"), JSON.stringify(options.fixture || {}));
  const views = [], processes = [], hosts = [], owners = [], logs = [];
  class WebContentsView {
    constructor(config) {
      this.config = config;
      this.visible = false;
      this.webContents = new EventEmitter();
      const contents = this.webContents;
      this.zoomChanges = [];
      contents.getZoomFactor = () => this.zoomChanges.at(-1) ?? config.webPreferences.zoomFactor ?? 1;
      contents.setZoomFactor = factor => this.zoomChanges.push(factor);
      contents.session = { protocol: { handle() {}, unhandle() {} }, webRequest: { onBeforeRequest() {} } };
      this.webContents.destroyed = false;
      this.webContents.isDestroyed = () => contents.destroyed;
      this.webContents.getURL = () => this.url;
      this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
      this.webContents.loadURL = async url => {
        this.url = url;
        const response = await fetch(url);
        assert.equal(response.status, 200);
        await response.text();
        if (options.afterLoad) await options.afterLoad(this, processes);
      };
      this.scripts = [];
      this.webContents.executeJavaScript = async script => {
        this.scripts.push(script);
        if (script.includes("source.env.retrievePerformanceMarks")) return options.startupFacade?.(this, script) ?? [];
        if (script.includes("async function installSourceChrome")) return options.chromeInstall?.(this, script) ?? null;
        if (script === "window.__minicodeSourceChrome?.drain()") return options.chromeDrain?.(this, script);
        if (script === "window.__minicodeSourceChrome?.next()") return options.chromeNext?.(this, script);
        if (script.startsWith("window.__minicodeSourceChrome?.update(")) return options.chromeUpdate?.(this, script);
        if (script.includes("__minicodeFileWrites")) return options.sourceFileWrites?.(this, script);
        if (script.includes("Navigation API unavailable")) return options.folderNavigationInstall?.(this, script) ?? (() => {
          const url = new URL(this.url); return { origin: url.origin, pathname: url.pathname, remoteAuthority: url.host };
        })();
        if (script.includes("].next()")) return options.folderNavigationNext?.(this, script) ?? new Promise(() => {});
        return options.executeJavaScript?.(this, script);
      };
      this.webContents.close = closeOptions => options.close ? options.close(this, closeOptions) : contents.destroy();
      this.webContents.destroy = () => {
        contents.destroyed = true;
        if (options.releaseContentsOnDestroy) this.webContents = undefined;
        contents.emit("destroyed");
      };
      this.webContents.focus = () => { this.focused = true; this.focusCalls = (this.focusCalls || 0) + 1; contents.emit("focus"); };
      views.push(this);
    }
    setVisible(value) {
      if (!value && !("boundsAtFirstHide" in this)) this.boundsAtFirstHide = this.bounds;
      this.visible = value;
    }
    setBounds(value) { this.bounds = value; }
  }
  const runtime = { sourceRoot, nodeExecutable: process.execPath };
  function newOwner() {
    const owner = new EventEmitter();
    owner.destroyed = false;
    owner.isDestroyed = () => owner.destroyed;
    owner.children = new Set();
    owner.webContents = new EventEmitter();
    owner.webContents.isDestroyed = () => owner.destroyed;
    owner.webContents.send = (channel, payload) => owner.sent.push({ channel, payload });
    owner.sent = [];
    owner.contentView = { addChildView: view => owner.children.add(view), removeChildView: view => owner.children.delete(view) };
    owners.push(owner);
    return owner;
  }
  function newHost(overrides = {}) {
    const host = createVSCodeWorkbenchHost({ WebContentsView, getRuntime: () => runtime,
      getStateRoot: () => stateRoot, shutdownTimeoutMs: 35, startupTimeoutMs: 5000,
      log: message => logs.push(message), spawn: (...args) => {
        const child = spawn(...args); processes.push(child); return child;
      }, ...overrides });
    hosts.push(host);
    return host;
  }
  t.after(async () => {
    await Promise.all(hosts.flatMap(host => owners.map(owner => host.dispose(owner))));
    await fs.rm(root, { recursive: true, force: true });
  });
  const host = newHost(options.host);
  const owner = newOwner();
  const show = (workspaceRoot = workspaceA, extra = {}) => host.show(owner, { workspaceRoot, bounds, windowKey: "stable-window", ...extra });
  const recordFor = async child => {
    const args = child.spawnargs;
    return JSON.parse(await fs.readFile(path.join(args[args.indexOf("--server-data-dir") + 1], "fixture-record.json"), "utf8"));
  };
  return { root, runtime, stateRoot, workspaceA, workspaceB, host, owner, views, processes, logs, show, newHost, newOwner, recordFor };
}

test("the original layout measures the latest native bounds before startup without showing or focusing the view", async t => {
  const preparing = deferred(), start = deferred(), loading = deferred(), loaded = deferred();
  const initial = { x: 0, y: 0, width: 0, height: 0 };
  const f = await setup(t, { host: { getRuntime: async () => {
    preparing.resolve(); await start.promise; return f.runtime;
  } }, afterLoad: async view => { loading.resolve(view); await loaded.promise; } });
  const showing = f.show(f.workspaceA, { bounds: initial });
  await preparing.promise;
  f.host.resize(f.owner, bounds);
  start.resolve();
  const view = await loading.promise;
  try {
    assert.deepEqual(view.boundsAtFirstHide, bounds, "Electron defers resizes of hidden views");
    assert.equal(view.visible, false);
    f.host.resize(f.owner, { ...bounds, width: 760 });
    f.host.resize(f.owner, { ...bounds, presentation: { id: "expired", epoch: 1 } });
    assert.equal(view.visible, false);
    assert.equal(view.focusCalls, undefined);
  } finally {
    loaded.resolve(); await showing;
  }
  assert.equal(view.visible, true);
  assert.equal(view.bounds.width, 760);
});

test("an occluded empty Code window measures the latest startup viewport without revealing it", async t => {
  const preparing = deferred(), start = deferred();
  const hidden = { x: 4, y: 35, width: 0, height: 0 };
  const startupBounds = { x: 0, y: 0, width: 1140, height: 900 };
  const f = await setup(t, { host: { getRuntime: async () => {
    preparing.resolve(); await start.promise; return f.runtime;
  } } });
  const showing = f.show("", { bounds: { ...hidden, startupBounds: bounds } });
  await preparing.promise;
  f.host.resize(f.owner, { ...hidden, startupBounds: { ...startupBounds, integrated: bounds } });
  start.resolve();
  const state = await showing, [view] = f.views;
  assert.deepEqual(view.boundsAtFirstHide, startupBounds);
  assert.equal(state.visible, false);
  assert.equal(view.visible, false);
  assert.equal(view.focusCalls, undefined);
  assert.deepEqual(view.bounds, hidden);
  f.host.resize(f.owner, { ...bounds, startupBounds });
  assert.deepEqual(view.bounds, bounds);
  assert.equal(view.visible, true);
  await assert.rejects(f.show("", { bounds: { ...hidden, startupBounds: { ...startupBounds, width: NaN } } }), /finite/);
});

test("only prepared macOS chrome measures the full frame without the fallback header", { skip: process.platform !== "darwin" }, async t => {
  const chrome = { height: 35 };
  const f = await setup(t, { chromeInstall: () => chrome, chromeUpdate: () => chrome, chromeNext: () => new Promise(() => {}) });
  f.runtime.chromeReady = true;
  const integrated = { x: 0, y: 0, width: 1140, height: 900 };
  await f.show("", { bounds: { ...bounds, startupBounds: { ...bounds, integrated } } });
  assert.deepEqual(f.views[0].boundsAtFirstHide, integrated);
  assert.deepEqual(f.views[0].bounds, bounds);
});

test("Code inherits the window zoom at creation and resynchronizes only the current view on resize and reuse", async t => {
  let factor = 1.2;
  const f = await setup(t, { afterLoad() { factor = 1.1; } });
  f.owner.webContents.getZoomFactor = () => factor;
  const first = await f.show();
  const [view] = f.views;
  assert.equal(view.config.webPreferences.zoomFactor, 1.2);
  assert.deepEqual(view.zoomChanges, [1.1], "the window changed while the source was loading");
  factor = 0.9;
  f.host.resize(f.owner, { ...bounds, presentation: { id: "expired", epoch: 1 } });
  assert.deepEqual(view.zoomChanges, [1.1]);
  f.host.resize(f.owner, { ...bounds, presentation: { id: first.presentationId, epoch: 2 } });
  f.host.resize(f.owner, bounds);
  assert.deepEqual(view.zoomChanges, [1.1, 0.9]);
  assert.deepEqual(view.bounds, bounds, "DIP bounds are already scaled by the parent");
  await f.show(f.workspaceB);
  factor = 1.2;
  f.host.resize(f.owner, bounds);
  assert.equal(f.views[1].webContents.getZoomFactor(), 1.2);
  f.host.hide(f.owner);
  factor = 1;
  f.host.resize(f.owner, bounds);
  assert.deepEqual(view.zoomChanges, [1.1, 0.9]);
  assert.equal((await f.show()).serverPid, first.serverPid);
  assert.deepEqual(view.zoomChanges, [1.1, 0.9, 1]);
  assert.equal(f.views[1].webContents.getZoomFactor(), 1.2);
});

test("window zoom republishes unchanged source metrics once, regardless of shell and resize order", { skip: process.platform !== "darwin" }, async t => {
  const floatingChat = { gap: 4, outer: 4, top: 0, bottom: 32, stroke: 1, color: "#555", radius: 8, compact: false };
  const chrome = { height: 35, sourceMinimumWidth: 438, sourceRevision: 1, floatingChat };
  const state = { chatOpen: true, labels: { mode: "Switch mode", chat: "Chat" } };
  let factor = 1, presentation, titleHeight;
  const f = await setup(t, {
    host: { setTitlebarHeight(_win, height) { titleHeight = height; } },
    chromeInstall: () => chrome,
    chromeUpdate(_view, script) { return runInNewContext(script, { window: { __minicodeSourceChrome: { update(value) { presentation = value; return chrome; } } } }); },
  });
  f.runtime.chromeReady = true;
  f.owner.webContents.getZoomFactor = () => factor;
  const { serverPid, presentationId } = await f.show();
  for (const next of [1.1, 1.2, 1]) {
    factor = next;
    const resizeFirst = next === 1.2;
    if (resizeFirst) f.host.resize(f.owner, bounds);
    else await f.host.setShellState(f.owner, state);
    assert.equal(f.views[0].webContents.getZoomFactor(), next);
    assert.equal(titleHeight, chrome.height * next);
    if (resizeFirst) await f.host.setShellState(f.owner, state);
    else f.host.resize(f.owner, bounds);
    assert.equal(presentation.nativeInset, 82 / next);
    assert.deepEqual(f.owner.sent.splice(0), [{ channel: "minicode:vscodeWorkbench:chromeChanged", payload: {
      workspaceRoot: f.workspaceA, serverPid, presentationId,
      chrome: { ...chrome, height: chrome.height * next, sourceMinimumWidth: chrome.sourceMinimumWidth * next,
        floatingChat: { ...floatingChat, zoom: next } },
    } }]);
  }
  assert.deepEqual(f.views[0].zoomChanges, [1.1, 1.2, 1]);
});

test("source chrome retains startup presentation and drops actions from a hidden previous intent", { skip: process.platform !== "darwin" }, async t => {
  const chrome = { height: 35, titleBackground: "#f8f8fc", panelBackground: "#fff", foreground: "#222", border: "#ddd" };
  let presentation;
  const f = await setup(t, {
    chromeInstall() { return chrome; },
    chromeUpdate(_view, script) { return runInNewContext(script, { window: { __minicodeSourceChrome: { update(state) { presentation = state; return chrome; } } } }); },
    chromeDrain() { return { epoch: presentation.epoch, chrome, actions: [
      { kind: "mode", mode: "cowork", epoch: "expired" }, null,
      { kind: "arbitrary-command", epoch: presentation.epoch },
      { kind: "toggle-chat", epoch: presentation.epoch },
    ] }; },
  });
  f.runtime.chromeReady = true;
  await f.host.setShellState(f.owner, { chatOpen: false, labels: { mode: "切换工作模式", chat: "聊天" } });
  await f.show();
  assert.equal(f.host.getState(f.owner).chrome.height, 35);
  f.views[0].webContents.getZoomFactor = () => 1.25;
  assert.equal(f.host.getState(f.owner).chrome.height, 43.75, "source height crosses the embedder boundary in physical DIP");
  f.views[0].webContents.getZoomFactor = () => 1;
  assert.equal(presentation.chatOpen, false);
  assert.equal(presentation.labels.mode, "切换工作模式");
  const previousEpoch = presentation.epoch;
  assert.deepEqual((await f.host.getShellState(f.owner)).shellActions,
    [{ kind: "toggle-chat", workspaceRoot: f.workspaceA, serverPid: f.processes[0].pid, presentationId: previousEpoch }]);
  f.host.hide(f.owner);
  assert.deepEqual(await f.host.getShellState(f.owner), {});
  await f.show();
  assert.notEqual(presentation.epoch, previousEpoch);
  assert.equal(f.views.length, 1, "same source working copies remain mounted");
});

test("source shell clicks reach the current owner without waiting for the health poll", { skip: process.platform !== "darwin" }, async t => {
  let presentation, pending;
  const chrome = { height: 35 };
  const f = await setup(t, { chromeInstall: () => chrome,
    chromeUpdate(_view, script) { return runInNewContext(script, { window: { __minicodeSourceChrome: { update(state) { presentation = state; return chrome; } } } }); },
    chromeNext() { pending = deferred(); return pending.promise; } });
  f.runtime.chromeReady = true;
  await f.show();
  pending.resolve({ epoch: presentation.epoch, actions: [{ kind: "toggle-chat", epoch: presentation.epoch }] });
  await delay(0);
  assert.deepEqual(f.owner.sent, [{ channel: "minicode:vscodeWorkbench:shellAction",
    payload: { kind: "toggle-chat", workspaceRoot: f.workspaceA, serverPid: f.processes[0].pid, presentationId: presentation.epoch } }]);
  assert.equal(f.views[0].scripts.includes("window.__minicodeSourceChrome?.drain()"), false);
  const oldEpoch = presentation.epoch;
  f.host.hide(f.owner);
  await f.show();
  pending.resolve({ epoch: oldEpoch, actions: [{ kind: "mode", mode: "cowork", epoch: oldEpoch }] });
  await delay(0);
  assert.equal(f.owner.sent.length, 1, "queued clicks from an expired presentation cannot switch a later task");
});

test("live source chrome reaches the current presentation immediately, including temporary renderer occlusion", { skip: process.platform !== "darwin" }, async t => {
  let presentation, pending;
  const initial = { height: 35, theme: { type: "light", colors: { "--vscode-foreground": "#111" } } };
  const f = await setup(t, { chromeInstall: () => initial,
    chromeUpdate(_view, script) { return runInNewContext(script, { window: { __minicodeSourceChrome: { update(state) { presentation = state; return initial; } } } }); },
    chromeNext() { pending = deferred(); return pending.promise; } });
  f.runtime.chromeReady = true;
  await f.show();
  f.views[0].webContents.getZoomFactor = () => 1.25;
  const dark = { height: 35, sourceMinimumWidth: 438, theme: { type: "dark", colors: { "--vscode-foreground": "#eee" } } };
  pending.resolve({ epoch: presentation.epoch, chrome: dark });
  await delay(0);
  assert.deepEqual(f.owner.sent, [{ channel: "minicode:vscodeWorkbench:chromeChanged", payload: {
    workspaceRoot: f.workspaceA, serverPid: f.processes[0].pid, presentationId: presentation.epoch,
    chrome: { ...dark, height: 43.75, sourceMinimumWidth: 547.5 },
  } }]);
  assert.equal(f.host.getState(f.owner).chrome.sourceMinimumWidth, 547.5);
  assert.equal(f.views[0].scripts.includes("window.__minicodeSourceChrome?.drain()"), false);
  f.host.resize(f.owner, { ...bounds, width: 0, height: 0 });
  assert.equal(f.host.getState(f.owner).visible, false);
  const covered = { ...dark, height: 40 };
  pending.resolve({ epoch: presentation.epoch, chrome: covered });
  await delay(0);
  assert.equal(f.owner.sent.length, 2, "an open renderer menu retains its source theme owner");
  assert.equal(f.owner.sent[1].payload.chrome.height, 50);
  const expired = presentation.epoch;
  f.host.hide(f.owner);
  pending.resolve({ epoch: expired, chrome: initial });
  await delay(0);
  assert.equal(f.owner.sent.length, 2, "a true hide retires that source theme owner");
  await f.show();
  pending.resolve({ epoch: expired, chrome: dark });
  await delay(0);
  assert.equal(f.owner.sent.length, 2, "the same source process cannot deliver a previous presentation's theme");
  assert.equal(f.host.getState(f.owner).chrome.theme.type, "light");
});

for (const operation of ["drain", "update"]) {
  test(`an older source chrome ${operation} cannot repaint a newer stream snapshot within the same presentation`, { skip: process.platform !== "darwin" }, async t => {
    let presentation, next, block = false;
    const entered = deferred(), response = deferred();
    const initial = { height: 35, sourceRevision: 1, theme: { type: "light", colors: {} } };
    const f = await setup(t, { chromeInstall: () => initial,
      chromeUpdate(_view, script) { return runInNewContext(script, { window: { __minicodeSourceChrome: { update(state) {
        presentation = state;
        if (operation === "update" && block) { block = false; entered.resolve(); return response.promise; }
        return initial;
      } } } }); },
      chromeDrain() { entered.resolve(); return response.promise; },
      chromeNext() { next = deferred(); return next.promise; } });
    f.runtime.chromeReady = true;
    await f.show();
    block = true;
    const pending = operation === "drain" ? f.host.getShellState(f.owner)
      : f.host.setShellState(f.owner, { chatOpen: false, labels: { mode: "Mode", chat: "Chat" } });
    await entered.promise;
    const newer = { height: 35, sourceRevision: 3, theme: { type: "dark", colors: {} } };
    next.resolve({ epoch: presentation.epoch, chrome: newer });
    await delay(0);
    assert.equal(f.host.getState(f.owner).chrome.theme.type, "dark");
    const older = { height: 35, sourceRevision: 2, theme: { type: "light", colors: {} } };
    response.resolve(operation === "drain" ? { epoch: presentation.epoch, chrome: older, actions: [] } : older);
    await pending;
    assert.equal(f.host.getState(f.owner).chrome.theme.type, "dark");
    assert.equal(f.host.getState(f.owner).chrome.sourceRevision, 3);
  });

  test(`a late source chrome ${operation} cannot overwrite a successor presentation in the same retained source`, { skip: process.platform !== "darwin" }, async t => {
    let presentation, block = false;
    const entered = deferred(), response = deferred();
    const fresh = { height: 35, theme: { type: "dark", colors: {} } };
    const f = await setup(t, { chromeInstall: () => fresh,
      chromeUpdate(_view, script) { return runInNewContext(script, { window: { __minicodeSourceChrome: { update(state) {
        presentation = state;
        if (operation === "update" && block) { block = false; entered.resolve(); return response.promise; }
        return fresh;
      } } } }); },
      chromeDrain() { entered.resolve(); return response.promise; } });
    f.runtime.chromeReady = true;
    const original = await f.show();
    block = true;
    const pending = operation === "drain" ? f.host.getShellState(f.owner)
      : f.host.setShellState(f.owner, { chatOpen: false, labels: { mode: "Mode", chat: "Chat" } });
    await entered.promise;
    f.host.hide(f.owner);
    const successor = await f.show();
    assert.equal(original.serverPid, successor.serverPid);
    assert.notEqual(original.presentationId, successor.presentationId);
    const stale = { height: 47, theme: { type: "light", colors: {} } };
    response.resolve(operation === "drain" ? { epoch: original.presentationId, chrome: stale, actions: [] } : stale);
    const result = await pending;
    if (operation === "drain") assert.deepEqual(result, {});
    assert.equal(f.host.getState(f.owner).presentationId, presentation.epoch);
    assert.equal(f.host.getState(f.owner).chrome.theme.type, "dark");
    assert.equal(f.host.getState(f.owner).chrome.height, 35);
    assert.equal(f.processes.length, 1);
  });
}

test("a late next result cannot replace a newer same-presentation drain snapshot", { skip: process.platform !== "darwin" }, async t => {
  let presentation, next;
  const initial = { height: 35, sourceRevision: 1, theme: { type: "light", colors: {} } };
  const newer = { height: 35, sourceRevision: 3, theme: { type: "dark", colors: {} } };
  const f = await setup(t, { chromeInstall: () => initial,
    chromeUpdate(_view, script) { return runInNewContext(script, { window: { __minicodeSourceChrome: { update(state) {
      presentation = state; return initial;
    } } } }); },
    chromeDrain: () => ({ epoch: presentation.epoch, chrome: newer, actions: [] }),
    chromeNext() { next = deferred(); return next.promise; } });
  f.runtime.chromeReady = true;
  await f.show();
  await f.host.getShellState(f.owner);
  next.resolve({ epoch: presentation.epoch, chrome: { ...initial, sourceRevision: 2 } });
  await delay(0);
  assert.equal(f.host.getState(f.owner).chrome.theme.type, "dark");
  assert.equal(f.host.getState(f.owner).chrome.sourceRevision, 3);
  assert.equal(f.owner.sent.length, 0, "a rejected old next result cannot emit a theme event");
});

test("a chrome-only failure retains the actual source editor and the existing shell fallback", { skip: process.platform !== "darwin" }, async t => {
  const f = await setup(t, { chromeInstall() { throw new Error("optional chrome install failed"); } });
  f.runtime.chromeReady = true;
  const state = await f.show();
  assert.equal(state.status, "ready");
  assert.equal(state.visible, true);
  assert.equal(state.chrome, undefined);
  assert.equal(f.views[0].webContents.isDestroyed(), false);
  assert.equal(f.processes.length, 1);
});

test("late source chrome events cannot act on a successor workspace", { skip: process.platform !== "darwin" }, async t => {
  const chrome = { height: 35 };
  const response = deferred(), entered = deferred();
  const f = await setup(t, { chromeInstall: () => chrome, chromeUpdate: () => chrome,
    chromeDrain() { entered.resolve(); return response.promise; } });
  f.runtime.chromeReady = true;
  await f.show();
  const pending = f.host.getShellState(f.owner);
  await entered.promise;
  await f.show(f.workspaceB);
  response.resolve({ chrome, actions: [{ kind: "mode", mode: "cowork" }] });
  assert.deepEqual(await pending, {});
  assert.equal(f.host.getState(f.owner).workspaceRoot, f.workspaceB);
  assert.equal(f.host.getState(f.owner).visible, true);
});

test("occlusion captures the same source before hiding and deduplicates a repeated menu layout", async t => {
  const captured = deferred(); let captures = 0;
  const f = await setup(t);
  const state = await f.show();
  const view = f.views[0];
  view.webContents.capturePage = () => { captures += 1; assert.equal(view.visible, true); return captured.promise; };
  const request = { workspaceRoot: f.workspaceA, serverPid: f.processes[0].pid,
    presentationId: state.presentationId, occlusionId: "menu-1", epoch: 1 };
  const geometry = { ...bounds, width: 0, height: 0, presentation: { id: state.presentationId, epoch: 1 }, occlusion: request };
  const pending = f.host.resize(f.owner, geometry);
  assert.equal(f.host.resize(f.owner, geometry), pending);
  assert.equal(view.visible, true);
  captured.resolve({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,c291cmNl" });
  const result = await pending;
  assert.equal(view.visible, false);
  assert.deepEqual(result.occlusionSnapshot, { ...request, dataUrl: "data:image/png;base64,c291cmNl" });
  await f.host.resize(f.owner, geometry);
  assert.equal(captures, 1);
  f.host.resize(f.owner, { ...bounds, presentation: { id: state.presentationId, epoch: 2 } });
  assert.equal(view.visible, true);
  assert.equal(view.focusCalls, 1, "restoring a menu does not steal chat focus");
  assert.equal(f.views.length, 1, "the original working-copy owner is retained");
});

test("restored geometry revokes pending captures and rejects a late older occlusion", async t => {
  const captured = deferred();
  const f = await setup(t), state = await f.show();
  const view = f.views[0]; view.webContents.capturePage = () => captured.promise;
  const geometry = { ...bounds, width: 0, height: 0, presentation: { id: state.presentationId, epoch: 1 },
    occlusion: { workspaceRoot: f.workspaceA, serverPid: f.processes[0].pid,
      presentationId: state.presentationId, occlusionId: "menu-1", epoch: 1 } };
  const pending = f.host.resize(f.owner, geometry);
  f.host.resize(f.owner, { ...bounds, presentation: { id: state.presentationId, epoch: 2 } });
  assert.equal(await pending, null);
  captured.resolve({ isEmpty: () => false, toDataURL: () => "old image" });
  await delay(0);
  assert.equal(f.host.resize(f.owner, geometry), undefined);
  assert.equal(view.visible, true);
  assert.deepEqual(view.bounds, bounds);
});

test("a capture from a previous source cannot hide or carry pixels into a successor", async t => {
  const captured = deferred();
  const f = await setup(t), state = await f.show();
  f.views[0].webContents.capturePage = () => captured.promise;
  const pending = f.host.resize(f.owner, { ...bounds, width: 0, height: 0,
    presentation: { id: state.presentationId, epoch: 1 }, occlusion: { workspaceRoot: f.workspaceA,
      serverPid: f.processes[0].pid, presentationId: state.presentationId, occlusionId: "old-owner", epoch: 1 } });
  await f.show(f.workspaceB);
  captured.resolve({ isEmpty: () => false, toDataURL: () => "old workspace image" });
  assert.equal(await pending, null);
  await delay(0);
  assert.equal(f.host.getState(f.owner).workspaceRoot, f.workspaceB);
  assert.equal(f.views[1].visible, true);
});

for (const failure of ["reject", "throw", "empty", "timeout"]) {
  test(`occlusion ${failure} hides safely without failing the live source`, async t => {
    const f = await setup(t), state = await f.show();
    const view = f.views[0], contents = view.webContents, captureError = new Error("capture unavailable");
    view.getVisible = () => view.visible;
    view.getBounds = () => ({ ...view.bounds });
    contents.isLoading = () => false;
    contents.getBackgroundThrottling = () => true;
    f.owner.isVisible = () => true;
    f.owner.isMinimized = () => false;
    f.owner.isFocused = () => false;
    contents.capturePage = () => {
      if (failure === "throw") throw captureError;
      return failure === "reject" ? Promise.reject(captureError)
        : failure === "empty" ? { isEmpty: () => true } : new Promise(() => {});
    };
    const result = await f.host.resize(f.owner, { ...bounds, width: 0, height: 0,
      presentation: { id: state.presentationId, epoch: 1 }, occlusion: { workspaceRoot: f.workspaceA,
        serverPid: f.processes[0].pid, presentationId: state.presentationId, occlusionId: "menu-failure", epoch: 1 } });
    assert.equal(result.occlusionSnapshot, undefined);
    assert.equal(result.status, "ready");
    assert.equal(result.visible, false);
    const diagnostic = JSON.parse(f.logs.find(message => message.startsWith("Code occlusion capture ")).slice("Code occlusion capture ".length));
    assert.equal(diagnostic.outcome, { reject: "rejected", throw: "threw", empty: "empty-image", timeout: "timeout" }[failure]);
    assert.equal(diagnostic.serverPid, state.serverPid);
    assert.equal(diagnostic.presentationId, state.presentationId);
    for (const phase of ["call", "beforeHide", "afterHide"]) {
      const observed = diagnostic[phase], hidden = phase === "afterHide";
      assert.equal(observed.recordVisible, !hidden);
      assert.equal(observed.viewVisible, !hidden);
      assert.deepEqual(observed.recordBounds, hidden ? { ...bounds, width: 0, height: 0 } : bounds);
      assert.deepEqual(observed.viewBounds, observed.recordBounds);
      assert.equal(observed.contentsDestroyed, false);
      assert.equal(observed.contentsLoading, false);
      assert.equal(observed.backgroundThrottling, true);
      assert.equal(observed.windowDestroyed, false);
      assert.equal(observed.windowVisible, true);
      assert.equal(observed.windowMinimized, false);
      assert.equal(observed.windowFocused, false);
    }
    if (failure === "reject" || failure === "throw") {
      assert.deepEqual(diagnostic.error, { type: "object", name: captureError.name,
        message: captureError.message, stack: captureError.stack });
    } else assert.equal(diagnostic.error, undefined);
    f.host.resize(f.owner, { ...bounds, presentation: { id: state.presentationId, epoch: 2 } });
    assert.equal(f.host.getState(f.owner).visible, true);
  });
}

test("unavailable diagnostic getters and an arbitrary rejection retain the capture failure result", async t => {
  const f = await setup(t), state = await f.show(), view = f.views[0];
  const unavailable = () => { throw new Error("diagnostic getter unavailable"); };
  view.getBounds = unavailable;
  Object.defineProperty(view, "getVisible", { get: unavailable });
  f.owner.isVisible = unavailable;
  const rejection = { toString() { throw new Error("arbitrary rejection must not be coerced"); } };
  Object.defineProperty(rejection, "message", { get: unavailable });
  Object.defineProperty(rejection, "stack", { get: unavailable });
  view.webContents.capturePage = () => Promise.reject(rejection);
  const result = await f.host.resize(f.owner, { ...bounds, width: 0, height: 0,
    presentation: { id: state.presentationId, epoch: 1 }, occlusion: { workspaceRoot: f.workspaceA,
      serverPid: state.serverPid, presentationId: state.presentationId, occlusionId: "diagnostic-getters", epoch: 1 } });
  assert.equal(result.occlusionSnapshot, undefined);
  assert.equal(result.status, "ready");
  assert.equal(result.visible, false);
  const diagnostic = JSON.parse(f.logs.find(message => message.startsWith("Code occlusion capture ")).slice("Code occlusion capture ".length));
  assert.equal(diagnostic.call.viewVisible, null);
  assert.equal(diagnostic.call.viewBounds, null);
  assert.equal(diagnostic.call.windowVisible, null);
  assert.equal(diagnostic.call.recordVisible, true);
  assert.equal(diagnostic.afterHide.recordVisible, false);
  assert.deepEqual(diagnostic.error, { type: "object", name: null, message: null, stack: null });
  f.host.resize(f.owner, { ...bounds, presentation: { id: state.presentationId, epoch: 2 } });
  assert.equal(f.host.getState(f.owner).visible, true);
});

test("a diagnostic logger failure cannot change source capture settlement or restoration", async t => {
  const f = await setup(t, { host: { log() { throw new Error("diagnostic logger unavailable"); } } });
  const state = await f.show();
  f.views[0].webContents.capturePage = () => Promise.reject(new Error("capture unavailable"));
  const result = await f.host.resize(f.owner, { ...bounds, width: 0, height: 0,
    presentation: { id: state.presentationId, epoch: 1 }, occlusion: { workspaceRoot: f.workspaceA,
      serverPid: state.serverPid, presentationId: state.presentationId, occlusionId: "diagnostic-log", epoch: 1 } });
  assert.equal(result.occlusionSnapshot, undefined);
  assert.equal(result.status, "ready");
  assert.equal(result.visible, false);
  f.host.resize(f.owner, { ...bounds, presentation: { id: state.presentationId, epoch: 2 } });
  assert.equal(f.host.getState(f.owner).visible, true);
});

test("a late capture rejection cannot log another settlement or hide restored source geometry", async t => {
  const f = await setup(t), state = await f.show();
  let rejectCapture;
  f.views[0].webContents.capturePage = () => new Promise((_resolve, reject) => { rejectCapture = reject; });
  const pending = f.host.resize(f.owner, { ...bounds, width: 0, height: 0,
    presentation: { id: state.presentationId, epoch: 1 }, occlusion: { workspaceRoot: f.workspaceA,
      serverPid: state.serverPid, presentationId: state.presentationId, occlusionId: "late-rejection", epoch: 1 } });
  f.host.resize(f.owner, { ...bounds, presentation: { id: state.presentationId, epoch: 2 } });
  assert.equal(await pending, null);
  const diagnostics = () => f.logs.filter(message => message.startsWith("Code occlusion capture "));
  assert.equal(diagnostics().length, 1);
  assert.equal(JSON.parse(diagnostics()[0].slice("Code occlusion capture ".length)).outcome, "cancelled");
  rejectCapture(new Error("late capture unavailable"));
  await delay(0);
  assert.equal(diagnostics().length, 1);
  assert.equal(f.host.getState(f.owner).visible, true);
  assert.deepEqual(f.views[0].bounds, bounds);
});

test("migration boot contains only immutable admission metadata and an unattested source cannot start that consumer", async t => {
  const f = await setup(t), migration = draftAdmission(f.workspaceA);
  await assert.rejects(f.show(f.workspaceA, { migration, admissionCurrent: () => true }), /prepared Code OSS draft recovery/);
  assert.equal(f.processes.length, 0); assert.equal(f.views.length, 0);
});

test("a verified formal runtime uses the original built environment and the facade exported by the same workbench bundle", async t => {
  const f = await setup(t, { executeJavaScript: () => true });
  f.runtime.isBuilt = true;
  f.runtime.migrationReady = true;
  f.runtime.facadeModule = "out/vs/code/browser/workbench/workbench.js";
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA), admissionCurrent: () => true });
  const processRecord = await f.recordFor(f.processes[0]);
  assert.equal(processRecord.env.VSCODE_DEV, undefined);
  assert.equal(processRecord.env.NODE_ENV, "production");
  const liveScript = f.views[0].scripts.at(-1);
  assert.match(liveScript, /out\/vs\/code\/browser\/workbench\/workbench\.js/);
  assert.doesNotMatch(liveScript, /web\.factory\.js/);
  assert.match(liveScript, /_minicode\.activateLegacyDraftScope/);
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "file.txt") });
  assert.match(f.views[0].scripts.at(-1), /out\/vs\/code\/browser\/workbench\/workbench\.js/);
  assert.match(f.views[0].scripts.at(-1), /_workbench\.open/);
});

test("the source bootstrap binds this process as parent and ignores inherited entry ownership", async t => {
  const beforeParent = process.env.VSCODE_PARENT_PID, beforeEntry = process.env.VSCODE_ESM_ENTRYPOINT;
  process.env.VSCODE_PARENT_PID = "1";
  process.env.VSCODE_ESM_ENTRYPOINT = "unowned-entry";
  t.after(() => {
    if (beforeParent === undefined) delete process.env.VSCODE_PARENT_PID; else process.env.VSCODE_PARENT_PID = beforeParent;
    if (beforeEntry === undefined) delete process.env.VSCODE_ESM_ENTRYPOINT; else process.env.VSCODE_ESM_ENTRYPOINT = beforeEntry;
  });
  const f = await setup(t);
  await f.show();
  const child = f.processes[0], record = await f.recordFor(child);
  assert.equal(child.spawnargs[1], path.join(f.runtime.sourceRoot, "out", "bootstrap-fork.js"));
  assert.equal(record.env.VSCODE_PARENT_PID, String(process.pid));
  assert.equal(record.env.VSCODE_ESM_ENTRYPOINT, "server-main");
});

test("a missing original child bootstrap cannot silently start a detached server without parent lifetime", async t => {
  const f = await setup(t);
  await fs.unlink(path.join(f.runtime.sourceRoot, "out", "bootstrap-fork.js"));
  await assert.rejects(f.show(), /Unable to prepare the Code OSS workbench/);
  assert.equal(f.processes.length, 0);
  assert.equal(f.views.length, 0);
});

test("prepared original bootstrap releases its actual listener after abrupt parent death", { timeout: 25000 }, async t => {
  const runtime = path.join(desktopRoot, ".tmp", "vscode-workbench-production");
  const bootstrap = path.join(runtime, "out", "bootstrap-fork.js");
  try { await fs.access(bootstrap); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    t.skip("The prepared original source runtime is not installed.");
    return;
  }
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "minicode-source-parent-death-")));
  const readyFile = path.join(root, "ready.json");
  const parentFile = path.join(root, "parent.cjs");
  await fs.writeFile(parentFile, `
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { createVSCodeWorkbenchHost } = require(${JSON.stringify(path.join(desktopRoot, "vscode-workbench-host.js"))});
let child;
class View {
  constructor() {
    const contents = this.webContents = new EventEmitter();
    contents.session = { protocol: { handle() {}, unhandle() {} }, webRequest: { onBeforeRequest() {} } };
    contents.isDestroyed = () => false;
    contents.setWindowOpenHandler = () => {};
    contents.loadURL = async url => {
      this.url = url;
      // The source redirects the token query into an authenticated cookie.
      // Node fetch has no browser cookie jar, so retain that original cookie
      // while following its same-origin redirect for this lifecycle observer.
      let response = await fetch(url, { redirect: 'manual' });
      if (response.status === 302) {
        const next = new URL(response.headers.get('location'), url);
        if (next.origin !== new URL(url).origin) throw Error('Source redirected outside its listener');
        const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
        response = await fetch(next, { headers: { Cookie: cookie } });
      }
      if (!response.ok) throw Error('Source HTTP rejected: ' + response.status);
      await response.text();
    };
    contents.getURL = () => this.url;
    contents.executeJavaScript = async script => {
      if (script.includes('source.env.retrievePerformanceMarks')) return [];
      if (script.includes('async function installSourceFileWrites')) return;
      if (script.includes('Navigation API unavailable')) { const url = new URL(this.url); return { origin: url.origin, pathname: url.pathname, remoteAuthority: url.host }; }
      return new Promise(() => {});
    };
    contents.focus = () => {};
  }
  setVisible() {}
  setBounds() {}
}
const owner = new EventEmitter();
owner.isDestroyed = () => false;
owner.webContents = new EventEmitter(); owner.webContents.isDestroyed = () => false;
owner.contentView = { addChildView() {}, removeChildView() {} };
const host = createVSCodeWorkbenchHost({ WebContentsView: View,
  getRuntime: () => ({ sourceRoot: ${JSON.stringify(runtime)}, nodeExecutable: ${JSON.stringify(path.join(runtime, "node"))}, isBuilt: true }),
  getStateRoot: () => ${JSON.stringify(path.join(root, "state"))},
  startupTimeoutMs: 15000,
  spawn(...args) { child = spawn(...args); return child; },
});
host.show(owner, { workspaceRoot: '', windowKey: 'parent-death-fixture', bounds: { x:0,y:0,width:500,height:400 } }).then(state => {
  const tmp = ${JSON.stringify(readyFile)} + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ parent: process.pid, child: state.serverPid,
    bootstrap: child.spawnargs[1], port: Number(child.spawnargs[child.spawnargs.indexOf('--port') + 1]) }));
  fs.renameSync(tmp, ${JSON.stringify(readyFile)});
}).catch(error => { console.error(error); process.exit(1); });
`);
  const parent = spawn(process.execPath, [parentFile], { stdio: ["ignore", "pipe", "pipe"] });
  let diagnostics = "", identity;
  parent.stdout.on("data", data => { diagnostics += data; });
  parent.stderr.on("data", data => { diagnostics += data; });
  t.after(async () => {
    if (parent.exitCode == null && parent.signalCode == null) parent.kill("SIGKILL");
    if (identity?.child) {
      try { process.kill(process.platform === "win32" ? identity.child : -identity.child, "SIGTERM"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const started = Date.now();
  while (Date.now() - started < 16000) {
    try { identity = JSON.parse(await fs.readFile(readyFile, "utf8")); break; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    assert.equal(parent.exitCode, null, diagnostics);
    await delay(25);
  }
  assert.ok(identity, diagnostics || "Original runtime did not become ready");
  assert.equal(identity.bootstrap, bootstrap);
  assert.equal(identity.parent, parent.pid);
  const exited = new Promise(resolve => parent.once("exit", resolve));
  parent.kill("SIGKILL");
  await exited;
  const killedAt = performance.now();
  // bootstrap-fork checks its parent every 5 s. If the observer is delayed,
  // sample the PID again before timing out instead of using a stale result.
  for (;;) {
    try { process.kill(identity.child, 0); }
    catch (error) { if (error.code !== "ESRCH") throw error; break; }
    assert.ok(performance.now() - killedAt < 7000, "The original bootstrap left its listener process alive after parent death");
    await delay(25);
  }
  const reservation = net.createServer();
  await new Promise((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen({ host: "127.0.0.1", port: identity.port, exclusive: true }, resolve);
  });
  await new Promise(resolve => reservation.close(resolve));
});

test("server logging after abrupt parent death cannot starve the parent-death timer via SIGPIPE/EPIPE", { timeout: 15000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "minicode-parent-death-sigpipe-")));
  const runtimeDir = path.join(root, "runtime");
  const outDir = path.join(runtimeDir, "out");
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, "server-main.js"), "");
  // Mirrors bootstrap-fork.js + server-main.js: installs SIGPIPE and
  // uncaughtException listeners that log via console.error, polls
  // VSCODE_PARENT_PID, and keeps emitting stdout/stderr after readiness.
  await fs.writeFile(path.join(outDir, "bootstrap-fork.js"), `
const http = require('node:http');
const fs = require('node:fs');
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const token = fs.readFileSync(arg('--connection-token-file'), 'utf8');
process.on('SIGPIPE', () => console.error(new Error('Unexpected SIGPIPE')));
process.on('uncaughtException', err => console.error('Uncaught Exception: ', err));
const parentPid = Number(process.env.VSCODE_PARENT_PID);
setInterval(() => {
  try { process.kill(parentPid, 0); }
  catch { process.exit(0); }
}, 250);
const server = http.createServer((_req, res) => res.end('ok'));
server.listen(Number(arg('--port')), arg('--host'), () => {
  process.stdout.write('Web UI available at http://localhost:' + server.address().port + '?tkn=' + token + '\\n');
  setInterval(() => {
    process.stdout.write('post-ready stdout line\\n');
    process.stderr.write('post-ready stderr line\\n');
  }, 50);
});
`);
  const readyFile = path.join(root, "ready.json");
  const parentFile = path.join(root, "parent.cjs");
  await fs.writeFile(parentFile, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { createVSCodeWorkbenchHost } = require(${JSON.stringify(path.join(desktopRoot, "vscode-workbench-host.js"))});
let child;
class View {
  constructor() {
    const contents = this.webContents = new EventEmitter();
    contents.session = { protocol: { handle() {}, unhandle() {} }, webRequest: { onBeforeRequest() {} } };
    contents.isDestroyed = () => false;
    contents.setWindowOpenHandler = () => {};
    contents.loadURL = async url => { this.url = url; const res = await fetch(url); if (!res.ok) throw Error('HTTP ' + res.status); await res.text(); };
    contents.getURL = () => this.url;
    contents.executeJavaScript = async script => {
      if (script.includes('source.env.retrievePerformanceMarks')) return [];
      if (script.includes('async function installSourceFileWrites')) return;
      if (script.includes('Navigation API unavailable')) { const u = new URL(this.url); return { origin: u.origin, pathname: u.pathname, remoteAuthority: u.host }; }
      return new Promise(() => {});
    };
    contents.focus = () => {};
  }
  setVisible() {}
  setBounds() {}
}
const owner = new EventEmitter();
owner.isDestroyed = () => false;
owner.webContents = new EventEmitter(); owner.webContents.isDestroyed = () => false;
owner.contentView = { addChildView() {}, removeChildView() {} };
const host = createVSCodeWorkbenchHost({ WebContentsView: View,
  getRuntime: () => ({ sourceRoot: ${JSON.stringify(runtimeDir)}, nodeExecutable: process.execPath, isBuilt: true }),
  getStateRoot: () => ${JSON.stringify(path.join(root, "state"))},
  startupTimeoutMs: 5000,
  spawn(...args) { child = spawn(...args); return child; },
});
host.show(owner, { workspaceRoot: '', windowKey: 'sigpipe-fixture', bounds: { x:0,y:0,width:400,height:300 } }).then(state => {
  const tmp = ${JSON.stringify(readyFile)} + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ parent: process.pid, child: state.serverPid, port: Number(child.spawnargs[child.spawnargs.indexOf('--port') + 1]) }));
  fs.renameSync(tmp, ${JSON.stringify(readyFile)});
}).catch(err => { console.error(err); process.exit(1); });
`);
  const parent = spawn(process.execPath, [parentFile], { stdio: ["ignore", "pipe", "pipe"] });
  let diagnostics = "", identity;
  parent.stdout.on("data", d => { diagnostics += d; });
  parent.stderr.on("data", d => { diagnostics += d; });
  t.after(async () => {
    if (parent.exitCode == null && parent.signalCode == null) parent.kill("SIGKILL");
    if (identity?.child) {
      try { process.kill(process.platform === "win32" ? identity.child : -identity.child, "SIGTERM"); }
      catch (err) { if (err.code !== "ESRCH") throw err; }
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const started = Date.now();
  while (Date.now() - started < 6000) {
    try { identity = JSON.parse(await fs.readFile(readyFile, "utf8")); break; }
    catch (err) { if (err.code !== "ENOENT") throw err; }
    assert.equal(parent.exitCode, null, diagnostics);
    await delay(25);
  }
  assert.ok(identity, diagnostics || "Fixture runtime did not become ready");
  if (process.platform !== "win32") {
    const serverDataDir = path.dirname(path.join(root, "state", "vscode-workbench", crypto.createHash("sha256").update("sigpipe-fixture").digest("hex").slice(0, 24), "workspaces", crypto.createHash("sha256").update("").digest("hex").slice(0, 24), "connection-token"));
    const entries = await fs.readdir(serverDataDir);
    assert.equal(entries.some(name => name.startsWith("startup-std")), false, "Unlinked startup stdio files must not remain visible on disk");
  }
  const exited = new Promise(resolve => parent.once("exit", resolve));
  parent.kill("SIGKILL");
  await exited;
  const killedAt = performance.now();
  for (;;) {
    try { process.kill(identity.child, 0); }
    catch (err) { if (err.code !== "ESRCH") throw err; break; }
    assert.ok(performance.now() - killedAt < 2500, "Server child stayed alive after parent death while logging stdout/stderr");
    await delay(25);
  }
  const reservation = net.createServer();
  await new Promise((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen({ host: "127.0.0.1", port: identity.port, exclusive: true }, resolve);
  });
  await new Promise(resolve => reservation.close(resolve));
});

test("draft body admission is single use and new candidates reuse the original source view, command facade and session", async t => {
  const calls = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    calls.push(script);
    if (script.includes('_minicode.restoreLegacyDraft')) return { status: "applied-backed-up", legacyRetained: true };
    return true;
  } });
  f.runtime.migrationReady = true;
  const migration = draftAdmission(f.workspaceA);
  const first = await f.show(f.workspaceA, { migration, admissionCurrent: () => true });
  const boot = JSON.parse(new URL(f.views[0].url).searchParams.get("payload")).minicodeLegacyDraftRecovery;
  assert.equal(boot.windowKey, "stable-window"); assert.equal(boot.epoch, first.migrationScope.epoch);
  assert.equal("snapshotJson" in boot.candidates[0], false);
  const request = { workspaceRoot: f.workspaceA, epoch: first.migrationScope.epoch, path: migration.candidates[0].path,
    attemptId: "source-attempt", fingerprint: "a".repeat(64), snapshotJson: '{"path":"notes.txt","content":"legacy fixture body"}' };
  assert.equal((await f.host.restoreLegacyDraft(f.owner, request)).status, "applied-backed-up");
  assert.equal((await f.host.restoreLegacyDraft(f.owner, request)).status, "retained");
  assert.equal(calls.filter(script => script.includes('_minicode.restoreLegacyDraft')).length, 1);
  assert.match(calls.find(script => script.includes('_minicode.restoreLegacyDraft')), /web\.factory\.js/);
  assert.equal(calls.find(script => script.includes('_minicode.restoreLegacyDraft')).includes("legacy fixture body"), true);
  const newer = { ...migration, candidates: [...migration.candidates.map(candidate => ({ ...candidate, allowFirstApply: false })),
    { path: path.join(f.workspaceA, "new.txt"), legacyPath: "new.txt", attemptId: "new-attempt", fingerprint: "b".repeat(64), allowFirstApply: true, receiptState: "reserved" }] };
  const updated = await f.host.updateMigrationScope(f.owner, { workspaceRoot: f.workspaceA, migration: newer, admissionCurrent: () => true });
  assert.equal(updated.migrationScope.epoch > first.migrationScope.epoch, true);
  assert.equal(f.views.length, 1); assert.equal(f.processes.length, 1); assert.equal(updated.serverPid, first.serverPid);
  await assert.rejects(f.host.restoreLegacyDraft(f.owner, request), /owner is no longer active/);
});

test("task invalidation during source startup reaches the original cancellation consumer before the hidden workbench is retained", async t => {
  const loading = deferred(), release = deferred();
  let current = true;
  const f = await setup(t, { afterLoad: async () => { loading.resolve(); await release.promise; }, executeJavaScript: () => true });
  f.runtime.migrationReady = true;
  const show = f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA), admissionCurrent: () => current });
  const rejected = assert.rejects(show, /owner is no longer active/);
  await loading.promise;
  current = false;
  f.host.setMigrationOwner(f.owner, { sessionId: "source-session", activeConversationId: "new-task" });
  f.host.hide(f.owner);
  assert.equal(f.views[0].scripts.filter(script => script.includes("_minicode.")).length, 0);
  release.resolve();
  await rejected;
  assert.equal(f.views[0].visible, false);
  assert.equal(f.views[0].scripts.filter(script => script.includes("_minicode.")).length, 1);
  assert.match(f.views[0].scripts.find(script => script.includes("_minicode.")), /_minicode\.cancelLegacyDrafts/);
  assert.doesNotMatch(f.views[0].scripts.find(script => script.includes("_minicode.")), /_minicode\.activateLegacyDraftScope|_minicode\.restoreLegacyDraft/);
  assert.equal(f.processes.length, 1);
});

test("renderer occlusion retains the active draft consumer while actual task hiding still rejects its body and scope", async t => {
  const f = await setup(t, { executeJavaScript(_view, script) {
    return script.includes('_minicode.restoreLegacyDraft') ? { status: "applied-backed-up", legacyRetained: true } : true;
  } });
  f.runtime.migrationReady = true;
  const migration = draftAdmission(f.workspaceA);
  const first = await f.host.show(f.owner, { workspaceRoot: f.workspaceA, windowKey: "stable-window",
    bounds: { ...bounds, width: 0, height: 0 }, migration, admissionCurrent: () => true });
  assert.equal(first.visible, false); assert.equal(first.status, "ready");
  const updated = await f.host.updateMigrationScope(f.owner, { workspaceRoot: f.workspaceA, migration, admissionCurrent: () => true });
  const request = { workspaceRoot: f.workspaceA, epoch: updated.migrationScope.epoch, path: migration.candidates[0].path,
    attemptId: "source-attempt", fingerprint: "a".repeat(64), snapshotJson: '{"path":"notes.txt","content":"retained body"}' };
  assert.equal((await f.host.restoreLegacyDraft(f.owner, request)).status, "applied-backed-up");
  assert.equal((await f.host.restoreLegacyDraft(f.owner, request)).status, "retained");
  f.host.resize(f.owner, bounds);
  assert.equal(f.host.getState(f.owner).serverPid, first.serverPid);
  f.host.hide(f.owner);
  await assert.rejects(f.host.restoreLegacyDraft(f.owner, request), /owner is no longer active/);
  await assert.rejects(f.host.updateMigrationScope(f.owner, { workspaceRoot: f.workspaceA, migration, admissionCurrent: () => true }), /owner is no longer active/);
  assert.equal(f.views.length, 1); assert.equal(f.processes.length, 1);
});

test("original task invalidation cancels the source epoch while old metadata events remain bound to their original attempt until ack", async t => {
  let current = true, sourceEvents = [], cancellations = 0, acknowledgements = 0;
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes('_minicode.cancelLegacyDrafts')) { cancellations += 1; return true; }
    if (script.includes('_minicode.legacyDraftState')) return { events: sourceEvents };
    if (script.includes('_minicode.ackLegacyDraftEvents')) { acknowledgements += 1; return true; }
    return true;
  } });
  f.runtime.migrationReady = true;
  const migration = draftAdmission(f.workspaceA);
  const first = await f.show(f.workspaceA, { migration, admissionCurrent: () => current });
  const event = { id: "source-attempt:1", windowKey: "stable-window", workspaceRoot: f.workspaceA, epoch: first.migrationScope.epoch,
    path: migration.candidates[0].path, legacyPath: "notes.txt", attemptId: "source-attempt", fingerprint: "a".repeat(64), state: "owned", producer: "original-bulk-text-edit" };
  sourceEvents = [event];
  assert.deepEqual(await f.host.getMigrationState(f.owner), [event]); assert.equal(acknowledgements, 0);
  current = false; f.host.setMigrationOwner(f.owner, { sessionId: "source-session", activeConversationId: "new-task" });
  await delay(0); assert.equal(cancellations, 1);
  await assert.rejects(f.host.restoreLegacyDraft(f.owner, { workspaceRoot: f.workspaceA, epoch: first.migrationScope.epoch,
    path: event.path, attemptId: event.attemptId, fingerprint: event.fingerprint, snapshotJson: "old body" }), /owner is no longer active/);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [event]), true); assert.equal(acknowledgements, 1);
  sourceEvents = [{ ...event, fingerprint: "c".repeat(64) }];
  await assert.rejects(f.host.getMigrationState(f.owner), /event identity changed/);
  assert.equal(await f.host.ackMigrationEvents(f.owner, sourceEvents), false);
});

function assertDead(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("the original empty window omits default-folder, uses ew and retains its source session beside folder sessions", async t => {
  const f = await setup(t);
  const empty = await f.show("");
  assert.equal(empty.workspaceRoot, "");
  assert.equal(empty.status, "ready");
  const view = f.views[0], record = await f.recordFor(f.processes[0]);
  assert.equal(record.args.includes("--default-folder"), false);
  assert.equal(new URL(view.url).searchParams.get("ew"), "true");
  view.unsavedMarker = "retained original untitled working copy";
  await f.show(f.workspaceA);
  assert.equal(new URL(f.views[1].url).searchParams.has("ew"), false);
  assert.notEqual(view.config.webPreferences.partition, f.views[1].config.webPreferences.partition);
  const restored = await f.show("");
  assert.equal(restored.serverPid, empty.serverPid);
  assert.equal(restored.reused, true);
  assert.equal(view.unsavedMarker, "retained original untitled working copy");
  assert.equal(f.processes.length, 2);
  await assert.rejects(f.show(" "), /absolute directory/);
});

test("file intents use the original live embedder command with source URI and selection options", async t => {
  const f = await setup(t);
  const state = await f.show(), view = f.views[0], originalURL = view.url;
  const filename = path.join(f.workspaceA, "quoted ' and spaces.txt");
  f.host.setInputSurface(f.owner, "chat");
  const opened = await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: filename,
    line: 4, column: 2, endLine: 5, endColumn: 7, preview: false, preserveFocus: true });
  assert.equal(opened.serverPid, state.serverPid);
  assert.equal(view.url, originalURL);
  assert.equal(view.focusCalls, 1);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.match(view.scripts.find(script => script.includes("_workbench.open")), /browser\/web\.factory\.js/);
  assert.ok(view.scripts.find(script => script.includes("_workbench.open")).includes("source.commands.executeCommand('_workbench.open'"));
  assert.ok(view.scripts.find(script => script.includes("_workbench.open")).includes("scheme: 'vscode-remote', authority: config.remoteAuthority"));
  assert.ok(view.scripts.find(script => script.includes("_workbench.open")).includes(JSON.stringify(filename)));
  assert.ok(view.scripts.find(script => script.includes("_workbench.open")).includes(JSON.stringify({ pinned: true, preserveFocus: true,
    selection: { startLineNumber: 4, startColumn: 2, endLineNumber: 5, endColumn: 7 } })));
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: filename });
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.equal(view.focusCalls, 2);
  await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceB, path: filename }), /owner is no longer active/);
  f.host.hide(f.owner);
  await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: filename }), /owner is no longer active/);
});

test("source Explorer reveals use the workspace URI without opening or replacing the editor", async t => {
  const f = await setup(t);
  const state = await f.show();
  f.host.setInputSurface(f.owner, "chat");
  const view = f.views[0], originalURL = view.url;
  const relative = "src #100%/single ' quote.ts";
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, relative), revealInExplorer: true, preserveFocus: true });
  assert.match(view.scripts.at(-1), /revealInExplorer/);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.equal(view.focusCalls, 1);
  const result = await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, relative), revealInExplorer: true });
  assert.equal(result.serverPid, state.serverPid);
  assert.equal(result.presentationId, state.presentationId);
  assert.equal(view.url, originalURL);
  const script = view.scripts.at(-1);
  assert.doesNotMatch(script, /_workbench\.open/);
  assert.match(script, /revealInExplorer/);
  assert.ok(script.includes(JSON.stringify(relative)));
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.equal(view.focusCalls, 2);
  await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceB, path: f.workspaceB, revealInExplorer: true }), /owner is no longer active/);
});

test("saved Code workspace reveals use the active configuration URI and only its live member roots", async t => {
  const commands = new Map(), selections = [];
  let workspace;
  const contextService = {
    getWorkspace: () => workspace,
    isInsideWorkspace: resource => workspace.folders.some(({ uri }) =>
      resource.scheme === uri.scheme && resource.authority === uri.authority &&
      (resource.path === uri.path || resource.path.startsWith(uri.path + "/"))),
  };
  const source = { IWorkbenchLayoutService: {}, CommandsRegistry: { registerCommand(id, handler) {
    commands.set(id, handler); return { dispose: () => commands.delete(id) };
  } }, commands: { executeCommand(id, resource) {
    if (id === "revealInExplorer") {
      assert.equal(commands.size, 0);
      selections.push(resource);
      return;
    }
    return commands.get(id)({ get: () => ({ contextService }) });
  } } };
  const f = await setup(t, { executeJavaScript(view, script) {
    if (!script.includes("async function revealInSourceExplorer")) return;
    const remoteAuthority = new URL(view.url).host;
    return runInNewContext(script.replace(/const source = await import[^;]+;/, ""), {
      source, crypto: { randomUUID: () => "reveal" },
      document: { getElementById: () => ({ getAttribute: () => JSON.stringify({ remoteAuthority }) }) },
    });
  } });
  await f.show();
  const view = f.views[0], authority = new URL(view.url).host;
  const saved = recentFolderPath(path.join(f.workspaceA, "雪 + %.code-workspace"));
  commitOriginalPage(view, "?" + new URLSearchParams({ workspace: saved }));
  await new Promise(setImmediate);
  const configuration = { scheme: "vscode-remote", authority, path: saved, with(change) { return { ...this, ...change }; } };
  const first = path.join(f.workspaceA, "sub"), second = path.join(f.workspaceA, "second");
  const file = path.join(second, "a # %23 雪.ts");
  const folder = dir => ({ uri: configuration.with({ path: recentFolderPath(dir) }) });
  workspace = { configuration, folders: [folder(first), folder(second)] };
  const reveal = target => f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: target, revealInExplorer: true });
  await reveal(first);
  await reveal(file);
  workspace.folders.shift();
  await reveal(second);
  assert.deepEqual(selections, [first, file, second].map(p => configuration.with({ path: recentFolderPath(p) })));
  for (const target of [first, path.join(f.workspaceA, "second-old"), f.workspaceA]) {
    await assert.rejects(reveal(target), /Unable to reveal/);
  }
  for (const change of [{ path: saved + ".new" }, { authority: "another" }, { scheme: "file" }, { query: "stale" }, { fragment: "x" }]) {
    workspace.configuration = configuration.with(change);
    await assert.rejects(reveal(file), /Unable to reveal/);
  }
  assert.equal(commands.size, 0);
  assert.equal(selections.length, 3);
});

test("a background Code owner cannot take focus on startup or menu dismissal", async t => {
  const f = await setup(t);
  let foreground = false;
  f.owner.isFocused = () => foreground;
  await f.show();
  assert.equal(f.views[0].focusCalls, undefined);
  assert.equal(f.host.focus(f.owner), false);
  assert.equal(f.views[0].focusCalls, undefined);
  foreground = true;
  assert.equal(f.host.focus(f.owner), true);
  assert.equal(f.views[0].focusCalls, 1);
});

test("a background Code owner keeps chat input after file and Explorer work completes", async t => {
  const gate = deferred();
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_workbench.open") || script.includes("async function revealInSourceExplorer")) return gate.promise;
  } });
  let active = f.owner;
  f.owner.isFocused = () => active === f.owner;
  await f.show();
  const request = { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") };
  const opening = f.host.openFile(f.owner, request);
  const revealing = f.host.openFile(f.owner, { ...request, revealInExplorer: true });
  f.host.setInputSurface(f.owner, "chat");
  active = f.newOwner();
  await f.host.show(active, { workspaceRoot: f.workspaceB, bounds, windowKey: "second-window" });
  gate.resolve();
  await Promise.all([opening, revealing]);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.equal(f.views[0].focusCalls, 1);
  assert.equal(f.host.getInputSurface(active), "workbench");
  active = f.owner;
  await f.host.openFile(f.owner, request);
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.equal(f.views[0].focusCalls, 2);
});

test("file and Explorer completions keep a newer chat focus in the foreground Code window", async t => {
  const gate = deferred();
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_workbench.open") || script.includes("async function revealInSourceExplorer")) return gate.promise;
  } });
  f.owner.isFocused = () => true;
  const state = await f.show(), view = f.views[0];
  const request = { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") };
  const opening = f.host.openFile(f.owner, request);
  f.host.setInputSurface(f.owner, "chat");
  const revealing = f.host.openFile(f.owner, { ...request, revealInExplorer: true });
  // Moving from a file link to the composer can report the same surface again.
  f.host.setInputSurface(f.owner, "chat");
  gate.resolve();
  for (const result of await Promise.all([opening, revealing])) assert.equal(result.presentationId, state.presentationId);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.equal(view.focusCalls, 1);
  // A new explicit request from chat may still focus the editor.
  await f.host.openFile(f.owner, request);
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.equal(view.focusCalls, 2);
});

test("a late source file result cannot restore focus after its native owner is hidden", async t => {
  const gate = deferred();
  const f = await setup(t, { executeJavaScript: () => gate.promise });
  await f.show();
  const pending = f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") });
  f.host.hide(f.owner);
  gate.resolve();
  await assert.rejects(pending, /owner is no longer active/);
  assert.equal(f.views[0].focusCalls, 1);
  assert.equal(f.views[0].visible, false);
});

test("file and Explorer completions from a previous presentation cannot reclaim the same retained editor", async t => {
  const gate = deferred();
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_workbench.open") || script.includes("async function revealInSourceExplorer")) return gate.promise;
  } });
  const first = await f.show(), view = f.views[0];
  const request = { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") };
  const opening = f.host.openFile(f.owner, request);
  const revealing = f.host.openFile(f.owner, { ...request, revealInExplorer: true });
  f.host.hide(f.owner);
  const next = await f.show();
  assert.equal(next.serverPid, first.serverPid);
  assert.notEqual(next.presentationId, first.presentationId);
  assert.equal(f.host.getActiveWebContents(f.owner), view.webContents);
  f.host.setInputSurface(f.owner, "chat");
  const before = view.focusCalls;
  gate.resolve();
  await Promise.all([opening, revealing].map(result => assert.rejects(result, /file owner is no longer active/)));
  assert.equal(view.focusCalls, before);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.equal((await f.host.openFile(f.owner, request)).presentationId, next.presentationId);
  assert.equal(view.focusCalls, before + 1);
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
});

test("a replacement workspace document must finish original startup before accepting a file or reveal", async t => {
  const startup = deferred(), entered = deferred();
  const f = await setup(t, { startupFacade(view) {
    if (new URL(view.url).searchParams.has("workspace")) { entered.resolve(); return startup.promise; }
  } });
  const first = await f.show(), view = f.views[0];
  const request = { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") };
  f.host.setInputSurface(f.owner, "chat");
  commitOriginalPage(view, "?workspace=/test.code-workspace");
  await entered.promise;
  try {
    await assert.rejects(f.host.openFile(f.owner, request), /file owner is no longer active/);
    await assert.rejects(f.host.openFile(f.owner, { ...request, revealInExplorer: true }), /file owner is no longer active/);
    assert.equal(view.scripts.some(s => s.includes("_workbench.open") || s.includes("async function revealInSourceExplorer")), false);
    assert.equal(f.host.getInputSurface(f.owner), "chat");
  } finally { startup.resolve([]); }
  await new Promise(setImmediate);
  const current = await f.host.openFile(f.owner, { ...request, revealInExplorer: true });
  assert.equal(current.presentationId, first.presentationId);
  assert.equal(current.serverPid, first.serverPid);
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
});

test("file geometry waits for a validated replacement page without delaying normal resize or granting an early open", async t => {
  const startup = deferred(), entered = deferred();
  const f = await setup(t, { startupFacade(view) {
    if (new URL(view.url).searchParams.has("workspace")) { entered.resolve(); return startup.promise; }
  } });
  const first = await f.show(), view = f.views[0];
  const presentation = { id: first.presentationId, epoch: 1 };
  commitOriginalPage(view, "?workspace=/test.code-workspace");
  await entered.promise;
  let settled = false;
  const result = Promise.resolve(f.host.resize(f.owner, { ...bounds, presentation: { ...presentation, waitForSourcePage: true } }))
    .then(state => { settled = true; return state; });
  try {
    assert.equal(f.host.resize(f.owner, { ...bounds, width: 820, presentation }), undefined);
    assert.equal(view.bounds.width, 820);
    await new Promise(setImmediate);
    assert.equal(settled, false);
    await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") }), /file owner is no longer active/);
    assert.equal(view.focusCalls, 1);
  } finally { startup.resolve([]); }
  const state = await result;
  assert.equal(state.presentationId, first.presentationId);
  assert.equal(state.serverPid, first.serverPid);
  assert.equal(state.workspaceRoot, f.workspaceA);
  assert.equal(state.status, "ready");
  assert.equal(state.visible, true);
  assert.equal(view.focusCalls, 1);
});

for (const change of ["hidden", "covered", "replaced", "failed", "closing", "timed out"]) {
  test("file geometry releases a pending request without acknowledging a replacement page that was " + change, async t => {
    const startup = deferred(), entered = deferred(), closing = deferred();
    const f = await setup(t, { startupFacade(view) {
      if (new URL(view.url).searchParams.get("workspace") === "/first.code-workspace") { entered.resolve(); return startup.promise; }
    }, executeJavaScript: () => true, close() { closing.resolve(); } });
    const first = await f.show(), view = f.views[0];
    commitOriginalPage(view, "?workspace=/first.code-workspace");
    await entered.promise;
    if (change === "timed out") t.mock.timers.enable({ apis: ["setTimeout"] });
    const presentation = { id: first.presentationId, epoch: 1, waitForSourcePage: true };
    const result = f.host.resize(f.owner, { ...bounds, presentation });
    let close;
    try {
      if (change === "hidden") f.host.hide(f.owner);
      if (change === "covered") f.host.resize(f.owner, { ...bounds, width: 0, height: 0, presentation: { id: first.presentationId, epoch: 2 } });
      if (change === "replaced") commitOriginalPage(view, "?workspace=/second.code-workspace");
      if (change === "failed") startup.resolve(false);
      if (change === "closing") { close = f.host.closeWindowSources(f.owner); await closing.promise; }
      if (change === "timed out") t.mock.timers.tick(5001);
      const state = await result;
      assert.equal(state.visible, false);
      assert.notEqual(state.status, "ready");
      assert.equal(view.focusCalls, 1);
      assert.equal(view.scripts.some(s => s.includes("_workbench.open") || s.includes("async function revealInSourceExplorer")), false);
    } finally {
      if (change === "timed out") t.mock.timers.reset();
      startup.resolve([]);
      if (close) { view.webContents.emit("will-prevent-unload"); assert.equal(await close, false); }
      await new Promise(setImmediate);
    }
  });
}

test("a native close holds file admission and focus until the original renderer vetoes it", async t => {
  const gate = deferred(), closing = deferred();
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes("_workbench.open")) return gate.promise;
    return true;
  }, close() { closing.resolve(); } });
  const first = await f.show(), view = f.views[0];
  const request = { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") };
  const late = f.host.openFile(f.owner, request);
  const close = f.host.closeWindowSources(f.owner);
  await closing.promise;
  f.host.setInputSurface(f.owner, "chat");
  const before = view.focusCalls;
  gate.resolve();
  try {
    await assert.rejects(late, /file owner is no longer active/);
    await assert.rejects(f.host.openFile(f.owner, request), /file owner is no longer active/);
    assert.equal(view.focusCalls, before);
    assert.equal(f.host.getInputSurface(f.owner), "chat");
  } finally { view.webContents.emit("will-prevent-unload"); }
  assert.equal(await close, false);
  assert.equal((await f.host.openFile(f.owner, request)).presentationId, first.presentationId);
  assert.equal(view.focusCalls, before + 1);
});

test("source server is authenticated and reused across canonical workspace hide/switch without closing its view", async t => {
  const f = await setup(t);
  const state = await f.show();
  assert.equal(state.status, "ready");
  assert.equal(state.reused, false);
  assert.equal(state.visible, true);
  assert.deepEqual(Object.keys(state).sort(), ["presentationId", "reused", "serverPid", "status", "visible", "workspaceRoot"]);
  assert.match(state.presentationId, /^[a-f0-9-]{36}$/);
  const first = f.views[0];
  const firstRecord = await f.recordFor(f.processes[0]);
  const args = firstRecord.args;
  const value = name => args[args.indexOf(name) + 1];
  assert.equal(value("--host"), "127.0.0.1");
  assert.ok(Number(value("--port")) > 0);
  assert.equal(value("--default-folder"), f.workspaceA);
  assert.equal(firstRecord.env.VSCODE_DEV, "1");
  assert.equal(firstRecord.env.NODE_ENV, "development");
  assert.equal(firstRecord.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(firstRecord.env.NODE_OPTIONS, undefined);
  const tokenFile = value("--connection-token-file");
  const token = await fs.readFile(tokenFile, "utf8");
  assert.match(token, /^[a-f0-9]{64}$/);
  if (process.platform !== "win32") assert.equal((await fs.stat(tokenFile)).mode & 0o777, 0o600);
  assert.equal(new URL(first.url).searchParams.get("tkn"), token);
  assert.equal(first.config.webPreferences.nodeIntegration, false);
  assert.equal(first.config.webPreferences.sandbox, true);
  first.unsavedMarker = "keep the live editor";
  f.host.hide(f.owner);
  assert.equal(first.visible, false);
  assert.equal(first.webContents.isDestroyed(), false);
  const alias = path.join(f.root, "workspace-alias");
  await fs.symlink(f.workspaceA, alias, "dir");
  assert.equal((await f.show(alias)).reused, true);
  assert.equal(f.views.length, 1);
  await f.show(f.workspaceB);
  assert.equal(first.visible, false);
  assert.equal(f.views[1].visible, true);
  assert.notEqual(first.config.webPreferences.partition, f.views[1].config.webPreferences.partition);
  const secondRecord = await f.recordFor(f.processes[1]);
  const secondValue = name => secondRecord.args[secondRecord.args.indexOf(name) + 1];
  assert.equal(value("--extensions-dir"), secondValue("--extensions-dir"));
  assert.notEqual(value("--server-data-dir"), secondValue("--server-data-dir"));
  await f.show(f.workspaceA);
  assert.equal(f.views.length, 2);
  assert.equal(first.unsavedMarker, "keep the live editor");
  f.host.resize(f.owner, { x: 1.3, y: -2, width: 0, height: 100 });
  assert.deepEqual(first.bounds, { x: 1, y: 0, width: 0, height: 100 });
  assert.equal(first.visible, false);
  assert.ok(!JSON.stringify({ state, logs: f.logs }).includes(token));
  await f.host.dispose(f.owner);
  assert.equal(f.owner.children.size, 0);
  for (const record of [firstRecord, secondRecord]) {
    assertDead(record.pid);
    if (process.platform !== "win32") assertDead(record.descendant);
  }
  assert.equal(await fs.readFile(tokenFile, "utf8"), token, "recovery directory is retained");
});

test("a late start after hide cannot show; competing starts only present the latest workspace and latest bounds", async t => {
  const firstGate = deferred(), secondGate = deferred();
  let calls = 0;
  const f = await setup(t);
  const host = f.newHost({ getRuntime: async () => { await (++calls === 1 ? firstGate.promise : secondGate.promise); return f.runtime; } });
  const show = workspaceRoot => host.show(f.owner, { workspaceRoot, bounds, windowKey: "racing-window" });
  const one = show(f.workspaceA);
  while (calls < 1) await delay(1);
  host.hide(f.owner);
  firstGate.resolve();
  assert.equal((await one).visible, false);
  const two = show(f.workspaceB);
  while (calls < 2) await delay(1);
  host.resize(f.owner, { ...bounds, width: 451 });
  const three = show(f.workspaceA);
  assert.equal((await three).visible, true);
  secondGate.resolve();
  assert.equal((await two).visible, false);
  assert.equal(host.getState(f.owner).workspaceRoot, f.workspaceA);
  assert.equal(f.views.filter(view => view.visible).length, 1);
  host.hide(f.owner);
  assert.equal(f.views.filter(view => view.visible).length, 0);
});

for (const method of ["realpath", "stat"]) {
  test(`a stale ${method} result cannot replace the presentation or scopes of a newer show for the same source`, async t => {
    const f = await setup(t, { host: { getRuntime: () => ({ ...f.runtime, migrationReady: true }) }, executeJavaScript: () => true });
    await f.show();
    const entered = deferred(), release = deferred(), original = fs[method];
    let hold = true;
    t.mock.method(fs, method, async (...args) => {
      if (args[0] === f.workspaceA && hold) { hold = false; entered.resolve(); await release.promise; }
      return original(...args);
    });
    const stale = f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA), admissionCurrent: () => true });
    await entered.promise;
    const successor = await f.show();
    release.resolve();
    await assert.rejects(stale, /draft migration owner is no longer active/);
    const current = f.host.getState(f.owner);
    assert.equal(current.presentationId, successor.presentationId);
    assert.equal(current.migrationScope, undefined, "expired admissions cannot attach their draft scope to a successor");
    f.host.resize(f.owner, { ...bounds, width: 711, presentation: { id: current.presentationId, epoch: 1 } });
    assert.equal(f.views[0].bounds.width, 711);
    assert.equal(f.views.length, 1);
    assert.equal(f.processes.length, 1);
  });
}

test("a superseded show awaiting startup cannot activate its draft scope on the successor", async t => {
  const entered = deferred(), release = deferred();
  const f = await setup(t, { host: { getRuntime: () => ({ ...f.runtime, migrationReady: true }) },
    startupFacade: () => { entered.resolve(); return release.promise; }, executeJavaScript: () => true });
  const stale = f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA), admissionCurrent: () => true });
  await entered.promise;
  f.host.hide(f.owner);
  release.resolve([]);
  await assert.rejects(stale, /draft migration owner is no longer active/);
  assert.equal(f.views[0].visible, false);
  assert.equal(f.views[0].scripts.some(script => script.includes('"_minicode.activateLegacyDraftScope"')), false);
});

test("owner close interrupts preparation without waiting for an unresolved runtime or spawning a server", async t => {
  const entered = deferred(), runtime = deferred();
  const f = await setup(t, { host: { getRuntime: () => { entered.resolve(); return runtime.promise; } } });
  const pending = f.show();
  const rejected = assert.rejects(pending, /owner has closed/);
  await entered.promise;
  f.owner.destroyed = true;
  f.owner.emit("closed");
  await rejected;
  await f.host.dispose(f.owner);
  runtime.resolve(f.runtime);
  await delay(10);
  assert.equal(f.processes.length, 0);
  assert.equal(f.views.length, 0);
});

test("owner cleanup retains the destroyed event owner after Electron releases the child view's webContents", async t => {
  const f = await setup(t, { releaseContentsOnDestroy: true });
  await f.show();
  const contents = f.host.getActiveWebContents(f.owner);
  const record = await f.recordFor(f.processes[0]);
  await f.host.disposeAll();
  assert.equal(f.views[0].webContents, undefined);
  assert.equal(contents.isDestroyed(), true);
  assert.equal(f.host.getActiveWebContents(f.owner), null);
  assertDead(record.pid);
  if (process.platform !== "win32") assertDead(record.descendant);
});

test("resizing and restoring a mode menu preserve the chat input owner until the source workbench is actually focused", async t => {
  const f = await setup(t);
  await f.show();
  const view = f.views[0], contents = f.host.getActiveWebContents(f.owner);
  assert.equal(view.focusCalls, 1);
  f.host.setInputSurface(f.owner, "chat");
  f.host.resize(f.owner, { ...bounds, width: 700 });
  assert.equal(view.focusCalls, 1);
  f.host.hide(f.owner);
  await f.show();
  assert.equal(view.focusCalls, 1);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  contents.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  f.host.hide(f.owner);
  await f.show();
  assert.equal(view.focusCalls, 2);
});

test("a retained hidden workbench cannot reclaim chat input through a late focus event", async t => {
  const f = await setup(t);
  await f.show();
  const first = f.host.getActiveWebContents(f.owner);
  f.host.setInputSurface(f.owner, "chat");
  f.host.resize(f.owner, { ...bounds, width: 0, height: 0 });
  first.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  await f.show(f.workspaceB);
  const second = f.host.getActiveWebContents(f.owner);
  assert.notEqual(first, second);
  first.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  second.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
});

test("late focus from a background Code window cannot reroute chat shortcuts", async t => {
  const f = await setup(t), peer = f.newOwner();
  let active = f.owner;
  f.owner.isFocused = () => active === f.owner;
  peer.isFocused = () => active === peer;
  await f.show();
  const source = f.host.getActiveWebContents(f.owner);
  f.host.setInputSurface(f.owner, "chat");
  active = peer;
  await f.host.show(peer, { workspaceRoot: f.workspaceB, bounds, windowKey: "second-window" });
  source.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.equal(f.host.getInputSurface(peer), "workbench");
  active = f.owner;
  source.isFocused = () => false;
  source.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  source.isFocused = () => true;
  source.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
});

test("chat focus moves keyboard input from the visible source view to its active parent only", async t => {
  const f = await setup(t);
  await f.show();
  const source = f.host.getActiveWebContents(f.owner);
  let frontmost = true, sourceFocused = true, transfers = 0;
  f.owner.isFocused = () => frontmost;
  source.isFocused = () => sourceFocused;
  f.owner.webContents.focus = () => { transfers++; sourceFocused = false; };
  f.host.setInputSurface(f.owner, "chat");
  assert.equal(transfers, 1);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  f.host.setInputSurface(f.owner, "chat");
  assert.equal(transfers, 1, "subsequent pointer and focus events must not refocus the renderer");
  sourceFocused = true;
  source.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  frontmost = false;
  f.host.setInputSurface(f.owner, "chat");
  assert.equal(transfers, 1, "a background window cannot take focus");
  frontmost = true;
  f.host.hide(f.owner);
  f.host.setInputSurface(f.owner, "chat");
  assert.equal(transfers, 1, "a hidden source view cannot trigger a transfer");
});

test("a primary press in the foreground source view returns keyboard input from chat only once", async t => {
  const f = await setup(t);
  f.host.setInputSurface(f.owner, "chat");
  await f.show();
  const view = f.views[0], source = view.webContents;
  const mouse = (type = "mouseDown", button = "left") => source.emit("before-mouse-event", {}, { type, button });
  source.isFocused = () => !!view.focused;
  f.owner.isFocused = () => false;
  mouse();
  f.owner.isFocused = () => true;
  mouse("mouseMove");
  mouse("mouseUp");
  mouse("mouseDown", "right");
  f.host.hide(f.owner);
  mouse();
  await f.show();
  assert.equal(view.focusCalls, undefined);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  mouse();
  mouse();
  assert.equal(view.focusCalls, 1);
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  await f.show(f.workspaceB);
  f.host.setInputSurface(f.owner, "chat");
  view.focused = false;
  mouse();
  assert.equal(view.focusCalls, 1);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
});

test("a chat focus recorded during source startup is retained when the prepared workbench becomes visible", async t => {
  const f = await setup(t);
  f.host.setInputSurface(f.owner, "chat");
  await f.show();
  assert.equal(f.views[0].focusCalls, undefined);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.throws(() => f.host.setInputSurface(f.owner, "foreign"), /input surface/);
});

test("a Code workbench shown while blurred restores native focus once when its window regains focus", async t => {
  const f = await setup(t);
  let foreground = false;
  f.owner.isFocused = () => foreground;

  await f.show();
  const viewA = f.views[0];
  assert.equal(viewA.visible, true);
  assert.equal(viewA.focusCalls, undefined, "blurred show must not steal OS focus");

  // A focus event emitted while still unfocused must not focus or drop the deferred restore.
  f.owner.emit("focus");
  assert.equal(viewA.focusCalls, undefined);

  // Returning OS focus restores native workbench focus exactly once.
  foreground = true;
  f.owner.emit("focus");
  assert.equal(viewA.focusCalls, 1);
  f.owner.emit("focus");
  assert.equal(viewA.focusCalls, 1, "deferred restore must be one-shot");

  // Hide while focused, remount/show while blurred, then switch to chat before focus returns:
  // chat must keep focus and the workbench must not steal it.
  f.host.hide(f.owner);
  foreground = false;
  await f.show();
  assert.equal(viewA.focusCalls, 1);
  f.host.setInputSurface(f.owner, "chat");
  foreground = true;
  f.owner.emit("focus");
  assert.equal(viewA.focusCalls, 1, "chat surface cancels deferred workbench focus");
  assert.equal(f.host.getInputSurface(f.owner), "chat");

  // Show while blurred, then hide before focus returns (e.g. entering Models/Settings):
  // regaining focus must not focus the hidden view.
  f.host.setInputSurface(f.owner, "workbench");
  foreground = false;
  await f.show();
  f.host.hide(f.owner);
  foreground = true;
  f.owner.emit("focus");
  assert.equal(viewA.focusCalls, 1, "hide cancels deferred workbench focus");

  // Replacing workspace A with workspace B while blurred restores focus only to workspace B.
  foreground = false;
  await f.show(f.workspaceA);
  await f.show(f.workspaceB);
  const viewB = f.views[1];
  assert.equal(viewA.focusCalls, 1);
  assert.equal(viewB.focusCalls, undefined);
  foreground = true;
  f.owner.emit("focus");
  assert.equal(viewA.focusCalls, 1);
  assert.equal(viewB.focusCalls, 1);

  await f.host.dispose(f.owner);
  assert.equal(f.owner.listenerCount("focus"), 0, "dispose removes window focus listener");
});

test("an openFile completing while blurred defers workbench focus restore once without stealing chat or hidden focus", async t => {
  const f = await setup(t);
  let foreground = true;
  f.owner.isFocused = () => foreground;
  await f.show();
  const view = f.views[0];
  const fileA = path.join(f.workspaceA, "a.ts");
  assert.equal(view.focusCalls, 1);

  // Workbench owns focus -> window blurs -> openFile completes -> focus returns once.
  foreground = false;
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: fileA, preserveFocus: false });
  assert.equal(view.focusCalls, 1, "blurred openFile must not steal OS focus");
  foreground = true;
  f.owner.emit("focus");
  assert.equal(view.focusCalls, 2);
  f.owner.emit("focus");
  assert.equal(view.focusCalls, 2, "deferred restore from openFile must be one-shot");

  // Chat takes over before blurred window regains focus -> workbench must not steal it.
  foreground = false;
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: fileA, preserveFocus: false });
  f.host.setInputSurface(f.owner, "chat");
  foreground = true;
  f.owner.emit("focus");
  assert.equal(view.focusCalls, 2);
  assert.equal(f.host.getInputSurface(f.owner), "chat");

  // openFile while chat already owns focus and window is blurred -> chat stays owner.
  foreground = false;
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: fileA, preserveFocus: false });
  foreground = true;
  f.owner.emit("focus");
  assert.equal(view.focusCalls, 2);
  assert.equal(f.host.getInputSurface(f.owner), "chat");

  // preserveFocus: true while blurred does not queue a deferred restore.
  f.host.setInputSurface(f.owner, "workbench");
  foreground = false;
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: fileA, preserveFocus: true });
  foreground = true;
  f.owner.emit("focus");
  assert.equal(view.focusCalls, 2);

  // hide() before blurred window regains focus cancels deferred restore.
  foreground = false;
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: fileA, preserveFocus: false });
  f.host.hide(f.owner);
  foreground = true;
  f.owner.emit("focus");
  assert.equal(view.focusCalls, 2);
});

test("workbench focus clears stale parent chat DOM focus without disturbing active parent input or overlays", async t => {
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM(`<!doctype html><body>
    <aside id="workbench-main-chat"><textarea data-composer-input></textarea></aside>
    <div role="dialog"><input id="overlay-input" /></div>
  </body>`, { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const composer = dom.window.document.querySelector("[data-composer-input]");
  const overlayInput = dom.window.document.querySelector("#overlay-input");
  // Simulate offscreen / lagging Blink document.hasFocus() staying true even
  // while main-process parent.isFocused() is false and child owns native focus.
  dom.window.document.hasFocus = () => true;

  const f = await setup(t);
  let foreground = true;
  let parentFocused = false;
  const parentScripts = [];
  f.owner.isFocused = () => foreground;
  f.owner.webContents.isFocused = () => parentFocused;
  f.owner.webContents.executeJavaScript = async script => {
    parentScripts.push(script);
    return dom.window.eval(script);
  };

  await f.show();
  const view = f.views[0];
  const fileA = path.join(f.workspaceA, "a.ts");

  // 1. User focuses chat, then clicks workbench child view -> stale composer focus is blurred
  //    even when renderer document.hasFocus() lags behind main-process focus ownership.
  f.host.setInputSurface(f.owner, "chat");
  composer.focus();
  parentFocused = false;
  parentScripts.length = 0;
  view.webContents.emit("focus");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.equal(parentScripts.length, 1);
  assert.equal(dom.window.document.activeElement, dom.window.document.body);

  // 2. If the parent WebContents reports isFocused() === true, host skips executeJavaScript completely.
  f.host.setInputSurface(f.owner, "chat");
  composer.focus();
  parentFocused = true;
  parentScripts.length = 0;
  view.webContents.emit("focus");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(parentScripts.length, 0);
  assert.equal(dom.window.document.activeElement, composer);

  // 3. Focus inside an overlay outside #workbench-main-chat is never blurred.
  parentFocused = false;
  overlayInput.focus();
  parentScripts.length = 0;
  view.webContents.emit("focus");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(parentScripts.length, 1);
  assert.equal(dom.window.document.activeElement, overlayInput);

  // 4. Child without focus does not blur parent chat DOM.
  f.host.setInputSurface(f.owner, "chat");
  composer.focus();
  view.webContents.isFocused = () => false;
  parentScripts.length = 0;
  view.webContents.emit("focus");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(parentScripts.length, 0);
  assert.equal(dom.window.document.activeElement, composer);
  delete view.webContents.isFocused;

  // 5. openFile(preserveFocus: false) taking focus from chat also clears stale composer focus.
  f.host.setInputSurface(f.owner, "chat");
  composer.focus();
  parentFocused = false;
  parentScripts.length = 0;
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: fileA, preserveFocus: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.ok(parentScripts.length >= 1);
  assert.equal(dom.window.document.activeElement, dom.window.document.body);

  // 6. A rejecting parent.executeJavaScript is swallowed cleanly.
  f.owner.webContents.executeJavaScript = () => Promise.reject(new Error("renderer busy"));
  f.host.setInputSurface(f.owner, "chat");
  view.webContents.emit("focus");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
});

test("clearStaleChatFocus skips delayed blur during a fast workbench-click -> chat-click race", async t => {
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM(`<!doctype html><html><body>
    <aside id="workbench-main-chat" data-input-surface="chat"><textarea id="composer"></textarea></aside>
    <div id="overlay"><input id="overlay-input" /></div>
  </body></html>`, { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const chat = dom.window.document.getElementById("workbench-main-chat");
  const composer = dom.window.document.getElementById("composer");
  const overlayInput = dom.window.document.getElementById("overlay-input");

  const f = await setup(t);
  let foreground = true;
  let parentFocused = false;
  const queued = [];
  f.owner.isFocused = () => foreground;
  f.owner.webContents.isFocused = () => parentFocused;
  f.owner.webContents.executeJavaScript = script => {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    queued.push({ script, promise, run: () => release(dom.window.eval(script)) });
    return promise;
  };

  await f.show();
  const view = f.views[0];

  // 1. Renderer sets data-input-surface-pending="1" synchronously before IPC arrives:
  //    a delayed clearStaleChatFocus script from the prior workbench click must NOT blur.
  f.host.setInputSurface(f.owner, "chat");
  composer.focus();
  parentFocused = false;
  queued.length = 0;
  view.webContents.emit("focus");
  assert.equal(queued.length, 1);
  // Fast click into chat happens while clearStaleChatFocus is still in flight.
  chat.dataset.inputSurface = "chat";
  chat.dataset.inputSurfacePending = "1";
  composer.focus();
  const resultPending = queued.shift().run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dom.window.document.activeElement, composer);
  assert.equal(chat.dataset.inputSurface, "chat");
  void resultPending;
  delete chat.dataset.inputSurfacePending;

  // 2. Main-process setInputSurface("chat") arriving while clearStaleChatFocus is in flight
  //    emits a newer generation marker so the delayed older blur script is skipped even
  //    after data-input-surface-pending has already been cleared.
  queued.length = 0;
  view.webContents.emit("focus");
  assert.equal(queued.length, 1);
  const staleClear = queued.shift();
  f.host.setInputSurface(f.owner, "chat");
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.equal(queued.length, 1);
  const chatBump = queued.shift();
  composer.focus();
  chatBump.run();
  await new Promise(resolve => setImmediate(resolve));
  const genAfterChat = Number(chat.dataset.inputSurfaceGen);
  assert.ok(genAfterChat > 0);
  staleClear.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dom.window.document.activeElement, composer);
  assert.equal(chat.dataset.inputSurface, "chat");
  assert.equal(Number(chat.dataset.inputSurfaceGen), genAfterChat);

  // 3. Overlapping workbench clears: older clear settling does not erase newer clear's
  //    in-flight tracking, so a subsequent chat click still supersedes the newer clear.
  queued.length = 0;
  view.webContents.emit("focus");
  const firstClear = queued.shift();
  view.webContents.emit("focus");
  const secondClear = queued.shift();
  firstClear.run();
  await new Promise(resolve => setImmediate(resolve));
  f.host.setInputSurface(f.owner, "chat");
  assert.equal(queued.length, 1);
  const secondBump = queued.shift();
  composer.focus();
  secondBump.run();
  await new Promise(resolve => setImmediate(resolve));
  secondClear.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dom.window.document.activeElement, composer);
  assert.equal(chat.dataset.inputSurface, "chat");

  // 4. Subsequent normal workbench click (newer generation) still clears stale chat focus.
  queued.length = 0;
  view.webContents.emit("focus");
  assert.equal(queued.length, 1);
  queued.shift().run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.equal(dom.window.document.activeElement, dom.window.document.body);
  assert.equal(chat.dataset.inputSurface, "workbench");

  // 5. Focus in an overlay outside #workbench-main-chat marks workbench surface without blurring overlay.
  f.host.setInputSurface(f.owner, "chat");
  overlayInput.focus();
  queued.length = 0;
  view.webContents.emit("focus");
  assert.equal(queued.length, 1);
  queued.shift().run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dom.window.document.activeElement, overlayInput);
  assert.equal(chat.dataset.inputSurface, "workbench");

  // 6. Delayed chat-bump script never clobbers a newer workbench generation back to "chat".
  queued.length = 0;
  view.webContents.emit("focus");
  assert.equal(queued.length, 1);
  const oldClear = queued.shift();
  f.host.setInputSurface(f.owner, "chat");
  assert.equal(queued.length, 1);
  const delayedChatBump = queued.shift();
  view.webContents.emit("focus");
  assert.equal(queued.length, 1);
  const newerWorkbenchClear = queued.shift();
  oldClear.run();
  await new Promise(resolve => setImmediate(resolve));
  newerWorkbenchClear.run();
  await new Promise(resolve => setImmediate(resolve));
  const genAfterNewerWorkbench = Number(chat.dataset.inputSurfaceGen);
  assert.equal(chat.dataset.inputSurface, "workbench");
  delayedChatBump.run();
  const bumpResult = await delayedChatBump.promise;
  assert.equal(bumpResult, false);
  assert.equal(chat.dataset.inputSurface, "workbench");
  assert.equal(Number(chat.dataset.inputSurfaceGen), genAfterNewerWorkbench);
});

test("deferred focus restore on window focus clears stale parent chat focus even without child focus event", async t => {
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM(`<!doctype html><html><body>
    <aside id="workbench-main-chat" data-input-surface="workbench"><textarea id="composer"></textarea></aside>
  </body></html>`, { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const chat = dom.window.document.getElementById("workbench-main-chat");
  const composer = dom.window.document.getElementById("composer");

  const f = await setup(t);
  let foreground = true;
  let parentFocused = false;
  const parentScripts = [];
  f.owner.isFocused = () => foreground;
  f.owner.webContents = {
    isDestroyed: () => false,
    isFocused: () => parentFocused,
    focus: () => { parentFocused = true; },
    executeJavaScript(script) {
      parentScripts.push(script);
      return Promise.resolve(dom.window.eval(script));
    },
  };
  await f.show(f.workspaceA);
  const view = f.views[0];
  view.webContents.isFocused = () => true;
  // Simulate Chromium leaving the child WebContentsView focused across window
  // blur/focus so contents.focus() does not re-emit a child "focus" event.
  view.webContents.focus = () => { view.focused = true; view.focusCalls = (view.focusCalls || 0) + 1; };

  // Blur window, open file with workbench input surface (queues pendingFocusRestore),
  // and leave stale DOM focus inside #workbench-main-chat.
  foreground = false;
  composer.focus();
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts"), preserveFocus: false });
  const focusCallsBefore = view.focusCalls;
  parentScripts.length = 0;

  // Window regains focus without view.webContents re-emitting its own "focus" event.
  foreground = true;
  f.owner.emit("focus");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.focusCalls, focusCallsBefore + 1);
  assert.equal(parentScripts.length, 1);
  assert.equal(dom.window.document.activeElement, dom.window.document.body);
  assert.equal(chat.dataset.inputSurface, "workbench");
});

test("a rapid workspace switch clears a prior workspace pendingFocusRestore before the new workspace starts", async t => {
  const f = await setup(t);
  let foreground = true;
  f.owner.isFocused = () => foreground;
  await f.show(f.workspaceA);
  const viewA = f.views[0];
  const fileA = path.join(f.workspaceA, "a.ts");

  // Queue pendingFocusRestore on workspace A while blurred.
  foreground = false;
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: fileA, preserveFocus: false });
  const callsBeforeSwitch = viewA.focusCalls;

  // Begin switching to workspace B; regain focus before B finishes starting.
  const switching = f.show(f.workspaceB);
  foreground = true;
  f.owner.emit("focus");
  assert.equal(viewA.focusCalls, callsBeforeSwitch, "stale workspace A must not steal focus mid-switch");
  await switching;
  const viewB = f.views[1];
  assert.equal(viewA.focusCalls, callsBeforeSwitch);
  assert.equal(viewB.focusCalls, 1, "new workspace B receives focus once ready");
});

test("disposeAll awaits owners already removed by a window close and drains every source process group", async t => {
  const f = await setup(t);
  await f.show();
  const otherOwner = f.newOwner();
  await f.host.show(otherOwner, { workspaceRoot: f.workspaceB, bounds, windowKey: "other-window" });
  const records = await Promise.all(f.processes.map(f.recordFor));
  f.owner.destroyed = true;
  f.owner.emit("closed");
  await f.host.disposeAll();
  assert.equal(f.owner.children.size, 0);
  assert.equal(otherOwner.children.size, 0);
  assert.equal(f.host.getState(f.owner).status, "idle");
  assert.equal(f.host.getState(otherOwner).status, "idle");
  for (const record of records) {
    assertDead(record.pid);
    if (process.platform !== "win32") assertDead(record.descendant);
  }
  await f.host.disposeAll();
});

test("owner cleanup terminates a surviving extension child after its server leader exits", { skip: process.platform === "win32" }, async t => {
  const f = await setup(t, { fixture: { ignoreDescendantTerm: true } });
  await f.show();
  const child = f.processes[0], record = await f.recordFor(child);
  // Let the descendant install its handler before terminating the leader.
  await delay(100);
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
  await f.host.disposeAll();
  assertDead(record.pid);
  assertDead(record.descendant);
  assert.equal(f.views[0].webContents.isDestroyed(), true);
});

test("restart retains the remote authority and browser partition; occupied saved port is an explicit recoverable error", async t => {
  const f = await setup(t);
  await f.show();
  const originalURL = new URL(f.views[0].url);
  const originalPartition = f.views[0].config.webPreferences.partition;
  await f.host.dispose(f.owner);
  const blocker = net.createServer();
  await new Promise((resolve, reject) => { blocker.once("error", reject); blocker.listen(Number(originalURL.port), "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const next = f.newHost(), owner = f.newOwner();
  const request = { workspaceRoot: f.workspaceA, windowKey: "stable-window", bounds };
  await assert.rejects(next.show(owner, request), /saved port is occupied/);
  assert.equal(f.processes.length, 1);
  await new Promise(resolve => blocker.close(resolve));
  await next.show(owner, request);
  assert.equal(new URL(f.views[1].url).origin, originalURL.origin);
  assert.equal(f.views[1].config.webPreferences.partition, originalPartition);
  assert.notEqual(new URL(f.views[1].url).search, originalURL.search, "connection credentials rotate while authority remains stable");
});

test("server exit during page load never becomes ready and removes its child view", async t => {
  const f = await setup(t, { afterLoad: async (_view, processes) => {
    const child = processes[0];
    await new Promise(resolve => { child.once("exit", resolve); child.kill("SIGTERM"); });
  } });
  await assert.rejects(f.show(), /server exited while loading/);
  assert.equal(f.host.getState(f.owner).status, "failed");
  assert.equal(f.owner.children.size, 0);
  assert.equal(f.views[0].webContents.isDestroyed(), true);
});

test("startup timeout terminates the complete process group and returns a stable error", async t => {
  const f = await setup(t, { fixture: { startupDelay: 2000 }, host: { startupTimeoutMs: 500 } });
  await assert.rejects(f.show(), /server startup timed out/);
  const record = await f.recordFor(f.processes[0]);
  assertDead(record.pid);
  if (process.platform !== "win32") assertDead(record.descendant);
  assert.equal(f.views.length, 0);
});

test("an invalid saved authority fails without silently replacing recovery identity", async t => {
  const f = await setup(t);
  await f.show();
  const args = f.processes[0].spawnargs;
  const portFile = path.join(args[args.indexOf("--server-data-dir") + 1], "server-port");
  await f.host.dispose(f.owner);
  await fs.writeFile(portFile, "0");
  const host = f.newHost(), owner = f.newOwner();
  await assert.rejects(host.show(owner, { workspaceRoot: f.workspaceA, windowKey: "stable-window", bounds }), /saved port is invalid/);
  assert.equal(await fs.readFile(portFile, "utf8"), "0");
  assert.equal(f.processes.length, 1);
});

function createSourceCloseHarness({ confirmBeforeClose = "keyboardOnly", shutdownReason = 2, dataLossVeto = null, beforeUnloadHook = null, flushHook = null, armHook = null, resolveHostHook = null } = {}) {
  const state = {
    confirmBeforeClose,
    shutdownReason,
    dataLossVeto,
    vetoes: [],
    flushes: [],
    handleExpectedShutdownCalls: [],
    beforeUnloadVetoes: 0,
    closeDispatches: 0,
    onBeforeUnloadWraps: 0,
    window: {},
  };
  let currentOnBeforeUnload = function onBeforeUnload(event) {
    if (this.hasShutdownVeto()) event.preventDefault();
  };
  const lifecycleService = {
    shutdownReason: undefined,
    hasShutdownVeto() {
      let vetoed = false;
      const fire = (value, id) => {
        if (value === true) { state.vetoes.push(id); vetoed = true; }
      };
      // Mirrors BrowserHostService.onBeforeShutdown (browserHostService.ts:120-140)
      const reason = hostService.shutdownReason;
      if (reason === 1 || reason === 2) {
        if (state.confirmBeforeClose === "always" || (state.confirmBeforeClose === "keyboardOnly" && reason === 2)) {
          fire(true, "veto.confirmBeforeClose");
        }
      }
      hostService.shutdownReason = 1;
      // Mirrors BrowserWorkingCopyBackupTracker / BrowserTextFileService vetoes
      if (state.dataLossVeto) fire(true, state.dataLossVeto);
      return vetoed;
    },
    get onBeforeUnload() { return currentOnBeforeUnload; },
    set onBeforeUnload(fn) { state.onBeforeUnloadWraps += 1; currentOnBeforeUnload = fn; },
    async withExpectedShutdown(reason) {
      this.shutdownReason = reason;
      state.flushes.push(reason);
      if (flushHook) await flushHook(state);
    },
  };
  const hostService = {
    lifecycleService,
    get shutdownReason() { return state.shutdownReason; },
    set shutdownReason(value) { state.shutdownReason = value; },
    async withExpectedShutdown(task) {
      const previous = this.shutdownReason;
      try {
        this.shutdownReason = 3;
        return await task();
      } finally {
        this.shutdownReason = previous;
      }
    },
    async handleExpectedShutdown(reason) {
      state.handleExpectedShutdownCalls.push(reason);
      this.shutdownReason = 3;
      return lifecycleService.withExpectedShutdown(reason);
    },
  };
  const handlers = new Map();
  const layout = { hostService };
  const source = {
    IWorkbenchLayoutService: {},
    CommandsRegistry: {
      registerCommand(id, handler) {
        handlers.set(id, handler);
        return { dispose: () => handlers.delete(id) };
      },
    },
    commands: {
      async executeCommand(id, ...args) {
        if (id === "_minicode.checkWindowClose") {
          const request = args[0];
          if (lifecycleService.hasShutdownVeto()) return false;
          if (request?.commitOriginalState === true) await lifecycleService.withExpectedShutdown(1);
          return true;
        }
        if (handlers.has(id)) {
          if (id.startsWith("_minicode.resolveHostService.") && resolveHostHook) await resolveHostHook(state);
          return handlers.get(id)({ get: () => layout }, ...args);
        }
        throw new Error("Unknown command: " + id);
      },
    },
  };
  const triggerDirectBeforeUnload = () => {
    let prevented = false;
    lifecycleService.onBeforeUnload({ preventDefault() { prevented = true; } });
    return prevented;
  };
  return {
    state,
    triggerDirectBeforeUnload,
    async executeJavaScript(_view, script) {
      if (script.includes("scopeSourceBeforeUnload") && armHook) await armHook(state);
      if (!script.includes("_minicode.checkWindowClose") && !script.includes("__minicodeBeforeUnloadScope")) return true;
      return runInNewContext(script.replace(/const source = await import[^;]+;/, ""), {
        source, crypto, window: state.window,
        document: { getElementById: () => ({ getAttribute: () => "/" }) },
      });
    },
    close(view, options) {
      state.closeDispatches += 1;
      assert.equal(options.waitForBeforeUnload, true);
      if (beforeUnloadHook) beforeUnloadHook(state);
      if (triggerDirectBeforeUnload()) {
        state.beforeUnloadVetoes += 1;
        view.webContents.emit("will-prevent-unload");
        return;
      }
      view.webContents.destroy();
    },
  };
}

test("host-initiated Code close suppresses web confirmBeforeClose on Cmd+Q and always with a single flush while preserving working-copy vetoes", async t => {
  // 1. Clean workspace with Cmd held (HostShutdownReason.Keyboard = 2) under web default keyboardOnly
  const cleanKeyboard = createSourceCloseHarness({ confirmBeforeClose: "keyboardOnly", shutdownReason: 2 });
  const f1 = await setup(t, { executeJavaScript: cleanKeyboard.executeJavaScript, close: cleanKeyboard.close });
  await f1.show();
  assert.equal(await f1.host.checkWindowClose(f1.owner), true, "preflight must not fail on web veto.confirmBeforeClose when modifier is held");
  assert.equal(cleanKeyboard.state.shutdownReason, 2, "preflight restores HostShutdownReason after withExpectedShutdown");
  assert.deepEqual(cleanKeyboard.state.flushes, []);
  assert.deepEqual(cleanKeyboard.state.handleExpectedShutdownCalls, []);
  assert.equal(await f1.host.closeWindowSources(f1.owner), true, "commit + beforeunload must close cleanly on Cmd+Q");
  assert.equal(cleanKeyboard.state.closeDispatches, 1);
  assert.equal(cleanKeyboard.state.beforeUnloadVetoes, 0);
  assert.deepEqual(cleanKeyboard.state.vetoes, []);
  assert.deepEqual(cleanKeyboard.state.flushes, [1], "commitOriginalState must flush storage exactly once");
  assert.deepEqual(cleanKeyboard.state.handleExpectedShutdownCalls, [], "must not call handleExpectedShutdown a second time");
  assert.equal(f1.views[0].webContents.isDestroyed(), true);

  // 2. Clean workspace with window.confirmBeforeClose = "always" and HostShutdownReason.Unknown = 1
  const cleanAlways = createSourceCloseHarness({ confirmBeforeClose: "always", shutdownReason: 1 });
  const f2 = await setup(t, { executeJavaScript: cleanAlways.executeJavaScript, close: cleanAlways.close });
  await f2.show();
  assert.equal(await f2.host.checkWindowClose(f2.owner), true);
  assert.equal(await f2.host.closeWindowSources(f2.owner), true);
  assert.deepEqual(cleanAlways.state.vetoes, []);
  assert.deepEqual(cleanAlways.state.flushes, [1]);
  assert.deepEqual(cleanAlways.state.handleExpectedShutdownCalls, []);
  assert.equal(f2.views[0].webContents.isDestroyed(), true);

  // 3. Dirty / pending-backup workspace STILL vetoes both preflight and commit without flushing or arming beforeunload
  const dirty = createSourceCloseHarness({ confirmBeforeClose: "keyboardOnly", shutdownReason: 2, dataLossVeto: "veto.backups" });
  const f3 = await setup(t, { executeJavaScript: dirty.executeJavaScript, close: dirty.close });
  await f3.show();
  assert.equal(await f3.host.checkWindowClose(f3.owner), false);
  assert.equal(await f3.host.closeWindowSources(f3.owner), false);
  assert.deepEqual(dirty.state.vetoes, ["veto.backups", "veto.backups"]);
  assert.deepEqual(dirty.state.flushes, []);
  assert.deepEqual(dirty.state.handleExpectedShutdownCalls, []);
  assert.equal(dirty.state.closeDispatches, 0);
  assert.equal(dirty.state.shutdownReason, 2);
  assert.equal(f3.views[0].webContents.isDestroyed(), false);
  assert.equal(f3.host.getState(f3.owner).status, "ready");

  // 4. Late dirty edit arriving between commitOriginalState and native beforeunload STILL vetoes via will-prevent-unload
  //    and restores shutdownReason/disarms scope so a subsequent non-host beforeunload still confirms!
  const lateDirty = createSourceCloseHarness({
    confirmBeforeClose: "keyboardOnly",
    shutdownReason: 2,
    beforeUnloadHook: state => { state.dataLossVeto = "veto.textFiles"; },
  });
  const f4 = await setup(t, { executeJavaScript: lateDirty.executeJavaScript, close: lateDirty.close });
  await f4.show();
  assert.equal(await f4.host.closeWindowSources(f4.owner), false);
  assert.equal(lateDirty.state.closeDispatches, 1);
  assert.equal(lateDirty.state.beforeUnloadVetoes, 1);
  assert.deepEqual(lateDirty.state.flushes, [1]);
  assert.deepEqual(lateDirty.state.vetoes, ["veto.textFiles"]);
  assert.equal(lateDirty.state.shutdownReason, 2, "finally restores prior HostShutdownReason instead of leaking Api");
  assert.equal(lateDirty.state.window.__minicodeBeforeUnloadScope?.token, null, "one-shot beforeunload scope is consumed");
  assert.equal(f4.views[0].webContents.isDestroyed(), false);
  assert.equal(f4.host.getState(f4.owner).status, "ready");
  // Next direct non-host beforeunload must NOT have Api leaked and must still fire veto.confirmBeforeClose
  lateDirty.state.dataLossVeto = null;
  assert.equal(lateDirty.triggerDirectBeforeUnload(), true);
  assert.deepEqual(lateDirty.state.vetoes, ["veto.textFiles", "veto.confirmBeforeClose"]);
});

test("cancelled, timed-out, or owner-changed Code closes never leak Api or armed beforeunload state", async t => {
  // A. Owner validation flips false during commit preparation -> 1 flush, shutdownReason restored, arm never called
  const flushGateA = deferred(), flushEnteredA = deferred();
  const cancelledPrep = createSourceCloseHarness({
    confirmBeforeClose: "keyboardOnly",
    shutdownReason: 2,
    flushHook: async () => { flushEnteredA.resolve(); await flushGateA.promise; },
  });
  const fA = await setup(t, { executeJavaScript: cancelledPrep.executeJavaScript, close: cancelledPrep.close });
  await fA.show();
  let currentA = true;
  const closingA = fA.host.closeWindowSources(fA.owner, { isCurrent: () => currentA });
  await flushEnteredA.promise;
  currentA = false;
  flushGateA.resolve();
  assert.equal(await closingA, false);
  assert.deepEqual(cancelledPrep.state.flushes, [1]);
  assert.equal(cancelledPrep.state.closeDispatches, 0);
  assert.equal(cancelledPrep.state.shutdownReason, 2, "must restore prior shutdownReason after cancelled prepare");
  assert.equal(cancelledPrep.state.window.__minicodeBeforeUnloadScope, undefined, "must not arm beforeunload when prepare was cancelled");
  assert.equal(cancelledPrep.triggerDirectBeforeUnload(), true, "subsequent non-host beforeunload still confirms");
  assert.deepEqual(cancelledPrep.state.vetoes, ["veto.confirmBeforeClose"]);

  // B. Owner validation flips false during beforeunload arming -> disarms token, restores non-Api confirmation
  const armGateB = deferred(), armEnteredB = deferred();
  const cancelledArm = createSourceCloseHarness({
    confirmBeforeClose: "always",
    shutdownReason: 1,
    armHook: async () => { armEnteredB.resolve(); await armGateB.promise; },
  });
  const fB = await setup(t, { executeJavaScript: cancelledArm.executeJavaScript, close: cancelledArm.close });
  await fB.show();
  let currentB = true;
  const closingB = fB.host.closeWindowSources(fB.owner, { isCurrent: () => currentB });
  await armEnteredB.promise;
  currentB = false;
  armGateB.resolve();
  assert.equal(await closingB, false);
  await delay(10);
  assert.deepEqual(cancelledArm.state.flushes, [1]);
  assert.equal(cancelledArm.state.closeDispatches, 0);
  assert.equal(cancelledArm.state.shutdownReason, 1);
  assert.equal(cancelledArm.state.window.__minicodeBeforeUnloadScope?.token, null, "cancelled arm token must be disarmed");
  assert.equal(cancelledArm.triggerDirectBeforeUnload(), true, "subsequent non-host beforeunload still confirms");
  assert.deepEqual(cancelledArm.state.vetoes, ["veto.confirmBeforeClose"]);

  // C. Preparation times out and resolves late -> shutdownReason restored, late completion cannot arm or close
  const lateFlushC = deferred();
  const timedOut = createSourceCloseHarness({
    confirmBeforeClose: "keyboardOnly",
    shutdownReason: 2,
    flushHook: () => lateFlushC.promise,
  });
  const fC = await setup(t, { executeJavaScript: timedOut.executeJavaScript, close: timedOut.close });
  await fC.show();
  await assert.rejects(fC.host.closeWindowSources(fC.owner), /did not acknowledge/);
  lateFlushC.resolve();
  await delay(25);
  assert.deepEqual(timedOut.state.flushes, [1]);
  assert.equal(timedOut.state.closeDispatches, 0);
  assert.equal(timedOut.state.shutdownReason, 2, "late flush completion restores prior shutdownReason");
  assert.equal(timedOut.state.window.__minicodeBeforeUnloadScope, undefined);
  assert.equal(timedOut.triggerDirectBeforeUnload(), true, "subsequent non-host beforeunload still confirms after timeout");
  assert.deepEqual(timedOut.state.vetoes, ["veto.confirmBeforeClose"]);

  // D. Arming times out and resolves late -> cancelled token set prevents late arm from sticking
  const lateArmD = deferred(), armEnteredD = deferred();
  const timedOutArm = createSourceCloseHarness({
    confirmBeforeClose: "always",
    shutdownReason: 1,
    armHook: async () => { armEnteredD.resolve(); await lateArmD.promise; },
  });
  const fD = await setup(t, { executeJavaScript: timedOutArm.executeJavaScript, close: timedOutArm.close });
  await fD.show();
  const pendingD = fD.host.closeWindowSources(fD.owner);
  await armEnteredD.promise;
  await assert.rejects(pendingD, /did not acknowledge/);
  lateArmD.resolve();
  await delay(25);
  assert.deepEqual(timedOutArm.state.flushes, [1]);
  assert.equal(timedOutArm.state.closeDispatches, 0);
  assert.equal(timedOutArm.state.shutdownReason, 1);
  assert.equal(timedOutArm.state.window.__minicodeBeforeUnloadScope?.token, null, "late arm completion must respect cancelled token");
  assert.equal(timedOutArm.triggerDirectBeforeUnload(), true, "subsequent non-host beforeunload still confirms after arm timeout");
  assert.deepEqual(timedOutArm.state.vetoes, ["veto.confirmBeforeClose"]);

  // E. First arm stalls inside host resolution and times out; immediate retry installs closure and hits native veto,
  //    then stale first arm resolves late -> must reuse installed closure (single wrap), keep cancelled token,
  //    never clobber state or re-arm, and leave subsequent non-host beforeunload confirming!
  const staleResolve = deferred(), staleEntered = deferred();
  let armResolves = 0;
  const retryRace = createSourceCloseHarness({
    confirmBeforeClose: "keyboardOnly",
    shutdownReason: 2,
    resolveHostHook: async () => {
      // Call 1 = prepare1, Call 2 = arm1 (stall!), Call 3 = prepare2, Call 4 = arm2 (proceed!)
      if (++armResolves === 2) { staleEntered.resolve(); await staleResolve.promise; }
    },
    beforeUnloadHook: state => { state.dataLossVeto = "veto.backups"; },
  });
  const fE = await setup(t, { executeJavaScript: retryRace.executeJavaScript, close: retryRace.close });
  await fE.show();
  const firstClose = fE.host.closeWindowSources(fE.owner);
  await staleEntered.promise;
  await assert.rejects(firstClose, /did not acknowledge/);
  assert.equal(retryRace.state.closeDispatches, 0);
  // Immediately retry while first arm is still suspended inside resolveHostService!
  assert.equal(await fE.host.closeWindowSources(fE.owner), false, "retry observes real native beforeunload veto");
  assert.equal(retryRace.state.closeDispatches, 1);
  assert.equal(retryRace.state.beforeUnloadVetoes, 1);
  assert.equal(retryRace.state.onBeforeUnloadWraps, 1, "must wrap onBeforeUnload only once");
  const installedScope = retryRace.state.window.__minicodeBeforeUnloadScope;
  assert.ok(installedScope);
  assert.equal(installedScope.token, null);
  // Now let the timed-out first arm finish AFTER the retry's native veto
  staleResolve.resolve();
  await delay(25);
  assert.equal(retryRace.state.window.__minicodeBeforeUnloadScope, installedScope, "late first arm must reuse installed scope");
  assert.equal(retryRace.state.onBeforeUnloadWraps, 1, "late first arm must not double-wrap onBeforeUnload");
  assert.equal(installedScope.token, null, "late first arm must see its cancelled token and not re-arm");
  assert.equal(retryRace.state.shutdownReason, 2);
  retryRace.state.dataLossVeto = null;
  assert.equal(retryRace.triggerDirectBeforeUnload(), true, "subsequent non-host beforeunload still confirms after late arm");
  assert.deepEqual(retryRace.state.vetoes, ["veto.backups", "veto.confirmBeforeClose"]);
});

test("Close Workspace claim suppresses web confirmBeforeClose on Cmd+K F while preserving backup vetoes", async t => {
  const harness = createSourceCloseHarness({ confirmBeforeClose: "keyboardOnly", shutdownReason: 2, dataLossVeto: "veto.backups" });
  const f = await setup(t, {
    folderNavigationNext(view) { return new Promise(resolve => { view.nextNavigation = resolve; }); },
    executeJavaScript: harness.executeJavaScript,
  });
  const navigation = { ownerId: "stable-window", requestOwner: { session_id: "s1", conversation_id: "t1" }, isCurrent: () => true };
  await f.show(f.workspaceA, { folderNavigation: navigation });
  const source = f.views[0];
  const target = new URL(source.url); target.search = "?ew=true";

  // Dirty workspace must veto Close Folder claim even under withExpectedShutdown
  source.nextNavigation({ sequence: 1, url: target.href });
  await delay(25);
  const dirtyReq = f.owner.sent.at(-1).payload;
  assert.equal(await f.host.claimWorkspaceFolderRequest(f.owner, dirtyReq.requestId), null);
  assert.deepEqual(harness.state.vetoes, ["veto.backups"]);
  assert.deepEqual(harness.state.flushes, []);
  await f.host.finishWorkspaceFolderRequest(f.owner, dirtyReq.requestId);

  // Clean workspace with Cmd modifier held must succeed without flushing or leaking Api
  harness.state.dataLossVeto = null;
  harness.state.shutdownReason = 2;
  source.nextNavigation({ sequence: 2, url: target.href });
  await delay(25);
  const cleanReq = f.owner.sent.at(-1).payload;
  assert.deepEqual(await f.host.claimWorkspaceFolderRequest(f.owner, cleanReq.requestId), cleanReq);
  assert.deepEqual(harness.state.vetoes, ["veto.backups"]);
  assert.deepEqual(harness.state.flushes, []);
  assert.deepEqual(harness.state.handleExpectedShutdownCalls, []);
  assert.equal(harness.state.shutdownReason, 2);
});

test("rapid exit after partial-line stderr EADDRINUSE surfaces occupied-port diagnostic and leaves no startup stdio files", async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "minicode-stdio-eaddrinuse-")));
  const runtimeDir = path.join(root, "runtime");
  const outDir = path.join(runtimeDir, "out");
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, "server-main.js"), "");
  // Write >16KB UTF-8 payload (with multi-byte char crossing the 16384-byte read boundary)
  // followed by EADDRINUSE with no trailing newline and immediate exit(1).
  await fs.writeFile(path.join(outDir, "bootstrap-fork.js"), `
const pad = 'a'.repeat(16383) + '中' + 'Error: listen EADDRINUSE: address already in use 127.0.0.1:12345';
process.stderr.write(pad);
process.exit(1);
`);
  const owner = new EventEmitter();
  owner.isDestroyed = () => false;
  owner.webContents = new EventEmitter();
  owner.webContents.isDestroyed = () => false;
  owner.contentView = { addChildView() {}, removeChildView() {} };
  const stateRoot = path.join(root, "state");
  const host = createVSCodeWorkbenchHost({
    WebContentsView: class { constructor() { this.webContents = new EventEmitter(); } setVisible() {} setBounds() {} },
    getRuntime: () => ({ sourceRoot: runtimeDir, nodeExecutable: process.execPath, isBuilt: true }),
    getStateRoot: () => stateRoot,
    startupTimeoutMs: 5000,
  });
  t.after(async () => {
    await host.dispose(owner).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });
  await assert.rejects(
    host.show(owner, { workspaceRoot: "", windowKey: "stdio-eaddrinuse-fixture", bounds }),
    /saved port is occupied/,
  );
  const serverDataDir = path.join(
    stateRoot,
    "vscode-workbench",
    crypto.createHash("sha256").update("stdio-eaddrinuse-fixture").digest("hex").slice(0, 24),
    "workspaces",
    crypto.createHash("sha256").update("").digest("hex").slice(0, 24),
  );
  const entries = await fs.readdir(serverDataDir);
  assert.equal(entries.some(name => name.startsWith("startup-std")), false, "Startup stdio files must be cleaned up on rapid exit");
});

test("server exit during post-startup show() window-provider install never presents or focuses a dead view and recovers on retry", async t => {
  let killed = false;
  let remembered = 0;
  const f = await setup(t, {
    async executeJavaScript(_view, script) {
      if (!killed && script.includes("installSourceWindows")) {
        killed = true;
        const child = f.processes[0];
        const exited = new Promise(resolve => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
        await new Promise(resolve => setImmediate(resolve));
      }
      return undefined;
    },
  });
  const folderNavigation = {
    ownerId: "stable-window",
    requestOwner: { session_id: "s1", conversation_id: "c1" },
    isOrdinary: () => true,
    isCurrent: () => true,
    openWindow: async () => false,
    rememberWorkspace: () => { remembered += 1; },
  };
  const state = await f.host.show(f.owner, {
    workspaceRoot: f.workspaceA, windowKey: "stable-window", bounds, folderNavigation,
  });
  assert.equal(killed, true, "test hook must kill server during installSourceWindows");
  assert.equal(state.status, "failed");
  assert.equal(state.visible, false);
  assert.equal(f.views.length, 1);
  assert.equal(f.views[0].visible, false);
  assert.equal(f.views[0].focusCalls ?? 0, 0);
  assert.equal(remembered, 0);

  const originalOrigin = new URL(f.views[0].url).origin;
  const originalPartition = f.views[0].config.webPreferences.partition;
  const recovered = await f.host.show(f.owner, {
    workspaceRoot: f.workspaceA, windowKey: "stable-window", bounds, folderNavigation,
  });
  assert.equal(recovered.status, "ready");
  assert.equal(recovered.visible, true);
  assert.equal(f.processes.length, 2);
  assert.notEqual(recovered.serverPid, f.processes[0].pid);
  assert.equal(new URL(f.views[1].url).origin, originalOrigin);
  assert.equal(f.views[1].config.webPreferences.partition, originalPartition);
  assert.equal(remembered, 1);
});

test("unexpected post-startup server exit clears pending focus restore, hides view, and recovers on reopen", async t => {
  const f = await setup(t);
  f.owner.focused = false;
  f.owner.isFocused = () => f.owner.focused;
  const initial = await f.show();
  assert.equal(initial.status, "ready");
  assert.equal(initial.visible, true);
  const originalOrigin = new URL(f.views[0].url).origin;
  const originalPartition = f.views[0].config.webPreferences.partition;
  const firstPid = f.processes[0].pid;

  const exited = new Promise(resolve => f.processes[0].once("exit", resolve));
  f.processes[0].kill("SIGTERM");
  await exited;
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(f.host.getState(f.owner).status, "failed");
  assert.equal(f.host.getState(f.owner).visible, false);
  assert.equal(f.owner.children.size, 0);
  assert.equal(f.views[0].webContents.isDestroyed(), true);

  // Regaining window focus after server exit must not throw or resurrect focus.
  f.owner.focused = true;
  f.owner.emit("focus");
  assert.equal(f.host.getActiveWebContents(f.owner), null);

  const recovered = await f.show();
  assert.equal(recovered.status, "ready");
  assert.equal(recovered.visible, true);
  assert.notEqual(recovered.serverPid, firstPid);
  assert.equal(new URL(f.views[1].url).origin, originalOrigin);
  assert.equal(f.views[1].config.webPreferences.partition, originalPartition);
});
