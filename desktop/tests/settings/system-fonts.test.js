"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const vm = require("node:vm");
const { parseFontFaces, groupFontFamilies, readFontFaces } = require("../../system-fonts");

async function nativeCatalog(platform, execFile) {
  const source = await fs.readFile(path.join(desktopRoot, "system-fonts.js"), "utf8");
  const module = { exports: {} };
  vm.runInNewContext(source, { module, Buffer, TextDecoder, process: { platform }, require: name =>
    name === "node:child_process" ? { execFile } : requireDesktop(name) }, { filename: "system-fonts.js" });
  return module.exports.listFontFamilies();
}

test("macOS catalog uses registered AppKit members, real names and native fixed-pitch traits", async () => {
  const members = {
    "Native Family": [["Native-Narrow", "Narrow", 5, 0], ["Native-Book", "Book", 5, 0], ["Native-BookItalic", "Book Italic", 5, 1]],
    "Name without mono": [["RealFixed-Heavy", "Heavy", 12, 1024], ["RealFixed-Medium", "Medium", 6, 1024]],
    "Fake Mono": [["FakeMono-Display", "Display", 5, 0]],
  };
  const fullNames = { "Native-Book": "Native Family Book", "Native-Narrow": "Native Family Narrow",
    "Native-BookItalic": "Native Family Book Italic", "RealFixed-Heavy": "Real Fixed Heavy",
    "RealFixed-Medium": "Real Fixed Medium", "FakeMono-Display": "Fake Mono Display" };
  const readMembers = [];
  const result = await nativeCatalog("darwin", (command, args, options, done) => {
    assert.equal(command, "/usr/bin/osascript");
    assert.deepEqual(Array.from(args.slice(0, 3)), ["-l", "JavaScript", "-e"]);
    assert.equal(options.encoding, "utf8");
    const output = vm.runInNewContext(args[3], {
      ObjC: { import() {}, deepUnwrap: value => value, unwrap: value => value },
      $: { NSFontManager: { sharedFontManager: { availableFontFamilies: Object.keys(members),
        availableMembersOfFontFamily(family) { readMembers.push(family); return members[family]; } } },
      NSFont: { fontWithNameSize: (fontName, size) => { assert.equal(size, 0); return { fontName, displayName: fullNames[fontName] }; } },
      NSItalicFontMask: 1, NSFixedPitchFontMask: 1024 },
    });
    done(null, output);
  });
  assert.deepEqual(readMembers, Object.keys(members));
  const families = JSON.parse(JSON.stringify(result));
  const family = families.find(item => item.family === "Native Family");
  assert.deepEqual(family.faces.map(face => face.styleName), ["Book", "Narrow", "Book Italic"]);
  assert.deepEqual(family.faces[0], { family: "Native Family", fullName: "Native Family Book", postscriptName: "Native-Book",
    styleName: "Book", weight: 5, style: "normal", isMonospaced: false });
  assert.equal(family.faces[2].style, "italic");
  const fixed = families.find(item => item.family === "Name without mono");
  assert.deepEqual(fixed.faces.map(face => face.postscriptName), ["RealFixed-Medium", "RealFixed-Heavy"]);
  assert(fixed.faces.every(face => face.isMonospaced));
  assert.equal(families.find(item => item.family === "Fake Mono").faces[0].isMonospaced, false);
});

test("native font enumeration and output errors propagate instead of returning an invented catalog", async () => {
  const error = new Error("Actual AppKit catalog error");
  await assert.rejects(nativeCatalog("darwin", (_command, _args, _options, done) => done(error)), error);
  await assert.rejects(nativeCatalog("darwin", (_command, _args, _options, done) => done(null, "not JSON")), /Unexpected token/);
  assert.equal(await nativeCatalog("linux", () => { throw new Error("Unsupported host must not invoke AppKit"); }), null);
});

function sfnt({ family = "Fixture Family", style = "Regular", postscriptName = "Fixture-Regular", weight = 400, italic = false, fixed = false, widths = [600, 300] } = {}, base = 0) {
  const values = new Map([[1, family], [2, style], [4, `${family} ${style}`], [6, postscriptName], [16, family], [17, style]]);
  const encoded = [...values.values()].map(text => Buffer.from(text, "utf16le").swap16());
  const name = Buffer.alloc(6 + values.size * 12 + encoded.reduce((sum, item) => sum + item.length, 0));
  name.writeUInt16BE(values.size, 2); name.writeUInt16BE(6 + values.size * 12, 4);
  let stringOffset = 0;
  [...values.keys()].forEach((id, index) => {
    const at = 6 + index * 12;
    [3, 1, 0x0409, id, encoded[index].length, stringOffset].forEach((value, field) => name.writeUInt16BE(value, at + field * 2));
    encoded[index].copy(name, 6 + values.size * 12 + stringOffset); stringOffset += encoded[index].length;
  });
  const os2 = Buffer.alloc(64); os2.writeUInt16BE(weight, 4); os2.writeUInt16BE(italic ? 1 : 0, 62);
  const post = Buffer.alloc(16); post.writeUInt32BE(fixed ? 1 : 0, 12);
  const hhea = Buffer.alloc(36); hhea.writeUInt16BE(widths.length, 34);
  const hmtx = Buffer.alloc(widths.length * 4); widths.forEach((width, index) => hmtx.writeUInt16BE(width, index * 4));
  const head = Buffer.alloc(48);
  const tables = new Map([["name", name], ["OS/2", os2], ["post", post], ["hhea", hhea], ["hmtx", hmtx], ["head", head]]);
  const buffer = Buffer.alloc(12 + tables.size * 16 + [...tables.values()].reduce((sum, table) => sum + table.length, 0));
  buffer.writeUInt32BE(0x10000, 0); buffer.writeUInt16BE(tables.size, 4);
  let offset = 12 + tables.size * 16;
  [...tables].forEach(([tag, data], index) => {
    const at = 12 + index * 16; buffer.write(tag, at, "ascii"); buffer.writeUInt32BE(base + offset, at + 8); buffer.writeUInt32BE(data.length, at + 12);
    data.copy(buffer, offset); offset += data.length;
  });
  return buffer;
}

test("reads actual registered style names, full names, PostScript names and metrics", () => {
  const [face] = parseFontFaces(sfnt({ family: "Fixture 微软", style: "Condensed Medium Italic", postscriptName: "Fixture-CondensedMediumItalic", weight: 550, italic: true }));
  assert.deepEqual(face, { family: "Fixture 微软", fullName: "Fixture 微软 Condensed Medium Italic", postscriptName: "Fixture-CondensedMediumItalic",
    styleName: "Condensed Medium Italic", weight: 550, style: "italic", isMonospaced: false });
});

test("monospace metadata and equal positive metrics are consumed without guessing by family name", () => {
  assert.equal(parseFontFaces(sfnt({ family: "Not named mono", fixed: true }))[0].isMonospaced, true);
  assert.equal(parseFontFaces(sfnt({ widths: [600, 600, 0] }))[0].isMonospaced, true);
  assert.equal(parseFontFaces(sfnt({ family: "Fake Mono", widths: [600, 350] }))[0].isMonospaced, false);
});

test("font collections retain each face and choose an actual regular face before narrow variants", () => {
  const first = sfnt({ style: "Narrow", postscriptName: "Fixture-Narrow" }, 20);
  const second = sfnt({ style: "Regular", postscriptName: "Fixture-Regular" }, 20 + first.length);
  const header = Buffer.alloc(20); header.write("ttcf"); header.writeUInt32BE(0x10000, 4); header.writeUInt32BE(2, 8);
  header.writeUInt32BE(20, 12); header.writeUInt32BE(20 + first.length, 16);
  const faces = parseFontFaces(Buffer.concat([header, first, second]));
  const families = groupFontFamilies([...faces, ...faces]);
  assert.equal(families.length, 1); assert.equal(families[0].faces.length, 2);
  assert.deepEqual(families[0].faces.map(face => face.styleName), ["Regular", "Narrow"]);
});

test("unsupported bitmap files are omitted and corrupt SFNT offsets retain a real error", () => {
  assert.deepEqual(parseFontFaces(Buffer.from("MZ old bitmap font")), []);
  const corrupt = sfnt(); corrupt.writeUInt32BE(corrupt.length + 1, 20);
  assert.throws(() => parseFontFaces(corrupt), /Invalid name font table/);
});

test("disk catalog reads retain collection faces without reading glyph data and close on invalid tables", async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "minicode-font-catalog-"));
  const file = path.join(directory, "fixture.ttc");
  t.after(async () => { await fs.unlink(file); await fs.rmdir(directory); });
  const first = sfnt({ style: "Narrow", postscriptName: "Fixture-Narrow" }, 20);
  const second = sfnt({ style: "Regular", postscriptName: "Fixture-Regular" }, 20 + first.length);
  const header = Buffer.alloc(20); header.write("ttcf"); header.writeUInt32BE(0x10000, 4); header.writeUInt32BE(2, 8);
  header.writeUInt32BE(20, 12); header.writeUInt32BE(20 + first.length, 16);
  // Reclassify the unused head table as glyph data, then point it at a large
  // real tail. Face names, OS/2 styles and horizontal metrics remain intact.
  first.write("glyf", 12 + 5 * 16, "ascii");
  first.writeUInt32BE(header.length + first.length + second.length, 12 + 5 * 16 + 8);
  first.writeUInt32BE(8 * 1024 * 1024, 12 + 5 * 16 + 12);
  const buffer = Buffer.concat([header, first, second, Buffer.alloc(8 * 1024 * 1024)]);
  await fs.writeFile(file, buffer);
  const originalOpen = fs.open;
  let bytesRead = 0, closed = 0;
  t.mock.method(fs, "open", async (...args) => {
    const handle = await originalOpen(...args), read = handle.read.bind(handle), close = handle.close.bind(handle);
    handle.read = async (...readArgs) => { const result = await read(...readArgs); bytesRead += result.bytesRead; return result; };
    handle.close = async () => { await close(); closed++; };
    return handle;
  });
  assert.deepEqual(await readFontFaces(file), parseFontFaces(buffer));
  assert(bytesRead < 4096, `Read ${bytesRead} bytes for catalog metadata`);
  assert.equal(closed, 1);
  const corrupt = sfnt(); corrupt.writeUInt32BE(corrupt.length + 1, 20);
  await fs.writeFile(file, corrupt);
  await assert.rejects(readFontFaces(file), /Invalid name font table/);
  assert.equal(closed, 2);
  await fs.writeFile(file, "MZ old bitmap font");
  assert.deepEqual(await readFontFaces(file), []);
  assert.equal(closed, 3);
});

test("DTX-10: Windows isolates corrupt font files, macOS guards null NSFont, Linux parses fc-list, and results are cached", async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "minicode-dtx10-fonts-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const goodFile = path.join(dir, "good.ttf");
  const badFile = path.join(dir, "corrupt.ttf");
  const missingFile = path.join(dir, "vanished.ttf");
  await fs.writeFile(goodFile, sfnt({ family: "Resilient Sans", style: "Regular", postscriptName: "Resilient-Regular" }));
  const corrupt = sfnt(); corrupt.writeUInt32BE(corrupt.length + 100, 20);
  await fs.writeFile(badFile, corrupt);

  // 1) Windows: 1 corrupt + 1 missing file do NOT abort enumeration of valid font; second call uses cache
  const source = await fs.readFile(path.join(desktopRoot, "system-fonts.js"), "utf8");
  let winExecCalls = 0;
  const winBox = { exports: {} };
  vm.runInNewContext(source, {
    module: winBox, Buffer, TextDecoder, process: { platform: "win32" },
    require: name => name === "node:child_process" ? {
      execFile(_cmd, _args, _opts, done) {
        winExecCalls++;
        done(null, JSON.stringify([badFile, missingFile, goodFile]));
      },
    } : requireDesktop(name),
  }, { filename: "system-fonts.js" });
  const winFonts1 = await winBox.exports.listFontFamilies();
  assert.equal(winFonts1.length, 1);
  assert.equal(winFonts1[0].family, "Resilient Sans");
  const winFonts2 = await winBox.exports.listFontFamilies();
  assert.equal(winExecCalls, 1, "subsequent listFontFamilies() must serve from main-process cache");
  assert.equal(winFonts2[0].family, "Resilient Sans");

  // 2) macOS: null NSFont member is safely skipped without throwing
  const macResult = await nativeCatalog("darwin", (_cmd, args, _opts, done) => {
    const output = vm.runInNewContext(args[3], {
      ObjC: { import() {}, deepUnwrap: v => v, unwrap: v => v },
      $: {
        NSFontManager: {
          sharedFontManager: {
            availableFontFamilies: ["Safe Family"],
            availableMembersOfFontFamily: () => [["NullFont", "Regular", 5, 0], ["Valid-Reg", "Regular", 5, 0]],
          },
        },
        NSFont: { fontWithNameSize: (name) => name === "NullFont" ? null : { fontName: name, displayName: "Safe Family Regular" } },
        NSItalicFontMask: 1, NSFixedPitchFontMask: 1024,
      },
    });
    done(null, output);
  });
  assert.equal(macResult.length, 1);
  assert.equal(macResult[0].faces.length, 1);
  assert.equal(macResult[0].faces[0].postscriptName, "Valid-Reg");

  // 3) Linux: fc-list output parses into real families and monospace traits
  const linuxResult = await nativeCatalog("linux", (cmd, _args, _opts, done) => {
    assert.equal(cmd, "fc-list");
    done(null, "JetBrains Mono\tRegular\tJetBrains Mono Regular\tJetBrainsMono-Regular\t80\t0\t100\nUbuntu\tItalic\tUbuntu Italic\tUbuntu-Italic\t80\t100\t0\n");
  });
  assert.equal(linuxResult.length, 2);
  const jb = linuxResult.find(f => f.family === "JetBrains Mono");
  assert.equal(jb.faces[0].isMonospaced, true);
  assert.equal(linuxResult.find(f => f.family === "Ubuntu").faces[0].style, "italic");
});
