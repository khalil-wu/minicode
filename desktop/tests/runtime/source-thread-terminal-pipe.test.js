"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createCodexAppPipe, sendCodexAppPipeRpc } = require("../../codex-app-pipe");

test("thread terminal uses the issuing renderer and never falls back from a missing bound window", async (t) => {
  const calls = [];
  let pipe;
  const makeWindow = (id, webContentsId) => ({
    isDestroyed: () => false,
    webContents: { id: webContentsId, send: (channel, request) => {
      assert.equal(channel, "minicode:appTools:request");
      calls.push({ id, request });
      queueMicrotask(() => pipe.handleRendererResponse(webContentsId, {
        requestId: request.requestId, ok: true,
        result: { contentItems: [{ type: "inputText", text: id }], success: true },
      }));
    } },
  });
  const foreground = makeWindow("foreground", 101), caller = makeWindow("caller", 202);
  pipe = createCodexAppPipe({
    getMainWindows: () => [foreground, caller],
    getWindowRecord: window => ({ windowInstanceId: window === caller ? "caller" : "foreground" }),
    getWindowByInstanceId: id => id === "caller" ? caller : id === "foreground" ? foreground : null,
    getFocusedMainWindow: () => foreground,
  });
  t.after(() => pipe.dispose());
  const info = await pipe.start();
  const read = (meta, args = {}) => sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token,
    method: "tools/call", params: { name: "read_thread_terminal", arguments: args }, meta });
  const result = await read({ threadId: "owned-thread", windowId: "caller" });
  assert.deepEqual(result, { contentItems: [{ type: "inputText", text: "caller" }], success: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "caller");
  assert.deepEqual(calls[0].request.args, {});
  assert.deepEqual(calls[0].request.meta, { threadId: "owned-thread", windowId: "caller" });
  const missing = await read({ threadId: "owned-thread", windowId: "closed-window" });
  assert.deepEqual(missing, { contentItems: [{ type: "inputText", text: "Failed to read the app terminal for this thread." }], success: false });
  assert.equal(calls.length, 1, "a stale origin cannot read the focused window");
});
