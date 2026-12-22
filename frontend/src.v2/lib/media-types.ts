const MEDIA_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  // SqqO.sJ → zkY4.lookup's audio/* classifications, independent of URL policy.
  aac: "audio/x-aac",
  aif: "audio/x-aiff",
  aifc: "audio/x-aiff",
  aiff: "audio/x-aiff",
  avif: "image/avif",
  bmp: "image/bmp",
  csv: "text/csv",
  css: "text/css",
  flac: "audio/x-flac",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  html: "text/html",
  htm: "text/html",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript",
  json: "application/json",
  jsx: "text/jsx",
  m4a: "audio/mp4",
  m4v: "video/mp4",
  md: "text/markdown",
  mdx: "text/markdown",
  mid: "audio/midi",
  midi: "audio/midi",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  mpga: "audio/mpeg",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  ogv: "video/ogg",
  opus: "audio/ogg",
  pdf: "application/pdf",
  png: "image/png",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  ts: "text/typescript",
  tsx: "text/tsx",
  txt: "text/plain",
  wav: "audio/wave",
  weba: "audio/webm",
  webm: "video/webm",
  webp: "image/webp",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
};

const extensionForPath = (path: string): string => {
  // Local filenames and parent directories may contain # or ?. Resolve a literal
  // filename suffix before interpreting those characters as URL query/fragment separators.
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(path)) {
    const name = path.replace(/\\/g, "/").split("/").pop() || "";
    const separator = name.lastIndexOf(".");
    const extension = separator >= 0 ? name.slice(separator + 1).toLowerCase() : "";
    if (MEDIA_TYPE_BY_EXTENSION[extension]) return extension;
    if (!/[?#]/.test(name)) return extension;
  }
  let cleanPath = String(path || "").split(/[?#]/, 1)[0];
  // Workspace paths can arrive from a transcript or resource URL with one
  // level of percent encoding. Decode only for classification; the original
  // path remains untouched for URL construction.
  try {
    cleanPath = decodeURIComponent(cleanPath);
  } catch {
    // A malformed URL escape is not a valid filename suffix.
  }
  cleanPath = cleanPath.replace(/\\/g, "/");
  const name = cleanPath.split("/").filter(Boolean).pop() || cleanPath;
  const separator = name.lastIndexOf(".");
  return separator >= 0 ? name.slice(separator + 1).toLowerCase() : "";
};

export const mediaTypeForPath = (path: string): string =>
  MEDIA_TYPE_BY_EXTENSION[extensionForPath(path)] || "application/octet-stream";

export const isImagePath = (path: string): boolean =>
  mediaTypeForPath(path).startsWith("image/");

export const isVideoPath = (path: string): boolean =>
  mediaTypeForPath(path).startsWith("video/");

export const isPdfPath = (path: string): boolean =>
  mediaTypeForPath(path) === "application/pdf";

export const isPreviewableMediaPath = (path: string): boolean =>
  isImagePath(path) || isPdfPath(path);

export const isNativePreviewMediaType = (mediaType: string): boolean => {
  const normalized = String(mediaType || "").split(";", 1)[0].trim().toLowerCase();
  return normalized === "application/pdf" || normalized.startsWith("image/");
};

export const isTextMediaType = (mediaType: string, name = ""): boolean => {
  const normalized = String(mediaType || "").split(";", 1)[0].trim().toLowerCase();
  if (
    normalized.startsWith("image/")
    || normalized.startsWith("audio/")
    || normalized.startsWith("video/")
    || normalized === "application/pdf"
  ) {
    return false;
  }
  return normalized.startsWith("text/")
    || /(?:json|xml|yaml|toml|javascript|typescript|sql)/i.test(normalized)
    || /\.(?:txt|md|mdx|rst|log|conf|ini|json|jsonl|ndjson|csv|tsv|ya?ml|toml|xml|html?|css|scss|less|jsx?|mjs|cjs|tsx?|mts|cts|vue|astro|svelte|php|py|java|kt|swift|rb|go|rs|c|cc|cpp|cs|h|hpp|sh|bash|ps1|sql)$/i.test(name);
};

export const kindForMediaType = (mediaType: string): "image" | "document" | "binary" => {
  const normalized = String(mediaType || "").split(";", 1)[0].trim().toLowerCase();
  if (normalized.startsWith("image/")) return "image";
  if (normalized === "application/pdf" || isTextMediaType(normalized)) return "document";
  return "binary";
};
