"use strict";
const { desktopRoot } = require("../support/desktop");

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const zlib = require("node:zlib");

const {
  buildSpreadsheetStateFromDelimited,
  createArtifactSessionHost,
  parsePptxBufferToState,
  parseXlsxBufferToState,
} = require("../../artifact-session-host");

function createSheetTargetWorkbook(host, filePath = null) {
  return host.createSession({
    artifactType: "spreadsheet",
    filePath,
    initialState: {
      sheets: [
        ["orders-tab", "Orders", 11],
        ["budget-tab", "Budget", 22],
        ["inventory-tab", "Inventory", 33],
      ].map(([id, name, value]) => ({ id, name, cells: { A1: { value }, B1: { formula: "=A1" } } })),
    },
  });
}

for (const mutation of [
  { type: "cell.set", value: 99 },
  { type: "cell.clear" },
  { type: "cell.style", style: { bold: true } },
]) {
  test(`host ${mutation.type} rejects a deleted sheet ID without mutating a different sheet`, async (t) => {
    const host = createArtifactSessionHost();
    t.after(() => host.dispose());
    const initial = createSheetTargetWorkbook(host);
    const sessionId = initial.sessionId;
    const patches = [];
    t.after(host.onEvent((event) => {
      if (event.sessionId === sessionId && event.event === "session.patched") patches.push(event);
    }));
    const apply = (...ops) => host.applyOps({ sessionId, ops });
    const remove = { type: "sheet.delete", sheetId: "budget-tab" };
    const edit = { ...mutation, cell: "A1", sheetId: "budget-tab" };
    const assertRejected = (before, ...ops) => {
      const patchCount = patches.length;
      assert.throws(() => apply(...ops), { code: "ERR_SHEET_NOT_FOUND" });
      assert.deepEqual(host.getSession(sessionId), before);
      assert.equal(patches.length, patchCount);
    };

    assertRejected(initial, remove, edit);
    const removed = apply(remove).snapshot;
    assertRejected(removed, edit);
    const renamed = apply({ type: "sheet.rename", sheetId: "orders-tab", name: "budget-tab" }).snapshot;
    assertRejected(renamed, edit);
    assertRejected(renamed, { ...edit, sheetId: undefined, sheetName: "Budget" });
    assertRejected(renamed, { ...edit, sheetName: "budget-tab" });
  });
}

test("host cell edits distinguish IDs from names and use the active sheet at execution time", async (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());
  const { sessionId } = createSheetTargetWorkbook(host);
  const apply = (...ops) => host.applyOps({ sessionId, ops });
  const edited = apply(
    { type: "sheet.rename", sheetId: "orders-tab", name: "budget-tab" },
    { type: "cell.set", sheetId: "budget-tab", cell: "A1", value: 24 },
    { type: "cell.style", sheetName: "budget-tab", cell: "A1", style: { bold: true } },
    { type: "cell.set", sheetName: "Inventory", cell: "A1", value: 34 },
    { type: "sheet.reorder", order: ["inventory-tab", "orders-tab", "budget-tab"] },
    { type: "cell.set", cell: "A2", value: 12 },
  );
  assert.deepEqual(edited.results.map(({ sheetId }) => sheetId), [
    "orders-tab", "budget-tab", "orders-tab", "inventory-tab", undefined, "orders-tab",
  ]);
  const [inventory, orders, budget] = edited.snapshot.state.sheets;
  assert.equal(edited.snapshot.state.activeSheetId, orders.id);
  assert.equal(inventory.cells.B1.computed, 34);
  assert.equal(inventory.cells.A2, undefined);
  assert.equal(orders.cells.A1.style.bold, true);
  assert.equal(orders.cells.A2.value, 12);
  assert.equal(orders.cells.B1.computed, 11);
  assert.equal(budget.cells.B1.computed, 24);

  const replaced = apply(
    { type: "sheet.delete", sheetId: "orders-tab" },
    { type: "cell.clear", cell: "A1" },
    { type: "cell.style", cell: "B1", style: { bold: true } },
    { type: "sheet.delete", sheetId: "budget-tab" },
    { type: "sheet.add", sheetId: "budget-tab", name: "Replacement" },
    { type: "cell.set", sheetId: "budget-tab", cell: "A1", value: 77 },
    { type: "cell.set", sheetId: "budget-tab", cell: "B1", formula: "=A1" },
  );
  assert.deepEqual(replaced.results.map(({ sheetId }) => sheetId), [
    "orders-tab", "inventory-tab", "inventory-tab", "budget-tab", "budget-tab", "budget-tab", "budget-tab",
  ]);
  assert.equal(replaced.snapshot.state.activeSheetId, "inventory-tab");
  const [remaining, replacement] = replaced.snapshot.state.sheets;
  assert.equal(remaining.cells.A1, undefined);
  assert.equal(remaining.cells.B1.computed, 0);
  assert.equal(remaining.cells.B1.style.bold, true);
  assert.equal(replacement.name, "Replacement");
  assert.equal(replacement.cells.B1.computed, 77);
});

for (const { first, second, ref, reordered } of [
  { first: "sheet-2", second: "Budget", ref: "SHEET-2", reordered: [11, 15] },
  { first: "Orders", second: "ORDERS", ref: "orders", reordered: [24, 32] },
  { first: "Straße", second: "STRASSE", ref: "strasse", reordered: [24, 32] },
]) {
  test(`host formula references use the first matching worksheet name for ${first} and ${second}`, (t) => {
    const host = createArtifactSessionHost();
    t.after(() => host.dispose());
    const { sessionId, state } = host.createSession({
      artifactType: "spreadsheet",
      initialState: {
        sheets: [
          { id: "sheet-1", name: first, cells: { A1: { value: 11 }, A2: { value: 4 } } },
          { id: "sheet-2", name: second, cells: { A1: { value: 22 }, A2: { value: 8 } } },
          { id: "sheet-3", name: "Summary", cells: {
            A1: { formula: `='${ref}'!A1` },
            B1: { formula: `=SUM('${ref}'!A1:A2)` },
            C1: { formula: "='sheet-1'!A1" },
          } },
        ],
      },
    });
    const values = (wb) => ["A1", "B1", "C1"].map((cell) => wb.sheets[2].cells[cell].computed);
    assert.deepEqual(values(state), [11, 15, "#REF!"]);
    const { snapshot } = host.applyOps({ sessionId, ops: [
      { type: "cell.set", sheetId: "sheet-2", cell: "A1", value: 24 },
      { type: "sheet.reorder", order: ["sheet-2", "sheet-1", "sheet-3"] },
    ] });
    assert.deepEqual(snapshot.state.sheets.slice(0, 2).map((s) => s.cells.A1.value), [24, 11]);
    const expected = [...reordered, "#REF!"];
    assert.deepEqual(values(snapshot.state), expected);
    const csv = () => host.exportSession({ sessionId, format: "csv", sheetId: "sheet-3" });
    const before = csv();
    const xlsx = host.exportSession({ sessionId, format: "xlsx" });
    assert.equal(Buffer.from(before.dataBase64, "base64").toString(), expected.join(",") + "\n");
    assert.deepEqual(csv(), before);
    assert.deepEqual(values(parseXlsxBufferToState(Buffer.from(xlsx.dataBase64, "base64"))), expected);
  });
}

async function startWorkbookRepl(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workbook-repl-"));
  const host = createArtifactSessionHost({ socketDir: dir, logger: (line) => t.diagnostic(line) });
  let child;
  let closed;
  let socketPath;
  t.after(async () => {
    try {
      if (child) {
        const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
        try {
          child.stdin.end();
          await closed;
        } finally {
          clearTimeout(kill);
        }
      }
    } finally {
      try {
        await host.dispose();
        if (socketPath && process.platform !== "win32") assert.equal(fs.existsSync(socketPath), false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  ({ socketPath } = await host.start());
  if (process.platform !== "win32") {
    assert.equal(fs.realpathSync(path.dirname(socketPath)), fs.realpathSync(dir));
  }
  child = spawn(process.execPath, ["--expose-internals", path.join(desktopRoot, "../backend/mcp/node_repl_server.mjs")], {
    env: { ...process.env, ...host.getBackendEnv() },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let failure;
  let stderr = "";
  child.on("error", (error) => { failure = error; });
  child.stdin.on("error", (error) => { failure = error; });
  child.stderr.on("data", (data) => { stderr += data; });
  closed = new Promise((resolve) => child.once("close", resolve));
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 0;
  const rpc = async (method, params) => {
    const id = ++nextId;
    const response = async () => {
      for (;;) {
        const { done, value } = await messages.next();
        if (done) break;
        const reply = JSON.parse(value);
        if (reply.id !== id) continue;
        assert.equal(reply.error, undefined, JSON.stringify(reply.error));
        return reply.result;
      }
      throw failure || new Error("MCP closed before responding to " + method + "\n" + stderr);
    };
    let timer;
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return await Promise.race([response(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("MCP timed out in " + method + "\n" + stderr)), 10000);
      })]);
    } finally {
      clearTimeout(timer);
    }
  };
  const js = async (code) => {
    const result = await rpc("tools/call", { name: "js", arguments: { code } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await rpc("initialize", { protocolVersion: "2024-11-05" })).serverInfo.name, "MiniCode local Node companion");
  return { host, dir, js };
}

test("Node REPL workbook helpers apply the right sheet targets and reject stale IDs over MCP", async (t) => {
  const { host, dir, js } = await startWorkbookRepl(t);
  const filePath = path.join(dir, "targets.xlsx");
  const { sessionId } = createSheetTargetWorkbook(host, filePath);
  const run = (body) => "await artifactSession.run(async ({ workbook }) => {" + body + "}, { sessionId: " + JSON.stringify(sessionId) + " })";
  const apply = (...ops) => host.applyOps({ sessionId, ops });
  const patches = [];
  t.after(host.onEvent((event) => {
    if (event.sessionId === sessionId && event.event === "session.patched") patches.push(event);
  }));
  apply(
    { type: "sheet.rename", sheetId: "orders-tab", name: "budget-tab" },
    { type: "sheet.reorder", order: ["inventory-tab", "orders-tab", "budget-tab"] },
  );
  const edited = await js("nodeRepl.write(JSON.stringify(" + run(
    "workbook.setCell('A1', 24, ' budget-tab '); " +
    "workbook.setFormula('C1', 'A1+1', { sheetName: 'Inventory' }); " +
    "workbook.styleCell('A1', { bold: true }, { sheetName: 'budget-tab' }); " +
    "workbook.clearCell('B1', { sheetName: 'Inventory' }); " +
    "workbook.setCell('A2', 55); return workbook.getSheet('budget-tab').id;",
  ) + ")); ");
  assert.equal(edited.result, "budget-tab");
  assert.deepEqual(edited.patch.results.map(({ sheetId }) => sheetId), [
    "budget-tab", "inventory-tab", "orders-tab", "inventory-tab", "orders-tab",
  ]);
  assert.deepEqual(host.getSession(sessionId), edited.session);

  const assertRejected = async (body) => {
    const snapshot = host.getSession(sessionId);
    const patchCount = patches.length;
    const code = await js("try { " + run(body) + "; } catch (error) { nodeRepl.write(JSON.stringify(error.code)); }");
    assert.equal(code, "ERR_SHEET_NOT_FOUND");
    assert.deepEqual(host.getSession(sessionId), snapshot);
    assert.equal(patches.length, patchCount);
  };
  await assertRejected("workbook.deleteSheet('budget-tab'); workbook.setCell('A1', 99, 'budget-tab');");
  apply({ type: "sheet.delete", sheetId: "budget-tab" });
  await assertRejected("workbook.setCell('A1', 99, 'budget-tab');");
  await assertRejected("workbook.setFormula('A1', 'A2', { sheetId: 'budget-tab', sheetName: 'budget-tab' });");
  await assertRejected("workbook.clearCell('A1', 'budget-tab');");
  await assertRejected("workbook.styleCell('A1', { italic: true }, 'budget-tab');");

  const replaced = await js("nodeRepl.write(JSON.stringify(" + run(
    "workbook.deleteSheet('orders-tab'); workbook.clearCell('A1'); " +
    "workbook.styleCell('C1', { bold: true }); workbook.setFormula('A2', 'C1+1'); " +
    "workbook.addSheet('Replacement', 'budget-tab'); workbook.setCell('A1', 77, { sheetId: 'budget-tab' });",
  ) + ")); ");
  assert.equal(replaced.appliedCount, 6);
  assert.deepEqual(replaced.patch.results.map(({ sheetId }) => sheetId), [
    "orders-tab", "inventory-tab", "inventory-tab", "inventory-tab", "budget-tab", "budget-tab",
  ]);
  assert.deepEqual(host.getSession(sessionId), replaced.session);
  const saved = await js("nodeRepl.write(JSON.stringify(await artifactSession.markSaved(" + JSON.stringify(sessionId) + "))); ");
  assert.equal(saved.revision, replaced.revision);
  assert.equal(saved.dirty, false);
  const [inventory, replacement] = host.createSession({ artifactType: "spreadsheet", filePath }).state.sheets;
  assert.equal(inventory.name, "Inventory");
  assert.equal(inventory.cells.A1, undefined);
  assert.equal(inventory.cells.B1, undefined);
  assert.equal(inventory.cells.C1.computed, 1);
  assert.equal(inventory.cells.C1.style.bold, true);
  assert.equal(inventory.cells.A2.computed, 2);
  assert.equal(replacement.name, "Replacement");
  assert.equal(replacement.cells.A1.value, 77);
});

test("Node REPL context saves commit queued workbook edits and return a clean snapshot over MCP", async (t) => {
  const { host, dir, js } = await startWorkbookRepl(t);
  function openWorkbook(t, name) {
    const filePath = path.join(dir, name + ".csv");
    fs.writeFileSync(filePath, "original\n");
    const initial = host.createSession({ artifactType: "spreadsheet", filePath });
    const { sessionId, revision } = initial;
    const events = [];
    t.after(host.onEvent((event) => {
      if (event.sessionId === sessionId) events.push([event.event, event.revision]);
    }));
    const run = (body, options = {}) => js(
      "nodeRepl.write(JSON.stringify(await artifactSession.run(async (ctx) => {" +
      body + "}, " + JSON.stringify({ sessionId, ...options }) + ")));",
    );
    const reopen = () => host.createSession({ artifactType: "spreadsheet", filePath }).state.sheets[0].cells.A1.value;
    const disk = () => fs.readFileSync(filePath, "utf8");
    return { run, reopen, disk, events, initial, sessionId, revision };
  }

  for (const [name, beforeSave, afterSave, options] of [
    ["queued", "", "", {}],
    ["autoFlush disabled", "", "", { autoFlush: false }],
    ["flushed", "await ctx.flush();", "", {}],
    ["in-flight", "const pending = ctx.flush();", "await pending;", {}],
  ]) {
    await t.test(name, async (t) => {
      const { run, reopen, disk, events, sessionId, revision } = openWorkbook(t, name);
      const saved = await run(
        "ctx.workbook.setCell('A1', 'edited'); " + beforeSave +
        "const receipt = await ctx.markSaved(); " + afterSave +
        "return { receipt, value: ctx.workbook.getSheet().cells.A1.value, dirty: ctx.session.dirty };",
        options,
      );
      assert.deepEqual(events, [["session.patched", revision + 1], ["session.saved", revision + 1]]);
      assert.equal(disk(), "edited\n");
      assert.equal(reopen(), "edited");
      assert.equal(saved.appliedCount, 1);
      assert.equal(saved.revision, revision + 1);
      assert.equal(saved.dirty, false);
      assert.equal(saved.result.dirty, false);
      assert.equal(saved.result.value, "edited");
      assert.equal(saved.result.receipt.state, undefined);
      assert.equal(saved.session.lastSavedRevision, revision + 1);
      assert.equal(saved.session.syncState, "synced");
      assert.deepEqual(saved.session, host.getSession(sessionId));
    });
  }

  await t.test("saves both batches when more edits queue during a flush", async (t) => {
    const { run, reopen, disk, events, sessionId, revision } = openWorkbook(t, "two-batches");
    const saved = await run(
      "ctx.workbook.setCell('A1', 'first'); const pending = ctx.flush(); " +
      "ctx.workbook.setCell('A1', 'second'); const receipt = await ctx.markSaved(); " +
      "await pending; return receipt;",
    );
    assert.deepEqual(events, [["session.patched", revision + 1], ["session.patched", revision + 2], ["session.saved", revision + 2]]);
    assert.equal(saved.appliedCount, 2);
    assert.equal(saved.dirty, false);
    assert.deepEqual(saved.session, host.getSession(sessionId));
    assert.equal(disk(), "second\n");
    assert.equal(reopen(), "second");
  });

  await t.test("edits after the save stay dirty in the returned snapshot", async (t) => {
    const { run, reopen, disk, events, sessionId, revision } = openWorkbook(t, "after-save");
    const result = await run(
      "ctx.workbook.setCell('A1', 'saved'); const receipt = await ctx.markSaved(); " +
      "ctx.workbook.setCell('A1', 'unsaved'); return receipt;",
    );
    assert.deepEqual(events, [["session.patched", revision + 1], ["session.saved", revision + 1], ["session.patched", revision + 2]]);
    assert.equal(result.result.dirty, false);
    assert.equal(result.appliedCount, 2);
    assert.equal(result.dirty, true);
    assert.equal(result.session.lastSavedRevision, revision + 1);
    assert.equal(result.session.state.sheets[0].cells.A1.value, "unsaved");
    assert.deepEqual(result.session, host.getSession(sessionId));
    assert.equal(disk(), "saved\n");
    assert.equal(reopen(), "saved");
  });

  for (const [name, beforeSave] of [
    ["failed-batch", ""],
    ["failed-in-flight-batch", "ctx.flush().catch(() => {});"],
  ]) {
    await t.test(name, async (t) => {
      const { run, reopen, disk, events, initial, sessionId } = openWorkbook(t, name);
      const failed = await run(
        "ctx.workbook.setCell('A1', 'edited'); ctx.workbook.setCell('A2', 12, 'missing-sheet'); " +
        beforeSave + "try { await ctx.markSaved(); } catch (error) { return error.code; }",
        { autoFlush: false },
      );
      assert.equal(failed.result, "ERR_SHEET_NOT_FOUND");
      assert.equal(failed.appliedCount, 0);
      assert.deepEqual(failed.session, initial);
      assert.deepEqual(host.getSession(sessionId), initial);
      assert.deepEqual(events, []);
      assert.equal(disk(), "original\n");
      assert.equal(reopen(), "original");
    });
  }

  await t.test("a newer revision prevents this save and stays dirty until retry", async (t) => {
    const { run, reopen, disk, events, sessionId, revision } = openWorkbook(t, "conflict");
    const conflict = await run(
      "ctx.workbook.setCell('A1', 'edited'); await ctx.flush(); " +
      "await artifactSession.applyOps(ctx.session.sessionId, [{ type: 'cell.set', cell: 'A1', value: 'concurrent' }], { actorId: 'other-writer' }); " +
      "try { await ctx.markSaved(); } catch (error) { return error.code; }",
    );
    assert.equal(conflict.result, "ERR_REVISION_CONFLICT");
    assert.equal(conflict.revision, revision + 1);
    assert.equal(conflict.dirty, true);
    const hostSnapshot = host.getSession(sessionId);
    assert.equal(hostSnapshot.revision, revision + 2);
    assert.equal(hostSnapshot.lastSavedRevision, revision);
    assert.equal(hostSnapshot.dirty, true);
    assert.deepEqual(events, [["session.patched", revision + 1], ["session.patched", revision + 2]]);
    assert.equal(disk(), "original\n");
    assert.equal(reopen(), "original");

    const retry = await run("return ctx.markSaved();");
    assert.equal(retry.appliedCount, 0);
    assert.equal(retry.dirty, false);
    assert.deepEqual(retry.session, host.getSession(sessionId));
    assert.deepEqual(events[2], ["session.saved", revision + 2]);
    assert.equal(disk(), "concurrent\n");
    assert.equal(reopen(), "concurrent");
  });
});

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of entries.entries()) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const sum = crc32(data);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    localParts.push(local, data);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);

    offset += local.length + data.length;
  }
  const cdSize = centralParts.reduce((acc, part) => acc + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.size, 8);
  eocd.writeUInt16LE(entries.size, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function readZipEntries(buf) {
  const out = new Map();
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "Missing ZIP EOCD signature");
  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  for (let i = 0; i < cdCount; i += 1) {
    assert.equal(buf.readUInt32LE(cdOffset), 0x02014b50, "Invalid ZIP central directory header");
    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null;
    assert.ok(data, `Unsupported ZIP compression method ${method} for ${name}`);
    out.set(name, data);
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test("host PPTX speakerNotes preserve leading/trailing whitespace, blank lines, and whitespace-only notes on round-trip", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-notes-ws-"));
  const pptxPath = path.join(dir, "notes.pptx");
  const host = createArtifactSessionHost();
  t.after(() => {
    host.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cases = [
    { id: "slide-1", notes: "plain note\n  spaced  note\twith tab " },
    { id: "slide-2", notes: "\n  indented\t\n" },
    { id: "slide-3", notes: "   \t  " },
    { id: "slide-4", notes: "" },
  ];

  const created = host.createSession({
    artifactType: "presentation",
    title: "Speaker Notes Whitespace Test",
  });
  host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: cases[0].notes },
      { type: "slide.add", slideId: "slide-2", speakerNotes: cases[1].notes },
      { type: "slide.add", slideId: "slide-3", speakerNotes: cases[2].notes },
      { type: "slide.add", slideId: "slide-4", speakerNotes: cases[3].notes },
    ],
  });

  const exported = host.exportSession({ sessionId: created.sessionId, format: "pptx" });
  const pptxBuf = Buffer.from(exported.dataBase64, "base64");
  const entries = readZipEntries(pptxBuf);

  const notes1Xml = entries.get("ppt/notesSlides/notesSlide1.xml").toString("utf8");
  assert.ok(notes1Xml.includes("<a:t>plain note</a:t>"));
  assert.ok(notes1Xml.includes('<a:t xml:space="preserve">  spaced  note\twith tab </a:t>'));

  const notes2Xml = entries.get("ppt/notesSlides/notesSlide2.xml").toString("utf8");
  assert.ok(notes2Xml.includes('<a:t xml:space="preserve">  indented\t</a:t>'));

  const notes3Xml = entries.get("ppt/notesSlides/notesSlide3.xml").toString("utf8");
  assert.ok(notes3Xml.includes('<a:t xml:space="preserve">   \t  </a:t>'));

  assert.equal(entries.has("ppt/notesSlides/notesSlide4.xml"), false);

  const parsed = parsePptxBufferToState(pptxBuf);
  assert.deepEqual(
    parsed.slides.map((s) => s.speakerNotes),
    cases.map((c) => c.notes),
  );

  // Verify full disk save + reopen round-trip matches parsePptxBufferToState.
  fs.writeFileSync(pptxPath, pptxBuf);
  const reopened = host.createSession({
    artifactType: "presentation",
    filePath: pptxPath,
    sourceFormat: "pptx",
    sourceBytesBase64: fs.readFileSync(pptxPath).toString("base64"),
  });
  assert.deepEqual(
    reopened.state.slides.map((s) => s.speakerNotes),
    cases.map((c) => c.notes),
  );
});

test("host PPTX chart <c:title> <a:t xml:space=\"preserve\"> preserves leading/trailing whitespace on round-trip", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const title = "  Q4  Revenue\t2026 ";
  const created = host.createSession({
    artifactType: "presentation",
    title: "Chart Title Whitespace Test",
  });
  host.applyOps({
    sessionId: created.sessionId,
    ops: [
      {
        type: "element.upsert",
        slideId: "slide-1",
        element: {
          id: "chart-ws",
          kind: "chart",
          chartType: "bar",
          title,
          x: 40,
          y: 40,
          width: 320,
          height: 200,
          series: [{ label: "Q1", value: 12 }],
        },
      },
    ],
  });

  const exported = host.exportSession({ sessionId: created.sessionId, format: "pptx" });
  const pptxBuf = Buffer.from(exported.dataBase64, "base64");
  const entries = readZipEntries(pptxBuf);
  const chartXml = entries.get("ppt/charts/chart1.xml").toString("utf8");
  assert.ok(chartXml.includes('<a:t xml:space="preserve">  Q4  Revenue\t2026 </a:t>'));

  const parsed = parsePptxBufferToState(pptxBuf);
  const chartEl = parsed.slides[0].elements.find((el) => el.kind === "chart");
  assert.equal(chartEl?.title, title);
});

test("host XLSX inlineStr emits <t xml:space=\"preserve\"> and round-trips whitespace verbatim", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const cellValues = {
    A1: "plain text",
    A2: "  leading",
    A3: "trailing  ",
    A4: "mid  double",
    A5: "tab\there",
    A6: "line1\nline2",
    A7: "   \t  ",
  };

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "XLSX Whitespace Test",
  });
  host.applyOps({
    sessionId: created.sessionId,
    ops: Object.entries(cellValues).map(([cell, value]) => ({
      type: "cell.set",
      sheetId: "sheet-1",
      cell,
      value,
    })),
  });

  const exported = host.exportSession({ sessionId: created.sessionId, format: "xlsx" });
  const xlsxBuf = Buffer.from(exported.dataBase64, "base64");
  const entries = readZipEntries(xlsxBuf);
  const sheetXml = entries.get("xl/worksheets/sheet1.xml").toString("utf8");

  assert.ok(sheetXml.includes('<c r="A1" t="inlineStr"><is><t>plain text</t></is></c>'));
  assert.ok(sheetXml.includes('<c r="A2" t="inlineStr"><is><t xml:space="preserve">  leading</t></is></c>'));
  assert.ok(sheetXml.includes('<c r="A3" t="inlineStr"><is><t xml:space="preserve">trailing  </t></is></c>'));
  assert.ok(sheetXml.includes('<c r="A4" t="inlineStr"><is><t xml:space="preserve">mid  double</t></is></c>'));
  assert.ok(sheetXml.includes('<c r="A5" t="inlineStr"><is><t xml:space="preserve">tab\there</t></is></c>'));
  assert.ok(sheetXml.includes('<c r="A6" t="inlineStr"><is><t xml:space="preserve">line1\nline2</t></is></c>'));
  assert.ok(sheetXml.includes('<c r="A7" t="inlineStr"><is><t xml:space="preserve">   \t  </t></is></c>'));

  const parsed = parseXlsxBufferToState(xlsxBuf);
  for (const [ref, expected] of Object.entries(cellValues)) {
    assert.equal(parsed.sheets[0].cells[ref]?.value, expected, `mismatch at ${ref}`);
  }
});

test("host XLSX parser handles sharedStrings <t xml:space=\"preserve\">, <si/>, <rPh>, and self-closing inlineStr <t/>", () => {
  const xlsxBuf = writeStoredZip(new Map([
    ["[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
      "</Types>"],
    ["_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      "</Relationships>"],
    ["xl/workbook.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
      "</Relationships>"],
    ["xl/sharedStrings.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">' +
      '<si><t xml:space="preserve">  spaced  </t></si>' +
      "<si/>" +
      '<si><t>漢</t><rPh sb="0" eb="1"><t>カン</t></rPh></si>' +
      '<si><r><t xml:space="preserve">A </t></r><r><t xml:space="preserve"> B</t></r></si>' +
      "</sst>"],
    ["xl/worksheets/sheet1.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1">' +
      '<c r="A1" t="s"><v>0</v></c>' +
      '<c r="B1" t="s"><v>1</v></c>' +
      '<c r="C1" t="s"><v>2</v></c>' +
      '<c r="D1" t="s"><v>3</v></c>' +
      '<c r="E1" t="inlineStr"><is><r><t xml:space="preserve"/></r><r><t xml:space="preserve"> ok </t></r></is></c>' +
      '<c r="F1" t="inlineStr"><is><t>語</t><rPh sb="0" eb="1"><t>ゴ</t></rPh></is></c>' +
      "</row></sheetData></worksheet>"],
  ]));

  const parsed = parseXlsxBufferToState(xlsxBuf);
  const cells = parsed.sheets[0].cells;
  assert.equal(cells.A1?.value, "  spaced  ");
  assert.equal(cells.B1?.value, "");
  assert.equal(cells.C1?.value, "漢");
  assert.equal(cells.D1?.value, "A  B");
  assert.equal(cells.E1?.value, " ok ");
  assert.equal(cells.F1?.value, "語");
});

test("host PPTX parser preserves empty <a:p/> and <a:endParaRPr/> blank lines in slides and notes", () => {
  const pptxBuf = writeStoredZip(new Map([
    ["[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
      '<Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>' +
      "</Types>"],
    ["_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
      "</Relationships>"],
    ["ppt/presentation.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:sldSz cx="9144000" cy="5143500" type="screen16x9"/>' +
      '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'],
    ["ppt/_rels/presentation.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
      "</Relationships>"],
    ["ppt/slides/slide1.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="tb-empty-p"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3048000" cy="1905000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/>' +
      '<a:p><a:pPr algn="ctr"/><a:r><a:t xml:space="preserve"/><a:t>Top</a:t></a:r></a:p>' +
      "<a:p/>" +
      '<a:p><a:endParaRPr lang="en-US"/></a:p>' +
      '<a:p><a:r><a:t xml:space="preserve">  Bottom </a:t></a:r></a:p>' +
      "</p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>"],
    ["ppt/slides/_rels/slide1.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
      "</Relationships>"],
    ["ppt/notesSlides/notesSlide1.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/>' +
      '<a:p><a:r><a:t>First</a:t></a:r></a:p>' +
      "<a:p/>" +
      '<a:p><a:endParaRPr lang="en-US"/></a:p>' +
      '<a:p><a:r><a:t xml:space="preserve">  Fourth  </a:t></a:r></a:p>' +
      "</p:txBody></p:sp>" +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Slide Number"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum" idx="10"/></p:nvPr></p:nvSpPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp>' +
      "</p:spTree></p:cSld></p:notes>"],
  ]));

  const parsed = parsePptxBufferToState(pptxBuf);
  const tb = parsed.slides[0].elements.find((el) => el.id === "tb-empty-p");
  assert.equal(tb?.text, "Top\n\n\n  Bottom ");
  assert.equal(tb?.align, "center");
  assert.equal(parsed.slides[0].speakerNotes, "First\n\n\n  Fourth  ");
});

test("host PPTX export splits multi-line shape text into <a:p> paragraphs and preserves shape styling and CRLF notes", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "presentation",
    title: "Multi-line Shape Test",
  });
  host.applyOps({
    sessionId: created.sessionId,
    ops: [
      {
        type: "slide.updateBackground",
        slideId: "slide-1",
        background: "rgb(240, 244, 248)",
      },
      {
        type: "slide.setSpeakerNotes",
        slideId: "slide-1",
        speakerNotes: "Note line 1\r\n\r\n  Note line 3\t",
      },
      {
        type: "element.upsert",
        slideId: "slide-1",
        element: {
          id: "sh-multi",
          kind: "shape",
          shape: "callout",
          x: 40,
          y: 40,
          width: 280,
          height: 140,
          fill: "#dbe",
          color: "#059669",
          fontSize: 20,
          text: "Line 1\r\n\r\n  Line 3  \n\tLine 4",
        },
      },
      {
        type: "element.upsert",
        slideId: "slide-1",
        element: {
          id: "sh-empty",
          kind: "shape",
          shape: "rounded",
          x: 40,
          y: 200,
          width: 120,
          height: 60,
          fill: "#2563eb",
          text: "",
        },
      },
      {
        type: "element.upsert",
        slideId: "slide-1",
        element: {
          id: "tb-empty",
          kind: "text",
          x: 200,
          y: 200,
          width: 180,
          height: 60,
          fill: "#f3f4f6",
          text: "",
        },
      },
    ],
  });

  const exported = host.exportSession({ sessionId: created.sessionId, format: "pptx" });
  const pptxBuf = Buffer.from(exported.dataBase64, "base64");
  const entries = readZipEntries(pptxBuf);
  const slideXml = entries.get("ppt/slides/slide1.xml").toString("utf8");
  const notesXml = entries.get("ppt/notesSlides/notesSlide1.xml").toString("utf8");

  assert.ok(slideXml.includes('<a:srgbClr val="F0F4F8"/>'));
  assert.ok(slideXml.includes('<a:prstGeom prst="wedgeRoundRectCallout">'));
  assert.ok(slideXml.includes('<a:srgbClr val="DDBBEE"/>'));
  assert.ok(notesXml.includes('<p:ph type="body" idx="1"/>'));
  assert.equal((notesXml.match(/<a:p>/g) || []).length, 3);
  assert.ok(!/<a:t[^>]*>[^<]*[\r\n][^<]*<\/a:t>/.test(notesXml));

  const parsed = parsePptxBufferToState(pptxBuf);
  assert.equal(parsed.slides[0].background, "#f0f4f8");
  assert.equal(parsed.slides[0].speakerNotes, "Note line 1\n\n  Note line 3\t");
  const shMulti = parsed.slides[0].elements.find((el) => el.id === "sh-multi");
  assert.equal(shMulti?.kind, "shape");
  assert.equal(shMulti?.shape, "callout");
  assert.equal(shMulti?.fill, "#ddbbee");
  assert.equal(shMulti?.color, "#059669");
  assert.equal(shMulti?.fontSize, 20);
  assert.equal(shMulti?.text, "Line 1\n\n  Line 3  \n\tLine 4");
  const shEmpty = parsed.slides[0].elements.find((el) => el.id === "sh-empty");
  assert.equal(shEmpty?.kind, "shape");
  assert.equal(shEmpty?.text, undefined);
  const tbEmpty = parsed.slides[0].elements.find((el) => el.id === "tb-empty");
  assert.equal(tbEmpty?.kind, "text");
  assert.equal(tbEmpty?.fill, "#f3f4f6");
  assert.equal(tbEmpty?.text, "");
});

test("host XLSX export preserves leading-space formulas, booleans, empty strings, null cells, and cycle errors", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "XLSX Edge Cases Test",
  });
  host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", formula: " =1+2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: true },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: false },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", formula: "=IF(1=1,1,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", value: "" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A6", formula: "=Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A7", value: null },
      { type: "cell.set", sheetId: "sheet-1", cell: "A8", formula: "=A9" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A9", formula: "=A8" },
    ],
  });

  const exported = host.exportSession({ sessionId: created.sessionId, format: "xlsx" });
  const xlsxBuf = Buffer.from(exported.dataBase64, "base64");
  const entries = readZipEntries(xlsxBuf);
  const sheetXml = entries.get("xl/worksheets/sheet1.xml").toString("utf8");

  assert.ok(sheetXml.includes('<c r="A1"><f>1+2</f><v>3</v></c>'));
  assert.ok(sheetXml.includes('<c r="A2" t="b"><v>1</v></c>'));
  assert.ok(sheetXml.includes('<c r="A3" t="b"><v>0</v></c>'));
  assert.ok(sheetXml.includes('<c r="A4"><f>IF(1=1,1,0)</f><v>1</v></c>'));
  assert.ok(sheetXml.includes('<c r="A5" t="inlineStr"><is><t></t></is></c>'));
  assert.ok(sheetXml.includes('<c r="A6"><f>Z99</f><v>0</v></c>'));
  assert.ok(!sheetXml.includes('r="A7"'));

  const parsed = parseXlsxBufferToState(xlsxBuf);
  const cells = parsed.sheets[0].cells;
  assert.equal(cells.A1?.formula, "=1+2");
  assert.equal(cells.A1?.computed, 3);
  assert.equal(cells.A2?.value, true);
  assert.equal(cells.A3?.value, false);
  assert.equal(cells.A4?.formula, "=IF(1=1,1,0)");
  assert.equal(cells.A4?.computed, 1);
  assert.equal(cells.A5?.value, "");
  assert.equal(cells.A6?.formula, "=Z99");
  assert.equal(cells.A6?.computed, 0);
  assert.equal(cells.A7, undefined);
  assert.equal(cells.A8?.computed, "#CYCLE!");
  assert.equal(cells.A9?.computed, "#CYCLE!");
});

test("host XLSX formula parity: #DIV/0!, empty ref=0, standalone comparisons, and MAX_XLSX_ROW cap", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Formula Parity Test",
  });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 0 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: 5 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: 8 },
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=1/A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=1/Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: "=1/(2-2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: "=SUM(B1,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: "=B1+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: "=B1>0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: "=IF(B1,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: "=Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: "=Z99+5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: "=AVERAGE(Z98:Z99,10)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", formula: "=1=1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D2", formula: "=1=2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D3", formula: "=A2>0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D4", formula: "=A2<0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D5", formula: "=A2>=5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D6", formula: "=A2<=5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D7", formula: "=A2<>A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D8", formula: "=A2!=A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D9", formula: '="a"="a"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D10", formula: '="a"<"b"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D11", formula: "=SUM(A2,A3)>5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D12", formula: "=IF(1=1,10,20)=10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D13", formula: "=1=1=TRUE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D14", formula: '="a=b"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D15", formula: "=IF(1=2,1/0,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A100000", value: 123 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A1048576", value: 456 },
    ],
  });

  const cells = applied.snapshot.state.sheets[0].cells;
  assert.equal(cells.B1?.computed, "#DIV/0!");
  assert.equal(cells.B2?.computed, "#DIV/0!");
  assert.equal(cells.B3?.computed, "#DIV/0!");
  assert.equal(cells.B4?.computed, "#DIV/0!");
  assert.equal(cells.B5?.computed, "#DIV/0!");
  assert.equal(cells.B6?.computed, "#DIV/0!");
  assert.equal(cells.B7?.computed, "#DIV/0!");
  assert.equal(cells.B8?.computed, "#DIV/0!");
  assert.equal(cells.C1?.computed, 0);
  assert.equal(cells.C2?.computed, 5);
  assert.equal(cells.C3?.computed, 10);
  assert.equal(cells.D1?.computed, true);
  assert.equal(cells.D2?.computed, false);
  assert.equal(cells.D3?.computed, true);
  assert.equal(cells.D4?.computed, false);
  assert.equal(cells.D5?.computed, true);
  assert.equal(cells.D6?.computed, true);
  assert.equal(cells.D7?.computed, true);
  assert.equal(cells.D8?.computed, true);
  assert.equal(cells.D9?.computed, true);
  assert.equal(cells.D10?.computed, true);
  assert.equal(cells.D11?.computed, true);
  assert.equal(cells.D12?.computed, true);
  assert.equal(cells.D13?.computed, true);
  assert.equal(cells.D14?.computed, "a=b");
  assert.equal(cells.D15?.computed, 5);
  assert.equal(cells.A100000?.value, 123);
  assert.equal(cells.A1048576?.value, 456);

  assert.throws(
    () => host.applyOps({
      sessionId: created.sessionId,
      ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1048577", value: 1 }],
    }),
    (err) => err.code === "ERR_INVALID_OP",
  );

  const exported = host.exportSession({ sessionId: created.sessionId, format: "xlsx" });
  const xlsxBuf = Buffer.from(exported.dataBase64, "base64");
  const parsed = parseXlsxBufferToState(xlsxBuf);
  const pCells = parsed.sheets[0].cells;
  assert.equal(pCells.B1?.computed, "#DIV/0!");
  assert.equal(pCells.C1?.computed, 0);
  assert.equal(pCells.D1?.computed, true);
  assert.equal(pCells.A100000?.value, 123);
  assert.equal(pCells.A1048576?.value, 456);
});

test("host PPTX parser classifies unfilled bordered rect with text as shape and noFill border as text", () => {
  const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="bordered-rect"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
        <a:ln w="19050" cmpd="sng"><a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:prstDash val="dash"/></a:ln>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Bordered Box</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="nofill-border-rect"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="1000000"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
        <a:ln w="19050"><a:noFill/></a:ln>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Plain Text</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;
  const entries = new Map([
    ["ppt/presentation.xml", '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'],
    ["ppt/_rels/presentation.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'],
    ["ppt/slides/slide1.xml", slideXml],
    ["ppt/slides/_rels/slide1.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'],
  ]);
  const parsed = parsePptxBufferToState(writeStoredZip(entries));
  const bordered = parsed.slides[0].elements.find((el) => el.id === "bordered-rect");
  const plain = parsed.slides[0].elements.find((el) => el.id === "nofill-border-rect");
  assert.equal(bordered?.kind, "shape");
  assert.equal(bordered?.shape, "rect");
  assert.deepEqual(bordered?.border, { style: "dashed", color: "#112233", width: 2 });
  assert.equal(plain?.kind, "text");
  assert.equal(plain?.border, undefined);
});

test("host XLSX Batch 15 parity: lazy IF, XFD column cap, empty-cell equality, and OOXML t=\"e\" cells", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 15 Parity",
  });
  host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.add", name: "Sheet2" }],
  });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 0 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: "" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", formula: "=Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", formula: "=1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", formula: "=A6" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A6", formula: "=A5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A7", formula: "=SUM(A1:Z99999)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A8", formula: "=NoSuchSheet!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A9", formula: "=XFE1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A10", formula: "=Sheet2!XFE1" },
      // Lazy IF (including nested IF and untaken error/cycle cells)
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=IF(1=2,1/0,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=IF(1=1,5,1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=IF(1=2,IF(1=1,1/0,2),IF(1=2,3/0,9))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: "=IF(1=1,IF(1=2,1/0,7),1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: "=IF(1=2,A4,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: "=IF(1=2,A5,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: "=IF(1=2,1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: '=IF(1=1,5,"a,b)c")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B9", formula: "=IF(1=1,1/0,5)" },
      // Uncoerced empty-cell equality vs standalone coercion
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: '=Z99=""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: "=Z99=0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: '=Z99<>""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: "=Z99<>0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: '=""=Z99' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: "=0=Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: "=Z98=Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: '=Z99="0"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: '=Z99="a"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: '=(Z99)=""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: '=IF(Z99="","empty","full")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: '=IF(Z99=0,"zero","nonzero")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: '=IF(Z99<>"","full","empty")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: "=Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C15", formula: '=Z99+0=""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C16", formula: '=A1=""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C17", formula: "=A2=0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C18", formula: '=A3=""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C19", formula: "=A3=0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C20", formula: '=Sheet2!Z99=""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C21", formula: "=Sheet2!Z99" },
      // XFD column boundary
      { type: "cell.set", sheetId: "sheet-1", cell: "XFD1", value: 777 },
      { type: "cell.set", sheetId: "sheet-1", cell: "$xfd$1048576", value: 888 },
    ],
  });

  const cells = applied.snapshot.state.sheets[0].cells;
  assert.equal(cells.A4?.computed, "#DIV/0!");
  assert.equal(cells.A5?.computed, "#CYCLE!");
  assert.equal(cells.A7?.computed, "#LIMIT!");
  assert.equal(cells.A8?.computed, "#REF!");
  assert.equal(cells.A9?.computed, "#NAME?");
  assert.equal(cells.A10?.computed, "#REF!");

  assert.equal(cells.B1?.computed, 5);
  assert.equal(cells.B2?.computed, 5);
  assert.equal(cells.B3?.computed, 9);
  assert.equal(cells.B4?.computed, 7);
  assert.equal(cells.B5?.computed, 5);
  assert.equal(cells.B6?.computed, 5);
  assert.equal(cells.B7?.computed, false);
  assert.equal(cells.B8?.computed, 5);
  assert.equal(cells.B9?.computed, "#DIV/0!");

  assert.equal(cells.C1?.computed, true);
  assert.equal(cells.C2?.computed, true);
  assert.equal(cells.C3?.computed, false);
  assert.equal(cells.C4?.computed, false);
  assert.equal(cells.C5?.computed, true);
  assert.equal(cells.C6?.computed, true);
  assert.equal(cells.C7?.computed, true);
  assert.equal(cells.C8?.computed, false);
  assert.equal(cells.C9?.computed, false);
  assert.equal(cells.C10?.computed, true);
  assert.equal(cells.C11?.computed, "empty");
  assert.equal(cells.C12?.computed, "zero");
  assert.equal(cells.C13?.computed, "empty");
  assert.equal(cells.C14?.computed, 0);
  assert.equal(cells.C15?.computed, false);
  assert.equal(cells.C16?.computed, false);
  assert.equal(cells.C17?.computed, false);
  assert.equal(cells.C18?.computed, false);
  assert.equal(cells.C19?.computed, true);
  assert.equal(cells.C20?.computed, true);
  assert.equal(cells.C21?.computed, 0);

  assert.equal(cells.XFD1?.value, 777);
  assert.equal(cells.XFD1048576?.value, 888);

  for (const invalidRef of ["XFE1", "$XFE$1", "ZZZ1"]) {
    assert.throws(
      () => host.applyOps({
        sessionId: created.sessionId,
        ops: [{ type: "cell.set", sheetId: "sheet-1", cell: invalidRef, value: 1 }],
      }),
      (err) => err.code === "ERR_INVALID_OP",
    );
  }

  // Exported OOXML uses t="e" for standard ST_Error formula results and t="str" for custom errors
  const exported = host.exportSession({ sessionId: created.sessionId, format: "xlsx" });
  const sheetXml = readZipEntries(Buffer.from(exported.dataBase64, "base64")).get("xl/worksheets/sheet1.xml").toString("utf8");
  assert.ok(sheetXml.includes('<c r="A4" t="e"><f>1/0</f><v>#DIV/0!</v></c>'));
  assert.ok(sheetXml.includes('<c r="A8" t="e"><f>NoSuchSheet!A1</f><v>#REF!</v></c>'));
  assert.ok(sheetXml.includes('<c r="A9" t="e"><f>XFE1</f><v>#NAME?</v></c>'));
  assert.ok(sheetXml.includes('<c r="A5" t="str"><f>A6</f><v>#CYCLE!</v></c>'));
  assert.ok(sheetXml.includes('<c r="A7" t="str"><f>SUM(A1:Z99999)</f><v>#LIMIT!</v></c>'));
  assert.ok(sheetXml.includes('<c r="XFD1"><v>777</v></c>'));
  assert.ok(sheetXml.includes('<c r="XFD1048576"><v>888</v></c>'));

  // Import XLSX with t="e" (#N/A, #NUM!, #NULL!) and out-of-bounds XFE1 / ZZZ1
  const entries = new Map([
    ["xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ["xl/worksheets/sheet1.xml", '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1">' +
        '<c r="A1" t="e"><v>#N/A</v></c>' +
        '<c r="A2" t="e"><v>#NUM!</v></c>' +
        '<c r="A3" t="e"><v>#NULL!</v></c>' +
        '<c r="B1"><f>A1+1</f><v>#N/A</v></c>' +
        '<c r="B2"><f>SUM(A2,1)</f><v>#NUM!</v></c>' +
        '<c r="B3"><f>A3&gt;0</f><v>#NULL!</v></c>' +
        '<c r="XFD1"><v>42</v></c>' +
        '<c r="XFE1"><v>99</v></c>' +
        '<c r="ZZZ1"><v>100</v></c>' +
      '</row></sheetData></worksheet>'],
  ]);
  const parsed = parseXlsxBufferToState(writeStoredZip(entries));
  const pCells = parsed.sheets[0].cells;
  assert.equal(pCells.A1?.value, "#N/A");
  assert.equal(pCells.A2?.value, "#NUM!");
  assert.equal(pCells.A3?.value, "#NULL!");
  assert.equal(pCells.B1?.computed, "#N/A");
  assert.equal(pCells.B2?.computed, "#NUM!");
  assert.equal(pCells.B3?.computed, "#NULL!");
  assert.equal(pCells.XFD1?.value, 42);
  assert.equal(pCells.XFE1, undefined);
  assert.equal(pCells.ZZZ1, undefined);

  // Re-export imported #N/A / #NUM! / #NULL! formula cells through host session to confirm t="e"
  const errSession = host.createSession({ artifactType: "spreadsheet", title: "Err Export" });
  const errExport = host.exportSession({
    sessionId: (() => {
      host.applyOps({
        sessionId: errSession.sessionId,
        ops: [
          { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "#N/A" },
          { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: "#NUM!" },
          { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: "#NULL!" },
          { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=A1" },
          { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=A2" },
          { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=A3" },
        ],
      });
      return errSession.sessionId;
    })(),
    format: "xlsx",
  });
  const errXml = readZipEntries(Buffer.from(errExport.dataBase64, "base64")).get("xl/worksheets/sheet1.xml").toString("utf8");
  assert.ok(errXml.includes('<c r="B1" t="e"><f>A1</f><v>#N/A</v></c>'));
  assert.ok(errXml.includes('<c r="B2" t="e"><f>A2</f><v>#NUM!</v></c>'));
  assert.ok(errXml.includes('<c r="B3" t="e"><f>A3</f><v>#NULL!</v></c>'));
});

test("host XLSX Batch 16 parity: escaped quotes in IF, non-numeric arithmetic #VALUE!, and static t=\"e\" round-trip", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 16 Parity",
  });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 'a"b,c' },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: '"q"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: "abc" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", value: "" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", value: "   " },
      { type: "cell.set", sheetId: "sheet-1", cell: "A6", value: null },
      { type: "cell.set", sheetId: "sheet-1", cell: "A7", value: "12" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A8", value: " 12.5 " },
      { type: "cell.set", sheetId: "sheet-1", cell: "A9", value: "#N/A" },
      // Escaped double-quotes inside IF / splitTopLevelArgs / quote-aware scanners
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: '=IF(A1="a""b,c", 1, 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: '=IF(A3="a""b,c", 1, 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: '=IF(1=1, "a""b,c", "x""y,z")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: '=IF(1=2, "a""b)c,d", "ok""1,2")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: '=IF(A2="""q""", 10, 20)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: '=IF(A3="a""b,c", 1/0, 5)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: '=IF(A1="a""b,c", 5, 1/0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: '=IF(1=1, """", "x")' },
      // Non-numeric text in arithmetic -> #VALUE!; empty cell -> 0; numeric string -> number
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: '="abc"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: '=1+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: '="abc"*2' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: '=2/"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: '="abc"/0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: '=-"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: '=+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: '=""+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: '="   "+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: '="A1"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: '="IF(1,2)"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: "=A3+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: "=A3-1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: "=A3*2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C15", formula: "=2/A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C16", formula: "=-A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C17", formula: "=A4+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C18", formula: "=A5+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C19", formula: '=IF(1=1,"abc",0)+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C20", formula: '=IF(1=1,"12",0)+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C21", formula: "=Z99+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C22", formula: "=A6+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C23", formula: "=1/Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C24", formula: '="12"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C25", formula: "=A7+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C26", formula: "=A8*2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C27", formula: '=-"12"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C28", formula: "=TRUE+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C29", formula: "=FALSE+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C30", formula: "=A9+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C31", formula: "=A9+A3" },
    ],
  });
  const cells = applied.snapshot.state.sheets[0].cells;
  assert.equal(cells.B1?.computed, 1);
  assert.equal(cells.B2?.computed, 2);
  assert.equal(cells.B3?.computed, 'a"b,c');
  assert.equal(cells.B4?.computed, 'ok"1,2');
  assert.equal(cells.B5?.computed, 10);
  assert.equal(cells.B6?.computed, 5);
  assert.equal(cells.B7?.computed, 5);
  assert.equal(cells.B8?.computed, '"');

  for (const ref of ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C12", "C13", "C14", "C15", "C16", "C17", "C18", "C19"]) {
    assert.equal(cells[ref]?.computed, "#VALUE!", `${ref} should be #VALUE!`);
  }
  assert.equal(cells.C20?.computed, 13);
  assert.equal(cells.C21?.computed, 1);
  assert.equal(cells.C22?.computed, 1);
  assert.equal(cells.C23?.computed, "#DIV/0!");
  assert.equal(cells.C24?.computed, 13);
  assert.equal(cells.C25?.computed, 13);
  assert.equal(cells.C26?.computed, 25);
  assert.equal(cells.C27?.computed, -12);
  assert.equal(cells.C28?.computed, 2);
  assert.equal(cells.C29?.computed, 1);
  assert.equal(cells.C30?.computed, "#N/A");
  assert.equal(cells.C31?.computed, "#N/A");

  // Import static OOXML t="e" cells vs literal strings vs formula error cells, then round-trip
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "b16-w6-host-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const xlsxPath = path.join(tmpDir, "static-err.xlsx");
  const entries = new Map([
    ["xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ["xl/worksheets/sheet1.xml", '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">' +
      '<c r="A1" t="e"><v>#N/A</v></c>' +
      '<c r="A2" t="e"><v>#NUM!</v></c>' +
      '<c r="A3" t="e"><v>#NULL!</v></c>' +
      '<c r="A4" t="e"><v>#VALUE!</v></c>' +
      '<c r="A5" t="e"><v>#CUSTOM!</v></c>' +
      '<c r="A6" t="inlineStr"><is><t>#N/A</t></is></c>' +
      '<c r="A7" t="str"><v>#N/A</v></c>' +
      '<c r="B1" t="e"><f>1/0</f><v>#DIV/0!</v></c>' +
    '</row></sheetData></worksheet>'],
  ]);
  fs.writeFileSync(xlsxPath, writeStoredZip(entries));

  const imported = host.createSession({ artifactType: "spreadsheet", filePath: xlsxPath });
  const iCells = imported.state.sheets[0].cells;
  assert.equal(iCells.A1?.value, "#N/A");
  assert.equal(iCells.A1?.isError, true);
  assert.equal(iCells.A2?.isError, true);
  assert.equal(iCells.A3?.isError, true);
  assert.equal(iCells.A4?.isError, true);
  assert.equal(iCells.A5?.isError, undefined);
  assert.equal(iCells.A6?.isError, undefined);
  assert.equal(iCells.A7?.isError, undefined);
  assert.equal(iCells.B1?.isError, undefined);

  const styledExport = host.exportSession({
    sessionId: (() => {
      host.applyOps({
        sessionId: imported.sessionId,
        ops: [{ type: "cell.style", sheetId: imported.state.sheets[0].id, cell: "A1", style: { bold: true } }],
      });
      return imported.sessionId;
    })(),
    format: "xlsx",
  });
  const styledXml = readZipEntries(Buffer.from(styledExport.dataBase64, "base64")).get("xl/worksheets/sheet1.xml").toString("utf8");
  assert.match(styledXml, /<c r="A1" s="\d+" t="e"><v>#N\/A<\/v><\/c>/);
  assert.ok(styledXml.includes('<c r="A2" t="e"><v>#NUM!</v></c>'));
  assert.ok(styledXml.includes('<c r="A3" t="e"><v>#NULL!</v></c>'));
  assert.ok(styledXml.includes('<c r="A4" t="e"><v>#VALUE!</v></c>'));
  assert.ok(styledXml.includes('<c r="A5" t="inlineStr"><is><t>#CUSTOM!</t></is></c>'));
  assert.ok(styledXml.includes('<c r="A6" t="inlineStr"><is><t>#N/A</t></is></c>'));
  assert.ok(styledXml.includes('<c r="A7" t="inlineStr"><is><t>#N/A</t></is></c>'));
  assert.ok(styledXml.includes('<c r="B1" t="e"><f>1/0</f><v>#DIV/0!</v></c>'));

  // Overwriting A1 with a user-typed literal "#N/A" clears isError and exports as inlineStr
  const overwritten = host.applyOps({
    sessionId: imported.sessionId,
    ops: [{ type: "cell.set", sheetId: imported.state.sheets[0].id, cell: "A1", value: "#N/A" }],
  });
  assert.equal(overwritten.snapshot.state.sheets[0].cells.A1?.isError, undefined);
  const reExport = host.exportSession({ sessionId: imported.sessionId, format: "xlsx" });
  const reXml = readZipEntries(Buffer.from(reExport.dataBase64, "base64")).get("xl/worksheets/sheet1.xml").toString("utf8");
  assert.match(reXml, /<c r="A1" s="\d+" t="inlineStr"><is><t>#N\/A<\/t><\/is><\/c>/);
});

test("host XLSX Batch 17 parity: scientific notation literals and left-to-right mixed error precedence", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 17 Parity",
  });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "sheet.add", sheetId: "sheet-2", name: "Sheet 2" },
      // Seed E2 / E10 so any mis-parse of 1e2 / 2e10 as cell refs is caught immediately
      { type: "cell.set", sheetId: "sheet-1", cell: "E2", value: 999 },
      { type: "cell.set", sheetId: "sheet-1", cell: "E10", value: 999 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 1e-7 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: 1e21 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: "abc" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A9", value: "#N/A" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=1/0" },
      { type: "cell.set", sheetId: "sheet-2", cell: "E10", value: 5 },
      // Scientific notation literals & expressions
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", formula: "=1e-7" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D2", formula: "=1.5E+3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D3", formula: "=2e10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D4", formula: "=1e2+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D5", formula: "=2e10+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D6", formula: "=E10+2e10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D7", formula: "=$E$10+2e10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D8", formula: "=1e-7*1e7" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D9", formula: "=1.5E+3+2.5e-1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D10", formula: "=.5e2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D11", formula: "=1.e-3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D12", formula: "=0e0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D13", formula: "=-1e-7" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D14", formula: "=+1.5E+3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D15", formula: '=A1+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D16", formula: '=A2+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D17", formula: '="1e-7"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D18", formula: "=SUM(1e2,2.5e-1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D19", formula: "=SUM(1e2,2e3)+1e-1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D20", formula: "=IF(1e-7>0,1.5E+3,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D21", formula: "='Sheet 2'!E10+2e10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D22", formula: "=1e309" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D23", formula: "=1e" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D24", formula: "=1e+" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D25", formula: "=1e-" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D26", formula: "=1e2a" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D27", formula: "=1e2e3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D28", formula: "=1.2.3e4" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D29", formula: "=1e2.5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D30", formula: "=.e2" },
      // Mixed error precedence (left-to-right operand evaluation order)
      { type: "cell.set", sheetId: "sheet-1", cell: "F1", formula: '="abc"+1/0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F2", formula: '=1/0+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F3", formula: '="abc"*(1/0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F4", formula: '=(1/0)*"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F5", formula: '="abc"/0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F6", formula: "=A3+1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F7", formula: "=1/0+A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F8", formula: "=A9+1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F9", formula: "=1/0+A9" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F10", formula: "=NoSuchSheet!A1+1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F11", formula: "=1/0+NoSuchSheet!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F12", formula: '="abc"+NoSuchSheet!A1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F13", formula: '=NoSuchSheet!A1+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F14", formula: '=1+2/0+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F15", formula: '=1+"abc"+2/0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F16", formula: "=SUM(A9,1)+1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F17", formula: "=1/0+SUM(A9,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F18", formula: '=1+("abc"+1/0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F19", formula: '=1+(1/0+"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F20", formula: '="abc"+-1/0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F21", formula: '=-1/0+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F22", formula: '=IF(1=1,"abc",0)+1/0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F23", formula: '=1/0+IF(1=1,"abc",0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F24", formula: "=A9+A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F25", formula: "=A3+A9" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F26", formula: "=A9=1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F27", formula: "=1/0=A9" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F28", formula: '="abc"=1/0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F29", formula: '="abc"+(1+)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F30", formula: "=0+1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F31", formula: "=1/0+0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F32", formula: '="abc"+1e-7' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F33", formula: '=1e-7+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F34", formula: "=1e-7+1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F35", formula: "=A9+B1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F36", formula: "=B1+A9" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F37", formula: "=A3+B1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F38", formula: "=B1+A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F39", formula: '="abc"+(1/0)*2' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F40", formula: '=(1/0)*2+"abc"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F41", formula: "=XFE1+1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F42", formula: "=1/0+XFE1" },
    ],
  });
  const cells = applied.snapshot.state.sheets[0].cells;

  assert.equal(cells.D1?.computed, 1e-7);
  assert.equal(cells.D2?.computed, 1500);
  assert.equal(cells.D3?.computed, 2e10);
  assert.equal(cells.D4?.computed, 101);
  assert.equal(cells.D5?.computed, 20000000001);
  assert.equal(cells.D6?.computed, 20000000999);
  assert.equal(cells.D7?.computed, 20000000999);
  assert.equal(cells.D8?.computed, 1);
  assert.equal(cells.D9?.computed, 1500.25);
  assert.equal(cells.D10?.computed, 50);
  assert.equal(cells.D11?.computed, 0.001);
  assert.equal(cells.D12?.computed, 0);
  assert.equal(cells.D13?.computed, -1e-7);
  assert.equal(cells.D14?.computed, 1500);
  assert.equal(cells.D15?.computed, 1.0000001);
  assert.equal(cells.D16?.computed, 1e21);
  assert.equal(cells.D17?.computed, 1.0000001);
  assert.equal(cells.D18?.computed, 100.25);
  assert.equal(cells.D19?.computed, 2100.1);
  assert.equal(cells.D20?.computed, 1500);
  assert.equal(cells.D21?.computed, 20000000005);
  for (let n = 22; n <= 30; n += 1) {
    assert.equal(cells[`D${n}`]?.computed, "#ERROR!", `D${n} should be #ERROR!`);
  }

  const expectedErrors = {
    F1: "#VALUE!",
    F2: "#DIV/0!",
    F3: "#VALUE!",
    F4: "#DIV/0!",
    F5: "#VALUE!",
    F6: "#VALUE!",
    F7: "#DIV/0!",
    F8: "#N/A",
    F9: "#DIV/0!",
    F10: "#REF!",
    F11: "#DIV/0!",
    F12: "#VALUE!",
    F13: "#REF!",
    F14: "#DIV/0!",
    F15: "#VALUE!",
    F16: "#N/A",
    F17: "#DIV/0!",
    F18: "#VALUE!",
    F19: "#DIV/0!",
    F20: "#VALUE!",
    F21: "#DIV/0!",
    F22: "#VALUE!",
    F23: "#DIV/0!",
    F24: "#N/A",
    F25: "#VALUE!",
    F26: "#N/A",
    F27: "#DIV/0!",
    F28: "#DIV/0!",
    F29: "#ERROR!",
    F30: "#DIV/0!",
    F31: "#DIV/0!",
    F32: "#VALUE!",
    F33: "#VALUE!",
    F34: "#DIV/0!",
    F35: "#N/A",
    F36: "#DIV/0!",
    F37: "#VALUE!",
    F38: "#DIV/0!",
    F39: "#VALUE!",
    F40: "#DIV/0!",
    F41: "#NAME?",
    F42: "#DIV/0!",
  };
  for (const [ref, expected] of Object.entries(expectedErrors)) {
    assert.equal(cells[ref]?.computed, expected, `${ref} should be ${expected}`);
  }
});

test("host XLSX Batch 18 parity: 15-sig-digit IEEE-754 precision, SUM/aggregate text semantics, and unchosen IF syntax validation", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 18 Parity",
  });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "sheet.add", sheetId: "sheet-2", name: "Sheet 2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 1 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: "abc" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: "12" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", value: true },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", value: "" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A6", value: null },
      { type: "cell.set", sheetId: "sheet-1", cell: "A7", formula: "=1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A8", formula: "=A9" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A9", formula: "=A8" },
      { type: "cell.set", sheetId: "sheet-2", cell: "A1", value: 7 },
      { type: "cell.set", sheetId: "sheet-2", cell: "A2", value: "99" },
      // 1. 15-significant-digit IEEE-754 precision (cleans 0.1+0.2, preserves small sci-notation)
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=1e-12+1e-12" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=1e-12+2e-12" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=1e-11/2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: "=1e-10/3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: "=1/3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: "=0.1+0.2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: "=0.1+0.2=0.3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: "=1.000000000001+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B9", formula: "=1e-15+1e-15" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B10", formula: "=IF(1=1,1e-12+1e-12,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B11", formula: "=IF(1=2,0,1e-12+1e-12)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B12", formula: "=SUM(1e-12,1e-12)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B13", formula: "=1e-7/1e5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B14", formula: "=9007199254740993" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B15", formula: "=0.3-0.1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B16", formula: "=1.005*100" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B17", value: 3.141592653589793 },
      { type: "cell.set", sheetId: "sheet-1", cell: "B18", formula: "=IF(1=1,B17,0)" },
      // 2. Aggregate text / boolean / ref / literal semantics
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: '=SUM(1,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: '=SUM("abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: '=SUM(1,"")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: '=SUM(1,"   ")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: '=SUM("a:b",1)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: '=SUM(1,IF(1=1,"abc",0))' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: '=AVERAGE(1,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: '=AVG(1,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: '=MIN(1,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: '=MAX(1,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: '=SUM(1,"12")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: '=SUM(1," 12.5 ")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: '=SUM(1,IF(1=1,"12",0))' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: "=SUM(1,TRUE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C15", formula: "=SUM(1,FALSE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C16", formula: '=AVERAGE(10,"20")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C17", formula: "=AVERAGE(10,TRUE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C18", formula: '=MIN(10,"2")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C19", formula: '=MAX(10,"20")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C20", formula: '=COUNT(1,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C21", formula: '=COUNT(1,"2")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C22", formula: "=COUNT(1,TRUE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C23", formula: '=COUNT(1,"")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C24", formula: "=SUM(A1:A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C25", formula: "=SUM(A1:A6,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C26", formula: "=AVERAGE(A1:A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C27", formula: "=MIN(A1:A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C28", formula: "=MAX(A1:A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C29", formula: "=COUNT(A1:A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C30", formula: "=SUM(A2,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C31", formula: "=SUM(A3,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C32", formula: "=SUM(A4,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C33", formula: "=COUNT(A3,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C34", formula: "=COUNT(A4,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C35", formula: '=SUM(A1:A2,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C36", formula: "=SUM('Sheet 2'!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C37", formula: '=SUM(1,"abc",1/0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C38", formula: '=SUM(1,1/0,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C39", formula: '=SUM(1,"abc",(1+))' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C40", formula: "=SUM(NoSuchSheet!A1:B2,(1+))" },
      // 3. IF unchosen branch syntax validation & arity parity
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", formula: "=IF(1=1,5,1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D2", formula: "=IF(1=2,1/0,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D3", formula: "=IF(1=2,A7,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D4", formula: "=IF(1=2,A8,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D5", formula: "=IF(1=2,NoSuchSheet!A1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D6", formula: "=IF(1=2,XFE1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D7", formula: "=IF(1=1,5,UnknownFn(1,2))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D8", formula: '=IF(1=1,5,SUM(1,"abc"))' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D9", formula: '=IF(1=1,5,"a""b,c)")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "D10", formula: "=IF(1=1,5,SUM('Sheet 2'!A1:B2,1))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D11", formula: "=IF(1=1,5,(1+2)*3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D12", formula: "=IF(1=1,5,1=2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D13", formula: "=IF(1=2,1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D14", formula: "=IF(1=1,5,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D15", formula: "=IF(1=1,9007199254740993,1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D16", formula: "=IF(1/0,1,A8)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E1", formula: "=IF(1=1,5,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E2", formula: "=IF(1=2,1+,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E3", formula: "=IF(1=1,5,(1+2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E4", formula: "=IF(1=1,5,1e)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E5", formula: "=IF(1=1,5,1e+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E6", formula: "=IF(1=1,5,1e2e3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E7", formula: "=IF(1=1,5,1.2.3e4)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E8", formula: "=IF(1=1,5,1@2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E9", formula: "=IF(1=1,5,1=)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E10", formula: "=IF(1=2,1+*2,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E11", formula: "=IF(1=2,1 2,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E12", formula: "=IF(1=1,5,())" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E13", formula: "=IF(1=1,5,SUM(1,2+))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E14", formula: "=IF(1=2,IF(1=1,1+,2),5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E15", formula: "=IF(1=1,1/0,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E16", formula: "=IF(1/0,1+,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E17", formula: "=IF(1/0,1,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E18", formula: "=IF(1=1,5,1/0,99)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E19", formula: "=IF(1=1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E20", formula: '=IF(1=2,"unclosed,5)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E21", formula: "=IF(1=1,5,'Sheet 2'!)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E22", formula: "=IF(1=1,5,SUM(A1:))" },
    ],
  });
  const cells = applied.snapshot.state.sheets[0].cells;

  assert.equal(cells.B1?.computed, 2e-12);
  assert.equal(cells.B2?.computed, 3e-12);
  assert.equal(cells.B3?.computed, 5e-12);
  assert.equal(cells.B4?.computed, Number((1e-10 / 3).toPrecision(15)));
  assert.equal(cells.B5?.computed, Number((1 / 3).toPrecision(15)));
  assert.equal(cells.B6?.computed, 0.3);
  assert.equal(cells.B7?.computed, false);
  assert.equal(cells.B8?.computed, 2.000000000001);
  assert.equal(cells.B9?.computed, 2e-15);
  assert.equal(cells.B10?.computed, 2e-12);
  assert.equal(cells.B11?.computed, 2e-12);
  assert.equal(cells.B12?.computed, 2e-12);
  assert.equal(cells.B13?.computed, 1e-12);
  assert.equal(cells.B14?.computed, 9007199254740992);
  assert.equal(cells.B14?.computedNumericText, "9007199254740993");
  assert.equal(cells.B15?.computed, 0.2);
  assert.equal(cells.B16?.computed, 100.5);
  assert.equal(cells.B18?.computed, 3.141592653589793);

  for (const ref of ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C35", "C37"]) {
    assert.equal(cells[ref]?.computed, "#VALUE!", `${ref} should be #VALUE!`);
  }
  assert.equal(cells.C11?.computed, 13);
  assert.equal(cells.C12?.computed, 13.5);
  assert.equal(cells.C13?.computed, 13);
  assert.equal(cells.C14?.computed, 2);
  assert.equal(cells.C15?.computed, 1);
  assert.equal(cells.C16?.computed, 15);
  assert.equal(cells.C17?.computed, 5.5);
  assert.equal(cells.C18?.computed, 2);
  assert.equal(cells.C19?.computed, 20);
  assert.equal(cells.C20?.computed, 1);
  assert.equal(cells.C21?.computed, 2);
  assert.equal(cells.C22?.computed, 2);
  assert.equal(cells.C23?.computed, 1);
  assert.equal(cells.C24?.computed, 1);
  assert.equal(cells.C25?.computed, 6);
  assert.equal(cells.C26?.computed, 1);
  assert.equal(cells.C27?.computed, 1);
  assert.equal(cells.C28?.computed, 1);
  assert.equal(cells.C29?.computed, 1);
  assert.equal(cells.C30?.computed, 1);
  assert.equal(cells.C31?.computed, 1);
  assert.equal(cells.C32?.computed, 1);
  assert.equal(cells.C33?.computed, 1);
  assert.equal(cells.C34?.computed, 1);
  assert.equal(cells.C36?.computed, 7);
  assert.equal(cells.C38?.computed, "#DIV/0!");
  assert.equal(cells.C39?.computed, "#ERROR!");
  assert.equal(cells.C40?.computed, "#ERROR!");

  for (let n = 1; n <= 12; n += 1) {
    assert.equal(cells[`D${n}`]?.computed, 5, `D${n} should be 5`);
  }
  assert.equal(cells.D13?.computed, false);
  assert.equal(cells.D14?.computed, 5);
  assert.equal(cells.D15?.computed, 9007199254740992);
  assert.equal(cells.D15?.computedNumericText, "9007199254740993");
  assert.equal(cells.D16?.computed, "#DIV/0!");

  for (let n = 1; n <= 22; n += 1) {
    // E18 (=IF(1=1,5,1/0,99)) and E19 (=IF(1=1)) are arity mismatches:
    // upstream 908223.3c5679e262.js @1152471 (ehvA.h) returns #VALUE! for IF arg count < 2 or > 3.
    const expectedErr = (n === 18 || n === 19) ? "#VALUE!" : "#ERROR!";
    assert.equal(cells[`E${n}`]?.computed, expectedErr, `E${n} should be ${expectedErr}`);
  }
});

test("host XLSX Batch 19 parity: reject hex/bin/oct strings, AVERAGE empty #DIV/0!, doubled-quote/bang sheet names, and trailing empty IF arg", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 19 Parity",
  });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "sheet.add", sheetId: "sheet-quote", name: "Sheet's" },
      { type: "sheet.add", sheetId: "sheet-bang", name: "Q1!Plan" },
      { type: "sheet.add", sheetId: "sheet-both", name: "Wow!'s" },
      { type: "sheet.add", sheetId: "sheet-comma", name: "O'Brien's, Data" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "0x10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: "0b10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: "0o10" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", value: true },
      { type: "cell.set", sheetId: "sheet-quote", cell: "A1", value: 11 },
      { type: "cell.set", sheetId: "sheet-quote", cell: "A2", value: "hello" },
      { type: "cell.set", sheetId: "sheet-quote", cell: "A3", value: 9007199254740992, numericSourceText: "9007199254740993" },
      { type: "cell.set", sheetId: "sheet-bang", cell: "A1", value: 22 },
      { type: "cell.set", sheetId: "sheet-bang", cell: "A2", value: "world" },
      { type: "cell.set", sheetId: "sheet-both", cell: "A1", value: 33 },
      { type: "cell.set", sheetId: "sheet-comma", cell: "A1", value: 44 },
      // 1. Reject JS hex/bin/oct numeric strings
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: '="0x10"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: '="0b10"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: '="0o10"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: '="0XFF"+0' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: '="0B11"*2' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: '="0O77"-1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: '=" 0x10 "+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: '=-"0x10"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B9", formula: '=+"0x10"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B10", formula: "=A1+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B11", formula: '=IF(1=1,"0x10",0)+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B12", formula: '=SUM("0x10",1)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B13", formula: '=SUM("0b10",1)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B14", formula: '=SUM("0o10",1)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B15", formula: '=SUM("0XFF")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B16", formula: '=AVERAGE("0x10",10)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B17", formula: '=AVG("0b10",10)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B18", formula: '=MIN("0x10",10)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B19", formula: '=MAX("0o10",10)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B20", formula: '=SUM(1,IF(1=1,"0x10",0))' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B21", formula: '=COUNT("0x10",10)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B22", formula: "=SUM(A1:A3,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B23", formula: "=SUM(A1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B24", formula: "=AVERAGE(A1,10)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B25", formula: "=AVERAGE(A1:A3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B26", formula: "=COUNT(A1:A3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B27", formula: '="0x10"=16' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B28", formula: '="0b10"=2' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B29", formula: '="0o10"=8' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B30", formula: "=A1=16" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B31", formula: '="12"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B32", formula: '="012"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B33", formula: '="1.5e2"+1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B34", formula: '=" 12.5 "+1' },
      // 2. AVERAGE / AVG with zero numeric inputs -> #DIV/0!
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: "=AVERAGE()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: "=AVG()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: "=AVERAGE(Z98:Z99)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: "=AVG(Z98:Z99)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: "=AVERAGE(A1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: "=AVERAGE(A4)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: "=AVERAGE(Z99)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: "=AVERAGE(Z98:Z99)+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: '=AVERAGE("abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: '=AVERAGE("0x10")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: "=AVERAGE(Z98:Z99,10)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: "=AVG(10,20)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: "=IF(1=2,AVERAGE(Z98:Z99),5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: "=IF(1=1,AVERAGE(Z98:Z99),5)" },
      // 3. Doubled single quotes & '!' inside single-quoted sheet names
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", formula: "='Sheet''s'!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D2", formula: "='Sheet''s'!A2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D3", formula: "='Sheet''s'!A3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D4", formula: "='Sheet''s'!A1+5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D5", formula: "=SUM('Sheet''s'!A1:A1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D6", formula: "=SUM('Sheet''s'!A1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D7", formula: "=IF(1=1,'Sheet''s'!A2,\"no\")" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D8", formula: "='Q1!Plan'!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D9", formula: "='Q1!Plan'!A2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D10", formula: "='Q1!Plan'!A1+3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D11", formula: "=SUM('Q1!Plan'!A1:A1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D12", formula: "='Wow!''s'!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D13", formula: "=SUM('Wow!''s'!A1:A1,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D14", formula: "='Wow!''s'!A1+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D15", formula: "='O''Brien''s, Data'!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D16", formula: "=SUM('O''Brien''s, Data'!A1,2)" },
      // 4. Trailing empty IF third argument vs omitted third argument
      { type: "cell.set", sheetId: "sheet-1", cell: "E1", formula: "=IF(1=1,5,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E2", formula: "=IF(1=2,5,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E3", formula: "=IF(1=2,5, )" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E4", formula: "=IF(1=2,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E5", formula: "=IF(1=2,5,)+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E6", formula: "=IF(1=2,5,)=0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E7", formula: "=IF(1=1,5,1/0,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E8", formula: "=IF(1/0,5,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E9", formula: "=IF(1=2,1+,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E10", formula: "=IF(1=1,IF(1=2,5,),9)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E11", formula: "=SUM(IF(1=2,5,),1)" },
    ],
  });
  const cells = applied.snapshot.state.sheets[0].cells;

  for (let n = 1; n <= 20; n += 1) {
    assert.equal(cells[`B${n}`]?.computed, "#VALUE!", `B${n} should be #VALUE!`);
  }
  assert.equal(cells.B21?.computed, 1);
  assert.equal(cells.B22?.computed, 5);
  assert.equal(cells.B23?.computed, 5);
  assert.equal(cells.B24?.computed, 10);
  assert.equal(cells.B25?.computed, "#DIV/0!");
  assert.equal(cells.B26?.computed, 0);
  assert.equal(cells.B27?.computed, false);
  assert.equal(cells.B28?.computed, false);
  assert.equal(cells.B29?.computed, false);
  assert.equal(cells.B30?.computed, false);
  assert.equal(cells.B31?.computed, 13);
  assert.equal(cells.B32?.computed, 13);
  assert.equal(cells.B33?.computed, 151);
  assert.equal(cells.B34?.computed, 13.5);

  for (let n = 1; n <= 8; n += 1) {
    assert.equal(cells[`C${n}`]?.computed, "#DIV/0!", `C${n} should be #DIV/0!`);
  }
  assert.equal(cells.C9?.computed, "#VALUE!");
  assert.equal(cells.C10?.computed, "#VALUE!");
  assert.equal(cells.C11?.computed, 10);
  assert.equal(cells.C12?.computed, 15);
  assert.equal(cells.C13?.computed, 5);
  assert.equal(cells.C14?.computed, "#DIV/0!");

  assert.equal(cells.D1?.computed, 11);
  assert.equal(cells.D2?.computed, "hello");
  assert.equal(cells.D3?.computed, 9007199254740992);
  assert.equal(cells.D3?.computedNumericText, "9007199254740993");
  assert.equal(cells.D4?.computed, 16);
  assert.equal(cells.D5?.computed, 16);
  assert.equal(cells.D6?.computed, 16);
  assert.equal(cells.D7?.computed, "hello");
  assert.equal(cells.D8?.computed, 22);
  assert.equal(cells.D9?.computed, "world");
  assert.equal(cells.D10?.computed, 25);
  assert.equal(cells.D11?.computed, 24);
  assert.equal(cells.D12?.computed, 33);
  assert.equal(cells.D13?.computed, 34);
  assert.equal(cells.D14?.computed, 34);
  assert.equal(cells.D15?.computed, 44);
  assert.equal(cells.D16?.computed, 46);

  assert.equal(cells.E1?.computed, 5);
  assert.equal(cells.E2?.computed, 0);
  assert.equal(cells.E3?.computed, 0);
  assert.equal(cells.E4?.computed, false);
  assert.equal(cells.E5?.computed, 1);
  assert.equal(cells.E6?.computed, true);
  // E7 (=IF(1=1,5,1/0,)): 4th trailing empty arg is MissingArg in 243078 @25900;
  // ehvA.h (908223 @1152471) returns #VALUE! for IF arg count > 3.
  assert.equal(cells.E7?.computed, "#VALUE!");
  assert.equal(cells.E8?.computed, "#DIV/0!");
  assert.equal(cells.E9?.computed, "#ERROR!");
  assert.equal(cells.E10?.computed, 0);
  assert.equal(cells.E11?.computed, 1);
});

test("host XLSX/CSV Batch 20 parity: parseDecimalNumberString on import, empty IF/SUM/AVERAGE args, ''!A1, Excel type-rank compare, ABS/ROUND, and trimmed quoted sheet names", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  // 1. Delimited (CSV & TSV) import rejects hex/bin/oct/Infinity/NaN/padded strings while preserving decimals & long ints
  for (const [fmt, sep] of [["csv", ","], ["tsv", "\t"]]) {
    const raw = `0x10${sep}0b10${sep}0o10${sep}0XFF${sep}Infinity${sep}NaN${sep}12.5${sep}1.5e2${sep} 42 ${sep}   ${sep}9007199254740993\n`;
    const imported = host.createSession({
      artifactType: "spreadsheet",
      sourceFormat: fmt,
      sourceBytesBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    const c = imported.state.sheets[0].cells;
    assert.equal(c.A1?.value, "0x10", `${fmt} A1`);
    assert.equal(c.B1?.value, "0b10", `${fmt} B1`);
    assert.equal(c.C1?.value, "0o10", `${fmt} C1`);
    assert.equal(c.D1?.value, "0XFF", `${fmt} D1`);
    assert.equal(c.E1?.value, "Infinity", `${fmt} E1`);
    assert.equal(c.F1?.value, "NaN", `${fmt} F1`);
    assert.equal(c.G1?.value, 12.5, `${fmt} G1`);
    assert.equal(c.H1?.value, 150, `${fmt} H1`);
    assert.equal(c.I1?.value, " 42 ", `${fmt} I1`);
    assert.equal(c.J1?.value, "   ", `${fmt} J1`);
    assert.equal(c.K1?.value, 9007199254740992, `${fmt} K1`);
    assert.equal(c.K1?.numericSourceText, "9007199254740993", `${fmt} K1 exact`);
    host.destroySession({ sessionId: imported.sessionId });
  }

  // 2. XLSX <v> numeric import rejects hex/bin/oct/Infinity/NaN while preserving decimals & long ints
  const xlsxBuf = writeStoredZip(new Map([
    ["[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      "</Types>"],
    ["_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      "</Relationships>"],
    ["xl/workbook.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Num" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      "</Relationships>"],
    ["xl/worksheets/sheet1.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">' +
      '<c r="A1"><v>0x10</v></c><c r="B1"><v>0b10</v></c><c r="C1"><v>0o10</v></c>' +
      '<c r="D1"><v>0XFF</v></c><c r="E1"><v>Infinity</v></c><c r="F1"><v>NaN</v></c>' +
      '<c r="G1"><v>12.5</v></c><c r="H1"><v>9007199254740993</v></c>' +
      "</row></sheetData></worksheet>"],
  ]));
  const xlsxOpened = host.createSession({
    artifactType: "spreadsheet",
    sourceFormat: "xlsx",
    sourceBytesBase64: xlsxBuf.toString("base64"),
  });
  const xc = xlsxOpened.state.sheets[0].cells;
  assert.equal(xc.A1?.value, "0x10");
  assert.equal(xc.B1?.value, "0b10");
  assert.equal(xc.C1?.value, "0o10");
  assert.equal(xc.D1?.value, "0XFF");
  assert.equal(xc.E1?.value, "Infinity");
  assert.equal(xc.F1?.value, "NaN");
  assert.equal(xc.G1?.value, 12.5);
  assert.equal(xc.H1?.value, 9007199254740992);
  assert.equal(xc.H1?.numericSourceText, "9007199254740993");
  host.destroySession({ sessionId: xlsxOpened.sessionId });

  // 3. Formula evaluation parity
  const created = host.createSession({ artifactType: "spreadsheet", title: "Batch 20 Parity" });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "sheet.add", sheetId: "sheet-quote", name: "Sheet's" },
      { type: "cell.set", sheetId: "sheet-quote", cell: "A1", value: 11 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", value: "" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", value: -5 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A6", value: 2 },
      // Empty 2nd IF arg
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=IF(1=1,,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=IF(1=2,,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=IF(1=1, ,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: "=IF(1=1,,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: "=IF(1=2,,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: "=IF(1=1,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: "=IF(1=2,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: "=IF(1=1,,1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B9", formula: "=IF(1=1,,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B10", formula: "=IF(1=1,,5)+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B11", formula: "=IF(1/0,,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B12", formula: "=IF(1=1,,5)=0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B13", formula: "=IF(1=1,5,IF(1=1,,9))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B14", formula: "=IF(1=2,5,IF(1=1,,9))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B15", formula: "=IF(1=1,,1/0,)" },
      // Empty comma args in aggregates
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: "=SUM(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: "=SUM(,,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: "=SUM(,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: "=SUM(5,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: "=SUM(1,,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: "=AVERAGE(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: "=AVG(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: "=AVERAGE(10,,20)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: "=MIN(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: "=MAX(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: "=COUNT(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: "=COUNT(,10)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: "=IF(1=1,5,SUM(,))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: "=IF(1=1,5,SUM(1,,2))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C15", formula: "=SUM(,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C16", formula: '=SUM(1,"abc",)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C17", formula: "=SUM((,))" },
      // Empty quoted sheet name ''!A1 -> #REF!
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", formula: "=''!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D2", formula: "=''!A1+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D3", formula: "=SUM(''!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D4", formula: "=SUM(''!A1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D5", formula: "=IF(1=1,''!A1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D6", formula: "=IF(1=1,5,''!A1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D7", formula: "='   '!A1" },
      // Excel type-rank ordering: number < text < boolean
      { type: "cell.set", sheetId: "sheet-1", cell: "E1", formula: '=100<"2"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E2", formula: '="2">100' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E3", formula: '="2"=2' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E4", formula: '="2"<>2' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E5", formula: '="0x10">16' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E6", formula: '=1<"a"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E7", formula: '="a">1' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E8", formula: '="zzz"<FALSE' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E9", formula: '=FALSE>"zzz"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E10", formula: '="a"<TRUE' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E11", formula: "=100<FALSE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E12", formula: "=TRUE>100" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E13", formula: "=0=FALSE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E14", formula: "=1=TRUE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E15", formula: "=0<>FALSE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E16", formula: "=FALSE<TRUE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E17", formula: "=TRUE>FALSE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E18", formula: "=1=1=TRUE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E19", formula: "=Z99=0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E20", formula: '=Z99=""' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E21", formula: '=Z99="0"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E22", formula: "=Z99=FALSE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E23", formula: "=Z99<TRUE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E24", formula: "=Z99=TRUE" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E25", formula: "=A4=0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E26", formula: "=A4=Z99" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E27", formula: '=(1/0)<"a"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E28", formula: '="a"<(1/0)' },
      // ABS & ROUND parity
      { type: "cell.set", sheetId: "sheet-1", cell: "F1", formula: "=ABS(-5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F2", formula: "=ABS(3.5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F3", formula: '=ABS("-5")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F4", formula: '=ABS("0x10")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F5", formula: "=ABS(TRUE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F6", formula: "=ABS(FALSE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F7", formula: "=ABS()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F8", formula: "=ABS(Z99)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F9", formula: "=ABS(A5:A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F10", formula: "=ABS(-5)*2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F11", formula: "=ABS(1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F12", formula: "=ABS(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F13", formula: "=ABS(1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F14", formula: "=ROUND(3.14159,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F15", formula: "=ROUND(2.5,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F16", formula: "=ROUND(-2.5,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F17", formula: "=ROUND(2.5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F18", formula: "=ROUND(-0.1,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F19", formula: "=ROUND(1234,-2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F20", formula: "=ROUND(1250,-2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F21", formula: "=ROUND(-1250,-2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F22", formula: "=ROUND(3.14,1.9)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F23", formula: '=ROUND("0x10",0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F24", formula: '=ROUND(3.14,"0x10")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F25", formula: "=ROUND(1/0,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F26", formula: "=ROUND(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F27", formula: "=ROUND(3.14159,2)+1" },
      // Trimmed quoted sheet names
      { type: "cell.set", sheetId: "sheet-1", cell: "G1", formula: "=' Sheet''s '!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G2", formula: "=SUM(' Sheet''s '!A1:A1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G3", formula: "=SUM(' Sheet''s '!A1,5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G4", formula: "=' Sheet''s '!A1+1" },
    ],
  });
  const cells = applied.snapshot.state.sheets[0].cells;

  assert.equal(cells.B1?.computed, 0);
  assert.equal(cells.B2?.computed, 5);
  assert.equal(cells.B3?.computed, 0);
  assert.equal(cells.B4?.computed, 0);
  assert.equal(cells.B5?.computed, 0);
  assert.equal(cells.B6?.computed, 0);
  assert.equal(cells.B7?.computed, false);
  assert.equal(cells.B8?.computed, 0);
  assert.equal(cells.B9?.computed, "#ERROR!");
  assert.equal(cells.B10?.computed, 1);
  assert.equal(cells.B11?.computed, "#DIV/0!");
  assert.equal(cells.B12?.computed, true);
  assert.equal(cells.B13?.computed, 5);
  assert.equal(cells.B14?.computed, 0);
  // B15 (=IF(1=1,,1/0,)): 4th trailing empty arg is MissingArg in 243078 @25900;
  // ehvA.h (908223 @1152471) returns #VALUE! for IF arg count > 3.
  assert.equal(cells.B15?.computed, "#VALUE!");

  assert.equal(cells.C1?.computed, 0);
  assert.equal(cells.C2?.computed, 0);
  assert.equal(cells.C3?.computed, 5);
  assert.equal(cells.C4?.computed, 5);
  assert.equal(cells.C5?.computed, 3);
  assert.equal(cells.C6?.computed, "#DIV/0!");
  assert.equal(cells.C7?.computed, "#DIV/0!");
  assert.equal(cells.C8?.computed, 15);
  assert.equal(cells.C9?.computed, 0);
  assert.equal(cells.C10?.computed, 0);
  assert.equal(cells.C11?.computed, 0);
  assert.equal(cells.C12?.computed, 1);
  assert.equal(cells.C13?.computed, 5);
  assert.equal(cells.C14?.computed, 5);
  assert.equal(cells.C15?.computed, "#ERROR!");
  assert.equal(cells.C16?.computed, "#VALUE!");
  assert.equal(cells.C17?.computed, "#ERROR!");

  assert.equal(cells.D1?.computed, "#REF!");
  assert.equal(cells.D2?.computed, "#REF!");
  assert.equal(cells.D3?.computed, "#REF!");
  assert.equal(cells.D4?.computed, "#REF!");
  assert.equal(cells.D5?.computed, "#REF!");
  assert.equal(cells.D6?.computed, 5);
  assert.equal(cells.D7?.computed, "#REF!");

  assert.equal(cells.E1?.computed, true);
  assert.equal(cells.E2?.computed, true);
  assert.equal(cells.E3?.computed, false);
  assert.equal(cells.E4?.computed, true);
  assert.equal(cells.E5?.computed, true);
  assert.equal(cells.E6?.computed, true);
  assert.equal(cells.E7?.computed, true);
  assert.equal(cells.E8?.computed, true);
  assert.equal(cells.E9?.computed, true);
  assert.equal(cells.E10?.computed, true);
  assert.equal(cells.E11?.computed, true);
  assert.equal(cells.E12?.computed, true);
  assert.equal(cells.E13?.computed, false);
  assert.equal(cells.E14?.computed, false);
  assert.equal(cells.E15?.computed, true);
  assert.equal(cells.E16?.computed, true);
  assert.equal(cells.E17?.computed, true);
  assert.equal(cells.E18?.computed, true);
  assert.equal(cells.E19?.computed, true);
  assert.equal(cells.E20?.computed, true);
  assert.equal(cells.E21?.computed, false);
  assert.equal(cells.E22?.computed, true);
  assert.equal(cells.E23?.computed, true);
  assert.equal(cells.E24?.computed, false);
  assert.equal(cells.E25?.computed, false);
  assert.equal(cells.E26?.computed, true);
  assert.equal(cells.E27?.computed, "#DIV/0!");
  assert.equal(cells.E28?.computed, "#DIV/0!");

  assert.equal(cells.F1?.computed, 5);
  assert.equal(cells.F2?.computed, 3.5);
  assert.equal(cells.F3?.computed, 5);
  assert.equal(cells.F4?.computed, "#VALUE!");
  assert.equal(cells.F5?.computed, 1);
  assert.equal(cells.F6?.computed, 0);
  assert.equal(cells.F7?.computed, "#ERROR!");
  assert.equal(cells.F8?.computed, 0);
  assert.equal(cells.F9?.computed, "#VALUE!");
  assert.equal(cells.F10?.computed, 10);
  assert.equal(cells.F11?.computed, "#DIV/0!");
  assert.equal(cells.F12?.computed, "#ERROR!");
  assert.equal(cells.F13?.computed, "#ERROR!");
  assert.equal(cells.F14?.computed, 3.14);
  assert.equal(cells.F15?.computed, 3);
  assert.equal(cells.F16?.computed, -3);
  assert.equal(cells.F17?.computed, "#ERROR!");
  assert.equal(cells.F18?.computed, 0);
  assert.equal(cells.F19?.computed, 1200);
  assert.equal(cells.F20?.computed, 1300);
  assert.equal(cells.F21?.computed, -1300);
  assert.equal(cells.F22?.computed, 3.1);
  assert.equal(cells.F23?.computed, "#VALUE!");
  assert.equal(cells.F24?.computed, "#VALUE!");
  assert.equal(cells.F25?.computed, "#DIV/0!");
  assert.equal(cells.F26?.computed, "#ERROR!");
  assert.equal(cells.F27?.computed, 4.14);

  assert.equal(cells.G1?.computed, 11);
  assert.equal(cells.G2?.computed, 16);
  assert.equal(cells.G3?.computed, 16);
  assert.equal(cells.G4?.computed, 12);
});

test("host XLSX Batch 21 parity: reject single-quoted literals, case-insensitive text compare, and exact decimal ROUND", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({ artifactType: "spreadsheet", title: "Batch 21 Parity" });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "sheet.add", sheetId: "sheet-quote", name: "Sheet's" },
      { type: "cell.set", sheetId: "sheet-quote", cell: "A1", value: 11 },
      { type: "sheet.add", sheetId: "sheet-eq", name: "A=B" },
      { type: "cell.set", sheetId: "sheet-eq", cell: "A1", value: "X" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "Hello" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: "1.005" },

      // 1. Single-quoted string literals rejected outside sheet names
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "='abc'" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=''" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=('abc')" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: "='abc'=\"abc\"" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: "=IF('abc'=\"abc\",1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: "=IF(1=1,'abc',\"no\")" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: "=SUM('abc',1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: "='Sheet''s'!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B9", formula: "='A=B'!A1=\"x\"" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B10", formula: '="a""b"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B11", formula: '=""' },

      // 2. Case-insensitive, accent-sensitive Excel text comparisons
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: '="a"="A"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: '="Apple"="apple"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: '="abc"<>"ABC"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: '="a"<"A"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: '="a"<="A"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: '="a">"A"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: '="a">="A"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: '="a"<"B"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: '="b">"A"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: '="café"="CAFÉ"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: '="café"="cafe"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: '=IF("apple"="APPLE",1,0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: '=A1="hello"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: '="ß"="ss"' },

      // 3. Exact decimal ROUND (half away from zero, clamped [-10, 10], -0 -> 0)
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", formula: "=ROUND(1.005,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D2", formula: "=ROUND(2.675,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D3", formula: "=ROUND(-1.005,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D4", formula: "=ROUND(-2.675,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D5", formula: "=ROUND(1.255,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D6", formula: "=ROUND(35.855,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D7", formula: "=ROUND(0.005,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D8", formula: "=ROUND(-0.005,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D9", formula: "=ROUND(9.999,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D10", formula: "=ROUND(99.995,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D11", formula: "=ROUND(0.004999999999999999,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D12", formula: "=ROUND(5000000000,-10)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D13", formula: "=ROUND(-5000000000,-10)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D14", formula: "=ROUND(1.255e12,-10)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D15", formula: "=ROUND(1.5e-7,7)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D16", formula: "=ROUND(0.0000005,6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D17", formula: "=ROUND(1.00000000005,15)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D18", formula: "=ROUND(5000000000,-15)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D19", formula: "=ROUND(-0.004,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D20", formula: "=ROUND(-0,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D21", formula: "=ROUND(1.005,2)+1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D22", formula: "=ROUND(A2,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D23", formula: "=ROUND(1e-20,10)" },
    ],
  });
  const cells = applied.snapshot.state.sheets[0].cells;

  assert.equal(cells.B1?.computed, "#ERROR!");
  assert.equal(cells.B2?.computed, "#ERROR!");
  assert.equal(cells.B3?.computed, "#ERROR!");
  assert.equal(cells.B4?.computed, "#ERROR!");
  assert.equal(cells.B5?.computed, "#ERROR!");
  assert.equal(cells.B6?.computed, "#ERROR!");
  assert.equal(cells.B7?.computed, "#ERROR!");
  assert.equal(cells.B8?.computed, 11);
  assert.equal(cells.B9?.computed, true);
  assert.equal(cells.B10?.computed, 'a"b');
  assert.equal(cells.B11?.computed, "");

  assert.equal(cells.C1?.computed, true);
  assert.equal(cells.C2?.computed, true);
  assert.equal(cells.C3?.computed, false);
  assert.equal(cells.C4?.computed, false);
  assert.equal(cells.C5?.computed, true);
  assert.equal(cells.C6?.computed, false);
  assert.equal(cells.C7?.computed, true);
  assert.equal(cells.C8?.computed, true);
  assert.equal(cells.C9?.computed, true);
  assert.equal(cells.C10?.computed, true);
  assert.equal(cells.C11?.computed, false);
  assert.equal(cells.C12?.computed, 1);
  assert.equal(cells.C13?.computed, true);
  assert.equal(cells.C14?.computed, false);

  assert.equal(cells.D1?.computed, 1.01);
  assert.equal(cells.D2?.computed, 2.68);
  assert.equal(cells.D3?.computed, -1.01);
  assert.equal(cells.D4?.computed, -2.68);
  assert.equal(cells.D5?.computed, 1.26);
  assert.equal(cells.D6?.computed, 35.86);
  assert.equal(cells.D7?.computed, 0.01);
  assert.equal(cells.D8?.computed, -0.01);
  assert.equal(cells.D9?.computed, 10);
  assert.equal(cells.D10?.computed, 100);
  assert.equal(cells.D11?.computed, 0);
  assert.equal(cells.D12?.computed, 10000000000);
  assert.equal(cells.D13?.computed, -10000000000);
  assert.equal(cells.D14?.computed, 1.26e12);
  assert.equal(cells.D15?.computed, 2e-7);
  assert.equal(cells.D16?.computed, 0.000001);
  assert.equal(cells.D17?.computed, 1.0000000001);
  assert.equal(cells.D18?.computed, 10000000000);
  assert.equal(Object.is(cells.D19?.computed, 0), true);
  assert.equal(Object.is(cells.D20?.computed, 0), true);
  assert.equal(cells.D21?.computed, 2.01);
  assert.equal(cells.D22?.computed, 1.01);
  assert.equal(cells.D23?.computed, 0);
});

test("Batch 22 W6: invariant text collation, & concatenation operator, error literals, and concat length limit", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({ artifactType: "spreadsheet", title: "B22 W6" });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "sheet.add", sheetId: "sheet-2", name: "Sheet2" },
      { type: "cell.set", sheetId: "sheet-2", cell: "A1", value: "S2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "hello" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: 42 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: true },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", value: false },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", value: "a".repeat(20_000) },
      // 1. Invariant en-US accent-sensitive collation (independent of tr-TR / sv-SE host locales)
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: '="I"="i"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: '="İ"="i"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: '="I"="ı"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B4", formula: '="é"="É"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B5", formula: '="e"="é"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B6", formula: '="cafe"="café"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B7", formula: '="é"<"f"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B8", formula: '="z">"ä"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "B9", formula: '="ö"<"z"' },
      // 2. Excel & string concatenation operator, coercion, precedence, and error propagation
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: '="a"&"b"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: "=1&2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: '=TRUE&"!"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: '=FALSE&"!"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: '=Z99&"x"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: '="x"&Z99' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: "=Z99&Z98" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: '=(Z99)&"x"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: '=#DIV/0!&"x"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: '="x"&#REF!' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: '=(1/0)&"x"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: '=A1&"-"&A2&"-"&A3&"-"&A4' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: "=1+2&3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: "=1&2+3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C15", formula: "=(1&2)+3" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C16", formula: '="a"&"b"="ab"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C17", formula: '=1&2="12"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C18", formula: "=1&2=12" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C19", formula: '=Sheet2!A1&":"&Sheet2!Z99&"ok"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C20", formula: '=IF(TRUE,"ok",#DIV/0!)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C21", formula: '=IF(FALSE,"ok",#div/0!&"x")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C22", formula: '=IF(TRUE,1,"a"&)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C23", formula: '=A5&A5' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C24", formula: '="a"&&"b"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C25", formula: "=#DIV/0!=#DIV/0!" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C26", formula: '=#N/A&"x"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C27", formula: "=#REF!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C28", formula: '="a=b"&"=c"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C29", formula: '=IF(TRUE,#DIV/0!&"x","ok")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C30", formula: '=IF(#DIV/0!&"x","a","b")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C31", formula: '=IF(FALSE,"ok",#DIV/0!&)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C32", formula: '=SUM(#DIV/0!&"x", 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C33", formula: '=SUM(1/0&"x", 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C34", formula: '=SUM((#DIV/0!&"x"), 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C35", formula: "=SUM(#DIV/0!+, 2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C36", formula: '=SUM(#DIV/0!&"x", 2+)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C37", formula: '=ABS(#DIV/0!&"x")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C38", formula: '=SUM(1+"x"&"y", 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C39", formula: '=ROUND(#DIV/0!&"x", 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C40", formula: '=SUM(2, #DIV/0!&"x")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C41", formula: '=COUNT(#DIV/0!&"x", 2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C42", formula: '=SUM(Missing!A1&"x", 2)' },
    ],
  });
  const cells = applied.snapshot.state.sheets[0].cells;

  assert.equal(cells.B1?.computed, true);
  assert.equal(cells.B2?.computed, false);
  assert.equal(cells.B3?.computed, false);
  assert.equal(cells.B4?.computed, true);
  assert.equal(cells.B5?.computed, false);
  assert.equal(cells.B6?.computed, false);
  assert.equal(cells.B7?.computed, true);
  assert.equal(cells.B8?.computed, true);
  assert.equal(cells.B9?.computed, true);

  assert.equal(cells.C1?.computed, "ab");
  assert.equal(cells.C2?.computed, "12");
  assert.equal(cells.C3?.computed, "TRUE!");
  assert.equal(cells.C4?.computed, "FALSE!");
  assert.equal(cells.C5?.computed, "x");
  assert.equal(cells.C6?.computed, "x");
  assert.equal(cells.C7?.computed, "");
  assert.equal(cells.C8?.computed, "x");
  assert.equal(cells.C9?.computed, "#DIV/0!");
  assert.equal(cells.C10?.computed, "#REF!");
  assert.equal(cells.C11?.computed, "#DIV/0!");
  assert.equal(cells.C12?.computed, "hello-42-TRUE-FALSE");
  assert.equal(cells.C13?.computed, "33");
  assert.equal(cells.C14?.computed, "15");
  assert.equal(cells.C15?.computed, 15);
  assert.equal(cells.C16?.computed, true);
  assert.equal(cells.C17?.computed, true);
  assert.equal(cells.C18?.computed, false);
  assert.equal(cells.C19?.computed, "S2:ok");
  assert.equal(cells.C20?.computed, "ok");
  assert.equal(cells.C21?.computed, "#DIV/0!");
  assert.equal(cells.C22?.computed, "#ERROR!");
  assert.equal(cells.C23?.computed, "#LIMIT!");
  assert.equal(cells.C24?.computed, "#ERROR!");
  assert.equal(cells.C25?.computed, "#DIV/0!");
  assert.equal(cells.C26?.computed, "#N/A");
  assert.equal(cells.C27?.computed, "#ERROR!");
  assert.equal(cells.C28?.computed, "a=b=c");
  assert.equal(cells.C29?.computed, "#DIV/0!");
  assert.equal(cells.C30?.computed, "#DIV/0!");
  assert.equal(cells.C31?.computed, "#ERROR!");
  assert.equal(cells.C32?.computed, "#DIV/0!");
  assert.equal(cells.C33?.computed, "#DIV/0!");
  assert.equal(cells.C34?.computed, "#DIV/0!");
  assert.equal(cells.C35?.computed, "#ERROR!");
  assert.equal(cells.C36?.computed, "#ERROR!");
  assert.equal(cells.C37?.computed, "#DIV/0!");
  assert.equal(cells.C38?.computed, "#VALUE!");
  assert.equal(cells.C39?.computed, "#DIV/0!");
  assert.equal(cells.C40?.computed, "#DIV/0!");
  assert.equal(cells.C41?.computed, "#DIV/0!");
  assert.equal(cells.C42?.computed, "#REF!");
});

test("host Batch 24 parity: ROUND uses IEEE-754 double semantics on >15-digit numericSourceText and import rejects unterminated quotes without layout", (t) => {
  assert.throws(
    () => buildSpreadsheetStateFromDelimited('a,b\n"unterminated', ",", "Sheet1"),
    (err) => err && err.code === "ERR_IMPORT_FAILED" && /Unterminated quoted field\./.test(err.message),
  );

  const host = createArtifactSessionHost({});
  t.after(() => host.dispose?.());
  const session = host.createSession({
    artifactType: "spreadsheet",
    initialState: {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: Number("9007199254740993"), numericSourceText: "9007199254740993", formula: null, computed: null, style: null },
            A2: { value: Number("12345678901234567890"), numericSourceText: "12345678901234567890", formula: null, computed: null, style: null },
            A3: { value: Number("1.0049999999999999"), numericSourceText: "1.0049999999999999", formula: null, computed: null, style: null },
            A4: { value: Number("12345678901234500500"), numericSourceText: "12345678901234500500", formula: null, computed: null, style: null },
            A5: { value: Number("123456.12345678955"), numericSourceText: "123456.12345678955", formula: null, computed: null, style: null },
            B1: { value: null, formula: "=ROUND(A1,0)", computed: null, style: null },
            B2: { value: null, formula: "=ROUND(A1,-1)", computed: null, style: null },
            B3: { value: null, formula: "=ROUND(9007199254740993,0)", computed: null, style: null },
            B4: { value: null, formula: "=IF(1=1,ROUND(A1,0),A1)", computed: null, style: null },
            B5: { value: null, formula: "=ROUND(IF(1=1,A1,0),0)", computed: null, style: null },
            B6: { value: null, formula: "=ROUND(A1,0)+0", computed: null, style: null },
            B7: { value: null, formula: "=ROUND(A2,-1)", computed: null, style: null },
            B8: { value: null, formula: "=ROUND(A2,-4)", computed: null, style: null },
            B9: { value: null, formula: "=ROUND(A2,-5)", computed: null, style: null },
            B10: { value: null, formula: "=ROUND(A2,-10)", computed: null, style: null },
            B11: { value: null, formula: "=ROUND(-12345678901234567890,-5)", computed: null, style: null },
            B12: { value: null, formula: "=ROUND(A3,2)", computed: null, style: null },
            B13: { value: null, formula: "=ROUND(-1.0049999999999999,2)", computed: null, style: null },
            B14: { value: null, formula: "=ROUND(A4,-3)", computed: null, style: null },
            B15: { value: null, formula: "=ROUND(A5,10)", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    },
  });

  const cells = session.state.sheets[0].cells;
  assert.equal(cells.A1?.numericSourceText, "9007199254740993");
  assert.equal(cells.A2?.numericSourceText, "12345678901234567890");
  assert.equal(cells.A3?.numericSourceText, "1.0049999999999999");
  assert.equal(cells.A4?.numericSourceText, "12345678901234500500");
  assert.equal(cells.A5?.numericSourceText, "123456.12345678955");
  assert.equal(cells.B1?.computed, 9007199254740992);
  assert.equal(cells.B2?.computed, 9007199254740990);
  assert.equal(cells.B3?.computed, 9007199254740992);
  assert.equal(cells.B4?.computed, 9007199254740992);
  assert.equal(cells.B5?.computed, 9007199254740992);
  assert.equal(cells.B6?.computed, 9007199254740992);
  assert.equal(cells.B7?.computed, 12345678901234567000);
  assert.equal(cells.B8?.computed, 12345678901234570000);
  assert.equal(cells.B9?.computed, 12345678901234600000);
  assert.equal(cells.B10?.computed, 12345678900000000000);
  assert.equal(cells.B11?.computed, -12345678901234600000);
  assert.equal(cells.B12?.computed, 1.01);
  assert.equal(cells.B13?.computed, -1.01);
  assert.equal(cells.B14?.computed, 12345678901234500000);
  assert.equal(cells.B15?.computed, 123456.12345679);
  for (let i = 1; i <= 15; i += 1) {
    assert.equal(cells[`B${i}`]?.computedNumericText, undefined);
  }

  const csvWb = buildSpreadsheetStateFromDelimited(
    '9007199254740993,1.0049999999999999\n"=ROUND(A1,0)","=ROUND(B1,2)"\n',
    ",",
    "Sheet1",
  );
  const csvCells = csvWb.sheets[0].cells;
  assert.equal(csvCells.A1?.numericSourceText, "9007199254740993");
  assert.equal(csvCells.B1?.numericSourceText, "1.0049999999999999");
  assert.equal(csvCells.A2?.computed, 9007199254740992);
  assert.equal(csvCells.A2?.computedNumericText, undefined);
  assert.equal(csvCells.B2?.computed, 1.01);
  assert.equal(csvCells.B2?.computedNumericText, undefined);
});

test("host Batch 25 parity: ABS/ROUND reject non-numeric strings, multi-cell ranges, trailing commas, and excess args with Excel scalar semantics", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({ artifactType: "spreadsheet", title: "Batch 25 Scalar" });
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: -5 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: 2 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: "abc" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", value: "" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", value: "1.005" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A6", value: "2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A7", value: "-7" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", value: 9 },
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", formula: "=1/0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D2", value: 2 },
      // Non-numeric strings -> #VALUE!
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", formula: '=ROUND("abc",2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C2", formula: '=ROUND(1.005,"abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C3", formula: '=ABS("abc")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C4", formula: '=ROUND("",0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C5", formula: '=ROUND(1.005,"")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C6", formula: '=ABS("")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C7", formula: '=ABS("   ")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C8", formula: '=ABS("0x10")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C9", formula: '=ROUND("0x10",0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C10", formula: '=ROUND(1.005,"0x10")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C11", formula: "=ABS(A3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C12", formula: "=ROUND(A3,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C13", formula: "=ROUND(1.005,A3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C14", formula: "=ABS(A4)" },
      // Numeric text, boolean, and empty-cell coercion
      { type: "cell.set", sheetId: "sheet-1", cell: "C15", formula: '=ROUND("1.005",2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C16", formula: '=ROUND("1.005","2")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C17", formula: '=ROUND(" 1.005 "," 2 ")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C18", formula: "=ROUND(A5,A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C19", formula: "=ROUND(TRUE,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C20", formula: "=ROUND(FALSE,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C21", formula: "=ROUND(1.234,TRUE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C22", formula: "=ROUND(1.234,FALSE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C23", formula: '=ABS("-5.25")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C24", formula: '=ABS(" 5.25 ")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "C25", formula: "=ABS(A7)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C26", formula: "=ABS(TRUE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C27", formula: "=ABS(FALSE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C28", formula: "=ABS(Z99)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C29", formula: "=ROUND(Z99,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C30", formula: "=ROUND(1.005,Z99)" },
      // Multi-cell ranges -> #VALUE!; single-cell ranges -> scalar; missing sheet -> #REF!
      { type: "cell.set", sheetId: "sheet-1", cell: "E1", formula: "=ABS(A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E2", formula: "=ROUND(A1:A2,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E3", formula: "=ROUND(1.005,A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E4", formula: "=ABS(A1:B1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E5", formula: "=ABS(A2:A1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E6", formula: "=ABS(Sheet1!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E7", formula: "=ABS(NoSuchSheet!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E8", formula: "=ROUND(NoSuchSheet!A1:A2,0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E9", formula: "=ABS(D1:D2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E10", formula: "=ABS(A1:A1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E11", formula: "=ABS($A$1:$a$1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E12", formula: "=ROUND(A1:A1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E13", formula: "=ABS(A3:A3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E14", formula: "=ABS(D1:D1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E15", formula: "=ABS(Z99:Z99)" },
      // Error ordering & syntax priority
      { type: "cell.set", sheetId: "sheet-1", cell: "E16", formula: "=ROUND(A1:A2,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "E17", formula: '=ROUND("abc",1/0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "E18", formula: '=ROUND(1/0,"abc")' },
      // Trailing comma & excess args
      { type: "cell.set", sheetId: "sheet-1", cell: "F1", formula: "=ABS(5,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F2", formula: "=ROUND(2.5,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F3", formula: "=IF(1=2,ROUND(2.5,),5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F4", formula: "=ABS(1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F5", formula: '=ABS("abc",1/0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F6", formula: "=ROUND(1,2,3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F7", formula: '=ROUND(1,2,"abc")' },
      // Aggregate functions still ignore text/blanks in ranges
      { type: "cell.set", sheetId: "sheet-1", cell: "G1", formula: "=SUM(A1:A4)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G2", formula: "=SUM(A5:A6)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G3", formula: "=AVERAGE(A1:A4)" },
    ],
  });
  const c = applied.snapshot.state.sheets[0].cells;

  for (let i = 1; i <= 14; i += 1) {
    assert.equal(c[`C${i}`]?.computed, "#VALUE!", `C${i}`);
  }
  assert.equal(c.C15?.computed, 1.01);
  assert.equal(c.C16?.computed, 1.01);
  assert.equal(c.C17?.computed, 1.01);
  assert.equal(c.C18?.computed, 1.01);
  assert.equal(c.C19?.computed, 1);
  assert.equal(c.C20?.computed, 0);
  assert.equal(c.C21?.computed, 1.2);
  assert.equal(c.C22?.computed, 1);
  assert.equal(c.C23?.computed, 5.25);
  assert.equal(c.C24?.computed, 5.25);
  assert.equal(c.C25?.computed, 7);
  assert.equal(c.C26?.computed, 1);
  assert.equal(c.C27?.computed, 0);
  assert.equal(c.C28?.computed, 0);
  assert.equal(c.C29?.computed, 0);
  assert.equal(c.C30?.computed, 1);

  for (const k of ["E1", "E2", "E3", "E4", "E5", "E6", "E9", "E13", "E17"]) {
    assert.equal(c[k]?.computed, "#VALUE!", k);
  }
  assert.equal(c.E7?.computed, "#REF!");
  assert.equal(c.E8?.computed, "#REF!");
  assert.equal(c.E10?.computed, 5);
  assert.equal(c.E11?.computed, 5);
  assert.equal(c.E12?.computed, -5);
  assert.equal(c.E14?.computed, "#DIV/0!");
  assert.equal(c.E15?.computed, 0);
  assert.equal(c.E16?.computed, "#ERROR!");
  assert.equal(c.E18?.computed, "#DIV/0!");

  for (let i = 1; i <= 7; i += 1) {
    assert.equal(c[`F${i}`]?.computed, "#ERROR!", `F${i}`);
  }
  assert.equal(c.G1?.computed, -3);
  assert.equal(c.G2?.computed, 0);
  assert.equal(c.G3?.computed, -1.5);
});

test("host Batch 26 parity: enforce ABS/ROUND missing required args and import error codes", (t) => {
  const host = createArtifactSessionHost({});
  t.after(() => host.dispose?.());
  const session = host.createSession({
    artifactType: "spreadsheet",
    initialState: {
      activeSheetId: "sheet-1",
      sheets: [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }],
    },
  });
  const applied = host.applyOps({
    sessionId: session.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", formula: "=ABS()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", formula: "=ROUND()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", formula: "=ROUND(2.5)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A4", formula: "=ROUND(1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A5", formula: "=IF(FALSE,ABS(),1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A6", formula: "=IF(FALSE,ROUND(),1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A7", formula: "=IF(FALSE,ROUND(2.5),1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A8", formula: "=IF(TRUE,ABS(),1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A9", formula: "=IF(TRUE,ROUND(2.5),1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A10", formula: "=IF(FALSE,ABS(1,2),1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A11", formula: "=IF(FALSE,ROUND(1,2,3),1)" },
    ],
  });
  const c = applied.snapshot.state.sheets[0].cells;
  assert.equal(c.A1?.computed, "#ERROR!");
  assert.equal(c.A2?.computed, "#ERROR!");
  assert.equal(c.A3?.computed, "#ERROR!");
  assert.equal(c.A4?.computed, "#ERROR!");
  assert.equal(c.A5?.computed, 1);
  assert.equal(c.A6?.computed, 1);
  assert.equal(c.A7?.computed, 1);
  assert.equal(c.A8?.computed, "#ERROR!");
  assert.equal(c.A9?.computed, "#ERROR!");
  assert.equal(c.A10?.computed, 1);
  assert.equal(c.A11?.computed, 1);

  assert.throws(
    () => buildSpreadsheetStateFromDelimited('a,b\n"unterminated', ",", "Sheet1"),
    (err) => err && err.code === "ERR_IMPORT_FAILED" && err.message === "Unterminated quoted field.",
  );
  assert.throws(
    () => buildSpreadsheetStateFromDelimited(Array.from({ length: 501 }, (_, i) => `c${i}`).join(","), ",", "Sheet1"),
    (err) => err && err.code === "ERR_IMPORT_LIMIT_EXCEEDED",
  );
});

test("host Batch 27 parity: formula evaluator & CSV/TSV import edge cases match client", (t) => {
  const host = createArtifactSessionHost({});
  t.after(() => host.dispose?.());
  const session = host.createSession({
    artifactType: "spreadsheet",
    initialState: {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: 10, formula: null, computed: 10, style: null },
            A2: { value: 20, formula: null, computed: 20, style: null },
            A3: { value: "FALSE", formula: null, computed: "FALSE", style: null },
            A4: { value: "0", formula: null, computed: "0", style: null },
            A5: { value: "   ", formula: null, computed: "   ", style: null },
            A6: { value: false, formula: null, computed: false, style: null },
            A7: { value: null, formula: null, computed: null, style: null },
            A5001: { value: 100, formula: null, computed: 100, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-2",
          name: "Sheet$1",
          cells: {
            A1: { value: 9, formula: null, computed: 9, style: null },
            A2: { value: 11, formula: null, computed: 11, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-3",
          name: "Sheet2",
          cells: {
            A1: { value: 7, formula: null, computed: 7, style: null },
            A2: { value: 8, formula: null, computed: 8, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    },
  });

  const applied = host.applyOps({
    sessionId: session.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "AA1", formula: "=" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA2", formula: "=   " },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA3", formula: "1+2" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA4", formula: "=FOO(1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA5", formula: "=FOO()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA6", formula: "=COUNTA(A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA7", formula: "=foo$bar(1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA8", formula: '=IF("FALSE",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA9", formula: '=IF("0",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA10", formula: '=IF("   ",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA11", formula: '=IF("TRUE",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA12", formula: "=IF(A3,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA13", formula: "=IF(A4,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA14", formula: "=IF(A5,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA15", formula: "=IF(,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA16", formula: "=(2>1)*5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA17", formula: "=1+(2>1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA18", formula: "=-(1=1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA19", formula: "=+(1=1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA20", formula: '=(1=1)&"!"' },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA21", formula: "=1+(1<>2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA22", formula: "=1+(1!=2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA23", formula: "=1+(2<=3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA24", formula: "=1+(3>=2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA25", formula: "=(A1!=A2)+0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA26", formula: "=1+(A1!=A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA27", formula: "=SUM(Sheet$1!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA28", formula: "=ABS(Sheet$1!A1:A1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA29", formula: "=ROUND(Sheet$1!A1:A1,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA30", formula: "=Sheet2! A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA31", formula: "=SUM(Sheet2! A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA32", formula: "=SUM(A1:Z99999)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA33", formula: "=SUM(A1:A10001)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA34", formula: "=SUM(A1:A5001)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA35", formula: '=SUM("abc",A1:Z99999)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA36", formula: "=SUM(A1:XFE1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA37", formula: "=ABS(A1:XFE1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA38", formula: "=ROUND(A1:XFE1,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA39", formula: "=-0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA40", formula: "=-A6" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA41", formula: "=-A7" },
      { type: "cell.set", sheetId: "sheet-1", cell: "AA42", formula: `=${" ".repeat(8191)}1` },
    ],
  });

  const c = applied.snapshot.state.sheets[0].cells;
  assert.equal(c.AA1?.computed, "#ERROR!");
  assert.equal(c.AA2?.computed, "#ERROR!");
  assert.equal(c.AA3?.computed, null);
  assert.equal(c.AA4?.computed, "#NAME?");
  assert.equal(c.AA5?.computed, "#NAME?");
  assert.equal(c.AA6?.computed, 2);
  assert.equal(c.AA7?.computed, "#NAME?");
  assert.equal(c.AA8?.computed, 2);
  assert.equal(c.AA9?.computed, "#VALUE!");
  assert.equal(c.AA10?.computed, "#VALUE!");
  assert.equal(c.AA11?.computed, 1);
  assert.equal(c.AA12?.computed, 2);
  assert.equal(c.AA13?.computed, "#VALUE!");
  assert.equal(c.AA14?.computed, "#VALUE!");
  // AA15 (=IF(,1,2)): upstream 243078.578606fbf8.js @25900 emits MissingArg for leading comma,
  // E9Ea.z returns undefined, VVgb.IF(undefined,1,2) coerces via ?? 0 to false -> selects arg 2 (2).
  assert.equal(c.AA15?.computed, 2);
  assert.equal(c.AA16?.computed, 5);
  assert.equal(c.AA17?.computed, 2);
  assert.equal(c.AA18?.computed, -1);
  assert.equal(c.AA19?.computed, 1);
  assert.equal(c.AA20?.computed, "TRUE!");
  assert.equal(c.AA21?.computed, 2);
  assert.equal(c.AA22?.computed, 2);
  assert.equal(c.AA23?.computed, 2);
  assert.equal(c.AA24?.computed, 2);
  assert.equal(c.AA25?.computed, 1);
  assert.equal(c.AA26?.computed, 2);
  assert.equal(c.AA27?.computed, 20);
  assert.equal(c.AA28?.computed, 9);
  assert.equal(c.AA29?.computed, 9);
  assert.equal(c.AA30?.computed, 7);
  assert.equal(c.AA31?.computed, 15);
  assert.equal(c.AA32?.computed, "#LIMIT!");
  assert.equal(c.AA33?.computed, "#LIMIT!");
  assert.equal(c.AA34?.computed, 130);
  assert.equal(c.AA35?.computed, "#VALUE!");
  assert.equal(c.AA36?.computed, "#ERROR!");
  assert.equal(c.AA37?.computed, "#ERROR!");
  assert.equal(c.AA38?.computed, "#ERROR!");
  assert.equal(Object.is(c.AA39?.computed, 0), true);
  assert.equal(Object.is(c.AA40?.computed, 0), true);
  assert.equal(Object.is(c.AA41?.computed, 0), true);
  assert.equal(c.AA42?.computed, "#ERROR!");

  // CSV/TSV edge cases
  assert.deepEqual(buildSpreadsheetStateFromDelimited("", ",", "Sheet1").sheets[0].cells, {});
  assert.deepEqual(buildSpreadsheetStateFromDelimited("\uFEFF", ",", "Sheet1").sheets[0].cells, {});
  const bomCrlf = buildSpreadsheetStateFromDelimited("\uFEFFa,b\r\n1,2\r\n\r\n,\r\n", ",", "Sheet1").sheets[0].cells;
  assert.equal(bomCrlf.A1?.value, "a");
  assert.equal(bomCrlf.B2?.value, 2);
  assert.equal(bomCrlf.A3, undefined);
  const tsvBom = buildSpreadsheetStateFromDelimited("\uFEFFx\ty\r\n3\t4\r\n\t\r\n", "\t", "Sheet1").sheets[0].cells;
  assert.equal(tsvBom.A1?.value, "x");
  assert.equal(tsvBom.B2?.value, 4);
  assert.equal(tsvBom.A3, undefined);

  for (const bad of [null, undefined, 123, { a: 1 }]) {
    assert.throws(
      () => buildSpreadsheetStateFromDelimited(bad, ",", "Sheet1"),
      (err) => err && err.code === "ERR_IMPORT_FAILED" && err.message === "Delimited content must be a string.",
    );
  }
});

function openDelimitedSave(t, format, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delimited-save-"));
  const host = createArtifactSessionHost();
  t.after(async () => {
    try { await host.dispose(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const filePath = path.join(dir, `source.${format}`);
  fs.writeFileSync(filePath, source);
  const open = () => host.createSession({ artifactType: "spreadsheet", filePath });
  const { sessionId } = open();
  const saves = [];
  host.onEvent(event => { if (event.event === "session.saved") saves.push(event.revision); });
  const edit = (...ops) => host.applyOps({ sessionId, ops }).snapshot;
  const save = expectedRevision => host.markSaved({ sessionId, expectedRevision });
  const expectRejected = revision => {
    const original = fs.readFileSync(filePath);
    const inode = fs.statSync(filePath).ino;
    const before = host.listSessions();
    const savedCount = saves.length;
    assert.throws(() => save(revision), { code: "ERR_IMPORT_LIMIT_EXCEEDED" });
    assert.equal(saves.length, savedCount);
    assert.equal(fs.statSync(filePath).ino, inode);
    assert.deepEqual(fs.readFileSync(filePath), original);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(filePath)]);
    assert.deepEqual(host.listSessions(), before);
    assert.equal(before[0].dirty, true);
    assert.equal(before[0].syncState, "dirty");
  };
  return { host, sessionId, open, edit, save, saves, expectRejected };
}

for (const [format, delimiter] of [["csv", ","], ["tsv", "\t"]]) {
  test(`host ${format.toUpperCase()} save protects edits beyond 100,000 nonempty fields and succeeds after clearing one`, (t) => {
    const source = (Array(500).fill("x").join(delimiter) + "\n").repeat(200);
    const { host, sessionId, open, edit, save, saves, expectRejected } = openDelimitedSave(t, format, source);
    // A formula that evaluates to an empty string still occupies a field on disk.
    const [field, value] = format === "csv" ? ["value", "y"] : ["formula", '=""'];
    const edited = edit({ type: "cell.set", cell: "A201", [field]: value });
    assert.equal(Object.keys(edited.state.sheets[0].cells).length, 100_001);
    expectRejected(edited.revision);
    assert.equal(host.getSession(sessionId).state.sheets[0].cells.A201[field], value);

    const reduced = edit(
      { type: "cell.clear", cell: "A1" },
      { type: "cell.set", cell: "B201", value: "" },
      { type: "cell.style", cell: "C201", style: { bold: true } },
    );
    assert.equal(save(reduced.revision).dirty, false);
    assert.deepEqual(saves, [reduced.revision]);
    host.destroySession({ sessionId });
    const cells = open().state.sheets[0].cells;
    assert.equal(Object.keys(cells).length, 100_000);
    assert.equal(cells.A1, undefined);
    assert.equal(cells.A201[field], value);
  });
}

test("host CSV save checks column widths through the last nonempty record", (t) => {
  const source = "x\n" + ",".repeat(500) + "\n";
  const { host, sessionId, open, edit, save, expectRejected } = openDelimitedSave(t, "csv", source);
  // The importer trims empty trailing records, even when their layout is preserved.
  const within = edit({ type: "cell.set", cell: "SF1", value: "column 500" });
  save(within.revision);
  const reopened = open();
  assert.equal(reopened.state.sheets[0].cells.SF1.value, "column 500");
  host.destroySession({ sessionId: reopened.sessionId });
  expectRejected(edit({ type: "cell.set", cell: "A3", value: "below a wide blank row" }).revision);
  expectRejected(edit(
    { type: "cell.clear", cell: "A3" },
    { type: "cell.set", cell: "SG1", value: "column 501" },
  ).revision);
  const exported = host.exportSession({ sessionId, format: "csv" });
  assert.match(Buffer.from(exported.dataBase64, "base64").toString(), /column 501/);
  assert.ok(host.exportSession({ sessionId, format: "xlsx" }).sizeBytes > 0);
});

test("host Batch 28 parity: CSV/TSV export matches client across layout, quoting, errors, booleans, long ints, and sparse cells", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b28-export-"));
  const host = createArtifactSessionHost();
  t.after(() => {
    host.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const runRoundTrip = ({ name, csv, tsv = false, initialState, ops = [] }) => {
    const ext = tsv ? "tsv" : "csv";
    const filePath = path.join(dir, `${name}.${ext}`);
    let opened;
    if (csv !== undefined) {
      fs.writeFileSync(filePath, csv, "utf8");
      opened = host.createSession({ artifactType: "spreadsheet", filePath, sourceFormat: ext });
    } else {
      opened = host.createSession({ artifactType: "spreadsheet", filePath, initialState });
    }
    if (ops.length > 0) {
      host.applyOps({ sessionId: opened.sessionId, ops });
    }
    const exp = Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: ext }).dataBase64, "base64").toString("utf8");
    host.markSaved({ sessionId: opened.sessionId });
    const saved = fs.readFileSync(filePath, "utf8");
    host.destroySession({ sessionId: opened.sessionId });
    return { exp, saved };
  };

  // Empty sheets & BOM-only CSV
  assert.deepEqual(
    runRoundTrip({
      name: "empty-sheet",
      initialState: { activeSheetId: "s1", sheets: [{ id: "s1", name: "S1", cells: {}, charts: [], objects: [] }] },
    }),
    { exp: "", saved: "" },
  );
  assert.deepEqual(runRoundTrip({ name: "empty-csv", csv: "" }), { exp: "", saved: "" });
  assert.deepEqual(runRoundTrip({ name: "bom-only", csv: "\uFEFF" }), { exp: "\uFEFF", saved: "\uFEFF" });

  // BOM + CRLF + leading-space formula + valuesOnly vs !valuesOnly
  assert.deepEqual(
    runRoundTrip({ name: "bom-crlf-formula", csv: "\uFEFFa,b\r\n1, =A2+1\r\n" }),
    { exp: "\uFEFFa,b\r\n1,2\r\n", saved: "\uFEFFa,b\r\n1, =A2+1\r\n" },
  );

  // Trailing empty rows, trailing empty cols, missing final newline, CR-only endings
  assert.deepEqual(runRoundTrip({ name: "trailing-empty-rows", csv: "a,b\r\n\r\n\r\n" }), {
    exp: "a,b\r\n\r\n\r\n",
    saved: "a,b\r\n\r\n\r\n",
  });
  assert.deepEqual(runRoundTrip({ name: "trailing-empty-cols", csv: "a,,\n1,2\n" }), {
    exp: "a,,\n1,2\n",
    saved: "a,,\n1,2\n",
  });
  assert.deepEqual(runRoundTrip({ name: "no-trailing-nl", csv: "a,b\n1,2" }), {
    exp: "a,b\n1,2",
    saved: "a,b\n1,2",
  });
  assert.deepEqual(runRoundTrip({ name: "cr-only", csv: "a,b\r1,2\r" }), {
    exp: "a,b\r1,2\r",
    saved: "a,b\r1,2\r",
  });

  // Sparse rows/cols without layout & style-only trailing column
  assert.deepEqual(
    runRoundTrip({
      name: "sparse",
      initialState: {
        activeSheetId: "s1",
        sheets: [{ id: "s1", name: "S1", cells: { B2: { value: "hi", formula: null, computed: "hi", style: null } }, charts: [], objects: [] }],
      },
    }),
    { exp: ",\n,hi\n", saved: ",\n,hi\n" },
  );
  assert.deepEqual(
    runRoundTrip({
      name: "style-only",
      initialState: {
        activeSheetId: "s1",
        sheets: [{
          id: "s1",
          name: "S1",
          cells: {
            A1: { value: "x", formula: null, computed: "x", style: null },
            C1: { value: null, formula: null, computed: null, style: { bold: true } },
          },
          charts: [],
          objects: [],
        }],
      },
    }),
    { exp: "x,,\n", saved: "x,,\n" },
  );

  // Unedited quoted field preserved; edited/cleared quoted field drops stale quote flag
  assert.deepEqual(
    runRoundTrip({
      name: "quoted-edited",
      csv: '"plain","a,b"\n',
      ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "new" }],
    }),
    { exp: 'new,"a,b"\n', saved: 'new,"a,b"\n' },
  );
  assert.deepEqual(
    runRoundTrip({
      name: "quoted-cleared",
      csv: '"plain",2\n',
      ops: [{ type: "cell.clear", sheetId: "sheet-1", cell: "A1" }],
    }),
    { exp: ",2\n", saved: ",2\n" },
  );

  // Quoted formula keeps quote flag on valuesOnly export and save
  assert.deepEqual(
    runRoundTrip({ name: "quoted-formula", csv: '"=1+2",3\r\n' }),
    { exp: '"3",3\r\n', saved: '"=1+2",3\r\n' },
  );

  // Booleans, zero, empty string computed, error values
  assert.deepEqual(
    runRoundTrip({
      name: "bool-err",
      initialState: {
        activeSheetId: "s1",
        sheets: [{
          id: "s1",
          name: "S1",
          cells: {
            A1: { value: true, formula: null, computed: true, style: null },
            B1: { value: false, formula: null, computed: false, style: null },
            C1: { value: null, formula: "=1/0", computed: null, style: null },
            D1: { value: null, formula: "=FOO()", computed: null, style: null },
            E1: { value: "orig", formula: "=1-1", computed: 0, style: null },
            F1: { value: "orig", formula: '=""', computed: "", style: null },
          },
          charts: [],
          objects: [],
        }],
      },
    }),
    {
      exp: "true,false,#DIV/0!,#NAME?,0,\n",
      saved: "true,false,=1/0,=FOO(),=1-1,\"=\"\"\"\"\"\n",
    },
  );

  // Quoting across commas, tabs, double quotes, LF, CR (CSV & TSV)
  const quotingState = {
    activeSheetId: "s1",
    sheets: [{
      id: "s1",
      name: "S1",
      cells: {
        A1: { value: "a,b", formula: null, computed: "a,b", style: null },
        B1: { value: "a\tb", formula: null, computed: "a\tb", style: null },
        C1: { value: 'a"b', formula: null, computed: 'a"b', style: null },
        D1: { value: "a\nb", formula: null, computed: "a\nb", style: null },
        E1: { value: "a\rb", formula: null, computed: "a\rb", style: null },
      },
      charts: [],
      objects: [],
    }],
  };
  assert.deepEqual(runRoundTrip({ name: "quote-csv", initialState: quotingState }), {
    exp: '"a,b",a\tb,"a""b","a\nb","a\rb"\n',
    saved: '"a,b",a\tb,"a""b","a\nb","a\rb"\n',
  });
  assert.deepEqual(runRoundTrip({ name: "quote-tsv", tsv: true, initialState: quotingState }), {
    exp: 'a,b\t"a\tb"\t"a""b"\t"a\nb"\t"a\rb"\n',
    saved: 'a,b\t"a\tb"\t"a""b"\t"a\nb"\t"a\rb"\n',
  });

  // Long integers: numericSourceText & computedNumericText + stale/whitespace rejection
  assert.deepEqual(
    runRoundTrip({ name: "long-int", csv: "9007199254740993,12345678901234567890,=A1\r\n" }),
    {
      exp: "9007199254740993,12345678901234567890,9007199254740993\r\n",
      saved: "9007199254740993,12345678901234567890,=A1\r\n",
    },
  );
  assert.deepEqual(
    runRoundTrip({
      name: "long-int-stale",
      initialState: {
        activeSheetId: "s1",
        sheets: [{
          id: "s1",
          name: "S1",
          cells: {
            A1: { value: 9007199254740992, formula: null, computed: 9007199254740992, style: null, numericSourceText: "9007199254740993" },
            B1: { value: 0, formula: null, computed: 0, style: null, numericSourceText: "   " },
            C1: { value: 42, formula: null, computed: 42, style: null, numericSourceText: "00123" },
            D1: { value: null, formula: "=A1", computed: null, style: null, computedNumericText: "stale" },
          },
          charts: [],
          objects: [],
        }],
      },
    }),
    {
      exp: "9007199254740993,0,42,9007199254740993\n",
      saved: "9007199254740993,0,42,=A1\n",
    },
  );
});

test("host Batch 29 parity: upstream VVgb IF coercion, IHdO COUNTA, and sheet.add activeSheetId", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const session = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 29 Parity",
    initialState: {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            B1: { value: "", formula: null, computed: "", style: null },
            B2: { value: " TRUE ", formula: null, computed: " TRUE ", style: null },
            B3: { value: "true", formula: null, computed: "true", style: null },
            B4: { value: "False", formula: null, computed: "False", style: null },
            B5: { value: "abc", formula: null, computed: "abc", style: null },
            B6: { value: null, formula: null, computed: null, style: null },
            B7: { value: null, formula: "=#N/A", computed: null, style: null },
            C1: { value: 10, formula: null, computed: 10, style: null },
            C2: { value: "hi", formula: null, computed: "hi", style: null },
            C3: { value: "", formula: null, computed: "", style: null },
            C4: { value: "   ", formula: null, computed: "   ", style: null },
            C5: { value: 0, formula: null, computed: 0, style: null },
            C6: { value: false, formula: null, computed: false, style: null },
            C7: { value: true, formula: null, computed: true, style: null },
            C8: { value: null, formula: null, computed: null, style: null },
            // C9 intentionally absent
            C10: { value: null, formula: "=1/0", computed: null, style: null },
            C11: { value: null, formula: "=#N/A", computed: null, style: null },
            C12: { value: null, formula: '=""', computed: null, style: null },
            C13: { value: null, formula: "=Z99", computed: null, style: null },
            C14: { value: null, formula: "=1+", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-2",
          name: "Sheet2",
          cells: {
            A1: { value: 7, formula: null, computed: 7, style: null },
            A2: { value: "x", formula: null, computed: "x", style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    },
  });

  // Verify sheet.add leaves activeSheetId unchanged and default CSV export uses sheet-1
  const added = host.applyOps({
    sessionId: session.sessionId,
    ops: [{ type: "sheet.add", sheetId: "sheet-3", name: "Sheet3" }],
  });
  assert.equal(added.snapshot.state.activeSheetId, "sheet-1");
  const defaultExport = Buffer.from(
    host.exportSession({ sessionId: session.sessionId, format: "csv" }).dataBase64,
    "base64",
  ).toString("utf8");
  assert.ok(defaultExport.includes("TRUE"), "default CSV export should come from active sheet-1");

  const applied = host.applyOps({
    sessionId: session.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "F1", formula: "=IF(TRUE,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F2", formula: "=IF(FALSE,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F3", formula: "=IF(0,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F4", formula: "=IF(-0,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F5", formula: "=IF(1,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F6", formula: "=IF(-5,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F7", formula: "=IF(0.5,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F8", formula: '=IF("TRUE",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F9", formula: '=IF("true",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F10", formula: '=IF("True",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F11", formula: '=IF("FALSE",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F12", formula: '=IF("false",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F13", formula: '=IF("False",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F14", formula: '=IF("",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F15", formula: '=IF(" ",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F16", formula: '=IF(" TRUE ",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F17", formula: '=IF(" FALSE ",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F18", formula: '=IF("true ",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F19", formula: '=IF(" false",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F20", formula: '=IF("0",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F21", formula: '=IF("1",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F22", formula: '=IF("yes",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F23", formula: "=IF(B1,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F24", formula: "=IF(B2,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F25", formula: "=IF(B3,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F26", formula: "=IF(B4,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F27", formula: "=IF(B5,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F28", formula: "=IF(B6,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F29", formula: "=IF(Z99,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F30", formula: "=IF(1/0,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F31", formula: "=IF(B7,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F32", formula: '=IF(IF("abc",1,2),3,4)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F33", formula: '=IF("abc",1+,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F34", formula: '=IF("abc",1,2+)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F35", formula: '=IF("tr"&"ue",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F36", formula: '=IF(" "&"true",1,2)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F37", formula: '=IF("abc",1/0,1/0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F38", formula: '=IF("TRUE",10,20)+5' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F39", formula: '=IF("x",10,20)+5' },
      { type: "cell.set", sheetId: "sheet-1", cell: "F40", formula: "=IF(TRUE,,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F41", formula: "=IF(FALSE,1,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F42", formula: "=IF(FALSE,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G1", formula: "=COUNTA(C1:C13)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G2", formula: "=COUNTA(C1:C7)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G3", formula: "=COUNTA(C8:C9)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G4", formula: "=COUNTA(C10:C11)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G5", formula: "=COUNTA(C12)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G6", formula: "=COUNTA(C13)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G7", formula: "=COUNTA(Z99)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G8", formula: "=COUNTA((Z99))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G9", formula: '=COUNTA(C1:C2,C8,C10,""," ",TRUE,FALSE,0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "G10", formula: "=COUNTA()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G11", formula: "=COUNTA( )" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G12", formula: "=COUNTA(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G13", formula: "=COUNTA(,,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G14", formula: "=COUNTA(1,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G15", formula: "=COUNTA(,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G16", formula: "=COUNTA(1,,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G17", formula: "=COUNTA(1,,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G18", formula: '=COUNTA(1,"a",""," ",TRUE,FALSE,0)' },
      { type: "cell.set", sheetId: "sheet-1", cell: "G19", formula: "=COUNTA(1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G20", formula: "=COUNTA(#N/A)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G21", formula: "=COUNTA(1/0,#VALUE!,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G22", formula: "=COUNTA(NoSuchSheet!A1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G23", formula: "=COUNTA(NoSuchSheet!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G24", formula: "=COUNTA(C14)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G25", formula: "=COUNTA(C1:C14)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G26", formula: "=COUNTA(1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G27", formula: "=COUNTA(1/0,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G28", formula: "=COUNTA(A1:XFE1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G29", formula: "=COUNTA(A1:Z99999)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G30", formula: "=COUNTA(1/0,A1:Z99999)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G31", formula: "=counta(Sheet2!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G32", formula: "=COUNTA(C1:C2)+5" },
      { type: "cell.set", sheetId: "sheet-1", cell: "G33", formula: '=IF(COUNTA(C8:C9),"has","empty")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "G34", formula: '=IF(COUNTA(C3),"has","empty")' },
      { type: "cell.set", sheetId: "sheet-1", cell: "G35", formula: '=COUNTA(C1:C2,IF("abc",1,2))' },
    ],
  });

  const c = applied.snapshot.state.sheets[0].cells;
  const expected = {
    F1: 1, F2: 2, F3: 2, F4: 2, F5: 1, F6: 1, F7: 1,
    F8: 1, F9: 1, F10: 1, F11: 2, F12: 2, F13: 2,
    F14: "#VALUE!", F15: "#VALUE!", F16: "#VALUE!", F17: "#VALUE!", F18: "#VALUE!", F19: "#VALUE!",
    F20: "#VALUE!", F21: "#VALUE!", F22: "#VALUE!",
    F23: "#VALUE!", F24: "#VALUE!", F25: 1, F26: 2, F27: "#VALUE!", F28: 2, F29: 2,
    F30: "#DIV/0!", F31: "#N/A", F32: "#VALUE!", F33: "#ERROR!", F34: "#ERROR!",
    F35: 1, F36: "#VALUE!", F37: "#VALUE!", F38: 15, F39: "#VALUE!",
    F40: 0, F41: 0, F42: false,
    G1: 11, G2: 7, G3: 0, G4: 2, G5: 1, G6: 1, G7: 0, G8: 0, G9: 8,
    G10: 0, G11: 0, G12: 2, G13: 3, G14: 2, G15: 2, G16: 3, G17: 3, G18: 7,
    G19: 1, G20: 1, G21: 3, G22: 1, G23: 1, G24: 1, G25: 12,
    G26: "#ERROR!", G27: "#ERROR!", G28: "#ERROR!", G29: "#LIMIT!", G30: "#LIMIT!",
    G31: 2, G32: 7, G33: "empty", G34: "has", G35: 3,
  };
  for (const [ref, exp] of Object.entries(expected)) {
    assert.equal(c[ref]?.computed, exp, `host cell ${ref}`);
  }
});

test("host Batch 30 parity: upstream 908223 IF arity/MissingArg semantics and sheet.* op guards", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 30 Parity",
  });
  const longName = "S".repeat(80);
  const applied = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "H1", formula: "=IF()" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H2", formula: "=IF( )" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H3", formula: "=IF(TRUE)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H4", formula: "=IF(1/0)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H5", formula: "=IF(1/0,1,2,3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H6", formula: "=IF(TRUE,1,2,3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H7", formula: "=IF(TRUE,1,2,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H8", formula: "=IF(TRUE,1,,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H9", formula: "=IF(TRUE,1,,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H10", formula: "=IF(TRUE,1/0,2,3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H11", formula: "=IF(,1,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H12", formula: "=IF(,1)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H13", formula: "=IF(,1,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H14", formula: "=IF(,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H15", formula: "=IF(,,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H16", formula: "=IF(TRUE,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H17", formula: "=IF(FALSE,)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H18", formula: "=IF(TRUE,,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H19", formula: "=IF(FALSE,,2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H20", formula: "=IF(1=1,5,IF(1=1))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H21", formula: "=IF(1=2,5,IF(1=1))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H22", formula: "=IF(1=1,5,IF())" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H23", formula: "=IF(1=2,5,IF())" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H24", formula: "=IF(1=1,5,IF(1=1,1,2,3))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H25", formula: "=IF(1=2,5,IF(1=1,1,2,3))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H26", formula: "=IF(1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H27", formula: "=IF(1+,2,3)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H28", formula: "=IF(TRUE,1,2,1+)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H29", formula: "=IF(1=1,5,IF(1=1,1+,2))" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H30", formula: "=COUNTA(IF())" },
      { type: "cell.set", sheetId: "sheet-1", cell: "H31", formula: "=SUM(IF())" },
      { type: "sheet.add", sheetId: "sheet-1", name: "Duplicate" },
      { type: "sheet.add", sheetId: "sheet-long", name: longName },
      { type: "sheet.add", sheetId: "sheet-extra", name: "Extra" },
      { type: "sheet.rename", sheetId: "Extra", name: "R".repeat(80) },
      { type: "sheet.delete", sheetId: "missing-sheet" },
      { type: "sheet.reorder", order: ["sheet-extra", "sheet-1"] },
    ],
  });

  const c = applied.snapshot.state.sheets.find((s) => s.id === "sheet-1").cells;
  const expected = {
    H1: "#VALUE!", H2: "#VALUE!", H3: "#VALUE!", H4: "#VALUE!", H5: "#VALUE!",
    H6: "#VALUE!", H7: "#VALUE!", H8: "#VALUE!", H9: "#VALUE!", H10: "#VALUE!",
    H11: 2, H12: false, H13: 0, H14: false, H15: 0, H16: 0, H17: false, H18: 0, H19: 2,
    H20: 5, H21: "#VALUE!", H22: 5, H23: "#VALUE!", H24: 5, H25: "#VALUE!",
    H26: "#ERROR!", H27: "#ERROR!", H28: "#ERROR!", H29: "#ERROR!",
    H30: 1, H31: "#VALUE!",
  };
  for (const [ref, exp] of Object.entries(expected)) {
    assert.equal(c[ref]?.computed, exp, `host cell ${ref}`);
  }

  const results = applied.results;
  const dupRes = results.find((r) => r.opType === "sheet.add" && r.reason === "duplicate_sheet");
  assert.equal(dupRes?.applied, false);
  const delMissing = results.find((r) => r.opType === "sheet.delete" && r.reason === "not_found");
  assert.equal(delMissing?.applied, false);
  assert.deepEqual(
    applied.snapshot.state.sheets.map((s) => s.id),
    ["sheet-extra", "sheet-1", "sheet-long"],
  );
  assert.equal(applied.snapshot.state.sheets.find((s) => s.id === "sheet-long")?.name.length, 64);
  assert.equal(applied.snapshot.state.sheets.find((s) => s.id === "sheet-extra")?.name.length, 64);
  assert.equal(applied.snapshot.state.activeSheetId, "sheet-1");

  const deleted = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.delete", sheetId: "sheet-long" }],
  });
  assert.equal(deleted.results[0].applied, true);
  assert.equal(deleted.results[0].sheetId, "sheet-long");

  assert.throws(() => host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.rename", sheetId: "sheet-1", name: "   " }],
  }));
  assert.throws(() => host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.reorder", order: "bad" }],
  }));
});

test("host Batch 31 parity: sheet.* re-evaluates cross-sheet formulas and cell.set LWW/sheetId", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 31 Parity",
  });

  const getS1 = (snap) => snap.state.sheets.find((s) => s.id === "sheet-1").cells;

  const init = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "sheet.add", sheetId: "sheet-2", name: "Sheet2" },
      { type: "cell.set", sheetId: "sheet-2", cell: "A1", value: 10 },
      { type: "cell.set", sheetId: "sheet-2", cell: "A2", value: 20 },
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=Sheet2!A1" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=SUM(Sheet2!A1:A2)" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=COUNTA(Sheet2!A1)" },
    ],
  });
  assert.equal(getS1(init.snapshot).B1.computed, 10);
  assert.equal(getS1(init.snapshot).B2.computed, 30);
  assert.equal(getS1(init.snapshot).B3.computed, 1);

  const renamedAway = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.rename", sheetId: "sheet-2", name: "Data" }],
  });
  assert.equal(getS1(renamedAway.snapshot).B1.computed, "#REF!");
  assert.equal(getS1(renamedAway.snapshot).B2.computed, "#REF!");
  assert.equal(getS1(renamedAway.snapshot).B3.computed, 1);

  const readded = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.add", sheetId: "sheet-3", name: "Sheet2" }],
  });
  assert.equal(getS1(readded.snapshot).B1.computed, 0);
  assert.equal(getS1(readded.snapshot).B2.computed, 0);
  assert.equal(getS1(readded.snapshot).B3.computed, 0);

  const filled = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-3", cell: "A1", value: 5 },
      { type: "cell.set", sheetId: "sheet-3", cell: "A2", value: 7 },
    ],
  });
  assert.equal(getS1(filled.snapshot).B1.computed, 5);
  assert.equal(getS1(filled.snapshot).B2.computed, 12);
  assert.equal(getS1(filled.snapshot).B3.computed, 1);

  const deleted = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.delete", sheetId: "sheet-3" }],
  });
  assert.equal(getS1(deleted.snapshot).B1.computed, "#REF!");
  assert.equal(getS1(deleted.snapshot).B2.computed, "#REF!");
  assert.equal(getS1(deleted.snapshot).B3.computed, 1);

  const renamedBack = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "sheet.rename", sheetId: "sheet-2", name: "Sheet2" }],
  });
  assert.equal(getS1(renamedBack.snapshot).B1.computed, 10);
  assert.equal(getS1(renamedBack.snapshot).B2.computed, 30);
  assert.equal(getS1(renamedBack.snapshot).B3.computed, 1);

  const lww = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "first", clock: 10, actorId: "a" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "stale-clock", clock: 5, actorId: "z" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "stale-actor", clock: 10, actorId: "0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "tie-win", clock: 10, actorId: "b" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "newer", clock: 12, actorId: "a" },
    ],
  });
  assert.equal(lww.results[0].applied, true);
  assert.equal(lww.results[0].sheetId, "sheet-1");
  assert.equal(lww.results[0].cell, "C1");
  assert.equal(lww.results[0].computed, "first");
  assert.deepEqual(lww.results[1], { opType: "cell.set", clock: 5, actorId: "z", applied: false, reason: "lww_stale" });
  assert.deepEqual(lww.results[2], { opType: "cell.set", clock: 10, actorId: "0", applied: false, reason: "lww_stale" });
  assert.equal(lww.results[3].applied, true);
  assert.equal(lww.results[3].sheetId, "sheet-1");
  assert.equal(lww.results[3].computed, "tie-win");
  assert.equal(lww.results[4].applied, true);
  assert.equal(lww.results[4].sheetId, "sheet-1");
  assert.equal(lww.results[4].computed, "newer");
  assert.equal(getS1(lww.snapshot).C1.value, "newer");
  assert.equal(getS1(lww.snapshot).C1._clock, 12);
  assert.equal(getS1(lww.snapshot).C1._actor, "a");
});

test("host Batch 32 parity: cell.style and cell.clear LWW stamp/guard, return fields, errors, and rollback", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const created = host.createSession({
    artifactType: "spreadsheet",
    title: "Batch 32 Parity",
  });
  assert.equal(created.lamportClock, 1);

  const getS1 = (snap) => snap.state.sheets.find((s) => s.id === "sheet-1").cells;

  // cell.style on empty cell stamps _clock/_actor, returns { sheetId, cell }, and blocks stale cell.set
  const styled = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.style", sheetId: "sheet-1", cell: " a1 ", style: { bold: true }, clock: 10, actorId: "a" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "stale-after-style", clock: 5, actorId: "b" },
    ],
  });
  assert.deepEqual(styled.results[0], { opType: "cell.style", clock: 10, actorId: "a", applied: true, sheetId: "sheet-1", cell: "A1" });
  assert.deepEqual(styled.results[1], { opType: "cell.set", clock: 5, actorId: "b", applied: false, reason: "lww_stale" });
  assert.deepEqual(getS1(styled.snapshot).A1, {
    value: null,
    formula: null,
    computed: null,
    style: { bold: true },
    _clock: 10,
    _actor: "a",
  });

  // Newer cell.set succeeds and preserves existing style
  const setNewer = host.applyOps({
    sessionId: created.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 42, clock: 15, actorId: "b" },
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=A1*2", clock: 16, actorId: "b" },
    ],
  });
  assert.deepEqual(getS1(setNewer.snapshot).A1.style, { bold: true });
  assert.equal(getS1(setNewer.snapshot).B1.computed, 84);

  // Host has no LWW guard on cell.style: lower clock still merges style and overwrites _clock/_actor
  const restyledLower = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "cell.style", sheetId: "sheet-1", cell: "A1", style: { italic: true }, clock: 5, actorId: "c" }],
  });
  assert.deepEqual(restyledLower.results[0], { opType: "cell.style", clock: 5, actorId: "c", applied: true, sheetId: "sheet-1", cell: "A1" });
  assert.deepEqual(getS1(restyledLower.snapshot).A1.style, { bold: true, italic: true });
  assert.equal(getS1(restyledLower.snapshot).A1._clock, 5);
  assert.equal(getS1(restyledLower.snapshot).A1._actor, "c");

  // Default direct-host actorId is "anonymous"
  const anon = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "cell.style", sheetId: "sheet-1", cell: "C1", style: { bold: true } }],
  });
  assert.equal(anon.results[0].actorId, "anonymous");
  assert.equal(getS1(anon.snapshot).C1._actor, "anonymous");

  // Invalid cell.style throws ERR_INVALID_OP and rolls back mid-batch mutation
  for (const badOp of [
    { type: "cell.style", sheetId: "sheet-1", cell: "NOT_A_CELL", style: { bold: true } },
    { type: "cell.style", sheetId: "sheet-1", cell: "A1", style: null },
    { type: "cell.style", sheetId: "sheet-1", cell: "A1", style: "bold" },
    { type: "cell.style", sheetId: "sheet-1", cell: "A1" },
  ]) {
    assert.throws(
      () => host.applyOps({
        sessionId: created.sessionId,
        ops: [
          { type: "cell.set", sheetId: "sheet-1", cell: "D1", value: "rollback-me", clock: 50, actorId: "z" },
          badOp,
        ],
      }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === "cell.style requires valid cell and style object.",
    );
    assert.equal(getS1(host.getSession(created.sessionId)).D1, undefined);
  }

  // Invalid cell.clear throws ERR_INVALID_OP and rolls back mid-batch mutation
  assert.throws(
    () => host.applyOps({
      sessionId: created.sessionId,
      ops: [
        { type: "cell.set", sheetId: "sheet-1", cell: "D1", value: "rollback-me", clock: 50, actorId: "z" },
        { type: "cell.clear", sheetId: "sheet-1", cell: "NOT_A_CELL" },
      ],
    }),
    (err) => err && err.code === "ERR_INVALID_OP" && err.message === "Invalid cell reference: NOT_A_CELL",
  );
  assert.equal(getS1(host.getSession(created.sessionId)).D1, undefined);

  // cell.clear has no LWW guard, returns { sheetId, cell }, deletes cell, and re-evaluates formulas
  const cleared = host.applyOps({
    sessionId: created.sessionId,
    ops: [{ type: "cell.clear", sheetId: "sheet-1", cell: " a1 ", clock: 1, actorId: "a" }],
  });
  assert.deepEqual(cleared.results[0], { opType: "cell.clear", clock: 1, actorId: "a", applied: true, sheetId: "sheet-1", cell: "A1" });
  assert.equal(getS1(cleared.snapshot).A1, undefined);
  assert.equal(getS1(cleared.snapshot).B1.computed, 0);
});

test("host Batch 33 parity: createInitialDocumentState, cell.set error, chart.*/object.*, sheet.* codes, and unsupported row/col/merge ops", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  // 1. createInitialDocumentState: empty sheets -> [Sheet1]
  const emptyInit = host.createSession({
    artifactType: "spreadsheet",
    initialState: { sheets: [] },
  });
  assert.deepEqual(emptyInit.state, {
    activeSheetId: "sheet-1",
    sheets: [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }],
  });

  // 2. createInitialDocumentState: defaults, trimming, optional fields, activeSheetId, formula eval
  const partialInit = host.createSession({
    artifactType: "spreadsheet",
    initialState: {
      activeSheetId: "sheet-2",
      sheets: [
        {
          id: "  s1  ",
          name: "   ",
          cells: null,
          charts: null,
          objects: null,
          columnWidths: { A: 120 },
          rowHeights: { 1: 24 },
          mergedCells: ["A1:B1"],
          freeze: { rows: 1 },
        },
        {
          cells: { A1: { value: null, formula: "=1+2" } },
        },
      ],
    },
  });
  assert.equal(partialInit.state.activeSheetId, "s1");
  assert.deepEqual(partialInit.state.sheets[0], {
    id: "s1",
    name: "Sheet1",
    cells: {},
    charts: [],
    objects: [],
    columnWidths: { A: 120 },
    rowHeights: { 1: 24 },
    mergedCells: ["A1:B1"],
    freeze: { rows: 1 },
  });
  assert.equal(partialInit.state.sheets[1].id, "sheet-2");
  assert.equal(partialInit.state.sheets[1].name, "Sheet2");
  assert.deepEqual(partialInit.state.sheets[1].charts, []);
  assert.deepEqual(partialInit.state.sheets[1].objects, []);
  assert.equal(partialInit.state.sheets[1].cells.A1.computed, 3);

  // 3. cell.set invalid ref throws ERR_INVALID_OP with canonical message and rolls back
  for (const badRef of ["NOT_A_CELL", ""]) {
    assert.throws(
      () => host.applyOps({
        sessionId: emptyInit.sessionId,
        ops: [
          { type: "cell.set", sheetId: "sheet-1", cell: "Z1", value: "rollback", clock: 5, actorId: "a" },
          { type: "cell.set", sheetId: "sheet-1", cell: badRef, value: 1 },
        ],
      }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === `Invalid cell reference: ${badRef}`,
    );
    assert.equal(host.getSession(emptyInit.sessionId).state.sheets[0].cells.Z1, undefined);
  }

  // 4. chart.upsert / chart.delete validation, normalization, defaults, _clock/_actor, and sourceAnchor preservation
  for (const badChartOp of [
    { type: "chart.upsert", sheetId: "sheet-1" },
    { type: "chart.upsert", sheetId: "sheet-1", chart: null },
    { type: "chart.upsert", sheetId: "sheet-1", chart: "bad" },
  ]) {
    assert.throws(
      () => host.applyOps({ sessionId: emptyInit.sessionId, ops: [badChartOp] }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === "chart.upsert requires a chart definition.",
    );
  }
  assert.throws(
    () => host.applyOps({
      sessionId: emptyInit.sessionId,
      ops: [{ type: "chart.upsert", sheetId: "sheet-1", chart: { type: "radar" } }],
    }),
    (err) => err && err.code === "ERR_INVALID_OP"
      && err.message === "Unsupported chart type 'radar'. Supported: bar, line, pie, area, scatter, histogram, waterfall, funnel, treemap, combo",
  );
  const anchorChart = { kind: "twoCellAnchor", position: { x: 10, y: 20, width: 300, height: 200 } };
  const anchored = host.createSession({
    artifactType: "spreadsheet",
    initialState: {
      sheets: [{
        id: "sheet-1",
        name: "Sheet1",
        cells: {},
        charts: [{ id: "c-1", type: "bar", title: "Orig", dataRange: "A1:B2", series: [], position: { x: 10, y: 20, width: 300, height: 200 }, options: {}, sourceAnchor: anchorChart }],
        objects: [{ id: "o-1", kind: "textbox", text: "Orig", position: { x: 1, y: 2, width: 100, height: 40 }, sourceAnchor: anchorChart }],
      }],
    },
  });
  const longTitle = "T".repeat(220);
  const chartUpsert = host.applyOps({
    sessionId: anchored.sessionId,
    ops: [{ type: "chart.upsert", sheetId: "sheet-1", chart: { id: "c-1", type: "  LINE ", title: longTitle, dataRange: "  A1:B5  ", options: { legend: true } }, clock: 20, actorId: "a" }],
  });
  assert.deepEqual(chartUpsert.results[0], { opType: "chart.upsert", clock: 20, actorId: "a", applied: true, sheetId: "sheet-1", chartId: "c-1" });
  assert.deepEqual(chartUpsert.snapshot.state.sheets[0].charts[0], {
    id: "c-1",
    type: "line",
    title: "T".repeat(200),
    dataRange: "A1:B5",
    series: [],
    position: { x: 0, y: 0, width: 480, height: 300 },
    options: { legend: true },
    _clock: 20,
    _actor: "a",
    sourceAnchor: anchorChart,
  });
  const chartDel = host.applyOps({
    sessionId: anchored.sessionId,
    ops: [
      { type: "chart.delete", sheetId: "sheet-1", chartId: "missing", clock: 21, actorId: "a" },
      { type: "chart.delete", sheetId: "sheet-1", chartId: "c-1", clock: 22, actorId: "a" },
    ],
  });
  assert.equal(chartDel.results[0].applied, false);
  assert.equal(chartDel.results[1].applied, true);

  // 5. object.upsert / object.delete validation, kind-specific fields, defaults, _clock/_actor, and sourceAnchor preservation
  assert.throws(
    () => host.applyOps({ sessionId: anchored.sessionId, ops: [{ type: "object.upsert", sheetId: "sheet-1", object: null }] }),
    (err) => err && err.code === "ERR_INVALID_OP" && err.message === "object.upsert requires an object payload.",
  );
  assert.throws(
    () => host.applyOps({ sessionId: anchored.sessionId, ops: [{ type: "object.upsert", sheetId: "sheet-1", object: { kind: "shape" } }] }),
    (err) => err && err.code === "ERR_INVALID_OP" && err.message === "Unsupported spreadsheet object kind: shape",
  );
  const objUpsert = host.applyOps({
    sessionId: anchored.sessionId,
    ops: [
      { type: "object.upsert", sheetId: "sheet-1", object: { id: "o-1", kind: " TEXTBOX ", text: "Updated" }, clock: 23, actorId: "b" },
      { type: "object.upsert", sheetId: "sheet-1", object: { id: "o-2", kind: "checkbox", label: "Done", checked: 1, linkedCell: 42 }, clock: 24, actorId: "b" },
      { type: "object.upsert", sheetId: "sheet-1", object: { id: "o-3", kind: "image", src: "https://example.com/a.png" }, clock: 25, actorId: "b" },
    ],
  });
  assert.deepEqual(objUpsert.results[0], { opType: "object.upsert", clock: 23, actorId: "b", applied: true, sheetId: "sheet-1", objectId: "o-1" });
  assert.deepEqual(objUpsert.snapshot.state.sheets[0].objects[0], {
    id: "o-1", kind: "textbox", text: "Updated", position: { x: 0, y: 0, width: 160, height: 48 }, _clock: 23, _actor: "b", sourceAnchor: anchorChart,
  });
  assert.deepEqual(objUpsert.snapshot.state.sheets[0].objects[1], {
    id: "o-2", kind: "checkbox", label: "Done", checked: true, linkedCell: null, position: { x: 0, y: 0, width: 160, height: 48 }, _clock: 24, _actor: "b",
  });
  assert.deepEqual(objUpsert.snapshot.state.sheets[0].objects[2], {
    id: "o-3", kind: "image", src: "https://example.com/a.png", alt: "", position: { x: 0, y: 0, width: 160, height: 48 }, _clock: 25, _actor: "b",
  });
  const objDel = host.applyOps({
    sessionId: anchored.sessionId,
    ops: [
      { type: "object.delete", sheetId: "sheet-1", objectId: "missing", clock: 26, actorId: "b" },
      { type: "object.delete", sheetId: "sheet-1", objectId: "o-1", clock: 27, actorId: "b" },
    ],
  });
  assert.equal(objDel.results[0].applied, false);
  assert.equal(objDel.results[1].applied, true);

  // 6. row.*, col.*, merge.* unsupported on host with ERR_INVALID_OP and rollback
  for (const opType of ["row.insert", "row.delete", "col.insert", "col.delete", "merge.cells"]) {
    assert.throws(
      () => host.applyOps({
        sessionId: emptyInit.sessionId,
        ops: [
          { type: "cell.set", sheetId: "sheet-1", cell: "Z1", value: "rollback", clock: 30, actorId: "a" },
          { type: opType, sheetId: "sheet-1" },
        ],
      }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === `Unsupported spreadsheet op: ${opType}`,
    );
    assert.equal(host.getSession(emptyInit.sessionId).state.sheets[0].cells.Z1, undefined);
  }

  // 7. sheet.* error codes
  for (const [op, msg] of [
    [{ type: "sheet.rename", sheetId: "sheet-1", name: "   " }, "Sheet name is required."],
    [{ type: "sheet.delete", sheetId: "sheet-1" }, "Workbook must retain at least one sheet."],
    [{ type: "sheet.reorder", order: "bad" }, "sheet.reorder requires an order array."],
  ]) {
    assert.throws(
      () => host.applyOps({ sessionId: emptyInit.sessionId, ops: [op] }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === msg,
    );
  }
});

test("Batch 34 W6: applyOps input guards, cell.set whitespace/padded formula edges, and presentation init/op parity", () => {
  const host = createArtifactSessionHost();

  // 1. applyOps input validation + rollback
  const wb = host.createSession({ artifactType: "spreadsheet", title: "Guards" });
  for (const badOps of [[], null, undefined, "not-an-array"]) {
    assert.throws(
      () => host.applyOps({ sessionId: wb.sessionId, ops: badOps }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === "applyOps requires a non-empty ops array.",
    );
  }
  for (const badOp of [null, undefined, "str", 42, {}, { type: 123 }]) {
    assert.throws(
      () => host.applyOps({
        sessionId: wb.sessionId,
        ops: [
          { type: "cell.set", sheetId: "sheet-1", cell: "Z9", value: "rollback", clock: 1, actorId: "a" },
          badOp,
        ],
      }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === "Each CRDT operation must be an object with a string type.",
    );
    assert.equal(host.getSession(wb.sessionId).state.sheets[0].cells.Z9, undefined);
  }

  // 2. cell.set whitespace-only op.formula and padded-formula op.value edge cases
  const edgeRes = host.applyOps({
    sessionId: wb.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", formula: "   ", value: "hello", clock: 10, actorId: "a" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", formula: "   ", value: " =1+2 ", clock: 11, actorId: "a" },
      { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: " =1+2 ", clock: 12, actorId: "a" },
    ],
  });
  const cells = edgeRes.snapshot.state.sheets[0].cells;
  assert.deepEqual(
    { value: cells.A1.value, formula: cells.A1.formula, computed: cells.A1.computed },
    { value: "hello", formula: null, computed: "hello" },
  );
  assert.deepEqual(
    { value: cells.A2.value, formula: cells.A2.formula, computed: cells.A2.computed },
    { value: null, formula: "=1+2", computed: 3 },
  );
  assert.deepEqual(
    { value: cells.A3.value, formula: cells.A3.formula, computed: cells.A3.computed },
    { value: null, formula: "=1+2", computed: 3 },
  );

  // 3. Presentation initial state normalization
  const emptyPres = host.createSession({ artifactType: "presentation", initialState: { slides: [] } });
  assert.deepEqual(emptyPres.state, {
    slides: [{ id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" }],
    activeSlideId: "slide-1",
    aspectRatio: "16:9",
  });
  const partialPres = host.createSession({
    artifactType: "presentation",
    initialState: {
      aspectRatio: 42,
      slides: [
        { id: "   ", background: "url(javascript:alert(1))", elements: "bad", speakerNotes: 99 },
        { id: " s2 ", background: "#0f172a", elements: [], speakerNotes: "Keep" },
      ],
    },
  });
  assert.deepEqual(partialPres.state, {
    slides: [
      { id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" },
      { id: "s2", background: "#0f172a", elements: [], speakerNotes: "Keep" },
    ],
    activeSlideId: "slide-1",
    aspectRatio: "16:9",
  });

  // 4. Presentation slide.* & element.* ops
  const addRes = host.applyOps({
    sessionId: emptyPres.sessionId,
    ops: [
      { type: "slide.add", slideId: "slide-2", index: 1.5, background: "url(javascript:x)", speakerNotes: "N2", clock: 10, actorId: "a" },
      { type: "slide.add", slideId: "slide-2", clock: 11, actorId: "a" },
      { type: "slide.add", slideId: "slide-3", index: 0, background: "#112233", clock: 12, actorId: "a" },
    ],
  });
  assert.deepEqual(addRes.results[0], { opType: "slide.add", clock: 10, actorId: "a", applied: true, slideId: "slide-2", index: 1 });
  assert.deepEqual(addRes.results[1], { opType: "slide.add", clock: 11, actorId: "a", applied: false, reason: "duplicate_slide" });
  assert.deepEqual(addRes.results[2], { opType: "slide.add", clock: 12, actorId: "a", applied: true, slideId: "slide-3", index: 0 });
  assert.equal(addRes.snapshot.state.activeSlideId, "slide-1");
  assert.deepEqual(addRes.snapshot.state.slides.map((s) => s.id), ["slide-3", "slide-1", "slide-2"]);
  assert.equal(addRes.snapshot.state.slides[2].background, "#ffffff");

  assert.throws(
    () => host.applyOps({ sessionId: emptyPres.sessionId, ops: [{ type: "slide.reorder", order: "bad" }] }),
    (err) => err && err.code === "ERR_INVALID_OP" && err.message === "slide.reorder requires an order array.",
  );
  const reorderRes = host.applyOps({
    sessionId: emptyPres.sessionId,
    ops: [{ type: "slide.reorder", order: ["slide-2", 999], clock: 13, actorId: "a" }],
  });
  assert.deepEqual(reorderRes.results[0], { opType: "slide.reorder", clock: 13, actorId: "a", applied: true });
  assert.deepEqual(reorderRes.snapshot.state.slides.map((s) => s.id), ["slide-2", "slide-3", "slide-1"]);

  const notesBgRes = host.applyOps({
    sessionId: emptyPres.sessionId,
    ops: [
      { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "Fresh", clock: 20, actorId: "b" },
      { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "Stale", clock: 19, actorId: "z" },
      { type: "slide.updateBackground", slideId: "slide-1", background: "#abcdef", clock: 21, actorId: "b" },
    ],
  });
  assert.deepEqual(notesBgRes.results[0], { opType: "slide.setSpeakerNotes", clock: 20, actorId: "b", applied: true, slideId: "slide-1" });
  assert.deepEqual(notesBgRes.results[1], { opType: "slide.setSpeakerNotes", clock: 19, actorId: "z", applied: false, reason: "lww_stale" });
  assert.deepEqual(notesBgRes.results[2], { opType: "slide.updateBackground", clock: 21, actorId: "b", applied: true, slideId: "slide-1" });
  const slide1After = notesBgRes.snapshot.state.slides.find((s) => s.id === "slide-1");
  assert.equal(slide1After.speakerNotes, "Fresh");
  assert.equal(slide1After._notesClock, 20);
  assert.equal(slide1After._notesActor, "b");
  assert.equal(slide1After.background, "#abcdef");

  const delRes = host.applyOps({
    sessionId: emptyPres.sessionId,
    ops: [
      { type: "slide.delete", slideId: "missing", clock: 22, actorId: "b" },
      { type: "slide.delete", slideId: "slide-1", clock: 23, actorId: "b" },
    ],
  });
  assert.deepEqual(delRes.results[0], { opType: "slide.delete", clock: 22, actorId: "b", applied: false, reason: "not_found" });
  assert.deepEqual(delRes.results[1], { opType: "slide.delete", clock: 23, actorId: "b", applied: true, slideId: "slide-1" });
  assert.equal(delRes.snapshot.state.activeSlideId, "slide-2");

  // Single-slide delete guard
  const oneSlide = host.createSession({ artifactType: "presentation", initialState: { slides: [{ id: "only" }] } });
  assert.throws(
    () => host.applyOps({ sessionId: oneSlide.sessionId, ops: [{ type: "slide.delete", slideId: "only" }] }),
    (err) => err && err.code === "ERR_INVALID_OP" && err.message === "Presentation must retain at least one slide.",
  );

  // element.upsert & element.delete
  for (const [elOp, expectedMsg] of [
    [{ type: "element.upsert", slideId: "slide-2", element: null }, "element.upsert requires slideId and element payload."],
    [{ type: "element.upsert", slideId: "slide-2", element: { kind: "video" } }, "Unsupported slide element kind: video"],
    [{ type: "element.upsert", slideId: "slide-2", element: { kind: "chart", chartType: "radar" } }, "Unsupported chart type: radar"],
    [{ type: "element.upsert", slideId: "slide-2", element: { kind: "image", crop: { topLeft: 2 } } }, "Invalid presentation crop.topLeft value (expected 0..1)."],
    [{ type: "element.upsert", slideId: "slide-2", element: { kind: "shape", border: { style: "groove" } } }, "Unsupported border style: groove"],
    [{ type: "element.upsert", slideId: "slide-2", element: { kind: "shape", border: { style: "solid", width: 80 } } }, "Border width must be between 0 and 64."],
    [{ type: "slide.unknown", slideId: "slide-2" }, "Unsupported presentation op: slide.unknown"],
  ]) {
    assert.throws(
      () => host.applyOps({ sessionId: emptyPres.sessionId, ops: [elOp] }),
      (err) => err && err.code === "ERR_INVALID_OP" && err.message === expectedMsg,
    );
  }
  const elRes = host.applyOps({
    sessionId: emptyPres.sessionId,
    ops: [
      {
        type: "element.upsert",
        slideId: "slide-2",
        element: { id: "e1", kind: " IMAGE ", crop: { topLeft: 0.25 }, border: { style: " DASHED ", color: " #123456 " } },
        clock: 30,
        actorId: "b",
      },
      {
        type: "element.upsert",
        slideId: "slide-2",
        element: { id: "e1", kind: "image", text: "stale" },
        clock: 29,
        actorId: "z",
      },
      {
        type: "element.upsert",
        slideId: "slide-2",
        element: { id: "e2", kind: "shape", crop: "bad", border: "bad" },
        clock: 31,
        actorId: "b",
      },
    ],
  });
  assert.deepEqual(elRes.results[0], { opType: "element.upsert", clock: 30, actorId: "b", applied: true, slideId: "slide-2", elementId: "e1" });
  assert.deepEqual(elRes.results[1], { opType: "element.upsert", clock: 29, actorId: "z", applied: false, reason: "lww_stale" });
  assert.deepEqual(elRes.snapshot.state.slides[0].elements[0], {
    id: "e1",
    kind: "image",
    x: 0,
    y: 0,
    width: 320,
    height: 180,
    crop: { topLeft: 0.25 },
    border: { style: "dashed", color: "#123456", width: 1 },
    _clock: 30,
    _actor: "b",
  });
  assert.deepEqual(elRes.snapshot.state.slides[0].elements[1], {
    id: "e2",
    kind: "shape",
    x: 0,
    y: 0,
    width: 320,
    height: 180,
    crop: "bad",
    border: "bad",
    _clock: 31,
    _actor: "b",
  });
  const elDelRes = host.applyOps({
    sessionId: emptyPres.sessionId,
    ops: [
      { type: "element.delete", slideId: "slide-2", elementId: "missing", clock: 32, actorId: "b" },
      { type: "element.delete", slideId: "slide-2", elementId: "e2", clock: 33, actorId: "b" },
    ],
  });
  assert.equal(elDelRes.results[0].applied, false);
  assert.equal(elDelRes.results[1].applied, true);
});

test("annotation.* ops and write-limit budgets work with atomic rollback and paused syncState", () => {
  const pausedEvents = [];
  const host = createArtifactSessionHost();
  const unsubscribe = host.onEvent((evt) => {
    if (evt.event === "session.paused") pausedEvents.push(evt);
  });

  // 1. Default limits match client defaults
  const defaultSession = host.createSession({ artifactType: "spreadsheet" });
  assert.equal(defaultSession.limits.maxOps, 50_000);
  assert.equal(defaultSession.limits.maxBytes, 16 * 1024 * 1024);
  assert.ok(defaultSession.limits.estimatedBytes > 0);

  // 2. annotation.add / annotation.resolve + rollback
  const annRes = host.applyOps({
    sessionId: defaultSession.sessionId,
    actorId: "reviewer",
    ops: [
      { type: "annotation.add", id: "ann-1", target: "sheet-1!A1", comment: "Check total", author: "alice", clock: 10 },
      { type: "annotation.add", id: "   ", target: 42, comment: null, clock: 11 },
      { type: "annotation.resolve", id: "missing-ann", clock: 12 },
      { type: "annotation.resolve", id: "ann-1", clock: 13 },
      { type: "annotation.resolve", id: "ann-1", resolved: false, clock: 14 },
    ],
  });
  assert.equal(annRes.results[0].applied, true);
  assert.equal(annRes.results[0].annotationId, "ann-1");
  assert.match(annRes.results[1].annotationId, /^ann-[0-9a-f]{8}$/);
  assert.equal(annRes.results[2].applied, false);
  assert.equal(annRes.results[3].applied, true);
  assert.equal(annRes.results[4].applied, true);
  assert.equal(annRes.snapshot.annotations.length, 2);
  assert.deepEqual(
    {
      id: annRes.snapshot.annotations[0].id,
      target: annRes.snapshot.annotations[0].target,
      comment: annRes.snapshot.annotations[0].comment,
      author: annRes.snapshot.annotations[0].author,
      resolved: annRes.snapshot.annotations[0].resolved,
      _clock: annRes.snapshot.annotations[0]._clock,
    },
    { id: "ann-1", target: "sheet-1!A1", comment: "Check total", author: "alice", resolved: false, _clock: 10 },
  );
  assert.deepEqual(
    {
      target: annRes.snapshot.annotations[1].target,
      comment: annRes.snapshot.annotations[1].comment,
      author: annRes.snapshot.annotations[1].author,
      resolved: annRes.snapshot.annotations[1].resolved,
      _clock: annRes.snapshot.annotations[1]._clock,
    },
    { target: "", comment: "", author: "reviewer", resolved: false, _clock: 11 },
  );

  // Mid-batch invalid op rolls back annotations
  assert.throws(
    () => host.applyOps({
      sessionId: defaultSession.sessionId,
      ops: [
        { type: "annotation.add", id: "ann-rollback", target: "A2", comment: "Should vanish" },
        { type: "unknown.op" },
      ],
    }),
    (err) => err && err.code === "ERR_INVALID_OP",
  );
  assert.equal(host.getSession(defaultSession.sessionId).annotations.length, 2);

  // 3. maxOps budget pauses session and rejects subsequent edits
  const opLimited = host.createSession({ artifactType: "spreadsheet", sessionMaxOps: 2 });
  host.applyOps({
    sessionId: opLimited.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 1 },
      { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: 2 },
    ],
  });
  assert.throws(
    () => host.applyOps({
      sessionId: opLimited.sessionId,
      ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A3", value: 3 }],
    }),
    (err) => err && err.code === "ERR_WRITE_LIMIT_EXCEEDED" && err.message === "Session exceeded maximum operation budget (2).",
  );
  const pausedOpSnap = host.getSession(opLimited.sessionId);
  assert.equal(pausedOpSnap.paused, true);
  assert.equal(pausedOpSnap.syncState, "paused");
  assert.equal(pausedOpSnap.state.sheets[0].cells.A3, undefined);
  assert.equal(pausedEvents.length, 1);
  assert.equal(pausedEvents[0].sessionId, opLimited.sessionId);
  // retrySync and markSaved preserve paused syncState
  assert.equal(host.retrySync({ sessionId: opLimited.sessionId }).syncState, "paused");
  assert.equal(host.markSaved({ sessionId: opLimited.sessionId }).syncState, "paused");
  assert.throws(
    () => host.applyOps({
      sessionId: opLimited.sessionId,
      ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A4", value: 4 }],
    }),
    (err) => err && err.code === "ERR_WRITE_LIMIT_EXCEEDED",
  );

  // 4. maxBytes budget rolls back state, pauses session, and emits session.paused
  const byteLimited = host.createSession({ artifactType: "spreadsheet", sessionMaxBytes: 1024 });
  assert.throws(
    () => host.applyOps({
      sessionId: byteLimited.sessionId,
      ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "x".repeat(1200) }],
    }),
    (err) => err && err.code === "ERR_WRITE_LIMIT_EXCEEDED" && err.message === "Session exceeded maximum byte budget (1024 bytes).",
  );
  const pausedByteSnap = host.getSession(byteLimited.sessionId);
  assert.equal(pausedByteSnap.paused, true);
  assert.equal(pausedByteSnap.syncState, "paused");
  assert.equal(pausedByteSnap.state.sheets[0].cells.A1, undefined);
  assert.equal(pausedByteSnap.limits.opCount, 0);
  assert.equal(pausedEvents.length, 2);
  unsubscribe();
});
