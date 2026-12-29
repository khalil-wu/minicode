"use strict";

const fs = require("node:fs");
const path = require("node:path");

// The default ICO contains the same 256px PNG as the development Dock icon.
// electron-builder's ICNS converter rejects ICO and requires >=512px PNGs.
// Store the existing PNG frames directly in the native Retina and 1x slots.
const slots = [["ic11", 32], ["ic12", 64], ["ic13", 256], ["ic07", 128], ["ic08", 256]];
const prepared = new WeakSet();

function chunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, "ascii");
  header.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([header, data]);
}

function makeMacIcon(ico, defaultPng) {
  const count = ico.length >= 6 && ico.readUInt32LE(0) === 0x00010000 ? ico.readUInt16LE(4) : 0;
  const tableEnd = 6 + count * 16;
  if (!count || tableEnd > ico.length) throw new Error("Invalid MiniCode ICO directory");
  const frames = new Map();
  for (let entry = 6; entry < tableEnd; entry += 16) {
    const size = ico[entry] || 256;
    if (!slots.some(([, pixels]) => pixels === size)) continue;
    const offset = ico.readUInt32LE(entry + 12);
    const length = ico.readUInt32LE(entry + 8);
    const png = ico.subarray(offset, offset + length);
    if (offset < tableEnd || length !== png.length || length < 33 || frames.has(size)
        || (ico[entry + 1] || 256) !== size || png.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452"
        || png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size) {
      throw new Error(`Invalid MiniCode ICO frame at ${size}px`);
    }
    frames.set(size, png);
  }
  if (!frames.get(256)?.equals(defaultPng)) throw new Error("Default MiniCode PNG differs from its ICO frame");
  return chunk("icns", Buffer.concat(slots.map(([type, size]) => {
    if (!frames.has(size)) throw new Error(`Missing MiniCode ICO frame at ${size}px`);
    return chunk(type, frames.get(size));
  })));
}

function defaultMacIcon() {
  const build = path.resolve(__dirname, "../build");
  return makeMacIcon(fs.readFileSync(path.join(build, "icon.ico")), fs.readFileSync(path.join(build, "icon.png")));
}

async function prepareMacIcon(packager) {
  const options = packager.platformSpecificBuildOptions;
  if (options.icon != null || packager.config.icon !== "build/icon.ico") return;
  // The packager owns disposal on success and failure. Its lazy icon resolver
  // runs after beforePack and may be shared by several targets.
  const icon = await packager.getTempFile(".icns");
  if (options.icon != null) return;
  fs.writeFileSync(icon, defaultMacIcon(), { flag: "wx" });
  options.icon = icon;
  prepared.add(packager);
}

function verifyPackagedMacIcon(packager, resources) {
  if (!prepared.has(packager)) return;
  const file = path.join(resources, "icon.icns");
  if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(defaultMacIcon())) {
    throw new Error("Packaged MiniCode ICNS differs from the default icon");
  }
}

module.exports = { makeMacIcon, prepareMacIcon, verifyPackagedMacIcon };
