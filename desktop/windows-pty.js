"use strict";

const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const readline = require("node:readline");
const { StringDecoder } = require("node:string_decoder");

const SOURCE_VERSION = "0.158.0-alpha.2.1";

function buildHostOwnerEnv(optionsEnv) {
  // NAT-09: Keep outer codex.exe --desktop-pty running with the host's clean OS environment
  // (preserving SystemRoot/ComSpec/Path for ConPTY) instead of letting a stripped terminal
  // environment break the native host process. Forward explicit test harness toggles only.
  const hostEnv = { ...process.env };
  if (optionsEnv && typeof optionsEnv === "object") {
    for (const [key, value] of Object.entries(optionsEnv)) {
      if (key.startsWith("MINICODE_TEST_") && value !== undefined && value !== null) {
        hostEnv[key] = String(value);
      }
    }
  }
  return hostEnv;
}

function normalizeChildEnv(optionsEnv) {
  if (!optionsEnv || typeof optionsEnv !== "object") return undefined;
  const result = {};
  for (const [key, value] of Object.entries(optionsEnv)) {
    if (value !== undefined && value !== null) {
      result[key] = String(value);
    }
  }
  return result;
}

function createWindowsPty(executable, { spawnProcess = spawn } = {}) {
  return {
    spawn(program, args, options) {
      const childEnv = normalizeChildEnv(options?.env);
      const child = spawnProcess(executable, ["--desktop-pty"], {
        cwd: options.cwd, env: buildHostOwnerEnv(options?.env), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      const events = new EventEmitter();
      const decoder = new StringDecoder("utf8");
      let closed = false;
      let terminating = false;
      let result;
      let transportError;
      const send = message => {
        if (closed || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
          return false;
        }
        try {
          child.stdin.write(JSON.stringify(message) + "\n");
          return true;
        } catch (error) {
          transportError = error;
          return false;
        }
      };
      const listen = (event, listener) => {
        events.on(event, listener);
        return { dispose: () => events.removeListener(event, listener) };
      };
      child.stderr.on("data", bytes => events.emit("data", bytes.toString("utf8")));
      child.on("error", error => { transportError = error; events.emit("data", `${error.message}\r\n`); });
      child.stdin.on("error", error => { transportError = error; events.emit("data", `${error.message}\r\n`); });
      const output = (async () => {
        for await (const line of readline.createInterface({ input: child.stdout })) {
          const message = JSON.parse(line);
          switch (message.event) {
            case "ready":
              if (message.identity.identity !== "minicode-desktop-pty" || message.identity.protocol !== 1
                || message.identity.sourceVersion !== SOURCE_VERSION) throw new Error("The native terminal owner has a different Source contract.");
              events.emit("ready");
              break;
            case "data": events.emit("data", decoder.write(Buffer.from(message.data, "base64"))); break;
            case "resized": events.emit("resized", { cols: message.cols, rows: message.rows }); break;
            case "resizeFailed": events.emit("resizeFailed", { cols: message.cols, rows: message.rows, error: message.error }); break;
            case "inputClosed": events.emit("data", `${message.error}\r\n`); break;
            case "exit": result = { exitCode: message.exitCode }; break;
            default: throw new Error(`Unknown native terminal event: ${message.event}`);
          }
        }
      })().catch(error => {
        transportError = error;
        events.emit("data", `${error.message}\r\n`);
        try { if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end(); } catch {}
      });
      child.once("close", async (code, signal) => {
        closed = true;
        await output;
        const tail = decoder.end();
        if (tail) events.emit("data", tail);
        events.emit("exit", !transportError && code === 0 && result
          ? result : { exitCode: null, signal: signal || `owner-exit-${code}` });
      });
      send({
        method: "start",
        params: {
          program,
          args,
          cwd: options.cwd,
          cols: options.cols,
          rows: options.rows,
          ...(childEnv ? { env: childEnv } : {}),
        },
      });
      return {
        pid: child.pid, process: program,
        onData: listener => listen("data", listener),
        onExit: listener => listen("exit", listener),
        onReady: listener => listen("ready", listener),
        onResize: listener => listen("resized", listener),
        write(data) {
          if (closed || terminating || result) return false;
          return send({ method: "write", params: { data } });
        },
        resize(cols, rows) {
          if (closed || terminating || result) return false;
          return send({ method: "resize", params: { cols, rows } });
        },
        kill() {
          if (closed || terminating || result) return;
          terminating = true;
          send({ method: "terminate" });
          try { if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end(); } catch {}
        },
        forceKill() { if (!closed) child.kill(); },
      };
    },
  };
}

module.exports = { createWindowsPty };
