const audioMimeGroups = [
  ["audio/aac"],
  ["audio/flac", "audio/x-flac"],
  ["audio/mp4", "audio/m4a", "audio/x-m4a"],
  ["audio/mpeg", "audio/mp3"],
  ["audio/ogg", "audio/opus"],
  ["audio/wav", "audio/wave", "audio/vnd.wave", "audio/x-wav"],
  ["audio/webm"],
];

function decodeTolerantPercent(input: string): string {
  if (!input.includes("%")) return input;
  return input.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** S7UD → Siqm accepts media only when its bytes match the declared audio type. */
export async function mcpSourceAudioBlob(data: string, mimeType: string): Promise<Blob> {
  const declared = /^([\w.+/-]+)(?:;[ \t]*codecs=(?:[\w.-]+|"[\w.-]+(?:, *[\w.-]+)*"))?$/i.exec(mimeType)?.[1]?.toLowerCase();
  const accepted = audioMimeGroups.find(group => group.includes(declared ?? ""));
  if (!accepted) throw new Error("Unsupported media type");
  const binary = atob(decodeTolerantPercent(data));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const { fileTypeFromBuffer } = await import("file-type");
  const detected = (await fileTypeFromBuffer(bytes))?.mime.split(";", 1)[0];
  if (!detected || !(accepted.includes(detected)
    || accepted[0] === "audio/mp4" && detected === "video/mp4"
    || accepted[0] === "audio/webm" && detected === "video/webm")) {
    throw new Error("Media data does not match its declared type");
  }
  return new Blob([bytes], { type: accepted[0] });
}
