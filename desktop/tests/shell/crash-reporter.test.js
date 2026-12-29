"use strict";
const { desktopRoot } = require("../support/desktop");

const assert = require("node:assert/strict");
const test = require("node:test");

const crashReporting = require("../../crash-reporter");

test("crash endpoint requires HTTPS and rejects credentials", () => {
  assert.equal(
    crashReporting.validatedCrashSubmitUrl("https://crashes.example.com/intake"),
    "https://crashes.example.com/intake",
  );
  assert.throws(() => crashReporting.validatedCrashSubmitUrl("http://crashes.example.com"), /must use HTTPS/);
  assert.throws(() => crashReporting.validatedCrashSubmitUrl("https://user:pass@crashes.example.com"), /cannot contain credentials/);
});

test("crash reporter starts local collection without an upload endpoint", () => {
  const previous = process.env.MINICODE_CRASH_REPORT_URL;
  delete process.env.MINICODE_CRASH_REPORT_URL;
  let options;
  try {
    const result = crashReporting.init({
      crashReporter: { start: (value) => { options = value; } },
      app: { getVersion: () => "1.2.3" },
    });
    assert.equal(result.enabled, true);
    assert.equal(result.uploading, false);
    assert.equal(options.uploadToServer, false);
    assert.equal(Object.hasOwn(options, "submitURL"), false);
    assert.equal(options.extra.version, "1.2.3");
  } finally {
    if (previous === undefined) delete process.env.MINICODE_CRASH_REPORT_URL;
    else process.env.MINICODE_CRASH_REPORT_URL = previous;
  }
});

test("explicit loopback testing allows only HTTP, including IPv6", () => {
  const previous = process.env.MINICODE_ALLOW_INSECURE_CRASH_ENDPOINT;
  process.env.MINICODE_ALLOW_INSECURE_CRASH_ENDPOINT = "1";
  try {
    assert.equal(crashReporting.validatedCrashSubmitUrl("http://[::1]/intake"), "http://[::1]/intake");
    assert.equal(crashReporting.validatedCrashSubmitUrl("http://localhost/intake"), "http://localhost/intake");
    assert.throws(() => crashReporting.validatedCrashSubmitUrl("ftp://localhost/intake"), /must use HTTPS/);
    assert.throws(() => crashReporting.validatedCrashSubmitUrl("http://remote.example/intake"), /must use HTTPS/);
    assert.throws(() => crashReporting.validatedCrashSubmitUrl("http://user:pass@[::1]/intake"), /cannot contain credentials/);
  } finally {
    if (previous === undefined) delete process.env.MINICODE_ALLOW_INSECURE_CRASH_ENDPOINT;
    else process.env.MINICODE_ALLOW_INSECURE_CRASH_ENDPOINT = previous;
  }
});

test("DTX-11: crash-reporter prunes stale minidumps, reads last crash report, redacts secrets, and resolves dynamic release channel", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dumpsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-crash-dumps-"));
  t.after(() => fs.rmSync(dumpsRoot, { recursive: true, force: true }));

  const completedDir = path.join(dumpsRoot, "completed");
  fs.mkdirSync(completedDir, { recursive: true });
  const now = Date.now();
  const oldDump = path.join(completedDir, "old.dmp");
  const freshDump1 = path.join(completedDir, "fresh-1.dmp");
  const freshDump2 = path.join(completedDir, "fresh-2.dmp.gz");
  const freshDump3 = path.join(completedDir, "fresh-3.dmp");
  fs.writeFileSync(oldDump, "old");
  fs.writeFileSync(freshDump1, "f1");
  fs.writeFileSync(freshDump2, "f2");
  fs.writeFileSync(freshDump3, "f3");
  const thirtyDaysAgo = new Date(now - 30 * 86_400_000);
  fs.utimesSync(oldDump, thirtyDaysAgo, thirtyDaysAgo);
  fs.utimesSync(freshDump1, new Date(now - 3000), new Date(now - 3000));
  fs.utimesSync(freshDump2, new Date(now - 2000), new Date(now - 2000));
  fs.utimesSync(freshDump3, new Date(now - 1000), new Date(now - 1000));

  const pruned = crashReporting.pruneStaleCrashDumps({ crashDumpsDir: dumpsRoot, maxAgeDays: 14, maxFiles: 2, now });
  assert.equal(pruned.scanned, 4);
  assert.equal(pruned.removed, 2);
  assert.equal(pruned.kept, 2);
  assert.equal(fs.existsSync(oldDump), false);
  assert.equal(fs.existsSync(freshDump1), false);
  assert.equal(fs.existsSync(freshDump2), true);
  assert.equal(fs.existsSync(freshDump3), true);

  const report = crashReporting.readLastCrashReport({
    getLastCrashReport: () => ({ id: "crash-99", date: new Date("2026-12-05T00:00:00.000Z") }),
  });
  assert.deepEqual(report, { id: "crash-99", date: "2026-12-05T00:00:00.000Z" });
  assert.equal(crashReporting.readLastCrashReport({}), null);

  const redacted = crashReporting.redactSensitiveFields({
    runtimeToken: "super-secret",
    nested: { apiKey: "abc", message: "Authorization: Bearer tok_1234567890 and sk-1234567890abcdef1234" },
    safeField: "ok",
  });
  assert.equal(redacted.runtimeToken, "[REDACTED]");
  assert.equal(redacted.nested.apiKey, "[REDACTED]");
  assert.equal(redacted.nested.message.includes("tok_1234567890"), false);
  assert.equal(redacted.nested.message.includes("sk-1234567890abcdef1234"), false);
  assert.equal(redacted.safeField, "ok");

  assert.equal(crashReporting.getReleaseChannel({ MINICODE_RELEASE_CHANNEL: "canary" }), "canary");
  assert.equal(crashReporting.getReleaseChannel({}), "stable");
  const mainSrc = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.equal(mainSrc.includes("windows_private_beta"), false, "main.js must not hardcode windows_private_beta");
});

test("startup IPC and incident snapshots keep error locations without disclosing provider fields", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const main = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const incidents = [];
  const logs = [];
  const ctx = vm.createContext({
    Error,
    crashReporting,
    recentDiagnosticIncidents: incidents,
    appendDesktopLog: (text) => logs.push(text),
    utils: { getDesktopLogPath: () => "desktop.log" },
  });
  for (const name of ["recordDiagnosticIncident", "serializeError"]) {
    const start = main.indexOf("function " + name + "(");
    assert.ok(start > 0);
    vm.runInContext(main.slice(start, main.indexOf("\n}", start) + 2), ctx);
  }
  const error = new Error("setup failed api_key=error-only-fixture status=401");
  error.stack = error.message + "\n  at startup (main.js:3:6)";
  const state = ctx.serializeError(error);
  assert.doesNotMatch(JSON.stringify(state), /only-fixture/);
  assert.match(state.message, /status=401/);
  assert.match(state.detail, /at startup \(main\.js:3:6\)/);
  assert.equal(state.logsPath, "desktop.log");
  const details = { secretAccessKey: "incident-only-fixture", message: error.message, code: "ECONNRESET" };
  const incident = ctx.recordDiagnosticIncident("backend", details);
  assert.equal(incidents[0], incident);
  assert.equal(incident.details.code, "ECONNRESET");
  assert.equal(details.secretAccessKey, "incident-only-fixture", "do not mutate the source error");
  assert.doesNotMatch(JSON.stringify([incidents, logs]), /only-fixture/);
});

test("diagnostics mask provider credentials, authorization headers and cookies without losing ordinary details", () => {
  const fields = {
    api_key: "message-only-fixture",
    image_api_key: "image-only-fixture",
    accessKeyId: "access-only-fixture",
    aws_access_key_id: "account-only-fixture",
    secretAccessKey: "secret-only-fixture",
    sessionToken: "session-only-fixture",
    AWS_BEARER_TOKEN_BEDROCK: "bedrock-only-fixture",
    credential_id: "reference-only-fixture",
    credentials_path: "/a test/fixture.json",
    "X-Amz-Security-Token": "aws-only-fixture",
    "X-Goog-Api-Key": "api-only-fixture",
    "Proxy-Authorization": "Basic basic-only-fixture",
    Authorization: "Bearer bearer-only-fixture",
    Cookie: "a=cookie-only-fixture; b=two",
    "Set-Cookie": "c=special-only-fixture; Path=/",
    password: "fake \"quoted\" fixture",
  };
  const profile = { ...fields, requestId: "request-7", model: "demo", status: 409 };
  const expected = { ...profile };
  for (const name of Object.keys(fields)) expected[name] = "[REDACTED]";
  assert.deepEqual(crashReporting.redactSensitiveFields(profile), expected);
  const filtered = crashReporting.redactStringSecrets(JSON.stringify(profile));
  assert.deepEqual(JSON.parse(filtered), expected);
  assert.equal(crashReporting.redactStringSecrets(filtered), filtered);
  const text = [
    "requestId=request-7",
    "Cookie: sid=cookie-only-fixture; b=two",
    "Authorization: Basic basic-only-fixture requestId=request-8",
    "Proxy-Authorization: AWS4-HMAC-SHA256 Credential=a, Signature=signature-only-fixture",
    "AWS_BEARER_TOKEN_BEDROCK=bedrock-only-fixture",
    "secretAccessKey=a session_token=session-only-fixture",
    "https://user-only-fixture:password-only-fixture@proxy.invalid/?access%5Ftoken=query-only-fixture&requestId=request-7",
    "result=409",
  ].join("\n");
  const safe = crashReporting.redactStringSecrets(text);
  assert.doesNotMatch(safe, /only-fixture|b=two|secretAccessKey=a\b/);
  assert.match(safe, /proxy\.invalid\/.*requestId=request-7/);
  assert.match(safe, /requestId=request-8/);
  assert.match(safe, /\nresult=409/);
  assert.equal(crashReporting.redactStringSecrets(safe), safe);
});

test("ENV-10 & W11SET-10: createDiagnosticArchive builds atomic no-clobber bounded ZIP with 4 MiB ring logs, full redaction, progress callbacks, reportId, and real unzip verification", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const utils = require("../../utils");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-diag-archive-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) Ring buffer records log lines and stays bounded
  utils.clearDesktopLogRing();
  utils.appendDesktopLog("boot ok Authorization: Bearer secret_ring_tok_999999 and sk-proj-abcdef1234567890abcd");
  const ringText = utils.getDesktopLogRingText();
  assert.ok(ringText.includes("boot ok"));

  const desktopLog = path.join(root, "desktop.log");
  const backendLog = path.join(root, "backend.log");
  const dumpsDir = path.join(root, "crashDumps");
  fs.mkdirSync(dumpsDir, { recursive: true });
  fs.writeFileSync(desktopLog, "desktop line ghp_1234567890abcdefghijklmno\n");
  // The 4 MiB tail must skip a partial line when its field name was truncated.
  fs.writeFileSync(backendLog, "password=" + "x".repeat(4 * 1024 * 1024) + "partial-only-fixture\n");
  fs.appendFileSync(backendLog, "backend line https://alice:topsecret@proxy.internal:8080/api\n");
  fs.appendFileSync(backendLog, 'response={"secretAccessKey":"backend-only-fixture","status":409}\n');
  fs.writeFileSync(path.join(dumpsDir, "recent.dmp"), "mini-dump-bytes");

  const progressPhases = [];
  const result = crashReporting.createDiagnosticArchive({
    outputDir: path.join(root, "diagnostics"),
    diagnosticsPayload: {
      appVersion: "1.0.0",
      runtimeToken: "leak_me_not_token",
      recentIncidents: [{ detail: "failed with x-minicode-token: tok_super_secret_123456" }],
    },
    ringLogText: ringText,
    desktopLogPath: desktopLog,
    backendLogPath: backendLog,
    crashDumpsDir: dumpsDir,
    lastCrashReport: { id: "crash-7", date: "2026-12-05T00:00:00.000Z" },
    backendDiagnostics: { rssMb: 128, apiKey: "backend-secret-key" },
    connectivityEnv: { HTTPS_PROXY: "https://bob:proxyPass123@corp-proxy:3128" },
    extraAttachments: [
      { name: "trace-summary.txt", data: "api_key=very_secret_inline_999" },
      { name: "api_key=name-only-fixture.txt", data: Buffer.from("Cookie: sid=cookie-only-fixture; b=two\nstatus=403") },
    ],
    onProgress: (ev) => progressPhases.push(ev.phase),
  });

  assert.match(result.reportId, /^mc-diag-\d{8}-\d{6}-[0-9a-f]{8}$/);
  assert.equal(result.format, "zip");
  assert.ok(fs.existsSync(result.archivePath));
  assert.deepEqual(progressPhases, ["collecting", "redacting", "archiving", "writing", "completed"]);

  // 2) Atomic no-clobber rejects overwriting an existing archive at the same savePath
  assert.throws(
    () => crashReporting.createDiagnosticArchive({
      savePath: result.archivePath,
      diagnosticsPayload: { overwriteAttempt: true },
    }),
    (err) => err.code === "EEXIST",
  );

  // 3) Real ZIP decompression via Python zipfile proves 100% standard ZIP structure & zero secret leakage
  const pythonBin = process.env.MINICODE_TEST_PYTHON || "python3";
  const inspectOut = execFileSync(pythonBin, [
    "-c",
    `import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None
    names = sorted(zf.namelist())
    blob = "\\n".join(zf.read(n).decode("utf-8", errors="replace") for n in names)
    print(json.dumps({"names": names, "blob": blob}))`,
    result.archivePath,
  ], { encoding: "utf8" });
  const parsed = JSON.parse(inspectOut);
  for (const required of [
    "report.json",
    "manifest.json",
    "logs/desktop-ring.log",
    "logs/desktop-file.log",
    "logs/backend.log",
    "diagnostics/connectivity-diagnostics.txt",
    "diagnostics/crashes.json",
    "diagnostics/backend-diagnostics.json",
    "attachments/0000/trace-summary.txt",
  ]) {
    assert.ok(parsed.names.includes(required), `ZIP archive must include ${required}`);
  }
  for (const leaked of [
    "secret_ring_tok_999999",
    "sk-proj-abcdef1234567890abcd",
    "ghp_1234567890abcdefghijklmno",
    "topsecret",
    "leak_me_not_token",
    "tok_super_secret_123456",
    "backend-secret-key",
    "proxyPass123",
    "very_secret_inline_999",
    "backend-only-fixture",
    "partial-only-fixture",
    "cookie-only-fixture",
    "name-only-fixture",
  ]) {
    assert.equal(parsed.blob.includes(leaked), false, `ZIP archive must redact secret: ${leaked}`);
  }
  assert.ok(parsed.blob.includes("recent.dmp"));
  assert.match(parsed.blob, /"status":409/);
  assert.match(parsed.blob, /status=403/);
  assert.doesNotMatch(JSON.stringify(parsed.names), /only-fixture/);
  const events = [];
  const resultWithSecretId = crashReporting.createDiagnosticArchive({
    outputDir: path.join(root, "diagnostics"),
    reportId: "api_key=progress-only-fixture",
    onProgress: (event) => events.push(event),
  });
  assert.match(resultWithSecretId.reportId, /^mc-diag-/);
  assert.doesNotMatch(JSON.stringify([events, resultWithSecretId]), /only-fixture/);
});

test("W10DW7-08: diagnostics export blocks renderer savePath/backendLogPath, redacts PEM keys & Buffer attachments, deduplicates ZIP names, enforces ZIP32 caps, and blocks symlink traversal in revealDiagnosticArchive", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const vm = require("node:vm");
  const { execFileSync } = require("node:child_process");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-diag-sec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, "userData");
  const logsDir = path.join(userDataDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const desktopLog = path.join(logsDir, "desktop.log");
  const managedBackendLog = path.join(logsDir, "backend.log");
  fs.writeFileSync(desktopLog, "desktop ok\n");
  fs.writeFileSync(managedBackendLog, "managed backend log ok\n");
  const outsideSecretFile = path.join(root, "outside-secret.txt");
  fs.writeFileSync(outsideSecretFile, "TOP_SECRET_OUTSIDE_FILE_CONTENT\n");

  // 1) Extract real exportDesktopDiagnostics & revealDiagnosticArchive from main.js
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const start = mainSource.indexOf("const exportedDiagnosticArchives = new Set();");
  const end = mainSource.indexOf("\n// ---------------------------------------------------------------------------", start);
  const revealed = [];
  const mainContext = vm.createContext({
    fs,
    path,
    process,
    Buffer,
    Set,
    app: { getPath: (name) => (name === "userData" ? userDataDir : path.join(userDataDir, name)) },
    utils: {
      flushDesktopLogSync: () => {},
      getDesktopLogPath: () => desktopLog,
      getDesktopLogRingText: () => "ring log ok",
    },
    crashReporting,
    crashReporter: {},
    buildDiagnosticsPayload: () => ({ ok: true }),
    windowManager: { getMainWindows: () => [] },
    resolvedApiBaseUrl: "http://127.0.0.1:8000",
    resolvedWsBaseUrl: "ws://127.0.0.1:8000",
    appendDesktopLog: () => {},
    shell: { showItemInFolder: (p) => revealed.push(p) },
  });
  vm.runInContext(
    mainSource.slice(start, end) + ";globalThis.diagApi={exportDesktopDiagnostics,revealDiagnosticArchive,getDiagnosticArchivesDir};",
    mainContext,
  );

  // Renderer-supplied savePath and backendLogPath MUST be rejected
  assert.throws(
    () => mainContext.diagApi.exportDesktopDiagnostics({ savePath: path.join(root, "evil.zip") }),
    /savePath cannot be specified by renderer/,
  );
  assert.throws(
    () => mainContext.diagApi.exportDesktopDiagnostics({ backendLogPath: outsideSecretFile }),
    /backendLogPath cannot be specified by renderer/,
  );
  assert.equal(fs.existsSync(path.join(root, "evil.zip")), false);

  // Legitimate export succeeds into diagnosticsDir and reads only managed backend.log
  const pemPrivateKey = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
    "-----END OPENSSH PRIVATE KEY-----",
  ].join("\n");
  const exported = mainContext.diagApi.exportDesktopDiagnostics({
    backendDiagnostics: {
      note: `${pemPrivateKey}\naws_secret_access_key=AwsSuperSecretKeyValue123456\nASIAIOSFODNN7EXAMPLE`,
    },
    extraAttachments: [
      { name: "raw-buf.bin", data: Buffer.from("Authorization: Bearer unredactedBufferSecretToken123456\n" + pemPrivateKey, "utf8") },
      { name: "uint8-log.txt", data: new Uint8Array(Buffer.from("aws_session_token=SessionTokSecret987654321", "utf8")) },
    ],
  });
  assert.ok(fs.realpathSync(exported.path).startsWith(fs.realpathSync(mainContext.diagApi.getDiagnosticArchivesDir())));
  assert.equal(exported.manifest.redacted, true);

  // Verify via Python zipfile: 0 PEM/Buffer/AWS secrets leaked & outside file never read
  const pythonBin = process.env.MINICODE_TEST_PYTHON || "python3";
  const inspectOut = execFileSync(pythonBin, [
    "-c",
    `import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None
    names = zf.namelist()
    blob = "\\n".join(zf.read(n).decode("utf-8", errors="replace") for n in names)
    print(json.dumps({"names": names, "blob": blob}))`,
    exported.path,
  ], { encoding: "utf8" });
  const parsed = JSON.parse(inspectOut);
  assert.equal(new Set(parsed.names).size, parsed.names.length, "ZIP must contain no duplicate entry names");
  for (const leaked of [
    "b3BlbnNzaC1rZXktdjEAAAA",
    "unredactedBufferSecretToken123456",
    "AwsSuperSecretKeyValue123456",
    "ASIAIOSFODNN7EXAMPLE",
    "SessionTokSecret987654321",
    "TOP_SECRET_OUTSIDE_FILE_CONTENT",
  ]) {
    assert.equal(parsed.blob.includes(leaked), false, `ZIP must redact secret: ${leaked}`);
  }
  assert.ok(parsed.blob.includes("[REDACTED PRIVATE KEY]"));

  // 2) Pure binary attachment (no secrets) sets manifest.redacted=false honestly; binary with secret bytes throws
  const cleanPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
  const binArchive = crashReporting.createDiagnosticArchive({
    outputDir: path.join(root, "bin-diag"),
    diagnosticsPayload: { ok: true },
    extraAttachments: [{ name: "shot.png", data: cleanPngBytes }],
  });
  assert.equal(binArchive.manifest.redacted, false);
  const binEntry = binArchive.manifest.entries.find((e) => e.name.endsWith("shot.png"));
  assert.equal(binEntry.redacted, false);
  assert.equal(binEntry.contentType, "binary");

  const secretBinBytes = Buffer.concat([cleanPngBytes, Buffer.from("Bearer embeddedBinarySecretToken9999", "latin1")]);
  assert.throws(
    () => crashReporting.createDiagnosticArchive({
      outputDir: path.join(root, "bin-diag-secret"),
      diagnosticsPayload: { ok: true },
      extraAttachments: [{ name: "leak.bin", data: secretBinBytes }],
    }),
    /unredactable secret material/,
  );

  // 3) buildBoundedZipBuffer deduplicates colliding sanitized paths and enforces ZIP32 entry cap
  const deduped = crashReporting.buildBoundedZipBuffer([
    { name: "../a.txt", data: "first" },
    { name: "./a.txt", data: "second" },
    { name: "a.txt", data: "third" },
  ]);
  assert.deepEqual(deduped.entries.map((e) => e.name), ["a.txt", "a-2.txt", "a-3.txt"]);
  const fakeTooMany = new Array(65536).fill({ name: "x.txt", data: "1" });
  assert.throws(
    () => crashReporting.buildBoundedZipBuffer(fakeTooMany, { maxEntries: 70000 }),
    /ZIP32 maximum entry count/,
  );

  // 4) revealDiagnosticArchive allows legitimate .zip inside diagnosticsDir, rejects directory, non-.zip, and symlink escape
  const okReveal = mainContext.diagApi.revealDiagnosticArchive(exported.path);
  assert.equal(okReveal.revealed, true);
  assert.equal(revealed.at(-1), fs.realpathSync(exported.path));

  assert.throws(
    () => mainContext.diagApi.revealDiagnosticArchive(mainContext.diagApi.getDiagnosticArchivesDir()),
    /regular file/,
  );
  const outsideZip = path.join(root, "outside.zip");
  fs.writeFileSync(outsideZip, "PK\x05\x06");
  const symlinkEscape = path.join(mainContext.diagApi.getDiagnosticArchivesDir(), "escape.zip");
  fs.symlinkSync(outsideZip, symlinkEscape);
  assert.throws(
    () => mainContext.diagApi.revealDiagnosticArchive(symlinkEscape),
    /outside the allowed diagnostics directory/,
  );
});
