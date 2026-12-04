"use strict";

const fs = require("node:fs/promises");
const childProcess = require("node:child_process");

// NSFontManager returns the installed families and their actual members, using
// the same names, weights and traits as the macOS font panel.
const macFontFacesScript = `
ObjC.import("AppKit")
const manager = $.NSFontManager.sharedFontManager
const faces = []
const rawFamilies = manager && manager.availableFontFamilies ? ObjC.deepUnwrap(manager.availableFontFamilies) : []
for (const family of rawFamilies || []) {
  const rawMembers = manager.availableMembersOfFontFamily(family)
  const members = rawMembers ? ObjC.deepUnwrap(rawMembers) : []
  for (const member of members || []) {
    if (!member || !member[0]) continue
    const font = $.NSFont.fontWithNameSize(member[0], 0)
    if (!font) continue
    const displayName = font.displayName ? ObjC.unwrap(font.displayName) : String(member[0])
    const fontName = font.fontName ? ObjC.unwrap(font.fontName) : String(member[0])
    faces.push({
      family,
      fullName: displayName,
      postscriptName: fontName,
      styleName: member[1] || "Regular",
      weight: member[2],
      style: member[3] & $.NSItalicFontMask ? "italic" : "normal",
      isMonospaced: Boolean(member[3] & $.NSFixedPitchFontMask)
    })
  }
}
JSON.stringify(faces)
`;

// Enumerate registered font files, not synthesized Drawing.FontStyle variants.
const registeredFilesScript = `
[Console]::OutputEncoding=[Text.UTF8Encoding]::new()
$paths = foreach ($key in @('HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts','HKCU:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts')) {
  if (Test-Path -LiteralPath $key) {
    $registry = Get-Item -LiteralPath $key
    foreach ($name in $registry.GetValueNames()) {
      $value = $registry.GetValue($name)
      if ($value -is [string]) {
        $fontPath = if ([IO.Path]::IsPathRooted($value)) { $value } else { [IO.Path]::Combine($env:WINDIR, 'Fonts', $value) }
        if ([IO.File]::Exists($fontPath)) { $fontPath }
      }
    }
  }
}
ConvertTo-Json -Compress -InputObject @($paths | Sort-Object -Unique)
`;

function fontTableRecords(buffer, fileSize) {
  const count = buffer.readUInt16BE(4);
  const tables = new Map();
  if (12 + count * 16 > buffer.length) throw new Error("Invalid font table directory");
  for (let index = 0; index < count; index++) {
    const entry = 12 + index * 16;
    const name = buffer.toString("ascii", entry, entry + 4);
    const start = buffer.readUInt32BE(entry + 8), length = buffer.readUInt32BE(entry + 12);
    if (start + length > fileSize) throw new Error(`Invalid ${name} font table`);
    tables.set(name, { start, length });
  }
  return tables;
}

function namesFromTable(table) {
  const count = table.readUInt16BE(2), strings = table.readUInt16BE(4);
  const names = new Map();
  if (6 + count * 12 > table.length) throw new Error("Invalid font name records");
  for (let index = 0; index < count; index++) {
    const record = 6 + index * 12;
    const platform = table.readUInt16BE(record), language = table.readUInt16BE(record + 4);
    const id = table.readUInt16BE(record + 6), length = table.readUInt16BE(record + 8);
    const start = strings + table.readUInt16BE(record + 10);
    if (start + length > table.length) throw new Error("Invalid font name string");
    if (![1, 2, 4, 6, 16, 17].includes(id) || ![0, 1, 3].includes(platform)) continue;
    let text;
    if (platform === 1) text = new TextDecoder("macintosh").decode(table.subarray(start, start + length));
    else {
      const codes = [];
      for (let at = start; at < start + length; at += 2) codes.push(table.readUInt16BE(at));
      text = String.fromCharCode(...codes);
    }
    text = text.replace(/\0/g, "").trim();
    const score = (language === 0x0409 ? 8 : 0) + (platform === 3 ? 4 : platform === 0 ? 2 : 1);
    if (text && (!names.has(id) || names.get(id).score < score)) names.set(id, { text, score });
  }
  return new Map([...names].map(([key, value]) => [key, value.text]));
}

function fixedWidths(tables) {
  const post = tables.get("post");
  if (post && post.readUInt32BE(12) !== 0) return true;
  const hhea = tables.get("hhea"), metrics = tables.get("hmtx");
  if (!hhea || !metrics) return false;
  const count = hhea.readUInt16BE(34);
  if (count * 4 > metrics.length) throw new Error("Invalid font horizontal metrics");
  const widths = new Set();
  for (let index = 0; index < count; index++) {
    const width = metrics.readUInt16BE(index * 4);
    if (width > 0) widths.add(width);
  }
  return widths.size === 1;
}

function fontOffsets(buffer) {
  const signature = buffer.toString("ascii", 0, 4);
  let offsets;
  if (signature === "ttcf") {
    const count = buffer.readUInt32BE(8);
    if (12 + count * 4 > buffer.length) throw new Error("Invalid font collection");
    offsets = Array.from({ length: count }, (_, index) => buffer.readUInt32BE(12 + index * 4));
  } else if (buffer.readUInt32BE(0) === 0x00010000 || ["OTTO", "true", "typ1"].includes(signature)) offsets = [0];
  else return [];
  return offsets;
}

function faceFromTables(tables) {
  const names = namesFromTable(tables.get("name"));
  const family = names.get(16) || names.get(1), styleName = names.get(17) || names.get(2);
  const fullName = names.get(4), postscriptName = names.get(6);
  if (!family || !styleName || !fullName || !postscriptName) throw new Error("Font face is missing its registered names");
  const os2 = tables.get("OS/2"), head = tables.get("head");
  const selection = os2 ? os2.readUInt16BE(62) : 0;
  return { family, fullName, postscriptName, styleName,
    weight: os2 ? os2.readUInt16BE(4) : head && (head.readUInt16BE(44) & 1) ? 700 : 400,
    style: selection & 0x200 ? "oblique" : selection & 1 || head && (head.readUInt16BE(44) & 2) ? "italic" : "normal",
    isMonospaced: fixedWidths(tables) };
}

function parseFontFaces(buffer) {
  return fontOffsets(buffer).map(offset => faceFromTables(new Map(
    [...fontTableRecords(buffer.subarray(offset), buffer.length)].map(([name, { start, length }]) => [name, buffer.subarray(start, start + length)]),
  )));
}

async function readFontFaces(file) {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    const read = async (start, length) => {
      if (start + length > size) throw new Error("Invalid font table directory");
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
        if (!bytesRead) throw new Error("Font file ended before its declared table boundary");
        offset += bytesRead;
      }
      return buffer;
    };
    let header = await read(0, Math.min(size, 12));
    if (header.toString("ascii", 0, 4) === "ttcf") {
      const length = 12 + header.readUInt32BE(8) * 4;
      if (length > size) throw new Error("Invalid font collection");
      header = await read(0, length);
    }
    const faces = [];
    for (const offset of fontOffsets(header)) {
      const faceHeader = await read(offset, 12);
      const directory = await read(offset, 12 + faceHeader.readUInt16BE(4) * 16);
      const records = fontTableRecords(directory, size);
      // Catalog names and metrics require these tables only. Glyph outlines,
      // embedded bitmaps and other rendering data can be hundreds of MB.
      const tables = new Map();
      for (const name of ["name", "OS/2", "head", "post", "hhea", "hmtx"]) {
        const record = records.get(name);
        if (record) tables.set(name, await read(record.start, record.length));
      }
      faces.push(faceFromTables(tables));
    }
    return faces;
  } finally {
    await handle.close();
  }
}

function groupFontFamilies(faces, regularWeight = 400) {
  const grouped = new Map();
  for (const face of faces) {
    const key = face.family.toLocaleLowerCase("en-US");
    const family = grouped.get(key) || { family: face.family, faces: [] };
    if (!family.faces.some(item => item.postscriptName === face.postscriptName)) family.faces.push(face);
    grouped.set(key, family);
  }
  for (const family of grouped.values()) family.faces.sort((left, right) =>
    (left.style !== "normal") - (right.style !== "normal")
      || Number(/^(regular|normal|roman|book)$/i.test(right.styleName)) - Number(/^(regular|normal|roman|book)$/i.test(left.styleName))
      || Math.abs(left.weight - regularWeight) - Math.abs(right.weight - regularWeight)
      || left.weight - right.weight || left.styleName.localeCompare(right.styleName));
  return [...grouped.values()].sort((left, right) => left.family.localeCompare(right.family));
}

let cachedFontFamilies = null;

function clearFontCache() {
  cachedFontFamilies = null;
}

function cloneFontFamilies(families) {
  if (!Array.isArray(families)) return families;
  return families.map(family => ({
    family: family.family,
    faces: family.faces.map(face => ({ ...face })),
  }));
}

function parseLinuxFcListOutput(stdout) {
  const faces = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const family = String(parts[0] || "").split(",")[0].trim();
    if (!family) continue;
    const styleName = String(parts[1] || "").split(",")[0].trim() || "Regular";
    const fullName = String(parts[2] || "").split(",")[0].trim() || `${family} ${styleName}`.trim();
    const postscriptName = String(parts[3] || "").split(",")[0].trim()
      || `${family}-${styleName}`.replace(/\s+/g, "");
    const rawWeight = Number(parts[4]);
    // Fontconfig weight (0-210, 80=Regular, 200=Bold) mapped to CSS/OS2 weight (100-900).
    const weight = Number.isFinite(rawWeight)
      ? Math.max(100, Math.min(900, Math.round((rawWeight / 80) * 400 / 50) * 50))
      : 400;
    const rawSlant = Number(parts[5]);
    const style = rawSlant >= 110 ? "oblique" : rawSlant >= 100 ? "italic" : "normal";
    const rawSpacing = Number(parts[6]);
    const isMonospaced = rawSpacing >= 100;
    faces.push({ family, fullName, postscriptName, styleName, weight, style, isMonospaced });
  }
  return faces;
}

async function listFontFamilies({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedFontFamilies !== null) {
    return cloneFontFamilies(cachedFontFamilies);
  }
  if (process.platform === "darwin") {
    const faces = await readNativeCatalog("/usr/bin/osascript", ["-l", "JavaScript", "-e", macFontFacesScript],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 15_000 });
    // NSFontManager's registered weight scale uses 5 for regular, while SFNT
    // OS/2 tables use 400. Both catalogs retain their native numeric metadata.
    cachedFontFamilies = groupFontFamilies(faces, 5);
    return cloneFontFamilies(cachedFontFamilies);
  }
  if (process.platform === "linux") {
    try {
      const stdout = await execFileText("fc-list", [
        ":",
        "--format=%{family}\t%{style}\t%{fullname}\t%{postscriptname}\t%{weight}\t%{slant}\t%{spacing}\n",
      ], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 8_000 });
      const faces = parseLinuxFcListOutput(stdout);
      if (faces.length === 0) return null;
      cachedFontFamilies = groupFontFamilies(faces, 400);
      return cloneFontFamilies(cachedFontFamilies);
    } catch {
      return null;
    }
  }
  if (process.platform !== "win32") return null;
  const files = await readNativeCatalog("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", registeredFilesScript],
    { windowsHide: true, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 15_000 });
  const faces = [];
  for (const file of Array.isArray(files) ? files : []) {
    try {
      faces.push(...await readFontFaces(file));
    } catch {
      // DTX-10: isolate unreadable, locked, truncated, or malformed font files so
      // a single bad Windows registry entry never breaks the entire font catalog.
    }
  }
  cachedFontFamilies = groupFontFamilies(faces);
  return cloneFontFamilies(cachedFontFamilies);
}

function execFileText(command, args, options) {
  return new Promise((resolve, reject) => childProcess.execFile(command, args, options,
    (error, stdout) => error ? reject(error) : resolve(stdout)));
}

async function readNativeCatalog(command, args, options) {
  const output = await execFileText(command, args, options);
  return JSON.parse(output);
}

module.exports = {
  listFontFamilies,
  parseFontFaces,
  groupFontFamilies,
  readFontFaces,
  parseLinuxFcListOutput,
  clearFontCache,
};
