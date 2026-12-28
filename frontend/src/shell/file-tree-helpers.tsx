import { fileGlyphColor, fileGlyphKind, fileIcon, folderIcon } from "../lib/file-icons";
import { safeJsonParse } from "../lib/safe-parse";
import type { WorkspaceTreeNode } from "../protocol/workspace";
import { type FsEntry } from "../desktop/runtime";
import { workspaceDisplayName } from "../lib/workspace-display";
import {
  isWindowsLikeWorkspacePath,
  normalizeWorkspacePath,
  normalizeWorkspaceRoot,
} from "../lib/workspace-path";
import {
  isPreviewableMediaPath,
  isTextMediaType,
  mediaTypeForPath,
} from "../lib/media-types";
import { formatBytes } from "../lib/format-bytes";
import {
  type FileSearchResult,
  type ExplorerDensity,
  HIDDEN_TREE_NAMES,
} from "./file-tree-types";

// ── Tree helpers ───────────────────────────────────────────────────────

export const isMissingWorkspaceError = (err: unknown): boolean => {
  if (!err) return false;
  const message = err instanceof Error ? err.message : String(err);
  return /workspace folder is missing|path not found|not found|does not exist|not a directory/i.test(message);
};

export const isHiddenTreeNode = (node: WorkspaceTreeNode): boolean =>
  HIDDEN_TREE_NAMES.has(node.name)
  || node.name.startsWith(".pytest_tmp_")
  || node.name.endsWith(".tsbuildinfo")
  || /^vite-\d+\.(err|out)\.log$/i.test(node.name)
  || /^backend-\d+\.(err|out)\.log$/i.test(node.name)
  || /^minicode-ui-snapshot/i.test(node.name);

export const visibleChildren = (node: WorkspaceTreeNode): WorkspaceTreeNode[] =>
  (node.children ?? []).filter((child) => !isHiddenTreeNode(child));

export const nodeMatchesQuery = (node: WorkspaceTreeNode, query: string): boolean => {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  if (node.name.toLowerCase().includes(normalized) || node.path.toLowerCase().includes(normalized)) return true;
  return visibleChildren(node).some((child) => nodeMatchesQuery(child, query));
};

export const filteredChildren = (node: WorkspaceTreeNode, query: string): WorkspaceTreeNode[] =>
  visibleChildren(node).filter((child) => nodeMatchesQuery(child, query));

export const compactFolderChain = (
  node: WorkspaceTreeNode,
  query: string,
): { displayName: string; leafNode: WorkspaceTreeNode; chainPaths: string[] } => {
  if (!node.is_dir || query.trim().length > 0) {
    return { displayName: node.name, leafNode: node, chainPaths: [node.path] };
  }
  const names = [node.name];
  const chainPaths = [node.path];
  let current = node;
  while (current.is_dir && Array.isArray(current.children)) {
    const kids = visibleChildren(current);
    if (kids.length !== 1) break;
    const only = kids[0];
    if (!only.is_dir || !Array.isArray(only.children)) break;
    names.push(only.name);
    chainPaths.push(only.path);
    current = only;
  }
  return { displayName: names.join("/"), leafNode: current, chainPaths };
};

export interface NestedFileEntry {
  node: WorkspaceTreeNode;
  nestedChildren: WorkspaceTreeNode[];
}

const ROOT_CONFIG_CHILD_PATTERNS: ReadonlyArray<{ parent: string; matches: (lowerName: string) => boolean }> = [
  {
    parent: "package.json",
    matches: (name) => (
      name === "package-lock.json"
      || name === "pnpm-lock.yaml"
      || name === "yarn.lock"
      || name === "bun.lockb"
      || name === "bun.lock"
      || name === "npm-shrinkwrap.json"
      || name === ".npmrc"
      || name === ".nvmrc"
      || name === "tsconfig.json"
      || /^tsconfig\..+\.json$/.test(name)
      || /^(?:vite|vitest|eslint|postcss|tailwind)\.config\.[^.]+$/.test(name)
      || /^\.(?:eslintrc|prettierrc)(?:\..+)?$/.test(name)
    ),
  },
  {
    parent: "cargo.toml",
    matches: (name) => name === "cargo.lock",
  },
  {
    parent: "pyproject.toml",
    matches: (name) => (
      name === "poetry.lock"
      || name === "uv.lock"
      || name === "pytest.ini"
      || name === ".python-version"
    ),
  },
  {
    parent: "go.mod",
    matches: (name) => name === "go.sum",
  },
  {
    parent: "readme.md",
    matches: (name) => /^(?:license|changelog)(?:\..+)?$/.test(name),
  },
];

const SOURCE_PRIMARY_RE = /^(.+)\.(?:ts|tsx|js|jsx|mts|cts|py|rs|go|vue|svelte)$/i;
const SOURCE_DERIVED_EXCLUDE_RE = /\.(?:d\.(?:ts|mts|cts)|(?:test|spec|stories)\.[^.]+)$/i;

function isSourceChildForStem(lowerName: string, lowerStem: string): boolean {
  if (!lowerName.startsWith(`${lowerStem}.`)) return false;
  const rest = lowerName.slice(lowerStem.length);
  return (
    rest === ".d.ts"
    || rest === ".d.mts"
    || rest === ".d.cts"
    || rest === ".css"
    || rest === ".module.css"
    || rest === ".scss"
    || rest === ".sass"
    || rest === ".less"
    || rest === ".map"
    || /^\.(?:test|spec|stories)\.[^.]+$/.test(rest)
  );
}

export const nestSiblingFiles = (nodes: WorkspaceTreeNode[]): NestedFileEntry[] => {
  const files = nodes.filter((node) => !node.is_dir);
  if (files.length <= 1) {
    return nodes.map((node) => ({ node, nestedChildren: [] }));
  }

  const consumed = new Set<string>();
  const childrenByParent = new Map<string, WorkspaceTreeNode[]>();

  const claimMatches = (parent: WorkspaceTreeNode, predicate: (candidate: WorkspaceTreeNode) => boolean) => {
    if (consumed.has(parent.path)) return;
    const matched: WorkspaceTreeNode[] = [];
    for (const candidate of files) {
      if (candidate.path === parent.path || consumed.has(candidate.path)) continue;
      if (predicate(candidate)) {
        consumed.add(candidate.path);
        matched.push(candidate);
      }
    }
    if (matched.length > 0) {
      childrenByParent.set(parent.path, sortNodes(matched));
    }
  };

  for (const rule of ROOT_CONFIG_CHILD_PATTERNS) {
    const parent = files.find((f) => f.name.toLowerCase() === rule.parent && !consumed.has(f.path));
    if (parent) {
      claimMatches(parent, (candidate) => rule.matches(candidate.name.toLowerCase()));
    }
  }

  for (const file of files) {
    if (consumed.has(file.path) || SOURCE_DERIVED_EXCLUDE_RE.test(file.name)) continue;
    const match = SOURCE_PRIMARY_RE.exec(file.name);
    if (!match) continue;
    const lowerStem = match[1].toLowerCase();
    claimMatches(file, (candidate) => isSourceChildForStem(candidate.name.toLowerCase(), lowerStem));
  }

  const entries: NestedFileEntry[] = [];
  for (const node of nodes) {
    if (node.is_dir) {
      entries.push({ node, nestedChildren: [] });
    } else if (!consumed.has(node.path)) {
      entries.push({ node, nestedChildren: childrenByParent.get(node.path) ?? [] });
    }
  }
  return entries;
};

export const collectVisibleTreeOrder = (
  nodes: WorkspaceTreeNode[],
  expandedPaths: ReadonlySet<string>,
  query: string,
  compactFolders = false,
  fileNesting = false,
): string[] => {
  const hasQuery = query.trim().length > 0;
  const entries: NestedFileEntry[] = fileNesting && !hasQuery
    ? nestSiblingFiles(nodes)
    : nodes.map((node) => ({ node, nestedChildren: [] }));
  const order: string[] = [];
  for (const { node, nestedChildren } of entries) {
    const compacted = compactFolders && node.is_dir && !hasQuery
      ? compactFolderChain(node, query)
      : null;
    const target = compacted ? compacted.leafNode : node;
    order.push(target.path);
    if (target.is_dir) {
      const expanded = compacted
        ? compacted.chainPaths.some((p) => expandedPaths.has(p))
        : expandedPaths.has(target.path) || (hasQuery && nodeMatchesQuery(target, query));
      if (expanded) {
        order.push(...collectVisibleTreeOrder(filteredChildren(target, query), expandedPaths, query, compactFolders, fileNesting));
      }
    } else if (nestedChildren.length > 0 && expandedPaths.has(target.path)) {
      for (const nestedChild of nestedChildren) {
        order.push(nestedChild.path);
      }
    }
  }
  return order;
};

export const dedupePathsForBatchDelete = (paths: Iterable<string>): string[] => {
  const unique = Array.from(new Set(Array.from(paths).filter(Boolean)));
  unique.sort((a, b) => a.split(/[/\\]/).length - b.split(/[/\\]/).length);
  const kept: string[] = [];
  for (const candidate of unique) {
    if (kept.some((ancestor) => isPathInsideTreeRoot(ancestor, candidate))) continue;
    kept.push(candidate);
  }
  return kept;
};

export const expandedStorageKey = (workspace: string): string =>
  `minicode.files.expanded:${normalizeWorkspaceRoot(workspace) || "."}`;

const legacyExpandedStorageKey = (workspace: string): string =>
  `minicode.files.expanded:${workspace || "."}`;

export const readExpandedPaths = (workspace: string): Set<string> => {
  if (typeof localStorage === "undefined") return new Set();
  try {
    const storageKey = expandedStorageKey(workspace);
    const legacyStorageKey = legacyExpandedStorageKey(workspace);
    const canonicalRaw = localStorage.getItem(storageKey);
    const raw = canonicalRaw
      ?? (legacyStorageKey !== storageKey ? localStorage.getItem(legacyStorageKey) : null);
    if (canonicalRaw == null && raw != null) {
      localStorage.setItem(storageKey, raw);
    }
    const items = raw ? safeJsonParse<unknown>(raw, []) : [];
    return new Set(Array.isArray(items) ? items.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
};

export const writeExpandedPaths = (workspace: string, paths: Set<string>) => {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(expandedStorageKey(workspace), JSON.stringify(Array.from(paths).sort()));
};

export const sortNodes = (nodes: WorkspaceTreeNode[]): WorkspaceTreeNode[] =>
  nodes.slice().sort((a, b) => {
    if (a.is_dir === b.is_dir) return a.name.localeCompare(b.name);
    return a.is_dir ? -1 : 1;
  });

export const nodesFromEntries = (entries: FsEntry[]): WorkspaceTreeNode[] =>
  sortNodes(entries.map((entry) => ({
    name: entry.name || entry.path.split(/[/\\]/).filter(Boolean).pop() || entry.path,
    path: entry.path,
    is_dir: entry.isDirectory,
    size_bytes: entry.sizeBytes,
    modified_at: entry.modifiedAt,
    children: entry.isDirectory ? [] : undefined,
  })));

export const entriesToTree = (entries: FsEntry[], rootPath: string, rootName: string): WorkspaceTreeNode => ({
  name: rootName,
  path: rootPath,
  is_dir: true,
  children: nodesFromEntries(entries),
});

export const replaceNodeChildren = (
  node: WorkspaceTreeNode,
  path: string,
  children: WorkspaceTreeNode[],
): WorkspaceTreeNode => {
  if (isSameTreePath(node.path, path)) return { ...node, children };
  if (!node.children) return node;
  return {
    ...node,
    children: node.children.map((child) => replaceNodeChildren(child, path, children)),
  };
};

export const workspaceLabel = (path: string): string =>
  workspaceDisplayName(path, "Current workspace");

// ── Path helpers ───────────────────────────────────────────────────────

export const joinWorkspacePath = (root: string, path: string): string => {
  if (!root || /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\")) return path;
  return `${root.replace(/[\\/]+$/, "")}/${path.replace(/^[\\/]+/, "")}`;
};

const treePathKey = (path: string, workspaceRoot = ""): string => {
  const normalized = normalizeWorkspacePath(path);
  const driveMatch = normalized.match(/^([A-Za-z]:)(?:\/|$)/);
  const prefix = driveMatch
    ? `${driveMatch[1]}/`
    : normalized.startsWith("//")
      ? "//"
      : normalized.startsWith("/")
        ? "/"
        : "";
  const body = driveMatch ? normalized.slice(driveMatch[0].length) : normalized.slice(prefix.length);
  const parts: string[] = [];
  for (const part of body.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else parts.push(part);
      continue;
    }
    parts.push(part);
  }
  const canonical = `${prefix}${parts.join("/")}`.replace(/\/+$/, "");
  return isWindowsLikeWorkspacePath(canonical) || isWindowsLikeWorkspacePath(workspaceRoot)
    ? canonical.toLowerCase()
    : canonical;
};

export const isPathInsideTreeRoot = (root: string, path: string): boolean => {
  const rootKey = treePathKey(root);
  const pathKey = treePathKey(path);
  return Boolean(rootKey && (pathKey === rootKey || pathKey.startsWith(`${rootKey}/`)));
};

export const normalizeDesktopExpandedPaths = (workspace: string, paths: Iterable<string>): Set<string> => {
  const normalizedWorkspace = normalizeTreePath(workspace);
  const next = new Set<string>();
  for (const rawPath of paths) {
    const normalizedPath = joinWorkspacePath(workspace, rawPath);
    if (isPathInsideTreeRoot(normalizedWorkspace, normalizedPath)) {
      next.add(normalizedPath);
    }
  }
  return next;
};

export const normalizeChangePath = normalizeWorkspacePath;

export const parentTreePath = (path: string, workingDirectory: string): string => {
  const normalized = normalizeChangePath(path);
  const root = normalizeChangePath(workingDirectory || ".");
  if (!normalized || normalized === "." || normalized === root) return root || ".";
  const parts = normalized.split("/");
  if (parts.length <= 1) return ".";
  const parent = parts.slice(0, -1).join("/");
  return parent || root || ".";
};

export const normalizeTreePath = (path: string): string => path.replace(/\\/g, "/").replace(/\/+$/, "");

export type InlineRenameValidation =
  | { ok: true; name: string }
  | { ok: false; reason: "empty" | "unchanged" | "invalid" };

export const validateInlineTreeRename = (
  rawValue: string,
  currentName: string,
): InlineRenameValidation => {
  const trimmed = rawValue.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed === currentName) return { ok: false, reason: "unchanged" };
  if (
    /[/\\]/.test(trimmed)
    || trimmed === "."
    || trimmed === ".."
    || trimmed.startsWith("../")
    || trimmed.startsWith("..\\")
  ) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, name: trimmed };
};

export const renameSelectionEndIndex = (name: string, isDir: boolean): number => {
  if (isDir) return name.length;
  const lastDot = name.lastIndexOf(".");
  return lastDot <= 0 ? name.length : lastDot;
};

export const buildRenamedTreePath = (
  currentPath: string,
  newName: string,
  workingDirectory: string,
): string | null => {
  const normalizedCurrent = normalizeChangePath(currentPath);
  const normalizedRoot = normalizeChangePath(workingDirectory || ".");
  if (!normalizedCurrent || normalizedCurrent === "." || normalizedCurrent === normalizedRoot) {
    return null;
  }
  const parent = parentTreePath(currentPath, workingDirectory);
  return `${parent && parent !== "." ? `${parent}/` : ""}${newName}`;
};

export type InlineCreateKind = "file" | "folder";

export type InlineCreateValidation =
  | { ok: true; relativePath: string }
  | { ok: false; reason: "empty" | "invalid" };

export const validateInlineTreeCreate = (rawValue: string): InlineCreateValidation => {
  const normalized = rawValue.trim().replace(/\\/g, "/");
  if (!normalized) return { ok: false, reason: "empty" };
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    return { ok: false, reason: "invalid" };
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, relativePath: parts.join("/") };
};

export const resolveInlineCreateTargetPath = (
  parentDir: string,
  relativeName: string,
  workingDirectory: string,
  desktopMode: boolean,
): string => {
  const trimmedParent = parentDir.trim().replace(/[\\/]+$/, "");
  const isRootParent = !trimmedParent
    || trimmedParent === "."
    || isSameTreePath(trimmedParent, workingDirectory, workingDirectory);
  const combined = isRootParent ? relativeName : `${trimmedParent}/${relativeName}`;
  return desktopMode ? joinWorkspacePath(workingDirectory, combined) : combined;
};

export const isSameTreePath = (
  left?: string | null,
  right?: string | null,
  workspaceRoot = "",
): boolean => Boolean(left && right && treePathKey(left, workspaceRoot) === treePathKey(right, workspaceRoot));

export const findTreeNode = (
  node: WorkspaceTreeNode | null | undefined,
  path: string,
): WorkspaceTreeNode | null => {
  if (!node) return null;
  if (isSameTreePath(node.path, path)) return node;
  for (const child of node.children ?? []) {
    const found = findTreeNode(child, path);
    if (found) return found;
  }
  return null;
};

export const hasLoadedDirectoryNode = (
  node: WorkspaceTreeNode | null | undefined,
  path: string,
): boolean => {
  const found = findTreeNode(node, path);
  return Boolean(found?.is_dir);
};

// ── Search / preview helpers ────────────────────────────────────────────

export { mediaTypeForPath };

export const isPreviewableFile = (path: string): boolean =>
  isPreviewableMediaPath(path);

export const shouldOpenCreatedFileInEditor = (path: string): boolean => {
  if (isTextMediaType("", path)) return true;
  const name = path.split(/[/\\]/).filter(Boolean).pop() ?? "";
  if (!name) return false;
  const dot = name.lastIndexOf(".");
  return dot <= 0;
};

export const isHiddenSearchResult = (result: FileSearchResult): boolean => {
  const parts = result.path.split(/[/\\]/).filter(Boolean);
  return parts.some((part) =>
    HIDDEN_TREE_NAMES.has(part)
    || part.startsWith(".pytest_tmp_")
    || part.endsWith(".tsbuildinfo")
    || /^vite-\d+\.(err|out)\.log$/i.test(part)
    || /^backend-\d+\.(err|out)\.log$/i.test(part)
    || /^minicode-ui-snapshot/i.test(part)
  );
};

export const countVisibleNodes = (
  nodes: WorkspaceTreeNode[],
  expandedPaths: Set<string>,
  query: string,
): number => {
  const hasQuery = query.trim().length > 0;
  let total = 0;
  for (const node of nodes) {
    total += 1;
    const expanded = expandedPaths.has(node.path) || (hasQuery && nodeMatchesQuery(node, query));
    if (expanded) total += countVisibleNodes(filteredChildren(node, query), expandedPaths, query);
  }
  return total;
};

// ── Formatting helpers ─────────────────────────────────────────────────

export const formatFileMeta = (node: WorkspaceTreeNode): string => {
  const bits = [node.path];
  if (!node.is_dir && typeof node.size_bytes === "number") bits.push(formatBytes(node.size_bytes));
  if (node.modified_at) bits.push(new Date(node.modified_at).toLocaleString());
  return bits.join(" \u2022 ");
};

export { formatBytes };

// ── Shared file icon catalog ───────────────────────────────────────────
export { fileGlyphColor, fileGlyphKind, fileIcon, folderIcon };
export type { FileGlyphKind } from "../lib/file-icons";

export const iconColor = (node: WorkspaceTreeNode): string =>
  node.is_dir ? "var(--mc-icon-folder, var(--text-secondary))" : fileGlyphColor(node.name);
