"use strict";

const { randomUUID } = require("node:crypto");

function createPetActionBridge(getWindowByInstanceId, { timeoutMs = 30_000 } = {}) {
  const pending = new Map();
  const clearReceipt = (id) => {
    const receipt = pending.get(id);
    if (!receipt) return null;
    pending.delete(id);
    if (receipt.timer) clearTimeout(receipt.timer);
    return receipt;
  };
  const requestOwner = (ownerId, payload) => {
    const window = getWindowByInstanceId(ownerId);
    if (!window || window.isDestroyed()) throw new Error("The task window is no longer open.");
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
      const timer = setTimeout(() => {
        const receipt = clearReceipt(id);
        receipt?.reject(new Error("The task window did not respond to the Mini action in time."));
      }, effectiveTimeout);
      timer.unref?.();
      pending.set(id, { ownerId, resolve, reject, timer });
      try { window.webContents.send("minicode:pets:actionRequested", { id, ...payload }); }
      catch (error) { clearReceipt(id); reject(error); }
    });
  };
  return {
    request: (ownerId, taskId, actionId) => requestOwner(ownerId, { kind: "action", taskId, actionId }),
    requestFollowup: (ownerId, taskId, prompt) => requestOwner(ownerId, { kind: "followup", taskId, prompt }),
    complete(ownerId, result) {
      const existing = pending.get(result.id);
      if (!existing || existing.ownerId !== ownerId) throw new Error("This pet action does not belong to the responding window.");
      const receipt = clearReceipt(result.id);
      if (result.error) receipt.reject(new Error(result.error));
      else receipt.resolve();
    },
    release(ownerId) {
      for (const [id, receipt] of Array.from(pending.entries())) if (receipt.ownerId === ownerId) {
        clearReceipt(id);
        receipt.reject(new Error("The task window closed before the response was accepted."));
      }
    },
  };
}

module.exports = { createPetActionBridge };
