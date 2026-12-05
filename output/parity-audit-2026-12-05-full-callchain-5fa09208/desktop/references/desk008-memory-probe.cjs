"use strict";

// Executes the complete production host with filesystem/network replaced.
// The ZIP builder only captures the exact XML entries passed by the real exporters.
// No Office application, socket or real output document is created.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const file = path.resolve(__dirname, "../../../../desktop/artifact-session-host.js");
const source = fs.readFileSync(file, "utf8");
let capturedEntries = [];
const dependencies = {
  "node:crypto": crypto, "node:events": require("node:events"), "node:fs": {}, "node:net": {},
  "node:os": { tmpdir: () => "/fixture" }, "node:path": path,
  "./crash-reporter": { buildBoundedZipBuffer(entries) {
    capturedEntries = entries.map(entry => ({ name: entry.name, text: entry.data.toString("utf8") }));
    return { buffer: Buffer.from("fixture ZIP: XML entries captured in memory") };
  } },
};
const moduleFixture = { exports: {} };
vm.runInNewContext(source, { module: moduleFixture, exports: moduleFixture.exports, Buffer, TextDecoder,
  process: { platform: "darwin", pid: 42 },
  require(name) {
    if (!Object.hasOwn(dependencies, name)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  },
});
const host = moduleFixture.exports.createArtifactSessionHost();
const workbook = host.createSession({ artifactType: "spreadsheet", initialState: { sheets: [{
  id: "sheet1", name: "Sheet1", cells: { A1: { value: "Styled cell", style: { bold: true, backgroundColor: "#ff0000" } } },
  charts: [{ id: "chart1", type: "bar", title: "Revenue chart", series: [{ values: [1, 2, 3] }] }],
  objects: [{ id: "image1", kind: "image", src: "data:image/png;base64,fixture", position: { x: 10, y: 20 } }],
}] } });
host.exportSession({ sessionId: workbook.sessionId, format: "xlsx" });
const workbookEntries = capturedEntries;
const workbookXml = workbookEntries.map(entry => entry.text).join("\n");
const presentation = host.createSession({ artifactType: "presentation", initialState: { slides: [{
  id: "slide1", background: "#ff0000", speakerNotes: "Fixture notes", elements: [
    { id: "image1", kind: "image", src: "data:image/png;base64,fixture", alt: "Picture alt", x: 123, y: 456, width: 300, height: 200 },
    { id: "shape1", kind: "shape", shape: "ellipse", fill: "#00ff00", x: 10, y: 20, width: 50, height: 50 },
    { id: "chart1", kind: "chart", chartType: "bar", title: "Revenue chart", series: [{ values: [1, 2, 3] }] },
  ],
}] } });
host.exportSession({ sessionId: presentation.sessionId, format: "pptx" });
const presentationEntries = capturedEntries;
const slideXml = presentationEntries.find(entry => entry.name === "ppt/slides/slide1.xml").text;
const result = {
  scope: "Full production exporters; ZIP boundary captures XML in memory, not an Office round-trip test",
  workbook: { entries: workbookEntries.map(entry => entry.name),
    hasCellText: workbookXml.includes("Styled cell"), hasBold: /<b(?:\s|\/|>)/.test(workbookXml),
    hasCellFillColor: workbookXml.includes("ff0000"),
    hasChartOrDrawing: workbookEntries.some(entry => /charts|drawings|media/.test(entry.name)),
    hasChartTitle: workbookXml.includes("Revenue chart") },
  presentation: { entries: presentationEntries.map(entry => entry.name),
    hasImageOrChartPart: presentationEntries.some(entry => /media|charts/.test(entry.name)),
    hasPictureElement: slideXml.includes("<p:pic"), hasPosition: slideXml.includes("<a:xfrm"),
    hasBackground: slideXml.includes("<p:bg"),
    hasImageAltAsText: slideXml.includes("<a:t>Picture alt</a:t>"),
    hasShapePlaceholderText: slideXml.includes("<a:t>[shape]</a:t>") },
  sourceSha256: crypto.createHash("sha256").update(source).digest("hex"),
};
assert(result.workbook.hasCellText && !result.workbook.hasBold && !result.workbook.hasChartOrDrawing);
assert(!result.presentation.hasImageOrChartPart && !result.presentation.hasPosition);
assert(result.presentation.hasImageAltAsText && result.presentation.hasShapePlaceholderText);
console.log(JSON.stringify(result, null, 2));
