function safeDecodeUriRelativePath(relative: string): string {
  return relative
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

export function workspaceRequestPath(path: string, root: string): string {
  if (path.startsWith("file:")) {
    if (!root.startsWith("file:")) return path;
    const normalized = /^file:\/\/\/?$/.test(path) ? "file:///" : path.replace(/\/+$/, "");
    const base = /^file:\/\/\/?$/.test(root) ? "file:///" : root.replace(/\/+$/, "");
    const windows = /^file:\/\/\/[A-Za-z]:/i.test(base);
    const value = windows ? normalized.toLowerCase() : normalized;
    const prefix = windows ? base.toLowerCase() : base;
    if (value === prefix) return ".";
    const sep = base.endsWith("/") ? "" : "/";
    if (!value.startsWith(prefix + sep)) return path;
    const relative = normalized.slice(base.length + sep.length);
    return safeDecodeUriRelativePath(relative);
  }
  const normalized = path.replaceAll("\\", "/"), base = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const windows = /^[A-Za-z]:/.test(base) || base.startsWith("//");
  const value = windows ? normalized.toLowerCase() : normalized;
  const prefix = windows ? base.toLowerCase() : base;
  return value.replace(/\/+$/, "") === prefix ? "." : value.startsWith(prefix + "/") ? normalized.slice(base.length + 1) : path;
}
