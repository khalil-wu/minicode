"use strict";

const crypto = require("node:crypto");
const { Buffer } = require("node:buffer");
const { TextDecoder } = require("node:util");
const iconv = require("@vscode/iconv-lite-umd");
const jschardet = require("jschardet");
const catalog = require("./editor-encodings.json");

// The native package lazily installs its alias registry on first codec lookup.
iconv.getCodec("utf8");
function codecRoot(encoding) {
  while (typeof iconv.encodings[encoding] === "string") encoding = iconv.encodings[encoding];
  return encoding;
}
const canonicalRoots = new Map(Object.keys(catalog).filter(id => id !== "utf8bom")
  .map(id => [codecRoot(id), id]));

function canonicalEncoding(value) {
  const normalized = String(value).toLowerCase().replace(/:\d{4}$|[^a-z0-9]/g, "");
  const encoding = Object.hasOwn(catalog, normalized) ? normalized : canonicalRoots.get(codecRoot(normalized));
  if (!encoding) throw new Error(`Unsupported text encoding: ${value}`);
  return encoding;
}

function detectBom(raw) {
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) return "utf16be";
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) return "utf16le";
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) return "utf8bom";
  return undefined;
}

function guessEncoding(raw) {
  let detected = detectBom(raw);
  if (detected !== "utf16le" && detected !== "utf16be") {
    let littleEndian = true, bigEndian = true, hasZero = false;
    for (let index = 0; index < raw.length && index < 512; index++) {
      const odd = index % 2 === 1, zero = raw[index] === 0;
      if (zero) hasZero = true;
      if (littleEndian && (odd && !zero || !odd && zero)) littleEndian = false;
      if (bigEndian && (odd && zero || !odd && !zero)) bigEndian = false;
      if (zero && !littleEndian && !bigEndian) break;
    }
    if (hasZero) {
      if (littleEndian) detected = "utf16le";
      else if (bigEndian) detected = "utf16be";
      else return undefined;
    }
  }
  if (detected) return detected;
  let guessed;
  try {
    // jschardet's browser and Node implementations both expect a byte string.
    guessed = jschardet.detect(Buffer.from(raw.subarray(0, 65536)).toString("latin1")).encoding;
  } catch { return undefined; }
  if (!guessed || ["ascii", "utf-16", "utf-32"].includes(guessed.toLowerCase())) return undefined;
  const normalized = guessed.toLowerCase().replace(/[^a-z0-9]/g, "");
  const encoding = { ibm866: "cp866", big5: "cp950", gb2312: "gb18030" }[normalized] || normalized;
  return Object.hasOwn(catalog, encoding) ? encoding : undefined;
}

function decodeText(raw, requestedEncoding) {
  const detected = detectBom(raw);
  let encoding = requestedEncoding == null ? detected || "utf8" : canonicalEncoding(requestedEncoding);
  if (encoding === "utf8" && detected === "utf8bom") encoding = "utf8bom";
  let content;
  if (encoding === "utf8" || requestedEncoding == null && encoding === "utf8bom") {
    content = new TextDecoder("utf-8", { fatal: requestedEncoding == null }).decode(raw);
  } else {
    const decoder = iconv.getDecoder(encoding === "utf8bom" ? "utf8" : encoding);
    const parts = [];
    // Match the native file provider's decoder state across its 256 KiB blocks.
    for (let offset = 0; offset < raw.length; offset += 256 * 1024) {
      parts.push(decoder.write(raw.subarray(offset, offset + 256 * 1024)));
    }
    parts.push(decoder.end() || "");
    content = parts.join("");
  }
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(content)) {
    throw new Error("Content is not valid Unicode text.");
  }
  return { content, encoding, byte_hash: crypto.createHash("sha256").update(raw).digest("hex") };
}

module.exports = { canonicalEncoding, decodeText, detectBom, guessEncoding };
