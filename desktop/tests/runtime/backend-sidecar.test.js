"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const backendSidecar = require("../../backend-sidecar");

function createChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killCalls = [];
  child.kill = (signal) => {
    child.killCalls.push(signal);
    queueMicrotask(() => exitChild(child, null, signal));
    return true;
  };
  return child;
}

function exitChild(child, code = 0, signal = null) {
  child.exitCode = code;
  child.signalCode = signal;
  child.emit("exit", code, signal);
}

function initialize({ spawnProcess, sleep, config: configOverrides = {} } = {}) {
  backendSidecar.resetStopRequested();
  backendSidecar.clearBackendRestartTimer();
  backendSidecar.init({
    writeStdout: () => {},
    writeStderr: () => {},
    getAppRoot: () => process.cwd(),
    sleep: sleep || (async () => {}),
    spawnProcess,
    config: {
      manageBackend: true,
      pythonCommand: "python",
      backendHost: "127.0.0.1",
      resolvedBackendPort: 8000,
      resolvedApiBaseUrl: "http://127.0.0.1:8000",
      restartInitialDelayMs: 60_000,
      restartMaxDelayMs: 60_000,
      restartJitterRatio: 0,
      ...configOverrides,
    },
  });
}

function releaseChild(child) {
  if (backendSidecar.getBackendProcess() === child) {
    exitChild(child);
  }
  backendSidecar.clearBackendRestartTimer();
}

test.afterEach(() => {
  const ownedChild = backendSidecar.getBackendProcess();
  if (ownedChild) releaseChild(ownedChild);
  backendSidecar.clearBackendRestartTimer();
});

test("sidecar logs keep complete UTF-8 records and hide split credentials independently on stdout and stderr", async () => {
  const child = createChild(101);
  const out = [];
  const err = [];
  backendSidecar.resetStopRequested();
  backendSidecar.init({
    spawnProcess: () => child,
    writeStdout: text => out.push(text),
    writeStderr: text => err.push(text),
    getAppRoot: () => process.cwd(),
    config: { manageBackend: true },
  });
  assert.equal(backendSidecar.startBackendSidecar(), child);
  const first = Buffer.from("请求 api_key=split-only-fixture status=403\n");
  child.stdout.write(first.subarray(0, 2));
  child.stdout.write(first.subarray(2, 14));
  child.stderr.write("Authorization: Bea");
  assert.deepEqual([out, err], [[], []], "partial lines must not reach either sink");
  child.stdout.write(first.subarray(14));
  child.stdout.write("-----BEGIN PRIVATE KEY-----\nprivate-only-fixture\n");
  child.stderr.write("rer header-only-fixture requestId=7\r\n");
  child.stdout.write("-----END PRIVATE KEY-----\ntrace: demo.py:43\n");
  child.stderr.write("oversized-only-fixture " + "a".repeat(65536));
  child.stderr.write("tail-only-fixture\nrecovered status=409\n");
  const ended = Promise.all([child.stdout, child.stderr].map(stream =>
    new Promise(resolve => stream.once("end", resolve))));
  child.stdout.end("no trailing newline");
  child.stderr.end("session_token=final-only-fixture");
  await ended;
  assert.doesNotMatch(out.join("") + err.join(""), /only-fixture/);
  assert.match(out.join(""), /请求 api_key=\[REDACTED\] status=403\n/);
  assert.match(out.join(""), /\[REDACTED PRIVATE KEY\]/);
  assert.match(out.join(""), /trace: demo\.py:43/);
  assert.match(out.join(""), /no trailing newline$/);
  assert.match(err.join(""), /requestId=7\r\n/);
  assert.match(err.join(""), /oversized log line/);
  assert.match(err.join(""), /recovered status=409/);
  assert.match(err.join(""), /session_token=\[REDACTED\]$/);
  assert.ok(err.join("").length < 1024);
});

test("backend readiness retries non-2xx responses and accepts the next 2xx", async () => {
  initialize();
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return { ok: calls >= 2 };
  };
  try {
    await backendSidecar.waitForBackendReady("http://127.0.0.1:1", 1200);
    assert.equal(calls, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test("stale child exit and error events do not clear the current owner", () => {
  const first = createChild(101);
  const second = createChild(102);
  const children = [first, second];
  initialize({ spawnProcess: () => children.shift() });

  assert.equal(backendSidecar.startBackendSidecar(), first);
  first.emit("error", new Error("first spawn failed"));
  backendSidecar.clearBackendRestartTimer();
  assert.equal(backendSidecar.getBackendProcess(), null);

  assert.equal(backendSidecar.startBackendSidecar(), second);
  first.emit("exit", 1, null);
  first.emit("error", new Error("late stale error"));

  assert.equal(backendSidecar.getBackendProcess(), second);
  assert.equal(backendSidecar.isBackendManagedByApp(), true);
  releaseChild(second);
});

test("backend receives the packaged resources directory separately from user folders", () => {
  const child = createChild(151);
  let spawnOptions;
  const resourcesDirectory = path.resolve("Program Files", "MiniCode", "resources");
  const pythonDirectory = path.join(resourcesDirectory, "python-runtime");
  const githubDirectory = path.join(resourcesDirectory, "github-runtime", "bin");
  const languageServicesDirectory = path.join(resourcesDirectory, "language-services");
  const desktopDirectory = path.resolve("Users", "alice", "Desktop");
  initialize({
    config: {
      pythonCommand: path.join(pythonDirectory, process.platform === "win32" ? "python.exe" : "python3"),
      githubCliCommand: path.join(githubDirectory, process.platform === "win32" ? "gh.exe" : "gh"),
      appResourcesDir: resourcesDirectory,
      editorLanguageServicesDir: languageServicesDirectory,
      desktopDir: desktopDirectory,
    },
    spawnProcess: (_command, _args, options) => {
      spawnOptions = options;
      return child;
    },
  });

  backendSidecar.startBackendSidecar();

  assert.equal(
    spawnOptions.env.MINICODE_APP_RESOURCES_DIR,
    resourcesDirectory,
  );
  assert.equal(spawnOptions.env.MINICODE_DESKTOP_DIR, desktopDirectory);
  assert.equal(spawnOptions.env.MINICODE_DESKTOP_OWNED, "1");
  assert.deepEqual(spawnOptions.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(spawnOptions.detached, process.platform !== "win32");
  assert.equal(spawnOptions.env.MINICODE_EDITOR_LANGUAGE_SERVICES_DIR, languageServicesDirectory);
  assert.equal(
    spawnOptions.env.MINICODE_GH_COMMAND,
    path.join(githubDirectory, process.platform === "win32" ? "gh.exe" : "gh"),
  );
  const pathKey = Object.keys(spawnOptions.env).find((name) => name.toLowerCase() === "path");
  assert.equal(
    spawnOptions.env[pathKey].split(path.delimiter)[0],
    pythonDirectory,
  );
  assert.equal(
    spawnOptions.env[pathKey].split(path.delimiter)[1],
    githubDirectory,
  );
  releaseChild(child);
});

test("source desktop makes its prepared GitHub runtime available to the backend and shell tools", () => {
  const child = createChild(152);
  const sourceRoot = path.resolve(desktopRoot, "..");
  const githubCliCommand = path.join(sourceRoot, "desktop", "github-runtime", "bin", process.platform === "win32" ? "gh.exe" : "gh");
  let spawnOptions;
  initialize({
    config: { githubCliCommand, appResourcesDir: sourceRoot, editorLanguageServicesDir: path.join(desktopRoot, "language-services") },
    spawnProcess: (_command, _args, options) => {
      spawnOptions = options;
      return child;
    },
  });

  backendSidecar.startBackendSidecar();

  assert.equal(spawnOptions.env.MINICODE_APP_RESOURCES_DIR, sourceRoot);
  assert.equal(spawnOptions.env.MINICODE_GH_COMMAND, githubCliCommand);
  assert.equal(spawnOptions.env.MINICODE_EDITOR_LANGUAGE_SERVICES_DIR, path.join(sourceRoot, "desktop", "language-services"));
  const pathKey = Object.keys(spawnOptions.env).find((name) => name.toLowerCase() === "path");
  assert.equal(spawnOptions.env[pathKey].split(path.delimiter)[0], path.dirname(githubCliCommand));
  releaseChild(child);
});

test("PATH-resolved commands keep the inherited search path without inventing runtime directories", () => {
  const child = createChild(153);
  const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") || "PATH";
  const previousPath = process.env[pathKey];
  const inheritedPath = [path.resolve("system-bin"), path.resolve("user-bin")].join(path.delimiter);
  let spawnOptions;
  process.env[pathKey] = inheritedPath;
  try {
    initialize({
      config: { pythonCommand: "python3", githubCliCommand: "gh" },
      spawnProcess: (_command, _args, options) => { spawnOptions = options; return child; },
    });
    backendSidecar.startBackendSidecar();
    assert.equal(spawnOptions.env[pathKey], inheritedPath);
    assert.equal(spawnOptions.env.MINICODE_GH_COMMAND, "gh");
  } finally {
    if (previousPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = previousPath;
    releaseChild(child);
  }
});

test("concurrent managed launches resolve runtime and spawn only once", async () => {
  const child = createChild(201);
  let spawnCalls = 0;
  initialize({
    spawnProcess: () => {
      spawnCalls += 1;
      return child;
    },
  });

  const originalFetch = global.fetch;
  let releaseRuntime;
  let releaseFetch;
  let runtimeCalls = 0;
  global.fetch = () => new Promise((resolve) => {
    releaseFetch = resolve;
  });
  const runtimePromise = new Promise((resolve) => {
    releaseRuntime = resolve;
  });
  const resolveRuntime = () => {
    runtimeCalls += 1;
    return runtimePromise;
  };
  const runtime = {
    revision: 1,
    apiBaseUrl: "http://127.0.0.1:8000",
    wsBaseUrl: "ws://127.0.0.1:8000",
  };

  try {
    const firstLaunch = backendSidecar.launchBackendSidecar({
      resolveRuntime,
      getRuntime: () => runtime,
      timeoutMs: 1200,
    });
    const secondLaunch = backendSidecar.launchBackendSidecar({
      resolveRuntime,
      getRuntime: () => runtime,
      timeoutMs: 1200,
    });

    assert.equal(runtimeCalls, 1);
    const pending = backendSidecar.getPendingBackendLaunch();
    assert.ok(pending instanceof Promise);
    releaseRuntime(runtime);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(spawnCalls, 1);
    releaseFetch({ ok: true });

    const [firstResult, secondResult] = await Promise.all([firstLaunch, secondLaunch]);
    assert.equal(firstResult, runtime);
    assert.equal(secondResult, runtime);
    assert.equal(await pending, runtime);
    assert.equal(backendSidecar.getPendingBackendLaunch(), null);
  } finally {
    global.fetch = originalFetch;
    releaseChild(child);
  }
});

test("readiness failure retires the child that failed startup", async () => {
  const child = createChild(301);
  let backendSpawnCalls = 0;
  let taskkillCalls = 0;
  initialize({
    spawnProcess: (command) => {
      if (command === "taskkill") {
        taskkillCalls += 1;
        const taskkill = new EventEmitter();
        queueMicrotask(() => {
          exitChild(child, 1, null);
          taskkill.emit("exit", 0);
        });
        return taskkill;
      }
      backendSpawnCalls += 1;
      return child;
    },
  });

  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false });
  const runtime = {
    revision: 1,
    apiBaseUrl: "http://127.0.0.1:8000",
    wsBaseUrl: "ws://127.0.0.1:8000",
  };

  try {
    await assert.rejects(
      backendSidecar.launchBackendSidecar({
        resolveRuntime: async () => runtime,
        getRuntime: () => runtime,
        timeoutMs: 5,
      }),
      /readiness check timed out/,
    );
    assert.equal(backendSpawnCalls, 1);
    assert.equal(backendSidecar.getPendingBackendLaunch(), null);
    assert.equal(backendSidecar.getBackendProcess(), null);
    assert.equal(taskkillCalls + child.killCalls.length, 1);
  } finally {
    global.fetch = originalFetch;
    backendSidecar.clearBackendRestartTimer();
  }
});

test("orderUnixDescendantsFromPs orders deep descendants leaf-to-root, captures PGID orphans, and excludes selfPid", () => {
  const psOutput = [
    "  100   1  100", // root sidecar
    "  101 100  100", // depth 1 child (mcp)
    "  102 101  100", // depth 2 grandchild (shell)
    "  103 102  200", // depth 3 great-grandchild (reparented pgid)
    "  104   1  100", // reparented to init(1) but still in PGID 100
    "  999 100  100", // selfPid must be excluded
    "  555   1  555", // unrelated process
  ].join("\n");
  const ordered = backendSidecar.orderUnixDescendantsFromPs(psOutput, 100, 999);
  assert.equal(ordered[0], 103);
  assert.equal(ordered[1], 102);
  assert.ok(ordered.slice(2).includes(101));
  assert.ok(ordered.slice(2).includes(104));
  assert.equal(ordered.includes(999), false);
  assert.equal(ordered.includes(555), false);
  assert.equal(ordered.includes(100), false);
});

test("Unix sidecar teardown signals descendants leaf-to-root plus detached PGID and crash exit cleans up orphaned PGID", { skip: process.platform === "win32" }, async () => {
  const child = createChild(4100);
  const signals = [];
  backendSidecar.resetStopRequested();
  backendSidecar.clearBackendRestartTimer();
  backendSidecar.init({
    writeStdout: () => {},
    writeStderr: () => {},
    getAppRoot: () => process.cwd(),
    sleep: async () => {},
    spawnProcess: () => child,
    listDescendants: async (pid) => (pid === 4100 ? [4103, 4102, 4101] : []),
    killProcess: (targetPid, sig) => {
      signals.push([targetPid, sig]);
      if (targetPid === -4100 && sig === "SIGTERM") {
        queueMicrotask(() => exitChild(child, null, "SIGTERM"));
      }
    },
    config: {
      manageBackend: true,
      pythonCommand: "python3",
      backendHost: "127.0.0.1",
      resolvedBackendPort: 8000,
      resolvedApiBaseUrl: "http://127.0.0.1:8000",
      restartInitialDelayMs: 60_000,
      restartMaxDelayMs: 60_000,
      restartJitterRatio: 0,
    },
  });

  let spawnedEnv;
  backendSidecar.init({
    writeStdout: () => {},
    writeStderr: () => {},
    getAppRoot: () => process.cwd(),
    sleep: async () => {},
    spawnProcess: (_cmd, _args, opts) => { spawnedEnv = opts.env; return child; },
    listDescendants: async (pid) => (pid === 4100 ? [4103, 4102, 4101] : []),
    killProcess: (targetPid, sig) => {
      signals.push([targetPid, sig]);
      if (targetPid === -4100 && sig === "SIGTERM") {
        queueMicrotask(() => exitChild(child, null, "SIGTERM"));
      }
    },
    config: {
      manageBackend: true,
      pythonCommand: "python3",
      backendHost: "127.0.0.1",
      resolvedBackendPort: 8000,
      resolvedApiBaseUrl: "http://127.0.0.1:8000",
      restartInitialDelayMs: 60_000,
      restartMaxDelayMs: 60_000,
      restartJitterRatio: 0,
    },
  });

  backendSidecar.startBackendSidecar();
  // PERF-11: allow Python .pyc bytecode caching instead of setting PYTHONDONTWRITEBYTECODE=1
  assert.equal("PYTHONDONTWRITEBYTECODE" in spawnedEnv, false);

  await backendSidecar.terminateProcessTree(child, "SIGTERM");
  assert.deepEqual(signals.slice(0, 4), [
    [4103, "SIGTERM"],
    [4102, "SIGTERM"],
    [4101, "SIGTERM"],
    [-4100, "SIGTERM"],
  ]);
  // Let child's queued exit microtask settle before switching killProcess mock
  await new Promise((resolve) => setImmediate(resolve));

  // Unexpected child crash also triggers orphaned process group cleanup
  const crashedChild = createChild(4200);
  const crashSignals = [];
  backendSidecar.init({
    writeStdout: () => {},
    writeStderr: () => {},
    getAppRoot: () => process.cwd(),
    sleep: async () => {},
    spawnProcess: () => crashedChild,
    listDescendants: async (pid) => (pid === 4200 ? [4202, 4201] : []),
    killProcess: (targetPid, sig) => { crashSignals.push([targetPid, sig]); },
    config: { manageBackend: true, restartInitialDelayMs: 60_000, restartMaxDelayMs: 60_000, restartJitterRatio: 0 },
  });
  backendSidecar.startBackendSidecar();
  exitChild(crashedChild, 137, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(crashSignals, [[4202, "SIGTERM"], [4201, "SIGTERM"], [-4200, "SIGTERM"]]);
  backendSidecar.clearBackendRestartTimer();
});

test("waitForBackendReady uses progressive fast backoff instead of a fixed 400ms interval", async () => {
  const delays = [];
  initialize({
    sleep: async (ms) => { delays.push(ms); },
  });
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return { ok: calls >= 6 };
  };
  try {
    await backendSidecar.waitForBackendReady("http://127.0.0.1:1", 5000);
    assert.deepEqual(delays, [40, 80, 150, 250, 250]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("W10DW6-01: backend-sidecar merges app://- into MINICODE_CORS_ORIGINS without losing existing origins", () => {
  assert.equal(backendSidecar.mergeCorsOrigins(""), "app://-");
  assert.equal(backendSidecar.mergeCorsOrigins("https://a.example, https://b.example "), "https://a.example,https://b.example,app://-");
  assert.equal(backendSidecar.mergeCorsOrigins("app://-,https://a.example"), "app://-,https://a.example");

  const prevCors = process.env.MINICODE_CORS_ORIGINS;
  process.env.MINICODE_CORS_ORIGINS = "https://custom.local";
  let spawnedEnv = null;
  const child = createChild(4550);
  try {
    initialize({
      spawnProcess: (_cmd, _args, options) => {
        spawnedEnv = options.env;
        return child;
      },
    });
    backendSidecar.startBackendSidecar();
    assert.equal(spawnedEnv.MINICODE_CORS_ORIGINS, "https://custom.local,app://-");
  } finally {
    if (prevCors === undefined) delete process.env.MINICODE_CORS_ORIGINS;
    else process.env.MINICODE_CORS_ORIGINS = prevCors;
    releaseChild(child);
  }
});

test("B36-W7: startBackendSidecar reads live port/URL getters after resolveBackendRuntime and forwards keychain-free env", () => {
  const child = createChild(4551);
  let resolvedPort = 8000;
  let spawnedEnv = null;
  const saved = {
    MINICODE_CREDENTIALS_STORE: process.env.MINICODE_CREDENTIALS_STORE,
    CODEX_CREDENTIALS_STORE: process.env.CODEX_CREDENTIALS_STORE,
    PYTHON_KEYRING_BACKEND: process.env.PYTHON_KEYRING_BACKEND,
    MINICODE_BACKEND_PORT: process.env.MINICODE_BACKEND_PORT,
  };
  process.env.MINICODE_CREDENTIALS_STORE = "file";
  process.env.CODEX_CREDENTIALS_STORE = "file";
  process.env.PYTHON_KEYRING_BACKEND = "keyring.backends.null.Keyring";
  process.env.MINICODE_BACKEND_PORT = "19001";
  try {
    backendSidecar.resetStopRequested();
    backendSidecar.clearBackendRestartTimer();
    backendSidecar.init({
      writeStdout: () => {},
      writeStderr: () => {},
      getAppRoot: () => path.resolve(desktopRoot, ".."),
      sleep: async () => {},
      spawnProcess: (_cmd, _args, options) => {
        spawnedEnv = options.env;
        return child;
      },
      config: {
        manageBackend: true,
        pythonCommand: "python3",
        backendHost: "127.0.0.1",
        get resolvedBackendPort() { return resolvedPort; },
        get resolvedApiBaseUrl() { return `http://127.0.0.1:${resolvedPort}`; },
        get resolvedWsBaseUrl() { return `ws://127.0.0.1:${resolvedPort}`; },
        get resolvedFrontendUrl() { return "http://127.0.0.1:5173"; },
        runtimeToken: "rt-b36-w7",
        stateRoot: path.join(os.tmpdir(), "minicode-sidecar-state"),
      },
    });
    // Simulate resolveBackendRuntime() bumping a busy port before spawn
    resolvedPort = 19002;
    backendSidecar.startBackendSidecar();
    assert.equal(spawnedEnv.MINICODE_BACKEND_HOST, "127.0.0.1");
    assert.equal(spawnedEnv.MINICODE_BACKEND_PORT, "19002");
    assert.equal(spawnedEnv.MINICODE_API_BASE_URL, "http://127.0.0.1:19002");
    assert.equal(spawnedEnv.MINICODE_WS_BASE_URL, "ws://127.0.0.1:19002");
    assert.equal(spawnedEnv.MINICODE_FRONTEND_URL, "http://127.0.0.1:5173");
    assert.equal(spawnedEnv.MINICODE_RUNTIME_TOKEN, "rt-b36-w7");
    assert.equal(spawnedEnv.MINICODE_DESKTOP_OWNED, "1");
    assert.equal(spawnedEnv.MINICODE_CREDENTIALS_STORE, "file");
    assert.equal(spawnedEnv.CODEX_CREDENTIALS_STORE, "file");
    assert.equal(spawnedEnv.PYTHON_KEYRING_BACKEND, "keyring.backends.null.Keyring");
    assert.ok(spawnedEnv.MINICODE_CORS_ORIGINS.split(",").includes("app://-"));
    assert.ok(spawnedEnv.PYTHONPATH.split(path.delimiter).includes(path.resolve(desktopRoot, "..")));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    releaseChild(child);
  }
});
