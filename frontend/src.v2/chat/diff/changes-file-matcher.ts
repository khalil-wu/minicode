import { createChangedFileMatcher } from "../../lib/native-text-matcher";
export { createChangedFileMatcher } from "../../lib/native-text-matcher";

function fileParts(path: string): { fileName: string; parentPath: string } {
  const normalized = path.replaceAll("\\", "/");
  const index = normalized.lastIndexOf("/");
  return index === -1
    ? { fileName: normalized, parentPath: "" }
    : { fileName: normalized.slice(index + 1), parentPath: normalized.slice(0, index) };
}

/** Filename score first, then full path; stable equal-score order. */
export function rankChangedFilePaths(paths: readonly string[], query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [...paths].sort((left, right) => {
    const a = fileParts(left), b = fileParts(right);
    return a.fileName.localeCompare(b.fileName) || a.parentPath.localeCompare(b.parentPath);
  });
  const matcher = createChangedFileMatcher(trimmed);
  return paths.map(path => {
    const fileScore = matcher(fileParts(path).fileName);
    return { path, score: fileScore > 0 ? fileScore : matcher(path) };
  }).filter(entry => entry.score > 0).sort((left, right) => right.score - left.score).map(entry => entry.path);
}
