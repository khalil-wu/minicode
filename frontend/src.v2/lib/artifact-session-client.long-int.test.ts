// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  artifactSessionClient,
  buildInitialSpreadsheetFromCsv,
  buildPptxBytesFromState,
  buildPresentationHtmlFromState,
  buildXlsxBytesFromState,
  bytesToBase64,
  base64ToBytes,
  clearPersistedArtifactFilesForTests,
  exportSheetToCsv,
  parsePptxBytesToState,
  parseXlsxBytesToState,
} from "./artifact-session-client";
import type { PresentationArtifactState, SpreadsheetArtifactState } from "../desktop/runtime";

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
  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.size, true);
  ev.setUint16(10, entries.size, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

function patchZipXml(bytes: Uint8Array, patcher: (xmlByPath: Map<string, string>) => void): Uint8Array {
  const decoder = new TextDecoder("utf-8");
  const encoder = new TextEncoder();
  const rawEntries = readStoredZip(bytes);
  const xmlMap = new Map<string, string>();
  for (const [name, data] of rawEntries.entries()) {
    xmlMap.set(name, decoder.decode(data));
  }
  patcher(xmlMap);
  const patched = new Map<string, Uint8Array>();
  for (const [name, xml] of xmlMap.entries()) {
    patched.set(name, encoder.encode(xml));
  }
  return writeStoredZip(patched);
}

function extractXmlMap(bytes: Uint8Array): Map<string, string> {
  const decoder = new TextDecoder("utf-8");
  const out = new Map<string, string>();
  for (const [name, data] of readStoredZip(bytes).entries()) {
    out.set(name, decoder.decode(data));
  }
  return out;
}

interface ParsedCellXml {
  raw: string;
  t: string | null;
  v: string | null;
  f: string | null;
  text: string | null;
}

function extractCells(sheetXml: string): Record<string, ParsedCellXml> {
  const cells: Record<string, ParsedCellXml> = {};
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let m: RegExpExecArray | null;
  while ((m = cellRe.exec(sheetXml)) !== null) {
    const attrs = m[1];
    const body = m[2] || "";
    const refMatch = attrs.match(/\br="([^"]+)"/);
    if (!refMatch) continue;
    cells[refMatch[1]] = {
      raw: m[0],
      t: attrs.match(/\bt="([^"]+)"/)?.[1] ?? null,
      v: body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1] ?? null,
      f: body.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/)?.[1] ?? null,
      text: body.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/)?.[1] ?? null,
    };
  }
  return cells;
}

function buildLongIntSeedXlsx(): Uint8Array {
  const base = buildXlsxBytesFromState({
    activeSheetId: "sheet-1",
    sheets: [
      { id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] },
      { id: "sheet-2", name: "Sheet2", cells: {}, charts: [], objects: [] },
    ],
  });

  const row1 = [
    '<row r="1">',
    '<c r="A1" t="inlineStr"><is><t>before</t></is></c>',
    '<c r="B1"><v>9007199254740993</v></c>',
    '<c r="C1"><v>12345678901234567890</v></c>',
    '<c r="D1"><v>-12345678901234567890</v></c>',
    '<c r="E1"><v>1000000000000000000000</v></c>',
    '<c r="F1"><v>999999999999999999999999999999</v></c>',
    '<c r="G1"><v>1.50</v></c>',
    '<c r="H1"><v>1.23E+20</v></c>',
    '<c r="I1"><v>00123</v></c>',
    '<c r="J1"><v>-0</v></c>',
    '<c r="K1"><v>9007199254740991</v></c>',
    '<c r="L1"><v>-9007199254740991</v></c>',
    '<c r="M1"><v>9007199254740992</v></c>',
    '<c r="N1"><v>3.141592653589793</v></c>',
    '<c r="O1"><v>-42.75</v></c>',
    '<c r="P1" t="s"><v>0</v></c>',
    '<c r="Q1" t="b"><v>1</v></c>',
    '<c r="R1" t="str"><f>&quot;00123&quot;</f><v>00123</v></c>',
    '<c r="S1"><f>1+2</f><v>3</v></c>',
    '<c r="T1"><f>B1</f><v>9007199254740993</v></c>',
    '<c r="U1"><f>T1</f><v>9007199254740993</v></c>',
    '<c r="V1"><f>IF(1=1,B1,0)</f><v>9007199254740993</v></c>',
    '<c r="W1"><f>IF(1=2,0,C1)</f><v>12345678901234567890</v></c>',
    '<c r="X1"><f>12345678901234567890</f><v>12345678901234567890</v></c>',
    '<c r="Y1"><f>-12345678901234567890</f><v>-12345678901234567890</v></c>',
    '<c r="Z1" t="n"><v>9007199254740993</v></c>',
    '<c r="AA1"><v>0</v></c>',
    '<c r="AB1"><f>N1</f><v>3.141592653589793</v></c>',
    '<c r="AC1"><f>K1</f><v>9007199254740991</v></c>',
    '<c r="AD1"><f>IF(1=1,B1+0,0)</f><v>9007199254740992</v></c>',
    '<c r="AE1"><f>SUM(B1:B1)</f><v>9007199254740992</v></c>',
    '<c r="AF1"><f>0.1+0.2</f><v>0.3</v></c>',
    '<c r="AG1"><f>IF(S1=3,B1,0)</f><v>9007199254740993</v></c>',
    "</row>",
  ].join("");

  const sharedStringsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>0012345678901234567890</t></si></sst>';
  const contentTypesAdd = '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>';
  const wbRelsAdd = '<Relationship Id="rIdSharedStrings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>';

  return patchZipXml(base, (xml) => {
    xml.set("xl/worksheets/sheet1.xml", xml.get("xl/worksheets/sheet1.xml")!.replace(/<sheetData>[\s\S]*?<\/sheetData>/, `<sheetData>${row1}</sheetData>`));
    xml.set("xl/worksheets/sheet2.xml", xml.get("xl/worksheets/sheet2.xml")!.replace(/<sheetData>[\s\S]*?<\/sheetData>/, '<sheetData><row r="1"><c r="A1"><f>Sheet1!B1</f><v>9007199254740993</v></c></row></sheetData>'));
    xml.set("xl/sharedStrings.xml", sharedStringsXml);
    xml.set("[Content_Types].xml", xml.get("[Content_Types].xml")!.replace("</Types>", `${contentTypesAdd}</Types>`));
    xml.set("xl/_rels/workbook.xml.rels", xml.get("xl/_rels/workbook.xml.rels")!.replace("</Relationships>", `${wbRelsAdd}</Relationships>`));
  });
}

const EXPECTED_NUMERIC_V: Record<string, string> = {
  B1: "9007199254740993",
  C1: "12345678901234567890",
  D1: "-12345678901234567890",
  E1: "1000000000000000000000",
  F1: "999999999999999999999999999999",
  G1: "1.50",
  H1: "1.23E+20",
  I1: "00123",
  J1: "-0",
  K1: "9007199254740991",
  L1: "-9007199254740991",
  M1: "9007199254740992",
  N1: "3.141592653589793",
  O1: "-42.75",
  Q1: "1",
  R1: "00123",
  S1: "3",
  T1: "9007199254740993",
  U1: "9007199254740993",
  V1: "9007199254740993",
  W1: "12345678901234567890",
  X1: "12345678901234567890",
  Y1: "-12345678901234567890",
  Z1: "9007199254740993",
  AA1: "0",
  AB1: "3.141592653589793",
  AC1: "9007199254740991",
  AD1: "9007199254740992",
  AE1: "9007199254740992",
  AF1: "0.3",
  AG1: "9007199254740993",
};

const openSessions: string[] = [];

afterEach(async () => {
  while (openSessions.length > 0) {
    await artifactSessionClient.close(openSessions.pop()!);
  }
  clearPersistedArtifactFilesForTests();
});

describe("browser fallback artifact-session-client XLSX long-integer fidelity", () => {
  it("preserves >15-digit integers, formatting variants, and formula propagation across XLSX round-trip", async () => {
    const inputBytes = buildLongIntSeedXlsx();
    const { mode, snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      sourceFormat: "xlsx",
      sourceBytesBase64: bytesToBase64(inputBytes),
    });
    expect(mode).toBe("local-browser");
    openSessions.push(snapshot.sessionId);

    const exported = await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx");
    const xml = extractXmlMap(base64ToBytes(exported.dataBase64));
    const s1 = extractCells(xml.get("xl/worksheets/sheet1.xml")!);
    const s2 = extractCells(xml.get("xl/worksheets/sheet2.xml")!);

    expect(s1.A1.text).toBe("before");
    for (const [ref, expectedV] of Object.entries(EXPECTED_NUMERIC_V)) {
      expect(s1[ref]?.v, `Sheet1!${ref} <v> mismatch`).toBe(expectedV);
    }
    expect(s1.P1.t).toBe("inlineStr");
    expect(s1.P1.text).toBe("0012345678901234567890");
    expect(s1.Q1.t).toBe("b");
    expect(s1.R1.t).toBe("str");
    expect(s1.R1.f).toBe("&quot;00123&quot;");
    expect(s1.T1.f).toBe("B1");
    expect(s1.U1.f).toBe("T1");
    expect(s1.V1.f).toBe("IF(1=1,B1,0)");
    expect(s1.W1.f).toBe("IF(1=2,0,C1)");
    expect(s1.X1.f).toBe("12345678901234567890");
    expect(s1.Y1.f).toBe("-12345678901234567890");
    expect(s2.A1.f).toBe("Sheet1!B1");
    expect(s2.A1.v).toBe("9007199254740993");

    // Verify computedNumericText is populated on exact references and cleared on arithmetic/aggregate formulas
    const state = snapshot.state.sheets[0].cells;
    expect(state.B1.numericSourceText).toBe("9007199254740993");
    expect(state.T1.computedNumericText).toBe("9007199254740993");
    expect(state.U1.computedNumericText).toBe("9007199254740993");
    expect(state.V1.computedNumericText).toBe("9007199254740993");
    expect(state.W1.computedNumericText).toBe("12345678901234567890");
    expect(state.X1.computedNumericText).toBe("12345678901234567890");
    expect(state.Y1.computedNumericText).toBe("-12345678901234567890");
    expect(state.AG1.computedNumericText).toBe("9007199254740993");
    expect(state.AD1.computedNumericText).toBeUndefined();
    expect(state.AE1.computedNumericText).toBeUndefined();
  });

  it("editing only A1 leaves B1 and all adjacent cells byte-for-byte exact across export, markSaved, and reopen", async () => {
    const filePath = "/virtual/ledger.xlsx";
    const inputBytes = buildLongIntSeedXlsx();
    const { snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      filePath,
      sourceFormat: "xlsx",
      sourceBytesBase64: bytesToBase64(inputBytes),
    });
    openSessions.push(snapshot.sessionId);

    const beforeXml = extractXmlMap(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx")).dataBase64));
    const beforeCells = extractCells(beforeXml.get("xl/worksheets/sheet1.xml")!);

    await artifactSessionClient.applyOps(snapshot.sessionId, [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "after" },
    ]);

    const afterXml = extractXmlMap(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx")).dataBase64));
    const afterCells = extractCells(afterXml.get("xl/worksheets/sheet1.xml")!);
    const afterS2 = extractCells(afterXml.get("xl/worksheets/sheet2.xml")!);

    expect(afterCells.A1.text).toBe("after");
    for (const ref of Object.keys(EXPECTED_NUMERIC_V)) {
      expect(afterCells[ref]?.raw, `Editing A1 rewrote adjacent cell ${ref}`).toBe(beforeCells[ref]?.raw);
    }
    expect(afterCells.P1.raw).toBe(beforeCells.P1.raw);
    expect(afterS2.A1.v).toBe("9007199254740993");

    await artifactSessionClient.markSaved(snapshot.sessionId);
    await artifactSessionClient.close(snapshot.sessionId);
    openSessions.pop();

    const reopened = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      filePath,
    });
    openSessions.push(reopened.snapshot.sessionId);
    const reopenedXml = extractXmlMap(base64ToBytes((await artifactSessionClient.exportSession(reopened.snapshot.sessionId, "xlsx")).dataBase64));
    const reopenedCells = extractCells(reopenedXml.get("xl/worksheets/sheet1.xml")!);
    const reopenedS2 = extractCells(reopenedXml.get("xl/worksheets/sheet2.xml")!);
    expect(reopenedCells.A1.text).toBe("after");
    for (const [ref, expectedV] of Object.entries(EXPECTED_NUMERIC_V)) {
      expect(reopenedCells[ref]?.v, `Reopened Sheet1!${ref} <v> mismatch`).toBe(expectedV);
    }
    expect(reopenedCells.P1.text).toBe("0012345678901234567890");
    expect(reopenedS2.A1.v).toBe("9007199254740993");
  });

  it("editing B1 to the same IEEE-754 double drops stale text & updates dependents; validates op.numericSourceText", async () => {
    const inputBytes = buildLongIntSeedXlsx();
    const { snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      sourceFormat: "xlsx",
      sourceBytesBase64: bytesToBase64(inputBytes),
    });
    openSessions.push(snapshot.sessionId);

    // Styling B1 must preserve exact raw text
    await artifactSessionClient.applyOps(snapshot.sessionId, [
      { type: "cell.style", sheetId: "sheet-1", cell: "B1", style: { italic: true } },
    ]);
    let s1 = extractCells(extractXmlMap(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx")).dataBase64)).get("xl/worksheets/sheet1.xml")!);
    expect(s1.B1.v).toBe("9007199254740993");
    expect(s1.T1.v).toBe("9007199254740993");

    // Ordinary edit to 9007199254740992 (same IEEE-754 double as 9007199254740993) drops stale text & updates =B1 chain
    await artifactSessionClient.applyOps(snapshot.sessionId, [
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", value: 9007199254740992 },
    ]);
    let xml = extractXmlMap(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx")).dataBase64));
    s1 = extractCells(xml.get("xl/worksheets/sheet1.xml")!);
    let s2 = extractCells(xml.get("xl/worksheets/sheet2.xml")!);
    expect(s1.B1.v).toBe("9007199254740992");
    expect(s1.T1.v).toBe("9007199254740992");
    expect(s1.U1.v).toBe("9007199254740992");
    expect(s1.V1.v).toBe("9007199254740992");
    expect(s1.AG1.v).toBe("9007199254740992");
    expect(s2.A1.v).toBe("9007199254740992");
    // Unrelated cell C1 stays exact
    expect(s1.C1.v).toBe("12345678901234567890");

    const afterDrop = await artifactSessionClient.get<SpreadsheetArtifactState>(snapshot.sessionId);
    const dropCells = afterDrop!.state.sheets[0].cells;
    expect(dropCells.B1.numericSourceText).toBeUndefined();
    expect(dropCells.T1.computedNumericText).toBeUndefined();
    expect(dropCells.U1.computedNumericText).toBeUndefined();
    expect(dropCells.V1.computedNumericText).toBeUndefined();
    expect(dropCells.AG1.computedNumericText).toBeUndefined();

    // Validated op.numericSourceText: matching accepted; mismatched, whitespace-only, and string-value rejected
    await artifactSessionClient.applyOps(snapshot.sessionId, [
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", value: Number("9007199254740995"), numericSourceText: "9007199254740995" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: 42, numericSourceText: "00123" },
      { type: "cell.set", sheetId: "sheet-1", cell: "D1", value: 0, numericSourceText: "   " },
      { type: "cell.set", sheetId: "sheet-1", cell: "E1", value: "9007199254740993", numericSourceText: "9007199254740993" },
      { type: "cell.set", sheetId: "sheet-1", cell: "F1", formula: "=B1", numericSourceText: "9007199254740995" },
    ]);
    xml = extractXmlMap(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx")).dataBase64));
    s1 = extractCells(xml.get("xl/worksheets/sheet1.xml")!);
    s2 = extractCells(xml.get("xl/worksheets/sheet2.xml")!);
    expect(s1.B1.v).toBe("9007199254740995");
    expect(s1.T1.v).toBe("9007199254740995");
    expect(s2.A1.v).toBe("9007199254740995");
    expect(s1.C1.v).toBe("42");
    expect(s1.D1.v).toBe("0");
    expect(s1.E1.t).toBe("inlineStr");
    expect(s1.E1.text).toBe("9007199254740993");
    expect(s1.F1.f).toBe("B1");
    expect(s1.F1.v).toBe("9007199254740995");

    const finalState = await artifactSessionClient.get<SpreadsheetArtifactState>(snapshot.sessionId);
    const finalCells = finalState!.state.sheets[0].cells;
    expect(finalCells.C1.numericSourceText).toBeUndefined();
    expect(finalCells.D1.numericSourceText).toBeUndefined();
    expect(finalCells.E1.numericSourceText).toBeUndefined();
    expect(finalCells.F1.numericSourceText).toBeUndefined();
    expect(finalCells.F1.computedNumericText).toBe("9007199254740995");
  });

  it("keeps whitespace-only <v> and overflow > Number.MAX_VALUE as strings instead of 0 or Infinity", async () => {
    const seed = buildXlsxBytesFromState({
      activeSheetId: "sheet-1",
      sheets: [{
        id: "sheet-1",
        name: "Sheet1",
        cells: {
          A1: { value: 9007199254740992, formula: null, computed: 9007199254740992, numericSourceText: "9007199254740993" },
          B1: { value: 123, formula: null, computed: 123, numericSourceText: "00123" },
        },
        charts: [],
        objects: [],
      }],
    });
    const seedXml = extractXmlMap(seed);
    const seedCells = extractCells(seedXml.get("xl/worksheets/sheet1.xml")!);
    expect(seedCells.A1.v).toBe("9007199254740993");
    expect(seedCells.B1.v).toBe("00123");

    const patched = patchZipXml(seed, (xml) => {
      xml.set(
        "xl/worksheets/sheet1.xml",
        xml.get("xl/worksheets/sheet1.xml")!.replace(
          /<sheetData>[\s\S]*?<\/sheetData>/,
          '<sheetData><row r="1"><c r="A1"><v>   </v></c><c r="B1"><v>1e999</v></c><c r="C1"><v>12345678901234567890</v></c></row></sheetData>',
        ),
      );
    });
    const state = await parseXlsxBytesToState(patched);
    const cells = state.sheets[0].cells;
    expect(cells.A1.value).toBe("   ");
    expect(cells.A1.numericSourceText).toBeUndefined();
    expect(cells.B1.value).toBe("1e999");
    expect(cells.B1.numericSourceText).toBeUndefined();
    expect(cells.C1.numericSourceText).toBe("12345678901234567890");
    // Exported XML keeps whitespace and overflow as inlineStr, not numeric 0/Infinity
    const roundTripped = extractCells(extractXmlMap(buildXlsxBytesFromState(state)).get("xl/worksheets/sheet1.xml")!);
    expect(roundTripped.A1.t).toBe("inlineStr");
    expect(roundTripped.A1.text).toBe("   ");
    expect(roundTripped.B1.t).toBe("inlineStr");
    expect(roundTripped.B1.text).toBe("1e999");
    expect(roundTripped.C1.v).toBe("12345678901234567890");
  });

  it("CSV and TSV round-trips preserve long integers on XLSX export, valuesOnly CSV/TSV export, and formula save", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8");

    for (const [ext, sep] of [["csv", ","], ["tsv", "\t"]] as const) {
      const filePath = `/virtual/records.${ext}`;
      const source = `before${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}=B1${sep}   ${sep} 42 \r\n`;
      const { snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>({
        artifactType: "spreadsheet",
        filePath,
        sourceFormat: ext,
        sourceBytesBase64: bytesToBase64(encoder.encode(source)),
      });
      openSessions.push(snapshot.sessionId);

      // Whitespace-only and padded strings are not coerced to numbers
      expect(snapshot.state.sheets[0].cells.G1.value).toBe("   ");
      expect(snapshot.state.sheets[0].cells.H1.value).toBe(" 42 ");

      await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "after" },
      ]);

      // Standalone XLSX export preserves exact numeric digits and formula ref
      const xlsxExport = await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx");
      const cells = extractCells(extractXmlMap(base64ToBytes(xlsxExport.dataBase64)).get("xl/worksheets/sheet1.xml")!);
      expect(cells.A1.text).toBe("after");
      expect(cells.B1.v).toBe("9007199254740993");
      expect(cells.C1.v).toBe("12345678901234567890");
      expect(cells.D1.v).toBe("00123");
      expect(cells.E1.v).toBe("1.50");
      expect(cells.F1.f).toBe("B1");
      expect(cells.F1.v).toBe("9007199254740993");

      // valuesOnly CSV/TSV export evaluates =B1 without losing precision
      const exportedText = decoder.decode(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, ext)).dataBase64));
      expect(exportedText).toBe(`after${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}9007199254740993${sep}   ${sep} 42 \n`);

      // Formula-preserving save keeps =B1 and CRLF intact
      let savedText = "";
      await artifactSessionClient.markSaved(snapshot.sessionId, {
        persistLocalBytes: async ({ bytes }) => {
          savedText = decoder.decode(bytes);
        },
      });
      expect(savedText).toBe(`after${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}=B1${sep}   ${sep} 42 \r\n`);

      // Adding a fresh formula referencing B1 keeps expression on save and evaluates exactly on export
      await artifactSessionClient.applyOps(snapshot.sessionId, [
        { type: "cell.set", sheetId: "sheet-1", cell: "I1", formula: "=B1" },
      ]);
      const exportedText2 = decoder.decode(base64ToBytes((await artifactSessionClient.exportSession(snapshot.sessionId, ext)).dataBase64));
      expect(exportedText2).toBe(`after${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}9007199254740993${sep}   ${sep} 42 ${sep}9007199254740993\n`);
      await artifactSessionClient.markSaved(snapshot.sessionId, {
        persistLocalBytes: async ({ bytes }) => {
          savedText = decoder.decode(bytes);
        },
      });
      expect(savedText).toBe(`after${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}=B1${sep}   ${sep} 42 ${sep}=B1\r\n`);

      await artifactSessionClient.close(snapshot.sessionId);
      openSessions.pop();
    }
  });

  it("exportSheetToCsv rejects stale/whitespace numericSourceText and preserves valid exact numeric text", () => {
    const wb = buildInitialSpreadsheetFromCsv("9007199254740993,12345678901234567890,=A1\n", "Sheet1");
    expect(exportSheetToCsv(wb.sheets[0])).toBe("9007199254740993,12345678901234567890,9007199254740993\n");

    const sheet = wb.sheets[0];
    sheet.cells.D1 = { value: 0, formula: null, computed: 0, numericSourceText: "   " };
    sheet.cells.E1 = { value: 42, formula: null, computed: 42, numericSourceText: "00123" };
    expect(exportSheetToCsv(sheet)).toBe("9007199254740993,12345678901234567890,9007199254740993,0,42\n");
  });

  it("propagates computedNumericText through parenthesized refs/literals and clears stale values on formula or value changes", async () => {
    const { snapshot } = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      initialState: {
        activeSheetId: "sheet-1",
        sheets: [{
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: Number("9007199254740993"), formula: null, computed: Number("9007199254740993"), numericSourceText: "9007199254740993" },
            B1: { value: null, formula: "=(A1)", computed: null, computedNumericText: "stale" },
            C1: { value: null, formula: "=(12345678901234567890)", computed: null },
            D1: { value: null, formula: "=IF(1=1,(A1),0)", computed: null },
            E1: { value: 42, formula: null, computed: 42, computedNumericText: "9007199254740993" },
          },
          charts: [],
          objects: [],
        }],
      },
    });
    openSessions.push(snapshot.sessionId);

    const cells0 = snapshot.state.sheets[0].cells;
    expect(cells0.B1.computedNumericText).toBe("9007199254740993");
    expect(cells0.C1.computedNumericText).toBe("12345678901234567890");
    expect(cells0.D1.computedNumericText).toBe("9007199254740993");
    expect(cells0.E1.computedNumericText).toBeUndefined();

    // Changing formula to arithmetic or plain value clears computedNumericText
    const changed = await artifactSessionClient.applyOps(snapshot.sessionId, [
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", formula: "=A1+0" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: 42 },
    ]);
    const cells1 = (changed.snapshot.state as SpreadsheetArtifactState).sheets[0].cells;
    expect(cells1.B1.computedNumericText).toBeUndefined();
    expect(cells1.C1.computedNumericText).toBeUndefined();
    expect(cells1.D1.computedNumericText).toBe("9007199254740993");

    // Changing A1 to same IEEE-754 double clears dependent computedNumericText
    const dropped = await artifactSessionClient.applyOps(snapshot.sessionId, [
      { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 9007199254740992 },
    ]);
    const cells2 = (dropped.snapshot.state as SpreadsheetArtifactState).sheets[0].cells;
    expect(cells2.A1.numericSourceText).toBeUndefined();
    expect(cells2.D1.computedNumericText).toBeUndefined();
  });
});

describe("browser fallback parity for PPTX notes, HTML aspect ratios, and document LWW", () => {
  const openSessions: string[] = [];

  afterEach(async () => {
    for (const id of openSessions.splice(0)) {
      await artifactSessionClient.close(id).catch(() => {});
    }
    clearPersistedArtifactFilesForTests();
  });

  it("exports multi-line speakerNotes as separate <a:p> paragraphs with XML escaping and round-trips via parsePptxBytesToState", async () => {
    const rawNotes = "Line 1 & <tag>\n\nLine 3 \"quoted\" 'ok'\r\nLine 4";
    const expectedNotes = "Line 1 & <tag>\n\nLine 3 \"quoted\" 'ok'\nLine 4";
    const deck: PresentationArtifactState = {
      aspectRatio: "4:3",
      activeSlideId: "slide-1",
      slides: [
        {
          id: "slide-1",
          background: "#ffffff",
          elements: [{ id: "t1", kind: "text", x: 10, y: 10, width: 200, height: 60, text: "Notes test" }],
          speakerNotes: rawNotes,
        },
        {
          id: "slide-2",
          background: "#ffffff",
          elements: [],
          speakerNotes: "",
        },
      ],
    };

    const pptxBytes = buildPptxBytesFromState(deck);
    const entries = readStoredZip(pptxBytes);
    const decoder = new TextDecoder("utf-8");
    const presXml = decoder.decode(entries.get("ppt/presentation.xml")!);
    expect(presXml).toContain('<p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>');
    expect(entries.has("ppt/notesSlides/notesSlide1.xml")).toBe(true);
    expect(entries.has("ppt/notesSlides/notesSlide2.xml")).toBe(false);

    const notes1Xml = decoder.decode(entries.get("ppt/notesSlides/notesSlide1.xml")!);
    const paragraphs = notes1Xml.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? [];
    expect(paragraphs).toEqual([
      "<a:p><a:r><a:t>Line 1 &amp; &lt;tag&gt;</a:t></a:r></a:p>",
      "<a:p><a:r><a:t></a:t></a:r></a:p>",
      "<a:p><a:r><a:t>Line 3 &quot;quoted&quot; &apos;ok&apos;</a:t></a:r></a:p>",
      "<a:p><a:r><a:t>Line 4</a:t></a:r></a:p>",
    ]);

    const parsed = await parsePptxBytesToState(pptxBytes);
    expect(parsed.aspectRatio).toBe("4:3");
    expect(parsed.slides[0].speakerNotes).toBe(expectedNotes);
    expect(parsed.slides[1].speakerNotes).toBe("");

    // Multi-run <a:p> stays on one line on import
    const encoder = new TextEncoder();
    const patchedEntries = new Map(entries);
    patchedEntries.set(
      "ppt/notesSlides/notesSlide1.xml",
      encoder.encode(notes1Xml.replace(
        /<a:p>[\s\S]*?<\/a:p>/,
        "<a:p><a:r><a:t>Hello </a:t></a:r><a:r><a:t>&amp; World</a:t></a:r></a:p>",
      )),
    );
    const parsedMultiRun = await parsePptxBytesToState(writeStoredZip(patchedEntries));
    expect(parsedMultiRun.slides[0].speakerNotes).toBe("Hello & World\n\nLine 3 \"quoted\" 'ok'\nLine 4");
  });

  it("exports presentation HTML with 720/600/540px heights for 4:3, 16:10, and 16:9 decks", async () => {
    const cases: Array<{ ratio: string | undefined; expectedHeight: number }> = [
      { ratio: "4:3", expectedHeight: 720 },
      { ratio: "16:10", expectedHeight: 600 },
      { ratio: "16:9", expectedHeight: 540 },
      { ratio: undefined, expectedHeight: 540 },
    ];

    for (const [idx, entry] of cases.entries()) {
      const state: PresentationArtifactState = {
        ...(entry.ratio !== undefined ? { aspectRatio: entry.ratio } : {}),
        activeSlideId: "slide-1",
        slides: [{
          id: "slide-1",
          background: "#f8fafc",
          elements: [
            { id: "t1", kind: "text", x: 10, y: 20, width: 200, height: 60, text: `Ratio ${entry.ratio ?? "default"}` },
          ],
          speakerNotes: "Note <1> & 2",
        }],
      };
      const directHtml = buildPresentationHtmlFromState(state, `Deck ${idx}`);
      expect(directHtml).toContain(`style="position:relative;width:960px;height:${entry.expectedHeight}px;overflow:hidden;background:#f8fafc"`);
      expect(directHtml).toContain('<aside class="notes">Note &lt;1&gt; &amp; 2</aside>');

      const created = await artifactSessionClient.create<PresentationArtifactState>({
        artifactType: "presentation",
        title: `Deck ${idx}`,
        initialState: state,
      });
      openSessions.push(created.snapshot.sessionId);
      const exported = await artifactSessionClient.exportSession(created.snapshot.sessionId, "html");
      expect(exported.format).toBe("html");
      expect(exported.mimeType).toBe("text/html");
      const html = new TextDecoder("utf-8").decode(base64ToBytes(exported.dataBase64));
      expect(html).toContain(`style="position:relative;width:960px;height:${entry.expectedHeight}px;overflow:hidden;background:#f8fafc"`);
      expect(html).toContain('<aside class="notes">Note &lt;1&gt; &amp; 2</aside>');
    }
  });

  it("rejects stale-clock and lower tie-breaking actor document block.upsert ops with lww_stale", async () => {
    type DocState = { blocks: Array<{ id: string; text: string; kind: string; _clock?: number; _actor?: string }> };
    const created = await artifactSessionClient.create<DocState>({
      artifactType: "document",
      title: "Spec Doc",
    });
    const sessionId = created.snapshot.sessionId;
    openSessions.push(sessionId);

    const initial = await artifactSessionClient.applyOps<DocState>(
      sessionId,
      [{ type: "block.upsert", id: "b1", kind: "heading", text: "v10", clock: 10 }],
      "actor-b",
    );
    expect(initial.results[0].applied).toBe(true);
    expect(initial.results[0].blockId).toBe("b1");

    const staleClock = await artifactSessionClient.applyOps<DocState>(
      sessionId,
      [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "stale-v5", clock: 5 }],
      "actor-z",
    );
    expect(staleClock.results[0].applied).toBe(false);
    expect(staleClock.results[0].reason).toBe("lww_stale");
    expect(staleClock.snapshot.state.blocks).toEqual([
      { id: "b1", text: "v10", kind: "heading", _clock: 10, _actor: "actor-b" },
    ]);

    const staleTie = await artifactSessionClient.applyOps<DocState>(
      sessionId,
      [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "tie-lose", clock: 10 }],
      "actor-a",
    );
    expect(staleTie.results[0].applied).toBe(false);
    expect(staleTie.results[0].reason).toBe("lww_stale");
    expect(staleTie.snapshot.state.blocks[0].text).toBe("v10");

    const winTie = await artifactSessionClient.applyOps<DocState>(
      sessionId,
      [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "tie-win", clock: 10 }],
      "actor-c",
    );
    expect(winTie.results[0].applied).toBe(true);
    expect(winTie.snapshot.state.blocks[0]).toEqual({
      id: "b1",
      text: "tie-win",
      kind: "paragraph",
      _clock: 10,
      _actor: "actor-c",
    });

    const newer = await artifactSessionClient.applyOps<DocState>(
      sessionId,
      [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "v12", clock: 12 }],
      "actor-a",
    );
    expect(newer.results[0].applied).toBe(true);
    expect(newer.snapshot.state.blocks[0]).toEqual({
      id: "b1",
      text: "v12",
      kind: "paragraph",
      _clock: 12,
      _actor: "actor-a",
    });

    await expect(
      artifactSessionClient.applyOps(sessionId, [{ type: "block.unknown" }]),
    ).rejects.toThrow(/Unsupported document op: block\.unknown/);
  });

  it("rolls back lamportClock when browser fallback applyOps throws mid-batch or with an explicit clock", async () => {
    type DocState = { blocks: Array<{ id: string; text: string; kind: string; _clock?: number; _actor?: string }> };
    const created = await artifactSessionClient.create<DocState>({
      artifactType: "document",
      title: "Clock Rollback Doc",
    });
    const sessionId = created.snapshot.sessionId;
    openSessions.push(sessionId);

    const first = await artifactSessionClient.applyOps<DocState>(
      sessionId,
      [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "ok" }],
      "actor-a",
    );
    const baselineClock = first.lamportClock;
    expect(baselineClock).toBeGreaterThan(0);

    // Single invalid op with a high explicit clock must not leak clock advance
    await expect(
      artifactSessionClient.applyOps(sessionId, [{ type: "block.unknown", clock: 99 }]),
    ).rejects.toThrow(/Unsupported document op: block\.unknown/);
    expect((await artifactSessionClient.get(sessionId))?.lamportClock).toBe(baselineClock);

    // Mid-batch throw after an earlier op advances the clock must still restore baselineClock
    await expect(
      artifactSessionClient.applyOps(sessionId, [
        { type: "block.upsert", id: "b2", kind: "paragraph", text: "partial", clock: 50 },
        { type: "block.unknown", clock: 75 },
      ]),
    ).rejects.toThrow(/Unsupported document op: block\.unknown/);
    expect((await artifactSessionClient.get(sessionId))?.lamportClock).toBe(baselineClock);

    // Next auto-clocked op advances from baselineClock (+2 = max(baseline, baseline+1) + 1)
    const after = await artifactSessionClient.applyOps<DocState>(
      sessionId,
      [{ type: "block.upsert", id: "b3", kind: "paragraph", text: "after" }],
      "actor-a",
    );
    expect(after.lamportClock).toBe(baselineClock + 2);
  });

  it("browser fallback parsePptxBytesToState parses <a:t xml:space=\"preserve\"> leading/trailing whitespace and multi-run text", async () => {
    const encoder = new TextEncoder();
    const files: Record<string, string> = {
      "ppt/presentation.xml":
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
      "ppt/slides/slide1.xml":
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<p:cSld><p:spTree>' +
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="tb-spaced"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3810000" cy="952500"/></a:xfrm></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/>' +
        '<a:p><a:r><a:t xml:space="preserve">  Lead &amp; </a:t></a:r><a:r><a:t>mid</a:t></a:r><a:r><a:t xml:space="preserve" lang="en-US"> trail  </a:t></a:r></a:p>' +
        '<a:p><a:r><a:t xml:space="preserve"> second </a:t></a:r><a:r><a:t xml:space="preserve">line </a:t></a:r></a:p>' +
        '</p:txBody></p:sp>' +
        '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="chart-spaced"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
        '<p:xfrm><a:off x="0" y="1000000"/><a:ext cx="3810000" cy="1905000"/></p:xfrm>' +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></p:graphicFrame>' +
        '</p:spTree></p:cSld></p:sld>',
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
        '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        '</Relationships>',
      "ppt/notesSlides/notesSlide1.xml":
        '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
        '<p:cSld><p:spTree><p:sp><p:txBody>' +
        '<a:p><a:r><a:t xml:space="preserve">Note </a:t></a:r><a:r><a:t xml:space="preserve">&amp; context</a:t></a:r></a:p>' +
        '<a:p><a:r><a:t xml:space="preserve">Line 2</a:t></a:r></a:p>' +
        '</p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
      "ppt/charts/chart1.xml":
        '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
        '<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t xml:space="preserve">Q4 </a:t></a:r><a:r><a:t xml:space="preserve">Revenue</a:t></a:r></a:p></c:rich></c:tx></c:title>' +
        '<c:plotArea><c:barChart><c:ser><c:cat><c:strLit><c:pt idx="0"><c:v>A</c:v></c:pt></c:strLit></c:cat>' +
        '<c:val><c:numLit><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>',
    };
    const entries = new Map<string, Uint8Array>();
    for (const [name, xml] of Object.entries(files)) entries.set(name, encoder.encode(xml));
    const parsed = await parsePptxBytesToState(writeStoredZip(entries));
    expect(parsed.slides).toHaveLength(1);
    const tb = parsed.slides[0].elements.find((el) => el.id === "tb-spaced");
    expect(tb?.text).toBe("  Lead & mid trail  \n second line ");
    const chart = parsed.slides[0].elements.find((el) => el.id === "chart-spaced");
    expect(chart?.title).toBe("Q4 Revenue");
    expect(parsed.slides[0].speakerNotes).toBe("Note & context\nLine 2");
  });

  it("rolls back state, lamportClock, revision, dirty, syncState, limits, and delimitedLayouts formulaSources on mid-batch throw", async () => {
    type DocState = { blocks: Array<{ id: string; text: string; kind: string; _clock?: number; _actor?: string }> };
    const doc = await artifactSessionClient.create<DocState>({
      artifactType: "document",
      title: "Full Rollback Doc",
    });
    const docId = doc.snapshot.sessionId;
    openSessions.push(docId);

    await artifactSessionClient.applyOps<DocState>(
      docId,
      [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "baseline" }],
      "actor-a",
    );
    await artifactSessionClient.markSaved(docId);
    const docBefore = (await artifactSessionClient.get<DocState>(docId))!;
    expect(docBefore.dirty).toBe(false);
    expect(docBefore.syncState).toBe("synced");

    await expect(
      artifactSessionClient.applyOps(docId, [
        { type: "block.upsert", id: "b1", kind: "paragraph", text: "mutated", clock: 40 },
        { type: "block.upsert", id: "b2", kind: "paragraph", text: "partial", clock: 41 },
        { type: "block.unknown", clock: 42 },
      ]),
    ).rejects.toThrow(/Unsupported document op: block\.unknown/);

    const docAfter = (await artifactSessionClient.get<DocState>(docId))!;
    expect(docAfter.state).toEqual(docBefore.state);
    expect(docAfter.lamportClock).toBe(docBefore.lamportClock);
    expect(docAfter.revision).toBe(docBefore.revision);
    expect(docAfter.dirty).toBe(docBefore.dirty);
    expect(docAfter.syncState).toBe(docBefore.syncState);
    expect(docAfter.lastSavedRevision).toBe(docBefore.lastSavedRevision);
    expect(docAfter.limits).toEqual(docBefore.limits);
    expect(docAfter.annotations).toEqual(docBefore.annotations);
    expect(docAfter.updatedAt).toBe(docBefore.updatedAt);

    // Spreadsheet mid-batch throw must restore state AND delimitedLayouts formulaSources
    const csvSeed = " =1+2,10\nkeep,20\n";
    const sheetSession = await artifactSessionClient.create<SpreadsheetArtifactState>({
      artifactType: "spreadsheet",
      filePath: "/virtual/rollback.csv",
      sourceFormat: "csv",
      sourceBytesBase64: bytesToBase64(new TextEncoder().encode(csvSeed)),
    });
    const sheetId = sheetSession.snapshot.sessionId;
    openSessions.push(sheetId);

    const sheetBefore = (await artifactSessionClient.get<SpreadsheetArtifactState>(sheetId))!;
    const activeSheetId = sheetBefore.state.activeSheetId;

    await expect(
      artifactSessionClient.applyOps(sheetId, [
        { type: "cell.set", sheetId: activeSheetId, cell: "A1", value: "OVERWRITTEN" },
        { type: "cell.clear", sheetId: activeSheetId, cell: "A2" },
        { type: "cell.invalidOp", sheetId: activeSheetId },
      ]),
    ).rejects.toThrow(/Unsupported spreadsheet op: cell\.invalidOp/);

    const sheetAfter = (await artifactSessionClient.get<SpreadsheetArtifactState>(sheetId))!;
    expect(sheetAfter.state).toEqual(sheetBefore.state);
    expect(sheetAfter.lamportClock).toBe(sheetBefore.lamportClock);
    expect(sheetAfter.revision).toBe(sheetBefore.revision);
    expect(sheetAfter.dirty).toBe(sheetBefore.dirty);
    expect(sheetAfter.syncState).toBe(sheetBefore.syncState);
    expect(sheetAfter.limits).toEqual(sheetBefore.limits);

    let savedCsv = "";
    await artifactSessionClient.markSaved(sheetId, {
      persistLocalBytes: async ({ bytes }) => {
        savedCsv = new TextDecoder("utf-8").decode(bytes);
      },
    });
    expect(savedCsv).toBe(csvSeed);
  });

  it("browser fallback PPTX export emits <a:t xml:space=\"preserve\"> only for whitespace-sensitive runs and round-trips verbatim", async () => {
    const deck: PresentationArtifactState = {
      activeSlideId: "slide-1",
      aspectRatio: "16:9",
      slides: [
        {
          id: "slide-1",
          background: "#FFFFFF",
          speakerNotes: "plain note\n  spaced  note\twith tab ",
          elements: [
            {
              id: "tb-ws",
              kind: "text",
              x: 40,
              y: 40,
              width: 320,
              height: 120,
              text: "plain\n  lead\nmid  double\ntab\there\ntrail ",
            },
            {
              id: "sh-ws",
              kind: "shape",
              shape: "rect",
              x: 40,
              y: 180,
              width: 240,
              height: 80,
              fill: "#2563EB",
              text: "  shape  text\t",
            },
          ],
        },
      ],
    };

    const pptxBytes = buildPptxBytesFromState(deck);
    const xml = extractXmlMap(pptxBytes);
    const slideXml = xml.get("ppt/slides/slide1.xml")!;
    const notesXml = xml.get("ppt/notesSlides/notesSlide1.xml")!;

    // Whitespace-sensitive runs get xml:space="preserve"; plain runs remain bare <a:t>
    expect(slideXml).toContain("<a:t>plain</a:t>");
    expect(slideXml).toContain('<a:t xml:space="preserve">  lead</a:t>');
    expect(slideXml).toContain('<a:t xml:space="preserve">mid  double</a:t>');
    expect(slideXml).toContain('<a:t xml:space="preserve">tab\there</a:t>');
    expect(slideXml).toContain('<a:t xml:space="preserve">trail </a:t>');
    expect(slideXml).toContain('<a:t xml:space="preserve">  shape  text\t</a:t>');

    expect(notesXml).toContain("<a:t>plain note</a:t>");
    expect(notesXml).toContain('<a:t xml:space="preserve">  spaced  note\twith tab </a:t>');

    const parsed = await parsePptxBytesToState(pptxBytes);
    expect(parsed.slides).toHaveLength(1);
    const tb = parsed.slides[0].elements.find((el) => el.id === "tb-ws");
    expect(tb?.text).toBe("plain\n  lead\nmid  double\ntab\there\ntrail ");
    const sh = parsed.slides[0].elements.find((el) => el.id === "sh-ws");
    expect(sh?.text).toBe("  shape  text\t");
    expect(parsed.slides[0].speakerNotes).toBe("plain note\n  spaced  note\twith tab ");
  });
});
