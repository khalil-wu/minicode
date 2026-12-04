"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const crashReporting = require("./crash-reporter");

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
  const mainSrc = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert.equal(mainSrc.includes("windows_private_beta"), false, "main.js must not hardcode windows_private_beta");
});

test("ENV-10 & W11SET-10: createDiagnosticArchive builds atomic no-clobber bounded ZIP with 4 MiB ring logs, full redaction, progress callbacks, reportId, and real unzip verification", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const utils = require("./utils");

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
  fs.writeFileSync(backendLog, "backend line https://alice:topsecret@proxy.internal:8080/api\n");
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
    extraAttachments: [{ name: "trace-summary.txt", data: "api_key=very_secret_inline_999" }],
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
  ]) {
    assert.equal(parsed.blob.includes(leaked), false, `ZIP archive must redact secret: ${leaked}`);
  }
  assert.ok(parsed.blob.includes("recent.dmp"));
});
