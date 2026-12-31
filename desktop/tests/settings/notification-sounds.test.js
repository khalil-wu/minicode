"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const sounds = require("../../notification-sounds");
const preferences = require("../../preferences");

test("packaged built-in notification assets have their actual bytes in the release source and payload identity", () => {
  const script = path.join(desktopRoot, "scripts", "release-identity.js");
  const requireScript = require("node:module").createRequire(script);
  const packageFile = path.join(desktopRoot, "package.json");
  const pkg = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  const moduleBox = { exports: {} };
  // This contract checks the real ASAR sources. External prepared runtimes
  // have separate native checks and are not installed by the unit CI job.
  vm.runInNewContext(fs.readFileSync(script, "utf8"), {
    module: moduleBox, __dirname: path.dirname(script), process, Buffer,
    require(name) { return name === "node:fs" ? { ...fs, readFileSync(file, ...args) {
      if (file === packageFile) return JSON.stringify({ ...pkg, build: { ...pkg.build, extraResources: [] } });
      return fs.readFileSync(file, ...args);
    } } : requireScript(name); },
  });
  const identity = moduleBox.exports.packageInputs();
  for (const selection of ["default", "classic"]) {
    const file = sounds.soundPath(selection, "unused-user-data");
    const digest = require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const relative = path.relative(desktopRoot, file).replaceAll("\\", "/");
    assert.equal(identity.payload["asar/" + relative], digest);
    assert.equal(identity.inputs["desktop/" + relative], digest);
  }
});

function wav(seconds = 1) {
  const bytes = Buffer.alloc(44 + 48000 * seconds * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(48000, 24); bytes.writeUInt32LE(96000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  return [...bytes];
}

test("custom audio is stored as a real bounded local WAV and survives preference restart", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-sound-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const sound = await sounds.importSound({ name: "My audio.wav", wav: wav() }, directory);
  assert.match(sound.fileName, /^codex-custom-[a-f0-9]{64}\.wav$/);
  assert.equal(sounds.isNotificationSound(sound), true);
  assert.deepEqual([...fs.readFileSync(sounds.soundPath(sound, directory))], wav());
  const file = path.join(directory, "preferences.json");
  preferences.init(file);
  preferences.setPreferences({ notificationSound: sound, autoArchiveAfterDays: 14, localHistoryCompression: true });
  preferences.init(file);
  assert.deepEqual(preferences.getPreferences().notificationSound, sound);
  assert.equal(preferences.getPreferences().autoArchiveAfterDays, 14);
  assert.equal(preferences.getPreferences().localHistoryCompression, true);
  assert.throws(() => preferences.setPreferences({ notificationSound: { fileName: "../outside.wav", name: "x" } }), /Unsupported/);
  await assert.rejects(sounds.importSound({ name: "too-long.wav", wav: wav(30) }, directory), /30/);
  await assert.rejects(sounds.importSound({ name: "broken.wav", wav: [1, 2, 3] }, directory), /WAV/);
  assert.deepEqual(fs.readdirSync(path.join(directory, "notification-sounds")), [sound.fileName]);
  const legacy = { ...sound, fileName: sound.fileName.replace("codex-custom-", "minicode-custom-") };
  fs.copyFileSync(sounds.soundPath(sound, directory), sounds.soundPath(legacy, directory));
  preferences.setPreferences({ notificationSound: legacy });
  preferences.init(file);
  assert.deepEqual(preferences.getPreferences().notificationSound, legacy);
  assert.deepEqual([...fs.readFileSync(sounds.soundPath(legacy, directory))], wav());
});

test("the actual native selected-file producer preserves cancel and enforces the Source file size boundary", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-sound-pick-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, "selected.wav"); fs.writeFileSync(file, Buffer.from(wav()));
  const owner = {};
  const picked = await sounds.pickSound({ showOpenDialog: async (actualOwner, options) => {
    assert.equal(options.title, "Choose notification sound");
    assert.equal(actualOwner, owner); assert.deepEqual(options.filters[0].extensions, ["mp3", "wav", "flac", "ogg", "oga"]);
    return { canceled: false, filePaths: [file] };
  } }, owner, { platform: "linux", title: "Choose notification sound" });
  assert.equal(picked.name, "selected.wav"); assert.deepEqual(picked.bytes, wav());
  assert.equal(await sounds.pickSound({ showOpenDialog: async () => ({ canceled: true }) }, owner), null);
  assert.equal(await sounds.pickSound({ showOpenDialog: async () => ({ canceled: false, filePaths: [] }) }, owner), null);
  await assert.rejects(sounds.pickSound({ showOpenDialog: async () => ({ canceled: false, filePaths: [directory] }) }, owner), /音频文件/);
  fs.truncateSync(file, 10 * 1024 * 1024 + 1);
  await assert.rejects(sounds.pickSound({ showOpenDialog: async () => ({ canceled: false, filePaths: [file] }) }, owner), /10 MB/);
});

test("macOS picker preserves original native bytes and normalizes aif without decoding", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-native-sound-pick-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, "Selected.AIF");
  fs.writeFileSync(file, "native audio bytes");
  const selected = await sounds.pickSound({ showOpenDialog: async (_owner, options) => {
    assert.equal(options.title, "选择通知提示音");
    assert.deepEqual(options.filters[0].extensions, ["mp3", "wav", "flac", "ogg", "oga", "aif", "aiff", "caf"]);
    return { canceled: false, filePaths: [file] };
  } }, {}, { platform: "darwin" });
  assert.equal(selected.nativeExtension, ".aiff");
  assert.equal(Buffer.from(selected.bytes).toString(), "native audio bytes");
});

function nativeModule({ platform = "darwin", execFile, spawn } = {}) {
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "notification-sounds.js"), "utf8"), {
    module: moduleBox, __dirname: desktopRoot, Buffer, process: { platform }, require(name) {
      if (name === "node:child_process") return { execFile, spawn };
      return requireDesktop(name);
    },
  });
  return moduleBox.exports;
}

test("native import validates the temporary original with bounded afinfo and leaves no partial selection on failure", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-native-sound-import-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  let duration = "0.5";
  const source = Buffer.from("native fixture bytes");
  const native = nativeModule({ execFile(command, args, options, done) {
    assert.equal(command, "/usr/bin/afinfo");
    assert.equal(args[0], "-x"); assert.equal(args[1], "-r");
    assert.match(args[2], /\.codex-import-/);
    assert.deepEqual(fs.readFileSync(args[2]), source);
    assert.equal(options.timeout, 5000); assert.equal(options.maxBuffer, 1048576);
    done(null, `<file_type>'AIFF'</file_type><format_type>lpcm</format_type><duration units="sec">${duration}</duration>`);
  } });
  const payload = { name: "Selected.aif", bytes: [...source], nativeExtension: ".aiff" };
  const sound = await native.importSound(payload, directory);
  assert.match(sound.fileName, /^codex-custom-[a-f0-9]{64}\.aiff$/);
  assert.deepEqual(fs.readFileSync(native.soundPath(sound, directory)), source);
  duration = "30";
  await assert.rejects(native.importSound({ ...payload, nativeExtension: ".caf" }, directory), /30/);
  assert.deepEqual(fs.readdirSync(path.join(directory, "notification-sounds")), [sound.fileName]);
  const failed = nativeModule({ execFile(_command, _args, _options, done) { done(new Error("afinfo failed")); } });
  await assert.rejects(failed.importSound(payload, directory), /afinfo failed/);
  assert.deepEqual(fs.readdirSync(path.join(directory, "notification-sounds")), [sound.fileName]);
  await assert.rejects(sounds.importSound(payload, directory, { platform: "win32" }), /Unsupported/);
});

test("invalid sound requests leave the active preview alone and use the default macOS notification asset", async () => {
  const child = new EventEmitter();
  let launches = 0;
  child.kill = () => assert.fail("invalid preview stopped the current sound");
  const native = nativeModule({ spawn() { launches++; return child; } });
  const origin = new EventEmitter();
  const preview = native.previewSound("Ping", "fixture-user-data", origin);
  const options = { platform: "darwin", resourcesPath: null };
  for (const sound of [null, undefined, "missing", {}, { name: "Invalid", fileName: [`codex-custom-${"a".repeat(64)}.wav`] }]) {
    assert.equal(native.isNotificationSound(sound), false);
    assert.equal(await native.previewSound(sound, "fixture-user-data", origin), false);
    assert.equal(await native.playSound(sound, "fixture-user-data"), false);
    const delivery = native.prepareNotificationSound(sound, "fixture-user-data", options);
    assert.equal(delivery.options.sound, "codex-alert-codex-notification.wav");
    assert.equal(delivery.ready, undefined);
  }
  assert.equal(launches, 1);
  child.emit("close", 0, null);
  assert.equal(await preview, true);
});

test("native preview belongs to its originating webContents and cannot interrupt delivery or another window", async () => {
  const children = [];
  const native = nativeModule({ spawn(command, args) {
    const child = new EventEmitter(); child.killed = false;
    child.kill = () => { child.killed = true; child.emit("close", null, "SIGTERM"); };
    children.push({ child, command, args }); return child;
  } });
  const first = new EventEmitter(), second = new EventEmitter();
  const delivery = native.playSound("classic", "fixture-user-data");
  const a = native.previewSound("Ping", "fixture-user-data", first);
  const b = native.previewSound("Pop", "fixture-user-data", second);
  assert.equal(children[1].command, "/usr/bin/afplay");
  first.emit("destroyed");
  assert.equal(await a, true);
  assert.equal(children[1].child.killed, true);
  assert.equal(children[0].child.killed, false);
  assert.equal(children[2].child.killed, false);
  await native.previewSound("none", "fixture-user-data", second);
  assert.equal(await b, true);
  children[0].child.emit("close", 0, null);
  assert.equal(await delivery, true);
  const wavPreview = await native.previewSound("default", "fixture-user-data", first);
  assert.deepEqual(Buffer.from(wavPreview.bytes), fs.readFileSync(sounds.soundPath("default", "fixture-user-data")));
  assert.equal(children.length, 3, "WAV preview returns bytes instead of launching another native player");
});

test("macOS delivery stages the actual bytes atomically and retries a failed staging name", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-sound-staging-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const sound = await sounds.importSound({ name: "Selected.wav", wav: wav() }, directory);
  const options = { platform: "darwin", home: path.join(directory, "home"), resourcesPath: "fixture-app" };
  const delivery = sounds.prepareNotificationSound(sound, directory, options);
  assert.equal(delivery.options.silent, false);
  assert.equal(delivery.options.sound, `codex-alert-${sound.fileName}`);
  await delivery.ready;
  const target = path.join(options.home, "Library", "Sounds");
  assert.deepEqual(fs.readdirSync(target), [delivery.options.sound]);
  assert.deepEqual(fs.readFileSync(path.join(target, delivery.options.sound)), Buffer.from(wav()));
  assert.equal(sounds.prepareNotificationSound("Ping", directory, options).ready, undefined);
  assert.equal(sounds.prepareNotificationSound("none", directory, options).options.silent, true);
  const blockedHome = path.join(directory, "not-a-directory"); fs.writeFileSync(blockedHome, "blocked");
  const failed = sounds.prepareNotificationSound("classic", directory, { ...options, home: blockedHome });
  await assert.rejects(failed.ready);
  const retry = sounds.prepareNotificationSound("classic", directory, options);
  assert.equal(retry.options.sound, "codex-alert-1-codex-classic.wav");
  await retry.ready;
});

test("native sound playback uses the selected asset with hidden PowerShell and none stays silent", async () => {
  const moduleBox = { exports: {} }, children = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "notification-sounds.js"), "utf8"), {
    module: moduleBox, __dirname: desktopRoot, Buffer, process: { platform: "win32" }, require(name) {
      if (name !== "node:child_process") return requireDesktop(name);
      return { spawn(command, args, options) { const child = new EventEmitter(); children.push({ child, command, args, options }); return child; } };
    },
  });
  const api = moduleBox.exports;
  assert.equal(await api.playSound("none", "fixture-data"), true); assert.equal(children.length, 0);
  const playback = api.playSound("classic", "fixture-data");
  const launch = children[0]; assert.equal(launch.command, "powershell.exe"); assert.equal(launch.options.windowsHide, true);
  assert.match(Buffer.from(launch.args.at(-1), "base64").toString("utf16le"), /codex-classic\.wav/);
  launch.child.emit("close", 0, null); assert.equal(await playback, true);
  const failed = api.playSound("default", "fixture-data"); children[1].child.emit("close", 1, null);
  await assert.rejects(failed, /播放失败/);
});

test("built-in notification sounds are unpacked from app.asar and resolve to app.asar.unpacked when packaged", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8"));
  const unpacked = pkg.build?.asarUnpack || [];
  assert.ok(unpacked.includes("sounds/codex-notification.wav"), "codex-notification.wav must be in asarUnpack");
  assert.ok(unpacked.includes("sounds/codex-classic.wav"), "codex-classic.wav must be in asarUnpack");

  const packagedAsarDir = path.join("/Applications", "MiniCode.app", "Contents", "Resources", "app.asar");
  const expectedUnpacked = path.join("/Applications", "MiniCode.app", "Contents", "Resources", "app.asar.unpacked", "sounds", "codex-notification.wav");
  assert.equal(sounds.resolveBuiltinSoundPath("codex-notification.wav", packagedAsarDir), expectedUnpacked);
  assert.equal(
    sounds.resolveBuiltinSoundPath("codex-classic.wav", desktopRoot),
    path.join(desktopRoot, "sounds", "codex-classic.wav"),
  );
});
