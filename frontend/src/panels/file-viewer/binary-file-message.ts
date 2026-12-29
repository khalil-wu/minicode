export function describeUnsupportedBinaryFile(filePath: string, mediaType: string, isEn: boolean): string {
  const lower = filePath.toLowerCase();
  if (/\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar)$/.test(lower) || /zip|gzip|tar|compressed/i.test(mediaType)) {
    return isEn
      ? "Archive file cannot be previewed inline. Open in your system file manager or extract it first."
      : "压缩归档文件不支持应用内文本预览。请使用外部应用打开或解压后查看。";
  }
  if (/\.(?:exe|dll|so|dylib|bin|wasm|dmg|pkg|app|msi|class|pyc|o|a)$/.test(lower)) {
    return isEn
      ? "Compiled binary or executable file cannot be previewed inline."
      : "编译产物或可执行二进制文件不支持应用内文本预览。";
  }
  if (/\.(?:woff2?|ttf|otf|eot)$/.test(lower) || /^font\//i.test(mediaType)) {
    return isEn
      ? "Font binary file cannot be previewed as source text."
      : "字体二进制文件不支持源码文本预览。";
  }
  if (/\.(?:docx?|xlsx?|pptx?|odt|ods|odp|pages|numbers|key)$/.test(lower)) {
    return isEn
      ? "Office document binary cannot be displayed as plain text. Use Open or Save As to inspect it externally."
      : "Office 办公文档暂不支持纯文本预览，可通过右上角「打开」或「另存为」在外部应用中查看。";
  }
  if (/\.(?:sqlite3?|db|mdb|parquet|avro|arrow|feather|pkl|pt|safetensors|onnx)$/.test(lower)) {
    return isEn
      ? "Structured binary database or model weight file cannot be previewed as text."
      : "二进制数据库或模型权重文件不支持应用内文本预览。";
  }
  return isEn
    ? "In-app preview is not supported for this binary file."
    : "不支持应用内预览。此文件是二进制文件，无法提取可显示文本。";
}
