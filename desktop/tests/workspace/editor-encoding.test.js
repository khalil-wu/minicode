"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { canonicalEncoding, decodeText, detectBom, guessEncoding } = require("../../text-codec");
const catalog = require("../../editor-encodings.json");
const security = require("../../security");

// Recorded from VS Code's @vscode/iconv-lite-umd 0.7.1, not from this helper.
// Native package SHA256: 96d874e4c1ca3758df5ebde03db85d3fc2feca25e8781e221dad7e1e87a1c229.
const nativeRaw = ["efbbbf41", "ff", "81308130"];
const nativeDecoded = {
  "utf8": ["A", "\ufffd", "\ufffd0\ufffd0"],
  "utf8bom": ["A", "\ufffd", "\ufffd0\ufffd0"],
  "utf16le": ["\ubbef\u41bf", "", "\u3081\u3081"],
  "utf16be": ["\uefbb\ubf41", "", "\u8130\u8130"],
  "windows1252": ["\u00ef\u00bb\u00bfA", "\u00ff", "\ufffd0\ufffd0"],
  "iso88591": ["\u00ef\u00bb\u00bfA", "\u00ff", "\u00810\u00810"],
  "iso88593": ["\u00ef\u011f\u017cA", "\u02d9", "\u00810\u00810"],
  "iso885915": ["\u00ef\u00bb\u00bfA", "\u00ff", "\u00810\u00810"],
  "macroman": ["\u00d4\u00aa\u00f8A", "\u02c7", "\u00c50\u00c50"],
  "cp437": ["\u2229\u2557\u2510A", "\u00a0", "\u00fc0\u00fc0"],
  "windows1256": ["\u00ef\u00bb\u061fA", "\u06d2", "\u067e0\u067e0"],
  "iso88596": ["\u064f\u061b\u061fA", "\ufffd", "\u00810\u00810"],
  "windows1257": ["\u013c\u00bb\u00e6A", "\u02d9", "\ufffd0\ufffd0"],
  "iso88594": ["\u012b\u0123\u014bA", "\u02d9", "\u00810\u00810"],
  "iso885914": ["\u00ef\u1e60\u1e61A", "\u00ff", "\u00810\u00810"],
  "windows1250": ["\u010f\u00bb\u017cA", "\u02d9", "\ufffd0\ufffd0"],
  "iso88592": ["\u010f\u0165\u017cA", "\u02d9", "\u00810\u00810"],
  "cp852": ["\u00b4\u2557\u2510A", "\u00a0", "\u00fc0\u00fc0"],
  "windows1251": ["\u043f\u00bb\u0457A", "\u044f", "\u04030\u04030"],
  "cp866": ["\u044f\u2557\u2510A", "\u00a0", "\u04110\u04110"],
  "cp1125": ["\u044f\u2557\u2510A", "\u00a0", "\u04110\u04110"],
  "iso88595": ["\u044f\u041b\u041fA", "\u045f", "\u00810\u00810"],
  "koi8r": ["\u041e\u2569\u00a9A", "\u042a", "\u25020\u25020"],
  "koi8u": ["\u041e\u2569\u00a9A", "\u042a", "\u25020\u25020"],
  "iso885913": ["\u013c\u00bb\u00e6A", "\u2019", "\u00810\u00810"],
  "windows1253": ["\u03bf\u00bb\u038fA", "\ufffd", "\ufffd0\ufffd0"],
  "iso88597": ["\u03bf\u00bb\u038fA", "\ufffd", "\u00810\u00810"],
  "windows1255": ["\u05df\u00bb\u00bfA", "\ufffd", "\ufffd0\ufffd0"],
  "iso88598": ["\u05df\u00bb\ufffdA", "\ufffd", "\u00810\u00810"],
  "iso885910": ["\u00ef\u0167\u014bA", "\u0138", "\u00810\u00810"],
  "iso885916": ["\u00ef\u00bb\u017cA", "\u00ff", "\u00810\u00810"],
  "windows1254": ["\u00ef\u00bb\u00bfA", "\u00ff", "\ufffd0\ufffd0"],
  "iso88599": ["\u00ef\u00bb\u00bfA", "\u00ff", "\u00810\u00810"],
  "cp857": ["\u00b4\u2557\u2510A", "\u00a0", "\u00fc0\u00fc0"],
  "windows1258": ["\u00ef\u00bb\u00bfA", "\u00ff", "\ufffd0\ufffd0"],
  "gbk": ["\u9518\u7dfc", "\ufffd", "\ufffd0\ufffd0"],
  "gb18030": ["\u9518\u7dfc", "\ufffd", "\u0080"],
  "cp950": ["\u569c\u6fa4", "\ufffd", "\ufffd0\ufffd0"],
  "big5hkscs": ["\u569c\u6fa4", "\ufffd", "\ufffd0\ufffd0"],
  "shiftjis": ["\ufffd\uff7b\uff7fA", "\ufffd", "\ufffd0\ufffd0"],
  "eucjp": ["\u93e4\ufffdA", "\ufffd", "\ufffd0\ufffd0"],
  "euckr": ["\u7664\ud49e", "\ufffd", "\ufffd0\ufffd0"],
  "windows874": ["\u0e4f\u0e1b\u0e1fA", "\ufffd", "\ufffd0\ufffd0"],
  "iso885911": ["\u0e4f\u0e1b\u0e1fA", "\ufffd", "\u00810\u00810"],
  "koi8ru": ["\u041e\u2569\u00a9A", "\u042a", "\u25020\u25020"],
  "koi8t": ["\u041e\u00bb\u00a9A", "\u042a", "\u04930\u04930"],
  "gb2312": ["\u9518\u7dfc", "\ufffd", "\ufffd0\ufffd0"],
  "cp865": ["\u2229\u2557\u2510A", "\u00a0", "\u00fc0\u00fc0"],
  "cp850": ["\u00b4\u2557\u2510A", "\u00a0", "\u00fc0\u00fc0"],
};

test("all 49 native encoding IDs decode the recorded byte cases", () => {
  assert.equal(Object.keys(catalog).length, 49);
  assert.deepEqual(Object.keys(nativeDecoded), Object.keys(catalog));
  for (const [encoding, expected] of Object.entries(nativeDecoded)) {
    assert.equal(canonicalEncoding(encoding), encoding);
    for (let index = 0; index < nativeRaw.length; index++) {
      const result = decodeText(Buffer.from(nativeRaw[index], "hex"), encoding);
      assert.equal(result.content, expected[index], `${encoding}/${nativeRaw[index]}`);
      assert.equal(result.encoding, encoding === "utf8" && index === 0 ? "utf8bom" : encoding);
    }
  }
});

test("native aliases resolve only to catalog codecs", () => {
  const aliases = {
    "UTF-8": "utf8", "UTF-8-BOM": "utf8bom", "unicode-1-1-utf-8": "utf8",
    "UCS-2": "utf16le", "latin1": "iso88591", "ISO-8859-1:1987": "iso88591",
    "CP-1252": "windows1252", "win1252": "windows1252", "CP936": "gb2312",
    "GB2312-80": "gb2312", "x-gbk": "gbk", "Big5": "big5hkscs", "CP950": "cp950",
    "Windows-31J": "shiftjis", "mskanji": "shiftjis", "CP949": "euckr", "Korean": "euckr",
    "csKOI8R": "koi8r", "IBM1125": "cp1125", "KOI8-RU": "koi8ru", "KOI8-T": "koi8t",
  };
  for (const [alias, expected] of Object.entries(aliases)) assert.equal(canonicalEncoding(alias), expected, alias);
  for (const unsupported of ["utf8sig", "utf32", "base64", "hex", "cp720", "__proto__", ""]) {
    assert.throws(() => canonicalEncoding(unsupported), /Unsupported text encoding/, unsupported);
  }
});

test("default UTF-8 stays strict and Unicode decoders strip exactly one BOM", () => {
  for (const raw of ["ff", "efbbbfff"]) assert.throws(() => decodeText(Buffer.from(raw, "hex")), /encoded data was not valid/);
  assert.equal(decodeText(Buffer.from("ff", "hex"), "utf8").content, "\ufffd");
  for (const [raw, encoding] of [["efbbbfefbbbf41", undefined], ["efbbbfefbbbf41", "utf8"], ["efbbbfefbbbf41", "utf8bom"], ["fffefffe4100", "utf16le"], ["fefffeff0041", "utf16be"]]) {
    assert.equal(decodeText(Buffer.from(raw, "hex"), encoding).content, "\ufeffA");
  }
  assert.equal(decodeText(Buffer.from("feff00", "hex"), "utf16be").content, "");
  assert.equal(decodeText(Buffer.from("fffe4100", "hex"), "utf8").encoding, "utf8");
  assert.equal(decodeText(Buffer.from("84319533", "hex"), "gb18030").content, "\ufeff");
  for (const [raw, encoding] of [["fffe00d8", "utf16le"], ["feffd800", "utf16be"]]) {
    assert.throws(() => decodeText(Buffer.from(raw, "hex"), encoding), /Content is not valid Unicode text/);
  }
});

test("UTF-8 BOM reads keep the native decoder state at a 256 KiB file block", () => {
  // Native file provider mainImpl.js:825119; workbench decoder:5187496.
  const raw = Buffer.concat([Buffer.from("efbbbf", "hex"), Buffer.alloc(262139, 65), Buffer.from("e4b073", "hex")]);
  const result = decodeText(raw, "utf8bom");
  assert.equal(result.content.length, 262141);
  assert.equal(result.content.slice(-2), "\ufffds");
  assert.equal(crypto.createHash("sha256").update(result.content, "utf8").digest("hex"), "3c06ca055c89ed3762ccc5d5120e9ea6ef81b2e23efd169ba3d5b45c6692a0cc");
  assert.equal(result.byte_hash, "94b49e2a807441e78fde03e60f5969d063c8fc053e24e3d5c3be131fb4ceb181");
});

test("native guessing recognizes BOM, alternating NUL and detector aliases", () => {
  assert.equal(detectBom(Buffer.from("efbbbf41", "hex")), "utf8bom");
  assert.equal(detectBom(Buffer.from("fffe4100", "hex")), "utf16le");
  assert.equal(detectBom(Buffer.from("feff0041", "hex")), "utf16be");
  assert.equal(guessEncoding(Buffer.from("41004200", "hex")), "utf16le");
  assert.equal(guessEncoding(Buffer.from("00410042", "hex")), "utf16be");
  assert.equal(guessEncoding(Buffer.from("41420043", "hex")), undefined);
  assert.equal(guessEncoding(Buffer.from("ASCII text")), undefined);
  assert.equal(guessEncoding(Buffer.from("中文", "utf8")), "utf8");
  assert.equal(guessEncoding(Buffer.from("d6d0cec4bcf2b7b1f377c8d5b1bed55a", "hex")), "gb18030");
});

function fileIpcHarness() {
  const handlers = new Map();
  const webContents = { mainFrame: {} };
  const win = { isDestroyed: () => false, webContents };
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: mod, process, console,
    require(name) {
      if (name === "electron") return { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} } };
      return requireDesktop(name);
    },
  }, { filename: "ipc-handlers.js" });
  mod.exports.init({ getWindowForSender: (sender) => sender === webContents ? win : null, getWindowRecord: () => ({ windowInstanceId: "encoding-fixture" }) });
  mod.exports.registerIpcHandlers();
  return { read: handlers.get("minicode:fs:readFile"), event: { sender: webContents, senderFrame: webContents.mainFrame } };
}

test("real desktop file IPC preserves codec bytes metadata and sender/path admission", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "minicode-editor-encoding-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  security.init({ initialRoots: [root], readOnlyRoots: [], userOutputRoots: [] });
  const { read, event } = fileIpcHarness();
  const filename = path.join(root, "note.txt");
  for (const [raw, encoding, text, detected] of [
    ["41", undefined, "A", "utf8"], ["efbbbf41", "utf8", "A", "utf8bom"],
    ["fffe4100", undefined, "A", "utf16le"], ["feff0041", undefined, "A", "utf16be"],
    ["d6d0cec4", "gbk", "中文", "gbk"], ["81308130", "gb18030", "\u0080", "gb18030"],
    ["e9", "latin1", "é", "iso88591"],
  ]) {
    const bytes = Buffer.from(raw, "hex");
    fs.writeFileSync(filename, bytes);
    const result = await read(event, filename, { encoding });
    assert.equal(result.content, text);
    assert.equal(result.encoding, detected);
    assert.equal(result.size_bytes, bytes.length);
    assert.equal(result.byte_hash, crypto.createHash("sha256").update(bytes).digest("hex"));
    assert.equal(result.content_hash, crypto.createHash("sha256").update(text, "utf8").digest("hex"));
    assert.equal(result.read_only, false);
  }
  fs.writeFileSync(filename, Buffer.from("d6d0cec4bcf2b7b1f377c8d5b1bed55a", "hex"));
  const guessed = await read(event, filename, { encoding: "gbk", autoGuessEncoding: true });
  assert.equal(guessed.guessed_encoding, "gb18030");
  fs.writeFileSync(filename, Buffer.from("ff", "hex"));
  await assert.rejects(read(event, filename), /encoded data was not valid/);
  assert.throws(() => read({ sender: {}, senderFrame: {} }, filename, { encoding: "latin1" }), /Untrusted IPC sender/);
  await assert.rejects(read(event, path.join(root, "..", "outside-encoding.txt"), { encoding: "latin1" }), /outside the trusted workspace/);
  const binary = path.join(root, "binary.png");
  fs.writeFileSync(binary, "ASCII");
  await assert.rejects(read(event, binary, { encoding: "latin1" }), /Only UTF-8 text files/);
});
