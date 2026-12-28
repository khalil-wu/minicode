"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createArtifactSessionHost } = require("../../artifact-session-host");

const PYTHON = process.env.MINICODE_TEST_PYTHON || "python3";

function patchXlsxEntries(xlsxBuf, patches) {
  return execFileSync(
    PYTHON,
    [
      "-c",
      `import io, json, re, sys, zipfile
patches = json.loads(sys.argv[1])
out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, "w") as dst:
    existing = set(src.namelist())
    for name in src.namelist():
        data = src.read(name)
        if name in patches:
            patch = patches[name]
            if patch["mode"] == "replace":
                data = patch["content"].encode("utf-8")
            elif patch["mode"] == "sheetData":
                data = re.sub(
                    rb"<sheetData>.*?</sheetData>",
                    b"<sheetData>" + patch["content"].encode("utf-8") + b"</sheetData>",
                    data,
                    flags=re.S,
                )
            elif patch["mode"] == "sub":
                data = re.sub(
                    patch["pattern"].encode("utf-8"),
                    patch["repl"].encode("utf-8"),
                    data,
                    flags=re.S,
                )
        dst.writestr(name, data)
    for name, patch in patches.items():
        if name not in existing and patch["mode"] == "add":
            dst.writestr(name, patch["content"].encode("utf-8"))
sys.stdout.buffer.write(out.getvalue())`,
      JSON.stringify(patches),
    ],
    { input: xlsxBuf },
  );
}

function inspectXlsx(xlsxBuf) {
  const raw = execFileSync(
    PYTHON,
    [
      "-c",
      `import io, json, sys, xml.etree.ElementTree as ET, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as zf:
    names = zf.namelist()
    xml = {}
    for name in names:
        if name.endswith(".xml") or name.endswith(".rels"):
            data = zf.read(name)
            ET.fromstring(data)
            xml[name] = data.decode("utf-8")
    sys.stdout.write(json.dumps({"names": names, "xml": xml}))`,
    ],
    { input: xlsxBuf },
  );
  return JSON.parse(raw.toString("utf8"));
}

function extractCells(sheetXml) {
  const cells = {};
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let m;
  while ((m = cellRe.exec(sheetXml)) !== null) {
    const attrs = m[1];
    const body = m[2] || "";
    const refMatch = attrs.match(/\br="([^"]+)"/);
    if (!refMatch) continue;
    const tMatch = attrs.match(/\bt="([^"]+)"/);
    const sMatch = attrs.match(/\bs="([^"]+)"/);
    const vMatch = body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
    const fMatch = body.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
    const tElemMatch = body.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/);
    cells[refMatch[1]] = {
      raw: m[0],
      t: tMatch ? tMatch[1] : null,
      s: sMatch ? sMatch[1] : null,
      v: vMatch ? vMatch[1] : null,
      f: fMatch ? fMatch[1] : null,
      text: tElemMatch ? tElemMatch[1] : null,
    };
  }
  return cells;
}

function buildLongIntSeedXlsx(host) {
  const seed = host.createSession({ artifactType: "spreadsheet" });
  host.applyOps({
    sessionId: seed.sessionId,
    ops: [
      { type: "cell.style", sheetId: "sheet-1", cell: "U1", style: { bold: true } },
      { type: "sheet.add", sheetId: "sheet-2", name: "Sheet2" },
      { type: "cell.set", sheetId: "sheet-2", cell: "A1", formula: "=Sheet1!B1" },
    ],
  });
  const seedBuf = Buffer.from(host.exportSession({ sessionId: seed.sessionId, format: "xlsx" }).dataBase64, "base64");
  const sheet1Info = inspectXlsx(seedBuf);
  const styledCell = extractCells(sheet1Info.xml["xl/worksheets/sheet1.xml"]).U1;
  assert.ok(styledCell && styledCell.s, "Expected seed styled cell U1 to have style index");

  const rowsXml = [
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
    '<c r="R1" t="str"><f>"00123"</f><v>00123</v></c>',
    '<c r="S1"><f>1+2</f><v>3</v></c>',
    '<c r="T1"><f>B1</f><v>9007199254740993</v></c>',
    `<c r="U1" s="${styledCell.s}"><v>12345678901234567890</v></c>`,
    '<c r="V1"><f>T1</f><v>9007199254740993</v></c>',
    '<c r="W1"><f>IF(1=1,B1,0)</f><v>9007199254740993</v></c>',
    '<c r="X1"><f>12345678901234567890</f><v>12345678901234567890</v></c>',
    '<c r="Y1" t="n"><v>9007199254740993</v></c>',
    '<c r="Z1"><v>0</v></c>',
    "</row>",
  ].join("");

  const sharedStringsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>0012345678901234567890</t></si></sst>';
  const contentTypesAdd = '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>';
  const wbRelsAdd = '<Relationship Id="rIdSharedStrings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>';

  return patchXlsxEntries(seedBuf, {
    "xl/worksheets/sheet1.xml": { mode: "sheetData", content: rowsXml },
    "xl/worksheets/sheet2.xml": { mode: "sheetData", content: '<row r="1"><c r="A1"><f>Sheet1!B1</f><v>9007199254740993</v></c></row>' },
    "xl/sharedStrings.xml": { mode: "add", content: sharedStringsXml },
    "[Content_Types].xml": { mode: "sub", pattern: "</Types>", repl: `${contentTypesAdd}</Types>` },
    "xl/_rels/workbook.xml.rels": { mode: "sub", pattern: "</Relationships>", repl: `${wbRelsAdd}</Relationships>` },
  });
}

const EXPECTED_NUMERIC_V = {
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
  U1: "12345678901234567890",
  V1: "9007199254740993",
  W1: "9007199254740993",
  X1: "12345678901234567890",
  Y1: "9007199254740993",
  Z1: "0",
};

test("XLSX standalone export preserves >15-digit integers and raw numeric XML verbatim", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());
  const inputBuf = buildLongIntSeedXlsx(host);

  const opened = host.createSession({
    artifactType: "spreadsheet",
    sourceFormat: "xlsx",
    sourceBytesBase64: inputBuf.toString("base64"),
  });
  const exportedBuf = Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: "xlsx" }).dataBase64, "base64");
  const out = inspectXlsx(exportedBuf);
  const s1 = extractCells(out.xml["xl/worksheets/sheet1.xml"]);
  const s2 = extractCells(out.xml["xl/worksheets/sheet2.xml"]);

  assert.equal(s1.A1.text, "before");
  for (const [ref, expectedV] of Object.entries(EXPECTED_NUMERIC_V)) {
    assert.equal(s1[ref]?.v, expectedV, `Sheet1!${ref} <v> mismatch`);
  }
  assert.equal(s1.P1.t, "inlineStr");
  assert.equal(s1.P1.text, "0012345678901234567890");
  assert.equal(s1.Q1.t, "b");
  assert.equal(s1.R1.t, "str");
  assert.equal(s1.R1.f, "&quot;00123&quot;");
  assert.equal(s1.S1.f, "1+2");
  assert.equal(s1.T1.f, "B1");
  assert.ok(s1.U1.s, "Styled long-integer cell U1 must keep style index");
  assert.equal(s1.V1.f, "T1");
  assert.equal(s1.W1.f, "IF(1=1,B1,0)");
  assert.equal(s1.X1.f, "12345678901234567890");
  assert.equal(s2.A1.f, "Sheet1!B1");
  assert.equal(s2.A1.v, "9007199254740993");
});

test("Editing only A1 leaves adjacent long integers untouched across export, markSaved, and reopen", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "longint-"));
  const xlsxPath = path.join(dir, "ledger.xlsx");
  const host = createArtifactSessionHost();
  t.after(() => {
    host.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const inputBuf = buildLongIntSeedXlsx(host);
  fs.writeFileSync(xlsxPath, inputBuf);

  const opened = host.createSession({ artifactType: "spreadsheet", filePath: xlsxPath });
  const beforeExport = inspectXlsx(Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: "xlsx" }).dataBase64, "base64"));
  const beforeCells = extractCells(beforeExport.xml["xl/worksheets/sheet1.xml"]);

  host.applyOps({
    sessionId: opened.sessionId,
    ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "after" }],
  });

  const afterExport = inspectXlsx(Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: "xlsx" }).dataBase64, "base64"));
  const afterCells = extractCells(afterExport.xml["xl/worksheets/sheet1.xml"]);
  const afterS2 = extractCells(afterExport.xml["xl/worksheets/sheet2.xml"]);
  assert.equal(afterCells.A1.text, "after");
  for (const ref of Object.keys(EXPECTED_NUMERIC_V)) {
    assert.equal(afterCells[ref]?.raw, beforeCells[ref]?.raw, `Editing A1 rewrote adjacent cell ${ref}`);
  }
  assert.equal(afterCells.P1.raw, beforeCells.P1.raw);
  assert.equal(afterS2.A1.v, "9007199254740993");

  // Save atomically to disk, destroy session, reopen from disk, and verify again
  host.markSaved({ sessionId: opened.sessionId });
  host.destroySession({ sessionId: opened.sessionId });

  const reopened = host.createSession({ artifactType: "spreadsheet", filePath: xlsxPath });
  const reopenedExport = inspectXlsx(Buffer.from(host.exportSession({ sessionId: reopened.sessionId, format: "xlsx" }).dataBase64, "base64"));
  const reopenedCells = extractCells(reopenedExport.xml["xl/worksheets/sheet1.xml"]);
  const reopenedS2 = extractCells(reopenedExport.xml["xl/worksheets/sheet2.xml"]);
  assert.equal(reopenedCells.A1.text, "after");
  for (const [ref, expectedV] of Object.entries(EXPECTED_NUMERIC_V)) {
    assert.equal(reopenedCells[ref]?.v, expectedV, `Reopened Sheet1!${ref} <v> mismatch`);
  }
  assert.equal(reopenedCells.P1.text, "0012345678901234567890");
  assert.equal(reopenedS2.A1.v, "9007199254740993");
});

test("Editing B1 to the same IEEE-754 double drops stale numericSourceText and updates dependent formulas", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());
  const inputBuf = buildLongIntSeedXlsx(host);
  const opened = host.createSession({
    artifactType: "spreadsheet",
    sourceFormat: "xlsx",
    sourceBytesBase64: inputBuf.toString("base64"),
  });

  // Style B1 must preserve exact raw text
  host.applyOps({ sessionId: opened.sessionId, ops: [{ type: "cell.style", sheetId: "sheet-1", cell: "B1", style: { italic: true } }] });
  let cells = extractCells(inspectXlsx(Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: "xlsx" }).dataBase64, "base64")).xml["xl/worksheets/sheet1.xml"]);
  assert.equal(cells.B1.v, "9007199254740993");
  assert.equal(cells.T1.v, "9007199254740993");

  // Explicitly edit B1 to 9007199254740992 (same IEEE-754 double as 9007199254740993)
  host.applyOps({ sessionId: opened.sessionId, ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "B1", value: 9007199254740992 }] });
  let out = inspectXlsx(Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: "xlsx" }).dataBase64, "base64"));
  cells = extractCells(out.xml["xl/worksheets/sheet1.xml"]);
  let s2 = extractCells(out.xml["xl/worksheets/sheet2.xml"]);
  assert.equal(cells.B1.v, "9007199254740992");
  assert.equal(cells.T1.v, "9007199254740992");
  assert.equal(cells.V1.v, "9007199254740992");
  assert.equal(cells.W1.v, "9007199254740992");
  assert.equal(s2.A1.v, "9007199254740992");
  // Unrelated long integer C1 must remain intact
  assert.equal(cells.C1.v, "12345678901234567890");

  // Explicit cell.set with matching numericSourceText preserves precision; mismatched is rejected
  host.applyOps({
    sessionId: opened.sessionId,
    ops: [
      { type: "cell.set", sheetId: "sheet-1", cell: "B1", value: Number("9007199254740995"), numericSourceText: "9007199254740995" },
      { type: "cell.set", sheetId: "sheet-1", cell: "C1", value: 42, numericSourceText: "00123" },
    ],
  });
  out = inspectXlsx(Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: "xlsx" }).dataBase64, "base64"));
  cells = extractCells(out.xml["xl/worksheets/sheet1.xml"]);
  assert.equal(cells.B1.v, "9007199254740995");
  assert.equal(cells.T1.v, "9007199254740995");
  assert.equal(cells.C1.v, "42");
});

test("CSV/TSV import preserves long integers on standalone XLSX export, valuesOnly CSV export, and formula save", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "longint-csv-"));
  const host = createArtifactSessionHost();
  t.after(() => {
    host.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const [ext, sep] of [["csv", ","], ["tsv", "\t"]]) {
    const filePath = path.join(dir, `records.${ext}`);
    const source = `before${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}=B1\r\n`;
    fs.writeFileSync(filePath, source, "utf8");

    const opened = host.createSession({ artifactType: "spreadsheet", filePath });
    host.applyOps({ sessionId: opened.sessionId, ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "after" }] });

    // Standalone XLSX export preserves exact numeric digits and formula ref
    const xlsxOut = inspectXlsx(Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: "xlsx" }).dataBase64, "base64"));
    const cells = extractCells(xlsxOut.xml["xl/worksheets/sheet1.xml"]);
    assert.equal(cells.A1.text, "after");
    assert.equal(cells.B1.v, "9007199254740993");
    assert.equal(cells.C1.v, "12345678901234567890");
    assert.equal(cells.D1.v, "00123");
    assert.equal(cells.E1.v, "1.50");
    assert.equal(cells.F1.f, "B1");
    assert.equal(cells.F1.v, "9007199254740993");

    // Standalone CSV/TSV export evaluates =B1 without losing precision
    const exportedText = Buffer.from(host.exportSession({ sessionId: opened.sessionId, format: ext }).dataBase64, "base64").toString("utf8");
    assert.equal(exportedText, `after${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}9007199254740993\r\n`);

    // Save keeps original formula expression =B1 intact and preserves CRLF
    host.markSaved({ sessionId: opened.sessionId });
    assert.equal(fs.readFileSync(filePath, "utf8"), `after${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}=B1\r\n`);

    // Add a fresh formula referencing B1 and ensure markSaved writes the expression, not the value
    host.applyOps({ sessionId: opened.sessionId, ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "G1", formula: "=B1" }] });
    host.markSaved({ sessionId: opened.sessionId });
    assert.equal(fs.readFileSync(filePath, "utf8"), `after${sep}9007199254740993${sep}12345678901234567890${sep}00123${sep}1.50${sep}=B1${sep}=B1\r\n`);
    host.destroySession({ sessionId: opened.sessionId });
  }
});

test("XLSX handles whitespace-only <v>, overflow numbers, and renderer-supplied numericSourceText", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  // Renderer initialState with numericSourceText exports verbatim to XLSX and CSV
  const fromRenderer = host.createSession({
    artifactType: "spreadsheet",
    initialState: {
      sheets: [{
        id: "sheet-1",
        cells: {
          A1: { value: 9007199254740992, numericSourceText: "9007199254740993" },
          B1: { value: 123, numericSourceText: "00123" },
        },
      }],
    },
  });
  const rendererXlsx = extractCells(inspectXlsx(Buffer.from(host.exportSession({ sessionId: fromRenderer.sessionId, format: "xlsx" }).dataBase64, "base64")).xml["xl/worksheets/sheet1.xml"]);
  assert.equal(rendererXlsx.A1.v, "9007199254740993");
  assert.equal(rendererXlsx.B1.v, "00123");
  assert.equal(Buffer.from(host.exportSession({ sessionId: fromRenderer.sessionId, format: "csv" }).dataBase64, "base64").toString("utf8"), "9007199254740993,00123\n");

  // Whitespace-only <v> and overflow > Number.MAX_VALUE stay strings, not 0 or Infinity
  const seedBuf = Buffer.from(host.exportSession({ sessionId: fromRenderer.sessionId, format: "xlsx" }).dataBase64, "base64");
  const patched = patchXlsxEntries(seedBuf, {
    "xl/worksheets/sheet1.xml": {
      mode: "sheetData",
      content: '<row r="1"><c r="A1"><v>   </v></c><c r="B1"><v>1e999</v></c><c r="C1"><v>12345678901234567890</v></c></row>',
    },
  });
  const opened = host.createSession({ artifactType: "spreadsheet", sourceFormat: "xlsx", sourceBytesBase64: patched.toString("base64") });
  const sheet = opened.state.sheets[0];
  assert.equal(sheet.cells.A1.value, "   ");
  assert.equal(sheet.cells.B1.value, "1e999");
  assert.equal(sheet.cells.C1.numericSourceText, "12345678901234567890");
});

test("oneCellAnchor and absoluteAnchor drawings, charts, images, and row heights survive alongside long integers", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "longint-anchor-"));
  const host = createArtifactSessionHost();
  t.after(() => {
    host.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  for (const anchor of ["oneCellAnchor", "absoluteAnchor"]) {
    const filePath = path.join(dir, `${anchor}.xlsx`);
    const seed = host.createSession({ artifactType: "spreadsheet" });
    host.applyOps({
      sessionId: seed.sessionId,
      ops: [
        { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "before" },
        {
          type: "object.upsert",
          sheetId: "sheet-1",
          object: { id: "img-1", kind: "image", src: pngDataUrl, alt: "pixel", position: { x: 68, y: 23, width: 10, height: 5 } },
        },
        {
          type: "chart.upsert",
          sheetId: "sheet-1",
          chart: { id: "chart-1", type: "bar", title: "Rev", series: [{ label: "Q1", value: 12 }], position: { x: 68, y: 23, width: 10, height: 5 } },
        },
      ],
    });
    const seedBuf = Buffer.from(host.exportSession({ sessionId: seed.sessionId, format: "xlsx" }).dataBase64, "base64");
    const marker = anchor === "absoluteAnchor"
      ? '<xdr:pos x="647700" y="219075"/><xdr:ext cx="95250" cy="47625"/>'
      : '<xdr:from><xdr:col>1</xdr:col><xdr:colOff>38100</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>28575</xdr:rowOff></xdr:from><xdr:ext cx="95250" cy="47625"/>';
    // Rewrite anchors cleanly via Python callback
    const anchoredBuf = execFileSync(
      PYTHON,
      [
        "-c",
        `import io, re, sys, zipfile
anchor, marker = sys.argv[1], sys.argv[2]
out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, "w") as dst:
    for name in src.namelist():
        data = src.read(name)
        if name == "xl/worksheets/sheet1.xml":
            rows = b'<row r="1" ht="30"><c r="A1" t="inlineStr"><is><t>before</t></is></c><c r="B1"><v>9007199254740993</v></c><c r="C1"><v>12345678901234567890</v></c></row>'
            data = re.sub(rb"<sheetData>.*?</sheetData>", b"<sheetData>" + rows + b"</sheetData>", data, flags=re.S)
        elif name == "xl/drawings/drawing1.xml":
            text = data.decode("utf-8")
            text = re.sub(
                r"<xdr:twoCellAnchor>[\\s\\S]*?<xdr:clientData/>\\s*</xdr:twoCellAnchor>",
                lambda m: f"<xdr:{anchor}>{marker}" + re.search(r"(<xdr:(?:pic|graphicFrame|sp)\\b[\\s\\S]*)$", m.group(0)).group(1).replace("</xdr:twoCellAnchor>", f"</xdr:{anchor}>"),
                text,
            )
            data = text.encode("utf-8")
        dst.writestr(name, data)
sys.stdout.buffer.write(out.getvalue())`,
        anchor,
        marker,
      ],
      { input: seedBuf },
    );
    fs.writeFileSync(filePath, anchoredBuf);

    const opened = host.createSession({ artifactType: "spreadsheet", filePath });
    host.applyOps({ sessionId: opened.sessionId, ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "after" }] });
    host.markSaved({ sessionId: opened.sessionId });
    host.destroySession({ sessionId: opened.sessionId });

    const reopened = host.createSession({ artifactType: "spreadsheet", filePath });
    const out = inspectXlsx(Buffer.from(host.exportSession({ sessionId: reopened.sessionId, format: "xlsx" }).dataBase64, "base64"));
    const cells = extractCells(out.xml["xl/worksheets/sheet1.xml"]);
    assert.equal(cells.A1.text, "after");
    assert.equal(cells.B1.v, "9007199254740993");
    assert.equal(cells.C1.v, "12345678901234567890");
    assert.equal(reopened.state.sheets[0].rowHeights["1"], 30);
    assert.equal(out.xml["xl/drawings/drawing1.xml"].split(`<xdr:${anchor}>`).length - 1, 2);
    assert.ok(out.xml["xl/charts/chart1.xml"].includes("Rev"));
    assert.ok(out.names.includes("xl/media/image1.png"));
  }
});

test("Host session snapshots populate computedNumericText on exact formula cells and clear stale values on edit", (t) => {
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const opened = host.createSession({
    artifactType: "spreadsheet",
    initialState: {
      sheets: [
        {
          id: "Sheet-Main",
          name: "Main",
          cells: {
            A1: { value: Number("9007199254740993"), numericSourceText: "9007199254740993" },
            B1: { formula: "=A1", computedNumericText: "stale" },
            C1: { formula: "=B1" },
            D1: { formula: "=(A1)" },
            E1: { formula: "=IF(1=1,(A1),0)" },
            F1: { formula: "=(12345678901234567890)" },
            G1: { formula: "=A1+0", computedNumericText: "9007199254740993" },
            H1: { formula: "=SUM(A1:A1)", computedNumericText: "9007199254740993" },
            I1: { value: 42, computedNumericText: "9007199254740993" },
          },
        },
        {
          id: "Sheet-Ref",
          name: "Ref",
          cells: {
            A1: { formula: "=Main!A1" },
          },
        },
      ],
    },
  });

  const s0 = opened.state.sheets[0].cells;
  assert.equal(s0.A1.numericSourceText, "9007199254740993");
  assert.equal(s0.B1.computedNumericText, "9007199254740993");
  assert.equal(s0.C1.computedNumericText, "9007199254740993");
  assert.equal(s0.D1.computedNumericText, "9007199254740993");
  assert.equal(s0.E1.computedNumericText, "9007199254740993");
  assert.equal(s0.F1.computedNumericText, "12345678901234567890");
  assert.equal(s0.G1.computedNumericText, undefined);
  assert.equal(s0.H1.computedNumericText, undefined);
  assert.equal(s0.I1.computedNumericText, undefined);
  assert.equal(opened.state.sheets[1].cells.A1.computedNumericText, "9007199254740993");

  // Updating formula to arithmetic / literal value clears computedNumericText immediately
  let updated = host.applyOps({
    sessionId: opened.sessionId,
    ops: [
      { type: "cell.set", sheetId: "Sheet-Main", cell: "B1", formula: "=A1+0" },
      { type: "cell.set", sheetId: "Sheet-Main", cell: "D1", value: 42 },
      { type: "cell.set", sheetId: "Sheet-Main", cell: "F1", formula: "=IF(1=2,A1,0)" },
    ],
  });
  let s1 = updated.snapshot.state.sheets[0].cells;
  assert.equal(s1.B1.computedNumericText, undefined);
  assert.equal(s1.C1.computedNumericText, undefined);
  assert.equal(s1.D1.computedNumericText, undefined);
  assert.equal(s1.F1.computedNumericText, undefined);
  assert.equal(s1.E1.computedNumericText, "9007199254740993");
  assert.equal(updated.snapshot.state.sheets[1].cells.A1.computedNumericText, "9007199254740993");

  // Updating A1 to same IEEE-754 double clears stale computedNumericText on all dependents
  updated = host.applyOps({
    sessionId: opened.sessionId,
    ops: [{ type: "cell.set", sheetId: "Sheet-Main", cell: "A1", value: 9007199254740992 }],
  });
  s1 = host.getSession(opened.sessionId).state.sheets[0].cells;
  assert.equal(s1.A1.numericSourceText, undefined);
  assert.equal(s1.E1.computedNumericText, undefined);
  assert.equal(host.getSession(opened.sessionId).state.sheets[1].cells.A1.computedNumericText, undefined);
});
