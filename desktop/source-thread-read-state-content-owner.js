"use strict";

const n = require("node:crypto");
// Unchanged 60656.s6 from the native persisted-atom content-owner helpers.
function s6(e){return null==e?"signed-out":(0,n.createHash)("sha256").update(JSON.stringify([e.userId,e.accountId])).digest("hex")}

module.exports = { contentOwnerKey: s6, OWNER_ATOMS_PREFIX: "electron-owner-atoms:", CLEAR_UNREADS_CONFIRMATION_KEY: "skip-clear-all-unreads-confirmation" };
