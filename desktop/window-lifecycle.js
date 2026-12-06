"use strict";

async function releaseEditorWindow({ apiBaseUrl, runtimeToken, windowOwnerId, windowInstanceId, desktopLifecycleToken }, request = fetch) {
  const response = await request(`${apiBaseUrl.replace(/\/+$/, "")}/api/workspace/language/lifecycle`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-minicode-token": runtimeToken,
      "x-minicode-desktop-lifecycle-token": desktopLifecycleToken },
    body: JSON.stringify({ action: "release_window", window_owner_id: windowOwnerId, window_instance_id: windowInstanceId }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Editor window cleanup failed with HTTP ${response.status}.`);
}

const DEFAULT_CLOSE_TIMEOUT_MS = 15_000;

async function closeWindowsAfterDraftCommit(windows, options = {}) {
  const list = Array.isArray(windows) ? windows : [];
  const rawTimeout = Number(options?.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.floor(rawTimeout)
    : DEFAULT_CLOSE_TIMEOUT_MS;
  const forceOnTimeout = options?.forceOnTimeout === true;

  await Promise.all(list.map((window) => new Promise((resolve, reject) => {
    if (!window || window.isDestroyed?.()) { resolve(); return; }
    let settled = false;
    let preventedUnload = false;
    let timer = null;
    const contents = window.webContents;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      window.removeListener?.("closed", onClosed);
      window.removeListener?.("close-cancelled", onCloseCancelled);
      contents?.removeListener?.("render-process-gone", onRenderProcessGone);
      contents?.removeListener?.("will-prevent-unload", onWillPreventUnload);
    };
    const settleResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const settleReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClosed = () => settleResolve();
    const onCloseCancelled = () => {
      const error = new Error("Window close was cancelled by the user.");
      error.code = "ERR_WINDOW_CLOSE_CANCELLED";
      error.cancelled = true;
      settleReject(error);
    };
    const onWillPreventUnload = () => {
      preventedUnload = true;
    };
    const onRenderProcessGone = () => {
      if (settled) return;
      try {
        if (!window.isDestroyed?.() && typeof window.destroy === "function") {
          window.destroy();
        }
      } catch {
        // Best-effort cleanup for crashed renderer
      }
      settleResolve();
    };

    window.once?.("closed", onClosed);
    window.once?.("close-cancelled", onCloseCancelled);
    contents?.once?.("render-process-gone", onRenderProcessGone);
    contents?.on?.("will-prevent-unload", onWillPreventUnload);

    timer = setTimeout(() => {
      if (settled) return;
      if (forceOnTimeout) {
        try {
          if (!window.isDestroyed?.() && typeof window.destroy === "function") {
            window.destroy();
          }
        } catch {
          // Ignore destroy failure during forced shutdown fallback
        }
        settleResolve();
        return;
      }
      const error = new Error(
        preventedUnload
          ? "Window close timed out after the renderer prevented unload."
          : "Window close timed out waiting for draft commit.",
      );
      error.code = "ERR_WINDOW_CLOSE_TIMEOUT";
      error.timedOut = true;
      error.preventedUnload = preventedUnload;
      settleReject(error);
    }, timeoutMs);
    timer.unref?.();

    try {
      // The renderer's existing beforeunload barrier commits composer and
      // editor drafts before it resumes this real native close.
      window.close();
      if (window.isDestroyed?.()) settleResolve();
    } catch (error) {
      settleReject(error);
    }
  })));
}

module.exports = { releaseEditorWindow, closeWindowsAfterDraftCommit, DEFAULT_CLOSE_TIMEOUT_MS };
