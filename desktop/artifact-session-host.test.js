"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

const {
  createArtifactSessionHost,
  parsePptxBufferToState,
} = require("./artifact-session-host");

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
