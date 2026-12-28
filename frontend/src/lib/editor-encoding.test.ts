import { describe, expect, it } from "vitest";
import { editorEncodingId, editorEncodingLabel, editorEncodings, editorTabHasChanges, encodingPickItems } from "./editor-encoding";

// Captured from the installed VS Code 1.149.0 CD catalog, in native order.
const nativeOrder = [
  "utf8", "utf8bom", "utf16le", "utf16be", "windows1252", "iso88591", "iso88593", "iso885915", "macroman", "cp437",
  "windows1256", "iso88596", "windows1257", "iso88594", "iso885914", "windows1250", "iso88592", "cp852", "windows1251",
  "cp866", "cp1125", "iso88595", "koi8r", "koi8u", "iso885913", "windows1253", "iso88597", "windows1255", "iso88598",
  "iso885910", "iso885916", "windows1254", "iso88599", "cp857", "windows1258", "gbk", "gb18030", "cp950", "big5hkscs",
  "shiftjis", "eucjp", "euckr", "windows874", "iso885911", "koi8ru", "koi8t", "gb2312", "cp865", "cp850",
];

describe("native editor encoding catalog", () => {
  it("retains every native ID, order and display label", () => {
    expect(Object.keys(editorEncodings)).toEqual(nativeOrder);
    expect(encodingPickItems("save").items.map(item => item.id)).toEqual(nativeOrder);
    expect(editorEncodingLabel("utf8bom")).toBe("UTF-8 with BOM");
    expect(editorEncodingLabel("utf16be")).toBe("UTF-16 BE");
    expect(encodingPickItems("save").items.find(item => item.id === "gbk")).toEqual({
      id: "gbk", label: "Simplified Chinese (GBK)", description: "gbk",
    });
    expect(editorEncodingId("UTF-16-LE")).toBe("utf16le");
    expect(editorEncodingId("KOI8-RU")).toBe("koi8ru");
    expect(editorEncodingId("UTF-8 with BOM")).toBeUndefined();
    expect(editorEncodingId("unknown")).toBeUndefined();
    expect(editorEncodingLabel(undefined)).toBe("UTF-8");
  });

  it("promotes the configured codec and preserves the remaining native order", () => {
    const picked = encodingPickItems("save", "gbk", "windows1252");
    expect(picked.items.map(item => item.id)).toEqual(["windows1252", ...nativeOrder.filter(id => id !== "windows1252")]);
    expect(picked.items[picked.activeIndex].id).toBe("gbk");
    expect(encodingPickItems("save", "unknown", "unknown").items.map(item => item.id)).toEqual(nativeOrder);
  });

  it("excludes encode-only UTF8 BOM on reopening and activates its UTF8 alias", () => {
    const reopen = encodingPickItems("reopen", "utf8bom");
    expect(reopen.items.map(item => item.id)).toEqual(nativeOrder.filter(id => id !== "utf8bom"));
    expect(reopen.items[reopen.activeIndex].id).toBe("utf8");
    const save = encodingPickItems("save", "utf8bom");
    expect(save.items[save.activeIndex].id).toBe("utf8bom");
    const exact = encodingPickItems("save", "utf8");
    expect(exact.items[exact.activeIndex].id).toBe("utf8");
    expect(encodingPickItems("reopen", "unknown", "utf8bom").items[0].id).toBe("utf8");
  });

  it("keeps encoding-only changes dirty even when the buffer text matches disk", () => {
    expect(editorTabHasChanges({ content: "unchanged", original: "unchanged", encodingDirty: true })).toBe(true);
    expect(editorTabHasChanges({ content: "edited", original: "unchanged", encodingDirty: false })).toBe(true);
    expect(editorTabHasChanges({ content: "unchanged", original: "unchanged" })).toBe(false);
  });
  it("uses the native dirty state independently from the logical saved buffer", () => {
    expect(editorTabHasChanges({ content: "reverted", original: "reverted", nativeDirty: true })).toBe(true);
    expect(editorTabHasChanges({ content: "newer", original: "disk", nativeDirty: false })).toBe(false);
    expect(editorTabHasChanges({ content: "newer", original: "disk", nativeDirty: undefined })).toBe(true);
  });
});
