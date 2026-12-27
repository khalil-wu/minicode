// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  artifactSessionClient,
  base64ToBytes,
  buildPptxBytesFromState,
  bytesToBase64,
  clearPersistedArtifactFilesForTests,
  getDelimitedLayoutRowsForTests,
  parsePptxBytesToState,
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
});
