"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { spawn, execFile } = require("node:child_process");

const BUILTIN_SOUNDS = { default: "codex-notification.wav", classic: "codex-classic.wav" };
const MACOS_SYSTEM_SOUNDS = Object.freeze(["Basso", "Glass", "Ping", "Pop", "Purr", "Tink"]);
// Keep existing MiniCode selections readable while using the source import name.
const CUSTOM_SOUND_NAME = /^(?:codex-custom-[a-f0-9]{64}\.(?:wav|aiff|caf)|minicode-custom-[a-f0-9]{64}\.wav)$/;
const MAX_SOUND_BYTES = 10 * 1024 * 1024;
const previewPlayers = new WeakMap();
const notificationSoundStaging = new Map();
const notificationSoundStagingFailures = new Map();
let playing;

function availableSounds(platform = process.platform) {
  return platform === "darwin"
    ? ["default", "classic", "none", ...MACOS_SYSTEM_SOUNDS]
    : ["default", "classic", "none"];
}

function isNotificationSound(value, platform = process.platform) {
  return availableSounds(platform).includes(value)
    || value !== null && typeof value === "object" && !Array.isArray(value)
      && typeof value.fileName === "string" && CUSTOM_SOUND_NAME.test(value.fileName)
      && typeof value.name === "string" && value.name.length > 0;
}

async function pickSound(dialog, owner, { platform = process.platform, title } = {}) {
  const result = await dialog.showOpenDialog(owner, {
    title: typeof title === "string" && title.trim() ? title : "选择通知提示音",
    properties: ["openFile"],
    filters: [{ name: "MP3, WAV, FLAC, Ogg", extensions: platform === "darwin"
      ? ["mp3", "wav", "flac", "ogg", "oga", "aif", "aiff", "caf"]
      : ["mp3", "wav", "flac", "ogg", "oga"] }],
  });
  const file = result.filePaths?.[0];
  if (result.canceled || file == null) return null;
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) throw new Error("通知声音必须是可读取的音频文件。");
  if (stat.size > MAX_SOUND_BYTES) throw new Error("通知声音文件不能超过 10 MB。");
  const bytes = await fs.promises.readFile(file);
  if (bytes.length > MAX_SOUND_BYTES) throw new Error("通知声音文件不能超过 10 MB。");
  const extension = path.extname(file).toLowerCase();
  const nativeExtension = platform === "darwin" && [".aif", ".aiff", ".caf"].includes(extension)
    ? extension === ".aif" ? ".aiff" : extension : undefined;
  return { name: path.basename(file), bytes: [...bytes], ...(nativeExtension ? { nativeExtension } : {}) };
}

function validateWav(bytes) {
  if (bytes.length < 44 || bytes.length > MAX_SOUND_BYTES
    || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 16) !== "WAVEfmt "
    || bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1
    || ![1, 2].includes(bytes.readUInt16LE(22)) || bytes.readUInt32LE(24) !== 48000
    || bytes.readUInt16LE(34) !== 16 || bytes.toString("ascii", 36, 40) !== "data"
    || bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.readUInt32LE(40) !== bytes.length - 44) {
    throw new Error("通知声音必须是可读取的 PCM WAV 音频。");
  }
  const frameBytes = bytes.readUInt16LE(22) * 2;
  const sampleBytes = bytes.length - 44;
  if (sampleBytes === 0 || sampleBytes % frameBytes !== 0 || sampleBytes >= 48000 * frameBytes * 30) {
    throw new Error("通知声音必须短于 30 秒。");
  }
}

async function validateNativeSound(file) {
  const stdout = await new Promise((resolve, reject) => {
    execFile("/usr/bin/afinfo", ["-x", "-r", file], { timeout: 5000, maxBuffer: 1048576 }, (error, output) => {
      if (error) reject(error); else resolve(output);
    });
  });
  const fileType = stdout.match(/<file_type>'([^']+)'<\/file_type>/)?.[1];
  const format = stdout.match(/<format_type>([^<]+)<\/format_type>/)?.[1];
  const duration = Number(stdout.match(/<duration units="sec">([^<]+)<\/duration>/)?.[1]);
  if (!["WAVE", "AIFF", "AIFC", "caff"].includes(fileType)
    || !["lpcm", "ima4", "ulaw", "alaw"].includes(format)
    || !(duration > 0 && duration < 30)) {
    throw new Error("通知声音必须是可读取且短于 30 秒的本机音频。");
  }
}

async function importSound(payload, userData, { platform = process.platform } = {}) {
  const { name, wav, nativeExtension } = payload;
  if (typeof name !== "string" || name.length === 0) throw new TypeError("Unsupported notification sound name.");
  const native = platform === "darwin" && [".aiff", ".caf"].includes(nativeExtension);
  if (nativeExtension != null && !native) throw new TypeError("Unsupported native notification sound.");
  const bytes = Buffer.from(native ? payload.bytes : wav);
  if (bytes.length > MAX_SOUND_BYTES) throw new Error("通知声音文件不能超过 10 MB。");
  if (!native) validateWav(bytes);
  const fileName = `codex-custom-${createHash("sha256").update(bytes).digest("hex")}${native ? nativeExtension : ".wav"}`;
  // MiniCode has no registered notification Group Container entitlement. Keep
  // its app-owned directory; never write another application's Codex container.
  const directory = path.join(userData, "notification-sounds");
  await fs.promises.mkdir(directory, { recursive: true });
  const temporary = await fs.promises.mkdtemp(path.join(directory, ".codex-import-"));
  try {
    const file = path.join(temporary, fileName);
    await fs.promises.writeFile(file, bytes);
    if (native) await validateNativeSound(file);
    await fs.promises.rename(file, path.join(directory, fileName));
  } finally {
    await fs.promises.rm(temporary, { recursive: true, force: true });
  }
  return { fileName, name };
}

function resolveBuiltinSoundPath(fileName, baseDir = __dirname) {
  const direct = path.join(baseDir, "sounds", fileName);
  // External OS audio players (afplay, PowerShell SoundPlayer, aplay) cannot
  // read virtual paths inside app.asar; resolve to the asarUnpack target when
  // running from a packaged ASAR archive.
  if (/(?:^|[\\/])app\.asar(?:[\\/]|$)/.test(baseDir) && !/(?:^|[\\/])app\.asar\.unpacked(?:[\\/]|$)/.test(baseDir)) {
    return path.join(baseDir.replace(/app\.asar(?=[\\/]|$)/, "app.asar.unpacked"), "sounds", fileName);
  }
  return direct;
}

function soundPath(sound, userData) {
  if (typeof sound === "object") {
    return path.join(userData, "notification-sounds", sound.fileName);
  }
  if (MACOS_SYSTEM_SOUNDS.includes(sound)) {
    return `/System/Library/Sounds/${sound}.aiff`;
  }
  return resolveBuiltinSoundPath(BUILTIN_SOUNDS[sound]);
}

function stopPreview(origin) {
  const player = previewPlayers.get(origin);
  previewPlayers.delete(origin);
  player?.kill();
}

async function previewSound(sound, userData, origin) {
  // 49173 previewSound rejects a bad request before stopping a valid preview.
  if (!isNotificationSound(sound)) return false;
  stopPreview(origin);
  if (sound === "none" || origin.isDestroyed?.()) return true;
  const file = soundPath(sound, userData);
  if (path.extname(file) === ".wav") {
    try { return { bytes: [...await fs.promises.readFile(file)] }; } catch { return false; }
  }
  const { command, args } = soundCommand(file);
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: "ignore", windowsHide: true });
    previewPlayers.set(origin, child);
    const destroyed = () => child.kill();
    origin.once("destroyed", destroyed);
    const cleanup = () => {
      origin.removeListener("destroyed", destroyed);
      if (previewPlayers.get(origin) === child) previewPlayers.delete(origin);
    };
    child.once("error", () => { cleanup(); resolve(false); });
    child.once("close", (code, signal) => { cleanup(); resolve(code === 0 || signal === "SIGTERM"); });
  });
}

function soundCommand(file) {
  const command = process.platform === "win32" ? "powershell.exe" : process.platform === "darwin" ? "/usr/bin/afplay" : "aplay";
  const script = `[System.Media.SoundPlayer]::new('${file.replaceAll("'", "''")}').PlaySync()`;
  const args = process.platform === "win32"
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
    : [file];
  return { command, args };
}

function prepareNotificationSound(sound, userData, { platform = process.platform, home = os.homedir(), resourcesPath = process.resourcesPath } = {}) {
  if (platform !== "darwin") return { options: { silent: true } };
  if (!isNotificationSound(sound, platform)) sound = "default";
  if (sound === "none") return { options: { silent: true, sound: "none" } };
  if (typeof sound === "string" && MACOS_SYSTEM_SOUNDS.includes(sound)) return { options: { silent: false, sound } };
  const fileName = typeof sound === "object" ? sound.fileName : BUILTIN_SOUNDS[sound];
  const baseName = `codex-alert-${fileName}`;
  const failures = notificationSoundStagingFailures.get(baseName) ?? 0;
  const stagedName = failures === 0 ? baseName : `codex-alert-${failures}-${fileName}`;
  const options = { silent: false, sound: stagedName };
  const source = soundPath(sound, userData);
  if (typeof resourcesPath !== "string" || !fs.existsSync(source)) return { options };
  const directory = path.join(home, "Library", "Sounds");
  const key = path.join(directory, stagedName);
  let ready = notificationSoundStaging.get(key);
  if (!ready) {
    ready = fs.promises.mkdir(directory, { recursive: true }).then(async () => {
      const temporary = await fs.promises.mkdtemp(path.join(directory, ".codex-notification-"));
      try {
        const file = path.join(temporary, stagedName);
        await fs.promises.copyFile(source, file, fs.constants.COPYFILE_EXCL);
        await fs.promises.rename(file, path.join(directory, stagedName));
      } finally {
        await fs.promises.rm(temporary, { recursive: true, force: true });
      }
    }).catch(error => {
      notificationSoundStaging.delete(key);
      notificationSoundStagingFailures.set(baseName, (notificationSoundStagingFailures.get(baseName) ?? 0) + 1);
      throw error;
    });
    notificationSoundStaging.set(key, ready);
  }
  return { options, ready };
}

function playSound(sound, userData) {
  if (!isNotificationSound(sound)) return Promise.resolve(false);
  if (sound === "none") return Promise.resolve(true);
  if (playing) return Promise.resolve(false);
  const file = soundPath(sound, userData);
  const { command, args } = soundCommand(file);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore", windowsHide: true });
    playing = child;
    child.once("error", error => { if (playing === child) playing = undefined; reject(error); });
    child.once("close", (code, signal) => {
      if (playing === child) playing = undefined;
      if (code === 0 || signal === "SIGTERM") resolve(true);
      else reject(new Error(`通知声音播放失败 (${code})。`));
    });
  });
}

module.exports = { MACOS_SYSTEM_SOUNDS, availableSounds, isNotificationSound, pickSound, importSound, previewSound, prepareNotificationSound, playSound, soundPath, resolveBuiltinSoundPath };
