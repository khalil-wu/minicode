"use strict";

// Codex 26.1218.102019 macOS dictation playback pause helper
// (settings.voice.dictationPlaybackDucking.macPauseLabel / macPauseDescription:
// "Pause Spotify or Apple Music while dictating in the composer").
// The original app ships a native dictation-ducking helper that pauses other
// apps' playback while dictation is active and resumes them on stop. MiniCode
// uses the same AppleScript player-state check so audio the user paused
// manually is never resumed.

const { execFile } = require("node:child_process");

const MEDIA_APPS = Object.freeze([
  Object.freeze({
    name: "Spotify",
    state: 'tell application "Spotify" to get player state',
    pause: 'tell application "Spotify" to pause',
    resume: 'tell application "Spotify" to play',
  }),
  Object.freeze({
    name: "Music",
    state: 'tell application "Music" to get player state',
    pause: 'tell application "Music" to pause',
    resume: 'tell application "Music" to play',
  }),
]);

function runAppleScript(execFileImpl, script, timeout = 1500) {
  return new Promise((resolve) => {
    try {
      execFileImpl("/usr/bin/osascript", ["-e", script], { timeout, windowsHide: true }, (error, stdout) => {
        resolve(error ? null : String(stdout ?? "").trim());
      });
    } catch {
      resolve(null);
    }
  });
}

function createDictationPlaybackDucker({ execFile: execFileImpl = execFile, platform = process.platform, logger = () => {} } = {}) {
  let pausedApps = new Set();
  let queue = Promise.resolve({ paused: [] });

  async function pausePlayingApps() {
    const next = new Set();
    for (const app of MEDIA_APPS) {
      const state = String(await runAppleScript(execFileImpl, app.state) ?? "").toLowerCase();
      // Spotify reports "playing"; Music reports "playing" as well. Both also
      // support "paused"/"stopped"; only pause apps that are actually playing.
      if (state !== "playing") continue;
      await runAppleScript(execFileImpl, app.pause);
      next.add(app.name);
    }
    pausedApps = next;
    return { paused: [...pausedApps] };
  }

  async function resumePausedApps() {
    const names = [...pausedApps];
    pausedApps = new Set();
    for (const name of names) {
      const app = MEDIA_APPS.find((candidate) => candidate.name === name);
      if (app) await runAppleScript(execFileImpl, app.resume);
    }
    return { paused: [] };
  }

  return {
    setActive(active) {
      const next = Boolean(active);
      queue = queue
        .then(() => {
          if (platform !== "darwin") return { paused: [] };
          if (next) return pausePlayingApps();
          return resumePausedApps();
        })
        .catch((error) => {
          try { logger(`[dictation-playback-ducking] ${error?.message || error}`); } catch { /* ignore */ }
          return { paused: [...pausedApps] };
        });
      return queue;
    },
    isPaused() {
      return pausedApps.size > 0;
    },
  };
}

module.exports = { createDictationPlaybackDucker, MEDIA_APPS };
