import { saveBlobFile } from "../../lib/save-blob";

// urzV.TP and urzV.er preserve the original bytes and actual Save as result.
function imageExtension(source: string | Blob): string | null {
  const value = typeof source === "string" ? source : "data:" + source.type + ";";
  const extension = /^data:image\/([a-z0-9.+-]+)[;,]/i.exec(value)?.[1]
    ?? value.split(/[?#]/, 1)[0].match(/\.([a-z0-9]+)$/i)?.[1];
  if (extension === undefined) return null;
  const normalized = extension.toLowerCase();
  return normalized === "svg+xml" ? "svg" : normalized === "jpeg" ? "jpg" : normalized;
}

function safeImageFilename(value: string): string {
  const filename = value.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_").replace(/[. ]+$/g, "");
  const extension = /(?: \([\d.]{1,10}x\))?(?:-\d{1,10})?\.[a-z0-9]{1,10}$/i.exec(filename)?.[0] ?? "";
  const base = filename.slice(0, filename.length - extension.length);
  const encoder = new TextEncoder();
  const { read } = encoder.encodeInto(base, new Uint8Array(254 - encoder.encode(extension).length));
  const name = base.slice(0, read).replace(/[. ]+$/g, "") || "_";
  const prefix = /^(con|prn|aux|nul|com[1-9\xb9\xb2\xb3]|lpt[1-9\xb9\xb2\xb3])(?:\.|$)/i.test(name) ? "_" : "";
  return prefix + name + extension;
}

export type DownloadImageViewStatus = "saved" | "canceled" | "failed";

export async function downloadImageViewResult(
  src: string,
  suggestedFilename: string,
): Promise<DownloadImageViewStatus> {
  try {
    const response = await fetch(src, { referrerPolicy: "no-referrer" });
    if (!response.ok) return "failed";
    const blob = await response.blob();
    const extension = imageExtension(src) === null ? imageExtension(blob) : null;
    const filename = safeImageFilename(extension === null ? suggestedFilename
      : suggestedFilename.replace(/\.[a-z0-9]+$/i, "." + extension));
    const saved = await saveBlobFile(blob, filename);
    return saved ? "saved" : "canceled";
  } catch (error) {
    console.warn("Failed to download image", error);
    return "failed";
  }
}

export async function downloadImageView(src: string, suggestedFilename: string): Promise<boolean> {
  return (await downloadImageViewResult(src, suggestedFilename)) === "saved";
}
