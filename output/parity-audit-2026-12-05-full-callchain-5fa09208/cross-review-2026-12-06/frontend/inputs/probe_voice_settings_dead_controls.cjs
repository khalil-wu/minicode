/* Controlled in-memory probe for AUDIT261205-FE-037:
 * VoiceSettings.tsx exposes three controls whose state is never wired into runtime execution:
 * 1) `voiceAlwaysLiveTranscribe` has 0 runtime consumers (dictation-controller.ts only transcribes on stop).
 * 2) `voiceRealtimeHotkey` is stored in workbenchPreferences with 0 keydown listeners, disconnected from
 *    `shortcutBindings.composerStartVoiceMode` in useKeyboardShortcuts.ts / extendedShortcutActions.ts.
 * 3) `voiceOutputDeviceId` is ignored by RealtimeController.start -> RealtimeAudio.open (0 setSinkId / sinkId calls)
 *    and by VoiceSettings.tsx's own recording playback (`new Audio(owner.url)`).
 * Compared against Codex 26.1123 webview/assets/async/{323384.b0918f563a,422391.7624261c46,463330.6eb752c9c8}.js.
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");

const root = "/Volumes/D/MiniCode";
const ts = createRequire(path.join(root, "frontend/package.json"))("typescript");
const hashes = {};

function readSource(relPath) {
  const raw = fs.readFileSync(path.join(root, relPath));
  hashes[relPath] = crypto.createHash("sha256").update(raw).digest("hex");
  return raw.toString("utf8");
}

function transpile(source, fileName) {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
}

function readAsarMember(memberPath) {
  const fd = fs.openSync("/Applications/ChatGPT.app/Contents/Resources/webview.asar", "r");
  try {
    const headerBuf = Buffer.alloc(16);
    fs.readSync(fd, headerBuf, 0, 16, 0);
    const headerSize = headerBuf.readUInt32LE(4);
    const jsonSize = headerBuf.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonSize);
    fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
    let node = JSON.parse(jsonBuf.toString("utf8"));
    for (const part of memberPath.split("/")) {
      node = node.files[part];
    }
    const raw = Buffer.alloc(Number(node.size));
    fs.readSync(fd, raw, 0, raw.length, 8 + headerSize + Number(node.offset));
    hashes[memberPath] = crypto.createHash("sha256").update(raw).digest("hex");
    return raw.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function scanProductionReferences(token) {
  const matches = [];
  function walkDir(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue;
        walkDir(full);
      } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !entry.name.includes(".test.")) {
        const text = fs.readFileSync(full, "utf8");
        if (text.includes(token)) {
          matches.push(path.relative(root, full));
        }
      }
    }
  }
  walkDir(path.join(root, "frontend/src.v2"));
  walkDir(path.join(root, "desktop"));
  return matches.sort();
}

(async () => {
  const voiceSettingsPath = "frontend/src.v2/overlays/VoiceSettings.tsx";
  const realtimeControllerPath = "frontend/src.v2/composer/realtime-controller.ts";
  const realtimeAudioPath = "frontend/src.v2/composer/realtime-audio.ts";
  const dictationPath = "frontend/src.v2/composer/dictation-controller.ts";
  const shortcutsPath = "frontend/src.v2/hooks/useKeyboardShortcuts.ts";

  const voiceSettingsSource = readSource(voiceSettingsPath);
  const realtimeControllerSource = readSource(realtimeControllerPath);
  let realtimeAudioSource = readSource(realtimeAudioPath);
  readSource(dictationPath);
  readSource(shortcutsPath);

  const refCmdMember = "webview/assets/async/323384.b0918f563a.js";
  const refTransceiverMember = "webview/assets/async/422391.7624261c46.js";
  const refPeerMember = "webview/assets/async/463330.6eb752c9c8.js";
  const refCmdSrc = readAsarMember(refCmdMember);
  const refTransceiverSrc = readAsarMember(refTransceiverMember);
  const refPeerSrc = readAsarMember(refPeerMember);

  const refStartVoiceOffset = refCmdSrc.indexOf('"composer.startVoiceMode"');
  const refSetSinkOffset1 = refTransceiverSrc.indexOf("setSinkId(t)");
  const refSetSinkOffset2 = refPeerSrc.indexOf("setSinkId(this.#g)");
  assert.ok(refStartVoiceOffset > 0 && refSetSinkOffset1 > 0 && refSetSinkOffset2 > 0);

  // Execute real RealtimeAudio.open in Node VM and verify audioContext options & setSinkId calls
  realtimeAudioSource = realtimeAudioSource.replace(
    'import captureWorkletUrl from "./realtime-capture.worklet.js?url&no-inline";',
    'const captureWorkletUrl = "blob:worklet";',
  );
  const audioCode = transpile(realtimeAudioSource, realtimeAudioPath);
  const audioContextOptionsSeen = [];
  const sinkIdCalls = [];
  const getUserMediaCalls = [];

  class FakeAudioContext {
    constructor(opts) {
      audioContextOptionsSeen.push(opts);
      this.sampleRate = opts?.sampleRate ?? 24000;
      this.currentTime = 0;
      this.state = "running";
      this.destination = { kind: "default-destination" };
      this.audioWorklet = { addModule: async () => {} };
    }
    async setSinkId(id) {
      sinkIdCalls.push(id);
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    async resume() {}
    async close() {
      this.state = "closed";
    }
  }
  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null };
    }
    connect() {}
    disconnect() {}
  }

  const audioSandbox = {
    exports: {},
    module: { exports: {} },
    require: () => ({}),
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          getUserMediaCalls.push(constraints);
          return { getTracks: () => [{ stop() {} }], getAudioTracks: () => [{ enabled: true }] };
        },
      },
    },
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    Uint8Array,
    DataView,
    Float32Array,
    Math,
    btoa,
    atob,
  };
  vm.runInNewContext(audioCode, audioSandbox);
  const realtimeAudio = new audioSandbox.exports.RealtimeAudio();
  await realtimeAudio.open(24000, "mic-preferred-1", () => {});
  await realtimeAudio.close();

  assert.equal(getUserMediaCalls.length, 1);
  assert.equal(audioContextOptionsSeen.length, 1);
  assert.equal("sinkId" in (audioContextOptionsSeen[0] || {}), false);
  assert.equal(sinkIdCalls.length, 0);
  assert.equal(realtimeControllerSource.includes("voiceOutputDeviceId"), false);
  assert.equal(voiceSettingsSource.includes("setSinkId"), false);

  const liveTranscribeRefs = scanProductionReferences("voiceAlwaysLiveTranscribe");
  const realtimeHotkeyRefs = scanProductionReferences("voiceRealtimeHotkey");
  const outputDeviceRefs = scanProductionReferences("voiceOutputDeviceId");

  assert.deepEqual(liveTranscribeRefs, [
    "frontend/src.v2/lib/workbench-preferences.ts",
    "frontend/src.v2/overlays/VoiceSettings.tsx",
  ]);
  assert.deepEqual(realtimeHotkeyRefs, [
    "frontend/src.v2/lib/workbench-preferences.ts",
    "frontend/src.v2/overlays/VoiceSettings.tsx",
  ]);
  assert.deepEqual(outputDeviceRefs, [
    "frontend/src.v2/composer/RealtimeVoiceOnboardingModal.tsx",
    "frontend/src.v2/lib/workbench-preferences.ts",
    "frontend/src.v2/overlays/VoiceSettings.tsx",
  ]);

  const result = {
    issueId: "AUDIT261205-FE-037",
    hashes,
    reference: {
      commandRegistry: { member: refCmdMember, offset: refStartVoiceOffset },
      transceiverSink: { member: refTransceiverMember, offset: refSetSinkOffset1 },
      peerAudioSink: { member: refPeerMember, offset: refSetSinkOffset2 },
    },
    findings: {
      voiceAlwaysLiveTranscribeProductionRefs: liveTranscribeRefs,
      voiceRealtimeHotkeyProductionRefs: realtimeHotkeyRefs,
      voiceOutputDeviceIdProductionRefs: outputDeviceRefs,
      realtimeAudioOpenAudioContextOptions: audioContextOptionsSeen[0],
      realtimeAudioSetSinkIdCalls: sinkIdCalls.length,
      voiceSettingsRecordingPlaybackCallsSetSinkId: voiceSettingsSource.includes("setSinkId"),
    },
    limitations:
      "Executed production RealtimeAudio.open in Node VM with fake AudioContext/MediaDevices and scanned all non-test frontend/desktop production sources, compared in-memory with Codex 26.1123 webview.asar chunks. No real hardware audio devices or browser DOM.",
  };

  const outPath = path.join(__dirname, "probe_voice_settings_dead_controls.json");
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
})();
