"use strict";

const DEFAULT_MAINTENANCE_TIMEOUT_MS = 120_000;

/** Compression runs at startup and when toggled on; auto-archive keeps Source sQe/oQe idle cadence. */
function startGeneralMaintenance({
  getPreferences,
  getCompressionEnabled = null,
  getIdleSeconds,
  runMaintenance,
  onError = () => {},
  now = Date.now,
  schedule = setInterval,
  cancel = clearInterval,
  timeoutMs = DEFAULT_MAINTENANCE_TIMEOUT_MS,
}) {
  let nextRunAt = 0;
  let running = false;
  let compressionRunning = false;
  let disposed = false;
  let timer = null;
  const activeControllers = new Set();

  const runWithTimeout = async (payload) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    if (controller) activeControllers.add(controller);
    let timeoutHandle = null;
    try {
      const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_MAINTENANCE_TIMEOUT_MS;
      const runPromise = Promise.resolve().then(() => (
        controller ? runMaintenance(payload, { signal: controller.signal }) : runMaintenance(payload)
      ));
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          try { controller?.abort?.(new Error(`Maintenance timed out after ${effectiveTimeoutMs}ms`)); } catch {}
          const err = new Error(`Maintenance timed out after ${effectiveTimeoutMs}ms`);
          err.code = "ERR_MAINTENANCE_TIMEOUT";
          reject(err);
        }, effectiveTimeoutMs);
        timeoutHandle.unref?.();
      });
      return await Promise.race([runPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      if (controller) activeControllers.delete(controller);
    }
  };

  const triggerCompression = () => {
    if (disposed || compressionRunning) return Promise.resolve(false);
    compressionRunning = true;
    return runWithTimeout({ auto_archive_after_days: 0, compress_local_history: true })
      .then(() => true)
      .catch((error) => {
        if (!disposed) onError(error);
        return false;
      })
      .finally(() => {
        compressionRunning = false;
      });
  };

  const stopTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  const ensureTimerState = () => {
    if (disposed) {
      stopTimer();
      return;
    }
    const days = Number(getPreferences()?.autoArchiveAfterDays) || 0;
    if (days > 0) {
      if (timer === null) {
        timer = schedule(check, 60000);
        timer?.unref?.();
      }
    } else {
      stopTimer();
    }
  };

  const check = async () => {
    const preferences = getPreferences();
    if (disposed || running) return;
    if ((Number(preferences?.autoArchiveAfterDays) || 0) <= 0) {
      stopTimer();
      return;
    }
    if (now() < nextRunAt || getIdleSeconds() < 900) return;
    running = true;
    nextRunAt = now() + 900000;
    try {
      await runWithTimeout({
        auto_archive_after_days: preferences.autoArchiveAfterDays,
        compress_local_history: false,
      });
    } catch (error) {
      if (!disposed) onError(error);
    } finally {
      running = false;
    }
  };

  let lastCompressionEnabled = false;
  const resolveCompressionEnabled = () => {
    if (typeof getCompressionEnabled === "function") {
      try {
        return getCompressionEnabled();
      } catch (error) {
        if (!disposed) onError(error);
        return false;
      }
    }
    return Boolean(getPreferences()?.localHistoryCompression);
  };

  const initialCompression = resolveCompressionEnabled();
  if (initialCompression && typeof initialCompression.then === "function") {
    void initialCompression
      .then((enabled) => {
        if (disposed) return;
        lastCompressionEnabled = Boolean(enabled);
        if (lastCompressionEnabled) {
          void triggerCompression();
        }
      })
      .catch((error) => {
        if (!disposed) onError(error);
      });
  } else {
    lastCompressionEnabled = Boolean(initialCompression);
    if (lastCompressionEnabled) {
      void triggerCompression();
    }
  }
  ensureTimerState();

  const syncPreferences = (patch = null) => {
    if (disposed) return;
    ensureTimerState();
    const applyNext = (nextEnabled) => {
      if (disposed) return;
      const currentCompression = Boolean(nextEnabled);
      const explicitlyEnabled = Boolean(patch && typeof patch === "object" && patch.localHistoryCompression === true);
      const flippedOn = currentCompression && !lastCompressionEnabled;
      lastCompressionEnabled = currentCompression;
      if (explicitlyEnabled || flippedOn) {
        void triggerCompression();
      }
    };
    if (patch && typeof patch === "object" && typeof patch.localHistoryCompression === "boolean") {
      applyNext(patch.localHistoryCompression);
      return;
    }
    const nextOrPromise = resolveCompressionEnabled();
    if (nextOrPromise && typeof nextOrPromise.then === "function") {
      void nextOrPromise.then(applyNext).catch((error) => {
        if (!disposed) onError(error);
      });
    } else {
      applyNext(nextOrPromise);
    }
  };

  return {
    check,
    syncPreferences,
    isTimerActive: () => timer !== null,
    isRunning: () => running || compressionRunning,
    dispose() {
      disposed = true;
      stopTimer();
      for (const controller of activeControllers) {
        try { controller.abort(new Error("Maintenance disposed")); } catch {}
      }
      activeControllers.clear();
    },
  };
}

module.exports = { startGeneralMaintenance };
