// @vitest-environment jsdom
import { createRequire } from "node:module";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  artifactSessionClient,
  base64ToBytes,
  buildInitialSpreadsheetFromCsv,
  buildPptxBytesFromState,
  buildXlsxBytesFromState,
  bytesToBase64,
  clearPersistedArtifactFilesForTests,
  evaluateWorkbookFormulas,
  getDelimitedLayoutRowsForTests,
  parseCellRef,
  parsePptxBytesToState,
  parseXlsxBytesToState,
} from "./artifact-session-client";
import type { ArtifactSessionEvent, PresentationArtifactState, SpreadsheetArtifactState } from "../desktop/runtime";

it.each(["xlsx", "pptx"] as const)("reads a host-compressed %s when the stream waits for a reader", async (format) => {
  const { createArtifactSessionHost } = createRequire(import.meta.url)("../../../desktop/artifact-session-host.js");
  const host = createArtifactSessionHost();
  try {
    const { sessionId } = host.createSession(format === "xlsx" ? {
      artifactType: "spreadsheet",
      initialState: { sheets: [{ name: "Data", cells: { A1: { value: 11 } } }] },
    } : {
      artifactType: "presentation",
      initialState: { slides: [{ elements: [], speakerNotes: "Slide check" }] },
    });
    const bytes = base64ToBytes(host.exportSession({ sessionId, format }).dataBase64);
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint16(8, true)).toBe(8);

    // Node buffers small inflations. A zero high water mark reproduces Chromium's backpressure.
    vi.stubGlobal("DecompressionStream", class extends TransformStream<Uint8Array, Uint8Array> {
      constructor(algorithm: string) {
        super({ transform(chunk, out) { out.enqueue(inflateRawSync(chunk)); } }, {}, { highWaterMark: 0 });
        expect(algorithm).toBe("deflate-raw");
      }
    });
    if (format === "xlsx") {
      expect((await parseXlsxBytesToState(bytes)).sheets[0].cells.A1.value).toBe(11);
    } else {
      expect((await parsePptxBytesToState(bytes)).slides[0].speakerNotes).toBe("Slide check");
    }
  } finally {
    vi.unstubAllGlobals();
    await host.dispose();
  }
});

describe("workbook cell targets without a desktop bridge", () => {
  async function createWorkbook() {
    return artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      initialState: {
        sheets: [
          { id: "orders-tab", name: "Orders", value: 11 },
          { id: "budget-tab", name: "Budget", value: 22 },
          { id: "inventory-tab", name: "Inventory", value: 33 },
        ].map(({ id, name, value }) => ({ id, name, cells: { A1: { value }, B1: { formula: "=A1" } } })),
      },
    });
  }

  it.each([
    { type: "cell.set", value: 99 },
    { type: "cell.clear" },
    { type: "cell.style", style: { bold: true } },
  ])("rejects a deleted sheet ID for $type without mutating a different sheet", async (mutation) => {
    const { mode, snapshot: { sessionId } } = await createWorkbook();
    const initial = (await artifactSessionClient.get<SpreadsheetArtifactState>(sessionId))!;
    const patches: ArtifactSessionEvent[] = [];
    const unsubscribe = artifactSessionClient.onEvent((event) => {
      if (event.sessionId === sessionId && event.event === "session.patched") patches.push(event);
    });
    const apply = (...ops: Array<{ type: string } & Record<string, unknown>>) =>
      artifactSessionClient.applyOps<SpreadsheetArtifactState>(sessionId, ops);
    const remove = { type: "sheet.delete", sheetId: "budget-tab" };
    const edit = { ...mutation, cell: "A1", sheetId: "budget-tab" };
    const assertRejected = async (before: typeof initial, ...ops: Parameters<typeof apply>) => {
      const patchCount = patches.length;
      await expect(apply(...ops)).rejects.toMatchObject({ code: "ERR_SHEET_NOT_FOUND" });
      expect(await artifactSessionClient.get(sessionId)).toEqual(before);
      expect(patches).toHaveLength(patchCount);
    };

    try {
      expect(mode).toBe("local-browser");
      await assertRejected(initial, remove, edit);
      const removed = (await apply(remove)).snapshot;
      await assertRejected(removed, edit);
      const renamed = (await apply({ type: "sheet.rename", sheetId: "orders-tab", name: "budget-tab" })).snapshot;
      await assertRejected(renamed, edit);
      await assertRejected(renamed, { ...edit, sheetId: undefined, sheetName: "Budget" });
      await assertRejected(renamed, { ...edit, sheetName: "budget-tab" });
    } finally {
      unsubscribe();
      await artifactSessionClient.close(sessionId);
    }
  });

  it.each([
    { first: "sheet-2", second: "Budget", ref: "SHEET-2", reordered: [11, 15] },
    { first: "Orders", second: "ORDERS", ref: "orders", reordered: [24, 32] },
    { first: "Straße", second: "STRASSE", ref: "strasse", reordered: [24, 32] },
  ])("formula references use the first matching worksheet name for $first and $second", async ({ first, second, ref, reordered }) => {
    const { snapshot: { sessionId, state } } = await artifactSessionClient.create<SpreadsheetArtifactState>({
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
    try {
      const values = (wb: SpreadsheetArtifactState) => ["A1", "B1", "C1"].map((cell) => wb.sheets[2].cells[cell].computed);
      expect(values(state)).toEqual([11, 15, "#REF!"]);
      const { snapshot } = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(sessionId, [
        { type: "cell.set", sheetId: "sheet-2", cell: "A1", value: 24 },
        { type: "sheet.reorder", order: ["sheet-2", "sheet-1", "sheet-3"] },
      ]);
      expect(snapshot.state.sheets.slice(0, 2).map((s) => s.cells.A1.value)).toEqual([24, 11]);
      const expected = [...reordered, "#REF!"];
      expect(values(snapshot.state)).toEqual(expected);
      const csv = () => artifactSessionClient.exportSession(sessionId, "csv", "sheet-3");
      const before = await csv();
      const xlsx = await artifactSessionClient.exportSession(sessionId, "xlsx");
      expect(new TextDecoder().decode(base64ToBytes(before.dataBase64))).toBe(expected.join(",") + "\n");
      expect(await csv()).toEqual(before);
      expect(values(await parseXlsxBytesToState(base64ToBytes(xlsx.dataBase64)))).toEqual(expected);
    } finally {
      await artifactSessionClient.close(sessionId);
    }
  });

  it("distinguishes IDs from names and uses the active sheet at execution time", async () => {
    const { snapshot: { sessionId } } = await createWorkbook();
    try {
      const apply = (...ops: Array<{ type: string } & Record<string, unknown>>) =>
        artifactSessionClient.applyOps<SpreadsheetArtifactState>(sessionId, ops);
      const edited = await apply(
        { type: "sheet.rename", sheetId: "orders-tab", name: "budget-tab" },
        { type: "cell.set", sheetId: "budget-tab", cell: "A1", value: 24 },
        { type: "cell.style", sheetName: "budget-tab", cell: "A1", style: { bold: true } },
        { type: "cell.set", sheetName: "Inventory", cell: "A1", value: 34 },
        { type: "sheet.reorder", order: ["inventory-tab", "orders-tab", "budget-tab"] },
        { type: "cell.set", cell: "A2", value: 12 },
      );
      expect(edited.results.map(({ sheetId }) => sheetId)).toEqual([
        "orders-tab", "budget-tab", "orders-tab", "inventory-tab", undefined, "orders-tab",
      ]);
      const [inventory, orders, budget] = edited.snapshot.state.sheets;
      expect(edited.snapshot.state.activeSheetId).toBe(orders.id);
      expect(inventory.cells.B1.computed).toBe(34);
      expect(inventory.cells.A2).toBeUndefined();
      expect(orders.cells.A1.style?.bold).toBe(true);
      expect(orders.cells.A2.value).toBe(12);
      expect(orders.cells.B1.computed).toBe(11);
      expect(budget.cells.B1.computed).toBe(24);

      const replaced = await apply(
        { type: "sheet.delete", sheetId: "orders-tab" },
        { type: "cell.clear", cell: "A1" },
        { type: "cell.style", cell: "B1", style: { bold: true } },
        { type: "sheet.delete", sheetId: "budget-tab" },
        { type: "sheet.add", sheetId: "budget-tab", name: "Replacement" },
        { type: "cell.set", sheetId: "budget-tab", cell: "A1", value: 77 },
        { type: "cell.set", sheetId: "budget-tab", cell: "B1", formula: "=A1" },
      );
      expect(replaced.results.map(({ sheetId }) => sheetId)).toEqual([
        "orders-tab", "inventory-tab", "inventory-tab", "budget-tab", "budget-tab", "budget-tab", "budget-tab",
      ]);
      expect(replaced.snapshot.state.activeSheetId).toBe("inventory-tab");
      const [remaining, replacement] = replaced.snapshot.state.sheets;
      expect(remaining.cells.A1).toBeUndefined();
      expect(remaining.cells.B1.computed).toBe(0);
      expect(remaining.cells.B1.style?.bold).toBe(true);
      expect(replacement.name).toBe("Replacement");
      expect(replacement.cells.B1.computed).toBe(77);
    } finally {
      await artifactSessionClient.close(sessionId);
    }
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

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readStoredZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("utf-8");
  const out = new Map<string, Uint8Array>();
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Missing ZIP EOCD signature");
  const cdCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  for (let i = 0; i < cdCount; i += 1) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) throw new Error("Invalid ZIP central directory header");
    const method = view.getUint16(cdOffset + 10, true);
    if (method !== 0) throw new Error(`Expected stored ZIP entry, got method ${method}`);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localOffset = view.getUint32(cdOffset + 42, true);
    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    out.set(name, bytes.slice(dataStart, dataStart + compSize));
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function writeStoredZip(entries: Map<string, Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const [name, data] of entries.entries()) {
    const nameBytes = encoder.encode(name);
    const sum = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    localParts.push(local, data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length + data.length;
  }
  const cdSize = centralParts.reduce((acc, part) => acc + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.size, true);
  ev.setUint16(10, entries.size, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

describe("artifact-session-client rollback and whitespace parity", () => {
  const createdSessionIds: string[] = [];

  afterEach(async () => {
    for (const id of createdSessionIds.splice(0)) {
      await artifactSessionClient.close(id).catch(() => {});
    }
    clearPersistedArtifactFilesForTests();
  });

  it.each(["csv", "tsv"] as const)("rejects a %s save that cannot reopen, then saves at the import limit", async (format) => {
    const csv = format === "csv";
    const seed = csv ? (Array(500).fill("x").join(",") + "\n").repeat(200) : "first\n";
    const filePath = "/virtual/save-limit." + format;
    const open = async (sourceBytesBase64: string) => {
      const { snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>({
        artifactType: "spreadsheet", filePath, sourceFormat: format, sourceBytesBase64,
      });
      createdSessionIds.push(snapshot.sessionId);
      return snapshot;
    };
    const { sessionId } = await open(bytesToBase64(new TextEncoder().encode(seed)));
    const persistLocalBytes = vi.fn(async (_file: { bytesBase64: string }) => {});
    const saved: Array<number | undefined> = [];
    const unsubscribe = artifactSessionClient.onEvent(event => {
      if (event.sessionId === sessionId && event.event === "session.saved") saved.push(event.revision);
    });
    try {
      // A formula that produces an empty string still takes one field on disk.
      const cell = csv ? "A201" : "SG1";
      const edit = await artifactSessionClient.applyOps(sessionId, [
        { type: "cell.set", cell, value: csv ? '=""' : "overflow" },
      ]);
      const save = (expectedRevision: number) => artifactSessionClient.markSaved(sessionId, {
        expectedRevision, requireFileWrite: true, persistLocalBytes,
      });
      await expect(save(edit.revision)).rejects.toMatchObject({ code: "ERR_IMPORT_LIMIT_EXCEEDED" });
      expect(persistLocalBytes).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
      const current = await artifactSessionClient.get<SpreadsheetArtifactState>(sessionId);
      expect(current?.dirty).toBe(true);
      expect(current?.lastSavedRevision).toBe(0);
      expect(current?.state.sheets[0].cells[cell]).toBeDefined();
      if (!csv) {
        const exported = await artifactSessionClient.exportSession(sessionId, format);
        expect(new TextDecoder().decode(base64ToBytes(exported.dataBase64))).toMatch(/\toverflow\n$/);
      }
      const repair = await artifactSessionClient.applyOps(sessionId, csv
        ? [{ type: "cell.set", cell: "A1", value: "" }]
        : [{ type: "cell.clear", cell }, { type: "cell.set", cell: "SF1", value: "edge" }]);
      expect((await save(repair.revision)).dirty).toBe(false);
      expect(saved).toEqual([repair.revision]);
      expect(persistLocalBytes).toHaveBeenCalledTimes(1);
      const reopened = await open(persistLocalBytes.mock.calls[0][0].bytesBase64);
      const cells = reopened.state.sheets[0].cells;
      if (csv) {
        expect(Object.keys(cells)).toHaveLength(100_000);
        expect(cells.A201.formula).toBe('=""');
      } else {
        expect(cells.SF1.value).toBe("edge");
        expect(cells.SG1).toBeUndefined();
      }
    } finally {
      unsubscribe();
    }
  }, 20_000);

  it("deletes newly created record.formulaSources on rollback when it was originally undefined", async () => {
    const csvSeed = "=1+2,plain\n\" =3+4 \",keep\nplain2,row3\n";
    const created = await artifactSessionClient.create<SpreadsheetArtifactState>({
      sessionId: "csv-formula-sources-rollback",
      artifactType: "spreadsheet",
      filePath: "/virtual/formula-rollback.csv",
      sourceFormat: "csv",
      sourceBytesBase64: bytesToBase64(new TextEncoder().encode(csvSeed)),
    });
    createdSessionIds.push(created.snapshot.sessionId);

    const rows = getDelimitedLayoutRowsForTests(created.snapshot.sessionId, "sheet-1");
    expect(rows).toBeDefined();
    expect(rows!.length).toBeGreaterThanOrEqual(3);

    // Row 0 formula is trimmed already, so formulaSources must start undefined / absent.
    expect(rows![0].formulaSources).toBeUndefined();
    expect("formulaSources" in rows![0]).toBe(false);
    // Row 1 formula has leading/trailing spaces, so formulaSources must exist.
    expect(Array.from(rows![1].formulaSources?.entries() ?? [])).toEqual([[0, " =3+4 "]]);
    // Row 2 has an originally-empty Map, which must remain an empty Map after rollback.
    rows![2].formulaSources = new Map();

    const failingOp: Record<string, unknown> & { type: string } = { type: "cell.set", sheetId: "sheet-1" };
    Object.defineProperty(failingOp, "cell", {
      enumerable: true,
      get() {
        // Simulate a batch op creating a brand-new Map on row 0 and mutating row 2 before throwing.
        rows![0].formulaSources = new Map([[0, " =99+1 "]]);
        rows![2].formulaSources!.set(0, " =88 ");
        throw new Error("mid-batch failure");
      },
    });

    await expect(
      artifactSessionClient.applyOps(created.snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-1", cell: "A2", formula: "=10+20" },
        failingOp,
      ]),
    ).rejects.toThrow("mid-batch failure");

    // Row 0 must be restored back to undefined (no orphaned Map or property left behind).
    expect(rows![0].formulaSources).toBeUndefined();
    expect("formulaSources" in rows![0]).toBe(false);
    // Row 1 must retain its original whitespace-padded formula source.
    expect(Array.from(rows![1].formulaSources?.entries() ?? [])).toEqual([[0, " =3+4 "]]);
    // Row 2 must remain an empty Map rather than being deleted or keeping the leaked entry.
    expect(rows![2].formulaSources).toBeInstanceOf(Map);
    expect(rows![2].formulaSources!.size).toBe(0);

    // Formula-preserving save via markSaved must still match the original CSV verbatim.
    let savedCsv = "";
    await artifactSessionClient.markSaved(created.snapshot.sessionId, {
      persistLocalBytes: async ({ bytes }) => {
        savedCsv = new TextDecoder("utf-8").decode(bytes);
      },
    });
    expect(savedCsv).toBe(csvSeed);

    // Also verify valuesOnly export uses base64ToBytes cleanly without stale formulaSources.
    const valuesOnly = await artifactSessionClient.exportSession(created.snapshot.sessionId, "csv");
    expect(new TextDecoder("utf-8").decode(base64ToBytes(valuesOnly.dataBase64))).toBe("3,plain\n7,keep\nplain2,row3\n");

    const after = await artifactSessionClient.get<SpreadsheetArtifactState>(created.snapshot.sessionId);
    expect(after?.revision).toBe(0);
    expect(after?.dirty).toBe(false);
    expect(after?.state.sheets[0].cells.A2?.formula).toBe("=3+4");
  });

  it("round-trips PPTX speakerNotes leading/trailing whitespace, blank lines, and whitespace-only notes verbatim", async () => {
    const cases = [
      { id: "slide-1", notes: "plain note\n  spaced  note\twith tab " },
      { id: "slide-2", notes: "\n  indented\t\n" },
      { id: "slide-3", notes: "   \t  " },
      { id: "slide-4", notes: "" },
    ];
    const deck: PresentationArtifactState = {
      activeSlideId: "slide-1",
      aspectRatio: "16:9",
      slides: cases.map((item) => ({
        id: item.id,
        background: "#ffffff",
        elements: [],
        speakerNotes: item.notes,
      })),
    };

    const pptxBytes = buildPptxBytesFromState(deck);
    const entries = readStoredZip(pptxBytes);
    const decoder = new TextDecoder("utf-8");

    const notes1Xml = decoder.decode(entries.get("ppt/notesSlides/notesSlide1.xml")!);
    expect(notes1Xml).toContain("<a:t>plain note</a:t>");
    expect(notes1Xml).toContain('<a:t xml:space="preserve">  spaced  note\twith tab </a:t>');

    const notes2Xml = decoder.decode(entries.get("ppt/notesSlides/notesSlide2.xml")!);
    expect(notes2Xml).toContain('<a:t xml:space="preserve">  indented\t</a:t>');

    const notes3Xml = decoder.decode(entries.get("ppt/notesSlides/notesSlide3.xml")!);
    expect(notes3Xml).toContain('<a:t xml:space="preserve">   \t  </a:t>');

    expect(entries.has("ppt/notesSlides/notesSlide4.xml")).toBe(false);

    const parsed = await parsePptxBytesToState(pptxBytes);
    expect(parsed.slides.map((s) => s.speakerNotes)).toEqual(cases.map((c) => c.notes));
  });

  it("preserves leading and trailing whitespace in imported PPTX chart <c:title> <a:t> runs", async () => {
    const encoder = new TextEncoder();
    const chartXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/>' +
      '<a:p><a:r><a:t xml:space="preserve">  Q4 </a:t></a:r><a:r><a:t xml:space="preserve">Revenue  </a:t></a:r></a:p>' +
      '</c:rich></c:tx></c:title><c:plotArea><c:barChart><c:ser>' +
      '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>10</c:v></c:pt></c:numCache></c:numRef></c:val>' +
      '</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>';

    const baseDeck: PresentationArtifactState = {
      activeSlideId: "slide-1",
      aspectRatio: "16:9",
      slides: [{ id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" }],
    };
    const entries = readStoredZip(buildPptxBytesFromState(baseDeck));
    entries.set("ppt/charts/chart1.xml", encoder.encode(chartXml));
    entries.set(
      "ppt/slides/_rels/slide1.xml.rels",
      encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        "</Relationships>",
      ),
    );
    entries.set(
      "ppt/slides/slide1.xml",
      encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
        'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
        '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="2" name="chart-ws"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
        '<p:xfrm><a:off x="0" y="0"/><a:ext cx="3048000" cy="1905000"/></p:xfrm>' +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
        '<c:chart r:id="rIdChart1"/></a:graphicData></a:graphic></p:graphicFrame>' +
        "</p:spTree></p:cSld></p:sld>",
      ),
    );

    const parsed = await parsePptxBytesToState(writeStoredZip(entries));
    const chartEl = parsed.slides[0].elements.find((el) => el.kind === "chart");
    expect(chartEl?.title).toBe("  Q4 Revenue  ");
  });

  it("emits <t xml:space=\"preserve\"> on XLSX inlineStr export and round-trips whitespace verbatim", async () => {
    const cellValues: Record<string, string> = {
      A1: "plain text",
      A2: "  leading",
      A3: "trailing  ",
      A4: "mid  double",
      A5: "tab\there",
      A6: "line1\nline2",
      A7: "   \t  ",
    };
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Data",
          cells: Object.fromEntries(
            Object.entries(cellValues).map(([ref, value]) => [
              ref,
              { value, formula: null, computed: value, style: null },
            ]),
          ),
        },
      ],
    };

    const xlsxBytes = buildXlsxBytesFromState(wb);
    const entries = readStoredZip(xlsxBytes);
    const sheetXml = new TextDecoder("utf-8").decode(entries.get("xl/worksheets/sheet1.xml")!);

    expect(sheetXml).toContain('<c r="A1" t="inlineStr"><is><t>plain text</t></is></c>');
    expect(sheetXml).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">  leading</t></is></c>');
    expect(sheetXml).toContain('<c r="A3" t="inlineStr"><is><t xml:space="preserve">trailing  </t></is></c>');
    expect(sheetXml).toContain('<c r="A4" t="inlineStr"><is><t xml:space="preserve">mid  double</t></is></c>');
    expect(sheetXml).toContain('<c r="A5" t="inlineStr"><is><t xml:space="preserve">tab\there</t></is></c>');
    expect(sheetXml).toContain('<c r="A6" t="inlineStr"><is><t xml:space="preserve">line1\nline2</t></is></c>');
    expect(sheetXml).toContain('<c r="A7" t="inlineStr"><is><t xml:space="preserve">   \t  </t></is></c>');

    const parsed = await parseXlsxBytesToState(xlsxBytes);
    for (const [ref, expected] of Object.entries(cellValues)) {
      expect(parsed.sheets[0].cells[ref]?.value).toBe(expected);
    }
  });

  it("parses XLSX sharedStrings <t xml:space=\"preserve\">, <si/>, <rPh>, and self-closing inlineStr <t/>", async () => {
    const encoder = new TextEncoder();
    const xlsxBytes = writeStoredZip(new Map([
      ["[Content_Types].xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
        "</Types>",
      )],
      ["_rels/.rels", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        "</Relationships>",
      )],
      ["xl/workbook.xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
      )],
      ["xl/_rels/workbook.xml.rels", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
        "</Relationships>",
      )],
      ["xl/sharedStrings.xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">' +
        '<si><t xml:space="preserve">  spaced  </t></si>' +
        "<si/>" +
        '<si><t>漢</t><rPh sb="0" eb="1"><t>カン</t></rPh></si>' +
        '<si><r><t xml:space="preserve">A </t></r><r><t xml:space="preserve"> B</t></r></si>' +
        "</sst>",
      )],
      ["xl/worksheets/sheet1.xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        '<row r="1">' +
        '<c r="A1" t="s"><v>0</v></c>' +
        '<c r="B1" t="s"><v>1</v></c>' +
        '<c r="C1" t="s"><v>2</v></c>' +
        '<c r="D1" t="s"><v>3</v></c>' +
        '<c r="E1" t="inlineStr"><is><r><t xml:space="preserve"/></r><r><t xml:space="preserve"> ok </t></r></is></c>' +
        '<c r="F1" t="inlineStr"><is><t>語</t><rPh sb="0" eb="1"><t>ゴ</t></rPh></is></c>' +
        "</row></sheetData></worksheet>",
      )],
    ]));

    const parsed = await parseXlsxBytesToState(xlsxBytes);
    const cells = parsed.sheets[0].cells;
    expect(cells.A1?.value).toBe("  spaced  ");
    expect(cells.B1?.value).toBe("");
    expect(cells.C1?.value).toBe("漢");
    expect(cells.D1?.value).toBe("A  B");
    expect(cells.E1?.value).toBe(" ok ");
    expect(cells.F1?.value).toBe("語");
  });

  it("preserves empty <a:p/> and <a:endParaRPr/> blank lines in PPTX slides and notes", async () => {
    const encoder = new TextEncoder();
    const pptxBytes = writeStoredZip(new Map([
      ["[Content_Types].xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '<Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>' +
        "</Types>",
      )],
      ["_rels/.rels", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        "</Relationships>",
      )],
      ["ppt/presentation.xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:sldSz cx="9144000" cy="5143500" type="screen16x9"/>' +
        '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
      )],
      ["ppt/_rels/presentation.xml.rels", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        "</Relationships>",
      )],
      ["ppt/slides/slide1.xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="tb-empty-p"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3048000" cy="1905000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/>' +
        '<a:p><a:r><a:t xml:space="preserve"/><a:t>Top</a:t></a:r></a:p>' +
        "<a:p/>" +
        '<a:p><a:endParaRPr lang="en-US"/></a:p>' +
        '<a:p><a:r><a:t xml:space="preserve">  Bottom </a:t></a:r></a:p>' +
        "</p:txBody></p:sp>" +
        "</p:spTree></p:cSld></p:sld>",
      )],
      ["ppt/slides/_rels/slide1.xml.rels", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
        "</Relationships>",
      )],
      ["ppt/notesSlides/notesSlide1.xml", encoder.encode(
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
        "</p:spTree></p:cSld></p:notes>",
      )],
    ]));

    const parsed = await parsePptxBytesToState(pptxBytes);
    const tb = parsed.slides[0].elements.find((el) => el.id === "tb-empty-p");
    expect(tb?.text).toBe("Top\n\n\n  Bottom ");
    expect(parsed.slides[0].speakerNotes).toBe("First\n\n\n  Fourth  ");
  });

  it("splits multi-line shape text into <a:p> paragraphs and preserves shape styling, callout, text fill, empty textbox, and CRLF notes", async () => {
    const deck: PresentationArtifactState = {
      activeSlideId: "slide-1",
      aspectRatio: "16:9",
      slides: [
        {
          id: "slide-1",
          background: "rgb(240, 244, 248)",
          speakerNotes: "Note line 1\r\n\r\n  Note line 3\t",
          elements: [
            {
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
            {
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
            {
              id: "tb-empty",
              kind: "text",
              x: 200,
              y: 200,
              width: 180,
              height: 60,
              fill: "#f3f4f6",
              text: "",
            },
          ],
        },
      ],
    };

    const pptxBytes = buildPptxBytesFromState(deck);
    const entries = readStoredZip(pptxBytes);
    const decoder = new TextDecoder("utf-8");
    const slideXml = decoder.decode(entries.get("ppt/slides/slide1.xml")!);
    const notesXml = decoder.decode(entries.get("ppt/notesSlides/notesSlide1.xml")!);

    expect(slideXml).toContain('<a:srgbClr val="F0F4F8"/>');
    expect(slideXml).toContain('<a:prstGeom prst="wedgeRoundRectCallout">');
    expect(slideXml).toContain('<a:srgbClr val="DDBBEE"/>');

    const multiShapeBlock = slideXml.match(/<p:sp><p:nvSpPr><p:cNvPr id="2" name="sh-multi"[\s\S]*?<\/p:sp>/)?.[0] || "";
    expect(multiShapeBlock).toBeTruthy();
    expect(multiShapeBlock.match(/<a:p>/g)?.length).toBe(4);
    expect(multiShapeBlock).toContain('sz="2000"');
    expect(multiShapeBlock).toContain('<a:srgbClr val="059669"/>');
    expect(multiShapeBlock).toContain("<a:t>Line 1</a:t>");
    expect(multiShapeBlock).toContain("<a:t></a:t>");
    expect(multiShapeBlock).toContain('<a:t xml:space="preserve">  Line 3  </a:t>');
    expect(multiShapeBlock).toContain('<a:t xml:space="preserve">\tLine 4</a:t>');
    expect(multiShapeBlock).not.toMatch(/<a:t[^>]*>[^<]*[\r\n][^<]*<\/a:t>/);

    const emptyShapeBlock = slideXml.match(/<p:sp><p:nvSpPr><p:cNvPr id="3" name="sh-empty"[\s\S]*?<\/p:sp>/)?.[0] || "";
    expect(emptyShapeBlock).toBeTruthy();
    expect(emptyShapeBlock).not.toContain("<p:txBody>");

    const emptyTbBlock = slideXml.match(/<p:sp><p:nvSpPr><p:cNvPr id="4" name="tb-empty"[\s\S]*?<\/p:sp>/)?.[0] || "";
    expect(emptyTbBlock).toBeTruthy();
    expect(emptyTbBlock).toContain('<a:srgbClr val="F3F4F6"/>');

    expect(notesXml).toContain('<p:ph type="body" idx="1"/>');
    expect(notesXml.match(/<a:p>/g)?.length).toBe(3);
    expect(notesXml).not.toMatch(/<a:t[^>]*>[^<]*[\r\n][^<]*<\/a:t>/);

    const parsed = await parsePptxBytesToState(pptxBytes);
    expect(parsed.slides[0].background).toBe("#f0f4f8");
    expect(parsed.slides[0].speakerNotes).toBe("Note line 1\n\n  Note line 3\t");
    const shMulti = parsed.slides[0].elements.find((el) => el.id === "sh-multi");
    expect(shMulti?.kind).toBe("shape");
    expect(shMulti?.shape).toBe("callout");
    expect(shMulti?.fill).toBe("#ddbbee");
    expect(shMulti?.color).toBe("#059669");
    expect(shMulti?.fontSize).toBe(20);
    expect(shMulti?.text).toBe("Line 1\n\n  Line 3  \n\tLine 4");
    const shEmpty = parsed.slides[0].elements.find((el) => el.id === "sh-empty");
    expect(shEmpty?.kind).toBe("shape");
    expect(shEmpty?.text).toBeUndefined();
    const tbEmpty = parsed.slides[0].elements.find((el) => el.id === "tb-empty");
    expect(tbEmpty?.kind).toBe("text");
    expect(tbEmpty?.fill).toBe("#f3f4f6");
    expect(tbEmpty?.text).toBe("");
  });

  it("round-trips XLSX leading-space formulas, booleans, empty strings, null cells, and formula errors", async () => {
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "EdgeCases",
          cells: {
            A1: { value: null, formula: " =1+2", computed: null, style: null },
            A2: { value: true, formula: null, computed: true, style: null },
            A3: { value: false, formula: null, computed: false, style: null },
            A4: { value: null, formula: "=1=1", computed: null, style: null },
            A5: { value: null, formula: "=1=2", computed: null, style: null },
            A6: { value: "", formula: null, computed: "", style: null },
            A7: { value: null, formula: '=IF(1=2,"x","")', computed: null, style: null },
            A8: { value: null, formula: "=Z99", computed: null, style: null },
            A9: { value: null, formula: null, computed: null, style: null },
            A10: { value: null, formula: "=A11", computed: null, style: null },
            A11: { value: null, formula: "=A10", computed: null, style: null },
          },
        },
      ],
    };

    const xlsxBytes = buildXlsxBytesFromState(wb);
    const entries = readStoredZip(xlsxBytes);
    const sheetXml = new TextDecoder("utf-8").decode(entries.get("xl/worksheets/sheet1.xml")!);

    expect(sheetXml).toContain('<c r="A1"><f>1+2</f><v>3</v></c>');
    expect(sheetXml).toContain('<c r="A2" t="b"><v>1</v></c>');
    expect(sheetXml).toContain('<c r="A3" t="b"><v>0</v></c>');
    expect(sheetXml).toContain('<c r="A4" t="b"><f>1=1</f><v>1</v></c>');
    expect(sheetXml).toContain('<c r="A5" t="b"><f>1=2</f><v>0</v></c>');
    expect(sheetXml).toContain('<c r="A6" t="inlineStr"><is><t></t></is></c>');
    expect(sheetXml).toContain('<c r="A7" t="str"><f>IF(1=2,&quot;x&quot;,&quot;&quot;)</f><v></v></c>');
    expect(sheetXml).toContain('<c r="A8"><f>Z99</f><v>0</v></c>');
    expect(sheetXml).not.toContain('r="A9"');

    const parsed = await parseXlsxBytesToState(xlsxBytes);
    const cells = parsed.sheets[0].cells;
    expect(cells.A1?.formula).toBe("=1+2");
    expect(cells.A1?.computed).toBe(3);
    expect(cells.A2?.value).toBe(true);
    expect(cells.A3?.value).toBe(false);
    expect(cells.A4?.formula).toBe("=1=1");
    expect(cells.A4?.computed).toBe(true);
    expect(cells.A5?.formula).toBe("=1=2");
    expect(cells.A5?.computed).toBe(false);
    expect(cells.A6?.value).toBe("");
    expect(cells.A7?.formula).toBe('=IF(1=2,"x","")');
    expect(cells.A7?.computed).toBe("");
    expect(cells.A8?.formula).toBe("=Z99");
    expect(cells.A8?.computed).toBe(0);
    expect(cells.A9).toBeUndefined();
    expect(cells.A10?.computed).toBe("#CYCLE!");
    expect(cells.A11?.computed).toBe("#CYCLE!");
  });

  it("matches host formula parity (#DIV/0!, empty ref=0, standalone comparisons) and enforces Excel MAX_XLSX_ROW in parseCellRef", async () => {
    expect(parseCellRef("A100000")).toEqual({ col: 0, row: 99999, canonical: "A100000" });
    expect(parseCellRef("A1048576")).toEqual({ col: 0, row: 1048575, canonical: "A1048576" });
    expect(parseCellRef("$B$1048576")).toEqual({ col: 1, row: 1048575, canonical: "B1048576" });
    expect(parseCellRef("A1048577")).toBeNull();
    expect(parseCellRef("A0")).toBeNull();
    expect(parseCellRef("A999999999999999999")).toBeNull();

    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Parity",
          cells: {
            A1: { value: 0, formula: null, computed: 0, style: null },
            A2: { value: 5, formula: null, computed: 5, style: null },
            A3: { value: 8, formula: null, computed: 8, style: null },
            B1: { value: null, formula: "=1/0", computed: null, style: null },
            B2: { value: null, formula: "=1/A1", computed: null, style: null },
            B3: { value: null, formula: "=1/Z99", computed: null, style: null },
            B4: { value: null, formula: "=1/(2-2)", computed: null, style: null },
            B5: { value: null, formula: "=SUM(B1,1)", computed: null, style: null },
            B6: { value: null, formula: "=B1+1", computed: null, style: null },
            B7: { value: null, formula: "=B1>0", computed: null, style: null },
            B8: { value: null, formula: "=IF(B1,1,2)", computed: null, style: null },
            C1: { value: null, formula: "=Z99", computed: null, style: null },
            C2: { value: null, formula: "=Z99+5", computed: null, style: null },
            C3: { value: null, formula: "=AVERAGE(Z98:Z99,10)", computed: null, style: null },
            C4: { value: null, formula: "=Sheet2!Z99", computed: null, style: null },
            D1: { value: null, formula: "=1=1", computed: null, style: null },
            D2: { value: null, formula: "=1=2", computed: null, style: null },
            D3: { value: null, formula: "=A2>0", computed: null, style: null },
            D4: { value: null, formula: "=A2<0", computed: null, style: null },
            D5: { value: null, formula: "=A2>=5", computed: null, style: null },
            D6: { value: null, formula: "=A2<=5", computed: null, style: null },
            D7: { value: null, formula: "=A2<>A3", computed: null, style: null },
            D8: { value: null, formula: "=A2!=A3", computed: null, style: null },
            D9: { value: null, formula: '="a"="a"', computed: null, style: null },
            D10: { value: null, formula: '="a"<"b"', computed: null, style: null },
            D11: { value: null, formula: "=SUM(A2,A3)>5", computed: null, style: null },
            D12: { value: null, formula: "=IF(1=1,10,20)=10", computed: null, style: null },
            D13: { value: null, formula: "=1=1=TRUE", computed: null, style: null },
            D14: { value: null, formula: '="a=b"', computed: null, style: null },
            A100000: { value: 123, formula: null, computed: 123, style: null },
            A1048576: { value: 456, formula: null, computed: 456, style: null },
          },
        },
        {
          id: "sheet-2",
          name: "Sheet2",
          cells: {},
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const cells = wb.sheets[0].cells;
    expect(cells.B1.computed).toBe("#DIV/0!");
    expect(cells.B2.computed).toBe("#DIV/0!");
    expect(cells.B3.computed).toBe("#DIV/0!");
    expect(cells.B4.computed).toBe("#DIV/0!");
    expect(cells.B5.computed).toBe("#DIV/0!");
    expect(cells.B6.computed).toBe("#DIV/0!");
    expect(cells.B7.computed).toBe("#DIV/0!");
    expect(cells.B8.computed).toBe("#DIV/0!");
    expect(cells.C1.computed).toBe(0);
    expect(cells.C2.computed).toBe(5);
    expect(cells.C3.computed).toBe(10);
    expect(cells.C4.computed).toBe(0);
    expect(cells.D1.computed).toBe(true);
    expect(cells.D2.computed).toBe(false);
    expect(cells.D3.computed).toBe(true);
    expect(cells.D4.computed).toBe(false);
    expect(cells.D5.computed).toBe(true);
    expect(cells.D6.computed).toBe(true);
    expect(cells.D7.computed).toBe(true);
    expect(cells.D8.computed).toBe(true);
    expect(cells.D9.computed).toBe(true);
    expect(cells.D10.computed).toBe(true);
    expect(cells.D11.computed).toBe(true);
    expect(cells.D12.computed).toBe(true);
    expect(cells.D13.computed).toBe(true);
    expect(cells.D14.computed).toBe("a=b");

    const xlsxBytes = buildXlsxBytesFromState(wb);
    const parsed = await parseXlsxBytesToState(xlsxBytes);
    const pCells = parsed.sheets[0].cells;
    expect(pCells.B1?.computed).toBe("#DIV/0!");
    expect(pCells.C1?.computed).toBe(0);
    expect(pCells.D1?.computed).toBe(true);
    expect(pCells.A100000?.value).toBe(123);
    expect(pCells.A1048576?.value).toBe(456);
  });

  it("parses PPTX shape/image borders and classifies unfilled bordered rect with text as shape", async () => {
    const encoder = new TextEncoder();
    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="bordered-solid"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
        <a:ln w="19050"><a:solidFill><a:srgbClr val="2563EB"/></a:solidFill></a:ln>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Solid Box</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="bordered-dashed"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="1000000"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
        <a:ln w="28575"><a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:prstDash val="dash"/></a:ln>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Dashed Box</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="4" name="bordered-dotted"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="2000000"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
        <a:ln w="9525"><a:solidFill><a:srgbClr val="AA00BB"/></a:solidFill><a:prstDash val="dot"/></a:ln>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Dotted Box</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="5" name="bordered-double"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="3000000"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
        <a:ln w="19050" cmpd="dbl"><a:solidFill><a:srgbClr val="008800"/></a:solidFill></a:ln>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Double Box</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="6" name="nofill-border"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="4000000"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
        <a:ln w="19050"><a:noFill/></a:ln>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Plain NoFill</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="7" name="borderless-text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr>
        <a:xfrm><a:off x="0" y="5000000"/><a:ext cx="1905000" cy="952500"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        <a:noFill/>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Plain Text</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:pic>
      <p:nvPicPr><p:cNvPr id="8" name="pic-bordered"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill>
      <p:spPr>
        <a:xfrm><a:off x="0" y="6000000"/><a:ext cx="952500" cy="952500"/></a:xfrm>
        <a:ln w="19050"><a:solidFill><a:srgbClr val="334455"/></a:solidFill></a:ln>
      </p:spPr>
    </p:pic>
  </p:spTree></p:cSld>
</p:sld>`;
    const entries = new Map<string, Uint8Array>([
      ["ppt/presentation.xml", encoder.encode('<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>')],
      ["ppt/_rels/presentation.xml.rels", encoder.encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>')],
      ["ppt/slides/slide1.xml", encoder.encode(slideXml)],
      ["ppt/slides/_rels/slide1.xml.rels", encoder.encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/img1.png"/></Relationships>')],
      ["ppt/media/img1.png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])],
    ]);
    const parsed = await parsePptxBytesToState(writeStoredZip(entries));
    const els = parsed.slides[0].elements;
    const solid = els.find((el) => el.id === "bordered-solid");
    const dashed = els.find((el) => el.id === "bordered-dashed");
    const dotted = els.find((el) => el.id === "bordered-dotted");
    const dbl = els.find((el) => el.id === "bordered-double");
    const noFill = els.find((el) => el.id === "nofill-border");
    const plain = els.find((el) => el.id === "borderless-text");
    const pic = els.find((el) => el.id === "pic-bordered");

    expect(solid?.kind).toBe("shape");
    expect(solid?.shape).toBe("rect");
    expect(solid?.border).toEqual({ style: "solid", color: "#2563EB", width: 2 });
    expect(dashed?.kind).toBe("shape");
    expect(dashed?.border).toEqual({ style: "dashed", color: "#112233", width: 3 });
    expect(dotted?.kind).toBe("shape");
    expect(dotted?.border).toEqual({ style: "dotted", color: "#AA00BB", width: 1 });
    expect(dbl?.kind).toBe("shape");
    expect(dbl?.border).toEqual({ style: "double", color: "#008800", width: 2 });
    expect(noFill?.kind).toBe("text");
    expect(noFill?.border).toBeUndefined();
    expect(plain?.kind).toBe("text");
    expect(plain?.border).toBeUndefined();
    expect(pic?.kind).toBe("image");
    expect(pic?.border).toEqual({ style: "solid", color: "#334455", width: 2 });
  });

  it("matches host Batch 15 parity: lazy IF, XFD column cap, empty-cell equality, and OOXML t=\"e\" cells", async () => {
    expect(parseCellRef("XFD1")).toEqual({ col: 16383, row: 0, canonical: "XFD1" });
    expect(parseCellRef("$XFD$1048576")).toEqual({ col: 16383, row: 1048575, canonical: "XFD1048576" });
    expect(parseCellRef("xfd1")).toEqual({ col: 16383, row: 0, canonical: "XFD1" });
    expect(parseCellRef("XFE1")).toBeNull();
    expect(parseCellRef("$XFE$1")).toBeNull();
    expect(parseCellRef("ZZZ1")).toBeNull();

    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Batch15",
          cells: {
            A1: { value: 0, formula: null, computed: 0, style: null },
            A2: { value: "", formula: null, computed: "", style: null },
            A3: { value: null, formula: "=Z99", computed: null, style: null },
            A4: { value: null, formula: "=1/0", computed: null, style: null },
            A5: { value: null, formula: "=A6", computed: null, style: null },
            A6: { value: null, formula: "=A5", computed: null, style: null },
            A7: { value: "#N/A", formula: null, computed: "#N/A", style: null },
            A8: { value: "#NUM!", formula: null, computed: "#NUM!", style: null },
            A9: { value: "#NULL!", formula: null, computed: "#NULL!", style: null },
            A10: { value: null, formula: "=A7", computed: null, style: null },
            A11: { value: null, formula: "=A8", computed: null, style: null },
            A12: { value: null, formula: "=A9", computed: null, style: null },
            A13: { value: null, formula: "=NoSuchSheet!A1", computed: null, style: null },
            A14: { value: null, formula: "=XFE1", computed: null, style: null },
            A15: { value: null, formula: "=Sheet2!XFE1", computed: null, style: null },
            A16: { value: null, formula: "=A7+1", computed: null, style: null },
            A17: { value: null, formula: "=SUM(A8,1)", computed: null, style: null },
            A18: { value: null, formula: "=A9>0", computed: null, style: null },
            // Lazy IF (including nested IF, untaken error/cycle cells, long int preservation, syntax errors)
            B1: { value: null, formula: "=IF(1=2,1/0,5)", computed: null, style: null },
            B2: { value: null, formula: "=IF(1=1,5,1/0)", computed: null, style: null },
            B3: { value: null, formula: "=IF(1=2,IF(1=1,1/0,2),IF(1=2,3/0,9))", computed: null, style: null },
            B4: { value: null, formula: "=IF(1=1,IF(1=2,1/0,7),1/0)", computed: null, style: null },
            B5: { value: null, formula: "=IF(1=2,A4,5)", computed: null, style: null },
            B6: { value: null, formula: "=IF(1=2,A5,5)", computed: null, style: null },
            B7: { value: null, formula: "=IF(1=2,1/0)", computed: null, style: null },
            B8: { value: null, formula: '=IF(1=1,5,"a,b)c")', computed: null, style: null },
            B9: { value: null, formula: "=IF(1=1,1/0,5)", computed: null, style: null },
            B10: { value: null, formula: "=IF(1=1,9007199254740993,1/0)", computed: null, style: null },
            B11: { value: null, formula: "=IF(1=1,5,1/0,99)", computed: null, style: null },
            B12: { value: null, formula: "=IF(1=2,1/0", computed: null, style: null },
            // Uncoerced empty-cell equality vs standalone coercion
            C1: { value: null, formula: '=Z99=""', computed: null, style: null },
            C2: { value: null, formula: "=Z99=0", computed: null, style: null },
            C3: { value: null, formula: '=Z99<>""', computed: null, style: null },
            C4: { value: null, formula: "=Z99<>0", computed: null, style: null },
            C5: { value: null, formula: '=""=Z99', computed: null, style: null },
            C6: { value: null, formula: "=0=Z99", computed: null, style: null },
            C7: { value: null, formula: "=Z98=Z99", computed: null, style: null },
            C8: { value: null, formula: '=Z99="0"', computed: null, style: null },
            C9: { value: null, formula: '=Z99="a"', computed: null, style: null },
            C10: { value: null, formula: '=(Z99)=""', computed: null, style: null },
            C11: { value: null, formula: '=IF(Z99="","empty","full")', computed: null, style: null },
            C12: { value: null, formula: '=IF(Z99=0,"zero","nonzero")', computed: null, style: null },
            C13: { value: null, formula: '=IF(Z99<>"","full","empty")', computed: null, style: null },
            C14: { value: null, formula: "=Z99", computed: null, style: null },
            C15: { value: null, formula: '=Z99+0=""', computed: null, style: null },
            C16: { value: null, formula: '=A1=""', computed: null, style: null },
            C17: { value: null, formula: "=A2=0", computed: null, style: null },
            C18: { value: null, formula: '=A3=""', computed: null, style: null },
            C19: { value: null, formula: "=A3=0", computed: null, style: null },
            C20: { value: null, formula: '=Sheet2!Z99=""', computed: null, style: null },
            C21: { value: null, formula: "=Sheet2!Z99", computed: null, style: null },
            XFD1: { value: 777, formula: null, computed: 777, style: null },
            XFE1: { value: 999, formula: null, computed: 999, style: null },
          },
        },
        {
          id: "sheet-2",
          name: "Sheet2",
          cells: {},
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const cells = wb.sheets[0].cells;
    expect(cells.A4.computed).toBe("#DIV/0!");
    expect(cells.A5.computed).toBe("#CYCLE!");
    expect(cells.A10.computed).toBe("#N/A");
    expect(cells.A11.computed).toBe("#NUM!");
    expect(cells.A12.computed).toBe("#NULL!");
    expect(cells.A13.computed).toBe("#REF!");
    expect(cells.A14.computed).toBe("#NAME?");
    expect(cells.A15.computed).toBe("#REF!");
    expect(cells.A16.computed).toBe("#N/A");
    expect(cells.A17.computed).toBe("#NUM!");
    expect(cells.A18.computed).toBe("#NULL!");

    expect(cells.B1.computed).toBe(5);
    expect(cells.B2.computed).toBe(5);
    expect(cells.B3.computed).toBe(9);
    expect(cells.B4.computed).toBe(7);
    expect(cells.B5.computed).toBe(5);
    expect(cells.B6.computed).toBe(5);
    expect(cells.B7.computed).toBe(false);
    expect(cells.B8.computed).toBe(5);
    expect(cells.B9.computed).toBe("#DIV/0!");
    expect(cells.B10.computed).toBe(9007199254740992);
    expect(cells.B10.computedNumericText).toBe("9007199254740993");
    // B11 (=IF(1=1,5,1/0,99)): ehvA.h (908223 @1152471) returns #VALUE! for IF arg count > 3.
    expect(cells.B11.computed).toBe("#VALUE!");
    expect(cells.B12.computed).toBe("#ERROR!");

    expect(cells.C1.computed).toBe(true);
    expect(cells.C2.computed).toBe(true);
    expect(cells.C3.computed).toBe(false);
    expect(cells.C4.computed).toBe(false);
    expect(cells.C5.computed).toBe(true);
    expect(cells.C6.computed).toBe(true);
    expect(cells.C7.computed).toBe(true);
    expect(cells.C8.computed).toBe(false);
    expect(cells.C9.computed).toBe(false);
    expect(cells.C10.computed).toBe(true);
    expect(cells.C11.computed).toBe("empty");
    expect(cells.C12.computed).toBe("zero");
    expect(cells.C13.computed).toBe("empty");
    expect(cells.C14.computed).toBe(0);
    expect(cells.C15.computed).toBe(false);
    expect(cells.C16.computed).toBe(false);
    expect(cells.C17.computed).toBe(false);
    expect(cells.C18.computed).toBe(false);
    expect(cells.C19.computed).toBe(true);
    expect(cells.C20.computed).toBe(true);
    expect(cells.C21.computed).toBe(0);

    const xlsxBytes = buildXlsxBytesFromState(wb);
    const sheetXml = new TextDecoder("utf-8").decode(readStoredZip(xlsxBytes).get("xl/worksheets/sheet1.xml")!);
    expect(sheetXml).toContain('<c r="A4" t="e"><f>1/0</f><v>#DIV/0!</v></c>');
    expect(sheetXml).toContain('<c r="A10" t="e"><f>A7</f><v>#N/A</v></c>');
    expect(sheetXml).toContain('<c r="A11" t="e"><f>A8</f><v>#NUM!</v></c>');
    expect(sheetXml).toContain('<c r="A12" t="e"><f>A9</f><v>#NULL!</v></c>');
    expect(sheetXml).toContain('<c r="A13" t="e"><f>NoSuchSheet!A1</f><v>#REF!</v></c>');
    expect(sheetXml).toContain('<c r="A14" t="e"><f>XFE1</f><v>#NAME?</v></c>');
    expect(sheetXml).toContain('<c r="A5" t="str"><f>A6</f><v>#CYCLE!</v></c>');
    expect(sheetXml).toContain('<c r="XFD1"><v>777</v></c>');
    expect(sheetXml).not.toContain('r="XFE1"');

    // Static literal error cell stays inlineStr (not coerced to t="e" without an explicit error type flag)
    expect(sheetXml).toContain('<c r="A7" t="inlineStr"><is><t>#N/A</t></is></c>');

    // Import XLSX with t="e" and out-of-bounds XFE1 / ZZZ1
    const encoder = new TextEncoder();
    const rawZip = writeStoredZip(new Map([
      ["xl/workbook.xml", encoder.encode('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>')],
      ["xl/_rels/workbook.xml.rels", encoder.encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')],
      ["xl/worksheets/sheet1.xml", encoder.encode('<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">' +
        '<c r="A1" t="e"><v>#N/A</v></c>' +
        '<c r="A2" t="e"><v>#NUM!</v></c>' +
        '<c r="A3" t="e"><v>#NULL!</v></c>' +
        '<c r="B1"><f>A1+1</f><v>#N/A</v></c>' +
        '<c r="B2"><f>SUM(A2,1)</f><v>#NUM!</v></c>' +
        '<c r="B3"><f>A3&gt;0</f><v>#NULL!</v></c>' +
        '<c r="XFD1"><v>42</v></c>' +
        '<c r="XFE1"><v>99</v></c>' +
        '<c r="ZZZ1"><v>100</v></c>' +
      '</row></sheetData></worksheet>')],
    ]));
    const parsed = await parseXlsxBytesToState(rawZip);
    const pCells = parsed.sheets[0].cells;
    expect(pCells.A1?.value).toBe("#N/A");
    expect(pCells.A2?.value).toBe("#NUM!");
    expect(pCells.A3?.value).toBe("#NULL!");
    expect(pCells.B1?.computed).toBe("#N/A");
    expect(pCells.B2?.computed).toBe("#NUM!");
    expect(pCells.B3?.computed).toBe("#NULL!");
    expect(pCells.XFD1?.value).toBe(42);
    expect(pCells.XFE1).toBeUndefined();
    expect(pCells.ZZZ1).toBeUndefined();
  });

  it("matches host Batch 16 parity: escaped quotes in IF, non-numeric arithmetic #VALUE!, and static t=\"e\" round-trip", async () => {
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Batch16",
          cells: {
            A1: { value: 'a"b,c', formula: null, computed: 'a"b,c', style: null },
            A2: { value: '"q"', formula: null, computed: '"q"', style: null },
            A3: { value: "abc", formula: null, computed: "abc", style: null },
            A4: { value: "", formula: null, computed: "", style: null },
            A5: { value: "   ", formula: null, computed: "   ", style: null },
            A6: { value: null, formula: null, computed: null, style: null },
            A7: { value: "12", formula: null, computed: "12", style: null },
            A8: { value: " 12.5 ", formula: null, computed: " 12.5 ", style: null },
            A9: { value: "#N/A", formula: null, computed: "#N/A", style: null },
            // Escaped double-quotes inside IF
            B1: { value: null, formula: '=IF(A1="a""b,c", 1, 2)', computed: null, style: null },
            B2: { value: null, formula: '=IF(A3="a""b,c", 1, 2)', computed: null, style: null },
            B3: { value: null, formula: '=IF(1=1, "a""b,c", "x""y,z")', computed: null, style: null },
            B4: { value: null, formula: '=IF(1=2, "a""b)c,d", "ok""1,2")', computed: null, style: null },
            B5: { value: null, formula: '=IF(A2="""q""", 10, 20)', computed: null, style: null },
            B6: { value: null, formula: '=IF(A3="a""b,c", 1/0, 5)', computed: null, style: null },
            B7: { value: null, formula: '=IF(A1="a""b,c", 5, 1/0)', computed: null, style: null },
            B8: { value: null, formula: '=IF(1=1, """", "x")', computed: null, style: null },
            // Non-numeric text in arithmetic -> #VALUE!; empty cell -> 0; numeric string -> number
            C1: { value: null, formula: '="abc"+1', computed: null, style: null },
            C2: { value: null, formula: '=1+"abc"', computed: null, style: null },
            C3: { value: null, formula: '="abc"*2', computed: null, style: null },
            C4: { value: null, formula: '=2/"abc"', computed: null, style: null },
            C5: { value: null, formula: '="abc"/0', computed: null, style: null },
            C6: { value: null, formula: '=-"abc"', computed: null, style: null },
            C7: { value: null, formula: '=+"abc"', computed: null, style: null },
            C8: { value: null, formula: '=""+1', computed: null, style: null },
            C9: { value: null, formula: '="   "+1', computed: null, style: null },
            C10: { value: null, formula: '="A1"+1', computed: null, style: null },
            C11: { value: null, formula: '="IF(1,2)"+1', computed: null, style: null },
            C12: { value: null, formula: "=A3+1", computed: null, style: null },
            C13: { value: null, formula: "=A3-1", computed: null, style: null },
            C14: { value: null, formula: "=A3*2", computed: null, style: null },
            C15: { value: null, formula: "=2/A3", computed: null, style: null },
            C16: { value: null, formula: "=-A3", computed: null, style: null },
            C17: { value: null, formula: "=A4+1", computed: null, style: null },
            C18: { value: null, formula: "=A5+1", computed: null, style: null },
            C19: { value: null, formula: '=IF(1=1,"abc",0)+1', computed: null, style: null },
            C20: { value: null, formula: '=IF(1=1,"12",0)+1', computed: null, style: null },
            C21: { value: null, formula: "=Z99+1", computed: null, style: null },
            C22: { value: null, formula: "=A6+1", computed: null, style: null },
            C23: { value: null, formula: "=1/Z99", computed: null, style: null },
            C24: { value: null, formula: '="12"+1', computed: null, style: null },
            C25: { value: null, formula: "=A7+1", computed: null, style: null },
            C26: { value: null, formula: "=A8*2", computed: null, style: null },
            C27: { value: null, formula: '=-"12"', computed: null, style: null },
            C28: { value: null, formula: "=TRUE+1", computed: null, style: null },
            C29: { value: null, formula: "=FALSE+1", computed: null, style: null },
            C30: { value: null, formula: "=A9+1", computed: null, style: null },
            C31: { value: null, formula: "=A9+A3", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const cells = wb.sheets[0].cells;
    expect(cells.B1?.computed).toBe(1);
    expect(cells.B2?.computed).toBe(2);
    expect(cells.B3?.computed).toBe('a"b,c');
    expect(cells.B4?.computed).toBe('ok"1,2');
    expect(cells.B5?.computed).toBe(10);
    expect(cells.B6?.computed).toBe(5);
    expect(cells.B7?.computed).toBe(5);
    expect(cells.B8?.computed).toBe('"');

    for (const ref of ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C12", "C13", "C14", "C15", "C16", "C17", "C18", "C19"]) {
      expect(cells[ref]?.computed, `${ref} should be #VALUE!`).toBe("#VALUE!");
    }
    expect(cells.C20?.computed).toBe(13);
    expect(cells.C21?.computed).toBe(1);
    expect(cells.C22?.computed).toBe(1);
    expect(cells.C23?.computed).toBe("#DIV/0!");
    expect(cells.C24?.computed).toBe(13);
    expect(cells.C25?.computed).toBe(13);
    expect(cells.C26?.computed).toBe(25);
    expect(cells.C27?.computed).toBe(-12);
    expect(cells.C28?.computed).toBe(2);
    expect(cells.C29?.computed).toBe(1);
    expect(cells.C30?.computed).toBe("#N/A");
    expect(cells.C31?.computed).toBe("#N/A");

    // Import static OOXML t="e" cells vs literal strings vs formula error cells, then round-trip
    const encoder = new TextEncoder();
    const rawZip = writeStoredZip(new Map([
      ["xl/workbook.xml", encoder.encode('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>')],
      ["xl/_rels/workbook.xml.rels", encoder.encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')],
      ["xl/worksheets/sheet1.xml", encoder.encode('<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">' +
        '<c r="A1" t="e"><v>#N/A</v></c>' +
        '<c r="A2" t="e"><v>#NUM!</v></c>' +
        '<c r="A3" t="e"><v>#NULL!</v></c>' +
        '<c r="A4" t="e"><v>#VALUE!</v></c>' +
        '<c r="A5" t="e"><v>#CUSTOM!</v></c>' +
        '<c r="A6" t="inlineStr"><is><t>#N/A</t></is></c>' +
        '<c r="A7" t="str"><v>#N/A</v></c>' +
        '<c r="B1" t="e"><f>1/0</f><v>#DIV/0!</v></c>' +
      '</row></sheetData></worksheet>')],
    ]));
    const parsed = await parseXlsxBytesToState(rawZip);
    const pCells = parsed.sheets[0].cells;
    expect(pCells.A1?.value).toBe("#N/A");
    expect(pCells.A1?.isError).toBe(true);
    expect(pCells.A2?.isError).toBe(true);
    expect(pCells.A3?.isError).toBe(true);
    expect(pCells.A4?.isError).toBe(true);
    expect(pCells.A5?.isError).toBeUndefined();
    expect(pCells.A6?.isError).toBeUndefined();
    expect(pCells.A7?.isError).toBeUndefined();
    expect(pCells.B1?.isError).toBeUndefined();

    const roundTripped = buildXlsxBytesFromState(parsed);
    const rtXml = new TextDecoder("utf-8").decode(readStoredZip(roundTripped).get("xl/worksheets/sheet1.xml")!);
    expect(rtXml).toContain('<c r="A1" t="e"><v>#N/A</v></c>');
    expect(rtXml).toContain('<c r="A2" t="e"><v>#NUM!</v></c>');
    expect(rtXml).toContain('<c r="A3" t="e"><v>#NULL!</v></c>');
    expect(rtXml).toContain('<c r="A4" t="e"><v>#VALUE!</v></c>');
    expect(rtXml).toContain('<c r="A5" t="inlineStr"><is><t>#CUSTOM!</t></is></c>');
    expect(rtXml).toContain('<c r="A6" t="inlineStr"><is><t>#N/A</t></is></c>');
    expect(rtXml).toContain('<c r="A7" t="inlineStr"><is><t>#N/A</t></is></c>');
    expect(rtXml).toContain('<c r="B1" t="e"><f>1/0</f><v>#DIV/0!</v></c>');

    // Overwriting A1 via client session with literal "#N/A" clears isError and exports as inlineStr
    const created = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      title: "Static Error Overwrite",
      initialState: parsed,
    });
    const sessionId = created.snapshot.sessionId;
    try {
      const styled = await artifactSessionClient.applyOps(sessionId, [
        { type: "cell.style", sheetId: parsed.sheets[0].id, cell: "A1", style: { bold: true } },
      ]);
      const styledA1 = (styled.snapshot.state as SpreadsheetArtifactState).sheets[0].cells.A1;
      expect(styledA1?.isError).toBe(true);
      const edited = await artifactSessionClient.applyOps(sessionId, [
        { type: "cell.set", sheetId: parsed.sheets[0].id, cell: "A1", value: "#N/A" },
      ]);
      const editedState = edited.snapshot.state as SpreadsheetArtifactState;
      expect(editedState.sheets[0].cells.A1?.isError).toBeUndefined();
      const reXml = new TextDecoder("utf-8").decode(readStoredZip(buildXlsxBytesFromState(editedState)).get("xl/worksheets/sheet1.xml")!);
      expect(reXml).toContain('<c r="A1" t="inlineStr"><is><t>#N/A</t></is></c>');
    } finally {
      await artifactSessionClient.close(sessionId).catch(() => {});
    }
  });

  it("matches host Batch 17 parity: scientific notation literals and left-to-right mixed error precedence", () => {
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Batch17",
          cells: {
            E2: { value: 999, formula: null, computed: 999, style: null },
            E10: { value: 999, formula: null, computed: 999, style: null },
            A1: { value: 1e-7, formula: null, computed: 1e-7, style: null },
            A2: { value: 1e21, formula: null, computed: 1e21, style: null },
            A3: { value: "abc", formula: null, computed: "abc", style: null },
            A9: { value: "#N/A", formula: null, computed: "#N/A", style: null, isError: true },
            B1: { value: null, formula: "=1/0", computed: null, style: null },
            // Scientific notation literals & expressions
            D1: { value: null, formula: "=1e-7", computed: null, style: null },
            D2: { value: null, formula: "=1.5E+3", computed: null, style: null },
            D3: { value: null, formula: "=2e10", computed: null, style: null },
            D4: { value: null, formula: "=1e2+1", computed: null, style: null },
            D5: { value: null, formula: "=2e10+1", computed: null, style: null },
            D6: { value: null, formula: "=E10+2e10", computed: null, style: null },
            D7: { value: null, formula: "=$E$10+2e10", computed: null, style: null },
            D8: { value: null, formula: "=1e-7*1e7", computed: null, style: null },
            D9: { value: null, formula: "=1.5E+3+2.5e-1", computed: null, style: null },
            D10: { value: null, formula: "=.5e2", computed: null, style: null },
            D11: { value: null, formula: "=1.e-3", computed: null, style: null },
            D12: { value: null, formula: "=0e0", computed: null, style: null },
            D13: { value: null, formula: "=-1e-7", computed: null, style: null },
            D14: { value: null, formula: "=+1.5E+3", computed: null, style: null },
            D15: { value: null, formula: "=A1+1", computed: null, style: null },
            D16: { value: null, formula: "=A2+1", computed: null, style: null },
            D17: { value: null, formula: '="1e-7"+1', computed: null, style: null },
            D18: { value: null, formula: "=SUM(1e2,2.5e-1)", computed: null, style: null },
            D19: { value: null, formula: "=SUM(1e2,2e3)+1e-1", computed: null, style: null },
            D20: { value: null, formula: "=IF(1e-7>0,1.5E+3,0)", computed: null, style: null },
            D21: { value: null, formula: "='Sheet 2'!E10+2e10", computed: null, style: null },
            D22: { value: null, formula: "=1e309", computed: null, style: null },
            D23: { value: null, formula: "=1e", computed: null, style: null },
            D24: { value: null, formula: "=1e+", computed: null, style: null },
            D25: { value: null, formula: "=1e-", computed: null, style: null },
            D26: { value: null, formula: "=1e2a", computed: null, style: null },
            D27: { value: null, formula: "=1e2e3", computed: null, style: null },
            D28: { value: null, formula: "=1.2.3e4", computed: null, style: null },
            D29: { value: null, formula: "=1e2.5", computed: null, style: null },
            D30: { value: null, formula: "=.e2", computed: null, style: null },
            // Mixed error precedence (left-to-right operand evaluation order)
            F1: { value: null, formula: '="abc"+1/0', computed: null, style: null },
            F2: { value: null, formula: '=1/0+"abc"', computed: null, style: null },
            F3: { value: null, formula: '="abc"*(1/0)', computed: null, style: null },
            F4: { value: null, formula: '=(1/0)*"abc"', computed: null, style: null },
            F5: { value: null, formula: '="abc"/0', computed: null, style: null },
            F6: { value: null, formula: "=A3+1/0", computed: null, style: null },
            F7: { value: null, formula: "=1/0+A3", computed: null, style: null },
            F8: { value: null, formula: "=A9+1/0", computed: null, style: null },
            F9: { value: null, formula: "=1/0+A9", computed: null, style: null },
            F10: { value: null, formula: "=NoSuchSheet!A1+1/0", computed: null, style: null },
            F11: { value: null, formula: "=1/0+NoSuchSheet!A1", computed: null, style: null },
            F12: { value: null, formula: '="abc"+NoSuchSheet!A1', computed: null, style: null },
            F13: { value: null, formula: '=NoSuchSheet!A1+"abc"', computed: null, style: null },
            F14: { value: null, formula: '=1+2/0+"abc"', computed: null, style: null },
            F15: { value: null, formula: '=1+"abc"+2/0', computed: null, style: null },
            F16: { value: null, formula: "=SUM(A9,1)+1/0", computed: null, style: null },
            F17: { value: null, formula: "=1/0+SUM(A9,1)", computed: null, style: null },
            F18: { value: null, formula: '=1+("abc"+1/0)', computed: null, style: null },
            F19: { value: null, formula: '=1+(1/0+"abc")', computed: null, style: null },
            F20: { value: null, formula: '="abc"+-1/0', computed: null, style: null },
            F21: { value: null, formula: '=-1/0+"abc"', computed: null, style: null },
            F22: { value: null, formula: '=IF(1=1,"abc",0)+1/0', computed: null, style: null },
            F23: { value: null, formula: '=1/0+IF(1=1,"abc",0)', computed: null, style: null },
            F24: { value: null, formula: "=A9+A3", computed: null, style: null },
            F25: { value: null, formula: "=A3+A9", computed: null, style: null },
            F26: { value: null, formula: "=A9=1/0", computed: null, style: null },
            F27: { value: null, formula: "=1/0=A9", computed: null, style: null },
            F28: { value: null, formula: '="abc"=1/0', computed: null, style: null },
            F29: { value: null, formula: '="abc"+(1+)', computed: null, style: null },
            F30: { value: null, formula: "=0+1/0", computed: null, style: null },
            F31: { value: null, formula: "=1/0+0", computed: null, style: null },
            F32: { value: null, formula: '="abc"+1e-7', computed: null, style: null },
            F33: { value: null, formula: '=1e-7+"abc"', computed: null, style: null },
            F34: { value: null, formula: "=1e-7+1/0", computed: null, style: null },
            F35: { value: null, formula: "=A9+B1", computed: null, style: null },
            F36: { value: null, formula: "=B1+A9", computed: null, style: null },
            F37: { value: null, formula: "=A3+B1", computed: null, style: null },
            F38: { value: null, formula: "=B1+A3", computed: null, style: null },
            F39: { value: null, formula: '="abc"+(1/0)*2', computed: null, style: null },
            F40: { value: null, formula: '=(1/0)*2+"abc"', computed: null, style: null },
            F41: { value: null, formula: "=XFE1+1/0", computed: null, style: null },
            F42: { value: null, formula: "=1/0+XFE1", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-2",
          name: "Sheet 2",
          cells: {
            E10: { value: 5, formula: null, computed: 5, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const cells = wb.sheets[0].cells;

    expect(cells.D1?.computed).toBe(1e-7);
    expect(cells.D2?.computed).toBe(1500);
    expect(cells.D3?.computed).toBe(2e10);
    expect(cells.D4?.computed).toBe(101);
    expect(cells.D5?.computed).toBe(20000000001);
    expect(cells.D6?.computed).toBe(20000000999);
    expect(cells.D7?.computed).toBe(20000000999);
    expect(cells.D8?.computed).toBe(1);
    expect(cells.D9?.computed).toBe(1500.25);
    expect(cells.D10?.computed).toBe(50);
    expect(cells.D11?.computed).toBe(0.001);
    expect(cells.D12?.computed).toBe(0);
    expect(cells.D13?.computed).toBe(-1e-7);
    expect(cells.D14?.computed).toBe(1500);
    expect(cells.D15?.computed).toBe(1.0000001);
    expect(cells.D16?.computed).toBe(1e21);
    expect(cells.D17?.computed).toBe(1.0000001);
    expect(cells.D18?.computed).toBe(100.25);
    expect(cells.D19?.computed).toBe(2100.1);
    expect(cells.D20?.computed).toBe(1500);
    expect(cells.D21?.computed).toBe(20000000005);
    for (let n = 22; n <= 30; n += 1) {
      expect(cells[`D${n}`]?.computed, `D${n} should be #ERROR!`).toBe("#ERROR!");
    }

    const expectedErrors: Record<string, string> = {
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
      expect(cells[ref]?.computed, `${ref} should be ${expected}`).toBe(expected);
    }
  });

  it("matches host Batch 18 parity: 15-sig-digit IEEE-754 precision, SUM/aggregate text semantics, and unchosen IF syntax validation", () => {
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Batch18",
          cells: {
            A1: { value: 1, formula: null, computed: 1, style: null },
            A2: { value: "abc", formula: null, computed: "abc", style: null },
            A3: { value: "12", formula: null, computed: "12", style: null },
            A4: { value: true, formula: null, computed: true, style: null },
            A5: { value: "", formula: null, computed: "", style: null },
            A6: { value: null, formula: null, computed: null, style: null },
            A7: { value: null, formula: "=1/0", computed: null, style: null },
            A8: { value: null, formula: "=A9", computed: null, style: null },
            A9: { value: null, formula: "=A8", computed: null, style: null },
            // 1. 15-significant-digit IEEE-754 precision (cleans 0.1+0.2, preserves small sci-notation)
            B1: { value: null, formula: "=1e-12+1e-12", computed: null, style: null },
            B2: { value: null, formula: "=1e-12+2e-12", computed: null, style: null },
            B3: { value: null, formula: "=1e-11/2", computed: null, style: null },
            B4: { value: null, formula: "=1e-10/3", computed: null, style: null },
            B5: { value: null, formula: "=1/3", computed: null, style: null },
            B6: { value: null, formula: "=0.1+0.2", computed: null, style: null },
            B7: { value: null, formula: "=0.1+0.2=0.3", computed: null, style: null },
            B8: { value: null, formula: "=1.000000000001+1", computed: null, style: null },
            B9: { value: null, formula: "=1e-15+1e-15", computed: null, style: null },
            B10: { value: null, formula: "=IF(1=1,1e-12+1e-12,0)", computed: null, style: null },
            B11: { value: null, formula: "=IF(1=2,0,1e-12+1e-12)", computed: null, style: null },
            B12: { value: null, formula: "=SUM(1e-12,1e-12)", computed: null, style: null },
            B13: { value: null, formula: "=1e-7/1e5", computed: null, style: null },
            B14: { value: null, formula: "=9007199254740993", computed: null, style: null },
            B15: { value: null, formula: "=0.3-0.1", computed: null, style: null },
            B16: { value: null, formula: "=1.005*100", computed: null, style: null },
            B17: { value: 3.141592653589793, formula: null, computed: 3.141592653589793, style: null },
            B18: { value: null, formula: "=IF(1=1,B17,0)", computed: null, style: null },
            // 2. Aggregate text / boolean / ref / literal semantics
            C1: { value: null, formula: '=SUM(1,"abc")', computed: null, style: null },
            C2: { value: null, formula: '=SUM("abc")', computed: null, style: null },
            C3: { value: null, formula: '=SUM(1,"")', computed: null, style: null },
            C4: { value: null, formula: '=SUM(1,"   ")', computed: null, style: null },
            C5: { value: null, formula: '=SUM("a:b",1)', computed: null, style: null },
            C6: { value: null, formula: '=SUM(1,IF(1=1,"abc",0))', computed: null, style: null },
            C7: { value: null, formula: '=AVERAGE(1,"abc")', computed: null, style: null },
            C8: { value: null, formula: '=AVG(1,"abc")', computed: null, style: null },
            C9: { value: null, formula: '=MIN(1,"abc")', computed: null, style: null },
            C10: { value: null, formula: '=MAX(1,"abc")', computed: null, style: null },
            C11: { value: null, formula: '=SUM(1,"12")', computed: null, style: null },
            C12: { value: null, formula: '=SUM(1," 12.5 ")', computed: null, style: null },
            C13: { value: null, formula: '=SUM(1,IF(1=1,"12",0))', computed: null, style: null },
            C14: { value: null, formula: "=SUM(1,TRUE)", computed: null, style: null },
            C15: { value: null, formula: "=SUM(1,FALSE)", computed: null, style: null },
            C16: { value: null, formula: '=AVERAGE(10,"20")', computed: null, style: null },
            C17: { value: null, formula: "=AVERAGE(10,TRUE)", computed: null, style: null },
            C18: { value: null, formula: '=MIN(10,"2")', computed: null, style: null },
            C19: { value: null, formula: '=MAX(10,"20")', computed: null, style: null },
            C20: { value: null, formula: '=COUNT(1,"abc")', computed: null, style: null },
            C21: { value: null, formula: '=COUNT(1,"2")', computed: null, style: null },
            C22: { value: null, formula: "=COUNT(1,TRUE)", computed: null, style: null },
            C23: { value: null, formula: '=COUNT(1,"")', computed: null, style: null },
            C24: { value: null, formula: "=SUM(A1:A6)", computed: null, style: null },
            C25: { value: null, formula: "=SUM(A1:A6,5)", computed: null, style: null },
            C26: { value: null, formula: "=AVERAGE(A1:A6)", computed: null, style: null },
            C27: { value: null, formula: "=MIN(A1:A6)", computed: null, style: null },
            C28: { value: null, formula: "=MAX(A1:A6)", computed: null, style: null },
            C29: { value: null, formula: "=COUNT(A1:A6)", computed: null, style: null },
            C30: { value: null, formula: "=SUM(A2,1)", computed: null, style: null },
            C31: { value: null, formula: "=SUM(A3,1)", computed: null, style: null },
            C32: { value: null, formula: "=SUM(A4,1)", computed: null, style: null },
            C33: { value: null, formula: "=COUNT(A3,1)", computed: null, style: null },
            C34: { value: null, formula: "=COUNT(A4,1)", computed: null, style: null },
            C35: { value: null, formula: '=SUM(A1:A2,"abc")', computed: null, style: null },
            C36: { value: null, formula: "=SUM('Sheet 2'!A1:A2)", computed: null, style: null },
            C37: { value: null, formula: '=SUM(1,"abc",1/0)', computed: null, style: null },
            C38: { value: null, formula: '=SUM(1,1/0,"abc")', computed: null, style: null },
            C39: { value: null, formula: '=SUM(1,"abc",(1+))', computed: null, style: null },
            C40: { value: null, formula: "=SUM(NoSuchSheet!A1:B2,(1+))", computed: null, style: null },
            // 3. IF unchosen branch syntax validation & arity parity
            D1: { value: null, formula: "=IF(1=1,5,1/0)", computed: null, style: null },
            D2: { value: null, formula: "=IF(1=2,1/0,5)", computed: null, style: null },
            D3: { value: null, formula: "=IF(1=2,A7,5)", computed: null, style: null },
            D4: { value: null, formula: "=IF(1=2,A8,5)", computed: null, style: null },
            D5: { value: null, formula: "=IF(1=2,NoSuchSheet!A1,5)", computed: null, style: null },
            D6: { value: null, formula: "=IF(1=2,XFE1,5)", computed: null, style: null },
            D7: { value: null, formula: "=IF(1=1,5,UnknownFn(1,2))", computed: null, style: null },
            D8: { value: null, formula: '=IF(1=1,5,SUM(1,"abc"))', computed: null, style: null },
            D9: { value: null, formula: '=IF(1=1,5,"a""b,c)")', computed: null, style: null },
            D10: { value: null, formula: "=IF(1=1,5,SUM('Sheet 2'!A1:B2,1))", computed: null, style: null },
            D11: { value: null, formula: "=IF(1=1,5,(1+2)*3)", computed: null, style: null },
            D12: { value: null, formula: "=IF(1=1,5,1=2)", computed: null, style: null },
            D13: { value: null, formula: "=IF(1=2,1/0)", computed: null, style: null },
            D14: { value: null, formula: "=IF(1=1,5,)", computed: null, style: null },
            D15: { value: null, formula: "=IF(1=1,9007199254740993,1/0)", computed: null, style: null },
            D16: { value: null, formula: "=IF(1/0,1,A8)", computed: null, style: null },
            E1: { value: null, formula: "=IF(1=1,5,1+)", computed: null, style: null },
            E2: { value: null, formula: "=IF(1=2,1+,5)", computed: null, style: null },
            E3: { value: null, formula: "=IF(1=1,5,(1+2)", computed: null, style: null },
            E4: { value: null, formula: "=IF(1=1,5,1e)", computed: null, style: null },
            E5: { value: null, formula: "=IF(1=1,5,1e+)", computed: null, style: null },
            E6: { value: null, formula: "=IF(1=1,5,1e2e3)", computed: null, style: null },
            E7: { value: null, formula: "=IF(1=1,5,1.2.3e4)", computed: null, style: null },
            E8: { value: null, formula: "=IF(1=1,5,1@2)", computed: null, style: null },
            E9: { value: null, formula: "=IF(1=1,5,1=)", computed: null, style: null },
            E10: { value: null, formula: "=IF(1=2,1+*2,5)", computed: null, style: null },
            E11: { value: null, formula: "=IF(1=2,1 2,5)", computed: null, style: null },
            E12: { value: null, formula: "=IF(1=1,5,())", computed: null, style: null },
            E13: { value: null, formula: "=IF(1=1,5,SUM(1,2+))", computed: null, style: null },
            E14: { value: null, formula: "=IF(1=2,IF(1=1,1+,2),5)", computed: null, style: null },
            E15: { value: null, formula: "=IF(1=1,1/0,1+)", computed: null, style: null },
            E16: { value: null, formula: "=IF(1/0,1+,5)", computed: null, style: null },
            E17: { value: null, formula: "=IF(1/0,1,1+)", computed: null, style: null },
            E18: { value: null, formula: "=IF(1=1,5,1/0,99)", computed: null, style: null },
            E19: { value: null, formula: "=IF(1=1)", computed: null, style: null },
            E20: { value: null, formula: '=IF(1=2,"unclosed,5)', computed: null, style: null },
            E21: { value: null, formula: "=IF(1=1,5,'Sheet 2'!)", computed: null, style: null },
            E22: { value: null, formula: "=IF(1=1,5,SUM(A1:))", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-2",
          name: "Sheet 2",
          cells: {
            A1: { value: 7, formula: null, computed: 7, style: null },
            A2: { value: "99", formula: null, computed: "99", style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const cells = wb.sheets[0].cells;

    expect(cells.B1?.computed).toBe(2e-12);
    expect(cells.B2?.computed).toBe(3e-12);
    expect(cells.B3?.computed).toBe(5e-12);
    expect(cells.B4?.computed).toBe(Number((1e-10 / 3).toPrecision(15)));
    expect(cells.B5?.computed).toBe(Number((1 / 3).toPrecision(15)));
    expect(cells.B6?.computed).toBe(0.3);
    expect(cells.B7?.computed).toBe(false);
    expect(cells.B8?.computed).toBe(2.000000000001);
    expect(cells.B9?.computed).toBe(2e-15);
    expect(cells.B10?.computed).toBe(2e-12);
    expect(cells.B11?.computed).toBe(2e-12);
    expect(cells.B12?.computed).toBe(2e-12);
    expect(cells.B13?.computed).toBe(1e-12);
    expect(cells.B14?.computed).toBe(9007199254740992);
    expect(cells.B14?.computedNumericText).toBe("9007199254740993");
    expect(cells.B15?.computed).toBe(0.2);
    expect(cells.B16?.computed).toBe(100.5);
    expect(cells.B18?.computed).toBe(3.141592653589793);

    for (const ref of ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C35", "C37"]) {
      expect(cells[ref]?.computed, `${ref} should be #VALUE!`).toBe("#VALUE!");
    }
    expect(cells.C11?.computed).toBe(13);
    expect(cells.C12?.computed).toBe(13.5);
    expect(cells.C13?.computed).toBe(13);
    expect(cells.C14?.computed).toBe(2);
    expect(cells.C15?.computed).toBe(1);
    expect(cells.C16?.computed).toBe(15);
    expect(cells.C17?.computed).toBe(5.5);
    expect(cells.C18?.computed).toBe(2);
    expect(cells.C19?.computed).toBe(20);
    expect(cells.C20?.computed).toBe(1);
    expect(cells.C21?.computed).toBe(2);
    expect(cells.C22?.computed).toBe(2);
    expect(cells.C23?.computed).toBe(1);
    expect(cells.C24?.computed).toBe(1);
    expect(cells.C25?.computed).toBe(6);
    expect(cells.C26?.computed).toBe(1);
    expect(cells.C27?.computed).toBe(1);
    expect(cells.C28?.computed).toBe(1);
    expect(cells.C29?.computed).toBe(1);
    expect(cells.C30?.computed).toBe(1);
    expect(cells.C31?.computed).toBe(1);
    expect(cells.C32?.computed).toBe(1);
    expect(cells.C33?.computed).toBe(1);
    expect(cells.C34?.computed).toBe(1);
    expect(cells.C36?.computed).toBe(7);
    expect(cells.C38?.computed).toBe("#DIV/0!");
    expect(cells.C39?.computed).toBe("#ERROR!");
    expect(cells.C40?.computed).toBe("#ERROR!");

    for (let n = 1; n <= 12; n += 1) {
      expect(cells[`D${n}`]?.computed, `D${n} should be 5`).toBe(5);
    }
    expect(cells.D13?.computed).toBe(false);
    expect(cells.D14?.computed).toBe(5);
    expect(cells.D15?.computed).toBe(9007199254740992);
    expect(cells.D15?.computedNumericText).toBe("9007199254740993");
    expect(cells.D16?.computed).toBe("#DIV/0!");

    for (let n = 1; n <= 22; n += 1) {
      // E18 (=IF(1=1,5,1/0,99)) and E19 (=IF(1=1)) are arity mismatches:
      // upstream 908223.3c5679e262.js @1152471 (ehvA.h) returns #VALUE! for IF arg count < 2 or > 3.
      const expectedErr = (n === 18 || n === 19) ? "#VALUE!" : "#ERROR!";
      expect(cells[`E${n}`]?.computed, `E${n} should be ${expectedErr}`).toBe(expectedErr);
    }
  });

  it("matches host Batch 19 parity: reject hex/bin/oct strings, AVERAGE empty #DIV/0!, doubled-quote/bang sheet names, and trailing empty IF arg", () => {
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Batch19",
          cells: {
            A1: { value: "0x10", formula: null, computed: "0x10", style: null },
            A2: { value: "0b10", formula: null, computed: "0b10", style: null },
            A3: { value: "0o10", formula: null, computed: "0o10", style: null },
            A4: { value: true, formula: null, computed: true, style: null },
            // 1. Reject JS hex/bin/oct numeric strings
            B1: { value: null, formula: '="0x10"+1', computed: null, style: null },
            B2: { value: null, formula: '="0b10"+1', computed: null, style: null },
            B3: { value: null, formula: '="0o10"+1', computed: null, style: null },
            B4: { value: null, formula: '="0XFF"+0', computed: null, style: null },
            B5: { value: null, formula: '="0B11"*2', computed: null, style: null },
            B6: { value: null, formula: '="0O77"-1', computed: null, style: null },
            B7: { value: null, formula: '=" 0x10 "+1', computed: null, style: null },
            B8: { value: null, formula: '=-"0x10"', computed: null, style: null },
            B9: { value: null, formula: '=+"0x10"', computed: null, style: null },
            B10: { value: null, formula: "=A1+1", computed: null, style: null },
            B11: { value: null, formula: '=IF(1=1,"0x10",0)+1', computed: null, style: null },
            B12: { value: null, formula: '=SUM("0x10",1)', computed: null, style: null },
            B13: { value: null, formula: '=SUM("0b10",1)', computed: null, style: null },
            B14: { value: null, formula: '=SUM("0o10",1)', computed: null, style: null },
            B15: { value: null, formula: '=SUM("0XFF")', computed: null, style: null },
            B16: { value: null, formula: '=AVERAGE("0x10",10)', computed: null, style: null },
            B17: { value: null, formula: '=AVG("0b10",10)', computed: null, style: null },
            B18: { value: null, formula: '=MIN("0x10",10)', computed: null, style: null },
            B19: { value: null, formula: '=MAX("0o10",10)', computed: null, style: null },
            B20: { value: null, formula: '=SUM(1,IF(1=1,"0x10",0))', computed: null, style: null },
            B21: { value: null, formula: '=COUNT("0x10",10)', computed: null, style: null },
            B22: { value: null, formula: "=SUM(A1:A3,5)", computed: null, style: null },
            B23: { value: null, formula: "=SUM(A1,5)", computed: null, style: null },
            B24: { value: null, formula: "=AVERAGE(A1,10)", computed: null, style: null },
            B25: { value: null, formula: "=AVERAGE(A1:A3)", computed: null, style: null },
            B26: { value: null, formula: "=COUNT(A1:A3)", computed: null, style: null },
            B27: { value: null, formula: '="0x10"=16', computed: null, style: null },
            B28: { value: null, formula: '="0b10"=2', computed: null, style: null },
            B29: { value: null, formula: '="0o10"=8', computed: null, style: null },
            B30: { value: null, formula: "=A1=16", computed: null, style: null },
            B31: { value: null, formula: '="12"+1', computed: null, style: null },
            B32: { value: null, formula: '="012"+1', computed: null, style: null },
            B33: { value: null, formula: '="1.5e2"+1', computed: null, style: null },
            B34: { value: null, formula: '=" 12.5 "+1', computed: null, style: null },
            B35: { value: null, formula: '=ABS("0x10")', computed: null, style: null },
            B36: { value: null, formula: '=ROUND("0x10",0)', computed: null, style: null },
            // 2. AVERAGE / AVG with zero numeric inputs -> #DIV/0!
            C1: { value: null, formula: "=AVERAGE()", computed: null, style: null },
            C2: { value: null, formula: "=AVG()", computed: null, style: null },
            C3: { value: null, formula: "=AVERAGE(Z98:Z99)", computed: null, style: null },
            C4: { value: null, formula: "=AVG(Z98:Z99)", computed: null, style: null },
            C5: { value: null, formula: "=AVERAGE(A1)", computed: null, style: null },
            C6: { value: null, formula: "=AVERAGE(A4)", computed: null, style: null },
            C7: { value: null, formula: "=AVERAGE(Z99)", computed: null, style: null },
            C8: { value: null, formula: "=AVERAGE(Z98:Z99)+1", computed: null, style: null },
            C9: { value: null, formula: '=AVERAGE("abc")', computed: null, style: null },
            C10: { value: null, formula: '=AVERAGE("0x10")', computed: null, style: null },
            C11: { value: null, formula: "=AVERAGE(Z98:Z99,10)", computed: null, style: null },
            C12: { value: null, formula: "=AVG(10,20)", computed: null, style: null },
            C13: { value: null, formula: "=IF(1=2,AVERAGE(Z98:Z99),5)", computed: null, style: null },
            C14: { value: null, formula: "=IF(1=1,AVERAGE(Z98:Z99),5)", computed: null, style: null },
            // 3. Doubled single quotes & '!' inside single-quoted sheet names
            D1: { value: null, formula: "='Sheet''s'!A1", computed: null, style: null },
            D2: { value: null, formula: "='Sheet''s'!A2", computed: null, style: null },
            D3: { value: null, formula: "='Sheet''s'!A3", computed: null, style: null },
            D4: { value: null, formula: "='Sheet''s'!A1+5", computed: null, style: null },
            D5: { value: null, formula: "=SUM('Sheet''s'!A1:A1,5)", computed: null, style: null },
            D6: { value: null, formula: "=SUM('Sheet''s'!A1,5)", computed: null, style: null },
            D7: { value: null, formula: "=IF(1=1,'Sheet''s'!A2,\"no\")", computed: null, style: null },
            D8: { value: null, formula: "='Q1!Plan'!A1", computed: null, style: null },
            D9: { value: null, formula: "='Q1!Plan'!A2", computed: null, style: null },
            D10: { value: null, formula: "='Q1!Plan'!A1+3", computed: null, style: null },
            D11: { value: null, formula: "=SUM('Q1!Plan'!A1:A1,2)", computed: null, style: null },
            D12: { value: null, formula: "='Wow!''s'!A1", computed: null, style: null },
            D13: { value: null, formula: "=SUM('Wow!''s'!A1:A1,1)", computed: null, style: null },
            D14: { value: null, formula: "='Wow!''s'!A1+1", computed: null, style: null },
            D15: { value: null, formula: "='O''Brien''s, Data'!A1", computed: null, style: null },
            D16: { value: null, formula: "=SUM('O''Brien''s, Data'!A1,2)", computed: null, style: null },
            // 4. Trailing empty IF third argument vs omitted third argument
            E1: { value: null, formula: "=IF(1=1,5,)", computed: null, style: null },
            E2: { value: null, formula: "=IF(1=2,5,)", computed: null, style: null },
            E3: { value: null, formula: "=IF(1=2,5, )", computed: null, style: null },
            E4: { value: null, formula: "=IF(1=2,5)", computed: null, style: null },
            E5: { value: null, formula: "=IF(1=2,5,)+1", computed: null, style: null },
            E6: { value: null, formula: "=IF(1=2,5,)=0", computed: null, style: null },
            E7: { value: null, formula: "=IF(1=1,5,1/0,)", computed: null, style: null },
            E8: { value: null, formula: "=IF(1/0,5,)", computed: null, style: null },
            E9: { value: null, formula: "=IF(1=2,1+,)", computed: null, style: null },
            E10: { value: null, formula: "=IF(1=1,IF(1=2,5,),9)", computed: null, style: null },
            E11: { value: null, formula: "=SUM(IF(1=2,5,),1)", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-quote",
          name: "Sheet's",
          cells: {
            A1: { value: 11, formula: null, computed: 11, style: null },
            A2: { value: "hello", formula: null, computed: "hello", style: null },
            A3: { value: 9007199254740992, numericSourceText: "9007199254740993", formula: null, computed: 9007199254740992, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-bang",
          name: "Q1!Plan",
          cells: {
            A1: { value: 22, formula: null, computed: 22, style: null },
            A2: { value: "world", formula: null, computed: "world", style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-both",
          name: "Wow!'s",
          cells: {
            A1: { value: 33, formula: null, computed: 33, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-comma",
          name: "O'Brien's, Data",
          cells: {
            A1: { value: 44, formula: null, computed: 44, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const cells = wb.sheets[0].cells;

    for (let n = 1; n <= 20; n += 1) {
      expect(cells[`B${n}`]?.computed, `B${n} should be #VALUE!`).toBe("#VALUE!");
    }
    expect(cells.B21?.computed).toBe(1);
    expect(cells.B22?.computed).toBe(5);
    expect(cells.B23?.computed).toBe(5);
    expect(cells.B24?.computed).toBe(10);
    expect(cells.B25?.computed).toBe("#DIV/0!");
    expect(cells.B26?.computed).toBe(0);
    expect(cells.B27?.computed).toBe(false);
    expect(cells.B28?.computed).toBe(false);
    expect(cells.B29?.computed).toBe(false);
    expect(cells.B30?.computed).toBe(false);
    expect(cells.B31?.computed).toBe(13);
    expect(cells.B32?.computed).toBe(13);
    expect(cells.B33?.computed).toBe(151);
    expect(cells.B34?.computed).toBe(13.5);
    expect(cells.B35?.computed).toBe("#VALUE!");
    expect(cells.B36?.computed).toBe("#VALUE!");

    for (let n = 1; n <= 8; n += 1) {
      expect(cells[`C${n}`]?.computed, `C${n} should be #DIV/0!`).toBe("#DIV/0!");
    }
    expect(cells.C9?.computed).toBe("#VALUE!");
    expect(cells.C10?.computed).toBe("#VALUE!");
    expect(cells.C11?.computed).toBe(10);
    expect(cells.C12?.computed).toBe(15);
    expect(cells.C13?.computed).toBe(5);
    expect(cells.C14?.computed).toBe("#DIV/0!");

    expect(cells.D1?.computed).toBe(11);
    expect(cells.D2?.computed).toBe("hello");
    expect(cells.D3?.computed).toBe(9007199254740992);
    expect(cells.D3?.computedNumericText).toBe("9007199254740993");
    expect(cells.D4?.computed).toBe(16);
    expect(cells.D5?.computed).toBe(16);
    expect(cells.D6?.computed).toBe(16);
    expect(cells.D7?.computed).toBe("hello");
    expect(cells.D8?.computed).toBe(22);
    expect(cells.D9?.computed).toBe("world");
    expect(cells.D10?.computed).toBe(25);
    expect(cells.D11?.computed).toBe(24);
    expect(cells.D12?.computed).toBe(33);
    expect(cells.D13?.computed).toBe(34);
    expect(cells.D14?.computed).toBe(34);
    expect(cells.D15?.computed).toBe(44);
    expect(cells.D16?.computed).toBe(46);

    expect(cells.E1?.computed).toBe(5);
    expect(cells.E2?.computed).toBe(0);
    expect(cells.E3?.computed).toBe(0);
    expect(cells.E4?.computed).toBe(false);
    expect(cells.E5?.computed).toBe(1);
    expect(cells.E6?.computed).toBe(true);
    // E7 (=IF(1=1,5,1/0,)): 4th trailing empty arg is MissingArg in 243078 @25900;
    // ehvA.h (908223 @1152471) returns #VALUE! for IF arg count > 3.
    expect(cells.E7?.computed).toBe("#VALUE!");
    expect(cells.E8?.computed).toBe("#DIV/0!");
    expect(cells.E9?.computed).toBe("#ERROR!");
    expect(cells.E10?.computed).toBe(0);
    expect(cells.E11?.computed).toBe(1);
  });

  it("Batch 20 parity: parseDecimalNumberString on CSV/XLSX import, empty IF/SUM/AVERAGE args, ''!A1, Excel type-rank compare, ABS/ROUND, and trimmed quoted sheet names", async () => {
    const encoder = new TextEncoder();

    // 1. Delimited (CSV & TSV) import rejects hex/bin/oct/Infinity/NaN/padded strings while preserving decimals & long ints
    for (const [fmt, sep] of [["csv", ","], ["tsv", "\t"]] as const) {
      const raw = `0x10${sep}0b10${sep}0o10${sep}0XFF${sep}Infinity${sep}NaN${sep}12.5${sep}1.5e2${sep} 42 ${sep}   ${sep}9007199254740993\n`;
      const { snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>({
        artifactType: "spreadsheet",
        filePath: `/virtual/batch20.${fmt}`,
        sourceFormat: fmt,
        sourceBytesBase64: bytesToBase64(encoder.encode(raw)),
      });
      try {
        const c = snapshot.state.sheets[0].cells;
        expect(c.A1?.value, `${fmt} A1`).toBe("0x10");
        expect(c.B1?.value, `${fmt} B1`).toBe("0b10");
        expect(c.C1?.value, `${fmt} C1`).toBe("0o10");
        expect(c.D1?.value, `${fmt} D1`).toBe("0XFF");
        expect(c.E1?.value, `${fmt} E1`).toBe("Infinity");
        expect(c.F1?.value, `${fmt} F1`).toBe("NaN");
        expect(c.G1?.value, `${fmt} G1`).toBe(12.5);
        expect(c.H1?.value, `${fmt} H1`).toBe(150);
        expect(c.I1?.value, `${fmt} I1`).toBe(" 42 ");
        expect(c.J1?.value, `${fmt} J1`).toBe("   ");
        expect(c.K1?.value, `${fmt} K1`).toBe(9007199254740992);
        expect(c.K1?.numericSourceText, `${fmt} K1 exact`).toBe("9007199254740993");
      } finally {
        await artifactSessionClient.close(snapshot.sessionId).catch(() => {});
      }
    }

    // 2. XLSX <v> numeric import rejects hex/bin/oct/Infinity/NaN while preserving decimals & long ints
    const xlsxBytes = writeStoredZip(new Map([
      ["[Content_Types].xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        "</Types>",
      )],
      ["_rels/.rels", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        "</Relationships>",
      )],
      ["xl/workbook.xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="Num" sheetId="1" r:id="rId1"/></sheets></workbook>',
      )],
      ["xl/_rels/workbook.xml.rels", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        "</Relationships>",
      )],
      ["xl/worksheets/sheet1.xml", encoder.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">' +
        '<c r="A1"><v>0x10</v></c><c r="B1"><v>0b10</v></c><c r="C1"><v>0o10</v></c>' +
        '<c r="D1"><v>0XFF</v></c><c r="E1"><v>Infinity</v></c><c r="F1"><v>NaN</v></c>' +
        '<c r="G1"><v>12.5</v></c><c r="H1"><v>9007199254740993</v></c>' +
        "</row></sheetData></worksheet>",
      )],
    ]));
    const parsedXlsx = await parseXlsxBytesToState(xlsxBytes);
    const xc = parsedXlsx.sheets[0].cells;
    expect(xc.A1?.value).toBe("0x10");
    expect(xc.B1?.value).toBe("0b10");
    expect(xc.C1?.value).toBe("0o10");
    expect(xc.D1?.value).toBe("0XFF");
    expect(xc.E1?.value).toBe("Infinity");
    expect(xc.F1?.value).toBe("NaN");
    expect(xc.G1?.value).toBe(12.5);
    expect(xc.H1?.value).toBe(9007199254740992);
    expect(xc.H1?.numericSourceText).toBe("9007199254740993");

    // 3. Formula evaluation parity
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Batch20",
          cells: {
            A4: { value: "", formula: null, computed: "", style: null },
            A5: { value: -5, formula: null, computed: -5, style: null },
            A6: { value: 2, formula: null, computed: 2, style: null },
            // Empty 2nd IF arg
            B1: { value: null, formula: "=IF(1=1,,5)", computed: null, style: null },
            B2: { value: null, formula: "=IF(1=2,,5)", computed: null, style: null },
            B3: { value: null, formula: "=IF(1=1, ,5)", computed: null, style: null },
            B4: { value: null, formula: "=IF(1=1,,)", computed: null, style: null },
            B5: { value: null, formula: "=IF(1=2,,)", computed: null, style: null },
            B6: { value: null, formula: "=IF(1=1,)", computed: null, style: null },
            B7: { value: null, formula: "=IF(1=2,)", computed: null, style: null },
            B8: { value: null, formula: "=IF(1=1,,1/0)", computed: null, style: null },
            B9: { value: null, formula: "=IF(1=1,,1+)", computed: null, style: null },
            B10: { value: null, formula: "=IF(1=1,,5)+1", computed: null, style: null },
            B11: { value: null, formula: "=IF(1/0,,5)", computed: null, style: null },
            B12: { value: null, formula: "=IF(1=1,,5)=0", computed: null, style: null },
            B13: { value: null, formula: "=IF(1=1,5,IF(1=1,,9))", computed: null, style: null },
            B14: { value: null, formula: "=IF(1=2,5,IF(1=1,,9))", computed: null, style: null },
            B15: { value: null, formula: "=IF(1=1,,1/0,)", computed: null, style: null },
            // Empty comma args in aggregates
            C1: { value: null, formula: "=SUM(,)", computed: null, style: null },
            C2: { value: null, formula: "=SUM(,,)", computed: null, style: null },
            C3: { value: null, formula: "=SUM(,5)", computed: null, style: null },
            C4: { value: null, formula: "=SUM(5,)", computed: null, style: null },
            C5: { value: null, formula: "=SUM(1,,2)", computed: null, style: null },
            C6: { value: null, formula: "=AVERAGE(,)", computed: null, style: null },
            C7: { value: null, formula: "=AVG(,)", computed: null, style: null },
            C8: { value: null, formula: "=AVERAGE(10,,20)", computed: null, style: null },
            C9: { value: null, formula: "=MIN(,)", computed: null, style: null },
            C10: { value: null, formula: "=MAX(,)", computed: null, style: null },
            C11: { value: null, formula: "=COUNT(,)", computed: null, style: null },
            C12: { value: null, formula: "=COUNT(,10)", computed: null, style: null },
            C13: { value: null, formula: "=IF(1=1,5,SUM(,))", computed: null, style: null },
            C14: { value: null, formula: "=IF(1=1,5,SUM(1,,2))", computed: null, style: null },
            C15: { value: null, formula: "=SUM(,1+)", computed: null, style: null },
            C16: { value: null, formula: '=SUM(1,"abc",)', computed: null, style: null },
            C17: { value: null, formula: "=SUM((,))", computed: null, style: null },
            // Empty quoted sheet name ''!A1 -> #REF!
            D1: { value: null, formula: "=''!A1", computed: null, style: null },
            D2: { value: null, formula: "=''!A1+1", computed: null, style: null },
            D3: { value: null, formula: "=SUM(''!A1:A2)", computed: null, style: null },
            D4: { value: null, formula: "=SUM(''!A1)", computed: null, style: null },
            D5: { value: null, formula: "=IF(1=1,''!A1,5)", computed: null, style: null },
            D6: { value: null, formula: "=IF(1=1,5,''!A1)", computed: null, style: null },
            D7: { value: null, formula: "='   '!A1", computed: null, style: null },
            // Excel type-rank ordering: number < text < boolean
            E1: { value: null, formula: '=100<"2"', computed: null, style: null },
            E2: { value: null, formula: '="2">100', computed: null, style: null },
            E3: { value: null, formula: '="2"=2', computed: null, style: null },
            E4: { value: null, formula: '="2"<>2', computed: null, style: null },
            E5: { value: null, formula: '="0x10">16', computed: null, style: null },
            E6: { value: null, formula: '=1<"a"', computed: null, style: null },
            E7: { value: null, formula: '="a">1', computed: null, style: null },
            E8: { value: null, formula: '="zzz"<FALSE', computed: null, style: null },
            E9: { value: null, formula: '=FALSE>"zzz"', computed: null, style: null },
            E10: { value: null, formula: '="a"<TRUE', computed: null, style: null },
            E11: { value: null, formula: "=100<FALSE", computed: null, style: null },
            E12: { value: null, formula: "=TRUE>100", computed: null, style: null },
            E13: { value: null, formula: "=0=FALSE", computed: null, style: null },
            E14: { value: null, formula: "=1=TRUE", computed: null, style: null },
            E15: { value: null, formula: "=0<>FALSE", computed: null, style: null },
            E16: { value: null, formula: "=FALSE<TRUE", computed: null, style: null },
            E17: { value: null, formula: "=TRUE>FALSE", computed: null, style: null },
            E18: { value: null, formula: "=1=1=TRUE", computed: null, style: null },
            E19: { value: null, formula: "=Z99=0", computed: null, style: null },
            E20: { value: null, formula: '=Z99=""', computed: null, style: null },
            E21: { value: null, formula: '=Z99="0"', computed: null, style: null },
            E22: { value: null, formula: "=Z99=FALSE", computed: null, style: null },
            E23: { value: null, formula: "=Z99<TRUE", computed: null, style: null },
            E24: { value: null, formula: "=Z99=TRUE", computed: null, style: null },
            E25: { value: null, formula: "=A4=0", computed: null, style: null },
            E26: { value: null, formula: "=A4=Z99", computed: null, style: null },
            E27: { value: null, formula: '=(1/0)<"a"', computed: null, style: null },
            E28: { value: null, formula: '="a"<(1/0)', computed: null, style: null },
            // ABS & ROUND parity
            F1: { value: null, formula: "=ABS(-5)", computed: null, style: null },
            F2: { value: null, formula: "=ABS(3.5)", computed: null, style: null },
            F3: { value: null, formula: '=ABS("-5")', computed: null, style: null },
            F4: { value: null, formula: '=ABS("0x10")', computed: null, style: null },
            F5: { value: null, formula: "=ABS(TRUE)", computed: null, style: null },
            F6: { value: null, formula: "=ABS(FALSE)", computed: null, style: null },
            F7: { value: null, formula: "=ABS()", computed: null, style: null },
            F8: { value: null, formula: "=ABS(Z99)", computed: null, style: null },
            F9: { value: null, formula: "=ABS(A5:A6)", computed: null, style: null },
            F10: { value: null, formula: "=ABS(-5)*2", computed: null, style: null },
            F11: { value: null, formula: "=ABS(1/0)", computed: null, style: null },
            F12: { value: null, formula: "=ABS(,)", computed: null, style: null },
            F13: { value: null, formula: "=ABS(1+)", computed: null, style: null },
            F14: { value: null, formula: "=ROUND(3.14159,2)", computed: null, style: null },
            F15: { value: null, formula: "=ROUND(2.5,0)", computed: null, style: null },
            F16: { value: null, formula: "=ROUND(-2.5,0)", computed: null, style: null },
            F17: { value: null, formula: "=ROUND(2.5)", computed: null, style: null },
            F18: { value: null, formula: "=ROUND(-0.1,0)", computed: null, style: null },
            F19: { value: null, formula: "=ROUND(1234,-2)", computed: null, style: null },
            F20: { value: null, formula: "=ROUND(1250,-2)", computed: null, style: null },
            F21: { value: null, formula: "=ROUND(-1250,-2)", computed: null, style: null },
            F22: { value: null, formula: "=ROUND(3.14,1.9)", computed: null, style: null },
            F23: { value: null, formula: '=ROUND("0x10",0)', computed: null, style: null },
            F24: { value: null, formula: '=ROUND(3.14,"0x10")', computed: null, style: null },
            F25: { value: null, formula: "=ROUND(1/0,0)", computed: null, style: null },
            F26: { value: null, formula: "=ROUND(,)", computed: null, style: null },
            F27: { value: null, formula: "=ROUND(3.14159,2)+1", computed: null, style: null },
            // Trimmed quoted sheet names
            G1: { value: null, formula: "=' Sheet''s '!A1", computed: null, style: null },
            G2: { value: null, formula: "=SUM(' Sheet''s '!A1:A1,5)", computed: null, style: null },
            G3: { value: null, formula: "=SUM(' Sheet''s '!A1,5)", computed: null, style: null },
            G4: { value: null, formula: "=' Sheet''s '!A1+1", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-quote",
          name: "Sheet's",
          cells: {
            A1: { value: 11, formula: null, computed: 11, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const cells = wb.sheets[0].cells;

    expect(cells.B1?.computed).toBe(0);
    expect(cells.B2?.computed).toBe(5);
    expect(cells.B3?.computed).toBe(0);
    expect(cells.B4?.computed).toBe(0);
    expect(cells.B5?.computed).toBe(0);
    expect(cells.B6?.computed).toBe(0);
    expect(cells.B7?.computed).toBe(false);
    expect(cells.B8?.computed).toBe(0);
    expect(cells.B9?.computed).toBe("#ERROR!");
    expect(cells.B10?.computed).toBe(1);
    expect(cells.B11?.computed).toBe("#DIV/0!");
    expect(cells.B12?.computed).toBe(true);
    expect(cells.B13?.computed).toBe(5);
    expect(cells.B14?.computed).toBe(0);
    // B15 (=IF(1=1,,1/0,)): 4th trailing empty arg is MissingArg in 243078 @25900;
    // ehvA.h (908223 @1152471) returns #VALUE! for IF arg count > 3.
    expect(cells.B15?.computed).toBe("#VALUE!");

    expect(cells.C1?.computed).toBe(0);
    expect(cells.C2?.computed).toBe(0);
    expect(cells.C3?.computed).toBe(5);
    expect(cells.C4?.computed).toBe(5);
    expect(cells.C5?.computed).toBe(3);
    expect(cells.C6?.computed).toBe("#DIV/0!");
    expect(cells.C7?.computed).toBe("#DIV/0!");
    expect(cells.C8?.computed).toBe(15);
    expect(cells.C9?.computed).toBe(0);
    expect(cells.C10?.computed).toBe(0);
    expect(cells.C11?.computed).toBe(0);
    expect(cells.C12?.computed).toBe(1);
    expect(cells.C13?.computed).toBe(5);
    expect(cells.C14?.computed).toBe(5);
    expect(cells.C15?.computed).toBe("#ERROR!");
    expect(cells.C16?.computed).toBe("#VALUE!");
    expect(cells.C17?.computed).toBe("#ERROR!");

    expect(cells.D1?.computed).toBe("#REF!");
    expect(cells.D2?.computed).toBe("#REF!");
    expect(cells.D3?.computed).toBe("#REF!");
    expect(cells.D4?.computed).toBe("#REF!");
    expect(cells.D5?.computed).toBe("#REF!");
    expect(cells.D6?.computed).toBe(5);
    expect(cells.D7?.computed).toBe("#REF!");

    expect(cells.E1?.computed).toBe(true);
    expect(cells.E2?.computed).toBe(true);
    expect(cells.E3?.computed).toBe(false);
    expect(cells.E4?.computed).toBe(true);
    expect(cells.E5?.computed).toBe(true);
    expect(cells.E6?.computed).toBe(true);
    expect(cells.E7?.computed).toBe(true);
    expect(cells.E8?.computed).toBe(true);
    expect(cells.E9?.computed).toBe(true);
    expect(cells.E10?.computed).toBe(true);
    expect(cells.E11?.computed).toBe(true);
    expect(cells.E12?.computed).toBe(true);
    expect(cells.E13?.computed).toBe(false);
    expect(cells.E14?.computed).toBe(false);
    expect(cells.E15?.computed).toBe(true);
    expect(cells.E16?.computed).toBe(true);
    expect(cells.E17?.computed).toBe(true);
    expect(cells.E18?.computed).toBe(true);
    expect(cells.E19?.computed).toBe(true);
    expect(cells.E20?.computed).toBe(true);
    expect(cells.E21?.computed).toBe(false);
    expect(cells.E22?.computed).toBe(true);
    expect(cells.E23?.computed).toBe(true);
    expect(cells.E24?.computed).toBe(false);
    expect(cells.E25?.computed).toBe(false);
    expect(cells.E26?.computed).toBe(true);
    expect(cells.E27?.computed).toBe("#DIV/0!");
    expect(cells.E28?.computed).toBe("#DIV/0!");

    expect(cells.F1?.computed).toBe(5);
    expect(cells.F2?.computed).toBe(3.5);
    expect(cells.F3?.computed).toBe(5);
    expect(cells.F4?.computed).toBe("#VALUE!");
    expect(cells.F5?.computed).toBe(1);
    expect(cells.F6?.computed).toBe(0);
    expect(cells.F7?.computed).toBe("#ERROR!");
    expect(cells.F8?.computed).toBe(0);
    expect(cells.F9?.computed).toBe("#VALUE!");
    expect(cells.F10?.computed).toBe(10);
    expect(cells.F11?.computed).toBe("#DIV/0!");
    expect(cells.F12?.computed).toBe("#ERROR!");
    expect(cells.F13?.computed).toBe("#ERROR!");
    expect(cells.F14?.computed).toBe(3.14);
    expect(cells.F15?.computed).toBe(3);
    expect(cells.F16?.computed).toBe(-3);
    expect(cells.F17?.computed).toBe("#ERROR!");
    expect(cells.F18?.computed).toBe(0);
    expect(cells.F19?.computed).toBe(1200);
    expect(cells.F20?.computed).toBe(1300);
    expect(cells.F21?.computed).toBe(-1300);
    expect(cells.F22?.computed).toBe(3.1);
    expect(cells.F23?.computed).toBe("#VALUE!");
    expect(cells.F24?.computed).toBe("#VALUE!");
    expect(cells.F25?.computed).toBe("#DIV/0!");
    expect(cells.F26?.computed).toBe("#ERROR!");
    expect(cells.F27?.computed).toBe(4.14);

    expect(cells.G1?.computed).toBe(11);
    expect(cells.G2?.computed).toBe(16);
    expect(cells.G3?.computed).toBe(16);
    expect(cells.G4?.computed).toBe(12);
  });

  it("Batch 21 parity: reject single-quoted literals, case-insensitive text compare, and exact decimal ROUND", () => {
    const workbook = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: "Hello", formula: null, computed: "Hello", style: null },
            A2: { value: "1.005", formula: null, computed: "1.005", style: null },

            // 1. Single-quoted string literals rejected outside sheet names
            B1: { value: null, formula: "='abc'", computed: null, style: null },
            B2: { value: null, formula: "=''", computed: null, style: null },
            B3: { value: null, formula: "=('abc')", computed: null, style: null },
            B4: { value: null, formula: "='abc'=\"abc\"", computed: null, style: null },
            B5: { value: null, formula: "=IF('abc'=\"abc\",1,2)", computed: null, style: null },
            B6: { value: null, formula: "=IF(1=1,'abc',\"no\")", computed: null, style: null },
            B7: { value: null, formula: "=SUM('abc',1)", computed: null, style: null },
            B8: { value: null, formula: "='Sheet''s'!A1", computed: null, style: null },
            B9: { value: null, formula: "='A=B'!A1=\"x\"", computed: null, style: null },
            B10: { value: null, formula: '="a""b"', computed: null, style: null },
            B11: { value: null, formula: '=""', computed: null, style: null },

            // 2. Case-insensitive, accent-sensitive Excel text comparisons
            C1: { value: null, formula: '="a"="A"', computed: null, style: null },
            C2: { value: null, formula: '="Apple"="apple"', computed: null, style: null },
            C3: { value: null, formula: '="abc"<>"ABC"', computed: null, style: null },
            C4: { value: null, formula: '="a"<"A"', computed: null, style: null },
            C5: { value: null, formula: '="a"<="A"', computed: null, style: null },
            C6: { value: null, formula: '="a">"A"', computed: null, style: null },
            C7: { value: null, formula: '="a">="A"', computed: null, style: null },
            C8: { value: null, formula: '="a"<"B"', computed: null, style: null },
            C9: { value: null, formula: '="b">"A"', computed: null, style: null },
            C10: { value: null, formula: '="café"="CAFÉ"', computed: null, style: null },
            C11: { value: null, formula: '="café"="cafe"', computed: null, style: null },
            C12: { value: null, formula: '=IF("apple"="APPLE",1,0)', computed: null, style: null },
            C13: { value: null, formula: '=A1="hello"', computed: null, style: null },
            C14: { value: null, formula: '="ß"="ss"', computed: null, style: null },

            // 3. Exact decimal ROUND (half away from zero, clamped [-10, 10], -0 -> 0)
            D1: { value: null, formula: "=ROUND(1.005,2)", computed: null, style: null },
            D2: { value: null, formula: "=ROUND(2.675,2)", computed: null, style: null },
            D3: { value: null, formula: "=ROUND(-1.005,2)", computed: null, style: null },
            D4: { value: null, formula: "=ROUND(-2.675,2)", computed: null, style: null },
            D5: { value: null, formula: "=ROUND(1.255,2)", computed: null, style: null },
            D6: { value: null, formula: "=ROUND(35.855,2)", computed: null, style: null },
            D7: { value: null, formula: "=ROUND(0.005,2)", computed: null, style: null },
            D8: { value: null, formula: "=ROUND(-0.005,2)", computed: null, style: null },
            D9: { value: null, formula: "=ROUND(9.999,2)", computed: null, style: null },
            D10: { value: null, formula: "=ROUND(99.995,2)", computed: null, style: null },
            D11: { value: null, formula: "=ROUND(0.004999999999999999,2)", computed: null, style: null },
            D12: { value: null, formula: "=ROUND(5000000000,-10)", computed: null, style: null },
            D13: { value: null, formula: "=ROUND(-5000000000,-10)", computed: null, style: null },
            D14: { value: null, formula: "=ROUND(1.255e12,-10)", computed: null, style: null },
            D15: { value: null, formula: "=ROUND(1.5e-7,7)", computed: null, style: null },
            D16: { value: null, formula: "=ROUND(0.0000005,6)", computed: null, style: null },
            D17: { value: null, formula: "=ROUND(1.00000000005,15)", computed: null, style: null },
            D18: { value: null, formula: "=ROUND(5000000000,-15)", computed: null, style: null },
            D19: { value: null, formula: "=ROUND(-0.004,2)", computed: null, style: null },
            D20: { value: null, formula: "=ROUND(-0,0)", computed: null, style: null },
            D21: { value: null, formula: "=ROUND(1.005,2)+1", computed: null, style: null },
            D22: { value: null, formula: "=ROUND(A2,2)", computed: null, style: null },
            D23: { value: null, formula: "=ROUND(1e-20,10)", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-quote",
          name: "Sheet's",
          cells: { A1: { value: 11, formula: null, computed: 11, style: null } },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-eq",
          name: "A=B",
          cells: { A1: { value: "X", formula: null, computed: "X", style: null } },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(workbook);
    const cells = workbook.sheets[0].cells;

    expect(cells.B1?.computed).toBe("#ERROR!");
    expect(cells.B2?.computed).toBe("#ERROR!");
    expect(cells.B3?.computed).toBe("#ERROR!");
    expect(cells.B4?.computed).toBe("#ERROR!");
    expect(cells.B5?.computed).toBe("#ERROR!");
    expect(cells.B6?.computed).toBe("#ERROR!");
    expect(cells.B7?.computed).toBe("#ERROR!");
    expect(cells.B8?.computed).toBe(11);
    expect(cells.B9?.computed).toBe(true);
    expect(cells.B10?.computed).toBe('a"b');
    expect(cells.B11?.computed).toBe("");

    expect(cells.C1?.computed).toBe(true);
    expect(cells.C2?.computed).toBe(true);
    expect(cells.C3?.computed).toBe(false);
    expect(cells.C4?.computed).toBe(false);
    expect(cells.C5?.computed).toBe(true);
    expect(cells.C6?.computed).toBe(false);
    expect(cells.C7?.computed).toBe(true);
    expect(cells.C8?.computed).toBe(true);
    expect(cells.C9?.computed).toBe(true);
    expect(cells.C10?.computed).toBe(true);
    expect(cells.C11?.computed).toBe(false);
    expect(cells.C12?.computed).toBe(1);
    expect(cells.C13?.computed).toBe(true);
    expect(cells.C14?.computed).toBe(false);

    expect(cells.D1?.computed).toBe(1.01);
    expect(cells.D2?.computed).toBe(2.68);
    expect(cells.D3?.computed).toBe(-1.01);
    expect(cells.D4?.computed).toBe(-2.68);
    expect(cells.D5?.computed).toBe(1.26);
    expect(cells.D6?.computed).toBe(35.86);
    expect(cells.D7?.computed).toBe(0.01);
    expect(cells.D8?.computed).toBe(-0.01);
    expect(cells.D9?.computed).toBe(10);
    expect(cells.D10?.computed).toBe(100);
    expect(cells.D11?.computed).toBe(0);
    expect(cells.D12?.computed).toBe(10000000000);
    expect(cells.D13?.computed).toBe(-10000000000);
    expect(cells.D14?.computed).toBe(1.26e12);
    expect(cells.D15?.computed).toBe(2e-7);
    expect(cells.D16?.computed).toBe(0.000001);
    expect(cells.D17?.computed).toBe(1.0000000001);
    expect(cells.D18?.computed).toBe(10000000000);
    expect(Object.is(cells.D19?.computed, 0)).toBe(true);
    expect(Object.is(cells.D20?.computed, 0)).toBe(true);
    expect(cells.D21?.computed).toBe(2.01);
    expect(cells.D22?.computed).toBe(1.01);
    expect(cells.D23?.computed).toBe(0);
  });

  it("supports invariant text collation, & concatenation operator, error literals, and concat length limit", () => {
    const workbook: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: "hello", formula: null, computed: "hello", style: null },
            A2: { value: 42, formula: null, computed: 42, style: null },
            A3: { value: true, formula: null, computed: true, style: null },
            A4: { value: false, formula: null, computed: false, style: null },
            A5: { value: "a".repeat(20_000), formula: null, computed: null, style: null },
            B1: { value: null, formula: '="I"="i"', computed: null, style: null },
            B2: { value: null, formula: '="İ"="i"', computed: null, style: null },
            B3: { value: null, formula: '="I"="ı"', computed: null, style: null },
            B4: { value: null, formula: '="é"="É"', computed: null, style: null },
            B5: { value: null, formula: '="e"="é"', computed: null, style: null },
            B6: { value: null, formula: '="cafe"="café"', computed: null, style: null },
            B7: { value: null, formula: '="é"<"f"', computed: null, style: null },
            B8: { value: null, formula: '="z">"ä"', computed: null, style: null },
            B9: { value: null, formula: '="ö"<"z"', computed: null, style: null },
            C1: { value: null, formula: '="a"&"b"', computed: null, style: null },
            C2: { value: null, formula: "=1&2", computed: null, style: null },
            C3: { value: null, formula: '=TRUE&"!"', computed: null, style: null },
            C4: { value: null, formula: '=FALSE&"!"', computed: null, style: null },
            C5: { value: null, formula: '=Z99&"x"', computed: null, style: null },
            C6: { value: null, formula: '="x"&Z99', computed: null, style: null },
            C7: { value: null, formula: "=Z99&Z98", computed: null, style: null },
            C8: { value: null, formula: '=(Z99)&"x"', computed: null, style: null },
            C9: { value: null, formula: '=#DIV/0!&"x"', computed: null, style: null },
            C10: { value: null, formula: '="x"&#REF!', computed: null, style: null },
            C11: { value: null, formula: '=(1/0)&"x"', computed: null, style: null },
            C12: { value: null, formula: '=A1&"-"&A2&"-"&A3&"-"&A4', computed: null, style: null },
            C13: { value: null, formula: "=1+2&3", computed: null, style: null },
            C14: { value: null, formula: "=1&2+3", computed: null, style: null },
            C15: { value: null, formula: "=(1&2)+3", computed: null, style: null },
            C16: { value: null, formula: '="a"&"b"="ab"', computed: null, style: null },
            C17: { value: null, formula: '=1&2="12"', computed: null, style: null },
            C18: { value: null, formula: "=1&2=12", computed: null, style: null },
            C19: { value: null, formula: '=Sheet2!A1&":"&Sheet2!Z99&"ok"', computed: null, style: null },
            C20: { value: null, formula: '=IF(TRUE,"ok",#DIV/0!)', computed: null, style: null },
            C21: { value: null, formula: '=IF(FALSE,"ok",#div/0!&"x")', computed: null, style: null },
            C22: { value: null, formula: '=IF(TRUE,1,"a"&)', computed: null, style: null },
            C23: { value: null, formula: "=A5&A5", computed: null, style: null },
            C24: { value: null, formula: '="a"&&"b"', computed: null, style: null },
            C25: { value: null, formula: "=#DIV/0!=#DIV/0!", computed: null, style: null },
            C26: { value: null, formula: '=#N/A&"x"', computed: null, style: null },
            C27: { value: null, formula: "=#REF!A1", computed: null, style: null },
            C28: { value: null, formula: '="a=b"&"=c"', computed: null, style: null },
            C29: { value: null, formula: '=IF(TRUE,#DIV/0!&"x","ok")', computed: null, style: null },
            C30: { value: null, formula: '=IF(#DIV/0!&"x","a","b")', computed: null, style: null },
            C31: { value: null, formula: '=IF(FALSE,"ok",#DIV/0!&)', computed: null, style: null },
            C32: { value: null, formula: '=SUM(#DIV/0!&"x", 2)', computed: null, style: null },
            C33: { value: null, formula: '=SUM(1/0&"x", 2)', computed: null, style: null },
            C34: { value: null, formula: '=SUM((#DIV/0!&"x"), 2)', computed: null, style: null },
            C35: { value: null, formula: "=SUM(#DIV/0!+, 2)", computed: null, style: null },
            C36: { value: null, formula: '=SUM(#DIV/0!&"x", 2+)', computed: null, style: null },
            C37: { value: null, formula: '=ABS(#DIV/0!&"x")', computed: null, style: null },
            C38: { value: null, formula: '=SUM(1+"x"&"y", 2)', computed: null, style: null },
            C39: { value: null, formula: '=ROUND(#DIV/0!&"x", 2)', computed: null, style: null },
            C40: { value: null, formula: '=SUM(2, #DIV/0!&"x")', computed: null, style: null },
            C41: { value: null, formula: '=COUNT(#DIV/0!&"x", 2)', computed: null, style: null },
            C42: { value: null, formula: '=SUM(Missing!A1&"x", 2)', computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
        {
          id: "sheet-2",
          name: "Sheet2",
          cells: {
            A1: { value: "S2", formula: null, computed: "S2", style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(workbook);
    const cells = workbook.sheets[0].cells;

    expect(cells.B1?.computed).toBe(true);
    expect(cells.B2?.computed).toBe(false);
    expect(cells.B3?.computed).toBe(false);
    expect(cells.B4?.computed).toBe(true);
    expect(cells.B5?.computed).toBe(false);
    expect(cells.B6?.computed).toBe(false);
    expect(cells.B7?.computed).toBe(true);
    expect(cells.B8?.computed).toBe(true);
    expect(cells.B9?.computed).toBe(true);

    expect(cells.C1?.computed).toBe("ab");
    expect(cells.C2?.computed).toBe("12");
    expect(cells.C3?.computed).toBe("TRUE!");
    expect(cells.C4?.computed).toBe("FALSE!");
    expect(cells.C5?.computed).toBe("x");
    expect(cells.C6?.computed).toBe("x");
    expect(cells.C7?.computed).toBe("");
    expect(cells.C8?.computed).toBe("x");
    expect(cells.C9?.computed).toBe("#DIV/0!");
    expect(cells.C10?.computed).toBe("#REF!");
    expect(cells.C11?.computed).toBe("#DIV/0!");
    expect(cells.C12?.computed).toBe("hello-42-TRUE-FALSE");
    expect(cells.C13?.computed).toBe("33");
    expect(cells.C14?.computed).toBe("15");
    expect(cells.C15?.computed).toBe(15);
    expect(cells.C16?.computed).toBe(true);
    expect(cells.C17?.computed).toBe(true);
    expect(cells.C18?.computed).toBe(false);
    expect(cells.C19?.computed).toBe("S2:ok");
    expect(cells.C20?.computed).toBe("ok");
    expect(cells.C21?.computed).toBe("#DIV/0!");
    expect(cells.C22?.computed).toBe("#ERROR!");
    expect(cells.C23?.computed).toBe("#LIMIT!");
    expect(cells.C24?.computed).toBe("#ERROR!");
    expect(cells.C25?.computed).toBe("#DIV/0!");
    expect(cells.C26?.computed).toBe("#N/A");
    expect(cells.C27?.computed).toBe("#ERROR!");
    expect(cells.C28?.computed).toBe("a=b=c");
    expect(cells.C29?.computed).toBe("#DIV/0!");
    expect(cells.C30?.computed).toBe("#DIV/0!");
    expect(cells.C31?.computed).toBe("#ERROR!");
    expect(cells.C32?.computed).toBe("#DIV/0!");
    expect(cells.C33?.computed).toBe("#DIV/0!");
    expect(cells.C34?.computed).toBe("#DIV/0!");
    expect(cells.C35?.computed).toBe("#ERROR!");
    expect(cells.C36?.computed).toBe("#ERROR!");
    expect(cells.C37?.computed).toBe("#DIV/0!");
    expect(cells.C38?.computed).toBe("#VALUE!");
    expect(cells.C39?.computed).toBe("#DIV/0!");
    expect(cells.C40?.computed).toBe("#DIV/0!");
    expect(cells.C41?.computed).toBe("#DIV/0!");
    expect(cells.C42?.computed).toBe("#REF!");
  });

  it("Batch 24 parity: ROUND uses IEEE-754 double semantics on >15-digit numericSourceText and import rejects unterminated quotes without layout", () => {
    let importErr: unknown = null;
    try {
      buildInitialSpreadsheetFromCsv('a,b\n"unterminated', "Sheet1");
    } catch (err) {
      importErr = err;
    }
    expect(importErr).toBeInstanceOf(Error);
    expect((importErr as Error).message).toBe("Unterminated quoted field.");
    expect((importErr as Error & { code?: string }).code).toBe("ERR_IMPORT_FAILED");

    const workbook: SpreadsheetArtifactState = {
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
    };

    evaluateWorkbookFormulas(workbook);
    const cells = workbook.sheets[0].cells;
    expect(cells.A1?.numericSourceText).toBe("9007199254740993");
    expect(cells.A2?.numericSourceText).toBe("12345678901234567890");
    expect(cells.A3?.numericSourceText).toBe("1.0049999999999999");
    expect(cells.A4?.numericSourceText).toBe("12345678901234500500");
    expect(cells.A5?.numericSourceText).toBe("123456.12345678955");
    expect(cells.B1?.computed).toBe(9007199254740992);
    expect(cells.B2?.computed).toBe(9007199254740990);
    expect(cells.B3?.computed).toBe(9007199254740992);
    expect(cells.B4?.computed).toBe(9007199254740992);
    expect(cells.B5?.computed).toBe(9007199254740992);
    expect(cells.B6?.computed).toBe(9007199254740992);
    expect(cells.B7?.computed).toBe(12345678901234567000);
    expect(cells.B8?.computed).toBe(12345678901234570000);
    expect(cells.B9?.computed).toBe(12345678901234600000);
    expect(cells.B10?.computed).toBe(12345678900000000000);
    expect(cells.B11?.computed).toBe(-12345678901234600000);
    expect(cells.B12?.computed).toBe(1.01);
    expect(cells.B13?.computed).toBe(-1.01);
    expect(cells.B14?.computed).toBe(12345678901234500000);
    expect(cells.B15?.computed).toBe(123456.12345679);
    for (let i = 1; i <= 15; i += 1) {
      expect(cells[`B${i}`]?.computedNumericText).toBeUndefined();
    }

    const csvWb = buildInitialSpreadsheetFromCsv(
      '9007199254740993,1.0049999999999999\n"=ROUND(A1,0)","=ROUND(B1,2)"\n',
      "Sheet1",
    );
    const csvCells = csvWb.sheets[0].cells;
    expect(csvCells.A1?.numericSourceText).toBe("9007199254740993");
    expect(csvCells.B1?.numericSourceText).toBe("1.0049999999999999");
    expect(csvCells.A2?.computed).toBe(9007199254740992);
    expect(csvCells.A2?.computedNumericText).toBeUndefined();
    expect(csvCells.B2?.computed).toBe(1.01);
    expect(csvCells.B2?.computedNumericText).toBeUndefined();
  });

  it("Batch 25 parity: ABS/ROUND reject non-numeric strings, multi-cell ranges, trailing commas, and excess args with Excel scalar semantics", () => {
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: -5, formula: null, computed: -5, style: null },
            A2: { value: 2, formula: null, computed: 2, style: null },
            A3: { value: "abc", formula: null, computed: "abc", style: null },
            A4: { value: "", formula: null, computed: "", style: null },
            A5: { value: "1.005", formula: null, computed: "1.005", style: null },
            A6: { value: "2", formula: null, computed: "2", style: null },
            A7: { value: "-7", formula: null, computed: "-7", style: null },
            B1: { value: 9, formula: null, computed: 9, style: null },
            D1: { value: null, formula: "=1/0", computed: null, style: null },
            D2: { value: 2, formula: null, computed: 2, style: null },
            // Non-numeric strings -> #VALUE!
            C1: { value: null, formula: '=ROUND("abc",2)', computed: null, style: null },
            C2: { value: null, formula: '=ROUND(1.005,"abc")', computed: null, style: null },
            C3: { value: null, formula: '=ABS("abc")', computed: null, style: null },
            C4: { value: null, formula: '=ROUND("",0)', computed: null, style: null },
            C5: { value: null, formula: '=ROUND(1.005,"")', computed: null, style: null },
            C6: { value: null, formula: '=ABS("")', computed: null, style: null },
            C7: { value: null, formula: '=ABS("   ")', computed: null, style: null },
            C8: { value: null, formula: '=ABS("0x10")', computed: null, style: null },
            C9: { value: null, formula: '=ROUND("0x10",0)', computed: null, style: null },
            C10: { value: null, formula: '=ROUND(1.005,"0x10")', computed: null, style: null },
            C11: { value: null, formula: "=ABS(A3)", computed: null, style: null },
            C12: { value: null, formula: "=ROUND(A3,2)", computed: null, style: null },
            C13: { value: null, formula: "=ROUND(1.005,A3)", computed: null, style: null },
            C14: { value: null, formula: "=ABS(A4)", computed: null, style: null },
            // Numeric text, boolean, and empty-cell coercion
            C15: { value: null, formula: '=ROUND("1.005",2)', computed: null, style: null },
            C16: { value: null, formula: '=ROUND("1.005","2")', computed: null, style: null },
            C17: { value: null, formula: '=ROUND(" 1.005 "," 2 ")', computed: null, style: null },
            C18: { value: null, formula: "=ROUND(A5,A6)", computed: null, style: null },
            C19: { value: null, formula: "=ROUND(TRUE,0)", computed: null, style: null },
            C20: { value: null, formula: "=ROUND(FALSE,0)", computed: null, style: null },
            C21: { value: null, formula: "=ROUND(1.234,TRUE)", computed: null, style: null },
            C22: { value: null, formula: "=ROUND(1.234,FALSE)", computed: null, style: null },
            C23: { value: null, formula: '=ABS("-5.25")', computed: null, style: null },
            C24: { value: null, formula: '=ABS(" 5.25 ")', computed: null, style: null },
            C25: { value: null, formula: "=ABS(A7)", computed: null, style: null },
            C26: { value: null, formula: "=ABS(TRUE)", computed: null, style: null },
            C27: { value: null, formula: "=ABS(FALSE)", computed: null, style: null },
            C28: { value: null, formula: "=ABS(Z99)", computed: null, style: null },
            C29: { value: null, formula: "=ROUND(Z99,2)", computed: null, style: null },
            C30: { value: null, formula: "=ROUND(1.005,Z99)", computed: null, style: null },
            // Multi-cell ranges -> #VALUE!; single-cell ranges -> scalar; missing sheet -> #REF!
            E1: { value: null, formula: "=ABS(A1:A2)", computed: null, style: null },
            E2: { value: null, formula: "=ROUND(A1:A2,0)", computed: null, style: null },
            E3: { value: null, formula: "=ROUND(1.005,A1:A2)", computed: null, style: null },
            E4: { value: null, formula: "=ABS(A1:B1)", computed: null, style: null },
            E5: { value: null, formula: "=ABS(A2:A1)", computed: null, style: null },
            E6: { value: null, formula: "=ABS(Sheet1!A1:A2)", computed: null, style: null },
            E7: { value: null, formula: "=ABS(NoSuchSheet!A1:A2)", computed: null, style: null },
            E8: { value: null, formula: "=ROUND(NoSuchSheet!A1:A2,0)", computed: null, style: null },
            E9: { value: null, formula: "=ABS(D1:D2)", computed: null, style: null },
            E10: { value: null, formula: "=ABS(A1:A1)", computed: null, style: null },
            E11: { value: null, formula: "=ABS($A$1:$a$1)", computed: null, style: null },
            E12: { value: null, formula: "=ROUND(A1:A1,2)", computed: null, style: null },
            E13: { value: null, formula: "=ABS(A3:A3)", computed: null, style: null },
            E14: { value: null, formula: "=ABS(D1:D1)", computed: null, style: null },
            E15: { value: null, formula: "=ABS(Z99:Z99)", computed: null, style: null },
            // Error ordering & syntax priority
            E16: { value: null, formula: "=ROUND(A1:A2,1+)", computed: null, style: null },
            E17: { value: null, formula: '=ROUND("abc",1/0)', computed: null, style: null },
            E18: { value: null, formula: '=ROUND(1/0,"abc")', computed: null, style: null },
            // Trailing comma & excess args
            F1: { value: null, formula: "=ABS(5,)", computed: null, style: null },
            F2: { value: null, formula: "=ROUND(2.5,)", computed: null, style: null },
            F3: { value: null, formula: "=IF(1=2,ROUND(2.5,),5)", computed: null, style: null },
            F4: { value: null, formula: "=ABS(1,2)", computed: null, style: null },
            F5: { value: null, formula: '=ABS("abc",1/0)', computed: null, style: null },
            F6: { value: null, formula: "=ROUND(1,2,3)", computed: null, style: null },
            F7: { value: null, formula: '=ROUND(1,2,"abc")', computed: null, style: null },
            // Aggregate functions still ignore text/blanks in ranges
            G1: { value: null, formula: "=SUM(A1:A4)", computed: null, style: null },
            G2: { value: null, formula: "=SUM(A5:A6)", computed: null, style: null },
            G3: { value: null, formula: "=AVERAGE(A1:A4)", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const c = wb.sheets[0].cells;

    for (let i = 1; i <= 14; i += 1) {
      expect(c[`C${i}`]?.computed, `C${i}`).toBe("#VALUE!");
    }
    expect(c.C15?.computed).toBe(1.01);
    expect(c.C16?.computed).toBe(1.01);
    expect(c.C17?.computed).toBe(1.01);
    expect(c.C18?.computed).toBe(1.01);
    expect(c.C19?.computed).toBe(1);
    expect(c.C20?.computed).toBe(0);
    expect(c.C21?.computed).toBe(1.2);
    expect(c.C22?.computed).toBe(1);
    expect(c.C23?.computed).toBe(5.25);
    expect(c.C24?.computed).toBe(5.25);
    expect(c.C25?.computed).toBe(7);
    expect(c.C26?.computed).toBe(1);
    expect(c.C27?.computed).toBe(0);
    expect(c.C28?.computed).toBe(0);
    expect(c.C29?.computed).toBe(0);
    expect(c.C30?.computed).toBe(1);

    for (const k of ["E1", "E2", "E3", "E4", "E5", "E6", "E9", "E13", "E17"]) {
      expect(c[k]?.computed, k).toBe("#VALUE!");
    }
    expect(c.E7?.computed).toBe("#REF!");
    expect(c.E8?.computed).toBe("#REF!");
    expect(c.E10?.computed).toBe(5);
    expect(c.E11?.computed).toBe(5);
    expect(c.E12?.computed).toBe(-5);
    expect(c.E14?.computed).toBe("#DIV/0!");
    expect(c.E15?.computed).toBe(0);
    expect(c.E16?.computed).toBe("#ERROR!");
    expect(c.E18?.computed).toBe("#DIV/0!");

    for (let i = 1; i <= 7; i += 1) {
      expect(c[`F${i}`]?.computed, `F${i}`).toBe("#ERROR!");
    }
    expect(c.G1?.computed).toBe(-3);
    expect(c.G2?.computed).toBe(0);
    expect(c.G3?.computed).toBe(-1.5);
  });

  it("Batch 26 parity: enforce ABS/ROUND missing required args and import error codes", () => {
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: null, formula: "=ABS()", computed: null, style: null },
            A2: { value: null, formula: "=ROUND()", computed: null, style: null },
            A3: { value: null, formula: "=ROUND(2.5)", computed: null, style: null },
            A4: { value: null, formula: "=ROUND(1/0)", computed: null, style: null },
            A5: { value: null, formula: "=IF(FALSE,ABS(),1)", computed: null, style: null },
            A6: { value: null, formula: "=IF(FALSE,ROUND(),1)", computed: null, style: null },
            A7: { value: null, formula: "=IF(FALSE,ROUND(2.5),1)", computed: null, style: null },
            A8: { value: null, formula: "=IF(TRUE,ABS(),1)", computed: null, style: null },
            A9: { value: null, formula: "=IF(TRUE,ROUND(2.5),1)", computed: null, style: null },
            A10: { value: null, formula: "=IF(FALSE,ABS(1,2),1)", computed: null, style: null },
            A11: { value: null, formula: "=IF(FALSE,ROUND(1,2,3),1)", computed: null, style: null },
          },
          charts: [],
          objects: [],
        },
      ],
    };

    evaluateWorkbookFormulas(wb);
    const c = wb.sheets[0].cells;
    expect(c.A1?.computed).toBe("#ERROR!");
    expect(c.A2?.computed).toBe("#ERROR!");
    expect(c.A3?.computed).toBe("#ERROR!");
    expect(c.A4?.computed).toBe("#ERROR!");
    expect(c.A5?.computed).toBe(1);
    expect(c.A6?.computed).toBe(1);
    expect(c.A7?.computed).toBe(1);
    expect(c.A8?.computed).toBe("#ERROR!");
    expect(c.A9?.computed).toBe("#ERROR!");
    expect(c.A10?.computed).toBe(1);
    expect(c.A11?.computed).toBe(1);

    const captureImportError = (fn: () => unknown): Error & { code?: string } => {
      try {
        fn();
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        return err as Error & { code?: string };
      }
      throw new Error("Expected buildInitialSpreadsheetFromCsv to throw.");
    };

    const csvErr = captureImportError(() => buildInitialSpreadsheetFromCsv('a,b\n"unterminated', "Sheet1"));
    expect(csvErr.message).toBe("Unterminated quoted field.");
    expect(csvErr.code).toBe("ERR_IMPORT_FAILED");

    const layoutErr = captureImportError(() =>
      buildInitialSpreadsheetFromCsv('a,b\n"unterminated', "Sheet1", { layout: { bom: false, rows: [] } }),
    );
    expect(layoutErr.message).toBe("Unterminated quoted field.");
    expect(layoutErr.code).toBe("ERR_IMPORT_FAILED");

    const tsvErr = captureImportError(() =>
      buildInitialSpreadsheetFromCsv('a\tb\n"unterminated', "Sheet1", { delimiter: "\t" }),
    );
    expect(tsvErr.message).toBe("Unterminated quoted field.");
    expect(tsvErr.code).toBe("ERR_IMPORT_FAILED");

    const colLimitErr = captureImportError(() =>
      buildInitialSpreadsheetFromCsv("a,b,c", "Sheet1", { maxCols: 2 }),
    );
    expect(colLimitErr.code).toBe("ERR_IMPORT_LIMIT_EXCEEDED");

    const cellLimitErr = captureImportError(() =>
      buildInitialSpreadsheetFromCsv("a,b,c", "Sheet1", { maxCells: 2 }),
    );
    expect(cellLimitErr.code).toBe("ERR_IMPORT_LIMIT_EXCEEDED");
  });

  it("Batch 27 parity: formula evaluator & CSV/TSV import edge cases match host", () => {
    const cells: SpreadsheetArtifactState["sheets"][0]["cells"] = {
      A1: { value: 10, formula: null, computed: 10, style: null },
      A2: { value: 20, formula: null, computed: 20, style: null },
      A3: { value: "FALSE", formula: null, computed: "FALSE", style: null },
      A4: { value: "0", formula: null, computed: "0", style: null },
      A5: { value: "   ", formula: null, computed: "   ", style: null },
      A6: { value: false, formula: null, computed: false, style: null },
      A7: { value: null, formula: null, computed: null, style: null },
      A5001: { value: 100, formula: null, computed: 100, style: null },
      // Empty / whitespace / non-= formulas
      AA1: { value: null, formula: "=", computed: null, style: null },
      AA2: { value: null, formula: "=   ", computed: null, style: null },
      AA3: { value: null, formula: "1+2", computed: null, style: null },
      // Unknown function names (including $) and COUNTA (supported per upstream IHdO.j)
      AA4: { value: null, formula: "=FOO(1)", computed: null, style: null },
      AA5: { value: null, formula: "=FOO()", computed: null, style: null },
      AA6: { value: null, formula: "=COUNTA(A1:A2)", computed: null, style: null },
      AA7: { value: null, formula: "=foo$bar(1)", computed: null, style: null },
      // IF truthiness & empty condition
      AA8: { value: null, formula: '=IF("FALSE",1,2)', computed: null, style: null },
      AA9: { value: null, formula: '=IF("0",1,2)', computed: null, style: null },
      AA10: { value: null, formula: '=IF("   ",1,2)', computed: null, style: null },
      AA11: { value: null, formula: '=IF("TRUE",1,2)', computed: null, style: null },
      AA12: { value: null, formula: "=IF(A3,1,2)", computed: null, style: null },
      AA13: { value: null, formula: "=IF(A4,1,2)", computed: null, style: null },
      AA14: { value: null, formula: "=IF(A5,1,2)", computed: null, style: null },
      AA15: { value: null, formula: "=IF(,1,2)", computed: null, style: null },
      // Comparisons inside sub-expressions and != vs sheet separator
      AA16: { value: null, formula: "=(2>1)*5", computed: null, style: null },
      AA17: { value: null, formula: "=1+(2>1)", computed: null, style: null },
      AA18: { value: null, formula: "=-(1=1)", computed: null, style: null },
      AA19: { value: null, formula: "=+(1=1)", computed: null, style: null },
      AA20: { value: null, formula: '=(1=1)&"!"', computed: null, style: null },
      AA21: { value: null, formula: "=1+(1<>2)", computed: null, style: null },
      AA22: { value: null, formula: "=1+(1!=2)", computed: null, style: null },
      AA23: { value: null, formula: "=1+(2<=3)", computed: null, style: null },
      AA24: { value: null, formula: "=1+(3>=2)", computed: null, style: null },
      AA25: { value: null, formula: "=(A1!=A2)+0", computed: null, style: null },
      AA26: { value: null, formula: "=1+(A1!=A2)", computed: null, style: null },
      // Sheet refs with $ and whitespace after !
      AA27: { value: null, formula: "=SUM(Sheet$1!A1:A2)", computed: null, style: null },
      AA28: { value: null, formula: "=ABS(Sheet$1!A1:A1)", computed: null, style: null },
      AA29: { value: null, formula: "=ROUND(Sheet$1!A1:A1,1)", computed: null, style: null },
      AA30: { value: null, formula: "=Sheet2! A1", computed: null, style: null },
      AA31: { value: null, formula: "=SUM(Sheet2! A1:A2)", computed: null, style: null },
      // Range size limit & out-of-bounds ref in range
      AA32: { value: null, formula: "=SUM(A1:Z99999)", computed: null, style: null },
      AA33: { value: null, formula: "=SUM(A1:A10001)", computed: null, style: null },
      AA34: { value: null, formula: "=SUM(A1:A5001)", computed: null, style: null },
      AA35: { value: null, formula: '=SUM("abc",A1:Z99999)', computed: null, style: null },
      AA36: { value: null, formula: "=SUM(A1:XFE1)", computed: null, style: null },
      AA37: { value: null, formula: "=ABS(A1:XFE1)", computed: null, style: null },
      AA38: { value: null, formula: "=ROUND(A1:XFE1,1)", computed: null, style: null },
      // Unary -0 normalization & MAX_FORMULA_LENGTH on raw formula
      AA39: { value: null, formula: "=-0", computed: null, style: null },
      AA40: { value: null, formula: "=-A6", computed: null, style: null },
      AA41: { value: null, formula: "=-A7", computed: null, style: null },
      AA42: { value: null, formula: `=${" ".repeat(8191)}1`, computed: null, style: null },
    };

    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [
        { id: "sheet-1", name: "Sheet1", cells, charts: [], objects: [] },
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
    };

    evaluateWorkbookFormulas(wb);
    const c = wb.sheets[0].cells;
    expect(c.AA1?.computed).toBe("#ERROR!");
    expect(c.AA2?.computed).toBe("#ERROR!");
    expect(c.AA3?.computed).toBeNull();
    expect(c.AA4?.computed).toBe("#NAME?");
    expect(c.AA5?.computed).toBe("#NAME?");
    expect(c.AA6?.computed).toBe(2);
    expect(c.AA7?.computed).toBe("#NAME?");
    expect(c.AA8?.computed).toBe(2);
    expect(c.AA9?.computed).toBe("#VALUE!");
    expect(c.AA10?.computed).toBe("#VALUE!");
    expect(c.AA11?.computed).toBe(1);
    expect(c.AA12?.computed).toBe(2);
    expect(c.AA13?.computed).toBe("#VALUE!");
    expect(c.AA14?.computed).toBe("#VALUE!");
    // AA15 (=IF(,1,2)): upstream 243078.578606fbf8.js @25900 emits MissingArg for leading comma,
    // E9Ea.z returns undefined, VVgb.IF(undefined,1,2) coerces via ?? 0 to false -> selects arg 2 (2).
    expect(c.AA15?.computed).toBe(2);
    expect(c.AA16?.computed).toBe(5);
    expect(c.AA17?.computed).toBe(2);
    expect(c.AA18?.computed).toBe(-1);
    expect(c.AA19?.computed).toBe(1);
    expect(c.AA20?.computed).toBe("TRUE!");
    expect(c.AA21?.computed).toBe(2);
    expect(c.AA22?.computed).toBe(2);
    expect(c.AA23?.computed).toBe(2);
    expect(c.AA24?.computed).toBe(2);
    expect(c.AA25?.computed).toBe(1);
    expect(c.AA26?.computed).toBe(2);
    expect(c.AA27?.computed).toBe(20);
    expect(c.AA28?.computed).toBe(9);
    expect(c.AA29?.computed).toBe(9);
    expect(c.AA30?.computed).toBe(7);
    expect(c.AA31?.computed).toBe(15);
    expect(c.AA32?.computed).toBe("#LIMIT!");
    expect(c.AA33?.computed).toBe("#LIMIT!");
    expect(c.AA34?.computed).toBe(130);
    expect(c.AA35?.computed).toBe("#VALUE!");
    expect(c.AA36?.computed).toBe("#ERROR!");
    expect(c.AA37?.computed).toBe("#ERROR!");
    expect(c.AA38?.computed).toBe("#ERROR!");
    expect(Object.is(c.AA39?.computed, 0)).toBe(true);
    expect(Object.is(c.AA40?.computed, 0)).toBe(true);
    expect(Object.is(c.AA41?.computed, 0)).toBe(true);
    expect(c.AA42?.computed).toBe("#ERROR!");

    // CSV/TSV edge cases
    expect(buildInitialSpreadsheetFromCsv("", "Sheet1").sheets[0].cells).toEqual({});
    expect(buildInitialSpreadsheetFromCsv("\uFEFF", "Sheet1").sheets[0].cells).toEqual({});
    const bomCrlf = buildInitialSpreadsheetFromCsv("\uFEFFa,b\r\n1,2\r\n\r\n,\r\n", "Sheet1").sheets[0].cells;
    expect(bomCrlf.A1?.value).toBe("a");
    expect(bomCrlf.B2?.value).toBe(2);
    expect(bomCrlf.A3).toBeUndefined();
    const tsvBom = buildInitialSpreadsheetFromCsv("\uFEFFx\ty\r\n3\t4\r\n\t\r\n", "Sheet1", { delimiter: "\t" }).sheets[0].cells;
    expect(tsvBom.A1?.value).toBe("x");
    expect(tsvBom.B2?.value).toBe(4);
    expect(tsvBom.A3).toBeUndefined();

    for (const bad of [null, undefined, 123, { a: 1 }]) {
      let caught: (Error & { code?: string }) | null = null;
      try {
        buildInitialSpreadsheetFromCsv(bad as unknown as string, "Sheet1");
      } catch (err) {
        caught = err as Error & { code?: string };
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught?.code).toBe("ERR_IMPORT_FAILED");
      expect(caught?.message).toBe("Delimited content must be a string.");
    }
  });

  it("Batch 28 parity: CSV/TSV export covers layout, quoting, errors, booleans, long ints, sparse cells, and documents pinned host divergences", async () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder("utf-8", { ignoreBOM: true });
    const runRoundTrip = async (opts: {
      name: string;
      csv?: string;
      tsv?: boolean;
      initialState?: SpreadsheetArtifactState;
      ops?: Array<Record<string, unknown> & { type: string }>;
    }) => {
      const ext = opts.tsv ? "tsv" : "csv";
      const filePath = `/virtual/b28-${opts.name}.${ext}`;
      const { snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>(
        opts.csv !== undefined
          ? { artifactType: "spreadsheet", filePath, sourceFormat: ext, sourceBytesBase64: bytesToBase64(enc.encode(opts.csv)) }
          : { artifactType: "spreadsheet", filePath, initialState: opts.initialState },
      );
      try {
        if (opts.ops?.length) {
          await artifactSessionClient.applyOps(snapshot.sessionId, opts.ops);
        }
        const exp = dec.decode(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, ext)).dataBase64));
        let saved = "";
        await artifactSessionClient.markSaved(snapshot.sessionId, {
          persistLocalBytes: async ({ bytes }) => {
            saved = dec.decode(bytes);
          },
        });
        return { exp, saved };
      } finally {
        await artifactSessionClient.close(snapshot.sessionId);
      }
    };

    // Empty sheets & BOM-only CSV (valuesOnly drops layout per WorkbookEditor.test.tsx)
    expect(await runRoundTrip({
      name: "empty-sheet",
      initialState: { activeSheetId: "s1", sheets: [{ id: "s1", name: "S1", cells: {}, charts: [], objects: [] }] },
    })).toEqual({ exp: "", saved: "" });
    expect(await runRoundTrip({ name: "empty-csv", csv: "" })).toEqual({ exp: "", saved: "" });
    expect(await runRoundTrip({ name: "bom-only", csv: "\uFEFF" })).toEqual({ exp: "", saved: "\uFEFF" });

    // BOM + CRLF + leading-space formula: save preserves layout & formula source; valuesOnly normalizes to LF
    expect(await runRoundTrip({
      name: "bom-crlf-formula",
      csv: "\uFEFFa,b\r\n1, =A2+1\r\n",
    })).toEqual({ exp: "a,b\n1,2\n", saved: "\uFEFFa,b\r\n1, =A2+1\r\n" });

    // Trailing empty rows, trailing empty cols, missing final newline, CR-only endings
    // Save matches host byte-for-byte; valuesOnly normalizes per WorkbookEditor.test.tsx & long-int.test.ts
    expect(await runRoundTrip({ name: "trailing-empty-rows", csv: "a,b\r\n\r\n\r\n" })).toEqual({
      exp: "a,b\n",
      saved: "a,b\r\n\r\n\r\n",
    });
    expect(await runRoundTrip({ name: "trailing-empty-cols", csv: "a,,\n1,2\n" })).toEqual({
      exp: "a,\n1,2\n",
      saved: "a,,\n1,2\n",
    });
    expect(await runRoundTrip({ name: "no-trailing-nl", csv: "a,b\n1,2" })).toEqual({
      exp: "a,b\n1,2\n",
      saved: "a,b\n1,2",
    });
    expect(await runRoundTrip({ name: "cr-only", csv: "a,b\r1,2\r" })).toEqual({
      exp: "a,b\n1,2\n",
      saved: "a,b\r1,2\r",
    });

    // Sparse rows/cols without layout & style-only trailing column (exact parity with host)
    expect(await runRoundTrip({
      name: "sparse",
      initialState: {
        activeSheetId: "s1",
        sheets: [{ id: "s1", name: "S1", cells: { B2: { value: "hi", formula: null, computed: "hi", style: null } }, charts: [], objects: [] }],
      },
    })).toEqual({ exp: ",\n,hi\n", saved: ",\n,hi\n" });
    expect(await runRoundTrip({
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
    })).toEqual({ exp: "x,,\n", saved: "x,,\n" });

    // Pinned browser-fallback divergence (WorkbookEditor.test.tsx:120,286): FE retains record.quoted on edit/clear
    expect(await runRoundTrip({
      name: "quoted-edited",
      csv: '"plain","a,b"\n',
      ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "new" }],
    })).toEqual({ exp: 'new,"a,b"\n', saved: '"new","a,b"\n' });
    expect(await runRoundTrip({
      name: "quoted-cleared",
      csv: '"plain",2\n',
      ops: [{ type: "cell.clear", sheetId: "sheet-1", cell: "A1" }],
    })).toEqual({ exp: ",2\n", saved: '"",2\n' });

    // Quoted formula: save preserves quote flag; valuesOnly drops layout (matches client.test.ts:202)
    expect(await runRoundTrip({
      name: "quoted-formula",
      csv: '"=1+2",3\r\n',
    })).toEqual({ exp: "3,3\n", saved: '"=1+2",3\r\n' });

    // Booleans, zero, empty string computed, error values (exact parity with host)
    expect(await runRoundTrip({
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
    })).toEqual({
      exp: "true,false,#DIV/0!,#NAME?,0,\n",
      saved: "true,false,=1/0,=FOO(),=1-1,\"=\"\"\"\"\"\n",
    });

    // Quoting across commas, tabs, double quotes, LF, CR (CSV & TSV — exact parity with host)
    const quotingState: SpreadsheetArtifactState = {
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
    expect(await runRoundTrip({ name: "quote-csv", initialState: quotingState })).toEqual({
      exp: '"a,b",a\tb,"a""b","a\nb","a\rb"\n',
      saved: '"a,b",a\tb,"a""b","a\nb","a\rb"\n',
    });
    expect(await runRoundTrip({ name: "quote-tsv", tsv: true, initialState: quotingState })).toEqual({
      exp: 'a,b\t"a\tb"\t"a""b"\t"a\nb"\t"a\rb"\n',
      saved: 'a,b\t"a\tb"\t"a""b"\t"a\nb"\t"a\rb"\n',
    });

    // Long integers: numericSourceText & computedNumericText + stale/whitespace rejection
    expect(await runRoundTrip({
      name: "long-int",
      csv: "9007199254740993,12345678901234567890,=A1\r\n",
    })).toEqual({
      exp: "9007199254740993,12345678901234567890,9007199254740993\n",
      saved: "9007199254740993,12345678901234567890,=A1\r\n",
    });
    expect(await runRoundTrip({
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
            D1: { value: null, formula: "=A1", computed: null, style: null, computedNumericText: "stale" } as SpreadsheetArtifactState["sheets"][0]["cells"][string],
          },
          charts: [],
          objects: [],
        }],
      },
    })).toEqual({
      exp: "9007199254740993,0,42,9007199254740993\n",
      saved: "9007199254740993,0,42,=A1\n",
    });
  });

  it("Batch 29 parity: upstream VVgb IF coercion, IHdO COUNTA, and sheet.add activeSheetId", async () => {
    const wb: SpreadsheetArtifactState = {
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
            F1: { value: null, formula: "=IF(TRUE,1,2)", computed: null, style: null },
            F2: { value: null, formula: "=IF(FALSE,1,2)", computed: null, style: null },
            F3: { value: null, formula: "=IF(0,1,2)", computed: null, style: null },
            F4: { value: null, formula: "=IF(-0,1,2)", computed: null, style: null },
            F5: { value: null, formula: "=IF(1,1,2)", computed: null, style: null },
            F6: { value: null, formula: "=IF(-5,1,2)", computed: null, style: null },
            F7: { value: null, formula: "=IF(0.5,1,2)", computed: null, style: null },
            F8: { value: null, formula: '=IF("TRUE",1,2)', computed: null, style: null },
            F9: { value: null, formula: '=IF("true",1,2)', computed: null, style: null },
            F10: { value: null, formula: '=IF("True",1,2)', computed: null, style: null },
            F11: { value: null, formula: '=IF("FALSE",1,2)', computed: null, style: null },
            F12: { value: null, formula: '=IF("false",1,2)', computed: null, style: null },
            F13: { value: null, formula: '=IF("False",1,2)', computed: null, style: null },
            F14: { value: null, formula: '=IF("",1,2)', computed: null, style: null },
            F15: { value: null, formula: '=IF(" ",1,2)', computed: null, style: null },
            F16: { value: null, formula: '=IF(" TRUE ",1,2)', computed: null, style: null },
            F17: { value: null, formula: '=IF(" FALSE ",1,2)', computed: null, style: null },
            F18: { value: null, formula: '=IF("true ",1,2)', computed: null, style: null },
            F19: { value: null, formula: '=IF(" false",1,2)', computed: null, style: null },
            F20: { value: null, formula: '=IF("0",1,2)', computed: null, style: null },
            F21: { value: null, formula: '=IF("1",1,2)', computed: null, style: null },
            F22: { value: null, formula: '=IF("yes",1,2)', computed: null, style: null },
            F23: { value: null, formula: "=IF(B1,1,2)", computed: null, style: null },
            F24: { value: null, formula: "=IF(B2,1,2)", computed: null, style: null },
            F25: { value: null, formula: "=IF(B3,1,2)", computed: null, style: null },
            F26: { value: null, formula: "=IF(B4,1,2)", computed: null, style: null },
            F27: { value: null, formula: "=IF(B5,1,2)", computed: null, style: null },
            F28: { value: null, formula: "=IF(B6,1,2)", computed: null, style: null },
            F29: { value: null, formula: "=IF(Z99,1,2)", computed: null, style: null },
            F30: { value: null, formula: "=IF(1/0,1,2)", computed: null, style: null },
            F31: { value: null, formula: "=IF(B7,1,2)", computed: null, style: null },
            F32: { value: null, formula: '=IF(IF("abc",1,2),3,4)', computed: null, style: null },
            F33: { value: null, formula: '=IF("abc",1+,2)', computed: null, style: null },
            F34: { value: null, formula: '=IF("abc",1,2+)', computed: null, style: null },
            F35: { value: null, formula: '=IF("tr"&"ue",1,2)', computed: null, style: null },
            F36: { value: null, formula: '=IF(" "&"true",1,2)', computed: null, style: null },
            F37: { value: null, formula: '=IF("abc",1/0,1/0)', computed: null, style: null },
            F38: { value: null, formula: '=IF("TRUE",10,20)+5', computed: null, style: null },
            F39: { value: null, formula: '=IF("x",10,20)+5', computed: null, style: null },
            F40: { value: null, formula: "=IF(TRUE,,2)", computed: null, style: null },
            F41: { value: null, formula: "=IF(FALSE,1,)", computed: null, style: null },
            F42: { value: null, formula: "=IF(FALSE,1)", computed: null, style: null },
            G1: { value: null, formula: "=COUNTA(C1:C13)", computed: null, style: null },
            G2: { value: null, formula: "=COUNTA(C1:C7)", computed: null, style: null },
            G3: { value: null, formula: "=COUNTA(C8:C9)", computed: null, style: null },
            G4: { value: null, formula: "=COUNTA(C10:C11)", computed: null, style: null },
            G5: { value: null, formula: "=COUNTA(C12)", computed: null, style: null },
            G6: { value: null, formula: "=COUNTA(C13)", computed: null, style: null },
            G7: { value: null, formula: "=COUNTA(Z99)", computed: null, style: null },
            G8: { value: null, formula: "=COUNTA((Z99))", computed: null, style: null },
            G9: { value: null, formula: '=COUNTA(C1:C2,C8,C10,""," ",TRUE,FALSE,0)', computed: null, style: null },
            G10: { value: null, formula: "=COUNTA()", computed: null, style: null },
            G11: { value: null, formula: "=COUNTA( )", computed: null, style: null },
            G12: { value: null, formula: "=COUNTA(,)", computed: null, style: null },
            G13: { value: null, formula: "=COUNTA(,,)", computed: null, style: null },
            G14: { value: null, formula: "=COUNTA(1,)", computed: null, style: null },
            G15: { value: null, formula: "=COUNTA(,1)", computed: null, style: null },
            G16: { value: null, formula: "=COUNTA(1,,2)", computed: null, style: null },
            G17: { value: null, formula: "=COUNTA(1,,)", computed: null, style: null },
            G18: { value: null, formula: '=COUNTA(1,"a",""," ",TRUE,FALSE,0)', computed: null, style: null },
            G19: { value: null, formula: "=COUNTA(1/0)", computed: null, style: null },
            G20: { value: null, formula: "=COUNTA(#N/A)", computed: null, style: null },
            G21: { value: null, formula: "=COUNTA(1/0,#VALUE!,2)", computed: null, style: null },
            G22: { value: null, formula: "=COUNTA(NoSuchSheet!A1)", computed: null, style: null },
            G23: { value: null, formula: "=COUNTA(NoSuchSheet!A1:A2)", computed: null, style: null },
            G24: { value: null, formula: "=COUNTA(C14)", computed: null, style: null },
            G25: { value: null, formula: "=COUNTA(C1:C14)", computed: null, style: null },
            G26: { value: null, formula: "=COUNTA(1+)", computed: null, style: null },
            G27: { value: null, formula: "=COUNTA(1/0,1+)", computed: null, style: null },
            G28: { value: null, formula: "=COUNTA(A1:XFE1)", computed: null, style: null },
            G29: { value: null, formula: "=COUNTA(A1:Z99999)", computed: null, style: null },
            G30: { value: null, formula: "=COUNTA(1/0,A1:Z99999)", computed: null, style: null },
            G31: { value: null, formula: "=counta(Sheet2!A1:A2)", computed: null, style: null },
            G32: { value: null, formula: "=COUNTA(C1:C2)+5", computed: null, style: null },
            G33: { value: null, formula: '=IF(COUNTA(C8:C9),"has","empty")', computed: null, style: null },
            G34: { value: null, formula: '=IF(COUNTA(C3),"has","empty")', computed: null, style: null },
            G35: { value: null, formula: '=COUNTA(C1:C2,IF("abc",1,2))', computed: null, style: null },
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
    };

    evaluateWorkbookFormulas(wb);
    const c = wb.sheets[0].cells;
    const expected: Record<string, string | number | boolean> = {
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
      expect(c[ref]?.computed, `client cell ${ref}`).toBe(exp);
    }

    // Verify sheet.add leaves activeSheetId unchanged and default CSV export uses sheet-1
    const { snapshot } = await artifactSessionClient.create({
      artifactType: "spreadsheet",
      initialState: {
        activeSheetId: "sheet-1",
        sheets: [{
          id: "sheet-1",
          name: "Sheet1",
          cells: { A1: { value: "origin", formula: null, computed: "origin", style: null } },
          charts: [],
          objects: [],
        }],
      },
    });
    try {
      const added = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.add", sheetId: "sheet-2", name: "Sheet2" },
      ]);
      expect((added.snapshot.state as SpreadsheetArtifactState).activeSheetId).toBe("sheet-1");
      const exported = await artifactSessionClient.exportSession(snapshot.sessionId, "csv");
      expect(atob(exported.dataBase64)).toBe("origin\n");
    } finally {
      await artifactSessionClient.close(snapshot.sessionId);
    }
  });

  it("matches host Batch 30 parity: upstream 908223 IF arity/MissingArg semantics and sheet.* op guards", async () => {
    const cells: SpreadsheetArtifactState["sheets"][number]["cells"] = {
      H1: { value: null, formula: "=IF()", computed: null, style: null },
      H2: { value: null, formula: "=IF( )", computed: null, style: null },
      H3: { value: null, formula: "=IF(TRUE)", computed: null, style: null },
      H4: { value: null, formula: "=IF(1/0)", computed: null, style: null },
      H5: { value: null, formula: "=IF(1/0,1,2,3)", computed: null, style: null },
      H6: { value: null, formula: "=IF(TRUE,1,2,3)", computed: null, style: null },
      H7: { value: null, formula: "=IF(TRUE,1,2,)", computed: null, style: null },
      H8: { value: null, formula: "=IF(TRUE,1,,)", computed: null, style: null },
      H9: { value: null, formula: "=IF(TRUE,1,,2)", computed: null, style: null },
      H10: { value: null, formula: "=IF(TRUE,1/0,2,3)", computed: null, style: null },
      H11: { value: null, formula: "=IF(,1,2)", computed: null, style: null },
      H12: { value: null, formula: "=IF(,1)", computed: null, style: null },
      H13: { value: null, formula: "=IF(,1,)", computed: null, style: null },
      H14: { value: null, formula: "=IF(,)", computed: null, style: null },
      H15: { value: null, formula: "=IF(,,)", computed: null, style: null },
      H16: { value: null, formula: "=IF(TRUE,)", computed: null, style: null },
      H17: { value: null, formula: "=IF(FALSE,)", computed: null, style: null },
      H18: { value: null, formula: "=IF(TRUE,,2)", computed: null, style: null },
      H19: { value: null, formula: "=IF(FALSE,,2)", computed: null, style: null },
      H20: { value: null, formula: "=IF(1=1,5,IF(1=1))", computed: null, style: null },
      H21: { value: null, formula: "=IF(1=2,5,IF(1=1))", computed: null, style: null },
      H22: { value: null, formula: "=IF(1=1,5,IF())", computed: null, style: null },
      H23: { value: null, formula: "=IF(1=2,5,IF())", computed: null, style: null },
      H24: { value: null, formula: "=IF(1=1,5,IF(1=1,1,2,3))", computed: null, style: null },
      H25: { value: null, formula: "=IF(1=2,5,IF(1=1,1,2,3))", computed: null, style: null },
      H26: { value: null, formula: "=IF(1+)", computed: null, style: null },
      H27: { value: null, formula: "=IF(1+,2,3)", computed: null, style: null },
      H28: { value: null, formula: "=IF(TRUE,1,2,1+)", computed: null, style: null },
      H29: { value: null, formula: "=IF(1=1,5,IF(1=1,1+,2))", computed: null, style: null },
      H30: { value: null, formula: "=COUNTA(IF())", computed: null, style: null },
      H31: { value: null, formula: "=SUM(IF())", computed: null, style: null },
    };
    const wb: SpreadsheetArtifactState = {
      activeSheetId: "sheet-1",
      sheets: [{ id: "sheet-1", name: "Sheet1", cells, charts: [], objects: [] }],
    };
    evaluateWorkbookFormulas(wb);
    const expected: Record<string, string | number | boolean> = {
      H1: "#VALUE!", H2: "#VALUE!", H3: "#VALUE!", H4: "#VALUE!", H5: "#VALUE!",
      H6: "#VALUE!", H7: "#VALUE!", H8: "#VALUE!", H9: "#VALUE!", H10: "#VALUE!",
      H11: 2, H12: false, H13: 0, H14: false, H15: 0, H16: 0, H17: false, H18: 0, H19: 2,
      H20: 5, H21: "#VALUE!", H22: 5, H23: "#VALUE!", H24: 5, H25: "#VALUE!",
      H26: "#ERROR!", H27: "#ERROR!", H28: "#ERROR!", H29: "#ERROR!",
      H30: 1, H31: "#VALUE!",
    };
    for (const [ref, exp] of Object.entries(expected)) {
      expect(wb.sheets[0].cells[ref]?.computed, `client cell ${ref}`).toBe(exp);
    }

    const { snapshot } = await artifactSessionClient.create({
      artifactType: "spreadsheet",
      initialState: {
        activeSheetId: "sheet-1",
        sheets: [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }],
      },
    });
    try {
      const applied = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.add", sheetId: "sheet-1", name: "Duplicate" },
        { type: "sheet.add", sheetId: "sheet-long", name: "S".repeat(80) },
        { type: "sheet.add", sheetId: "sheet-extra", name: "Extra" },
        { type: "sheet.rename", sheetId: "Extra", name: "R".repeat(80) },
        { type: "sheet.delete", sheetId: "missing-sheet" },
        { type: "sheet.reorder", order: ["sheet-extra", "sheet-1"] },
      ]);
      const state = applied.snapshot.state as SpreadsheetArtifactState;
      expect(applied.results[0]).toMatchObject({ opType: "sheet.add", applied: false, reason: "duplicate_sheet" });
      expect(applied.results[4]).toMatchObject({ opType: "sheet.delete", applied: false, reason: "not_found" });
      expect(state.sheets.map((s) => s.id)).toEqual(["sheet-extra", "sheet-1", "sheet-long"]);
      expect(state.sheets.find((s) => s.id === "sheet-long")?.name.length).toBe(64);
      expect(state.sheets.find((s) => s.id === "sheet-extra")?.name.length).toBe(64);
      expect(state.activeSheetId).toBe("sheet-1");

      const deleted = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.delete", sheetId: "sheet-long" },
      ]);
      expect(deleted.results[0]).toMatchObject({ opType: "sheet.delete", applied: true, sheetId: "sheet-long" });

      await expect(artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.rename", sheetId: "sheet-1", name: "   " },
      ])).rejects.toThrow("Sheet name is required.");
      await expect(artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.reorder", order: "bad" },
      ])).rejects.toThrow("sheet.reorder requires an order array.");
    } finally {
      await artifactSessionClient.close(snapshot.sessionId);
    }
  });

  it("matches host Batch 31 parity: sheet.* re-evaluates cross-sheet formulas and cell.set LWW/sheetId", async () => {
    const { snapshot } = await artifactSessionClient.create({
      artifactType: "spreadsheet",
      initialState: {
        activeSheetId: "sheet-1",
        sheets: [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }],
      },
    });
    const getS1 = (snap: typeof snapshot) =>
      (snap.state as SpreadsheetArtifactState).sheets.find((s) => s.id === "sheet-1")!.cells;

    try {
      const init = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.add", sheetId: "sheet-2", name: "Sheet2" },
        { type: "cell.set", sheetId: "sheet-2", cell: "A1", value: 10 },
        { type: "cell.set", sheetId: "sheet-2", cell: "A2", value: 20 },
        { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=Sheet2!A1" },
        { type: "cell.set", sheetId: "sheet-1", cell: "B2", formula: "=SUM(Sheet2!A1:A2)" },
        { type: "cell.set", sheetId: "sheet-1", cell: "B3", formula: "=COUNTA(Sheet2!A1)" },
      ]);
      expect(getS1(init.snapshot).B1.computed).toBe(10);
      expect(getS1(init.snapshot).B2.computed).toBe(30);
      expect(getS1(init.snapshot).B3.computed).toBe(1);

      const renamedAway = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.rename", sheetId: "sheet-2", name: "Data" },
      ]);
      expect(getS1(renamedAway.snapshot).B1.computed).toBe("#REF!");
      expect(getS1(renamedAway.snapshot).B2.computed).toBe("#REF!");
      expect(getS1(renamedAway.snapshot).B3.computed).toBe(1);

      const readded = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.add", sheetId: "sheet-3", name: "Sheet2" },
      ]);
      expect(getS1(readded.snapshot).B1.computed).toBe(0);
      expect(getS1(readded.snapshot).B2.computed).toBe(0);
      expect(getS1(readded.snapshot).B3.computed).toBe(0);

      const filled = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-3", cell: "A1", value: 5 },
        { type: "cell.set", sheetId: "sheet-3", cell: "A2", value: 7 },
      ]);
      expect(getS1(filled.snapshot).B1.computed).toBe(5);
      expect(getS1(filled.snapshot).B2.computed).toBe(12);
      expect(getS1(filled.snapshot).B3.computed).toBe(1);

      const deleted = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.delete", sheetId: "sheet-3" },
      ]);
      expect(getS1(deleted.snapshot).B1.computed).toBe("#REF!");
      expect(getS1(deleted.snapshot).B2.computed).toBe("#REF!");
      expect(getS1(deleted.snapshot).B3.computed).toBe(1);

      const renamedBack = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "sheet.rename", sheetId: "sheet-2", name: "Sheet2" },
      ]);
      expect(getS1(renamedBack.snapshot).B1.computed).toBe(10);
      expect(getS1(renamedBack.snapshot).B2.computed).toBe(30);
      expect(getS1(renamedBack.snapshot).B3.computed).toBe(1);

      const lww = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "first", clock: 10, actorId: "a" },
        { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "stale-clock", clock: 5, actorId: "z" },
        { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "stale-actor", clock: 10, actorId: "0" },
        { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "tie-win", clock: 10, actorId: "b" },
        { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: "newer", clock: 12, actorId: "a" },
      ]);
      expect(lww.results[0]).toMatchObject({ opType: "cell.set", applied: true, sheetId: "sheet-1", cell: "C1", computed: "first" });
      expect(lww.results[1]).toEqual({ opType: "cell.set", clock: 5, actorId: "z", applied: false, reason: "lww_stale" });
      expect(lww.results[2]).toEqual({ opType: "cell.set", clock: 10, actorId: "0", applied: false, reason: "lww_stale" });
      expect(lww.results[3]).toMatchObject({ opType: "cell.set", applied: true, sheetId: "sheet-1", cell: "C1", computed: "tie-win" });
      expect(lww.results[4]).toMatchObject({ opType: "cell.set", applied: true, sheetId: "sheet-1", cell: "C1", computed: "newer" });
      expect(getS1(lww.snapshot).C1.value).toBe("newer");
      expect(getS1(lww.snapshot).C1._clock).toBe(12);
      expect(getS1(lww.snapshot).C1._actor).toBe("a");
    } finally {
      await artifactSessionClient.close(snapshot.sessionId);
    }
  });

  it("matches host Batch 32 parity: cell.style and cell.clear LWW stamp/guard, return fields, errors, and rollback", async () => {
    const { snapshot } = await artifactSessionClient.create({
      artifactType: "spreadsheet",
      initialState: {
        activeSheetId: "sheet-1",
        sheets: [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }],
      },
    });
    expect(snapshot.lamportClock).toBe(0);
    const getS1 = (snap: typeof snapshot) =>
      (snap.state as SpreadsheetArtifactState).sheets.find((s) => s.id === "sheet-1")!.cells;

    try {
      // cell.style on empty cell stamps _clock/_actor, returns { sheetId, cell }, and blocks stale cell.set
      const styled = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.style", sheetId: "sheet-1", cell: " a1 ", style: { bold: true }, clock: 10, actorId: "a" },
        { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "stale-after-style", clock: 5, actorId: "b" },
      ]);
      expect(styled.results[0]).toEqual({ opType: "cell.style", clock: 10, actorId: "a", applied: true, sheetId: "sheet-1", cell: "A1" });
      expect(styled.results[1]).toEqual({ opType: "cell.set", clock: 5, actorId: "b", applied: false, reason: "lww_stale" });
      expect(getS1(styled.snapshot).A1).toEqual({
        value: null,
        formula: null,
        computed: null,
        style: { bold: true },
        _clock: 10,
        _actor: "a",
      });

      // Newer cell.set succeeds and preserves existing style
      const setNewer = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 42, clock: 15, actorId: "b" },
        { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=A1*2", clock: 16, actorId: "b" },
      ]);
      expect(getS1(setNewer.snapshot).A1.style).toEqual({ bold: true });
      expect(getS1(setNewer.snapshot).B1.computed).toBe(84);

      // Host has no LWW guard on cell.style: lower clock still merges style and overwrites _clock/_actor
      const restyledLower = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.style", sheetId: "sheet-1", cell: "A1", style: { italic: true }, clock: 5, actorId: "c" },
      ]);
      expect(restyledLower.results[0]).toEqual({ opType: "cell.style", clock: 5, actorId: "c", applied: true, sheetId: "sheet-1", cell: "A1" });
      expect(getS1(restyledLower.snapshot).A1.style).toEqual({ bold: true, italic: true });
      expect(getS1(restyledLower.snapshot).A1._clock).toBe(5);
      expect(getS1(restyledLower.snapshot).A1._actor).toBe("c");

      // Default client actorId matches desktop/ipc-handlers.js:3261 ("viewer:renderer")
      const rendererOp = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.style", sheetId: "sheet-1", cell: "C1", style: { bold: true } },
      ]);
      expect(rendererOp.results[0].actorId).toBe("viewer:renderer");
      expect(getS1(rendererOp.snapshot).C1._actor).toBe("viewer:renderer");

      // Invalid cell.style throws ERR_INVALID_OP and rolls back mid-batch mutation
      for (const badOp of [
        { type: "cell.style", sheetId: "sheet-1", cell: "NOT_A_CELL", style: { bold: true } },
        { type: "cell.style", sheetId: "sheet-1", cell: "A1", style: null },
        { type: "cell.style", sheetId: "sheet-1", cell: "A1", style: "bold" },
        { type: "cell.style", sheetId: "sheet-1", cell: "A1" },
      ]) {
        await expect(
          artifactSessionClient.applyOps(snapshot.sessionId, [
            { type: "cell.set", sheetId: "sheet-1", cell: "D1", value: "rollback-me", clock: 50, actorId: "z" },
            badOp,
          ]),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message: "cell.style requires valid cell and style object.",
        });
        expect(getS1((await artifactSessionClient.get(snapshot.sessionId))!).D1).toBeUndefined();
      }

      // Invalid cell.clear throws ERR_INVALID_OP and rolls back mid-batch mutation
      await expect(
        artifactSessionClient.applyOps(snapshot.sessionId, [
          { type: "cell.set", sheetId: "sheet-1", cell: "D1", value: "rollback-me", clock: 50, actorId: "z" },
          { type: "cell.clear", sheetId: "sheet-1", cell: "NOT_A_CELL" },
        ]),
      ).rejects.toMatchObject({
        code: "ERR_INVALID_OP",
        message: "Invalid cell reference: NOT_A_CELL",
      });
      expect(getS1((await artifactSessionClient.get(snapshot.sessionId))!).D1).toBeUndefined();

      // cell.clear has no LWW guard, returns { sheetId, cell }, deletes cell, and re-evaluates formulas
      const cleared = await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.clear", sheetId: "sheet-1", cell: " a1 ", clock: 1, actorId: "a" },
      ]);
      expect(cleared.results[0]).toEqual({ opType: "cell.clear", clock: 1, actorId: "a", applied: true, sheetId: "sheet-1", cell: "A1" });
      expect(getS1(cleared.snapshot).A1).toBeUndefined();
      expect(getS1(cleared.snapshot).B1.computed).toBe(0);
    } finally {
      await artifactSessionClient.close(snapshot.sessionId);
    }
  });

  it("matches host Batch 33 parity: createInitialDocumentState, cell.set error, chart.*/object.*, sheet.* codes, and unsupported row/col/merge ops", async () => {
    const emptyInit = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      initialState: { sheets: [] },
    });
    const partialInit = await artifactSessionClient.create<SpreadsheetArtifactState>({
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
    const anchorChart = { kind: "twoCellAnchor", position: { x: 10, y: 20, width: 300, height: 200 } };
    const anchored = await artifactSessionClient.create<SpreadsheetArtifactState>({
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
    try {
      // 1. createInitialDocumentState: empty sheets -> [Sheet1]
      expect(emptyInit.snapshot.state).toEqual({
        activeSheetId: "sheet-1",
        sheets: [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }],
      });

      // 2. createInitialDocumentState: defaults, trimming, optional fields, activeSheetId, formula eval
      expect(partialInit.snapshot.state.activeSheetId).toBe("s1");
      expect(partialInit.snapshot.state.sheets[0]).toEqual({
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
      expect(partialInit.snapshot.state.sheets[1].id).toBe("sheet-2");
      expect(partialInit.snapshot.state.sheets[1].name).toBe("Sheet2");
      expect(partialInit.snapshot.state.sheets[1].charts).toEqual([]);
      expect(partialInit.snapshot.state.sheets[1].objects).toEqual([]);
      expect(partialInit.snapshot.state.sheets[1].cells.A1.computed).toBe(3);

      // 3. cell.set invalid ref throws ERR_INVALID_OP with canonical message and rolls back
      for (const badRef of ["NOT_A_CELL", ""]) {
        await expect(
          artifactSessionClient.applyOps(emptyInit.snapshot.sessionId, [
            { type: "cell.set", sheetId: "sheet-1", cell: "Z1", value: "rollback", clock: 5, actorId: "a" },
            { type: "cell.set", sheetId: "sheet-1", cell: badRef, value: 1 },
          ]),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message: `Invalid cell reference: ${badRef}`,
        });
        expect((await artifactSessionClient.get<SpreadsheetArtifactState>(emptyInit.snapshot.sessionId))!.state.sheets[0].cells.Z1).toBeUndefined();
      }

      // 4. chart.upsert / chart.delete validation, normalization, defaults, _clock/_actor, and sourceAnchor preservation
      for (const badChartOp of [
        { type: "chart.upsert", sheetId: "sheet-1" },
        { type: "chart.upsert", sheetId: "sheet-1", chart: null },
        { type: "chart.upsert", sheetId: "sheet-1", chart: "bad" },
      ]) {
        await expect(
          artifactSessionClient.applyOps(emptyInit.snapshot.sessionId, [badChartOp]),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message: "chart.upsert requires a chart definition.",
        });
      }
      await expect(
        artifactSessionClient.applyOps(emptyInit.snapshot.sessionId, [
          { type: "chart.upsert", sheetId: "sheet-1", chart: { type: "radar" } },
        ]),
      ).rejects.toMatchObject({
        code: "ERR_INVALID_OP",
        message: "Unsupported chart type 'radar'. Supported: bar, line, pie, area, scatter, histogram, waterfall, funnel, treemap, combo",
      });
      const chartUpsert = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(anchored.snapshot.sessionId, [
        { type: "chart.upsert", sheetId: "sheet-1", chart: { id: "c-1", type: "  LINE ", title: "T".repeat(220), dataRange: "  A1:B5  ", options: { legend: true } }, clock: 20, actorId: "a" },
      ]);
      expect(chartUpsert.results[0]).toEqual({ opType: "chart.upsert", clock: 20, actorId: "a", applied: true, sheetId: "sheet-1", chartId: "c-1" });
      expect(chartUpsert.snapshot.state.sheets[0].charts[0]).toEqual({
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
      const chartDel = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(anchored.snapshot.sessionId, [
        { type: "chart.delete", sheetId: "sheet-1", chartId: "missing", clock: 21, actorId: "a" },
        { type: "chart.delete", sheetId: "sheet-1", chartId: "c-1", clock: 22, actorId: "a" },
      ]);
      expect(chartDel.results[0].applied).toBe(false);
      expect(chartDel.results[1].applied).toBe(true);

      // 5. object.upsert / object.delete validation, kind-specific fields, defaults, _clock/_actor, and sourceAnchor preservation
      await expect(
        artifactSessionClient.applyOps(anchored.snapshot.sessionId, [{ type: "object.upsert", sheetId: "sheet-1", object: null }]),
      ).rejects.toMatchObject({
        code: "ERR_INVALID_OP",
        message: "object.upsert requires an object payload.",
      });
      await expect(
        artifactSessionClient.applyOps(anchored.snapshot.sessionId, [{ type: "object.upsert", sheetId: "sheet-1", object: { kind: "shape" } }]),
      ).rejects.toMatchObject({
        code: "ERR_INVALID_OP",
        message: "Unsupported spreadsheet object kind: shape",
      });
      const objUpsert = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(anchored.snapshot.sessionId, [
        { type: "object.upsert", sheetId: "sheet-1", object: { id: "o-1", kind: " TEXTBOX ", text: "Updated" }, clock: 23, actorId: "b" },
        { type: "object.upsert", sheetId: "sheet-1", object: { id: "o-2", kind: "checkbox", label: "Done", checked: 1, linkedCell: 42 }, clock: 24, actorId: "b" },
        { type: "object.upsert", sheetId: "sheet-1", object: { id: "o-3", kind: "image", src: "https://example.com/a.png" }, clock: 25, actorId: "b" },
      ]);
      expect(objUpsert.results[0]).toEqual({ opType: "object.upsert", clock: 23, actorId: "b", applied: true, sheetId: "sheet-1", objectId: "o-1" });
      expect(objUpsert.snapshot.state.sheets[0].objects[0]).toEqual({
        id: "o-1", kind: "textbox", text: "Updated", position: { x: 0, y: 0, width: 160, height: 48 }, _clock: 23, _actor: "b", sourceAnchor: anchorChart,
      });
      expect(objUpsert.snapshot.state.sheets[0].objects[1]).toEqual({
        id: "o-2", kind: "checkbox", label: "Done", checked: true, linkedCell: null, position: { x: 0, y: 0, width: 160, height: 48 }, _clock: 24, _actor: "b",
      });
      expect(objUpsert.snapshot.state.sheets[0].objects[2]).toEqual({
        id: "o-3", kind: "image", src: "https://example.com/a.png", alt: "", position: { x: 0, y: 0, width: 160, height: 48 }, _clock: 25, _actor: "b",
      });
      const objDel = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(anchored.snapshot.sessionId, [
        { type: "object.delete", sheetId: "sheet-1", objectId: "missing", clock: 26, actorId: "b" },
        { type: "object.delete", sheetId: "sheet-1", objectId: "o-1", clock: 27, actorId: "b" },
      ]);
      expect(objDel.results[0].applied).toBe(false);
      expect(objDel.results[1].applied).toBe(true);

      // 6. row.*, col.*, merge.* unsupported on client with ERR_INVALID_OP and rollback
      for (const opType of ["row.insert", "row.delete", "col.insert", "col.delete", "merge.cells"]) {
        await expect(
          artifactSessionClient.applyOps(emptyInit.snapshot.sessionId, [
            { type: "cell.set", sheetId: "sheet-1", cell: "Z1", value: "rollback", clock: 30, actorId: "a" },
            { type: opType, sheetId: "sheet-1" },
          ]),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message: `Unsupported spreadsheet op: ${opType}`,
        });
        expect((await artifactSessionClient.get<SpreadsheetArtifactState>(emptyInit.snapshot.sessionId))!.state.sheets[0].cells.Z1).toBeUndefined();
      }

      // 7. sheet.* error codes
      for (const [op, message] of [
        [{ type: "sheet.rename", sheetId: "sheet-1", name: "   " }, "Sheet name is required."],
        [{ type: "sheet.delete", sheetId: "sheet-1" }, "Workbook must retain at least one sheet."],
        [{ type: "sheet.reorder", order: "bad" }, "sheet.reorder requires an order array."],
      ] as Array<[Record<string, unknown> & { type: string }, string]>) {
        await expect(
          artifactSessionClient.applyOps(emptyInit.snapshot.sessionId, [op]),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message,
        });
      }
    } finally {
      await artifactSessionClient.close(emptyInit.snapshot.sessionId);
      await artifactSessionClient.close(partialInit.snapshot.sessionId);
      await artifactSessionClient.close(anchored.snapshot.sessionId);
    }
  });

  it("Batch 34 W6: aligns applyOps input guards, cell.set whitespace/padded formula edges, and presentation init/op parity with host", async () => {
    const wb = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      title: "Guards",
    });
    const emptyPres = await artifactSessionClient.create<PresentationArtifactState>({
      artifactType: "presentation",
      initialState: { slides: [] },
    });
    const partialPres = await artifactSessionClient.create<PresentationArtifactState>({
      artifactType: "presentation",
      initialState: {
        aspectRatio: 42,
        slides: [
          { id: "   ", background: "url(javascript:alert(1))", elements: "bad", speakerNotes: 99 },
          { id: " s2 ", background: "#0f172a", elements: [], speakerNotes: "Keep" },
        ],
      },
    });
    const oneSlide = await artifactSessionClient.create<PresentationArtifactState>({
      artifactType: "presentation",
      initialState: { slides: [{ id: "only" }] },
    });
    try {
      // 1. applyOps input validation + rollback
      for (const badOps of [[], null, undefined, "not-an-array"]) {
        await expect(
          artifactSessionClient.applyOps(wb.snapshot.sessionId, badOps as never),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message: "applyOps requires a non-empty ops array.",
        });
      }
      for (const badOp of [null, undefined, "str", 42, {}, { type: 123 }]) {
        await expect(
          artifactSessionClient.applyOps(wb.snapshot.sessionId, [
            { type: "cell.set", sheetId: "sheet-1", cell: "Z9", value: "rollback", clock: 1, actorId: "a" },
            badOp as never,
          ]),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message: "Each CRDT operation must be an object with a string type.",
        });
        expect((await artifactSessionClient.get<SpreadsheetArtifactState>(wb.snapshot.sessionId))!.state.sheets[0].cells.Z9).toBeUndefined();
      }

      // 2. cell.set whitespace-only op.formula and padded-formula op.value edge cases
      const edgeRes = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(wb.snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-1", cell: "A1", formula: "   ", value: "hello", clock: 10, actorId: "a" },
        { type: "cell.set", sheetId: "sheet-1", cell: "A2", formula: "   ", value: " =1+2 ", clock: 11, actorId: "a" },
        { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: " =1+2 ", clock: 12, actorId: "a" },
      ]);
      const cells = edgeRes.snapshot.state.sheets[0].cells;
      expect({ value: cells.A1.value, formula: cells.A1.formula, computed: cells.A1.computed }).toEqual({
        value: "hello", formula: null, computed: "hello",
      });
      expect({ value: cells.A2.value, formula: cells.A2.formula, computed: cells.A2.computed }).toEqual({
        value: null, formula: "=1+2", computed: 3,
      });
      expect({ value: cells.A3.value, formula: cells.A3.formula, computed: cells.A3.computed }).toEqual({
        value: null, formula: "=1+2", computed: 3,
      });

      // 3. Presentation initial state normalization
      expect(emptyPres.snapshot.state).toEqual({
        slides: [{ id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" }],
        activeSlideId: "slide-1",
        aspectRatio: "16:9",
      });
      expect(partialPres.snapshot.state).toEqual({
        slides: [
          { id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" },
          { id: "s2", background: "#0f172a", elements: [], speakerNotes: "Keep" },
        ],
        activeSlideId: "slide-1",
        aspectRatio: "16:9",
      });

      // 4. Presentation slide.* & element.* ops
      const addRes = await artifactSessionClient.applyOps<PresentationArtifactState>(emptyPres.snapshot.sessionId, [
        { type: "slide.add", slideId: "slide-2", index: 1.5, background: "url(javascript:x)", speakerNotes: "N2", clock: 10, actorId: "a" },
        { type: "slide.add", slideId: "slide-2", clock: 11, actorId: "a" },
        { type: "slide.add", slideId: "slide-3", index: 0, background: "#112233", clock: 12, actorId: "a" },
      ]);
      expect(addRes.results[0]).toEqual({ opType: "slide.add", clock: 10, actorId: "a", applied: true, slideId: "slide-2", index: 1 });
      expect(addRes.results[1]).toEqual({ opType: "slide.add", clock: 11, actorId: "a", applied: false, reason: "duplicate_slide" });
      expect(addRes.results[2]).toEqual({ opType: "slide.add", clock: 12, actorId: "a", applied: true, slideId: "slide-3", index: 0 });
      expect(addRes.snapshot.state.activeSlideId).toBe("slide-1");
      expect(addRes.snapshot.state.slides.map((s) => s.id)).toEqual(["slide-3", "slide-1", "slide-2"]);
      expect(addRes.snapshot.state.slides[2].background).toBe("#ffffff");

      await expect(
        artifactSessionClient.applyOps(emptyPres.snapshot.sessionId, [{ type: "slide.reorder", order: "bad" }]),
      ).rejects.toMatchObject({
        code: "ERR_INVALID_OP",
        message: "slide.reorder requires an order array.",
      });
      const reorderRes = await artifactSessionClient.applyOps<PresentationArtifactState>(emptyPres.snapshot.sessionId, [
        { type: "slide.reorder", order: ["slide-2", 999], clock: 13, actorId: "a" },
      ]);
      expect(reorderRes.results[0]).toEqual({ opType: "slide.reorder", clock: 13, actorId: "a", applied: true });
      expect(reorderRes.snapshot.state.slides.map((s) => s.id)).toEqual(["slide-2", "slide-3", "slide-1"]);

      const notesBgRes = await artifactSessionClient.applyOps<PresentationArtifactState>(emptyPres.snapshot.sessionId, [
        { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "Fresh", clock: 20, actorId: "b" },
        { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "Stale", clock: 19, actorId: "z" },
        { type: "slide.updateBackground", slideId: "slide-1", background: "#abcdef", clock: 21, actorId: "b" },
      ]);
      expect(notesBgRes.results[0]).toEqual({ opType: "slide.setSpeakerNotes", clock: 20, actorId: "b", applied: true, slideId: "slide-1" });
      expect(notesBgRes.results[1]).toEqual({ opType: "slide.setSpeakerNotes", clock: 19, actorId: "z", applied: false, reason: "lww_stale" });
      expect(notesBgRes.results[2]).toEqual({ opType: "slide.updateBackground", clock: 21, actorId: "b", applied: true, slideId: "slide-1" });
      const slide1After = notesBgRes.snapshot.state.slides.find((s) => s.id === "slide-1")!;
      expect(slide1After.speakerNotes).toBe("Fresh");
      expect(slide1After._notesClock).toBe(20);
      expect(slide1After._notesActor).toBe("b");
      expect(slide1After.background).toBe("#abcdef");

      const delRes = await artifactSessionClient.applyOps<PresentationArtifactState>(emptyPres.snapshot.sessionId, [
        { type: "slide.delete", slideId: "missing", clock: 22, actorId: "b" },
        { type: "slide.delete", slideId: "slide-1", clock: 23, actorId: "b" },
      ]);
      expect(delRes.results[0]).toEqual({ opType: "slide.delete", clock: 22, actorId: "b", applied: false, reason: "not_found" });
      expect(delRes.results[1]).toEqual({ opType: "slide.delete", clock: 23, actorId: "b", applied: true, slideId: "slide-1" });
      expect(delRes.snapshot.state.activeSlideId).toBe("slide-2");

      await expect(
        artifactSessionClient.applyOps(oneSlide.snapshot.sessionId, [{ type: "slide.delete", slideId: "only" }]),
      ).rejects.toMatchObject({
        code: "ERR_INVALID_OP",
        message: "Presentation must retain at least one slide.",
      });

      for (const [elOp, expectedMsg] of [
        [{ type: "element.upsert", slideId: "slide-2", element: null }, "element.upsert requires slideId and element payload."],
        [{ type: "element.upsert", slideId: "slide-2", element: { kind: "video" } }, "Unsupported slide element kind: video"],
        [{ type: "element.upsert", slideId: "slide-2", element: { kind: "chart", chartType: "radar" } }, "Unsupported chart type: radar"],
        [{ type: "element.upsert", slideId: "slide-2", element: { kind: "image", crop: { topLeft: 2 } } }, "Invalid presentation crop.topLeft value (expected 0..1)."],
        [{ type: "element.upsert", slideId: "slide-2", element: { kind: "shape", border: { style: "groove" } } }, "Unsupported border style: groove"],
        [{ type: "element.upsert", slideId: "slide-2", element: { kind: "shape", border: { style: "solid", width: 80 } } }, "Border width must be between 0 and 64."],
        [{ type: "slide.unknown", slideId: "slide-2" }, "Unsupported presentation op: slide.unknown"],
      ] as Array<[Record<string, unknown> & { type: string }, string]>) {
        await expect(
          artifactSessionClient.applyOps(emptyPres.snapshot.sessionId, [elOp]),
        ).rejects.toMatchObject({
          code: "ERR_INVALID_OP",
          message: expectedMsg,
        });
      }
      const elRes = await artifactSessionClient.applyOps<PresentationArtifactState>(emptyPres.snapshot.sessionId, [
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
      ]);
      expect(elRes.results[0]).toEqual({ opType: "element.upsert", clock: 30, actorId: "b", applied: true, slideId: "slide-2", elementId: "e1" });
      expect(elRes.results[1]).toEqual({ opType: "element.upsert", clock: 29, actorId: "z", applied: false, reason: "lww_stale" });
      expect(elRes.snapshot.state.slides[0].elements[0]).toEqual({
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
      expect(elRes.snapshot.state.slides[0].elements[1]).toEqual({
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
      const elDelRes = await artifactSessionClient.applyOps<PresentationArtifactState>(emptyPres.snapshot.sessionId, [
        { type: "element.delete", slideId: "slide-2", elementId: "missing", clock: 32, actorId: "b" },
        { type: "element.delete", slideId: "slide-2", elementId: "e2", clock: 33, actorId: "b" },
      ]);
      expect(elDelRes.results[0].applied).toBe(false);
      expect(elDelRes.results[1].applied).toBe(true);
    } finally {
      await artifactSessionClient.close(wb.snapshot.sessionId);
      await artifactSessionClient.close(emptyPres.snapshot.sessionId);
      await artifactSessionClient.close(partialPres.snapshot.sessionId);
      await artifactSessionClient.close(oneSlide.snapshot.sessionId);
    }
  });

  it("matches host annotation.* ops and write-limit budgets with atomic rollback and paused syncState", async () => {
    const pausedEvents: Array<Record<string, unknown>> = [];
    const unsubscribe = artifactSessionClient.onEvent((evt) => {
      if (evt.event === "session.paused") pausedEvents.push(evt as unknown as Record<string, unknown>);
    });
    const defaultSession = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
    });
    const opLimited = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      maxOps: 2,
    });
    const byteLimited = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      maxBytes: 1024,
    });
    try {
      // 1. Default limits match desktop/artifact-session-host.js
      expect(defaultSession.snapshot.limits.maxOps).toBe(50_000);
      expect(defaultSession.snapshot.limits.maxBytes).toBe(16 * 1024 * 1024);
      expect(defaultSession.snapshot.limits.estimatedBytes).toBeGreaterThan(0);

      // 2. annotation.add / annotation.resolve + rollback
      const annRes = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(
        defaultSession.snapshot.sessionId,
        [
          { type: "annotation.add", id: "ann-1", target: "sheet-1!A1", comment: "Check total", author: "alice", clock: 10 },
          { type: "annotation.add", id: "   ", target: 42, comment: null, clock: 11 },
          { type: "annotation.resolve", id: "missing-ann", clock: 12 },
          { type: "annotation.resolve", id: "ann-1", clock: 13 },
          { type: "annotation.resolve", id: "ann-1", resolved: false, clock: 14 },
        ],
        "reviewer",
      );
      expect(annRes.results[0].applied).toBe(true);
      expect(annRes.results[0].annotationId).toBe("ann-1");
      expect(String(annRes.results[1].annotationId)).toMatch(/^ann-[0-9a-f]{8}$/);
      expect(annRes.results[2].applied).toBe(false);
      expect(annRes.results[3].applied).toBe(true);
      expect(annRes.results[4].applied).toBe(true);
      expect(annRes.snapshot.annotations).toHaveLength(2);
      expect(annRes.snapshot.annotations[0]).toMatchObject({
        id: "ann-1",
        target: "sheet-1!A1",
        comment: "Check total",
        author: "alice",
        resolved: false,
        _clock: 10,
      });
      expect(annRes.snapshot.annotations[1]).toMatchObject({
        target: "",
        comment: "",
        author: "reviewer",
        resolved: false,
        _clock: 11,
      });

      await expect(
        artifactSessionClient.applyOps(defaultSession.snapshot.sessionId, [
          { type: "annotation.add", id: "ann-rollback", target: "A2", comment: "Should vanish" },
          { type: "unknown.op" },
        ]),
      ).rejects.toMatchObject({ code: "ERR_INVALID_OP" });
      expect((await artifactSessionClient.get(defaultSession.snapshot.sessionId))?.annotations).toHaveLength(2);

      // 3. maxOps budget pauses session and rejects subsequent edits
      await artifactSessionClient.applyOps(opLimited.snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 1 },
        { type: "cell.set", sheetId: "sheet-1", cell: "A2", value: 2 },
      ]);
      await expect(
        artifactSessionClient.applyOps(opLimited.snapshot.sessionId, [
          { type: "cell.set", sheetId: "sheet-1", cell: "A3", value: 3 },
        ]),
      ).rejects.toMatchObject({
        code: "ERR_WRITE_LIMIT_EXCEEDED",
        message: "Session exceeded maximum operation budget (2).",
      });
      const pausedOpSnap = await artifactSessionClient.get<SpreadsheetArtifactState>(opLimited.snapshot.sessionId);
      expect(pausedOpSnap?.paused).toBe(true);
      expect(pausedOpSnap?.syncState).toBe("paused");
      expect(pausedOpSnap?.state?.sheets[0].cells.A3).toBeUndefined();
      expect(pausedEvents).toHaveLength(1);
      expect(pausedEvents[0].sessionId).toBe(opLimited.snapshot.sessionId);
      expect((await artifactSessionClient.retrySync(opLimited.snapshot.sessionId)).syncState).toBe("paused");
      expect((await artifactSessionClient.markSaved(opLimited.snapshot.sessionId)).syncState).toBe("paused");
      await expect(
        artifactSessionClient.applyOps(opLimited.snapshot.sessionId, [
          { type: "cell.set", sheetId: "sheet-1", cell: "A4", value: 4 },
        ]),
      ).rejects.toMatchObject({ code: "ERR_WRITE_LIMIT_EXCEEDED" });

      // 4. maxBytes budget rolls back state, pauses session, and emits session.paused
      await expect(
        artifactSessionClient.applyOps(byteLimited.snapshot.sessionId, [
          { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "x".repeat(1200) },
        ]),
      ).rejects.toMatchObject({
        code: "ERR_WRITE_LIMIT_EXCEEDED",
        message: "Session exceeded maximum byte budget (1024 bytes).",
      });
      const pausedByteSnap = await artifactSessionClient.get<SpreadsheetArtifactState>(byteLimited.snapshot.sessionId);
      expect(pausedByteSnap?.paused).toBe(true);
      expect(pausedByteSnap?.syncState).toBe("paused");
      expect(pausedByteSnap?.state?.sheets[0].cells.A1).toBeUndefined();
      expect(pausedByteSnap?.limits.opCount).toBe(0);
      expect(pausedEvents).toHaveLength(2);
    } finally {
      unsubscribe();
      await artifactSessionClient.close(defaultSession.snapshot.sessionId);
      await artifactSessionClient.close(opLimited.snapshot.sessionId);
      await artifactSessionClient.close(byteLimited.snapshot.sessionId);
    }
  });
});
